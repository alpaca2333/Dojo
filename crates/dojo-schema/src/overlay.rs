//! Overlay is a draw role on a component, not an asset type.
use crate::surface::{project_file, MATERIAL_EXTENSION};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshOverlayBinding {
    pub material: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excluded_slots: Vec<String>,
}

impl MeshOverlayBinding {
    pub fn includes(&self, slot: Option<&str>) -> bool {
        !slot.is_some_and(|slot| self.excluded_slots.iter().any(|name| name == slot))
    }
    pub fn is_valid(&self) -> bool {
        project_file(&self.material, MATERIAL_EXTENSION)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "mode")]
pub enum MeshOverlayOverride {
    Default,
    None,
    Material { binding: MeshOverlayBinding },
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn component_and_script_accept_the_same_ordinary_material() {
        let selection: MeshOverlayOverride = serde_json::from_str(r#"{"mode":"material","binding":{"material":"materials/Shield.dmat.json","excludedSlots":["Eyes"]}}"#).unwrap();
        let MeshOverlayOverride::Material { binding } = selection else {
            panic!()
        };
        assert!(binding.is_valid());
        assert!(binding.includes(None));
        assert!(!binding.includes(Some("Eyes")));
        assert!(!MeshOverlayBinding {
            material: "../other.dmat.json".into(),
            ..binding
        }
        .is_valid());
    }
}
