#![allow(dead_code)]
use bevy::{
    asset::uuid_handle,
    ecs::system::{lifetimeless::SRes, SystemParamItem},
    mesh::MeshVertexBufferLayoutRef,
    pbr::{MaterialPipeline, MaterialPipelineKey},
    prelude::*,
    render::{
        render_asset::RenderAssets,
        render_resource::{
            binding_types::{sampler, texture_2d, uniform_buffer},
            encase, AsBindGroup, AsBindGroupError, BindGroupBuilder, BindGroupLayout,
            BindGroupLayoutEntries, BindGroupLayoutEntry, BlendComponent, BlendFactor,
            BlendOperation, BlendState, Buffer, BufferInitDescriptor, BufferUsages,
            RenderPipelineDescriptor, SamplerBindingType, ShaderStages, ShaderType,
            SpecializedMeshPipelineError, TextureSampleType, TextureViewDimension,
            UnpreparedBindingResource, WgpuFeatures,
        },
        renderer::{RenderDevice, RenderQueue},
        texture::GpuImage,
        Extract, ExtractSchedule, GpuResourceAppExt, Render, RenderApp, RenderSystems,
    },
    shader::{Shader, ShaderRef},
};
use std::sync::{Arc, RwLock};

use crate::vfx_particle_batch::{PARTICLE_STYLE, PARTICLE_UV};

const BILLBOARD_VERTEX: Handle<Shader> = uuid_handle!("bfd48240-b024-49ab-9c77-461dce8abca9");

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum VfxBlendMode {
    Premultiplied,
    Additive,
    Alpha,
    Multiply,
}

/// Bitmask flags packed into `VfxUberUniform::stylized.w`.
pub const VFX_FLAG_USE_COLOR_RAMP: f32 = 1.0;
pub const VFX_FLAG_USE_DISSOLVE: f32 = 2.0;
pub const VFX_FLAG_STYLIZED_OPACITY: f32 = 4.0;
pub const VFX_FLAG_REFRACTION: f32 = 8.0;
pub const VFX_FLAG_DISTORTION: f32 = 16.0;
pub const VFX_FLAG_SUBTRACT_MASK: f32 = 32.0;
pub const VFX_FLAG_REFRACTION_GRAVITY: f32 = 64.0;
pub const VFX_FLAG_USE_SHADER_CLOCK: f32 = 128.0;
/// Batch-only rising flame profile; negative dissolve progress keeps a burst on the mask path.
pub const VFX_FLAG_FLAME_PROFILE: f32 = 256.0;

#[derive(Clone, Copy, Debug, ShaderType)]
pub struct VfxUberUniform {
    pub base_color: Vec4,
    pub outer_color: Vec4,
    pub mid_color: Vec4,
    pub core_color: Vec4,
    pub edge_color: Vec4,
    pub fresnel_color: Vec4,
    pub intersection_color: Vec4,
    /// x: explicit time or globals.time offset when VFX_FLAG_USE_SHADER_CLOCK is set, y: hdr_boost, z: opacity, w: posterize_steps
    pub params0: Vec4,
    /// x: dissolve_progress, y: dissolve_sharpness, z: dissolve_edge_width, w: dissolve_edge_hdr
    pub dissolve: Vec4,
    /// x: uv_tiling_x, y: uv_tiling_y, z: uv_scroll_x, w: uv_scroll_y
    pub uv_main: Vec4,
    /// x: dissolve_tiling_x, y: dissolve_tiling_y, z: dissolve_scroll_x, w: dissolve_scroll_y
    pub uv_dissolve: Vec4,
    /// x: flipbook_cols, y: flipbook_rows, z: flipbook_frame, w: polar_uv (>0.5)
    pub uv_extra: Vec4,
    /// x: soft_depth_range, y: intersection_width, z: fresnel_power, w: fresnel_intensity
    pub depth_fresnel: Vec4,
    /// x: center_erode_scale, y: subtract_gain, z: blend_mode_code (0=alpha, 1=premul, 2=add, 3=mul), w: bitmask flags
    pub stylized: Vec4,
    /// x: distortion_tiling_x, y: distortion_tiling_y, z: distortion_scroll_x, w: distortion_scroll_y
    pub uv_distortion: Vec4,
    /// x: uv_distortion_strength, y: refraction_strength, z: chromatic_aberration, w: intensity
    pub distortion_refraction: Vec4,
    /// x: subtract_threshold (from custom1.x), y: stylized_opacity_steps, z: stylized_opacity_contrast, w: stylized_opacity_softness
    pub stylized2: Vec4,
    /// x: uv_flip_u (< -0.5 flips x), y: uv_flip_v (< -0.5 flips y), z: custom1_y_uv_shift, w: custom1_z_uv_shift
    pub uv_flip_custom: Vec4,
}

impl Default for VfxUberUniform {
    fn default() -> Self {
        Self {
            base_color: Vec4::ONE,
            outer_color: Vec4::new(0.11, 0.01, 0.04, 1.0),
            mid_color: Vec4::new(1.0, 0.30, 0.10, 1.0),
            core_color: Vec4::new(1.0, 0.97, 0.88, 1.0),
            edge_color: Vec4::new(1.0, 0.94, 0.70, 1.0),
            fresnel_color: Vec4::new(0.6, 0.85, 1.0, 1.0),
            intersection_color: Vec4::new(2.2, 1.4, 0.6, 1.0),
            params0: Vec4::new(0.0, 1.0, 1.0, 0.0),
            dissolve: Vec4::new(0.0, 0.94, 0.075, 1.6),
            uv_main: Vec4::new(1.0, 1.0, 0.0, 0.0),
            uv_dissolve: Vec4::new(1.0, 1.0, 0.0, 0.0),
            uv_extra: Vec4::new(1.0, 1.0, 0.0, 0.0),
            depth_fresnel: Vec4::new(0.0, 0.0, 2.0, 0.0),
            stylized: Vec4::new(0.0, 2.0, 0.0, 0.0),
            uv_distortion: Vec4::new(2.0, 2.0, 0.35, -0.25),
            distortion_refraction: Vec4::new(0.0, 0.0, 0.18, 1.0),
            stylized2: Vec4::new(0.0, 4.0, 1.0, 0.0),
            uv_flip_custom: Vec4::new(1.0, 1.0, 0.0, 0.0),
        }
    }
}

#[derive(Default, Debug)]
struct VfxLiveUniformInner {
    buffer: Option<Buffer>,
    latest_uniform: Option<VfxUberUniform>,
}

/// Shared handle linking a `VfxUberMaterial` instance in the Main World to its GPU uniform
/// `Buffer` in the Render World, allowing per-frame uniform updates via `RenderQueue::write_buffer`
/// without triggering `AssetEvent::Modified` or WebGPU buffer/bind-group recreation.
#[derive(Clone, Default, Debug)]
pub struct VfxLiveUniformSlot(Arc<RwLock<VfxLiveUniformInner>>);

impl VfxLiveUniformSlot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stage(&self, uniform: VfxUberUniform) {
        if let Ok(mut inner) = self.0.write() {
            inner.latest_uniform = Some(uniform);
        }
    }

    pub fn latest_uniform(&self) -> Option<VfxUberUniform> {
        self.0.read().ok().and_then(|inner| inner.latest_uniform)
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

/// Per-frame queue of in-place `VfxUberUniform` GPU writes collected in the Main World and
/// flushed via `RenderQueue::write_buffer` in `RenderSystems::PrepareResources`.
#[derive(Resource, Default)]
pub struct VfxPendingUniformWrites {
    updates: Vec<(VfxLiveUniformSlot, VfxUberUniform)>,
}

impl VfxPendingUniformWrites {
    pub fn push(&mut self, slot: &VfxLiveUniformSlot, uniform: VfxUberUniform) {
        slot.stage(uniform);
        self.updates.push((slot.clone(), uniform));
    }

    pub fn clear(&mut self) {
        self.updates.clear();
    }
}

#[derive(Resource, Default)]
struct ExtractedVfxUniformWrites {
    updates: Vec<(VfxLiveUniformSlot, VfxUberUniform)>,
}

fn clear_vfx_pending_uniform_writes(mut pending: ResMut<VfxPendingUniformWrites>) {
    pending.clear();
}

fn extract_vfx_live_uniforms(
    pending: Extract<Option<Res<VfxPendingUniformWrites>>>,
    mut extracted: ResMut<ExtractedVfxUniformWrites>,
) {
    extracted.updates.clear();
    if let Some(pending) = pending.as_ref() {
        extracted.updates.extend(pending.updates.iter().cloned());
    }
}

fn flush_vfx_live_uniforms(
    extracted: Res<ExtractedVfxUniformWrites>,
    queue: Res<RenderQueue>,
    mut scratch: Local<Vec<u8>>,
) {
    for (slot, uniform) in &extracted.updates {
        let Some(buffer) = slot.buffer() else {
            // Material textures have not finished preparing yet; `build_bind_group` will read
            // `slot.latest_uniform()` on the frame it succeeds.
            continue;
        };
        scratch.clear();
        let mut writer = encase::UniformBuffer::new(std::mem::take(&mut *scratch));
        if writer.write(uniform).is_ok() {
            let bytes = writer.into_inner();
            queue.write_buffer(&buffer, 0, &bytes);
            *scratch = bytes;
        }
    }
}

#[derive(Asset, TypePath, Debug, Clone)]
pub struct VfxUberMaterial {
    pub uniform: VfxUberUniform,
    pub main_tex: Handle<Image>,
    pub dissolve_tex: Handle<Image>,
    pub distortion_tex: Handle<Image>,
    pub blend_mode: VfxBlendMode,
    pub double_sided: bool,
    /// When true, renders in Bevy's `Transmissive3d` phase so `view_transmission_texture`
    /// captures the opaque scene color for real screen-space heat/energy refraction.
    pub refraction_enabled: bool,
    /// Optional live uniform slot enabling zero-allocation in-place GPU uniform updates.
    pub live_uniform: Option<VfxLiveUniformSlot>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct VfxMaterialKey {
    pub blend_mode: VfxBlendMode,
    pub double_sided: bool,
    pub refraction_enabled: bool,
}

impl From<&VfxUberMaterial> for VfxMaterialKey {
    fn from(mat: &VfxUberMaterial) -> Self {
        Self {
            blend_mode: mat.blend_mode,
            double_sided: mat.double_sided,
            refraction_enabled: mat.refraction_enabled,
        }
    }
}

/// Immutable capabilities of the RenderApp's device, shared by all Uber materials.
#[doc(hidden)]
#[derive(Resource)]
pub struct VfxDeviceFeatures(pub(crate) WgpuFeatures);

impl FromWorld for VfxDeviceFeatures {
    fn from_world(world: &mut World) -> Self {
        Self(world.resource::<RenderDevice>().features())
    }
}

impl AsBindGroup for VfxUberMaterial {
    type Data = VfxMaterialKey;
    type Param = (SRes<RenderAssets<GpuImage>>, SRes<VfxDeviceFeatures>);

    fn label() -> &'static str {
        "VfxUberMaterial"
    }

    fn bind_group_data(&self) -> Self::Data {
        self.into()
    }

    fn build_bind_group(
        &self,
        _layout: &BindGroupLayout,
        render_device: &RenderDevice,
        (images, features): &mut SystemParamItem<'_, '_, Self::Param>,
        _force_no_bindless: bool,
        builder: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        let [r0, r1, r2] = [
            (1u32, &self.main_tex),
            (3u32, &self.dissolve_tex),
            (5u32, &self.distortion_tex),
        ]
        .map(|(binding, handle)| -> Result<(u32, &GpuImage), AsBindGroupError> {
            let image = images
                .get(handle)
                .ok_or(AsBindGroupError::RetryNextUpdate)?;
            let sample_type = image
                .texture_descriptor
                .format
                .sample_type(None, Some(features.0));
            if sample_type != Some(TextureSampleType::Float { filterable: true }) {
                return Err(AsBindGroupError::InvalidSamplerType(
                    binding + 1,
                    format!("{sample_type:?}"),
                    "Float { filterable: true }".into(),
                ));
            }
            Ok((binding, image))
        });
        let resolved = [r0?, r1?, r2?];
        let initial_uniform = self
            .live_uniform
            .as_ref()
            .and_then(VfxLiveUniformSlot::latest_uniform)
            .unwrap_or(self.uniform);
        let mut uniform = encase::UniformBuffer::new(Vec::new());
        uniform.write(&initial_uniform).unwrap();
        let buffer = render_device.create_buffer_with_data(&BufferInitDescriptor {
            label: None,
            usage: BufferUsages::COPY_DST | BufferUsages::UNIFORM,
            contents: uniform.as_ref(),
        });
        if let Some(slot) = &self.live_uniform {
            slot.bind_buffer(buffer.clone());
        }
        let bindings = &mut builder.binding_resources;
        bindings.push((0, UnpreparedBindingResource::Buffer(buffer)));
        for (binding, image) in resolved {
            bindings.push((
                binding,
                UnpreparedBindingResource::TextureView(
                    TextureViewDimension::D2,
                    image.texture_view.clone(),
                ),
            ));
            bindings.push((
                binding + 1,
                UnpreparedBindingResource::Sampler(
                    SamplerBindingType::Filtering,
                    image.sampler.clone(),
                ),
            ));
        }
        Ok(())
    }

    fn bind_group_layout_entries(
        _render_device: &RenderDevice,
        _force_no_bindless: bool,
    ) -> Vec<BindGroupLayoutEntry> {
        let texture = texture_2d(TextureSampleType::Float { filterable: true });
        let sampler = sampler(SamplerBindingType::Filtering);
        BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (
                uniform_buffer::<VfxUberUniform>(false),
                texture,
                sampler,
                texture,
                sampler,
                texture,
                sampler,
            ),
        )
        .to_vec()
    }
}

impl Material for VfxUberMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/vfx_uber.wesl".into()
    }

    fn alpha_mode(&self) -> AlphaMode {
        // Bevy 0.15 only routes materials into `Transmissive3d` (triggering the opaque scene
        // copy into `view_transmission_texture`) when `alpha_mode()` is Opaque/Mask/AlphaToCoverage.
        if self.refraction_enabled {
            return AlphaMode::Opaque;
        }
        match self.blend_mode {
            VfxBlendMode::Premultiplied => AlphaMode::Premultiplied,
            VfxBlendMode::Additive => AlphaMode::Add,
            VfxBlendMode::Alpha => AlphaMode::Blend,
            VfxBlendMode::Multiply => AlphaMode::Multiply,
        }
    }

    fn reads_view_transmission_texture(&self) -> bool {
        self.refraction_enabled
    }

    fn specialize(
        _pipeline: &MaterialPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        key: MaterialPipelineKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        if layout.0.contains(PARTICLE_STYLE) {
            descriptor.vertex.shader = BILLBOARD_VERTEX;
            descriptor.vertex.buffers = vec![layout.0.get_layout(&[
                Mesh::ATTRIBUTE_POSITION.at_shader_location(0),
                Mesh::ATTRIBUTE_NORMAL.at_shader_location(1),
                Mesh::ATTRIBUTE_UV_0.at_shader_location(2),
                Mesh::ATTRIBUTE_COLOR.at_shader_location(3),
                PARTICLE_STYLE.at_shader_location(4),
                PARTICLE_UV.at_shader_location(5),
            ])?];
            if let Some(fragment) = &mut descriptor.fragment {
                fragment.shader_defs.push("DOJO_VFX_BILLBOARD_BATCH".into());
            }
        }
        if key.bind_group_data.double_sided {
            descriptor.primitive.cull_mode = None;
        }
        if let Some(ref mut ds) = descriptor.depth_stencil {
            ds.depth_write_enabled = Some(false);
        }
        if let Some(ref mut frag) = descriptor.fragment {
            for target in frag.targets.iter_mut().flatten() {
                if key.bind_group_data.refraction_enabled {
                    target.blend = Some(BlendState::ALPHA_BLENDING);
                    continue;
                }
                target.blend = Some(match key.bind_group_data.blend_mode {
                    VfxBlendMode::Premultiplied => BlendState {
                        color: BlendComponent {
                            src_factor: BlendFactor::One,
                            dst_factor: BlendFactor::OneMinusSrcAlpha,
                            operation: BlendOperation::Add,
                        },
                        alpha: BlendComponent {
                            src_factor: BlendFactor::One,
                            dst_factor: BlendFactor::OneMinusSrcAlpha,
                            operation: BlendOperation::Add,
                        },
                    },
                    VfxBlendMode::Additive => BlendState {
                        color: BlendComponent {
                            src_factor: BlendFactor::One,
                            dst_factor: BlendFactor::One,
                            operation: BlendOperation::Add,
                        },
                        alpha: BlendComponent {
                            src_factor: BlendFactor::Zero,
                            dst_factor: BlendFactor::One,
                            operation: BlendOperation::Add,
                        },
                    },
                    VfxBlendMode::Multiply => BlendState {
                        color: BlendComponent {
                            src_factor: BlendFactor::Dst,
                            dst_factor: BlendFactor::Zero,
                            operation: BlendOperation::Add,
                        },
                        alpha: BlendComponent::OVER,
                    },
                    VfxBlendMode::Alpha => BlendState::ALPHA_BLENDING,
                });
            }
        }
        Ok(())
    }
}

pub struct VfxUberPlugin;

impl Plugin for VfxUberPlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/vfx_uber.wesl",
            include_bytes!("shaders/vfx_uber.wesl"),
        );
        crate::register_embedded_shader(
            app,
            "shaders/vfx_billboard.wesl",
            include_bytes!("shaders/vfx_billboard.wesl"),
        );
        // Specialization needs a stable handle; WESL imports also need the embedded module name.
        app.world_mut()
            .resource_mut::<Assets<Shader>>()
            .insert(
                BILLBOARD_VERTEX.id(),
                Shader::from_wesl(
                    include_str!("shaders/vfx_billboard.wesl"),
                    "embedded://dojo_render/shaders/vfx_billboard.wesl",
                ),
            )
            .expect("UUID shader handle");
        app.init_resource::<VfxPendingUniformWrites>()
            .add_plugins(MaterialPlugin::<VfxUberMaterial>::default())
            .add_systems(First, clear_vfx_pending_uniform_writes);
        if let Some(render_app) = app.get_sub_app_mut(RenderApp) {
            // Read JS device features once per render device, not per sampler per material.
            render_app
                .init_gpu_resource::<VfxDeviceFeatures>()
                .init_resource::<ExtractedVfxUniformWrites>()
                .add_systems(ExtractSchedule, extract_vfx_live_uniforms)
                .add_systems(
                    Render,
                    flush_vfx_live_uniforms.in_set(RenderSystems::PrepareResources),
                );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vfx_uber_wesl_compiles_for_all_feature_def_combinations() {
        use bevy::shader::{ShaderCache, ShaderCacheSource, ShaderDefVal, ValidateShader};

        fn capture_wgsl(
            _device: &(),
            source: ShaderCacheSource,
            _validate: &ValidateShader,
        ) -> Result<String, bevy::shader::ShaderCacheError> {
            match source {
                ShaderCacheSource::Wgsl(wgsl) => Ok(wgsl),
                other => panic!("expected compiled WGSL output, got {other:?}"),
            }
        }

        let mut cache = ShaderCache::new((), capture_wgsl);
        let mut next_id = 1u128;
        let mut add_wesl = |path: &str, src: &str| -> AssetId<Shader> {
            let id = AssetId::<Shader>::Uuid {
                uuid: bevy::asset::uuid::Uuid::from_u128(next_id),
            };
            next_id += 1;
            cache.set_shader(id, Shader::from_wesl(src.to_string(), path.to_string()));
            id
        };

        add_wesl(
            "embedded://bevy_pbr/render/mesh_view_bindings.wesl",
            r#"
struct Globals { time: f32 }
struct View { clip_from_view: mat4x4<f32>, world_position: vec3<f32>, viewport: vec4<f32> }
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> globals: Globals;
@group(0) @binding(2) var view_transmission_texture: texture_2d<f32>;
@group(0) @binding(3) var view_transmission_sampler: sampler;
"#,
        );
        add_wesl(
            "embedded://bevy_pbr/prepass/utils.wesl",
            r#"
fn prepass_depth(frag_coord: vec4<f32>, sample_index: u32) -> f32 { return frag_coord.z; }
"#,
        );
        add_wesl(
            "embedded://bevy_pbr/render/forward_io.wesl",
            r#"
struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) world_position: vec4<f32>,
    @location(1) world_normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
}
"#,
        );
        add_wesl(
            "embedded://bevy_pbr/render/mesh_functions.wesl",
            r#"
fn get_world_from_local(instance_index: u32) -> mat4x4<f32> {
    return mat4x4<f32>(
        vec4<f32>(1.0, 0.0, 0.0, 0.0),
        vec4<f32>(0.0, 1.0, 0.0, 0.0),
        vec4<f32>(0.0, 0.0, 1.0, 0.0),
        vec4<f32>(0.0, 0.0, 0.0, 1.0),
    );
}
"#,
        );
        add_wesl(
            "embedded://bevy_pbr/render/view_transformations.wesl",
            r#"
fn position_world_to_clip(world_pos: vec3<f32>) -> vec4<f32> { return vec4<f32>(world_pos, 1.0); }
"#,
        );
        let billboard_id = add_wesl(
            "embedded://dojo_render/shaders/vfx_billboard.wesl",
            include_str!("shaders/vfx_billboard.wesl"),
        );
        let uber_id = add_wesl(
            "embedded://dojo_render/shaders/vfx_uber.wesl",
            include_str!("shaders/vfx_uber.wesl"),
        );

        let bb_wgsl = cache
            .get(0, billboard_id, &[])
            .expect("vfx_billboard.wesl must compile");
        assert!(bb_wgsl.contains("fn vertex("));

        for depth_prepass in [false, true] {
            for transmission in [false, true] {
                for billboard_batch in [false, true] {
                    let mut defs: Vec<ShaderDefVal> = vec![ShaderDefVal::UInt(
                        "MATERIAL_BIND_GROUP".into(),
                        3,
                    )];
                    if depth_prepass {
                        defs.push("DEPTH_PREPASS".into());
                    }
                    if transmission {
                        defs.push("VIEW_TRANSMISSION_TEXTURE".into());
                    }
                    if billboard_batch {
                        defs.push("DOJO_VFX_BILLBOARD_BATCH".into());
                    }
                    let wgsl = cache.get(1, uber_id, &defs).unwrap_or_else(|e| {
                        panic!(
                            "vfx_uber.wesl failed for depth_prepass={depth_prepass}, transmission={transmission}, billboard_batch={billboard_batch}: {e:?}"
                        )
                    });
                    assert!(wgsl.contains("fn fragment("));
                }
            }
        }
    }
}
