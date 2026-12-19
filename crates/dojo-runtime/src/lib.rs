//! Multi-world runtime orchestration (Edit / PIE / AssetPreview / Headless),
//! readonly asset caches, short-lived PieRuntimeState container, ScriptVm execution,
//! VFX render system, and CommandBus consumer.

mod afterimage;
mod cloth;
pub mod bone_attach;
pub mod damage_numbers;
pub mod entity_anim;
mod mesh_overlay;
pub mod data_bank;
mod camera_shake;
mod health_bar;
mod pie_debug;
pub mod player_anim;
pub mod player_hud;
pub mod preview;
mod preview_animation;
pub mod script_ui;
pub mod surface_field;
pub mod surface_field_vfx;
pub mod vfx_bridge;

pub use damage_numbers::{
    apply_damage_text_style_patch, unpack_damage_staging_record, PendingDamageNumberSpawns,
    QueuedDamageNumberSpawn, DAMAGE_STAGING_CAPACITY, DAMAGE_STAGING_TOTAL_WORDS,
    DAMAGE_STAGING_WORDS_PER_RECORD,
};
pub use data_bank::DataAssetBank;
pub use dojo_render::damage_text::{
    DamageNumberSpawn, DamageTextCamera, DamageTextRing, DamageTextStyle, DAMAGE_FLAG_CRIT_BANG,
    DAMAGE_FLAG_SHOW_MINUS, DAMAGE_FLAG_SHOW_PLUS, DEFAULT_DAMAGE_DURATION_SECS,
    DEFAULT_DAMAGE_FILL_RGBA, DEFAULT_DAMAGE_OUTLINE_RGBA,
};

use bevy::{
    camera::{
        primitives::Aabb,
        visibility::{RenderLayers, VisibilitySystems},
        CameraUpdateSystems,
    },
    ecs::system::SystemParam,
    light::{NotShadowCaster, NotShadowReceiver},
    prelude::*,
    transform::TransformSystems,
};
use dojo_physics::{
    BodyKind, CharacterController, CharacterControllerConfig, ColliderShapeKind,
    EntityPhysicsParams, PhysicsWorld, RootMotionDelta, TriggerEventKind, TriggerOverlapEvent,
};
use dojo_render::{
    apply_world_fog_to_camera, begin_gizmo_drag_session, doc_from_transform, evaluate_gizmo_drag,
    hit_test_gizmo as render_hit_test_gizmo, pick_entities_along_ray_in_domain, spawn_dojo_camera,
    spawn_dojo_camera_with_projection, spawn_dojo_overlay_camera, spawn_resolved_scene,
    srgb_to_aces_pre_exposed_color, transform_from_doc, DojoEntityMarker, DojoEntityMobility,
    DojoOrbitCamera, DojoRenderPlugin, GizmoState, KeepStandardMaterial, LfpStyleGlobalSettings,
    LfpStyleMaterial, ModelAssetCache, ModelMeshMeta, ModelMeshReady, ProceduralSkyMaterial,
    SelectionOutline, StaticBatchExcluded, StaticBatchRoot,
};
use dojo_render::{
    camera::OrbitCameraTransformSync,
    debug_draw::PieDebugDrawBuffer,
    vfx_gizmo::{
        VfxGizmoAssets, VfxGizmoBillboard, VfxGizmoBillboardQuery, VfxGizmoQuery, VfxGizmoView,
    },
};
pub use dojo_render::{
    hit_test_gizmo, GizmoAxis, GizmoHitSnapshot, GizmoState as RuntimeGizmoState,
    ModelAssetCache as RuntimeModelAssetCache,
};
use dojo_schema::{
    parse_hex_color_srgb, resolve_entity_mobilities, resolve_scene_prefabs, CollisionPreset,
    EntityMobility, PhysicsQueryResponse, PieEntityAnimEvent, PieScriptTransform, PieScriptTrigger,
    RuntimeCommand, RuntimeEvent, SceneDocument, ViewportInputFrame, ViewportTargetKind,
    WorldSettingsDoc, INPUT_KEY_CROUCH, INPUT_KEY_JUMP, INPUT_KEY_SPRINT,
    INPUT_KEY_STRAFE_TOGGLE, INPUT_KEY_WALK, TELEMETRY_ACTIVE_CLIP_DURATION,
    TELEMETRY_ACTIVE_CLIP_TIME, TELEMETRY_ENTITY_COUNT, TELEMETRY_FPS, TELEMETRY_FRAME_TIME_MS,
    TELEMETRY_MM_BEST_COST, TELEMETRY_MM_POSE_INDEX, TELEMETRY_MM_SEARCH_TIME_US,
    TELEMETRY_PIE_ELAPSED_TIME, TELEMETRY_PLAYER_GROUNDED, TELEMETRY_PLAYER_POS_X,
    TELEMETRY_PLAYER_POS_Y, TELEMETRY_PLAYER_POS_Z, TELEMETRY_PLAYER_SCREEN_VISIBLE,
    TELEMETRY_PLAYER_SCREEN_X, TELEMETRY_PLAYER_SCREEN_Y, TELEMETRY_PLAYER_SPEED_H,
    TELEMETRY_SLOT_COUNT,
};
pub use entity_anim::{EntityAnimPlayer, PieBonePoseCache};
use dojo_script_abi::{
    BonePoseQueryHandler, MountedScriptSpec, PhysicsQueryHandler, ScriptEntitySnapshot,
    ScriptInputSnapshot, ScriptTriggerEvent, ScriptVm, ScriptWorldMutation,
};
use pie_debug::MotionTrail;
pub use player_anim::{
    extract_scene_motion_source, step_motion_bank_build_system, AnimVfxCommand, MotionAssetBank,
    MotionAssetBytesLoader, MotionLoadJobs, PlayerAnimStepResult, PlayerAnimTelemetry,
    PlayerControlInput, PlayerMotionMatchingRuntime, DEFAULT_LOCOMOTION_CLIPS,
    DEFAULT_LOCOMOTION_SCHEMA, DEFAULT_MOTION_CHOOSER_PATH,
};
pub use preview::{AssetPreviewWorld, MotionMatchingCacheRes, PreviewAssetMode};
pub use surface_field::{
    sample_ground_record_in_place, unpack_surface_burst_record, unpack_surface_delta_record,
    PendingSurfaceFieldWrites, SurfaceBurstEvent, SurfaceCellDelta, SurfaceFieldRuntime,
};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, RwLock},
};
pub use vfx_bridge::{
    step_vfx_render_system, AnimNotifyVfxBridge, SceneLightningEntry, SceneVfxPlayerEntry,
    VfxRenderSystemState,
};

pub const LAYER_EDIT_WORLD: usize = 0;
pub const LAYER_PIE_WORLD: usize = 1;
pub const LAYER_PREVIEW_WORLD: usize = 2;
pub const LAYER_EDIT_OVERLAY: usize = dojo_render::gizmo::DEFAULT_GIZMO_OVERLAY_LAYER;
pub use dojo_render::debug_draw::{LAYER_PIE_OVERLAY, LAYER_PREVIEW_OVERLAY};

pub type ScriptVmFactoryFn = Arc<dyn Fn() -> Option<Box<dyn ScriptVm>> + Send + Sync>;

#[derive(Resource, Debug, Clone)]
pub struct ActiveViewportState {
    pub target: ViewportTargetKind,
    pub id: String,
}

impl Default for ActiveViewportState {
    fn default() -> Self {
        Self {
            target: ViewportTargetKind::Edit,
            id: "default".to_string(),
        }
    }
}

/// Transient fly input for the active editor viewport; never restored with a saved camera pose.
#[derive(Resource, Default)]
struct EditorCameraMovement {
    direction: Vec3,
    level_forward: bool,
}

/// Normalized browser/external viewport input merged with native Bevy `ButtonInput<KeyCode>`.
/// Edge-triggered `keys_pressed_mask` and camera deltas are latched until consumed by `step_pie_world`.
#[derive(Resource, Debug, Clone, Default)]
pub struct WebInputState {
    pub frame: ViewportInputFrame,
    pending_keys_pressed_mask: u32,
    pending_orbit_yaw: f32,
    pending_orbit_pitch: f32,
    pending_zoom: f32,
}

impl WebInputState {
    pub fn apply_frame(&mut self, frame: ViewportInputFrame) {
        self.pending_keys_pressed_mask |= frame.keys_pressed_mask;
        self.pending_orbit_yaw += frame.orbit_delta_yaw;
        self.pending_orbit_pitch += frame.orbit_delta_pitch;
        self.pending_zoom += frame.zoom_delta;
        self.frame = frame;
    }

    pub fn take_pressed_mask(&mut self) -> u32 {
        let mask = self.pending_keys_pressed_mask;
        self.pending_keys_pressed_mask = 0;
        mask
    }

    pub fn take_camera_deltas(&mut self) -> (f32, f32, f32) {
        let out = (
            self.pending_orbit_yaw,
            self.pending_orbit_pitch,
            self.pending_zoom,
        );
        self.pending_orbit_yaw = 0.0;
        self.pending_orbit_pitch = 0.0;
        self.pending_zoom = 0.0;
        out
    }

    pub fn clear(&mut self) {
        self.frame = ViewportInputFrame::default();
        self.pending_keys_pressed_mask = 0;
        self.pending_orbit_yaw = 0.0;
        self.pending_orbit_pitch = 0.0;
        self.pending_zoom = 0.0;
    }
}

#[derive(Resource, Default)]
pub struct PrefabDocCache {
    pub docs: HashMap<String, SceneDocument>,
}

#[derive(Resource, Default)]
pub struct RuntimeCommandQueue {
    pub pending: VecDeque<RuntimeCommand>,
}

#[derive(Resource, Default)]
pub struct RuntimeEventQueue {
    pub outgoing: VecDeque<RuntimeEvent>,
}

#[derive(Resource, Debug, Clone)]
pub struct RuntimeDebugFlags {
    pub show_mesh: bool,
    pub show_capsule: bool,
    pub show_root_motion_trail: bool,
    pub show_root_trajectory: bool,
    pub show_ik_rays: bool,
    pub show_foot_lock_debug: bool,
    pub show_skeleton: bool,
    pub show_joint_axes: bool,
    pub show_sockets: bool,
    pub show_mm_trajectory: bool,
    pub show_mm_pose_features: bool,
    pub show_mm_chooser_debug: bool,
}

impl Default for RuntimeDebugFlags {
    fn default() -> Self {
        Self {
            show_mesh: true,
            show_capsule: false,
            show_root_motion_trail: false,
            show_root_trajectory: true,
            show_ik_rays: false,
            show_foot_lock_debug: false,
            show_skeleton: false,
            show_joint_axes: false,
            show_sockets: true,
            show_mm_trajectory: true,
            show_mm_pose_features: true,
            show_mm_chooser_debug: true,
        }
    }
}

#[derive(Resource)]
pub struct TelemetryBuffer {
    pub slots: [f32; TELEMETRY_SLOT_COUNT],
    frame_accum_sec: f32,
    frame_count: u32,
}

impl Default for TelemetryBuffer {
    fn default() -> Self {
        Self {
            slots: [0.0; TELEMETRY_SLOT_COUNT],
            frame_accum_sec: 0.0,
            frame_count: 0,
        }
    }
}

#[derive(Resource, Default)]
pub struct EditWorldState {
    pub session_id: String,
    pub root_entity: Option<Entity>,
    pub camera_entity: Option<Entity>,
    pub overlay_camera_entity: Option<Entity>,
    pub entity_map: HashMap<String, Entity>,
    pub source_doc: Option<SceneDocument>,
    pub selected_entity_id: Option<String>,
}

pub(crate) struct BrowserPieScripts {
    pub(crate) run_id: u32,
    pub(crate) ready: bool,
}

pub struct PieTimedImpulse {
    pub entity_id: String,
    pub vel: Vec3,
    pub remaining: f32,
}

pub struct PieKinematicGravity {
    pub entity_id: String,
    pub vy: f32,
    pub gravity_scale: f32,
    pub grounded: bool,
    pub supported_by_dynamic: bool,
    pub last_world_pos: Vec3,
}

/// Strictly ephemeral PIE state container: created fresh on EnterPlayMode, dropped on ExitPlayMode.
/// Zero mutable simulation state is allowed outside this container.
pub struct PieRuntimeState {
    pub session_id: String,
    pub root_entity: Entity,
    pub camera_entity: Entity,
    pub camera_pivot_offset: Vec3,
    pub entity_map: HashMap<String, Entity>,
    pub entity_meta: Vec<ScriptEntitySnapshot>,
    pub entity_mobility: HashMap<String, EntityMobility>,
    movable_meta_indices: Vec<usize>,
    dirty_physics_transforms: HashSet<String>,
    runtime_moved_entities: HashSet<String>,
    static_move_warned: HashSet<String>,
    pub physics: Arc<RwLock<PhysicsWorld>>,
    pub player_entity_id: Option<String>,
    pub player_cc: Option<CharacterController>,
    pub player_anim: Option<PlayerMotionMatchingRuntime>,
    pub entity_anims: HashMap<String, EntityAnimPlayer>,
    pub bone_poses: Arc<RwLock<PieBonePoseCache>>,
    pub entity_anim_events_scratch: Vec<PieEntityAnimEvent>,
    deferred_player_models: Vec<Entity>,
    motion_trail: MotionTrail,
    pub script_vm: Option<Mutex<Box<dyn ScriptVm>>>,
    pub script_run_id: Option<u32>,
    pub(crate) browser_scripts: Option<BrowserPieScripts>,
    health_bars: HashMap<Entity, health_bar::HealthBar>,
    pub(crate) afterimages: afterimage::PieAfterimageState,
    camera_shake: camera_shake::CameraShakeState,
    pub trigger_events_scratch: Vec<TriggerOverlapEvent>,
    pub space_jump_enabled: bool,
    pub dynamic_entities: Vec<String>,
    pub active_impulses: Vec<PieTimedImpulse>,
    pub kinematic_gravity: Vec<PieKinematicGravity>,
    pub(crate) pending_native_damage: Vec<damage_numbers::NativeDamageOp>,
    deferred_asset_invalidations: Vec<String>,
    pub elapsed_time: f32,
    pub paused: bool,
    pub time_scale: f32,
    pub(crate) pending_step_dt: Option<f32>,
    pub(crate) active_step_dt: Option<f32>,
}

impl PieRuntimeState {
    pub fn is_movable(&self, entity_id: &str) -> bool {
        self.entity_mobility.get(entity_id).copied() == Some(EntityMobility::Movable)
    }

    #[cfg(test)]
    pub(crate) fn minimal_for_afterimage_test(root_entity: Entity) -> Self {
        Self {
            session_id: "test".to_string(),
            root_entity,
            camera_entity: root_entity,
            camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
            entity_map: HashMap::new(),
            entity_meta: Vec::new(),
            entity_mobility: HashMap::new(),
            movable_meta_indices: Vec::new(),
            dirty_physics_transforms: HashSet::new(),
            runtime_moved_entities: HashSet::new(),
            static_move_warned: HashSet::new(),
            physics: Arc::new(RwLock::new(PhysicsWorld::new([0.0, -9.81, 0.0]))),
            player_entity_id: None,
            player_cc: None,
            player_anim: None,
            entity_anims: HashMap::new(),
            bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
            entity_anim_events_scratch: Vec::new(),
            deferred_player_models: Vec::new(),
            motion_trail: MotionTrail::default(),
            script_vm: None,
            script_run_id: None,
            browser_scripts: None,
            health_bars: HashMap::new(),
            afterimages: Default::default(),
            camera_shake: Default::default(),
            trigger_events_scratch: Vec::new(),
            space_jump_enabled: true,
            dynamic_entities: Vec::new(),
            active_impulses: Vec::new(),
            kinematic_gravity: Vec::new(),
            pending_native_damage: Vec::new(),
            deferred_asset_invalidations: Vec::new(),
            elapsed_time: 0.0,
            paused: false,
            time_scale: 1.0,
            pending_step_dt: None,
            active_step_dt: None,
        }
    }

    pub fn accepts_script_run(&self, run_id: u32) -> bool {
        self.browser_scripts
            .as_ref()
            .is_some_and(|host| host.run_id == run_id)
            || (self.script_vm.is_some() && run_id == 0)
    }

    pub fn accepts_damage_run_id(&self, run_id: Option<u32>) -> bool {
        match run_id {
            None => true,
            Some(id) => {
                (self.script_vm.is_some() && id == 0)
                    || match self.script_run_id {
                        Some(expected) => expected == id,
                        None => id == 0,
                    }
            }
        }
    }

    fn warn_static_move_once(&mut self, entity_id: &str, op: &str) {
        if self.static_move_warned.insert(entity_id.to_string()) {
            warn!(
                "Ignored {op} on static entity \"{entity_id}\". Set entity mobility to Movable to move it in Play Mode."
            );
        }
    }
}

impl Drop for PieRuntimeState {
    fn drop(&mut self) {
        if let Some(ref vm_lock) = self.script_vm {
            if let Ok(mut vm) = vm_lock.lock() {
                vm.dispose();
            }
        }
    }
}

#[derive(Component)]
pub struct PieCameraMarker;

#[derive(Resource, Default)]
pub struct PieWorldSlot {
    pub active: Option<PieRuntimeState>,
}

#[derive(Resource, Clone)]
pub struct DojoRuntimeConfig {
    pub accept_native_camera_input: bool,
    pub initial_scene: Option<SceneDocument>,
    pub auto_enter_play_mode: bool,
    pub script_bundle_js: Option<String>,
    pub script_vm_factory: Option<ScriptVmFactoryFn>,
    /// Native-only. When set, EnterPlayMode reads the scene motion source in the background.
    /// The browser leaves this empty and fetches through the JS bridge instead.
    pub motion_bytes_loader: Option<MotionAssetBytesLoader>,
}

impl Default for DojoRuntimeConfig {
    fn default() -> Self {
        Self {
            accept_native_camera_input: true,
            initial_scene: None,
            auto_enter_play_mode: false,
            script_bundle_js: None,
            script_vm_factory: None,
            motion_bytes_loader: None,
        }
    }
}

pub use dojo_render::render_features::RenderFeatureSettings;

pub struct DojoRuntimePlugin {
    pub config: DojoRuntimeConfig,
}

impl Default for DojoRuntimePlugin {
    fn default() -> Self {
        Self {
            config: DojoRuntimeConfig::default(),
        }
    }
}

impl Plugin for DojoRuntimePlugin {
    fn build(&self, app: &mut App) {
        app.insert_resource(self.config.clone())
            .init_resource::<ActiveViewportState>()
            .init_resource::<WebInputState>()
            .init_resource::<PrefabDocCache>()
            .init_resource::<RuntimeCommandQueue>()
            .init_resource::<RuntimeEventQueue>()
            .init_resource::<RuntimeDebugFlags>()
            .init_resource::<TelemetryBuffer>()
            .init_resource::<EditWorldState>()
            .init_resource::<PieWorldSlot>()
            .init_resource::<AssetPreviewWorld>()
            .init_resource::<cloth::ClothPreviewOverrides>()
            .init_resource::<cloth::ClothDiagnosticsRequests>()
            .init_resource::<cloth::ClothBindingCache>()
            .init_asset::<cloth::ClothAsset>()
            .init_asset::<cloth::PhysicsBodyAsset>()
            .init_asset::<cloth::ModelSidecar>()
            .init_asset_loader::<cloth::ClothAssetLoader>()
            .init_asset_loader::<cloth::PhysicsBodyLoader>()
            .init_asset_loader::<cloth::ModelSidecarLoader>()
            .init_asset::<preview_animation::PreviewClip>()
            .init_asset_loader::<preview_animation::PreviewClipLoader>()
            .init_resource::<preview::PreviewCameraPoses>()
            .init_resource::<EditorCameraMovement>()
            .init_resource::<MotionMatchingCacheRes>()
            .init_resource::<MotionAssetBank>()
            .init_resource::<MotionLoadJobs>()
            .init_resource::<DataAssetBank>()
            .init_resource::<VfxRenderSystemState>()
            .init_resource::<PendingDamageNumberSpawns>()
            .init_resource::<PendingSurfaceFieldWrites>()
            .init_resource::<SurfaceFieldRuntime>()
            .add_plugins((
                DojoRenderPlugin,
                player_hud::PlayerHudPlugin,
                script_ui::ScriptUiPlugin,
            ))
            .add_systems(Startup, setup_initial_world)
            .add_systems(
                Update,
                (
                    process_runtime_commands,
                    sync_preview_ground_stage,
                    step_editor_camera_movement,
                    step_motion_bank_build_system,
                    (step_pie_world, surface_field::step_surface_field_system).chain(),
                    bone_attach::sync_bone_attachments,
                    damage_numbers::sync_pie_damage_numbers,
                    draw_pie_debug,
                    preview_animation::step_skeletal_preview,
                    step_vfx_render_system,
                    sync_simulation_clock,
                    track_model_load_status,
                    mesh_overlay::prepare_mesh_overlays.after(dojo_render::lfp_style::upgrade_standard_materials_to_lfp),
                    sync_editor_gizmo_target,
                    sync_edit_selection_outline,
                    update_telemetry,
                )
                    .chain(),
            )
            .add_systems(
                PostUpdate,
                (
                    (cloth::prepare_cloth, cloth::step_cloth)
                        .chain()
                        .after(TransformSystems::Propagate)
                        .before(dojo_render::debug_draw::DebugDrawFlush),
                    afterimage::step_unselectable_afterimages
                        .after(TransformSystems::Propagate)
                        .after(cloth::step_cloth),
                    cloth::report_cloth
                        .after(cloth::step_cloth)
                        .after(VisibilitySystems::CheckVisibility),
                    apply_preview_camera_pose.before(OrbitCameraTransformSync),
                    camera_shake::apply_pie_camera_shake
                        .after(OrbitCameraTransformSync)
                        .before(TransformSystems::Propagate),
                    reconcile_active_viewport_cameras
                        .after(OrbitCameraTransformSync)
                        .before(TransformSystems::Propagate)
                        .before(VisibilitySystems::VisibilityPropagate)
                        .before(CameraUpdateSystems),
                    sync_edit_vfx_gizmos
                        .after(VisibilitySystems::VisibilityPropagate)
                        .after(CameraUpdateSystems)
                        .before(VisibilitySystems::CheckVisibility),
                    health_bar::project_health_bars
                        .after(TransformSystems::Propagate)
                        .after(CameraUpdateSystems)
                        .before(bevy::ui::UiSystems::Layout),
                    project_pie_chooser_anchor
                        .after(TransformSystems::Propagate)
                        .after(CameraUpdateSystems),
                ),
            );
    }
}

fn setup_initial_world(
    mut commands: Commands,
    config: Res<DojoRuntimeConfig>,
    mut edit_world: ResMut<EditWorldState>,
    mut cmd_queue: ResMut<RuntimeCommandQueue>,
) {
    let mut orbit = DojoOrbitCamera::default();
    orbit.accept_native_input = config.accept_native_camera_input;
    let initial_cam_tr = orbit.compute_transform();

    // Main Edit camera renders ONLY LAYER_EDIT_WORLD; LAYER_EDIT_OVERLAY is rendered by the
    // paired always-on-top EditOverlayCamera (transform handles and VFX anchors).
    let cam = spawn_dojo_camera(
        &mut commands,
        orbit,
        RenderLayers::layer(LAYER_EDIT_WORLD),
        srgb_to_aces_pre_exposed_color([0.72, 0.82, 0.92]),
        true,
    );
    edit_world.camera_entity = Some(cam);
    commands.entity(cam).insert(SelectionOutline::default());

    let overlay_cam = spawn_dojo_overlay_camera(
        &mut commands,
        initial_cam_tr,
        PerspectiveProjection {
            fov: 48.0_f32.to_radians(),
            near: 0.1,
            far: 500.0,
            ..default()
        },
        RenderLayers::layer(LAYER_EDIT_OVERLAY),
        1,
        true,
    );
    edit_world.overlay_camera_entity = Some(overlay_cam);

    if let Some(ref doc) = config.initial_scene {
        cmd_queue.pending.push_back(RuntimeCommand::LoadScene {
            session_id: "default".to_string(),
            doc: doc.clone(),
        });
        if config.auto_enter_play_mode {
            cmd_queue.pending.push_back(RuntimeCommand::EnterPlayMode {
                session_id: "default".to_string(),
                script_run_id: None,
            });
        }
    }
}

/// Derive whether virtual simulation clock should pause and at what speed factor
/// based on the currently focused viewport (`Edit`, `Pie`, or `Preview`).
pub(crate) fn compute_active_sim_clock(
    active_viewport: &ActiveViewportState,
    pie_slot: &PieWorldSlot,
    preview_world: &AssetPreviewWorld,
) -> (bool, f32) {
    match active_viewport.target {
        ViewportTargetKind::Pie => match pie_slot.active.as_ref() {
            Some(pie) => {
                let paused = pie.paused
                    || pie
                        .browser_scripts
                        .as_ref()
                        .is_some_and(|host| !host.ready);
                let scale = if pie.time_scale.is_finite() {
                    pie.time_scale.clamp(0.0, 4.0)
                } else {
                    1.0
                };
                (paused, scale)
            }
            None => (false, 1.0),
        },
        ViewportTargetKind::Preview => {
            let scale = if preview_world.time_scale.is_finite() {
                preview_world.time_scale.clamp(0.0, 4.0)
            } else {
                1.0
            };
            (preview_world.paused, scale)
        }
        ViewportTargetKind::Edit => (false, 1.0),
    }
}

/// Mirror active viewport pause and slow-motion state onto Bevy's `Time<Virtual>` so GPU
/// shaders reading `globals.time` follow simulation time without per-frame uniform re-uploads.
pub(crate) fn sync_simulation_clock(
    active_viewport: Res<ActiveViewportState>,
    pie_slot: Res<PieWorldSlot>,
    preview_world: Res<AssetPreviewWorld>,
    mut virtual_time: ResMut<Time<Virtual>>,
    mut generic_time: Option<ResMut<Time<()>>>,
) {
    let (paused, scale) = compute_active_sim_clock(&active_viewport, &pie_slot, &preview_world);
    if paused {
        if !virtual_time.is_paused() {
            virtual_time.pause();
        }
    } else if virtual_time.is_paused() {
        virtual_time.unpause();
    }
    if (virtual_time.relative_speed() - scale).abs() > 1e-6 {
        virtual_time.set_relative_speed(scale);
    }
    if active_viewport.target == ViewportTargetKind::Pie {
        if let Some(step_dt) = pie_slot.active.as_ref().and_then(|p| p.active_step_dt) {
            let dur = std::time::Duration::from_secs_f32(step_dt);
            virtual_time.advance_by(dur);
            if let Some(ref mut gt) = generic_time {
                gt.advance_by(dur);
            }
        }
    }
}

fn step_editor_camera_movement(
    time: Res<Time<Real>>,
    active: Res<ActiveViewportState>,
    movement: Res<EditorCameraMovement>,
    edit: Res<EditWorldState>,
    mut preview_poses: ResMut<preview::PreviewCameraPoses>,
    mut cameras: Query<&mut DojoOrbitCamera>,
) {
    let dt = time.delta_secs().min(0.05);
    if movement.direction == Vec3::ZERO || dt <= 0.0 {
        return;
    }
    match active.target {
        ViewportTargetKind::Edit => {
            if let Some(entity) = edit.camera_entity {
                if let Ok(mut orbit) = cameras.get_mut(entity) {
                    orbit.fly(movement.direction, movement.level_forward, dt);
                }
            }
        }
        ViewportTargetKind::Preview => {
            preview_poses.fly(&active.id, movement.direction, movement.level_forward, dt);
        }
        ViewportTargetKind::Pie => (),
    }
}

/// Apply the owner pose after deferred preview-camera creation and before transforming it.
fn apply_preview_camera_pose(
    active_viewport: Res<ActiveViewportState>,
    preview_world: Res<AssetPreviewWorld>,
    poses: Res<preview::PreviewCameraPoses>,
    mut cameras: Query<&mut DojoOrbitCamera>,
) {
    if active_viewport.target != ViewportTargetKind::Preview
        || !(active_viewport.is_changed() || poses.is_changed())
    {
        return;
    }
    if let Some(camera) = preview_world.camera_entity {
        if let Ok(mut orbit) = cameras.get_mut(camera) {
            poses.apply(&active_viewport.id, &mut orbit);
        }
    }
}

/// Keep the preview studio ground stage in sync with the focused preview session: VFX previews hide
/// the floor/grid (the editor `Ground` toggle can restore it), actor/model previews keep it.
/// Diff-writes `Visibility` so idle frames stay free of visibility-propagation churn.
fn sync_preview_ground_stage(
    active_viewport: Res<ActiveViewportState>,
    preview_world: Res<AssetPreviewWorld>,
    mut vis_q: Query<&mut Visibility>,
) {
    let Some(floor) = preview_world.floor_entity else {
        return;
    };
    let active_preview_id = (active_viewport.target == ViewportTargetKind::Preview)
        .then_some(active_viewport.id.as_str());
    let show = preview_world.floor_visible_for(active_preview_id);
    let Ok(mut visibility) = vis_q.get_mut(floor) else {
        return;
    };
    let desired = if show {
        Visibility::Visible
    } else {
        Visibility::Hidden
    };
    if *visibility != desired {
        *visibility = desired;
    }
}

/// Authoritative post-command camera activation & always-on-top overlay camera sync (Edit handles
/// and Asset Preview debug geometry).
/// Runs in `PostUpdate` after deferred entity spawns flush so newly created Preview/PIE cameras
/// are never left inactive (preventing grey-screen zero-active-camera frames).
/// Uses diff-writes (`set_if_neq` / value checks) so Bevy's `Changed<Camera>` / `Changed<Projection>`
/// / `Changed<Transform>` trackers stay clean on idle frames.
fn reconcile_active_viewport_cameras(
    active_viewport: Res<ActiveViewportState>,
    edit_world: Res<EditWorldState>,
    pie_slot: Res<PieWorldSlot>,
    preview_world: Res<AssetPreviewWorld>,
    mut cam_q: Query<(&mut Camera, &mut Transform, &mut Projection)>,
    mut world_vis_q: Query<&mut Visibility, With<dojo_render::DojoWorldRoot>>,
    features: Option<Res<dojo_render::render_features::RenderFeatureSettings>>,
) {
    let overlays = features.as_ref().is_none_or(|f| f.0.overlays);
    let edit_active = active_viewport.target == ViewportTargetKind::Edit;
    let pie_active = active_viewport.target == ViewportTargetKind::Pie;
    let preview_active = active_viewport.target == ViewportTargetKind::Preview;

    // Hide inactive scene worlds so their skinned meshes, transforms, and lights incur zero per-frame work.
    if let Some(edit_root) = edit_world.root_entity {
        if let Ok(mut vis) = world_vis_q.get_mut(edit_root) {
            let target = if edit_active {
                Visibility::Visible
            } else {
                Visibility::Hidden
            };
            if *vis != target {
                *vis = target;
            }
        }
    }
    if let Some(ref pie) = pie_slot.active {
        if let Ok(mut vis) = world_vis_q.get_mut(pie.root_entity) {
            let target = if pie_active {
                Visibility::Visible
            } else {
                Visibility::Hidden
            };
            if *vis != target {
                *vis = target;
            }
        }
    }

    let mut edit_sync: Option<(Transform, Projection)> = None;
    if let Some(c) = edit_world.camera_entity {
        if let Ok((mut cam, tr, proj)) = cam_q.get_mut(c) {
            if cam.is_active != edit_active {
                cam.is_active = edit_active;
            }
            edit_sync = Some((*tr, proj.clone()));
        }
    }
    if let Some(oc) = edit_world.overlay_camera_entity {
        if let Ok((cam, tr, proj)) = cam_q.get_mut(oc) {
            sync_overlay_camera(cam, tr, proj, edit_sync.as_ref(), edit_active && overlays);
        }
    }
    if let Some(ref pie) = pie_slot.active {
        if let Ok((mut cam, _, _)) = cam_q.get_mut(pie.camera_entity) {
            if cam.is_active != pie_active {
                cam.is_active = pie_active;
            }
        }
    }
    let mut preview_sync: Option<(Transform, Projection)> = None;
    if let Some(c) = preview_world.camera_entity {
        if let Ok((mut cam, tr, proj)) = cam_q.get_mut(c) {
            if cam.is_active != preview_active {
                cam.is_active = preview_active;
            }
            preview_sync = Some((*tr, proj.clone()));
        }
    }
    if let Some(oc) = preview_world.overlay_camera_entity {
        if let Ok((cam, tr, proj)) = cam_q.get_mut(oc) {
            sync_overlay_camera(cam, tr, proj, preview_sync.as_ref(), preview_active && overlays);
        }
    }
}

/// Locks an always-on-top overlay camera to its source camera pose/projection and viewport activity.
/// Takes `Mut<T>` directly so Bevy's change detection only fires when a value actually differs;
/// deref-coercing to `&mut T` at the call site would mark `Projection` changed every frame.
fn sync_overlay_camera(
    mut cam: Mut<Camera>,
    mut tr: Mut<Transform>,
    mut proj: Mut<Projection>,
    source: Option<&(Transform, Projection)>,
    active: bool,
) {
    if cam.is_active != active {
        cam.is_active = active;
    }
    let Some((source_tr, source_proj)) = source else {
        return;
    };
    tr.set_if_neq(*source_tr);
    let proj_changed = match (&*proj, source_proj) {
        (Projection::Perspective(a), Projection::Perspective(b)) => {
            a.fov != b.fov
                || a.aspect_ratio != b.aspect_ratio
                || a.near != b.near
                || a.far != b.far
        }
        (Projection::Orthographic(a), Projection::Orthographic(b)) => {
            a.scale != b.scale || a.near != b.near || a.far != b.far || a.area != b.area
        }
        _ => true,
    };
    if proj_changed {
        *proj = source_proj.clone();
    }
}

fn sync_edit_vfx_gizmos(
    viewport: Res<ActiveViewportState>,
    edit: Res<EditWorldState>,
    assets: Res<VfxGizmoAssets>,
    cameras: Query<(&Camera, &GlobalTransform), Without<VfxGizmoBillboard>>,
    anchors: VfxGizmoQuery,
    mut billboards: VfxGizmoBillboardQuery,
) {
    if viewport.target != ViewportTargetKind::Edit || billboards.is_empty() {
        return;
    }
    let Some((camera, transform)) = edit
        .overlay_camera_entity
        .and_then(|camera| cameras.get(camera).ok())
    else {
        return;
    };
    if let Some(view) = VfxGizmoView::from_camera(camera, transform) {
        view.sync_billboards(
            &mut billboards,
            &anchors,
            &assets,
            &edit.session_id,
            edit.selected_entity_id.as_deref(),
        );
    }
}

fn active_camera_entity(
    active_viewport: &ActiveViewportState,
    edit_world: &EditWorldState,
    pie_slot: &PieWorldSlot,
    preview_world: &AssetPreviewWorld,
) -> Option<Entity> {
    match active_viewport.target {
        ViewportTargetKind::Preview => preview_world.camera_entity.or(edit_world.camera_entity),
        ViewportTargetKind::Pie => pie_slot
            .active
            .as_ref()
            .map(|p| p.camera_entity)
            .or(edit_world.camera_entity),
        ViewportTargetKind::Edit => edit_world.camera_entity,
    }
}

fn viewport_ray_at_ndc(
    camera: &Camera,
    transform: &GlobalTransform,
    ndc: Vec2,
) -> Option<(Vec2, Ray3d)> {
    let size = camera.logical_viewport_size()?;
    let screen_pos = Vec2::new(0.5 + ndc.x * 0.5, 0.5 - ndc.y * 0.5) * size;
    Some((
        screen_pos,
        camera.viewport_to_world(transform, screen_pos).ok()?,
    ))
}

#[derive(SystemParam)]
struct SceneSpawnAssets<'w> {
    asset_server: Res<'w, AssetServer>,
    model_cache: ResMut<'w, ModelAssetCache>,
    meshes: ResMut<'w, Assets<Mesh>>,
    images: ResMut<'w, Assets<Image>>,
    std_mats: ResMut<'w, Assets<StandardMaterial>>,
    lfp_mats: ResMut<'w, Assets<LfpStyleMaterial>>,
    sky_mats: ResMut<'w, Assets<ProceduralSkyMaterial>>,
    lfp_global: ResMut<'w, LfpStyleGlobalSettings>,
    ambient: ResMut<'w, GlobalAmbientLight>,
    prefab_cache: Res<'w, PrefabDocCache>,
    config: Res<'w, DojoRuntimeConfig>,
    preview_world: ResMut<'w, AssetPreviewWorld>,
    preview_camera_poses: ResMut<'w, preview::PreviewCameraPoses>,
    cloth_overrides: ResMut<'w, cloth::ClothPreviewOverrides>,
    cloth_diagnostics: ResMut<'w, cloth::ClothDiagnosticsRequests>,
    cloth_bindings: ResMut<'w, cloth::ClothBindingCache>,
    editor_camera_movement: ResMut<'w, EditorCameraMovement>,
    mm_cache: ResMut<'w, MotionMatchingCacheRes>,
    motion_bank: ResMut<'w, MotionAssetBank>,
    motion_load_jobs: ResMut<'w, MotionLoadJobs>,
    data_bank: Res<'w, DataAssetBank>,
    vfx_state: ResMut<'w, VfxRenderSystemState>,
    vfx_gizmos: Res<'w, VfxGizmoAssets>,
    damage_ring: ResMut<'w, DamageTextRing>,
    pending_damage: ResMut<'w, PendingDamageNumberSpawns>,
    player_hud: ResMut<'w, player_hud::PiePlayerHudRuntime>,
    hud_input: Option<ResMut<'w, player_hud::HudVirtualInput>>,
    shared_hud_hit: Option<Res<'w, player_hud::SharedHudHitLayout>>,
    script_ui: ResMut<'w, script_ui::ScriptUiRuntime>,
    shader_time: Res<'w, Time>,
    pending_surface: ResMut<'w, PendingSurfaceFieldWrites>,
}

#[derive(SystemParam)]
struct PickQueries<'w, 's> {
    mesh_query: Query<
        'w,
        's,
        (
            Entity,
            &'static Mesh3d,
            &'static GlobalTransform,
            &'static ViewVisibility,
            Option<&'static Aabb>,
        ),
    >,
    parents: Query<'w, 's, &'static ChildOf>,
    children: Query<'w, 's, &'static Children>,
    visibility: Query<'w, 's, &'static Visibility>,
    // Use the scene/preview mesh materials, excluding editor VFX icons that share PBR.
    surfaces: Query<
        'w,
        's,
        (),
        (
            Or<(
                With<MeshMaterial3d<StandardMaterial>>,
                With<MeshMaterial3d<LfpStyleMaterial>>,
            )>,
            Without<VfxGizmoBillboard>,
        ),
    >,
    projections: Query<'w, 's, &'static Projection>,
    globals: Query<'w, 's, &'static GlobalTransform>,
    markers: Query<'w, 's, &'static DojoEntityMarker>,
    vfx_anchors: VfxGizmoQuery<'w, 's>,
}

impl PickQueries<'_, '_> {
    fn scan_surfaces(
        &self,
        meshes: &Assets<Mesh>,
        root: Entity,
        ray: Ray3d,
        clip: (f32, f32),
        nearest: &mut Option<f32>,
    ) {
        // Don't use last frame's ViewVisibility: the pan may bring new geometry into view.
        if matches!(self.visibility.get(root), Ok(Visibility::Hidden)) {
            return;
        }
        if self.surfaces.contains(root) {
            if let Ok((_, mesh, transform, _, aabb)) = self.mesh_query.get(root) {
                if let Some(mesh) = meshes.get(&mesh.0) {
                    if let Some(distance) = dojo_render::picking::mesh_world_hit_distance_in_range(
                        ray,
                        mesh,
                        transform,
                        aabb,
                        clip.0,
                        nearest.unwrap_or(clip.1),
                    ) {
                        *nearest = Some(distance);
                    }
                }
            }
        }
        if let Ok(children) = self.children.get(root) {
            for &child in children {
                self.scan_surfaces(meshes, child, ray, clip, nearest);
            }
        }
    }

    fn surface_distance(
        &self,
        meshes: &Assets<Mesh>,
        root: Entity,
        ray: Ray3d,
        clip: (f32, f32),
    ) -> Option<f32> {
        let mut nearest = None;
        self.scan_surfaces(meshes, root, ray, clip, &mut nearest);
        nearest
    }

    fn scene_drop_point(
        &self,
        meshes: &Assets<Mesh>,
        root: Entity,
        ray: Ray3d,
        far: f32,
        pivot: Vec3,
        forward: Dir3,
    ) -> Option<Vec3> {
        let plane_depth = |point, normal| {
            ray.intersect_plane(point, InfinitePlane3d::new(normal))
                .filter(|&depth| depth <= far)
        };
        let depth = self
            .surface_distance(meshes, root, ray, (0.0, far))
            .or_else(|| plane_depth(Vec3::ZERO, Dir3::Y))
            .or_else(|| plane_depth(pivot, forward))?;
        Some(ray.get_point(depth))
    }
}

fn set_entity_subtree_physics_enabled(
    pie: &PieRuntimeState,
    entity_id: &str,
    root_ent: Entity,
    enabled: bool,
    children_q: &Query<&Children>,
    markers_q: &Query<&DojoEntityMarker>,
) {
    let Ok(mut phys) = pie.physics.write() else {
        return;
    };
    phys.set_entity_enabled(entity_id, enabled);
    let mut stack = Vec::new();
    if let Ok(ch) = children_q.get(root_ent) {
        stack.extend(ch.iter());
    }
    while let Some(node) = stack.pop() {
        if let Ok(marker) = markers_q.get(node) {
            phys.set_entity_enabled(&marker.entity_id, enabled);
        }
        if let Ok(ch) = children_q.get(node) {
            stack.extend(ch.iter());
        }
    }
}

fn apply_asset_invalidation(assets: &mut SceneSpawnAssets<'_>, asset_path: &str) {
    if asset_path.is_empty()
        || asset_path.ends_with(".glb")
        || asset_path.ends_with(".gltf")
        || asset_path.ends_with(".dcloth.json")
    {
        assets.cloth_bindings.clear();
    }
    if asset_path.ends_with(".wesl")
        || asset_path.ends_with(".glb")
        || asset_path.ends_with(".dmesh.json")
        || asset_path.ends_with(".dcloth.json")
        || asset_path.ends_with(".dphysics.json")
        || asset_path.ends_with(dojo_schema::surface::MATERIAL_EXTENSION)
    {
        assets.asset_server.reload(asset_path.to_string());
    }
    assets.mm_cache.0.invalidate_path(asset_path);
    assets.motion_bank.invalidate_asset(asset_path);
    assets.model_cache.invalidate(asset_path);
}

#[allow(clippy::too_many_arguments)]
fn process_runtime_commands(
    mut commands: Commands,
    mut assets: SceneSpawnAssets,
    mut cmd_queue: ResMut<RuntimeCommandQueue>,
    mut ev_queue: ResMut<RuntimeEventQueue>,
    mut active_viewport: ResMut<ActiveViewportState>,
    mut debug_flags: ResMut<RuntimeDebugFlags>,
    mut gizmo_state: ResMut<GizmoState>,
    mut edit_world: ResMut<EditWorldState>,
    mut pie_slot: ResMut<PieWorldSlot>,
    mut web_input: ResMut<WebInputState>,
    mut telemetry: ResMut<TelemetryBuffer>,
    mut cameras: Query<(&mut Camera, &mut DojoOrbitCamera, &GlobalTransform)>,
    mut transforms: Query<&mut Transform, With<DojoEntityMarker>>,
    pick_queries: PickQueries,
) {
    while let Some(cmd) = cmd_queue.pending.pop_front() {
        match cmd {
            RuntimeCommand::LoadScene { session_id, doc } => {
                if let Some(old_root) = edit_world.root_entity.take() {
                    commands.entity(old_root).despawn();
                }
                edit_world.entity_map.clear();
                if edit_world.session_id != session_id {
                    edit_world.selected_entity_id = None;
                }

                let resolved = resolve_scene_prefabs(&doc, &|path| {
                    assets.prefab_cache.docs.get(path).cloned()
                });
                for issue in &resolved.issues {
                    warn!(
                        "Dojo LoadScene [{session_id}] prefab resolve issue [{}]: {}",
                        issue.code, issue.message
                    );
                }
                let ws = doc
                    .world_settings
                    .clone()
                    .unwrap_or_else(WorldSettingsDoc::default);

                let bg_rgb = parse_hex_color_srgb(&ws.background_color, [0.72, 0.82, 0.92]);
                if let Some(cam_ent) = edit_world.camera_entity {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(cam_ent) {
                        cam.clear_color =
                            ClearColorConfig::Custom(srgb_to_aces_pre_exposed_color(bg_rgb));
                    }
                    apply_world_fog_to_camera(&mut commands, cam_ent, &ws);
                }

                let summary = spawn_resolved_scene(
                    &mut commands,
                    &assets.asset_server,
                    &mut assets.model_cache,
                    &mut assets.meshes,
                    &mut assets.images,
                    &mut assets.std_mats,
                    &mut assets.lfp_mats,
                    &mut assets.sky_mats,
                    &mut assets.lfp_global,
                    &mut assets.ambient,
                    &session_id,
                    &resolved.entities,
                    &ws,
                    RenderLayers::layer(LAYER_EDIT_WORLD),
                    Some(&assets.vfx_gizmos),
                    None,
                );

                assets
                    .vfx_state
                    .rebuild_world_vfx(false, &resolved.entities, &summary.entity_map);

                info!(
                    "Dojo LoadScene [{session_id}]: {} entities, fog={}, vfxPlayers={}, lightningVfx={}",
                    summary.entity_map.len(),
                    ws.fog_enabled,
                    assets.vfx_state.edit_players.len(),
                    assets.vfx_state.edit_lightnings.len(),
                );

                let entity_count = summary.entity_map.len();
                edit_world.session_id = session_id.clone();
                edit_world.root_entity = Some(summary.root_entity);
                edit_world.entity_map = summary.entity_map;
                edit_world.source_doc = Some(doc);
                telemetry.slots[TELEMETRY_ENTITY_COUNT] = entity_count as f32;

                ev_queue.outgoing.push_back(RuntimeEvent::SceneLoaded {
                    session_id,
                    entity_count,
                });
            }
            RuntimeCommand::EnterPlayMode {
                session_id,
                script_run_id,
            } => {
                if let Some(old_pie) = pie_slot.active.take() {
                    commands.entity(old_pie.root_entity).despawn();
                    commands.entity(old_pie.camera_entity).despawn();
                    for bar in old_pie.health_bars.values() {
                        commands.entity(bar.root).despawn();
                    }
                    for deferred in &old_pie.deferred_asset_invalidations {
                        apply_asset_invalidation(&mut assets, deferred);
                    }
                }
                assets.vfx_state.clear_pie_vfx();
                assets.damage_ring.clear();
                assets.damage_ring.set_sim_time(0.0);
                assets.pending_damage.retain_for_run(script_run_id);
                assets.pending_surface.clear_all();
                assets.player_hud.clear(&mut commands);
                if let Some(ref mut hi) = assets.hud_input {
                    hi.clear();
                }
                if let Some(ref sh) = assets.shared_hud_hit {
                    sh.set(None);
                }
                assets.script_ui.clear(&mut commands);
                web_input.clear();

                let Some(doc) = edit_world.source_doc.clone() else {
                    continue;
                };
                let resolved = resolve_scene_prefabs(&doc, &|path| {
                    assets.prefab_cache.docs.get(path).cloned()
                });
                for issue in &resolved.issues {
                    warn!(
                        "Dojo EnterPlayMode [{session_id}] prefab resolve issue [{}]: {}",
                        issue.code, issue.message
                    );
                }
                player_anim::request_pie_motion_load(
                    &resolved.entities,
                    assets.config.motion_bytes_loader.as_ref(),
                    &assets.motion_bank,
                    &mut assets.motion_load_jobs,
                    &mut ev_queue,
                );
                let ws = doc
                    .world_settings
                    .clone()
                    .unwrap_or_else(WorldSettingsDoc::default);

                let mut physics = PhysicsWorld::new(ws.gravity);
                physics.build_from_resolved_scene(&resolved.entities);
                let mobilities = resolve_entity_mobilities(&resolved.entities);

                let mut player_entity_id = None;
                let mut player_cc = None;
                let mut player_sprint_speed = 7.0_f32;
                let mut player_extract_rm = true;
                let mut player_enable_foot_ik = true;
                let mut player_enable_foot_lock = true;
                let pie_motion_source = extract_scene_motion_source(&resolved.entities);
                let mut entity_meta = Vec::with_capacity(resolved.entities.len());
                let mut entity_mobility = HashMap::with_capacity(resolved.entities.len());
                let mut movable_meta_indices = Vec::new();
                let mut kinematic_gravity = Vec::new();
                let mut mounts = Vec::new();

                for r in &resolved.entities {
                    let e = &r.entity;
                    let tr = transform_from_doc(&e.transform);
                    let mobility = mobilities
                        .get(&e.id)
                        .copied()
                        .unwrap_or(EntityMobility::Static);
                    entity_mobility.insert(e.id.clone(), mobility);
                    if mobility == EntityMobility::Movable {
                        movable_meta_indices.push(entity_meta.len());
                    }
                    entity_meta.push(ScriptEntitySnapshot {
                        id: e.id.clone(),
                        name: e.name.clone(),
                        parent_id: e.parent_id.clone(),
                        enabled: e.enabled,
                        mobility,
                        tags: e.tags.clone(),
                        position: e.transform.position,
                        rotation_deg: e.transform.rotation,
                        quaternion: tr.rotation.to_array(),
                        scale: e.transform.scale,
                        components: e.components.clone(),
                    });

                    let mut rb_kinematic_gravity: Option<f32> = None;
                    for comp in &e.components {
                        if !comp.enabled {
                            continue;
                        }
                        if comp.kind == "characterController" && player_cc.is_none() {
                            let cfg = CharacterControllerConfig {
                                capsule_radius: comp.prop_f32("capsuleRadius", 0.32),
                                capsule_half_height: comp.prop_f32("capsuleHalfHeight", 0.56),
                                walk_speed: comp.prop_f32("walkSpeed", 2.0),
                                run_speed: comp.prop_f32("runSpeed", 5.0),
                                jump_speed: comp.prop_f32("jumpSpeed", 6.8),
                                turn_speed: comp.prop_f32("turnSpeed", 12.0),
                                acceleration: comp.prop_f32("acceleration", 6.8),
                                deceleration: comp.prop_f32("deceleration", 17.5),
                                ground_friction: comp.prop_f32("groundFriction", 5.0),
                                braking_friction: comp.prop_f32("brakingFriction", 0.8),
                                turn_rate_deg: comp.prop_f32("turnRateDeg", 0.0),
                            };
                            player_sprint_speed = comp.prop_f32("sprintSpeed", 7.0);
                            let mut cc =
                                CharacterController::new(&mut physics, Some(e.id.clone()), cfg);
                            let p = e.transform.position;
                            cc.teleport(&mut physics, p[0], p[1], p[2]);
                            player_entity_id = Some(e.id.clone());
                            player_cc = Some(cc);
                        } else if comp.kind == "animPipeline" {
                            player_extract_rm = comp.prop_bool("extractRootMotion", true);
                            player_enable_foot_ik = comp.prop_bool("enableFootIK", true);
                            player_enable_foot_lock = comp.prop_bool("enableFootLock", true);
                        } else if comp.kind == "rigidBody" {
                            if comp.prop_str("bodyType").unwrap_or("fixed") == "kinematic"
                                && comp.prop_bool("kinematicGravity", false)
                            {
                                rb_kinematic_gravity = Some(comp.prop_f32("gravityScale", 1.0));
                            }
                        } else if comp.kind == "script" {
                            if let Some(ref sp) = comp.script {
                                if !sp.is_empty() {
                                    mounts.push(MountedScriptSpec {
                                        entity_id: e.id.clone(),
                                        script_path: sp.clone(),
                                        props: serde_json::to_value(&comp.props)
                                            .unwrap_or_else(|_| serde_json::json!({})),
                                    });
                                }
                            }
                        }
                    }
                    if mobility == EntityMobility::Movable && !e.has_enabled_character_controller()
                    {
                        if let Some(gravity_scale) = rb_kinematic_gravity {
                            kinematic_gravity.push(PieKinematicGravity {
                                entity_id: e.id.clone(),
                                vy: 0.0,
                                gravity_scale,
                                grounded: false,
                                supported_by_dynamic: false,
                                last_world_pos: Vec3::splat(f32::NAN),
                            });
                        }
                    }
                }

                let dynamic_entities = physics.collect_dynamic_entity_ids();

                // Spin up embedded native ScriptVm if bundle & factory are provided
                let physics = Arc::new(RwLock::new(physics));
                let bone_poses = Arc::new(RwLock::new(PieBonePoseCache::default()));
                let mut script_vm = None;
                let mut camera_shake = camera_shake::CameraShakeState::default();
                let mut initial_overlays = Vec::new();
                let mut initial_damage_spawns = Vec::new();
                let mut initial_time_scale = 1.0_f32;
                let mut initial_script_commands: Vec<RuntimeCommand> = Vec::new();
                if let (Some(ref factory), Some(ref bundle)) = (
                    &assets.config.script_vm_factory,
                    &assets.config.script_bundle_js,
                ) {
                    if let Some(mut vm) = factory() {
                        info!(
                            "Dojo EnterPlayMode [{session_id}]: starting native script VM ({}) with {} mounted scripts",
                            vm.name(),
                            mounts.len()
                        );
                        let phys_weak = Arc::downgrade(&physics);
                        let query_handler: PhysicsQueryHandler = Arc::new(move |req| {
                            if let Some(p) = phys_weak.upgrade() {
                                if let Ok(guard) = p.try_read() {
                                    return guard.execute_query(req);
                                }
                            }
                            PhysicsQueryResponse::default()
                        });
                        vm.set_physics_query_handler(Some(query_handler));
                        let bone_weak = Arc::downgrade(&bone_poses);
                        let bone_handler: BonePoseQueryHandler =
                            Arc::new(move |entity_id, bone_name, local_offset| {
                                let cache = bone_weak.upgrade()?;
                                let guard = cache.try_read().ok()?;
                                guard.query_bone_world_pose_with_offset(
                                    entity_id,
                                    bone_name,
                                    local_offset.unwrap_or([0.0, 0.0, 0.0]),
                                )
                            });
                        vm.set_bone_pose_query_handler(Some(bone_handler));
                        let data_init_js = assets.data_bank.to_script_init_js();
                        let data_ok = if data_init_js.is_empty() {
                            true
                        } else if let Err(err) = vm.load_bundle(&data_init_js) {
                            error!("Dojo ScriptVm data_init_js failed: {err}");
                            false
                        } else {
                            true
                        };
                        let bundle_ok = if !data_ok {
                            false
                        } else if let Err(err) = vm.load_bundle(bundle) {
                            error!("Dojo ScriptVm load_bundle failed: {err}");
                            false
                        } else {
                            true
                        };
                        let mount_ok = if !bundle_ok {
                            false
                        } else if let Err(err) = vm.mount_scripts(&entity_meta, &mounts) {
                            error!("Dojo ScriptVm mount_scripts failed: {err}");
                            false
                        } else {
                            true
                        };
                        if mount_ok {
                            match vm.start_all() {
                                Ok(mutations) => {
                                    for mutation in mutations {
                                        match mutation {
                                            ScriptWorldMutation::PlayCameraShake { preset, id, looping } => {
                                                camera_shake.play(preset, id, looping);
                                            }
                                            ScriptWorldMutation::StopCameraShake { id } => {
                                                camera_shake.stop_sustained(&id);
                                            }
                                            ScriptWorldMutation::SetMeshOverlay { entity_id, selection } => {
                                                initial_overlays.push((entity_id, selection));
                                            }
                                            ScriptWorldMutation::SetScriptUiLayer { layer } => {
                                                assets.script_ui.set_layer(layer);
                                            }
                                            ScriptWorldMutation::RemoveScriptUiLayer { layer_id } => {
                                                assets.script_ui.remove_layer(&mut commands, &layer_id);
                                            }
                                            ScriptWorldMutation::SetTimeScale { scale } => {
                                                if scale.is_finite() {
                                                    initial_time_scale = scale.clamp(0.0, 4.0);
                                                }
                                            }
                                            ScriptWorldMutation::SpawnDamageNumber {
                                                world_pos,
                                                value,
                                                fill_rgba,
                                                outline_rgba,
                                                scale,
                                                duration,
                                                flags,
                                            } => {
                                                initial_damage_spawns.push(
                                                    damage_numbers::NativeDamageOp::Spawn(
                                                        DamageNumberSpawn {
                                                            world_pos: Vec3::from_array(world_pos),
                                                            value,
                                                            fill_rgba,
                                                            outline_rgba,
                                                            scale,
                                                            duration,
                                                            flags,
                                                        },
                                                    ),
                                                );
                                            }
                                            ScriptWorldMutation::SetDamageTextStyle { style } => {
                                                initial_damage_spawns.push(
                                                    damage_numbers::NativeDamageOp::Style(style),
                                                );
                                            }
                                            ScriptWorldMutation::SurfaceConfigure { cell_size } => {
                                                if cell_size.is_finite() && cell_size > 0.0 {
                                                    assets.pending_surface.configure_cell_size =
                                                        Some(cell_size);
                                                }
                                            }
                                            ScriptWorldMutation::SurfaceClear => {
                                                assets.pending_surface.clear_requested = true;
                                                assets.pending_surface.deltas.clear();
                                                assets.pending_surface.bursts.clear();
                                            }
                                            ScriptWorldMutation::SurfaceCommitDeltas { words } => {
                                                for chunk in words.chunks_exact(4) {
                                                    let rec: [u32; 4] =
                                                        [chunk[0], chunk[1], chunk[2], chunk[3]];
                                                    assets.pending_surface.deltas.push((
                                                        0,
                                                        unpack_surface_delta_record(&rec),
                                                    ));
                                                }
                                            }
                                            ScriptWorldMutation::SurfaceCommitBursts { words } => {
                                                for chunk in words.chunks_exact(8) {
                                                    let rec: [u32; 8] = [
                                                        chunk[0], chunk[1], chunk[2], chunk[3],
                                                        chunk[4], chunk[5], chunk[6], chunk[7],
                                                    ];
                                                    assets.pending_surface.bursts.push((
                                                        0,
                                                        unpack_surface_burst_record(&rec),
                                                    ));
                                                }
                                            }
                                            ScriptWorldMutation::RuntimeCommand { command } => {
                                                initial_script_commands.push(*command);
                                            }
                                            ScriptWorldMutation::Log(entry) => {
                                                log_script_console_entry(&entry);
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Err(err) => {
                                    error!("Dojo ScriptVm start_all failed: {err}");
                                }
                            }
                            script_vm = Some(Mutex::new(vm));
                        }
                    }
                }

                let summary = spawn_resolved_scene(
                    &mut commands,
                    &assets.asset_server,
                    &mut assets.model_cache,
                    &mut assets.meshes,
                    &mut assets.images,
                    &mut assets.std_mats,
                    &mut assets.lfp_mats,
                    &mut assets.sky_mats,
                    &mut assets.lfp_global,
                    &mut assets.ambient,
                    &format!("pie:{session_id}"),
                    &resolved.entities,
                    &ws,
                    RenderLayers::layer(LAYER_PIE_WORLD),
                    None,
                    pie_motion_source.as_ref().and(player_entity_id.as_deref()),
                );

                commands
                    .entity(summary.root_entity)
                    .insert(StaticBatchRoot::new(RenderLayers::layer(LAYER_PIE_WORLD)));
                for r in &resolved.entities {
                    let excluded = player_entity_id.as_deref() == Some(r.entity.id.as_str())
                        || r.entity.components.iter().any(|c| {
                            matches!(
                                c.kind.as_str(),
                                "script" | "vfxPlayer" | "lightningVfx" | "cloth"
                            )
                        });
                    if excluded {
                        if let Some(&entity) = summary.entity_map.get(&r.entity.id) {
                            commands.entity(entity).insert(StaticBatchExcluded);
                        }
                    }
                }

                for (id, selection) in initial_overlays {
                    if let Some(&entity) = summary.entity_map.get(&id) {
                        commands.entity(entity).insert(StaticBatchExcluded);
                        mesh_overlay::set_override(&mut commands, entity, selection);
                    }
                }
                assets
                    .vfx_state
                    .rebuild_world_vfx(true, &resolved.entities, &summary.entity_map);

                info!(
                    "Dojo EnterPlayMode [{session_id}]: {} entities, fog={}, vfxPlayers={}, lightningVfx={}",
                    summary.entity_map.len(),
                    ws.fog_enabled,
                    assets.vfx_state.pie_players.len(),
                    assets.vfx_state.pie_lightnings.len(),
                );

                if let Some(edit_cam) = edit_world.camera_entity {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(edit_cam) {
                        cam.is_active = false;
                    }
                }
                if let Some(prev_cam) = assets.preview_world.camera_entity {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(prev_cam) {
                        cam.is_active = false;
                    }
                }
                let bg_rgb = parse_hex_color_srgb(&ws.background_color, [0.72, 0.82, 0.92]);
                let follow = resolve_pie_follow_camera(
                    &resolved.entities,
                    player_entity_id.as_deref(),
                );
                let camera_pivot_offset = Vec3::new(0.0, follow.height_offset, 0.0);
                let pie_orbit = DojoOrbitCamera {
                    target: player_cc.as_ref().map_or(Vec3::ZERO, |cc| cc.position)
                        + camera_pivot_offset,
                    yaw: std::f32::consts::PI,
                    pitch: follow.pitch,
                    distance: follow.distance,
                    min_distance: follow.min_distance,
                    max_distance: follow.max_distance,
                    accept_native_input: assets.config.accept_native_camera_input,
                    lock_pitch: true,
                };
                let pie_cam = spawn_dojo_camera_with_projection(
                    &mut commands,
                    pie_orbit,
                    RenderLayers::from_layers(&[LAYER_PIE_WORLD, LAYER_PIE_OVERLAY]),
                    srgb_to_aces_pre_exposed_color(bg_rgb),
                    true,
                    PerspectiveProjection {
                        fov: follow.fov_deg.to_radians(),
                        near: 0.1,
                        far: 500.0,
                        ..default()
                    },
                );
                apply_world_fog_to_camera(&mut commands, pie_cam, &ws);
                commands
                    .entity(pie_cam)
                    .insert((DamageTextCamera, PieCameraMarker));

                let player_anim = player_entity_id.as_ref().and_then(|pid| {
                    let &ent = summary.entity_map.get(pid)?;
                    let (walk_spd, run_spd) = player_cc
                        .as_ref()
                        .map(|cc| (cc.walk_speed, cc.run_speed))
                        .unwrap_or((2.0, 5.0));
                    Some(PlayerMotionMatchingRuntime::with_pipeline(
                        ent,
                        walk_spd,
                        run_spd,
                        player_sprint_speed,
                        pie_motion_source.clone(),
                        player_extract_rm,
                        player_enable_foot_ik,
                        player_enable_foot_lock,
                    ))
                });

                let browser_scripts = script_run_id
                    .filter(|_| {
                        script_vm.is_none()
                            && resolved.entities.iter().any(|r| {
                                r.entity
                                    .components
                                    .iter()
                                    .any(|comp| comp.enabled && comp.kind == "script")
                            })
                    })
                    .map(|run_id| {
                        ev_queue.outgoing.push_back(RuntimeEvent::PieScriptMount {
                            run_id,
                            entities: resolved
                                .entities
                                .into_iter()
                                .map(|mut r| {
                                    let mob = entity_mobility
                                        .get(&r.entity.id)
                                        .copied()
                                        .unwrap_or(EntityMobility::Static);
                                    r.entity.mobility = Some(mob);
                                    r.entity
                                })
                                .collect(),
                        });
                        BrowserPieScripts {
                            run_id,
                            ready: false,
                        }
                    });

                pie_slot.active = Some(PieRuntimeState {
                    session_id: session_id.clone(),
                    root_entity: summary.root_entity,
                    camera_entity: pie_cam,
                    camera_pivot_offset,
                    entity_map: summary.entity_map,
                    entity_meta,
                    entity_mobility,
                    movable_meta_indices,
                    dirty_physics_transforms: HashSet::new(),
                    runtime_moved_entities: HashSet::new(),
                    static_move_warned: HashSet::new(),
                    physics,
                    player_entity_id,
                    player_cc,
                    player_anim,
                    entity_anims: HashMap::new(),
                    bone_poses,
                    entity_anim_events_scratch: Vec::with_capacity(16),
                    deferred_player_models: summary.deferred_models,
                    motion_trail: MotionTrail::default(),
                    script_vm,
                    script_run_id,
                    browser_scripts,
                    health_bars: HashMap::new(),
                    afterimages: Default::default(),
                    camera_shake,
                    trigger_events_scratch: Vec::with_capacity(16),
                    space_jump_enabled: true,
                    dynamic_entities,
                    active_impulses: Vec::new(),
                    kinematic_gravity,
                    pending_native_damage: initial_damage_spawns,
                    deferred_asset_invalidations: Vec::new(),
                    elapsed_time: 0.0,
                    paused: false,
                    time_scale: initial_time_scale,
                    pending_step_dt: None,
                    active_step_dt: None,
                });

                for cmd in initial_script_commands {
                    cmd_queue.pending.push_back(cmd);
                }

                *assets.editor_camera_movement = Default::default();
                active_viewport.target = ViewportTargetKind::Pie;
                active_viewport.id = session_id.clone();

                ev_queue.outgoing.push_back(RuntimeEvent::PlayStateChanged {
                    session_id,
                    play_state: "playing".to_string(),
                });
            }
            RuntimeCommand::ExitPlayMode { session_id } => {
                if let Some(pie) = pie_slot.active.take() {
                    commands.entity(pie.root_entity).despawn();
                    commands.entity(pie.camera_entity).despawn();
                    for bar in pie.health_bars.values() {
                        commands.entity(bar.root).despawn();
                    }
                    for deferred in &pie.deferred_asset_invalidations {
                        apply_asset_invalidation(&mut assets, deferred);
                    }
                }
                assets.vfx_state.clear_pie_vfx();
                assets.damage_ring.clear();
                assets.pending_damage.clear();
                assets.pending_surface.clear_all();
                assets.player_hud.clear(&mut commands);
                if let Some(ref mut hi) = assets.hud_input {
                    hi.clear();
                }
                if let Some(ref sh) = assets.shared_hud_hit {
                    sh.set(None);
                }
                assets.script_ui.clear(&mut commands);
                web_input.clear();
                if let Some(edit_cam) = edit_world.camera_entity {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(edit_cam) {
                        cam.is_active = true;
                    }
                }
                if let Some(prev_cam) = assets.preview_world.camera_entity {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(prev_cam) {
                        cam.is_active = false;
                    }
                }
                *assets.editor_camera_movement = Default::default();
                active_viewport.target = ViewportTargetKind::Edit;
                active_viewport.id = session_id.clone();
                telemetry.slots[TELEMETRY_PIE_ELAPSED_TIME] = 0.0;
                telemetry.slots[TELEMETRY_PLAYER_SCREEN_VISIBLE] = 0.0;

                ev_queue.outgoing.push_back(RuntimeEvent::PlayStateChanged {
                    session_id,
                    play_state: "edit".to_string(),
                });
            }
            RuntimeCommand::PieScriptsReady { run_id } => {
                if let Some(host) = pie_slot
                    .active
                    .as_mut()
                    .and_then(|pie| pie.browser_scripts.as_mut())
                    .filter(|host| host.run_id == run_id)
                {
                    host.ready = true;
                }
            }
            RuntimeCommand::ApplyPieScriptTransforms {
                run_id,
                transforms: changes,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                for change in &changes {
                    if !pie.is_movable(&change.entity_id) {
                        pie.warn_static_move_once(&change.entity_id, "ApplyPieScriptTransforms");
                        continue;
                    }
                    let Some(&entity) = pie.entity_map.get(&change.entity_id) else {
                        continue;
                    };
                    let Ok(mut transform) = transforms.get_mut(entity) else {
                        continue;
                    };
                    let next = transform_from_doc(&change.transform);
                    let mask = change.mask.unwrap_or(0b111);
                    let mut changed = false;
                    if (mask & 1) != 0 && transform.translation.distance_squared(next.translation) > 1e-10 {
                        transform.translation = next.translation;
                        changed = true;
                    }
                    if (mask & 2) != 0 && transform.rotation.dot(next.rotation).abs() < 1.0 - 1e-6 {
                        transform.rotation = next.rotation;
                        changed = true;
                    }
                    if (mask & 4) != 0 && transform.scale.distance_squared(next.scale) > 1e-10 {
                        transform.scale = next.scale;
                        changed = true;
                    }
                    if changed
                        && !(mask == 4
                            && pie
                                .dynamic_entities
                                .iter()
                                .any(|id| id == &change.entity_id))
                    {
                        pie.dirty_physics_transforms.insert(change.entity_id.clone());
                    }
                }
                if pie.paused && !pie.dirty_physics_transforms.is_empty() {
                    flush_dirty_pie_physics_transforms(
                        pie,
                        &transforms,
                        &pick_queries.parents,
                        &pick_queries.children,
                        &pick_queries.markers,
                        true,
                    );
                }
            }
            RuntimeCommand::ApplyPieScriptEnabled { run_id, changes } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                for change in changes {
                    apply_pie_entity_enabled(
                        pie,
                        &change.entity_id,
                        change.enabled,
                        &mut commands,
                        &pick_queries.children,
                        &pick_queries.markers,
                    );
                }
            }
            RuntimeCommand::PlayPiePlayerAction {
                run_id,
                action_id,
                clip_path,
                play_rate,
                blend_in,
                blend_out,
                use_root_motion,
                lock_movement,
                target_yaw_rad,
                turn_speed_deg,
                segments,
                max_duration,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                assets
                    .motion_bank
                    .ensure_clip_loaded(&clip_path, assets.config.motion_bytes_loader.as_ref());
                if let Some(ref mut anim) = pie.player_anim {
                    anim.play_action(
                        action_id,
                        clip_path,
                        play_rate,
                        blend_in,
                        blend_out,
                        use_root_motion,
                        lock_movement,
                        target_yaw_rad,
                        turn_speed_deg,
                        segments,
                        max_duration,
                    );
                }
            }
            RuntimeCommand::StartPiePlayerCustomMove {
                run_id,
                distance,
                duration,
                yaw_rad,
                use_ease_out_curve,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Some(ref mut anim) = pie.player_anim {
                    anim.start_custom_move(distance, duration, yaw_rad, use_ease_out_curve);
                }
            }
            RuntimeCommand::StopPiePlayerAction {
                run_id,
                action_id,
                blend_out,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Some(ref mut anim) = pie.player_anim {
                    anim.stop_action(action_id, blend_out);
                }
            }
            RuntimeCommand::SetPiePlayerActionRate {
                run_id,
                action_id,
                play_rate,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Some(ref mut anim) = pie.player_anim {
                    anim.set_action_rate(action_id, play_rate);
                }
            }
            RuntimeCommand::SetPiePlayerActionRootMotion {
                run_id,
                action_id,
                use_root_motion,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Some(ref mut anim) = pie.player_anim {
                    anim.set_action_root_motion(action_id, use_root_motion);
                }
            }
            RuntimeCommand::PlayPieEntityAnim {
                run_id,
                entity_id,
                play_id,
                clip_path,
                looping,
                play_rate,
                blend_in,
                start_time,
                hold_end,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                assets
                    .motion_bank
                    .ensure_clip_loaded(&clip_path, assets.config.motion_bytes_loader.as_ref());
                if let Some(&root_ent) = pie.entity_map.get(&entity_id) {
                    let anim = pie
                        .entity_anims
                        .entry(entity_id.clone())
                        .or_insert_with(|| EntityAnimPlayer::new(entity_id, root_ent));
                    anim.play(
                        play_id,
                        clip_path,
                        looping,
                        play_rate,
                        blend_in,
                        start_time,
                        hold_end,
                    );
                }
            }
            RuntimeCommand::StopPieEntityAnim {
                run_id,
                entity_id,
                blend_out,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Some(anim) = pie.entity_anims.get_mut(&entity_id) {
                    anim.stop(blend_out);
                }
            }
            RuntimeCommand::SetPieEntityAnimRate {
                run_id,
                entity_id,
                play_rate,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Some(anim) = pie.entity_anims.get_mut(&entity_id) {
                    anim.set_play_rate(play_rate);
                }
            }
            RuntimeCommand::SetPieHealthBar {
                run_id,
                entity_id,
                fraction,
                height,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                let Some(&anchor) = pie.entity_map.get(&entity_id) else {
                    continue;
                };
                if !height.is_finite() || height <= 0.0 {
                    if let Some(bar) = pie.health_bars.remove(&anchor) {
                        commands.entity(bar.root).despawn();
                    }
                    continue;
                }
                if !fraction.is_finite() {
                    continue;
                }
                let fraction = fraction.clamp(0.0, 1.0);
                pie.health_bars
                    .entry(anchor)
                    .and_modify(|bar| bar.update(height, fraction))
                    .or_insert_with(|| {
                        health_bar::HealthBar::spawn(
                            &mut commands, pie.camera_entity, anchor, height, fraction,
                        )
                    });
            }
            RuntimeCommand::SetPiePlayerHud { run_id, hud } => {
                let Some(_) = pie_slot
                    .active
                    .as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                assets.player_hud.apply_doc(hud);
            }
            RuntimeCommand::SetPieSpaceJumpEnabled { run_id, enabled } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                pie.space_jump_enabled = enabled;
            }
            RuntimeCommand::ApplyPieEntityImpulse {
                run_id,
                entity_id,
                displacement,
                duration,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if !pie.is_movable(&entity_id) {
                    pie.warn_static_move_once(&entity_id, "ApplyPieEntityImpulse");
                    continue;
                }
                if pie.player_entity_id.as_deref() == Some(entity_id.as_str()) {
                    continue;
                }
                let disp = Vec3::from_array(displacement);
                if !disp.is_finite() {
                    continue;
                }
                if duration <= 1e-4 {
                    let mut is_dynamic = false;
                    let mut eff_disp = disp;
                    if let Ok(mut phys) = pie.physics.write() {
                        if phys
                            .get_entity_physics(&entity_id)
                            .is_some_and(|h| h.body_type == BodyKind::Dynamic)
                        {
                            is_dynamic = true;
                            phys.apply_dynamic_velocity(&entity_id, disp / (1.0 / 60.0), true);
                        } else {
                            eff_disp = phys.compute_kinematic_slide_displacement(
                                &entity_id,
                                disp,
                                1.0 / 60.0,
                            );
                        }
                    }
                    if !is_dynamic && eff_disp.length_squared() > 1e-12 {
                        if let Some(&ent) = pie.entity_map.get(&entity_id) {
                            let local_delta = world_delta_to_parent_local(
                                ent,
                                eff_disp,
                                &transforms,
                                &pick_queries.parents,
                            );
                            if let Ok(mut tr) = transforms.get_mut(ent) {
                                tr.translation += local_delta;
                            }
                            pie.runtime_moved_entities.insert(entity_id.clone());
                            if let Ok(mut phys) = pie.physics.write() {
                                let mut synced = HashSet::new();
                                sync_entity_subtree_physics(
                                    pie,
                                    &entity_id,
                                    &mut phys,
                                    &transforms,
                                    &pick_queries.parents,
                                    &pick_queries.children,
                                    &pick_queries.markers,
                                    true,
                                    true,
                                    &mut synced,
                                );
                            }
                        }
                    }
                } else {
                    let vel = disp / duration;
                    if !vel.is_finite() {
                        continue;
                    }
                    if let Some(existing) = pie
                        .active_impulses
                        .iter_mut()
                        .find(|imp| imp.entity_id == entity_id)
                    {
                        existing.vel = vel;
                        existing.remaining = duration;
                    } else {
                        pie.active_impulses.push(PieTimedImpulse {
                            entity_id,
                            vel,
                            remaining: duration,
                        });
                    }
                }
            }
            RuntimeCommand::SetPieMeshOverlay { run_id, entity_id, selection } => {
                if let Some(entity) = pie_slot.active.as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                    .and_then(|pie| pie.entity_map.get(&entity_id))
                {
                    mesh_overlay::set_override(&mut commands, *entity, selection);
                }
            }
            RuntimeCommand::SetPieOverlayParams { run_id, entity_id, params } => {
                if let Some(entity) = pie_slot.active.as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                    .and_then(|pie| pie.entity_map.get(&entity_id))
                {
                    mesh_overlay::update_dynamic_params(
                        &mut commands,
                        *entity,
                        params,
                        assets.shader_time.elapsed_secs(),
                    );
                }
            }
            RuntimeCommand::SetPieScriptUiLayer { run_id, layer } => {
                if pie_slot.active.as_ref().is_some_and(|pie| pie.accepts_script_run(run_id)) {
                    assets.script_ui.set_layer(layer);
                }
            }
            RuntimeCommand::RemovePieScriptUiLayer { run_id, layer_id } => {
                if pie_slot.active.as_ref().is_some_and(|pie| pie.accepts_script_run(run_id)) {
                    assets.script_ui.remove_layer(&mut commands, &layer_id);
                }
            }
            RuntimeCommand::PieUiPointer { input } => {
                if pie_slot.active.is_some() {
                    assets.script_ui.push_pointer_input(input);
                }
            }
            RuntimeCommand::PieHudPointer { input } => {
                if pie_slot.active.is_some() {
                    if let Some(ref mut hi) = assets.hud_input {
                        hi.push_pointer_input(input);
                    }
                }
            }
            RuntimeCommand::SetPieHudMobileMode { enabled } => {
                if pie_slot.active.is_some() {
                    assets.player_hud.set_mobile_mode(enabled);
                    if !assets.player_hud.is_mobile_mode() {
                        if let Some(ref mut hi) = assets.hud_input {
                            hi.release_all_pointers();
                            hi.layout = None;
                        }
                        if let Some(ref sh) = assets.shared_hud_hit {
                            sh.set(None);
                        }
                    }
                }
            }
            RuntimeCommand::PlayPieCameraShake { run_id, preset, id, looping } => {
                if let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                {
                    pie.camera_shake.play(preset, id, looping);
                }
            }
            RuntimeCommand::StopPieCameraShake { run_id, id } => {
                if let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                {
                    pie.camera_shake.stop_sustained(&id);
                }
            }
            RuntimeCommand::SpawnPieVfx {
                run_id,
                vfx_id,
                asset_path,
                position,
                rotation_deg,
                scale,
                intensity,
                looping,
                playback_speed,
                seed,
                auto_destroy,
                parent_entity_id,
                bone_name,
                offset,
                params,
            } => {
                let Some(_) = pie_slot
                    .active
                    .as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if assets.vfx_state.bridge.get_vfx_doc(&asset_path).is_none() {
                    if let Some(ref loader) = assets.config.motion_bytes_loader {
                        let norm = asset_path.trim_start_matches('/');
                        if let Ok(bytes) = loader(norm) {
                            if let Ok(doc) =
                                serde_json::from_slice::<dojo_vfx_sim::VfxDocument>(&bytes)
                            {
                                assets.vfx_state.register_vfx_doc(norm.to_string(), doc);
                            }
                        }
                    }
                }
                assets.vfx_state.spawn_pie_script_vfx(
                    vfx_id,
                    &asset_path,
                    position,
                    rotation_deg,
                    scale,
                    intensity,
                    looping,
                    playback_speed,
                    seed,
                    auto_destroy,
                    parent_entity_id,
                    bone_name,
                    offset,
                    params,
                );
            }
            RuntimeCommand::UpdatePieVfx {
                run_id,
                vfx_id,
                position,
                rotation_deg,
                scale,
                intensity,
                params,
            } => {
                let Some(_) = pie_slot
                    .active
                    .as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                assets
                    .vfx_state
                    .update_pie_script_vfx(vfx_id, position, rotation_deg, scale, intensity, params);
            }
            RuntimeCommand::StopPieVfx {
                run_id,
                vfx_id,
                graceful,
            } => {
                let Some(_) = pie_slot
                    .active
                    .as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                assets.vfx_state.stop_pie_script_vfx(vfx_id, graceful);
            }
            RuntimeCommand::SpawnPieDynamicSphere {
                run_id,
                entity_id,
                position,
                velocity,
                radius,
                angular_damping,
                linear_damping,
                gravity_scale,
                lock_rotations,
                color,
                visible,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Some(old_ent) = pie.entity_map.remove(&entity_id) {
                    commands.entity(old_ent).despawn();
                }
                let r = radius.max(0.05);
                let pos = Vec3::from_array(position);
                let vel = Vec3::from_array(velocity);
                if let Ok(mut phys) = pie.physics.write() {
                    let handle = phys.create_entity_physics(EntityPhysicsParams {
                        entity_id: entity_id.clone(),
                        mobility: EntityMobility::Movable,
                        body_type: BodyKind::Dynamic,
                        position: pos,
                        quaternion: Quat::IDENTITY,
                        scale: Vec3::ONE,
                        shape: ColliderShapeKind::Sphere,
                        size: [r * 2.0, r * 2.0, r * 2.0],
                        radius: r,
                        height: r * 2.0,
                        offset: [0.0, 0.0, 0.0],
                        friction: 0.6,
                        restitution: 0.2,
                        mass: Some(1.0),
                        linear_damping: Some(linear_damping.max(0.0)),
                        angular_damping: Some(angular_damping.max(0.0)),
                        gravity_scale: Some(gravity_scale),
                        lock_rotations,
                        is_trigger: false,
                        collision_preset: dojo_schema::CollisionPreset::WorldOnlyPhysics,
                        collision_channel: None,
                        collision_mask: None,
                    });
                    phys.set_linear_velocity(&entity_id, vel);
                    phys.flush_query_pipeline_incremental(&[handle.collider_handle], &[]);
                }
                let rgb = color
                    .as_deref()
                    .map(|c| parse_hex_color_srgb(c, [0.35, 0.05, 0.8]))
                    .unwrap_or([0.35, 0.05, 0.8]);
                let mut mat = StandardMaterial {
                    base_color: Color::srgb(rgb[0], rgb[1], rgb[2]),
                    emissive: LinearRgba::new(rgb[0] * 1.4, rgb[1] * 1.4, rgb[2] * 1.8, 1.0),
                    perceptual_roughness: 0.4,
                    ..default()
                };
                if !visible {
                    mat.base_color.set_alpha(0.0);
                }
                let mesh_h = assets.meshes.add(Sphere::new(r));
                let mat_h = assets.std_mats.add(mat);
                let domain_id = format!("pie:{}", pie.session_id);
                let ent = commands
                    .spawn((
                        Name::new(entity_id.clone()),
                        DojoEntityMarker {
                            entity_id: entity_id.clone(),
                            domain_id,
                        },
                        DojoEntityMobility(EntityMobility::Movable),
                        Mesh3d(mesh_h),
                        MeshMaterial3d(mat_h),
                        KeepStandardMaterial,
                        Transform::from_translation(pos),
                        if visible {
                            Visibility::Visible
                        } else {
                            Visibility::Hidden
                        },
                        RenderLayers::layer(LAYER_PIE_WORLD),
                    ))
                    .id();
                commands.entity(pie.root_entity).add_child(ent);
                pie.entity_map.insert(entity_id.clone(), ent);
                pie.entity_mobility
                    .insert(entity_id.clone(), EntityMobility::Movable);
                if !pie.dynamic_entities.contains(&entity_id) {
                    pie.dynamic_entities.push(entity_id);
                }
            }
            RuntimeCommand::DestroyPieDynamicEntity { run_id, entity_id } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if let Ok(mut phys) = pie.physics.write() {
                    let old_col = phys
                        .get_entity_physics(&entity_id)
                        .map(|h| h.collider_handle);
                    phys.remove_entity_physics(&entity_id);
                    if let Some(ch) = old_col {
                        phys.flush_query_pipeline_incremental(&[], &[ch]);
                    }
                }
                if let Some(ent) = pie.entity_map.remove(&entity_id) {
                    commands.entity(ent).despawn();
                }
                pie.entity_mobility.remove(&entity_id);
                pie.dirty_physics_transforms.remove(&entity_id);
                pie.runtime_moved_entities.remove(&entity_id);
                pie.active_impulses
                    .retain(|imp| imp.entity_id != entity_id);
                pie.dynamic_entities.retain(|id| id != &entity_id);
            }
            RuntimeCommand::PreloadPieModel { run_id, model_path } => {
                let Some(_pie) = pie_slot
                    .active
                    .as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                let clean = ModelAssetCache::normalize_key(&model_path);
                if !clean.is_empty() {
                    let _ = assets.model_cache.load_scene(&assets.asset_server, &clean);
                }
            }
            RuntimeCommand::SpawnPieDynamicModel {
                run_id,
                entity_id,
                model_path,
                position,
                rotation,
                scale,
                velocity,
                angular_velocity,
                collider_size,
                collider_offset,
                mass,
                friction,
                restitution,
                linear_damping,
                angular_damping,
                gravity_scale,
                world_only_collision,
                cast_shadow,
                receive_shadow,
                visible,
                material_overrides,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_mut()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                if entity_id.trim().is_empty() {
                    continue;
                }
                let clean_model = ModelAssetCache::normalize_key(&model_path);
                if clean_model.is_empty()
                    || !position.iter().all(|v| v.is_finite())
                    || !velocity.iter().all(|v| v.is_finite())
                    || !angular_velocity.iter().all(|v| v.is_finite())
                {
                    continue;
                }
                if let Some(old_ent) = pie.entity_map.remove(&entity_id) {
                    commands.entity(old_ent).despawn();
                }

                let pos = Vec3::from_array(position);
                let raw_rot = if rotation.iter().all(|v| v.is_finite()) {
                    Quat::from_xyzw(rotation[0], rotation[1], rotation[2], rotation[3])
                } else {
                    Quat::IDENTITY
                };
                let rot = if raw_rot.length_squared() > 1e-6 {
                    raw_rot.normalize()
                } else {
                    Quat::IDENTITY
                };
                let scl = if scale.iter().all(|v| v.is_finite()) {
                    Vec3::from_array(scale).max(Vec3::splat(0.01))
                } else {
                    Vec3::ONE
                };
                let vel = Vec3::from_array(velocity);
                let ang_vel = Vec3::from_array(angular_velocity);
                let safe_size = [
                    if collider_size[0].is_finite() { collider_size[0].abs().max(0.02) } else { 0.3 },
                    if collider_size[1].is_finite() { collider_size[1].abs().max(0.02) } else { 0.3 },
                    if collider_size[2].is_finite() { collider_size[2].abs().max(0.02) } else { 0.3 },
                ];
                let safe_offset = [
                    if collider_offset[0].is_finite() { collider_offset[0] } else { 0.0 },
                    if collider_offset[1].is_finite() { collider_offset[1] } else { 0.0 },
                    if collider_offset[2].is_finite() { collider_offset[2] } else { 0.0 },
                ];
                let safe_mass = if mass.is_finite() { mass.max(0.05) } else { 3.0 };
                let safe_friction = if friction.is_finite() { friction.max(0.0) } else { 0.72 };
                let safe_restitution = if restitution.is_finite() { restitution.clamp(0.0, 1.0) } else { 0.25 };
                let safe_lin_damp = if linear_damping.is_finite() { linear_damping.max(0.0) } else { 0.15 };
                let safe_ang_damp = if angular_damping.is_finite() { angular_damping.max(0.0) } else { 0.6 };
                let safe_grav = if gravity_scale.is_finite() { gravity_scale } else { 1.0 };

                if let Ok(mut phys) = pie.physics.write() {
                    let handle = phys.create_entity_physics(EntityPhysicsParams {
                        entity_id: entity_id.clone(),
                        mobility: EntityMobility::Movable,
                        body_type: BodyKind::Dynamic,
                        position: pos,
                        quaternion: rot,
                        scale: scl,
                        shape: ColliderShapeKind::Box,
                        size: safe_size,
                        radius: 0.2,
                        height: safe_size[1],
                        offset: safe_offset,
                        friction: safe_friction,
                        restitution: safe_restitution,
                        mass: Some(safe_mass),
                        linear_damping: Some(safe_lin_damp),
                        angular_damping: Some(safe_ang_damp),
                        gravity_scale: Some(safe_grav),
                        lock_rotations: false,
                        is_trigger: false,
                        collision_preset: if world_only_collision {
                            CollisionPreset::WorldOnlyPhysics
                        } else {
                            CollisionPreset::PhysicsBody
                        },
                        collision_channel: None,
                        collision_mask: None,
                    });
                    phys.set_linear_velocity(&entity_id, vel);
                    phys.set_angular_velocity(&entity_id, ang_vel);
                    phys.flush_query_pipeline_incremental(&[handle.collider_handle], &[]);
                }

                let domain_id = format!("pie:{}", pie.session_id);
                let actor = commands
                    .spawn((
                        Name::new(entity_id.clone()),
                        DojoEntityMarker {
                            entity_id: entity_id.clone(),
                            domain_id,
                        },
                        DojoEntityMobility(EntityMobility::Movable),
                        Transform {
                            translation: pos,
                            rotation: rot,
                            scale: scl,
                        },
                        if visible {
                            Visibility::Inherited
                        } else {
                            Visibility::Hidden
                        },
                        RenderLayers::layer(LAYER_PIE_WORLD),
                    ))
                    .id();
                commands.entity(pie.root_entity).add_child(actor);

                let scene_handle = assets
                    .model_cache
                    .load_scene(&assets.asset_server, &clean_model);
                let mut model_cmd = commands.spawn((
                    ChildOf(actor),
                    ModelMeshMeta {
                        asset_path: clean_model,
                        cast_shadow,
                        receive_shadow,
                    },
                    WorldAssetRoot(scene_handle),
                    Transform::default(),
                    Visibility::Inherited,
                    RenderLayers::layer(LAYER_PIE_WORLD),
                ));
                if !cast_shadow {
                    model_cmd.insert(NotShadowCaster);
                }
                if !receive_shadow {
                    model_cmd.insert(NotShadowReceiver);
                }
                if !material_overrides.is_empty() {
                    let overrides_json: Vec<serde_json::Value> = material_overrides
                        .iter()
                        .filter_map(|ov| {
                            let slot = ov.slot.trim();
                            let mat = ModelAssetCache::normalize_key(&ov.material);
                            if slot.is_empty() || mat.is_empty() {
                                None
                            } else {
                                Some(serde_json::json!({ "slot": slot, "material": mat }))
                            }
                        })
                        .collect();
                    if !overrides_json.is_empty() {
                        let comp_doc = dojo_schema::ComponentDoc {
                            kind: "modelMesh".to_string(),
                            id: None,
                            enabled: true,
                            script: None,
                            props: std::iter::once((
                                "materialOverrides".to_string(),
                                serde_json::Value::Array(overrides_json),
                            ))
                            .collect(),
                        };
                        let mat_cfg =
                            dojo_render::mesh_overlay::ComponentMaterials::from_component(
                                &comp_doc,
                            );
                        model_cmd.insert(mat_cfg);
                    }
                }

                pie.entity_map.insert(entity_id.clone(), actor);
                pie.entity_mobility
                    .insert(entity_id.clone(), EntityMobility::Movable);
                if !pie.dynamic_entities.contains(&entity_id) {
                    pie.dynamic_entities.push(entity_id);
                }
            }
            RuntimeCommand::SetPieEntityPresentation {
                run_id,
                entity_id,
                visible,
                physics_enabled,
            } => {
                let Some(pie) = pie_slot
                    .active
                    .as_ref()
                    .filter(|pie| pie.accepts_script_run(run_id))
                else {
                    continue;
                };
                let Some(&ent) = pie.entity_map.get(&entity_id) else {
                    continue;
                };
                commands.entity(ent).insert(if visible {
                    Visibility::Inherited
                } else {
                    Visibility::Hidden
                });
                set_entity_subtree_physics_enabled(
                    pie,
                    &entity_id,
                    ent,
                    physics_enabled,
                    &pick_queries.children,
                    &pick_queries.markers,
                );
            }
            RuntimeCommand::SetPaused { paused } => {
                if let Some(ref mut pie) = pie_slot.active {
                    pie.paused = paused;
                    if !paused {
                        pie.pending_step_dt = None;
                        pie.active_step_dt = None;
                    }
                }
                assets.preview_world.paused = paused;
            }
            RuntimeCommand::StepPieFrame { dt } => {
                if let Some(ref mut pie) = pie_slot.active {
                    pie.paused = true;
                    let clamped = if dt.is_finite() && dt > 0.0 {
                        dt.clamp(1.0 / 240.0, 1.0 / 15.0)
                    } else {
                        1.0 / 60.0
                    };
                    pie.pending_step_dt = Some(clamped);
                }
            }
            RuntimeCommand::SetTimeScale { scale } => {
                let clamped = scale.clamp(0.0, 4.0);
                if let Some(ref mut pie) = pie_slot.active {
                    pie.time_scale = clamped;
                }
                assets.preview_world.time_scale = clamped;
            }
            RuntimeCommand::SetRenderFeatures { features } => {
                let features = features.validated();
                commands.insert_resource(dojo_render::render_features::RenderFeatureSettings(features.clone()));
                ev_queue.outgoing.push_back(RuntimeEvent::RenderFeaturesChanged { features });
            }
            RuntimeCommand::SetDamageTextStyle { style } => {
                apply_damage_text_style_patch(&mut assets.damage_ring, &style);
            }
            RuntimeCommand::SetLfpStyle { settings } => {
                assets.lfp_global.settings = settings;
                assets.lfp_global.dirty = true;
            }
            RuntimeCommand::SetDebugFlags { flags } => {
                if let Some(v) = flags.show_mesh {
                    debug_flags.show_mesh = v;
                }
                if let Some(v) = flags.show_capsule {
                    debug_flags.show_capsule = v;
                }
                if let Some(v) = flags.show_skeleton {
                    debug_flags.show_skeleton = v;
                }
                if let Some(v) = flags.show_joint_axes {
                    debug_flags.show_joint_axes = v;
                }
                if let Some(v) = flags.show_sockets {
                    debug_flags.show_sockets = v;
                }
                if let Some(v) = flags.show_root_motion_trail {
                    debug_flags.show_root_motion_trail = v;
                }
                if let Some(v) = flags.show_root_trajectory {
                    debug_flags.show_root_trajectory = v;
                }
                if let Some(v) = flags.show_ik_rays {
                    debug_flags.show_ik_rays = v;
                }
                if let Some(v) = flags.show_foot_lock_debug {
                    debug_flags.show_foot_lock_debug = v;
                }
                if let Some(v) = flags.show_mm_trajectory {
                    debug_flags.show_mm_trajectory = v;
                }
                if let Some(v) = flags.show_mm_pose_features {
                    debug_flags.show_mm_pose_features = v;
                }
                if let Some(v) = flags.show_mm_chooser_debug {
                    debug_flags.show_mm_chooser_debug = v;
                }
            }
            RuntimeCommand::SetGizmoMode { mode } => {
                gizmo_state.mode = mode;
                gizmo_state.drag = None;
                gizmo_state.active_axis = None;
                gizmo_state.hovered_axis = None;
            }
            RuntimeCommand::SetGizmoSpace { space } => {
                gizmo_state.space = space;
                gizmo_state.drag = None;
                gizmo_state.active_axis = None;
            }
            RuntimeCommand::SetGizmoSnap { enabled } => {
                gizmo_state.snap_enabled = enabled;
            }
            RuntimeCommand::GizmoPointerHover { ndc_x, ndc_y } => {
                if gizmo_state.drag.is_none() && active_viewport.target == ViewportTargetKind::Edit
                {
                    let hit = render_hit_test_gizmo(&gizmo_state.hit_snapshot, ndc_x, ndc_y);
                    if hit != gizmo_state.hovered_axis {
                        gizmo_state.hovered_axis = hit;
                        ev_queue
                            .outgoing
                            .push_back(RuntimeEvent::GizmoHoverChanged {
                                axis: hit.map(|a| a.as_str().to_string()),
                            });
                    }
                }
            }
            RuntimeCommand::GizmoPointerDown { ndc_x, ndc_y } => {
                if active_viewport.target == ViewportTargetKind::Edit {
                    let hit = render_hit_test_gizmo(&gizmo_state.hit_snapshot, ndc_x, ndc_y);
                    if let (Some(axis), Some(sel_id)) = (hit, edit_world.selected_entity_id.clone())
                    {
                        if let Some(&ent) = edit_world.entity_map.get(&sel_id) {
                            if let (Ok(local_tr), Ok(gtr)) =
                                (transforms.get(ent), pick_queries.globals.get(ent))
                            {
                                let (_, world_rot, world_pos) = gtr.to_scale_rotation_translation();
                                let (parent_inv_matrix, parent_world_rot) = pick_queries
                                    .parents
                                    .get(ent)
                                    .ok()
                                    .and_then(|p| pick_queries.globals.get(p.parent()).ok())
                                    .map(|pg| {
                                        let m = pg.to_matrix();
                                        let (_, pr, _) = pg.to_scale_rotation_translation();
                                        (m.inverse(), pr)
                                    })
                                    .unwrap_or((Mat4::IDENTITY, Quat::IDENTITY));
                                let before_doc = doc_from_transform(local_tr);
                                let drag = begin_gizmo_drag_session(
                                    sel_id,
                                    ent,
                                    &gizmo_state.hit_snapshot,
                                    axis,
                                    world_pos,
                                    world_rot,
                                    *local_tr,
                                    before_doc,
                                    parent_inv_matrix,
                                    parent_world_rot,
                                    ndc_x,
                                    ndc_y,
                                );
                                gizmo_state.drag = Some(drag);
                                gizmo_state.active_axis = Some(axis);
                                gizmo_state.hovered_axis = Some(axis);
                            }
                        }
                    }
                }
            }
            RuntimeCommand::GizmoPointerMove { ndc_x, ndc_y } => {
                let snap_enabled = gizmo_state.snap_enabled;
                if let Some(ref mut drag) = gizmo_state.drag {
                    let (next_local, world_pos, world_rot) =
                        evaluate_gizmo_drag(drag, ndc_x, ndc_y, snap_enabled);
                    let ent = drag.bevy_entity;
                    let ent_id = drag.entity_id.clone();
                    if let Ok(mut tr) = transforms.get_mut(ent) {
                        *tr = next_local;
                    }
                    gizmo_state.target_world_pos = Some(world_pos);
                    gizmo_state.target_world_rot = world_rot;
                    ev_queue
                        .outgoing
                        .push_back(RuntimeEvent::EntityTransformPreview {
                            session_id: edit_world.session_id.clone(),
                            entity_id: ent_id,
                            transform: doc_from_transform(&next_local),
                        });
                }
            }
            RuntimeCommand::GizmoPointerUp => {
                if let Some(drag) = gizmo_state.drag.take() {
                    gizmo_state.active_axis = None;
                    if drag.has_moved {
                        let final_doc = transforms
                            .get(drag.bevy_entity)
                            .map(doc_from_transform)
                            .unwrap_or_else(|_| drag.before_doc.clone());
                        ev_queue
                            .outgoing
                            .push_back(RuntimeEvent::EntityTransformCommitted {
                                session_id: edit_world.session_id.clone(),
                                entity_id: drag.entity_id.clone(),
                                before: drag.before_doc,
                                transform: final_doc,
                                transaction_id: format!("gizmo:{}", drag.entity_id),
                            });
                    }
                }
            }
            RuntimeCommand::GizmoPointerCancel => {
                if let Some(drag) = gizmo_state.drag.take() {
                    gizmo_state.active_axis = None;
                    if let Ok(mut tr) = transforms.get_mut(drag.bevy_entity) {
                        *tr = drag.start_local_transform;
                    }
                    gizmo_state.target_world_pos = Some(drag.start_world_pos);
                    gizmo_state.target_world_rot = drag.start_world_rot;
                    ev_queue
                        .outgoing
                        .push_back(RuntimeEvent::EntityTransformPreview {
                            session_id: edit_world.session_id.clone(),
                            entity_id: drag.entity_id,
                            transform: drag.before_doc,
                        });
                }
            }
            RuntimeCommand::ApplyEntityTransform {
                entity_id,
                transform,
                ..
            } => {
                let next_tr = transform_from_doc(&transform);
                // Viewport transform edit during PIE; script writes use a run-scoped command.
                if let Some(ref mut pie) = pie_slot.active {
                    if !pie.is_movable(&entity_id) {
                        pie.warn_static_move_once(&entity_id, "ApplyEntityTransform");
                    } else if let Some(&pie_ent) = pie.entity_map.get(&entity_id) {
                        let changed = if let Ok(mut tr) = transforms.get_mut(pie_ent) {
                            let diff = tr.translation.distance_squared(next_tr.translation) > 1e-10
                                || tr.rotation.dot(next_tr.rotation).abs() < 1.0 - 1e-6
                                || tr.scale.distance_squared(next_tr.scale) > 1e-10;
                            if diff {
                                *tr = next_tr;
                            }
                            diff
                        } else {
                            false
                        };
                        if changed {
                            if let Ok(mut phys) = pie.physics.write() {
                                let mut synced = HashSet::new();
                                sync_entity_subtree_physics(
                                    pie,
                                    &entity_id,
                                    &mut phys,
                                    &transforms,
                                    &pick_queries.parents,
                                    &pick_queries.children,
                                    &pick_queries.markers,
                                    true,
                                    true,
                                    &mut synced,
                                );
                            }
                        }
                    }
                }
                // Update Edit world entity when in Edit mode (or when PIE isn't active)
                if pie_slot.active.is_none() {
                    if let Some(&ent) = edit_world.entity_map.get(&entity_id) {
                        if let Ok(mut tr) = transforms.get_mut(ent) {
                            *tr = next_tr;
                        }
                    }
                }
            }
            RuntimeCommand::SelectEntity {
                session_id,
                entity_id,
            } => {
                if edit_world.session_id == session_id && edit_world.selected_entity_id != entity_id
                {
                    gizmo_state.drag = None;
                    gizmo_state.active_axis = None;
                    gizmo_state.hovered_axis = None;
                    edit_world.selected_entity_id = entity_id;
                }
            }
            RuntimeCommand::FocusEntity { entity_id } => {
                if let Some(&ent) = edit_world.entity_map.get(&entity_id) {
                    if let Ok(tr) = transforms.get(ent) {
                        if let Some(cam_ent) = edit_world.camera_entity {
                            if let Ok((_, mut orbit, _)) = cameras.get_mut(cam_ent) {
                                orbit.target = tr.translation;
                            }
                        }
                    }
                }
            }
            RuntimeCommand::OrbitCamera {
                delta_yaw,
                delta_pitch,
            } => {
                if active_viewport.target == ViewportTargetKind::Preview {
                    assets
                        .preview_camera_poses
                        .orbit(&active_viewport.id, delta_yaw, delta_pitch);
                } else if let Some(ce) = active_camera_entity(
                    &active_viewport,
                    &edit_world,
                    &pie_slot,
                    &assets.preview_world,
                ) {
                    if let Ok((_, mut orbit, _)) = cameras.get_mut(ce) {
                        orbit.orbit(delta_yaw, delta_pitch);
                    }
                }
            }
            RuntimeCommand::LookEditorCamera {
                target,
                id,
                delta_yaw,
                delta_pitch,
            } => {
                if active_viewport.target != target
                    || active_viewport.id != id
                    || (delta_yaw == 0.0 && delta_pitch == 0.0)
                {
                    continue;
                }
                match target {
                    ViewportTargetKind::Edit => {
                        if let Some(ce) = edit_world.camera_entity {
                            if let Ok((_, mut orbit, _)) = cameras.get_mut(ce) {
                                orbit.look(delta_yaw, delta_pitch);
                            }
                        }
                    }
                    ViewportTargetKind::Preview => {
                        assets
                            .preview_camera_poses
                            .look(&id, delta_yaw, delta_pitch);
                    }
                    ViewportTargetKind::Pie => (),
                }
            }
            RuntimeCommand::SetEditorCameraMovement {
                target,
                id,
                direction,
                level_forward,
            } => {
                if target != ViewportTargetKind::Pie
                    && active_viewport.target == target
                    && active_viewport.id == id
                {
                    *assets.editor_camera_movement = EditorCameraMovement {
                        direction: Vec3::from_array(direction),
                        level_forward,
                    };
                }
            }
            RuntimeCommand::PanCamera {
                delta_x,
                delta_y,
                viewport_height,
            } => {
                if delta_x == 0.0 && delta_y == 0.0 {
                    continue;
                }
                let height = viewport_height.filter(|height| height.is_finite() && *height > 0.0);
                if active_viewport.target == ViewportTargetKind::Preview {
                    let owner = &active_viewport.id;
                    let world = &assets.preview_world;
                    let root = world
                        .sessions
                        .get(owner)
                        .filter(|s| {
                            world.active_owner_id.as_deref() == Some(owner.as_str())
                                && s.mode != PreviewAssetMode::Vfx
                        })
                        .map(|s| world.pool[s.slot_index].entity);
                    assets
                        .preview_camera_poses
                        .pan(owner, delta_x, delta_y, height, |ray, far| {
                            pick_queries.surface_distance(
                                &assets.meshes,
                                root?,
                                ray,
                                (preview::PREVIEW_NEAR, far),
                            )
                        });
                } else if let Some(ce) = active_camera_entity(
                    &active_viewport,
                    &edit_world,
                    &pie_slot,
                    &assets.preview_world,
                ) {
                    if let Ok((_, mut orbit, _)) = cameras.get_mut(ce) {
                        if let (
                            ViewportTargetKind::Edit,
                            Some(height),
                            Ok(Projection::Perspective(proj)),
                        ) = (
                            active_viewport.target,
                            height,
                            pick_queries.projections.get(ce),
                        ) {
                            orbit.pan_pixels_to_surface(
                                Vec2::new(delta_x, delta_y),
                                height,
                                proj.fov,
                                |ray| {
                                    pick_queries.surface_distance(
                                        &assets.meshes,
                                        edit_world.root_entity?,
                                        ray,
                                        (proj.near, proj.far),
                                    )
                                },
                            );
                        } else {
                            orbit.pan(delta_x, delta_y);
                        }
                    }
                }
            }
            RuntimeCommand::ZoomCamera { delta } => {
                if active_viewport.target == ViewportTargetKind::Preview {
                    assets.preview_camera_poses.zoom(&active_viewport.id, delta);
                } else if let Some(ce) = active_camera_entity(
                    &active_viewport,
                    &edit_world,
                    &pie_slot,
                    &assets.preview_world,
                ) {
                    if let Ok((_, mut orbit, _)) = cameras.get_mut(ce) {
                        orbit.zoom(delta);
                    }
                }
            }
            RuntimeCommand::ResetCamera => {
                if active_viewport.target == ViewportTargetKind::Preview {
                    assets
                        .preview_camera_poses
                        .reset(&active_viewport.id, None, None);
                } else if let Some(ce) = active_camera_entity(
                    &active_viewport,
                    &edit_world,
                    &pie_slot,
                    &assets.preview_world,
                ) {
                    if let Ok((_, mut orbit, _)) = cameras.get_mut(ce) {
                        orbit.reset();
                    }
                }
            }
            RuntimeCommand::ResetPreviewCamera {
                owner_id,
                distance,
                pitch,
            } => {
                assets
                    .preview_camera_poses
                    .reset(&owner_id, distance, pitch);
            }
            RuntimeCommand::PickEntityAt {
                ndc_x,
                ndc_y,
                request_id,
            } => {
                let mut candidates = Vec::new();
                let cam_ent = active_camera_entity(
                    &active_viewport,
                    &edit_world,
                    &pie_slot,
                    &assets.preview_world,
                );
                let domain_filter = match active_viewport.target {
                    ViewportTargetKind::Edit if !edit_world.session_id.is_empty() => {
                        Some(edit_world.session_id.clone())
                    }
                    ViewportTargetKind::Pie => pie_slot
                        .active
                        .as_ref()
                        .map(|p| format!("pie:{}", p.session_id)),
                    _ => None,
                };
                if let Some(ce) = cam_ent {
                    if let Ok((cam, _, cam_gtr)) = cameras.get(ce) {
                        if let Some((screen_pos, ray)) =
                            viewport_ray_at_ndc(cam, cam_gtr, Vec2::new(ndc_x, ndc_y))
                        {
                            candidates = pick_entities_along_ray_in_domain(
                                ray,
                                &assets.meshes,
                                &pick_queries.mesh_query,
                                &pick_queries.parents,
                                &pick_queries.markers,
                                domain_filter.as_deref(),
                            );
                            if active_viewport.target == ViewportTargetKind::Edit {
                                if let Some(view) = VfxGizmoView::from_camera(cam, cam_gtr) {
                                    let mut hits = view.pick(
                                        screen_pos,
                                        ray.origin,
                                        &pick_queries.vfx_anchors,
                                        &edit_world.session_id,
                                    );
                                    if !hits.is_empty() {
                                        // These icons are drawn over opaque geometry. Match that stacking
                                        // in the pick order and only return each entity once.
                                        let owners: HashSet<_> =
                                            hits.iter().map(|h| h.entity_id.as_str()).collect();
                                        candidates
                                            .retain(|h| !owners.contains(h.entity_id.as_str()));
                                        hits.append(&mut candidates);
                                        candidates = hits;
                                    }
                                }
                            }
                        }
                    }
                }
                ev_queue.outgoing.push_back(RuntimeEvent::PickResult {
                    request_id,
                    candidates,
                });
            }
            RuntimeCommand::PickSceneDropPoint {
                session_id,
                ndc_x,
                ndc_y,
                request_id,
            } => {
                let position = (|| {
                    if active_viewport.target != ViewportTargetKind::Edit
                        || active_viewport.id != session_id
                        || edit_world.session_id != session_id
                        || pie_slot.active.is_some()
                    {
                        return None;
                    }
                    let root = edit_world.root_entity?;
                    let camera = edit_world.camera_entity?;
                    let (cam, orbit, cam_gtr) = cameras.get(camera).ok()?;
                    let Projection::Perspective(projection) =
                        pick_queries.projections.get(camera).ok()?
                    else {
                        return None;
                    };
                    let (_, ray) = viewport_ray_at_ndc(cam, cam_gtr, Vec2::new(ndc_x, ndc_y))?;
                    let forward = cam_gtr.forward();
                    // Bevy starts at the near plane; convert view depth to distance along the ray.
                    let far = (projection.far - projection.near) / ray.direction.dot(*forward);
                    pick_queries
                        .scene_drop_point(&assets.meshes, root, ray, far, orbit.target, forward)
                        .map(|point| point.to_array())
                })();
                ev_queue
                    .outgoing
                    .push_back(RuntimeEvent::SceneDropPointResult {
                        request_id,
                        position,
                    });
            }
            RuntimeCommand::SpawnPreview {
                owner_id,
                asset_kind,
                asset_path,
            } => {
                let accept_native = assets.config.accept_native_camera_input;
                let init_active = active_viewport.target == ViewportTargetKind::Preview;
                assets.preview_world.ensure_initialized(
                    &mut commands,
                    &mut assets.meshes,
                    &mut assets.images,
                    &mut assets.lfp_mats,
                    &assets.lfp_global,
                    accept_native,
                    init_active,
                );
                assets.preview_world.spawn_or_resume(
                    &mut commands,
                    &assets.asset_server,
                    &mut assets.model_cache,
                    &mut assets.meshes,
                    &mut assets.lfp_mats,
                    &assets.lfp_global,
                    &assets.vfx_state.bridge.doc_cache,
                    owner_id,
                    asset_kind,
                    asset_path,
                );
            }
            RuntimeCommand::GetClothDiagnostics { request_id } => {
                assets.cloth_diagnostics.0.push(request_id);
            }
            RuntimeCommand::ConfigureClothPreview { owner_id, cloth, physics, show_proxy, show_colliders, simulate, reset } => {
                if let Err(error) = assets.cloth_overrides.configure(owner_id, cloth, physics, show_proxy, show_colliders, simulate, reset) {
                    warn!("Invalid cloth preview: {error}");
                }
            }
            RuntimeCommand::ReleasePreview { owner_id } => {
                assets.cloth_overrides.0.remove(&owner_id);
                if active_viewport.target == ViewportTargetKind::Preview
                    && active_viewport.id == owner_id
                {
                    *assets.editor_camera_movement = Default::default();
                }
                assets.preview_camera_poses.release(&owner_id);
                assets.preview_world.release(&mut commands, &owner_id);
            }
            RuntimeCommand::SetPreviewGroundVisible { visible } => {
                assets.preview_world.ground_visible = visible;
            }
            RuntimeCommand::SeekPreview { owner_id, time_sec } => {
                if let Some((t, dur)) = assets.preview_world.seek(&owner_id, time_sec) {
                    telemetry.slots[TELEMETRY_ACTIVE_CLIP_TIME] = t;
                    telemetry.slots[TELEMETRY_ACTIVE_CLIP_DURATION] = dur;
                }
            }
            RuntimeCommand::SetPreviewModel {
                owner_id,
                model_path,
                root_bone,
            } => {
                assets.preview_world.set_preview_model(
                    &mut commands,
                    &assets.asset_server,
                    &mut assets.model_cache,
                    &mut assets.meshes,
                    &mut assets.std_mats,
                    &owner_id,
                    model_path,
                    root_bone,
                );
            }
            RuntimeCommand::SetAnimationPreview { owner_id, clip } => {
                assets.preview_world.set_animation_preview(
                    &mut commands,
                    &assets.asset_server,
                    &owner_id,
                    clip,
                );
            }
            RuntimeCommand::SetPreviewActors {
                owner_id,
                actors,
                time_sec,
            } => {
                assets.preview_world.set_preview_actors(
                    &mut commands,
                    &assets.asset_server,
                    &owner_id,
                    actors,
                    time_sec,
                );
            }
            RuntimeCommand::SetActiveViewport { target, id } => {
                if target == ViewportTargetKind::Preview {
                    let accept_native = assets.config.accept_native_camera_input;
                    assets.preview_world.ensure_initialized(
                        &mut commands,
                        &mut assets.meshes,
                        &mut assets.images,
                        &mut assets.lfp_mats,
                        &assets.lfp_global,
                        accept_native,
                        true,
                    );
                }
                if active_viewport.target != target || active_viewport.id != id {
                    *assets.editor_camera_movement = Default::default();
                    active_viewport.target = target;
                    active_viewport.id = id;
                }
                let edit_active = target == ViewportTargetKind::Edit;
                let pie_active = target == ViewportTargetKind::Pie;
                let preview_active = target == ViewportTargetKind::Preview;
                if let Some(c) = edit_world.camera_entity {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(c) {
                        cam.is_active = edit_active;
                    }
                }
                if let Some(ref pie) = pie_slot.active {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(pie.camera_entity) {
                        cam.is_active = pie_active;
                    }
                }
                if let Some(c) = assets.preview_world.camera_entity {
                    if let Ok((mut cam, _, _)) = cameras.get_mut(c) {
                        cam.is_active = preview_active;
                    }
                }
            }
            RuntimeCommand::InvalidateAsset { asset_path } => {
                if let Some(ref mut pie) = pie_slot.active {
                    let is_live_hot_reload_only = asset_path.ends_with(".wesl")
                        || asset_path.ends_with(".dmesh.json")
                        || asset_path.ends_with(".dphysics.json")
                        || asset_path.ends_with(dojo_schema::surface::MATERIAL_EXTENSION);
                    if is_live_hot_reload_only {
                        assets.asset_server.reload(asset_path);
                    } else {
                        // Never evict live PIE clips, motion caches, or model handles out from under
                        // an active PIE run; flush cleanly on ExitPlayMode instead.
                        if !pie.deferred_asset_invalidations.contains(&asset_path) {
                            pie.deferred_asset_invalidations.push(asset_path);
                        }
                    }
                } else {
                    apply_asset_invalidation(&mut assets, &asset_path);
                }
            }
        }
    }
}

#[derive(Default)]
struct ModelLoadTracker {
    last_pending: usize,
    last_active_path: Option<String>,
}

/// Tracks pending `ModelMeshMeta` / `WorldAssetRoot` entities and emits `RuntimeEvent::ModelLoadStatus`
/// strictly on state transitions. Zero-cost steady state once all spawned models carry `ModelMeshReady`.
fn track_model_load_status(
    mut commands: Commands,
    asset_server: Res<AssetServer>,
    mut ev_queue: ResMut<RuntimeEventQueue>,
    mut tracker: Local<ModelLoadTracker>,
    pending_models: Query<(Entity, &ModelMeshMeta, &WorldAssetRoot), Without<ModelMeshReady>>,
) {
    let mut pending = 0usize;
    let mut active_path: Option<String> = None;
    let mut failed_path: Option<String> = None;
    let mut failed_error: Option<String> = None;

    for (entity, meta, scene_root) in &pending_models {
        let load_failed = matches!(
            asset_server.get_load_state(scene_root.0.id()),
            Some(bevy::asset::LoadState::Failed(_))
        ) || matches!(
            asset_server.get_recursive_dependency_load_state(scene_root.0.id()),
            Some(bevy::asset::RecursiveDependencyLoadState::Failed(_))
        );
        if load_failed {
            commands.entity(entity).insert(ModelMeshReady);
            if failed_path.is_none() {
                let err_msg = match asset_server.get_recursive_dependency_load_state(scene_root.0.id()) {
                    Some(bevy::asset::RecursiveDependencyLoadState::Failed(err)) => err.to_string(),
                    _ => match asset_server.get_load_state(scene_root.0.id()) {
                        Some(bevy::asset::LoadState::Failed(err)) => err.to_string(),
                        _ => "Unknown glTF load error".to_string(),
                    },
                };
                warn!("Dojo glTF load failed '{}': {}", meta.asset_path, err_msg);
                failed_path = Some(meta.asset_path.clone());
                failed_error = Some(err_msg);
            }
            continue;
        }
        pending += 1;
        if active_path.is_none() {
            active_path = Some(meta.asset_path.clone());
        }
    }

    if pending != tracker.last_pending
        || active_path != tracker.last_active_path
        || failed_path.is_some()
    {
        tracker.last_pending = pending;
        tracker.last_active_path = active_path.clone();
        ev_queue.outgoing.push_back(RuntimeEvent::ModelLoadStatus {
            pending,
            active_path,
            failed_path,
            error: failed_error,
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_pie_world_transform(
    entity: Entity,
    transforms: &Query<&mut Transform, With<DojoEntityMarker>>,
    parents: &Query<&ChildOf>,
) -> Option<Transform> {
    let mut world = *transforms.get(entity).ok()?;
    for ancestor in parents.iter_ancestors(entity) {
        if let Ok(parent_tr) = transforms.get(ancestor) {
            world = parent_tr.mul_transform(world);
        }
    }
    Some(world)
}

fn parent_world_transform(
    entity: Entity,
    transforms: &Query<&mut Transform, With<DojoEntityMarker>>,
    parents: &Query<&ChildOf>,
) -> Option<Transform> {
    let parent_ent = parents.get(entity).ok()?.parent();
    compute_pie_world_transform(parent_ent, transforms, parents)
}

fn world_delta_to_parent_local(
    entity: Entity,
    world_delta: Vec3,
    transforms: &Query<&mut Transform, With<DojoEntityMarker>>,
    parents: &Query<&ChildOf>,
) -> Vec3 {
    let Some(pw) = parent_world_transform(entity, transforms, parents) else {
        return world_delta;
    };
    let inv_rot = pw.rotation.inverse();
    let d = inv_rot * world_delta;
    Vec3::new(
        if pw.scale.x.abs() > 1e-6 { d.x / pw.scale.x } else { d.x },
        if pw.scale.y.abs() > 1e-6 { d.y / pw.scale.y } else { d.y },
        if pw.scale.z.abs() > 1e-6 { d.z / pw.scale.z } else { d.z },
    )
}

fn world_pose_to_parent_local(
    entity: Entity,
    world_pos: Vec3,
    world_rot: Quat,
    transforms: &Query<&mut Transform, With<DojoEntityMarker>>,
    parents: &Query<&ChildOf>,
) -> (Vec3, Quat) {
    let Some(pw) = parent_world_transform(entity, transforms, parents) else {
        return (world_pos, world_rot);
    };
    let inv_rot = pw.rotation.inverse();
    let unscaled = inv_rot * (world_pos - pw.translation);
    let local_pos = Vec3::new(
        if pw.scale.x.abs() > 1e-6 { unscaled.x / pw.scale.x } else { unscaled.x },
        if pw.scale.y.abs() > 1e-6 { unscaled.y / pw.scale.y } else { unscaled.y },
        if pw.scale.z.abs() > 1e-6 { unscaled.z / pw.scale.z } else { unscaled.z },
    );
    let local_rot = (inv_rot * world_rot).normalize();
    (local_pos, local_rot)
}

#[allow(clippy::too_many_arguments)]
fn sync_entity_subtree_physics(
    pie: &PieRuntimeState,
    root_entity_id: &str,
    phys: &mut PhysicsWorld,
    transforms: &Query<&mut Transform, With<DojoEntityMarker>>,
    parents: &Query<&ChildOf>,
    children_q: &Query<&Children>,
    markers_q: &Query<&DojoEntityMarker>,
    immediate: bool,
    include_root: bool,
    synced_ids: &mut HashSet<String>,
) {
    let Some(&root_ent) = pie.entity_map.get(root_entity_id) else {
        return;
    };
    let mut stack = Vec::new();
    if include_root {
        stack.push(root_ent);
    } else if let Ok(children) = children_q.get(root_ent) {
        for child in children.iter() {
            if markers_q.contains(child) {
                stack.push(child);
            }
        }
    }
    while let Some(ent) = stack.pop() {
        if let Ok(marker) = markers_q.get(ent) {
            if synced_ids.insert(marker.entity_id.clone())
                && pie.is_movable(&marker.entity_id)
                && pie.player_entity_id.as_deref() != Some(marker.entity_id.as_str())
                && phys.get_entity_physics(&marker.entity_id).is_some()
            {
                if let Some(world) = compute_pie_world_transform(ent, transforms, parents) {
                    phys.sync_movable_transform(
                        &marker.entity_id,
                        world.translation,
                        world.rotation,
                        world.scale,
                        immediate,
                    );
                }
            }
        }
        if let Ok(children) = children_q.get(ent) {
            for child in children.iter() {
                if markers_q.contains(child) {
                    stack.push(child);
                }
            }
        }
    }
}

fn flush_dirty_pie_physics_transforms(
    pie: &mut PieRuntimeState,
    transforms: &Query<&mut Transform, With<DojoEntityMarker>>,
    parents: &Query<&ChildOf>,
    children_q: &Query<&Children>,
    markers_q: &Query<&DojoEntityMarker>,
    immediate: bool,
) {
    if pie.dirty_physics_transforms.is_empty() {
        return;
    }
    let dirty_ids: Vec<String> = pie.dirty_physics_transforms.drain().collect();
    if let Ok(mut phys) = pie.physics.write() {
        let mut synced_ids = HashSet::with_capacity(dirty_ids.len());
        for eid in &dirty_ids {
            sync_entity_subtree_physics(
                pie,
                eid,
                &mut phys,
                transforms,
                parents,
                children_q,
                markers_q,
                immediate,
                true,
                &mut synced_ids,
            );
        }
    }
}

fn is_effectively_enabled_in_meta(
    entity_id: &str,
    by_id: &HashMap<&str, (Option<&str>, bool)>,
    depth: usize,
) -> bool {
    let Some(&(parent_id, own_enabled)) = by_id.get(entity_id) else {
        return true;
    };
    if !own_enabled {
        return false;
    }
    if depth < 32 {
        if let Some(pid) = parent_id {
            return is_effectively_enabled_in_meta(pid, by_id, depth + 1);
        }
    }
    true
}

fn apply_pie_entity_enabled(
    pie: &mut PieRuntimeState,
    entity_id: &str,
    enabled: bool,
    commands: &mut Commands,
    children_q: &Query<&Children>,
    markers_q: &Query<&DojoEntityMarker>,
) {
    for snap in &mut pie.entity_meta {
        if snap.id == entity_id {
            snap.enabled = enabled;
            break;
        }
    }
    let Some(&ent) = pie.entity_map.get(entity_id) else {
        if let Ok(mut phys) = pie.physics.write() {
            phys.set_entity_enabled(entity_id, enabled);
        }
        return;
    };
    commands.entity(ent).insert(if enabled {
        Visibility::Inherited
    } else {
        Visibility::Hidden
    });
    let mut subtree_ids = Vec::new();
    let mut stack = vec![ent];
    while let Some(cur) = stack.pop() {
        if let Ok(marker) = markers_q.get(cur) {
            subtree_ids.push(marker.entity_id.clone());
        }
        if let Ok(children) = children_q.get(cur) {
            for child in children.iter() {
                if markers_q.contains(child) {
                    stack.push(child);
                }
            }
        }
    }
    let by_id: HashMap<&str, (Option<&str>, bool)> = if enabled {
        pie.entity_meta
            .iter()
            .map(|s| (s.id.as_str(), (s.parent_id.as_deref(), s.enabled)))
            .collect()
    } else {
        HashMap::new()
    };
    if let Ok(mut phys) = pie.physics.write() {
        for sub_id in subtree_ids {
            let eff = if enabled {
                is_effectively_enabled_in_meta(&sub_id, &by_id, 0)
            } else {
                false
            };
            phys.set_entity_enabled(&sub_id, eff);
        }
    }
}

const PIE_CAMERA_PIVOT_OFFSET: Vec3 = Vec3::new(0.0, 1.35, 0.0);

/// Play-mode follow camera. Positive pitch looks down. Wheel dolly stays inside
/// the authored distance range; mouse orbit cannot change the pitch.
#[derive(Clone, Copy, Debug)]
struct PieFollowCamera {
    pitch: f32,
    distance: f32,
    min_distance: f32,
    max_distance: f32,
    height_offset: f32,
    fov_deg: f32,
}

impl Default for PieFollowCamera {
    fn default() -> Self {
        Self {
            pitch: 45.0_f32.to_radians(),
            distance: 20.0,
            min_distance: 16.0,
            max_distance: 24.0,
            height_offset: PIE_CAMERA_PIVOT_OFFSET.y,
            fov_deg: 40.0,
        }
    }
}

impl PieFollowCamera {
    fn from_component(comp: &dojo_schema::ComponentDoc) -> Self {
        let fallback = Self::default();
        let mut min_distance = finite_positive(
            comp.prop_f32("minDistance", fallback.min_distance),
            fallback.min_distance,
        );
        let mut max_distance = finite_positive(
            comp.prop_f32("maxDistance", fallback.max_distance),
            fallback.max_distance,
        );
        if min_distance > max_distance {
            std::mem::swap(&mut min_distance, &mut max_distance);
        }
        let distance =
            finite_positive(comp.prop_f32("distance", fallback.distance), fallback.distance)
                .clamp(min_distance, max_distance);
        let pitch_deg = comp.prop_f32("pitchDeg", 45.0);
        let pitch_deg = if pitch_deg.is_finite() { pitch_deg } else { 45.0 };
        let height_offset = comp.prop_f32("heightOffset", fallback.height_offset);
        let height_offset = if height_offset.is_finite() {
            height_offset.clamp(-2.0, 5.0)
        } else {
            fallback.height_offset
        };
        let fov_deg = comp.prop_f32("fov", fallback.fov_deg);
        let fov_deg = if fov_deg.is_finite() {
            fov_deg.clamp(20.0, 110.0)
        } else {
            fallback.fov_deg
        };
        Self {
            pitch: pitch_deg.clamp(5.0, 80.0).to_radians(),
            distance,
            min_distance,
            max_distance,
            height_offset,
            fov_deg,
        }
    }
}

fn finite_positive(value: f32, fallback: f32) -> f32 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        fallback
    }
}

fn resolve_pie_follow_camera(
    entities: &[dojo_schema::ResolvedEntityDoc],
    player_id: Option<&str>,
) -> PieFollowCamera {
    let mut fallback = None;
    let mut on_player = None;
    for resolved in entities {
        let entity = &resolved.entity;
        for comp in &entity.components {
            if !comp.enabled || comp.kind != "springArmCamera" {
                continue;
            }
            let on_this_player = player_id == Some(entity.id.as_str());
            if !on_this_player && !comp.prop_bool("isMainCamera", true) {
                continue;
            }
            let settings = PieFollowCamera::from_component(comp);
            if on_this_player {
                on_player = Some(settings);
            } else if fallback.is_none() {
                fallback = Some(settings);
            }
        }
    }
    on_player.or(fallback).unwrap_or_default()
}

fn step_pie_kinematic_gravity(
    pie: &mut PieRuntimeState,
    dt: f32,
    transforms: &mut Query<&mut Transform, With<DojoEntityMarker>>,
    parents: &Query<&ChildOf>,
) {
    const PROBE_START_UP: f32 = 0.45;
    const GROUND_STICK_DIST: f32 = 0.18;
    const MAX_GROUND_STEP_UP: f32 = 0.35;
    const MAX_AIR_SNAP_UP: f32 = 0.15;
    const MAX_FALL_SPEED: f32 = 32.0;

    if pie.kinematic_gravity.is_empty() || dt <= 0.0 {
        return;
    }

    let PieRuntimeState {
        kinematic_gravity,
        entity_map,
        entity_mobility,
        active_impulses,
        dirty_physics_transforms,
        runtime_moved_entities,
        physics,
        ..
    } = pie;

    let Ok(phys) = physics.read() else {
        return;
    };
    let gravity_y = phys.gravity.y;

    for entry in kinematic_gravity.iter_mut() {
        if entity_mobility.get(&entry.entity_id).copied() != Some(EntityMobility::Movable)
            || entry.gravity_scale.abs() < 1e-5
        {
            continue;
        }
        let Some(&ent) = entity_map.get(&entry.entity_id) else {
            continue;
        };
        let phys_handle = phys.get_entity_physics(&entry.entity_id);
        if phys_handle.is_some() && !phys.is_entity_enabled(&entry.entity_id) {
            entry.vy = 0.0;
            entry.grounded = false;
            entry.supported_by_dynamic = false;
            entry.last_world_pos = Vec3::splat(f32::NAN);
            continue;
        }
        if active_impulses
            .iter()
            .any(|imp| imp.entity_id == entry.entity_id && imp.vel.y > 0.05)
        {
            entry.vy = 0.0;
            entry.grounded = false;
            entry.supported_by_dynamic = false;
            entry.last_world_pos = Vec3::splat(f32::NAN);
            continue;
        }

        let Some(world_tr) = compute_pie_world_transform(ent, transforms, parents) else {
            continue;
        };
        let world_pos = world_tr.translation;

        if entry.grounded
            && !entry.supported_by_dynamic
            && entry.last_world_pos.is_finite()
            && world_pos.distance_squared(entry.last_world_pos) < 1e-8
        {
            continue;
        }
        if entry.grounded
            && entry.last_world_pos.is_finite()
            && world_pos.y > entry.last_world_pos.y + 0.05
        {
            entry.grounded = false;
            entry.vy = 0.0;
            entry.supported_by_dynamic = false;
        }

        let bottom_local_y = phys.collider_bottom_local_y(&entry.entity_id).unwrap_or(0.0);
        let foot_y = world_pos.y + bottom_local_y;
        let exclude = phys_handle.map(|h| h.collider_handle);
        let mut target_y = world_pos.y;

        if entry.grounded {
            let origin = Vec3::new(world_pos.x, foot_y + PROBE_START_UP, world_pos.z);
            if let Some(hit) =
                phys.cast_ground_ray(origin, PROBE_START_UP + GROUND_STICK_DIST, exclude)
            {
                if hit.toi > 1e-4 && hit.point_y <= foot_y + MAX_GROUND_STEP_UP {
                    target_y = hit.point_y - bottom_local_y;
                    entry.vy = 0.0;
                    entry.supported_by_dynamic = hit.is_dynamic_surface;
                } else {
                    entry.grounded = false;
                    entry.supported_by_dynamic = false;
                }
            } else {
                entry.grounded = false;
                entry.supported_by_dynamic = false;
            }
        }

        if !entry.grounded {
            entry.vy = (entry.vy + gravity_y * entry.gravity_scale * dt)
                .clamp(-MAX_FALL_SPEED, MAX_FALL_SPEED);
            let fall_dist = (-entry.vy * dt).max(0.0);
            let origin = Vec3::new(world_pos.x, foot_y + PROBE_START_UP, world_pos.z);
            if let Some(hit) =
                phys.cast_ground_ray(origin, PROBE_START_UP + fall_dist + 0.02, exclude)
            {
                if hit.toi > 1e-4
                    && hit.point_y <= foot_y + MAX_AIR_SNAP_UP
                    && (foot_y - fall_dist) <= hit.point_y + 0.005
                {
                    target_y = hit.point_y - bottom_local_y;
                    entry.vy = 0.0;
                    entry.grounded = true;
                    entry.supported_by_dynamic = hit.is_dynamic_surface;
                } else {
                    target_y = world_pos.y + entry.vy * dt;
                }
            } else {
                target_y = world_pos.y + entry.vy * dt;
            }
        }

        let dy = target_y - world_pos.y;
        if dy.abs() > 1e-5 {
            let local_delta =
                world_delta_to_parent_local(ent, Vec3::new(0.0, dy, 0.0), transforms, parents);
            if let Ok(mut tr) = transforms.get_mut(ent) {
                tr.translation += local_delta;
                dirty_physics_transforms.insert(entry.entity_id.clone());
                runtime_moved_entities.insert(entry.entity_id.clone());
            }
            entry.last_world_pos = Vec3::new(world_pos.x, target_y, world_pos.z);
        } else {
            entry.last_world_pos = world_pos;
        }
    }
}

#[derive(bevy::ecs::system::SystemParam)]
struct PieDynamicsInputs<'w, 's> {
    cloth_models: Query<'w, 's, &'static cloth::ClothModelSource>,
    cloth_metas: Res<'w, Assets<cloth::ModelSidecar>>,
    cloth_assets: Res<'w, Assets<cloth::ClothAsset>>,
    body_physics: Res<'w, Assets<cloth::PhysicsBodyAsset>>,
    wind_zones: Query<
        'w,
        's,
        (
            &'static DojoEntityMarker,
            &'static dojo_render::WindZoneComponent,
            &'static GlobalTransform,
            &'static InheritedVisibility,
        ),
    >,
    parents: Query<'w, 's, &'static ChildOf>,
    markers: Query<'w, 's, &'static DojoEntityMarker>,
    skinned_visibility: Query<
        'w,
        's,
        &'static ViewVisibility,
        With<bevy::mesh::skinning::SkinnedMesh>,
    >,
    wind_scratch: Local<'s, Vec<dojo_anim::BoneDynamicsWind>>,
    pending_surface: Option<ResMut<'w, PendingSurfaceFieldWrites>>,
    script_ui: Option<ResMut<'w, script_ui::ScriptUiRuntime>>,
    hud_input: Option<ResMut<'w, player_hud::HudVirtualInput>>,
    player_hud: Option<Res<'w, player_hud::PiePlayerHudRuntime>>,
    mouse_buttons: Option<Res<'w, ButtonInput<MouseButton>>>,
    cmd_queue: Option<ResMut<'w, RuntimeCommandQueue>>,
    shader_time: Option<Res<'w, Time>>,
    runtime_config: Option<Res<'w, DojoRuntimeConfig>>,
}

fn log_script_console_entry(entry: &dojo_script_abi::ScriptConsoleEntry) {
    let prefix = match (&entry.entity_id, &entry.script_path) {
        (Some(eid), Some(sp)) => format!("[Script {eid} @ {sp}]"),
        (Some(eid), None) => format!("[Script {eid}]"),
        (None, Some(sp)) => format!("[Script {sp}]"),
        (None, None) => "[Script]".to_string(),
    };
    match entry.level.as_str() {
        "error" => error!("{prefix} {}", entry.message),
        "warn" | "warning" => warn!("{prefix} {}", entry.message),
        _ => info!("{prefix} {}", entry.message),
    }
}

fn collect_native_script_keys(
    keys: &ButtonInput<KeyCode>,
    mouse_buttons: Option<&ButtonInput<MouseButton>>,
    hud_down: &[String],
    hud_pressed: &[String],
) -> (Vec<String>, Vec<String>) {
    const KEY_MAP: &[(KeyCode, &str)] = &[
        (KeyCode::KeyA, "KeyA"),
        (KeyCode::KeyB, "KeyB"),
        (KeyCode::KeyC, "KeyC"),
        (KeyCode::KeyD, "KeyD"),
        (KeyCode::KeyE, "KeyE"),
        (KeyCode::KeyF, "KeyF"),
        (KeyCode::KeyG, "KeyG"),
        (KeyCode::KeyH, "KeyH"),
        (KeyCode::KeyI, "KeyI"),
        (KeyCode::KeyJ, "KeyJ"),
        (KeyCode::KeyK, "KeyK"),
        (KeyCode::KeyL, "KeyL"),
        (KeyCode::KeyM, "KeyM"),
        (KeyCode::KeyN, "KeyN"),
        (KeyCode::KeyO, "KeyO"),
        (KeyCode::KeyP, "KeyP"),
        (KeyCode::KeyQ, "KeyQ"),
        (KeyCode::KeyR, "KeyR"),
        (KeyCode::KeyS, "KeyS"),
        (KeyCode::KeyT, "KeyT"),
        (KeyCode::KeyU, "KeyU"),
        (KeyCode::KeyV, "KeyV"),
        (KeyCode::KeyW, "KeyW"),
        (KeyCode::KeyX, "KeyX"),
        (KeyCode::KeyY, "KeyY"),
        (KeyCode::KeyZ, "KeyZ"),
        (KeyCode::Digit0, "Digit0"),
        (KeyCode::Digit1, "Digit1"),
        (KeyCode::Digit2, "Digit2"),
        (KeyCode::Digit3, "Digit3"),
        (KeyCode::Digit4, "Digit4"),
        (KeyCode::Digit5, "Digit5"),
        (KeyCode::Digit6, "Digit6"),
        (KeyCode::Digit7, "Digit7"),
        (KeyCode::Digit8, "Digit8"),
        (KeyCode::Digit9, "Digit9"),
        (KeyCode::Space, "Space"),
        (KeyCode::ShiftLeft, "ShiftLeft"),
        (KeyCode::ShiftRight, "ShiftRight"),
        (KeyCode::ControlLeft, "ControlLeft"),
        (KeyCode::ControlRight, "ControlRight"),
        (KeyCode::AltLeft, "AltLeft"),
        (KeyCode::AltRight, "AltRight"),
        (KeyCode::Tab, "Tab"),
        (KeyCode::Escape, "Escape"),
        (KeyCode::Enter, "Enter"),
        (KeyCode::ArrowUp, "ArrowUp"),
        (KeyCode::ArrowDown, "ArrowDown"),
        (KeyCode::ArrowLeft, "ArrowLeft"),
        (KeyCode::ArrowRight, "ArrowRight"),
    ];
    let mut down: Vec<String> = hud_down.to_vec();
    let mut pressed: Vec<String> = hud_pressed.to_vec();
    let push_unique = |vec: &mut Vec<String>, code: &str| {
        if !vec.iter().any(|existing| existing == code) {
            vec.push(code.to_string());
        }
    };
    for &(kc, name) in KEY_MAP {
        if keys.pressed(kc) {
            push_unique(&mut down, name);
        }
        if keys.just_pressed(kc) {
            push_unique(&mut pressed, name);
        }
    }
    if let Some(mb) = mouse_buttons {
        if mb.pressed(MouseButton::Left) {
            push_unique(&mut down, "MouseLeft");
        }
        if mb.just_pressed(MouseButton::Left) {
            push_unique(&mut pressed, "MouseLeft");
        }
        if mb.pressed(MouseButton::Right) {
            push_unique(&mut down, "MouseRight");
        }
        if mb.just_pressed(MouseButton::Right) {
            push_unique(&mut pressed, "MouseRight");
        }
    }
    (down, pressed)
}

fn step_pie_world(
    mut commands: Commands,
    time: Res<Time<Real>>,
    keys: Res<ButtonInput<KeyCode>>,
    motion_bank: Res<MotionAssetBank>,
    mm_cache: Res<MotionMatchingCacheRes>,
    mut web_input: ResMut<WebInputState>,
    mut pie_slot: ResMut<PieWorldSlot>,
    mut ev_queue: ResMut<RuntimeEventQueue>,
    mut telemetry: ResMut<TelemetryBuffer>,
    mut vfx_state: ResMut<VfxRenderSystemState>,
    mut cameras: Query<(&mut DojoOrbitCamera, Option<&Camera>)>,
    mut transforms: Query<&mut Transform, With<DojoEntityMarker>>,
    mut bone_transforms: Query<&mut Transform, Without<DojoEntityMarker>>,
    children_q: Query<&Children>,
    names_q: Query<&Name>,
    mut dyn_inputs: PieDynamicsInputs,
) {
    let Some(ref mut pie) = pie_slot.active else {
        return;
    };
    pie.active_step_dt = None;
    if pie.browser_scripts.as_ref().is_some_and(|host| !host.ready) {
        return;
    }

    let dt = if let Some(step_dt) = pie.pending_step_dt.take() {
        pie.active_step_dt = Some(step_dt);
        step_dt
    } else if pie.paused {
        // Apply immediate first-frame bone poses if a clip was started/stopped while paused.
        if !pie.entity_anims.is_empty()
            && pie.entity_anims.values().any(|anim| anim.needs_pose_sync)
        {
            let mut bone_cache_guard = pie.bone_poses.write().ok();
            let mut discarded_events = Vec::new();
            for anim in pie.entity_anims.values_mut() {
                if !anim.needs_pose_sync {
                    continue;
                }
                let world_tr = compute_pie_world_transform(
                    anim.root_entity,
                    &transforms,
                    &dyn_inputs.parents,
                )
                .unwrap_or_default();
                anim.step(
                    0.0,
                    glam::Vec3::new(
                        world_tr.translation.x,
                        world_tr.translation.y,
                        world_tr.translation.z,
                    ),
                    glam::Quat::from_xyzw(
                        world_tr.rotation.x,
                        world_tr.rotation.y,
                        world_tr.rotation.z,
                        world_tr.rotation.w,
                    ),
                    glam::Vec3::new(world_tr.scale.x, world_tr.scale.y, world_tr.scale.z),
                    entity_anim::SkeletalSignificance::VisibleNear,
                    &motion_bank,
                    &children_q,
                    &names_q,
                    &dyn_inputs.parents,
                    &dyn_inputs.skinned_visibility,
                    &mut bone_transforms,
                    &transforms,
                    &mut discarded_events,
                    bone_cache_guard.as_deref_mut(),
                );
            }
        }
        return;
    } else {
        (time.delta_secs() * pie.time_scale).min(1.0 / 20.0)
    };
    if dt <= 0.0 {
        return;
    }
    pie.elapsed_time += dt;
    telemetry.slots[TELEMETRY_PIE_ELAPSED_TIME] = pie.elapsed_time;

    // Merge native Bevy keyboard state with browser WASM `WebInputState`
    let web_pressed = web_input.take_pressed_mask();
    let (web_orbit_yaw, web_orbit_pitch, web_zoom) = web_input.take_camera_deltas();
    if web_orbit_yaw != 0.0 || web_orbit_pitch != 0.0 || web_zoom != 0.0 {
        if let Ok((mut orbit, _)) = cameras.get_mut(pie.camera_entity) {
            if web_orbit_yaw != 0.0 || web_orbit_pitch != 0.0 {
                orbit.orbit(web_orbit_yaw, web_orbit_pitch);
            }
            if web_zoom != 0.0 {
                orbit.zoom(web_zoom);
            }
        }
    }

    let ui_input_captured_now = dyn_inputs
        .script_ui
        .as_deref()
        .is_some_and(|ui| ui.is_input_captured());
    let ui_touch_layout = dyn_inputs
        .player_hud
        .as_deref()
        .is_some_and(|hud| hud.is_mobile_mode());

    let hud_joy_active = dyn_inputs
        .hud_input
        .as_deref()
        .is_some_and(|h| h.is_joystick_active());
    let hud_move_axis = dyn_inputs
        .hud_input
        .as_deref()
        .map_or(Vec2::ZERO, |h| h.move_axis);
    let hud_keys_down = dyn_inputs
        .hud_input
        .as_deref()
        .map(|h| h.keys_down_list())
        .unwrap_or_default();
    let hud_keys_pressed = dyn_inputs
        .hud_input
        .as_deref_mut()
        .map(|h| h.take_just_pressed())
        .unwrap_or_default();
    let hud_space_pressed = hud_keys_pressed.iter().any(|k| k == "Space");

    let mut axis_x = if hud_joy_active {
        hud_move_axis.x
    } else {
        web_input.frame.move_axis_x
    };
    let mut axis_z = if hud_joy_active {
        hud_move_axis.y
    } else {
        web_input.frame.move_axis_y
    };
    if !hud_joy_active {
        if keys.pressed(KeyCode::KeyW) || keys.pressed(KeyCode::ArrowUp) {
            axis_z += 1.0;
        }
        if keys.pressed(KeyCode::KeyS) || keys.pressed(KeyCode::ArrowDown) {
            axis_z -= 1.0;
        }
        if keys.pressed(KeyCode::KeyD) || keys.pressed(KeyCode::ArrowRight) {
            axis_x += 1.0;
        }
        if keys.pressed(KeyCode::KeyA) || keys.pressed(KeyCode::ArrowLeft) {
            axis_x -= 1.0;
        }
    }
    if ui_input_captured_now {
        axis_x = 0.0;
        axis_z = 0.0;
    }
    axis_x = axis_x.clamp(-1.0, 1.0);
    axis_z = axis_z.clamp(-1.0, 1.0);

    let sprint = !ui_input_captured_now
        && (keys.pressed(KeyCode::ShiftLeft)
            || keys.pressed(KeyCode::ShiftRight)
            || (web_input.frame.keys_down_mask & INPUT_KEY_SPRINT) != 0);
    let walk = !ui_input_captured_now
        && (keys.pressed(KeyCode::AltLeft)
            || keys.pressed(KeyCode::AltRight)
            || keys.pressed(KeyCode::ControlLeft)
            || keys.pressed(KeyCode::ControlRight)
            || (web_input.frame.keys_down_mask & INPUT_KEY_WALK) != 0);
    let jump = !ui_input_captured_now
        && pie.space_jump_enabled
        && (keys.just_pressed(KeyCode::Space)
            || (web_pressed & INPUT_KEY_JUMP) != 0
            || hud_space_pressed);
    let crouch_toggled = !ui_input_captured_now
        && (keys.just_pressed(KeyCode::KeyC) || (web_pressed & INPUT_KEY_CROUCH) != 0);
    let strafe_toggled = !ui_input_captured_now
        && (keys.just_pressed(KeyCode::KeyT) || (web_pressed & INPUT_KEY_STRAFE_TOGGLE) != 0);

    let cam_yaw = cameras
        .get(pie.camera_entity)
        .map(|(orbit, _)| orbit.yaw)
        .unwrap_or(std::f32::consts::PI);

    let fwd = Vec3::new(-cam_yaw.sin(), 0.0, -cam_yaw.cos());
    let right = Vec3::new(cam_yaw.cos(), 0.0, -cam_yaw.sin());
    let mut move_dir = fwd * axis_z + right * axis_x;
    if move_dir.length_squared() > 1.0 {
        move_dir = move_dir.normalize();
    }

    // 1. Step embedded native ScriptVm with latest movable entity snapshots & trigger events
    let script_muts = if let Some(ref vm_lock) = pie.script_vm {
        let _span = bevy::log::tracing::info_span!("pie_native_scripts").entered();
        for &idx in &pie.movable_meta_indices {
            if let Some(snap) = pie.entity_meta.get_mut(idx) {
                if let Some(&ent) = pie.entity_map.get(&snap.id) {
                    if let Ok(tr) = transforms.get(ent) {
                        snap.position = tr.translation.to_array();
                        snap.quaternion = tr.rotation.to_array();
                        snap.scale = tr.scale.to_array();
                    }
                }
            }
        }
        let script_triggers: Vec<ScriptTriggerEvent> = pie
            .trigger_events_scratch
            .iter()
            .map(|ev| ScriptTriggerEvent {
                kind: match ev.kind {
                    TriggerEventKind::Enter => "enter".to_string(),
                    TriggerEventKind::Exit => "exit".to_string(),
                },
                trigger_entity_id: ev.trigger_entity_id.clone(),
                other_entity_id: ev.other_entity_id.clone(),
            })
            .collect();
        let ui_events = dyn_inputs
            .script_ui
            .as_deref_mut()
            .map(|ui| ui.take_events())
            .unwrap_or_default();
        let ui_pointer = dyn_inputs
            .script_ui
            .as_deref()
            .and_then(|ui| ui.pointer_state());
        let ui_input_captured = dyn_inputs
            .script_ui
            .as_deref()
            .is_some_and(|ui| ui.is_input_captured());
        let (keys_down, keys_pressed) = if ui_input_captured {
            (Vec::new(), Vec::new())
        } else {
            collect_native_script_keys(
                &keys,
                dyn_inputs.mouse_buttons.as_deref(),
                &hud_keys_down,
                &hud_keys_pressed,
            )
        };
        let player_y = pie
            .player_cc
            .as_ref()
            .map(|cc| cc.position.y)
            .unwrap_or(0.0);
        let aim_world_pos = cameras
            .get(pie.camera_entity)
            .ok()
            .and_then(|(orbit, cam_opt)| {
                let cam = cam_opt?;
                let gtr = GlobalTransform::from(orbit.compute_transform());
                let ndc = if let Some([px, py, vw, vh]) = ui_pointer {
                    if vw > 1.0 && vh > 1.0 {
                        Vec2::new((px / vw) * 2.0 - 1.0, 1.0 - (py / vh) * 2.0)
                    } else {
                        Vec2::ZERO
                    }
                } else {
                    Vec2::new(web_input.frame.pointer_x, web_input.frame.pointer_y)
                };
                if !ndc.x.is_finite() || !ndc.y.is_finite() {
                    return None;
                }
                let (_, ray) = viewport_ray_at_ndc(cam, &gtr, ndc)?;
                let denom = ray.direction.y;
                if denom.abs() < 1e-4 {
                    return None;
                }
                let t = (player_y - ray.origin.y) / denom;
                if t > 0.0 && t < 500.0 {
                    Some(ray.get_point(t).to_array())
                } else {
                    None
                }
            });
        let action_state = pie.player_anim.as_mut().and_then(|a| a.take_action_status());
        let entity_anim_events = std::mem::take(&mut pie.entity_anim_events_scratch);
        let dynamic_entities: Vec<PieScriptTransform> = pie
            .dynamic_entities
            .iter()
            .filter_map(|eid| {
                let &ent = pie.entity_map.get(eid)?;
                let tr = transforms.get(ent).ok()?;
                Some(PieScriptTransform {
                    entity_id: eid.clone(),
                    transform: doc_from_transform(tr),
                    mask: None,
                })
            })
            .collect();
        let mut script_input = ScriptInputSnapshot {
            move_x: if ui_input_captured { 0.0 } else { axis_x },
            move_y: if ui_input_captured { 0.0 } else { axis_z },
            keys_down,
            keys_pressed,
            ui_events,
            ui_pointer,
            ui_input_captured,
            ui_touch_layout,
            camera_yaw: cam_yaw,
            aim_world_pos,
            action_state,
            entity_anim_events,
            dynamic_entities,
        };
        vm_lock.lock().ok().map(|mut vm| {
            let mut all_muts = Vec::new();
            match vm.fixed_update(
                dt,
                pie.elapsed_time,
                &pie.entity_meta,
                &script_input,
                &script_triggers,
            ) {
                Ok(mut m) => all_muts.append(&mut m),
                Err(err) => error!("Dojo ScriptVm fixed_update failed: {err}"),
            }
            // Avoid double-firing edge-triggered UI/anim events inside onUpdate in the same tick.
            script_input.ui_events.clear();
            script_input.entity_anim_events.clear();
            match vm.update(dt, pie.elapsed_time, &pie.entity_meta, &script_input) {
                Ok(mut m) => all_muts.append(&mut m),
                Err(err) => error!("Dojo ScriptVm update failed: {err}"),
            }
            all_muts
        })
    } else {
        None
    };

    if let Some(muts) = script_muts {
        let mut enabled_changes: Vec<(String, bool)> = Vec::new();
        for m in muts {
            match m {
                ScriptWorldMutation::SetPosition { entity_id, x, y, z } => {
                    if !pie.is_movable(&entity_id) {
                        pie.warn_static_move_once(&entity_id, "SetPosition");
                    } else if let Some(&ent) = pie.entity_map.get(&entity_id) {
                        if let Ok(mut tr) = transforms.get_mut(ent) {
                            let next = Vec3::new(x, y, z);
                            if tr.translation.distance_squared(next) > 1e-10 {
                                tr.translation = next;
                                pie.dirty_physics_transforms.insert(entity_id);
                            }
                        }
                    }
                }
                ScriptWorldMutation::SetPositionY { entity_id, y } => {
                    if !pie.is_movable(&entity_id) {
                        pie.warn_static_move_once(&entity_id, "SetPositionY");
                    } else if let Some(&ent) = pie.entity_map.get(&entity_id) {
                        if let Ok(mut tr) = transforms.get_mut(ent) {
                            if (tr.translation.y - y).abs() > 1e-5 {
                                tr.translation.y = y;
                                pie.dirty_physics_transforms.insert(entity_id);
                            }
                        }
                    }
                }
                ScriptWorldMutation::Translate {
                    entity_id,
                    dx,
                    dy,
                    dz,
                } => {
                    if !pie.is_movable(&entity_id) {
                        pie.warn_static_move_once(&entity_id, "Translate");
                    } else if let Some(&ent) = pie.entity_map.get(&entity_id) {
                        let d = Vec3::new(dx, dy, dz);
                        if d.length_squared() > 1e-10 {
                            if let Ok(mut tr) = transforms.get_mut(ent) {
                                tr.translation += d;
                                pie.dirty_physics_transforms.insert(entity_id);
                            }
                        }
                    }
                }
                ScriptWorldMutation::RotateY { entity_id, rad } => {
                    if !pie.is_movable(&entity_id) {
                        pie.warn_static_move_once(&entity_id, "RotateY");
                    } else if let Some(&ent) = pie.entity_map.get(&entity_id) {
                        if rad.abs() > 1e-6 {
                            if let Ok(mut tr) = transforms.get_mut(ent) {
                                tr.rotate_y(rad);
                                pie.dirty_physics_transforms.insert(entity_id);
                            }
                        }
                    }
                }
                ScriptWorldMutation::SetRotationDeg { entity_id, x, y, z } => {
                    if !pie.is_movable(&entity_id) {
                        pie.warn_static_move_once(&entity_id, "SetRotationDeg");
                    } else if let Some(&ent) = pie.entity_map.get(&entity_id) {
                        let next_rot = Quat::from_euler(
                            EulerRot::XYZ,
                            x.to_radians(),
                            y.to_radians(),
                            z.to_radians(),
                        );
                        if let Ok(mut tr) = transforms.get_mut(ent) {
                            if tr.rotation.dot(next_rot).abs() < 1.0 - 1e-6 {
                                tr.rotation = next_rot;
                                pie.dirty_physics_transforms.insert(entity_id);
                            }
                        }
                    }
                }
                ScriptWorldMutation::SetScale { entity_id, x, y, z } => {
                    if !pie.is_movable(&entity_id) {
                        pie.warn_static_move_once(&entity_id, "SetScale");
                    } else if let Some(&ent) = pie.entity_map.get(&entity_id) {
                        let next_scale = Vec3::new(x, y, z);
                        if let Ok(mut tr) = transforms.get_mut(ent) {
                            if tr.scale.distance_squared(next_scale) > 1e-10 {
                                tr.scale = next_scale;
                                pie.dirty_physics_transforms.insert(entity_id);
                            }
                        }
                    }
                }
                ScriptWorldMutation::SetMeshOverlay {
                    entity_id,
                    selection,
                } => {
                    if let Some(&entity) = pie.entity_map.get(&entity_id) {
                        mesh_overlay::set_override(&mut commands, entity, selection);
                    }
                }
                ScriptWorldMutation::SetMeshOverlayParams { entity_id, params } => {
                    if let Some(&entity) = pie.entity_map.get(&entity_id) {
                        let t = dyn_inputs
                            .shader_time
                            .as_deref()
                            .map_or(pie.elapsed_time, |tm| tm.elapsed_secs());
                        mesh_overlay::update_dynamic_params(&mut commands, entity, params, t);
                    }
                }
                ScriptWorldMutation::SetScriptUiLayer { layer } => {
                    if let Some(ui) = dyn_inputs.script_ui.as_deref_mut() {
                        ui.set_layer(layer);
                    }
                }
                ScriptWorldMutation::RemoveScriptUiLayer { layer_id } => {
                    if let Some(ui) = dyn_inputs.script_ui.as_deref_mut() {
                        ui.remove_layer(&mut commands, &layer_id);
                    }
                }
                ScriptWorldMutation::PlayCameraShake { preset, id, looping } => {
                    pie.camera_shake.play(preset, id, looping);
                }
                ScriptWorldMutation::StopCameraShake { id } => {
                    pie.camera_shake.stop_sustained(&id);
                }
                ScriptWorldMutation::SetEnabled { entity_id, enabled } => {
                    enabled_changes.push((entity_id, enabled));
                }
                ScriptWorldMutation::SetTimeScale { scale } => {
                    if scale.is_finite() {
                        pie.time_scale = scale.clamp(0.0, 4.0);
                    }
                }
                ScriptWorldMutation::SpawnDamageNumber {
                    world_pos,
                    value,
                    fill_rgba,
                    outline_rgba,
                    scale,
                    duration,
                    flags,
                } => {
                    pie.pending_native_damage
                        .push(damage_numbers::NativeDamageOp::Spawn(DamageNumberSpawn {
                            world_pos: Vec3::from_array(world_pos),
                            value,
                            fill_rgba,
                            outline_rgba,
                            scale,
                            duration,
                            flags,
                        }));
                }
                ScriptWorldMutation::SetDamageTextStyle { style } => {
                    pie.pending_native_damage
                        .push(damage_numbers::NativeDamageOp::Style(style));
                }
                ScriptWorldMutation::SurfaceConfigure { cell_size } => {
                    if let Some(ref mut ps) = dyn_inputs.pending_surface {
                        if cell_size.is_finite() && cell_size > 0.0 {
                            ps.configure_cell_size = Some(cell_size);
                        }
                    }
                }
                ScriptWorldMutation::SurfaceClear => {
                    if let Some(ref mut ps) = dyn_inputs.pending_surface {
                        ps.clear_requested = true;
                        ps.deltas.clear();
                        ps.bursts.clear();
                    }
                }
                ScriptWorldMutation::SurfaceCommitDeltas { words } => {
                    if let Some(ref mut ps) = dyn_inputs.pending_surface {
                        for chunk in words.chunks_exact(4) {
                            let rec: [u32; 4] = [chunk[0], chunk[1], chunk[2], chunk[3]];
                            ps.deltas.push((0, unpack_surface_delta_record(&rec)));
                        }
                    }
                }
                ScriptWorldMutation::SurfaceCommitBursts { words } => {
                    if let Some(ref mut ps) = dyn_inputs.pending_surface {
                        for chunk in words.chunks_exact(8) {
                            let rec: [u32; 8] = [
                                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5],
                                chunk[6], chunk[7],
                            ];
                            ps.bursts.push((0, unpack_surface_burst_record(&rec)));
                        }
                    }
                }
                ScriptWorldMutation::RuntimeCommand { command } => {
                    if let Some(ref mut q) = dyn_inputs.cmd_queue {
                        q.pending.push_back(*command);
                    }
                }
                ScriptWorldMutation::Log(entry) => {
                    log_script_console_entry(&entry);
                }
                _ => {}
            }
        }
        for (entity_id, enabled) in enabled_changes {
            apply_pie_entity_enabled(
                pie,
                &entity_id,
                enabled,
                &mut commands,
                &children_q,
                &dyn_inputs.markers,
            );
        }
    }

    // 1b. Step timed entity impulses (e.g. BlackHole pull / knockback) BEFORE physics step
    if !pie.active_impulses.is_empty() {
        let mut idx = 0;
        while idx < pie.active_impulses.len() {
            let eid = pie.active_impulses[idx].entity_id.clone();
            if !pie.is_movable(&eid) || pie.player_entity_id.as_deref() == Some(eid.as_str()) {
                pie.active_impulses.swap_remove(idx);
                continue;
            }
            let step_dt = dt.min(pie.active_impulses[idx].remaining.max(0.0));
            let vel = pie.active_impulses[idx].vel;
            if pie.dirty_physics_transforms.remove(&eid) {
                if let Ok(mut phys) = pie.physics.write() {
                    let mut synced = HashSet::new();
                    sync_entity_subtree_physics(
                        pie,
                        &eid,
                        &mut phys,
                        &transforms,
                        &dyn_inputs.parents,
                        &children_q,
                        &dyn_inputs.markers,
                        true,
                        true,
                        &mut synced,
                    );
                }
            }
            let mut is_dynamic = false;
            let desired_delta = vel * step_dt;
            let mut eff_delta = desired_delta;
            if let Ok(mut phys) = pie.physics.write() {
                if phys
                    .get_entity_physics(&eid)
                    .is_some_and(|h| h.body_type == BodyKind::Dynamic)
                {
                    is_dynamic = true;
                    phys.apply_dynamic_velocity(&eid, vel, true);
                } else {
                    eff_delta =
                        phys.compute_kinematic_slide_displacement(&eid, desired_delta, step_dt);
                }
            }
            if !is_dynamic && eff_delta.length_squared() > 1e-12 {
                if let Some(&ent) = pie.entity_map.get(&eid) {
                    let local_delta = world_delta_to_parent_local(
                        ent,
                        eff_delta,
                        &transforms,
                        &dyn_inputs.parents,
                    );
                    if let Ok(mut tr) = transforms.get_mut(ent) {
                        tr.translation += local_delta;
                        pie.dirty_physics_transforms.insert(eid.clone());
                        pie.runtime_moved_entities.insert(eid.clone());
                    }
                }
            }
            pie.active_impulses[idx].remaining -= dt;
            if pie.active_impulses[idx].remaining <= 0.0 {
                pie.active_impulses.swap_remove(idx);
            } else {
                idx += 1;
            }
        }
    }

    // 1c. Lightweight vertical gravity & ground landing for kinematic NPCs (`rigidBody.kinematicGravity`)
    step_pie_kinematic_gravity(pie, dt, &mut transforms, &dyn_inputs.parents);

    // 1d. Flush dirty script / impulse transforms to physics BEFORE CharacterController / Rapier step
    flush_dirty_pie_physics_transforms(
        pie,
        &transforms,
        &dyn_inputs.parents,
        &children_q,
        &dyn_inputs.markers,
        false,
    );

    // 2. Two-phase PIE CharacterController + 35-DB Chooser Motion Matching + FootLock/GroundIK + BoneDynamics + Rapier step
    dyn_inputs.wind_scratch.clear();
    let pie_session = pie.session_id.as_str();
    for (marker, zone, gtr, vis) in &dyn_inputs.wind_zones {
        if !vis.get() || marker.domain_id.strip_prefix("pie:") != Some(pie_session) {
            continue;
        }
        if zone.strength <= 0.0 && zone.turbulence <= 0.0 {
            continue;
        }
        let (_, rot, _) = gtr.to_scale_rotation_translation();
        let dir = (rot * Vec3::Z).normalize_or_zero();
        dyn_inputs.wind_scratch.push(dojo_anim::BoneDynamicsWind {
            direction: glam::Vec3::new(dir.x, dir.y, dir.z),
            strength: zone.strength,
            turbulence: zone.turbulence,
            frequency: zone.turbulence_frequency,
        });
    }
    let player_body_physics = pie
        .player_entity_id
        .as_ref()
        .and_then(|id| pie.entity_map.get(id).copied())
        .and_then(|ent| {
            cloth::find_pie_physics_asset(
                ent,
                &dyn_inputs.cloth_models,
                &children_q,
                &dyn_inputs.cloth_metas,
                &dyn_inputs.cloth_assets,
                &dyn_inputs.body_physics,
            )
        });

    let mut stepped_physics = false;
    if let Some(ref mut cc) = pie.player_cc {
        let _span = bevy::log::tracing::info_span!("pie_player_step").entered();
        if let Some(ref mut anim) = pie.player_anim {
            if let Ok(mut phys) = pie.physics.write() {
                let step_res = anim.step_pie_character(
                    dt,
                    PlayerControlInput {
                        move_dir: glam::Vec3::new(move_dir.x, move_dir.y, move_dir.z),
                        cam_yaw,
                        walk_held: walk,
                        sprint_held: sprint,
                        jump_pressed: jump,
                        crouch_toggled,
                        strafe_toggled,
                    },
                    cc,
                    &mut phys,
                    &mut pie.trigger_events_scratch,
                    &motion_bank,
                    &mm_cache,
                    &children_q,
                    &names_q,
                    &mut bone_transforms,
                    player_body_physics,
                    &dyn_inputs.wind_scratch,
                );
                stepped_physics = true;

                if let Some(unselectable_active) = anim.take_unselectable_overlay_change() {
                    mesh_overlay::set_unselectable_overlay(
                        &mut commands,
                        anim.player_root_entity,
                        unselectable_active,
                    );
                }

                // Apply before PostUpdate propagates transforms/visibility into render extraction.
                if step_res.animated_pose_applied && !pie.deferred_player_models.is_empty() {
                    for model in pie.deferred_player_models.drain(..) {
                        commands.entity(model).insert(Visibility::Inherited);
                    }
                }

                let anim_tel = step_res.telemetry;
                telemetry.slots[TELEMETRY_ACTIVE_CLIP_TIME] = anim_tel.active_clip_time;
                telemetry.slots[TELEMETRY_ACTIVE_CLIP_DURATION] = anim_tel.active_clip_duration;
                telemetry.slots[TELEMETRY_MM_POSE_INDEX] = anim_tel.pose_index as f32;
                telemetry.slots[TELEMETRY_MM_BEST_COST] = anim_tel.best_cost;
                telemetry.slots[TELEMETRY_MM_SEARCH_TIME_US] = anim_tel.search_time_us;

                if let Some(mm_snap) = step_res.debug_snapshot {
                    if let Ok(val) = serde_json::to_value(&mm_snap) {
                        ev_queue
                            .outgoing
                            .push_back(RuntimeEvent::MotionMatchingSnapshot { snapshot: val });
                    }
                }
                for cmd in step_res.vfx_commands {
                    match cmd {
                        AnimVfxCommand::Spawn {
                            vfx_id,
                            asset_path,
                            bone_name,
                            offset,
                            rotation_deg,
                            scale,
                            looping,
                            attached,
                        } => {
                            let p = cc.position;
                            let cq = glam::Quat::from_xyzw(
                                cc.quaternion.x,
                                cc.quaternion.y,
                                cc.quaternion.z,
                                cc.quaternion.w,
                            );
                            let spawn_pos = if attached {
                                [p.x, p.y, p.z]
                            } else {
                                let wp = glam::Vec3::new(p.x, p.y, p.z)
                                    + cq * glam::Vec3::new(offset[0], offset[1], offset[2]);
                                [wp.x, wp.y, wp.z]
                            };
                            let parent_ent = if attached {
                                pie.player_entity_id.clone()
                            } else {
                                None
                            };
                            if vfx_state.bridge.get_vfx_doc(&asset_path).is_none() {
                                if let Some(loader) = dyn_inputs
                                    .runtime_config
                                    .as_deref()
                                    .and_then(|c| c.motion_bytes_loader.as_ref())
                                {
                                    let norm = asset_path.trim_start_matches('/');
                                    if let Ok(bytes) = loader(norm) {
                                        if let Ok(doc) =
                                            serde_json::from_slice::<dojo_vfx_sim::VfxDocument>(
                                                &bytes,
                                            )
                                        {
                                            vfx_state.register_vfx_doc(norm.to_string(), doc);
                                        }
                                    }
                                }
                            }
                            vfx_state.spawn_pie_script_vfx(
                                vfx_id,
                                &asset_path,
                                spawn_pos,
                                rotation_deg,
                                scale,
                                1.0,
                                looping,
                                1.0,
                                1337,
                                true,
                                parent_ent,
                                bone_name,
                                offset,
                                None,
                            );
                        }
                        AnimVfxCommand::Stop { vfx_id, graceful } => {
                            vfx_state.stop_pie_script_vfx(vfx_id, graceful);
                        }
                    }
                }
            }
        } else if let Ok(mut phys) = pie.physics.write() {
            cc.update(
                &mut phys,
                dt,
                move_dir,
                sprint,
                jump,
                false,
                RootMotionDelta::default(),
                false,
                None,
                None,
                None,
                None,
            );
        }

        let p = cc.position;
        let q = cc.quaternion;
        let spd_h = cc.velocity.x.hypot(cc.velocity.z);
        telemetry.slots[TELEMETRY_PLAYER_POS_X] = p.x;
        telemetry.slots[TELEMETRY_PLAYER_POS_Y] = p.y;
        telemetry.slots[TELEMETRY_PLAYER_POS_Z] = p.z;
        telemetry.slots[TELEMETRY_PLAYER_SPEED_H] = spd_h;
        telemetry.slots[TELEMETRY_PLAYER_GROUNDED] = if cc.is_grounded { 1.0 } else { 0.0 };

        if let Some(ref player_id) = pie.player_entity_id {
            if let (Some(anim), Ok(mut bone_cache)) = (&pie.player_anim, pie.bone_poses.write()) {
                anim.publish_to_bone_cache(player_id, cc, &mut bone_cache);
            }
            if let Some(&ent) = pie.entity_map.get(player_id) {
                let changed = if let Ok(mut tr) = transforms.get_mut(ent) {
                    if tr.translation.distance_squared(p) > 1e-10
                        || tr.rotation.dot(q).abs() < 1.0 - 1e-6
                    {
                        tr.translation = p;
                        tr.rotation = q;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                if changed && children_q.get(ent).is_ok_and(|c| !c.is_empty()) {
                    if let Ok(mut phys) = pie.physics.write() {
                        let mut synced = HashSet::new();
                        sync_entity_subtree_physics(
                            pie,
                            player_id,
                            &mut phys,
                            &transforms,
                            &dyn_inputs.parents,
                            &children_q,
                            &dyn_inputs.markers,
                            stepped_physics,
                            false,
                            &mut synced,
                        );
                    }
                }
            }
        }

        if let Ok((mut orbit, _)) = cameras.get_mut(pie.camera_entity) {
            let desired_target = p + pie.camera_pivot_offset;
            orbit.target = orbit.target.lerp(desired_target, 1.0 - (-12.0 * dt).exp());
            orbit.distance = orbit.distance.clamp(orbit.min_distance, orbit.max_distance);
        }
        pie.motion_trail.sample(p, dt);
    }

    if !stepped_physics {
        let _span = bevy::log::tracing::info_span!("pie_physics_only").entered();
        pie.trigger_events_scratch.clear();
        if let Ok(mut phys) = pie.physics.write() {
            phys.step(dt, Some(&mut pie.trigger_events_scratch));
        }
    }

    // Sync dynamically simulated physics entities back to Bevy Transforms & JS mirror,
    // and include any kinematic entities moved by runtime impulses this step.
    let mut synced_entities =
        Vec::with_capacity(pie.dynamic_entities.len() + pie.runtime_moved_entities.len());
    let mut synced_ids: HashSet<String> = HashSet::new();
    let mut dyn_children_to_sync: Vec<String> = Vec::new();
    if !pie.dynamic_entities.is_empty() {
        if let Ok(phys) = pie.physics.read() {
            for eid in &pie.dynamic_entities {
                if let (Some((world_pos, world_rot)), Some(&ent)) =
                    (phys.get_entity_transform(eid), pie.entity_map.get(eid))
                {
                    let (local_pos, local_rot) = world_pose_to_parent_local(
                        ent,
                        world_pos,
                        world_rot,
                        &transforms,
                        &dyn_inputs.parents,
                    );
                    if let Ok(mut tr) = transforms.get_mut(ent) {
                        if tr.translation.distance_squared(local_pos) > 1e-10
                            || tr.rotation.dot(local_rot).abs() < 1.0 - 1e-6
                        {
                            tr.translation = local_pos;
                            tr.rotation = local_rot;
                            if children_q.get(ent).is_ok_and(|c| !c.is_empty()) {
                                dyn_children_to_sync.push(eid.clone());
                            }
                            synced_ids.insert(eid.clone());
                            synced_entities.push(PieScriptTransform {
                                entity_id: eid.clone(),
                                transform: doc_from_transform(&tr),
                                mask: None,
                            });
                        }
                    }
                }
            }
        }
    }
    if !dyn_children_to_sync.is_empty() {
        if let Ok(mut phys) = pie.physics.write() {
            let mut visited = HashSet::new();
            for eid in &dyn_children_to_sync {
                sync_entity_subtree_physics(
                    pie,
                    eid,
                    &mut phys,
                    &transforms,
                    &dyn_inputs.parents,
                    &children_q,
                    &dyn_inputs.markers,
                    true,
                    false,
                    &mut visited,
                );
            }
        }
    }
    if !pie.runtime_moved_entities.is_empty() {
        for eid in pie.runtime_moved_entities.drain() {
            if !synced_ids.insert(eid.clone()) {
                continue;
            }
            if let Some(&ent) = pie.entity_map.get(&eid) {
                if let Ok(tr) = transforms.get(ent) {
                    synced_entities.push(PieScriptTransform {
                        entity_id: eid,
                        transform: doc_from_transform(tr),
                        mask: None,
                    });
                }
            }
        }
    }

    if !pie.entity_anims.is_empty() {
        let _span = bevy::log::tracing::info_span!("pie_entity_anims").entered();
        pie.entity_anim_events_scratch.clear();
        let pie_cam_pos = cameras.get(pie.camera_entity).ok().map(|(orbit, _)| {
            let t = orbit.compute_transform().translation;
            glam::Vec3::new(t.x, t.y, t.z)
        });
        let player_id = pie.player_entity_id.as_deref();
        let mut bone_cache_guard = pie.bone_poses.write().ok();
        for anim in pie.entity_anims.values_mut() {
            let world_tr = compute_pie_world_transform(
                anim.root_entity,
                &transforms,
                &dyn_inputs.parents,
            )
            .unwrap_or_default();
            let world_pos = glam::Vec3::new(
                world_tr.translation.x,
                world_tr.translation.y,
                world_tr.translation.z,
            );
            let significance = if player_id.is_some_and(|pid| pid == anim.entity_id) {
                entity_anim::SkeletalSignificance::VisibleNear
            } else {
                anim.evaluate_significance(world_pos, pie_cam_pos, &dyn_inputs.skinned_visibility)
            };
            anim.step(
                dt,
                world_pos,
                glam::Quat::from_xyzw(
                    world_tr.rotation.x,
                    world_tr.rotation.y,
                    world_tr.rotation.z,
                    world_tr.rotation.w,
                ),
                glam::Vec3::new(world_tr.scale.x, world_tr.scale.y, world_tr.scale.z),
                significance,
                &motion_bank,
                &children_q,
                &names_q,
                &dyn_inputs.parents,
                &dyn_inputs.skinned_visibility,
                &mut bone_transforms,
                &transforms,
                &mut pie.entity_anim_events_scratch,
                bone_cache_guard.as_deref_mut(),
            );
            if let Some(unselectable_active) = anim.take_unselectable_overlay_change() {
                mesh_overlay::set_unselectable_overlay(
                    &mut commands,
                    anim.root_entity,
                    unselectable_active,
                );
            }
        }
    }

    if let Some(host) = &pie.browser_scripts {
        let _span = bevy::log::tracing::info_span!("pie_browser_scripts_emit").entered();
        let player = pie.player_entity_id.as_ref().and_then(|id| {
            let transform = transforms.get(*pie.entity_map.get(id)?).ok()?;
            Some(PieScriptTransform {
                entity_id: id.clone(),
                transform: doc_from_transform(transform),
                mask: None,
            })
        });
        let dynamic_entities = synced_entities;
        let player_y = pie
            .player_cc
            .as_ref()
            .map(|cc| cc.position.y)
            .unwrap_or(0.0);
        let aim_world_pos = cameras
            .get(pie.camera_entity)
            .ok()
            .and_then(|(orbit, cam_opt)| {
                let cam = cam_opt?;
                let gtr = GlobalTransform::from(orbit.compute_transform());
                let ndc = Vec2::new(web_input.frame.pointer_x, web_input.frame.pointer_y);
                if !ndc.x.is_finite() || !ndc.y.is_finite() {
                    return None;
                }
                let (_, ray) = viewport_ray_at_ndc(cam, &gtr, ndc)?;
                let denom = ray.direction.y;
                if denom.abs() < 1e-4 {
                    return None;
                }
                let t = (player_y - ray.origin.y) / denom;
                if t > 0.0 && t < 500.0 {
                    Some(ray.get_point(t).to_array())
                } else {
                    None
                }
            });
        let action_state = pie.player_anim.as_mut().and_then(|a| a.take_action_status());
        let ui_events = dyn_inputs
            .script_ui
            .as_deref_mut()
            .map(|ui| ui.take_events())
            .unwrap_or_default();
        let ui_pointer = dyn_inputs
            .script_ui
            .as_deref()
            .and_then(|ui| ui.pointer_state());
        let ui_input_captured = dyn_inputs
            .script_ui
            .as_deref()
            .is_some_and(|ui| ui.is_input_captured());
        ev_queue.outgoing.push_back(RuntimeEvent::PieScriptStep {
            run_id: host.run_id,
            dt,
            elapsed_time: pie.elapsed_time,
            move_axis_x: if ui_input_captured { 0.0 } else { axis_x },
            move_axis_y: if ui_input_captured { 0.0 } else { axis_z },
            keys_down_mask: if ui_input_captured { 0 } else { web_input.frame.keys_down_mask },
            keys_pressed_mask: if ui_input_captured { 0 } else { web_pressed },
            player,
            triggers: pie
                .trigger_events_scratch
                .iter()
                .map(|ev| PieScriptTrigger {
                    entered: matches!(ev.kind, TriggerEventKind::Enter),
                    trigger_entity_id: ev.trigger_entity_id.clone(),
                    other_entity_id: ev.other_entity_id.clone(),
                })
                .collect(),
            aim_world_pos,
            camera_yaw: cam_yaw,
            action_state,
            dynamic_entities,
            entity_anim_events: std::mem::take(&mut pie.entity_anim_events_scratch),
            ui_events,
            ui_pointer,
            ui_input_captured,
            ui_touch_layout,
        });
    }
}

/// Present the last completed simulation state even when Pause or time scale stops stepping.
fn draw_pie_debug(
    viewport: Res<ActiveViewportState>,
    flags: Res<RuntimeDebugFlags>,
    mut pie_slot: ResMut<PieWorldSlot>,
    mut buffer: ResMut<PieDebugDrawBuffer>,
) {
    if viewport.target != ViewportTargetKind::Pie {
        return;
    }
    let Some(pie) = pie_slot.active.as_mut() else {
        return;
    };
    let Some(cc) = &pie.player_cc else {
        return;
    };
    let draw = &mut buffer.0;
    if flags.show_capsule {
        let color = if cc.is_grounded {
            Color::srgb(0.25, 0.92, 0.45)
        } else {
            Color::srgb(0.98, 0.65, 0.18)
        };
        draw.wire_capsule(
            cc.position,
            cc.capsule_radius,
            cc.capsule_half_height,
            color,
        );
    }
    if flags.show_root_motion_trail {
        pie.motion_trail.draw(draw);
    }
    if let Some(anim) = &mut pie.player_anim {
        anim.draw_debug(draw, &flags, cc);
    }
}

fn project_pie_chooser_anchor(
    viewport: Res<ActiveViewportState>,
    flags: Res<RuntimeDebugFlags>,
    pie_slot: Res<PieWorldSlot>,
    cameras: Query<(&Camera, &GlobalTransform)>,
    mut telemetry: ResMut<TelemetryBuffer>,
) {
    telemetry.slots[TELEMETRY_PLAYER_SCREEN_VISIBLE] = 0.0;
    if viewport.target != ViewportTargetKind::Pie || !flags.show_mm_chooser_debug {
        return;
    }
    let Some(pie) = pie_slot.active.as_ref() else {
        return;
    };
    let (Some(cc), Ok((cam, transform))) = (&pie.player_cc, cameras.get(pie.camera_entity)) else {
        return;
    };
    let (Ok(pos), Some(size)) = (
        cam.world_to_viewport(transform, cc.position + Vec3::Y * 1.38),
        cam.logical_viewport_size(),
    ) else {
        return;
    };
    if size.cmpgt(Vec2::ONE).all() && pos.cmpge(Vec2::ZERO).all() && pos.cmple(size).all() {
        telemetry.slots[TELEMETRY_PLAYER_SCREEN_X] = pos.x / size.x;
        telemetry.slots[TELEMETRY_PLAYER_SCREEN_Y] = pos.y / size.y;
        telemetry.slots[TELEMETRY_PLAYER_SCREEN_VISIBLE] = 1.0;
    }
}

fn sync_edit_selection_outline(
    viewport: Res<ActiveViewportState>,
    edit: Res<EditWorldState>,
    pie: Res<PieWorldSlot>,
    mut outlines: Query<&mut SelectionOutline>,
    features: Res<dojo_render::render_features::RenderFeatureSettings>,
) {
    let Some(mut outline) = edit
        .camera_entity
        .and_then(|camera| outlines.get_mut(camera).ok())
    else {
        return;
    };
    let selected = if features.0.selection_outline && viewport.target == ViewportTargetKind::Edit && pie.active.is_none() {
        edit.selected_entity_id
            .as_ref()
            .and_then(|id| edit.entity_map.get(id).copied())
    } else {
        None
    };
    outline.set_if_neq(SelectionOutline(selected));
}

fn sync_editor_gizmo_target(
    active_viewport: Res<ActiveViewportState>,
    edit_world: Res<EditWorldState>,
    pie_slot: Res<PieWorldSlot>,
    mut gizmo_state: ResMut<GizmoState>,
    cam_q: Query<(&DojoOrbitCamera, &Projection)>,
    globals: Query<&GlobalTransform>,
    features: Res<RenderFeatureSettings>,
) {
    if let Some(cam_ent) = edit_world.camera_entity {
        if let Ok((orbit, proj)) = cam_q.get(cam_ent) {
            let cam_tr = orbit.compute_transform();
            let view_proj = proj.get_clip_from_view() * cam_tr.to_matrix().inverse();
            gizmo_state.cam_world_pos = cam_tr.translation;
            gizmo_state.cam_world_rot = cam_tr.rotation;
            gizmo_state.cam_fov_rad = match proj {
                Projection::Perspective(p) => p.fov,
                _ => 48.0_f32.to_radians(),
            };
            gizmo_state.cam_inv_view_proj = view_proj.inverse();
        }
    }

    if !features.0.overlays || active_viewport.target != ViewportTargetKind::Edit || pie_slot.active.is_some() {
        gizmo_state.target_world_pos = None;
        gizmo_state.drag = None;
        gizmo_state.active_axis = None;
        gizmo_state.hit_snapshot = gizmo_state.build_hit_snapshot();
        return;
    }

    if gizmo_state.drag.is_none() {
        if let Some(ref sel_id) = edit_world.selected_entity_id {
            if let Some(&ent) = edit_world.entity_map.get(sel_id) {
                if let Ok(gtr) = globals.get(ent) {
                    let (_, rot, pos) = gtr.to_scale_rotation_translation();
                    gizmo_state.target_world_pos = Some(pos);
                    gizmo_state.target_world_rot = rot;
                    gizmo_state.hit_snapshot = gizmo_state.build_hit_snapshot();
                    return;
                }
            }
        }
        gizmo_state.target_world_pos = None;
    }
    gizmo_state.hit_snapshot = gizmo_state.build_hit_snapshot();
}

fn update_telemetry(time: Res<Time<Real>>, mut telemetry: ResMut<TelemetryBuffer>) {
    let dt = time.delta_secs();
    telemetry.slots[TELEMETRY_FRAME_TIME_MS] = dt * 1000.0;
    telemetry.frame_accum_sec += dt;
    telemetry.frame_count += 1;
    if telemetry.frame_accum_sec >= 0.25 {
        telemetry.slots[TELEMETRY_FPS] = telemetry.frame_count as f32 / telemetry.frame_accum_sec;
        telemetry.frame_accum_sec = 0.0;
        telemetry.frame_count = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dojo_schema::INPUT_KEY_JUMP;

    #[test]
    fn web_input_latches_edge_pressed_keys_and_camera_deltas() {
        let mut input = WebInputState::default();
        input.apply_frame(ViewportInputFrame {
            move_axis_x: 0.5,
            move_axis_y: 1.0,
            keys_down_mask: INPUT_KEY_SPRINT,
            keys_pressed_mask: INPUT_KEY_JUMP,
            orbit_delta_yaw: 0.1,
            orbit_delta_pitch: -0.05,
            zoom_delta: 12.0,
            ..Default::default()
        });
        input.apply_frame(ViewportInputFrame {
            move_axis_x: 0.5,
            move_axis_y: 1.0,
            keys_down_mask: INPUT_KEY_SPRINT,
            keys_pressed_mask: 0,
            orbit_delta_yaw: 0.2,
            orbit_delta_pitch: 0.05,
            zoom_delta: -2.0,
            ..Default::default()
        });
        assert_eq!(input.take_pressed_mask(), INPUT_KEY_JUMP);
        assert_eq!(input.take_pressed_mask(), 0);
        let (dyaw, dpitch, dzoom) = input.take_camera_deltas();
        assert!((dyaw - 0.3).abs() < 1e-5);
        assert!(dpitch.abs() < 1e-5);
        assert!((dzoom - 10.0).abs() < 1e-5);
    }

    #[test]
    fn editor_flight_moves_the_edit_camera_but_never_in_pie() {
        use bevy::ecs::system::RunSystemOnce;
        use std::time::Duration;

        let mut world = World::new();
        let mut time = Time::<Real>::default();
        time.advance_by(Duration::from_millis(50));
        world.insert_resource(time);
        world.init_resource::<ActiveViewportState>();
        world.init_resource::<preview::PreviewCameraPoses>();
        world.insert_resource(EditorCameraMovement {
            direction: Vec3::Z,
            level_forward: true,
        });
        let orbit = DojoOrbitCamera::default();
        let pivot = orbit.target;
        let camera = world.spawn(orbit).id();
        world.insert_resource(EditWorldState {
            camera_entity: Some(camera),
            ..default()
        });

        world.run_system_once(step_editor_camera_movement).unwrap();
        let moved = world.get::<DojoOrbitCamera>(camera).unwrap().target;
        assert_eq!(moved.y, pivot.y);
        assert!((moved.distance(pivot) - 0.4).abs() < 1e-5);

        world.resource_mut::<ActiveViewportState>().target = ViewportTargetKind::Pie;
        world.run_system_once(step_editor_camera_movement).unwrap();
        assert_eq!(world.get::<DojoOrbitCamera>(camera).unwrap().target, moved);
    }

    #[test]
    fn orbit_raycast_uses_nearest_visible_geometry_in_the_active_hierarchy() {
        use bevy::ecs::system::SystemState;

        let mut world = World::new();
        let mut meshes = Assets::<Mesh>::default();
        let cuboid = meshes.add(Cuboid::from_length(1.0));
        let root = world.spawn(Visibility::Visible).id();
        let hidden = world.spawn(Visibility::Hidden).id();
        world.entity_mut(root).add_child(hidden);
        for (parent, z, is_surface) in [
            (Some(root), -5.0, true),   // farther visible surface
            (Some(root), -1.0, false),  // non-surface helper
            (Some(hidden), -1.5, true), // hidden by an ancestor
            (None, -0.75, true),        // mesh outside the active world
            (Some(root), -3.0, true),   // nearest valid surface, just brought into view
        ] {
            let mut entity = world.spawn((
                Mesh3d(cuboid.clone()),
                GlobalTransform::from(Transform::from_xyz(0.0, 0.0, z)),
                ViewVisibility::HIDDEN,
            ));
            if is_surface {
                entity.insert(MeshMaterial3d(Handle::<StandardMaterial>::default()));
            }
            if let Some(parent) = parent {
                let child = entity.id();
                world.entity_mut(parent).add_child(child);
            }
        }
        let mut state = SystemState::<PickQueries>::new(&mut world);
        let queries = state.get(&world).unwrap();
        let ray = Ray3d::new(Vec3::ZERO, Dir3::NEG_Z);
        assert_eq!(
            queries.surface_distance(&meshes, root, ray, (0.1, 500.0)),
            Some(2.5)
        );
        assert_eq!(
            queries.surface_distance(&meshes, root, ray, (0.1, 2.0)),
            None
        );
        assert_eq!(
            queries.scene_drop_point(&meshes, root, ray, 10.0, Vec3::NEG_Z * 6.0, Dir3::NEG_Z),
            Some(Vec3::NEG_Z * 2.5)
        );
    }

    #[test]
    fn scene_drop_in_empty_space_prefers_ground_then_view_pivot_depth() {
        use bevy::ecs::system::SystemState;

        let mut world = World::new();
        let root = world.spawn_empty().id();
        let meshes = Assets::<Mesh>::default();
        let mut state = SystemState::<PickQueries>::new(&mut world);
        let queries = state.get(&world).unwrap();
        let origin = Vec3::new(12.0, 3.0, 4.0);
        let pivot = Vec3::new(12.0, 3.0, -6.0);
        let drop_point = |direction: Vec3, far| {
            let ray = Ray3d::new(origin, Dir3::new(direction).unwrap());
            queries.scene_drop_point(&meshes, root, ray, far, pivot, Dir3::NEG_Z)
        };
        for (direction, expected) in [
            (Vec3::new(1.0, -1.0, -1.0), Vec3::new(15.0, 0.0, 1.0)),
            (Vec3::new(1.0, 0.1, -1.0), Vec3::new(22.0, 4.0, -6.0)),
            (Vec3::new(1.0, -0.001, -1.0), Vec3::new(22.0, 2.99, -6.0)),
        ] {
            assert!(drop_point(direction, 100.0)
                .unwrap()
                .abs_diff_eq(expected, 1e-5));
        }
        assert_eq!(drop_point(Vec3::NEG_Z, 5.0), None);
    }

    #[test]
    fn preview_asset_mode_classifies_all_supported_asset_types() {
        assert_eq!(
            PreviewAssetMode::classify("model", "models/Mannequin.glb"),
            PreviewAssetMode::Model
        );
        assert_eq!(
            PreviewAssetMode::classify("animation", "animations/Run.danim"),
            PreviewAssetMode::Animation
        );
        assert_eq!(
            PreviewAssetMode::classify("vfx", "vfx/VFX_Qi_AAAAA.dvfx.json"),
            PreviewAssetMode::Vfx
        );
        assert_eq!(
            PreviewAssetMode::classify("motion_db", "motion/DB.dmm.json"),
            PreviewAssetMode::MotionDb
        );
        assert_eq!(
            PreviewAssetMode::classify("chooser", "motion/Chooser.dchooser.json"),
            PreviewAssetMode::Chooser
        );
        assert_eq!(
            PreviewAssetMode::classify("anim_blueprint", "motion/ABP.dabp.json"),
            PreviewAssetMode::AnimBlueprint
        );
        assert_eq!(
            PreviewAssetMode::classify("pose_schema", "motion/Schema.dschema.json"),
            PreviewAssetMode::PoseSchema
        );
    }

    #[test]
    fn reconcile_active_viewport_cameras_keeps_overlay_change_detection_clean_when_idle() {
        #[derive(Resource, Default)]
        struct OverlayChanges {
            camera: bool,
            transform: bool,
            projection: bool,
        }

        let mut app = App::new();
        app.init_resource::<ActiveViewportState>()
            .init_resource::<EditWorldState>()
            .init_resource::<PieWorldSlot>()
            .init_resource::<AssetPreviewWorld>()
            .init_resource::<OverlayChanges>()
            .add_systems(
                PostUpdate,
                (
                    reconcile_active_viewport_cameras,
                    |edit: Res<EditWorldState>,
                     mut changes: ResMut<OverlayChanges>,
                     q: Query<(Ref<Camera>, Ref<Transform>, Ref<Projection>)>| {
                        if let Some(oc) = edit.overlay_camera_entity {
                            let (cam, tr, proj) = q.get(oc).unwrap();
                            changes.camera = cam.is_changed();
                            changes.transform = tr.is_changed();
                            changes.projection = proj.is_changed();
                        }
                    },
                )
                    .chain(),
            );

        let initial_tr = Transform::from_xyz(1.0, 2.0, 3.0);
        let initial_proj = Projection::Perspective(PerspectiveProjection {
            fov: 48.0_f32.to_radians(),
            aspect_ratio: 16.0 / 9.0,
            near: 0.1,
            far: 500.0,
            ..default()
        });
        let edit_cam = app
            .world_mut()
            .spawn((Camera::default(), initial_tr, initial_proj.clone()))
            .id();
        let overlay_cam = app
            .world_mut()
            .spawn((Camera::default(), initial_tr, initial_proj))
            .id();
        {
            let mut edit = app.world_mut().resource_mut::<EditWorldState>();
            edit.camera_entity = Some(edit_cam);
            edit.overlay_camera_entity = Some(overlay_cam);
        }

        // Frame 1: newly spawned components are marked changed.
        app.update();

        // Frame 2: idle frame must not trigger DerefMut change detection on overlay camera.
        app.update();
        let changes = app.world().resource::<OverlayChanges>();
        assert!(!changes.camera);
        assert!(!changes.transform);
        assert!(!changes.projection);

        // Frame 3: real changes on the source camera still propagate to the overlay camera.
        let moved_tr = Transform::from_xyz(4.0, 5.0, 6.0);
        let updated_proj = Projection::Perspective(PerspectiveProjection {
            fov: 60.0_f32.to_radians(),
            aspect_ratio: 4.0 / 3.0,
            near: 0.1,
            far: 500.0,
            ..default()
        });
        *app.world_mut().get_mut::<Transform>(edit_cam).unwrap() = moved_tr;
        *app.world_mut().get_mut::<Projection>(edit_cam).unwrap() = updated_proj.clone();
        app.update();
        let changes = app.world().resource::<OverlayChanges>();
        assert!(!changes.camera);
        assert!(changes.transform);
        assert!(changes.projection);
        assert_eq!(*app.world().get::<Transform>(overlay_cam).unwrap(), moved_tr);
        match (
            app.world().get::<Projection>(overlay_cam).unwrap(),
            &updated_proj,
        ) {
            (Projection::Perspective(a), Projection::Perspective(b)) => {
                assert_eq!(a.fov, b.fov);
                assert_eq!(a.aspect_ratio, b.aspect_ratio);
            }
            _ => panic!("expected perspective projection"),
        }
    }

    #[test]
    fn pie_follow_camera_uses_the_player_spring_arm_and_clamps_into_range() {
        use dojo_schema::{ComponentDoc, EntityDoc, ResolvedEntityDoc};
        use std::collections::{BTreeMap, HashSet};

        fn arm(props: serde_json::Value) -> ComponentDoc {
            ComponentDoc {
                kind: "springArmCamera".into(),
                id: None,
                enabled: true,
                script: None,
                props: serde_json::from_value::<BTreeMap<String, serde_json::Value>>(props)
                    .unwrap(),
            }
        }
        fn resolved(id: &str, components: Vec<ComponentDoc>) -> ResolvedEntityDoc {
            ResolvedEntityDoc {
                entity: EntityDoc {
                    id: id.into(),
                    name: id.into(),
                    parent_id: None,
                    enabled: true,
                    mobility: None,
                    tags: Vec::new(),
                    transform: Default::default(),
                    prefab: None,
                    overrides: None,
                    components,
                },
                source_prefab_path: None,
                prefab_instance_root_id: None,
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            }
        }

        let defaults = resolve_pie_follow_camera(&[], None);
        assert!((defaults.distance - 20.0).abs() < 1e-4);
        assert!((defaults.min_distance - 16.0).abs() < 1e-4);
        assert!((defaults.max_distance - 24.0).abs() < 1e-4);
        assert!((defaults.height_offset - 1.35).abs() < 1e-4);
        assert!((defaults.pitch - 45.0_f32.to_radians()).abs() < 1e-4);
        assert!((defaults.fov_deg - 40.0).abs() < 1e-4);

        let authored = resolve_pie_follow_camera(
            &[
                resolved(
                    "other",
                    vec![arm(serde_json::json!({
                        "distance": 30.0,
                        "minDistance": 10.0,
                        "maxDistance": 40.0,
                        "pitchDeg": 30.0,
                        "heightOffset": 2.5,
                        "isMainCamera": true
                    }))],
                ),
                resolved(
                    "player",
                    vec![arm(serde_json::json!({
                        "distance": 4.2,
                        "minDistance": 16.0,
                        "maxDistance": 24.0,
                        "pitchDeg": 45.0,
                        "heightOffset": 1.8
                    }))],
                ),
            ],
            Some("player"),
        );
        assert!((authored.distance - 16.0).abs() < 1e-4);
        assert!((authored.height_offset - 1.8).abs() < 1e-4);
        assert!((authored.pitch - 45.0_f32.to_radians()).abs() < 1e-4);

        let swapped = PieFollowCamera::from_component(&arm(serde_json::json!({
            "distance": 22.0,
            "minDistance": 30.0,
            "maxDistance": 18.0,
            "pitchDeg": 50.0,
            "heightOffset": 9.0
        })));
        assert!((swapped.min_distance - 18.0).abs() < 1e-4);
        assert!((swapped.max_distance - 30.0).abs() < 1e-4);
        assert!((swapped.distance - 22.0).abs() < 1e-4);
        assert!((swapped.height_offset - 5.0).abs() < 1e-4);
        assert!((swapped.pitch - 50.0_f32.to_radians()).abs() < 1e-4);
        assert!((swapped.fov_deg - 40.0).abs() < 1e-4);
    }

    #[test]
    fn pie_static_entities_ignore_impulses_and_movable_impulses_sync_in_same_frame() {
        use bevy::ecs::system::RunSystemOnce;
        use std::time::Duration;

        let mut physics = PhysicsWorld::new([0.0, -9.81, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.25, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 0.5, 40.0],
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "static_box".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, 0.5, 0.0),
            shape: ColliderShapeKind::Box,
            size: [1.0, 1.0, 1.0],
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "kin_dummy".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(3.0, 0.9, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.35,
            height: 1.1,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "dyn_box".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Dynamic,
            position: Vec3::new(6.0, 2.0, 0.0),
            shape: ColliderShapeKind::Box,
            size: [1.0, 1.0, 1.0],
            mass: Some(1.0),
            ..Default::default()
        });
        physics.flush_query_pipeline();

        let mut world = World::new();
        let mut time = Time::<Real>::default();
        time.advance_by(Duration::from_secs_f32(1.0 / 60.0));
        world.insert_resource(time);
        world.init_resource::<ButtonInput<KeyCode>>();
        world.init_resource::<MotionAssetBank>();
        world.init_resource::<MotionMatchingCacheRes>();
        world.init_resource::<WebInputState>();
        world.init_resource::<PieWorldSlot>();
        world.init_resource::<RuntimeEventQueue>();
        world.init_resource::<TelemetryBuffer>();
        world.init_resource::<VfxRenderSystemState>();
        world.insert_resource(Assets::<cloth::ModelSidecar>::default());
        world.insert_resource(Assets::<cloth::ClothAsset>::default());
        world.insert_resource(Assets::<cloth::PhysicsBodyAsset>::default());

        let root_entity = world.spawn(Transform::default()).id();
        let camera_entity = world.spawn((Camera::default(), DojoOrbitCamera::default())).id();

        let spawn_marker = |world: &mut World, id: &str, pos: Vec3| {
            let e = world
                .spawn((
                    DojoEntityMarker {
                        entity_id: id.into(),
                        domain_id: "pie:test".into(),
                    },
                    Transform::from_translation(pos),
                ))
                .id();
            world.entity_mut(root_entity).add_child(e);
            e
        };
        let static_ent = spawn_marker(&mut world, "static_box", Vec3::new(0.0, 0.5, 0.0));
        let kin_ent = spawn_marker(&mut world, "kin_dummy", Vec3::new(3.0, 0.9, 0.0));
        let dyn_ent = spawn_marker(&mut world, "dyn_box", Vec3::new(6.0, 2.0, 0.0));

        let mut entity_map = HashMap::new();
        entity_map.insert("static_box".into(), static_ent);
        entity_map.insert("kin_dummy".into(), kin_ent);
        entity_map.insert("dyn_box".into(), dyn_ent);

        let mut entity_mobility = HashMap::new();
        entity_mobility.insert("static_box".into(), EntityMobility::Static);
        entity_mobility.insert("kin_dummy".into(), EntityMobility::Movable);
        entity_mobility.insert("dyn_box".into(), EntityMobility::Movable);

        let dynamic_entities = physics.collect_dynamic_entity_ids();
        assert_eq!(dynamic_entities, vec!["dyn_box".to_string()]);

        world.resource_mut::<PieWorldSlot>().active = Some(PieRuntimeState {
            session_id: "test".into(),
            root_entity,
            camera_entity,
            camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
            entity_map,
            entity_meta: Vec::new(),
            entity_mobility,
            movable_meta_indices: Vec::new(),
            dirty_physics_transforms: HashSet::new(),
            runtime_moved_entities: HashSet::new(),
            static_move_warned: HashSet::new(),
            physics: Arc::new(RwLock::new(physics)),
            player_entity_id: None,
            player_cc: None,
            player_anim: None,
            entity_anims: HashMap::new(),
            bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
            entity_anim_events_scratch: Vec::new(),
            deferred_player_models: Vec::new(),
            motion_trail: MotionTrail::default(),
            script_vm: None,
            script_run_id: Some(7),
            browser_scripts: Some(BrowserPieScripts {
                run_id: 7,
                ready: true,
            }),
            health_bars: HashMap::new(),
            afterimages: Default::default(),
            camera_shake: Default::default(),
            trigger_events_scratch: Vec::new(),
            space_jump_enabled: true,
            dynamic_entities,
            active_impulses: vec![
                PieTimedImpulse {
                    entity_id: "static_box".into(),
                    vel: Vec3::new(6.0, 0.0, 0.0),
                    remaining: 0.2,
                },
                PieTimedImpulse {
                    entity_id: "kin_dummy".into(),
                    vel: Vec3::new(6.0, 0.0, 0.0),
                    remaining: 0.2,
                },
                PieTimedImpulse {
                    entity_id: "dyn_box".into(),
                    vel: Vec3::new(6.0, 0.0, 0.0),
                    remaining: 0.2,
                },
            ],
            kinematic_gravity: Vec::new(),
            pending_native_damage: Vec::new(),
            deferred_asset_invalidations: Vec::new(),
            elapsed_time: 0.0,
            paused: false,
            time_scale: 1.0,
            pending_step_dt: None,
            active_step_dt: None,
        });

        world.run_system_once(step_pie_world).unwrap();

        let static_tr = *world.get::<Transform>(static_ent).unwrap();
        let kin_tr = *world.get::<Transform>(kin_ent).unwrap();
        let dyn_tr = *world.get::<Transform>(dyn_ent).unwrap();
        assert!((static_tr.translation - Vec3::new(0.0, 0.5, 0.0)).length() < 1e-6);
        assert!(kin_tr.translation.x > 3.05, "kin_dummy should move in same frame, got {}", kin_tr.translation.x);
        assert!(dyn_tr.translation.x > 6.05, "dyn_box should move in same frame, got {}", dyn_tr.translation.x);

        let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
        let phys = pie.physics.read().unwrap();
        let (static_col_pos, _) = phys.get_collider_world_transform("static_box").unwrap();
        let (kin_col_pos, _) = phys.get_collider_world_transform("kin_dummy").unwrap();
        let (dyn_phys_pos, _) = phys.get_entity_transform("dyn_box").unwrap();
        assert!((static_col_pos - Vec3::new(0.0, 0.5, 0.0)).length() < 1e-5);
        assert!(
            (kin_col_pos - kin_tr.translation).length() < 1e-4,
            "kinematic visual ({:?}) and collider ({:?}) must match in the same frame",
            kin_tr.translation,
            kin_col_pos
        );
        assert!(
            (dyn_phys_pos - dyn_tr.translation).length() < 1e-4,
            "dynamic visual and physics must match"
        );
        drop(phys);

        let ev_queue = world.resource::<RuntimeEventQueue>();
        let step_ev = ev_queue
            .outgoing
            .iter()
            .find_map(|e| match e {
                RuntimeEvent::PieScriptStep { dynamic_entities, .. } => Some(dynamic_entities),
                _ => None,
            })
            .expect("PieScriptStep event emitted");
        let synced_ids: Vec<&str> = step_ev.iter().map(|s| s.entity_id.as_str()).collect();
        assert!(synced_ids.contains(&"kin_dummy"));
        assert!(synced_ids.contains(&"dyn_box"));
        assert!(!synced_ids.contains(&"static_box"));
    }

    #[test]
    fn pie_hierarchy_dirty_flush_and_scale_sync_keep_colliders_aligned() {
        use bevy::ecs::system::RunSystemOnce;

        let mut physics = PhysicsWorld::new([0.0, -9.81, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "child".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(3.0, 1.0, 0.0),
            shape: ColliderShapeKind::Box,
            size: [1.0, 1.0, 1.0],
            offset: [0.0, 0.5, 0.0],
            ..Default::default()
        });
        physics.flush_query_pipeline();

        let mut world = World::new();
        world.init_resource::<PieWorldSlot>();
        let root_entity = world.spawn(Transform::default()).id();
        let camera_entity = world.spawn(Transform::default()).id();

        let parent_ent = world
            .spawn((
                DojoEntityMarker {
                    entity_id: "parent".into(),
                    domain_id: "pie:hier".into(),
                },
                Transform::from_xyz(1.0, 0.0, 0.0),
            ))
            .id();
        let child_ent = world
            .spawn((
                DojoEntityMarker {
                    entity_id: "child".into(),
                    domain_id: "pie:hier".into(),
                },
                Transform::from_xyz(2.0, 1.0, 0.0),
            ))
            .id();
        world.entity_mut(root_entity).add_child(parent_ent);
        world.entity_mut(parent_ent).add_child(child_ent);

        let mut entity_map = HashMap::new();
        entity_map.insert("parent".into(), parent_ent);
        entity_map.insert("child".into(), child_ent);

        let mut entity_mobility = HashMap::new();
        entity_mobility.insert("parent".into(), EntityMobility::Movable);
        entity_mobility.insert("child".into(), EntityMobility::Movable);

        let mk_snap = |id: &str, pid: Option<&str>, enabled: bool| ScriptEntitySnapshot {
            id: id.into(),
            name: id.into(),
            parent_id: pid.map(str::to_string),
            enabled,
            mobility: EntityMobility::Movable,
            tags: Vec::new(),
            position: [0.0; 3],
            rotation_deg: [0.0; 3],
            quaternion: [0.0, 0.0, 0.0, 1.0],
            scale: [1.0, 1.0, 1.0],
            components: Vec::new(),
        };

        world.resource_mut::<PieWorldSlot>().active = Some(PieRuntimeState {
            session_id: "hier".into(),
            root_entity,
            camera_entity,
            camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
            entity_map,
            entity_meta: vec![
                mk_snap("parent", None, true),
                mk_snap("child", Some("parent"), true),
            ],
            entity_mobility,
            movable_meta_indices: Vec::new(),
            dirty_physics_transforms: HashSet::from(["parent".to_string()]),
            runtime_moved_entities: HashSet::new(),
            static_move_warned: HashSet::new(),
            physics: Arc::new(RwLock::new(physics)),
            player_entity_id: None,
            player_cc: None,
            player_anim: None,
            entity_anims: HashMap::new(),
            bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
            entity_anim_events_scratch: Vec::new(),
            deferred_player_models: Vec::new(),
            motion_trail: MotionTrail::default(),
            script_vm: None,
            script_run_id: None,
            browser_scripts: None,
            health_bars: HashMap::new(),
            afterimages: Default::default(),
            camera_shake: Default::default(),
            trigger_events_scratch: Vec::new(),
            space_jump_enabled: true,
            dynamic_entities: Vec::new(),
            active_impulses: Vec::new(),
            kinematic_gravity: Vec::new(),
            pending_native_damage: Vec::new(),
            deferred_asset_invalidations: Vec::new(),
            elapsed_time: 0.0,
            paused: false,
            time_scale: 1.0,
            pending_step_dt: None,
            active_step_dt: None,
        });

        // Move & rotate parent (+90 deg around Y -> +X local becomes -Z world), and scale child Y by 2.
        *world.get_mut::<Transform>(parent_ent).unwrap() =
            Transform::from_xyz(1.0, 0.0, 2.0).with_rotation(Quat::from_rotation_y(std::f32::consts::FRAC_PI_2));
        world.get_mut::<Transform>(child_ent).unwrap().scale = Vec3::new(1.0, 2.0, 1.0);

        world
            .run_system_once(
                |mut pie_slot: ResMut<PieWorldSlot>,
                 transforms: Query<&mut Transform, With<DojoEntityMarker>>,
                 parents: Query<&ChildOf>,
                 children_q: Query<&Children>,
                 markers_q: Query<&DojoEntityMarker>| {
                    let pie = pie_slot.active.as_mut().unwrap();
                    flush_dirty_pie_physics_transforms(
                        pie,
                        &transforms,
                        &parents,
                        &children_q,
                        &markers_q,
                        true,
                    );
                },
            )
            .unwrap();

        {
            let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
            let phys = pie.physics.read().unwrap();
            // Expected world pivot = (1, 0, 2) + rotY(90) * (2, 1, 0) = (1, 1, 0)
            // Scaled collider offset = (0, 0.5 * 2, 0) = (0, 1, 0) -> collider center = (1, 2, 0)
            let (col_pos, _) = phys.get_collider_world_transform("child").unwrap();
            assert!(
                (col_pos - Vec3::new(1.0, 2.0, 0.0)).length() < 1e-4,
                "expected child collider world center (1, 2, 0), got {:?}",
                col_pos
            );
            let hit = phys
                .query_raycast(
                    Vec3::new(1.0, 2.0, 3.0),
                    Vec3::NEG_Z,
                    5.0,
                    &dojo_schema::PhysicsQueryFilter::default(),
                )
                .expect("raycast hits moved child collider at (1, 2, 0)");
            assert_eq!(hit.entity_id.as_deref(), Some("child"));
        }

        // Test cascading enable/disable respecting child's own enabled=false state.
        world
            .run_system_once(
                |mut cmds: Commands,
                 children_q: Query<&Children>,
                 markers_q: Query<&DojoEntityMarker>,
                 mut pie_slot: ResMut<PieWorldSlot>| {
                    let pie = pie_slot.active.as_mut().unwrap();
                    apply_pie_entity_enabled(pie, "child", false, &mut cmds, &children_q, &markers_q);
                    apply_pie_entity_enabled(pie, "parent", false, &mut cmds, &children_q, &markers_q);
                    apply_pie_entity_enabled(pie, "parent", true, &mut cmds, &children_q, &markers_q);
                },
            )
            .unwrap();
        {
            let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
            let phys = pie.physics.read().unwrap();
            assert!(
                phys.query_raycast(
                    Vec3::new(1.0, 2.0, 3.0),
                    Vec3::NEG_Z,
                    5.0,
                    &dojo_schema::PhysicsQueryFilter::default(),
                )
                .is_none(),
                "child collider must stay disabled when parent is re-enabled while child.enabled == false"
            );
        }
    }

    #[test]
    fn sync_simulation_clock_tracks_pie_preview_and_edit_state() {
        use bevy::ecs::system::RunSystemOnce;

        let mut world = World::new();
        world.insert_resource(Time::<Virtual>::default());
        world.insert_resource(ActiveViewportState {
            target: ViewportTargetKind::Edit,
            id: "edit".into(),
        });
        world.insert_resource(AssetPreviewWorld {
            paused: true,
            time_scale: 0.25,
            ..default()
        });
        world.insert_resource(PieWorldSlot {
            active: Some(PieRuntimeState {
                session_id: "pie".into(),
                root_entity: Entity::PLACEHOLDER,
                camera_entity: Entity::PLACEHOLDER,
                camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
                entity_map: HashMap::new(),
                entity_meta: Vec::new(),
                entity_mobility: HashMap::new(),
                movable_meta_indices: Vec::new(),
                dirty_physics_transforms: HashSet::new(),
                runtime_moved_entities: HashSet::new(),
                static_move_warned: HashSet::new(),
                physics: Arc::new(RwLock::new(PhysicsWorld::new([0.0, -9.81, 0.0]))),
                player_entity_id: None,
                player_cc: None,
                player_anim: None,
                entity_anims: HashMap::new(),
                bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
                entity_anim_events_scratch: Vec::new(),
                deferred_player_models: Vec::new(),
                motion_trail: MotionTrail::default(),
                script_vm: None,
                script_run_id: Some(1),
                browser_scripts: Some(BrowserPieScripts {
                    run_id: 1,
                    ready: true,
                }),
                health_bars: HashMap::new(),
                afterimages: Default::default(),
                camera_shake: Default::default(),
                trigger_events_scratch: Vec::new(),
                space_jump_enabled: true,
                dynamic_entities: Vec::new(),
                active_impulses: Vec::new(),
                kinematic_gravity: Vec::new(),
                pending_native_damage: Vec::new(),
                deferred_asset_invalidations: Vec::new(),
                elapsed_time: 0.0,
                paused: false,
                time_scale: 0.35,
                pending_step_dt: None,
                active_step_dt: None,
            }),
        });

        // Edit target runs unpaused at 1.0x regardless of PIE/Preview settings.
        world.run_system_once(sync_simulation_clock).unwrap();
        {
            let vt = world.resource::<Time<Virtual>>();
            assert!(!vt.is_paused());
            assert!((vt.relative_speed() - 1.0).abs() < 1e-6);
        }

        // PIE target mirrors pie.time_scale and unpauses when browser scripts are ready.
        world.resource_mut::<ActiveViewportState>().target = ViewportTargetKind::Pie;
        world.run_system_once(sync_simulation_clock).unwrap();
        {
            let vt = world.resource::<Time<Virtual>>();
            assert!(!vt.is_paused());
            assert!((vt.relative_speed() - 0.35).abs() < 1e-6);
        }

        // PIE target pauses when browser_scripts are not yet ready.
        world
            .resource_mut::<PieWorldSlot>()
            .active
            .as_mut()
            .unwrap()
            .browser_scripts = Some(BrowserPieScripts {
            run_id: 1,
            ready: false,
        });
        world.run_system_once(sync_simulation_clock).unwrap();
        assert!(world.resource::<Time<Virtual>>().is_paused());

        // Ready again, explicit pie.paused pauses Time<Virtual>.
        {
            let mut slot = world.resource_mut::<PieWorldSlot>();
            let pie = slot.active.as_mut().unwrap();
            pie.browser_scripts.as_mut().unwrap().ready = true;
            pie.paused = true;
        }
        world.run_system_once(sync_simulation_clock).unwrap();
        assert!(world.resource::<Time<Virtual>>().is_paused());

        // Preview target mirrors preview_world.paused and preview_world.time_scale.
        world.resource_mut::<ActiveViewportState>().target = ViewportTargetKind::Preview;
        world.run_system_once(sync_simulation_clock).unwrap();
        {
            let vt = world.resource::<Time<Virtual>>();
            assert!(vt.is_paused());
            assert!((vt.relative_speed() - 0.25).abs() < 1e-6);
        }

        world.resource_mut::<AssetPreviewWorld>().paused = false;
        world.run_system_once(sync_simulation_clock).unwrap();
        {
            let vt = world.resource::<Time<Virtual>>();
            assert!(!vt.is_paused());
            assert!((vt.relative_speed() - 0.25).abs() < 1e-6);
        }
    }

    #[test]
    fn step_pie_frame_advances_pie_and_clocks_by_exact_dt_once() {
        use bevy::ecs::system::RunSystemOnce;
        use std::time::Duration;

        let cmd = serde_json::from_str::<RuntimeCommand>(r#"{"type":"StepPieFrame","dt":0.016666668}"#).unwrap();
        assert!(matches!(cmd, RuntimeCommand::StepPieFrame { .. }));

        let mut world = World::new();
        let mut real_time = Time::<Real>::default();
        real_time.advance_by(Duration::from_millis(250)); // Intentionally large real frame dt to verify step clamps/uses exact pending_step_dt
        world.insert_resource(real_time);
        world.insert_resource(Time::<Virtual>::default());
        world.insert_resource(Time::<()>::default());
        world.init_resource::<ButtonInput<KeyCode>>();
        world.init_resource::<MotionAssetBank>();
        world.init_resource::<MotionMatchingCacheRes>();
        world.init_resource::<WebInputState>();
        world.init_resource::<RuntimeEventQueue>();
        world.init_resource::<TelemetryBuffer>();
        world.init_resource::<VfxRenderSystemState>();
        world.init_resource::<AssetPreviewWorld>();
        world.insert_resource(ActiveViewportState {
            target: ViewportTargetKind::Pie,
            id: "pie".into(),
        });
        world.insert_resource(Assets::<cloth::ModelSidecar>::default());
        world.insert_resource(Assets::<cloth::ClothAsset>::default());
        world.insert_resource(Assets::<cloth::PhysicsBodyAsset>::default());

        let root_entity = world.spawn(Transform::default()).id();
        let camera_entity = world.spawn((Camera::default(), DojoOrbitCamera::default())).id();
        let step_dt = 1.0_f32 / 60.0;
        world.insert_resource(PieWorldSlot {
            active: Some(PieRuntimeState {
                session_id: "pie".into(),
                root_entity,
                camera_entity,
                camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
                entity_map: HashMap::new(),
                entity_meta: Vec::new(),
                entity_mobility: HashMap::new(),
                movable_meta_indices: Vec::new(),
                dirty_physics_transforms: HashSet::new(),
                runtime_moved_entities: HashSet::new(),
                static_move_warned: HashSet::new(),
                physics: Arc::new(RwLock::new(PhysicsWorld::new([0.0, -9.81, 0.0]))),
                player_entity_id: None,
                player_cc: None,
                player_anim: None,
                entity_anims: HashMap::new(),
                bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
                entity_anim_events_scratch: Vec::new(),
                deferred_player_models: Vec::new(),
                motion_trail: MotionTrail::default(),
                script_vm: None,
                script_run_id: Some(1),
                browser_scripts: Some(BrowserPieScripts {
                    run_id: 1,
                    ready: true,
                }),
                health_bars: HashMap::new(),
                afterimages: Default::default(),
                camera_shake: Default::default(),
                trigger_events_scratch: Vec::new(),
                space_jump_enabled: true,
                dynamic_entities: Vec::new(),
                active_impulses: Vec::new(),
                kinematic_gravity: Vec::new(),
                pending_native_damage: Vec::new(),
                deferred_asset_invalidations: Vec::new(),
                elapsed_time: 0.0,
                paused: true,
                time_scale: 1.0,
                pending_step_dt: Some(step_dt),
                active_step_dt: None,
            }),
        });

        world.run_system_once(step_pie_world).unwrap();
        world.run_system_once(sync_simulation_clock).unwrap();

        {
            let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
            assert!(pie.paused);
            assert!((pie.elapsed_time - step_dt).abs() < 1e-6);
            assert!(pie.pending_step_dt.is_none());
            assert!(pie.active_step_dt.is_some());
            let vt = world.resource::<Time<Virtual>>();
            assert!(vt.is_paused());
            assert!((vt.elapsed_secs() - step_dt).abs() < 1e-5);
            let gt = world.resource::<Time<()>>();
            assert!((gt.elapsed_secs() - step_dt).abs() < 1e-5);
        }

        // Next idle frame without StepPieFrame must freeze simulation clocks completely.
        world.run_system_once(step_pie_world).unwrap();
        world.run_system_once(sync_simulation_clock).unwrap();
        {
            let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
            assert!((pie.elapsed_time - step_dt).abs() < 1e-6);
            assert!(pie.active_step_dt.is_none());
            assert!((world.resource::<Time<Virtual>>().elapsed_secs() - step_dt).abs() < 1e-5);
        }
    }

    #[test]
    fn spawn_pie_dynamic_model_and_presentation_and_health_bar_work() {
        use bevy::asset::AssetPlugin;
        use bevy::ecs::system::RunSystemOnce;
        use dojo_schema::DynamicMaterialOverrideDoc;

        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<WorldAsset>()
            .init_asset::<Mesh>()
            .init_asset::<Image>()
            .init_asset::<StandardMaterial>()
            .init_asset::<LfpStyleMaterial>()
            .init_asset::<ProceduralSkyMaterial>()
            .init_asset::<cloth::ModelSidecar>()
            .init_asset::<cloth::ClothAsset>()
            .init_asset::<cloth::PhysicsBodyAsset>()
            .init_resource::<ModelAssetCache>()
            .init_resource::<LfpStyleGlobalSettings>()
            .init_resource::<GlobalAmbientLight>()
            .init_resource::<DojoRuntimeConfig>()
            .init_resource::<PrefabDocCache>()
            .init_resource::<AssetPreviewWorld>()
            .init_resource::<preview::PreviewCameraPoses>()
            .init_resource::<cloth::ClothPreviewOverrides>()
            .init_resource::<cloth::ClothDiagnosticsRequests>()
            .init_resource::<cloth::ClothBindingCache>()
            .init_resource::<EditorCameraMovement>()
            .init_resource::<MotionMatchingCacheRes>()
            .init_resource::<MotionAssetBank>()
            .init_resource::<MotionLoadJobs>()
            .init_resource::<DataAssetBank>()
            .init_resource::<VfxRenderSystemState>()
            .init_resource::<VfxGizmoAssets>()
            .init_resource::<DamageTextRing>()
            .init_resource::<PendingDamageNumberSpawns>()
            .init_resource::<PendingSurfaceFieldWrites>()
            .init_resource::<RuntimeCommandQueue>()
            .init_resource::<RuntimeEventQueue>()
            .init_resource::<ActiveViewportState>()
            .init_resource::<RuntimeDebugFlags>()
            .init_resource::<GizmoState>()
            .init_resource::<EditWorldState>()
            .init_resource::<PieWorldSlot>()
            .init_resource::<WebInputState>()
            .init_resource::<TelemetryBuffer>();

        let world = app.world_mut();
        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.5, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 1.0, 40.0],
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "robot_1".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(0.0, 0.9, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.35,
            height: 1.1,
            ..Default::default()
        });
        let root_entity = world.spawn(Transform::default()).id();
        let camera_entity = world.spawn((Camera::default(), DojoOrbitCamera::default())).id();
        let robot_ent = world
            .spawn((
                ChildOf(root_entity),
                DojoEntityMarker {
                    entity_id: "robot_1".into(),
                    domain_id: "pie:test".into(),
                },
                Transform::from_translation(Vec3::new(0.0, 0.9, 0.0)),
                Visibility::Inherited,
            ))
            .id();
        let mut entity_map = HashMap::new();
        entity_map.insert("robot_1".into(), robot_ent);
        let mut entity_mobility = HashMap::new();
        entity_mobility.insert("robot_1".into(), EntityMobility::Movable);

        world.resource_mut::<PieWorldSlot>().active = Some(PieRuntimeState {
            session_id: "test".into(),
            root_entity,
            camera_entity,
            camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
            entity_map,
            entity_meta: Vec::new(),
            entity_mobility,
            movable_meta_indices: Vec::new(),
            dirty_physics_transforms: HashSet::new(),
            runtime_moved_entities: HashSet::new(),
            static_move_warned: HashSet::new(),
            physics: Arc::new(RwLock::new(physics)),
            player_entity_id: None,
            player_cc: None,
            player_anim: None,
            entity_anims: HashMap::new(),
            bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
            entity_anim_events_scratch: Vec::new(),
            deferred_player_models: Vec::new(),
            motion_trail: MotionTrail::default(),
            script_vm: None,
            script_run_id: Some(11),
            browser_scripts: Some(BrowserPieScripts {
                run_id: 11,
                ready: true,
            }),
            health_bars: HashMap::new(),
            afterimages: Default::default(),
            camera_shake: Default::default(),
            trigger_events_scratch: Vec::new(),
            space_jump_enabled: true,
            dynamic_entities: Vec::new(),
            active_impulses: Vec::new(),
            kinematic_gravity: Vec::new(),
            pending_native_damage: Vec::new(),
            deferred_asset_invalidations: Vec::new(),
            elapsed_time: 0.0,
            paused: false,
            time_scale: 1.0,
            pending_step_dt: None,
            active_step_dt: None,
        });

        {
            let mut cmds = world.resource_mut::<RuntimeCommandQueue>();
            cmds.pending.push_back(RuntimeCommand::PreloadPieModel {
                run_id: 11,
                model_path: "assets/models/RobotEnforcer/debris/SM_Robot_Debris_Head.glb".into(),
            });
            cmds.pending.push_back(RuntimeCommand::SpawnPieDynamicModel {
                run_id: 11,
                entity_id: "debris_01".into(),
                model_path: "assets/models/RobotEnforcer/debris/SM_Robot_Debris_Head.glb".into(),
                position: [1.0, 2.0, -1.0],
                rotation: [0.0, 0.38268343, 0.0, 0.9238795],
                scale: [1.0, 1.0, 1.0],
                velocity: [2.0, 3.0, 0.0],
                angular_velocity: [0.0, 4.0, 2.0],
                collider_size: [0.36, 0.34, 0.42],
                collider_offset: [0.0, 0.05, 0.0],
                mass: 4.0,
                friction: 0.7,
                restitution: 0.3,
                linear_damping: 0.15,
                angular_damping: 0.55,
                gravity_scale: 1.0,
                world_only_collision: true,
                cast_shadow: true,
                receive_shadow: true,
                visible: true,
                material_overrides: vec![DynamicMaterialOverrideDoc {
                    slot: "Armor".into(),
                    material: "assets/materials/M_Robot_Melee_Armor.dmat.json".into(),
                }],
            });
            cmds.pending.push_back(RuntimeCommand::SetPieHealthBar {
                run_id: 11,
                entity_id: "robot_1".into(),
                fraction: 0.75,
                height: 2.1,
            });
            cmds.pending.push_back(RuntimeCommand::SetPieEntityPresentation {
                run_id: 11,
                entity_id: "robot_1".into(),
                visible: false,
                physics_enabled: false,
            });
        }
        world.run_system_once(process_runtime_commands).unwrap();

        assert!(
            world
                .resource::<ModelAssetCache>()
                .scenes
                .contains_key("models/RobotEnforcer/debris/SM_Robot_Debris_Head.glb"),
            "PreloadPieModel should cache normalized model key"
        );
        assert_eq!(*world.get::<Visibility>(robot_ent).unwrap(), Visibility::Hidden);

        let debris_ent = {
            let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
            assert!(pie.dynamic_entities.contains(&"debris_01".to_string()));
            assert_eq!(pie.health_bars.len(), 1);
            let phys = pie.physics.read().unwrap();
            assert!(
                phys.query_raycast(
                    Vec3::new(-2.0, 0.9, 0.0),
                    Vec3::X,
                    4.0,
                    &dojo_schema::PhysicsQueryFilter::default(),
                )
                .is_none(),
                "SetPieEntityPresentation physics_enabled=false must disable collider"
            );
            *pie.entity_map.get("debris_01").unwrap()
        };

        // Visual-only shrink via ApplyPieScriptTransforms(mask=4) must NOT dirty Rapier collider scale.
        {
            let mut cmds = world.resource_mut::<RuntimeCommandQueue>();
            cmds.pending.push_back(RuntimeCommand::ApplyPieScriptTransforms {
                run_id: 11,
                transforms: vec![PieScriptTransform {
                    entity_id: "debris_01".into(),
                    transform: dojo_schema::EntityTransformDoc {
                        position: [1.0, 2.0, -1.0],
                        rotation: [0.0, 0.0, 0.0],
                        scale: [0.25, 0.25, 0.25],
                    },
                    mask: Some(4),
                }],
            });
            cmds.pending.push_back(RuntimeCommand::SetPieHealthBar {
                run_id: 11,
                entity_id: "robot_1".into(),
                fraction: 0.0,
                height: 0.0,
            });
        }
        world.run_system_once(process_runtime_commands).unwrap();

        assert!((world.get::<Transform>(debris_ent).unwrap().scale.x - 0.25).abs() < 1e-5);
        {
            let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
            assert!(
                !pie.dirty_physics_transforms.contains("debris_01"),
                "scale-only transform on dynamic entity must not shrink Rapier collider"
            );
            assert!(
                pie.health_bars.is_empty(),
                "SetPieHealthBar with height<=0 must remove and despawn HUD bar"
            );
        }

        // DestroyPieDynamicEntity removes both Bevy entity and physics body cleanly.
        world
            .resource_mut::<RuntimeCommandQueue>()
            .pending
            .push_back(RuntimeCommand::DestroyPieDynamicEntity {
                run_id: 11,
                entity_id: "debris_01".into(),
            });
        world.run_system_once(process_runtime_commands).unwrap();
        let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
        assert!(!pie.dynamic_entities.contains(&"debris_01".to_string()));
        assert!(!pie.entity_map.contains_key("debris_01"));
    }

    #[test]
    fn invalidate_asset_defers_destructive_eviction_during_pie_and_flushes_on_exit() {
        use bevy::asset::AssetPlugin;
        use bevy::ecs::system::RunSystemOnce;

        const DASH: &str = "animations/SchoolGirl/SchoolGirl_Dash_8_02.danim";
        const MODEL: &str = "models/RobotEnforcer/debris/SM_Robot_Debris_Head.glb";

        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<WorldAsset>()
            .init_asset::<Mesh>()
            .init_asset::<Image>()
            .init_asset::<StandardMaterial>()
            .init_asset::<LfpStyleMaterial>()
            .init_asset::<ProceduralSkyMaterial>()
            .init_asset::<cloth::ModelSidecar>()
            .init_asset::<cloth::ClothAsset>()
            .init_asset::<cloth::PhysicsBodyAsset>()
            .init_resource::<ModelAssetCache>()
            .init_resource::<LfpStyleGlobalSettings>()
            .init_resource::<GlobalAmbientLight>()
            .init_resource::<DojoRuntimeConfig>()
            .init_resource::<PrefabDocCache>()
            .init_resource::<AssetPreviewWorld>()
            .init_resource::<preview::PreviewCameraPoses>()
            .init_resource::<cloth::ClothPreviewOverrides>()
            .init_resource::<cloth::ClothDiagnosticsRequests>()
            .init_resource::<cloth::ClothBindingCache>()
            .init_resource::<EditorCameraMovement>()
            .init_resource::<MotionMatchingCacheRes>()
            .init_resource::<MotionAssetBank>()
            .init_resource::<MotionLoadJobs>()
            .init_resource::<DataAssetBank>()
            .init_resource::<VfxRenderSystemState>()
            .init_resource::<VfxGizmoAssets>()
            .init_resource::<DamageTextRing>()
            .init_resource::<PendingDamageNumberSpawns>()
            .init_resource::<PendingSurfaceFieldWrites>()
            .init_resource::<RuntimeCommandQueue>()
            .init_resource::<RuntimeEventQueue>()
            .init_resource::<ActiveViewportState>()
            .init_resource::<RuntimeDebugFlags>()
            .init_resource::<GizmoState>()
            .init_resource::<EditWorldState>()
            .init_resource::<PieWorldSlot>()
            .init_resource::<WebInputState>()
            .init_resource::<TelemetryBuffer>();

        let world = app.world_mut();
        world
            .resource_mut::<MotionAssetBank>()
            .register_danim_bytes(
                DASH,
                include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Dash_8_02.danim"),
            )
            .unwrap();
        let dummy_scene = world
            .resource_mut::<Assets<WorldAsset>>()
            .add(WorldAsset::new(World::new()));
        world
            .resource_mut::<ModelAssetCache>()
            .scenes
            .insert(MODEL.into(), dummy_scene);

        let root_entity = world.spawn(Transform::default()).id();
        let camera_entity = world.spawn((Camera::default(), DojoOrbitCamera::default())).id();
        world.resource_mut::<PieWorldSlot>().active = Some(PieRuntimeState {
            session_id: "test_pie".into(),
            root_entity,
            camera_entity,
            camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
            entity_map: HashMap::new(),
            entity_meta: Vec::new(),
            entity_mobility: HashMap::new(),
            movable_meta_indices: Vec::new(),
            dirty_physics_transforms: HashSet::new(),
            runtime_moved_entities: HashSet::new(),
            static_move_warned: HashSet::new(),
            physics: Arc::new(RwLock::new(PhysicsWorld::new([0.0, -9.81, 0.0]))),
            player_entity_id: None,
            player_cc: None,
            player_anim: None,
            entity_anims: HashMap::new(),
            bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
            entity_anim_events_scratch: Vec::new(),
            deferred_player_models: Vec::new(),
            motion_trail: MotionTrail::default(),
            script_vm: None,
            script_run_id: Some(42),
            browser_scripts: Some(BrowserPieScripts {
                run_id: 42,
                ready: true,
            }),
            health_bars: HashMap::new(),
            afterimages: Default::default(),
            camera_shake: Default::default(),
            trigger_events_scratch: Vec::new(),
            space_jump_enabled: true,
            dynamic_entities: Vec::new(),
            active_impulses: Vec::new(),
            kinematic_gravity: Vec::new(),
            pending_native_damage: Vec::new(),
            deferred_asset_invalidations: Vec::new(),
            elapsed_time: 0.0,
            paused: false,
            time_scale: 1.0,
            pending_step_dt: None,
            active_step_dt: None,
        });

        // Invalidate both a specific .danim clip and full cache ("") during live PIE.
        {
            let mut cmds = world.resource_mut::<RuntimeCommandQueue>();
            cmds.pending.push_back(RuntimeCommand::InvalidateAsset {
                asset_path: DASH.into(),
            });
            cmds.pending.push_back(RuntimeCommand::InvalidateAsset {
                asset_path: String::new(),
            });
        }
        world.run_system_once(process_runtime_commands).unwrap();

        assert!(
            world.resource::<MotionAssetBank>().clips.contains_key(DASH),
            "PIE must not evict live .danim clips mid-run"
        );
        assert!(
            world.resource::<ModelAssetCache>().scenes.contains_key(MODEL),
            "PIE must not evict live model cache mid-run"
        );

        // Exiting PIE must flush all deferred invalidations cleanly.
        world
            .resource_mut::<RuntimeCommandQueue>()
            .pending
            .push_back(RuntimeCommand::ExitPlayMode {
                session_id: "test_pie".into(),
            });
        world.run_system_once(process_runtime_commands).unwrap();

        assert!(
            !world.resource::<MotionAssetBank>().clips.contains_key(DASH),
            "ExitPlayMode must flush deferred .danim invalidation"
        );
        assert!(
            !world.resource::<ModelAssetCache>().scenes.contains_key(MODEL),
            "ExitPlayMode must flush deferred full cache invalidation"
        );
    }

    #[test]
    fn pie_kinematic_gravity_falls_lands_sleeps_and_respects_disabled_physics() {
        use bevy::ecs::system::RunSystemOnce;
        use dojo_schema::{CollisionPreset, EntityMobility};
        use std::time::Duration;

        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.5, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 1.0, 40.0],
            collision_preset: CollisionPreset::WorldStatic,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "npc_foot".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(4.0, 3.0, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.32,
            height: 1.16,
            offset: [0.0, 0.9, 0.0],
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "dummy_center".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(6.0, 3.9, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.35,
            height: 1.1,
            offset: [0.0, 0.0, 0.0],
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "npc_disabled".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(8.0, 8.5, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.34,
            height: 1.12,
            offset: [0.0, 0.9, 0.0],
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });
        physics.set_entity_enabled("npc_disabled", false);
        physics.flush_query_pipeline();

        let mut world = World::new();
        let mut time = Time::<Real>::default();
        time.advance_by(Duration::from_secs_f32(1.0 / 60.0));
        world.insert_resource(time);
        world.init_resource::<ButtonInput<KeyCode>>();
        world.init_resource::<MotionAssetBank>();
        world.init_resource::<MotionMatchingCacheRes>();
        world.init_resource::<WebInputState>();
        world.init_resource::<PieWorldSlot>();
        world.init_resource::<RuntimeEventQueue>();
        world.init_resource::<TelemetryBuffer>();
        world.init_resource::<VfxRenderSystemState>();
        world.insert_resource(Assets::<cloth::ModelSidecar>::default());
        world.insert_resource(Assets::<cloth::ClothAsset>::default());
        world.insert_resource(Assets::<cloth::PhysicsBodyAsset>::default());

        let root_entity = world.spawn(Transform::default()).id();
        let camera_entity = world.spawn((Camera::default(), DojoOrbitCamera::default())).id();
        let spawn_marker = |world: &mut World, id: &str, pos: Vec3| {
            let e = world
                .spawn((
                    DojoEntityMarker {
                        entity_id: id.into(),
                        domain_id: "pie:grav".into(),
                    },
                    Transform::from_translation(pos),
                ))
                .id();
            world.entity_mut(root_entity).add_child(e);
            e
        };
        let npc_foot_ent = spawn_marker(&mut world, "npc_foot", Vec3::new(4.0, 3.0, 0.0));
        let dummy_center_ent = spawn_marker(&mut world, "dummy_center", Vec3::new(6.0, 3.9, 0.0));
        let npc_disabled_ent = spawn_marker(&mut world, "npc_disabled", Vec3::new(8.0, 8.5, 0.0));

        let mut entity_map = HashMap::new();
        entity_map.insert("npc_foot".into(), npc_foot_ent);
        entity_map.insert("dummy_center".into(), dummy_center_ent);
        entity_map.insert("npc_disabled".into(), npc_disabled_ent);
        let mut entity_mobility = HashMap::new();
        entity_mobility.insert("npc_foot".into(), EntityMobility::Movable);
        entity_mobility.insert("dummy_center".into(), EntityMobility::Movable);
        entity_mobility.insert("npc_disabled".into(), EntityMobility::Movable);

        world.resource_mut::<PieWorldSlot>().active = Some(PieRuntimeState {
            session_id: "grav".into(),
            root_entity,
            camera_entity,
            camera_pivot_offset: PIE_CAMERA_PIVOT_OFFSET,
            entity_map,
            entity_meta: Vec::new(),
            entity_mobility,
            movable_meta_indices: Vec::new(),
            dirty_physics_transforms: HashSet::new(),
            runtime_moved_entities: HashSet::new(),
            static_move_warned: HashSet::new(),
            physics: Arc::new(RwLock::new(physics)),
            player_entity_id: None,
            player_cc: None,
            player_anim: None,
            entity_anims: HashMap::new(),
            bone_poses: Arc::new(RwLock::new(PieBonePoseCache::default())),
            entity_anim_events_scratch: Vec::new(),
            deferred_player_models: Vec::new(),
            motion_trail: MotionTrail::default(),
            script_vm: None,
            script_run_id: Some(5),
            browser_scripts: Some(BrowserPieScripts {
                run_id: 5,
                ready: true,
            }),
            health_bars: HashMap::new(),
            afterimages: Default::default(),
            camera_shake: Default::default(),
            trigger_events_scratch: Vec::new(),
            space_jump_enabled: true,
            dynamic_entities: Vec::new(),
            active_impulses: Vec::new(),
            kinematic_gravity: vec![
                PieKinematicGravity {
                    entity_id: "npc_foot".into(),
                    vy: 0.0,
                    gravity_scale: 1.0,
                    grounded: false,
                    supported_by_dynamic: false,
                    last_world_pos: Vec3::splat(f32::NAN),
                },
                PieKinematicGravity {
                    entity_id: "dummy_center".into(),
                    vy: 0.0,
                    gravity_scale: 1.0,
                    grounded: false,
                    supported_by_dynamic: false,
                    last_world_pos: Vec3::splat(f32::NAN),
                },
                PieKinematicGravity {
                    entity_id: "npc_disabled".into(),
                    vy: 0.0,
                    gravity_scale: 1.0,
                    grounded: false,
                    supported_by_dynamic: false,
                    last_world_pos: Vec3::splat(f32::NAN),
                },
            ],
            pending_native_damage: Vec::new(),
            deferred_asset_invalidations: Vec::new(),
            elapsed_time: 0.0,
            paused: false,
            time_scale: 1.0,
            pending_step_dt: None,
            active_step_dt: None,
        });

        let step_once = |world: &mut World| {
            world
                .resource_mut::<PieWorldSlot>()
                .active
                .as_mut()
                .unwrap()
                .pending_step_dt = Some(1.0 / 60.0);
            world.run_system_once(step_pie_world).unwrap();
        };

        // 1. After 10 frames (0.167s), floating NPCs are smoothly falling mid-air (not teleported),
        //    and physics-disabled NPC stays untouched at y=8.5.
        for _ in 0..10 {
            step_once(&mut world);
        }
        let y_foot_mid = world.get::<Transform>(npc_foot_ent).unwrap().translation.y;
        let y_dummy_mid = world.get::<Transform>(dummy_center_ent).unwrap().translation.y;
        let y_disabled_mid = world.get::<Transform>(npc_disabled_ent).unwrap().translation.y;
        assert!(y_foot_mid > 2.2 && y_foot_mid < 2.95, "expected smooth fall mid-air, got y={y_foot_mid}");
        assert!(y_dummy_mid > 3.1 && y_dummy_mid < 3.85, "expected smooth dummy fall mid-air, got y={y_dummy_mid}");
        assert!((y_disabled_mid - 8.5).abs() < 1e-5, "disabled physics NPC must not be moved by gravity");

        // 2. Step 45 more frames (~0.92s total > sqrt(2*3.0/16)=0.612s): both land accurately and go to sleep.
        for _ in 0..45 {
            step_once(&mut world);
        }
        let y_foot_land = world.get::<Transform>(npc_foot_ent).unwrap().translation.y;
        let y_dummy_land = world.get::<Transform>(dummy_center_ent).unwrap().translation.y;
        assert!(y_foot_land.abs() < 1e-3, "foot-pivot NPC must land at y=0.0, got {y_foot_land}");
        assert!((y_dummy_land - 0.9).abs() < 1e-3, "center-pivot dummy must land with bottom at y=0 (pivot y=0.9), got {y_dummy_land}");

        // Next frame must emit no movement for sleeping grounded NPCs.
        world.resource_mut::<RuntimeEventQueue>().outgoing.clear();
        step_once(&mut world);
        {
            let ev_queue = world.resource::<RuntimeEventQueue>();
            let moved: Vec<&str> = ev_queue
                .outgoing
                .iter()
                .filter_map(|e| match e {
                    RuntimeEvent::PieScriptStep { dynamic_entities, .. } => Some(dynamic_entities),
                    _ => None,
                })
                .flatten()
                .map(|s| s.entity_id.as_str())
                .collect();
            assert!(!moved.contains(&"npc_foot"));
            assert!(!moved.contains(&"dummy_center"));
        }

        // 3. Re-enable npc_disabled and verify it now falls smoothly and lands at y=0.0.
        {
            let pie = world.resource::<PieWorldSlot>().active.as_ref().unwrap();
            pie.physics.write().unwrap().set_entity_enabled("npc_disabled", true);
        }
        for _ in 0..75 {
            step_once(&mut world);
        }
        let y_enabled_land = world.get::<Transform>(npc_disabled_ent).unwrap().translation.y;
        assert!(y_enabled_land.abs() < 1e-3, "re-enabled NPC must fall and land at y=0.0, got {y_enabled_land}");
    }
}
