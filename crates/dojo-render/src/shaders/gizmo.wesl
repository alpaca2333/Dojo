// The SDR editor overlay does not use scene lighting, fog or tone mapping.
// Keep the mesh vertex path (instancing / GPU preprocessing) but not PBR shading.
@group(constants::MATERIAL_BIND_GROUP) @binding(0)
var<uniform> base_color: vec4<f32>;

@fragment
fn fragment() -> @location(0) vec4<f32> {
    return base_color;
}
