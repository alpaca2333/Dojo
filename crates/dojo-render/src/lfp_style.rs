#![allow(dead_code)]
use crate::camera::DOJO_ACES_PRE_EXPOSURE;
use crate::mesh_overlay::MaterialUniform;
use bevy::{
    ecs::system::{lifetimeless::SRes, SystemParamItem},
    pbr::{ExtendedMaterial, MaterialExtension},
    prelude::*,
    render::{
        render_asset::RenderAssets,
        render_resource::{
            encase, AsBindGroup, AsBindGroupError, BindGroupBuilder, BindGroupLayout,
            BindGroupLayoutEntries, BindGroupLayoutEntry, Buffer, BufferInitDescriptor,
            BufferUsages, SamplerBindingType, ShaderStages, ShaderType, TextureSampleType,
            TextureViewDimension, UnpreparedBindingResource,
            binding_types::{sampler, texture_2d, uniform_buffer},
        },
        renderer::{RenderDevice, RenderQueue},
        texture::{FallbackImage, GpuImage},
        Extract, ExtractSchedule, Render, RenderApp, RenderSystems,
    },
    shader::ShaderRef,
};
use dojo_schema::{parse_hex_color_srgb, LfpStyleSettingsDoc, SkyPreset};
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};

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

#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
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

#[derive(Default)]
struct LfpLiveParametersInner {
    buffer: Option<Buffer>,
    latest: Option<MaterialUniform>,
}

/// Shared handle to an `LfpStyleExtension`'s GPU `parameters` uniform buffer (binding 101).
/// Allows combat hit ripples / shield overlays to update shader parameters in place via
/// `RenderQueue::write_buffer` without calling `Assets<LfpStyleMaterial>::get_mut()` or
/// rebuilding `StandardMaterial` + `LfpStyleExtension` uniform buffers & bind groups.
#[derive(Clone, Default)]
pub struct LfpLiveParametersSlot(Arc<RwLock<LfpLiveParametersInner>>);

impl std::fmt::Debug for LfpLiveParametersSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LfpLiveParametersSlot(..)")
    }
}

impl LfpLiveParametersSlot {
    pub fn new(initial: MaterialUniform) -> Self {
        Self(Arc::new(RwLock::new(LfpLiveParametersInner {
            buffer: None,
            latest: Some(initial),
        })))
    }

    pub fn stage(&self, params: MaterialUniform) {
        if let Ok(mut inner) = self.0.write() {
            inner.latest = Some(params);
        }
    }

    pub fn latest(&self) -> Option<MaterialUniform> {
        self.0.read().ok().and_then(|inner| inner.latest)
    }

    fn bind_buffer(&self, buffer: Buffer) {
        if let Ok(mut inner) = self.0.write() {
            inner.buffer = Some(buffer);
        }
    }

    fn buffer(&self) -> Option<Buffer> {
        self.0.read().ok().and_then(|inner| inner.buffer.clone())
    }
}

/// Per-frame queue of in-place `LfpStyleExtension::parameters` GPU writes collected in Main
/// World and flushed via `RenderQueue::write_buffer` in `RenderSystems::PrepareResources`.
#[derive(Resource, Default)]
pub struct LfpPendingParameterWrites {
    updates: Vec<(LfpLiveParametersSlot, MaterialUniform)>,
}

impl LfpPendingParameterWrites {
    pub fn push(&mut self, slot: &LfpLiveParametersSlot, params: MaterialUniform) {
        slot.stage(params);
        self.updates.push((slot.clone(), params));
    }

    pub fn clear(&mut self) {
        self.updates.clear();
    }
}

#[derive(Resource, Default)]
struct ExtractedLfpParameterWrites {
    updates: Vec<(LfpLiveParametersSlot, MaterialUniform)>,
}

fn clear_lfp_pending_parameter_writes(mut pending: ResMut<LfpPendingParameterWrites>) {
    pending.clear();
}

fn extract_lfp_live_parameters(
    pending: Extract<Option<Res<LfpPendingParameterWrites>>>,
    mut extracted: ResMut<ExtractedLfpParameterWrites>,
) {
    extracted.updates.clear();
    if let Some(pending) = pending.as_ref() {
        extracted.updates.extend(pending.updates.iter().cloned());
    }
}

fn flush_lfp_live_parameters(
    extracted: Res<ExtractedLfpParameterWrites>,
    queue: Res<RenderQueue>,
    mut scratch: Local<Vec<u8>>,
) {
    for (slot, params) in &extracted.updates {
        let Some(buffer) = slot.buffer() else {
            continue;
        };
        scratch.clear();
        let mut writer = encase::UniformBuffer::new(std::mem::take(&mut *scratch));
        if writer.write(params).is_ok() {
            let bytes = writer.into_inner();
            queue.write_buffer(&buffer, 0, &bytes);
            *scratch = bytes;
        }
    }
}

#[derive(Asset, TypePath, Debug, Clone)]
pub struct LfpStyleExtension {
    pub shader: Option<Handle<Shader>>,
    pub vertex_shader: Option<Handle<Shader>>,
    pub uniform: LfpStyleUniform,
    pub parameters: MaterialUniform,
    pub mask: Option<Handle<Image>>,
    pub live_parameters: Option<LfpLiveParametersSlot>,
}

impl Default for LfpStyleExtension {
    fn default() -> Self {
        Self {
            uniform: LfpStyleUniform::from(&LfpStyleSettingsDoc::default()),
            shader: None,
            vertex_shader: None,
            parameters: default(),
            mask: None,
            live_parameters: None,
        }
    }
}

impl AsBindGroup for LfpStyleExtension {
    type Data = FragmentKey;
    type Param = (SRes<RenderAssets<GpuImage>>, SRes<FallbackImage>);

    fn label() -> &'static str {
        "LfpStyleExtension"
    }

    fn bind_group_data(&self) -> Self::Data {
        self.into()
    }

    fn build_bind_group(
        &self,
        _layout: &BindGroupLayout,
        render_device: &RenderDevice,
        (images, fallback_image): &mut SystemParamItem<'_, '_, Self::Param>,
        _force_no_bindless: bool,
        builder: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        let mask_gpu = match &self.mask {
            Some(handle) => images
                .get(handle)
                .ok_or(AsBindGroupError::RetryNextUpdate)?,
            None => &fallback_image.d2,
        };

        let mut uniform_buf = encase::UniformBuffer::new(Vec::new());
        uniform_buf.write(&self.uniform).unwrap();
        let uniform_gpu = render_device.create_buffer_with_data(&BufferInitDescriptor {
            label: None,
            usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
            contents: uniform_buf.as_ref(),
        });

        let initial_params = self
            .live_parameters
            .as_ref()
            .and_then(LfpLiveParametersSlot::latest)
            .unwrap_or(self.parameters);
        let mut params_buf = encase::UniformBuffer::new(Vec::new());
        params_buf.write(&initial_params).unwrap();
        let params_gpu = render_device.create_buffer_with_data(&BufferInitDescriptor {
            label: None,
            usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
            contents: params_buf.as_ref(),
        });
        if let Some(slot) = &self.live_parameters {
            slot.bind_buffer(params_gpu.clone());
        }

        let bindings = &mut builder.binding_resources;
        bindings.push((100, UnpreparedBindingResource::Buffer(uniform_gpu)));
        bindings.push((101, UnpreparedBindingResource::Buffer(params_gpu)));
        bindings.push((
            102,
            UnpreparedBindingResource::TextureView(
                TextureViewDimension::D2,
                mask_gpu.texture_view.clone(),
            ),
        ));
        bindings.push((
            103,
            UnpreparedBindingResource::Sampler(
                SamplerBindingType::Filtering,
                mask_gpu.sampler.clone(),
            ),
        ));
        Ok(())
    }

    fn bind_group_layout_entries(
        _render_device: &RenderDevice,
        _force_no_bindless: bool,
    ) -> Vec<BindGroupLayoutEntry> {
        // WebGPU only accepts VERTEX | FRAGMENT | COMPUTE bits (0x7); `ShaderStages::all()`
        // includes native-only mesh/raytracing stage bits (0x1FF = 511) that fail validation.
        BindGroupLayoutEntries::with_indices(
            ShaderStages::VERTEX_FRAGMENT,
            (
                (100, uniform_buffer::<LfpStyleUniform>(false)),
                (101, uniform_buffer::<MaterialUniform>(false)),
                (102, texture_2d(TextureSampleType::Float { filterable: true })),
                (103, sampler(SamplerBindingType::Filtering)),
            ),
        )
        .to_vec()
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct FragmentKey {
    shader: Option<Handle<Shader>>,
    vertex_shader: Option<Handle<Shader>>,
    standard_pbr: bool,
}

impl From<&LfpStyleExtension> for FragmentKey {
    fn from(extension: &LfpStyleExtension) -> Self {
        Self {
            shader: extension.shader.clone(),
            vertex_shader: extension.vertex_shader.clone(),
            // Use the effective mode, including the render-feature override.
            standard_pbr: extension.uniform.enabled < 0.5,
        }
    }
}
impl MaterialExtension for LfpStyleExtension {
    fn specialize(_: &bevy::pbr::MaterialExtensionPipeline, descriptor: &mut bevy::render::render_resource::RenderPipelineDescriptor, _: &bevy::mesh::MeshVertexBufferLayoutRef, key: bevy::pbr::MaterialExtensionKey<Self>) -> Result<(), bevy::render::render_resource::SpecializedMeshPipelineError> {
        if let Some(fragment) = &mut descriptor.fragment {
            // Keep Bevy's original depth, shadow and prepass programs.
            if fragment.shader.path().is_some_and(|p| p.path().ends_with("lfp_style.wesl")) {
                let data = key.bind_group_data;
                if let Some(shader) = data.shader { fragment.shader = shader; }
                if let Some(shader) = data.vertex_shader { descriptor.vertex.shader = shader; }
                if data.standard_pbr {
                    fragment.shader_defs.push("DOJO_STANDARD_PBR".into());
                }
            }
        }
        Ok(())
    }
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
            .init_resource::<LfpPendingParameterWrites>()
            .add_plugins(MaterialPlugin::<LfpStyleMaterial>::default())
            .init_asset_loader::<crate::material_reader::MaterialLoader>()
            .add_systems(First, clear_lfp_pending_parameter_writes)
            .add_systems(
                Update,
                (sync_lfp_style_uniforms, upgrade_standard_materials_to_lfp),
            );
        if let Some(render_app) = app.get_sub_app_mut(RenderApp) {
            render_app
                .init_resource::<ExtractedLfpParameterWrites>()
                .add_systems(ExtractSchedule, extract_lfp_live_parameters)
                .add_systems(
                    Render,
                    flush_lfp_live_parameters.in_set(RenderSystems::PrepareResources),
                );
        }
    }
}

fn sync_lfp_style_uniforms(
    mut global: ResMut<LfpStyleGlobalSettings>,
    mut mats: ResMut<Assets<LfpStyleMaterial>>,
    features: Res<crate::render_features::RenderFeatureSettings>,
    mut events: MessageReader<AssetEvent<LfpStyleMaterial>>,
) {
    if global.render_features.stylized != features.0.stylized
        || global.render_features.environment_lighting != features.0.environment_lighting {
        global.render_features = features.0.clone();
        global.dirty = true;
    }
    if !global.dirty {
        let mut uniform = None;
        for event in events.read() {
            if let AssetEvent::LoadedWithDependencies { id } = event {
                let value = *uniform.get_or_insert_with(|| global.build_uniform());
                if mats.get(*id).is_some_and(|mat| mat.extension.uniform != value) {
                    if let Some(mut mat) = mats.get_mut(*id) { mat.extension.uniform = value; }
                }
            }
        }
        return;
    }
    events.clear();
    global.dirty = false;
    let uniform = global.build_uniform();
    for (_, mat) in mats.iter_mut() {
        mat.extension.uniform = uniform;
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct TexturelessPbrKey {
    base_color: [u32; 4],
    emissive: [u32; 4],
    emissive_exposure_weight: u32,
    perceptual_roughness: u32,
    metallic: u32,
    reflectance: u32,
    specular_tint: [u32; 4],
    alpha_mode: u8,
    alpha_cutoff: u32,
    double_sided: bool,
    cull_mode: u8,
    unlit: bool,
    fog_enabled: bool,
    ior: u32,
    specular_transmission: u32,
    diffuse_transmission: u32,
    clearcoat: u32,
    clearcoat_perceptual_roughness: u32,
    attenuation_distance: u32,
    attenuation_color: [u32; 4],
}

fn canonical_f32(v: f32) -> u32 {
    if v == 0.0 {
        0.0f32.to_bits()
    } else {
        v.to_bits()
    }
}

fn textureless_pbr_key(m: &StandardMaterial) -> Option<TexturelessPbrKey> {
    if m.base_color_texture.is_some()
        || m.emissive_texture.is_some()
        || m.metallic_roughness_texture.is_some()
        || m.normal_map_texture.is_some()
        || m.occlusion_texture.is_some()
        || m.depth_map.is_some()
    {
        return None;
    }
    let bc = m.base_color.to_linear();
    let em = m.emissive;
    let st = m.specular_tint.to_linear();
    let ac = m.attenuation_color.to_linear();
    let (alpha_mode, alpha_cutoff) = match m.alpha_mode {
        AlphaMode::Opaque => (0, 0),
        AlphaMode::Mask(c) => (1, canonical_f32(c)),
        AlphaMode::Blend => (2, 0),
        AlphaMode::Premultiplied => (3, 0),
        AlphaMode::AlphaToCoverage => (4, 0),
        AlphaMode::Add => (5, 0),
        AlphaMode::Multiply => (6, 0),
    };
    let cull_mode = match m.cull_mode {
        None => 0,
        Some(bevy::render::render_resource::Face::Front) => 1,
        Some(bevy::render::render_resource::Face::Back) => 2,
    };
    Some(TexturelessPbrKey {
        base_color: [
            canonical_f32(bc.red),
            canonical_f32(bc.green),
            canonical_f32(bc.blue),
            canonical_f32(bc.alpha),
        ],
        emissive: [
            canonical_f32(em.red),
            canonical_f32(em.green),
            canonical_f32(em.blue),
            canonical_f32(em.alpha),
        ],
        emissive_exposure_weight: canonical_f32(m.emissive_exposure_weight),
        perceptual_roughness: canonical_f32(m.perceptual_roughness),
        metallic: canonical_f32(m.metallic),
        reflectance: canonical_f32(m.reflectance),
        specular_tint: [
            canonical_f32(st.red),
            canonical_f32(st.green),
            canonical_f32(st.blue),
            canonical_f32(st.alpha),
        ],
        alpha_mode,
        alpha_cutoff,
        double_sided: m.double_sided,
        cull_mode,
        unlit: m.unlit,
        fog_enabled: m.fog_enabled,
        ior: canonical_f32(m.ior),
        specular_transmission: canonical_f32(m.specular_transmission),
        diffuse_transmission: canonical_f32(m.diffuse_transmission),
        clearcoat: canonical_f32(m.clearcoat),
        clearcoat_perceptual_roughness: canonical_f32(m.clearcoat_perceptual_roughness),
        attenuation_distance: canonical_f32(m.attenuation_distance),
        attenuation_color: [
            canonical_f32(ac.red),
            canonical_f32(ac.green),
            canonical_f32(ac.blue),
            canonical_f32(ac.alpha),
        ],
    })
}

#[derive(Default)]
pub struct UpgradedLfpMaterialCache {
    by_std_id: HashMap<AssetId<StandardMaterial>, Handle<LfpStyleMaterial>>,
    by_content: HashMap<TexturelessPbrKey, Handle<LfpStyleMaterial>>,
    shared_ids: HashMap<AssetId<LfpStyleMaterial>, usize>,
}

pub fn upgrade_standard_materials_to_lfp(
    mut commands: Commands,
    server: Res<AssetServer>,
    global: Res<LfpStyleGlobalSettings>,
    std_mats: Res<Assets<StandardMaterial>>,
    mut lfp_mats: ResMut<Assets<LfpStyleMaterial>>,
    mut material_events: MessageReader<AssetEvent<StandardMaterial>>,
    mut cache: Local<UpgradedLfpMaterialCache>,
    query: Query<
        (
            Entity,
            &MeshMaterial3d<StandardMaterial>,
            Option<&bevy::gltf::GltfMaterialExtras>,
            Option<&bevy::render::mesh::skinning::SkinnedMesh>,
        ),
        (
            Without<MeshMaterial3d<LfpStyleMaterial>>,
            Without<KeepStandardMaterial>,
        ),
    >,
) {
    for event in material_events.read() {
        match event {
            AssetEvent::Removed { id } => {
                if let Some(removed) = cache.by_std_id.remove(id) {
                    if let Some(count) = cache.shared_ids.get_mut(&removed.id()) {
                        *count = count.saturating_sub(1);
                        if *count == 0 {
                            cache.shared_ids.remove(&removed.id());
                            cache.by_content.retain(|_, h| h.id() != removed.id());
                        }
                    }
                }
            }
            AssetEvent::Modified { id } => {
                if let (Some(handle), Some(source)) = (cache.by_std_id.get(id).cloned(), std_mats.get(*id)) {
                    let is_shared = cache
                        .shared_ids
                        .get(&handle.id())
                        .copied()
                        .unwrap_or(1)
                        > 1;
                    if !is_shared {
                        if let Some(mut target) = lfp_mats.get_mut(&handle) {
                            target.base = source.clone();
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if query.is_empty() {
        return;
    }
    let uniform = global.build_uniform();
    let mut upgraded_count = 0usize;
    let mut deduped_count = 0usize;
    let mut skinned_count = 0usize;
    for (entity, handle, extras, skinned) in &query {
        if let Some(std_mat) = std_mats.get(&handle.0) {
            let shader_path = extras.and_then(|extras| serde_json::from_str::<serde_json::Value>(&extras.value).ok())
                .and_then(|doc| doc["dojoFragmentShader"].as_str().filter(|s| dojo_schema::surface::project_file(s, ".wesl")).map(str::to_owned));
            if std_mat.unlit && shader_path.is_none() {
                commands.entity(entity).insert(KeepStandardMaterial);
                continue;
            }
            // Scene instances share the source material, and distinct GLB files exporting
            // identical textureless flat PBR materials share a single deduplicated LfpStyleMaterial
            // (e.g. collapsing 252 duplicated GLB materials into 23 GPU bind groups on AsterPort).
            let lfp_handle = if let Some(existing) = cache.by_std_id.get(&handle.0.id()) {
                existing.clone()
            } else {
                let dedup_key = if shader_path.is_none() {
                    textureless_pbr_key(std_mat)
                } else {
                    None
                };
                let resolved = if let Some(key) = dedup_key {
                    if let Some(shared) = cache.by_content.get(&key).cloned() {
                        if lfp_mats.contains(shared.id()) {
                            deduped_count += 1;
                            shared
                        } else {
                            let created = lfp_mats.add(ExtendedMaterial {
                                base: std_mat.clone(),
                                extension: LfpStyleExtension { uniform, shader: None, ..default() },
                            });
                            cache.by_content.insert(key, created.clone());
                            created
                        }
                    } else {
                        let created = lfp_mats.add(ExtendedMaterial {
                            base: std_mat.clone(),
                            extension: LfpStyleExtension { uniform, shader: None, ..default() },
                        });
                        cache.by_content.insert(key, created.clone());
                        created
                    }
                } else {
                    lfp_mats.add(ExtendedMaterial {
                        base: std_mat.clone(),
                        extension: LfpStyleExtension {
                            uniform,
                            shader: shader_path.as_ref().map(|s| server.load(s.clone())),
                            ..default()
                        },
                    })
                };
                *cache.shared_ids.entry(resolved.id()).or_insert(0) += 1;
                cache.by_std_id.insert(handle.0.id(), resolved.clone());
                resolved
            };
            let current_shader = lfp_mats.get(&lfp_handle).and_then(|m| m.extension.shader.as_ref())
                .and_then(|h| h.path()).map(|p| p.path());
            if current_shader != shader_path.as_deref().map(std::path::Path::new) {
                if let Some(mut material) = lfp_mats.get_mut(&lfp_handle) { material.extension.shader = shader_path.map(|s| server.load(s)); }
            }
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
            "Dojo LFPStyle: upgraded {upgraded_count} glTF StandardMaterial mesh(es) ({skinned_count} skinned, {deduped_count} deduplicated across GLBs)"
        );
    }
}
