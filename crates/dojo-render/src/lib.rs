//! Bevy + wgpu + WGSL rendering layer for Dojo:
//! LFPStyleExtension (WGSL), HDR Bloom + ACES, DepthPrepass, ProceduralSky,
//! primitive meshes, builtin VFX textures & meshes, camera controller, DebugDraw, Gizmo,
//! ray picking, and scene spawner.

pub mod camera;
pub mod damage_text;
pub mod debug_draw;
pub mod elemental_surface;
pub mod fire_magic_flame_mask;
pub mod gizmo;
pub mod lfp_style;
pub mod light_culling;
pub mod material_reader;
pub mod mesh_overlay;
pub mod lightning_material;
pub mod picking;
pub mod primitives;
pub mod render_features;
pub mod procedural_sky;
pub mod scene_spawner;
mod selection_outline;
pub mod static_batch;
pub mod sword_slash_masks;
pub mod vfx_builtins;
pub mod vfx_gizmo;
pub mod vfx_material;
pub mod vfx_particle_batch;

use bevy::prelude::*;

/// Registers a WGSL shader into Bevy's `embedded://` asset registry using explicit forward-slash
/// paths instead of `bevy::asset::embedded_asset!`.
///
/// On Windows hosts targeting `wasm32-unknown-unknown`, `file!()` expands with backslashes
/// (`crates\\dojo-render\\src\\...`), which `std::path::Path` on wasm32 treats as a single filename
/// component and causes `_embedded_asset_path` to panic at startup.
pub(crate) fn register_embedded_shader(app: &mut App, rel_path: &str, bytes: &'static [u8]) {
    let embedded = app
        .world_mut()
        .resource_mut::<bevy::asset::io::embedded::EmbeddedAssetRegistry>();
    let asset_path = std::path::PathBuf::from(format!("dojo_render/{rel_path}"));
    embedded.insert_asset(std::path::PathBuf::new(), &asset_path, bytes);
}

pub use camera::{
    apply_world_fog_to_camera, spawn_dojo_camera, spawn_dojo_camera_with_projection,
    spawn_dojo_overlay_camera, srgb_to_aces_pre_exposed_color, DojoCameraPlugin, DojoOrbitCamera,
    DOJO_ACES_PRE_EXPOSURE,
};
pub use damage_text::{
    evaluate_damage_curve, DamageNumberSpawn, DamageTextCamera, DamageTextPlugin, DamageTextRing,
    DamageTextStyle, DAMAGE_FLAG_CRIT_BANG, DAMAGE_FLAG_SHOW_MINUS, DAMAGE_FLAG_SHOW_PLUS,
    DAMAGE_MAX_GLYPHS, DAMAGE_RING_CAPACITY, DEFAULT_DAMAGE_CELL_PX, DEFAULT_DAMAGE_DURATION_SECS,
    DEFAULT_DAMAGE_FILL_RGBA, DEFAULT_DAMAGE_OUTLINE_RGBA, DEFAULT_DAMAGE_RISE_PX,
    DEFAULT_DAMAGE_SPREAD_X_PX, DEFAULT_DAMAGE_SPREAD_Y_PX,
};
pub use debug_draw::{DebugDrawBuffer, DebugDrawPlugin, PreviewDebugDrawBuffer};
pub use elemental_surface::{
    create_surface_field_image, create_surface_patch_mesh, ElementalSurfaceLiveSlot,
    ElementalSurfaceMaterial, ElementalSurfacePendingWrites, ElementalSurfacePlugin,
    ElementalSurfaceUniform, FieldTexSubRectUpload, SurfacePatchMeshWriter,
    SURFACE_FIELD_TEX_SIZE,
};
pub use gizmo::{
    begin_gizmo_drag_session, evaluate_gizmo_drag, hit_test_gizmo, DojoGizmoPlugin, GizmoAxis,
    GizmoDragSession, GizmoHitSnapshot, GizmoState,
};
pub use lfp_style::{
    KeepStandardMaterial, LfpEnvironmentLighting, LfpLiveParametersSlot, LfpPendingParameterWrites,
    LfpStyleExtension, LfpStyleGlobalSettings, LfpStyleMaterial, LfpStylePlugin,
};
pub use lightning_material::{
    LightningArcMaterial, LightningArcUniform, LightningFlareMaterial, LightningFlareUniform,
    LightningLiveUniformSlot, LightningMaterialPlugin, LightningPendingUniformWrites,
};
pub use picking::{
    find_orbit_surface_pivot, pick_entities_along_ray, pick_entities_along_ray_in_domain,
};
pub use primitives::{build_primitive_mesh, create_metric_grid_texture};
pub use procedural_sky::{ProceduralSkyMaterial, ProceduralSkyPlugin};
pub use scene_spawner::{
    doc_from_transform, spawn_resolved_scene, transform_from_doc, BoneAttachComponent,
    DojoEntityMarker, DojoEntityMobility, DojoWorldRoot, ModelAssetCache, ModelMeshMeta,
    ModelMeshReady, NormalizedSkinWeights, SpawnedSceneSummary, WindZoneComponent,
};
pub use selection_outline::SelectionOutline;
pub use static_batch::{
    ModelMaterialsReady, StaticBatchExcluded, StaticBatchMesh, StaticBatchPlugin, StaticBatchRoot,
    DEFAULT_STATIC_BATCH_CELL_SIZE,
};
pub use vfx_builtins::VfxBuiltinAssets;
pub use vfx_material::{
    VfxBlendMode, VfxLiveUniformSlot, VfxPendingUniformWrites, VfxUberMaterial, VfxUberPlugin,
    VfxUberUniform, VFX_FLAG_DISTORTION, VFX_FLAG_REFRACTION, VFX_FLAG_REFRACTION_GRAVITY,
    VFX_FLAG_STYLIZED_OPACITY, VFX_FLAG_SUBTRACT_MASK, VFX_FLAG_USE_COLOR_RAMP,
    VFX_FLAG_USE_DISSOLVE, VFX_FLAG_USE_SHADER_CLOCK,
};

/// Shared directional-shadow budget for scene/PIE and asset-preview lights.
/// Android mobile GPUs use 1 focused cascade to halve shadow-pass draw calls.
pub const DOJO_SHADOW_CASCADES: usize = if cfg!(target_os = "android") { 1 } else { 2 };

pub struct DojoRenderPlugin;

impl Plugin for DojoRenderPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<ModelAssetCache>()
            .init_resource::<VfxBuiltinAssets>()
            .init_resource::<vfx_gizmo::VfxGizmoAssets>()
            .add_plugins((
                render_features::RenderFeaturesPlugin,
                LfpStylePlugin,
                ProceduralSkyPlugin,
                DojoCameraPlugin,
                DebugDrawPlugin,
                DojoGizmoPlugin,
                selection_outline::SelectionOutlinePlugin,
                damage_text::DamageTextPlugin,
                VfxUberPlugin,
                LightningMaterialPlugin,
                ElementalSurfacePlugin,
                StaticBatchPlugin,
                light_culling::PointLightCullingPlugin,
            ))
            .add_systems(
                Update,
                (
                    scene_spawner::propagate_render_layers_to_children,
                    scene_spawner::normalize_skinned_mesh_weights,
                ),
            );
    }

    fn finish(&self, app: &mut App) {
        // Bevy 0.20's GPU clustering recreates 5 storage/metadata buffers, 4 bind groups,
        // 3 compute passes, and 2 render passes every frame. Dojo scenes use only a handful
        // of point/spot lights where CPU clustering avoids per-frame WebGPU allocations.
        if let Some(mut cluster_settings) = app
            .world_mut()
            .get_resource_mut::<bevy::light::cluster::GlobalClusterSettings>()
        {
            cluster_settings.gpu_clustering = None;
        }
    }
}
