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
    // rgb = Base Color * Intensity (tint & HDR boost), a = Base Color alpha (overlay opacity)
    emission_opacity: vec4<f32>,
    // x = rimPower (spike-tip fade), y = amplitude (m, world +/-Y max offset), z = frequency (Hz), w = speed (optional XZ scatter)
    rim_noise: vec4<f32>,
    // x = cutout threshold (<0 disables discard), y = source alpha, z = has source texture, w = use UV1
    alpha: vec4<f32>,
    uv_transform: mat3x3<f32>,
    // Linear RGBA inherited from the source base material (defaults to white on the preview sphere)
    source_color: vec4<f32>,
}

@group(constants::MATERIAL_BIND_GROUP) @binding(100) var<uniform> lfp: LfpStyleUniform;
@group(constants::MATERIAL_BIND_GROUP) @binding(101) var<uniform> overlay: OverlayUniform;
@group(constants::MATERIAL_BIND_GROUP) @binding(102) var source_base_color: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(103) var source_sampler: sampler;

const PI: f32 = 3.14159265359;

struct BlurVertex {
    @builtin(position) clip: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @location(3) vertex_alpha: f32,
    // Normalized displacement magnitude in [0, 1], interpolated from base (0) to spike tip (1).
    @location(4) spike: f32,
}

fn safe_normalize(v: vec3<f32>, fallback: vec3<f32>) -> vec3<f32> {
    let len_sq = dot(v, v);
    return select(fallback, v * inverseSqrt(len_sq), len_sq > 1e-8);
}

// Fast 3D PCG integer hash: completely uncorrelated white noise between adjacent vertices.
fn pcg3d(v_in: vec3<u32>) -> vec3<u32> {
    var v = v_in * 1664525u + vec3<u32>(1013904223u);
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    v ^= v >> vec3<u32>(16u);
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    return v;
}

// Signed white-noise vector in [-1, 1]^3 keyed by rest-pose vertex position + high-frequency time step.
// Adjacent vertices receive completely independent positive/negative offsets (hedgehog scatter).
fn vertex_white_noise(rest_pos: vec3<f32>, time_step: u32) -> vec3<f32> {
    // Quantize to 0.1 mm so coincident UV-seam vertices share one hash while adjacent vertices diverge completely.
    let q = vec3<i32>(round(rest_pos * 10000.0));
    let seed = vec3<u32>(bitcast<u32>(q.x), bitcast<u32>(q.y), bitcast<u32>(q.z))
        ^ vec3<u32>(time_step * 747796405u, time_step * 2891336453u, time_step * 277803737u);
    let h = pcg3d(seed);
    let u01 = vec3<f32>(h >> vec3<u32>(8u)) * (1.0 / 16777215.0);
    return u01 * 2.0 - vec3<f32>(1.0);
}

@vertex
fn vertex(input: Vertex, @builtin(vertex_index) vertex_index: u32) -> BlurVertex {
    let rest = decompress_vertex(input, input.instance_index);
    @if(MORPH_TARGETS) let v = morph_vertex(rest, input.instance_index);
    @else let v = rest;
    @if(SKINNED) let world_from_local = skinning::skin_model(v.joint_indices, v.joint_weights, input.instance_index);
    @else let world_from_local = mesh_functions::get_world_from_local(input.instance_index);

    var out: BlurVertex;
    out.normal = vec3(0.0, 1.0, 0.0);
    @if(VERTEX_NORMALS && SKINNED) out.normal = skinning::skin_normals(world_from_local, v.normal);
    @if(VERTEX_NORMALS && !SKINNED) out.normal = mesh_functions::mesh_normal_local_to_world(v.normal, input.instance_index);

    var position = mesh_functions::mesh_position_local_to_world(world_from_local, vec4(v.position, 1.0));
    out.spike = 0.0;

    let amp = overlay.rim_noise.y;
    if amp > 0.0 {
        let freq = max(overlay.rim_noise.z, 0.1);
        let time_step = u32(max(floor(globals.time * freq), 0.0));
        let rnd = vertex_white_noise(rest.position, time_step);

        // Zero-cost alternating sign via vertex_index parity (flipped each time_step) so adjacent
        // indexed vertices oppose along world +/-Y, while PCG white noise randomizes each spike's length.
        let sign = select(-1.0, 1.0, ((vertex_index ^ time_step) & 1u) == 0u);
        let mag = 0.25 + 0.75 * abs(rnd.x);
        let signed_y = sign * mag;

        // Strictly vertical world-space +/-Y offset by default; Speed > 0 adds optional XZ scatter.
        let lateral = clamp(overlay.rim_noise.w * 0.02, 0.0, 0.4);
        let n_world = safe_normalize(out.normal, vec3(0.0, 1.0, 0.0));
        let world_offset = vec3(rnd.y * lateral, signed_y, rnd.z * lateral) * amp;
        // Tiny normal bias prevents Z-fighting on triangles grazing the base surface.
        position = vec4(position.xyz + world_offset + n_world * 0.002, 1.0);
        out.spike = mag;
    }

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
fn fragment(input: BlurVertex) -> @location(0) vec4<f32> {
    var src = overlay.source_color;
    if overlay.alpha.z > 0.5 {
        src *= textureSample(source_base_color, source_sampler, input.uv);
    }

    let src_alpha = src.a * input.vertex_alpha;
    if overlay.alpha.x >= 0.0 && src_alpha < overlay.alpha.x {
        discard;
    }

    let N = safe_normalize(input.normal, vec3(0.0, 1.0, 0.0));

    // Scene-matched lightweight lighting so the fuzzy halo shares the base character's tones.
    var direct = vec3(0.0);
    let n_dir = lights.n_directional_lights;
    for (var i: u32 = 0u; i < n_dir; i = i + 1u) {
        let light = &lights.directional_lights[i];
        let L = safe_normalize((*light).direction_to_light, vec3(0.0, 1.0, 0.0));
        let wrap_ndl = clamp(dot(N, L) * 0.5 + 0.5, 0.0, 1.0);
        let light_col = (*light).color.rgb * view.exposure;
        direct += (src.rgb / PI) * light_col * (wrap_ndl * 0.9);
    }
    let hemi_t = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
    let hemi = mix(lfp.hemi_ground_color.rgb, lfp.hemi_sky_color.rgb, hemi_t) * lfp.hemi_intensity;
    let sky_up = mix(lfp.sky_horizon_color.rgb, lfp.sky_zenith_color.rgb, clamp(N.y, 0.0, 1.0) * 0.58);
    let sky_ibl = mix(lfp.hemi_ground_color.rgb * 0.72, sky_up, hemi_t) * (0.48 * lfp.env_intensity);
    let lit = (direct + (hemi + sky_ibl) * src.rgb) * lfp.exposure_scale;

    // Multiply by Base Color * Intensity for optional tinting or HDR glow.
    let color = lit * overlay.emission_opacity.rgb;

    // Smoothly feather each displaced spike toward its outer tip so overlapping vertical strands read as blur.
    let tip_falloff = pow(max(1.0 - input.spike, 1e-4), overlay.rim_noise.x * 0.75);
    let alpha = clamp(overlay.emission_opacity.a * src_alpha * tip_falloff, 0.0, 1.0);

    // Premultiplied alpha output (MaterialLoader sets AlphaMode::Premultiplied when parameters are present).
    return vec4(color * alpha, alpha);
}
