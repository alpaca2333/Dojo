#![allow(dead_code)]
use bevy::{
    pbr::{MaterialPipeline, MaterialPipelineKey},
    prelude::*,
    render::{
        mesh::MeshVertexBufferLayoutRef,
        render_resource::{
            AsBindGroup, BlendComponent, BlendFactor, BlendOperation, BlendState,
            RenderPipelineDescriptor, ShaderRef, ShaderType, SpecializedMeshPipelineError,
        },
    },
};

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

/// Dedicated additive HDR plasma ribbon material with GPU camera-facing ribbon expansion
/// and continuous 3-lobe radial optical profile (white-hot Gaussian core -> ionized sheath -> soft corona).
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct LightningArcMaterial {
    #[uniform(0)]
    pub uniform: LightningArcUniform,
}

impl Material for LightningArcMaterial {
    fn vertex_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/lightning_arc.wgsl".into()
    }

    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/lightning_arc.wgsl".into()
    }

    fn alpha_mode(&self) -> AlphaMode {
        AlphaMode::Add
    }

    fn specialize(
        _pipeline: &MaterialPipeline<Self>,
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
            ds.depth_write_enabled = false;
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
        "embedded://dojo_render/shaders/lightning_flare.wgsl".into()
    }

    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/lightning_flare.wgsl".into()
    }

    fn alpha_mode(&self) -> AlphaMode {
        AlphaMode::Add
    }

    fn specialize(
        _pipeline: &MaterialPipeline<Self>,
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
            ds.depth_write_enabled = false;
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
            "shaders/lightning_arc.wgsl",
            include_bytes!("shaders/lightning_arc.wgsl"),
        );
        crate::register_embedded_shader(
            app,
            "shaders/lightning_flare.wgsl",
            include_bytes!("shaders/lightning_flare.wgsl"),
        );
        app.add_plugins((
            MaterialPlugin::<LightningArcMaterial>::default(),
            MaterialPlugin::<LightningFlareMaterial>::default(),
        ));
    }
}
