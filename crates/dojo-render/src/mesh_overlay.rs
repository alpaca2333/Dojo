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
/// which role a material plays; the overlay draw inherits the source base color, texture
/// and cutout parameters so shaders can either tint/blur the source surface or draw pure FX.
#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
pub struct MaterialUniform {
    pub emission_opacity: Vec4,
    pub rim_noise: Vec4,
    pub alpha: Vec4,
    pub uv_transform: Mat3,
    pub source_color: Vec4,
    /// Dynamic per-entity overlay state:
    /// x = shield_ratio (0..1), y = pulse_strength, z = hit_radius_m, w = hit_duration_sec
    pub dynamic_params: Vec4,
    /// Recent impact #0: xyz = world hit pos, w = globals.time timestamp (<0 inactive)
    pub impact_0: Vec4,
    /// Recent impact #1: xyz = world hit pos, w = globals.time timestamp (<0 inactive)
    pub impact_1: Vec4,
    /// Linear HDR impact color (rgb) + intensity multiplier (a)
    pub impact_color: Vec4,
}
impl Default for MaterialUniform {
    fn default() -> Self {
        Self {
            emission_opacity: Vec4::ONE,
            rim_noise: Vec4::new(2., 0., 18., 5.),
            alpha: Vec4::new(-1., 1., 0., 0.),
            uv_transform: Mat3::IDENTITY,
            source_color: Vec4::ONE,
            dynamic_params: Vec4::new(1.0, 0.0, 0.55, 0.72),
            impact_0: Vec4::new(0.0, 0.0, 0.0, -999.0),
            impact_1: Vec4::new(0.0, 0.0, 0.0, -999.0),
            impact_color: Vec4::new(4.2, 0.22, 0.12, 1.0),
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

fn inherit_source_standard(variant: &mut crate::LfpStyleMaterial, source: &StandardMaterial) {
    if source.double_sided {
        variant.base.double_sided = true;
        variant.base.cull_mode = None;
    }
    let cutoff = match source.alpha_mode {
        AlphaMode::Mask(cutoff) => cutoff,
        _ => -1.,
    };
    let source_linear = source.base_color.to_linear();
    variant.extension.mask = source.base_color_texture.clone();
    variant.extension.parameters.source_color = Vec4::new(
        source_linear.red,
        source_linear.green,
        source_linear.blue,
        source_linear.alpha,
    );
    variant.extension.parameters.alpha = Vec4::new(
        cutoff,
        source_linear.alpha,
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
    inherit_source_standard(&mut variant, source);
    variant
}

/// Derive a single-pass `Unselectable` phase base material that replaces the character's
/// opaque base draw while active. Keeps `AlphaMode::Opaque` so screen-space 4x4 Bayer dither
/// (`discard`) eliminates multi-layer hair/cloth self-occlusion artifacts.
pub fn phase_base_variant(
    material: &crate::LfpStyleMaterial,
    source: &StandardMaterial,
) -> crate::LfpStyleMaterial {
    let mut variant = material.clone();
    variant.base.alpha_mode = AlphaMode::Opaque;
    inherit_source_standard(&mut variant, source);
    variant
}

/// Derive or update a pooled afterimage ghost material that inherits source cutout/double-sided
/// properties and rides on Bevy's shader clock (`globals.time`) with zero per-frame mutations.
pub fn apply_afterimage_variant(
    target: &mut crate::LfpStyleMaterial,
    template: &crate::LfpStyleMaterial,
    source_lfp: Option<&crate::LfpStyleMaterial>,
    source_std: Option<&StandardMaterial>,
    spawn_time: f32,
    lifetime: f32,
) {
    *target = template.clone();
    if matches!(
        target.base.alpha_mode,
        AlphaMode::Opaque | AlphaMode::Mask(_) | AlphaMode::AlphaToCoverage
    ) {
        target.base.alpha_mode = AlphaMode::Premultiplied;
    }
    if let Some(lfp) = source_lfp {
        if lfp.base.double_sided {
            target.base.double_sided = true;
            target.base.cull_mode = None;
        }
        // When the live drawable is already swapped to `phase_base_variant`, its original
        // base texture, alpha cutout, and linear color live on `lfp.extension`.
        let uses_inherited_ext = lfp.extension.mask.is_some()
            || lfp.extension.parameters.alpha.x >= 0.0
            || lfp.extension.parameters.source_color != Vec4::ONE;
        if uses_inherited_ext {
            target.extension.mask = lfp.extension.mask.clone();
            target.extension.parameters.source_color = lfp.extension.parameters.source_color;
            target.extension.parameters.alpha = lfp.extension.parameters.alpha;
            target.extension.parameters.uv_transform = lfp.extension.parameters.uv_transform;
        } else {
            inherit_source_standard(target, &lfp.base);
        }
    } else if let Some(std_mat) = source_std {
        inherit_source_standard(target, std_mat);
    }
    // Encode runtime spawn time as strictly negative `-(spawn_time + 1.0)` so the shader
    // distinguishes live ghosts from the Material Editor preview sphere (`frequency >= 0.1`).
    target.extension.parameters.rim_noise.z = -(spawn_time.max(0.0) + 1.0);
    target.extension.parameters.rim_noise.w = lifetime.max(0.05);
}
