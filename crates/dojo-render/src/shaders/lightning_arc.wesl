import bevy_pbr::render::{
    mesh_functions::get_world_from_local,
    mesh_view_bindings::{globals, view},
    view_transformations::position_world_to_clip,
};

struct LightningArcUniform {
    // rgb: linear core color, w: master intensity
    core_color: vec4<f32>,
    // rgb: linear mid sheath color, w: thickness scale
    mid_color: vec4<f32>,
    // rgb: linear outer corona color, w: hdr_scale (~2.85)
    outer_color: vec4<f32>,
    // x: time, y: flow_speed, z: pulse_strength, w: fog_density
    params: vec4<f32>,
};

@group(constants::MATERIAL_BIND_GROUP) @binding(0)
var<uniform> arc: LightningArcUniform;

struct LightningVertex {
    @builtin(instance_index) instance_index: u32,
    @location(0) position: vec3<f32>,
    @location(1) tangent: vec3<f32>,
    // x: aSide (-1 or +1), y: aWidth (half-width in meters)
    @location(2) side_width: vec2<f32>,
    // x: alongT, y: intensityWeight, z: coreSharpness, w: strandSeed
    @location(3) strand_meta: vec4<f32>,
};

struct LightningVertexOutput {
    @builtin(position) clip_position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) strand_meta: vec4<f32>,
    @location(2) cam_dist: f32,
};

@vertex
fn vertex(in: LightningVertex) -> LightningVertexOutput {
    let world_from_local = get_world_from_local(in.instance_index);
    let world_center = (world_from_local * vec4<f32>(in.position, 1.0)).xyz;
    let raw_tangent = (world_from_local * vec4<f32>(in.tangent, 0.0)).xyz;
    let tan_len = length(raw_tangent);
    let world_tangent = select(vec3<f32>(0.0, 1.0, 0.0), raw_tangent / tan_len, tan_len > 1e-5);

    let to_cam = view.world_position.xyz - world_center;
    let cam_dist = length(to_cam);
    let view_dir = select(vec3<f32>(0.0, 0.0, 1.0), to_cam / cam_dist, cam_dist > 1e-4);

    var side_dir = cross(world_tangent, view_dir);
    let side_len = length(side_dir);
    if (side_len < 1e-4) {
        let alt_up = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(world_tangent.y) < 0.9);
        side_dir = normalize(cross(world_tangent, alt_up));
    } else {
        side_dir = side_dir / side_len;
    }

    // Slight perspective compensation so delicate filaments stay readable from afar
    let dist_boost = 1.0 + clamp(cam_dist * 0.016, 0.0, 0.38);
    let thickness_scale = arc.mid_color.w;
    let half_width = in.side_width.y * thickness_scale * dist_boost;

    let expanded_world = world_center + side_dir * (in.side_width.x * half_width);

    var out: LightningVertexOutput;
    out.clip_position = position_world_to_clip(expanded_world);
    out.uv = vec2<f32>(in.strand_meta.x, in.side_width.x);
    out.strand_meta = in.strand_meta;
    out.cam_dist = cam_dist;
    return out;
}

fn hash11(p_in: f32) -> f32 {
    var p = fract(p_in * 0.1031);
    p = p * (p + 33.33);
    p = p * (p + p);
    return fract(p);
}

fn noise1d(x: f32) -> f32 {
    let i = floor(x);
    let f = fract(x);
    let u = f * f * (3.0 - 2.0 * f);
    return mix(hash11(i), hash11(i + 1.0), u);
}

@fragment
fn fragment(in: LightningVertexOutput) -> @location(0) vec4<f32> {
    let t = in.uv.x;
    let cross_coord = in.uv.y; // -1..+1
    let intensity_weight = in.strand_meta.y;
    let sharpness = in.strand_meta.z;
    let seed = in.strand_meta.w;

    // Negative pulse slot on a sharp bolt denotes explicit layer time (seek/pause).
    let u_time = select(globals.time + arc.params.x, arc.params.x, arc.params.z < 0.0);
    let u_flow_speed = arc.params.y;
    let u_pulse_strength = arc.params.z;
    let u_fog_density = arc.params.w;
    let u_intensity = arc.core_color.w;
    let hdr_scale = arc.outer_color.w;

    // Negative sharpness selects a straight-edged discharge. Keep the centerline
    // on the authored polyline; only the current travels between strikes.
    let aa = clamp(fwidth(cross_coord) * 0.5, 0.006, 0.5);
    if (sharpness < 0.0) {
        let d = abs(cross_coord);
        // Short bright return stroke with an asymmetric tail, never displace the axis.
        let front = fract(u_time * u_flow_speed * 1.7) * 1.48 - 0.12 - t;
        let surge = max(0.0, 1.0 - abs(front) * select(17.0, 3.3, front > 0.0));
        let main = sharpness > -1.1;
        let radius = select(0.085, 0.073, main) + surge * 0.046;
        let core = 1.0 - smoothstep(radius - aa, radius + aa, d);
        let edge = max(0.0, 1.0 - d * 3.25);
        let falloff = max(0.0, 1.0 - d);
        let hot = select(1.35, 3.4, main) * core;
        let rgb = arc.core_color.rgb * hot + arc.mid_color.rgb * (edge * edge * 1.35)
            + arc.outer_color.rgb * (falloff * falloff * 0.32);
        let fog = exp(-u_fog_density * u_fog_density * in.cam_dist * in.cam_dist);
        return vec4<f32>(rgb * (intensity_weight * u_intensity * hdr_scale * fog * (0.77 + surge * 1.26)), 1.0);
    }

    // High-frequency lateral plasma shimmer flowing along the strand
    let flow = t * 15.0 - u_time * (6.2 * u_flow_speed) + seed * 19.7;
    let micro_wave =
        (noise1d(flow) - 0.5) * 0.088 +
        (noise1d(flow * 2.6 + 7.3) - 0.5) * 0.042;
    let end_pin = smoothstep(0.0, 0.07, t) * smoothstep(1.0, 0.93, t);
    let d = abs(cross_coord + micro_wave * end_pin);

    // Graceful tip taper on branches; seamless join into flares on main strands
    let branch_tip = smoothstep(1.0, 0.52, t) * smoothstep(0.0, 0.05, t);
    let main_tip = smoothstep(0.0, 0.015, t) * smoothstep(1.0, 0.985, t);
    let tip_mask = select(main_tip, branch_tip, sharpness > 1.08);

    // Traveling current surge gliding from start -> end
    let surge_phase = fract(t * 0.78 - u_time * (0.85 * u_flow_speed) + seed * 0.31);
    let surge_diff = (surge_phase - 0.5) * 4.0;
    let surge_wave = exp(-(surge_diff * surge_diff));

    // Smooth organic electrical breathing (lively without harsh strobing)
    let breath =
        0.88 +
        0.08 * sin(u_time * 6.8 + seed * 11.0) +
        0.04 * sin(u_time * 17.5 + seed * 4.7);
    let energy_mod = breath * (1.0 + surge_wave * u_pulse_strength);

    // Subtle plasma beading along the core for crisp crystalline luminance
    let bead = 0.84 + 0.34 * noise1d(t * 24.0 - u_time * (8.5 * u_flow_speed) + seed * 31.0);

    // 3-lobe continuous radial optical profile (exact 0.0 at d = 1.0, zero hard quad edges)
    let core_d = d * (1.0 + 0.30 * (sharpness - 1.0));
    let core = exp(-core_d * core_d * 220.0) * bead;

    let sheath = exp(-d * (9.5 * sharpness)) * (0.86 + 0.24 * surge_wave);

    let edge_fade = pow(max(0.0, 1.0 - d), 3.0);
    let corona = edge_fade * exp(-d * 3.2);

    var color = vec3<f32>(0.0);
    color = color + arc.outer_color.rgb * (corona * 0.26);
    color = color + arc.mid_color.rgb * (sheath * 1.25);
    color = color + arc.core_color.rgb * (core * 3.60);

    let fog_transmittance = select(
        1.0,
        exp(-u_fog_density * u_fog_density * in.cam_dist * in.cam_dist),
        u_fog_density > 0.0,
    );

    color = color * (intensity_weight * u_intensity * hdr_scale * energy_mod * tip_mask * fog_transmittance);

    let max_comp = max(color.r, max(color.g, color.b));
    if (max_comp < 0.002) {
        discard;
    }

    return vec4<f32>(color, 1.0);
}
