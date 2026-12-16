use serde::{Deserialize, Serialize};

use crate::scene::EntityMobility;

/// Built-in semantic collision channels mapped 1:1 to Rapier 32-bit `InteractionGroups` bits.
/// Bits 6..32 remain reserved for future channels (e.g. `camera`, `visibility`, custom channels).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CollisionChannel {
    WorldStatic,
    WorldDynamic,
    Pawn,
    PhysicsBody,
    Projectile,
    Trigger,
}

impl CollisionChannel {
    pub const ALL: [CollisionChannel; 6] = [
        CollisionChannel::WorldStatic,
        CollisionChannel::WorldDynamic,
        CollisionChannel::Pawn,
        CollisionChannel::PhysicsBody,
        CollisionChannel::Projectile,
        CollisionChannel::Trigger,
    ];

    pub const fn bit(self) -> u32 {
        match self {
            CollisionChannel::WorldStatic => 1 << 0,
            CollisionChannel::WorldDynamic => 1 << 1,
            CollisionChannel::Pawn => 1 << 2,
            CollisionChannel::PhysicsBody => 1 << 3,
            CollisionChannel::Projectile => 1 << 4,
            CollisionChannel::Trigger => 1 << 5,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            CollisionChannel::WorldStatic => "worldStatic",
            CollisionChannel::WorldDynamic => "worldDynamic",
            CollisionChannel::Pawn => "pawn",
            CollisionChannel::PhysicsBody => "physicsBody",
            CollisionChannel::Projectile => "projectile",
            CollisionChannel::Trigger => "trigger",
        }
    }

    pub fn from_str_name(s: &str) -> Option<Self> {
        match s {
            "worldStatic" => Some(CollisionChannel::WorldStatic),
            "worldDynamic" => Some(CollisionChannel::WorldDynamic),
            "pawn" => Some(CollisionChannel::Pawn),
            "physicsBody" => Some(CollisionChannel::PhysicsBody),
            "projectile" => Some(CollisionChannel::Projectile),
            "trigger" => Some(CollisionChannel::Trigger),
            _ => None,
        }
    }

    pub fn mask_from_slice(channels: &[CollisionChannel]) -> u32 {
        let mut mask = 0u32;
        for ch in channels {
            mask |= ch.bit();
        }
        mask
    }
}

/// High-level collider collision presets (Single Source of Truth shared with TS/Inspector).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CollisionPreset {
    #[default]
    Auto,
    WorldStatic,
    WorldDynamic,
    Pawn,
    PhysicsBody,
    WorldOnlyPhysics,
    Projectile,
    TriggerPawnOnly,
    TriggerAll,
    NoCollision,
    Custom,
}

impl CollisionPreset {
    pub const fn as_str(self) -> &'static str {
        match self {
            CollisionPreset::Auto => "auto",
            CollisionPreset::WorldStatic => "worldStatic",
            CollisionPreset::WorldDynamic => "worldDynamic",
            CollisionPreset::Pawn => "pawn",
            CollisionPreset::PhysicsBody => "physicsBody",
            CollisionPreset::WorldOnlyPhysics => "worldOnlyPhysics",
            CollisionPreset::Projectile => "projectile",
            CollisionPreset::TriggerPawnOnly => "triggerPawnOnly",
            CollisionPreset::TriggerAll => "triggerAll",
            CollisionPreset::NoCollision => "noCollision",
            CollisionPreset::Custom => "custom",
        }
    }

    pub fn from_str_name(s: &str) -> Option<Self> {
        match s {
            "auto" => Some(CollisionPreset::Auto),
            "worldStatic" => Some(CollisionPreset::WorldStatic),
            "worldDynamic" => Some(CollisionPreset::WorldDynamic),
            "pawn" => Some(CollisionPreset::Pawn),
            "physicsBody" => Some(CollisionPreset::PhysicsBody),
            "worldOnlyPhysics" => Some(CollisionPreset::WorldOnlyPhysics),
            "projectile" => Some(CollisionPreset::Projectile),
            "triggerPawnOnly" => Some(CollisionPreset::TriggerPawnOnly),
            "triggerAll" => Some(CollisionPreset::TriggerAll),
            "noCollision" => Some(CollisionPreset::NoCollision),
            "custom" => Some(CollisionPreset::Custom),
            _ => None,
        }
    }
}

/// Resolved Rapier-ready collision bitmasks (`memberships` = own channel bit, `filter` = interacted channels).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CollisionProfile {
    pub memberships: u32,
    pub filter: u32,
}

impl CollisionProfile {
    pub const fn interacts_with(self, other: CollisionProfile) -> bool {
        (self.memberships & other.filter) != 0 && (other.memberships & self.filter) != 0
    }
}

const WS: u32 = CollisionChannel::WorldStatic.bit();
const WD: u32 = CollisionChannel::WorldDynamic.bit();
const PW: u32 = CollisionChannel::Pawn.bit();
const PB: u32 = CollisionChannel::PhysicsBody.bit();
const PR: u32 = CollisionChannel::Projectile.bit();
const TR: u32 = CollisionChannel::Trigger.bit();
const ALL_MOVABLE: u32 = WD | PW | PB | PR;

pub fn resolve_collision_profile(
    preset: CollisionPreset,
    mobility: EntityMobility,
    is_dynamic_body: bool,
    is_trigger: bool,
    custom_channel: Option<CollisionChannel>,
    custom_mask: Option<&[CollisionChannel]>,
) -> CollisionProfile {
    let effective = match preset {
        CollisionPreset::Auto => {
            if is_trigger {
                CollisionPreset::TriggerAll
            } else if mobility == EntityMobility::Static {
                CollisionPreset::WorldStatic
            } else if is_dynamic_body {
                CollisionPreset::PhysicsBody
            } else {
                CollisionPreset::WorldDynamic
            }
        }
        other => other,
    };

    match effective {
        CollisionPreset::Auto => unreachable!(),
        CollisionPreset::WorldStatic => CollisionProfile {
            memberships: WS,
            filter: ALL_MOVABLE,
        },
        CollisionPreset::WorldDynamic => CollisionProfile {
            memberships: WD,
            filter: WS | ALL_MOVABLE | TR,
        },
        CollisionPreset::Pawn => CollisionProfile {
            memberships: PW,
            filter: WS | ALL_MOVABLE | TR,
        },
        CollisionPreset::PhysicsBody => CollisionProfile {
            memberships: PB,
            filter: WS | ALL_MOVABLE | TR,
        },
        CollisionPreset::WorldOnlyPhysics => CollisionProfile {
            memberships: PB,
            filter: WS,
        },
        CollisionPreset::Projectile => CollisionProfile {
            memberships: PR,
            filter: WS | WD | PW | PB | TR,
        },
        CollisionPreset::TriggerPawnOnly => CollisionProfile {
            memberships: TR,
            filter: PW,
        },
        CollisionPreset::TriggerAll => CollisionProfile {
            memberships: TR,
            filter: ALL_MOVABLE,
        },
        CollisionPreset::NoCollision => CollisionProfile {
            memberships: 0,
            filter: 0,
        },
        CollisionPreset::Custom => {
            let fallback = resolve_collision_profile(
                CollisionPreset::Auto,
                mobility,
                is_dynamic_body,
                is_trigger,
                None,
                None,
            );
            let memberships = custom_channel.map(CollisionChannel::bit).unwrap_or(fallback.memberships);
            let filter = custom_mask
                .map(CollisionChannel::mask_from_slice)
                .unwrap_or(fallback.filter);
            CollisionProfile { memberships, filter }
        }
    }
}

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
    /// Optional collision channel allowlist. Empty means all channels (excluding `NoCollision`).
    pub channels: Vec<CollisionChannel>,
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
            channels: Vec::new(),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collision_presets_match_expected_interactions() {
        let ws = resolve_collision_profile(
            CollisionPreset::WorldStatic,
            EntityMobility::Static,
            false,
            false,
            None,
            None,
        );
        let wd = resolve_collision_profile(
            CollisionPreset::WorldDynamic,
            EntityMobility::Movable,
            false,
            false,
            None,
            None,
        );
        let pawn = resolve_collision_profile(
            CollisionPreset::Pawn,
            EntityMobility::Movable,
            false,
            false,
            None,
            None,
        );
        let world_only = resolve_collision_profile(
            CollisionPreset::WorldOnlyPhysics,
            EntityMobility::Movable,
            true,
            false,
            None,
            None,
        );
        let trig_pawn = resolve_collision_profile(
            CollisionPreset::TriggerPawnOnly,
            EntityMobility::Static,
            false,
            true,
            None,
            None,
        );
        let none = resolve_collision_profile(
            CollisionPreset::NoCollision,
            EntityMobility::Static,
            false,
            false,
            None,
            None,
        );

        assert!(!ws.interacts_with(ws), "static-static must be skipped");
        assert!(ws.interacts_with(pawn));
        assert!(ws.interacts_with(world_only));
        assert!(!pawn.interacts_with(world_only));
        assert!(!wd.interacts_with(trig_pawn), "door_panel must not trigger TriggerPawnOnly");
        assert!(pawn.interacts_with(trig_pawn));
        assert!(!none.interacts_with(pawn));
        assert!(!none.interacts_with(ws));
    }

    #[test]
    fn physics_query_filter_channels_roundtrip() {
        let filter: PhysicsQueryFilter = serde_json::from_str(r#"{"channels":["pawn","projectile"]}"#)
            .expect("deserialize channels");
        assert_eq!(
            filter.channels,
            vec![CollisionChannel::Pawn, CollisionChannel::Projectile]
        );
        assert!(filter.include_solid);
        assert!(!filter.include_triggers);
    }
}
