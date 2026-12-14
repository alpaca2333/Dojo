use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct ScriptVec3Doc {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ScriptQuatDoc {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub w: f32,
}

impl Default for ScriptQuatDoc {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            z: 0.0,
            w: 1.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PhysicsQueryShape {
    Sphere {
        radius: f32,
    },
    Box {
        #[serde(rename = "halfExtents")]
        half_extents: ScriptVec3Doc,
    },
    Capsule {
        #[serde(rename = "halfHeight")]
        half_height: f32,
        radius: f32,
    },
}

fn default_true() -> bool {
    true
}

fn default_max_hits() -> usize {
    32
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PhysicsQueryFilter {
    pub exclude_entity_ids: Vec<String>,
    pub include_entity_ids: Vec<String>,
    pub required_tags: Vec<String>,
    pub any_tags: Vec<String>,
    pub exclude_tags: Vec<String>,
    pub include_triggers: bool,
    #[serde(default = "default_true")]
    pub include_solid: bool,
    #[serde(default = "default_true")]
    pub include_static: bool,
    #[serde(default = "default_true")]
    pub include_movable: bool,
    #[serde(default = "default_max_hits")]
    pub max_hits: usize,
}

impl Default for PhysicsQueryFilter {
    fn default() -> Self {
        Self {
            exclude_entity_ids: Vec::new(),
            include_entity_ids: Vec::new(),
            required_tags: Vec::new(),
            any_tags: Vec::new(),
            exclude_tags: Vec::new(),
            include_triggers: false,
            include_solid: true,
            include_static: true,
            include_movable: true,
            max_hits: default_max_hits(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum PhysicsQueryRequest {
    #[serde(rename_all = "camelCase")]
    Raycast {
        origin: ScriptVec3Doc,
        direction: ScriptVec3Doc,
        #[serde(default = "default_max_distance")]
        max_distance: f32,
        #[serde(default)]
        filter: PhysicsQueryFilter,
    },
    #[serde(rename_all = "camelCase")]
    RaycastAll {
        origin: ScriptVec3Doc,
        direction: ScriptVec3Doc,
        #[serde(default = "default_max_distance")]
        max_distance: f32,
        #[serde(default)]
        filter: PhysicsQueryFilter,
    },
    #[serde(rename_all = "camelCase")]
    ShapeCast {
        shape: PhysicsQueryShape,
        origin: ScriptVec3Doc,
        direction: ScriptVec3Doc,
        #[serde(default = "default_max_distance")]
        max_distance: f32,
        #[serde(default)]
        rotation: Option<ScriptQuatDoc>,
        #[serde(default)]
        filter: PhysicsQueryFilter,
    },
    #[serde(rename_all = "camelCase")]
    ShapeCastAll {
        shape: PhysicsQueryShape,
        origin: ScriptVec3Doc,
        direction: ScriptVec3Doc,
        #[serde(default = "default_max_distance")]
        max_distance: f32,
        #[serde(default)]
        rotation: Option<ScriptQuatDoc>,
        #[serde(default)]
        filter: PhysicsQueryFilter,
    },
    #[serde(rename_all = "camelCase")]
    Overlap {
        shape: PhysicsQueryShape,
        position: ScriptVec3Doc,
        #[serde(default)]
        rotation: Option<ScriptQuatDoc>,
        #[serde(default)]
        filter: PhysicsQueryFilter,
    },
}

fn default_max_distance() -> f32 {
    100.0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicsQueryHit {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    pub distance: f32,
    pub point: ScriptVec3Doc,
    pub normal: ScriptVec3Doc,
    pub is_trigger: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicsQueryResponse {
    pub hits: Vec<PhysicsQueryHit>,
}
