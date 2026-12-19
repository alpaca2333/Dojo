use bevy::prelude::*;
use dojo_render::damage_text::{
    DamageNumberSpawn, DamageTextRing, DEFAULT_DAMAGE_DURATION_SECS, DEFAULT_DAMAGE_FILL_RGBA,
};
use dojo_schema::DamageTextStyleConfig;

use crate::PieWorldSlot;

/// Ephemeral per-tick native script operations queued on `PieRuntimeState` so `setDamageTextStyle`
/// and `spawnDamageNumber` preserve exact call order before render extraction.
#[derive(Clone, Debug)]
pub(crate) enum NativeDamageOp {
    Style(DamageTextStyleConfig),
    Spawn(DamageNumberSpawn),
}

/// Applies a partial `DamageTextStyleConfig` patch onto `DamageTextRing::style()`.
/// Non-finite numeric values are ignored; `DamageTextRing::set_style` clamps ranges.
pub fn apply_damage_text_style_patch(ring: &mut DamageTextRing, patch: &DamageTextStyleConfig) {
    let mut style = ring.style();
    if let Some(v) = patch.font_size_px.filter(|v| v.is_finite()) {
        style.font_size_px = v;
    }
    if let Some(v) = patch.font_weight.filter(|v| v.is_finite()) {
        style.font_weight = v;
    }
    if let Some(v) = patch.italic_shear.filter(|v| v.is_finite()) {
        style.italic_shear = v;
    }
    if let Some(v) = patch.outline_width.filter(|v| v.is_finite()) {
        style.outline_width = v;
    }
    if let Some(v) = patch.default_outline_rgba {
        style.default_outline_rgba = v;
    }
    if let Some(v) = patch.letter_spacing.filter(|v| v.is_finite()) {
        style.letter_spacing = v;
    }
    if let Some(v) = patch.rise_px.filter(|v| v.is_finite()) {
        style.rise_px = v;
    }
    if let Some(v) = patch.spread_x_px.filter(|v| v.is_finite()) {
        style.spread_x_px = v;
    }
    if let Some(v) = patch.spread_y_px.filter(|v| v.is_finite()) {
        style.spread_y_px = v;
    }
    ring.set_style(style);
}

/// Max damage-number records in a single WASM linear-memory staging commit.
pub const DAMAGE_STAGING_CAPACITY: usize = 16_384;
/// Number of 32-bit words per packed staging record (`32 bytes`).
pub const DAMAGE_STAGING_WORDS_PER_RECORD: usize = 8;
/// Total `u32` words in the staging buffer (`512 KiB`).
pub const DAMAGE_STAGING_TOTAL_WORDS: usize =
    DAMAGE_STAGING_CAPACITY * DAMAGE_STAGING_WORDS_PER_RECORD;

/// A single queued damage number awaiting ingestion into `DamageTextRing`.
#[derive(Clone, Copy, Debug)]
pub struct QueuedDamageNumberSpawn {
    /// `Some(run_id)` for external/WASM browser PIE scripts; `None` for internal/native PIE scripts.
    pub run_id: Option<u32>,
    pub spawn: DamageNumberSpawn,
}

/// Reusable pre-extract ingestion queue bridging WASM linear-memory commits and native scripts
/// into `DamageTextRing` without per-frame heap churn when empty.
#[derive(Resource, Default)]
pub struct PendingDamageNumberSpawns {
    pub entries: Vec<QueuedDamageNumberSpawn>,
}

impl PendingDamageNumberSpawns {
    pub fn push(&mut self, run_id: Option<u32>, spawn: DamageNumberSpawn) {
        self.entries.push(QueuedDamageNumberSpawn { run_id, spawn });
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    /// Drops stale queued entries from previous PIE runs while preserving entries already
    /// committed in the same tick for the newly starting `run_id`.
    pub fn retain_for_run(&mut self, next_run_id: Option<u32>) {
        match next_run_id {
            Some(expected) => self.entries.retain(|entry| entry.run_id == Some(expected)),
            None => self.entries.clear(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Unpacks one 8-word (`32 byte`) staging record from WASM linear memory into a `DamageNumberSpawn`.
///
/// Layout:
/// - `[0]` `f32::from_bits` `world_x`
/// - `[1]` `f32::from_bits` `world_y`
/// - `[2]` `f32::from_bits` `world_z`
/// - `[3]` `i32` (`word as i32`) `value`
/// - `[4]` `u32` `fill_rgba` (`0` -> `DEFAULT_DAMAGE_FILL_RGBA`)
/// - `[5]` `u32` `outline_rgba` (`0` -> `DEFAULT_DAMAGE_OUTLINE_RGBA`)
/// - `[6]` `f32::from_bits` `scale` (`<= 0.0` -> `1.0`)
/// - `[7]` `u32` `(flags << 16) | (duration_ms & 0xFFFF)` (`duration_ms == 0` -> `DEFAULT_DAMAGE_DURATION_SECS`)
pub fn unpack_damage_staging_record(words: &[u32; DAMAGE_STAGING_WORDS_PER_RECORD]) -> Option<DamageNumberSpawn> {
    let world_pos = Vec3::new(
        f32::from_bits(words[0]),
        f32::from_bits(words[1]),
        f32::from_bits(words[2]),
    );
    if !world_pos.is_finite() {
        return None;
    }
    let value = words[3] as i32;
    let fill_rgba = if words[4] == 0 {
        DEFAULT_DAMAGE_FILL_RGBA
    } else {
        words[4]
    };
    // Preserve `0` so `DamageTextRing::push` applies the active `DamageTextStyle::default_outline_rgba`.
    let outline_rgba = words[5];
    let raw_scale = f32::from_bits(words[6]);
    let scale = if raw_scale.is_finite() && raw_scale > 0.0 {
        raw_scale
    } else {
        1.0
    };
    let packed_meta = words[7];
    let flags = packed_meta >> 16;
    let duration_ms = packed_meta & 0xFFFF;
    let duration = if duration_ms == 0 {
        DEFAULT_DAMAGE_DURATION_SECS
    } else {
        duration_ms as f32 * 0.001
    };
    Some(DamageNumberSpawn {
        world_pos,
        value,
        fill_rgba,
        outline_rgba,
        scale,
        duration,
        flags,
    })
}

/// Validates and normalizes defaults for a `DamageNumberSpawn` (used for native script mutations
/// and any external spawn paths).
pub fn sanitize_damage_spawn(mut spawn: DamageNumberSpawn) -> Option<DamageNumberSpawn> {
    if !spawn.world_pos.is_finite() {
        return None;
    }
    if spawn.fill_rgba == 0 {
        spawn.fill_rgba = DEFAULT_DAMAGE_FILL_RGBA;
    }
    // Preserve `outline_rgba == 0` so `DamageTextRing::push` uses `style.default_outline_rgba`.
    if !spawn.scale.is_finite() || spawn.scale <= 0.0 {
        spawn.scale = 1.0;
    }
    if !spawn.duration.is_finite() || spawn.duration <= 0.0 {
        spawn.duration = DEFAULT_DAMAGE_DURATION_SECS;
    }
    Some(spawn)
}

/// Syncs `DamageTextRing` simulation time with active PIE (`elapsed_time`, respecting pause and
/// `time_scale`) and drains valid PIE spawns before Bevy's render extraction.
pub(crate) fn sync_pie_damage_numbers(
    mut pie_slot: ResMut<PieWorldSlot>,
    mut pending: ResMut<PendingDamageNumberSpawns>,
    mut damage_ring: ResMut<DamageTextRing>,
) {
    let Some(ref mut pie) = pie_slot.active else {
        if !pending.entries.is_empty() {
            pending.clear();
        }
        if damage_ring.active_count() > 0 {
            damage_ring.clear();
        }
        return;
    };

    // Update simulation time before pushing new spawns so every entry stamps current PIE time.
    damage_ring.set_sim_time(pie.elapsed_time);

    if !pie.pending_native_damage.is_empty() {
        for op in pie.pending_native_damage.drain(..) {
            match op {
                NativeDamageOp::Style(patch) => {
                    apply_damage_text_style_patch(&mut damage_ring, &patch);
                }
                NativeDamageOp::Spawn(spawn) => {
                    if let Some(clean) = sanitize_damage_spawn(spawn) {
                        damage_ring.push(clean);
                    }
                }
            }
        }
    }

    if !pending.entries.is_empty() {
        for entry in pending.entries.drain(..) {
            if pie.accepts_damage_run_id(entry.run_id) {
                if let Some(clean) = sanitize_damage_spawn(entry.spawn) {
                    damage_ring.push(clean);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{pie_debug::MotionTrail, BrowserPieScripts, PieRuntimeState};
    use bevy::ecs::system::RunSystemOnce;
    use dojo_physics::PhysicsWorld;
    use dojo_render::damage_text::{DAMAGE_FLAG_CRIT_BANG, DAMAGE_FLAG_SHOW_PLUS};
    use std::{
        collections::{HashMap, HashSet},
        sync::{Arc, RwLock},
    };

    fn dummy_pie(script_run_id: Option<u32>, elapsed_time: f32) -> PieRuntimeState {
        PieRuntimeState {
            session_id: "pie-test".into(),
            root_entity: Entity::PLACEHOLDER,
            camera_entity: Entity::PLACEHOLDER,
            camera_pivot_offset: Vec3::new(0.0, 1.35, 0.0),
            entity_map: HashMap::new(),
            entity_meta: Vec::new(),
            entity_mobility: HashMap::new(),
            movable_meta_indices: Vec::new(),
            dirty_physics_transforms: HashSet::new(),
            runtime_moved_entities: HashSet::new(),
            static_move_warned: HashSet::new(),
            physics: Arc::new(RwLock::new(PhysicsWorld::new([0.0, -9.81, 0.0]))),
            player_entity_id: None,
            player_cc: None,
            player_anim: None,
            entity_anims: HashMap::new(),
            bone_poses: Arc::new(RwLock::new(crate::entity_anim::PieBonePoseCache::default())),
            entity_anim_events_scratch: Vec::new(),
            deferred_player_models: Vec::new(),
            motion_trail: MotionTrail::default(),
            script_vm: None,
            script_run_id,
            browser_scripts: script_run_id.map(|run_id| BrowserPieScripts {
                run_id,
                ready: true,
            }),
            health_bars: HashMap::new(),
            afterimages: Default::default(),
            camera_shake: Default::default(),
            trigger_events_scratch: Vec::new(),
            space_jump_enabled: true,
            dynamic_entities: Vec::new(),
            active_impulses: Vec::new(),
            kinematic_gravity: Vec::new(),
            pending_native_damage: Vec::new(),
            deferred_asset_invalidations: Vec::new(),
            elapsed_time,
            paused: false,
            time_scale: 1.0,
            pending_step_dt: None,
            active_step_dt: None,
        }
    }

    #[test]
    fn unpack_damage_staging_record_decodes_fields_and_defaults() {
        let words = [
            1.25_f32.to_bits(),
            2.5_f32.to_bits(),
            (-3.75_f32).to_bits(),
            (-512_i32) as u32,
            0xFF3355FF,
            0x112233EE,
            1.4_f32.to_bits(),
            (DAMAGE_FLAG_CRIT_BANG << 16) | 1200,
        ];
        let decoded = unpack_damage_staging_record(&words).expect("valid record");
        assert_eq!(decoded.world_pos, Vec3::new(1.25, 2.5, -3.75));
        assert_eq!(decoded.value, -512);
        assert_eq!(decoded.fill_rgba, 0xFF3355FF);
        assert_eq!(decoded.outline_rgba, 0x112233EE);
        assert!((decoded.scale - 1.4).abs() < 1e-6);
        assert!((decoded.duration - 1.2).abs() < 1e-6);
        assert_eq!(decoded.flags, DAMAGE_FLAG_CRIT_BANG);

        // Zeroed optional fields fall back to renderer defaults.
        let default_words = [
            0.0_f32.to_bits(),
            1.0_f32.to_bits(),
            0.0_f32.to_bits(),
            77,
            0,
            0,
            0.0_f32.to_bits(),
            DAMAGE_FLAG_SHOW_PLUS << 16,
        ];
        let defaults = unpack_damage_staging_record(&default_words).expect("defaults");
        assert_eq!(defaults.value, 77);
        assert_eq!(defaults.fill_rgba, DEFAULT_DAMAGE_FILL_RGBA);
        // `0` is preserved so `DamageTextRing::push` resolves it against `style.default_outline_rgba`.
        assert_eq!(defaults.outline_rgba, 0);
        assert!((defaults.scale - 1.0).abs() < 1e-6);
        assert!((defaults.duration - DEFAULT_DAMAGE_DURATION_SECS).abs() < 1e-6);
        assert_eq!(defaults.flags, DAMAGE_FLAG_SHOW_PLUS);

        // Non-finite positions are rejected safely.
        let nan_words = [f32::NAN.to_bits(), 0, 0, 10, 0, 0, 0, 0];
        assert!(unpack_damage_staging_record(&nan_words).is_none());
    }

    #[test]
    fn sync_pie_damage_numbers_enforces_run_id_and_clears_when_pie_inactive() {
        let mut world = World::new();
        world.insert_resource(PieWorldSlot {
            active: Some(dummy_pie(Some(5), 2.25)),
        });
        world.insert_resource(PendingDamageNumberSpawns::default());
        world.insert_resource(DamageTextRing::default());

        let sample = |value| DamageNumberSpawn {
            world_pos: Vec3::new(0.0, 1.5, 0.0),
            value,
            fill_rgba: 0,
            outline_rgba: 0,
            scale: 0.0,
            duration: 0.0,
            flags: 0,
        };

        {
            let mut pending = world.resource_mut::<PendingDamageNumberSpawns>();
            pending.push(Some(4), sample(100)); // stale run_id -> dropped
            pending.push(Some(5), sample(200)); // active run_id -> accepted
            pending.push(Some(6), sample(300)); // mismatched future run_id -> dropped
        }
        world
            .resource_mut::<PieWorldSlot>()
            .active
            .as_mut()
            .unwrap()
            .pending_native_damage
            .push(NativeDamageOp::Spawn(sample(400)));

        world.run_system_once(sync_pie_damage_numbers).unwrap();

        {
            let ring = world.resource::<DamageTextRing>();
            assert!((ring.sim_time() - 2.25).abs() < 1e-6);
            assert_eq!(ring.active_count(), 2);
            assert_eq!(ring.total_spawned(), 2);
            assert!(world.resource::<PendingDamageNumberSpawns>().is_empty());
        }

        // Exit PIE -> clears active ring and any lingering queued entries cleanly.
        world.resource_mut::<PieWorldSlot>().active = None;
        world
            .resource_mut::<PendingDamageNumberSpawns>()
            .push(Some(5), sample(500));
        world.run_system_once(sync_pie_damage_numbers).unwrap();
        assert_eq!(world.resource::<DamageTextRing>().active_count(), 0);
        assert!(world.resource::<PendingDamageNumberSpawns>().is_empty());
    }

    #[test]
    fn retain_for_run_preserves_same_tick_new_run_and_drops_stale_runs() {
        let mut pending = PendingDamageNumberSpawns::default();
        let spawn = DamageNumberSpawn {
            world_pos: Vec3::ZERO,
            value: 10,
            fill_rgba: DEFAULT_DAMAGE_FILL_RGBA,
            outline_rgba: 0,
            scale: 1.0,
            duration: DEFAULT_DAMAGE_DURATION_SECS,
            flags: 0,
        };
        pending.push(Some(1), spawn);
        pending.push(Some(2), spawn);
        pending.push(None, spawn);
        pending.retain_for_run(Some(2));
        assert_eq!(pending.len(), 1);
        assert_eq!(pending.entries[0].run_id, Some(2));
    }

    #[test]
    fn style_patch_merges_partial_fields_and_persists_across_pie_clear() {
        let mut ring = DamageTextRing::default();
        let base = ring.style();
        apply_damage_text_style_patch(
            &mut ring,
            &DamageTextStyleConfig {
                font_size_px: Some(44.0),
                italic_shear: Some(0.18),
                default_outline_rgba: Some(0x112233FF),
                spread_x_px: Some(64.0),
                spread_y_px: Some(f32::NAN), // non-finite ignored
                ..Default::default()
            },
        );
        let updated = ring.style();
        assert!((updated.font_size_px - 44.0).abs() < 1e-6);
        assert!((updated.italic_shear - 0.18).abs() < 1e-6);
        assert_eq!(updated.default_outline_rgba, 0x112233FF);
        assert!((updated.spread_x_px - 64.0).abs() < 1e-6);
        assert!((updated.spread_y_px - base.spread_y_px).abs() < 1e-6);
        assert!((updated.rise_px - base.rise_px).abs() < 1e-6);

        // Clearing active damage numbers on PIE exit preserves the user's style.
        ring.clear();
        assert_eq!(ring.style(), updated);
    }
}
