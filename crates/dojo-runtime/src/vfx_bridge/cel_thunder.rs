//! High-voltage plasma thunderbolt (`builtin/cel_thunder`) with strict length-invariant density
//! and optional dual-color single-bolt discharge (`midColor` + `secondaryColor`).
//!
//! Renders four layered electric structures in one fixed-topology smooth-UV additive draw call
//! (`builtin://mask/lightningBeam` with pure-white incandescent core strips + saturated per-strand halos):
//! 1. **Taut primary arc** (`~0.18m/seg`) with continuous blinding-white core and alternating dual-color plasma halo.
//! 2. **2 braided splitting-and-rejoining secondary loops** weaving over/under the trunk every `~2.1m`
//!    (Loop 0 in primary color, Loop 1 in secondary color, each with its own razor-thin white core).
//! 3. **Dendritic hairline twigs + secondary sub-twigs** sprouting off trunk & loop elbows (`~0.85m` spacing),
//!    inheriting the color of the parent elbow.
//! 4. **Floating ionization micro-sparks** alternating primary/secondary colors (`~2.8 flecks/m`).
//!
//! All spatial wavelengths, amplitudes, loop spans, twig spacing, and widths are evaluated strictly in
//! world meters (`Transform::scale == Vec3::ONE`), so short (`1.5m`) and long (`20m`) bolts keep the
//! exact same visual density, kink sharpness, and glow proportions.
use bevy::{mesh::VertexAttributeValues, prelude::*};
use dojo_schema::parse_hex_color_srgb;
use dojo_vfx_sim::{eval_scalar_expr, eval_vec3_expr, VfxInstanceSim, VfxParamMap, VfxPrng};
use glam::Vec3 as GVec3;
use std::f32::consts::PI;

const COLS: usize = 2; // Smooth UV-mapped plasma ribbon: left edge (u=0) -> right edge (u=1)

const MAX_MAIN_PTS: usize = 128; // ~0.18m/seg up to ~22m
const LOOP_COUNT: usize = 2;
const MAX_LOOP_PTS: usize = 96; // Braided secondary loops rejoining the trunk
const MAX_TWIGS: usize = 14;
const TWIG_PTS: usize = 8;
const MAX_SUBTWIGS: usize = 10;
const SUBTWIG_PTS: usize = 5;
const MAX_FLECKS: usize = 36; // Floating ionization micro-spark quads

// Main trunk + 2 braided loops each draw a saturated colored halo strip + a concentric pure-white core strip.
const STRAND_ROWS: usize = 2 * MAX_MAIN_PTS
    + 2 * LOOP_COUNT * MAX_LOOP_PTS
    + MAX_TWIGS * TWIG_PTS
    + MAX_SUBTWIGS * SUBTWIG_PTS;
const TOTAL_VERTS: usize = STRAND_ROWS * COLS + MAX_FLECKS * 4;

/// Target world-space length per main arc segment (meters) for length-invariant kink density.
const TARGET_MAIN_SEG_M: f32 = 0.18;
/// Target world-space length per braided secondary loop segment (meters).
const TARGET_LOOP_SEG_M: f32 = 0.22;
/// Target world-space spacing between dendritic hairline twigs (meters).
const TARGET_TWIG_SPACING_M: f32 = 0.85;
/// Target world-space floating ionization sparks per meter of bolt.
const TARGET_FLECKS_PER_M: f32 = 2.8;
/// World-meter alternation period when a single bolt carries two plasma colors.
const DUAL_COLOR_BAND_M: f32 = 1.55;

pub(super) fn mesh() -> Mesh {
    let mut indices = Vec::with_capacity(STRAND_ROWS * 6 + MAX_FLECKS * 6);
    let mut base = 0u32;
    let mut add_strip = |len: usize| {
        for r in 0..len {
            if r > 0 {
                let b = base;
                let a = b - 2;
                indices.extend([a, b, a + 1, b, b + 1, a + 1]);
            }
            base += 2;
        }
    };
    // Main trunk: colored halo + blinding pure-white core
    add_strip(MAX_MAIN_PTS);
    add_strip(MAX_MAIN_PTS);
    // Braided secondary loops: colored halo + slim white core each
    for _ in 0..LOOP_COUNT {
        add_strip(MAX_LOOP_PTS);
        add_strip(MAX_LOOP_PTS);
    }
    for _ in 0..MAX_TWIGS {
        add_strip(TWIG_PTS);
    }
    for _ in 0..MAX_SUBTWIGS {
        add_strip(SUBTWIG_PTS);
    }
    for _ in 0..MAX_FLECKS {
        let q = base;
        indices.extend([q, q + 1, q + 2, q + 2, q + 1, q + 3]);
        base += 4;
    }
    debug_assert_eq!(base as usize, TOTAL_VERTS);

    let mut mesh = dojo_render::vfx_particle_batch::colored_strip_mesh(TOTAL_VERTS, indices);
    // Strands use smooth U in [0, 1] at V=0.5 (full beam profile);
    // micro-spark quads use (0,0)..(1,1) so V-taper rounds them into glowing plasma flecks.
    if let Some(VertexAttributeValues::Float32x2(uvs)) = mesh.attribute_mut(Mesh::ATTRIBUTE_UV_0) {
        let mut v = 0usize;
        for _ in 0..STRAND_ROWS {
            uvs[v] = [0.0, 0.5];
            uvs[v + 1] = [1.0, 0.5];
            v += 2;
        }
        for _ in 0..MAX_FLECKS {
            uvs[v] = [0.0, 0.0];
            uvs[v + 1] = [1.0, 0.0];
            uvs[v + 2] = [0.0, 1.0];
            uvs[v + 3] = [1.0, 1.0];
            v += 4;
        }
        debug_assert_eq!(v, TOTAL_VERTS);
    }
    mesh
}

#[derive(PartialEq)]
pub(super) struct Frame {
    seed: u32,
    tick: u32,
    length_cm: u32,
    width_mm: u32,
    jag_scale_q: u32,
    energy_q: u32,
    pinch_q: u32,
    primary_rgb_q: [u16; 3],
    secondary_rgb_q: [u16; 3],
    dual_color: bool,
}

#[inline]
fn smooth(t: f32) -> f32 {
    let x = t.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

fn resolve_linear_rgb(
    props: &serde_json::Value,
    key: &str,
    params: &VfxParamMap,
    default_hex: &str,
    fallback_srgb: [f32; 3],
) -> Option<[f32; 3]> {
    let raw = props.get(key).and_then(|v| v.as_str())?;
    let resolved = if let Some(pname) = raw.strip_prefix("$param.") {
        params
            .get(pname)
            .and_then(|v| v.as_str())
            .unwrap_or(default_hex)
    } else {
        raw
    };
    let srgb = parse_hex_color_srgb(resolved, fallback_srgb);
    let lin = Color::srgb(srgb[0], srgb[1], srgb[2]).to_linear();
    Some([lin.red, lin.green, lin.blue])
}

#[inline]
fn quantize_rgb(rgb: [f32; 3]) -> [u16; 3] {
    [
        (rgb[0].clamp(0.0, 8.0) * 1000.0).round() as u16,
        (rgb[1].clamp(0.0, 8.0) * 1000.0).round() as u16,
        (rgb[2].clamp(0.0, 8.0) * 1000.0).round() as u16,
    ]
}

#[inline]
fn dequantize_rgb(q: [u16; 3]) -> [f32; 3] {
    [q[0] as f32 * 0.001, q[1] as f32 * 0.001, q[2] as f32 * 0.001]
}

#[inline]
fn mix_rgb(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    let s = t.clamp(0.0, 1.0);
    [
        a[0] + (b[0] - a[0]) * s,
        a[1] + (b[1] - a[1]) * s,
        a[2] + (b[2] - a[2]) * s,
    ]
}

/// Deterministic signed hash in `[-1.0, 1.0]` for integer world-meter lattice cell `k`.
#[inline]
fn lattice_signed(seed: u32, k: i32) -> f32 {
    let mut h = seed ^ (k as u32).wrapping_mul(0x9e37_79b1);
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    (h as f32 / u32::MAX as f32) * 2.0 - 1.0
}

/// Piecewise-linear world-meter angular noise (produces crisp jagged lightning bends).
#[inline]
fn angular_noise_m(x_m: f32, wavelength_m: f32, seed: u32) -> f32 {
    let p = x_m / wavelength_m;
    let i = p.floor() as i32;
    let f = p - i as f32;
    let a = lattice_signed(seed, i);
    let b = lattice_signed(seed, i + 1);
    a + (b - a) * f
}

/// Multi-scale world-meter primary trunk offset: sleek, taut, dense organic kinks.
/// Peak excursion stays tightly focused (`<= 0.25m`) at any bolt length.
#[inline]
fn trunk_deflection_m(
    x_m: f32,
    length: f32,
    jag_scale: f32,
    anchor_seed: u32,
    tick_seed: u32,
) -> f32 {
    let pin_m = (length * 0.16).min(0.65).max(0.10);
    let env = smooth(x_m / pin_m) * smooth((length - x_m) / pin_m);
    let macro_drift = angular_noise_m(x_m, 2.30, anchor_seed ^ 0x1357_9bdf) * 0.105;
    let mid_elbows = angular_noise_m(x_m, 0.72, tick_seed ^ 0x2468_ace1) * 0.088;
    let fine_kinks = angular_noise_m(x_m, 0.22, tick_seed ^ 0x7f4a_7c15) * 0.042;
    let raw = (macro_drift + mid_elbows + fine_kinks) * jag_scale;
    let cap = (length * 0.16).min(0.25);
    (raw * env).clamp(-cap, cap)
}

/// Evaluates world-meter dual-color blend factor `0.0` (primary) .. `1.0` (secondary) along the trunk.
#[inline]
fn dual_color_mix_m(x_m: f32, seed: u32) -> f32 {
    let phase = x_m / DUAL_COLOR_BAND_M * PI + angular_noise_m(x_m, 0.9, seed ^ 0x55aa_33cc) * 0.55;
    let wave = 0.5 + 0.5 * phase.sin();
    // Crisp energetic transition between blue and red zones without muddy grey midpoints.
    smooth((wave - 0.30) / 0.40)
}

impl Frame {
    pub(super) fn resolve(
        sim: &VfxInstanceSim,
        li: usize,
        camera: Quat,
    ) -> Option<(Self, Transform)> {
        let state = &sim.layers[li];
        if !state.active || sim.intensity <= 0.0 || sim.scale <= 0.0 {
            return None;
        }
        let props = sim.doc.layers[li].props.as_ref()?;
        let t = state.norm_time.clamp(0.0, 1.0);
        let mut rng = VfxPrng::new(sim.seed);
        let mut point = |key: &str, default: GVec3| {
            let p = eval_vec3_expr(props.get(key), t, &sim.params, &mut rng, default);
            let local = state.eval_pos + state.eval_rot * (p * state.eval_scale);
            Vec3::from_array((sim.origin + sim.rotation * (local * sim.scale)).to_array())
        };
        let a = point("start", GVec3::new(0.35, 11.5, -0.20));
        let b = point("end", GVec3::new(0.0, 0.04, 0.0));
        let raw_width = eval_scalar_expr(props.get("width"), t, &sim.params, &mut rng, 0.16);
        let raw_jag = eval_scalar_expr(props.get("jaggedness"), t, &sim.params, &mut rng, 1.0);
        let seed_offset = eval_scalar_expr(props.get("seedOffset"), t, &sim.params, &mut rng, 0.0)
            .round() as i64 as u32;
        let length = a.distance(b);
        if !length.is_finite() || length < 0.05 || raw_width <= 0.0 {
            return None;
        }

        // Crisp high-voltage flicker cadence (~24 Hz): scorching strike -> re-strike pulse -> crisp pinch.
        let tick = (state.local_time * 24.0).floor() as u32;
        let flicker = if t < 0.14 {
            1.30
        } else if (0.28..0.40).contains(&t) {
            1.12
        } else if (0.52..0.60).contains(&t) {
            0.90
        } else {
            (1.0 - smooth((t - 0.38) / 0.62)).max(0.0) * 0.94
        };
        let pinch = (1.0 - smooth((t - 0.40) / 0.60)).powf(1.20);
        let energy = flicker * sim.intensity;
        if pinch <= 0.02 || energy <= 0.02 {
            return None;
        }

        // True world-meter local frame (`scale = Vec3::ONE`): bolt length never stretches/crushes detail.
        let x = (b - a) / length;
        let y = (camera * Vec3::Z)
            .cross(x)
            .try_normalize()
            .unwrap_or_else(|| x.any_orthonormal_vector());
        let tr = Transform {
            translation: a,
            rotation: Quat::from_mat3(&Mat3::from_cols(x, y, x.cross(y))),
            scale: Vec3::ONE,
        };

        let jag_scale = if raw_jag < 0.35 {
            (raw_jag * 6.5).clamp(0.35, 1.8)
        } else {
            raw_jag.clamp(0.25, 2.2)
        } * sim.scale.clamp(0.5, 2.0);
        let width_m = (raw_width * sim.scale).min(length * 0.14).max(0.025);

        // Resolve primary & optional secondary linear plasma colors from layer props.
        let default_blue = Color::srgb(0.08, 0.35, 1.0).to_linear();
        let primary_rgb = resolve_linear_rgb(
            props,
            "midColor",
            &sim.params,
            "#1458ff",
            [0.08, 0.35, 1.0],
        )
        .unwrap_or([default_blue.red, default_blue.green, default_blue.blue]);
        let secondary_opt = resolve_linear_rgb(
            props,
            "secondaryColor",
            &sim.params,
            "#ff2424",
            [1.0, 0.14, 0.14],
        );
        let dual_color = secondary_opt.is_some();
        let secondary_rgb = secondary_opt.unwrap_or(primary_rgb);

        Some((
            Self {
                seed: sim.seed ^ seed_offset.wrapping_mul(0x9e37_79b1),
                tick,
                length_cm: (length * 100.0).round() as u32,
                width_mm: (width_m * 1000.0).round() as u32,
                jag_scale_q: (jag_scale * 100.0).round() as u32,
                energy_q: (energy * 100.0).round() as u32,
                pinch_q: (pinch * 100.0).round() as u32,
                primary_rgb_q: quantize_rgb(primary_rgb),
                secondary_rgb_q: quantize_rgb(secondary_rgb),
                dual_color,
            },
            tr,
        ))
    }

    pub(super) fn write(&self, mesh: &mut Mesh) {
        let (mut positions, mut colors) = (None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x3(v) if attr.id == Mesh::ATTRIBUTE_POSITION.id => {
                    positions = Some(v);
                }
                VertexAttributeValues::Float32x4(v) if attr.id == Mesh::ATTRIBUTE_COLOR.id => {
                    colors = Some(v);
                }
                _ => {}
            }
        }
        let (positions, colors) = (positions.unwrap(), colors.unwrap());

        let length = (self.length_cm as f32) * 0.01;
        let width_m = (self.width_mm as f32) * 0.001;
        let jag_scale = (self.jag_scale_q as f32) * 0.01;
        let energy = (self.energy_q as f32) * 0.01;
        let pinch = (self.pinch_q as f32) * 0.01;
        let primary_rgb = dequantize_rgb(self.primary_rgb_q);
        let secondary_rgb = dequantize_rgb(self.secondary_rgb_q);

        // Controlled HDR gain so deep electric blue & crimson red halos stay richly saturated under ACES.
        const HALO_GAIN: f32 = 3.2;
        const CORE_GAIN: f32 = 3.6;

        let anchor_seed = self.seed ^ 0x517c_c1b7;
        let tick_seed = self.seed ^ (self.tick.wrapping_add(1)).wrapping_mul(0x9e37_79b9);

        // 1. Primary high-voltage arc: one unified blinding-white core + dual-color plasma halo.
        let main_segs = (length / TARGET_MAIN_SEG_M)
            .round()
            .clamp(7.0, (MAX_MAIN_PTS - 1) as f32) as usize;
        let main_pts = main_segs + 1;
        let seg_m = length / main_segs as f32;

        let mut main = [Vec2::ZERO; MAX_MAIN_PTS];
        let mut main_w = [0.0f32; MAX_MAIN_PTS];
        let mut main_core_w = [0.0f32; MAX_MAIN_PTS];
        let mut main_halo_col = [[0.0f32; 4]; MAX_MAIN_PTS];
        let mut main_core_col = [[0.0f32; 4]; MAX_MAIN_PTS];
        let mut main_tint = [[0.0f32; 3]; MAX_MAIN_PTS];

        for i in 0..main_pts {
            let u = i as f32 / main_segs as f32;
            let x_m = if i == 0 {
                0.0
            } else if i == main_segs {
                length
            } else {
                let jitter = lattice_signed(tick_seed ^ 0x3333_5555, i as i32) * 0.28 * seg_m;
                (i as f32 * seg_m + jitter).clamp(seg_m * 0.22, length - seg_m * 0.22)
            };
            let y_m = if i == 0 || i == main_segs {
                0.0
            } else {
                trunk_deflection_m(x_m, length, jag_scale, anchor_seed, tick_seed)
            };
            main[i] = Vec2::new(x_m, y_m);

            let swell =
                0.80 + 0.44 * (0.5 + 0.5 * angular_noise_m(x_m, 0.90, tick_seed ^ 0x61c8_8647));
            let taper = 1.06 - 0.30 * u.powf(1.3);
            let w = width_m * pinch * swell * taper;
            main_w[i] = w;
            main_core_w[i] = w * 0.25;

            let tint = if self.dual_color {
                mix_rgb(primary_rgb, secondary_rgb, dual_color_mix_m(x_m, tick_seed))
            } else {
                primary_rgb
            };
            main_tint[i] = tint;
            let h_gain = energy * HALO_GAIN * (0.94 + 0.16 * swell);
            main_halo_col[i] = [tint[0] * h_gain, tint[1] * h_gain, tint[2] * h_gain, 1.0];
            let c_gain = energy * CORE_GAIN * (0.92 + 0.14 * swell);
            main_core_col[i] = [c_gain, c_gain, c_gain * 1.02, 1.0];
        }

        let mut cursor = 0usize;
        write_smooth_strand(
            &main[..main_pts],
            &main_w[..main_pts],
            &main_halo_col[..main_pts],
            MAX_MAIN_PTS,
            positions,
            colors,
            &mut cursor,
        );
        write_smooth_strand(
            &main[..main_pts],
            &main_core_w[..main_pts],
            &main_core_col[..main_pts],
            MAX_MAIN_PTS,
            positions,
            colors,
            &mut cursor,
        );

        // 2. Two braided splitting-and-rejoining secondary loops:
        // Loop 0 in primary color (e.g. Electric Blue), Loop 1 in secondary color (e.g. Crimson Red),
        // wrapping tightly around the single main bolt and rejoining every ~2.1m!
        let loop_segs = (length / TARGET_LOOP_SEG_M)
            .round()
            .clamp(6.0, (MAX_LOOP_PTS - 1) as f32) as usize;
        let loop_pts = loop_segs + 1;
        let l_seg_m = length / loop_segs as f32;

        let mut saved_loops = [[Vec2::ZERO; MAX_LOOP_PTS]; LOOP_COUNT];
        let loop_tints = [primary_rgb, secondary_rgb];
        for l in 0..LOOP_COUNT {
            let l_seed = tick_seed ^ if l == 0 { 0x3c6e_f372 } else { 0xa5a5_5a5a };
            let span_m = if l == 0 { 2.35 } else { 1.92 };
            let phase = if l == 0 { 0.35 } else { 1.95 };
            let arch_m = (if l == 0 { 0.25 } else { 0.23 } * jag_scale).min(length * 0.18);
            let pin_m = (length * 0.18).min(0.60).max(0.10);
            let tint = loop_tints[l];

            let mut pts = [Vec2::ZERO; MAX_LOOP_PTS];
            let mut ws = [0.0f32; MAX_LOOP_PTS];
            let mut core_ws = [0.0f32; MAX_LOOP_PTS];
            let mut halo_cols = [[0.0f32; 4]; MAX_LOOP_PTS];
            let mut core_cols = [[0.0f32; 4]; MAX_LOOP_PTS];
            let base_w = width_m * pinch * if l == 0 { 0.56 } else { 0.54 };

            for i in 0..loop_pts {
                let x_m = if i == 0 {
                    0.0
                } else if i == loop_segs {
                    length
                } else {
                    let jitter = lattice_signed(l_seed ^ 0x19a3_71b5, i as i32) * 0.24 * l_seg_m;
                    (i as f32 * l_seg_m + jitter).clamp(l_seg_m * 0.22, length - l_seg_m * 0.22)
                };
                let trunk_y = if i == 0 || i == loop_segs {
                    0.0
                } else {
                    trunk_deflection_m(x_m, length, jag_scale, anchor_seed, tick_seed)
                };
                let end_env = smooth(x_m / pin_m) * smooth((length - x_m) / pin_m);
                let cell_phase = x_m / span_m * PI + phase;
                let cell_idx = (cell_phase / PI).floor() as i32;
                let cell_sign = if (cell_idx + l as i32) % 2 == 0 { 1.0 } else { -1.0 };
                let loop_arch = cell_phase.sin().abs().powf(0.72);
                let cell_scale = 0.72 + 0.48 * (0.5 + 0.5 * lattice_signed(l_seed, cell_idx));
                let kink = angular_noise_m(x_m, 0.42, l_seed ^ 0x2222_4444) * 0.085 * jag_scale
                    + angular_noise_m(x_m, 0.16, l_seed ^ 0x6666_8888) * 0.036 * jag_scale;

                let y_m = trunk_y
                    + (cell_sign * arch_m * cell_scale * loop_arch
                        + kink * (0.35 + 0.65 * loop_arch))
                        * end_env;
                pts[i] = Vec2::new(x_m, y_m);
                saved_loops[l][i] = pts[i];

                let w = base_w * (0.74 + 0.40 * loop_arch);
                ws[i] = w;
                core_ws[i] = w * 0.22;
                let e = energy * (0.78 + 0.22 * loop_arch);
                let h = e * HALO_GAIN * 0.92;
                halo_cols[i] = [tint[0] * h, tint[1] * h, tint[2] * h, 0.94];
                let c = e * CORE_GAIN * 0.56;
                core_cols[i] = [c, c, c, 0.90];
            }

            write_smooth_strand(
                &pts[..loop_pts],
                &ws[..loop_pts],
                &halo_cols[..loop_pts],
                MAX_LOOP_PTS,
                positions,
                colors,
                &mut cursor,
            );
            write_smooth_strand(
                &pts[..loop_pts],
                &core_ws[..loop_pts],
                &core_cols[..loop_pts],
                MAX_LOOP_PTS,
                positions,
                colors,
                &mut cursor,
            );
        }

        // 3. Dendritic hairline twigs sprouting off trunk & outer braided loop elbows (~1 per 0.85m).
        let active_twigs = if length < 0.7 {
            0
        } else {
            ((length / TARGET_TWIG_SPACING_M).round() as usize).clamp(2, MAX_TWIGS)
        };
        let mut twig_rng = VfxPrng::new(tick_seed ^ 0x4f1b_bcdb);

        let mut sub_roots: [(Vec2, f32, f32, f32, [f32; 3]); MAX_SUBTWIGS] =
            [(Vec2::ZERO, 1.0, 0.0, 0.0, primary_rgb); MAX_SUBTWIGS];
        let mut sub_count = 0usize;

        for t_idx in 0..MAX_TWIGS {
            if t_idx >= active_twigs {
                write_hidden_strand(TWIG_PTS, positions, colors, &mut cursor);
                continue;
            }
            let frac = ((t_idx as f32 + twig_rng.range(0.18, 0.82)) / active_twigs as f32)
                .clamp(0.05, 0.93);
            let (root, tint) = if t_idx % 2 == 0 {
                let li = (t_idx / 2) % LOOP_COUNT;
                let idx =
                    ((frac * (loop_pts - 1) as f32).round() as usize).clamp(1, loop_pts - 2);
                (saved_loops[li][idx], loop_tints[li])
            } else {
                let idx =
                    ((frac * (main_pts - 1) as f32).round() as usize).clamp(1, main_pts - 2);
                (main[idx], main_tint[idx])
            };
            let dir_sign = if root.y.abs() > 0.04 {
                root.y.signum()
            } else if t_idx % 2 == 0 {
                1.0
            } else {
                -1.0
            };
            let axial_dir = if twig_rng.next_f32() < 0.72 { 1.0 } else { -1.0 };

            let reach_m = twig_rng.range(0.36, 0.92).min(length * 0.42);
            let lateral_m = twig_rng.range(0.18, 0.46).min(reach_m * 0.78);
            let f_segs = ((reach_m / 0.13).round() as usize).clamp(3, TWIG_PTS - 1);
            let f_pts = f_segs + 1;

            let mut pts = [Vec2::ZERO; TWIG_PTS];
            let mut ws = [0.0f32; TWIG_PTS];
            let mut cols = [[0.0f32; 4]; TWIG_PTS];
            pts[0] = root;
            let root_w = width_m * pinch * twig_rng.range(0.24, 0.36);
            ws[0] = root_w;
            let e0 = energy * twig_rng.range(0.75, 1.05) * HALO_GAIN;
            // Subtle white lift keeps ultra-thin twigs razor-bright while preserving pure red/blue hue.
            let lift = e0 * 0.16;
            cols[0] = [
                tint[0] * e0 + lift,
                tint[1] * e0 + lift,
                tint[2] * e0 + lift,
                0.95,
            ];

            let f_seed = tick_seed ^ (t_idx as u32 + 1).wrapping_mul(0x27d4_eb2d);
            for i in 1..f_pts {
                let u = i as f32 / f_segs as f32;
                let d_m = u * reach_m;
                let x_m = (root.x + axial_dir * d_m).clamp(0.02, length - 0.02);
                let kink = angular_noise_m(d_m, 0.18, f_seed) * (0.085 * jag_scale);
                let y_m = root.y + dir_sign * lateral_m * u.powf(0.88) + kink;
                pts[i] = Vec2::new(x_m, y_m);
                ws[i] = root_w * (1.0 - 0.84 * u).max(0.06);
                let fade = (1.0 - 0.82 * u * u).max(0.0);
                let lf = lift * fade * (1.0 - 0.6 * u);
                cols[i] = [
                    tint[0] * e0 * fade + lf,
                    tint[1] * e0 * fade + lf,
                    tint[2] * e0 * fade + lf,
                    0.94 * fade,
                ];
            }

            if sub_count < MAX_SUBTWIGS
                && f_pts >= 4
                && (t_idx % 2 == 0 || twig_rng.next_f32() < 0.45)
            {
                let mid_i = (f_pts / 2).min(f_pts - 2);
                sub_roots[sub_count] = (pts[mid_i], dir_sign, axial_dir, reach_m * 0.48, tint);
                sub_count += 1;
            }

            write_smooth_strand(
                &pts[..f_pts],
                &ws[..f_pts],
                &cols[..f_pts],
                TWIG_PTS,
                positions,
                colors,
                &mut cursor,
            );
        }

        // 4. Secondary sub-twigs inheriting parent twig color.
        for s_idx in 0..MAX_SUBTWIGS {
            if s_idx >= sub_count {
                write_hidden_strand(SUBTWIG_PTS, positions, colors, &mut cursor);
                continue;
            }
            let (root, dir_sign, axial_dir, reach_m, tint) = sub_roots[s_idx];
            let mut pts = [Vec2::ZERO; SUBTWIG_PTS];
            let mut ws = [0.0f32; SUBTWIG_PTS];
            let mut cols = [[0.0f32; 4]; SUBTWIG_PTS];
            pts[0] = root;
            let root_w = width_m * pinch * 0.19;
            ws[0] = root_w;
            let e0 = energy * 0.72 * HALO_GAIN;
            let lift = e0 * 0.12;
            cols[0] = [
                tint[0] * e0 + lift,
                tint[1] * e0 + lift,
                tint[2] * e0 + lift,
                0.88,
            ];

            let s_seed = tick_seed ^ (s_idx as u32 + 37).wrapping_mul(0x85eb_ca6b);
            let branch_sign = if s_idx % 2 == 0 {
                dir_sign
            } else {
                -dir_sign * 0.6
            };
            let lateral_m = reach_m * twig_rng.range(0.45, 0.85);
            for i in 1..SUBTWIG_PTS {
                let u = i as f32 / (SUBTWIG_PTS - 1) as f32;
                let d_m = u * reach_m;
                let x_m = (root.x + axial_dir * d_m * 0.85).clamp(0.02, length - 0.02);
                let kink = angular_noise_m(d_m, 0.14, s_seed) * (0.05 * jag_scale);
                let y_m = root.y + branch_sign * lateral_m * u + kink;
                pts[i] = Vec2::new(x_m, y_m);
                ws[i] = root_w * (1.0 - 0.85 * u).max(0.04);
                let fade = (1.0 - 0.90 * u).max(0.0);
                cols[i] = [
                    tint[0] * e0 * fade,
                    tint[1] * e0 * fade,
                    tint[2] * e0 * fade,
                    0.84 * fade,
                ];
            }

            write_smooth_strand(
                &pts,
                &ws,
                &cols,
                SUBTWIG_PTS,
                positions,
                colors,
                &mut cursor,
            );
        }

        // 5. Floating ionization micro-sparks alternating primary/secondary colors (~2.8 flecks/m).
        let active_flecks = ((length * TARGET_FLECKS_PER_M).round() as usize).clamp(3, MAX_FLECKS);
        let mut fleck_rng = VfxPrng::new(tick_seed ^ 0x91e1_0da5);
        for f_idx in 0..MAX_FLECKS {
            if f_idx >= active_flecks {
                for _ in 0..4 {
                    positions[cursor] = [0.0, 0.0, 0.0];
                    colors[cursor] = [0.0, 0.0, 0.0, 0.0];
                    cursor += 1;
                }
                continue;
            }
            let x_m = fleck_rng.range(0.06, 0.94) * length;
            let trunk_y = trunk_deflection_m(x_m, length, jag_scale, anchor_seed, tick_seed);
            let side = if f_idx % 2 == 0 { 1.0 } else { -1.0 };
            let off_y = side * fleck_rng.range(0.14, 0.46) * jag_scale.clamp(0.6, 1.4);
            let center = Vec2::new(x_m, trunk_y + off_y);
            let ang = fleck_rng.range(-0.65, 0.65);
            let dir = Vec2::new(ang.cos(), ang.sin());
            let perp = Vec2::new(-dir.y, dir.x);
            let half_len = fleck_rng.range(0.022, 0.062) * pinch.max(0.35);
            let half_w = fleck_rng.range(0.014, 0.028) * pinch.max(0.35);

            let p0 = center - dir * half_len - perp * half_w;
            let p1 = center - dir * half_len + perp * half_w;
            let p2 = center + dir * half_len - perp * half_w;
            let p3 = center + dir * half_len + perp * half_w;
            let tint = if f_idx % 2 == 0 {
                primary_rgb
            } else {
                secondary_rgb
            };
            let fe = energy * fleck_rng.range(0.85, 1.35) * HALO_GAIN;
            let lift = fe * 0.25;
            let col = [
                tint[0] * fe + lift,
                tint[1] * fe + lift,
                tint[2] * fe + lift,
                0.96,
            ];

            positions[cursor] = [p0.x, p0.y, 0.0];
            positions[cursor + 1] = [p1.x, p1.y, 0.0];
            positions[cursor + 2] = [p2.x, p2.y, 0.0];
            positions[cursor + 3] = [p3.x, p3.y, 0.0];
            colors[cursor] = col;
            colors[cursor + 1] = col;
            colors[cursor + 2] = col;
            colors[cursor + 3] = col;
            cursor += 4;
        }

        debug_assert_eq!(cursor, TOTAL_VERTS);
    }
}

#[inline]
fn seg_normal(a: Vec2, b: Vec2) -> Vec2 {
    let d = (b - a).normalize_or(Vec2::X);
    Vec2::new(-d.y, d.x)
}

fn write_hidden_strand(
    rows: usize,
    positions: &mut [[f32; 3]],
    colors: &mut [[f32; 4]],
    cursor: &mut usize,
) {
    for _ in 0..(rows * COLS) {
        positions[*cursor] = [0.0, 0.0, 0.0];
        colors[*cursor] = [0.0, 0.0, 0.0, 0.0];
        *cursor += 1;
    }
}

fn write_smooth_strand(
    pts: &[Vec2],
    widths: &[f32],
    cols: &[[f32; 4]],
    capacity_rows: usize,
    positions: &mut [[f32; 3]],
    colors: &mut [[f32; 4]],
    cursor: &mut usize,
) {
    let n = pts.len();
    for i in 0..n {
        let miter = if i == 0 {
            seg_normal(pts[0], pts[1])
        } else if i == n - 1 {
            seg_normal(pts[n - 2], pts[n - 1])
        } else {
            let n0 = seg_normal(pts[i - 1], pts[i]);
            let n1 = seg_normal(pts[i], pts[i + 1]);
            let sum = (n0 + n1).normalize_or(n0);
            let denom = sum.dot(n0).max(0.60);
            sum * (1.0 / denom).min(1.45)
        };

        let p = pts[i];
        let w = widths[i];
        let p_l = p - miter * w;
        let p_r = p + miter * w;
        positions[*cursor] = [p_l.x, p_l.y, 0.0];
        positions[*cursor + 1] = [p_r.x, p_r.y, 0.0];
        colors[*cursor] = cols[i];
        colors[*cursor + 1] = cols[i];
        *cursor += 2;
    }
    let end_p = pts[n - 1];
    for _ in n..capacity_rows {
        positions[*cursor] = [end_p.x, end_p.y, 0.0];
        positions[*cursor + 1] = [end_p.x, end_p.y, 0.0];
        colors[*cursor] = [0.0, 0.0, 0.0, 0.0];
        colors[*cursor + 1] = [0.0, 0.0, 0.0, 0.0];
        *cursor += 2;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cel_thunder_keeps_constant_density_across_short_medium_and_long_bolts() {
        let mut m = mesh();
        for length_cm in [180u32, 1050u32, 1800u32] {
            let frame = Frame {
                seed: 12345,
                tick: 1,
                length_cm,
                width_mm: 160,
                jag_scale_q: 100,
                energy_q: 135,
                pinch_q: 100,
                primary_rgb_q: [20, 710, 1000],
                secondary_rgb_q: [1000, 18, 18],
                dual_color: true,
            };
            frame.write(&mut m);
            let Some(VertexAttributeValues::Float32x3(pos)) = m.attribute(Mesh::ATTRIBUTE_POSITION)
            else {
                panic!("missing positions");
            };
            assert_eq!(pos.len(), TOTAL_VERTS);
            assert!(pos.iter().all(|p| p[0].is_finite() && p[1].is_finite()));

            let length = length_cm as f32 * 0.01;
            let expected_segs = (length / TARGET_MAIN_SEG_M)
                .round()
                .clamp(7.0, (MAX_MAIN_PTS - 1) as f32) as usize;
            let end_l = pos[expected_segs * 2];
            let end_r = pos[expected_segs * 2 + 1];
            let end_mid_x = 0.5 * (end_l[0] + end_r[0]);
            assert!((end_mid_x - length).abs() < 0.05);

            let max_abs_y = (0..=expected_segs)
                .map(|r| 0.5 * (pos[r * 2][1] + pos[r * 2 + 1][1]).abs())
                .fold(0.0f32, f32::max);
            assert!(
                max_abs_y < 0.28,
                "bolt length {length}m deflected too wide: {max_abs_y}m"
            );
        }
    }
}
