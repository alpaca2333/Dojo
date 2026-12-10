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
    #[cfg(test)]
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

/// External directional wind acting on simulated cloth particles.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ClothWind {
    /// Unit world-space wind direction (acceleration acts along this axis).
    pub direction: Vec3,
    /// Steady base wind acceleration (m/s²).
    pub strength: f32,
    /// Spatio-temporal gust & turbulence amplitude (m/s²).
    pub turbulence: f32,
    /// Gust oscillation frequency (Hz).
    pub frequency: f32,
}

impl ClothWind {
    /// Evaluates smooth, deterministic spatio-temporal wind acceleration at `position` and `time`.
    /// Traveling multi-octave sine waves let gusts ripple naturally across hair strands and skirts.
    pub fn sample_acceleration(&self, position: Vec3, time: f32) -> Vec3 {
        let dir = self.direction.normalize_or_zero();
        if dir == Vec3::ZERO {
            return Vec3::ZERO;
        }
        let strength = if self.strength.is_finite() {
            self.strength.max(0.0)
        } else {
            0.0
        };
        let turbulence = if self.turbulence.is_finite() {
            self.turbulence.max(0.0)
        } else {
            0.0
        };
        if strength == 0.0 && turbulence == 0.0 {
            return Vec3::ZERO;
        }
        if turbulence == 0.0 {
            return dir * strength;
        }
        let freq = if self.frequency.is_finite() {
            self.frequency.clamp(0.05, 20.0)
        } else {
            1.6
        };
        let right = dir.any_orthonormal_vector();
        let up = dir.cross(right);
        let phase = time * freq * std::f32::consts::TAU;
        let spatial =
            position.dot(dir) * 2.2 + position.dot(right) * 3.1 + position.dot(up) * 1.7;
        let gust = 0.55 * (phase - spatial).sin()
            + 0.30 * (phase * 1.73 + spatial * 0.65 + 1.3).sin()
            + 0.15 * (phase * 2.91 - spatial * 1.4 + 2.7).sin();
        let sway_r = 0.45 * (phase * 1.37 + spatial * 1.2 + 0.7).sin()
            + 0.25 * (phase * 2.41 - spatial * 0.9 + 4.1).sin();
        let sway_u = 0.30 * (phase * 1.19 - spatial * 0.8 + 2.1).sin()
            + 0.15 * (phase * 2.13 + spatial * 1.3 + 5.2).sin();
        dir * (strength + turbulence * gust)
            + right * (turbulence * sway_r)
            + up * (turbulence * sway_u)
    }
}

fn contact_velocity(velocity: Vec3, normal: Vec3, surface_velocity: Vec3, friction: f32) -> Vec3 {
    let mut relative = velocity - surface_velocity;
    relative -= normal * relative.dot(normal).min(0.0);
    relative -= (relative - normal * relative.dot(normal)) * friction;
    relative + surface_velocity
}

struct DistanceConstraint {
    a: u32,
    b: u32,
    length: f32,
    alpha: f32,
    wa: f32,
    wb: f32,
    inv_denom: f32,
    lambda: f32,
}

#[derive(Clone, Copy, Default)]
struct PreparedCapsule {
    start: Vec3,
    end: Vec3,
    axis: Vec3,
    inv_axis_len_sq: f32,
    expanded_radius: f32,
    expanded_radius_sq: f32,
    start_velocity: Vec3,
    end_velocity: Vec3,
}

impl PreparedCapsule {
    #[inline]
    fn from_capsule(
        c: CollisionCapsule,
        thickness: f32,
        start_velocity: Vec3,
        end_velocity: Vec3,
    ) -> Self {
        let axis = c.end - c.start;
        let len_sq = axis.length_squared();
        let expanded_radius = c.radius + thickness;
        Self {
            start: c.start,
            end: c.end,
            axis,
            inv_axis_len_sq: if len_sq > 1e-12 { 1.0 / len_sq } else { 0.0 },
            expanded_radius,
            expanded_radius_sq: expanded_radius * expanded_radius,
            start_velocity,
            end_velocity,
        }
    }

    #[inline]
    fn closest(&self, p: Vec3) -> Vec3 {
        let t = ((p - self.start).dot(self.axis) * self.inv_axis_len_sq).clamp(0.0, 1.0);
        self.start + self.axis * t
    }

    #[inline]
    fn project(&self, p: &mut Vec3, fallback: Vec3) -> Option<Vec3> {
        let closest = self.closest(*p);
        let d = *p - closest;
        if d.length_squared() >= self.expanded_radius_sq {
            return None;
        }
        let normal = d
            .try_normalize()
            .or_else(|| {
                let axis = self.axis.normalize_or_zero();
                let radial = fallback - self.closest(fallback);
                (radial - axis * radial.dot(axis))
                    .try_normalize()
                    .or_else(|| (axis != Vec3::ZERO).then(|| axis.any_orthonormal_vector()))
            })
            .unwrap_or(Vec3::X);
        *p = closest + normal * self.expanded_radius;
        Some(normal)
    }

    #[inline]
    fn velocity_at(&self, point: Vec3) -> Vec3 {
        let t = ((point - self.start).dot(self.axis) * self.inv_axis_len_sq).clamp(0.0, 1.0);
        let angular_velocity = self
            .axis
            .cross(self.end_velocity - self.start_velocity)
            * self.inv_axis_len_sq;
        self.start_velocity.lerp(self.end_velocity, t)
            + angular_velocity.cross(point - self.start.lerp(self.end, t))
    }
}

/// Filters `colliders` to those whose AABB overlaps the expanded AABB of `points`.
/// Reuses `out` with zero heap allocation once warmed.
pub fn filter_active_colliders(
    points: &[Vec3],
    margin: f32,
    colliders: &[CollisionCapsule],
    out: &mut Vec<CollisionCapsule>,
) {
    out.clear();
    if points.is_empty() || colliders.is_empty() {
        return;
    }
    let mut min = Vec3::splat(f32::INFINITY);
    let mut max = Vec3::splat(f32::NEG_INFINITY);
    for &p in points {
        min = min.min(p);
        max = max.max(p);
    }
    let pad = Vec3::splat(margin.max(0.0));
    min -= pad;
    max += pad;
    for &c in colliders {
        let r = Vec3::splat(c.radius);
        let cmin = c.start.min(c.end) - r;
        let cmax = c.start.max(c.end) + r;
        if cmax.x >= min.x
            && cmin.x <= max.x
            && cmax.y >= min.y
            && cmin.y <= max.y
            && cmax.z >= min.z
            && cmin.z <= max.z
        {
            out.push(c);
        }
    }
}

/// Preallocated instance state; no allocations, asset lookups or JSON work in advance().
pub struct ClothSolver {
    pub positions: Vec<Vec3>,
    pub velocities: Vec<Vec3>,
    weights: Vec<f32>,
    active_vertices: Vec<u32>,
    fixed_vertices: Vec<u32>,
    previous: Vec<Vec3>,
    references: Vec<Vec3>,
    last_references: Vec<Vec3>,
    contact_normals: Vec<Vec3>,
    contact_velocities: Vec<Vec3>,
    collider_start_velocities: Vec<Vec3>,
    collider_end_velocities: Vec<Vec3>,
    last_colliders: Vec<CollisionCapsule>,
    colliders: Vec<CollisionCapsule>,
    active_collider_indices: Vec<usize>,
    prepared_colliders: Vec<PreparedCapsule>,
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
        let weights: Vec<f32> = surface.vertices.iter().map(|v| v.weight).collect();
        let mut active_vertices = Vec::new();
        let mut fixed_vertices = Vec::new();
        for (i, &w) in weights.iter().enumerate() {
            if w > 0.0 {
                active_vertices.push(i as u32);
            } else {
                fixed_vertices.push(i as u32);
            }
        }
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
        let inv_h2 = 1.0 / (CLOTH_STEP * CLOTH_STEP);
        let alpha_stretch = surface.settings.stretch_compliance * inv_h2;
        let alpha_bend = surface.settings.bend_compliance * inv_h2;
        let mut constraints = Vec::new();
        for ((a, b), opposite) in edges {
            let wa = weights[a];
            let wb = weights[b];
            if wa + wb > 0.0 {
                constraints.push(DistanceConstraint {
                    a: a as u32,
                    b: b as u32,
                    length: positions[a].distance(positions[b]),
                    alpha: alpha_stretch,
                    wa,
                    wb,
                    inv_denom: 1.0 / (wa + wb + alpha_stretch),
                    lambda: 0.0,
                });
            }
            // Opposite-vertex distances are a cheap bending approximation, not dihedral bending.
            if opposite.len() == 2 && opposite[0] != opposite[1] {
                let oa = opposite[0];
                let ob = opposite[1];
                let owa = weights[oa];
                let owb = weights[ob];
                if owa + owb > 0.0 {
                    constraints.push(DistanceConstraint {
                        a: oa as u32,
                        b: ob as u32,
                        length: positions[oa].distance(positions[ob]),
                        alpha: alpha_bend,
                        wa: owa,
                        wb: owb,
                        inv_denom: 1.0 / (owa + owb + alpha_bend),
                        lambda: 0.0,
                    });
                }
            }
        }
        let n = positions.len();
        Ok(Self {
            previous: positions.clone(),
            references: positions.clone(),
            last_references: positions.clone(),
            positions,
            velocities: vec![Vec3::ZERO; n],
            weights,
            active_vertices,
            fixed_vertices,
            contact_normals: vec![Vec3::ZERO; n],
            contact_velocities: vec![Vec3::ZERO; n],
            collider_start_velocities: vec![Vec3::ZERO; collider_count],
            collider_end_velocities: vec![Vec3::ZERO; collider_count],
            last_colliders: vec![CollisionCapsule::default(); collider_count],
            colliders: vec![CollisionCapsule::default(); collider_count],
            active_collider_indices: Vec::with_capacity(collider_count),
            prepared_colliders: Vec::with_capacity(collider_count),
            constraints,
            settings: surface.settings.clone(),
            accumulator: 0.0,
            initialized: false,
            rest_scale: 1.0,
            steps: 0,
        })
    }
    fn refresh_active_colliders(&mut self, next_references: &[Vec3], next_colliders: &[CollisionCapsule]) {
        self.active_collider_indices.clear();
        if self.active_vertices.is_empty() || next_colliders.is_empty() {
            return;
        }
        let mut min = Vec3::splat(f32::INFINITY);
        let mut max = Vec3::splat(f32::NEG_INFINITY);
        for &idx in &self.active_vertices {
            let i = idx as usize;
            let p = self.positions[i];
            let r0 = self.last_references[i];
            let r1 = next_references[i];
            min = min.min(p).min(r0).min(r1);
            max = max.max(p).max(r0).max(r1);
        }
        let pad = Vec3::splat(
            (self.settings.thickness + 0.15).min(self.settings.max_distance + self.settings.thickness + 0.05)
                * self.rest_scale,
        );
        min -= pad;
        max += pad;
        for (ci, (&c0, &c1)) in self.last_colliders.iter().zip(next_colliders).enumerate() {
            let r = Vec3::splat(c0.radius.max(c1.radius));
            let cmin = c0.start.min(c0.end).min(c1.start).min(c1.end) - r;
            let cmax = c0.start.max(c0.end).max(c1.start).max(c1.end) + r;
            if cmax.x >= min.x
                && cmin.x <= max.x
                && cmax.y >= min.y
                && cmin.y <= max.y
                && cmax.z >= min.z
                && cmin.z <= max.z
            {
                self.active_collider_indices.push(ci);
            }
        }
    }
    fn prepare_step_colliders(&mut self) {
        self.prepared_colliders.clear();
        let thickness = self.settings.thickness * self.rest_scale;
        for &ci in &self.active_collider_indices {
            self.prepared_colliders.push(PreparedCapsule::from_capsule(
                self.colliders[ci],
                thickness,
                self.collider_start_velocities[ci],
                self.collider_end_velocities[ci],
            ));
        }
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
            self.refresh_active_colliders(references, colliders);
            self.prepare_step_colliders();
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
        self.advance_with_wind(dt, references, colliders, &[])
    }
    pub fn advance_with_wind(
        &mut self,
        dt: f32,
        references: &[Vec3],
        colliders: &[CollisionCapsule],
        winds: &[ClothWind],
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
        self.refresh_active_colliders(references, colliders);
        let elapsed = count as f32 * CLOTH_STEP;
        for &ci in &self.active_collider_indices {
            self.collider_start_velocities[ci] =
                (colliders[ci].start - self.last_colliders[ci].start) / elapsed;
            self.collider_end_velocities[ci] =
                (colliders[ci].end - self.last_colliders[ci].end) / elapsed;
        }
        for step in 0..count {
            let t = (step + 1) as f32 / count as f32;
            for (i, p) in self.references.iter_mut().enumerate() {
                *p = self.last_references[i].lerp(references[i], t);
            }
            for &ci in &self.active_collider_indices {
                self.colliders[ci] = self.last_colliders[ci].lerp(colliders[ci], t);
            }
            self.prepare_step_colliders();
            self.substep(winds);
            self.steps += 1;
        }
        self.accumulator = (self.accumulator - count as f32 * CLOTH_STEP).max(0.0);
        self.last_references.copy_from_slice(references);
        self.last_colliders.copy_from_slice(colliders);
        true
    }
    fn substep(&mut self, winds: &[ClothWind]) {
        let h = CLOTH_STEP;
        let gravity = Vec3::from_array(self.settings.gravity);
        let damping = (-self.settings.damping * h).exp();
        let sim_time = self.steps as f32 * h;
        let drive = 1.0 - (-self.settings.animation_drive * h * h).exp();
        self.previous.copy_from_slice(&self.positions);
        for &idx in &self.fixed_vertices {
            let i = idx as usize;
            self.positions[i] = self.references[i];
        }
        for &idx in &self.active_vertices {
            let i = idx as usize;
            let mut accel = gravity;
            if !winds.is_empty() {
                let p = self.positions[i];
                for wind in winds {
                    accel += wind.sample_acceleration(p, sim_time);
                }
            }
            let vel = self.velocities[i] * damping + accel * h;
            self.velocities[i] = vel;
            let mut pos = self.positions[i] + vel * h;
            if drive > 0.0 {
                pos = pos.lerp(self.references[i], drive);
            }
            self.positions[i] = pos;
        }
        self.project_constraints();
        self.update_velocities();
    }
    fn project_constraints(&mut self) {
        for &idx in &self.active_vertices {
            self.contact_normals[idx as usize] = Vec3::ZERO;
        }
        for constraint in &mut self.constraints {
            constraint.lambda = 0.0;
        }
        let rest_scale = self.rest_scale;
        let max_dist_scale = self.settings.max_distance * rest_scale;
        let has_colliders = !self.prepared_colliders.is_empty();
        let iterations = self.settings.iterations;
        for iter in 0..iterations {
            for c in &mut self.constraints {
                let a = c.a as usize;
                let b = c.b as usize;
                let delta = self.positions[a] - self.positions[b];
                let len = delta.length();
                if len < 1e-8 {
                    continue;
                }
                let dl = (-(len - c.length * rest_scale) - c.alpha * c.lambda) * c.inv_denom;
                c.lambda += dl;
                let corr = delta * (dl / len);
                self.positions[a] += corr * c.wa;
                self.positions[b] -= corr * c.wb;
            }
            // Project max-distance & body contacts every other iteration and always on the final
            // iteration, keeping final contact convergence while cutting redundant capsule tests.
            let check_contacts = has_colliders && (iter & 1 == 1 || iter + 1 == iterations);
            let check_bounds = check_contacts || iter + 1 == iterations;
            if check_bounds {
                for &idx in &self.active_vertices {
                    let i = idx as usize;
                    let reference = self.references[i];
                    let mut pos = self.positions[i];
                    let delta = pos - reference;
                    let max = max_dist_scale * self.weights[i];
                    if delta.length_squared() > max * max {
                        pos = reference + delta.normalize_or_zero() * max;
                    }
                    // Contacts take priority over max-distance where constraints conflict. Fixed points stay fixed.
                    if check_contacts {
                        for c in &self.prepared_colliders {
                            if let Some(n) = c.project(&mut pos, reference) {
                                self.contact_normals[i] = n;
                                self.contact_velocities[i] = c.velocity_at(pos);
                            }
                        }
                    }
                    self.positions[i] = pos;
                }
            }
        }
    }
    fn update_velocities(&mut self) {
        let inv_h = 1.0 / CLOTH_STEP;
        let friction = self.settings.friction;
        for &idx in &self.active_vertices {
            let i = idx as usize;
            let mut velocity = (self.positions[i] - self.previous[i]) * inv_h;
            let normal = self.contact_normals[i];
            if normal != Vec3::ZERO {
                velocity = contact_velocity(
                    velocity,
                    normal,
                    self.contact_velocities[i],
                    friction,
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
    #[test]
    fn wind_pushes_free_particles_and_turbulence_varies_across_space_and_time() {
        let s = sheet();
        let refs: Vec<_> = s
            .vertices
            .iter()
            .map(|v| Vec3::from_array(v.position))
            .collect();
        let mut calm = ClothSolver::new(&s, 0).unwrap();
        let mut windy = ClothSolver::new(&s, 0).unwrap();
        let mut windy_repeat = ClothSolver::new(&s, 0).unwrap();
        calm.reset(&refs, &[]);
        windy.reset(&refs, &[]);
        windy_repeat.reset(&refs, &[]);
        let wind = ClothWind {
            direction: Vec3::Z,
            strength: 10.0,
            turbulence: 4.0,
            frequency: 2.0,
        };
        for _ in 0..60 {
            calm.advance(1. / 60., &refs, &[]);
            windy.advance_with_wind(1. / 60., &refs, &[], &[wind]);
            windy_repeat.advance_with_wind(1. / 60., &refs, &[], &[wind]);
        }
        assert_eq!(windy.positions, windy_repeat.positions);
        // Pinned points remain fixed under wind.
        assert_eq!(windy.positions[0], refs[0]);
        assert_eq!(windy.positions[1], refs[1]);
        // Free points blow strongly in the +Z wind direction compared to calm air.
        assert!(windy.positions[2].z > calm.positions[2].z + 0.04);
        assert!(windy.positions[3].z > calm.positions[3].z + 0.04);
        // Spatial & temporal turbulence gives distinct accelerations at different points/times.
        let a0 = wind.sample_acceleration(Vec3::ZERO, 0.0);
        let a1 = wind.sample_acceleration(Vec3::new(0.4, 0.0, 0.0), 0.0);
        let a2 = wind.sample_acceleration(Vec3::ZERO, 0.25);
        assert!(a0.distance(a1) > 0.1);
        assert!(a0.distance(a2) > 0.1);
    }
}
