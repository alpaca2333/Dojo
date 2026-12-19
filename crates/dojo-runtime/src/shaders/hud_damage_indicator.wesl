import bevy_ui_render::ui_vertex_output::UiVertexOutput;

const MAX_INDICATORS: u32 = 5u;

struct HudDamageIndicatorUniform {
    // xy: logical viewport size, z: ring diameter px, w: active indicator count (0..5)
    viewport_params: vec4<f32>,
    // x: angle_rad (CW from top), y: radial_shift_px (in 320-unit space), z: is_omni (0/1), w: reserved
    ind_geom: array<vec4<f32>, 5>,
    // x: alpha, y: edge_alpha, z: hot_flash, w: intensity
    ind_vis: array<vec4<f32>, 5>,
};

@group(1) @binding(0)
var<uniform> mat: HudDamageIndicatorUniform;

fn sd_segment(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
    let pa = p - a;
    let ba = b - a;
    let h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
    return length(pa - ba * h);
}

/// Signed distance to a concave chevron arrow pointing up at `tip` with wings `(±wing_x, wing_y)`
/// and inner notch `(0, notch_y)` (Y-down coordinate system where negative Y is up).
fn sd_chevron_up(p: vec2<f32>, tip_y: f32, wing_x: f32, wing_y: f32, notch_y: f32) -> f32 {
    let q = vec2<f32>(abs(p.x), p.y);
    let v0 = vec2<f32>(0.0, tip_y);
    let v1 = vec2<f32>(wing_x, wing_y);
    let v2 = vec2<f32>(0.0, notch_y);

    let d0 = sd_segment(q, v0, v1);
    let d1 = sd_segment(q, v1, v2);
    let d_edge = min(d0, d1);

    // Inside test using left-hand side of the two right-half edges (v0->v1 and v1->v2)
    let e0 = v1 - v0;
    let e1 = v2 - v1;
    let c0 = e0.x * (q.y - v0.y) - e0.y * (q.x - v0.x);
    let c1 = e1.x * (q.y - v1.y) - e1.y * (q.x - v1.x);
    let inside = c0 >= 0.0 && c1 >= 0.0;
    return select(d_edge, -d_edge, inside);
}

/// Evaluates an outward-convex orbital crescent in the 320-unit centered ring space
/// pointing straight up (-Y), bounded by an outer circle (center (0, c_out_y), r_out)
/// and an inner cutout circle (center (0, c_in_y), r_in).
fn crescent_mask(p: vec2<f32>, c_out_y: f32, r_out: f32, c_in_y: f32, r_in: f32, aa: f32) -> f32 {
    let d_out = length(p - vec2<f32>(0.0, c_out_y)) - r_out;
    let d_in = r_in - length(p - vec2<f32>(0.0, c_in_y));
    let d = max(d_out, d_in);
    return 1.0 - smoothstep(-aa, aa, d);
}

@fragment
fn fragment(in: UiVertexOutput) -> @location(0) vec4<f32> {
    let count = u32(round(mat.viewport_params.w));
    if (count == 0u) {
        discard;
    }

    let vp = max(in.size, vec2<f32>(1.0, 1.0));
    let ring_diam = max(mat.viewport_params.z, 64.0);
    let px = in.uv * vp;
    let center = vp * 0.5;
    // Map logical viewport coordinates into the canonical [-160..160] SVG ring space
    let ring_scale = 320.0 / ring_diam;
    let ring_p = (px - center) * ring_scale;
    let aa = max(0.85, ring_scale * 0.9);

    var accum_rgb = vec3<f32>(0.0);
    var accum_a: f32 = 0.0;

    // Linearized crimson / luminous rose palette matching the Web HUD
    let crimson_mid = vec3<f32>(0.96, 0.025, 0.075);
    let crimson_bright = vec3<f32>(1.0, 0.07, 0.14);
    let core_white = vec3<f32>(1.0, 0.88, 0.91);

    for (var i: u32 = 0u; i < MAX_INDICATORS; i = i + 1u) {
        if (i >= count) {
            break;
        }
        let geom = mat.ind_geom[i];
        let vis = mat.ind_vis[i];
        let alpha = vis.x;
        let edge_alpha = vis.y;
        let hot_flash = vis.z;
        let is_omni = geom.z > 0.5;
        let angle = geom.x;

        // 1. Ultra-subtle directional peripheral vignette flash (< 0.28s)
        if (edge_alpha > 0.004) {
            if (is_omni) {
                let nd = (in.uv - vec2<f32>(0.5, 0.5)) / vec2<f32>(0.37, 0.35);
                let vig = smoothstep(0.64, 1.08, length(nd)) * 0.65 * edge_alpha;
                accum_rgb = accum_rgb + crimson_mid * vig;
                accum_a = max(accum_a, vig);
            } else {
                let dir = vec2<f32>(sin(angle), -cos(angle));
                let g_center = vec2<f32>(0.5, 0.5) + dir * 0.5;
                let ed = (in.uv - g_center) / vec2<f32>(0.48, 0.42);
                let dist_e = length(ed);
                let vig = (1.0 - smoothstep(0.0, 0.78, dist_e)) * (1.0 - smoothstep(0.0, 0.78, dist_e)) * 0.82 * edge_alpha;
                accum_rgb = accum_rgb + crimson_mid * vig;
                accum_a = max(accum_a, vig);
            }
        }

        if (alpha <= 0.006) {
            continue;
        }

        // 2. Center-ring indicator
        if (is_omni) {
            // Four subtle symmetric cardinal arcs for omnidirectional / self-origin damage
            let r = length(ring_p);
            let ring_band = 1.0 - smoothstep(1.2, 2.6, abs(r - 126.0));
            let ring_halo = (1.0 - smoothstep(2.0, 5.2, abs(r - 126.0))) * 0.3;
            let a_mod = abs(((atan2(ring_p.x, -ring_p.y) + 3.14159265) % 1.5707963) - 0.78539815);
            let span_fade = 1.0 - smoothstep(0.14, 0.24, abs(a_mod - 0.78539815));
            let omni_a = (ring_band + ring_halo) * span_fade * alpha * 0.72;
            accum_rgb = accum_rgb + crimson_bright * omni_a;
            accum_a = max(accum_a, omni_a);
        } else {
            // Rotate ring coordinates into indicator-local space (indicator points straight up -Y)
            let ca = cos(angle);
            let sa = sin(angle);
            var lp = vec2<f32>(
                ring_p.x * ca + ring_p.y * sa,
                -ring_p.x * sa + ring_p.y * ca,
            );
            // Apply radial pop-in / outward drift shift (upward is -Y)
            lp.y = lp.y + geom.y;

            // Only evaluate within bounding region around the top arc to save ALU
            if (lp.y < -85.0 && lp.y > -165.0 && abs(lp.x) < 82.0) {
                // Horizontal tip fade matching the SVG linear gradient along X
                let x_fade = smoothstep(58.0, 12.0, abs(lp.x));

                // Exact circle centers matching the SVG orbital crescents:
                // Outer halo: r_out=95 at y=-134 -> center y=-39; r_in=192 through (±60,-112) -> center y=70.4
                let halo1 = crescent_mask(lp, -39.0, 95.0, 70.4, 192.0, aa * 2.4) * 0.26 * x_fade;
                let halo2 = crescent_mask(lp, -36.5, 97.0, 55.0, 178.0, aa * 1.6) * 0.50 * x_fade;
                // Sleek tapered orbital crescent blade (~48deg span):
                // Outer circle r=98.5 through (0,-131) -> center y=-32.5
                // Inner circle r=162.8 through (0,-124.2) -> center y=38.6
                let blade = crescent_mask(lp, -32.5, 98.5, 38.6, 162.8, aa) * x_fade;

                // Crisp luminous inner ridge along r=127.5 centered at origin
                let r_ridge = abs(length(lp) - 127.5);
                let ridge_w = 0.85 + hot_flash * 0.55;
                let ridge_x_fade = smoothstep(42.0, 8.0, abs(lp.x)) * step(lp.y, -110.0);
                let ridge = (1.0 - smoothstep(ridge_w, ridge_w + aa, r_ridge)) * ridge_x_fade;

                // Outward directional chevron (glow + body + white hot core)
                let d_chev_glow = sd_chevron_up(lp, -147.0, 8.4, -133.2, -136.4);
                let chev_glow = (1.0 - smoothstep(-aa, aa * 2.2, d_chev_glow)) * 0.34;
                let d_chev_body = sd_chevron_up(lp, -144.5, 6.0, -134.2, -136.8);
                let chev_body = 1.0 - smoothstep(-aa * 0.6, aa * 0.9, d_chev_body);
                let d_chev_core = sd_chevron_up(lp, -142.4, 2.5, -136.3, -137.8);
                let chev_core = (1.0 - smoothstep(-aa * 0.4, aa * 0.7, d_chev_core)) * (0.78 + hot_flash * 0.22);

                let red_a = clamp(halo1 + halo2 + blade + chev_glow + chev_body, 0.0, 1.0) * alpha;
                let chev_col = mix(crimson_bright, core_white, select(0.0, 0.8, hot_flash > 0.35));
                let body_col = mix(crimson_mid, chev_col, clamp(chev_body + blade * 0.45, 0.0, 1.0));
                let white_mix = clamp(ridge + chev_core, 0.0, 1.0);
                let col = mix(body_col, core_white, white_mix);

                accum_rgb = accum_rgb + col * red_a;
                accum_a = clamp(accum_a + red_a * (1.0 - accum_a), 0.0, 1.0);
            }
        }
    }

    if (accum_a <= 0.002) {
        discard;
    }
    return vec4<f32>(accum_rgb / max(accum_a, 1e-4), accum_a);
}
