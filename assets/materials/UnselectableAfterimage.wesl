import bevy_pbr::render::{
    forward_io::{Vertex, decompress_vertex},
    mesh_functions,
    skinning,
    view_transformations::position_world_to_clip,
    mesh_view_bindings::{globals, view},
};
@if(MORPH_TARGETS) import bevy_pbr::render::mesh::morph_vertex;

struct OverlayUniform {
    // rgb = Base Color * Intensity (cool silver-ice ghost tint), a = peak opacity
    emission_opacity: vec4<f32>,
    // x = rimPower, y = rim boost, z = spawn_time (globals.time snapshot), w = lifetime (seconds)
    rim_noise: vec4<f32>,
    // x = cutout threshold (<0 disables discard), y = source alpha, z = has source texture, w = use UV1
    alpha: vec4<f32>,
    uv_transform: mat3x3<f32>,
    source_color: vec4<f32>,
}

@group(constants::MATERIAL_BIND_GROUP) @binding(101) var<uniform> overlay: OverlayUniform;
@group(constants::MATERIAL_BIND_GROUP) @binding(102) var source_base_color: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(103) var source_sampler: sampler;

struct GhostVertex {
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
fn vertex(input: Vertex) -> GhostVertex {
    let rest = decompress_vertex(input, input.instance_index);
    @if(MORPH_TARGETS) let v = morph_vertex(rest, input.instance_index);
    @else let v = rest;
    @if(SKINNED) let world_from_local = skinning::skin_model(v.joint_indices, v.joint_weights, input.instance_index);
    @else let world_from_local = mesh_functions::get_world_from_local(input.instance_index);

    var out: GhostVertex;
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
fn fragment(input: GhostVertex) -> @location(0) vec4<f32> {
    var src_alpha = overlay.alpha.y * input.vertex_alpha;
    if overlay.alpha.z > 0.5 {
        src_alpha *= textureSample(source_base_color, source_sampler, input.uv).a;
    }
    if overlay.alpha.x >= 0.0 && src_alpha < overlay.alpha.x {
        discard;
    }
    if src_alpha < 0.08 {
        discard;
    }

    // Shader-clock age: zero per-frame Rust material mutations; pauses automatically with globals.time.
    // Runtime ghosts encode spawn_time as `z = -(spawn_time + 1.0)` (< 0); Material Editor preview has `z >= 0.1`.
    let encoded_spawn = overlay.rim_noise.z;
    let lifetime = max(overlay.rim_noise.w, 0.05);
    var age = 0.22 + 0.12 * sin(globals.time * 2.5);
    if encoded_spawn < 0.0 {
        let spawn_time = max(-encoded_spawn - 1.0, 0.0);
        var dt = globals.time - spawn_time;
        // Handle Bevy's 3600s globals.time wrap cleanly.
        if dt < -1800.0 {
            dt += 3600.0;
        }
        age = clamp(dt / lifetime, 0.0, 1.0);
    }
    if age >= 0.999 {
        discard;
    }
    let life = pow(max(1.0 - age, 1e-4), 1.55);
    if life <= 0.004 {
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
    let rim = pow(max(1.0 - ndotv, 1e-4), max(overlay.rim_noise.x, 0.5));

    // Cohesive Bayer dither dissolve as the ghost nears the end of its lifetime.
    let dissolve_density = clamp(life * 1.15 + rim * 0.25, 0.0, 1.0);
    if dissolve_density < bayer4x4(vec2<u32>(input.clip.xy)) {
        discard;
    }

    let rim_boost = max(overlay.rim_noise.y, 0.5);
    let tint = overlay.emission_opacity.rgb;
    let opacity = overlay.emission_opacity.a;

    // Low interior fill + luminous cool-silver Fresnel silhouette so overlapping limbs read clean.
    let fill_alpha = clamp((0.14 + rim * 0.72) * opacity * life * src_alpha, 0.0, 1.0);
    let color = tint * (0.55 + rim * rim_boost);

    // Premultiplied output with gentle additive lift at silhouette edge.
    return vec4(color * fill_alpha, fill_alpha * 0.72);
}
