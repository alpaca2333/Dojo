//! Cross-platform ScriptVm trait, EntityHandle/WorldApi command protocol, and script diagnostics.

pub mod host_js;

use dojo_schema::{
    CameraShakePreset, DamageTextStyleConfig, EntityTransformDoc, PhysicsQueryRequest,
    PhysicsQueryResponse,
};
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
    PlayCameraShake {
        preset: CameraShakePreset,
        #[serde(default)]
        id: Option<String>,
        #[serde(default, rename = "loop")]
        looping: bool,
    },
    StopCameraShake { id: String },
    SetTimeScale { scale: f32 },
    SpawnVfx {
        asset_path: String,
        options: serde_json::Value,
    },
    SpawnDamageNumber {
        world_pos: [f32; 3],
        value: i32,
        #[serde(default)]
        fill_rgba: u32,
        #[serde(default)]
        outline_rgba: u32,
        #[serde(default)]
        scale: f32,
        #[serde(default)]
        duration: f32,
        #[serde(default)]
        flags: u32,
    },
    SetDamageTextStyle {
        style: DamageTextStyleConfig,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_damage_number_mutation_round_trips_json() {
        let mutation = ScriptWorldMutation::SpawnDamageNumber {
            world_pos: [1.25, 2.5, -3.75],
            value: 4200,
            fill_rgba: 0xFFAA2BFF,
            outline_rgba: 0x0A0A0FF2,
            scale: 1.35,
            duration: 1.05,
            flags: 4,
        };
        let encoded = serde_json::to_string(&mutation).expect("serialize");
        let decoded: ScriptWorldMutation = serde_json::from_str(&encoded).expect("deserialize");
        match decoded {
            ScriptWorldMutation::SpawnDamageNumber {
                world_pos,
                value,
                fill_rgba,
                outline_rgba,
                scale,
                duration,
                flags,
            } => {
                assert_eq!(world_pos, [1.25, 2.5, -3.75]);
                assert_eq!(value, 4200);
                assert_eq!(fill_rgba, 0xFFAA2BFF);
                assert_eq!(outline_rgba, 0x0A0A0FF2);
                assert!((scale - 1.35).abs() < 1e-6);
                assert!((duration - 1.05).abs() < 1e-6);
                assert_eq!(flags, 4);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn set_damage_text_style_mutation_round_trips_json() {
        let mutation = ScriptWorldMutation::SetDamageTextStyle {
            style: DamageTextStyleConfig {
                font_size_px: Some(32.0),
                italic_shear: Some(0.12),
                spread_x_px: Some(54.0),
                spread_y_px: Some(26.0),
                ..Default::default()
            },
        };
        let encoded = serde_json::to_string(&mutation).expect("serialize");
        let decoded: ScriptWorldMutation = serde_json::from_str(&encoded).expect("deserialize");
        match decoded {
            ScriptWorldMutation::SetDamageTextStyle { style } => {
                assert_eq!(style.font_size_px, Some(32.0));
                assert_eq!(style.italic_shear, Some(0.12));
                assert_eq!(style.spread_x_px, Some(54.0));
                assert_eq!(style.spread_y_px, Some(26.0));
                assert_eq!(style.outline_width, None);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}
