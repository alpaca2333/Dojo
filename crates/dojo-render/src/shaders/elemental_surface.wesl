// Continuous ground field: RGBA = fire, ice, electricity, poison.
// Vertex color = thermo-electric, cryo-poison, superconduct, spread front.
import bevy_pbr::render::forward_io::VertexOutput;
import bevy_pbr::render::mesh_view_bindings::{globals, lights, view};

struct ElementalSurfaceUniform {
    /// xy: world origin (min_x, min_z) of the 256x256 field window, z: inv_world_span, w: cell_size
    field_origin_size: vec4<f32>,
    /// rgb: linear fire accent, w: fire hdr_boost
    fire_color: vec4<f32>,
    /// rgb: linear ice accent, w: ice specular_strength
    ice_color: vec4<f32>,
    /// rgb: linear electric accent, w: electric pulse_speed
    electric_color: vec4<f32>,
    /// rgb: linear poison accent, w: poison bubble_speed
    poison_color: vec4<f32>,
    /// x: time_offset, y: edge_softness, z: fog_density, w: master_opacity
    params: vec4<f32>,
};

@group(constants::MATERIAL_BIND_GROUP) @binding(0)
var<uniform> surface: ElementalSurfaceUniform;

@group(constants::MATERIAL_BIND_GROUP) @binding(1)
var field_tex: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(2)
var field_sampler: sampler;

@group(constants::MATERIAL_BIND_GROUP) @binding(3)
var fbm_tex: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(4)
var fbm_sampler: sampler;

@group(constants::MATERIAL_BIND_GROUP) @binding(5)
var voronoi_tex: texture_2d<f32>;
@group(constants::MATERIAL_BIND_GROUP) @binding(6)
var voronoi_sampler: sampler;

// Factor a cubic B-spline into four hardware bilinear taps. This rounds the
// staircase *before* erosion, with positive weights even on one-cell trails.
fn sample_field(uv: vec2<f32>) -> vec4<f32> {
    let texel = 1.0 / f32(textureDimensions(field_tex, 0).x);
    let f = fract(uv / texel - 0.5);
    let g = 1.0 - f;
    let w0 = g * g * g / 6.0;
    let w3 = f * f * f / 6.0;
    let left = w0 + (4.0 - 6.0 * f * f) / 6.0 + 3.0 * w3;
    let right = 1.0 - left;
    let lo = uv - (f + w0 / left) * texel;
    let hi = uv + (g + w3 / right) * texel;
    let a = textureSampleLevel(field_tex, field_sampler, lo, 0.0);
    let b = textureSampleLevel(field_tex, field_sampler, vec2<f32>(hi.x, lo.y), 0.0);
    let c = textureSampleLevel(field_tex, field_sampler, vec2<f32>(lo.x, hi.y), 0.0);
    let d = textureSampleLevel(field_tex, field_sampler, hi, 0.0);
    return mix(mix(a, b, right.x), mix(c, d, right.x), right.y);
}

fn fbm(uv: vec2<f32>) -> f32 {
    return textureSampleLevel(fbm_tex, fbm_sampler, uv, 0.0).r - 0.5;
}

fn cell_distance(uv: vec2<f32>) -> f32 {
    return textureSampleLevel(voronoi_tex, voronoi_sampler, uv, 0.0).r;
}

struct Facets {
    slope: vec2<f32>,
    ridge: f32,
};

// surfaceRock stores the original F1 * 1.15 in R (six sites per axis), F2-F1 in G.
// Negative curvature isolates the creases between cones, not rings around
// their centers. Reuse the same four taps for a world-space micro-normal.
fn facets(uv: vec2<f32>, center: f32, radius: f32) -> Facets {
    let dx = vec2<f32>(radius, 0.0);
    let dy = dx.yx;
    let east = cell_distance(uv + dx);
    let west = cell_distance(uv - dx);
    let north = cell_distance(uv + dy);
    let south = cell_distance(uv - dy);
    let scale = 1.0 / (6.9 * radius);
    let slope = vec2<f32>(east - west, north - south) * (0.5 * scale);
    let ridge = max(4.0 * center - east - west - north - south, 0.0) * scale;
    return Facets(slope, ridge);
}

// Base occlusion and emitted radiance share coverage. Emission is already
// in linear HDR framebuffer units; do not attenuate it by base opacity again.
fn layer(base: vec3<f32>, opacity: f32, emission: vec3<f32>, coverage: f32) -> vec4<f32> {
    return vec4<f32>(base * opacity + emission, opacity) * coverage;
}

fn over(top: vec4<f32>, bottom: vec4<f32>) -> vec4<f32> {
    return top + bottom * (1.0 - top.a);
}

fn lava(p: vec2<f32>, warp: vec2<f32>, grain: f32, fine: f32, heat: f32, time: f32,
        pixel: f32, reaction: f32, rim: f32, mask: f32) -> vec4<f32> {
    // Keep both scales of fractured rock fixed in the world. Only the hot
    // material inside the beds moves, at two different rates and directions.
    let rock_uv = p * 0.112 + warp * 0.087 + vec2<f32>(0.17, 0.36);
    let seam = textureSampleLevel(voronoi_tex, voronoi_sampler, rock_uv, 0.0).g;
    let chips = textureSampleLevel(voronoi_tex, voronoi_sampler,
        p.yx * 0.39 + warp * 0.11, 0.0).g;
    let eddy = fbm(p.yx * vec2<f32>(0.62, 0.83) + warp * 0.25
                 + vec2<f32>(0.12, -0.19) * time + vec2<f32>(heat, -heat) * 0.31);
    let tide = smoothstep(-0.18, 0.19, heat + 0.43 * grain + 0.24 * eddy);
    let pool = smoothstep(-0.04, 0.24, heat + 0.68 * fine + 0.45 * eddy);
    let charge = smoothstep(0.33, 0.97, sin(time * 13.0 + eddy * 6.0 + grain * 11.0));
    let hot_path = smoothstep(-0.19, 0.10, grain + 0.43 * fine + 0.48 * heat);
    let aa = clamp(pixel * 0.53, 0.014, 0.09);
    let width = 0.025 + 0.032 * tide + 0.028 * pool;
    let channel = seam + 0.078 * eddy + 0.032 * fine;
    let stream = (1.0 - smoothstep(width - aa, width + aa, channel)) * hot_path;
    let core = (1.0 - smoothstep(0.012, width + aa, channel)) * hot_path;
    let bank = 1.0 - smoothstep(0.025, 0.19 + 0.08 * tide, seam);
    let detail = 1.0 - smoothstep(0.032, 0.11, pixel);
    let fracture = (1.0 - smoothstep(0.018, 0.086, chips)) * detail;
    let sparks = fracture * smoothstep(0.37, 0.92, pool + 0.35 * bank);
    let crust = vec3<f32>(0.054, 0.021, 0.016) * (0.91 + fine - 0.58 * fracture);
    let red = mix(vec3<f32>(1.0, 0.065, 0.004), vec3<f32>(0.78, 0.012, 0.17), reaction);
    let ember = mix(surface.fire_color.rgb, vec3<f32>(1.0, 0.074, 0.38), reaction);
    let gold = mix(vec3<f32>(1.0, 0.68, 0.16), vec3<f32>(1.0, 0.49, 0.78), reaction);
    let bed = red * (0.033 + 0.17 * tide + 0.53 * pool + bank * (0.10 + 0.40 * hot_path));
    let river = mix(ember, gold, core) * stream * (1.04 + surface.fire_color.w * (0.36 * tide + 0.27 * core));
    let glow = bed + river + ember * sparks * (0.24 + 0.68 * tide + reaction * charge);
    // Broken, cooling perimeter instead of a continuous luminous outline.
    let lip = rim * smoothstep(0.02, 0.31, fine + heat + 0.28 * bank);
    let emission = glow * (1.0 - 0.57 * rim) + ember * lip * (0.32 + 0.73 * fracture);
    return layer(crust, 0.965 - 0.24 * rim, emission, mask);
}

fn glaze(p: vec2<f32>, warp: vec2<f32>, normal: vec3<f32>, eye: vec3<f32>, grain: f32, fine: f32,
         pixel: f32, current: f32, frozen: f32, superconduct: f32, mist: f32, rim: f32, mask: f32) -> vec4<f32> {
    var key = vec3<f32>(0.38, 0.86, -0.34);
    if (lights.n_directional_lights > 0u) {
        key = lights.directional_lights[0].direction_to_light;
    }
    // Broad glacial fracture network (low frequency) instead of dense uniform Voronoi honeycomb.
    let macro_uv = p * 0.095 + warp * 0.068 + vec2<f32>(0.11, 0.27);
    let macro_sample = textureSampleLevel(voronoi_tex, voronoi_sampler, macro_uv, 0.0);
    let seam_main = macro_sample.g;
    let sub_uv = p.yx * 0.215 + warp * 0.095 + vec2<f32>(0.41, 0.13);
    let seam_sub = textureSampleLevel(voronoi_tex, voronoi_sampler, sub_uv, 0.0).g;

    let f = facets(macro_uv, macro_sample.r, clamp(pixel * 0.24, 0.012, 0.028));
    let grad = vec3<f32>(f.slope.x, 0.0, f.slope.y);
    let n = normalize(normal - (grad - normal * dot(grad, normal)) * 0.36);

    let h = eye + key;
    let noh = dot(n, h) * inverseSqrt(max(dot(h, h), 1e-6));
    let glint = smoothstep(0.945, 0.968, noh) * 0.30 + smoothstep(0.985, 0.996, noh) * 0.95;
    let facing = 1.0 - saturate(abs(dot(n, eye)));
    let fresnel = facing * facing * facing;

    // Sweeping razor-sharp stress fractures modulated so they read as dramatic glacial cracks, not tiles.
    let crack_aa = clamp(pixel * 0.24, 0.008, 0.045);
    let main_crack = (1.0 - smoothstep(0.006, 0.034 + crack_aa, seam_main))
        * smoothstep(-0.34, 0.14, grain + 0.38 * fine);
    let sub_crack = (1.0 - smoothstep(0.004, 0.021 + crack_aa, seam_sub))
        * smoothstep(0.02, 0.30, fine - 0.22 * grain) * 0.68;
    let crack = saturate(max(main_crack, sub_crack));
    let crack_halo = (1.0 - smoothstep(0.02, 0.13 + crack_aa, seam_main))
        * smoothstep(-0.28, 0.18, grain + 0.32 * fine) * 0.42;

    // Prismatic mirror-glacier palette: richer periwinkle-sapphire depth -> turquoise-cyan -> frost white.
    let deep_col = mix(vec3<f32>(0.09, 0.20, 0.56), vec3<f32>(0.04, 0.34, 0.32), frozen);
    let mid_col = mix(vec3<f32>(0.14, 0.72, 1.0), vec3<f32>(0.08, 0.90, 0.64), frozen);
    let ice_white = mix(vec3<f32>(0.92, 0.99, 1.0), vec3<f32>(0.55, 1.0, 0.85), frozen);

    let depth_t = smoothstep(-0.24, 0.36, grain * 0.65 + fine * 0.45 + mist * 0.50);
    let sheen_band = smoothstep(0.14, 0.42, dot(n, key) * 0.45 + grain * 0.52 + fine * 0.25);
    let base = mix(deep_col, mid_col, depth_t) * (0.58 + 0.42 * sheen_band);

    // Crisp luminous frosted rim + internal prismatic reflection + razor cracks.
    let frost_edge = rim * (0.82 + 0.52 * smoothstep(-0.22, 0.28, fine));
    let frost = mix(mid_col, ice_white, 0.66) * (0.44 * fresnel + 0.22 * mist + 0.96 * frost_edge)
        + mid_col * crack_halo;
    let veins = ice_white * crack * 1.48;
    let flash = ice_white * (glint * surface.ice_color.w * 1.25);
    let wire = superconduct * max(crack, crack_halo * 1.35) * smoothstep(0.22, 0.92, current);

    let ice = layer(base, 0.70 + mist * 0.14 + frost_edge * 0.14, max(frost, max(veins, flash)), 1.0);
    let radiance = mix(ice.rgb, vec3<f32>(1.15, 1.92, 2.05), wire);
    return vec4<f32>(radiance, ice.a) * mask;
}

fn ionization(p: vec2<f32>, warp: vec2<f32>, grain: f32, fine: f32, voltage: f32,
              pixel: f32, current: f32, wave: f32, rim: f32, mask: f32) -> vec4<f32> {
    // Ultra-transparent ionized floor sheen (lets the real floor show cleanly through) with
    // sharp high-frequency Lichtenberg lightning veins floating on top.
    let detail = 1.0 - smoothstep(0.038, 0.12, pixel);
    let crack_aa = clamp(pixel * 0.26, 0.007, 0.044);

    // Higher-frequency warped Lichtenberg lightning fractures (crisp branching, never blurry goo).
    let uv_main = p * 0.34 + warp * 0.18 + vec2<f32>(0.31, 0.17);
    let seam_main = textureSampleLevel(voronoi_tex, voronoi_sampler, uv_main, 0.0).g;
    let uv_twig = p.yx * 0.68 + warp * 0.24 + vec2<f32>(0.63, 0.11);
    let seam_twig = textureSampleLevel(voronoi_tex, voronoi_sampler, uv_twig, 0.0).g;

    let pulse = smoothstep(-0.20, 0.88, wave);
    let surge = smoothstep(0.24, 0.94, current) * (0.30 + 0.70 * pulse);
    let branch_gate = smoothstep(-0.22, 0.22, grain * 0.72 + fine * 0.58 + 0.30 * wave);

    let core_main = (1.0 - smoothstep(0.004, 0.024 + crack_aa, seam_main)) * branch_gate * detail;
    let halo_main = (1.0 - smoothstep(0.012, 0.085 + crack_aa, seam_main)) * branch_gate * detail;
    let core_twig = (1.0 - smoothstep(0.003, 0.017 + crack_aa, seam_twig))
        * smoothstep(0.04, 0.38, fine + 0.36 * wave) * detail * 0.84;
    let wire = saturate(max(core_main, core_twig));

    // Rich, saturated deep electric royal/cobalt blue fractures (low green avoids pale baby-blue washout).
    let hue_mix = smoothstep(-0.18, 0.28, grain * 0.85 + 0.42 * sin(dot(p, vec2<f32>(1.3, -0.95)) + voltage * 0.75));
    let electric_blue = vec3<f32>(0.008, 0.16, 1.0);
    let deep_cobalt = vec3<f32>(0.015, 0.05, 1.0);
    let arc_col = mix(electric_blue, deep_cobalt, hue_mix * 0.58);
    let hot_blue = vec3<f32>(0.24, 0.58, 1.0);

    // Whisper-light translucent ionized blue tint (keeps floor tiles cleanly readable).
    let floor_tint = vec3<f32>(0.008, 0.028, 0.135) * (0.85 + 0.30 * fine);
    let halo_glow = arc_col * (halo_main * (0.42 + 0.68 * pulse) + 0.03 * pulse);
    let scar_glow = mix(arc_col, hot_blue, saturate(0.15 + 0.45 * surge)) * wire * (0.85 + 1.15 * surge);
    // Crisp intermittent perimeter crackle to demarcate the electrified boundary cleanly.
    let rim_crackle = rim * smoothstep(0.06, 0.48, fine + 0.48 * pulse) * (0.48 + 0.78 * surge);
    let rim_glow = mix(arc_col, hot_blue, 0.22 * surge) * rim_crackle;

    // Base alpha kept very low (~0.09..0.13) so the ground underneath stays cleanly visible.
    let opacity = clamp(0.10 * (1.0 - 0.52 * rim) + 0.14 * halo_main + 0.32 * wire, 0.02, 0.46);
    return layer(floor_tint, opacity, halo_glow + scar_glow + rim_glow, mask);
}

fn acid(p: vec2<f32>, grain: f32, fine: f32, flow: f32, clock: f32, pixel: f32,
        frozen: f32, front: f32, rim: f32, mask: f32) -> vec4<f32> {
    // Juicy cel-shaded alchemy bog: deep obsidian-plum pool with sharp radioactive lime currents.
    let swirl = flow * 0.92 + grain * 0.56 + 0.18 * sin(p.x * 2.15 - p.y * 1.80 + clock * 0.85);
    let cel_aa = clamp(pixel * 0.32, 0.015, 0.055);
    let mid_band = smoothstep(0.03 - cel_aa, 0.09 + cel_aa, swirl);
    let hi_band = smoothstep(0.21 - cel_aa, 0.27 + cel_aa, swirl + fine * 0.32);

    let plum_core = vec3<f32>(0.044, 0.008, 0.092);
    let deep_sludge = mix(vec3<f32>(0.052, 0.23, 0.022), vec3<f32>(0.025, 0.22, 0.20), frozen);
    let acid_lime = mix(vec3<f32>(0.26, 0.92, 0.03), vec3<f32>(0.08, 0.95, 0.62), frozen);
    let chartreuse = mix(vec3<f32>(0.62, 1.0, 0.05), vec3<f32>(0.36, 1.0, 0.84), frozen);

    let base = mix(plum_core, deep_sludge, mid_band);
    // Crisp high-saturation acid-lime rim outline & narrow specular currents so 3D bubbles pop!
    let wet_spec = smoothstep(0.28, 0.37, fine + flow * 0.40) * mid_band;
    let rim_band = smoothstep(0.16, 0.82, rim);
    let swirl_glow = acid_lime * (0.20 * mid_band + 0.52 * hi_band)
        + chartreuse * (0.38 * wet_spec + 0.98 * rim_band);
    let ripple = mix(acid_lime, vec3<f32>(0.08, 1.0, 0.88), 0.67) * (1.94 * front);
    return layer(base, 0.93 - 0.10 * rim, max(swirl_glow, ripple), mask);
}

@fragment
fn fragment(in: VertexOutput) -> @location(0) vec4<f32> {
    let p = in.world_position.xz;
    let uv = (p - surface.field_origin_size.xy) * surface.field_origin_size.z;
    // Keep derivatives in uniform control flow. All subsequent samples use
    // explicit LOD so empty halo fragments and inactive channels can exit early.
    let pixel = max(length(dpdx(p)), length(dpdy(p)));
    // Terrain quads have a small overlap. On flat ground trim that padding
    // to avoid blending the same field twice along every shared edge. On
    // slopes retain the overlap that closes gaps between tangent planes.
    let cell_uv = fract((p - surface.field_origin_size.xy) / surface.field_origin_size.w);
    let padding = any(abs(cell_uv - in.uv) > vec2<f32>(0.5));
    if ((in.world_normal.y > 0.9999 && padding) || any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
        discard;
    }
    let field = sample_field(uv);
    if (all(field < vec4<f32>(0.012))) {
        discard;
    }

    let time = max(globals.time + surface.params.x, 0.0);
    let voltage = time * surface.electric_color.w;
    let clock = time * surface.poison_color.w * 0.48;
    let grain = fbm(p * 0.18);
    let fine = fbm(p.yx * 0.53 + vec2<f32>(0.24, -0.17) * grain + vec2<f32>(0.27, 0.61));
    let warp = vec2<f32>(grain + fine * 0.37, fine - grain * 0.58);
    let stone_uv = p * 0.307 + warp * 0.052;
    let stone = cell_distance(stone_uv);
    let net_uv = p * 0.79 + warp.yx * 0.11;
    let micro = cell_distance(net_uv);

    // Hints accelerate onset, but only the continuous field owns coverage.
    // Never repeat a cell-local UV falloff in the middle of a reaction.
    let flags = saturate(in.color);
    let overlap = field.rggb * field.baba;
    let reaction = smoothstep(vec4<f32>(0.035), vec4<f32>(0.28) - 0.09 * flags, overlap);
    let frozen = reaction.g;
    var heat = 0.0;
    if (field.r > 0.01) {
        heat = fbm(p * vec2<f32>(0.44, 0.25) + warp * 0.17 + time * vec2<f32>(0.039, -0.093));
    }
    var flow = 0.0;
    if (field.a > 0.01) {
        let pool_uv = p * 0.29 + warp * 0.12;
        let drift = vec2<f32>(-0.043, 0.027) * clock;
        flow = mix(fbm(pool_uv + drift), fbm(pool_uv + drift * 0.075), frozen);
    }
    let phase = dot(p, vec2<f32>(5.3, -3.7)) + 6.0 * grain;
    let wave = sin(phase - 7.0 * voltage + 6.0 * field.b);
    let current = sin(phase * 2.4 + 7.0 * fine + 3.0 * micro - voltage * 19.0);

    // Signed erosion in field units. Keep the ice silhouette stationary and
    // angular; heat, ionization and viscous flow each have a different clock.
    let shard = stone - 0.47;
    let chip = micro - 0.47;
    let erosion = vec4<f32>(
        0.24 * heat + 0.38 * fine + 0.23 * grain - 0.14 * shard,
        0.34 * shard - 0.16 * chip + 0.10 * grain,
        0.31 * chip + 0.20 * fine + 0.044 * current,
        0.38 * flow + 0.24 * grain - 0.12 * shard
    );
    let signed_field = field - vec4<f32>(0.31, 0.32, 0.28, 0.36) + clamp(erosion, vec4<f32>(-0.17), vec4<f32>(0.17));
    let aa = clamp(pixel / surface.field_origin_size.w * 0.56, 0.009, 0.16);
    let softness = clamp(surface.params.y, 0.0, 0.36);
    let feather = max(vec4<f32>(aa), softness * vec4<f32>(0.89, 0.24, 0.78, 0.12));
    var mask = smoothstep(-feather, feather, signed_field) * smoothstep(vec4<f32>(0.01), vec4<f32>(0.14), field);
    // Add crisp graffiti-like splatter droplets around the outer poison perimeter.
    var poison_rim_extra = 0.0;
    if (field.a > 0.03 && signed_field.a > -0.26 && signed_field.a < 0.02) {
        let drop_d = cell_distance(p * 0.78 + warp * 0.14 + vec2<f32>(0.21, 0.43));
        let drop_zone = smoothstep(-0.26, -0.02, signed_field.a);
        let drop_radius = 0.28 * drop_zone;
        let drop_aa = max(0.014, pixel * 0.9);
        let drop_mask = (1.0 - smoothstep(max(drop_radius - drop_aa, 0.0), drop_radius + drop_aa, drop_d))
            * smoothstep(0.03, 0.12, field.a);
        if (drop_mask > mask.a) {
            mask.a = drop_mask;
            poison_rim_extra = drop_mask;
        }
    }
    if (all(mask < vec4<f32>(0.001))) {
        discard;
    }
    let rim = 1.0 - smoothstep(vec4<f32>(0.018), vec4<f32>(0.12, 0.095, 0.14, 0.068) + aa, signed_field);
    let to_eye = view.world_position.xyz - in.world_position.xyz;
    let distance_to_eye = length(to_eye);

    // Bottom to top: scorched electric charge, thick acid bog, prismatic ice shell, carbonized lava crust.
    var out = vec4<f32>(0.0);
    if (mask.b > 0.0) {
        out = ionization(p, warp, grain, fine, voltage, pixel, current, wave, rim.b, mask.b);
    }
    if (mask.a > 0.0) {
        let band = 1.0 - smoothstep(0.08, 0.36 + 0.22 * flags.a, min(signed_field.a, signed_field.b));
        let front = reaction.a * band * smoothstep(0.16, 0.94, wave + 0.29 * current);
        let poison_rim = max(rim.a, poison_rim_extra);
        out = over(acid(p, grain, fine, flow, clock, pixel, frozen, front, poison_rim, mask.a), out);
    }
    if (mask.g > 0.0) {
        let mist = 1.0 - smoothstep(0.04, 0.34, signed_field.g + fine * 0.18);
        let eye = to_eye / max(distance_to_eye, 1e-5);
        let ice = glaze(p, warp, normalize(in.world_normal), eye, grain, fine, pixel, current,
                        frozen, reaction.b, mist, rim.g, mask.g);
        out = over(ice, out);
    }
    if (mask.r > 0.0) {
        out = over(lava(p, warp, grain, fine, heat, time, pixel, reaction.r, rim.r, mask.r), out);
    }

    // Bound coincident highlights without clipping hue. Fade premultiplied
    // RGBA together into the already fogged opaque scene (no second fog tint).
    let peak = max(out.r, max(out.g, out.b));
    let rgb = out.rgb * (2.4 / max(peak, 2.4));
    let transmittance = exp(-max(surface.params.z, 0.0) * distance_to_eye);
    return vec4<f32>(rgb, out.a) * (saturate(surface.params.w) * transmittance);
}
