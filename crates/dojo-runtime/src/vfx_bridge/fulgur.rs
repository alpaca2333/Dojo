//! One channel in axial coordinates (distance along the gap, transverse deflection).
//! Sample by absolute time: seeking and dropped frames never integrate random state.
use bevy::{mesh::VertexAttributeValues, prelude::*};
use dojo_vfx_sim::{eval_scalar_expr, eval_vec3_expr, VfxInstanceSim, VfxPrng};
use glam::Vec3 as GVec3;

const COLS: usize = PROFILE.len() * 2 - 1;

pub(super) fn mesh() -> Mesh {
    let mut indices = Vec::with_capacity(ROWS * (COLS - 1) * 6);
    let mut base = 0u32;
    // Only the breaks between strands matter; their row counts are seed-independent.
    draw(0, 0, |first, _, _, _, _| {
        if !first {
            for j in 0..COLS as u32 - 1 {
                let b = base + j;
                let a = b - COLS as u32;
                indices.extend([a, b, a + 1, a + 1, b, b + 1]);
            }
        }
        base += COLS as u32;
    });
    debug_assert_eq!(base as usize, ROWS * COLS);
    dojo_render::vfx_particle_batch::colored_strip_mesh(ROWS * COLS, indices)
}

#[derive(PartialEq)]
pub(super) struct Frame {
    seed: u32,
    tick: u32,
    width: f32,
    intensity: f32,
}

impl Frame {
    pub(super) fn resolve(
        sim: &VfxInstanceSim,
        li: usize,
        camera: Quat,
    ) -> Option<(Self, Transform)> {
        let state = &sim.layers[li];
        if !state.active || sim.intensity <= 0. || sim.scale <= 0. {
            return None;
        }
        let props = sim.doc.layers[li].props.as_ref()?;
        let t = state.norm_time;
        let mut rng = VfxPrng::new(sim.seed);
        let mut point = |key: &str, default: GVec3| {
            let p = eval_vec3_expr(props.get(key), t, &sim.params, &mut rng, default);
            let local = state.eval_pos + state.eval_rot * (p * state.eval_scale);
            Vec3::from_array((sim.origin + sim.rotation * (local * sim.scale)).to_array())
        };
        let a = point("start", GVec3::new(-1.6, 2.8, 0.));
        let b = point("end", GVec3::new(1.6, 0.1, 0.));
        let width = eval_scalar_expr(props.get("width"), t, &sim.params, &mut rng, 0.014);
        let length = a.distance(b);
        if !length.is_finite() || length < 1e-4 || width <= 0. {
            return None;
        }
        // Pose a unit strip, so camera motion and rigid tracking need no vertex uploads.
        let x = (b - a) / length;
        let y = (camera * Vec3::Z)
            .cross(x)
            .try_normalize()
            .unwrap_or_else(|| x.any_orthonormal_vector());
        let tr = Transform {
            translation: a,
            rotation: Quat::from_mat3(&Mat3::from_cols(x, y, x.cross(y))),
            scale: Vec3::splat(length),
        };
        Some((
            Self {
                seed: sim.seed,
                tick: (state.local_time * 60.).floor() as u32,
                width: (width * sim.scale / length).min(0.008),
                intensity: sim.intensity,
            },
            tr,
        ))
    }

    pub(super) fn write(&self, mesh: &mut Mesh) {
        let (mut positions, mut colors) = (None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x3(v) if attr.id == Mesh::ATTRIBUTE_POSITION.id => {
                    positions = Some(v)
                }
                VertexAttributeValues::Float32x4(v) if attr.id == Mesh::ATTRIBUTE_COLOR.id => {
                    colors = Some(v)
                }
                _ => {}
            }
        }
        let (positions, colors) = (positions.unwrap(), colors.unwrap());
        let mut k = 0;
        draw(self.seed, self.tick, |_, x, y, radius, energy| {
            for j in 0..COLS {
                let offset = j as i32 - COLS as i32 / 2;
                let (r, rgb) = PROFILE[offset.unsigned_abs() as usize];
                positions[k] = [x, y + offset.signum() as f32 * r * radius * self.width, 0.];
                colors[k] = (Vec3::from_array(rgb) * (energy * self.intensity))
                    .extend(1.)
                    .to_array();
                k += 1;
            }
        });
    }
}

const SPINE: usize = 96;
const ECHO: usize = 29;
const FORK: usize = 20;
const TWIG: usize = 8;
const ROOTS: usize = 5;
const ROWS: usize = 2 * (SPINE + 1) + 3 * (ECHO + 1) + ROOTS * (FORK + TWIG + 2);
const PROFILE: [(f32, [f32; 3]); 5] = [
    (0., [4.6, 6.2, 8.]),
    (0.56, [1.15, 2.35, 4.8]),
    (1.2, [0.13, 0.41, 1.55]),
    (2.6, [0.022, 0.042, 0.24]),
    (5.5, [0., 0., 0.]),
];

#[derive(Clone, Copy, Default)]
struct Point {
    x: f32,
    y: f32,
}

// Irregularly spaced elbows. Reuse the larger elbows through the return stroke,
// but break the smaller ones again as the channel cools.
fn fracture(points: &mut [Point], roughness: f32, rng: &mut VfxPrng) {
    let last = points.len() - 1;
    if last < 2 {
        return;
    }
    let (a, b) = (points[0], points[last]);
    let mid = last / 2;
    let t = rng.range(0.32, 0.68);
    let span = b.x - a.x;
    points[mid] = Point {
        x: a.x + span * t,
        y: a.y + (b.y - a.y) * t + span * roughness * rng.range(-1., 1.),
    };
    let next = (roughness * 1.38).min(0.58);
    fracture(&mut points[..=mid], next, rng);
    fracture(&mut points[mid..], next, rng);
}

fn draw(seed: u32, tick: u32, mut row: impl FnMut(bool, f32, f32, f32, f32)) {
    // Uneven intervals in a 60 Hz clock. No interpolation between unrelated paths.
    let cycle = tick % 40;
    let (strike, age) = match cycle {
        0..=10 => (0, cycle),
        11..=17 => (1, cycle - 11),
        18..=31 => (2, cycle - 18),
        _ => (3, cycle - 32),
    };
    let key = seed ^ (tick / 40 * 4 + strike).wrapping_mul(0x9e3779b9);
    let mut path = VfxPrng::new(key);
    let mut sparks = VfxPrng::new(key ^ (age / 2 + 1).wrapping_mul(0x85ebca6b));
    let pulse = match age {
        0 => 1.42,
        1 => 1.12,
        2 => 0.72,
        3 => 0.48,
        4 if strike != 1 => 1.18,
        5 if strike != 1 => 0.90,
        _ => 0.26 + 0.39 * (-(age as f32 - 5.).max(0.) * 0.32).exp(),
    };
    let mut main = [Point::default(); SPINE + 1];
    main[SPINE].x = 1.;
    fracture(&mut main, 0.082, &mut path);
    // A few sudden lateral steps interrupt the longer runs. Ramp back slowly.
    for j in 0..4 {
        let at = 5 + 20 * j + (path.next_u32() % 14) as usize;
        let jump = path.range(-0.032, 0.032);
        for (k, p) in main[at..at + 14].iter_mut().enumerate() {
            p.y += jump * (1. - k as f32 / 14.);
        }
    }
    for (i, p) in main.iter_mut().enumerate() {
        if i != 0 && i != SPINE {
            p.y += sparks.range(-0.0029, 0.0029);
        }
        // A fast return stroke travels from the contact point towards the source.
        let front = 1. - (age as f32 - 4.) * 0.43;
        let flash = if strike == 1 {
            0.
        } else {
            (1. - (front - p.x).abs() * 3.2).max(0.)
        };
        let heat = (1.14 - 0.51 * p.x + 0.56 * flash) * sparks.range(0.72, 1.23);
        let tip = (p.x.min(1. - p.x) * 44.).min(1.);
        row(
            i == 0,
            p.x,
            p.y,
            heat * (0.42 + 0.41 * pulse) * (0.24 + 0.76 * tip),
            pulse * heat,
        );
    }
    // Diffuse corona: low-pass the centerline, not the narrow white stroke.
    for (i, p) in main.iter().enumerate() {
        let mut y = 0.;
        for k in 0..=6 {
            y += main[(i + k).saturating_sub(3).min(SPINE)].y * [1., 2., 3., 4., 3., 2., 1.][k];
        }
        let tip = (p.x.min(1. - p.x) * 20.).min(1.).sqrt();
        row(
            i == 0,
            p.x,
            p.y + (y / 16. - p.y) * tip,
            (2.4 + 1.4 * pulse) * tip,
            0.041 * pulse * tip,
        );
    }
    // Short splitter channels follow the same bends and weld back onto the spine.
    let side = if path.next_f32() < 0.5 { -1. } else { 1. };
    for j in 0..3 {
        let start = 2 + j * 25 + (path.next_u32() % 14) as usize;
        let offset = side * (1. - 2. * (j % 2) as f32) * path.range(0.011, 0.031);
        for i in 0..=ECHO {
            let p = main[start + i];
            let arc = (i.min(ECHO - i) as f32 / ECHO as f32) * 2.;
            let chord =
                main[start].y + (main[start + ECHO].y - main[start].y) * i as f32 / ECHO as f32;
            let y = p.y + (offset + 0.65 * (chord - p.y) + sparks.range(-0.009, 0.009)) * arc;
            row(i == 0, p.x, y, 0.34, pulse * sparks.range(0.11, 0.48));
        }
    }
    for j in 0..ROOTS {
        let root = main[6 + 15 * j + (path.next_u32() % 11) as usize];
        let sign = if j % 2 == 0 { side } else { -side };
        let reach = path.range(0.075, 0.20).min(0.98 - root.x);
        let mut branch = [root; FORK + 1];
        branch[FORK] = Point {
            x: root.x + reach,
            y: root.y + sign * reach * path.range(0.21, 0.63),
        };
        fracture(&mut branch, 0.25, &mut path);
        let mut twig = [branch[7]; TWIG + 1];
        twig[TWIG] = Point {
            x: twig[0].x + reach * 0.43,
            y: twig[0].y - sign * reach * 0.11,
        };
        fracture(&mut twig, 0.32, &mut path);
        let energy = pulse * pulse * sparks.range(0.27, 0.78);
        for (points, scale) in [(&branch[..], 1.), (&twig[..], 0.54)] {
            for (i, p) in points.iter().enumerate() {
                let taper = 1. - i as f32 / (points.len() - 1) as f32;
                row(
                    i == 0,
                    p.x,
                    p.y,
                    scale * (0.14 + 0.43 * taper),
                    energy * taper * scale,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_topology_and_pinned_channel() {
        for seed in [0, 42, u32::MAX] {
            for tick in 0..120 {
                let mut rows = 0;
                let mut prev = -1.;
                draw(seed, tick, |first, x, y, radius, energy| {
                    assert!(first || x > prev);
                    assert!(y.is_finite() && radius >= 0. && energy >= 0.);
                    if rows == 0 {
                        assert_eq!((x, y), (0., 0.));
                    }
                    if rows == SPINE {
                        assert_eq!((x, y), (1., 0.));
                    }
                    rows += 1;
                    prev = x;
                });
                assert_eq!(rows, ROWS);
            }
        }
    }
}
