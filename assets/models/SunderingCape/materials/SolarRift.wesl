import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::globals,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::main_pass_post_lighting_processing,
};

// The sun occupies a small part of the equirectangular vault. Leave the distant
// stars fixed, and advect only the projected photosphere and its prominences.
@fragment
fn fragment(in: VertexOutput, @builtin(front_facing) front: bool) -> FragmentOutput {
    var sample_vertex = in;
    let time = globals.time;
    var wave = 0.0;
    @if(VERTEX_UVS_A) {
        let p = (in.uv - vec2<f32>(0.573, 0.665)) * vec2<f32>(1.7, 1.0);
        let weight = 1.0 - smoothstep(0.062, 0.112, length(p));
        let shear = sin(p.y * 137.0 + time * 0.38 + sin(91.0 * p.x));
        wave = sin((p.x - p.y) * 153.0 - time * 0.67 + shear);
        sample_vertex.uv += weight * vec2<f32>(shear * 0.00052, wave * 0.00093);
    }
    let surface = pbr_input_from_standard_material(sample_vertex, front);
    let rgb = surface.material.base_color.rgb;
    let corona = smoothstep(0.095, 0.88, rgb.r) * (0.42 + wave * 0.13);
    let core = smoothstep(0.48, 0.94, min(rgb.r, rgb.g));
    // Preserve the blue dust in the shadows after ACES, without lighting the void uniformly.
    let dust = max(rgb.b - rgb.r, 0.0) * (1.0 - smoothstep(0.04, 0.35, rgb.b));
    let radiance = rgb * (1.0 + corona + 2.1 * core) + dust * vec3<f32>(0.25, 0.4, 0.78);
    var out: FragmentOutput;
    out.color = main_pass_post_lighting_processing(surface, vec4<f32>(radiance, 1.0));
    return out;
}
