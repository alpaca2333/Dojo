use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClothDocument {
    pub version: u32,
    pub name: String,
    pub model_path: String,
    pub physics_asset: String,
    pub surfaces: Vec<ClothSurface>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClothSurface {
    pub id: String,
    pub name: String,
    /// glTF subasset label, e.g. Mesh0/Primitive14. Stable across scene instantiation.
    pub mesh: String,
    /// Optional rigid reference frame, instead of inheriting the source mesh's skin influences.
    /// Useful for a skirt driven by the pelvis or hair driven by the head; contacts still move it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "reference_bone"
    )]
    pub reference_bone: Option<String>,
    /// Optional skin-to-bone reference transition: pinned points stay on the animated skin,
    /// while fully free points use reference_bone. Does not blend simulation output.
    #[serde(default, skip_serializing_if = "is_false")]
    pub blend_reference_by_weight: bool,
    pub vertices: Vec<ProxyVertex>,
    pub triangles: Vec<[u32; 3]>,
    #[serde(default)]
    pub settings: ClothSettings,
}

fn is_false(value: &bool) -> bool {
    !*value
}

// Missing means legacy skinning; an explicitly supplied value must be a string (not null).
fn reference_bone<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProxyVertex {
    pub position: [f32; 3],
    /// Original primitive vertex supplying the skin influences for this proxy point.
    pub source_vertex: u32,
    pub weight: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct ClothSettings {
    pub max_distance: f32,
    pub animation_drive: f32,
    pub damping: f32,
    pub stretch_compliance: f32,
    pub bend_compliance: f32,
    pub thickness: f32,
    pub friction: f32,
    pub gravity: [f32; 3],
    pub iterations: u32,
}
impl Default for ClothSettings {
    fn default() -> Self {
        Self {
            max_distance: 0.3,
            animation_drive: 30.0,
            damping: 3.0,
            stretch_compliance: 1e-7,
            bend_compliance: 0.002,
            thickness: 0.008,
            friction: 0.2,
            gravity: [0.0, -9.81, 0.0],
            iterations: 6,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhysicsAsset {
    pub version: u32,
    pub name: String,
    pub model_path: String,
    pub colliders: Vec<BodyCollider>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BodyCollider {
    pub id: String,
    pub bone: String,
    pub shape: BodyShape,
    /// Bone-local endpoints (metres). Sphere uses start only.
    pub start: [f32; 3],
    pub end: [f32; 3],
    pub radius: f32,
    pub enabled: bool,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum BodyShape {
    Sphere,
    Capsule,
}

fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', ':'])
        && path
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != "..")
}
fn finite3(v: [f32; 3]) -> bool {
    v.iter().all(|v| v.is_finite())
}

impl PhysicsAsset {
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 || !valid_path(&self.model_path) {
            return Err("Invalid physics asset version/modelPath".into());
        }
        if self.colliders.len() > 128 {
            return Err("At most 128 body colliders are supported".into());
        }
        let mut ids = HashSet::new();
        for c in &self.colliders {
            if c.id.is_empty()
                || !ids.insert(&c.id)
                || c.bone.is_empty()
                || !finite3(c.start)
                || !finite3(c.end)
                || !c.radius.is_finite()
                || c.radius <= 0.0
                || c.radius > 10.0
            {
                return Err(format!("Invalid body collider {}", c.id));
            }
        }
        Ok(())
    }
}
impl ClothDocument {
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 || !valid_path(&self.model_path) || !valid_path(&self.physics_asset) {
            return Err("Invalid cloth version/modelPath/physicsAsset".into());
        }
        if self.surfaces.len() > 32 {
            return Err("At most 32 cloth surfaces are supported".into());
        }
        let mut ids = HashSet::new();
        let mut meshes = HashSet::new();
        for s in &self.surfaces {
            if s.id.is_empty() || !ids.insert(&s.id) || !meshes.insert(&s.mesh) {
                return Err("Duplicate/empty cloth surface or primitive".into());
            }
            s.validate()?;
        }
        Ok(())
    }
}
impl ClothSurface {
    pub fn validate(&self) -> Result<(), String> {
        if self
            .reference_bone
            .as_ref()
            .is_some_and(|name| name.trim().is_empty())
        {
            return Err("Reference bone must be non-empty when supplied".into());
        }
        let n = self.vertices.len();
        if !(3..=4096).contains(&n) || self.triangles.is_empty() || self.triangles.len() > 16384 {
            return Err(format!(
                "{}: proxy must have 3–4096 points and 1–16384 triangles",
                self.name
            ));
        }
        if self.vertices.iter().any(|v| {
            !finite3(v.position) || !v.weight.is_finite() || !(0.0..=1.0).contains(&v.weight)
        }) {
            return Err("Invalid proxy position/weight".into());
        }
        if !self.vertices.iter().any(|v| v.weight == 0.0) {
            return Err("Cloth needs at least one fixed (0%) point".into());
        }
        for &[a, b, c] in &self.triangles {
            if [a, b, c].iter().any(|&i| i as usize >= n) || a == b || b == c || c == a {
                return Err("Invalid proxy triangle indices".into());
            }
            let p = |i: u32| glam::Vec3::from_array(self.vertices[i as usize].position);
            if (p(b) - p(a)).cross(p(c) - p(a)).length_squared() < 1e-14 {
                return Err("Degenerate proxy triangle".into());
            }
        }
        let s = &self.settings;
        if [
            s.max_distance,
            s.animation_drive,
            s.damping,
            s.stretch_compliance,
            s.bend_compliance,
            s.thickness,
            s.friction,
        ]
        .iter()
        .any(|v| !v.is_finite() || *v < 0.0)
            || !finite3(s.gravity)
            || s.friction > 1.0
            || !(1..=32).contains(&s.iterations)
        {
            return Err("Invalid cloth solver settings".into());
        }
        Ok(())
    }
}
