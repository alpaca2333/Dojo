//! Cross-platform ScriptVm trait, EntityHandle/WorldApi command protocol, and script diagnostics.

pub mod host_js;

use dojo_schema::{CameraShakePreset, EntityTransformDoc, PhysicsQueryRequest, PhysicsQueryResponse};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use thiserror::Error;

pub type EntityHandle = u32;
pub type PhysicsQueryHandler = Arc<dyn Fn(&PhysicsQueryRequest) -> PhysicsQueryResponse + Send + Sync>;

#[derive(Debug, Error)]
pub enum ScriptVmError {
    #[error("Script load error ({path}): {message}")]
    LoadError { path: String, message: String },
    #[error("Script runtime fault ({path}::{hook}): {message}")]
    RuntimeFault {
        path: String,
        hook: String,
        message: String,
    },
    #[error("VM backend unavailable: {0}")]
    BackendUnavailable(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScriptConsoleEntry {
    pub level: String,
    pub channel: String,
    pub source: String,
    pub message: String,
    pub entity_id: Option<String>,
    pub script_path: Option<String>,
    pub line: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ScriptInputSnapshot {
    pub move_x: f32,
    pub move_y: f32,
    pub keys_down: Vec<String>,
    pub keys_pressed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScriptTriggerEvent {
    pub kind: String, // "enter" | "exit"
    pub trigger_entity_id: String,
    pub other_entity_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op")]
pub enum ScriptWorldMutation {
    SetPosition {
        entity_id: String,
        x: f32,
        y: f32,
        z: f32,
    },
    SetPositionY {
        entity_id: String,
        y: f32,
    },
    Translate {
        entity_id: String,
        dx: f32,
        dy: f32,
        dz: f32,
    },
    SetRotationDeg {
        entity_id: String,
        x: f32,
        y: f32,
        z: f32,
    },
    RotateY {
        entity_id: String,
        rad: f32,
    },
    SetScale {
        entity_id: String,
        x: f32,
        y: f32,
        z: f32,
    },
    SetEnabled {
        entity_id: String,
        enabled: bool,
    },
    EmitSignal {
        entity_id: String,
        signal: String,
        payload: serde_json::Value,
    },
    SpawnPrefab {
        prefab_path: String,
        transform: Option<EntityTransformDoc>,
        name: Option<String>,
    },
    SetMeshOverlay { entity_id: String, selection: dojo_schema::overlay::MeshOverlayOverride },
    PlayCameraShake { preset: CameraShakePreset },
    SetTimeScale { scale: f32 },
    SpawnVfx {
        asset_path: String,
        options: serde_json::Value,
    },
    Log(ScriptConsoleEntry),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScriptEntitySnapshot {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub enabled: bool,
    #[serde(default)]
    pub mobility: dojo_schema::EntityMobility,
    pub tags: Vec<String>,
    pub position: [f32; 3],
    pub rotation_deg: [f32; 3],
    pub quaternion: [f32; 4],
    pub scale: [f32; 3],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MountedScriptSpec {
    pub entity_id: String,
    pub script_path: String,
    pub props: serde_json::Value,
}

/// Unified Script VM abstraction implemented by V8 (desktop), QuickJS-NG (lightweight/mobile),
/// and Browser JS (via dojo-web WASM bridge).
pub trait ScriptVm: Send {
    fn name(&self) -> &'static str;
    fn set_physics_query_handler(&mut self, _handler: Option<PhysicsQueryHandler>) {}
    fn load_bundle(&mut self, bundle_js: &str) -> Result<(), ScriptVmError>;
    fn mount_scripts(
        &mut self,
        entities: &[ScriptEntitySnapshot],
        mounts: &[MountedScriptSpec],
    ) -> Result<(), ScriptVmError>;
    fn start_all(&mut self) -> Result<Vec<ScriptWorldMutation>, ScriptVmError>;
    fn fixed_update(
        &mut self,
        dt: f32,
        elapsed: f32,
        entities: &[ScriptEntitySnapshot],
        input: &ScriptInputSnapshot,
        triggers: &[ScriptTriggerEvent],
    ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError>;
    fn update(
        &mut self,
        dt: f32,
        elapsed: f32,
        entities: &[ScriptEntitySnapshot],
        input: &ScriptInputSnapshot,
    ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError>;
    fn dispose(&mut self);
}
