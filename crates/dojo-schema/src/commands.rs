use crate::scene::{EntityDoc, EntityTransformDoc, LfpStyleSettingsDoc, SceneDocument, Vec3Tuple};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewportTargetKind {
    Edit,
    Pie,
    Preview,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GizmoModeDoc {
    Select,
    Translate,
    Rotate,
    Scale,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GizmoSpaceDoc {
    World,
    Local,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DebugFlagsPatch {
    pub show_mesh: Option<bool>,
    pub show_skeleton: Option<bool>,
    pub show_joint_axes: Option<bool>,
    pub show_sockets: Option<bool>,
    pub show_capsule: Option<bool>,
    pub show_root_motion_trail: Option<bool>,
    pub show_root_trajectory: Option<bool>,
    #[serde(rename = "showIKRays", alias = "showIkRays")]
    pub show_ik_rays: Option<bool>,
    pub show_foot_lock_debug: Option<bool>,
    #[serde(rename = "showMMTrajectory", alias = "showMmTrajectory")]
    pub show_mm_trajectory: Option<bool>,
    #[serde(rename = "showMMPoseFeatures", alias = "showMmPoseFeatures")]
    pub show_mm_pose_features: Option<bool>,
    #[serde(rename = "showMMChooserDebug", alias = "showMmChooserDebug")]
    pub show_mm_chooser_debug: Option<bool>,
    #[serde(rename = "showMMSpeedGraph", alias = "showMmSpeedGraph")]
    pub show_mm_speed_graph: Option<bool>,
    #[serde(rename = "showMMBlockTransition", alias = "showMmBlockTransition")]
    pub show_mm_block_transition: Option<bool>,
}

/// Input key bitmask constants shared with TypeScript `ViewportInputFrame`.
pub const INPUT_KEY_SPRINT: u32 = 1 << 0;
pub const INPUT_KEY_JUMP: u32 = 1 << 1;
pub const INPUT_KEY_INTERACT: u32 = 1 << 2;
pub const INPUT_KEY_DODGE: u32 = 1 << 3;
pub const INPUT_KEY_WALK: u32 = 1 << 4;
pub const INPUT_KEY_CROUCH: u32 = 1 << 5;
pub const INPUT_KEY_STRAFE_TOGGLE: u32 = 1 << 6;

/// Normalized viewport input packet captured by React `ViewportPanel` and forwarded to WASM.
/// 1:1 Serde mirror of `ViewportInputFrame` in `src/engine/runtime/RuntimeProtocol.ts`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ViewportInputFrame {
    pub viewport_width: f32,
    pub viewport_height: f32,
    pub dpr: f32,
    pub pointer_x: f32,
    pub pointer_y: f32,
    pub pointer_delta_x: f32,
    pub pointer_delta_y: f32,
    pub wheel_delta_y: f32,
    pub buttons_mask: u32,
    pub modifiers_mask: u32,
    pub orbit_delta_yaw: f32,
    pub orbit_delta_pitch: f32,
    pub pan_delta_x: f32,
    pub pan_delta_y: f32,
    pub zoom_delta: f32,
    pub move_axis_x: f32,
    pub move_axis_y: f32,
    pub keys_down_mask: u32,
    pub keys_pressed_mask: u32,
}

fn default_preview_actor_color() -> String {
    "#3b82f6".to_string()
}

/// A PSDB entry plays its indexed sample range on the session's preview model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewActorClipDoc {
    pub id: String,
    pub clip_path: String,
    pub first_sample_time: f32,
    pub last_sample_time: f32,
    #[serde(default = "default_preview_actor_color")]
    pub color_hex: String,
}

/// Editable single-clip playback settings; the sampled tracks still come from the `.danim` asset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimationPreviewClipDoc {
    pub clip_path: String,
    pub duration_sec: f32,
    pub looping: bool,
    pub extract_root_motion: bool,
    pub root_motion_axes: [bool; 3], // XZ, Y, yaw
    pub hitboxes: Vec<PreviewHitboxDoc>,
    pub sockets: Vec<PreviewSocketDoc>,
    #[serde(default)]
    pub vfx_notifies: Vec<PreviewVfxNotifyDoc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewVfxNotifyDoc {
    pub id: String,
    pub is_state: bool,
    pub start_sec: f32,
    pub end_sec: f32,
    pub vfx: String,
    pub bone: Option<String>,
    pub offset: Vec3Tuple,
    pub rotation_deg: Vec3Tuple,
    pub scale: f32,
    #[serde(default = "default_true")]
    pub attached: bool,
    #[serde(default)]
    pub destroy_at_end: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSocketDoc {
    pub bone: String,
    pub offset: Vec3Tuple,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewHitboxDoc {
    pub start_sec: f32,
    pub end_sec: f32,
    pub radius: f32,
    pub bone: Option<String>,
    pub offset: Vec3Tuple,
}

fn default_one() -> f32 {
    1.0
}

fn default_blend_in() -> f32 {
    0.08
}

fn default_blend_out() -> f32 {
    0.15
}

fn default_turn_speed_deg() -> f32 {
    3000.0
}

fn default_true() -> bool {
    true
}

fn default_seed() -> u32 {
    1337
}

fn default_sphere_radius() -> f32 {
    0.6
}

fn default_angular_damping() -> f32 {
    8.0
}

fn default_step_pie_dt() -> f32 {
    1.0 / 60.0
}

fn default_unit_vec3() -> Vec3Tuple {
    [1.0, 1.0, 1.0]
}

fn default_zero_vec3_cmd() -> Vec3Tuple {
    [0.0, 0.0, 0.0]
}

fn default_identity_quat() -> [f32; 4] {
    [0.0, 0.0, 0.0, 1.0]
}

fn default_one_u32() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiePlayerHudHealthDoc {
    pub current: f32,
    pub max: f32,
    pub ratio: f32,
    #[serde(default)]
    pub is_dead: bool,
    #[serde(default)]
    pub last_damage_time: f32,
    #[serde(default)]
    pub last_damage_amount: f32,
    #[serde(default)]
    pub respawn_remaining: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiePlayerHudResourceDoc {
    pub mana: f32,
    pub max_mana: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiePlayerHudSkillDoc {
    pub slot: String,
    pub key_label: String,
    pub row_name: String,
    pub display_name: String,
    pub icon_id: String,
    #[serde(default)]
    pub cooldown_remaining: f32,
    #[serde(default)]
    pub cooldown_total: f32,
    #[serde(default)]
    pub mana_cost: f32,
    #[serde(default = "default_true")]
    pub can_afford: bool,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub pressed: bool,
    #[serde(default)]
    pub stacks: u32,
    #[serde(default)]
    pub is_ultimate: bool,
    #[serde(default)]
    pub accent_color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiePlayerHudDamageIndicatorDoc {
    pub id: u32,
    pub angle_deg: f32,
    pub age_sec: f32,
    pub duration_sec: f32,
    pub intensity: f32,
    #[serde(default = "default_one_u32")]
    pub hit_count: u32,
    #[serde(default)]
    pub is_omnidirectional: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiePlayerHudShieldDoc {
    pub current: f32,
    pub max: f32,
    pub ratio: f32,
    #[serde(default)]
    pub regenerating: bool,
    #[serde(default)]
    pub regen_delay_remaining: f32,
    #[serde(default)]
    pub regen_delay_total: f32,
    #[serde(default)]
    pub last_hit_time: f32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshOverlayDynamicParamsDoc {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shield_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_world_pos: Option<Vec3Tuple>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_radius: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_duration: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_color_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_intensity: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pulse_strength: Option<f32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiePlayerHudStateDoc {
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub elapsed_time: f32,
    #[serde(default)]
    pub health: Option<PiePlayerHudHealthDoc>,
    #[serde(default)]
    pub shield: Option<PiePlayerHudShieldDoc>,
    #[serde(default)]
    pub resource: Option<PiePlayerHudResourceDoc>,
    #[serde(default)]
    pub skills: Vec<PiePlayerHudSkillDoc>,
    #[serde(default)]
    pub damage_indicators: Vec<PiePlayerHudDamageIndicatorDoc>,
}

fn default_debris_size() -> Vec3Tuple {
    [0.3, 0.3, 0.3]
}

fn default_debris_mass() -> f32 {
    3.0
}

fn default_debris_friction() -> f32 {
    0.72
}

fn default_debris_restitution() -> f32 {
    0.25
}

fn default_debris_linear_damping() -> f32 {
    0.15
}

fn default_debris_angular_damping() -> f32 {
    0.6
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicMaterialOverrideDoc {
    pub slot: String,
    pub material: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieActionSegmentDoc {
    pub start_time: f32,
    pub end_time: f32,
    #[serde(default = "default_one")]
    pub play_rate: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraShakePreset {
    pub duration_sec: f32,
    pub frequency_hz: f32,
    pub horizontal_m: f32,
    pub vertical_m: f32,
    pub roll_deg: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DamageTextStyleConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic_shear: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outline_width: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_outline_rgba: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub letter_spacing: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rise_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spread_x_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spread_y_px: Option<f32>,
}

/// 1:1 Rust mirror of TypeScript `RuntimeCommand` in `src/engine/runtime/RuntimeProtocol.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RuntimeCommand {
    #[serde(rename_all = "camelCase")]
    LoadScene {
        session_id: String,
        doc: SceneDocument,
    },
    #[serde(rename_all = "camelCase")]
    SetActiveViewport {
        target: ViewportTargetKind,
        id: String,
    },
    #[serde(rename_all = "camelCase")]
    EnterPlayMode {
        session_id: String,
        #[serde(default)]
        script_run_id: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    ExitPlayMode { session_id: String },
    #[serde(rename_all = "camelCase")]
    PieScriptsReady { run_id: u32 },
    #[serde(rename_all = "camelCase")]
    ApplyPieScriptTransforms {
        run_id: u32,
        transforms: Vec<PieScriptTransform>,
    },
    #[serde(rename_all = "camelCase")]
    ApplyPieScriptEnabled {
        run_id: u32,
        changes: Vec<PieScriptEnabledChange>,
    },
    #[serde(rename_all = "camelCase")]
    PlayPiePlayerAction {
        run_id: u32,
        action_id: u32,
        clip_path: String,
        #[serde(default = "default_one")]
        play_rate: f32,
        #[serde(default = "default_blend_in")]
        blend_in: f32,
        #[serde(default = "default_blend_out")]
        blend_out: f32,
        #[serde(default = "default_true")]
        use_root_motion: bool,
        #[serde(default = "default_true")]
        lock_movement: bool,
        #[serde(default)]
        target_yaw_rad: Option<f32>,
        #[serde(default = "default_turn_speed_deg")]
        turn_speed_deg: f32,
        #[serde(default)]
        segments: Vec<PieActionSegmentDoc>,
        #[serde(default)]
        max_duration: Option<f32>,
    },
    #[serde(rename_all = "camelCase")]
    StartPiePlayerCustomMove {
        run_id: u32,
        distance: f32,
        duration: f32,
        #[serde(default)]
        yaw_rad: Option<f32>,
        #[serde(default = "default_true")]
        use_ease_out_curve: bool,
    },
    #[serde(rename_all = "camelCase")]
    StopPiePlayerAction {
        run_id: u32,
        #[serde(default)]
        action_id: Option<u32>,
        #[serde(default = "default_blend_out")]
        blend_out: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetPiePlayerActionRate {
        run_id: u32,
        action_id: u32,
        play_rate: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetPiePlayerActionRootMotion {
        run_id: u32,
        action_id: u32,
        #[serde(default = "default_true")]
        use_root_motion: bool,
    },
    #[serde(rename_all = "camelCase")]
    PlayPieEntityAnim {
        run_id: u32,
        entity_id: String,
        play_id: u32,
        clip_path: String,
        #[serde(default = "default_true")]
        looping: bool,
        #[serde(default = "default_one")]
        play_rate: f32,
        #[serde(default = "default_blend_in")]
        blend_in: f32,
        #[serde(default)]
        start_time: f32,
        #[serde(default)]
        hold_end: bool,
    },
    #[serde(rename_all = "camelCase")]
    StopPieEntityAnim {
        run_id: u32,
        entity_id: String,
        #[serde(default = "default_blend_out")]
        blend_out: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetPieEntityAnimRate {
        run_id: u32,
        entity_id: String,
        play_rate: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetPieHealthBar {
        run_id: u32,
        entity_id: String,
        fraction: f32,
        height: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetPiePlayerHud {
        run_id: u32,
        hud: PiePlayerHudStateDoc,
    },
    #[serde(rename_all = "camelCase")]
    SetPieSpaceJumpEnabled {
        run_id: u32,
        enabled: bool,
    },
    #[serde(rename_all = "camelCase")]
    ApplyPieEntityImpulse {
        run_id: u32,
        entity_id: String,
        displacement: Vec3Tuple,
        duration: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetPieMeshOverlay {
        run_id: u32,
        entity_id: String,
        selection: crate::overlay::MeshOverlayOverride,
    },
    #[serde(rename_all = "camelCase")]
    SetPieOverlayParams {
        run_id: u32,
        entity_id: String,
        params: MeshOverlayDynamicParamsDoc,
    },
    #[serde(rename_all = "camelCase")]
    SetPieScriptUiLayer {
        run_id: u32,
        layer: crate::script_ui::ScriptUiLayerDoc,
    },
    #[serde(rename_all = "camelCase")]
    RemovePieScriptUiLayer {
        run_id: u32,
        layer_id: String,
    },
    #[serde(rename_all = "camelCase")]
    PieUiPointer {
        input: crate::script_ui::ScriptUiPointerInput,
    },
    #[serde(rename_all = "camelCase")]
    PieHudPointer {
        input: PieHudPointerInput,
    },
    #[serde(rename_all = "camelCase")]
    SetPieHudMobileMode {
        enabled: bool,
    },
    #[serde(rename_all = "camelCase")]
    PlayPieCameraShake {
        run_id: u32,
        preset: CameraShakePreset,
        #[serde(default)]
        id: Option<String>,
        #[serde(default, rename = "loop")]
        looping: bool,
    },
    #[serde(rename_all = "camelCase")]
    StopPieCameraShake {
        run_id: u32,
        id: String,
    },
    #[serde(rename_all = "camelCase")]
    SpawnPieVfx {
        run_id: u32,
        vfx_id: u32,
        asset_path: String,
        position: Vec3Tuple,
        #[serde(default)]
        rotation_deg: Vec3Tuple,
        #[serde(default = "default_one")]
        scale: f32,
        #[serde(default = "default_one")]
        intensity: f32,
        #[serde(default)]
        looping: Option<bool>,
        #[serde(default = "default_one")]
        playback_speed: f32,
        #[serde(default = "default_seed")]
        seed: u32,
        #[serde(default = "default_true")]
        auto_destroy: bool,
        #[serde(default)]
        parent_entity_id: Option<String>,
        #[serde(default)]
        bone_name: Option<String>,
        #[serde(default)]
        offset: Vec3Tuple,
        #[serde(default)]
        params: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    UpdatePieVfx {
        run_id: u32,
        vfx_id: u32,
        #[serde(default)]
        position: Option<Vec3Tuple>,
        #[serde(default)]
        rotation_deg: Option<Vec3Tuple>,
        #[serde(default)]
        scale: Option<f32>,
        #[serde(default)]
        intensity: Option<f32>,
        #[serde(default)]
        params: Option<serde_json::Map<String, serde_json::Value>>,
    },
    #[serde(rename_all = "camelCase")]
    StopPieVfx {
        run_id: u32,
        vfx_id: u32,
        #[serde(default = "default_true")]
        graceful: bool,
    },
    #[serde(rename_all = "camelCase")]
    SpawnPieDynamicSphere {
        run_id: u32,
        entity_id: String,
        position: Vec3Tuple,
        velocity: Vec3Tuple,
        #[serde(default = "default_sphere_radius")]
        radius: f32,
        #[serde(default = "default_angular_damping")]
        angular_damping: f32,
        #[serde(default)]
        linear_damping: f32,
        #[serde(default = "default_one")]
        gravity_scale: f32,
        #[serde(default)]
        lock_rotations: bool,
        #[serde(default)]
        color: Option<String>,
        #[serde(default)]
        visible: bool,
    },
    #[serde(rename_all = "camelCase")]
    DestroyPieDynamicEntity {
        run_id: u32,
        entity_id: String,
    },
    #[serde(rename_all = "camelCase")]
    PreloadPieModel {
        run_id: u32,
        model_path: String,
    },
    #[serde(rename_all = "camelCase")]
    SpawnPieDynamicModel {
        run_id: u32,
        entity_id: String,
        model_path: String,
        position: Vec3Tuple,
        #[serde(default = "default_identity_quat")]
        rotation: [f32; 4],
        #[serde(default = "default_unit_vec3")]
        scale: Vec3Tuple,
        #[serde(default = "default_zero_vec3_cmd")]
        velocity: Vec3Tuple,
        #[serde(default = "default_zero_vec3_cmd")]
        angular_velocity: Vec3Tuple,
        #[serde(default = "default_debris_size")]
        collider_size: Vec3Tuple,
        #[serde(default = "default_zero_vec3_cmd")]
        collider_offset: Vec3Tuple,
        #[serde(default = "default_debris_mass")]
        mass: f32,
        #[serde(default = "default_debris_friction")]
        friction: f32,
        #[serde(default = "default_debris_restitution")]
        restitution: f32,
        #[serde(default = "default_debris_linear_damping")]
        linear_damping: f32,
        #[serde(default = "default_debris_angular_damping")]
        angular_damping: f32,
        #[serde(default = "default_one")]
        gravity_scale: f32,
        #[serde(default = "default_true")]
        world_only_collision: bool,
        #[serde(default = "default_true")]
        cast_shadow: bool,
        #[serde(default = "default_true")]
        receive_shadow: bool,
        #[serde(default = "default_true")]
        visible: bool,
        #[serde(default)]
        material_overrides: Vec<DynamicMaterialOverrideDoc>,
    },
    #[serde(rename_all = "camelCase")]
    SetPieEntityPresentation {
        run_id: u32,
        entity_id: String,
        visible: bool,
        physics_enabled: bool,
    },
    #[serde(rename_all = "camelCase")]
    SetPaused { paused: bool },
    #[serde(rename_all = "camelCase")]
    StepPieFrame {
        #[serde(default = "default_step_pie_dt")]
        dt: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetTimeScale { scale: f32 },
    #[serde(rename_all = "camelCase")]
    SelectEntity {
        session_id: String,
        entity_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ApplyEntityTransform {
        session_id: String,
        entity_id: String,
        transform: EntityTransformDoc,
    },
    #[serde(rename_all = "camelCase")]
    SetGizmoMode { mode: GizmoModeDoc },
    #[serde(rename_all = "camelCase")]
    SetGizmoSpace { space: GizmoSpaceDoc },
    #[serde(rename_all = "camelCase")]
    SetGizmoSnap { enabled: bool },
    #[serde(rename_all = "camelCase")]
    GizmoPointerHover { ndc_x: f32, ndc_y: f32 },
    #[serde(rename_all = "camelCase")]
    GizmoPointerDown { ndc_x: f32, ndc_y: f32 },
    #[serde(rename_all = "camelCase")]
    GizmoPointerMove { ndc_x: f32, ndc_y: f32 },
    GizmoPointerUp,
    GizmoPointerCancel,
    #[serde(rename_all = "camelCase")]
    SetLfpStyle { settings: LfpStyleSettingsDoc },
    SetRenderFeatures { features: crate::RenderFeatures },
    #[serde(rename_all = "camelCase")]
    SetDamageTextStyle { style: DamageTextStyleConfig },
    #[serde(rename_all = "camelCase")]
    SetDebugFlags { flags: DebugFlagsPatch },
    ResetCamera,
    #[serde(rename_all = "camelCase")]
    ResetPreviewCamera {
        owner_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        distance: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pitch: Option<f32>,
    },
    #[serde(rename_all = "camelCase")]
    FocusEntity { entity_id: String },
    #[serde(rename_all = "camelCase")]
    OrbitCamera { delta_yaw: f32, delta_pitch: f32 },
    #[serde(rename_all = "camelCase")]
    LookEditorCamera {
        target: ViewportTargetKind,
        id: String,
        delta_yaw: f32,
        delta_pitch: f32,
    },
    #[serde(rename_all = "camelCase")]
    SetEditorCameraMovement {
        target: ViewportTargetKind,
        id: String,
        /// Right, world up, and forward, respectively. Zero stops flight.
        direction: Vec3Tuple,
        /// Use the view heading without its pitch (LMB navigation).
        #[serde(default)]
        level_forward: bool,
    },
    #[serde(rename_all = "camelCase")]
    PanCamera {
        delta_x: f32,
        delta_y: f32,
        /// Touch viewport height in CSS pixels; requests surface-anchored screen-space pan.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        viewport_height: Option<f32>,
    },
    #[serde(rename_all = "camelCase")]
    ZoomCamera { delta: f32 },
    #[serde(rename_all = "camelCase")]
    PickEntityAt {
        ndc_x: f32,
        ndc_y: f32,
        request_id: u32,
    },
    #[serde(rename_all = "camelCase")]
    PickSceneDropPoint {
        session_id: String,
        ndc_x: f32,
        ndc_y: f32,
        request_id: u32,
    },
    #[serde(rename_all = "camelCase")]
    SpawnPreview {
        owner_id: String,
        asset_kind: String,
        asset_path: String,
    },
    #[serde(rename_all = "camelCase")]
    GetClothDiagnostics { request_id: u32 },
    #[serde(rename_all = "camelCase")]
    ConfigureClothPreview {
        owner_id: String,
        cloth: Option<serde_json::Value>,
        physics: Option<serde_json::Value>,
        show_proxy: bool,
        show_colliders: bool,
        simulate: bool,
        #[serde(default)]
        reset: bool,
    },
    #[serde(rename_all = "camelCase")]
    ReleasePreview { owner_id: String },
    /// Studio ground stage (floor + metric grid) visibility for the focused VFX preview session.
    #[serde(rename_all = "camelCase")]
    SetPreviewGroundVisible { visible: bool },
    #[serde(rename_all = "camelCase")]
    SeekPreview { owner_id: String, time_sec: f32 },
    #[serde(rename_all = "camelCase")]
    SetPreviewModel {
        owner_id: String,
        model_path: Option<String>,
        root_bone: String,
    },
    #[serde(rename_all = "camelCase")]
    SetAnimationPreview {
        owner_id: String,
        clip: Option<AnimationPreviewClipDoc>,
    },
    #[serde(rename_all = "camelCase")]
    SetPreviewActors {
        owner_id: String,
        actors: Vec<PreviewActorClipDoc>,
        time_sec: f32,
    },
    #[serde(rename_all = "camelCase")]
    InvalidateAsset { asset_path: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickCandidate {
    pub entity_id: String,
    pub distance: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieScriptTransform {
    pub entity_id: String,
    pub transform: EntityTransformDoc,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieScriptEnabledChange {
    pub entity_id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieScriptTrigger {
    pub entered: bool,
    pub trigger_entity_id: String,
    pub other_entity_id: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieActionWindows {
    pub allow_next_attack_stage: bool,
    pub forbid_interrupt: bool,
    pub disable_move: bool,
    pub disable_attack: bool,
    pub disable_skills: bool,
    pub defending: bool,
    pub unselectable: bool,
    pub allow_move_cancel: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieHitboxWindowStatus {
    pub id: String,
    pub bone: String,
    pub radius: f32,
    pub center: crate::ScriptVec3Doc,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiePlayerActionStatus {
    pub action_id: u32,
    /// Montage time (not the source clip time used by NotifyStates).
    pub time: f32,
    pub duration: f32,
    pub active: bool,
    pub finished: bool,
    #[serde(default)]
    pub windows: PieActionWindows,
    /// Hitbox profile indices fired in this step, not persistent action state.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hit_detections: Vec<u32>,
    /// Active bone-attached `HitboxWindow` NotifyState volumes sampled this step.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hitbox_windows: Vec<PieHitboxWindowStatus>,
    #[serde(default)]
    pub move_cancelled: bool,
    /// The move-cancelled action can still hand off to the next attack stage.
    #[serde(default)]
    pub move_cancel_combo_open: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieEntityAnimEvent {
    pub entity_id: String,
    pub play_id: u32,
    /// `"finished"` or `"notify"`.
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
    pub time: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PieHudPointerInput {
    pub pointer_id: i64,
    /// `"down"` | `"move"` | `"up"` | `"cancel"`
    pub phase: String,
    pub x: f32,
    pub y: f32,
    pub viewport_w: f32,
    pub viewport_h: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RuntimeEvent {
    RenderFeaturesChanged { features: crate::RenderFeatures },
    #[serde(rename_all = "camelCase")]
    ClothDiagnostics { request_id: u32, instances: Vec<serde_json::Value> },
    #[serde(rename_all = "camelCase")]
    Ready {
        backend: String,
        adapter_name: String,
    },
    #[serde(rename_all = "camelCase")]
    SceneLoaded {
        session_id: String,
        entity_count: usize,
    },
    #[serde(rename_all = "camelCase")]
    PlayStateChanged {
        session_id: String,
        play_state: String,
    },
    #[serde(rename_all = "camelCase")]
    PickResult {
        request_id: u32,
        candidates: Vec<PickCandidate>,
    },
    #[serde(rename_all = "camelCase")]
    SceneDropPointResult {
        request_id: u32,
        position: Option<Vec3Tuple>,
    },
    #[serde(rename_all = "camelCase")]
    GizmoHoverChanged { axis: Option<String> },
    #[serde(rename_all = "camelCase")]
    EntityTransformPreview {
        session_id: String,
        entity_id: String,
        transform: EntityTransformDoc,
    },
    #[serde(rename_all = "camelCase")]
    EntityTransformCommitted {
        session_id: String,
        entity_id: String,
        before: EntityTransformDoc,
        transform: EntityTransformDoc,
        transaction_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ConsoleLog {
        level: String,
        channel: String,
        source: String,
        message: String,
        entity_id: Option<String>,
        script_path: Option<String>,
        line: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    PlayerPoseSummary {
        position: Vec3Tuple,
        grounded: bool,
    },
    #[serde(rename_all = "camelCase")]
    PieScriptMount {
        run_id: u32,
        entities: Vec<EntityDoc>,
    },
    #[serde(rename_all = "camelCase")]
    PieScriptStep {
        run_id: u32,
        dt: f32,
        elapsed_time: f32,
        move_axis_x: f32,
        move_axis_y: f32,
        keys_down_mask: u32,
        keys_pressed_mask: u32,
        player: Option<PieScriptTransform>,
        triggers: Vec<PieScriptTrigger>,
        #[serde(default)]
        aim_world_pos: Option<Vec3Tuple>,
        #[serde(default)]
        camera_yaw: f32,
        #[serde(default)]
        action_state: Option<PiePlayerActionStatus>,
        #[serde(default)]
        dynamic_entities: Vec<PieScriptTransform>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        entity_anim_events: Vec<PieEntityAnimEvent>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        ui_events: Vec<crate::script_ui::ScriptUiEvent>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ui_pointer: Option<[f32; 4]>,
        #[serde(default)]
        ui_input_captured: bool,
        #[serde(default)]
        ui_touch_layout: bool,
    },
    #[serde(rename_all = "camelCase")]
    PieVirtualKey {
        code: String,
        down: bool,
    },
    #[serde(rename_all = "camelCase")]
    MotionMatchingSnapshot { snapshot: serde_json::Value },
    #[serde(rename_all = "camelCase")]
    MotionMatchingProgress {
        phase: String,
        progress: f32,
        completed: usize,
        total: usize,
        loaded_bytes: u64,
        label: String,
    },
    #[serde(rename_all = "camelCase")]
    ModelLoadStatus {
        pending: usize,
        active_path: Option<String>,
        failed_path: Option<String>,
        error: Option<String>,
    },
}

/// Fixed offsets into the 60Hz shared `Float32Array` telemetry buffer (`TelemetrySlot` in TS).
pub const TELEMETRY_SLOT_COUNT: usize = 32;
pub const TELEMETRY_FPS: usize = 0;
pub const TELEMETRY_FRAME_TIME_MS: usize = 1;
pub const TELEMETRY_PIE_ELAPSED_TIME: usize = 2;
pub const TELEMETRY_ENTITY_COUNT: usize = 3;
pub const TELEMETRY_PLAYER_POS_X: usize = 4;
pub const TELEMETRY_PLAYER_POS_Y: usize = 5;
pub const TELEMETRY_PLAYER_POS_Z: usize = 6;
pub const TELEMETRY_PLAYER_SPEED_H: usize = 7;
pub const TELEMETRY_PLAYER_GROUNDED: usize = 8;
pub const TELEMETRY_ACTIVE_CLIP_TIME: usize = 9;
pub const TELEMETRY_ACTIVE_CLIP_DURATION: usize = 10;
pub const TELEMETRY_MM_POSE_INDEX: usize = 11;
pub const TELEMETRY_MM_BEST_COST: usize = 12;
pub const TELEMETRY_MM_SEARCH_TIME_US: usize = 13;
pub const TELEMETRY_VFX_ACTIVE_PARTICLES: usize = 14;
pub const TELEMETRY_VFX_ACTIVE_INSTANCES: usize = 15;
pub const TELEMETRY_PLAYER_SCREEN_X: usize = 16;
pub const TELEMETRY_PLAYER_SCREEN_Y: usize = 17;
pub const TELEMETRY_PLAYER_SCREEN_VISIBLE: usize = 18;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_flags_accept_editor_acronyms_and_partial_updates() {
        let command = serde_json::from_str::<RuntimeCommand>(
            r#"{"type":"SetDebugFlags","flags":{"showIKRays":true,"showMMTrajectory":false,"showMMPoseFeatures":false,"showMMChooserDebug":true,"showRootTrajectory":false}}"#,
        )
        .unwrap();
        let RuntimeCommand::SetDebugFlags { flags } = command else {
            panic!("not debug flags");
        };
        assert_eq!(flags.show_ik_rays, Some(true));
        assert_eq!(flags.show_mm_trajectory, Some(false));
        assert_eq!(flags.show_mm_pose_features, Some(false));
        assert_eq!(flags.show_mm_chooser_debug, Some(true));
        assert_eq!(flags.show_root_trajectory, Some(false));
        assert_eq!(flags.show_capsule, None);
    }

    #[test]
    fn damage_text_style_command_accepts_camel_case_and_partial_updates() {
        let full = serde_json::from_str::<RuntimeCommand>(
            r#"{"type":"SetDamageTextStyle","style":{"fontSizePx":42,"fontWeight":0.04,"italicShear":0.15,"outlineWidth":0.18,"defaultOutlineRgba":305419896,"letterSpacing":1.15,"risePx":64,"spreadXPx":52,"spreadYPx":30}}"#,
        )
        .unwrap();
        let RuntimeCommand::SetDamageTextStyle { style } = full else {
            panic!("not SetDamageTextStyle");
        };
        assert_eq!(style.font_size_px, Some(42.0));
        assert_eq!(style.font_weight, Some(0.04));
        assert_eq!(style.italic_shear, Some(0.15));
        assert_eq!(style.outline_width, Some(0.18));
        assert_eq!(style.default_outline_rgba, Some(305419896));
        assert_eq!(style.letter_spacing, Some(1.15));
        assert_eq!(style.rise_px, Some(64.0));
        assert_eq!(style.spread_x_px, Some(52.0));
        assert_eq!(style.spread_y_px, Some(30.0));

        let partial = serde_json::from_str::<RuntimeCommand>(
            r#"{"type":"SetDamageTextStyle","style":{"fontSizePx":28,"spreadXPx":60}}"#,
        )
        .unwrap();
        let RuntimeCommand::SetDamageTextStyle { style: p } = partial else {
            panic!("not partial SetDamageTextStyle");
        };
        assert_eq!(p.font_size_px, Some(28.0));
        assert_eq!(p.spread_x_px, Some(60.0));
        assert_eq!(p.spread_y_px, None);
        assert_eq!(p.outline_width, None);
    }
}
