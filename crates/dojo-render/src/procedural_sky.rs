#![allow(dead_code)]
use crate::camera::DOJO_ACES_PRE_EXPOSURE;
use bevy::{
    pbr::{MaterialPipeline, MaterialPipelineKey},
    prelude::*,
    render::{
        mesh::MeshVertexBufferLayoutRef,
        render_resource::{
            AsBindGroup, Face, RenderPipelineDescriptor, ShaderRef, ShaderType,
            SpecializedMeshPipelineError,
        },
    },
};
use dojo_schema::SkyPreset;

#[derive(Clone, Copy, Debug, ShaderType)]
pub struct ProceduralSkyUniform {
    pub zenith_color: Vec4,
    pub horizon_color: Vec4,
    pub ground_color: Vec4,
    pub sun_dir_and_intensity: Vec4,
    /// rgb: linear sun color, w: ACES pre-exposure scale (`DOJO_ACES_PRE_EXPOSURE = 1.80`)
    pub sun_color: Vec4,
}

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
pub struct ProceduralSkyMaterial {
    #[uniform(0)]
    pub uniform: ProceduralSkyUniform,
}

impl Material for ProceduralSkyMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/procedural_sky.wgsl".into()
    }

    fn specialize(
        _pipeline: &MaterialPipeline<Self>,
        descriptor: &mut RenderPipelineDescriptor,
        _layout: &MeshVertexBufferLayoutRef,
        _key: MaterialPipelineKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        descriptor.primitive.cull_mode = Some(Face::Front);
        if let Some(ref mut ds) = descriptor.depth_stencil {
            ds.depth_write_enabled = false;
        }
        Ok(())
    }
}

pub fn sky_uniform_for_preset(preset: SkyPreset) -> ProceduralSkyUniform {
    let to_lin = |hex: u32| -> Vec4 {
        let r = ((hex >> 16) & 0xff) as f32 / 255.0;
        let g = ((hex >> 8) & 0xff) as f32 / 255.0;
        let b = (hex & 0xff) as f32 / 255.0;
        let c = Color::srgb(r, g, b).to_linear();
        Vec4::new(c.red, c.green, c.blue, 1.0)
    };
    let to_lin_with_w = |hex: u32, w: f32| -> Vec4 {
        let v = to_lin(hex);
        Vec4::new(v.x, v.y, v.z, w)
    };
    // Exact sunDirection from DojoWorld.ts: new THREE.Vector3(12, 22, 10)
    let sun_dir = Vec3::new(12.0, 22.0, 10.0).normalize();

    match preset {
        SkyPreset::Night => ProceduralSkyUniform {
            zenith_color: to_lin(0x0b1224),
            horizon_color: to_lin(0x1d2b44),
            ground_color: to_lin(0x141720),
            sun_dir_and_intensity: Vec4::new(sun_dir.x, sun_dir.y, sun_dir.z, 0.45),
            sun_color: to_lin_with_w(0x99b8ff, DOJO_ACES_PRE_EXPOSURE),
        },
        SkyPreset::Dusk => ProceduralSkyUniform {
            zenith_color: to_lin(0x2a3b68),
            horizon_color: to_lin(0xd98a5b),
            ground_color: to_lin(0x3b3842),
            sun_dir_and_intensity: Vec4::new(sun_dir.x, sun_dir.y, sun_dir.z, 0.85),
            sun_color: to_lin_with_w(0xffb36b, DOJO_ACES_PRE_EXPOSURE),
        },
        SkyPreset::Studio => ProceduralSkyUniform {
            zenith_color: to_lin(0x232833),
            horizon_color: to_lin(0x2f3542),
            ground_color: to_lin(0x1c2028),
            sun_dir_and_intensity: Vec4::new(sun_dir.x, sun_dir.y, sun_dir.z, 0.0),
            sun_color: to_lin_with_w(0xffffff, DOJO_ACES_PRE_EXPOSURE),
        },
        SkyPreset::Daylight => ProceduralSkyUniform {
            // Exact hex palette from DojoWorld.ts applyEnvironmentFromWorldSettings
            zenith_color: to_lin(0x3f78c9),
            horizon_color: to_lin(0xc2d8f0),
            ground_color: to_lin(0x707b8a),
            sun_dir_and_intensity: Vec4::new(sun_dir.x, sun_dir.y, sun_dir.z, 1.0),
            sun_color: to_lin_with_w(0xfff5df, DOJO_ACES_PRE_EXPOSURE),
        },
    }
}

pub struct ProceduralSkyPlugin;

impl Plugin for ProceduralSkyPlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/procedural_sky.wgsl",
            include_bytes!("shaders/procedural_sky.wgsl"),
        );
        app.add_plugins(MaterialPlugin::<ProceduralSkyMaterial>::default());
    }
}
