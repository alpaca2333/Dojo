use crate::scene::{EntityTransformDoc, LfpStyleSettingsDoc, SceneDocument, Vec3Tuple};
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
    pub show_ik_rays: Option<bool>,
    pub show_foot_lock_debug: Option<bool>,
    pub show_mm_trajectory: Option<bool>,
    pub show_mm_pose_features: Option<bool>,
    pub show_mm_chooser_debug: Option<bool>,
    pub show_mm_speed_graph: Option<bool>,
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
/// 1:1 Serde mirror of `ViewportInputFrame` in `src/engine/runtime/IDojoRuntimeBridge.ts`.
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

/// Multi-actor preview descriptor (up to 50 actors for `MotionDbEditor`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewActorTransformDoc {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub position: Vec3Tuple,
    #[serde(default)]
    pub rotation_deg: Vec3Tuple,
    #[serde(default = "default_preview_actor_color")]
    pub color_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_path: Option<String>,
}

/// 1:1 Rust mirror of TypeScript `RuntimeCommand` in `src/engine/runtime/IDojoRuntimeBridge.ts`.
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
    EnterPlayMode { session_id: String },
    #[serde(rename_all = "camelCase")]
    ExitPlayMode { session_id: String },
    #[serde(rename_all = "camelCase")]
    SetPaused { paused: bool },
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
    #[serde(rename_all = "camelCase")]
    SetDebugFlags { flags: DebugFlagsPatch },
    ResetCamera,
    #[serde(rename_all = "camelCase")]
    FocusEntity { entity_id: String },
    #[serde(rename_all = "camelCase")]
    OrbitCamera { delta_yaw: f32, delta_pitch: f32 },
    #[serde(rename_all = "camelCase")]
    PanCamera { delta_x: f32, delta_y: f32 },
    #[serde(rename_all = "camelCase")]
    ZoomCamera { delta: f32 },
    #[serde(rename_all = "camelCase")]
    PickEntityAt {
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
    ReleasePreview { owner_id: String },
    #[serde(rename_all = "camelCase")]
    SeekPreview { owner_id: String, time_sec: f32 },
    #[serde(rename_all = "camelCase")]
    SetPreviewActors {
        owner_id: String,
        actors: Vec<PreviewActorTransformDoc>,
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
pub struct PieEntityTransformSync {
    pub entity_id: String,
    pub position: Vec3Tuple,
    pub quaternion: [f32; 4],
    pub scale: Vec3Tuple,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RuntimeEvent {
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
    TriggerOverlap {
        session_id: String,
        kind: String,
        trigger_entity_id: String,
        other_entity_id: String,
    },
    #[serde(rename_all = "camelCase")]
    PieEntitiesSync {
        session_id: String,
        elapsed_time: f32,
        entities: Vec<PieEntityTransformSync>,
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
