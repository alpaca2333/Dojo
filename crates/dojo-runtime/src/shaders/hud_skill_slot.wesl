import bevy_ui_render::ui_vertex_output::UiVertexOutput;

const TAU: f32 = 6.28318530718;
const INV_SQRT2: f32 = 0.70710678118;

struct HudSkillSlotUniform {
    accent: vec4<f32>,
    frame_top: vec4<f32>,
    frame_bot: vec4<f32>,
    // x: cd_fraction (0..1), y: ready_flash (0..1), z: active (0/1), w: low_resource (0/1)
    params0: vec4<f32>,
    // x: chamfer_px, y: border_px, z: icon_inset_px, w: in_cooldown (0/1)
    params1: vec4<f32>,
};

@group(1) @binding(0)
var<uniform> mat: HudSkillSlotUniform;
@group(1) @binding(1)
var icon_tex: texture_2d<f32>;
@group(1) @binding(2)
var icon_sampler: sampler;

fn sd_chamfer_box(p: vec2<f32>, h: vec2<f32>, c: f32) -> f32 {
    let q = abs(p);
    let d_box = max(q.x - h.x, q.y - h.y);
    let d_diag = (q.x + q.y - (h.x + h.y - c)) * INV_SQRT2;
    return max(d_box, d_diag);
}

/// Projects point `p` onto the chamfered octagon perimeter and returns normalized
/// clockwise progress `[0, 1)` starting from 12 o'clock `(0, -h.y)`.
fn chamfer_perimeter_t(p: vec2<f32>, h: vec2<f32>, c: f32) -> f32 {
    let a = max(0.01, h.x - c);
    let b = max(0.01, h.y - c);
    let diag = c * 1.41421356;
    let total = 4.0 * a + 4.0 * b + 4.0 * diag;

    // Clockwise from top-center (0, -h.y)
    let ang = atan2(p.x, -p.y);
    let cw = select(ang, ang + TAU, ang < 0.0);

    // Corner ray angles for the 8 vertices clockwise from top-center
    let a0 = atan2(a, h.y);
    let a1 = atan2(h.x, b);
    let a2 = atan2(h.x, -b);
    let a3 = atan2(a, -h.y);
    let a4 = TAU - a3;
    let a5 = TAU - a2;
    let a6 = TAU - a1;
    let a7 = TAU - a0;

    let s0 = a;
    let s1 = s0 + diag;
    let s2 = s1 + 2.0 * b;
    let s3 = s2 + diag;
    let s4 = s3 + 2.0 * a;
    let s5 = s4 + diag;
    let s6 = s5 + 2.0 * b;
    let s7 = s6 + diag;

    var dist: f32 = 0.0;
    if (cw < a0) {
        dist = clamp(p.x, 0.0, a);
    } else if (cw < a1) {
        let u = clamp((cw - a0) / max(1e-4, a1 - a0), 0.0, 1.0);
        dist = s0 + u * diag;
    } else if (cw < a2) {
        let u = clamp((cw - a1) / max(1e-4, a2 - a1), 0.0, 1.0);
        dist = s1 + u * (2.0 * b);
    } else if (cw < a3) {
        let u = clamp((cw - a2) / max(1e-4, a3 - a2), 0.0, 1.0);
        dist = s2 + u * diag;
    } else if (cw < a4) {
        let u = clamp((cw - a3) / max(1e-4, a4 - a3), 0.0, 1.0);
        dist = s3 + u * (2.0 * a);
    } else if (cw < a5) {
        let u = clamp((cw - a4) / max(1e-4, a5 - a4), 0.0, 1.0);
        dist = s4 + u * diag;
    } else if (cw < a6) {
        let u = clamp((cw - a5) / max(1e-4, a6 - a5), 0.0, 1.0);
        dist = s5 + u * (2.0 * b);
    } else if (cw < a7) {
        let u = clamp((cw - a6) / max(1e-4, a7 - a6), 0.0, 1.0);
        dist = s6 + u * diag;
    } else {
        let u = clamp((cw - a7) / max(1e-4, TAU - a7), 0.0, 1.0);
        dist = s7 + u * a;
    }

    return clamp(dist / total, 0.0, 1.0);
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let size = max(in.size, vec2<f32>(1.0, 1.0));
    let px = in.uv * size;
    let half_size = size * 0.5;
    let p = px - half_size;

    let chamfer = mat.params1.x;
    let border_w = mat.params1.y;
    let icon_inset = mat.params1.z;
    let in_cd = mat.params1.w > 0.5;
    let cd_frac = clamp(mat.params0.x, 0.0, 1.0);
    let ready_flash = clamp(mat.params0.y, 0.0, 1.0);
    let is_active = mat.params0.z > 0.5;
    let low_res = mat.params0.w > 0.5;

    let d_outer = sd_chamfer_box(p, half_size, chamfer);
    let outer_mask = 1.0 - smoothstep(-0.75, 0.75, d_outer);
    if (outer_mask <= 0.001) {
        discard;
    }

    let inner_half = max(half_size - vec2<f32>(border_w), vec2<f32>(1.0));
    let inner_chamfer = max(chamfer - border_w * 0.85, 1.0);
    let d_inner = sd_chamfer_box(p, inner_half, inner_chamfer);
    let inner_mask = 1.0 - smoothstep(-0.75, 0.75, d_inner);

    // Bevel metallic/elemental border gradient (145deg diagonal)
    let diag_t = clamp(in.uv.x * 0.58 + in.uv.y * 0.42, 0.0, 1.0);
    let mid_tint = mix(mat.frame_top.rgb, mat.accent.rgb, select(0.45, 0.85, is_active));
    var border_col: vec3<f32>;
    if (diag_t < 0.5) {
        border_col = mix(mat.frame_top.rgb, mid_tint, diag_t * 2.0);
    } else {
        border_col = mix(mid_tint, mat.frame_bot.rgb, (diag_t - 0.5) * 2.0);
    }
    let border_alpha = mix(mat.frame_top.a, mat.frame_bot.a, diag_t);

    // Inner dark radial backdrop
    let rad_center = vec2<f32>(0.5, 0.42);
    let rad_d = clamp(length(in.uv - rad_center) / 0.78, 0.0, 1.0);
    let bg_center = mix(vec3<f32>(0.011, 0.014, 0.025), mat.accent.rgb, 0.16);
    let bg_edge = vec3<f32>(0.004, 0.005, 0.010);
    var inner_col = mix(bg_center, bg_edge, rad_d);

    // Sample high-res skill icon texture (slightly inset, subtle shrink during cooldown)
    let shrink = select(1.0, 0.95, in_cd);
    let icon_span = max(size - vec2<f32>(icon_inset * 2.0), vec2<f32>(1.0));
    let icon_uv = (p / (icon_span * shrink)) + vec2<f32>(0.5, 0.5);
    let in_icon = icon_uv.x >= 0.0 && icon_uv.x <= 1.0 && icon_uv.y >= 0.0 && icon_uv.y <= 1.0;
    // Always sample unconditionally to keep uniform control flow on WebGPU/Safari
    let sampled = textureSample(icon_tex, icon_sampler, clamp(icon_uv, vec2<f32>(0.0), vec2<f32>(1.0)));
    if (in_icon) {
        var ic = sampled.rgb;
        if (in_cd) {
            let luma = dot(ic, vec3<f32>(0.2126, 0.7152, 0.0722));
            ic = mix(vec3<f32>(luma), ic, 0.30) * 0.45;
        } else if (low_res) {
            let luma = dot(ic, vec3<f32>(0.2126, 0.7152, 0.0722));
            ic = mix(vec3<f32>(luma), ic, 0.32) * vec3<f32>(0.42, 0.48, 0.65);
        } else if (is_active) {
            ic = ic * 1.15;
        }
        inner_col = mix(inner_col, ic, sampled.a);
    }

    // Cooldown radial conic wedge + glowing leading sweep beam + octagonal recharge ring
    if (in_cd) {
        let unlock = 1.0 - cd_frac;
        let ang = atan2(p.x, -p.y);
        let cw_norm = select(ang, ang + TAU, ang < 0.0) / TAU;

        // Remaining wedge covers [unlock, 1.0] so unlocked region sweeps clockwise from 12 o'clock
        let wedge_aa = 0.004;
        let in_wedge = smoothstep(unlock - wedge_aa, unlock + wedge_aa, cw_norm);
        inner_col = mix(inner_col, vec3<f32>(0.003, 0.005, 0.011), in_wedge * 0.74);

        // Luminous leading sweep beam along the moving unlock edge
        if (cd_frac > 0.005 && cd_frac < 0.995) {
            let beam_angle = unlock * TAU;
            let beam_dir = vec2<f32>(sin(beam_angle), -cos(beam_angle));
            let proj = dot(p, beam_dir);
            if (proj >= 0.0) {
                let perp = abs(p.x * beam_dir.y - p.y * beam_dir.x);
                let fade_center = smoothstep(0.0, 5.0, proj);
                let beam_glow = (1.0 - smoothstep(0.8, 3.8, perp)) * 0.58 * fade_center;
                let beam_core = (1.0 - smoothstep(0.35, 1.25, perp)) * 0.96 * fade_center;
                inner_col = inner_col + mat.accent.rgb * beam_glow;
                inner_col = mix(inner_col, vec3<f32>(1.0, 1.0, 1.0), beam_core);
            }
        }

        // Octagonal perimeter recharge ring inset along the inner boundary
        let ring_dist = abs(d_inner + 1.8);
        let perim_t = chamfer_perimeter_t(p, inner_half, inner_chamfer);
        let ring_track = (1.0 - smoothstep(0.6, 1.5, ring_dist)) * 0.14;
        inner_col = mix(inner_col, vec3<f32>(1.0, 1.0, 1.0), ring_track);

        let filled_arc = 1.0 - smoothstep(unlock - 0.006, unlock + 0.006, perim_t);
        let ring_glow = (1.0 - smoothstep(1.2, 4.4, ring_dist)) * 0.42 * filled_arc;
        let ring_core = (1.0 - smoothstep(0.6, 1.75, ring_dist)) * filled_arc;
        inner_col = inner_col + mat.accent.rgb * ring_glow;
        inner_col = mix(inner_col, mat.accent.rgb * 1.35 + vec3<f32>(0.15), ring_core);
    }

    // Cooldown-ready radial star-burst flash (ready_flash decays 1 -> 0 over 0.42s)
    if (ready_flash > 0.001) {
        let prog = 1.0 - ready_flash;
        let radius = mix(0.22, 1.05, prog);
        let r_norm = length(p) / max(half_size.x, 1.0);
        let burst = exp(-pow((r_norm - radius * 0.42) / max(0.18, radius * 0.48), 2.0));
        let flash_a = burst * ready_flash * 0.92;
        let flash_col = mix(mat.accent.rgb * 1.4, vec3<f32>(1.0, 1.0, 1.0), smoothstep(0.55, 0.0, r_norm));
        inner_col = inner_col + flash_col * flash_a;
    }

    let final_col = mix(border_col, inner_col, inner_mask);
    let final_alpha = mix(border_alpha, 1.0, inner_mask) * outer_mask;
    return vec4<f32>(final_col, final_alpha);
}
