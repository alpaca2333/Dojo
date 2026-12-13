use bevy::{mesh::UvChannel, prelude::*, render::render_resource::ShaderType};
use dojo_schema::surface::MaterialParameters;

/// Exclude the secondary draw from selection, cloth and material resolution.
#[derive(Component)]
pub struct OverlayDraw;

#[derive(Component, Default)]
pub struct ComponentMaterials {
    pub slots: std::collections::HashMap<String, String>,
    pub overlay: Option<dojo_schema::overlay::MeshOverlayBinding>,
}

impl ComponentMaterials {
    pub fn from_component(component: &dojo_schema::ComponentDoc) -> Self {
        let slots = component
            .props
            .get("materialOverrides")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                let path = entry["material"].as_str()?;
                dojo_schema::surface::project_file(path, ".dmat.json")
                    .then_some((entry["slot"].as_str()?.to_owned(), path.to_owned()))
            })
            .collect();
        let overlay = component
            .prop_str("overlayMaterial")
            .map(|path| dojo_schema::overlay::MeshOverlayBinding {
                material: path.to_owned(),
                excluded_slots: component
                    .props
                    .get("overlayExcludedSlots")
                    .and_then(|v| v.as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect(),
            })
            .filter(|binding| binding.is_valid());
        Self { slots, overlay }
    }
}

/// Optional shader inputs shared by ball, base and overlay draws. Nothing here selects
/// which role a material plays; only the overlay draw inherits the source cutout.
#[derive(Clone, Copy, Debug, ShaderType)]
pub struct MaterialUniform {
    pub emission_opacity: Vec4,
    pub rim_noise: Vec4,
    pub alpha: Vec4,
    pub uv_transform: Mat3,
}
impl Default for MaterialUniform {
    fn default() -> Self {
        Self {
            emission_opacity: Vec4::ONE,
            rim_noise: Vec4::new(2., 0., 18., 5.),
            alpha: -Vec4::X,
            uv_transform: Mat3::IDENTITY,
        }
    }
}
impl MaterialUniform {
    pub fn set(&mut self, params: &MaterialParameters, color: Color) {
        let color = color.to_linear();
        self.emission_opacity =
            (Vec3::new(color.red, color.green, color.blue) * params.intensity).extend(color.alpha);
        self.rim_noise = Vec4::new(
            params.rim_power,
            params.amplitude,
            params.frequency,
            params.speed,
        );
    }
}

pub fn overlay_variant(
    material: &crate::LfpStyleMaterial,
    source: &StandardMaterial,
) -> crate::LfpStyleMaterial {
    let mut variant = material.clone();
    // Draw opaque shaders in the transparent phase too, without modifying the shared asset.
    if matches!(
        variant.base.alpha_mode,
        AlphaMode::Opaque | AlphaMode::Mask(_) | AlphaMode::AlphaToCoverage
    ) {
        variant.base.alpha_mode = AlphaMode::Blend;
    }
    if let AlphaMode::Mask(cutoff) = source.alpha_mode {
        variant.extension.mask = source.base_color_texture.clone();
        variant.extension.parameters.alpha = Vec4::new(
            cutoff,
            source.base_color.alpha(),
            if variant.extension.mask.is_some() {
                1.
            } else {
                0.
            },
            if source.base_color_channel == UvChannel::Uv1 {
                1.
            } else {
                0.
            },
        );
        variant.extension.parameters.uv_transform = source.uv_transform.into();
    }
    variant
}
