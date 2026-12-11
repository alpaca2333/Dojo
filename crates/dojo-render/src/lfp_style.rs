#![allow(dead_code)]
use crate::camera::DOJO_ACES_PRE_EXPOSURE;
use bevy::{
    pbr::{ExtendedMaterial, MaterialExtension},
    prelude::*,
    render::render_resource::{AsBindGroup, ShaderType},
    shader::ShaderRef,
};
use dojo_schema::{parse_hex_color_srgb, LfpStyleSettingsDoc, SkyPreset};
use std::collections::HashMap;

pub type LfpStyleMaterial = ExtendedMaterial<StandardMaterial, LfpStyleExtension>;

/// Scene-wide environment & hemisphere light settings shared into every `LfpStyleMaterial`
/// so Bevy's WGSL shader matches Three.js `HemisphereLight` + `ProceduralSky` PMREM IBL 1:1.
#[derive(Debug, Clone)]
pub struct LfpEnvironmentLighting {
    pub hemi_sky_linear: Vec3,
    pub hemi_ground_linear: Vec3,
    pub hemi_intensity: f32,
    pub sky_zenith_linear: Vec3,
    pub sky_horizon_linear: Vec3,
    pub env_intensity: f32,
    pub exposure_scale: f32,
}

impl Default for LfpEnvironmentLighting {
    fn default() -> Self {
        let to_lin = |hex: &str, fb: [f32; 3]| -> Vec3 {
            let rgb = parse_hex_color_srgb(hex, fb);
            let lin = Color::srgb(rgb[0], rgb[1], rgb[2]).to_linear();
            Vec3::new(lin.red, lin.green, lin.blue)
        };
        Self {
            hemi_sky_linear: to_lin("#c9e0ff", [0.788, 0.878, 1.0]),
            hemi_ground_linear: to_lin("#5f6876", [0.373, 0.408, 0.463]),
            hemi_intensity: 0.75,
            sky_zenith_linear: to_lin("#3f78c9", [0.247, 0.471, 0.788]),
            sky_horizon_linear: to_lin("#c2d8f0", [0.761, 0.847, 0.941]),
            env_intensity: 0.85,
            // Matches Three.js ACESFilmicToneMapping pre-scale: toneMappingExposure / 0.6 = 1.08 / 0.6 = 1.80
            exposure_scale: DOJO_ACES_PRE_EXPOSURE,
        }
    }
}

impl LfpEnvironmentLighting {
    pub fn apply_sky_preset(&mut self, preset: SkyPreset, env_intensity: f32) {
        let hex_lin = |hex: u32| -> Vec3 {
            let r = ((hex >> 16) & 0xff) as f32 / 255.0;
            let g = ((hex >> 8) & 0xff) as f32 / 255.0;
            let b = (hex & 0xff) as f32 / 255.0;
            let lin = Color::srgb(r, g, b).to_linear();
            Vec3::new(lin.red, lin.green, lin.blue)
        };
        let (zenith, horizon) = match preset {
            SkyPreset::Night => (hex_lin(0x0b1224), hex_lin(0x1d2b44)),
            SkyPreset::Dusk => (hex_lin(0x2a3b68), hex_lin(0xd98a5b)),
            SkyPreset::Studio => (hex_lin(0x232833), hex_lin(0x2f3542)),
            SkyPreset::Daylight => (hex_lin(0x3f78c9), hex_lin(0xc2d8f0)),
        };
        self.sky_zenith_linear = zenith;
        self.sky_horizon_linear = horizon;
        self.env_intensity = env_intensity.max(0.0);
    }
}

#[derive(Clone, Copy, Debug, ShaderType)]
pub struct LfpStyleUniform {
    pub enabled: f32,
    pub custom_data0: f32,
    pub specular: f32,
    pub roughness_override: f32,
    pub shadow_feather: f32,
    pub hemi_intensity: f32,
    pub env_intensity: f32,
    pub exposure_scale: f32,
    pub subsurface_color: Vec4,
    pub hemi_sky_color: Vec4,
    pub hemi_ground_color: Vec4,
    pub sky_zenith_color: Vec4,
    pub sky_horizon_color: Vec4,
}

impl LfpStyleUniform {
    pub fn from_settings_and_env(s: &LfpStyleSettingsDoc, env: &LfpEnvironmentLighting) -> Self {
        let rgb = parse_hex_color_srgb(&s.subsurface_tint_hex, [0.184, 0.506, 0.969]);
        let lin = Color::srgb(rgb[0], rgb[1], rgb[2]).to_linear();
        let strength = s.subsurface_tint_strength.max(0.0);
        Self {
            enabled: if s.enabled { 1.0 } else { 0.0 },
            custom_data0: s.custom_data0,
            specular: s.specular,
            roughness_override: s.roughness_override,
            shadow_feather: s.shadow_feather,
            hemi_intensity: env.hemi_intensity,
            env_intensity: env.env_intensity,
            exposure_scale: env.exposure_scale,
            subsurface_color: Vec4::new(
                lin.red * strength,
                lin.green * strength,
                lin.blue * strength,
                1.0,
            ),
            hemi_sky_color: env.hemi_sky_linear.extend(1.0),
            hemi_ground_color: env.hemi_ground_linear.extend(1.0),
            sky_zenith_color: env.sky_zenith_linear.extend(1.0),
            sky_horizon_color: env.sky_horizon_linear.extend(1.0),
        }
    }
}

impl From<&LfpStyleSettingsDoc> for LfpStyleUniform {
    fn from(s: &LfpStyleSettingsDoc) -> Self {
        Self::from_settings_and_env(s, &LfpEnvironmentLighting::default())
    }
}

#[derive(Asset, AsBindGroup, TypePath, Debug, Clone)]
pub struct LfpStyleExtension {
    #[uniform(100)]
    pub uniform: LfpStyleUniform,
}

impl Default for LfpStyleExtension {
    fn default() -> Self {
        Self {
            uniform: LfpStyleUniform::from(&LfpStyleSettingsDoc::default()),
        }
    }
}

impl MaterialExtension for LfpStyleExtension {
    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/lfp_style.wesl".into()
    }
}

#[derive(Resource, Debug, Clone)]
pub struct LfpStyleGlobalSettings {
    pub settings: LfpStyleSettingsDoc,
    pub env: LfpEnvironmentLighting,
    pub dirty: bool,
    pub render_features: dojo_schema::RenderFeatures,
}

impl Default for LfpStyleGlobalSettings {
    fn default() -> Self {
        Self {
            settings: LfpStyleSettingsDoc::default(),
            env: LfpEnvironmentLighting::default(),
            dirty: false,
            render_features: default(),
        }
    }
}

impl LfpStyleGlobalSettings {
    pub fn build_uniform(&self) -> LfpStyleUniform {
        let mut uniform = LfpStyleUniform::from_settings_and_env(&self.settings, &self.env);
        if !self.render_features.stylized { uniform.enabled = 0.0; }
        if !self.render_features.environment_lighting {
            uniform.hemi_intensity = 0.0;
            uniform.env_intensity = 0.0;
        }
        uniform
    }
}

/// Marker component placed on entities that should keep their raw `StandardMaterial`
/// (e.g., HDR emissive lightning bolts, pylon emitter orbs, or unlit VFX overlays).
#[derive(Component)]
pub struct KeepStandardMaterial;

/// Marker component placed on glTF scene roots so newly loaded StandardMaterials are
/// automatically upgraded to `LfpStyleMaterial`.
#[derive(Component)]
pub struct UpgradeGltfToLfpStyle;

pub struct LfpStylePlugin;

impl Plugin for LfpStylePlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/lfp_style.wesl",
            include_bytes!("shaders/lfp_style.wesl"),
        );
        app.init_resource::<LfpStyleGlobalSettings>()
            .add_plugins(MaterialPlugin::<LfpStyleMaterial>::default())
            .add_systems(
                Update,
                (sync_lfp_style_uniforms, upgrade_standard_materials_to_lfp),
            );
    }
}

fn sync_lfp_style_uniforms(
    mut global: ResMut<LfpStyleGlobalSettings>,
    mut mats: ResMut<Assets<LfpStyleMaterial>>,
    features: Res<crate::render_features::RenderFeatureSettings>,
) {
    if global.render_features.stylized != features.0.stylized
        || global.render_features.environment_lighting != features.0.environment_lighting {
        global.render_features = features.0.clone();
        global.dirty = true;
    }
    if !global.dirty {
        return;
    }
    global.dirty = false;
    let uniform = global.build_uniform();
    for (_, mat) in mats.iter_mut() {
        mat.extension.uniform = uniform;
    }
}

fn upgrade_standard_materials_to_lfp(
    mut commands: Commands,
    global: Res<LfpStyleGlobalSettings>,
    std_mats: Res<Assets<StandardMaterial>>,
    mut lfp_mats: ResMut<Assets<LfpStyleMaterial>>,
    mut material_events: MessageReader<AssetEvent<StandardMaterial>>,
    mut upgraded: Local<HashMap<AssetId<StandardMaterial>, Handle<LfpStyleMaterial>>>,
    query: Query<
        (
            Entity,
            &MeshMaterial3d<StandardMaterial>,
            Option<&Name>,
            Option<&bevy::render::mesh::skinning::SkinnedMesh>,
        ),
        (
            Without<MeshMaterial3d<LfpStyleMaterial>>,
            Without<KeepStandardMaterial>,
        ),
    >,
) {
    for event in material_events.read() {
        if let AssetEvent::Removed { id } | AssetEvent::Modified { id } = event {
            upgraded.remove(id);
        }
    }
    if query.is_empty() {
        return;
    }
    let uniform = global.build_uniform();
    let mut upgraded_count = 0usize;
    let mut skinned_count = 0usize;
    for (entity, handle, _name, skinned) in &query {
        if let Some(std_mat) = std_mats.get(&handle.0) {
            if std_mat.unlit {
                continue;
            }
            // Scene instances share the source material. Preserve that sharing after upgrading
            // (in particular, a PSDB comparison can instantiate hundreds of skins).
            let lfp_handle = upgraded
                .entry(handle.0.id())
                .or_insert_with(|| {
                    lfp_mats.add(ExtendedMaterial {
                        base: std_mat.clone(),
                        extension: LfpStyleExtension { uniform },
                    })
                })
                .clone();
            commands
                .entity(entity)
                .remove::<MeshMaterial3d<StandardMaterial>>()
                .insert(MeshMaterial3d(lfp_handle));
            upgraded_count += 1;
            if skinned.is_some() {
                skinned_count += 1;
            }
        }
    }
    if upgraded_count > 0 {
        info!(
            "Dojo LFPStyle: upgraded {upgraded_count} glTF StandardMaterial mesh(es) ({skinned_count} skinned)"
        );
    }
}
