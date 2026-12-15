// GPU-instanced SDF floating damage numbers shader (Core3d post-tonemapping pass).
// Renders up to DAMAGE_MAX_GLYPHS (10) bold-italic outlined glyphs per instance in a single draw call.
// Compatible with WebGPU (including iPad Safari: never alias texture/sampler bindings to local `let`)
// and Native Vulkan/Metal/DX12.

struct DamageTextUniform {
    clip_from_world: mat4x4<f32>,
    // xy: logical viewport size (px), z: sim_time (secs), w: font_size_px (logical cell px at 1.0x)
    viewport_time_size: vec4<f32>,
    // x: outline_width (SDF units), y: min_aa (SDF units), z: font_weight (SDF bias), w: italic_shear
    sdf_params: vec4<f32>,
    // x: letter_spacing (advance multiplier), yzw: reserved
    style_extra: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: DamageTextUniform;
@group(0) @binding(1) var atlas_tex: texture_2d<f32>;
@group(0) @binding(2) var atlas_sampler: sampler;

struct InstanceInput {
    @builtin(vertex_index) vertex_index: u32,
    // xyz: world anchor, w: spawn_time (sim_time seconds)
    @location(0) world_pos_spawn_time: vec4<f32>,
    // x: base_scale, y: duration_secs, z: rise_px, w: jitter_x_px
    @location(1) motion_params: vec4<f32>,
    // x: fill_rgba (0xRRGGBBAA sRGB), y: outline_rgba (0xRRGGBBAA sRGB),
    // z: packed_digits_lo (glyphs 0..8, 4 bits each),
    // w: bits 0..4 glyph 8, bits 4..8 glyph 9, bits 8..12 glyph_count,
    //    bits 12..16 flags, bits 16..32 signed i16 jitter_y in quarter-pixel units
    @location(2) visual_and_digits: vec4<u32>,
};

struct DamageVertexOutput {
    @builtin(position) clip_position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) @interpolate(flat) fill_color: vec4<f32>,
    @location(2) @interpolate(flat) outline_color: vec4<f32>,
    @location(3) @interpolate(flat) fade_alpha: f32,
};

// Advance width per glyph as a fraction of the 128x128 atlas cell width.
// Matches crates/dojo-render/icons/damage-digits-sdf.png (Liberation Sans Bold Italic 4x4 grid):
// 0:'0' 1:'1' 2:'2' 3:'3' 4:'4' 5:'5' 6:'6' 7:'7' 8:'8' 9:'9' 10:'-' 11:'+' 12:'!' 13:'.' 14:',' 15:'K'
const GLYPH_ADVANCE = array<f32, 16>(
    0.3546, 0.3546, 0.3546, 0.3546,
    0.3546, 0.3546, 0.3546, 0.3546,
    0.3546, 0.3546, 0.2123, 0.3723,
    0.2123, 0.1771, 0.1771, 0.4604,
);

// Two triangles covering [-0.5, +0.5] x [-0.5, +0.5] (+Y is screen-up).
const QUAD_CORNERS = array<vec2<f32>, 6>(
    vec2<f32>(-0.5, -0.5),
    vec2<f32>(0.5, -0.5),
    vec2<f32>(0.5, 0.5),
    vec2<f32>(-0.5, -0.5),
    vec2<f32>(0.5, 0.5),
    vec2<f32>(-0.5, 0.5),
);

const POP_IN_END: f32 = 0.09;
const SETTLE_END: f32 = 0.21;
const PEAK_SCALE: f32 = 1.5;
const REST_SCALE: f32 = 1.0;

fn degenerate_vertex() -> DamageVertexOutput {
    var out: DamageVertexOutput;
    out.clip_position = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.uv = vec2<f32>(0.0, 0.0);
    out.fill_color = vec4<f32>(0.0);
    out.outline_color = vec4<f32>(0.0);
    out.fade_alpha = 0.0;
    return out;
}

// Exact match with Rust `dojo_render::damage_text::evaluate_damage_curve`.
// Returns vec3(scale, y_offset_px, alpha).
fn evaluate_damage_curve(age: f32, duration: f32, rise_px: f32) -> vec3<f32> {
    if (duration <= 0.0 || age < 0.0 || age >= duration) {
        return vec3<f32>(0.0, 0.0, 0.0);
    }
    let t_pop = min(POP_IN_END, duration * 0.25);
    let t_settle = min(SETTLE_END, duration * 0.50);

    if (age < t_pop) {
        let u = clamp(age / max(t_pop, 1e-4), 0.0, 1.0);
        let inv = 1.0 - u;
        let ease = 1.0 - inv * inv * inv;
        return vec3<f32>(PEAK_SCALE * ease, 0.0, 1.0);
    }
    if (age < t_settle) {
        let u = clamp((age - t_pop) / max(t_settle - t_pop, 1e-4), 0.0, 1.0);
        let inv = 1.0 - u;
        let ease = 1.0 - inv * inv * inv;
        let scale = PEAK_SCALE + (REST_SCALE - PEAK_SCALE) * ease;
        return vec3<f32>(scale, 0.0, 1.0);
    }

    let u = clamp((age - t_settle) / max(duration - t_settle, 1e-4), 0.0, 1.0);
    let inv = 1.0 - u;
    let y_offset = rise_px * (1.0 - inv * inv);
    let alpha = 1.0 - u * u;
    return vec3<f32>(REST_SCALE, y_offset, alpha);
}

fn srgb_channel_to_linear(c: f32) -> f32 {
    return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);
}

fn unpack_rgba_linear(packed: u32) -> vec4<f32> {
    let r = f32((packed >> 24u) & 0xFFu) / 255.0;
    let g = f32((packed >> 16u) & 0xFFu) / 255.0;
    let b = f32((packed >> 8u) & 0xFFu) / 255.0;
    let a = f32(packed & 0xFFu) / 255.0;
    return vec4<f32>(
        srgb_channel_to_linear(r),
        srgb_channel_to_linear(g),
        srgb_channel_to_linear(b),
        a,
    );
}

fn extract_glyph(digits_lo: u32, digits_hi: u32, slot: u32) -> u32 {
    if (slot < 8u) {
        return (digits_lo >> (slot * 4u)) & 0xFu;
    }
    return (digits_hi >> ((slot - 8u) * 4u)) & 0xFu;
}

@vertex
fn vertex(in: InstanceInput) -> DamageVertexOutput {
    let glyph_slot = in.vertex_index / 6u;
    let corner_idx = in.vertex_index % 6u;

    let digits_lo = in.visual_and_digits.z;
    let digits_hi = in.visual_and_digits.w;
    let glyph_count = (digits_hi >> 8u) & 0xFu;
    if (glyph_slot >= glyph_count || glyph_count == 0u) {
        return degenerate_vertex();
    }

    let age = params.viewport_time_size.z - in.world_pos_spawn_time.w;
    let duration = in.motion_params.y;
    let curve = evaluate_damage_curve(age, duration, in.motion_params.z);
    if (curve.x <= 0.001 || curve.z <= 0.001) {
        return degenerate_vertex();
    }

    let clip = params.clip_from_world * vec4<f32>(in.world_pos_spawn_time.xyz, 1.0);
    // Reject anchors behind the camera or outside Bevy's infinite Reverse-Z clip planes.
    if (clip.w <= 0.0001 || clip.z < 0.0 || clip.z > clip.w) {
        return degenerate_vertex();
    }
    let ndc_center = clip.xy / clip.w;
    if (abs(ndc_center.x) > 1.5 || abs(ndc_center.y) > 1.5) {
        return degenerate_vertex();
    }

    var advances = GLYPH_ADVANCE;
    let letter_spacing = params.style_extra.x;
    var cursor = 0.0;
    var slot_center = 0.0;
    var my_glyph = 0u;
    for (var i = 0u; i < glyph_count; i = i + 1u) {
        let g = extract_glyph(digits_lo, digits_hi, i);
        let adv = advances[g] * letter_spacing;
        if (i == glyph_slot) {
            slot_center = cursor + adv * 0.5;
            my_glyph = g;
        }
        cursor = cursor + adv;
    }
    let x_in_cells = slot_center - cursor * 0.5;

    var corners = QUAD_CORNERS;
    let local_xy = corners[corner_idx];
    let italic_shear = params.sdf_params.w;
    let sheared_local_x = local_xy.x + local_xy.y * italic_shear;
    let cell_px = params.viewport_time_size.w * in.motion_params.x * curve.x;

    // Arithmetic right shift on i32 sign-extends the upper 16-bit quarter-pixel jitter_y.
    let jitter_y_q4 = bitcast<i32>(digits_hi) >> 16u;
    let jitter_y_px = f32(jitter_y_q4) * 0.25;

    let offset_px = vec2<f32>(
        in.motion_params.w + (x_in_cells + sheared_local_x) * cell_px,
        jitter_y_px + curve.y + local_xy.y * cell_px,
    );
    let vp = max(params.viewport_time_size.xy, vec2<f32>(1.0, 1.0));
    let ndc = ndc_center + offset_px * (2.0 / vp);

    let col = my_glyph & 3u;
    let row = my_glyph >> 2u;
    let local_uv = vec2<f32>(local_xy.x + 0.5, 0.5 - local_xy.y);

    var out: DamageVertexOutput;
    out.clip_position = vec4<f32>(ndc, 0.5, 1.0);
    out.uv = (vec2<f32>(f32(col), f32(row)) + local_uv) * 0.25;
    out.fill_color = unpack_rgba_linear(in.visual_and_digits.x);
    out.outline_color = unpack_rgba_linear(in.visual_and_digits.y);
    out.fade_alpha = curve.z;
    return out;
}

@fragment
fn fragment(in: DamageVertexOutput) -> @location(0) vec4<f32> {
    let dist = textureSample(atlas_tex, atlas_sampler, in.uv).r;
    let aa = clamp(fwidth(dist) * 0.75, params.sdf_params.y, 0.08);
    let fill_edge = 0.5 - params.sdf_params.z;
    let outline_width = params.sdf_params.x;
    let outline_edge = fill_edge - outline_width;

    let fill_mask = smoothstep(fill_edge - aa, fill_edge + aa, dist);
    let outline_mask = smoothstep(outline_edge - aa, outline_edge + aa, dist);

    let fill_a = in.fill_color.a * fill_mask;
    let out_a = select(0.0, in.outline_color.a * outline_mask, outline_width > 0.0005);
    let combined_a = fill_a + out_a * (1.0 - fill_a);
    let final_alpha = combined_a * in.fade_alpha;
    if (final_alpha <= 0.002) {
        discard;
    }

    let premul_rgb = in.fill_color.rgb * fill_a + in.outline_color.rgb * out_a * (1.0 - fill_a);
    let out_rgb = premul_rgb / max(combined_a, 1e-4);
    return vec4<f32>(out_rgb, final_alpha);
}
