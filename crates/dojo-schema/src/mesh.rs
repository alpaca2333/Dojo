use crate::scene::{LfpStyleSettingsDoc, Vec3Tuple};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSocketDef {
    pub id: String,
    pub name: String,
    pub bone_name: String,
    #[serde(default)]
    pub position: Vec3Tuple,
    #[serde(default)]
    pub rotation_euler_deg: Vec3Tuple,
    #[serde(default = "default_scale")]
    pub scale: Vec3Tuple,
}

fn default_scale() -> Vec3Tuple {
    [1.0, 1.0, 1.0]
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelIkLegChain {
    #[serde(default)]
    pub upper: String,
    #[serde(default)]
    pub mid: String,
    #[serde(default)]
    pub end: String,
    #[serde(default)]
    pub toe: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelIkConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_sole_height")]
    pub sole_height: f32,
    #[serde(default)]
    pub left_leg: ModelIkLegChain,
    #[serde(default)]
    pub right_leg: ModelIkLegChain,
}

fn default_sole_height() -> f32 {
    0.075
}

impl Default for ModelIkConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            sole_height: default_sole_height(),
            left_leg: ModelIkLegChain::default(),
            right_leg: ModelIkLegChain::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DojoModelMeta {
    #[serde(default = "default_meta_version")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub root_bone: String,
    #[serde(default)]
    pub pelvis_bone: String,
    #[serde(default)]
    pub ik: ModelIkConfig,
    #[serde(default)]
    pub sockets: Vec<ModelSocketDef>,
    #[serde(default)]
    pub lfp_style_override: Option<LfpStyleSettingsDoc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloth_asset: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub material_slots: std::collections::BTreeMap<String, String>,
}

fn default_meta_version() -> u32 {
    1
}
