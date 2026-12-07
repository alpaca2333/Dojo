#define_import_path dojo_render::vfx_billboard

#import bevy_pbr::{mesh_functions, view_transformations::position_world_to_clip}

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
    out.world_position = mesh_functions::get_world_from_local(instance) * vec4<f32>(position, 1.0);
    out.position = position_world_to_clip(out.world_position.xyz);
    out.world_normal = normal;
    out.uv = uv;
    out.color = color;
    out.style = style;
    out.custom_uv = custom_uv;
    return out;
}
