use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub type Vec3Tuple = [f32; 3];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SceneKind {
    Scene,
    Prefab,
}

impl Default for SceneKind {
    fn default() -> Self {
        Self::Scene
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkyPreset {
    Daylight,
    Studio,
    Dusk,
    Night,
}

impl Default for SkyPreset {
    fn default() -> Self {
        Self::Daylight
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityTransformDoc {
    #[serde(default = "default_zero_vec3")]
    pub position: Vec3Tuple,
    /// Euler XYZ angles in degrees.
    #[serde(default = "default_zero_vec3")]
    pub rotation: Vec3Tuple,
    #[serde(default = "default_one_vec3")]
    pub scale: Vec3Tuple,
}

fn default_zero_vec3() -> Vec3Tuple {
    [0.0, 0.0, 0.0]
}

fn default_one_vec3() -> Vec3Tuple {
    [1.0, 1.0, 1.0]
}

fn default_true() -> bool {
    true
}

impl Default for EntityTransformDoc {
    fn default() -> Self {
        Self {
            position: [0.0, 0.0, 0.0],
            rotation: [0.0, 0.0, 0.0],
            scale: [1.0, 1.0, 1.0],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EntityTransformPatch {
    pub position: Option<Vec3Tuple>,
    pub rotation: Option<Vec3Tuple>,
    pub scale: Option<Vec3Tuple>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentDoc {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    #[serde(default)]
    pub props: BTreeMap<String, serde_json::Value>,
}

impl ComponentDoc {
    pub fn override_key(&self) -> String {
        if self.kind == "script" {
            if let Some(ref s) = self.script {
                if !s.is_empty() {
                    return s.clone();
                }
            }
        }
        self.prefab_key()
    }

    pub fn prefab_key(&self) -> String {
        match self.id.as_deref().filter(|id| !id.is_empty()) {
            Some(id) => format!("{}:{id}", self.kind),
            None if self.kind == "script" => self
                .script
                .as_deref()
                .filter(|path| !path.is_empty())
                .unwrap_or("script")
                .to_owned(),
            None => self.kind.clone(),
        }
    }

    pub fn prop_str(&self, key: &str) -> Option<&str> {
        self.props.get(key).and_then(|v| v.as_str())
    }

    pub fn prop_f32(&self, key: &str, default: f32) -> f32 {
        self.props
            .get(key)
            .and_then(|v| v.as_f64())
            .map(|v| v as f32)
            .unwrap_or(default)
    }

    pub fn prop_bool(&self, key: &str, default: bool) -> bool {
        self.props
            .get(key)
            .and_then(|v| v.as_bool())
            .unwrap_or(default)
    }

    pub fn prop_vec3(&self, key: &str, default: Vec3Tuple) -> Vec3Tuple {
        self.props
            .get(key)
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                if arr.len() >= 3 {
                    Some([
                        arr[0].as_f64()? as f32,
                        arr[1].as_f64()? as f32,
                        arr[2].as_f64()? as f32,
                    ])
                } else {
                    None
                }
            })
            .unwrap_or(default)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntityMobility {
    #[default]
    Static,
    Movable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EntityOverridePatch {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub mobility: Option<EntityMobility>,
    pub tags: Option<Vec<String>>,
    pub transform: Option<EntityTransformPatch>,
    pub components: Option<BTreeMap<String, BTreeMap<String, serde_json::Value>>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PrefabOverridesDoc {
    pub self_patch: Option<EntityOverridePatch>,
    #[serde(rename = "self")]
    pub self_alias: Option<EntityOverridePatch>,
    pub children: Option<BTreeMap<String, EntityOverridePatch>>,
}

impl PrefabOverridesDoc {
    pub fn self_override(&self) -> Option<&EntityOverridePatch> {
        self.self_alias.as_ref().or(self.self_patch.as_ref())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityDoc {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mobility: Option<EntityMobility>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub transform: EntityTransformDoc,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefab: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides: Option<PrefabOverridesDoc>,
    #[serde(default)]
    pub components: Vec<ComponentDoc>,
}

impl EntityDoc {
    pub fn has_enabled_character_controller(&self) -> bool {
        self.components
            .iter()
            .any(|c| c.enabled && c.kind == "characterController")
    }

    pub fn inferred_base_mobility(&self) -> EntityMobility {
        if self.has_enabled_character_controller() {
            return EntityMobility::Movable;
        }
        if let Some(m) = self.mobility {
            return m;
        }
        if self.components.iter().any(|c| {
            c.enabled
                && c.kind == "rigidBody"
                && matches!(c.prop_str("bodyType"), Some("dynamic" | "kinematic"))
        }) {
            return EntityMobility::Movable;
        }
        EntityMobility::Static
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LfpStyleSettingsDoc {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_half")]
    pub custom_data0: f32,
    #[serde(default = "default_half")]
    pub specular: f32,
    #[serde(default = "default_subsurface_hex")]
    pub subsurface_tint_hex: String,
    #[serde(default = "default_subsurface_strength")]
    pub subsurface_tint_strength: f32,
    #[serde(default = "default_neg_one")]
    pub roughness_override: f32,
    #[serde(default = "default_shadow_feather")]
    pub shadow_feather: f32,
}

fn default_half() -> f32 {
    0.5
}
fn default_subsurface_hex() -> String {
    "#2f81f7".to_string()
}
fn default_subsurface_strength() -> f32 {
    0.05
}
fn default_neg_one() -> f32 {
    -1.0
}
fn default_shadow_feather() -> f32 {
    0.025
}

impl Default for LfpStyleSettingsDoc {
    fn default() -> Self {
        Self {
            enabled: true,
            custom_data0: 0.5,
            specular: 0.5,
            subsurface_tint_hex: "#2f81f7".to_string(),
            subsurface_tint_strength: 0.05,
            roughness_override: -1.0,
            shadow_feather: 0.025,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldSettingsDoc {
    #[serde(default = "default_gravity")]
    pub gravity: Vec3Tuple,
    #[serde(default)]
    pub sky_preset: SkyPreset,
    #[serde(default = "default_bg_color")]
    pub background_color: String,
    #[serde(default = "default_true")]
    pub fog_enabled: bool,
    #[serde(default = "default_fog_color")]
    pub fog_color: String,
    #[serde(default = "default_fog_near")]
    pub fog_near: f32,
    #[serde(default = "default_fog_far")]
    pub fog_far: f32,
    #[serde(default = "default_env_intensity")]
    pub environment_intensity: f32,
    #[serde(default)]
    pub default_camera_entity: String,
    #[serde(default)]
    pub lfp_style: LfpStyleSettingsDoc,
}

fn default_gravity() -> Vec3Tuple {
    [0.0, -16.0, 0.0]
}
fn default_bg_color() -> String {
    "#b8d0ea".to_string()
}
fn default_fog_color() -> String {
    "#c0d6ee".to_string()
}
fn default_fog_near() -> f32 {
    28.0
}
fn default_fog_far() -> f32 {
    105.0
}
fn default_env_intensity() -> f32 {
    0.85
}

impl Default for WorldSettingsDoc {
    fn default() -> Self {
        Self {
            gravity: default_gravity(),
            sky_preset: SkyPreset::Daylight,
            background_color: default_bg_color(),
            fog_enabled: true,
            fog_color: default_fog_color(),
            fog_near: default_fog_near(),
            fog_far: default_fog_far(),
            environment_intensity: default_env_intensity(),
            default_camera_entity: String::new(),
            lfp_style: LfpStyleSettingsDoc::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneDocument {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub kind: SceneKind,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub world_settings: Option<WorldSettingsDoc>,
    #[serde(default)]
    pub entities: Vec<EntityDoc>,
}

fn default_version() -> u32 {
    1
}

/// Parses a `#rrggbb` or `rrggbb` hex string into linear-independent sRGB `[r, g, b]` in `0.0..=1.0`.
pub fn parse_hex_color_srgb(hex: &str, fallback: [f32; 3]) -> [f32; 3] {
    let trimmed = hex.trim().trim_start_matches('#');
    if trimmed.len() == 6 {
        if let Ok(v) = u32::from_str_radix(trimmed, 16) {
            let r = ((v >> 16) & 0xff) as f32 / 255.0;
            let g = ((v >> 8) & 0xff) as f32 / 255.0;
            let b = (v & 0xff) as f32 / 255.0;
            return [r, g, b];
        }
    }
    fallback
}
