use crate::{
    preview_animation::SkeletalPreview,
    vfx_bridge::{fallback_procedural_vfx_doc, norm_vfx_path, SceneVfxPlayerEntry},
    LAYER_PREVIEW_OVERLAY, LAYER_PREVIEW_WORLD,
};
use bevy::{camera::visibility::RenderLayers, light::CascadeShadowConfigBuilder, pbr::ExtendedMaterial, prelude::*};
use dojo_anim::MotionMatchingAssetCache;
use dojo_render::{
    camera::spawn_dojo_camera_with_projection, create_metric_grid_texture,
    lfp_style::LfpStyleUniform, spawn_dojo_overlay_camera, srgb_to_aces_pre_exposed_color,
    DojoOrbitCamera, LfpStyleExtension, LfpStyleGlobalSettings, LfpStyleMaterial, ModelAssetCache,
    ModelMeshMeta,
};
use dojo_schema::{AnimationPreviewClipDoc, PreviewActorClipDoc};
use dojo_vfx_sim::VfxDocument;
use std::collections::HashMap;

const PREVIEW_SESSION_CAPACITY: usize = 50;
const PREVIEW_FOV: f32 = 42.0_f32.to_radians();
const STUDIO_FLOOR_SIZE: f32 = 24.0;
pub(crate) const PREVIEW_NEAR: f32 = 0.05;
const PREVIEW_FAR: f32 = 100.0;
const PREVIEW_MIN_PITCH: f32 = -0.55;
const PREVIEW_MAX_PITCH: f32 = 1.42;

fn studio_orbit() -> DojoOrbitCamera {
    DojoOrbitCamera {
        target: Vec3::new(0.0, 0.96, 0.0),
        yaw: 0.45,
        pitch: 0.22,
        distance: 3.1,
        // The studio dolly has its own bounds; explicitly framed poses may fall outside them.
        min_distance: f32::MIN_POSITIVE,
        max_distance: f32::MAX,
        accept_native_input: false,
        lock_pitch: false,
    }
}

/// Separate from preview assets so framing can be queued before a model or camera exists.
#[derive(Resource, Default)]
pub(crate) struct PreviewCameraPoses {
    by_owner: HashMap<String, DojoOrbitCamera>,
}

impl PreviewCameraPoses {
    fn get_mut(&mut self, owner: &str) -> &mut DojoOrbitCamera {
        if !self.by_owner.contains_key(owner) {
            self.by_owner.insert(owner.to_owned(), studio_orbit());
        }
        self.by_owner.get_mut(owner).unwrap()
    }

    pub(crate) fn reset(&mut self, owner: &str, distance: Option<f32>, pitch: Option<f32>) {
        let mut pose = studio_orbit();
        if let Some(distance) = distance.filter(|d| d.is_finite() && *d > 0.0) {
            pose.distance = distance;
        }
        if let Some(pitch) = pitch.filter(|p| p.is_finite()) {
            pose.pitch = pitch.clamp(PREVIEW_MIN_PITCH, PREVIEW_MAX_PITCH);
        }
        *self.get_mut(owner) = pose;
    }

    pub(crate) fn orbit(&mut self, owner: &str, yaw: f32, pitch: f32) {
        let pose = self.get_mut(owner);
        pose.yaw += yaw;
        // An existing fly pose may be outside the orbit range. Don't snap on the first orbit.
        pose.pitch = (pose.pitch + pitch).clamp(
            PREVIEW_MIN_PITCH.min(pose.pitch),
            PREVIEW_MAX_PITCH.max(pose.pitch),
        );
    }

    pub(crate) fn look(&mut self, owner: &str, yaw: f32, pitch: f32) {
        self.get_mut(owner).look(yaw, pitch);
    }

    pub(crate) fn fly(&mut self, owner: &str, direction: Vec3, level_forward: bool, dt: f32) {
        self.get_mut(owner).fly(direction, level_forward, dt);
    }

    pub(crate) fn zoom(&mut self, owner: &str, delta: f32) {
        let pose = self.get_mut(owner);
        let distance = pose.distance;
        pose.distance =
            (distance * (delta * 0.0012).exp()).clamp(distance.min(0.65), distance.max(24.0));
    }

    pub(crate) fn pan(
        &mut self,
        owner: &str,
        x: f32,
        y: f32,
        viewport_height: Option<f32>,
        surface_distance: impl FnOnce(Ray3d, f32) -> Option<f32>,
    ) {
        let pose = self.get_mut(owner);
        match viewport_height {
            Some(height) => {
                pose.pan_pixels_to_surface(Vec2::new(x, y), height, PREVIEW_FOV, |ray| {
                    let floor = studio_floor_hit(ray);
                    surface_distance(ray, floor.unwrap_or(PREVIEW_FAR)).or(floor)
                });
            }
            None => {
                let old_y = pose.target.y;
                pose.pan(x, y);
                pose.target.y = pose.target.y.clamp(0.1_f32.min(old_y), 3.0_f32.max(old_y));
            }
        }
    }

    pub(crate) fn release(&mut self, owner: &str) {
        self.by_owner.remove(owner);
    }

    pub(crate) fn apply(&self, owner: &str, orbit: &mut DojoOrbitCamera) {
        let mut pose = self
            .by_owner
            .get(owner)
            .cloned()
            .unwrap_or_else(studio_orbit);
        pose.accept_native_input = orbit.accept_native_input;
        *orbit = pose;
    }
}

fn studio_floor_hit(ray: Ray3d) -> Option<f32> {
    let y = ray.direction.y;
    if y >= -1e-6 {
        return None;
    }
    // Use the logical stage (y = 0), not the grid plane slightly below it.
    let distance = -ray.origin.y / y;
    let point = ray.get_point(distance);
    ((PREVIEW_NEAR..=PREVIEW_FAR).contains(&distance)
        && point.x.abs().max(point.z.abs()) <= STUDIO_FLOOR_SIZE * 0.5)
        .then_some(distance)
}

#[cfg(test)]
mod camera_tests {
    use super::*;

    #[test]
    fn studio_orbit_and_zoom_match_legacy_controls() {
        let mut poses = PreviewCameraPoses::default();
        poses.orbit("model", -0.065, 50.0);
        poses.zoom("model", 120.0);
        let camera = &poses.by_owner["model"];
        assert!((camera.yaw - 0.385).abs() < 1e-6);
        assert_eq!(camera.pitch, PREVIEW_MAX_PITCH);
        assert!((camera.distance - 3.1 * 0.144_f32.exp()).abs() < 1e-6);
        poses.zoom("model", 1e4);
        assert_eq!(poses.by_owner["model"].distance, 24.0);
        poses.zoom("model", -1e4);
        assert_eq!(poses.by_owner["model"].distance, 0.65);
        poses.orbit("model", 0.0, -50.0);
        assert_eq!(poses.by_owner["model"].pitch, PREVIEW_MIN_PITCH);
    }

    #[test]
    fn preview_fly_looks_in_place_and_moves_in_the_new_view_direction() {
        let mut poses = PreviewCameraPoses::default();
        let initial = studio_orbit().compute_transform();
        poses.look("model", -0.4, -1.0);
        let view = poses.by_owner["model"].compute_transform();
        assert!(view.translation.abs_diff_eq(initial.translation, 1e-5));
        assert!(!view
            .forward()
            .as_vec3()
            .abs_diff_eq(initial.forward().as_vec3(), 1e-5));
        assert!(view.forward().y > 0.0);
        let mut expected = view.translation;
        for (axis, world_axis) in [
            (Vec3::Z, view.forward().as_vec3()),
            (-Vec3::X, view.left().as_vec3()),
            (-Vec3::Y, Vec3::NEG_Y),
            (Vec3::Y, Vec3::Y),
        ] {
            poses.fly("model", axis, false, 0.1);
            expected += world_axis * 0.8;
            let moved = poses.by_owner["model"].compute_transform();
            assert!(moved.translation.abs_diff_eq(expected, 1e-5));
            assert!(moved
                .forward()
                .as_vec3()
                .abs_diff_eq(view.forward().as_vec3(), 1e-5));
        }
        let mut other = studio_orbit();
        poses.apply("animation", &mut other);
        assert_eq!(other.compute_transform(), initial);
    }

    #[test]
    fn level_preview_flight_keeps_wasd_horizontal_and_qe_vertical() {
        let mut poses = PreviewCameraPoses::default();
        for pitch in [-1.2, 1.2] {
            let owner = "model";
            poses.reset(owner, None, None);
            poses.look(owner, 1.0, pitch);
            let start = poses.by_owner[owner].compute_transform();
            let forward = start.forward().as_vec3();
            let heading = Vec3::new(forward.x, 0.0, forward.z).normalize();
            for (axis, expected) in [
                (Vec3::Z, heading),
                (Vec3::NEG_Z, -heading),
                (Vec3::X, heading.cross(Vec3::Y)),
                (Vec3::NEG_X, -heading.cross(Vec3::Y)),
                (Vec3::Y, Vec3::Y),
                (Vec3::NEG_Y, Vec3::NEG_Y),
            ] {
                let before = poses.by_owner[owner].compute_transform().translation;
                poses.fly(owner, axis, true, 0.1);
                let after = poses.by_owner[owner].compute_transform().translation;
                assert!((after - before).abs_diff_eq(expected * 0.8, 1e-5));
            }
        }
    }

    #[test]
    fn preview_reset_and_tab_restore_are_owner_scoped() {
        let mut poses = PreviewCameraPoses::default();
        poses.reset("db", Some(5.2), Some(0.42));
        poses.orbit("db", 0.1, 0.0);
        let mut camera = DojoOrbitCamera::default();
        poses.apply("model", &mut camera);
        assert_eq!(
            (camera.distance, camera.pitch, camera.yaw),
            (3.1, 0.22, 0.45)
        );
        poses.apply("db", &mut camera);
        assert_eq!(
            (camera.distance, camera.pitch, camera.yaw),
            (5.2, 0.42, 0.55)
        );
        poses.reset("db", None, None);
        poses.apply("db", &mut camera);
        assert_eq!(
            (camera.distance, camera.pitch, camera.yaw),
            (3.1, 0.22, 0.45)
        );
        assert_eq!(camera.target, Vec3::new(0.0, 0.96, 0.0));
        poses.zoom("db", 20.0);
        poses.release("db");
        poses.apply("db", &mut camera);
        assert_eq!(camera.distance, 3.1);
    }

    #[test]
    fn touch_pan_reanchors_without_moving_the_panned_view() {
        let initial = studio_orbit();
        let initial_transform = initial.compute_transform();
        let units_per_pixel = 2.0 * initial.distance * (PREVIEW_FOV * 0.5).tan() / 720.0;
        let expected_camera = initial_transform.translation
            + (-initial_transform.right().as_vec3() * 22.0
                + initial_transform.up().as_vec3() * 13.0)
                * units_per_pixel;
        let mut poses = PreviewCameraPoses::default();
        poses.pan("vfx", 22.0, 13.0, Some(720.0), |_, _| None);
        let camera = &poses.by_owner["vfx"];
        assert!(camera.target.y.abs() < 1e-6);
        assert!(camera
            .compute_transform()
            .translation
            .abs_diff_eq(expected_camera, 1e-5));
        assert_eq!((camera.yaw, camera.pitch), (initial.yaw, initial.pitch));
        poses.pan("actor", 22.0, 13.0, Some(720.0), |ray, floor| {
            assert!(floor > 2.0);
            assert!(ray.origin.abs_diff_eq(expected_camera, 1e-5));
            Some(2.0)
        });
        let actor = &poses.by_owner["actor"];
        assert_eq!(actor.distance, 2.0);
        assert!(actor.target.y > 0.0); // The model is closer than the floor.
        poses.pan("model", 0.0, 1e4, None, |_, _| {
            panic!("mouse does not re-anchor")
        });
        assert_eq!(poses.by_owner["model"].target.y, 3.0);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewAssetMode {
    Material,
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
        if lower_kind == "material" || lower_path.ends_with(".dmat.json") {
            Self::Material
        } else if lower_path.ends_with(".glb") || lower_path.ends_with(".gltf") || lower_kind == "model" {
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

pub struct AnimPreviewVfxEntry {
    pub notify_id: String,
    pub is_state: bool,
    pub start_sec: f32,
    pub end_sec: f32,
    pub bone_name: Option<String>,
    pub offset: glam::Vec3,
    pub base_rotation: glam::Quat,
    pub scale: f32,
    pub attached: bool,
    pub destroy_at_end: bool,
    pub player: SceneVfxPlayerEntry,
}

pub struct PreviewSessionState {
    pub owner_id: String,
    pub asset_kind: String,
    pub asset_path: String,
    pub mode: PreviewAssetMode,
    pub time_sec: f32,
    /// Explicit seek/configuration discontinuities only; normal playback and looping never bump this.
    pub timeline_revision: u64,
    pub duration_sec: f32,
    pub slot_index: usize,
    pub vfx_player: Option<SceneVfxPlayerEntry>,
    pub(crate) skeletal_preview: Option<SkeletalPreview>,
    pub anim_vfx_players: Vec<AnimPreviewVfxEntry>,
    pub anim_vfx_prev_time: Option<f32>,
    pub anim_vfx_last_revision: u64,
}

/// Isolated Asset Preview World (Layer 2 world + Layer 5 always-on-top overlay) with Studio Floor
/// Grid, 3-point lighting, real 3D `VfxUberMaterial` rendering, and owner-scoped actor rigs for PSDB
/// comparison.
#[derive(Resource)]
pub struct AssetPreviewWorld {
    pub root_entity: Option<Entity>,
    /// Studio ground stage (floor + metric grid). Hidden for VFX previews unless
    /// `ground_visible` is enabled, kept visible for actor/model previews as a grounding reference.
    pub floor_entity: Option<Entity>,
    pub camera_entity: Option<Entity>,
    /// Paired overlay camera: renders Layer 5 debug geometry (body colliders, skeleton, hitboxes)
    /// with its own depth buffer so it stays visible inside the previewed mesh.
    pub overlay_camera_entity: Option<Entity>,
    pub sessions: HashMap<String, PreviewSessionState>,
    pub pool: Vec<PreviewActorSlot>,
    pub active_owner_id: Option<String>,
    /// VFX editor `Ground` toggle: drives the studio ground stage in VFX previews.
    pub ground_visible: bool,
    pub paused: bool,
    pub time_scale: f32,
    pub pending_despawn_roots: Vec<Entity>,
}

impl Default for AssetPreviewWorld {
    fn default() -> Self {
        Self {
            root_entity: None,
            floor_entity: None,
            camera_entity: None,
            overlay_camera_entity: None,
            sessions: HashMap::new(),
            pool: Vec::with_capacity(PREVIEW_SESSION_CAPACITY),
            active_owner_id: None,
            ground_visible: false,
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
            ..default()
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
            ..default()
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

fn seek_vfx_preview(player: &mut SceneVfxPlayerEntry, time: f32, duration: f32) -> f32 {
    let time = time.max(0.0);
    // Scrubbing to the last frame isn't a playback wrap. Explicit samples beyond
    // the timeline (e.g. contact sheets) retain the simulator's usual behavior.
    let looping = player.sim.doc.looping;
    player.sim.doc.looping = looping && time > duration;
    player.sim.seek(time);
    player.sim.doc.looping = looping;
    time
}

impl AssetPreviewWorld {
    /// Studio ground stage visibility for the currently focused preview session.
    /// VFX previews hide it (the Ground toggle can re-enable it); every other preview mode keeps it.
    pub fn floor_visible_for(&self, active_preview_id: Option<&str>) -> bool {
        let vfx_preview = active_preview_id
            .and_then(|id| self.sessions.get(id))
            .is_some_and(|sess| sess.mode == PreviewAssetMode::Vfx);
        !vfx_preview || self.ground_visible
    }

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
        // The studio camera renders only the depth-tested world; LAYER_PREVIEW_OVERLAY is
        // composited by the paired always-on-top overlay camera below.
        let cam_layers = RenderLayers::layer(LAYER_PREVIEW_WORLD);
        let preview_layer = RenderLayers::layer(LAYER_PREVIEW_WORLD);
        let lfp_uniform = lfp_global.build_uniform();

        let root = commands
            .spawn((
                Name::new("DojoAssetPreviewWorldRoot"),
                Transform::default(),
                Visibility::Visible,
            ))
            .id();

        // 1. Studio Floor Grid (24m x 24m dark studio metric grid on LAYER_PREVIEW_WORLD)
        // Balanced against DOJO_ACES_PRE_EXPOSURE (1.80) so dark studio floor stays crisp & grounded
        let grid_tex = images.add(create_metric_grid_texture("#1e2432", 256, 6));
        let floor_mesh = meshes.add(
            Plane3d::default()
                .mesh()
                .size(STUDIO_FLOOR_SIZE, STUDIO_FLOOR_SIZE),
        );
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
                ..default()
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
                    shadow_maps_enabled: true,
                    ..default()
                },
                CascadeShadowConfigBuilder {
                    num_cascades: dojo_render::DOJO_SHADOW_CASCADES,
                    ..default()
                }.build(),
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
                    shadow_maps_enabled: false,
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
                    shadow_maps_enabled: false,
                    ..default()
                },
                Transform::from_xyz(-1.8, 4.5, -5.0).looking_at(Vec3::new(0.0, 1.0, 0.0), Vec3::Y),
                preview_layer.clone(),
            ))
            .id();

        commands
            .entity(root)
            .add_children(&[floor_ent, key_light, fill_light, rim_light]);

        let mut orbit = studio_orbit();
        orbit.accept_native_input = accept_native_input;

        // Match the legacy studio's framing and dark anime backdrop, not the world camera.
        let projection = PerspectiveProjection {
            fov: PREVIEW_FOV,
            near: PREVIEW_NEAR,
            far: PREVIEW_FAR,
            ..default()
        };
        let cam = spawn_dojo_camera_with_projection(
            commands,
            orbit.clone(),
            cam_layers,
            srgb_to_aces_pre_exposed_color([0.075, 0.086, 0.125]),
            initially_active,
            projection.clone(),
        );
        let overlay_cam = spawn_dojo_overlay_camera(
            commands,
            orbit.compute_transform(),
            projection,
            RenderLayers::layer(LAYER_PREVIEW_OVERLAY),
            1,
            initially_active,
        );

        self.root_entity = Some(root);
        self.floor_entity = Some(floor_ent);
        self.camera_entity = Some(cam);
        self.overlay_camera_entity = Some(overlay_cam);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn_or_resume(
        &mut self,
        commands: &mut Commands,
        asset_server: &AssetServer,
        model_cache: &mut ModelAssetCache,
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
                if let Some(doc) = vfx_docs.get(&norm_vfx_path(&asset_path)).cloned() {
                    let prev_time = existing.time_sec;
                    let slot_ent = self.pool[active_slot].entity;
                    if let Some(ref mut prev_player) = existing.vfx_player {
                        if let Some(old_root) = prev_player.take_visuals_root() {
                            self.pending_despawn_roots.push(old_root);
                        }
                    }
                    let duration = doc.duration.max(0.05);
                    let mut next_entry = SceneVfxPlayerEntry::new_preview(
                        owner_id.clone(),
                        slot_ent,
                        norm_vfx_path(&asset_path),
                        doc,
                        false,
                        1337,
                    );
                    existing.time_sec =
                        seek_vfx_preview(&mut next_entry, prev_time.min(duration), duration);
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

        // Acquire a session slot. PSDB actors are pooled within their session.
        let slot_index = if let Some(idx) = self.pool.iter().position(|s| !s.in_use) {
            self.pool[idx].in_use = true;
            self.pool[idx].asset_path = asset_path.clone();
            self.pool[idx].time_sec = 0.0;
            commands
                .entity(self.pool[idx].entity)
                .insert(Visibility::Visible);
            idx
        } else if self.pool.len() < PREVIEW_SESSION_CAPACITY {
            let slot_ent = commands
                .spawn((
                    Name::new(format!("PreviewSlot_{}", self.pool.len())),
                    Transform::default(),
                    Visibility::Visible,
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
            PreviewAssetMode::Material => {
                // Each tab owns just one ball, never a GLB or a second overlay draw.
                commands.spawn((
                    Name::new("Material Preview Sphere"),
                    Mesh3d(meshes.add(Sphere::new(0.77).mesh().uv(96, 64))),
                    MeshMaterial3d::<LfpStyleMaterial>(asset_server.load(asset_path.clone())),
                    Transform::from_xyz(0.0, 0.96, 0.0),
                    Visibility::Inherited,
                    ChildOf(slot_ent),
                    RenderLayers::layer(LAYER_PREVIEW_WORLD),
                ));
            }
            PreviewAssetMode::Model => {
                let clean = ModelAssetCache::normalize_key(&asset_path);
                let scene_handle = model_cache.load_scene(asset_server, &clean);
                let model_ent = commands
                    .spawn((
                        WorldAssetRoot(scene_handle),
                        ModelMeshMeta {
                            asset_path: clean,
                            cast_shadow: true,
                            receive_shadow: true,
                        },
                        Transform::default(),
                        RenderLayers::layer(LAYER_PREVIEW_WORLD),
                    ))
                    .id();
                commands.entity(slot_ent).add_child(model_ent);
            }
            PreviewAssetMode::Vfx => {
                let (doc, using_fallback) = match vfx_docs.get(&norm_vfx_path(&asset_path)) {
                    Some(d) => (d.clone(), false),
                    None => (fallback_procedural_vfx_doc(&asset_path), true),
                };
                duration_sec = doc.duration.max(0.05);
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
                spawn_stylized_mannequin(commands, meshes, lfp_mats, lfp_uniform, tint, slot_ent);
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
                timeline_revision: 0,
                duration_sec,
                slot_index,
                vfx_player,
                skeletal_preview: None,
                anim_vfx_players: Vec::new(),
                anim_vfx_prev_time: None,
                anim_vfx_last_revision: 0,
            },
        );
        self.active_owner_id = Some(owner_id);
    }

    /// Hot-updates any active VFX preview session whose `asset_path` or `owner_id` matches
    /// a newly registered or live-edited `.dvfx.json` document.
    pub fn on_vfx_doc_registered(&mut self, path: &str, doc: &VfxDocument) {
        let key = norm_vfx_path(path);
        for sess in self.sessions.values_mut() {
            if sess.mode == PreviewAssetMode::Animation {
                let slot_ent = self.pool[sess.slot_index].entity;
                for anim_vfx in &mut sess.anim_vfx_players {
                    if norm_vfx_path(&anim_vfx.player.vfx_path) != key {
                        continue;
                    }
                    let prev_t = anim_vfx.player.sim.time;
                    let was_looping = anim_vfx.player.sim.doc.looping;
                    let was_stopped = anim_vfx.player.sim.emission_stopped;
                    let prev_origin = anim_vfx.player.sim.origin;
                    let prev_rot = anim_vfx.player.sim.rotation;
                    let prev_scale = anim_vfx.player.sim.scale;
                    if let Some(old_root) = anim_vfx.player.take_visuals_root() {
                        self.pending_despawn_roots.push(old_root);
                    }
                    let mut next_doc = doc.clone();
                    next_doc.looping = was_looping;
                    let mut next_entry = SceneVfxPlayerEntry::new_preview(
                        anim_vfx.player.entity_id.clone(),
                        slot_ent,
                        key.clone(),
                        next_doc,
                        false,
                        1337,
                    );
                    next_entry.sim.origin = prev_origin;
                    next_entry.sim.rotation = prev_rot;
                    next_entry.sim.scale = prev_scale;
                    next_entry.sim.emission_stopped = was_stopped;
                    if prev_t > 0.0 {
                        next_entry.sim.seek(prev_t);
                    }
                    anim_vfx.player = next_entry;
                }
                continue;
            }
            if sess.mode != PreviewAssetMode::Vfx {
                continue;
            }
            if norm_vfx_path(&sess.asset_path) != key {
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
            sess.duration_sec = doc.duration.max(0.05);
            sess.time_sec = seek_vfx_preview(
                &mut next_entry,
                prev_time.min(sess.duration_sec),
                sess.duration_sec,
            );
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
            for mut entry in sess.anim_vfx_players.drain(..) {
                if let Some(old_root) = entry.player.take_visuals_root() {
                    self.pending_despawn_roots.push(old_root);
                }
            }
            if let Some(slot) = self.pool.get_mut(sess.slot_index) {
                slot.in_use = false;
                commands.entity(slot.entity).despawn_children();
                commands.entity(slot.entity).insert(Visibility::Hidden);
            }
        }
        if self.active_owner_id.as_deref() == Some(owner_id) {
            self.active_owner_id = None;
        }
    }

    /// Advances VFX `seek(time_sec)` or animation scrub time and returns `(time_sec, duration_sec)`.
    pub fn seek(&mut self, owner_id: &str, time_sec: f32) -> Option<(f32, f32)> {
        let sess = self.sessions.get_mut(owner_id)?;
        sess.timeline_revision = sess.timeline_revision.wrapping_add(1);
        sess.time_sec = if let Some(entry) = &mut sess.vfx_player {
            seek_vfx_preview(entry, time_sec, sess.duration_sec)
        } else if sess.skeletal_preview.is_some() {
            time_sec.clamp(0.0, sess.duration_sec)
        } else {
            time_sec.max(0.0)
        };
        if let Some(slot) = self.pool.get_mut(sess.slot_index) {
            slot.time_sec = sess.time_sec;
        }
        Some((sess.time_sec, sess.duration_sec))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn set_preview_model(
        &mut self,
        commands: &mut Commands,
        asset_server: &AssetServer,
        model_cache: &mut ModelAssetCache,
        meshes: &mut Assets<Mesh>,
        materials: &mut Assets<StandardMaterial>,
        owner_id: &str,
        model_path: Option<String>,
        root_bone: String,
    ) {
        let Some(sess) = self.sessions.get_mut(owner_id) else {
            return;
        };
        if !matches!(
            sess.mode,
            PreviewAssetMode::MotionDb | PreviewAssetMode::Animation | PreviewAssetMode::Model
        ) || sess
            .skeletal_preview
            .as_ref()
            .is_some_and(|preview| preview.matches_model(model_path.as_deref(), &root_bone))
        {
            return;
        }
        let parent = self.pool[sess.slot_index].entity;
        commands.entity(parent).despawn_children();
        sess.skeletal_preview = Some(SkeletalPreview::new(
            commands,
            asset_server,
            model_cache,
            meshes,
            materials,
            parent,
            model_path,
            root_bone,
        ));
        for mut entry in sess.anim_vfx_players.drain(..) {
            if let Some(old_root) = entry.player.take_visuals_root() {
                self.pending_despawn_roots.push(old_root);
            }
        }
        sess.anim_vfx_prev_time = None;
        sess.time_sec = 0.0;
        sess.timeline_revision = sess.timeline_revision.wrapping_add(1);
        sess.duration_sec = 0.001;
    }

    pub(crate) fn set_animation_preview(
        &mut self,
        commands: &mut Commands,
        asset_server: &AssetServer,
        owner_id: &str,
        clip: Option<AnimationPreviewClipDoc>,
    ) {
        let Some(sess) = self
            .sessions
            .get_mut(owner_id)
            .filter(|s| matches!(s.mode, PreviewAssetMode::Animation | PreviewAssetMode::Model))
        else {
            return;
        };
        let Some(preview) = &mut sess.skeletal_preview else {
            return;
        };
        let (duration, changed) = preview.set_animation(commands, asset_server, clip);
        sess.duration_sec = duration;
        if changed {
            for mut entry in sess.anim_vfx_players.drain(..) {
                if let Some(old_root) = entry.player.take_visuals_root() {
                    self.pending_despawn_roots.push(old_root);
                }
            }
            sess.anim_vfx_prev_time = None;
            sess.timeline_revision = sess.timeline_revision.wrapping_add(1);
        }
        sess.time_sec = sess.time_sec.min(sess.duration_sec);
    }

    pub(crate) fn set_preview_actors(
        &mut self,
        commands: &mut Commands,
        asset_server: &AssetServer,
        owner_id: &str,
        actors: Vec<PreviewActorClipDoc>,
        time_sec: f32,
    ) {
        let Some(sess) = self.sessions.get_mut(owner_id) else {
            return;
        };
        let Some(preview) = &mut sess.skeletal_preview else {
            return;
        };
        sess.duration_sec = preview.set_actors(commands, asset_server, actors);
        sess.timeline_revision = sess.timeline_revision.wrapping_add(1);
        sess.time_sec = time_sec.clamp(0.0, sess.duration_sec);
    }
}
