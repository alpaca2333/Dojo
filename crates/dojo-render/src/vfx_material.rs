#![allow(dead_code)]
use bevy::{
    asset::embedded_asset,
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

#[derive(Clone, Copy, Debug, ShaderType)]
pub struct VfxUberUniform {
    pub base_color: Vec4,
    pub outer_color: Vec4,
    pub mid_color: Vec4,
    pub core_color: Vec4,
    pub edge_color: Vec4,
    pub fresnel_color: Vec4,
    pub intersection_color: Vec4,
    /// x: time, y: hdr_boost, z: opacity, w: posterize_steps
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

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
#[bind_group_data(VfxMaterialKey)]
pub struct VfxUberMaterial {
    #[uniform(0)]
    pub uniform: VfxUberUniform,
    #[texture(1)]
    #[sampler(2)]
    pub main_tex: Handle<Image>,
    #[texture(3)]
    #[sampler(4)]
    pub dissolve_tex: Handle<Image>,
    #[texture(5)]
    #[sampler(6)]
    pub distortion_tex: Handle<Image>,
    pub blend_mode: VfxBlendMode,
    pub double_sided: bool,
    /// When true, renders in Bevy's `Transmissive3d` phase so `view_transmission_texture`
    /// captures the opaque scene color for real screen-space heat/energy refraction.
    pub refraction_enabled: bool,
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

impl Material for VfxUberMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/vfx_uber.wgsl".into()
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
        _pipeline: &MaterialPipeline<Self>,
        descriptor: &mut RenderPipelineDescriptor,
        _layout: &MeshVertexBufferLayoutRef,
        key: MaterialPipelineKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        if key.bind_group_data.double_sided {
            descriptor.primitive.cull_mode = None;
        }
        if let Some(ref mut ds) = descriptor.depth_stencil {
            ds.depth_write_enabled = false;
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
        embedded_asset!(app, "shaders/vfx_uber.wgsl");
        app.add_plugins(MaterialPlugin::<VfxUberMaterial>::default());
    }
}
