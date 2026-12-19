import bevy_ui_render::ui_vertex_output::UiVertexOutput;

const TAU: f32 = 6.28318530718;
const INV_SQRT2: f32 = 0.70710678118;

struct ScriptUiSurfaceUniform {
    bg_top: vec4<f32>,
    bg_bot: vec4<f32>,
    border_color: vec4<f32>,
    glow_color: vec4<f32>,
    // x: border_px, y: corner_radius_px, z: chamfer_px, w: glow_intensity
    params0: vec4<f32>,
    // x: grid_pattern_strength, y: cooldown_fraction (0..1), z: reserved, w: reserved
    params1: vec4<f32>,
};

@group(1) @binding(0)
var<uniform> mat: ScriptUiSurfaceUniform;

fn sd_rounded_box(p: vec2<f32>, h: vec2<f32>, r: f32) -> f32 {
    let rad = min(r, min(h.x, h.y));
    let q = abs(p) - h + vec2<f32>(rad);
    return length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - rad;
}

fn sd_chamfer_box(p: vec2<f32>, h: vec2<f32>, c: f32) -> f32 {
    let ch = min(c, min(h.x, h.y));
    let q = abs(p);
    let d_box = max(q.x - h.x, q.y - h.y);
    let d_diag = (q.x + q.y - (h.x + h.y - ch)) * INV_SQRT2;
    return max(d_box, d_diag);
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let size = max(in.size, vec2<f32>(1.0, 1.0));
    let px = in.uv * size;
    let half_size = size * 0.5;
    let p = px - half_size;

    let border_w = max(0.0, mat.params0.x);
    let radius = max(0.0, mat.params0.y);
    let chamfer = max(0.0, mat.params0.z);
    let glow_int = max(0.0, mat.params0.w);
    let grid_str = clamp(mat.params1.x, 0.0, 1.0);
    let cd_frac = clamp(mat.params1.y, 0.0, 1.0);

    var d_outer: f32 = 0.0;
    if (chamfer > 0.25) {
        d_outer = sd_chamfer_box(p, half_size, chamfer);
    } else if (radius > 0.25) {
        d_outer = sd_rounded_box(p, half_size, radius);
    } else {
        let q = abs(p) - half_size;
        d_outer = max(q.x, q.y);
    }

    let outer_mask = 1.0 - smoothstep(-0.75, 0.75, d_outer);
    if (outer_mask <= 0.001) {
        discard;
    }

    // Vertical background gradient
    let grad_t = clamp(in.uv.y, 0.0, 1.0);
    var col = mix(mat.bg_top, mat.bg_bot, grad_t);

    // Subtle tactical grid + scanline pattern (for dark backdrop panels)
    if (grid_str > 0.005) {
        let cell = 28.0;
        let gx = abs(fract(px.x / cell + 0.5) - 0.5) * cell;
        let gy = abs(fract(px.y / cell + 0.5) - 0.5) * cell;
        let line = 1.0 - smoothstep(0.4, 1.2, min(gx, gy));
        let scan = 0.5 + 0.5 * sin(px.y * 1.1);
        let accent_tint = vec3<f32>(0.22, 0.56, 0.85);
        col = vec4<f32>(
            col.rgb + accent_tint * (line * 0.065 + scan * 0.012) * grid_str,
            col.a
        );
    }

    // Rarity / accent inner edge glow
    if (glow_int > 0.005) {
        let dist_in = max(0.0, -d_outer);
        let edge_falloff = exp(-dist_in / max(6.0, min(size.x, size.y) * 0.26));
        // Subtle bottom-weighted rarity underglow for item slots
        let bottom_boost = mix(0.65, 1.25, smoothstep(0.25, 1.0, grad_t));
        let glow_add = mat.glow_color.rgb * (edge_falloff * glow_int * 0.55 * bottom_boost);
        col = vec4<f32>(col.rgb + glow_add, clamp(col.a + edge_falloff * glow_int * 0.14, 0.0, 1.0));
    }

    // Crisp inner border stroke
    if (border_w > 0.25 && mat.border_color.a > 0.001) {
        let border_mask = smoothstep(-border_w - 0.75, -border_w + 0.35, d_outer);
        let b_alpha = border_mask * mat.border_color.a;
        col = vec4<f32>(
            mix(col.rgb, mat.border_color.rgb, b_alpha),
            max(col.a, b_alpha)
        );
    }

    // Optional radial clockwise cooldown sweep overlay
    if (cd_frac > 0.002) {
        let ang = atan2(p.x, -p.y);
        let cw = select(ang, ang + TAU, ang < 0.0) / TAU;
        if (cw >= (1.0 - cd_frac)) {
            col = vec4<f32>(mix(col.rgb, vec3<f32>(0.02, 0.03, 0.05), 0.72), max(col.a, 0.76));
        }
    }

    return vec4<f32>(col.rgb, col.a * outer_mask);
}
