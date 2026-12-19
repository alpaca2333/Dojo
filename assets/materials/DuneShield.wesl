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
    source_color: vec4<f32>,
    // x: shield_ratio (0..1), y: pulse_strength, z: hit_radius_m, w: hit_duration_sec
    dynamic_params: vec4<f32>,
    // xyz: impact world position, w: globals.time impact timestamp (< 0 = inactive)
    impact_0: vec4<f32>,
    impact_1: vec4<f32>,
    // rgb: linear HDR crimson-red impact color, a: intensity
    impact_color: vec4<f32>,
}

@group(constants::MATERIAL_BIND_GROUP) @binding(101) var<uniform> overlay: OverlayUniform;
@group(constants::MATERIAL_BIND_GROUP) @binding(102) var base_alpha: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(103) var base_sampler: sampler;

struct ShieldVertex {
    @builtin(position) clip: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) alpha_uv: vec2<f32>,
    @location(3) vertex_alpha: f32,
    @location(4) local_pos: vec3<f32>,
}

// Crisp hexagonal grid distance in 2D (returns 0 at cell border, 1 at cell center)
fn hex_edge(uv: vec2<f32>) -> f32 {
    let r = vec2<f32>(1.0, 1.7320508);
    let h = r * 0.5;
    let a = uv - r * floor(uv / r) - h;
    let b = (uv - h) - r * floor((uv - h) / r) - h;
    let gv = select(b, a, dot(a, a) < dot(b, b));
    let p = abs(gv);
    let d = max(dot(p, normalize(r)), p.x);
    return smoothstep(0.41, 0.495, d);
}

// Triplanar hexagonal/faceted lattice evaluated in object/world space for seam-free Dune facets
fn triplanar_hex(p: vec3<f32>, n: vec3<f32>, scale: f32) -> f32 {
    let w = pow(abs(n), vec3<f32>(4.0));
    let wn = w / max(w.x + w.y + w.z, 1e-4);
    let hx = hex_edge(p.yz * scale);
    let hy = hex_edge(p.xz * scale);
    let hz = hex_edge(p.xy * scale);
    return hx * wn.x + hy * wn.y + hz * wn.z;
}

// Evaluates localized Dune crimson impact bloom + expanding shockwave ring for one hit slot
fn eval_impact(
    world_pos: vec3<f32>,
    impact: vec4<f32>,
    hit_radius: f32,
    hit_duration: f32,
    hex_mask: f32,
) -> vec2<f32> {
    if (impact.w < -10.0) {
        return vec2<f32>(0.0, 0.0);
    }
    let age = globals.time - impact.w;
    if (age < 0.0 || age > hit_duration) {
        return vec2<f32>(0.0, 0.0);
    }
    let t = clamp(age / max(hit_duration, 0.05), 0.0, 1.0);
    let dist = distance(world_pos, impact.xyz);

    // 1. Intense crimson core right at the struck point
    let core_r = max(0.20, hit_radius * 0.62);
    let core = exp(-(dist * dist) / (2.0 * core_r * core_r)) * pow(1.0 - t, 1.65);

    // 2. Expanding hexagonal overload shockwave ring sweeping across the body surface
    let wave_r = 0.08 + age * (hit_radius * 2.5);
    let ring_w = mix(0.11, 0.22, t);
    let ring_dist = abs(dist - wave_r);
    let ring = exp(-(ring_dist * ring_dist) / (2.0 * ring_w * ring_w)) * pow(1.0 - t, 1.25);

    // Hexagonal/faceted cell highlight inside the struck region
    let local_area = smoothstep(hit_radius * 1.65, 0.05, dist) * (1.0 - t);
    let facet_boost = (core * 0.85 + ring * 0.95) * (0.45 + hex_mask * 1.45) + local_area * hex_mask * 0.65;

    let red_blend = clamp(core * 1.35 + ring * 0.95 + local_area * 0.35, 0.0, 1.0);
    return vec2<f32>(red_blend, facet_boost);
}

@vertex
fn vertex(input: Vertex) -> ShieldVertex {
    let rest = decompress_vertex(input, input.instance_index);
    @if(MORPH_TARGETS) let v = morph_vertex(rest, input.instance_index);
    @else let v = rest;
    @if(SKINNED) let world_from_local = skinning::skin_model(v.joint_indices, v.joint_weights, input.instance_index);
    @else let world_from_local = mesh_functions::get_world_from_local(input.instance_index);

    var out: ShieldVertex;
    out.normal = vec3<f32>(0.0, 1.0, 0.0);
    @if(VERTEX_NORMALS && SKINNED) out.normal = skinning::skin_normals(world_from_local, v.normal);
    @if(VERTEX_NORMALS && !SKINNED) out.normal = mesh_functions::mesh_normal_local_to_world(v.normal, input.instance_index);
    let n_unit = normalize(out.normal);

    var pos = mesh_functions::mesh_position_local_to_world(world_from_local, vec4<f32>(v.position, 1.0));
    // Slight normal shell inflation (default ~0.015m from rim_noise.y) hugs the silhouette cleanly
    let shell_offset = select(0.015, overlay.rim_noise.y, overlay.rim_noise.y > 0.001);
    let micro_ripple = sin(rest.position.y * 16.0 - globals.time * 2.4) * 0.0018;
    pos = vec4<f32>(pos.xyz + n_unit * (shell_offset + micro_ripple), 1.0);

    out.world = pos.xyz;
    out.local_pos = rest.position;
    out.clip = position_world_to_clip(pos.xyz);

    var uv = vec2<f32>(0.0);
    @if(VERTEX_UVS_A) uv = v.uv;
    @if(VERTEX_UVS_B) if overlay.alpha.w > 0.5 { uv = v.uv_b; }
    out.alpha_uv = (overlay.uv_transform * vec3<f32>(uv, 1.0)).xy;
    out.vertex_alpha = 1.0;
    @if(VERTEX_COLORS) out.vertex_alpha = v.color.a;
    return out;
}

@fragment
fn fragment(input: ShieldVertex) -> @location(0) vec4<f32> {
    if overlay.alpha.x >= 0.0 {
        var alpha = input.vertex_alpha * overlay.alpha.y;
        if overlay.alpha.z > 0.5 {
            alpha *= textureSample(base_alpha, base_sampler, input.alpha_uv).a;
        }
        if alpha < overlay.alpha.x {
            discard;
        }
    }

    let n = normalize(input.normal);
    let perspective = view.clip_from_view[3].w == 0.0;
    let view_dir = normalize(select(
        vec3<f32>(view.clip_from_world[0].z, view.clip_from_world[1].z, view.clip_from_world[2].z),
        view.world_position - input.world,
        perspective,
    ));

    // Pure edge-only Fresnel for 45-degree top-down readability:
    // Surfaces facing the camera (ndv >= 0.68) stay 100% transparent so the character's
    // hair, face, and outfit colors remain completely unobstructed; only grazing contours glow.
    let ndv = clamp(abs(dot(n, view_dir)), 0.0, 1.0);
    let rim_pow = max(1.5, overlay.rim_noise.x);
    let rim_mask = smoothstep(0.68, 0.06, ndv);
    let fresnel_soft = pow(1.0 - ndv, rim_pow) * rim_mask;
    let fresnel_sharp = pow(1.0 - ndv, rim_pow * 1.85) * rim_mask;

    // Subtle Dune prismatic hexagonal facets strictly confined to the grazing silhouette rim
    let hex_scale = max(6.0, overlay.rim_noise.z);
    let hex_grid = triplanar_hex(input.world, n, hex_scale);
    let scan_phase = fract(input.world.y * 0.45 - globals.time * (overlay.rim_noise.w * 0.14));
    let scan_band = smoothstep(0.0, 0.08, scan_phase) * smoothstep(0.22, 0.08, scan_phase);

    // Shield ratio feedback: rich electric blue when healthy, subtle violet flicker when < 30%
    let shield_ratio = clamp(overlay.dynamic_params.x, 0.0, 1.0);
    let low_shield = smoothstep(0.30, 0.05, shield_ratio);
    let low_flicker = 1.0 + low_shield * 0.25 * sin(globals.time * 18.0);

    let base_blue = overlay.emission_opacity.rgb;
    let low_tint = vec3<f32>(0.42, 0.14, 1.45) * 1.35;
    let idle_color = mix(base_blue, low_tint, low_shield * 0.45);

    // Evaluate both impact slots for localized crimson reddening + shockwave ring
    let hit_radius = max(0.25, overlay.dynamic_params.z);
    let hit_duration = max(0.15, overlay.dynamic_params.w);
    let imp0 = eval_impact(input.world, overlay.impact_0, hit_radius, hit_duration, hex_grid);
    let imp1 = eval_impact(input.world, overlay.impact_1, hit_radius, hit_duration, hex_grid);
    let red_blend = clamp(max(imp0.x, imp1.x), 0.0, 1.0);
    let red_energy = clamp(imp0.y + imp1.y, 0.0, 2.0) * max(0.2, overlay.impact_color.a);

    // Zero center fill: idle shield only appears along the grazing Fresnel rim
    let edge_contrib = (fresnel_soft * 0.72 + fresnel_sharp * 1.35) * low_flicker;
    let hex_rim = hex_grid * fresnel_soft * (0.42 + scan_band * 0.35);
    let base_shell = (edge_contrib + hex_rim + scan_band * fresnel_soft * 0.22) * overlay.emission_opacity.a;

    // Smoothly shift struck area from deep electric blue to incandescent Dune crimson-red
    let crimson_hdr = overlay.impact_color.rgb;
    let final_rgb = mix(idle_color, crimson_hdr, red_blend) * base_shell
        + crimson_hdr * (red_energy * (0.42 + fresnel_soft * 0.65));

    // Premultiplied additive on idle (alpha = 0) never darkens or clouds the character interior
    let final_alpha = clamp(red_blend * 0.20, 0.0, 0.24);
    return vec4<f32>(final_rgb, final_alpha);
}
