import bevy_pbr::render::{
    forward_io::{Vertex, decompress_vertex},
    mesh_functions,
    skinning,
    view_transformations::position_world_to_clip,
    mesh_view_bindings::{globals, lights, view},
};
@if(MORPH_TARGETS) import bevy_pbr::render::mesh::morph_vertex;

struct LfpStyleUniform {
    enabled: f32,
    custom_data0: f32,
    specular: f32,
    roughness_override: f32,
    shadow_feather: f32,
    hemi_intensity: f32,
    env_intensity: f32,
    exposure_scale: f32,
    subsurface_color: vec4<f32>,
    hemi_sky_color: vec4<f32>,
    hemi_ground_color: vec4<f32>,
    sky_zenith_color: vec4<f32>,
    sky_horizon_color: vec4<f32>,
}

struct OverlayUniform {
    // rgb = Phase tint * intensity (cool silver-ice), a = interior dither density (0..1)
    emission_opacity: vec4<f32>,
    // x = rimPower, y = rim HDR boost, z = scanline frequency (world cycles/m), w = scanline speed
    rim_noise: vec4<f32>,
    // x = cutout threshold (<0 disables source alpha cutout), y = source alpha, z = has source texture, w = use UV1
    alpha: vec4<f32>,
    uv_transform: mat3x3<f32>,
    // Linear RGBA inherited from the source base material
    source_color: vec4<f32>,
}

@group(constants::MATERIAL_BIND_GROUP) @binding(100) var<uniform> lfp: LfpStyleUniform;
@group(constants::MATERIAL_BIND_GROUP) @binding(101) var<uniform> overlay: OverlayUniform;
@group(constants::MATERIAL_BIND_GROUP) @binding(102) var source_base_color: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(103) var source_sampler: sampler;

const PI: f32 = 3.14159265359;

struct PhaseVertex {
    @builtin(position) clip: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @location(3) vertex_alpha: f32,
}

fn safe_normalize(v: vec3<f32>, fallback: vec3<f32>) -> vec3<f32> {
    let len_sq = dot(v, v);
    return select(fallback, v * inverseSqrt(len_sq), len_sq > 1e-8);
}

// 4x4 ordered Bayer matrix in (0, 1): zero self-occlusion artifacts on multi-layer anime hair/cloth.
fn bayer4x4(pixel: vec2<u32>) -> f32 {
    let x = pixel.x & 3u;
    let y = pixel.y & 3u;
    let idx = (y << 2u) | x;
    var v: u32 = 0u;
    switch idx {
        case 0u:  { v = 0u; }
        case 1u:  { v = 8u; }
        case 2u:  { v = 2u; }
        case 3u:  { v = 10u; }
        case 4u:  { v = 12u; }
        case 5u:  { v = 4u; }
        case 6u:  { v = 14u; }
        case 7u:  { v = 6u; }
        case 8u:  { v = 3u; }
        case 9u:  { v = 11u; }
        case 10u: { v = 1u; }
        case 11u: { v = 9u; }
        case 12u: { v = 15u; }
        case 13u: { v = 7u; }
        case 14u: { v = 13u; }
        default:  { v = 5u; }
    }
    return (f32(v) + 0.5) * (1.0 / 16.0);
}

@vertex
fn vertex(input: Vertex) -> PhaseVertex {
    let rest = decompress_vertex(input, input.instance_index);
    @if(MORPH_TARGETS) let v = morph_vertex(rest, input.instance_index);
    @else let v = rest;
    @if(SKINNED) let world_from_local = skinning::skin_model(v.joint_indices, v.joint_weights, input.instance_index);
    @else let world_from_local = mesh_functions::get_world_from_local(input.instance_index);

    var out: PhaseVertex;
    out.normal = vec3(0.0, 1.0, 0.0);
    @if(VERTEX_NORMALS && SKINNED) out.normal = skinning::skin_normals(world_from_local, v.normal);
    @if(VERTEX_NORMALS && !SKINNED) out.normal = mesh_functions::mesh_normal_local_to_world(v.normal, input.instance_index);

    let position = mesh_functions::mesh_position_local_to_world(world_from_local, vec4(v.position, 1.0));
    out.world = position.xyz;
    out.clip = position_world_to_clip(position.xyz);

    var uv = vec2(0.0);
    @if(VERTEX_UVS_A) uv = v.uv;
    @if(VERTEX_UVS_B) if overlay.alpha.w > 0.5 { uv = v.uv_b; }
    out.uv = (overlay.uv_transform * vec3(uv, 1.0)).xy;

    out.vertex_alpha = 1.0;
    @if(VERTEX_COLORS) out.vertex_alpha = v.color.a;
    return out;
}

@fragment
fn fragment(input: PhaseVertex) -> @location(0) vec4<f32> {
    var src = overlay.source_color;
    if overlay.alpha.z > 0.5 {
        src *= textureSample(source_base_color, source_sampler, input.uv);
    }

    let src_alpha = src.a * input.vertex_alpha;
    if overlay.alpha.x >= 0.0 && src_alpha < overlay.alpha.x {
        discard;
    }
    // Skip near-invisible glossy shells (e.g. eye cornea) so they never turn into milky dither blobs.
    if src_alpha < 0.08 {
        discard;
    }

    let N = safe_normalize(input.normal, vec3(0.0, 1.0, 0.0));
    let perspective = view.clip_from_view[3].w == 0.0;
    let V = safe_normalize(
        select(
            vec3(view.clip_from_world[0].z, view.clip_from_world[1].z, view.clip_from_world[2].z),
            view.world_position - input.world,
            perspective,
        ),
        vec3(0.0, 0.0, 1.0),
    );

    let ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
    let one_minus_ndotv = max(1.0 - ndotv, 1e-4);
    let rim_power = max(overlay.rim_noise.x, 0.5);
    let rim = pow(one_minus_ndotv, rim_power);
    let sharp_rim = pow(one_minus_ndotv, rim_power * 1.65);

    // Subtle rising phase scan band in world Y, driven purely by shader clock (zero CPU uniform updates).
    let scan_freq = max(overlay.rim_noise.z, 0.5);
    let scan_speed = overlay.rim_noise.w;
    let scan_wave = max(0.5 + 0.5 * sin(input.world.y * scan_freq - globals.time * scan_speed), 1e-4);
    let scan_band = pow(scan_wave, 5.0);

    // Screen-space 4x4 Bayer dither: interior stays hollow so projectiles & arena read through,
    // while Fresnel silhouette edges stay crisp and solid so pose readability never breaks.
    let base_density = clamp(overlay.emission_opacity.a, 0.15, 1.0);
    let rim_solid = clamp(base_density + rim * 0.58 + scan_band * 0.10, 0.0, 1.0);
    let effective_density = rim_solid * clamp(src_alpha, 0.0, 1.0);
    let pixel = vec2<u32>(input.clip.xy);
    if effective_density < bayer4x4(pixel) {
        discard;
    }

    // Scene-matched lightweight wrap lighting to preserve anime form & readability.
    var direct = vec3(0.0);
    let n_dir = lights.n_directional_lights;
    for (var i: u32 = 0u; i < n_dir; i = i + 1u) {
        let light = &lights.directional_lights[i];
        let L = safe_normalize((*light).direction_to_light, vec3(0.0, 1.0, 0.0));
        let wrap_ndl = clamp(dot(N, L) * 0.5 + 0.5, 0.0, 1.0);
        let light_col = (*light).color.rgb * view.exposure;
        direct += (src.rgb / PI) * light_col * (wrap_ndl * 0.78);
    }
    let hemi_t = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
    let hemi = mix(lfp.hemi_ground_color.rgb, lfp.hemi_sky_color.rgb, hemi_t) * lfp.hemi_intensity;
    let sky_up = mix(lfp.sky_horizon_color.rgb, lfp.sky_zenith_color.rgb, clamp(N.y, 0.0, 1.0) * 0.58);
    let sky_ibl = mix(lfp.hemi_ground_color.rgb * 0.72, sky_up, hemi_t) * (0.48 * lfp.env_intensity);
    let lit = (direct + (hemi + sky_ibl) * src.rgb) * lfp.exposure_scale;

    // Desaturate strongly toward cool silver-ice so Unselectable never clashes with fire/qi/shield colors.
    let luma = dot(lit, vec3(0.2126, 0.7152, 0.0722));
    let desat = mix(lit, vec3(luma), 0.76);
    let phase_tint = overlay.emission_opacity.rgb;
    let body_col = desat * phase_tint * 0.88 + phase_tint * (0.08 + scan_band * 0.14);

    // Crisp cool-silver Fresnel outline glow (amplitude parameter drives rim HDR boost).
    let rim_boost = max(overlay.rim_noise.y, 0.0);
    let rim_col = phase_tint * (rim * 0.75 + sharp_rim * 1.35) * rim_boost;

    return vec4(body_col + rim_col, 1.0);
}
