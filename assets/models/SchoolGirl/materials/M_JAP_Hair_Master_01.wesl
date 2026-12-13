import bevy_pbr::render::{
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{alpha_discard, main_pass_post_lighting_processing},
    pbr_types::STANDARD_MATERIAL_FLAGS_UNLIT_BIT,
    forward_io::{VertexOutput, FragmentOutput},
};
@if(DOJO_STANDARD_PBR) import bevy_pbr::render::pbr_functions::apply_pbr_lighting;
@if(!DOJO_STANDARD_PBR) import bevy_pbr::render::{
    pbr_types::PbrInput,
    mesh_view_bindings::{lights, view, clustered_lights as clusterable_objects},
    mesh_view_types::{
        DIRECTIONAL_LIGHT_FLAGS_SHADOWS_ENABLED_BIT,
        POINT_LIGHT_FLAGS_SHADOWS_ENABLED_BIT,
        POINT_LIGHT_FLAGS_SPOT_LIGHT_Y_NEGATIVE,
    },
    clustered_forward as clustering,
    pbr_lighting::getDistanceAttenuation,
    shadows::{fetch_directional_shadow, fetch_point_shadow, fetch_spot_shadow},
};

struct LfpStyleUniform {
    enabled: f32,
    custom_data0: f32,
    specular: f32,
    roughness_override: f32,
    shadow_feather: f32,
    hemi_intensity: f32,
    env_intensity: f32,
    exposure_scale: f32,
    subsurface_color: vec4<f32>,
    hemi_sky_color: vec4<f32>,
    hemi_ground_color: vec4<f32>,
    sky_zenith_color: vec4<f32>,
    sky_horizon_color: vec4<f32>,
};

@group(constants::MATERIAL_BIND_GROUP) @binding(100)
var<uniform> lfp: LfpStyleUniform;

@if(!DOJO_STANDARD_PBR)
const PI: f32 = 3.14159265359;

@if(!DOJO_STANDARD_PBR)
fn lfp_safe_smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let span = max(edge1 - edge0, 1e-4);
    let t = clamp((x - edge0) / span, 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
}

// Faithful port of UE BRDF.ush: D_GGX( float a2, float NoH )
@if(!DOJO_STANDARD_PBR)
fn lfp_d_ggx_ue(a2: f32, noh: f32) -> f32 {
    let d = (noh * a2 - noh) * noh + 1.0;
    return a2 / max(PI * d * d, 1e-6);
}

@if(!DOJO_STANDARD_PBR)
fn eval_lfp_direct_light(
    N: vec3<f32>,
    V: vec3<f32>,
    L: vec3<f32>,
    light_col: vec3<f32>,
    raw_shadow: f32,
    diffuse_color: vec3<f32>,
    specular_color: vec3<f32>,
    terminator_range: f32,
    specular_offset: f32,
    offset: f32,
) -> vec3<f32> {
    let shadow_feather = max(lfp.shadow_feather, 0.015);
    let stylized_shadow = lfp_safe_smoothstep(0.5 - shadow_feather, 0.5 + shadow_feather, raw_shadow);

    let no_l = dot(N, L) * 2.0 - 2.0;
    let no_l_offset = no_l + offset * 4.0;

    var attenuation_color = 1.0;
    var effective_shadow = 1.0;
    if (offset < 0.9999) {
        attenuation_color = lfp_safe_smoothstep(0.5 - terminator_range, 0.5 + terminator_range, no_l_offset);
        effective_shadow = stylized_shadow;
    }

    let split_weight = light_col * (effective_shadow * attenuation_color * 0.25);

    let bxdf_diffuse_step = lfp_safe_smoothstep(-terminator_range, terminator_range, no_l_offset);
    let lfp_diffuse = (bxdf_diffuse_step * 2.0 * 2.2) * (diffuse_color / PI);

    let half_sum = V + L;
    let H = select(N, normalize(half_sum), dot(half_sum, half_sum) > 1e-8);
    let no_h = clamp(dot(N, H), 0.0, 1.0);
    let ggx_val = clamp(lfp_d_ggx_ue(specular_offset, no_h), 0.0, 1.0);
    let toon_spec_step = lfp_safe_smoothstep(0.5 - terminator_range, 0.5 + terminator_range, ggx_val);
    let lfp_spec = toon_spec_step * (specular_color * 8.0);

    return (lfp_diffuse + lfp_spec) * split_weight;
}

@fragment
fn fragment(
    in: VertexOutput,
    @builtin(front_facing) is_front: bool,
) -> FragmentOutput {
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    pbr_input.material.base_color = alpha_discard(pbr_input.material.flags, pbr_input.material.alpha_cutoff, pbr_input.material.base_color);

    var out: FragmentOutput;

    if ((pbr_input.material.flags & STANDARD_MATERIAL_FLAGS_UNLIT_BIT) != 0u) {
        out.color = vec4<f32>(
            pbr_input.material.base_color.rgb + pbr_input.material.emissive.rgb,
            pbr_input.material.base_color.a,
        );
        out.color = main_pass_post_lighting_processing(pbr_input, out.color);
        return out;
    }

    @if(DOJO_STANDARD_PBR) {
        let pbr_col = apply_pbr_lighting(pbr_input);
        out.color = vec4<f32>(pbr_col.rgb * lfp.exposure_scale, pbr_col.a);
    }
    @if(!DOJO_STANDARD_PBR) {
        out.color = lfp_lighting(in, pbr_input);
    }
    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}

@if(!DOJO_STANDARD_PBR)
fn lfp_lighting(in: VertexOutput, pbr_input: PbrInput) -> vec4<f32> {
    let N = normalize(pbr_input.N);
    let V = normalize(pbr_input.V);
    let base_rgb = pbr_input.material.base_color.rgb;
    let metallic = pbr_input.material.metallic;
    let diffuse_color = base_rgb * (1.0 - metallic);
    let dielectric_f0 = 0.16 * pbr_input.material.reflectance * pbr_input.material.reflectance;
    let specular_color = mix(dielectric_f0, base_rgb, metallic);

    let lfp_roughness = select(pbr_input.material.perceptual_roughness, lfp.roughness_override, lfp.roughness_override >= 0.0);
    let terminator_range = clamp(lfp_roughness - 0.5, 0.0, 1.0);
    let specular_offset = max((lfp.specular - 1.0) * -0.25, 1e-4);
    let offset = clamp(lfp.custom_data0, 0.0, 1.0);

    let view_z = dot(vec4<f32>(
        view.view_from_world[0].z,
        view.view_from_world[1].z,
        view.view_from_world[2].z,
        view.view_from_world[3].z,
    ), pbr_input.world_position);

    var direct_light = vec3<f32>(0.0);

    // 1. Directional lights
    let n_dir_lights = lights.n_directional_lights;
    for (var i: u32 = 0u; i < n_dir_lights; i = i + 1u) {
        let light = &lights.directional_lights[i];
        let L = normalize((*light).direction_to_light);

        var raw_shadow = 1.0;
        if (((*light).flags & DIRECTIONAL_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u) {
            raw_shadow = fetch_directional_shadow(
                i,
                pbr_input.world_position,
                pbr_input.world_normal,
                view_z,
                in.position.xy,
            );
        }

        // Convert Bevy illuminance-premultiplied color to Three.js physical radiant intensity via view.exposure
        let light_col = (*light).color.rgb * view.exposure;
        direct_light += eval_lfp_direct_light(
            N,
            V,
            L,
            light_col,
            raw_shadow,
            diffuse_color,
            specular_color,
            terminator_range,
            specular_offset,
            offset,
        );
    }

    // 2. Clustered Point & Spot lights (LightningShowcase, VFX_Qi_AAAAA, scene point/spot lights)
    let is_orthographic = view.clip_from_view[3].w == 1.0;
    let cluster_index = clustering::view_fragment_cluster_index(in.position.xy, view_z, is_orthographic);
    let ranges = clustering::unpack_clusterable_object_index_ranges(cluster_index);
    let point_start = ranges.first_point_light_index_offset;
    let point_end = ranges.first_spot_light_index_offset;
    let spot_end = ranges.first_rect_light_index_offset;

    for (var i: u32 = point_start; i < point_end; i = i + 1u) {
        let light_id = clustering::get_clusterable_object_id(i);
        let light = &clusterable_objects.data[light_id];
        let light_to_frag = (*light).position_radius.xyz - pbr_input.world_position.xyz;
        let dist_sq = dot(light_to_frag, light_to_frag);
        let range_atten = getDistanceAttenuation(dist_sq, (*light).color_inverse_square_range.w);
        if (range_atten <= 1e-5) {
            continue;
        }
        let L = light_to_frag * inverseSqrt(max(dist_sq, 1e-8));
        var raw_shadow = 1.0;
        if (((*light).flags & POINT_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u) {
            raw_shadow = fetch_point_shadow(light_id, pbr_input.world_position, pbr_input.world_normal, in.position.xy);
        }
        // (*light).color_inverse_square_range.rgb is premultiplied by (lumens / 4*PI) on CPU
        let light_col = (*light).color_inverse_square_range.rgb * (view.exposure * range_atten);
        direct_light += eval_lfp_direct_light(
            N,
            V,
            L,
            light_col,
            raw_shadow,
            diffuse_color,
            specular_color,
            terminator_range,
            specular_offset,
            offset,
        );
    }

    for (var i: u32 = point_end; i < spot_end; i = i + 1u) {
        let light_id = clustering::get_clusterable_object_id(i);
        let light = &clusterable_objects.data[light_id];
        let light_to_frag = (*light).position_radius.xyz - pbr_input.world_position.xyz;
        let dist_sq = dot(light_to_frag, light_to_frag);
        let range_atten = getDistanceAttenuation(dist_sq, (*light).color_inverse_square_range.w);
        if (range_atten <= 1e-5) {
            continue;
        }
        let L = light_to_frag * inverseSqrt(max(dist_sq, 1e-8));

        var spot_dir = vec3<f32>((*light).light_custom_data.x, 0.0, (*light).light_custom_data.y);
        spot_dir.y = sqrt(max(0.0, 1.0 - spot_dir.x * spot_dir.x - spot_dir.z * spot_dir.z));
        if (((*light).flags & POINT_LIGHT_FLAGS_SPOT_LIGHT_Y_NEGATIVE) != 0u) {
            spot_dir.y = -spot_dir.y;
        }
        let cd = dot(-spot_dir, L);
        let cone = clamp(cd * (*light).light_custom_data.z + (*light).light_custom_data.w, 0.0, 1.0);
        let spot_atten = cone * cone;
        if (spot_atten <= 1e-5) {
            continue;
        }

        var raw_shadow = 1.0;
        if (((*light).flags & POINT_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u) {
            raw_shadow = fetch_spot_shadow(
                light_id,
                pbr_input.world_position,
                pbr_input.world_normal,
                (*light).shadow_map_near_z,
                in.position.xy,
            );
        }
        let light_col = (*light).color_inverse_square_range.rgb * (view.exposure * range_atten * spot_atten);
        direct_light += eval_lfp_direct_light(
            N,
            V,
            L,
            light_col,
            raw_shadow,
            diffuse_color,
            specular_color,
            terminator_range,
            specular_offset,
            offset,
        );
    }

    // Exact Three.js HemisphereLight: mix(groundColor, skyColor, N.y * 0.5 + 0.5) * hemiIntensity
    let hemi_t = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
    let hemi_irradiance = mix(lfp.hemi_ground_color.rgb, lfp.hemi_sky_color.rgb, hemi_t) * lfp.hemi_intensity;

    // Analytical Sky PMREM IBL matching Three.js ProceduralSkyRig (scene.environment * environmentIntensity)
    let sky_up = mix(lfp.sky_horizon_color.rgb, lfp.sky_zenith_color.rgb, clamp(N.y, 0.0, 1.0) * 0.58);
    let sky_ibl_diff = mix(lfp.hemi_ground_color.rgb * 0.72, sky_up, hemi_t) * (0.48 * lfp.env_intensity);

    let R = reflect(-V, N);
    let r_sky_up = mix(lfp.sky_horizon_color.rgb, lfp.sky_zenith_color.rgb, pow(clamp(R.y, 0.0, 1.0), 0.58));
    let r_sky = mix(lfp.hemi_ground_color.rgb * 0.65, r_sky_up, clamp(R.y * 0.5 + 0.5, 0.0, 1.0));
    let n_dot_v = clamp(dot(N, V), 0.0, 1.0);
    let fresnel = specular_color + (vec3<f32>(1.0) - specular_color) * pow(1.0 - n_dot_v, 5.0);
    let sky_ibl_spec = r_sky * fresnel * ((1.0 - lfp_roughness) * 0.52 * lfp.env_intensity);

    // LFP SubSurfaceColor dark-side ambient tint (ReflectionEnvironmentPixelShader.usf:884)
    let subsurface_tint = lfp.subsurface_color.rgb * diffuse_color;

    let emissive = pbr_input.material.emissive.rgb;
    let lit = (direct_light + (hemi_irradiance + sky_ibl_diff) * diffuse_color + sky_ibl_spec + subsurface_tint) * lfp.exposure_scale + emissive;

    return vec4<f32>(lit, pbr_input.material.base_color.a);
}
