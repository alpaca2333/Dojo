import bevy_pbr::render::mesh_view_bindings::{globals, view};
@if(VIEW_TRANSMISSION_TEXTURE) import bevy_pbr::render::mesh_view_bindings::{view_transmission_texture, view_transmission_sampler};
@if(DEPTH_PREPASS) import bevy_pbr::prepass::utils::prepass_depth;
@if(DOJO_VFX_BILLBOARD_BATCH) import dojo_render::shaders::vfx_billboard::BillboardOutput as VfxVertexOutput;
@if(!DOJO_VFX_BILLBOARD_BATCH) import bevy_pbr::render::forward_io::VertexOutput as VfxVertexOutput;

struct VfxUberUniform {
    base_color: vec4<f32>,
    outer_color: vec4<f32>,
    mid_color: vec4<f32>,
    core_color: vec4<f32>,
    edge_color: vec4<f32>,
    fresnel_color: vec4<f32>,
    intersection_color: vec4<f32>,
    /// x: explicit time or globals.time offset when VFX_FLAG_USE_SHADER_CLOCK is set, y: hdr_boost, z: opacity, w: posterize_steps
    params0: vec4<f32>,
    /// x: dissolve_progress, y: dissolve_sharpness, z: dissolve_edge_width, w: dissolve_edge_hdr
    dissolve: vec4<f32>,
    /// x: uv_tiling_x, y: uv_tiling_y, z: uv_scroll_x, w: uv_scroll_y
    uv_main: vec4<f32>,
    /// x: dissolve_tiling_x, y: dissolve_tiling_y, z: dissolve_scroll_x, w: dissolve_scroll_y
    uv_dissolve: vec4<f32>,
    /// x: flipbook_cols, y: flipbook_rows, z: flipbook_frame, w: polar_uv (>0.5)
    uv_extra: vec4<f32>,
    /// x: soft_depth_range, y: intersection_width, z: fresnel_power, w: fresnel_intensity
    depth_fresnel: vec4<f32>,
    /// x: center_erode_scale, y: subtract_gain, z: blend_mode_code (0=alpha,1=premul,2=add,3=mul), w: flags
    /// (bit0: colorRamp, bit1: dissolve, bit2: stylizedOpacity, bit3: screenRefraction, bit4: uvDistortion, bit5: subtractMask, bit6: gravityRefraction, bit7: useShaderClock)
    stylized: vec4<f32>,
    /// x: distortion_tiling_x, y: distortion_tiling_y, z: distortion_scroll_x, w: distortion_scroll_y
    uv_distortion: vec4<f32>,
    /// x: uv_distortion_strength, y: refraction_strength, z: chromatic_aberration, w: intensity
    distortion_refraction: vec4<f32>,
    /// x: subtract_threshold, y: stylized_opacity_steps, z: stylized_opacity_contrast, w: stylized_opacity_softness
    stylized2: vec4<f32>,
    /// x: uv_flip_u (< -0.5 flips x), y: uv_flip_v (< -0.5 flips y), z: custom1_y_uv_shift, w: custom1_z_uv_shift
    uv_flip_custom: vec4<f32>,
};

@group(constants::MATERIAL_BIND_GROUP) @binding(0)
var<uniform> vfx: VfxUberUniform;

@group(constants::MATERIAL_BIND_GROUP) @binding(1)
var main_tex: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(2)
var main_sampler: sampler;

@group(constants::MATERIAL_BIND_GROUP) @binding(3)
var dissolve_tex: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(4)
var dissolve_sampler: sampler;

@group(constants::MATERIAL_BIND_GROUP) @binding(5)
var distortion_tex: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(6)
var distortion_sampler: sampler;

const PI: f32 = 3.14159265359;

fn to_polar_uv(uv: vec2<f32>) -> vec2<f32> {
    let centered = uv - vec2<f32>(0.5, 0.5);
    let r = length(centered) * 2.0;
    let angle = atan2(centered.y, centered.x) / (2.0 * PI) + 0.5;
    return vec2<f32>(angle, r);
}

fn apply_flipbook(uv: vec2<f32>, cols: f32, rows: f32, frame: f32) -> vec2<f32> {
    if (cols <= 1.0 && rows <= 1.0) {
        return uv;
    }
    let total = max(cols * rows, 1.0);
    let f = floor(frame) % total;
    let col = f % cols;
    let row = floor(f / cols);
    return vec2<f32>((uv.x + col) / cols, (uv.y + row) / rows);
}

@if(DEPTH_PREPASS)
fn linearize_reverse_z(ndc_z: f32) -> f32 {
    // Bevy uses infinite Reverse-Z perspective: z_ndc = near / view_z
    let near = view.clip_from_view[3][2];
    return near / max(ndc_z, 1e-6);
}

// Batch-local time and seed advect two octaves upward through a rooted flame.
// The envelope bends progressively toward the tip, leaving the foot stationary.
@if(DOJO_VFX_BILLBOARD_BATCH)
fn rising_flame(uv: vec2<f32>, age: f32, life_t: f32, seed: f32, tint: vec3<f32>, opacity: f32) -> vec4<f32> {
    let y = 1.0 - uv.y;
    let phase = seed * 6.283185;
    let clock = age * (0.86 + 0.32 * seed);
    let bend = y * (0.31 * sin(phase + y * 6.8 - clock * 13.0)
                  + 0.16 * sin(phase * 3.0 - clock * 8.0 + y * 2.2));
    let x = 2.0 * uv.x - 1.0 - bend;
    let plume = vec2<f32>(x * 0.58 + seed, y * 0.78 - clock * 1.13);
    let billow = textureSampleLevel(dissolve_tex, dissolve_sampler, plume, 0.0).r - 0.5;
    let curl = textureSampleLevel(distortion_tex, distortion_sampler,
        plume * vec2<f32>(1.24, 0.91) + vec2<f32>(0.17 * billow, seed - clock * 0.31), 0.0).r - 0.5;
    let tear = smoothstep(0.64, 0.98, life_t);
    let width = 0.47 - 0.42 * y - 0.16 * tear + 0.08 * sin(5.8 * y);
    let spine = width - abs(x + (0.15 + 0.29 * y) * billow);
    let fork = 0.26 - 0.43 * y - abs(x - 0.34 + 0.19 * sin(phase + y * 9.0 - clock * 16.0));
    let fuel = max(spine, fork - 0.18 * tear) + (0.59 + 0.55 * y) * billow
             + (0.29 + 0.32 * y) * curl - 0.22 * (1.0 - smoothstep(0.03, 0.21, y));
    let border = smoothstep(0.0, 0.11, min(uv.x, 1.0 - uv.x))
               * smoothstep(0.0, 0.17, y + 0.085 * billow - 0.10 * x * x) * (1.0 - smoothstep(0.80, 1.0, y));
    let body = smoothstep(-0.085, 0.095, fuel);
    let amber = mix(vec3<f32>(1.85, 0.12, 0.006), vec3<f32>(2.70, 0.89, 0.035),
                    smoothstep(-0.04, 0.23, fuel));
    let core = smoothstep(0.21, 0.55, fuel + 0.29 * curl - 0.12 * y);
    let flame = mix(amber, vec3<f32>(3.55, 2.57, 0.51), core);
    let halo = smoothstep(-0.52, 0.09, fuel) * (1.0 - y);
    let alpha = max(body, 0.14 * halo);
    let rgb = flame * body + vec3<f32>(0.48, 0.078, 0.004) * halo;
    return vec4<f32>(rgb * tint, alpha) * (opacity * border);
}

@fragment
fn fragment(in: VfxVertexOutput) -> @location(0) vec4<f32> {
    let blend_code = u32(vfx.stylized.z + 0.5);
    let flags = u32(vfx.stylized.w + 0.5);
    let use_color_ramp = (flags & 1u) != 0u;
    let use_dissolve = (flags & 2u) != 0u;
    let use_stylized_opacity = (flags & 4u) != 0u;
    let use_refraction = (flags & 8u) != 0u;
    let use_uv_distortion = (flags & 16u) != 0u;
    let use_subtract_mask = (flags & 32u) != 0u;
    let use_gravity_refraction = (flags & 64u) != 0u;
    let use_shader_clock = (flags & 128u) != 0u;
    let time = select(vfx.params0.x, max(globals.time + vfx.params0.x, 0.0), use_shader_clock);
    let hdr_boost = vfx.params0.y;
    var base_color = vfx.base_color;
    var opacity = vfx.params0.z;
    var dissolve_progress = vfx.dissolve.x;
    var center_erode = vfx.stylized.x;
    var subtract_threshold = vfx.stylized2.x;
    var uv_shift = vfx.uv_flip_custom.zw;
    var distortion_strength = vfx.distortion_refraction.x;
    var diss_seed = 0.0;
    @if(DOJO_VFX_BILLBOARD_BATCH) {
        base_color = in.color;
        opacity = in.style.x;
        dissolve_progress = in.style.y;
        center_erode = in.style.z;
        subtract_threshold = in.style.w;
        uv_shift = in.custom_uv.xy;
        distortion_strength = in.custom_uv.z;
        diss_seed = in.custom_uv.w;
    }
    let posterize_steps = vfx.params0.w;
    let intensity = max(vfx.distortion_refraction.w, 0.0);

    var base_uv = in.uv;
    @if(!DOJO_VFX_BILLBOARD_BATCH) if (vfx.uv_flip_custom.x < -0.5) {
        base_uv.x = 1.0 - base_uv.x;
    }
    @if(!DOJO_VFX_BILLBOARD_BATCH) if (vfx.uv_flip_custom.y < -0.5) {
        base_uv.y = 1.0 - base_uv.y;
    }
    if (vfx.uv_extra.w > 0.5) {
        base_uv = to_polar_uv(base_uv);
    }
    let fb_uv = apply_flipbook(base_uv, vfx.uv_extra.x, vfx.uv_extra.y, vfx.uv_extra.z);

    // Sample distortion texture unconditionally via textureSampleLevel (WGSL uniformity safe)
    let dist_uv = fb_uv * vfx.uv_distortion.xy + vfx.uv_distortion.zw * time;
    let dist_center = textureSampleLevel(distortion_tex, distortion_sampler, dist_uv, 0.0);
    var uv_dist_offset = vec2<f32>(0.0);
    if (use_uv_distortion && distortion_strength > 0.0001) {
        uv_dist_offset = (dist_center.rg * 2.0 - vec2<f32>(1.0)) * distortion_strength;
    }

    let diss_seed_offset = vec2<f32>(diss_seed, fract(diss_seed * 1.618034));
    let uv = fb_uv * vfx.uv_main.xy + vfx.uv_main.zw * time + uv_shift + uv_dist_offset;
    let d_uv = fb_uv * vfx.uv_dissolve.xy + vfx.uv_dissolve.zw * time + diss_seed_offset + uv_dist_offset * 0.65;

    var main_sample = textureSample(main_tex, main_sampler, uv);
    let diss_sample = textureSample(dissolve_tex, dissolve_sampler, d_uv);

    var mask = main_sample.a;
    var lum = dot(main_sample.rgb, vec3<f32>(0.299, 0.587, 0.114));

    // Optional subtractMask (UE flame graphs: ParticleColor * max(0, tex.R * gain - DynamicParameter.x))
    if (use_subtract_mask) {
        let sub_mask = max(0.0, main_sample.r * vfx.stylized.y - subtract_threshold);
        main_sample = vec4<f32>(sub_mask);
        mask = sub_mask;
        lum = sub_mask;
    }

    // Optional center erode (UE MF Dissolve_by_center cutout); fwidth evaluated unconditionally outside branch
    let erode_r = length(base_uv - vec2<f32>(0.5, 0.5)) * 2.0;
    let erode_aa = fwidth(erode_r) * 1.5;
    if (center_erode > 0.001) {
        let erode_mask = smoothstep(center_erode - erode_aa, center_erode + erode_aa, erode_r);
        mask = mask * erode_mask;
        lum = lum * mix(1.0, erode_mask, 0.55);
    }

    // Hard-cut anime dissolve + HDR bright edge (1:1 parity with VfxUberMaterial.ts)
    // Compute derivatives unconditionally in uniform control flow for Chrome Tint WGSL compliance.
    let shape_mask = smoothstep(0.015, 0.14, mask);
    let diss_field = mix(diss_sample.r, diss_sample.r * mask, 0.55) * shape_mask;
    let diss_aa = fwidth(diss_field) * 0.85;
    // Branch only after all implicit derivatives: a burst and a flame may share a draw.
    @if(DOJO_VFX_BILLBOARD_BATCH) if ((flags & 256u) != 0u && dissolve_progress >= 0.0) {
        return rising_flame(in.uv, uv_shift.x, dissolve_progress, diss_seed, base_color.rgb, opacity);
    }
    var diss_alpha = 1.0;
    var edge_band = 0.0;
    if (use_dissolve) {
        let progress = clamp(dissolve_progress, 0.0, 1.15);
        let diss_sharp = max(vfx.dissolve.y, 0.01);
        let feather = max((1.0 - diss_sharp) * 0.22, diss_aa + 0.002);
        diss_alpha = smoothstep(progress - feather, progress + feather, diss_field);
        let edge_outer = smoothstep(progress - feather, progress + feather, diss_field);
        let edge_inner = smoothstep(
            progress + vfx.dissolve.z - feather,
            progress + vfx.dissolve.z + feather,
            diss_field,
        );
        edge_band = clamp(edge_outer - edge_inner, 0.0, 1.0) * step(0.005, progress) * shape_mask;
    }

    // Un-premultiplied HDR edge glow kept separate from base rgb
    let edge_glow = vfx.edge_color.rgb
        * (edge_band * vfx.dissolve.w * opacity * base_color.a)
        * intensity;

    // 3-Stop HDR Anime ColorRamp (1:1 thresholds with VfxUberMaterial.ts)
    var rgb: vec3<f32>;
    if (use_color_ramp) {
        var ramp_t = clamp(lum, 0.0, 1.0);
        if (posterize_steps > 1.5) {
            ramp_t = floor(ramp_t * posterize_steps + 0.001) / max(1.0, posterize_steps - 1.0);
        }
        let low_mid = mix(vfx.outer_color.rgb, vfx.mid_color.rgb, smoothstep(0.05, 0.58, ramp_t));
        rgb = mix(low_mid, vfx.core_color.rgb, smoothstep(0.55, 0.94, ramp_t))
            * (1.0 + smoothstep(0.55, 0.98, ramp_t) * max(0.0, hdr_boost - 1.0));
        rgb *= base_color.rgb;
    } else {
        rgb = main_sample.rgb * base_color.rgb;
    }

    var alpha = clamp(mask * diss_alpha * opacity * base_color.a, 0.0, 1.0);

    // Optional UE MF_StylizedOpacity quantization (exact VfxUberMaterial.ts formula)
    if (use_stylized_opacity) {
        let sty_a = clamp(alpha * vfx.stylized2.z, 0.0, 1.0);
        let sty_steps = max(vfx.stylized2.y - 1.0, 1.0);
        let sty_q = floor(sty_a * sty_steps + 1e-4) / sty_steps;
        alpha = mix(sty_q, sty_a, clamp(vfx.stylized2.w, 0.0, 1.0));
    }

    // Optional Fresnel rim glow
    if (vfx.depth_fresnel.w > 0.001) {
        let N = normalize(in.world_normal);
        let V = normalize(view.world_position.xyz - in.world_position.xyz);
        let fres = pow(1.0 - clamp(abs(dot(N, V)), 0.0, 1.0), max(vfx.depth_fresnel.z, 0.25));
        rgb += vfx.fresnel_color.rgb * (fres * vfx.depth_fresnel.w);
        alpha = clamp(max(alpha, fres * 0.85 * opacity * base_color.a), 0.0, 1.0);
    }

    // Native DepthPrepass soft particles & ground/model intersection glow
    let soft_range = vfx.depth_fresnel.x;
    let inter_width = vfx.depth_fresnel.y;
    @if(DEPTH_PREPASS) if (soft_range > 0.001 || inter_width > 0.001) {
        let scene_ndc_z = prepass_depth(in.position, 0u);
        let scene_lin = linearize_reverse_z(scene_ndc_z);
        let frag_lin = linearize_reverse_z(in.position.z);
        let depth_diff = max(scene_lin - frag_lin, 0.0);

        if (soft_range > 0.001) {
            alpha *= clamp(depth_diff / soft_range, 0.0, 1.0);
        }
        if (inter_width > 0.001) {
            let inter_band = 1.0 - smoothstep(0.0, inter_width, depth_diff);
            rgb += vfx.intersection_color.rgb * inter_band;
        }
    }

    rgb *= intensity;

    // Screen-space heat/energy refraction (UE M_Refraction via Bevy Transmissive3d view_transmission_texture)
    @if(VIEW_TRANSMISSION_TEXTURE) if (use_refraction && vfx.distortion_refraction.y > 0.0001) {
        if (alpha < 0.003) {
            discard;
        }
        let screen_uv = (in.position.xy - view.viewport.xy) / max(view.viewport.zw, vec2<f32>(1.0));
        let eps = 0.025;
        let nx1 = textureSampleLevel(distortion_tex, distortion_sampler, dist_uv + vec2<f32>(eps, 0.0), 0.0).r - dist_center.r;
        let ny1 = textureSampleLevel(distortion_tex, distortion_sampler, dist_uv + vec2<f32>(0.0, eps), 0.0).r - dist_center.r;
        let dist_uv2 = fb_uv * (vfx.uv_distortion.xy * 2.15)
            - vec2<f32>(vfx.uv_distortion.w, -vfx.uv_distortion.z) * (time * 1.65)
            + vec2<f32>(0.37, 0.71);
        let dist2 = textureSampleLevel(distortion_tex, distortion_sampler, dist_uv2, 0.0).r;
        let nx2 = textureSampleLevel(distortion_tex, distortion_sampler, dist_uv2 + vec2<f32>(eps, 0.0), 0.0).r - dist2;
        let ny2 = textureSampleLevel(distortion_tex, distortion_sampler, dist_uv2 + vec2<f32>(0.0, eps), 0.0).r - dist2;
        let noise_grad = vec2<f32>(nx1, ny1) * 3.0 + vec2<f32>(nx2, ny2) * 2.4;

        let centered = in.uv - vec2<f32>(0.5, 0.5);
        let radial_len = length(centered);
        let radial_dir = select(vec2<f32>(0.0), centered / max(radial_len, 1e-4), radial_len > 1e-4);
        let tangent_dir = vec2<f32>(-radial_dir.y, radial_dir.x);
        let edge_fade = 1.0 - smoothstep(0.44, 0.50, radial_len);

        var offset: vec2<f32>;
        var chroma: vec2<f32>;
        var darken = 1.0;
        var shimmer: vec3<f32>;
        var comp_alpha = clamp(alpha * edge_fade * 1.45, 0.0, 1.0);
        if (use_gravity_refraction) {
            let outer_blend = 1.0 - smoothstep(0.28, 0.48, radial_len);
            let instability = 0.78
                + 0.36
                    * sin(time * 18.5 + radial_len * 24.0 + dist_center.r * 6.28318)
                    * cos(time * 11.7 - dist2 * 6.28318);
            let jitter_r = radial_len + (dist_center.r - 0.5) * 0.055 + (dist2 - 0.5) * 0.035;
            let einstein = exp(-pow((jitter_r - 0.19) / 0.13, 2.0));
            let core_pull = 1.0 - smoothstep(0.0, 0.36, radial_len);
            let refract_strength = vfx.distortion_refraction.y * outer_blend * edge_fade * instability;
            let radial_bend = radial_dir * (1.35 * einstein - 1.15 * core_pull);
            let swirl_bend = tangent_dir * (1.10 * einstein + 0.85 * core_pull) * (0.75 + 0.55 * dist2);
            offset = (radial_bend + swirl_bend + noise_grad * 1.45) * refract_strength;
            chroma = offset * (vfx.distortion_refraction.z * (1.2 + 1.4 * einstein));
            let core_shadow = (1.0 - smoothstep(0.05, 0.15, jitter_r)) * outer_blend;
            darken = mix(1.0, 0.05, clamp(core_shadow * 0.95, 0.0, 1.0));
            shimmer = rgb * (0.22 * einstein * einstein * outer_blend * edge_fade * instability);
            comp_alpha = clamp(smoothstep(0.0, 0.18, alpha * edge_fade) * base_color.a * opacity, 0.0, 1.0);
        } else {
            let refract_strength = vfx.distortion_refraction.y * alpha * edge_fade;
            offset = (radial_dir * 0.75 + noise_grad * 0.85) * refract_strength;
            chroma = offset * vfx.distortion_refraction.z;
            shimmer = rgb * (0.12 * alpha * edge_fade);
        }

        let uv_r = clamp(screen_uv + offset + chroma, vec2<f32>(0.002), vec2<f32>(0.998));
        let uv_g = clamp(screen_uv + offset, vec2<f32>(0.002), vec2<f32>(0.998));
        let uv_b = clamp(screen_uv + offset - chroma, vec2<f32>(0.002), vec2<f32>(0.998));

        let bg_r = textureSampleLevel(view_transmission_texture, view_transmission_sampler, uv_r, 0.0).r;
        let bg_g = textureSampleLevel(view_transmission_texture, view_transmission_sampler, uv_g, 0.0).g;
        let bg_b = textureSampleLevel(view_transmission_texture, view_transmission_sampler, uv_b, 0.0).b;
        let refracted_bg = vec3<f32>(bg_r, bg_g, bg_b) * darken;

        return vec4<f32>(refracted_bg + shimmer, comp_alpha);
    }

    // Blend-mode outputs matching VfxUberMaterial.ts verbatim
    if (blend_code == 1u) {
        // Premultiplied alpha: dark outline + HDR > 1.0 core + un-premultiplied HDR edgeGlow
        let premul_rgb = rgb * alpha + edge_glow;
        let out_alpha = clamp(alpha, 0.0, 1.0);
        if (out_alpha < 0.003 && max(premul_rgb.r, max(premul_rgb.g, premul_rgb.b)) < 0.003) {
            discard;
        }
        return vec4<f32>(premul_rgb, out_alpha);
    } else if (blend_code == 2u) {
        // Additive (BlendFactor::One / BlendFactor::One)
        let out_rgb = rgb * alpha + edge_glow;
        if (max(out_rgb.r, max(out_rgb.g, out_rgb.b)) < 0.002) {
            discard;
        }
        return vec4<f32>(out_rgb, 1.0);
    } else if (blend_code == 3u) {
        // Multiply
        if (alpha < 0.003) {
            discard;
        }
        return vec4<f32>(mix(vec3<f32>(1.0), rgb, clamp(alpha, 0.0, 1.0)), 1.0);
    }

    // Standard Alpha
    if (alpha < 0.003 && max(edge_glow.r, max(edge_glow.g, edge_glow.b)) < 0.003) {
        discard;
    }
    return vec4<f32>(rgb + edge_glow, clamp(alpha, 0.0, 1.0));
}
