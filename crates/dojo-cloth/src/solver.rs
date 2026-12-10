use crate::{ClothSettings, ClothSurface};
use glam::Vec3;
use std::collections::BTreeMap;

pub const CLOTH_STEP: f32 = 1.0 / 240.0;
// Preserve the previous 1/15s catch-up budget at the finer contact step.
const MAX_STEPS: usize = 16;
const INITIAL_CONTACT_RELAXATIONS: usize = 8;

#[derive(Clone, Copy, Debug, Default)]
pub struct CollisionCapsule {
    pub start: Vec3,
    pub end: Vec3,
    pub radius: f32,
}
impl CollisionCapsule {
    pub fn closest(&self, p: Vec3) -> Vec3 {
        let axis = self.end - self.start;
        self.start
            + axis * ((p - self.start).dot(axis) / axis.length_squared().max(1e-12)).clamp(0.0, 1.0)
    }
    pub fn signed_distance(&self, p: Vec3) -> f32 {
        p.distance(self.closest(p)) - self.radius
    }
    pub fn project(&self, p: &mut Vec3, thickness: f32, fallback: Vec3) -> Option<Vec3> {
        let closest = self.closest(*p);
        let d = *p - closest;
        let radius = self.radius + thickness;
        if d.length_squared() >= radius * radius {
            return None;
        }
        let normal = d
            .try_normalize()
            .or_else(|| {
                let axis = (self.end - self.start).normalize_or_zero();
                let radial = fallback - self.closest(fallback);
                (radial - axis * radial.dot(axis))
                    .try_normalize()
                    .or_else(|| (axis != Vec3::ZERO).then(|| axis.any_orthonormal_vector()))
            })
            .unwrap_or(Vec3::X);
        *p = closest + normal * radius;
        Some(normal)
    }
    // Endpoint motion supplies translation and rotation perpendicular to the capsule axis.
    // Axial spin (and sphere spin) is not observable from this collision representation.
    fn velocity_at(&self, point: Vec3, start_velocity: Vec3, end_velocity: Vec3) -> Vec3 {
        let axis = self.end - self.start;
        let length_squared = axis.length_squared().max(1e-12);
        let t = ((point - self.start).dot(axis) / length_squared).clamp(0.0, 1.0);
        let angular_velocity = axis.cross(end_velocity - start_velocity) / length_squared;
        start_velocity.lerp(end_velocity, t)
            + angular_velocity.cross(point - self.start.lerp(self.end, t))
    }
    fn lerp(self, other: Self, t: f32) -> Self {
        Self {
            start: self.start.lerp(other.start, t),
            end: self.end.lerp(other.end, t),
            radius: self.radius + (other.radius - self.radius) * t,
        }
    }
}

fn contact_velocity(velocity: Vec3, normal: Vec3, surface_velocity: Vec3, friction: f32) -> Vec3 {
    let mut relative = velocity - surface_velocity;
    relative -= normal * relative.dot(normal).min(0.0);
    relative -= (relative - normal * relative.dot(normal)) * friction;
    relative + surface_velocity
}

struct DistanceConstraint {
    a: usize,
    b: usize,
    length: f32,
    bend: bool,
    lambda: f32,
}

/// Preallocated instance state; no allocations, asset lookups or JSON work in advance().
pub struct ClothSolver {
    pub positions: Vec<Vec3>,
    pub velocities: Vec<Vec3>,
    weights: Vec<f32>,
    previous: Vec<Vec3>,
    references: Vec<Vec3>,
    last_references: Vec<Vec3>,
    contact_normals: Vec<Vec3>,
    contact_velocities: Vec<Vec3>,
    collider_start_velocities: Vec<Vec3>,
    collider_end_velocities: Vec<Vec3>,
    last_colliders: Vec<CollisionCapsule>,
    colliders: Vec<CollisionCapsule>,
    constraints: Vec<DistanceConstraint>,
    settings: ClothSettings,
    accumulator: f32,
    initialized: bool,
    rest_scale: f32,
    pub steps: u64,
}
impl ClothSolver {
    pub fn new(surface: &ClothSurface, collider_count: usize) -> Result<Self, String> {
        surface.validate()?;
        let positions: Vec<_> = surface
            .vertices
            .iter()
            .map(|v| Vec3::from_array(v.position))
            .collect();
        let mut edges: BTreeMap<(usize, usize), Vec<usize>> = BTreeMap::new();
        for &[a, b, c] in &surface.triangles {
            for (a, b, c) in [(a, b, c), (b, c, a), (c, a, b)] {
                let a = a as usize;
                let b = b as usize;
                edges
                    .entry((a.min(b), a.max(b)))
                    .or_default()
                    .push(c as usize);
            }
        }
        let mut constraints = Vec::new();
        for ((a, b), opposite) in edges {
            constraints.push(DistanceConstraint {
                a,
                b,
                length: positions[a].distance(positions[b]),
                bend: false,
                lambda: 0.0,
            });
            // Opposite-vertex distances are a cheap bending approximation, not dihedral bending.
            if opposite.len() == 2 && opposite[0] != opposite[1] {
                let a = opposite[0];
                let b = opposite[1];
                constraints.push(DistanceConstraint {
                    a,
                    b,
                    length: positions[a].distance(positions[b]),
                    bend: true,
                    lambda: 0.0,
                });
            }
        }
        let n = positions.len();
        Ok(Self {
            previous: positions.clone(),
            references: positions.clone(),
            last_references: positions.clone(),
            positions,
            velocities: vec![Vec3::ZERO; n],
            weights: surface.vertices.iter().map(|v| v.weight).collect(),
            contact_normals: vec![Vec3::ZERO; n],
            contact_velocities: vec![Vec3::ZERO; n],
            collider_start_velocities: vec![Vec3::ZERO; collider_count],
            collider_end_velocities: vec![Vec3::ZERO; collider_count],
            last_colliders: vec![CollisionCapsule::default(); collider_count],
            colliders: vec![CollisionCapsule::default(); collider_count],
            constraints,
            settings: surface.settings.clone(),
            accumulator: 0.0,
            initialized: false,
            rest_scale: 1.0,
            steps: 0,
        })
    }
    pub fn reset(&mut self, references: &[Vec3], colliders: &[CollisionCapsule]) {
        assert_eq!(references.len(), self.positions.len());
        assert_eq!(colliders.len(), self.colliders.len());
        self.positions.copy_from_slice(references);
        self.previous.copy_from_slice(references);
        self.references.copy_from_slice(references);
        self.last_references.copy_from_slice(references);
        self.last_colliders.copy_from_slice(colliders);
        self.colliders.copy_from_slice(colliders);
        self.velocities.fill(Vec3::ZERO);
        self.accumulator = 0.0;
        self.initialized = true;
        self.collider_start_velocities.fill(Vec3::ZERO);
        self.collider_end_velocities.fill(Vec3::ZERO);
        // Resolve the posed body's initial overlap without advancing time or injecting velocity.
        // Otherwise the first projection becomes an artificial recovery impulse.
        if !colliders.is_empty() {
            for _ in 0..INITIAL_CONTACT_RELAXATIONS {
                self.project_constraints();
            }
        }
        self.previous.copy_from_slice(&self.positions);
        self.contact_normals.fill(Vec3::ZERO);
        self.contact_velocities.fill(Vec3::ZERO);
        self.steps = 0;
    }
    pub fn set_rest_scale(&mut self, scale: f32) {
        self.rest_scale = scale.max(1e-6);
    }
    pub fn advance(
        &mut self,
        dt: f32,
        references: &[Vec3],
        colliders: &[CollisionCapsule],
    ) -> bool {
        assert_eq!(references.len(), self.positions.len());
        assert_eq!(colliders.len(), self.colliders.len());
        if !self.initialized || references[0].distance_squared(self.last_references[0]) > 2.25 {
            self.reset(references, colliders);
            return true;
        }
        if !dt.is_finite() || dt <= 0.0 {
            return false;
        }
        self.accumulator = (self.accumulator + dt).min(CLOTH_STEP * MAX_STEPS as f32);
        let count = ((self.accumulator + 1e-7) / CLOTH_STEP) as usize;
        if count == 0 {
            return false;
        }
        let elapsed = count as f32 * CLOTH_STEP;
        for (i, collider) in colliders.iter().enumerate() {
            self.collider_start_velocities[i] =
                (collider.start - self.last_colliders[i].start) / elapsed;
            self.collider_end_velocities[i] = (collider.end - self.last_colliders[i].end) / elapsed;
        }
        for step in 0..count {
            let t = (step + 1) as f32 / count as f32;
            for (i, p) in self.references.iter_mut().enumerate() {
                *p = self.last_references[i].lerp(references[i], t);
            }
            for (i, c) in self.colliders.iter_mut().enumerate() {
                *c = self.last_colliders[i].lerp(colliders[i], t);
            }
            self.substep();
            self.steps += 1;
        }
        self.accumulator = (self.accumulator - count as f32 * CLOTH_STEP).max(0.0);
        self.last_references.copy_from_slice(references);
        self.last_colliders.copy_from_slice(colliders);
        true
    }
    fn substep(&mut self) {
        let h = CLOTH_STEP;
        let gravity = Vec3::from_array(self.settings.gravity);
        let damping = (-self.settings.damping * h).exp();
        self.previous.copy_from_slice(&self.positions);
        self.contact_normals.fill(Vec3::ZERO);
        for i in 0..self.positions.len() {
            if self.weights[i] == 0.0 {
                self.positions[i] = self.references[i];
                continue;
            }
            self.velocities[i] = self.velocities[i] * damping + gravity * h;
            self.positions[i] += self.velocities[i] * h;
        }
        let drive = 1.0 - (-self.settings.animation_drive * h * h).exp();
        for i in 0..self.positions.len() {
            if self.weights[i] > 0.0 {
                self.positions[i] = self.positions[i].lerp(self.references[i], drive);
            }
        }
        self.project_constraints();
        self.update_velocities();
    }
    fn project_constraints(&mut self) {
        let h = CLOTH_STEP;
        self.contact_normals.fill(Vec3::ZERO);
        for constraint in &mut self.constraints {
            constraint.lambda = 0.0;
        }
        for _ in 0..self.settings.iterations {
            for c in &mut self.constraints {
                let wa = self.weights[c.a];
                let wb = self.weights[c.b];
                if wa + wb == 0.0 {
                    continue;
                }
                let delta = self.positions[c.a] - self.positions[c.b];
                let len = delta.length();
                if len < 1e-8 {
                    continue;
                }
                let compliance = if c.bend {
                    self.settings.bend_compliance
                } else {
                    self.settings.stretch_compliance
                };
                let alpha = compliance / (h * h);
                let dl =
                    (-(len - c.length * self.rest_scale) - alpha * c.lambda) / (wa + wb + alpha);
                c.lambda += dl;
                let corr = delta * (dl / len);
                self.positions[c.a] += corr * wa;
                self.positions[c.b] -= corr * wb;
            }
            for i in 0..self.positions.len() {
                if self.weights[i] == 0.0 {
                    self.positions[i] = self.references[i];
                    continue;
                }
                let delta = self.positions[i] - self.references[i];
                let max = self.settings.max_distance * self.weights[i] * self.rest_scale;
                if delta.length_squared() > max * max {
                    self.positions[i] = self.references[i] + delta.normalize_or_zero() * max;
                }
                // Contacts take priority over max-distance where constraints conflict. Fixed points stay fixed.
                for (ci, c) in self.colliders.iter().enumerate() {
                    if let Some(n) = c.project(
                        &mut self.positions[i],
                        self.settings.thickness * self.rest_scale,
                        self.references[i],
                    ) {
                        self.contact_normals[i] = n;
                        self.contact_velocities[i] = c.velocity_at(
                            self.positions[i],
                            self.collider_start_velocities[ci],
                            self.collider_end_velocities[ci],
                        );
                    }
                }
            }
        }
    }
    fn update_velocities(&mut self) {
        let h = CLOTH_STEP;
        for i in 0..self.positions.len() {
            if self.weights[i] == 0.0 {
                self.velocities[i] = Vec3::ZERO;
                continue;
            }
            let mut velocity = (self.positions[i] - self.previous[i]) / h;
            let normal = self.contact_normals[i];
            if normal != Vec3::ZERO {
                velocity = contact_velocity(
                    velocity,
                    normal,
                    self.contact_velocities[i],
                    self.settings.friction,
                );
            }
            // Cap recovery impulses after deep/intersecting collider corrections.
            self.velocities[i] = velocity.clamp_length_max(30.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProxyVertex;
    fn sheet() -> ClothSurface {
        ClothSurface {
            reference_bone: None,
            blend_reference_by_weight: false,
            id: "sheet".into(),
            name: "Sheet".into(),
            mesh: "Mesh0/Primitive0".into(),
            vertices: vec![(0., 1., 0.), (0.2, 1., 0.), (0., 0.8, 1.), (0.2, 0.8, 1.)]
                .into_iter()
                .enumerate()
                .map(|(i, (x, y, w))| ProxyVertex {
                    position: [x, y, 0.],
                    source_vertex: i as u32,
                    weight: w,
                })
                .collect(),
            triangles: vec![[0, 2, 1], [1, 2, 3]],
            settings: ClothSettings::default(),
        }
    }
    #[test]
    fn fixed_points_pause_reset_and_determinism() {
        let surface = sheet();
        let refs: Vec<_> = surface
            .vertices
            .iter()
            .map(|v| Vec3::from_array(v.position))
            .collect();
        let mut first = ClothSolver::new(&surface, 0).unwrap();
        let mut second = ClothSolver::new(&surface, 0).unwrap();
        first.reset(&refs, &[]);
        second.reset(&refs, &[]);
        for _ in 0..240 {
            first.advance(1. / 60., &refs, &[]);
            second.advance(1. / 60., &refs, &[]);
        }
        assert_eq!(first.positions, second.positions);
        assert_eq!(first.positions[0], refs[0]);
        assert_eq!(first.positions[1], refs[1]);
        for (p, r) in first.positions.iter().zip(&refs) {
            assert!(p.is_finite());
            assert!(p.distance(*r) <= surface.settings.max_distance + 1e-5);
        }
        let paused = first.positions.clone();
        assert!(!first.advance(0., &refs, &[]));
        assert_eq!(paused, first.positions);
        first.reset(&refs, &[]);
        assert_eq!(first.positions, refs);
        assert!(first.velocities.iter().all(|v| *v == Vec3::ZERO));
    }
    #[test]
    fn capsule_projection_is_finite_on_axis_and_outside_ends() {
        let c = CollisionCapsule {
            start: Vec3::ZERO,
            end: Vec3::Y,
            radius: 0.1,
        };
        for mut p in [Vec3::ZERO, Vec3::Y * 0.5, Vec3::Y * 1.05, Vec3::X * 0.05] {
            c.project(&mut p, 0.01, Vec3::Z);
            assert!(p.is_finite());
            assert!(c.signed_distance(p) >= 0.00999);
        }
    }
    #[test]
    fn simulated_points_do_not_penetrate_capsule() {
        let s = sheet();
        let refs: Vec<_> = s
            .vertices
            .iter()
            .map(|v| Vec3::from_array(v.position))
            .collect();
        let c = CollisionCapsule {
            start: Vec3::new(-0.1, 0.72, 0.),
            end: Vec3::new(0.3, 0.72, 0.),
            radius: 0.06,
        };
        let mut sim = ClothSolver::new(&s, 1).unwrap();
        sim.reset(&refs, &[c]);
        for _ in 0..120 {
            sim.advance(1. / 60., &refs, &[c]);
        }
        for p in &sim.positions[2..] {
            assert!(c.signed_distance(*p) >= s.settings.thickness - 1e-5);
        }
    }
    #[test]
    fn contacts_use_relative_velocity_and_capsule_surface_motion() {
        let velocity = Vec3::new(3., -2., 4.);
        let body = Vec3::X;
        let boost = Vec3::new(8., -3., 2.);
        let resolved = contact_velocity(velocity, Vec3::Y, body, 0.25);
        assert!(resolved.distance(Vec3::new(2.5, 0., 3.)) < 1e-6);
        assert!(
            contact_velocity(velocity + boost, Vec3::Y, body + boost, 0.25)
                .distance(resolved + boost)
                < 1e-6
        );
        assert_eq!(contact_velocity(body, Vec3::Y, body, 1.), body);
        let capsule = CollisionCapsule {
            start: -Vec3::Y,
            end: Vec3::Y,
            radius: 0.2,
        };
        assert!(
            capsule
                .velocity_at(Vec3::X * 0.2, Vec3::X * 2., -Vec3::X * 2.)
                .distance(Vec3::Y * 0.4)
                < 1e-6
        );
        assert_eq!(capsule.velocity_at(Vec3::Z, boost, boost), boost);
        let sphere = CollisionCapsule {
            start: Vec3::ZERO,
            end: Vec3::ZERO,
            radius: 0.2,
        };
        assert_eq!(sphere.velocity_at(Vec3::X * 0.2, boost, boost), boost);
        for axis in [Vec3::X, Vec3::Y, Vec3::Z] {
            let capsule = CollisionCapsule {
                start: -axis,
                end: axis,
                radius: 0.2,
            };
            let mut p = Vec3::ZERO;
            capsule.project(&mut p, 0.01, axis * 2.);
            assert!(capsule.signed_distance(p) >= 0.00999);
        }
    }
    #[test]
    fn reset_relaxes_contacts_without_time_velocity_or_pin_motion() {
        let surface = sheet();
        let refs: Vec<_> = surface
            .vertices
            .iter()
            .map(|v| Vec3::from_array(v.position))
            .collect();
        let body = CollisionCapsule {
            start: Vec3::new(-0.1, 0.78, 0.),
            end: Vec3::new(0.3, 0.78, 0.),
            radius: 0.06,
        };
        let mut sim = ClothSolver::new(&surface, 1).unwrap();
        sim.reset(&refs, &[body]);
        let initial = sim.positions.clone();
        assert_eq!(sim.steps, 0);
        assert_eq!(&sim.positions[..2], &refs[..2]);
        assert!(sim.velocities.iter().all(|v| *v == Vec3::ZERO));
        for p in &sim.positions[2..] {
            assert!(body.signed_distance(*p) >= surface.settings.thickness - 1e-5);
        }
        sim.advance(1. / 60., &refs, &[body]);
        sim.reset(&refs, &[body]);
        assert_eq!(sim.positions, initial);
        assert_eq!(sim.steps, 0);
        assert!(!sim.advance(0., &refs, &[body]));
        assert_eq!(sim.positions, initial);
    }
    #[test]
    fn static_reference_is_frame_rate_independent() {
        let s = sheet();
        let refs: Vec<_> = s
            .vertices
            .iter()
            .map(|v| Vec3::from_array(v.position))
            .collect();
        let run = |fps| {
            let mut sim = ClothSolver::new(&s, 0).unwrap();
            sim.reset(&refs, &[]);
            for _ in 0..fps * 2 {
                sim.advance(1. / fps as f32, &refs, &[]);
            }
            sim.positions
        };
        let baseline = run(60);
        for fps in [30, 90, 120, 144, 240] {
            for (a, b) in baseline.iter().zip(run(fps)) {
                assert!(a.distance(b) < 1e-5, "fps={fps}");
            }
        }
    }
    #[test]
    fn malformed_topology_and_weights_are_rejected() {
        let mut s = sheet();
        s.triangles[0][0] = 999;
        assert!(ClothSolver::new(&s, 0).is_err());
        let mut s = sheet();
        s.vertices[1].weight = f32::NAN;
        assert!(ClothSolver::new(&s, 0).is_err());
        let mut s = sheet();
        let legacy = serde_json::to_value(&s).unwrap();
        assert!(legacy.get("referenceBone").is_none());
        assert_eq!(serde_json::from_value::<ClothSurface>(legacy).unwrap(), s);
        let mut explicit_null = serde_json::to_value(&s).unwrap();
        explicit_null["referenceBone"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<ClothSurface>(explicit_null).is_err());
        s.reference_bone = Some(" ".into());
        assert!(s.validate().is_err());
        s.reference_bone = Some("head".into());
        s.blend_reference_by_weight = true;
        assert!(s.validate().is_ok());
        for invalid in [
            serde_json::Value::Null,
            serde_json::json!(1),
            serde_json::json!("true"),
        ] {
            let mut value = serde_json::to_value(&s).unwrap();
            value["blendReferenceByWeight"] = invalid;
            assert!(serde_json::from_value::<ClothSurface>(value).is_err());
        }
        assert_eq!(
            serde_json::from_str::<ClothSurface>(&serde_json::to_string(&s).unwrap()).unwrap(),
            s
        );
    }
}
