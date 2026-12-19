import bevy_ui_render::ui_vertex_output::UiVertexOutput;

struct HudBarUniform {
    fill_start: vec4<f32>,
    fill_end: vec4<f32>,
    trail_start: vec4<f32>,
    trail_end: vec4<f32>,
    track_color: vec4<f32>,
    // x: ratio (0..1), y: trail_ratio (0..1), z: slant_px, w: pulse_boost (0..0.3)
    params0: vec4<f32>,
    // x: corner_radius_px, y: show_ticks (0/1), z: show_tip (0/1), w: sheen_strength
    params1: vec4<f32>,
};

@group(1) @binding(0)
var<uniform> mat: HudBarUniform;

fn sd_rounded_box(p: vec2<f32>, half_size: vec2<f32>, r: f32) -> f32 {
    let q = abs(p) - half_size + vec2<f32>(r);
    return length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let size = max(in.size, vec2<f32>(1.0, 1.0));
    let px = in.uv * size;
    let half_size = size * 0.5;
    let p = px - half_size;

    let radius = min(mat.params1.x, min(half_size.x, half_size.y));
    var d = sd_rounded_box(p, half_size, radius);

    // Optional right-edge blade slant matching CSS clip-path: polygon(0 0, 100% 0, calc(100% - slant) 100%, 0 100%)
    let slant = mat.params0.z;
    if (slant > 0.05) {
        let diag_dir = normalize(vec2<f32>(size.y, slant));
        let top_right = vec2<f32>(size.x, 0.0);
        let d_slant = dot(px - top_right, diag_dir);
        d = max(d, d_slant);
    }

    let shape_alpha = 1.0 - smoothstep(-0.75, 0.75, d);
    if (shape_alpha <= 0.001) {
        discard;
    }

    let u = clamp(in.uv.x, 0.0, 1.0);
    let v = clamp(in.uv.y, 0.0, 1.0);
    let ratio = clamp(mat.params0.x, 0.0, 1.0);
    let trail_ratio = clamp(mat.params0.y, 0.0, 1.0);
    let pulse_boost = mat.params0.w;

    // Track background with subtle top inner shadow
    let inner_shadow = mix(0.72, 1.0, smoothstep(0.0, 0.35, v));
    var col = mat.track_color.rgb * inner_shadow;
    var alpha = mat.track_color.a;

    // Delayed damage trail bar
    let trail_edge = 1.0 - smoothstep(trail_ratio * size.x - 0.75, trail_ratio * size.x + 0.75, px.x);
    if (trail_ratio > ratio + 0.001) {
        let trail_col = mix(mat.trail_start.rgb, mat.trail_end.rgb, u);
        let trail_a = mix(mat.trail_start.a, mat.trail_end.a, u) * trail_edge;
        col = mix(col, trail_col, trail_a);
        alpha = max(alpha, trail_a);
    }

    // Primary fill bar
    let fill_edge = 1.0 - smoothstep(ratio * size.x - 0.75, ratio * size.x + 0.75, px.x);
    if (ratio > 0.0005) {
        var fill_col = mix(mat.fill_start.rgb, mat.fill_end.rgb, u);
        fill_col = fill_col * (1.0 + pulse_boost);

        // Top 45% subtle glass sheen
        let sheen = (1.0 - smoothstep(0.0, 0.48, v)) * mat.params1.w;
        fill_col = fill_col + vec3<f32>(sheen);

        col = mix(col, fill_col, fill_edge);
        alpha = max(alpha, fill_edge);
    }

    // Bright tip blade at live edge
    if (mat.params1.z > 0.5 && ratio > 0.015 && ratio < 0.995) {
        let tip_x = ratio * size.x;
        let dist_tip = abs(px.x - tip_x);
        let tip_core = 1.0 - smoothstep(0.8, 2.2, dist_tip);
        let tip_glow = (1.0 - smoothstep(1.5, 6.5, dist_tip)) * 0.42 * fill_edge;
        col = mix(col, vec3<f32>(1.0, 1.0, 1.0), clamp(tip_core * 0.92 + tip_glow, 0.0, 1.0));
    }

    // 4-segment subtle dark ticks (25%, 50%, 75%)
    if (mat.params1.y > 0.5) {
        let d25 = abs(px.x - size.x * 0.25);
        let d50 = abs(px.x - size.x * 0.50);
        let d75 = abs(px.x - size.x * 0.75);
        let d_tick = min(d25, min(d50, d75));
        let tick_mask = (1.0 - smoothstep(0.35, 0.95, d_tick)) * 0.36;
        col = mix(col, vec3<f32>(0.008, 0.012, 0.022), tick_mask);
    }

    return vec4<f32>(col, alpha * shape_alpha);
}
