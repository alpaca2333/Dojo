use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VfxTimingDoc {
    #[serde(default)]
    pub delay: f32,
    #[serde(default = "default_one")]
    pub duration: f32,
}

fn default_one() -> f32 {
    1.0
}

impl Default for VfxTimingDoc {
    fn default() -> Self {
        Self {
            delay: 0.0,
            duration: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VfxBurstDoc {
    #[serde(default)]
    pub time: f32,
    #[serde(default)]
    pub count: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct VfxSpawnDoc {
    #[serde(default)]
    pub rate: Option<Value>,
    #[serde(default)]
    pub spacing: Option<f32>,
    #[serde(default)]
    pub bursts: Vec<VfxBurstDoc>,
    #[serde(default = "default_max_particles")]
    pub max_particles: usize,
}

fn default_max_particles() -> usize {
    256
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct VfxLayerTransformDoc {
    #[serde(default)]
    pub position: Option<Value>,
    #[serde(default)]
    pub rotation_deg: Option<Value>,
    #[serde(default)]
    pub scale: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct VfxLayerRenderDoc {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub mesh: Option<String>,
    #[serde(default)]
    pub material: Option<Value>,
    #[serde(default)]
    pub velocity_scale: Option<f32>,
    #[serde(default)]
    pub length_scale: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VfxLayerDoc {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// "particles" | "particle" | "ribbon" | "mesh" | "light" | "procedural"
    pub kind: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub max_particles: Option<usize>,
    #[serde(default)]
    pub space: Option<String>,
    #[serde(default)]
    pub timing: VfxTimingDoc,
    #[serde(default)]
    pub transform: Option<VfxLayerTransformDoc>,
    #[serde(default)]
    pub spawn: Option<VfxSpawnDoc>,
    #[serde(default)]
    pub init: Vec<Value>,
    #[serde(default)]
    pub update: Vec<Value>,
    #[serde(default)]
    pub render: Option<VfxLayerRenderDoc>,
    #[serde(default)]
    pub lifetime: Option<Value>,
    #[serde(default)]
    pub size: Option<Value>,
    #[serde(default)]
    pub speed: Option<Value>,
    #[serde(default)]
    pub color: Option<Value>,
    #[serde(default)]
    pub intensity: Option<Value>,
    #[serde(default)]
    pub distance: Option<f32>,
    #[serde(default)]
    pub decay: Option<f32>,
    #[serde(default)]
    pub gravity: Option<Value>,
    #[serde(default)]
    pub drag: Option<Value>,
    #[serde(default)]
    pub mesh: Option<String>,
    #[serde(default)]
    pub material: Option<Value>,
    #[serde(default)]
    pub procedural_type: Option<String>,
    #[serde(default)]
    pub props: Option<Value>,
    #[serde(flatten)]
    pub extra: HashMap<String, Value>,
}

impl VfxLayerDoc {
    pub fn is_particle_kind(&self) -> bool {
        self.kind == "particle" || self.kind == "particles"
    }

    pub fn effective_max_particles(&self) -> usize {
        self.max_particles
            .or_else(|| self.spawn.as_ref().map(|s| s.max_particles))
            .unwrap_or(256)
    }

    pub fn effective_material(&self) -> Option<&Value> {
        self.render
            .as_ref()
            .and_then(|r| r.material.as_ref())
            .or(self.material.as_ref())
    }

    pub fn effective_mesh_uri(&self) -> Option<&str> {
        self.render
            .as_ref()
            .and_then(|r| r.mesh.as_deref())
            .or(self.mesh.as_deref())
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VfxDocument {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default = "default_one")]
    pub duration: f32,
    #[serde(rename = "loop", default = "default_true")]
    pub looping: bool,
    #[serde(default = "default_one")]
    pub playback_speed: f32,
    #[serde(default)]
    pub stepped_fps: f32,
    #[serde(default)]
    pub enable_preview_kick_arc: bool,
    #[serde(default)]
    pub params: HashMap<String, Value>,
    #[serde(default)]
    pub layers: Vec<VfxLayerDoc>,
}

fn default_v1() -> u32 {
    1
}

impl VfxDocument {
    pub fn default_param_values(&self) -> HashMap<String, Value> {
        let mut out = HashMap::new();
        for (k, v) in &self.params {
            if let Some(def) = v.get("default") {
                out.insert(k.clone(), def.clone());
            }
        }
        out
    }

    pub fn should_preview_kick_arc(&self) -> bool {
        if self.enable_preview_kick_arc {
            return true;
        }
        self.layers.iter().any(|l| {
            l.enabled
                && l.is_particle_kind()
                && l.spawn.as_ref().and_then(|s| s.spacing).unwrap_or(0.0) > 0.0
        })
    }
}
