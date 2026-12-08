import bevy_pbr::render::{forward_io::VertexOutput, mesh_view_bindings::view};

struct ProceduralSkyUniform {
    zenith_color: vec4<f32>,
    horizon_color: vec4<f32>,
    ground_color: vec4<f32>,
    sun_dir_and_intensity: vec4<f32>,
    sun_color: vec4<f32>,
};

@group(constants::MATERIAL_BIND_GROUP) @binding(0)
var<uniform> sky: ProceduralSkyUniform;

@fragment
fn fragment(in: VertexOutput) -> @location(0) vec4<f32> {
    let dir = normalize(in.world_position.xyz - view.world_position.xyz);
    let h = dir.y;

    var sky_col: vec3<f32>;
    if (h >= 0.0) {
        let t = pow(clamp(h, 0.0, 1.0), 0.58);
        sky_col = mix(sky.horizon_color.rgb, sky.zenith_color.rgb, t);
    } else {
        let t = pow(clamp(-h, 0.0, 1.0), 0.48);
        sky_col = mix(sky.horizon_color.rgb * 0.85, sky.ground_color.rgb, t);
    }

    let sun_intensity = sky.sun_dir_and_intensity.w;
    if (sun_intensity > 0.001) {
        let sun_dir = normalize(sky.sun_dir_and_intensity.xyz);
        let sun_dot = max(dot(dir, sun_dir), 0.0);
        let halo = pow(sun_dot, 10.0) * 0.22 * sun_intensity;
        let tight_glow = pow(sun_dot, 128.0) * 0.38 * sun_intensity;
        let disc = smoothstep(0.9988, 0.9995, sun_dot) * 0.75 * sun_intensity;
        sky_col += sky.sun_color.rgb * (halo + tight_glow + disc);
    }

    // Scale by DOJO_ACES_PRE_EXPOSURE (1.08 / 0.6 = 1.80) packed in sun_color.w to match Three.js ACES sky brightness
    let exposure_scale = sky.sun_color.w;
    return vec4<f32>(sky_col * exposure_scale, 1.0);
}
