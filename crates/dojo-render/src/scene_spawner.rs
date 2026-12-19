use crate::{
    lfp_style::{
        KeepStandardMaterial, LfpEnvironmentLighting, LfpStyleExtension, LfpStyleGlobalSettings,
        LfpStyleMaterial,
    },
    primitives::{build_primitive_mesh, create_metric_grid_texture},
    procedural_sky::{sky_uniform_for_preset, ProceduralSkyMaterial},
    vfx_gizmo::VfxGizmoAssets,
};
use bevy::{
    camera::{visibility::RenderLayers, Exposure},
    light::{CascadeShadowConfigBuilder, NotShadowCaster, NotShadowReceiver},
    mesh::{skinning::SkinnedMesh, VertexAttributeValues},
    pbr::ExtendedMaterial,
    prelude::*,
};
use dojo_schema::{
    parse_hex_color_srgb, resolve_entity_mobilities, EntityMobility, EntityTransformDoc,
    ResolvedEntityDoc, SkyPreset, WorldSettingsDoc,
};
use std::collections::{HashMap, HashSet};

#[derive(Component, Debug, Clone)]
pub struct DojoEntityMarker {
    pub entity_id: String,
    pub domain_id: String,
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct DojoEntityMobility(pub EntityMobility);

#[derive(Component, Debug)]
pub struct DojoWorldRoot {
    pub domain_id: String,
}

/// Marker attached to spawned glTF `SceneRoot` wrappers so we can apply shadow flags and log load status.
#[derive(Component, Debug, Clone)]
pub struct ModelMeshMeta {
    pub asset_path: String,
    pub cast_shadow: bool,
    pub receive_shadow: bool,
}

/// Marker attached to a `ModelMeshMeta` entity once its glTF scene descendants have been spawned
/// and tagged with `RenderLayers` (or failed to load).
#[derive(Component, Debug, Default)]
pub struct ModelMeshReady;

/// Directional wind field component driving character cloth simulation in PIE.
/// Wind blows along the entity's world-space local `+Z` axis.
#[derive(Component, Debug, Clone, Copy)]
pub struct WindZoneComponent {
    pub strength: f32,
    pub turbulence: f32,
    pub turbulence_frequency: f32,
}

/// Attaches a child entity to a named skeleton bone on its parent entity in both Edit and PIE worlds.
#[derive(Component, Debug, Clone)]
pub struct BoneAttachComponent {
    pub bone_name: String,
    pub offset: Vec3,
    pub rotation: Quat,
    pub cached_bone_entity: Option<Entity>,
}

/// Retains strong `Handle<WorldAsset>` references for loaded glTF/GLB models across scene loads,
/// Edit <-> PIE transitions, and preview tab switches so Bevy's `AssetServer` never drops and
/// re-decodes already-loaded models (and their embedded PNG textures / GPU resources).
#[derive(Resource, Default)]
pub struct ModelAssetCache {
    pub scenes: HashMap<String, Handle<WorldAsset>>,
}

impl ModelAssetCache {
    pub fn normalize_key(raw_path: &str) -> String {
        let mut s = raw_path.trim().replace('\\', "/");
        while let Some(stripped) = s.strip_prefix("./") {
            s = stripped.to_string();
        }
        s = s.trim_start_matches('/').to_string();
        if let Some(stripped) = s.strip_prefix("assets/") {
            s = stripped.to_string();
        }
        s
    }

    pub fn load_scene(&mut self, asset_server: &AssetServer, raw_path: &str) -> Handle<WorldAsset> {
        let key = Self::normalize_key(raw_path);
        if let Some(existing) = self.scenes.get(&key) {
            return existing.clone();
        }
        let handle: Handle<WorldAsset> = asset_server.load(format!("{key}#Scene0"));
        self.scenes.insert(key, handle.clone());
        handle
    }

    pub fn invalidate(&mut self, raw_path: &str) {
        let key = Self::normalize_key(raw_path);
        if key.is_empty() {
            self.scenes.clear();
        } else {
            self.scenes.remove(&key);
        }
    }
}

pub fn transform_from_doc(doc: &EntityTransformDoc) -> Transform {
    let translation = Vec3::from_array(doc.position);
    let rx = doc.rotation[0].to_radians();
    let ry = doc.rotation[1].to_radians();
    let rz = doc.rotation[2].to_radians();
    let rotation = Quat::from_euler(EulerRot::XYZ, rx, ry, rz);
    let scale = Vec3::from_array(doc.scale);
    Transform {
        translation,
        rotation,
        scale,
    }
}

pub fn doc_from_transform(tr: &Transform) -> EntityTransformDoc {
    let (rx, ry, rz) = tr.rotation.to_euler(EulerRot::XYZ);
    let round4 = |v: f32| (v * 10_000.0).round() / 10_000.0;
    let round2 = |v: f32| (v * 100.0).round() / 100.0;
    EntityTransformDoc {
        position: [
            round4(tr.translation.x),
            round4(tr.translation.y),
            round4(tr.translation.z),
        ],
        rotation: [
            round2(rx.to_degrees()),
            round2(ry.to_degrees()),
            round2(rz.to_degrees()),
        ],
        scale: [round4(tr.scale.x), round4(tr.scale.y), round4(tr.scale.z)],
    }
}

pub struct SpawnedSceneSummary {
    pub root_entity: Entity,
    pub entity_map: HashMap<String, Entity>,
    /// Authored-visible model wrappers deferred by the caller; reveal with `Visibility::Inherited`.
    pub deferred_models: Vec<Entity>,
}

fn hex_u32_to_srgb(hex: u32) -> Color {
    let r = ((hex >> 16) & 0xff) as f32 / 255.0;
    let g = ((hex >> 8) & 0xff) as f32 / 255.0;
    let b = (hex & 0xff) as f32 / 255.0;
    Color::srgb(r, g, b)
}

fn hex_u32_to_hdr_emissive(hex: u32, boost: f32) -> LinearRgba {
    let lin = hex_u32_to_srgb(hex).to_linear();
    LinearRgba::rgb(lin.red * boost, lin.green * boost, lin.blue * boost)
}

/// Spawns a single industrial Tesla conductor pylon matching `buildConductorPylon` in `LightningEffect.ts`.
#[allow(clippy::too_many_arguments)]
fn spawn_conductor_pylon(
    commands: &mut Commands,
    parent: Entity,
    meshes: &mut Assets<Mesh>,
    std_mats: &mut Assets<StandardMaterial>,
    dark_mat: &Handle<LfpStyleMaterial>,
    metal_mat: &Handle<LfpStyleMaterial>,
    tip_pos: [f32; 3],
    base_y: f32,
    accent_hex: u32,
    intensity: f32,
    render_layers: &RenderLayers,
) {
    let [x, tip_y, z] = tip_pos;
    let total_h = (tip_y - base_y).max(0.28);
    let base_h = 0.08_f32;

    // Base plinth
    let plinth_mesh = meshes.add(
        ConicalFrustum {
            radius_top: 0.18,
            radius_bottom: 0.22,
            height: base_h,
        }
        .mesh()
        .resolution(8)
        .build(),
    );
    let plinth = commands
        .spawn((
            Mesh3d(plinth_mesh),
            MeshMaterial3d(dark_mat.clone()),
            Transform::from_xyz(x, base_y + base_h * 0.5, z),
            render_layers.clone(),
        ))
        .id();

    // Tapered dark conductor shaft
    let shaft_h = (total_h - base_h - 0.14).max(0.12);
    let shaft_mesh = meshes.add(
        ConicalFrustum {
            radius_top: 0.036,
            radius_bottom: 0.068,
            height: shaft_h,
        }
        .mesh()
        .resolution(8)
        .build(),
    );
    let shaft = commands
        .spawn((
            Mesh3d(shaft_mesh),
            MeshMaterial3d(dark_mat.clone()),
            Transform::from_xyz(x, base_y + base_h + shaft_h * 0.5, z),
            render_layers.clone(),
        ))
        .id();

    // Brushed metallic insulator collar
    let collar_mesh = meshes.add(
        ConicalFrustum {
            radius_top: 0.085,
            radius_bottom: 0.062,
            height: 0.08,
        }
        .mesh()
        .resolution(12)
        .build(),
    );
    let collar = commands
        .spawn((
            Mesh3d(collar_mesh),
            MeshMaterial3d(metal_mat.clone()),
            Transform::from_xyz(x, tip_y - 0.11, z),
            render_layers.clone(),
        ))
        .id();

    // HDR Emissive accent coil ring + emitter orb (unlit: false so Bevy 0.15 preserves HDR emissive for Bloom)
    // Scaled by 1.65× to match Bloom threshold 2.35 under DOJO_ACES_PRE_EXPOSURE (1.80)
    let emissive_boost = (3.2 * 1.65 * intensity.clamp(0.4, 3.0)).max(2.2 * 1.65);
    let glow_mat = std_mats.add(StandardMaterial {
        base_color: hex_u32_to_srgb(accent_hex),
        emissive: hex_u32_to_hdr_emissive(accent_hex, emissive_boost),
        perceptual_roughness: 0.25,
        metallic: 0.2,
        unlit: false,
        ..default()
    });

    let ring_mesh = meshes.add(Torus::new(0.095 - 0.015, 0.095 + 0.015));
    let ring = commands
        .spawn((
            Mesh3d(ring_mesh),
            MeshMaterial3d(glow_mat.clone()),
            KeepStandardMaterial,
            NotShadowCaster,
            Transform::from_xyz(x, tip_y - 0.06, z),
            render_layers.clone(),
        ))
        .id();

    let orb_mesh = meshes.add(Sphere::new(0.06).mesh().ico(2).unwrap());
    let orb = commands
        .spawn((
            Mesh3d(orb_mesh),
            MeshMaterial3d(glow_mat),
            KeepStandardMaterial,
            NotShadowCaster,
            Transform::from_xyz(x, tip_y, z),
            render_layers.clone(),
        ))
        .id();

    commands
        .entity(parent)
        .add_children(&[plinth, shaft, collar, ring, orb]);
}

/// Spawns the cantilevered overhead Tesla column rig matching `buildVerticalColumnRig` in `LightningEffect.ts`.
#[allow(clippy::too_many_arguments)]
fn spawn_vertical_column_rig(
    commands: &mut Commands,
    parent: Entity,
    meshes: &mut Assets<Mesh>,
    std_mats: &mut Assets<StandardMaterial>,
    dark_mat: &Handle<LfpStyleMaterial>,
    metal_mat: &Handle<LfpStyleMaterial>,
    x: f32,
    z: f32,
    bottom_y: f32,
    top_y: f32,
    base_y: f32,
    accent_hex: u32,
    intensity: f32,
    render_layers: &RenderLayers,
) {
    spawn_conductor_pylon(
        commands,
        parent,
        meshes,
        std_mats,
        dark_mat,
        metal_mat,
        [x, bottom_y, z],
        base_y,
        accent_hex,
        intensity,
        render_layers,
    );

    let mast_offset_x = -0.36_f32;
    let spine_h = top_y + 0.16 - base_y;
    let spine = commands
        .spawn((
            Mesh3d(
                meshes.add(
                    ConicalFrustum {
                        radius_top: 0.032,
                        radius_bottom: 0.052,
                        height: spine_h,
                    }
                    .mesh()
                    .resolution(8)
                    .build(),
                ),
            ),
            MeshMaterial3d(dark_mat.clone()),
            Transform::from_xyz(x + mast_offset_x, base_y + spine_h * 0.5, z),
            render_layers.clone(),
        ))
        .id();

    let spine_base = commands
        .spawn((
            Mesh3d(
                meshes.add(
                    ConicalFrustum {
                        radius_top: 0.12,
                        radius_bottom: 0.15,
                        height: 0.08,
                    }
                    .mesh()
                    .resolution(8)
                    .build(),
                ),
            ),
            MeshMaterial3d(dark_mat.clone()),
            Transform::from_xyz(x + mast_offset_x, base_y + 0.04, z),
            render_layers.clone(),
        ))
        .id();

    let arm_len = mast_offset_x.abs() + 0.04;
    let arm = commands
        .spawn((
            Mesh3d(meshes.add(Cuboid::new(arm_len, 0.055, 0.065))),
            MeshMaterial3d(metal_mat.clone()),
            Transform::from_xyz(x + mast_offset_x * 0.5, top_y + 0.13, z),
            render_layers.clone(),
        ))
        .id();

    let emissive_boost = (3.2 * 1.65 * intensity.clamp(0.4, 3.0)).max(2.2 * 1.65);
    let glow_mat = std_mats.add(StandardMaterial {
        base_color: hex_u32_to_srgb(accent_hex),
        emissive: hex_u32_to_hdr_emissive(accent_hex, emissive_boost),
        perceptual_roughness: 0.25,
        metallic: 0.2,
        unlit: false,
        ..default()
    });

    let top_ring = commands
        .spawn((
            Mesh3d(meshes.add(Torus::new(0.11 - 0.015, 0.11 + 0.015))),
            MeshMaterial3d(glow_mat.clone()),
            KeepStandardMaterial,
            NotShadowCaster,
            Transform::from_xyz(x, top_y + 0.05, z),
            render_layers.clone(),
        ))
        .id();

    let top_orb = commands
        .spawn((
            Mesh3d(meshes.add(Sphere::new(0.055).mesh().ico(2).unwrap())),
            MeshMaterial3d(glow_mat),
            KeepStandardMaterial,
            NotShadowCaster,
            Transform::from_xyz(x, top_y, z),
            render_layers.clone(),
        ))
        .id();

    commands
        .entity(parent)
        .add_children(&[spine, spine_base, arm, top_ring, top_orb]);
}

/// Spawns all 5 curated Dojo Showcase Tesla Pylon rigs matching `createDojoLightningShowcase`.
#[allow(clippy::too_many_arguments)]
fn spawn_lightning_showcase_pylons(
    commands: &mut Commands,
    parent: Entity,
    meshes: &mut Assets<Mesh>,
    std_mats: &mut Assets<StandardMaterial>,
    lfp_mats: &mut Assets<LfpStyleMaterial>,
    lfp_uniform: crate::lfp_style::LfpStyleUniform,
    intensity: f32,
    render_layers: &RenderLayers,
) {
    let dark_mat = lfp_mats.add(ExtendedMaterial {
        base: StandardMaterial {
            base_color: hex_u32_to_srgb(0x222227),
            perceptual_roughness: 0.6,
            metallic: 0.22,
            ..default()
        },
        extension: LfpStyleExtension {
            uniform: lfp_uniform,
            ..default()
        },
    });
    let metal_mat = lfp_mats.add(ExtendedMaterial {
        base: StandardMaterial {
            base_color: hex_u32_to_srgb(0x45454f),
            perceptual_roughness: 0.45,
            metallic: 0.48,
            ..default()
        },
        extension: LfpStyleExtension {
            uniform: lfp_uniform,
            ..default()
        },
    });

    let deck_y = 1.44_f32;
    let pylon_pairs: &[([f32; 3], [f32; 3], f32, u32)] = &[
        // 1) Azure Cyan — Elevated Deck Left Arch
        ([2.95, 2.72, 5.25], [0.6, 2.96, 5.25], deck_y, 0x45dcff),
        // 2) Amethyst Violet — Elevated Deck Right Arch
        ([-0.6, 2.96, 5.25], [-2.95, 2.72, 5.25], deck_y, 0xc268ff),
        // 3) Solar Gold — High Panoramic Crown Arch above Rear Deck
        ([2.15, 3.45, 7.15], [-2.15, 3.45, 7.15], deck_y, 0xffc947),
        // 4) Jade Emerald — Foreground Left Rising Diagonal Conduit
        ([2.15, 0.52, 2.35], [2.55, 2.28, 3.95], 0.0, 0x2ef2b4),
    ];

    for &(start, end, base_y, accent) in pylon_pairs {
        spawn_conductor_pylon(
            commands,
            parent,
            meshes,
            std_mats,
            &dark_mat,
            &metal_mat,
            start,
            base_y,
            accent,
            intensity,
            render_layers,
        );
        spawn_conductor_pylon(
            commands,
            parent,
            meshes,
            std_mats,
            &dark_mat,
            &metal_mat,
            end,
            base_y,
            accent,
            intensity,
            render_layers,
        );
    }

    // 5) Crimson Sakura — Foreground Right Vertical Tesla Column
    spawn_vertical_column_rig(
        commands,
        parent,
        meshes,
        std_mats,
        &dark_mat,
        &metal_mat,
        -3.55,
        3.65,
        0.48,
        2.82,
        0.0,
        0xff3b78,
        intensity,
        render_layers,
    );
}

/// Spawns a resolved Dojo scene into a dedicated Bevy entity subtree tagged with `render_layers`.
#[allow(clippy::too_many_arguments)]
pub fn spawn_resolved_scene(
    commands: &mut Commands,
    asset_server: &AssetServer,
    model_cache: &mut ModelAssetCache,
    meshes: &mut Assets<Mesh>,
    images: &mut Assets<Image>,
    std_mats: &mut Assets<StandardMaterial>,
    lfp_mats: &mut Assets<LfpStyleMaterial>,
    sky_mats: &mut Assets<ProceduralSkyMaterial>,
    lfp_global: &mut LfpStyleGlobalSettings,
    ambient: &mut GlobalAmbientLight,
    domain_id: &str,
    resolved: &[ResolvedEntityDoc],
    world_settings: &WorldSettingsDoc,
    render_layers: RenderLayers,
    edit_vfx_gizmos: Option<&VfxGizmoAssets>,
    defer_models_for: Option<&str>,
) -> SpawnedSceneSummary {
    // 0. Pre-scan scene hemisphere light & world sky preset so every LfpStyleMaterial receives
    //    the exact hemisphere sky/ground colors & sky IBL intensity from frame 0.
    let mut env = LfpEnvironmentLighting::default();
    env.apply_sky_preset(
        world_settings.sky_preset,
        world_settings.environment_intensity,
    );
    let mut has_hemisphere = false;

    for rdoc in resolved {
        if !rdoc.entity.enabled {
            continue;
        }
        for comp in &rdoc.entity.components {
            if !comp.enabled || comp.kind != "light" {
                continue;
            }
            if comp.prop_str("lightType") == Some("hemisphere") {
                has_hemisphere = true;
                let sky_rgb = parse_hex_color_srgb(
                    comp.prop_str("color").unwrap_or("#c9e0ff"),
                    [0.788, 0.878, 1.0],
                );
                let ground_rgb = parse_hex_color_srgb(
                    comp.prop_str("groundColor").unwrap_or("#5f6876"),
                    [0.373, 0.408, 0.463],
                );
                let sky_lin = Color::srgb(sky_rgb[0], sky_rgb[1], sky_rgb[2]).to_linear();
                let gnd_lin = Color::srgb(ground_rgb[0], ground_rgb[1], ground_rgb[2]).to_linear();
                let hemi_intensity = comp.prop_f32("intensity", 0.75).max(0.0);

                env.hemi_sky_linear = Vec3::new(sky_lin.red, sky_lin.green, sky_lin.blue);
                env.hemi_ground_linear = Vec3::new(gnd_lin.red, gnd_lin.green, gnd_lin.blue);
                env.hemi_intensity = hemi_intensity;

                // Keep Bevy AmbientLight calibrated for PBR fallback mode (`lfp.enabled == false`)
                ambient.color = Color::srgb(sky_rgb[0], sky_rgb[1], sky_rgb[2]);
                ambient.brightness = hemi_intensity * 480.0;
                break;
            }
        }
    }

    if !has_hemisphere {
        env.hemi_intensity = 0.65 * world_settings.environment_intensity;
        ambient.color = Color::srgb(0.84, 0.91, 1.0);
        ambient.brightness = 340.0 * world_settings.environment_intensity;
    }

    lfp_global.settings = world_settings.lfp_style.clone();
    lfp_global.env = env;
    lfp_global.dirty = true;
    let lfp_uniform = lfp_global.build_uniform();

    let root_entity = commands
        .spawn((
            Name::new(format!("DojoWorldRoot:{domain_id}")),
            DojoWorldRoot {
                domain_id: domain_id.to_string(),
            },
            Transform::default(),
            Visibility::Visible,
            render_layers.clone(),
        ))
        .id();

    // Procedural atmospheric sky dome
    if world_settings.sky_preset != SkyPreset::Studio {
        let sky_mesh = meshes.add(Sphere::new(220.0).mesh().uv(32, 20));
        let sky_mat = sky_mats.add(ProceduralSkyMaterial {
            uniform: sky_uniform_for_preset(world_settings.sky_preset),
        });
        let sky_entity = commands
            .spawn((
                Name::new("DojoSkyDome"),
                Mesh3d(sky_mesh),
                MeshMaterial3d(sky_mat),
                NotShadowCaster,
                NotShadowReceiver,
                Transform::default(),
                render_layers.clone(),
            ))
            .id();
        commands.entity(root_entity).add_child(sky_entity);
    }

    let mobilities = resolve_entity_mobilities(resolved);
    let mut entity_map = HashMap::with_capacity(resolved.len());
    let mut deferred_models = Vec::new();

    // Per-scene deduplication caches for static primitive meshes and materials,
    // cutting GPU buffer/bind-group allocations and enabling Bevy batching/instancing.
    #[derive(Hash, PartialEq, Eq)]
    enum StaticPrimitiveMeshKey {
        Plane([u32; 2]),
        Cylinder([u32; 2]),
        Capsule([u32; 2]),
        MetricGrid([u32; 4]),
    }

    #[derive(Hash, PartialEq, Eq)]
    struct StaticPrimitiveMatKey {
        is_grid: bool,
        rgb: [u8; 3],
        roughness_milli: u16,
        metalness_milli: u16,
        grid_sub: u32,
    }

    let mut static_unit_box_mesh: Option<Handle<Mesh>> = None;
    let mut static_unit_sphere_mesh: Option<Handle<Mesh>> = None;
    let mut static_primitive_meshes: HashMap<StaticPrimitiveMeshKey, Handle<Mesh>> = HashMap::new();
    let mut static_primitive_mats: HashMap<StaticPrimitiveMatKey, Handle<LfpStyleMaterial>> =
        HashMap::new();
    let mut static_grid_textures: HashMap<([u8; 3], u32), Handle<Image>> = HashMap::new();

    // 1. Spawn entity nodes. Create editor icons independently of preview playback.
    for rdoc in resolved {
        let ent_doc = &rdoc.entity;
        let mobility = mobilities
            .get(&ent_doc.id)
            .copied()
            .unwrap_or(EntityMobility::Static);
        let vis = if ent_doc.enabled {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        };
        let e = commands
            .spawn((
                Name::new(ent_doc.name.clone()),
                DojoEntityMarker {
                    entity_id: ent_doc.id.clone(),
                    domain_id: domain_id.to_string(),
                },
                DojoEntityMobility(mobility),
                transform_from_doc(&ent_doc.transform),
                vis,
                render_layers.clone(),
            ))
            .id();
        if let Some(gizmos) = edit_vfx_gizmos {
            if ent_doc
                .components
                .iter()
                .any(|comp| matches!(comp.kind.as_str(), "vfxPlayer" | "lightningVfx"))
            {
                gizmos.spawn(commands, root_entity, e);
            }
        }
        entity_map.insert(ent_doc.id.clone(), e);
    }

    // 2. Wire parent-child hierarchy
    for rdoc in resolved {
        let ent_doc = &rdoc.entity;
        let child = entity_map[&ent_doc.id];
        let parent = ent_doc
            .parent_id
            .as_ref()
            .and_then(|pid| entity_map.get(pid).copied())
            .unwrap_or(root_entity);
        commands.entity(parent).add_child(child);
    }

    // Conversion factors calibrated to Exposure::BLENDER so Three.js light intensities match 1:1
    let dir_lux_per_unit = 1.0 / Exposure::BLENDER.exposure();
    let point_lumens_per_unit = 4.0 * std::f32::consts::PI / Exposure::BLENDER.exposure();

    // 3. Attach visual components (primitiveMesh, modelMesh, light, lightningVfx)
    for rdoc in resolved {
        let ent_doc = &rdoc.entity;
        let entity = entity_map[&ent_doc.id];
        let is_static_entity = mobilities.get(&ent_doc.id).copied() == Some(EntityMobility::Static);

        for comp in &ent_doc.components {
            if !comp.enabled {
                continue;
            }
            match comp.kind.as_str() {
                "primitiveMesh" => {
                    let shape = comp.prop_str("shape").unwrap_or("box");
                    let color_hex = comp.prop_str("color").unwrap_or("#9aa3b0");
                    let rgb = parse_hex_color_srgb(color_hex, [0.6, 0.64, 0.69]);
                    let roughness = comp.prop_f32("roughness", 0.6).clamp(0.05, 1.0);
                    let metallic = comp.prop_f32("metalness", 0.04).clamp(0.0, 1.0);
                    let cast_shadow = comp.prop_bool("castShadow", true);
                    let receive_shadow = comp.prop_bool("receiveShadow", true);

                    let qbits = |v: f32| ((v * 1000.0).round() as i32) as u32;
                    let mut visual_tr = Transform::default();
                    let mesh_handle = if is_static_entity {
                        let size = comp.prop_vec3("size", [1.0, 1.0, 1.0]);
                        let radius = comp.prop_f32("radius", 0.5).max(0.01);
                        let height = comp.prop_f32("height", 1.0).max(0.01);
                        match shape {
                            "box" => {
                                visual_tr.scale = Vec3::new(
                                    size[0].max(0.01),
                                    size[1].max(0.01),
                                    size[2].max(0.01),
                                );
                                static_unit_box_mesh
                                    .get_or_insert_with(|| {
                                        meshes.add(Cuboid::new(1.0, 1.0, 1.0).mesh().build())
                                    })
                                    .clone()
                            }
                            "sphere" => {
                                visual_tr.scale = Vec3::splat(radius);
                                static_unit_sphere_mesh
                                    .get_or_insert_with(|| {
                                        meshes.add(Sphere::new(1.0).mesh().uv(32, 18))
                                    })
                                    .clone()
                            }
                            "plane" => static_primitive_meshes
                                .entry(StaticPrimitiveMeshKey::Plane([
                                    qbits(size[0].max(0.01)),
                                    qbits(size[2].max(0.01)),
                                ]))
                                .or_insert_with(|| meshes.add(build_primitive_mesh(comp)))
                                .clone(),
                            "cylinder" => static_primitive_meshes
                                .entry(StaticPrimitiveMeshKey::Cylinder([
                                    qbits(radius),
                                    qbits(height),
                                ]))
                                .or_insert_with(|| meshes.add(build_primitive_mesh(comp)))
                                .clone(),
                            "capsule" => static_primitive_meshes
                                .entry(StaticPrimitiveMeshKey::Capsule([
                                    qbits(radius),
                                    qbits(height),
                                ]))
                                .or_insert_with(|| meshes.add(build_primitive_mesh(comp)))
                                .clone(),
                            "metricGrid" => {
                                let major_divs = comp.prop_f32("majorDivisions", 12.0).max(1.0);
                                static_primitive_meshes
                                    .entry(StaticPrimitiveMeshKey::MetricGrid([
                                        qbits(size[0].max(0.01)),
                                        qbits(size[1].max(0.01)),
                                        qbits(size[2].max(0.01)),
                                        qbits(major_divs),
                                    ]))
                                    .or_insert_with(|| meshes.add(build_primitive_mesh(comp)))
                                    .clone()
                            }
                            _ => {
                                visual_tr.scale = Vec3::new(
                                    size[0].max(0.01),
                                    size[1].max(0.01),
                                    size[2].max(0.01),
                                );
                                static_unit_box_mesh
                                    .get_or_insert_with(|| {
                                        meshes.add(Cuboid::new(1.0, 1.0, 1.0).mesh().build())
                                    })
                                    .clone()
                            }
                        }
                    } else {
                        meshes.add(build_primitive_mesh(comp))
                    };

                    let is_grid = shape == "metricGrid";
                    let grid_sub = if is_grid {
                        let grid_divs = comp.prop_f32("gridDivisions", 60.0).max(2.0);
                        let major_divs = comp.prop_f32("majorDivisions", 12.0).max(1.0);
                        (grid_divs / major_divs).round().clamp(1.0, 16.0) as u32
                    } else {
                        0
                    };
                    let rgb_u8 = [
                        (rgb[0].clamp(0.0, 1.0) * 255.0).round() as u8,
                        (rgb[1].clamp(0.0, 1.0) * 255.0).round() as u8,
                        (rgb[2].clamp(0.0, 1.0) * 255.0).round() as u8,
                    ];

                    let mat_handle = if is_static_entity {
                        let mat_key = StaticPrimitiveMatKey {
                            is_grid,
                            rgb: rgb_u8,
                            roughness_milli: (roughness * 1000.0).round() as u16,
                            metalness_milli: (metallic * 1000.0).round() as u16,
                            grid_sub,
                        };
                        if let Some(cached) = static_primitive_mats.get(&mat_key) {
                            cached.clone()
                        } else {
                            let base_color_texture = if is_grid {
                                Some(
                                    static_grid_textures
                                        .entry((rgb_u8, grid_sub))
                                        .or_insert_with(|| {
                                            images.add(create_metric_grid_texture(
                                                color_hex, 512, grid_sub,
                                            ))
                                        })
                                        .clone(),
                                )
                            } else {
                                None
                            };
                            let base_color = if is_grid {
                                Color::WHITE
                            } else {
                                Color::srgb(rgb[0], rgb[1], rgb[2])
                            };
                            let created = lfp_mats.add(ExtendedMaterial {
                                base: StandardMaterial {
                                    base_color,
                                    base_color_texture,
                                    perceptual_roughness: roughness,
                                    metallic,
                                    ..default()
                                },
                                extension: LfpStyleExtension {
                                    uniform: lfp_uniform,
                                    ..default()
                                },
                            });
                            static_primitive_mats.insert(mat_key, created.clone());
                            created
                        }
                    } else {
                        let base_color_texture = if is_grid {
                            Some(images.add(create_metric_grid_texture(color_hex, 512, grid_sub)))
                        } else {
                            None
                        };
                        let base_color = if is_grid {
                            Color::WHITE
                        } else {
                            Color::srgb(rgb[0], rgb[1], rgb[2])
                        };
                        lfp_mats.add(ExtendedMaterial {
                            base: StandardMaterial {
                                base_color,
                                base_color_texture,
                                perceptual_roughness: roughness,
                                metallic,
                                ..default()
                            },
                            extension: LfpStyleExtension {
                                uniform: lfp_uniform,
                                ..default()
                            },
                        })
                    };

                    let mut visual_cmd = commands.spawn((
                        Mesh3d(mesh_handle),
                        MeshMaterial3d(mat_handle),
                        visual_tr,
                        render_layers.clone(),
                    ));
                    if !cast_shadow {
                        visual_cmd.insert(NotShadowCaster);
                    }
                    if !receive_shadow {
                        visual_cmd.insert(NotShadowReceiver);
                    }
                    let visual = visual_cmd.id();
                    commands.entity(entity).add_child(visual);
                }
                "modelMesh" => {
                    // Support all schema aliases: ComponentRegistry uses `asset`; also accept `modelPath`, `path`, `model`.
                    let model_path = comp
                        .prop_str("asset")
                        .or_else(|| comp.prop_str("modelPath"))
                        .or_else(|| comp.prop_str("path"))
                        .or_else(|| comp.prop_str("model"));
                    if let Some(raw_path) = model_path {
                        let clean = raw_path
                            .trim()
                            .trim_start_matches("./")
                            .trim_start_matches('/');
                        if !clean.is_empty() {
                            let cast_shadow = comp.prop_bool("castShadow", true);
                            let receive_shadow = comp.prop_bool("receiveShadow", true);
                            let visible = comp.prop_bool("visible", true);
                            let offset = comp.prop_vec3("offset", [0.0, 0.0, 0.0]);
                            let rot_deg = comp.prop_vec3("rotation", [0.0, 0.0, 0.0]);
                            let scale =
                                if comp.props.get("scale").and_then(|v| v.as_f64()).is_some() {
                                    let s = comp.prop_f32("scale", 1.0);
                                    [s, s, s]
                                } else {
                                    comp.prop_vec3("scale", [1.0, 1.0, 1.0])
                                };
                            let local_tr = Transform {
                                translation: Vec3::from_array(offset),
                                rotation: Quat::from_euler(
                                    EulerRot::XYZ,
                                    rot_deg[0].to_radians(),
                                    rot_deg[1].to_radians(),
                                    rot_deg[2].to_radians(),
                                ),
                                scale: Vec3::from_array(scale),
                            };

                            let scene_uri = format!("{clean}#Scene0");
                            info!(
                                "Dojo SceneSpawner [{domain_id}]: loading modelMesh '{}' on entity '{}'",
                                scene_uri, ent_doc.id
                            );
                            let scene_handle = model_cache.load_scene(asset_server, clean);
                            let deferred = visible && defer_models_for == Some(ent_doc.id.as_str());
                            let model_child = commands
                                .spawn((
                                    Name::new(format!("ModelMesh:{}", ent_doc.id)),
                                    WorldAssetRoot(scene_handle),
                                    crate::mesh_overlay::ComponentMaterials::from_component(comp),
                                    ModelMeshMeta {
                                        asset_path: clean.to_string(),
                                        cast_shadow,
                                        receive_shadow,
                                    },
                                    local_tr,
                                    if visible && !deferred {
                                        Visibility::Inherited
                                    } else {
                                        Visibility::Hidden
                                    },
                                    render_layers.clone(),
                                ))
                                .id();
                            commands.entity(entity).add_child(model_child);
                            if deferred {
                                deferred_models.push(model_child);
                            }
                        }
                    }
                }
                "light" => {
                    let light_type = comp.prop_str("lightType").unwrap_or("directional");
                    let color_hex = comp.prop_str("color").unwrap_or("#ffffff");
                    let rgb = parse_hex_color_srgb(color_hex, [1.0, 1.0, 1.0]);
                    let color = Color::srgb(rgb[0], rgb[1], rgb[2]);
                    let intensity = comp.prop_f32("intensity", 1.0).max(0.0);
                    let cast_shadow = comp.prop_bool("castShadow", false);

                    match light_type {
                        "directional" => {
                            let shadow_range = comp.prop_f32("shadowRange", 26.0).max(4.0);
                            // Match Three.js DirectionalLight: shines from entity position toward world origin (0,0,0)
                            let ent_tr = transform_from_doc(&ent_doc.transform);
                            let child_tr = if ent_tr.translation.length_squared() > 1e-4 {
                                let world_look = Transform::from_translation(ent_tr.translation)
                                    .looking_at(Vec3::ZERO, Vec3::Y)
                                    .rotation;
                                Transform::from_rotation(ent_tr.rotation.inverse() * world_look)
                            } else {
                                Transform::default()
                            };

                            let light_child = commands
                                .spawn((
                                    DirectionalLight {
                                        color,
                                        illuminance: intensity * dir_lux_per_unit,
                                        shadow_maps_enabled: cast_shadow,
                                        shadow_depth_bias: 0.015,
                                        shadow_normal_bias: 0.6,
                                        ..default()
                                    },
                                    CascadeShadowConfigBuilder {
                                        num_cascades: crate::DOJO_SHADOW_CASCADES,
                                        first_cascade_far_bound: 14.0,
                                        maximum_distance: if cfg!(target_os = "android") {
                                            shadow_range.min(28.0)
                                        } else {
                                            shadow_range * 2.5
                                        },
                                        ..default()
                                    }
                                    .build(),
                                    child_tr,
                                    render_layers.clone(),
                                ))
                                .id();
                            commands.entity(entity).add_child(light_child);
                        }
                        "hemisphere" => {
                            // Handled in pre-scan above & propagated into LfpStyleUniform
                        }
                        "point" => {
                            let range = comp.prop_f32("distance", 16.0).max(1.0);
                            let light_child = commands
                                .spawn((
                                    PointLight {
                                        color,
                                        intensity: intensity * point_lumens_per_unit,
                                        range,
                                        shadow_maps_enabled: cast_shadow,
                                        ..default()
                                    },
                                    Transform::default(),
                                    render_layers.clone(),
                                ))
                                .id();
                            commands.entity(entity).add_child(light_child);
                        }
                        "spot" => {
                            let range = comp.prop_f32("distance", 20.0).max(1.0);
                            let outer = comp
                                .prop_f32("angleDeg", comp.prop_f32("angle", 35.0))
                                .to_radians();
                            let light_child = commands
                                .spawn((
                                    SpotLight {
                                        color,
                                        intensity: intensity * point_lumens_per_unit,
                                        range,
                                        outer_angle: outer,
                                        inner_angle: outer * 0.7,
                                        shadow_maps_enabled: cast_shadow,
                                        ..default()
                                    },
                                    Transform::default(),
                                    render_layers.clone(),
                                ))
                                .id();
                            commands.entity(entity).add_child(light_child);
                        }
                        _ => {}
                    }
                }
                "lightningVfx" => {
                    let enabled = comp.prop_bool("enabled", true);
                    let intensity = comp.prop_f32("intensity", 1.0).max(0.0);
                    let preset = comp.prop_str("preset").unwrap_or("dojo_showcase");
                    if enabled && preset == "dojo_showcase" {
                        spawn_lightning_showcase_pylons(
                            commands,
                            entity,
                            meshes,
                            std_mats,
                            lfp_mats,
                            lfp_uniform,
                            intensity,
                            &render_layers,
                        );
                    }
                }
                "windZone" => {
                    let strength = comp.prop_f32("strength", 6.0).max(0.0);
                    let turbulence = comp.prop_f32("turbulence", 3.0).max(0.0);
                    let turbulence_frequency =
                        comp.prop_f32("turbulenceFrequency", 1.6).clamp(0.1, 10.0);
                    commands.entity(entity).insert(WindZoneComponent {
                        strength,
                        turbulence,
                        turbulence_frequency,
                    });
                    if edit_vfx_gizmos.is_some() {
                        spawn_wind_zone_arrow_gizmo(
                            commands,
                            entity,
                            meshes,
                            std_mats,
                            strength,
                            turbulence,
                            &render_layers,
                        );
                    }
                }
                "boneAttach" => {
                    let bone_name = comp
                        .prop_str("boneName")
                        .unwrap_or("weapon_r")
                        .trim()
                        .to_string();
                    if !bone_name.is_empty() {
                        let offset = Vec3::from_array(comp.prop_vec3("offset", [0.0, 0.0, 0.0]));
                        let rot_deg = comp.prop_vec3("rotationDeg", [0.0, 0.0, 0.0]);
                        let rotation = Quat::from_euler(
                            EulerRot::XYZ,
                            rot_deg[0].to_radians(),
                            rot_deg[1].to_radians(),
                            rot_deg[2].to_radians(),
                        );
                        commands.entity(entity).insert(BoneAttachComponent {
                            bone_name,
                            offset,
                            rotation,
                            cached_bone_entity: None,
                        });
                    }
                }
                _ => {}
            }
        }
    }

    SpawnedSceneSummary {
        root_entity,
        entity_map,
        deferred_models,
    }
}

/// Spawns an editor-only unlit 3D arrow gizmo pointing along local `+Z` to visualize wind direction,
/// base strength (arrow length), and turbulence amplitude (side wind-streamline spread).
fn spawn_wind_zone_arrow_gizmo(
    commands: &mut Commands,
    parent: Entity,
    meshes: &mut Assets<Mesh>,
    std_mats: &mut Assets<StandardMaterial>,
    strength: f32,
    turbulence: f32,
    render_layers: &RenderLayers,
) {
    let align_z = Quat::from_rotation_x(std::f32::consts::FRAC_PI_2);
    let len_scale = (0.75 + (strength / 12.0).min(1.5)).clamp(0.75, 2.25);
    let shaft_len = 0.76 * len_scale;
    let cone_len = 0.34;
    let tail_z = -0.30;

    let arrow_mat = std_mats.add(StandardMaterial {
        base_color: Color::srgb(0.22, 0.78, 1.0),
        unlit: true,
        ..default()
    });
    let streak_mat = std_mats.add(StandardMaterial {
        base_color: Color::srgb(0.58, 0.91, 1.0),
        unlit: true,
        ..default()
    });

    let shaft_mesh = meshes.add(Cylinder::new(0.042, shaft_len).mesh().resolution(12));
    let cone_mesh = meshes.add(Cone::new(0.135, cone_len).mesh().resolution(16));
    let hub_mesh = meshes.add(Sphere::new(0.068).mesh().ico(2).unwrap());

    let shaft = commands
        .spawn((
            Name::new("WindGizmo:Shaft"),
            Mesh3d(shaft_mesh),
            MeshMaterial3d(arrow_mat.clone()),
            KeepStandardMaterial,
            NotShadowCaster,
            NotShadowReceiver,
            Transform::from_translation(Vec3::new(0.0, 0.0, tail_z + shaft_len * 0.5))
                .with_rotation(align_z),
            render_layers.clone(),
        ))
        .id();
    let head = commands
        .spawn((
            Name::new("WindGizmo:Head"),
            Mesh3d(cone_mesh),
            MeshMaterial3d(arrow_mat.clone()),
            KeepStandardMaterial,
            NotShadowCaster,
            NotShadowReceiver,
            Transform::from_translation(Vec3::new(
                0.0,
                0.0,
                tail_z + shaft_len + cone_len * 0.5,
            ))
            .with_rotation(align_z),
            render_layers.clone(),
        ))
        .id();
    let hub = commands
        .spawn((
            Name::new("WindGizmo:Hub"),
            Mesh3d(hub_mesh),
            MeshMaterial3d(arrow_mat),
            KeepStandardMaterial,
            NotShadowCaster,
            NotShadowReceiver,
            Transform::default(),
            render_layers.clone(),
        ))
        .id();
    commands.entity(parent).add_children(&[shaft, head, hub]);

    // Sleek flanking wind-streamline bars whose lateral spread reflects turbulence amplitude.
    let spread = 0.22 + (turbulence / 20.0).min(0.26);
    let streak_len = (shaft_len * 0.62).max(0.32);
    let streak_mesh = meshes.add(Cylinder::new(0.016, streak_len).mesh().resolution(8));
    for (idx, (sx, sy, sz)) in [
        (-spread, 0.06, tail_z + shaft_len * 0.48),
        (spread, -0.06, tail_z + shaft_len * 0.56),
    ]
    .into_iter()
    .enumerate()
    {
        let bar = commands
            .spawn((
                Name::new(format!("WindGizmo:Streak{idx}")),
                Mesh3d(streak_mesh.clone()),
                MeshMaterial3d(streak_mat.clone()),
                KeepStandardMaterial,
                NotShadowCaster,
                NotShadowReceiver,
                Transform::from_translation(Vec3::new(sx, sy, sz)).with_rotation(align_z),
                render_layers.clone(),
            ))
            .id();
        commands.entity(parent).add_child(bar);
    }
}

/// Recursively propagates `RenderLayers` (and optional `ModelMeshMeta` shadow flags) from parent
/// entities down through ALL descendants of asynchronously spawned glTF `SceneRoot` hierarchies
/// in a single frame so skinned meshes immediately render in their exact Edit / PIE / Preview layer.
pub fn propagate_render_layers_to_children(
    mut commands: Commands,
    parents: Query<
        (Entity, &RenderLayers, &Children, Option<&ModelMeshMeta>),
        Or<(Changed<Children>, Changed<RenderLayers>, Added<RenderLayers>)>,
    >,
    all_children: Query<&Children>,
    without_layers: Query<Entity, Without<RenderLayers>>,
    meshes: Query<(), With<Mesh3d>>,
) {
    if parents.is_empty() {
        return;
    }
    let mut stack: Vec<Entity> = Vec::new();
    for (parent_ent, layers, children, model_meta) in &parents {
        let mut tagged_total = 0usize;
        let mut tagged_meshes = 0usize;

        for child in children.iter() {
            if without_layers.contains(child) {
                stack.push(child);
            }
        }

        while let Some(node) = stack.pop() {
            let mut ec = commands.entity(node);
            ec.insert(layers.clone());
            if let Some(meta) = model_meta {
                if !meta.cast_shadow {
                    ec.insert(NotShadowCaster);
                }
                if !meta.receive_shadow {
                    ec.insert(NotShadowReceiver);
                }
            }
            tagged_total += 1;
            if meshes.contains(node) {
                tagged_meshes += 1;
            }
            if let Ok(grand_children) = all_children.get(node) {
                for gc in grand_children.iter() {
                    if without_layers.contains(gc) {
                        stack.push(gc);
                    }
                }
            }
        }

        if tagged_total > 0 {
            if let Some(meta) = model_meta {
                commands.entity(parent_ent).insert(ModelMeshReady);
                info!(
                    "Dojo glTF ready '{}': propagated RenderLayers to {} descendant node(s) ({} mesh(es))",
                    meta.asset_path, tagged_total, tagged_meshes
                );
            }
        }
    }
}

/// Marker attached to `SkinnedMesh` entities once their `ATTRIBUTE_JOINT_WEIGHT` and
/// `ATTRIBUTE_JOINT_INDEX` attributes have been validated & normalized.
#[derive(Component)]
pub struct NormalizedSkinWeights;

/// Normalizes `Mesh::ATTRIBUTE_JOINT_WEIGHT` (`Float32x4`) so every skinned vertex sums to `1.0`
/// and clamps `Mesh::ATTRIBUTE_JOINT_INDEX` (`Uint16x4`) to `[0, joints.len() - 1]`.
///
/// Fixes glTF models exported with >4 bone influences per vertex (such as `SKM_UEFN_Mannequin.glb`,
/// which stores weights 5..12 in `WEIGHTS_1` / `WEIGHTS_2` that Bevy's 4-bone skinning ignores,
/// leaving `sum(WEIGHTS_0) < 1.0` and pulling vertices toward the world origin `(0,0,0)`).
pub fn normalize_skinned_mesh_weights(
    mut commands: Commands,
    mut meshes: ResMut<Assets<Mesh>>,
    mut mesh_events: MessageReader<AssetEvent<Mesh>>,
    mut normalized_mesh_ids: Local<HashSet<AssetId<Mesh>>>,
    query: Query<(Entity, &Mesh3d, &SkinnedMesh), Without<NormalizedSkinWeights>>,
    all_skinned: Query<(&Mesh3d, &SkinnedMesh), With<NormalizedSkinWeights>>,
) {
    let mut normalize_mesh_if_needed =
        |meshes: &mut Assets<Mesh>,
         normalized_mesh_ids: &mut HashSet<AssetId<Mesh>>,
         asset_id: AssetId<Mesh>,
         joint_count: usize|
         -> bool {
            let Some(mesh_ro) = meshes.get(asset_id) else {
                return false;
            };
            let max_joint = joint_count.saturating_sub(1) as u16;
            let weights_need_fix = matches!(
                mesh_ro.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT),
                Some(VertexAttributeValues::Float32x4(weights))
                    if weights.iter().any(|w| {
                        w.iter().any(|c| !c.is_finite() || *c < 0.0)
                            || (w[0] + w[1] + w[2] + w[3] - 1.0).abs() > 1e-4
                    })
            );
            let indices_need_fix = matches!(
                mesh_ro.attribute(Mesh::ATTRIBUTE_JOINT_INDEX),
                Some(VertexAttributeValues::Uint16x4(indices))
                    if indices.iter().any(|idx| idx.iter().any(|&j| j > max_joint))
            );
            if !weights_need_fix && !indices_need_fix {
                normalized_mesh_ids.insert(asset_id);
                return true;
            }
            let Some(mut mesh) = meshes.get_mut(asset_id) else {
                return false;
            };
            let mut normalized_verts = 0usize;
            let mut clamped_joints = 0usize;
            if let Some(VertexAttributeValues::Float32x4(weights)) =
                mesh.attribute_mut(Mesh::ATTRIBUTE_JOINT_WEIGHT)
            {
                for w in weights.iter_mut() {
                    for c in w.iter_mut() {
                        if !c.is_finite() || *c < 0.0 {
                            *c = 0.0;
                        }
                    }
                    let sum = w[0] + w[1] + w[2] + w[3];
                    if sum > 1e-6 {
                        if (sum - 1.0).abs() > 1e-4 {
                            let inv = 1.0 / sum;
                            w[0] *= inv;
                            w[1] *= inv;
                            w[2] *= inv;
                            w[3] *= inv;
                            normalized_verts += 1;
                        }
                    } else {
                        *w = [1.0, 0.0, 0.0, 0.0];
                        normalized_verts += 1;
                    }
                }
            }
            if let Some(VertexAttributeValues::Uint16x4(indices)) =
                mesh.attribute_mut(Mesh::ATTRIBUTE_JOINT_INDEX)
            {
                for idx in indices.iter_mut() {
                    for j in idx.iter_mut() {
                        if *j > max_joint {
                            *j = max_joint;
                            clamped_joints += 1;
                        }
                    }
                }
            }
            normalized_mesh_ids.insert(asset_id);
            if normalized_verts > 0 || clamped_joints > 0 {
                info!(
                    "Dojo SkinFix: normalized {} skinned vertex weight(s) (clamped {} joint index(es), {} joints)",
                    normalized_verts, clamped_joints, joint_count
                );
            }
            true
        };

    let mut modified_mesh_ids: HashSet<AssetId<Mesh>> = HashSet::new();
    for event in mesh_events.read() {
        match event {
            AssetEvent::Modified { id } => {
                if normalized_mesh_ids.remove(id) {
                    modified_mesh_ids.insert(*id);
                }
            }
            AssetEvent::Removed { id } => {
                normalized_mesh_ids.remove(id);
            }
            _ => {}
        }
    }
    if !modified_mesh_ids.is_empty() {
        for (mesh3d, skinned) in &all_skinned {
            let asset_id = mesh3d.0.id();
            if modified_mesh_ids.remove(&asset_id) {
                normalize_mesh_if_needed(
                    &mut meshes,
                    &mut normalized_mesh_ids,
                    asset_id,
                    skinned.joints.len(),
                );
            }
        }
    }
    for (entity, mesh3d, skinned) in &query {
        let asset_id = mesh3d.0.id();
        if normalized_mesh_ids.contains(&asset_id) {
            commands.entity(entity).insert(NormalizedSkinWeights);
            continue;
        }
        if normalize_mesh_if_needed(
            &mut meshes,
            &mut normalized_mesh_ids,
            asset_id,
            skinned.joints.len(),
        ) {
            commands.entity(entity).insert(NormalizedSkinWeights);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::ecs::system::RunSystemOnce;
    use dojo_schema::{ComponentDoc, EntityDoc};
    use std::collections::BTreeMap;

    #[test]
    fn static_primitives_deduplicate_meshes_and_materials_while_tagging_mobility() {
        fn make_box_comp() -> ComponentDoc {
            let mut props = BTreeMap::new();
            props.insert("shape".into(), serde_json::json!("box"));
            props.insert("color".into(), serde_json::json!("#557799"));
            props.insert("edgeLines".into(), serde_json::json!(false));
            ComponentDoc {
                kind: "primitiveMesh".into(),
                id: None,
                enabled: true,
                script: None,
                props,
            }
        }

        let mut app = App::new();
        app.add_plugins((TaskPoolPlugin::default(), bevy::asset::AssetPlugin::default()))
            .init_asset::<Mesh>()
            .init_asset::<Image>()
            .init_asset::<StandardMaterial>()
            .init_asset::<LfpStyleMaterial>()
            .init_asset::<ProceduralSkyMaterial>()
            .init_resource::<ModelAssetCache>()
            .init_resource::<LfpStyleGlobalSettings>()
            .init_resource::<GlobalAmbientLight>();

        let mut box_a = make_box_comp();
        box_a
            .props
            .insert("size".into(), serde_json::json!([2.0, 1.0, 2.0]));
        let mut box_b = make_box_comp();
        box_b
            .props
            .insert("size".into(), serde_json::json!([4.0, 2.0, 1.0]));
        let mut box_c = make_box_comp();
        box_c
            .props
            .insert("size".into(), serde_json::json!([2.0, 1.0, 2.0]));

        let resolved = vec![
            ResolvedEntityDoc {
                entity: EntityDoc {
                    id: "static_a".into(),
                    name: "StaticA".into(),
                    parent_id: None,
                    enabled: true,
                    mobility: Some(EntityMobility::Static),
                    tags: vec![],
                    transform: Default::default(),
                    prefab: None,
                    overrides: None,
                    components: vec![box_a],
                },
                source_prefab_path: None,
                prefab_instance_root_id: None,
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            },
            ResolvedEntityDoc {
                entity: EntityDoc {
                    id: "static_b".into(),
                    name: "StaticB".into(),
                    parent_id: None,
                    enabled: true,
                    mobility: Some(EntityMobility::Static),
                    tags: vec![],
                    transform: Default::default(),
                    prefab: None,
                    overrides: None,
                    components: vec![box_b],
                },
                source_prefab_path: None,
                prefab_instance_root_id: None,
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            },
            ResolvedEntityDoc {
                entity: EntityDoc {
                    id: "movable_c".into(),
                    name: "MovableC".into(),
                    parent_id: None,
                    enabled: true,
                    mobility: Some(EntityMobility::Movable),
                    tags: vec![],
                    transform: Default::default(),
                    prefab: None,
                    overrides: None,
                    components: vec![box_c],
                },
                source_prefab_path: None,
                prefab_instance_root_id: None,
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            },
        ];

        let summary = app
            .world_mut()
            .run_system_once(
                move |mut commands: Commands,
                      asset_server: Res<AssetServer>,
                      mut model_cache: ResMut<ModelAssetCache>,
                      mut meshes: ResMut<Assets<Mesh>>,
                      mut images: ResMut<Assets<Image>>,
                      mut std_mats: ResMut<Assets<StandardMaterial>>,
                      mut lfp_mats: ResMut<Assets<LfpStyleMaterial>>,
                      mut sky_mats: ResMut<Assets<ProceduralSkyMaterial>>,
                      mut lfp_global: ResMut<LfpStyleGlobalSettings>,
                      mut ambient: ResMut<GlobalAmbientLight>| {
                    spawn_resolved_scene(
                        &mut commands,
                        &asset_server,
                        &mut model_cache,
                        &mut meshes,
                        &mut images,
                        &mut std_mats,
                        &mut lfp_mats,
                        &mut sky_mats,
                        &mut lfp_global,
                        &mut ambient,
                        "test:static_cache",
                        &resolved,
                        &WorldSettingsDoc::default(),
                        RenderLayers::layer(0),
                        None,
                        None,
                    )
                },
            )
            .unwrap();

        let world = app.world();
        let ent_a = summary.entity_map["static_a"];
        let ent_b = summary.entity_map["static_b"];
        let ent_c = summary.entity_map["movable_c"];
        assert_eq!(
            world.get::<DojoEntityMobility>(ent_a),
            Some(&DojoEntityMobility(EntityMobility::Static))
        );
        assert_eq!(
            world.get::<DojoEntityMobility>(ent_b),
            Some(&DojoEntityMobility(EntityMobility::Static))
        );
        assert_eq!(
            world.get::<DojoEntityMobility>(ent_c),
            Some(&DojoEntityMobility(EntityMobility::Movable))
        );

        let visual_of = |ent: Entity| {
            let children = world.get::<Children>(ent).unwrap();
            for c in children.iter() {
                if let (Some(mesh), Some(mat), Some(tr)) = (
                    world.get::<Mesh3d>(c),
                    world.get::<MeshMaterial3d<LfpStyleMaterial>>(c),
                    world.get::<Transform>(c),
                ) {
                    return (mesh.0.id(), mat.0.id(), *tr);
                }
            }
            panic!("missing visual mesh child on {ent:?}");
        };

        let (mesh_a, mat_a, tr_a) = visual_of(ent_a);
        let (mesh_b, mat_b, tr_b) = visual_of(ent_b);
        let (_, mat_c, tr_c) = visual_of(ent_c);
        assert_eq!(mesh_a, mesh_b, "static boxes must share unit mesh handle");
        assert_eq!(mat_a, mat_b, "static boxes must share LfpStyleMaterial handle");
        assert_ne!(mat_a, mat_c, "movable box must not share static material handle");
        assert_eq!(tr_a.scale, Vec3::new(2.0, 1.0, 2.0));
        assert_eq!(tr_b.scale, Vec3::new(4.0, 2.0, 1.0));
        assert_eq!(tr_c.scale, Vec3::ONE);
    }

    #[test]
    fn normalize_skinned_mesh_weights_handles_reload_without_write_churn() {
        use bevy::asset::RenderAssetUsages;
        use bevy::mesh::skinning::SkinnedMeshInverseBindposes;
        use bevy::mesh::PrimitiveTopology;

        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Mesh>()
            .init_asset::<SkinnedMeshInverseBindposes>()
            .add_systems(Update, normalize_skinned_mesh_weights);

        let make_unnormalized_mesh = || {
            let mut m = Mesh::new(PrimitiveTopology::TriangleList, RenderAssetUsages::default());
            m.insert_attribute(
                Mesh::ATTRIBUTE_POSITION,
                vec![[0.0, 1.0, 0.0], [1.0, 1.0, 0.0], [0.0, 2.0, 0.0]],
            );
            m.insert_attribute(
                Mesh::ATTRIBUTE_JOINT_WEIGHT,
                vec![[0.25, 0.25, 0.0, 0.0]; 3],
            );
            m.insert_attribute(
                Mesh::ATTRIBUTE_JOINT_INDEX,
                VertexAttributeValues::Uint16x4(vec![[0u16, 5u16, 0u16, 0u16]; 3]),
            );
            m
        };

        let mesh_handle = app
            .world_mut()
            .resource_mut::<Assets<Mesh>>()
            .add(make_unnormalized_mesh());
        let inv_bind = app
            .world_mut()
            .resource_mut::<Assets<SkinnedMeshInverseBindposes>>()
            .add(SkinnedMeshInverseBindposes::from(vec![Mat4::IDENTITY; 2]));
        let j0 = app.world_mut().spawn_empty().id();
        let j1 = app.world_mut().spawn_empty().id();
        app.world_mut().spawn((
            Mesh3d(mesh_handle.clone()),
            SkinnedMesh {
                inverse_bindposes: inv_bind,
                joints: vec![j0, j1],
            },
        ));

        app.update();
        let check_normalized = |app: &App| {
            let mesh = app.world().resource::<Assets<Mesh>>().get(&mesh_handle).unwrap();
            let Some(VertexAttributeValues::Float32x4(weights)) =
                mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT)
            else {
                panic!("missing weights");
            };
            for w in weights {
                let sum = w[0] + w[1] + w[2] + w[3];
                assert!((sum - 1.0).abs() < 1e-4, "expected unit sum, got {sum}");
            }
            let Some(VertexAttributeValues::Uint16x4(indices)) =
                mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX)
            else {
                panic!("missing indices");
            };
            for idx in indices {
                for &j in idx {
                    assert!(j <= 1, "expected clamped joint <= 1, got {j}");
                }
            }
        };
        check_normalized(&app);

        // Drain the single self-emitted Modified event from initial normalization;
        // subsequent idle frames must emit zero additional Modified events.
        app.update();
        let mut cursor = {
            let events = app.world().resource::<Messages<AssetEvent<Mesh>>>();
            let mut c = events.get_cursor();
            let _ = c.read(events).count();
            c
        };
        let mut mod_events = 0usize;
        for _ in 0..4 {
            app.update();
            let events = app.world().resource::<Messages<AssetEvent<Mesh>>>();
            for ev in cursor.read(events) {
                if matches!(ev, AssetEvent::Modified { .. }) {
                    mod_events += 1;
                }
            }
        }
        assert_eq!(mod_events, 0, "idle frames must not keep mutating mesh asset");

        // Simulate a `.glb` reload overwriting the mesh with unnormalized weights.
        {
            let mut meshes = app.world_mut().resource_mut::<Assets<Mesh>>();
            *meshes.get_mut(&mesh_handle).unwrap() = make_unnormalized_mesh();
        }
        app.update();
        app.update();
        check_normalized(&app);
    }
}
