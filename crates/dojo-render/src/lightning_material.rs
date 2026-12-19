#![allow(dead_code)]
use bevy::{
    ecs::system::SystemParamItem,
    mesh::MeshVertexBufferLayoutRef,
    pbr::{MaterialPipeline, MaterialPipelineKey},
    prelude::*,
    render::{
        render_resource::{
            binding_types::uniform_buffer, encase, AsBindGroup, AsBindGroupError, BindGroupBuilder,
            BindGroupLayout, BindGroupLayoutEntries, BindGroupLayoutEntry, BlendComponent,
            BlendFactor, BlendOperation, BlendState, Buffer, BufferInitDescriptor, BufferUsages,
            RenderPipelineDescriptor, ShaderStages, ShaderType, SpecializedMeshPipelineError,
            UnpreparedBindingResource,
        },
        renderer::{RenderDevice, RenderQueue},
        Extract, ExtractSchedule, Render, RenderApp, RenderSystems,
    },
    shader::ShaderRef,
};
use std::sync::{Arc, RwLock};

/// Uniform block for `LightningArcMaterial` (1:1 port of `LightningEffect.ts` `RIBBON_VERT`/`RIBBON_FRAG`).
#[derive(Clone, Copy, Debug, ShaderType)]
pub struct LightningArcUniform {
    /// rgb: linear incandescent core color, w: master intensity
    pub core_color: Vec4,
    /// rgb: linear ionized sheath color, w: thickness scale
    pub mid_color: Vec4,
    /// rgb: linear outer atmospheric corona color, w: hdr_scale (~2.85)
    pub outer_color: Vec4,
    /// x: time, y: flow_speed, z: pulse_strength, w: fog_density
    pub params: Vec4,
}

impl Default for LightningArcUniform {
    fn default() -> Self {
        Self {
            core_color: Vec4::new(0.85, 0.96, 1.0, 1.0),
            mid_color: Vec4::new(0.06, 0.72, 1.0, 1.0),
            outer_color: Vec4::new(0.012, 0.085, 1.0, 2.85),
            params: Vec4::new(0.0, 1.0, 0.42, 0.017),
        }
    }
}

#[derive(Default, Debug)]
struct LightningLiveUniformInner {
    buffer: Option<Buffer>,
    latest_uniform: Option<LightningArcUniform>,
}

/// Shared handle linking a `LightningArcMaterial` in the Main World to its GPU uniform
/// `Buffer` in the Render World so per-frame intensity/color/time updates use
/// `RenderQueue::write_buffer` in place without rebuilding WebGPU bind groups.
#[derive(Clone, Default, Debug)]
pub struct LightningLiveUniformSlot(Arc<RwLock<LightningLiveUniformInner>>);

impl LightningLiveUniformSlot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stage(&self, uniform: LightningArcUniform) {
        if let Ok(mut inner) = self.0.write() {
            inner.latest_uniform = Some(uniform);
        }
    }

    pub fn latest_uniform(&self) -> Option<LightningArcUniform> {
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

/// Per-frame queue of in-place `LightningArcUniform` GPU writes collected in the Main World
/// and flushed via `RenderQueue::write_buffer` in `RenderSystems::PrepareResources`.
#[derive(Resource, Default)]
pub struct LightningPendingUniformWrites {
    updates: Vec<(LightningLiveUniformSlot, LightningArcUniform)>,
}

impl LightningPendingUniformWrites {
    pub fn push(&mut self, slot: &LightningLiveUniformSlot, uniform: LightningArcUniform) {
        slot.stage(uniform);
        self.updates.push((slot.clone(), uniform));
    }

    pub fn clear(&mut self) {
        self.updates.clear();
    }
}

#[derive(Resource, Default)]
struct ExtractedLightningUniformWrites {
    updates: Vec<(LightningLiveUniformSlot, LightningArcUniform)>,
}

fn clear_lightning_pending_uniform_writes(mut pending: ResMut<LightningPendingUniformWrites>) {
    pending.clear();
}

fn extract_lightning_live_uniforms(
    pending: Extract<Option<Res<LightningPendingUniformWrites>>>,
    mut extracted: ResMut<ExtractedLightningUniformWrites>,
) {
    extracted.updates.clear();
    if let Some(pending) = pending.as_ref() {
        extracted.updates.extend(pending.updates.iter().cloned());
    }
}

fn flush_lightning_live_uniforms(
    extracted: Res<ExtractedLightningUniformWrites>,
    queue: Res<RenderQueue>,
    mut scratch: Local<Vec<u8>>,
) {
    for (slot, uniform) in &extracted.updates {
        let Some(buffer) = slot.buffer() else {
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

/// Dedicated additive HDR plasma ribbon material with GPU camera-facing ribbon expansion
/// and continuous 3-lobe radial optical profile (white-hot Gaussian core -> ionized sheath -> soft corona).
#[derive(Asset, TypePath, Debug, Clone)]
pub struct LightningArcMaterial {
    pub uniform: LightningArcUniform,
    pub live_uniform: Option<LightningLiveUniformSlot>,
}

impl AsBindGroup for LightningArcMaterial {
    type Data = ();
    type Param = ();

    fn label() -> &'static str {
        "LightningArcMaterial"
    }

    fn bind_group_data(&self) -> Self::Data {}

    fn build_bind_group(
        &self,
        _layout: &BindGroupLayout,
        render_device: &RenderDevice,
        _param: &mut SystemParamItem<'_, '_, Self::Param>,
        _force_no_bindless: bool,
        builder: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        let initial_uniform = self
            .live_uniform
            .as_ref()
            .and_then(LightningLiveUniformSlot::latest_uniform)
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
        builder
            .binding_resources
            .push((0, UnpreparedBindingResource::Buffer(buffer)));
        Ok(())
    }

    fn bind_group_layout_entries(
        _render_device: &RenderDevice,
        _force_no_bindless: bool,
    ) -> Vec<BindGroupLayoutEntry> {
        BindGroupLayoutEntries::sequential(
            ShaderStages::VERTEX_FRAGMENT,
            (uniform_buffer::<LightningArcUniform>(false),),
        )
        .to_vec()
    }
}

impl Material for LightningArcMaterial {
    fn vertex_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/lightning_arc.wesl".into()
    }

    fn fragment_shader() -> ShaderRef {
        Self::vertex_shader()
    }

    fn alpha_mode(&self) -> AlphaMode {
        AlphaMode::Add
    }

    fn specialize(
        _pipeline: &MaterialPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        _key: MaterialPipelineKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        let vertex_layout = layout.0.get_layout(&[
            Mesh::ATTRIBUTE_POSITION.at_shader_location(0),
            Mesh::ATTRIBUTE_NORMAL.at_shader_location(1),
            Mesh::ATTRIBUTE_UV_0.at_shader_location(2),
            Mesh::ATTRIBUTE_COLOR.at_shader_location(3),
        ])?;
        descriptor.vertex.buffers = vec![vertex_layout];
        descriptor.primitive.cull_mode = None;
        if let Some(ref mut ds) = descriptor.depth_stencil {
            ds.depth_write_enabled = Some(false);
        }
        if let Some(ref mut frag) = descriptor.fragment {
            for target in frag.targets.iter_mut().flatten() {
                target.blend = Some(BlendState {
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
                });
            }
        }
        Ok(())
    }
}

/// Uniform block for `LightningFlareMaterial` (endpoint 4-point plasma flares + drifting diamond micro-sparks).
#[derive(Clone, Copy, Debug, ShaderType)]
pub struct LightningFlareUniform {
    /// rgb: linear incandescent core color, w: master intensity
    pub core_color: Vec4,
    /// rgb: linear ionized sheath color, w: hdr_scale (~2.85)
    pub mid_color: Vec4,
    /// rgb: linear outer corona color, w: unused
    pub outer_color: Vec4,
    /// x: time, y: fog_density, z: unused, w: unused
    pub params: Vec4,
}

impl Default for LightningFlareUniform {
    fn default() -> Self {
        Self {
            core_color: Vec4::new(0.85, 0.96, 1.0, 1.0),
            mid_color: Vec4::new(0.06, 0.72, 1.0, 2.85),
            outer_color: Vec4::new(0.012, 0.085, 1.0, 0.0),
            params: Vec4::new(0.0, 0.017, 0.0, 0.0),
        }
    }
}

/// Dedicated additive HDR camera-facing billboard material for rotating 4-point endpoint plasma flares
/// and drifting diamond micro-sparks around lightning arcs.
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct LightningFlareMaterial {
    #[uniform(0)]
    pub uniform: LightningFlareUniform,
}

impl Material for LightningFlareMaterial {
    fn vertex_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/lightning_flare.wesl".into()
    }

    fn fragment_shader() -> ShaderRef {
        Self::vertex_shader()
    }

    fn alpha_mode(&self) -> AlphaMode {
        AlphaMode::Add
    }

    fn specialize(
        _pipeline: &MaterialPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        _key: MaterialPipelineKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        let vertex_layout = layout.0.get_layout(&[
            Mesh::ATTRIBUTE_POSITION.at_shader_location(0),
            Mesh::ATTRIBUTE_UV_0.at_shader_location(1),
            Mesh::ATTRIBUTE_COLOR.at_shader_location(2),
        ])?;
        descriptor.vertex.buffers = vec![vertex_layout];
        descriptor.primitive.cull_mode = None;
        if let Some(ref mut ds) = descriptor.depth_stencil {
            ds.depth_write_enabled = Some(false);
        }
        if let Some(ref mut frag) = descriptor.fragment {
            for target in frag.targets.iter_mut().flatten() {
                target.blend = Some(BlendState {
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
                });
            }
        }
        Ok(())
    }
}

pub struct LightningMaterialPlugin;

impl Plugin for LightningMaterialPlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/lightning_arc.wesl",
            include_bytes!("shaders/lightning_arc.wesl"),
        );
        crate::register_embedded_shader(
            app,
            "shaders/lightning_flare.wesl",
            include_bytes!("shaders/lightning_flare.wesl"),
        );
        app.init_resource::<LightningPendingUniformWrites>()
            .add_plugins((
                MaterialPlugin::<LightningArcMaterial>::default(),
                MaterialPlugin::<LightningFlareMaterial>::default(),
            ))
            .add_systems(First, clear_lightning_pending_uniform_writes);

        if let Some(render_app) = app.get_sub_app_mut(RenderApp) {
            render_app
                .init_resource::<ExtractedLightningUniformWrites>()
                .add_systems(ExtractSchedule, extract_lightning_live_uniforms)
                .add_systems(
                    Render,
                    flush_lightning_live_uniforms.in_set(RenderSystems::PrepareResources),
                );
        }
    }
}
