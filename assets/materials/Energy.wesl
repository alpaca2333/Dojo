import bevy_pbr::render::{
    forward_io::{Vertex, decompress_vertex},
    mesh_functions,
    skinning,
    view_transformations::position_world_to_clip,
    mesh_view_bindings::{globals, view},
};
@if(MORPH_TARGETS) import bevy_pbr::render::mesh::morph_vertex;

struct OverlayUniform {
    emission_opacity: vec4<f32>,
    rim_noise: vec4<f32>,
    alpha: vec4<f32>,
    uv_transform: mat3x3<f32>,
}

@group(constants::MATERIAL_BIND_GROUP) @binding(101) var<uniform> overlay: OverlayUniform;
@group(constants::MATERIAL_BIND_GROUP) @binding(102) var base_alpha: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(103) var base_sampler: sampler;

struct OverlayVertex {
    @builtin(position) clip: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) alpha_uv: vec2<f32>,
    @location(3) vertex_alpha: f32,
    @location(4) noise: f32,
}

// Spatially coherent waves, evaluated on the original mesh (not by vertex index).
fn noise_field(p: vec3<f32>, time: f32) -> f32 {
    return 0.55 * sin(dot(p, vec3(0.81, 1.21, -0.63)) + time)
        + 0.30 * sin(dot(p, vec3(-1.8, 0.54, 2.2)) - 1.27 * time)
        + 0.15 * sin(dot(p, vec3(3.7, -2.9, 0.83)) + 0.81 * time);
}

@vertex
fn vertex(input: Vertex) -> OverlayVertex {
    let rest = decompress_vertex(input, input.instance_index);
    @if(MORPH_TARGETS) let v = morph_vertex(rest, input.instance_index);
    @else let v = rest;
    @if(SKINNED) let world_from_local = skinning::skin_model(v.joint_indices, v.joint_weights, input.instance_index);
    @else let world_from_local = mesh_functions::get_world_from_local(input.instance_index);
    var out: OverlayVertex;
    out.normal = vec3(0.0, 1.0, 0.0);
    @if(VERTEX_NORMALS && SKINNED) out.normal = skinning::skin_normals(world_from_local, v.normal);
    @if(VERTEX_NORMALS && !SKINNED) out.normal = mesh_functions::mesh_normal_local_to_world(v.normal, input.instance_index);
    var position = mesh_functions::mesh_position_local_to_world(world_from_local, vec4(v.position, 1.0));
    out.noise = 0.0;
    if overlay.rim_noise.y > 0.0 {
        out.noise = noise_field(rest.position * overlay.rim_noise.z, globals.time * overlay.rim_noise.w);
        position = vec4(position.xyz + out.normal * (out.noise * overlay.rim_noise.y), 1.0);
    }
    out.world = position.xyz;
    out.clip = position_world_to_clip(position.xyz);
    var uv = vec2(0.0);
    @if(VERTEX_UVS_A) uv = v.uv;
    @if(VERTEX_UVS_B) if overlay.alpha.w > 0.5 { uv = v.uv_b; }
    out.alpha_uv = (overlay.uv_transform * vec3(uv, 1.0)).xy;
    out.vertex_alpha = 1.0;
    @if(VERTEX_COLORS) out.vertex_alpha = v.color.a;
    return out;
}

@fragment
fn fragment(input: OverlayVertex) -> @location(0) vec4<f32> {
    if overlay.alpha.x >= 0.0 {
        var alpha = input.vertex_alpha * overlay.alpha.y;
        if overlay.alpha.z > 0.5 { alpha *= textureSample(base_alpha, base_sampler, input.alpha_uv).a; }
        if alpha < overlay.alpha.x { discard; }
    }
    let perspective = view.clip_from_view[3].w == 0.0;
    let direction = normalize(select(
        vec3(view.clip_from_world[0].z, view.clip_from_world[1].z, view.clip_from_world[2].z),
        view.world_position - input.world, perspective));
    let rim = pow(1.0 - clamp(abs(dot(normalize(input.normal), direction)), 0.0, 1.0), overlay.rim_noise.x);
    let opacity = overlay.emission_opacity.a;
    if overlay.rim_noise.y == 0.0 {
        // Premultiplied blend with zero alpha gives HDR additive light.
        return vec4(overlay.emission_opacity.rgb * (rim * opacity), 0.0);
    }
    let alpha = opacity * clamp(0.15 + rim * 0.55 + input.noise * 0.35, 0.0, 1.0);
    return vec4(overlay.emission_opacity.rgb * alpha, alpha);
}
