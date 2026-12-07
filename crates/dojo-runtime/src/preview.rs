use crate::{
    vfx_bridge::{fallback_procedural_vfx_doc, norm_vfx_path, SceneVfxPlayerEntry},
    LAYER_PREVIEW_OVERLAY, LAYER_PREVIEW_WORLD,
};
use bevy::{pbr::ExtendedMaterial, prelude::*, render::view::RenderLayers};
use dojo_anim::MotionMatchingAssetCache;
use dojo_render::{
    create_metric_grid_texture, lfp_style::LfpStyleUniform, spawn_dojo_camera,
    srgb_to_aces_pre_exposed_color, DebugDrawBuffer, DojoOrbitCamera, LfpStyleExtension,
    LfpStyleGlobalSettings, LfpStyleMaterial,
};
use dojo_schema::{parse_hex_color_srgb, PreviewActorTransformDoc};
use dojo_vfx_sim::VfxDocument;
use std::collections::HashMap;

pub const MULTI_PREVIEW_POOL_CAPACITY: usize = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewAssetMode {
    Model,
    Animation,
    Vfx,
    MotionDb,
    Chooser,
    AnimBlueprint,
    PoseSchema,
    Generic,
}

impl PreviewAssetMode {
    pub fn classify(asset_kind: &str, asset_path: &str) -> Self {
        let lower_path = asset_path.to_ascii_lowercase();
        let lower_kind = asset_kind.to_ascii_lowercase();
        if lower_path.ends_with(".glb") || lower_path.ends_with(".gltf") || lower_kind == "model" {
            Self::Model
        } else if lower_path.ends_with(".dvfx.json") || lower_kind == "vfx" {
            Self::Vfx
        } else if lower_path.ends_with(".danim") || lower_kind == "animation" {
            Self::Animation
        } else if lower_path.ends_with(".dmm.json") || lower_kind == "motion_db" {
            Self::MotionDb
        } else if lower_path.ends_with(".dchooser.json") || lower_kind == "chooser" {
            Self::Chooser
        } else if lower_path.ends_with(".dabp.json") || lower_kind == "anim_blueprint" {
            Self::AnimBlueprint
        } else if lower_path.ends_with(".dschema.json") || lower_kind == "pose_schema" {
            Self::PoseSchema
        } else {
            Self::Generic
        }
    }
}

#[derive(Debug, Clone)]
pub struct PreviewActorSlot {
    pub entity: Entity,
    pub asset_path: String,
    pub time_sec: f32,
    pub in_use: bool,
}

#[derive(Debug, Clone)]
pub struct MultiPreviewActorSlot {
    pub entity: Entity,
    pub material: Handle<LfpStyleMaterial>,
}

pub struct PreviewSessionState {
    pub owner_id: String,
    pub asset_kind: String,
    pub asset_path: String,
    pub mode: PreviewAssetMode,
    pub time_sec: f32,
    pub duration_sec: f32,
    pub slot_index: usize,
    pub vfx_player: Option<SceneVfxPlayerEntry>,
    pub multi_actors: Vec<PreviewActorTransformDoc>,
}

/// Isolated Asset Preview World (Layer 2 + Layer 5) with Studio Floor Grid, 3-point lighting,
/// real 3D `VfxUberMaterial` rendering, and a 50-slot pooled multi-actor bank for 0ms Keep-Alive
/// tab switching across Model / Anim / ABP / PSDB / Chooser / Schema / VFX editors.
#[derive(Resource)]
pub struct AssetPreviewWorld {
    pub root_entity: Option<Entity>,
    pub camera_entity: Option<Entity>,
    pub multi_actor_root: Option<Entity>,
    pub sessions: HashMap<String, PreviewSessionState>,
    pub pool: Vec<PreviewActorSlot>,
    pub multi_actor_pool: Vec<MultiPreviewActorSlot>,
    pub active_owner_id: Option<String>,
    pub paused: bool,
    pub time_scale: f32,
    pub pending_despawn_roots: Vec<Entity>,
}

impl Default for AssetPreviewWorld {
    fn default() -> Self {
        Self {
            root_entity: None,
            camera_entity: None,
            multi_actor_root: None,
            sessions: HashMap::new(),
            pool: Vec::with_capacity(MULTI_PREVIEW_POOL_CAPACITY),
            multi_actor_pool: Vec::with_capacity(MULTI_PREVIEW_POOL_CAPACITY),
            active_owner_id: None,
            paused: false,
            time_scale: 1.0,
            pending_despawn_roots: Vec::new(),
        }
    }
}

#[derive(Resource, Default)]
pub struct MotionMatchingCacheRes(pub MotionMatchingAssetCache);

fn spawn_stylized_mannequin(
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    lfp_mats: &mut Assets<LfpStyleMaterial>,
    lfp_uniform: LfpStyleUniform,
    body_color: Color,
    parent: Entity,
) -> Handle<LfpStyleMaterial> {
    let mat_handle = lfp_mats.add(ExtendedMaterial {
        base: StandardMaterial {
            base_color: body_color,
            perceptual_roughness: 0.45,
            metallic: 0.08,
            ..default()
        },
        extension: LfpStyleExtension {
            uniform: lfp_uniform,
        },
    });
    let accent_mat = lfp_mats.add(ExtendedMaterial {
        base: StandardMaterial {
            base_color: Color::srgb(0.24, 0.28, 0.36),
            perceptual_roughness: 0.55,
            metallic: 0.12,
            ..default()
        },
        extension: LfpStyleExtension {
            uniform: lfp_uniform,
        },
    });

    let layer = RenderLayers::layer(LAYER_PREVIEW_WORLD);

    let torso = commands
        .spawn((
            Mesh3d(meshes.add(Capsule3d::new(0.21, 0.48))),
            MeshMaterial3d(mat_handle.clone()),
            Transform::from_xyz(0.0, 1.12, 0.0),
            layer.clone(),
        ))
        .id();
    let head = commands
        .spawn((
            Mesh3d(meshes.add(Sphere::new(0.145))),
            MeshMaterial3d(mat_handle.clone()),
            Transform::from_xyz(0.0, 1.66, 0.0),
            layer.clone(),
        ))
        .id();
    let leg_mesh = meshes.add(Capsule3d::new(0.085, 0.62));
    let leg_l = commands
        .spawn((
            Mesh3d(leg_mesh.clone()),
            MeshMaterial3d(accent_mat.clone()),
            Transform::from_xyz(-0.11, 0.42, 0.0),
            layer.clone(),
        ))
        .id();
    let leg_r = commands
        .spawn((
            Mesh3d(leg_mesh),
            MeshMaterial3d(accent_mat),
            Transform::from_xyz(0.11, 0.42, 0.0),
            layer.clone(),
        ))
        .id();
    let arm_mesh = meshes.add(Capsule3d::new(0.065, 0.44));
    let arm_l = commands
        .spawn((
            Mesh3d(arm_mesh.clone()),
            MeshMaterial3d(mat_handle.clone()),
            Transform::from_xyz(-0.30, 1.12, 0.0),
            layer.clone(),
        ))
        .id();
    let arm_r = commands
        .spawn((
            Mesh3d(arm_mesh),
            MeshMaterial3d(mat_handle.clone()),
            Transform::from_xyz(0.30, 1.12, 0.0),
            layer,
        ))
        .id();

    commands
        .entity(parent)
        .add_children(&[torso, head, leg_l, leg_r, arm_l, arm_r]);
    mat_handle
}

fn lookup_vfx_doc(
    vfx_docs: &HashMap<String, VfxDocument>,
    asset_path: &str,
    owner_id: &str,
) -> Option<VfxDocument> {
    let norm_asset = norm_vfx_path(asset_path);
    if let Some(d) = vfx_docs.get(&norm_asset) {
        return Some(d.clone());
    }
    let norm_owner = norm_vfx_path(owner_id);
    if let Some(d) = vfx_docs.get(&norm_owner) {
        return Some(d.clone());
    }
    None
}

impl AssetPreviewWorld {
    #[allow(clippy::too_many_arguments)]
    pub fn ensure_initialized(
        &mut self,
        commands: &mut Commands,
        meshes: &mut Assets<Mesh>,
        images: &mut Assets<Image>,
        lfp_mats: &mut Assets<LfpStyleMaterial>,
        lfp_global: &LfpStyleGlobalSettings,
        accept_native_input: bool,
        initially_active: bool,
    ) {
        if self.root_entity.is_some() {
            return;
        }
        let cam_layers = RenderLayers::from_layers(&[LAYER_PREVIEW_WORLD, LAYER_PREVIEW_OVERLAY]);
        let preview_layer = RenderLayers::layer(LAYER_PREVIEW_WORLD);
        let lfp_uniform = lfp_global.build_uniform();

        let root = commands
            .spawn((
                Name::new("DojoAssetPreviewWorldRoot"),
                Transform::default(),
                Visibility::Visible,
                preview_layer.clone(),
            ))
            .id();

        // 1. Studio Floor Grid (24m x 24m dark studio metric grid on LAYER_PREVIEW_WORLD)
        // Balanced against DOJO_ACES_PRE_EXPOSURE (1.80) so dark studio floor stays crisp & grounded
        let grid_tex = images.add(create_metric_grid_texture("#1e2432", 256, 6));
        let floor_mesh = meshes.add(Plane3d::default().mesh().size(24.0, 24.0));
        let floor_mat = lfp_mats.add(ExtendedMaterial {
            base: StandardMaterial {
                base_color: Color::WHITE,
                base_color_texture: Some(grid_tex),
                perceptual_roughness: 0.82,
                metallic: 0.04,
                ..default()
            },
            extension: LfpStyleExtension {
                uniform: lfp_uniform,
            },
        });
        let floor_ent = commands
            .spawn((
                Name::new("PreviewStudioFloorGrid"),
                Mesh3d(floor_mesh),
                MeshMaterial3d(floor_mat),
                Transform::from_xyz(0.0, -0.002, 0.0),
                preview_layer.clone(),
            ))
            .id();

        // 2. 3-Point Studio Lighting (Key + Fill + Rim) strictly on LAYER_PREVIEW_WORLD
        let key_light = commands
            .spawn((
                Name::new("PreviewKeyLight"),
                DirectionalLight {
                    color: Color::srgb(1.0, 0.97, 0.93),
                    illuminance: 1_500.0,
                    shadows_enabled: true,
                    ..default()
                },
                Transform::from_xyz(3.8, 6.4, 4.2).looking_at(Vec3::new(0.0, 0.9, 0.0), Vec3::Y),
                preview_layer.clone(),
            ))
            .id();
        let fill_light = commands
            .spawn((
                Name::new("PreviewFillLight"),
                DirectionalLight {
                    color: Color::srgb(0.75, 0.86, 1.0),
                    illuminance: 500.0,
                    shadows_enabled: false,
                    ..default()
                },
                Transform::from_xyz(-4.5, 3.2, 2.8).looking_at(Vec3::new(0.0, 0.9, 0.0), Vec3::Y),
                preview_layer.clone(),
            ))
            .id();
        let rim_light = commands
            .spawn((
                Name::new("PreviewRimLight"),
                DirectionalLight {
                    color: Color::srgb(0.95, 0.96, 1.0),
                    illuminance: 650.0,
                    shadows_enabled: false,
                    ..default()
                },
                Transform::from_xyz(-1.8, 4.5, -5.0).looking_at(Vec3::new(0.0, 1.0, 0.0), Vec3::Y),
                preview_layer.clone(),
            ))
            .id();

        let multi_root = commands
            .spawn((
                Name::new("PreviewMultiActorBank"),
                Transform::default(),
                Visibility::Visible,
                preview_layer,
            ))
            .id();

        commands.entity(root).add_children(&[
            floor_ent,
            key_light,
            fill_light,
            rim_light,
            multi_root,
        ]);

        let mut orbit = DojoOrbitCamera {
            target: Vec3::new(0.0, 0.9, 0.0),
            yaw: 0.55,
            pitch: 0.32,
            distance: 5.0,
            accept_native_input,
            ..default()
        };
        orbit.min_distance = 0.6;

        // Dark anime studio backdrop (#131620) scaled by DOJO_ACES_PRE_EXPOSURE matching legacy AssetPreviewScene.ts
        let cam = spawn_dojo_camera(
            commands,
            orbit,
            cam_layers,
            srgb_to_aces_pre_exposed_color([0.075, 0.086, 0.125]),
            initially_active,
        );

        self.root_entity = Some(root);
        self.camera_entity = Some(cam);
        self.multi_actor_root = Some(multi_root);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn_or_resume(
        &mut self,
        commands: &mut Commands,
        asset_server: &AssetServer,
        meshes: &mut Assets<Mesh>,
        lfp_mats: &mut Assets<LfpStyleMaterial>,
        lfp_global: &LfpStyleGlobalSettings,
        vfx_docs: &HashMap<String, VfxDocument>,
        owner_id: String,
        asset_kind: String,
        asset_path: String,
    ) {
        if let Some(existing) = self.sessions.get_mut(&owner_id) {
            let active_slot = existing.slot_index;
            // Hot-rebuild VFX session whenever SpawnPreview arrives with a real/updated doc
            if existing.mode == PreviewAssetMode::Vfx {
                existing.asset_path = asset_path.clone();
                if let Some(doc) = lookup_vfx_doc(vfx_docs, &asset_path, &owner_id) {
                    let prev_time = existing.time_sec;
                    let slot_ent = self.pool[active_slot].entity;
                    if let Some(ref mut prev_player) = existing.vfx_player {
                        if let Some(old_root) = prev_player.take_visuals_root() {
                            self.pending_despawn_roots.push(old_root);
                        }
                    }
                    let duration = doc.duration.max(0.1);
                    let mut next_entry = SceneVfxPlayerEntry::new_preview(
                        owner_id.clone(),
                        slot_ent,
                        norm_vfx_path(&asset_path),
                        doc,
                        false,
                        1337,
                    );
                    if prev_time > 0.0 {
                        next_entry.sim.seek(prev_time);
                    }
                    existing.duration_sec = duration;
                    existing.vfx_player = Some(next_entry);
                }
            }
            self.active_owner_id = Some(owner_id);
            for (idx, slot) in self.pool.iter().enumerate() {
                if slot.in_use {
                    commands.entity(slot.entity).insert(if idx == active_slot {
                        Visibility::Visible
                    } else {
                        Visibility::Hidden
                    });
                }
            }
            return;
        }

        let Some(root) = self.root_entity else {
            return;
        };

        // Acquire free pool slot (up to MULTI_PREVIEW_POOL_CAPACITY = 50)
        let slot_index = if let Some(idx) = self.pool.iter().position(|s| !s.in_use) {
            self.pool[idx].in_use = true;
            self.pool[idx].asset_path = asset_path.clone();
            self.pool[idx].time_sec = 0.0;
            commands.entity(self.pool[idx].entity).insert(Visibility::Visible);
            idx
        } else if self.pool.len() < MULTI_PREVIEW_POOL_CAPACITY {
            let slot_ent = commands
                .spawn((
                    Name::new(format!("PreviewSlot_{}", self.pool.len())),
                    Transform::default(),
                    Visibility::Visible,
                    RenderLayers::layer(LAYER_PREVIEW_WORLD),
                ))
                .id();
            commands.entity(root).add_child(slot_ent);
            let idx = self.pool.len();
            self.pool.push(PreviewActorSlot {
                entity: slot_ent,
                asset_path: asset_path.clone(),
                time_sec: 0.0,
                in_use: true,
            });
            idx
        } else {
            return;
        };

        // Hide previously active slots so only the focused preview asset is shown
        for (idx, slot) in self.pool.iter().enumerate() {
            if slot.in_use && idx != slot_index {
                commands.entity(slot.entity).insert(Visibility::Hidden);
            }
        }

        let mode = PreviewAssetMode::classify(&asset_kind, &asset_path);
        let slot_ent = self.pool[slot_index].entity;
        let lfp_uniform = lfp_global.build_uniform();
        let mut vfx_player = None;
        let mut duration_sec = 1.0_f32;

        match mode {
            PreviewAssetMode::Model => {
                let clean = asset_path.trim_start_matches('/');
                let scene_handle: Handle<Scene> = asset_server.load(format!("{clean}#Scene0"));
                let model_ent = commands
                    .spawn((
                        SceneRoot(scene_handle),
                        Transform::default(),
                        RenderLayers::layer(LAYER_PREVIEW_WORLD),
                    ))
                    .id();
                commands.entity(slot_ent).add_child(model_ent);
            }
            PreviewAssetMode::Vfx => {
                let (doc, using_fallback) = match lookup_vfx_doc(vfx_docs, &asset_path, &owner_id) {
                    Some(d) => (d, false),
                    None => (fallback_procedural_vfx_doc(&asset_path), true),
                };
                duration_sec = doc.duration.max(0.1);
                let entry = SceneVfxPlayerEntry::new_preview(
                    owner_id.clone(),
                    slot_ent,
                    norm_vfx_path(&asset_path),
                    doc,
                    using_fallback,
                    1337,
                );
                vfx_player = Some(entry);
            }
            PreviewAssetMode::Animation
            | PreviewAssetMode::MotionDb
            | PreviewAssetMode::Chooser
            | PreviewAssetMode::AnimBlueprint
            | PreviewAssetMode::PoseSchema
            | PreviewAssetMode::Generic => {
                let tint = match mode {
                    PreviewAssetMode::Animation => Color::srgb(0.76, 0.84, 0.96),
                    PreviewAssetMode::MotionDb => Color::srgb(0.58, 0.82, 0.98),
                    PreviewAssetMode::Chooser => Color::srgb(0.72, 0.90, 0.78),
                    PreviewAssetMode::AnimBlueprint => Color::srgb(0.88, 0.78, 0.96),
                    PreviewAssetMode::PoseSchema => Color::srgb(0.96, 0.84, 0.62),
                    _ => Color::srgb(0.80, 0.84, 0.90),
                };
                spawn_stylized_mannequin(
                    commands,
                    meshes,
                    lfp_mats,
                    lfp_uniform,
                    tint,
                    slot_ent,
                );
                duration_sec = 2.0;
            }
        }

        self.sessions.insert(
            owner_id.clone(),
            PreviewSessionState {
                owner_id: owner_id.clone(),
                asset_kind,
                asset_path,
                mode,
                time_sec: 0.0,
                duration_sec,
                slot_index,
                vfx_player,
                multi_actors: Vec::new(),
            },
        );
        self.active_owner_id = Some(owner_id);
    }

    /// Hot-updates any active VFX preview session whose `asset_path` or `owner_id` matches
    /// a newly registered or live-edited `.dvfx.json` document.
    pub fn on_vfx_doc_registered(&mut self, path: &str, doc: &VfxDocument) {
        let key = norm_vfx_path(path);
        for sess in self.sessions.values_mut() {
            if sess.mode != PreviewAssetMode::Vfx {
                continue;
            }
            if norm_vfx_path(&sess.asset_path) != key && norm_vfx_path(&sess.owner_id) != key {
                continue;
            }
            let prev_time = sess.time_sec;
            let slot_ent = self.pool[sess.slot_index].entity;
            if let Some(ref mut prev_player) = sess.vfx_player {
                if let Some(old_root) = prev_player.take_visuals_root() {
                    self.pending_despawn_roots.push(old_root);
                }
            }
            let mut next_entry = SceneVfxPlayerEntry::new_preview(
                sess.owner_id.clone(),
                slot_ent,
                key.clone(),
                doc.clone(),
                false,
                1337,
            );
            if prev_time > 0.0 {
                next_entry.sim.seek(prev_time);
            }
            sess.duration_sec = doc.duration.max(0.1);
            sess.vfx_player = Some(next_entry);
        }
    }

    pub fn release(&mut self, commands: &mut Commands, owner_id: &str) {
        if let Some(mut sess) = self.sessions.remove(owner_id) {
            if let Some(ref mut entry) = sess.vfx_player {
                if let Some(old_root) = entry.take_visuals_root() {
                    self.pending_despawn_roots.push(old_root);
                }
            }
            if let Some(slot) = self.pool.get_mut(sess.slot_index) {
                slot.in_use = false;
                commands.entity(slot.entity).despawn_descendants();
                commands.entity(slot.entity).insert(Visibility::Hidden);
            }
        }
        if self.active_owner_id.as_deref() == Some(owner_id) {
            self.active_owner_id = None;
            for actor in &self.multi_actor_pool {
                commands.entity(actor.entity).insert(Visibility::Hidden);
            }
        }
    }

    /// Advances VFX `seek(time_sec)` or animation scrub time and returns `(time_sec, duration_sec)`.
    pub fn seek(&mut self, owner_id: &str, time_sec: f32) -> Option<(f32, f32)> {
        let sess = self.sessions.get_mut(owner_id)?;
        sess.time_sec = time_sec.max(0.0);
        if let Some(slot) = self.pool.get_mut(sess.slot_index) {
            slot.time_sec = sess.time_sec;
        }
        if let Some(ref mut entry) = sess.vfx_player {
            entry.sim.seek(sess.time_sec);
            sess.duration_sec = entry.sim.doc.duration.max(0.1);
        }
        Some((sess.time_sec, sess.duration_sec))
    }

    /// Updates the pooled multi-actor bank (up to `MULTI_PREVIEW_POOL_CAPACITY = 50` actors)
    /// for `MotionDbEditor` multi-clip trajectory & pose comparison.
    #[allow(clippy::too_many_arguments)]
    pub fn set_preview_actors(
        &mut self,
        commands: &mut Commands,
        meshes: &mut Assets<Mesh>,
        lfp_mats: &mut Assets<LfpStyleMaterial>,
        lfp_global: &LfpStyleGlobalSettings,
        owner_id: &str,
        actors: Vec<PreviewActorTransformDoc>,
    ) {
        let Some(multi_root) = self.multi_actor_root else {
            return;
        };
        let count = actors.len().min(MULTI_PREVIEW_POOL_CAPACITY);
        let lfp_uniform = lfp_global.build_uniform();

        while self.multi_actor_pool.len() < count {
            let idx = self.multi_actor_pool.len();
            let ent = commands
                .spawn((
                    Name::new(format!("PreviewMultiActor_{idx}")),
                    Transform::default(),
                    Visibility::Hidden,
                    RenderLayers::layer(LAYER_PREVIEW_WORLD),
                ))
                .id();
            commands.entity(multi_root).add_child(ent);
            let mat = spawn_stylized_mannequin(
                commands,
                meshes,
                lfp_mats,
                lfp_uniform,
                Color::srgb(0.45, 0.72, 0.98),
                ent,
            );
            self.multi_actor_pool.push(MultiPreviewActorSlot {
                entity: ent,
                material: mat,
            });
        }

        if let Some(sess) = self.sessions.get_mut(owner_id) {
            if let Some(slot) = self.pool.get(sess.slot_index) {
                commands.entity(slot.entity).insert(if count > 0 {
                    Visibility::Hidden
                } else {
                    Visibility::Visible
                });
            }
            sess.multi_actors = actors.into_iter().take(count).collect();

            for (i, actor_slot) in self.multi_actor_pool.iter().enumerate() {
                if i < count {
                    let spec = &sess.multi_actors[i];
                    let rot = Quat::from_euler(
                        EulerRot::XYZ,
                        spec.rotation_deg[0].to_radians(),
                        spec.rotation_deg[1].to_radians(),
                        spec.rotation_deg[2].to_radians(),
                    );
                    let tr = Transform {
                        translation: Vec3::from_array(spec.position),
                        rotation: rot,
                        scale: Vec3::ONE,
                    };
                    commands
                        .entity(actor_slot.entity)
                        .insert((tr, Visibility::Visible));
                    let rgb = parse_hex_color_srgb(&spec.color_hex, [0.35, 0.65, 0.98]);
                    if let Some(mat) = lfp_mats.get_mut(&actor_slot.material) {
                        mat.base.base_color = Color::srgb(rgb[0], rgb[1], rgb[2]);
                    }
                } else {
                    commands
                        .entity(actor_slot.entity)
                        .insert(Visibility::Hidden);
                }
            }
        }
    }

    /// Draws active preview multi-actor ground rings and facing arrows into `DebugDrawBuffer`.
    pub fn draw_active_multi_actors(&self, debug_draw: &mut DebugDrawBuffer) {
        let Some(ref owner) = self.active_owner_id else {
            return;
        };
        let Some(sess) = self.sessions.get(owner) else {
            return;
        };
        for actor in &sess.multi_actors {
            let pos = Vec3::from_array(actor.position);
            let rot = Quat::from_euler(
                EulerRot::XYZ,
                actor.rotation_deg[0].to_radians(),
                actor.rotation_deg[1].to_radians(),
                actor.rotation_deg[2].to_radians(),
            );
            let rgb = parse_hex_color_srgb(&actor.color_hex, [0.35, 0.65, 0.98]);
            let col = Color::srgb(rgb[0], rgb[1], rgb[2]);
            let ring_pos = pos + Vec3::Y * 0.03;
            debug_draw.ring_xz(ring_pos, 0.24, 14, col);
            let fwd = rot * Vec3::Z;
            debug_draw.line(ring_pos, ring_pos + fwd * 0.45, col);
        }
    }
}
