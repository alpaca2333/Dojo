import bevy_pbr::render::{
    mesh_functions::get_world_from_local,
    mesh_view_bindings::{globals, view},
    view_transformations::position_world_to_clip,
};

struct LightningFlareUniform {
    // rgb: linear core color, w: master intensity
    core_color: vec4<f32>,
    // rgb: linear mid color, w: hdr_scale (~2.85)
    mid_color: vec4<f32>,
    // rgb: linear outer color, w: unused
    outer_color: vec4<f32>,
    // x: time, y: fog_density, z: unused, w: unused
    params: vec4<f32>,
};

@group(constants::MATERIAL_BIND_GROUP) @binding(0)
var<uniform> flare: LightningFlareUniform;

struct FlareVertex {
    @builtin(instance_index) instance_index: u32,
    // Billboard world/local center
    @location(0) position: vec3<f32>,
    // -1..+1 billboard quad corners
    @location(1) quad: vec2<f32>,
    // x: world_scale, y: life (0..1), z: seed, w: mode (0.0 = 4-point endpoint flare, 1.0 = diamond micro-spark)
    @location(2) flare_meta: vec4<f32>,
};

struct FlareVertexOutput {
    @builtin(position) clip_position: vec4<f32>,
    @location(0) quad: vec2<f32>,
    @location(1) flare_meta: vec4<f32>,
    @location(2) cam_dist: f32,
};

@vertex
fn vertex(in: FlareVertex) -> FlareVertexOutput {
    let world_from_local = get_world_from_local(in.instance_index);
    let world_center = (world_from_local * vec4<f32>(in.position, 1.0)).xyz;

    let cam_right = normalize(view.world_from_view[0].xyz);
    let cam_up = normalize(view.world_from_view[1].xyz);

    let world_pos = world_center + (cam_right * in.quad.x + cam_up * in.quad.y) * in.flare_meta.x;
    let cam_dist = length(view.world_position.xyz - world_center);

    var out: FlareVertexOutput;
    out.clip_position = position_world_to_clip(world_pos);
    out.quad = in.quad;
    out.flare_meta = in.flare_meta;
    out.cam_dist = cam_dist;
    return out;
}

@fragment
fn fragment(in: FlareVertexOutput) -> @location(0) vec4<f32> {
    let life = in.flare_meta.y;
    let seed = in.flare_meta.z;
    let mode = in.flare_meta.w;

    if (life <= 0.001) {
        discard;
    }

    let r = length(in.quad);
    if (r >= 1.0) {
        discard;
    }

    let u_time = globals.time + flare.params.x;
    let u_fog_density = flare.params.y;
    let u_intensity = flare.core_color.w;
    let hdr_scale = flare.mid_color.w;

    let fog_transmittance = select(
        1.0,
        exp(-u_fog_density * u_fog_density * in.cam_dist * in.cam_dist),
        u_fog_density > 0.0,
    );

    var color = vec3<f32>(0.0);

    if (mode < 0.5) {
        // Mode 0: Rotating 4-point endpoint plasma flare (FLARE_FRAG 1:1 port)
        let edge = pow(1.0 - r, 2.2);
        let angle = u_time * 0.65 + seed * 6.2831853;
        let ca = cos(angle);
        let sa = sin(angle);
        let rot = vec2<f32>(
            in.quad.x * ca - in.quad.y * sa,
            in.quad.x * sa + in.quad.y * ca,
        );

        let star_h = exp(-abs(rot.y) * 26.0) * exp(-abs(rot.x) * 4.4);
        let star_v = exp(-abs(rot.x) * 26.0) * exp(-abs(rot.y) * 4.4);
        let glint = (star_h + star_v) * 0.42 * edge;

        let ring_d = (r - 0.34) * 14.0;
        let ring = exp(-(ring_d * ring_d)) * 0.24 * (0.75 + 0.25 * sin(u_time * 11.0 + seed * 5.0));

        let core = exp(-r * r * 54.0);
        let sheath = exp(-r * 6.8) * edge;
        let halo = exp(-r * 3.0) * edge;
        let pulse = 0.88 + 0.12 * sin(u_time * 9.3 + seed * 13.0);

        color = color + flare.outer_color.rgb * (halo * 0.20 + ring * 0.30);
        color = color + flare.mid_color.rgb * (sheath * 0.72 + glint * 0.55 + ring * 0.45);
        color = color + flare.core_color.rgb * (core * 2.35 + glint * 0.85);
        color = color * (u_intensity * hdr_scale * pulse * life * fog_transmittance);
    } else {
        // Mode 1: Drifting diamond-star micro-spark (SPARK_FRAG 1:1 port)
        let diamond = abs(in.quad.x) + abs(in.quad.y);
        let core = exp(-r * r * 18.0);
        let star = exp(-diamond * 4.8) * pow(1.0 - r, 1.6);
        let twinkle = 0.72 + 0.28 * sin(u_time * 18.0 + seed * 43.0);

        color = flare.mid_color.rgb * (star * 1.15) + flare.core_color.rgb * (core * 2.60);
        color = color * (life * twinkle * u_intensity * hdr_scale * fog_transmittance);
    }

    let max_comp = max(color.r, max(color.g, color.b));
    if (max_comp < 0.002) {
        discard;
    }

    return vec4<f32>(color, 1.0);
}
