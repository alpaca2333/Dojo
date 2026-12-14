import bevy_pbr::render::{mesh_functions, view_transformations::position_world_to_clip};

struct BillboardOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) world_position: vec4<f32>,
    @location(1) world_normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @location(3) @interpolate(flat) color: vec4<f32>,
    @location(4) @interpolate(flat) style: vec4<f32>,
    @location(5) @interpolate(flat) custom_uv: vec4<f32>,
}

@vertex
fn vertex(
    @builtin(instance_index) instance: u32,
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @location(3) color: vec4<f32>,
    @location(4) style: vec4<f32>,
    @location(5) custom_uv: vec4<f32>,
) -> BillboardOutput {
    var out: BillboardOutput;
    let world_from_local = mesh_functions::get_world_from_local(instance);
    out.world_position = world_from_local * vec4<f32>(position, 1.0);
    out.position = position_world_to_clip(out.world_position.xyz);
    let wn = (world_from_local * vec4<f32>(normal, 0.0)).xyz;
    let wn_len = length(wn);
    out.world_normal = select(vec3<f32>(0.0, 1.0, 0.0), wn / max(wn_len, 1e-6), wn_len > 1e-6);
    out.uv = uv;
    out.color = color;
    out.style = style;
    out.custom_uv = custom_uv;
    return out;
}
