//! Model-independent material asset. Texture indices refer only to this document's table.
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MATERIAL_EXTENSION: &str = ".dmat.json";

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialTexture {
    pub path: String,
    #[serde(default)]
    pub sampler: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialParameters {
    pub intensity: f32,
    pub rim_power: f32,
    pub amplitude: f32,
    pub frequency: f32,
    pub speed: f32,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceMaterialDoc {
    pub version: u32,
    pub shader: String,
    #[serde(default)]
    pub vertex_shader: Option<String>,
    #[serde(default)]
    pub parameters: Option<MaterialParameters>,
    #[serde(default)]
    pub textures: Vec<MaterialTexture>,
    pub material: Value,
}

pub fn project_file(path: &str, suffix: &str) -> bool {
    path.ends_with(suffix)
        && !path.contains([':', '\\', '?', '#', '\0'])
        && path
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != "..")
}

impl SurfaceMaterialDoc {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.version != 2 || !self.material.is_object() {
            return Err("Expected a v2 material");
        }
        if (self.shader != "builtin:lfp" && !project_file(&self.shader, ".wesl"))
            || self
                .vertex_shader
                .as_ref()
                .is_some_and(|p| !project_file(p, ".wesl"))
        {
            return Err("Invalid material shader");
        }
        for texture in &self.textures {
            if ![".png", ".jpg", ".jpeg"]
                .iter()
                .any(|ext| project_file(&texture.path, ext))
            {
                return Err("Invalid project texture");
            }
        }
        if let Some(p) = &self.parameters {
            if !(0.0..=32.0).contains(&p.intensity)
                || !(0.25..=16.0).contains(&p.rim_power)
                || !(0.0..=2.0).contains(&p.amplitude)
                || !(0.1..=80.0).contains(&p.frequency)
                || !(0.0..=20.0).contains(&p.speed)
            {
                return Err("Invalid shader parameters");
            }
        }
        Ok(())
    }

    pub fn dependencies(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.shader.as_str())
            .filter(|p| *p != "builtin:lfp")
            .chain(self.vertex_shader.as_deref())
            .chain(self.textures.iter().map(|t| t.path.as_str()))
    }
}
