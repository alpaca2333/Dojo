//! Live per-PIE Full 35-DB / 717-Clip GASP Dense Chooser Motion Matching & Skeletal Animation
//! driver (`PlayerMotionMatchingRuntime`) + readonly asset bank (`MotionAssetBank`) +
//! incremental WASM / parallel Native index builder (`step_motion_bank_build_system`).
//!
//! PIE State Isolation Invariant:
//! - `MotionAssetBank` & `MotionMatchingCacheRes` store strictly immutable decoded clips and
//!   `Arc<ReadonlyMotionMatchingBundle>` indices shared read-only across PIE runs.
//! - Motion Matching bytes stay unloaded until `EnterPlayMode`. The browser fetches the scene's
//!   `animPipeline.motionAsset`; native reads that same source from disk or `.dpak` on a
//!   background thread. Edit mode and scenes without a motion source do not load it.
//! - `PlayerMotionMatchingRuntime` lives strictly inside `PieRuntimeState` (created fresh on
//!   `EnterPlayMode`, dropped on `ExitPlayMode`).

use crate::{
    pie_debug::{draw_foot_lock, draw_trajectory, FeatureLayout, FootProbe},
    preview::MotionMatchingCacheRes,
    EditWorldState, PieWorldSlot, RuntimeDebugFlags, RuntimeEventQueue,
};
#[cfg(target_arch = "wasm32")]
use bevy::platform::time::Instant;
use bevy::prelude::*;
#[cfg(not(target_arch = "wasm32"))]
use dojo_anim::extract_database_raw_features;
use dojo_anim::{
    apply_leg_ik_pass, collect_blueprint_clip_paths, collect_chooser_database_paths,
    compile_pose_search_schema, extract_blueprint_state_machine, AnimBlueprintDoc,
    AnimNotifyRunner, AnimStateEvalContext, AnimStateMachineController, BoneDynamicsCollider,
    BoneDynamicsEvalContext, BoneDynamicsState, BoneDynamicsWind, CompiledBinding,
    CompiledSchema, DanimClip, DojoBone, DojoSkeleton, ExtractedDatabaseRawFeatures,
    FiredNotifyEvent, FiredNotifyStateEvent, FootIkTarget, FootLockEvalContext, FootLockState,
    GroundFootIkEvalContext, GroundFootIkState, GroundProbeHit, LegIkSolverParams, MotionGait, MotionMatchingController,
    MotionMatchingDebugSnapshot, MotionMatchingDriveMode, MotionMatchingInterruptMode,
    MotionMatchingQueryContext, MotionMatchingSourceKind, MotionMovementMode, MotionMovementState,
    MotionStance, Pose, PoseSearchChooserDoc, PoseSearchDatabaseDoc, PoseSearchIndex,
    PoseSearchMode, PoseSearchNormalizationSetDoc, PoseSearchSchemaDoc,
    ReadonlyMotionMatchingBundle, ResolvedBlueprintStateMachine, RootMotionSteerInput,
    RootMotionSteerer, TwoBoneIkChain,
};
#[cfg(target_arch = "wasm32")]
use dojo_anim::{
    assemble_pose_search_index_from_raw, build_override_devs,
    compute_shared_normalization_deviations, DatabaseFeatureExtractor, NormalizationSource,
};
use dojo_physics::{
    CharacterController, CharacterControllerWorldMotionOverride, PhysicsWorld, RootMotionDelta,
    TriggerOverlapEvent,
};
use dojo_render::DebugDrawBuffer;
use dojo_schema::{
    PieActionSegmentDoc, PieActionWindows, PieHitboxWindowStatus, PiePlayerActionStatus,
    ResolvedEntityDoc, RuntimeEvent, ScriptVec3Doc,
};
use glam::{Mat4 as GlamMat4, Quat as GlamQuat, Vec3 as GlamVec3};
#[cfg(target_arch = "wasm32")]
use std::time::Duration;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    sync::{Arc, Mutex},
};

/// Default GASP Dense 35-DB / 717-clip Chooser source path matching `Player_Mannequin.dprefab.json`.
pub const DEFAULT_MOTION_CHOOSER_PATH: &str = "motion/gasp_dense/CHT_GASP_Dense.dchooser.json";

/// Default GASP PoseSearchSchema matching `SKM_UEFN_Mannequin.glb` (93 bones, +Z forward).
pub const DEFAULT_LOCOMOTION_SCHEMA: &str =
    "motion/gasp_dense/schemas/PSS_GASP_Default.dschema.json";

/// Legacy fallback clip list retained for single-DB / minimal test environments.
pub const DEFAULT_LOCOMOTION_CLIPS: &[&str] = &[
    "animations/GASP/Idle/M_Neutral_Stand_Idle_Loop.danim",
    "animations/GASP/Idle/M_Neutral_Stand_Turn_090_L.danim",
    "animations/GASP/Idle/M_Neutral_Stand_Turn_090_R.danim",
    "animations/GASP/Walk/M_Neutral_Walk_Loop_F.danim",
    "animations/GASP/Walk/M_Neutral_Walk_Start_F_Lfoot.danim",
    "animations/GASP/Walk/M_Neutral_Walk_Stop_F_Lfoot.danim",
    "animations/GASP/Run/M_Neutral_Run_Loop_F.danim",
    "animations/GASP/Run/M_Neutral_Run_Loop_F_L_20.danim",
    "animations/GASP/Run/M_Neutral_Run_Loop_F_R_20.danim",
    "animations/GASP/Run/M_Neutral_Run_Start_F_Lfoot.danim",
    "animations/GASP/Run/M_Neutral_Run_Stop_F_Lfoot.danim",
    "animations/GASP/Sprint/M_Neutral_Sprint_Loop_F.danim",
];

/// Reads Motion Matching JSON / `.danim` bytes. Native PIE supplies a directory or `.dpak` reader.
pub type MotionAssetBytesLoader = Arc<dyn Fn(&str) -> Result<Vec<u8>, String> + Send + Sync>;

fn read_motion_text(
    read_bytes: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Send + Sync),
    rel: &str,
) -> Result<String, String> {
    let bytes = read_bytes(rel)?;
    String::from_utf8(bytes).map_err(|e| format!("Invalid UTF-8 in {rel}: {e}"))
}

pub fn normalize_motion_rel(p: &str) -> String {
    let s = p
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string();
    s.strip_prefix("assets/").unwrap_or(&s).to_string()
}

/// PIE animation source: an enabled character controller plus an enabled `animPipeline`
/// (either a Motion Matching Chooser/Database or a State Machine AnimBlueprint `.dabp.json`).
/// Scenes without either do not load a default library.
pub fn extract_scene_motion_source(resolved: &[ResolvedEntityDoc]) -> Option<String> {
    let mut has_controller = false;
    let mut motion_asset = None;
    for r in resolved {
        if !r.entity.enabled {
            continue;
        }
        for comp in &r.entity.components {
            if !comp.enabled {
                continue;
            }
            if comp.kind == "characterController" {
                has_controller = true;
            } else if comp.kind == "animPipeline" && motion_asset.is_none() {
                let mode = comp.prop_str("animMode").unwrap_or("");
                if mode == "state_machine" {
                    if let Some(bp) = comp
                        .prop_str("blueprintAsset")
                        .or_else(|| comp.prop_str("blueprint"))
                    {
                        let norm = normalize_motion_rel(bp);
                        if !norm.is_empty() {
                            motion_asset = Some(norm);
                        }
                    }
                    continue;
                }
                if !mode.is_empty() && mode != "motion_matching" {
                    continue;
                }
                if let Some(p) = comp.prop_str("motionAsset") {
                    let norm = normalize_motion_rel(p);
                    if !norm.is_empty() {
                        motion_asset = Some(norm);
                        continue;
                    }
                }
                if let Some(bp) = comp
                    .prop_str("blueprintAsset")
                    .or_else(|| comp.prop_str("blueprint"))
                {
                    let norm = normalize_motion_rel(bp);
                    if !norm.is_empty() {
                        motion_asset = Some(norm);
                    }
                }
            }
        }
    }
    if has_controller {
        motion_asset
    } else {
        None
    }
}

// ===========================================================================
// Incremental Frame-Sliced Chooser Build State (Smooth WASM + Parallel Native)
// ===========================================================================

enum PendingBuildPhase {
    WaitingSkeleton {
        waited_frames: u32,
    },
    #[cfg(target_arch = "wasm32")]
    Extracting {
        skeleton: Arc<DojoSkeleton>,
        compiled_schemas: HashMap<String, CompiledSchema>,
        pending_dbs: VecDeque<(String, PoseSearchDatabaseDoc)>,
        current: Option<DatabaseFeatureExtractor>,
        raw_entries: Vec<ExtractedDatabaseRawFeatures>,
        total_assets: usize,
        finished_assets: usize,
        finished_poses: usize,
        next_report: Instant,
    },
    #[cfg(target_arch = "wasm32")]
    Normalizing {
        skeleton: Arc<DojoSkeleton>,
        raw_entries: Vec<ExtractedDatabaseRawFeatures>,
    },
    #[cfg(target_arch = "wasm32")]
    Assembling {
        skeleton: Arc<DojoSkeleton>,
        shared_devs: HashMap<String, f32>,
        pending_raw: VecDeque<ExtractedDatabaseRawFeatures>,
        indices_by_path: HashMap<String, Arc<PoseSearchIndex>>,
        total_dbs: usize,
        total_poses: usize,
    },
}

pub struct PendingMotionBuild {
    source_path: String,
    phase: PendingBuildPhase,
}

/// Readonly decoded Motion Matching asset bank (Choosers, 35 Databases, NormalizationSets,
/// 4 Schemas, 717 `.danim` clips) shared immutably across PIE sessions.
#[derive(Resource, Default)]
pub struct MotionAssetBank {
    pub choosers: HashMap<String, PoseSearchChooserDoc>,
    pub databases: HashMap<String, PoseSearchDatabaseDoc>,
    pub normalization_sets: HashMap<String, PoseSearchNormalizationSetDoc>,
    pub schemas: HashMap<String, PoseSearchSchemaDoc>,
    pub blueprints: HashMap<String, AnimBlueprintDoc>,
    pub clips: HashMap<String, Arc<DanimClip>>,
    pub active_motion_source: Option<String>,
    /// Incremented ONLY when a full motion source finishes loading & indexing (prevents rebuild churn
    /// while 717 `.danim` clips stream in on WASM).
    pub bundle_commit_seq: u64,
    /// Hierarchical 93-bone glTF skeleton captured automatically from Edit/PIE `SKM_UEFN_Mannequin.glb`.
    pub captured_skeleton: Option<Arc<DojoSkeleton>>,
    pub pending_build: Option<PendingMotionBuild>,
    pub last_total_poses: usize,
    /// Sources whose files have been read and committed for indexing. Not cleared on PIE stop.
    loaded_sources: HashSet<String>,
}

impl MotionAssetBank {
    pub fn register_chooser_json(&mut self, rel_path: &str, json: &str) -> Result<(), String> {
        let key = normalize_motion_rel(rel_path);
        let doc: PoseSearchChooserDoc =
            serde_json::from_str(json).map_err(|e| format!("Failed parsing chooser {key}: {e}"))?;
        self.choosers.insert(key, doc);
        Ok(())
    }

    pub fn register_database_json(&mut self, rel_path: &str, json: &str) -> Result<(), String> {
        let key = normalize_motion_rel(rel_path);
        let doc: PoseSearchDatabaseDoc = serde_json::from_str(json)
            .map_err(|e| format!("Failed parsing database {key}: {e}"))?;
        self.databases.insert(key, doc);
        Ok(())
    }

    pub fn register_norm_set_json(&mut self, rel_path: &str, json: &str) -> Result<(), String> {
        let key = normalize_motion_rel(rel_path);
        let doc: PoseSearchNormalizationSetDoc = serde_json::from_str(json)
            .map_err(|e| format!("Failed parsing norm set {key}: {e}"))?;
        self.normalization_sets.insert(key, doc);
        Ok(())
    }

    pub fn register_schema_json(&mut self, rel_path: &str, json: &str) -> Result<(), String> {
        let key = normalize_motion_rel(rel_path);
        let doc: PoseSearchSchemaDoc =
            serde_json::from_str(json).map_err(|e| format!("Failed parsing schema {key}: {e}"))?;
        self.schemas.insert(key, doc);
        Ok(())
    }

    pub fn register_anim_blueprint_json(
        &mut self,
        rel_path: &str,
        json: &str,
    ) -> Result<(), String> {
        let key = normalize_motion_rel(rel_path);
        let doc: AnimBlueprintDoc = serde_json::from_str(json)
            .map_err(|e| format!("Failed parsing anim blueprint {key}: {e}"))?;
        self.blueprints.insert(key, doc);
        Ok(())
    }

    pub fn register_danim_bytes(&mut self, rel_path: &str, bytes: &[u8]) -> Result<(), String> {
        let key = normalize_motion_rel(rel_path);
        let clip = DanimClip::decode(bytes).map_err(|e| format!("Failed decoding {key}: {e}"))?;
        self.clips.insert(key, Arc::new(clip));
        Ok(())
    }

    pub fn register_danim_clip(&mut self, rel_path: &str, clip: Arc<DanimClip>) {
        let key = normalize_motion_rel(rel_path);
        self.clips.insert(key, clip);
    }

    /// Lazily loads a `.danim` clip on demand via `loader` if not already decoded in the bank.
    /// Used on native/Android targets when combat or enemy scripts play clips not referenced
    /// directly by the locomotion Motion Matching database.
    pub fn ensure_clip_loaded(
        &mut self,
        rel_path: &str,
        loader: Option<&MotionAssetBytesLoader>,
    ) {
        let key = normalize_motion_rel(rel_path);
        if key.is_empty() || self.clips.contains_key(&key) {
            return;
        }
        let Some(load_bytes) = loader else {
            return;
        };
        match load_bytes(&key) {
            Ok(bytes) => {
                if let Err(e) = self.register_danim_bytes(&key, &bytes) {
                    warn!("Dojo MotionAssetBank: failed decoding lazy clip {key}: {e}");
                }
            }
            Err(e) => {
                warn!("Dojo MotionAssetBank: lazy clip load failed for {key}: {e}");
            }
        }
    }

    /// Commits a fully-uploaded motion source (`.dchooser.json`, `.dmm.json`, or `.dabp.json`)
    /// and schedules index compilation (or immediately commits a State Machine AnimBlueprint).
    pub fn commit_motion_source(&mut self, source_path: &str) {
        let norm = normalize_motion_rel(source_path);
        if norm.is_empty() {
            return;
        }
        self.active_motion_source = Some(norm.clone());
        if norm.ends_with(".dabp.json") {
            self.pending_build = None;
            self.loaded_sources.insert(norm);
            self.bundle_commit_seq = self.bundle_commit_seq.wrapping_add(1);
            return;
        }
        self.pending_build = Some(PendingMotionBuild {
            source_path: norm,
            phase: PendingBuildPhase::WaitingSkeleton { waited_frames: 0 },
        });
    }

    pub fn has_loaded_source(&self, source_path: &str) -> bool {
        self.loaded_sources
            .contains(&normalize_motion_rel(source_path))
    }

    pub fn invalidate_asset(&mut self, asset_path: &str) {
        let norm = normalize_motion_rel(asset_path);
        if norm.is_empty() {
            return;
        }
        if norm.ends_with(".dabp.json") {
            self.blueprints.remove(&norm);
            self.loaded_sources.remove(&norm);
        } else if norm.ends_with(".danim") {
            self.clips.remove(&norm);
            self.loaded_sources.clear();
        } else if norm.ends_with(".dchooser.json")
            || norm.ends_with(".dmm.json")
            || norm.ends_with(".dnorm.json")
            || norm.ends_with(".dschema.json")
        {
            self.choosers.remove(&norm);
            self.databases.remove(&norm);
            self.normalization_sets.remove(&norm);
            self.schemas.remove(&norm);
            self.loaded_sources.clear();
        }
    }

    /// Merges a bank produced on the PIE load thread. Keeps any skeleton already captured here.
    pub fn absorb_loaded(&mut self, mut other: MotionAssetBank) {
        self.choosers.extend(other.choosers.drain());
        self.databases.extend(other.databases.drain());
        self.normalization_sets
            .extend(other.normalization_sets.drain());
        self.schemas.extend(other.schemas.drain());
        self.blueprints.extend(other.blueprints.drain());
        self.clips.extend(other.clips.drain());
        self.loaded_sources.extend(other.loaded_sources.drain());
        if other.active_motion_source.is_some() {
            self.active_motion_source = other.active_motion_source;
        }
        if other.pending_build.is_some() {
            self.pending_build = other.pending_build;
        }
        if other.bundle_commit_seq > 0 {
            self.bundle_commit_seq = self.bundle_commit_seq.wrapping_add(1);
        }
    }

    /// Loads an entire Motion Matching source from disk (`CHT_GASP_Dense.dchooser.json` ->
    /// all 35 `.dmm.json` + `PSN_GASP_Dense_All.dnorm.json` + 4 `.dschema.json` + all 717 unique
    /// `.danim` clips, parallel-decoded via `std::thread::scope` on Native).
    pub fn load_motion_source_from_dir(
        &mut self,
        assets_dir: &Path,
        motion_source_path: &str,
    ) -> Result<usize, String> {
        let root = assets_dir.to_path_buf();
        self.load_motion_source_with(motion_source_path, &move |rel| {
            std::fs::read(root.join(rel)).map_err(|e| format!("Failed reading {rel}: {e}"))
        })
    }

    /// Loads one chooser or database, plus the databases, schemas, normalization sets and clips it
    /// references. Does not fall back to a default library.
    pub fn load_motion_source_with(
        &mut self,
        motion_source_path: &str,
        read_bytes: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Send + Sync),
    ) -> Result<usize, String> {
        let source_norm = normalize_motion_rel(motion_source_path);
        if source_norm.ends_with(".dabp.json") {
            let raw = read_motion_text(read_bytes, &source_norm)
                .map_err(|e| format!("Failed reading anim blueprint {source_norm}: {e}"))?;
            let bp_doc: AnimBlueprintDoc = serde_json::from_str(&raw)
                .map_err(|e| format!("Failed parsing anim blueprint {source_norm}: {e}"))?;
            let clip_paths = collect_blueprint_clip_paths(&bp_doc);
            let mut newly_decoded = 0usize;
            for rel in &clip_paths {
                if self.clips.contains_key(rel) {
                    continue;
                }
                let bytes = read_bytes(rel)
                    .map_err(|e| format!("Failed reading state machine clip {rel}: {e}"))?;
                let clip = DanimClip::decode(&bytes)
                    .map_err(|e| format!("Failed decoding state machine clip {rel}: {e}"))?;
                self.clips.insert(rel.clone(), Arc::new(clip));
                newly_decoded += 1;
            }
            self.blueprints.insert(source_norm.clone(), bp_doc);
            info!(
                "Dojo MotionAssetBank: loaded state machine blueprint '{}' ({} unique .danim clips)",
                source_norm,
                clip_paths.len(),
            );
            self.loaded_sources.insert(source_norm.clone());
            self.commit_motion_source(&source_norm);
            return Ok(newly_decoded);
        }

        let mut db_paths_ordered: Vec<String> = Vec::new();
        let mut db_paths_seen: HashSet<String> = HashSet::new();

        if source_norm.ends_with(".dchooser.json") {
            let raw = read_motion_text(read_bytes, &source_norm)
                .map_err(|e| format!("Failed reading chooser {source_norm}: {e}"))?;
            let chooser_doc: PoseSearchChooserDoc = serde_json::from_str(&raw)
                .map_err(|e| format!("Failed parsing chooser {source_norm}: {e}"))?;
            for p in collect_chooser_database_paths(&chooser_doc) {
                let norm = normalize_motion_rel(&p);
                if db_paths_seen.insert(norm.clone()) {
                    db_paths_ordered.push(norm);
                }
            }
            self.choosers.insert(source_norm.clone(), chooser_doc);
        } else if source_norm.ends_with(".dmm.json") {
            if db_paths_seen.insert(source_norm.clone()) {
                db_paths_ordered.push(source_norm.clone());
            }
        } else {
            return Err(format!(
                "Unsupported motion source extension: {source_norm}"
            ));
        }

        // Load initial databases and discover NormalizationSet + Schemas
        let mut norm_set_paths: HashSet<String> = HashSet::new();
        let mut idx = 0usize;
        while idx < db_paths_ordered.len() {
            let db_rel = db_paths_ordered[idx].clone();
            idx += 1;
            if !self.databases.contains_key(&db_rel) {
                let raw = read_motion_text(read_bytes, &db_rel)
                    .map_err(|e| format!("Failed reading database {db_rel}: {e}"))?;
                let doc: PoseSearchDatabaseDoc = serde_json::from_str(&raw)
                    .map_err(|e| format!("Failed parsing database {db_rel}: {e}"))?;
                if let Some(ref np) = doc.normalization_set_path {
                    let norm_np = normalize_motion_rel(np);
                    if !norm_np.is_empty() && norm_set_paths.insert(norm_np.clone()) {
                        if let Ok(nraw) = read_motion_text(read_bytes, &norm_np) {
                            if let Ok(ndoc) =
                                serde_json::from_str::<PoseSearchNormalizationSetDoc>(&nraw)
                            {
                                for extra_db in &ndoc.databases {
                                    let norm_extra = normalize_motion_rel(extra_db);
                                    if db_paths_seen.insert(norm_extra.clone()) {
                                        db_paths_ordered.push(norm_extra);
                                    }
                                }
                                self.normalization_sets.insert(norm_np, ndoc);
                            }
                        }
                    }
                }
                self.databases.insert(db_rel, doc);
            }
        }

        // Collect all unique schemas and enabled .danim clip paths
        let mut schema_paths: HashSet<String> = HashSet::new();
        let mut anim_paths: Vec<String> = Vec::new();
        let mut anim_seen: HashSet<String> = HashSet::new();

        for db_rel in &db_paths_ordered {
            if let Some(doc) = self.databases.get(db_rel) {
                let sp = normalize_motion_rel(&doc.schema_path);
                if !sp.is_empty() {
                    schema_paths.insert(sp);
                }
                for a in &doc.assets {
                    if !a.enabled {
                        continue;
                    }
                    let ap = normalize_motion_rel(&a.anim_path);
                    if !ap.is_empty()
                        && !self.clips.contains_key(&ap)
                        && anim_seen.insert(ap.clone())
                    {
                        anim_paths.push(ap);
                    }
                }
            }
        }

        for sp in &schema_paths {
            if !self.schemas.contains_key(sp) {
                let raw = read_motion_text(read_bytes, sp)
                    .map_err(|e| format!("Failed reading schema {sp}: {e}"))?;
                self.register_schema_json(sp, &raw)?;
            }
        }

        // Decode all unique .danim clips (parallel on Native via std::thread::scope)
        #[cfg(not(target_arch = "wasm32"))]
        let decoded: Vec<(String, Arc<DanimClip>)> = if anim_paths.len() > 8 {
            let num_threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .min(anim_paths.len());
            let chunk_size = anim_paths.len().div_ceil(num_threads);
            std::thread::scope(|s| {
                let handles: Vec<_> = anim_paths
                    .chunks(chunk_size)
                    .map(|chunk| {
                        s.spawn(move || {
                            let mut out = Vec::with_capacity(chunk.len());
                            for rel in chunk {
                                if let Ok(bytes) = read_bytes(rel) {
                                    if let Ok(clip) = DanimClip::decode(&bytes) {
                                        out.push((rel.clone(), Arc::new(clip)));
                                    }
                                }
                            }
                            out
                        })
                    })
                    .collect();
                let mut all = Vec::with_capacity(anim_paths.len());
                for h in handles {
                    if let Ok(part) = h.join() {
                        all.extend(part);
                    }
                }
                all
            })
        } else {
            let mut out = Vec::with_capacity(anim_paths.len());
            for rel in &anim_paths {
                if let Ok(bytes) = read_bytes(rel) {
                    if let Ok(clip) = DanimClip::decode(&bytes) {
                        out.push((rel.clone(), Arc::new(clip)));
                    }
                }
            }
            out
        };

        #[cfg(target_arch = "wasm32")]
        let decoded: Vec<(String, Arc<DanimClip>)> = Vec::new();

        let newly_decoded = decoded.len();
        for (p, clip) in decoded {
            self.clips.insert(p, clip);
        }

        info!(
            "Dojo MotionAssetBank: loaded motion source '{}' ({} DBs, {} schemas, {} norm sets, {} unique .danim clips)",
            source_norm,
            db_paths_ordered.len(),
            self.schemas.len(),
            self.normalization_sets.len(),
            self.clips.len(),
        );

        self.loaded_sources.insert(source_norm.clone());
        self.commit_motion_source(&source_norm);
        Ok(newly_decoded)
    }

    pub fn load_default_locomotion_from_dir(&mut self, assets_dir: &Path) {
        if assets_dir.join(DEFAULT_MOTION_CHOOSER_PATH).is_file() {
            if let Err(e) =
                self.load_motion_source_from_dir(assets_dir, DEFAULT_MOTION_CHOOSER_PATH)
            {
                warn!("Dojo MotionAssetBank: failed loading full GASP chooser: {e}");
            } else {
                return;
            }
        }
        // Fallback if full chooser is absent
        let schema_path = assets_dir.join(DEFAULT_LOCOMOTION_SCHEMA);
        if let Ok(raw) = std::fs::read_to_string(&schema_path) {
            let _ = self.register_schema_json(DEFAULT_LOCOMOTION_SCHEMA, &raw);
        }
        for &rel in DEFAULT_LOCOMOTION_CLIPS {
            if let Ok(bytes) = std::fs::read(assets_dir.join(rel)) {
                let _ = self.register_danim_bytes(rel, &bytes);
            }
        }
        self.bundle_commit_seq = self.bundle_commit_seq.wrapping_add(1);
    }

    /// Collects ordered `(db_path, PoseSearchDatabaseDoc)` entries needed for `source_path`.
    fn collect_source_databases(&self, source_path: &str) -> Vec<(String, PoseSearchDatabaseDoc)> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();

        if let Some(chooser) = self.choosers.get(source_path) {
            for p in collect_chooser_database_paths(chooser) {
                let norm = normalize_motion_rel(&p);
                if seen.insert(norm.clone()) {
                    if let Some(doc) = self.databases.get(&norm) {
                        out.push((norm, doc.clone()));
                    }
                }
            }
        } else if let Some(doc) = self.databases.get(source_path) {
            if seen.insert(source_path.to_string()) {
                out.push((source_path.to_string(), doc.clone()));
            }
        }

        // Also include any sibling databases referenced by shared NormalizationSet
        let mut norm_paths = Vec::new();
        for (_, db_doc) in &out {
            if let Some(ref np) = db_doc.normalization_set_path {
                let norm_np = normalize_motion_rel(np);
                if !norm_np.is_empty() {
                    norm_paths.push(norm_np);
                }
            }
        }
        for np in norm_paths {
            if let Some(ndoc) = self.normalization_sets.get(&np) {
                for extra in &ndoc.databases {
                    let norm = normalize_motion_rel(extra);
                    if seen.insert(norm.clone()) {
                        if let Some(doc) = self.databases.get(&norm) {
                            out.push((norm, doc.clone()));
                        }
                    }
                }
            }
        }
        out
    }

    fn compile_schemas_for_dbs(
        &self,
        dbs: &[(String, PoseSearchDatabaseDoc)],
    ) -> HashMap<String, CompiledSchema> {
        let mut compiled = HashMap::new();
        for (_, doc) in dbs {
            let sp = normalize_motion_rel(&doc.schema_path);
            if compiled.contains_key(&sp) {
                continue;
            }
            if let Some(sdoc) = self.schemas.get(&sp) {
                compiled.insert(sp, compile_pose_search_schema(sdoc));
            }
        }
        compiled
    }

    fn finalize_bundle(
        &mut self,
        source_path: &str,
        skeleton: &DojoSkeleton,
        indices_by_path: HashMap<String, Arc<PoseSearchIndex>>,
        mm_cache: &mut MotionMatchingCacheRes,
    ) -> Option<(Arc<ReadonlyMotionMatchingBundle>, usize)> {
        if indices_by_path.is_empty() {
            return None;
        }
        let total_poses: usize = indices_by_path.values().map(|i| i.pose_count).sum();

        let bundle = if let Some(chooser_doc) = self.choosers.get(source_path).cloned() {
            let primary_db = chooser_doc
                .fallback_database_path
                .as_deref()
                .map(normalize_motion_rel)
                .filter(|p| indices_by_path.contains_key(p))
                .or_else(|| indices_by_path.keys().next().cloned())
                .unwrap_or_default();
            ReadonlyMotionMatchingBundle::from_chooser(
                source_path.to_string(),
                skeleton.signature.clone(),
                chooser_doc,
                indices_by_path,
                primary_db,
                self.clips.clone(),
                self.normalization_sets.clone(),
            )?
        } else {
            let idx_arc = indices_by_path
                .get(source_path)
                .or_else(|| indices_by_path.values().next())?
                .clone();
            let clips: Vec<Arc<DanimClip>> = idx_arc.clips_by_anim_path.values().cloned().collect();
            ReadonlyMotionMatchingBundle::from_single_index(
                source_path.to_string(),
                skeleton.signature.clone(),
                clips,
                (*idx_arc).clone(),
            )
        };

        let bundle_arc = Arc::new(bundle);
        mm_cache.0.insert(bundle_arc.clone());
        self.last_total_poses = total_poses;
        self.bundle_commit_seq = self.bundle_commit_seq.wrapping_add(1);
        Some((bundle_arc, total_poses))
    }
}

struct InflightMotionLoad {
    result: Arc<Mutex<Option<Result<MotionAssetBank, String>>>>,
}

/// Background native PIE loads. The bank itself stays on the main thread.
#[derive(Resource, Default)]
pub struct MotionLoadJobs {
    inflight: HashMap<String, InflightMotionLoad>,
}

impl MotionLoadJobs {
    pub fn is_inflight(&self, source: &str) -> bool {
        self.inflight.contains_key(source)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn begin(&mut self, source: String, loader: MotionAssetBytesLoader) {
        if self.inflight.contains_key(&source) {
            return;
        }
        let slot = Arc::new(Mutex::new(None));
        let thread_slot = Arc::clone(&slot);
        let thread_source = source.clone();
        std::thread::spawn(move || {
            let mut loaded = MotionAssetBank::default();
            let outcome = loaded
                .load_motion_source_with(&thread_source, loader.as_ref())
                .map(|_| loaded);
            if let Ok(mut guard) = thread_slot.lock() {
                *guard = Some(outcome);
            }
        });
        self.inflight
            .insert(source, InflightMotionLoad { result: slot });
    }

    #[cfg(target_arch = "wasm32")]
    pub fn begin(&mut self, _source: String, _loader: MotionAssetBytesLoader) {}

    pub fn poll(&mut self, bank: &mut MotionAssetBank, ev_queue: &mut RuntimeEventQueue) {
        let mut finished = Vec::new();
        for (source, job) in &self.inflight {
            let outcome = job.result.lock().ok().and_then(|mut guard| guard.take());
            let Some(outcome) = outcome else {
                continue;
            };
            match outcome {
                Ok(loaded) => bank.absorb_loaded(loaded),
                Err(reason) => {
                    warn!("Dojo PIE: motion source '{source}' failed to load: {reason}");
                    ev_queue
                        .outgoing
                        .push_back(RuntimeEvent::MotionMatchingProgress {
                            phase: "error".to_string(),
                            progress: 0.0,
                            completed: 0,
                            total: 0,
                            loaded_bytes: 0,
                            label: format!("Motion Matching load failed: {reason}"),
                        });
                }
            }
            finished.push(source.clone());
        }
        for source in finished {
            self.inflight.remove(&source);
        }
    }
}

/// Starts a native background read for the scene's motion source. No-op without a loader,
/// without a configured source, or when that source is already loaded or in flight.
pub fn request_pie_motion_load(
    resolved: &[dojo_schema::ResolvedEntityDoc],
    loader: Option<&MotionAssetBytesLoader>,
    bank: &MotionAssetBank,
    jobs: &mut MotionLoadJobs,
    ev_queue: &mut RuntimeEventQueue,
) {
    let Some(loader) = loader.cloned() else {
        return;
    };
    let Some(source) = extract_scene_motion_source(resolved) else {
        return;
    };
    if bank.has_loaded_source(&source) || jobs.is_inflight(&source) {
        return;
    }
    let label = source.rsplit('/').next().unwrap_or(source.as_str());
    ev_queue
        .outgoing
        .push_back(RuntimeEvent::MotionMatchingProgress {
            phase: "config".to_string(),
            progress: 0.02,
            completed: 0,
            total: 1,
            loaded_bytes: 0,
            label: format!("[1/4] Loading Motion Matching ({label})"),
        });
    info!("Dojo PIE: lazily loading motion source '{source}'");
    jobs.begin(source, loader);
}

/// Captures a topologically ordered hierarchical `DojoSkeleton` + Bevy `Entity` handles
/// from any spawned glTF `SceneRoot` beneath `root_search_entity` (matching bone `"root"`).
pub fn capture_gltf_skeleton_from_entity(
    root_search_entity: Entity,
    children_q: &Query<&Children>,
    names_q: &Query<&Name>,
    bone_transforms: &Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
) -> Option<(Arc<DojoSkeleton>, Vec<Option<Entity>>)> {
    let mut queue = VecDeque::new();
    queue.push_back(root_search_entity);
    let mut root_bone_ent: Option<Entity> = None;

    while let Some(node) = queue.pop_front() {
        if let Ok(name) = names_q.get(node) {
            if name.as_str().eq_ignore_ascii_case("root") {
                root_bone_ent = Some(node);
                break;
            }
        }
        if let Ok(children) = children_q.get(node) {
            for c in children.iter() {
                queue.push_back(c);
            }
        }
    }

    let root_ent = root_bone_ent?;

    let mut bones: Vec<DojoBone> = Vec::new();
    let mut ents: Vec<Option<Entity>> = Vec::new();
    let mut traverse = VecDeque::new();
    traverse.push_back((root_ent, None::<usize>));

    while let Some((ent, parent_idx)) = traverse.pop_front() {
        let name = names_q
            .get(ent)
            .map(|n| n.as_str().to_string())
            .unwrap_or_else(|_| format!("bone_{}", bones.len()));
        let (bp, br, bs) = bone_transforms
            .get(ent)
            .map(|tr| {
                (
                    GlamVec3::new(tr.translation.x, tr.translation.y, tr.translation.z),
                    GlamQuat::from_xyzw(tr.rotation.x, tr.rotation.y, tr.rotation.z, tr.rotation.w),
                    GlamVec3::new(tr.scale.x, tr.scale.y, tr.scale.z),
                )
            })
            .unwrap_or((GlamVec3::ZERO, GlamQuat::IDENTITY, GlamVec3::ONE));

        let my_idx = bones.len();
        bones.push(DojoBone {
            index: my_idx,
            name,
            parent_index: parent_idx,
            bind_pos: bp,
            bind_rot: br,
            bind_scale: bs,
        });
        ents.push(Some(ent));

        if let Ok(children) = children_q.get(ent) {
            for c in children.iter() {
                if names_q.get(c).is_ok() {
                    traverse.push_back((c, Some(my_idx)));
                }
            }
        }
    }

    if bones.len() < 8 {
        return None;
    }
    Some((Arc::new(DojoSkeleton::new(bones)), ents))
}

/// Bevy Update system that:
/// 1) Captures the true 93-bone hierarchical glTF skeleton from Edit/PIE `SKM_UEFN_Mannequin.glb`
/// 2) Drives `MotionAssetBank::pending_build` (parallel in-one-shot on Native; frame-sliced
///    2–3 DBs/frame on WASM so the browser stays 60fps responsive while reporting `[3/4]` -> `[4/4]`).
#[allow(clippy::too_many_arguments)]
pub fn step_motion_bank_build_system(
    mut motion_bank: ResMut<MotionAssetBank>,
    mut motion_jobs: ResMut<MotionLoadJobs>,
    mut mm_cache: ResMut<MotionMatchingCacheRes>,
    mut ev_queue: ResMut<RuntimeEventQueue>,
    edit_world: Res<EditWorldState>,
    pie_slot: Res<PieWorldSlot>,
    children_q: Query<&Children>,
    names_q: Query<&Name>,
    bone_transforms: Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
) {
    motion_jobs.poll(&mut motion_bank, &mut ev_queue);

    // 1. Capture hierarchical glTF skeleton automatically from PIE or Edit world if not yet known
    if motion_bank.captured_skeleton.is_none() {
        let candidate_roots = [
            pie_slot
                .active
                .as_ref()
                .and_then(|p| p.player_anim.as_ref().map(|a| a.player_root_entity)),
            edit_world.entity_map.get("player_spawn").copied(),
            edit_world.root_entity,
        ];
        for root_opt in candidate_roots {
            if let Some(root_ent) = root_opt {
                if let Some((skel, _)) = capture_gltf_skeleton_from_entity(
                    root_ent,
                    &children_q,
                    &names_q,
                    &bone_transforms,
                ) {
                    info!(
                        "Dojo MotionAssetBank: captured hierarchical glTF skeleton ({} bones)",
                        skel.bone_count()
                    );
                    motion_bank.captured_skeleton = Some(skel);
                    break;
                }
            }
        }
    }

    // 2. Advance pending Chooser / Database index compilation
    let Some(build) = motion_bank.pending_build.take() else {
        return;
    };

    let source_path = build.source_path;
    let mut next_phase: Option<PendingBuildPhase> = None;

    match build.phase {
        PendingBuildPhase::WaitingSkeleton { waited_frames } => {
            let skeleton = if let Some(ref skel) = motion_bank.captured_skeleton {
                Some(skel.clone())
            } else if waited_frames < 90 {
                next_phase = Some(PendingBuildPhase::WaitingSkeleton {
                    waited_frames: waited_frames + 1,
                });
                None
            } else {
                motion_bank
                    .clips
                    .values()
                    .next()
                    .map(|c| Arc::new(DojoSkeleton::from_danim(c)))
            };

            if let Some(skel) = skeleton {
                // Fast path: already cached in MotionMatchingCacheRes for this exact skeleton signature
                if let Some(cached) = mm_cache.0.get(&source_path, &skel.signature) {
                    let total_poses: usize =
                        cached.indices_by_path.values().map(|i| i.pose_count).sum();
                    let db_count = cached.indices_by_path.len().max(1);
                    motion_bank.last_total_poses = total_poses;
                    motion_bank.bundle_commit_seq = motion_bank.bundle_commit_seq.wrapping_add(1);
                    ev_queue
                        .outgoing
                        .push_back(RuntimeEvent::MotionMatchingProgress {
                            phase: "ready".to_string(),
                            progress: 1.0,
                            completed: db_count,
                            total: db_count,
                            loaded_bytes: 0,
                            label: format!("[4/4] Ready ({} poses)", total_poses),
                        });
                    return;
                }

                let dbs = motion_bank.collect_source_databases(&source_path);
                if dbs.is_empty() {
                    emit_motion_build_error(
                        &mut ev_queue,
                        format!("No databases found for '{source_path}'"),
                    );
                    return;
                }
                let compiled_schemas = motion_bank.compile_schemas_for_dbs(&dbs);

                #[cfg(not(target_arch = "wasm32"))]
                {
                    let t0 = std::time::Instant::now();
                    let total_dbs = dbs.len();
                    let num_threads = std::thread::available_parallelism()
                        .map(|n| n.get())
                        .unwrap_or(4)
                        .min(total_dbs.max(1));
                    let chunk_size = total_dbs.div_ceil(num_threads);
                    let raw_entries: Vec<ExtractedDatabaseRawFeatures> = std::thread::scope(|s| {
                        let handles: Vec<_> = dbs
                            .chunks(chunk_size)
                            .map(|chunk| {
                                let schemas_ref = &compiled_schemas;
                                let skel_ref = skel.as_ref();
                                let clips_ref = &motion_bank.clips;
                                s.spawn(move || {
                                    let mut out = Vec::with_capacity(chunk.len());
                                    for (db_path, db_doc) in chunk {
                                        let sp = normalize_motion_rel(&db_doc.schema_path);
                                        if let Some(schema) = schemas_ref.get(&sp) {
                                            out.push(extract_database_raw_features(
                                                db_doc.clone(),
                                                schema.clone(),
                                                skel_ref,
                                                clips_ref,
                                                db_path.clone(),
                                                sp,
                                            ));
                                        }
                                    }
                                    out
                                })
                            })
                            .collect();
                        let mut all = Vec::with_capacity(total_dbs);
                        for h in handles {
                            if let Ok(part) = h.join() {
                                all.extend(part);
                            }
                        }
                        all
                    });

                    let norm_res = dojo_anim::build_normalized_pose_search_indices(raw_entries);
                    let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
                    if let Some((_, total_poses)) = motion_bank.finalize_bundle(
                        &source_path,
                        &skel,
                        norm_res.indices_by_path,
                        &mut mm_cache,
                    ) {
                        info!(
                            "Dojo MotionMatching: compiled '{}' ({} DBs, {} poses, {:.1} ms parallel)",
                            source_path, total_dbs, total_poses, total_ms
                        );
                        ev_queue
                            .outgoing
                            .push_back(RuntimeEvent::MotionMatchingProgress {
                                phase: "ready".to_string(),
                                progress: 1.0,
                                completed: total_dbs,
                                total: total_dbs,
                                loaded_bytes: 0,
                                label: format!("[4/4] Ready ({} poses)", total_poses),
                            });
                    }
                    return;
                }

                #[cfg(target_arch = "wasm32")]
                {
                    let total_assets = dbs.iter().map(|(_, db)| db.assets.len()).sum();
                    next_phase = Some(PendingBuildPhase::Extracting {
                        skeleton: skel,
                        compiled_schemas,
                        raw_entries: Vec::with_capacity(dbs.len()),
                        pending_dbs: VecDeque::from(dbs),
                        current: None,
                        total_assets,
                        finished_assets: 0,
                        finished_poses: 0,
                        next_report: Instant::now(),
                    });
                }
            } else if next_phase.is_none() {
                emit_motion_build_error(
                    &mut ev_queue,
                    "No skeleton or animation clips available".to_string(),
                );
            }
        }
        #[cfg(target_arch = "wasm32")]
        PendingBuildPhase::Extracting {
            skeleton,
            compiled_schemas,
            mut pending_dbs,
            mut current,
            mut raw_entries,
            total_assets,
            mut finished_assets,
            mut finished_poses,
            mut next_report,
        } => {
            // A database is not a bounded unit: dense buckets contain thousands of poses.
            // Leave time for rendering, input and bridge polling on the same browser thread.
            let deadline = Instant::now() + Duration::from_millis(4);
            loop {
                if current.is_none() {
                    let Some((db_path, db_doc)) = pending_dbs.pop_front() else {
                        break;
                    };
                    let schema_path = normalize_motion_rel(&db_doc.schema_path);
                    let Some(schema) = compiled_schemas.get(&schema_path) else {
                        emit_motion_build_error(
                            &mut ev_queue,
                            format!("Missing schema '{schema_path}' for '{db_path}'"),
                        );
                        return;
                    };
                    current = Some(DatabaseFeatureExtractor::new(
                        db_doc,
                        schema.clone(),
                        &skeleton,
                        db_path,
                        schema_path,
                    ));
                }
                let extractor = current.as_mut().unwrap();
                if extractor.advance(&skeleton, &motion_bank.clips, 8) {
                    finished_assets += extractor.assets_finished();
                    finished_poses += extractor.pose_count();
                    raw_entries.push(current.take().unwrap().finish());
                }
                if Instant::now() >= deadline {
                    break;
                }
            }

            if current.is_none() && pending_dbs.is_empty() {
                if finished_poses == 0 {
                    emit_motion_build_error(
                        &mut ev_queue,
                        "No usable poses were extracted".to_string(),
                    );
                    return;
                }
                ev_queue
                    .outgoing
                    .push_back(RuntimeEvent::MotionMatchingProgress {
                        phase: "indexing".to_string(),
                        progress: 0.85,
                        completed: 0,
                        total: raw_entries.len(),
                        loaded_bytes: 0,
                        label: format!("[4/4] Normalizing {finished_poses} poses"),
                    });
                next_phase = Some(PendingBuildPhase::Normalizing {
                    skeleton,
                    raw_entries,
                });
            } else {
                let now = Instant::now();
                if now >= next_report {
                    let completed = finished_assets
                        + current
                            .as_ref()
                            .map_or(0, DatabaseFeatureExtractor::assets_finished);
                    let poses = finished_poses
                        + current
                            .as_ref()
                            .map_or(0, DatabaseFeatureExtractor::pose_count);
                    let frac = completed as f32 / total_assets.max(1) as f32;
                    ev_queue
                        .outgoing
                        .push_back(RuntimeEvent::MotionMatchingProgress {
                            phase: "extracting".to_string(),
                            progress: 0.55 + frac * 0.30,
                            completed,
                            total: total_assets,
                            loaded_bytes: 0,
                            label: format!("[3/4] Extracting Features · {poses} poses"),
                        });
                    next_report = now + Duration::from_millis(100);
                }
                next_phase = Some(PendingBuildPhase::Extracting {
                    skeleton,
                    compiled_schemas,
                    pending_dbs,
                    current,
                    raw_entries,
                    total_assets,
                    finished_assets,
                    finished_poses,
                    next_report,
                });
            }
        }
        #[cfg(target_arch = "wasm32")]
        PendingBuildPhase::Normalizing {
            skeleton,
            raw_entries,
        } => {
            let total_dbs = raw_entries.len();
            let (shared_devs, _, total_poses) =
                compute_shared_normalization_deviations(&raw_entries);
            next_phase = Some(PendingBuildPhase::Assembling {
                skeleton,
                shared_devs,
                pending_raw: VecDeque::from(raw_entries),
                indices_by_path: HashMap::with_capacity(total_dbs),
                total_dbs,
                total_poses,
            });
        }
        #[cfg(target_arch = "wasm32")]
        PendingBuildPhase::Assembling {
            skeleton,
            shared_devs,
            mut pending_raw,
            mut indices_by_path,
            total_dbs,
            total_poses,
        } => {
            // The per-DB PCA/KD-tree build is synchronous. Never stack multiple builds in one frame.
            if let Some(raw) = pending_raw.pop_front() {
                let key = if !raw.db_path.is_empty() {
                    raw.db_path.clone()
                } else {
                    raw.db_doc.name.clone()
                };
                let override_devs = build_override_devs(&raw, &shared_devs);
                let idx = assemble_pose_search_index_from_raw(
                    raw,
                    override_devs.as_deref(),
                    NormalizationSource::NormalizationSet,
                );
                indices_by_path.insert(key, Arc::new(idx));
            }

            let completed = total_dbs.saturating_sub(pending_raw.len());
            if pending_raw.is_empty() {
                if let Some((_, actual_poses)) = motion_bank.finalize_bundle(
                    &source_path,
                    &skeleton,
                    indices_by_path,
                    &mut mm_cache,
                ) {
                    info!(
                        "Dojo MotionMatching (WASM): ready '{}' ({} DBs, {} poses)",
                        source_path, total_dbs, actual_poses
                    );
                    ev_queue
                        .outgoing
                        .push_back(RuntimeEvent::MotionMatchingProgress {
                            phase: "ready".to_string(),
                            progress: 1.0,
                            completed: total_dbs,
                            total: total_dbs,
                            loaded_bytes: 0,
                            label: format!("[4/4] Ready ({} poses)", actual_poses),
                        });
                }
            } else {
                let frac = completed as f32 / total_dbs.max(1) as f32;
                ev_queue
                    .outgoing
                    .push_back(RuntimeEvent::MotionMatchingProgress {
                        phase: "indexing".to_string(),
                        progress: 0.85 + frac * 0.14,
                        completed,
                        total: total_dbs,
                        loaded_bytes: 0,
                        label: format!(
                        "[4/4] Indexing KD-Trees {completed}/{total_dbs} DBs ({total_poses} poses)"
                    ),
                    });
                next_phase = Some(PendingBuildPhase::Assembling {
                    skeleton,
                    shared_devs,
                    pending_raw,
                    indices_by_path,
                    total_dbs,
                    total_poses,
                });
            }
        }
    }

    if let Some(phase) = next_phase {
        motion_bank.pending_build = Some(PendingMotionBuild { source_path, phase });
    }
}

fn emit_motion_build_error(ev_queue: &mut RuntimeEventQueue, reason: String) {
    warn!("Dojo Motion Matching: {reason}");
    ev_queue
        .outgoing
        .push_back(RuntimeEvent::MotionMatchingProgress {
            phase: "error".to_string(),
            progress: 0.0,
            completed: 0,
            total: 0,
            loaded_bytes: 0,
            label: format!("Motion Matching build failed: {reason}"),
        });
}

// ===========================================================================
// Ephemeral Per-PIE PlayerMotionMatchingRuntime (35-DB Chooser + Steerer + IK)
// ===========================================================================

/// Telemetry returned by `PlayerMotionMatchingRuntime::step_pie_character`.
#[derive(Debug, Clone, Copy, Default)]
pub struct PlayerAnimTelemetry {
    pub active_clip_time: f32,
    pub active_clip_duration: f32,
    pub pose_index: usize,
    pub best_cost: f32,
    pub search_time_us: f32,
}

#[derive(Debug, Clone)]
pub enum AnimVfxCommand {
    Spawn {
        vfx_id: u32,
        asset_path: String,
        bone_name: Option<String>,
        offset: [f32; 3],
        rotation_deg: [f32; 3],
        scale: f32,
        looping: Option<bool>,
        attached: bool,
    },
    Stop {
        vfx_id: u32,
        graceful: bool,
    },
}

pub struct PlayerAnimStepResult {
    pub animated_pose_applied: bool,
    pub telemetry: PlayerAnimTelemetry,
    pub debug_snapshot: Option<MotionMatchingDebugSnapshot>,
    pub vfx_commands: Vec<AnimVfxCommand>,
}

/// Normalized per-frame player input passed into the two-phase PIE loop.
#[derive(Debug, Clone, Copy, Default)]
pub struct PlayerControlInput {
    pub move_dir: GlamVec3,
    pub cam_yaw: f32,
    pub walk_held: bool,
    pub sprint_held: bool,
    pub jump_pressed: bool,
    pub crouch_toggled: bool,
    pub strafe_toggled: bool,
}

#[derive(Clone, Copy)]
struct LegBoneIndices {
    pelvis: Option<usize>,
    left_chain: TwoBoneIkChain,
    right_chain: TwoBoneIkChain,
    ball_l: Option<usize>,
    ball_r: Option<usize>,
}

fn find_leg_bone_indices(skeleton: &DojoSkeleton) -> Option<LegBoneIndices> {
    let thigh_l = skeleton.find_bone_index("thigh_l")?;
    let calf_l = skeleton.find_bone_index("calf_l")?;
    let foot_l = skeleton.find_bone_index("foot_l")?;
    let thigh_r = skeleton.find_bone_index("thigh_r")?;
    let calf_r = skeleton.find_bone_index("calf_r")?;
    let foot_r = skeleton.find_bone_index("foot_r")?;
    let pelvis = skeleton.find_bone_index("pelvis");
    let ball_l = skeleton.find_bone_index("ball_l");
    let ball_r = skeleton.find_bone_index("ball_r");
    Some(LegBoneIndices {
        pelvis,
        left_chain: TwoBoneIkChain {
            upper_idx: thigh_l,
            mid_idx: calf_l,
            end_idx: foot_l,
        },
        right_chain: TwoBoneIkChain {
            upper_idx: thigh_r,
            mid_idx: calf_r,
            end_idx: foot_r,
        },
        ball_l,
        ball_r,
    })
}

struct PiePlayerOutgoingBlend {
    clip_path: String,
    time: f32,
    duration: f32,
    play_rate: f32,
    segments: Vec<PieActionSegmentDoc>,
    max_duration: Option<f32>,
    fade_elapsed: f32,
    fade_duration: f32,
    pose: Pose,
}

#[inline]
fn hermite_cubic_blend(t: f32) -> f32 {
    let x = t.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

struct PiePlayerActionState {
    action_id: u32,
    clip_path: String,
    time: f32,
    prev_time: f32,
    duration: f32,
    play_rate: f32,
    blend_in: f32,
    blend_out: f32,
    blend_weight: f32,
    stopping: bool,
    use_root_motion: bool,
    lock_movement: bool,
    target_yaw_rad: Option<f32>,
    turn_speed_deg: f32,
    segments: Vec<PieActionSegmentDoc>,
    max_duration: Option<f32>,
    finished: bool,
    move_cancelled: bool,
    base_pose: Pose,
    action_pose: Pose,
    slot_pose: Pose,
    outgoing: Option<PiePlayerOutgoingBlend>,
}

/// Keeps only the combo clock alive while locomotion owns the character.
struct MoveCancelCombo {
    action_id: u32,
    clip: Arc<DanimClip>,
    segments: Vec<PieActionSegmentDoc>,
    time: f32,
    duration: f32,
    play_rate: f32,
    cancel_weight: f32,
}

impl MoveCancelCombo {
    fn advance(&mut self, dt: f32) -> bool {
        self.time += dt * self.play_rate;
        if self.time >= self.duration - 1e-4 {
            return false;
        }
        let (_, clip_time) =
            map_montage_time_to_clip(&self.segments, self.time, self.clip.duration().max(0.01));
        can_chain_attack(sample_action_windows(
            &self.clip.doc.notify_states,
            clip_time,
            self.cancel_weight,
        ))
    }
}

struct PieCustomMoveState {
    distance: f32,
    duration: f32,
    elapsed: f32,
    yaw_rad: Option<f32>,
    use_ease_out_curve: bool,
}

#[inline]
fn eval_dash_attack_distance_curve(alpha: f32) -> f32 {
    let t = alpha.clamp(0.0, 1.0);
    let t2 = t * t;
    let t3 = t2 * t;
    // C02_Dash_Attack_Distance Hermite cubic: (0,0, m0=2.646) -> (1,1, m1=0.1607)
    let h10 = t3 - 2.0 * t2 + t;
    let h01 = -2.0 * t3 + 3.0 * t2;
    let h11 = t3 - t2;
    (h10 * 2.646 + h01 + h11 * 0.1607).clamp(0.0, 1.0)
}

fn map_montage_time_to_clip(
    segments: &[PieActionSegmentDoc],
    montage_time: f32,
    clip_dur: f32,
) -> (usize, f32) {
    if segments.is_empty() {
        return (0, montage_time.clamp(0.0, clip_dur));
    }
    let mut accum = 0.0_f32;
    for (idx, seg) in segments.iter().enumerate() {
        let rate = seg.play_rate.max(0.01);
        let seg_start = seg.start_time.clamp(0.0, clip_dur);
        let seg_end = seg.end_time.clamp(seg_start, clip_dur);
        let span_montage = (seg_end - seg_start) / rate;
        if montage_time <= accum + span_montage || idx + 1 == segments.len() {
            let local_m = (montage_time - accum).clamp(0.0, span_montage);
            return (idx, (seg_start + local_m * rate).clamp(seg_start, seg_end));
        }
        accum += span_montage;
    }
    (0, montage_time.clamp(0.0, clip_dur))
}

fn compute_montage_duration(
    segments: &[PieActionSegmentDoc],
    clip_dur: f32,
    max_duration: Option<f32>,
) -> f32 {
    let base = if segments.is_empty() {
        clip_dur.max(0.01)
    } else {
        let mut sum = 0.0_f32;
        for seg in segments {
            let rate = seg.play_rate.max(0.01);
            let seg_start = seg.start_time.clamp(0.0, clip_dur);
            let seg_end = seg.end_time.clamp(seg_start, clip_dur);
            sum += (seg_end - seg_start) / rate;
        }
        sum.max(0.01)
    };
    if let Some(m) = max_duration {
        base.min(m.max(0.01))
    } else {
        base
    }
}

/// Map a source-clip point to its first occurrence in the montage. A single
/// step can cross multiple segments (including cuts) without losing markers.
fn hit_detection_points(
    clip: &DanimClip,
    segments: &[PieActionSegmentDoc],
    clip_dur: f32,
    prev: f32,
    curr: f32,
) -> Vec<u32> {
    if curr <= prev {
        return Vec::new();
    }
    let mut fired = Vec::new();
    for notify in &clip.doc.notifies {
        if notify.kind != "HitDetection" {
            continue;
        }
        let Some(index) = notify
            .payload
            .get("profileIndex")
            .and_then(|v| v.as_u64())
            .and_then(|i| u32::try_from(i).ok())
        else {
            continue;
        };
        let t = notify.time;
        let montage_time = if segments.is_empty() {
            (t >= 0.0 && t <= clip_dur).then_some(t)
        } else {
            let mut elapsed = 0.0;
            segments.iter().find_map(|seg| {
                let start = seg.start_time.clamp(0.0, clip_dur);
                let end = seg.end_time.clamp(start, clip_dur);
                let rate = seg.play_rate.max(0.01);
                let point = (end > start && t >= start && t <= end)
                    .then_some(elapsed + (t - start) / rate);
                elapsed += (end - start) / rate;
                point
            })
        };
        if let Some(t) = montage_time {
            if (t > prev || (prev == 0.0 && t == 0.0)) && t <= curr {
                fired.push((t, index));
            }
        }
    }
    fired.sort_by(|a, b| a.0.total_cmp(&b.0));
    fired.into_iter().map(|(_, index)| index).collect()
}

fn sample_action_windows(
    states: &[dojo_anim::danim::DanimNotifyState],
    clip_time: f32,
    weight: f32,
) -> PieActionWindows {
    let mut windows = PieActionWindows::default();
    for state in states {
        if !(state.duration > 0.0
            && clip_time >= state.start_time
            && clip_time < state.start_time + state.duration
            && weight >= state.min_weight)
        {
            continue;
        }
        match state.kind.as_str() {
            "AllowNextAttackStage" => windows.allow_next_attack_stage = true,
            "ForbidInterrupt" => windows.forbid_interrupt = true,
            "AllowMoveCancel" => windows.allow_move_cancel = true,
            "Defending" => windows.defending = true,
            "Unselectable" => windows.unselectable = true,
            "DisableInputs" => {
                if let Some(types) = state.payload.get("inputTypes").and_then(|v| v.as_array()) {
                    for ty in types {
                        match ty.as_str() {
                            Some("All") => {
                                windows.disable_move = true;
                                windows.disable_attack = true;
                                windows.disable_skills = true;
                            }
                            Some("Move") => windows.disable_move = true,
                            Some("Attack") => windows.disable_attack = true,
                            Some("Skills") => windows.disable_skills = true,
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }
    windows
}

struct HitboxWindowSample {
    id: String,
    bone: String,
    radius: f32,
    offset: [f32; 3],
}

/// Samples active `HitboxWindow` NotifyStates in source-clip time. The volume is attached to
/// a bone; world centers are resolved later from the final animated pose.
fn active_hitbox_windows(
    states: &[dojo_anim::danim::DanimNotifyState],
    clip_time: f32,
    weight: f32,
) -> Vec<HitboxWindowSample> {
    let mut out = Vec::new();
    for state in states {
        if state.kind != "HitboxWindow" {
            continue;
        }
        if !(state.duration > 0.0
            && clip_time >= state.start_time
            && clip_time < state.start_time + state.duration
            && weight >= state.min_weight)
        {
            continue;
        }
        let payload = &state.payload;
        let Some(bone) = payload
            .get("bone")
            .or_else(|| payload.get("socket"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            continue;
        };
        let radius = payload
            .get("radius")
            .and_then(|v| v.as_f64())
            .map(|v| v as f32)
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(0.22);
        let offset = payload
            .get("offset")
            .and_then(|v| v.as_array())
            .map(|arr| {
                [
                    arr.first().and_then(|v| v.as_f64()).unwrap_or(0.0) as f32,
                    arr.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32,
                    arr.get(2).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32,
                ]
            })
            .unwrap_or([0.0, 0.0, 0.0]);
        out.push(HitboxWindowSample {
            id: state.id.clone(),
            bone,
            radius,
            offset,
        });
    }
    out
}

fn can_chain_attack(windows: PieActionWindows) -> bool {
    windows.allow_next_attack_stage && !windows.disable_attack
}

fn can_move_cancel(windows: PieActionWindows, has_move_input: bool) -> bool {
    has_move_input
        && windows.allow_move_cancel
        && !windows.disable_move
        && !windows.forbid_interrupt
        && !windows.unselectable
}

/// Ephemeral per-PIE Motion Matching / State Machine & Skeletal Animation controller
/// (strictly inside `PieRuntimeState`).
pub struct PlayerMotionMatchingRuntime {
    pub player_root_entity: Entity,
    pub walk_speed: f32,
    pub run_speed: f32,
    pub sprint_speed: f32,
    pub desired_source_path: Option<String>,
    pub extract_root_motion: bool,
    pub enable_foot_ik: bool,
    pub enable_foot_lock: bool,

    /// Pristine glTF bind skeleton + bone entities captured once for this PIE instance.
    captured_skeleton: Option<(Arc<DojoSkeleton>, Vec<Option<Entity>>)>,
    leg_bones: Option<LegBoneIndices>,

    controller: Option<MotionMatchingController>,
    state_machine: Option<AnimStateMachineController>,
    state_machine_cfg: Option<ResolvedBlueprintStateMachine>,
    bound_commit_seq: u64,

    action_override: Option<PiePlayerActionState>,
    move_cancel_combo: Option<MoveCancelCombo>,
    custom_move: Option<PieCustomMoveState>,
    clear_horiz_vel_next_step: bool,
    last_action_status: Option<PiePlayerActionStatus>,
    overlay_unselectable_synced: bool,
    action_bindings: HashMap<String, Arc<CompiledBinding>>,
    action_notify_runner: AnimNotifyRunner,
    active_anim_vfx: HashMap<String, (u32, bool)>,
    pending_vfx_commands: Vec<AnimVfxCommand>,
    next_anim_vfx_id: u32,

    steerer: RootMotionSteerer,
    foot_lock: FootLockState,
    ground_ik: GroundFootIkState,
    bone_dynamics: Vec<BoneDynamicsState>,
    dynamics_colliders_scratch: Vec<BoneDynamicsCollider>,
    left_target: FootIkTarget,
    right_target: FootIkTarget,
    current_pose: Pose,
    foot_probes: [Option<FootProbe>; 2],
    feature_layouts: HashMap<String, FeatureLayout>,

    // Ephemeral locomotion state (1:1 port of PlayerSimulationRuntime.ts)
    pub is_crouching: bool,
    pub strafe_mode: bool,
    was_grounded: bool,
    air_time: f32,
    last_air_vertical_speed: f32,
    land_light_timer: f32,
    land_heavy_timer: f32,
    pivot_hold_timer: f32,
    smoothed_char_vel: GlamVec3,
    did_teleport: bool,

    // Throttled ~15Hz debug snapshot timer
    snapshot_emit_timer: f32,
}

impl PlayerMotionMatchingRuntime {
    pub fn new(
        player_root_entity: Entity,
        walk_speed: f32,
        run_speed: f32,
        sprint_speed: f32,
    ) -> Self {
        Self::with_pipeline(
            player_root_entity,
            walk_speed,
            run_speed,
            sprint_speed,
            None,
            true,
            true,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_pipeline(
        player_root_entity: Entity,
        walk_speed: f32,
        run_speed: f32,
        sprint_speed: f32,
        desired_source_path: Option<String>,
        extract_root_motion: bool,
        enable_foot_ik: bool,
        enable_foot_lock: bool,
    ) -> Self {
        Self {
            player_root_entity,
            walk_speed: walk_speed.max(0.5),
            run_speed: run_speed.max(1.5),
            sprint_speed: sprint_speed.max(run_speed.max(1.5)),
            desired_source_path,
            extract_root_motion,
            enable_foot_ik,
            enable_foot_lock,
            captured_skeleton: None,
            leg_bones: None,
            controller: None,
            state_machine: None,
            state_machine_cfg: None,
            bound_commit_seq: 0,
            action_override: None,
            move_cancel_combo: None,
            custom_move: None,
            clear_horiz_vel_next_step: false,
            last_action_status: None,
            overlay_unselectable_synced: false,
            action_bindings: HashMap::new(),
            action_notify_runner: AnimNotifyRunner::default(),
            active_anim_vfx: HashMap::new(),
            pending_vfx_commands: Vec::new(),
            next_anim_vfx_id: 0x8000_0000,
            steerer: RootMotionSteerer::new(),
            foot_lock: FootLockState::default(),
            ground_ik: GroundFootIkState::default(),
            bone_dynamics: Vec::new(),
            dynamics_colliders_scratch: Vec::new(),
            left_target: FootIkTarget::default(),
            right_target: FootIkTarget::default(),
            current_pose: Pose::new(1),
            foot_probes: [None; 2],
            feature_layouts: HashMap::new(),
            is_crouching: false,
            strafe_mode: false,
            was_grounded: true,
            air_time: 0.0,
            last_air_vertical_speed: 0.0,
            land_light_timer: 0.0,
            land_heavy_timer: 0.0,
            pivot_hold_timer: 0.0,
            smoothed_char_vel: GlamVec3::ZERO,
            did_teleport: true,
            snapshot_emit_timer: 1.0,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn play_action(
        &mut self,
        action_id: u32,
        clip_path: String,
        play_rate: f32,
        blend_in: f32,
        blend_out: f32,
        use_root_motion: bool,
        lock_movement: bool,
        target_yaw_rad: Option<f32>,
        turn_speed_deg: f32,
        segments: Vec<PieActionSegmentDoc>,
        max_duration: Option<f32>,
    ) {
        let norm_path = normalize_motion_rel(&clip_path);
        let bone_count = self
            .captured_skeleton
            .as_ref()
            .map(|(s, _)| s.bone_count())
            .unwrap_or_else(|| self.current_pose.bone_count().max(1));

        let init_valid_pose = |current: &Pose, skel_opt: Option<&(Arc<DojoSkeleton>, Vec<Option<Entity>>)>| {
            let mut p = Pose::new(bone_count);
            if current.bone_count() == bone_count {
                p.copy_from(current);
            } else if let Some((skel, _)) = skel_opt {
                p.reset_to_bind_pose(skel);
            }
            p
        };

        self.reset_action_notifies();
        let eff_blend_in = blend_in.max(0.0);
        let prev_action = self.action_override.take();
        let (init_weight, outgoing) = if let Some(prev) = prev_action {
            let out_pose = init_valid_pose(&self.current_pose, self.captured_skeleton.as_ref());
            let out_blend = if eff_blend_in > 0.001 && prev.blend_weight > 0.01 {
                Some(PiePlayerOutgoingBlend {
                    clip_path: prev.clip_path,
                    time: prev.time,
                    duration: prev.duration,
                    play_rate: prev.play_rate,
                    segments: prev.segments,
                    max_duration: prev.max_duration,
                    fade_elapsed: 0.0,
                    fade_duration: eff_blend_in,
                    pose: out_pose,
                })
            } else {
                None
            };
            (prev.blend_weight.max(0.0), out_blend)
        } else {
            (if eff_blend_in <= 0.001 { 1.0 } else { 0.0 }, None)
        };

        let base_pose = init_valid_pose(&self.current_pose, self.captured_skeleton.as_ref());
        let action_pose = init_valid_pose(&self.current_pose, self.captured_skeleton.as_ref());
        let slot_pose = init_valid_pose(&self.current_pose, self.captured_skeleton.as_ref());
        self.move_cancel_combo = None;
        self.custom_move = None;
        self.clear_horiz_vel_next_step = false;
        self.action_override = Some(PiePlayerActionState {
            action_id,
            clip_path: norm_path,
            time: 0.0,
            prev_time: 0.0,
            duration: 1.0,
            play_rate: play_rate.max(0.0),
            blend_in: eff_blend_in,
            blend_out: blend_out.max(0.0),
            blend_weight: init_weight,
            stopping: false,
            use_root_motion,
            lock_movement,
            target_yaw_rad,
            turn_speed_deg: turn_speed_deg.max(0.0),
            segments,
            max_duration,
            finished: false,
            move_cancelled: false,
            base_pose,
            action_pose,
            slot_pose,
            outgoing,
        });
        self.last_action_status = Some(PiePlayerActionStatus {
            action_id,
            time: 0.0,
            duration: 1.0,
            active: true,
            ..Default::default()
        });
    }

    pub fn start_custom_move(
        &mut self,
        distance: f32,
        duration: f32,
        yaw_rad: Option<f32>,
        use_ease_out_curve: bool,
    ) {
        if !duration.is_finite() || duration <= 0.0 || !distance.is_finite() {
            return;
        }
        if let Some(yaw) = yaw_rad.filter(|y| y.is_finite()) {
            if let Some(ref mut ov) = self.action_override {
                if !ov.move_cancelled {
                    ov.target_yaw_rad = Some(yaw);
                }
            }
        }
        if distance.abs() <= 1e-5 {
            self.custom_move = None;
            self.clear_horiz_vel_next_step = true;
            return;
        }
        self.clear_horiz_vel_next_step = false;
        self.custom_move = Some(PieCustomMoveState {
            distance,
            duration: duration.max(0.01),
            elapsed: 0.0,
            yaw_rad,
            use_ease_out_curve,
        });
    }

    fn reset_action_notifies(&mut self) {
        let mut ended = Vec::new();
        self.action_notify_runner.reset_states(&mut ended);
        for st in ended {
            if let Some((vfx_id, graceful)) = self.active_anim_vfx.remove(&st.notify_id) {
                self.pending_vfx_commands.push(AnimVfxCommand::Stop {
                    vfx_id,
                    graceful,
                });
            }
        }
        for (_, (vfx_id, graceful)) in self.active_anim_vfx.drain() {
            self.pending_vfx_commands.push(AnimVfxCommand::Stop {
                vfx_id,
                graceful,
            });
        }
    }

    fn process_action_notify_states(&mut self, clip: &DanimClip, prev_t: f32, curr_t: f32) {
        let mut events: Vec<FiredNotifyEvent> = Vec::new();
        let mut states: Vec<FiredNotifyStateEvent> = Vec::new();
        self.action_notify_runner
            .collect_fired_with_states(clip, prev_t, curr_t, &mut events, &mut states);

        let parse_vec3 = |payload: &serde_json::Value, key: &str, default: [f32; 3]| -> [f32; 3] {
            payload
                .get(key)
                .and_then(|v| v.as_array())
                .map(|arr| {
                    [
                        arr.first().and_then(|x| x.as_f64()).unwrap_or(default[0] as f64) as f32,
                        arr.get(1).and_then(|x| x.as_f64()).unwrap_or(default[1] as f64) as f32,
                        arr.get(2).and_then(|x| x.as_f64()).unwrap_or(default[2] as f64) as f32,
                    ]
                })
                .unwrap_or(default)
        };

        for ev in events {
            let is_vfx = ev.kind.eq_ignore_ascii_case("SpawnVFX")
                || ev.kind.eq_ignore_ascii_case("PlayVfx")
                || ev.kind.eq_ignore_ascii_case("VFX");
            if !is_vfx {
                continue;
            }
            let asset_path = ev
                .payload
                .get("vfx")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if asset_path.is_empty() {
                continue;
            }
            let bone_name = ev
                .payload
                .get("bone")
                .or_else(|| ev.payload.get("socket"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("root"));
            let offset = parse_vec3(&ev.payload, "offset", [0.0, 0.0, 0.0]);
            let rotation_deg = parse_vec3(&ev.payload, "rotationDeg", [0.0, 0.0, 0.0]);
            let scale = ev
                .payload
                .get("scale")
                .and_then(|v| v.as_f64())
                .unwrap_or(1.0) as f32;
            let attached = ev
                .payload
                .get("attached")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let vfx_id = self.next_anim_vfx_id;
            self.next_anim_vfx_id = self.next_anim_vfx_id.wrapping_add(1).max(0x8000_0000);
            self.pending_vfx_commands.push(AnimVfxCommand::Spawn {
                vfx_id,
                asset_path,
                bone_name,
                offset,
                rotation_deg,
                scale,
                looping: Some(false),
                attached,
            });
        }

        for st in states {
            let is_trail = st.kind.eq_ignore_ascii_case("TrailVFX")
                || st.kind.eq_ignore_ascii_case("TimedVfx");
            if !is_trail {
                continue;
            }
            if st.began {
                let asset_path = st
                    .payload
                    .get("vfx")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if asset_path.is_empty() {
                    continue;
                }
                let bone_name = st
                    .payload
                    .get("bone")
                    .or_else(|| st.payload.get("socket"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let offset = parse_vec3(&st.payload, "offset", [0.0, 0.0, 0.0]);
                let rotation_deg = parse_vec3(&st.payload, "rotationDeg", [0.0, 0.0, 0.0]);
                let scale = st
                    .payload
                    .get("scale")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(1.0) as f32;

                let destroy_at_end = st
                    .payload
                    .get("destroyAtEnd")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let vfx_id = self.next_anim_vfx_id;
                self.next_anim_vfx_id = self.next_anim_vfx_id.wrapping_add(1).max(0x8000_0000);
                if let Some((old_id, old_graceful)) =
                    self.active_anim_vfx.insert(st.notify_id.clone(), (vfx_id, !destroy_at_end))
                {
                    self.pending_vfx_commands.push(AnimVfxCommand::Stop {
                        vfx_id: old_id,
                        graceful: old_graceful,
                    });
                }
                self.pending_vfx_commands.push(AnimVfxCommand::Spawn {
                    vfx_id,
                    asset_path,
                    bone_name,
                    offset,
                    rotation_deg,
                    scale,
                    looping: Some(true),
                    attached: true,
                });
            } else if let Some((vfx_id, graceful)) = self.active_anim_vfx.remove(&st.notify_id) {
                self.pending_vfx_commands.push(AnimVfxCommand::Stop {
                    vfx_id,
                    graceful,
                });
            }
        }
    }

    pub fn stop_action(&mut self, action_id: Option<u32>, blend_out: f32) {
        if self
            .move_cancel_combo
            .as_ref()
            .is_some_and(|combo| action_id.is_none_or(|id| id == combo.action_id))
        {
            self.move_cancel_combo = None;
            if let Some(status) = &mut self.last_action_status {
                status.move_cancel_combo_open = false;
            }
        }
        let Some(ref mut ov) = self.action_override else {
            return;
        };
        if let Some(id) = action_id {
            if ov.action_id != id {
                return;
            }
        }
        ov.stopping = true;
        ov.finished = true;
        ov.blend_out = blend_out.max(0.0);
        self.last_action_status = Some(PiePlayerActionStatus {
            action_id: ov.action_id,
            time: ov.time,
            duration: ov.duration,
            finished: true,
            move_cancelled: ov.move_cancelled,
            ..Default::default()
        });
        if ov.blend_out <= 0.001 {
            self.action_override = None;
            self.reset_action_notifies();
        }
    }

    pub fn set_action_root_motion(&mut self, action_id: u32, use_root_motion: bool) {
        if let Some(ref mut ov) = self.action_override {
            if ov.action_id == action_id {
                ov.use_root_motion = use_root_motion;
            }
        }
    }

    pub fn set_action_rate(&mut self, action_id: u32, play_rate: f32) {
        if let Some(combo) = &mut self.move_cancel_combo {
            if combo.action_id == action_id {
                combo.play_rate = play_rate.max(0.0);
            }
        }
        if let Some(ref mut ov) = self.action_override {
            if ov.action_id == action_id {
                ov.play_rate = play_rate.max(0.0);
            }
        }
    }

    pub fn take_action_status(&mut self) -> Option<PiePlayerActionStatus> {
        let status = self.last_action_status.as_mut()?;
        let points = std::mem::take(&mut status.hit_detections);
        Some(PiePlayerActionStatus {
            hit_detections: points,
            ..status.clone()
        })
    }

    pub fn is_unselectable(&self) -> bool {
        self.last_action_status
            .as_ref()
            .is_some_and(|s| s.active && s.windows.unselectable)
    }

    /// Returns `Some(active)` only when the player's `Unselectable` window state changes,
    /// avoiding redundant ECS component mutations on steady frames.
    pub fn take_unselectable_overlay_change(&mut self) -> Option<bool> {
        let active = self.is_unselectable();
        if active != self.overlay_unselectable_synced {
            self.overlay_unselectable_synced = active;
            Some(active)
        } else {
            None
        }
    }

    fn resolve_hitbox_windows(
        &self,
        samples: &[HitboxWindowSample],
        char_pos: Vec3,
        char_quat: Quat,
    ) -> Vec<PieHitboxWindowStatus> {
        if samples.is_empty() {
            return Vec::new();
        }
        let Some((skel, _)) = self.captured_skeleton.as_ref() else {
            return Vec::new();
        };
        let char_mat = GlamMat4::from_rotation_translation(
            GlamQuat::from_xyzw(char_quat.x, char_quat.y, char_quat.z, char_quat.w),
            GlamVec3::new(char_pos.x, char_pos.y, char_pos.z),
        );
        let mut out = Vec::with_capacity(samples.len());
        for sample in samples {
            let Some(bi) = skel.find_bone_index(&sample.bone) else {
                continue;
            };
            let Some(mat) = self.current_pose.component_matrices.get(bi) else {
                continue;
            };
            let center = (char_mat * *mat).transform_point3(GlamVec3::from_array(sample.offset));
            out.push(PieHitboxWindowStatus {
                id: sample.id.clone(),
                bone: sample.bone.clone(),
                radius: sample.radius,
                center: ScriptVec3Doc {
                    x: center.x,
                    y: center.y,
                    z: center.z,
                },
            });
        }
        out
    }

    pub fn bone_world_position(
        &self,
        bone_name: &str,
        char_pos: Vec3,
        char_quat: Quat,
    ) -> Option<Vec3> {
        let (skel, _) = self.captured_skeleton.as_ref()?;
        let bi = skel.find_bone_index(bone_name)?;
        if bi >= self.current_pose.component_matrices.len() {
            return None;
        }
        let local_pos = self.current_pose.component_position(bi);
        let wp = GlamQuat::from_xyzw(char_quat.x, char_quat.y, char_quat.z, char_quat.w)
            * local_pos
            + GlamVec3::new(char_pos.x, char_pos.y, char_pos.z);
        Some(Vec3::new(wp.x, wp.y, wp.z))
    }

    pub fn publish_to_bone_cache(
        &self,
        entity_id: &str,
        cc: &CharacterController,
        cache: &mut crate::entity_anim::PieBonePoseCache,
    ) {
        if let Some((ref skel, _)) = self.captured_skeleton {
            cache.upsert_pose(
                entity_id,
                skel,
                GlamMat4::IDENTITY,
                cc.position,
                cc.quaternion,
                GlamVec3::ONE,
                &self.current_pose,
            );
        }
    }

    fn ensure_bound(
        &mut self,
        cc: &CharacterController,
        asset_bank: &MotionAssetBank,
        mm_cache: &MotionMatchingCacheRes,
        children_q: &Query<&Children>,
        names_q: &Query<&Name>,
        bone_transforms: &Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
    ) {
        if self.captured_skeleton.is_none() {
            if let Some((skel, ents)) = capture_gltf_skeleton_from_entity(
                self.player_root_entity,
                children_q,
                names_q,
                bone_transforms,
            ) {
                self.current_pose = Pose::new(skel.bone_count());
                self.current_pose.reset_to_bind_pose(&skel);
                self.current_pose.compute_component_space(&skel);
                self.leg_bones = find_leg_bone_indices(&skel);
                self.captured_skeleton = Some((skel, ents));
            }
        }

        let Some((ref skel, _)) = self.captured_skeleton else {
            return;
        };

        let is_bound = self.controller.is_some() || self.state_machine.is_some();
        let needs_bind = !is_bound
            || (asset_bank.bundle_commit_seq != 0
                && self.bound_commit_seq != asset_bank.bundle_commit_seq);
        if !needs_bind {
            return;
        }

        let source_path = self
            .desired_source_path
            .as_deref()
            .or(asset_bank.active_motion_source.as_deref());
        let Some(source_path) = source_path else {
            return;
        };

        if source_path.ends_with(".dabp.json") {
            // The blueprint can arrive several frames before its clips. A controller clones
            // its clip bindings at construction, so bind only to a committed source.
            if !asset_bank.has_loaded_source(source_path) {
                return;
            }
            let Some(bp_doc) = asset_bank.blueprints.get(source_path) else {
                return;
            };
            let Some(resolved_sm) = extract_blueprint_state_machine(bp_doc) else {
                return;
            };
            // Never replace a healthy live state machine with one missing required state clips.
            if self.state_machine.is_some() {
                let all_clips_present = resolved_sm.state_machine.states.iter().all(|st| {
                    if st.is_conduit {
                        return true;
                    }
                    let norm = normalize_motion_rel(&st.clip_path);
                    norm.is_empty() || asset_bank.clips.contains_key(&norm)
                });
                if !all_clips_present {
                    warn!(
                        "Dojo PIE PlayerMotionMatchingRuntime: skipped rebind of '{}' because one or more state clips are not loaded",
                        source_path
                    );
                    self.bound_commit_seq = asset_bank.bundle_commit_seq;
                    return;
                }
            }
            let Some(sm_ctrl) = AnimStateMachineController::new(
                skel.clone(),
                &resolved_sm.state_machine,
                &asset_bank.clips,
                resolved_sm.prefer_inertialization,
            ) else {
                return;
            };
            self.steerer.sync_world_velocity(cc.velocity);
            self.foot_lock = FootLockState::with_params(resolved_sm.foot_lock_params.clone());
            self.ground_ik = GroundFootIkState::with_params(resolved_sm.ground_ik_params.clone());
            self.bone_dynamics = resolved_sm
                .bone_dynamics
                .iter()
                .cloned()
                .map(|p| BoneDynamicsState::new(&skel, p))
                .collect();
            self.did_teleport = true;
            self.controller = None;
            if self.current_pose.bone_count() != skel.bone_count() {
                self.current_pose = Pose::new(skel.bone_count());
                self.current_pose.reset_to_bind_pose(&skel);
            }
            self.state_machine = Some(sm_ctrl);
            let state_count = resolved_sm.state_machine.states.len();
            let tr_count = resolved_sm.state_machine.transitions.len();
            self.state_machine_cfg = Some(resolved_sm);
            self.feature_layouts.clear();
            self.bound_commit_seq = asset_bank.bundle_commit_seq;
            self.snapshot_emit_timer = 1.0;

            info!(
                "Dojo PIE PlayerMotionMatchingRuntime: bound State Machine '{}' ({} states, {} transitions)",
                source_path, state_count, tr_count,
            );
            return;
        }

        let Some(bundle) = mm_cache.0.get(source_path, &skel.signature) else {
            return;
        };

        let mut ctrl = MotionMatchingController::new(skel.clone());
        ctrl.set_bundle(&bundle);
        ctrl.reset_state(Some(cc.position), Some(cc.quaternion));
        self.steerer.sync_world_velocity(cc.velocity);
        self.did_teleport = true;
        self.bone_dynamics.clear();
        self.state_machine = None;
        self.state_machine_cfg = None;
        self.controller = Some(ctrl);
        self.feature_layouts.clear();
        self.bound_commit_seq = asset_bank.bundle_commit_seq;
        self.snapshot_emit_timer = 1.0;

        info!(
            "Dojo PIE PlayerMotionMatchingRuntime: bound to '{}' ({} DBs, {} poses)",
            source_path,
            bundle.indices_by_path.len(),
            bundle
                .indices_by_path
                .values()
                .map(|i| i.pose_count)
                .sum::<usize>(),
        );
    }

    fn write_bone_transforms(
        &self,
        bone_transforms: &mut Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
    ) -> bool {
        let Some((_, bone_entities)) = &self.captured_skeleton else {
            return false;
        };
        let mut wrote_pose = false;
        for (bi, ent_opt) in bone_entities.iter().enumerate() {
            let Some(ent) = *ent_opt else {
                continue;
            };
            if let Ok(mut tr) = bone_transforms.get_mut(ent) {
                let p = self.current_pose.local_pos[bi];
                let q = self.current_pose.local_rot[bi];
                let s = self.current_pose.local_scale[bi];
                let next_pos = Vec3::new(p.x, p.y, p.z);
                let next_rot = Quat::from_xyzw(q.x, q.y, q.z, q.w).normalize();
                let next_scale = Vec3::new(s.x, s.y, s.z);
                if tr.translation.distance_squared(next_pos) > 1e-10
                    || tr.rotation.dot(next_rot).abs() < 1.0 - 1e-6
                    || tr.scale.distance_squared(next_scale) > 1e-10
                {
                    tr.translation = next_pos;
                    tr.rotation = next_rot;
                    tr.scale = next_scale;
                }
                wrote_pose = true;
            }
        }
        wrote_pose
    }

    pub(crate) fn draw_debug(
        &mut self,
        draw: &mut DebugDrawBuffer,
        flags: &RuntimeDebugFlags,
        cc: &CharacterController,
    ) {
        if flags.show_ik_rays {
            for probe in self.foot_probes.iter().flatten() {
                probe.draw(draw);
            }
        }
        if flags.show_foot_lock_debug && self.leg_bones.is_some() {
            draw_foot_lock(draw, &self.left_target);
            draw_foot_lock(draw, &self.right_target);
        }
        let Some(ctrl) = &self.controller else {
            return;
        };
        if flags.show_mm_trajectory {
            draw_trajectory(draw, &ctrl.trajectory_predictor.trajectory);
        }
        if flags.show_mm_trajectory || flags.show_mm_pose_features {
            if let Some((index, pose_idx)) = ctrl.matched_pose() {
                if !self.feature_layouts.contains_key(&index.schema_path) {
                    self.feature_layouts
                        .insert(index.schema_path.clone(), FeatureLayout::new(&index.schema));
                }
                self.feature_layouts[&index.schema_path].draw(
                    draw,
                    &index.schema,
                    index.pose_vector_slice(pose_idx),
                    (cc.position, cc.quaternion),
                    flags.show_mm_trajectory,
                    flags.show_mm_pose_features,
                );
            }
        }
    }

    /// Executes the full two-phase PIE loop (1:1 port of `PlayerSimulationRuntime.ts`):
    /// - Airborne / takeoff frames: Physics-First (`RootMotionSteerer` -> `CharacterController` -> `physics.step`)
    /// - Grounded frames: Pre-Physics `MotionMatchingController` (35-DB Chooser, 13 context fields)
    ///   -> `RootMotionSteerer` -> `CharacterController::update(..., Some(world_motion_override))`
    ///   -> `physics.step`
    /// - Post-Physics: `FootLockState` + `GroundFootIkState` (Rapier floor raycasts) + `apply_leg_ik_pass` (Soft-IK)
    ///   -> write animated bone `Transform`s onto all 93 Bevy glTF bone entities!
    #[allow(clippy::too_many_arguments)]
    pub fn step_pie_character(
        &mut self,
        dt: f32,
        input: PlayerControlInput,
        cc: &mut CharacterController,
        physics: &mut PhysicsWorld,
        trigger_events: &mut Vec<TriggerOverlapEvent>,
        asset_bank: &MotionAssetBank,
        mm_cache: &MotionMatchingCacheRes,
        children_q: &Query<&Children>,
        names_q: &Query<&Name>,
        bone_transforms: &mut Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
        body_physics: Option<&dojo_cloth::PhysicsAsset>,
        winds: &[BoneDynamicsWind],
    ) -> PlayerAnimStepResult {
        self.ensure_bound(
            cc,
            asset_bank,
            mm_cache,
            children_q,
            names_q,
            bone_transforms,
        );

        if input.crouch_toggled {
            self.is_crouching = !self.is_crouching;
        }
        // Strafe target-lock requires 8-way strafe locomotion clips (Motion Matching).
        // State Machine AnimBlueprints (e.g. ABP_SchoolGirl_EmptyHand) use orient_to_movement
        // with forward-only run clips, so accidental Tab/T presses must not lock facing.
        if input.strafe_toggled && self.state_machine.is_none() {
            self.strafe_mode = !self.strafe_mode;
        }
        if self.state_machine.is_some() {
            self.strafe_mode = false;
        }
        if input.jump_pressed && self.is_crouching {
            self.is_crouching = false;
        }

        let move_len = input.move_dir.x.hypot(input.move_dir.z);
        let has_move_input = move_len > 0.05;
        let move_dir_norm = if has_move_input {
            GlamVec3::new(
                input.move_dir.x / move_len,
                0.0,
                input.move_dir.z / move_len,
            )
        } else {
            GlamVec3::ZERO
        };

        let camera_forward_yaw = (-input.cam_yaw.sin()).atan2(-input.cam_yaw.cos());
        let desired_facing_yaw = if self.strafe_mode {
            Some(camera_forward_yaw)
        } else {
            None
        };

        let move_forward_dot = if has_move_input {
            move_dir_norm.x * -input.cam_yaw.sin() + move_dir_norm.z * -input.cam_yaw.cos()
        } else {
            1.0
        };
        let sprint_allowed = !self.strafe_mode || move_forward_dot >= 0.5;
        let is_sprinting = input.sprint_held && sprint_allowed;
        let is_walking = input.walk_held && !is_sprinting;

        if is_sprinting && self.is_crouching && has_move_input {
            self.is_crouching = false;
        }
        let effective_crouching = self.is_crouching && !(is_sprinting && has_move_input);

        let active_gait = if is_sprinting {
            MotionGait::Sprint
        } else if is_walking {
            MotionGait::Walk
        } else {
            MotionGait::Run
        };
        let target_max_speed = if effective_crouching {
            if active_gait == MotionGait::Walk {
                1.5_f32.min(self.walk_speed)
            } else {
                2.1_f32.min(self.run_speed)
            }
        } else {
            match active_gait {
                MotionGait::Walk => self.walk_speed,
                MotionGait::Run => self.run_speed,
                MotionGait::Sprint => self.sprint_speed,
            }
        };

        // State Machine AnimBlueprint driver path (two-phase: Pre-Physics SM -> Steerer/CC/Rapier -> Post-Physics FootLock + GroundIK + LegIK)
        if self.state_machine.is_some() {
            let mut action_active_rm: Option<RootMotionDelta> = None;
            let mut action_lock_move = false;
            let mut action_override_weight = 0.0_f32;
            let mut clear_action = false;
            let mut cancelled_this_step = false;
            let mut notify_sample: Option<(String, f32, f32)> = None;
            let mut action_hitbox_samples: Vec<HitboxWindowSample> = Vec::new();
            if self
                .move_cancel_combo
                .as_mut()
                .is_some_and(|combo| !combo.advance(dt))
            {
                self.move_cancel_combo = None;
            }

            let mut skip_action_pose_blend = false;
            if let Some(ref mut ov) = self.action_override {
                if let Some((ref skel, _)) = self.captured_skeleton {
                    if let Some(clip) = asset_bank.clips.get(&ov.clip_path) {
                        let clip_dur = clip.duration().max(0.01);
                        ov.duration =
                            compute_montage_duration(&ov.segments, clip_dur, ov.max_duration);
                        let binding = self
                            .action_bindings
                            .entry(ov.clip_path.clone())
                            .or_insert_with(|| Arc::new(skel.compile_binding(clip)))
                            .clone();

                        let was_finished = ov.finished;
                        ov.prev_time = ov.time;
                        if !ov.move_cancelled {
                            ov.time = (ov.time + dt * ov.play_rate).min(ov.duration);
                        }

                        if ov.time >= ov.duration - 1e-4 {
                            ov.finished = true;
                            ov.stopping = true;
                        }

                        if !ov.stopping
                            && ov.blend_out > 0.001
                            && ov.time >= (ov.duration - ov.blend_out).max(0.0)
                        {
                            ov.stopping = true;
                        }

                        if ov.stopping {
                            if ov.blend_out <= 0.001 {
                                ov.blend_weight = 0.0;
                            } else {
                                ov.blend_weight = (ov.blend_weight - dt / ov.blend_out).max(0.0);
                            }
                            if ov.blend_weight <= 0.001 {
                                ov.finished = true;
                                clear_action = true;
                            }
                        } else if ov.blend_in <= 0.001 {
                            ov.blend_weight = 1.0;
                        } else {
                            ov.blend_weight = (ov.blend_weight + dt / ov.blend_in).min(1.0);
                        }

                        let (seg_prev, clip_prev) =
                            map_montage_time_to_clip(&ov.segments, ov.prev_time, clip_dur);
                        let (seg_curr, clip_curr) =
                            map_montage_time_to_clip(&ov.segments, ov.time, clip_dur);
                        let safe_prev = if seg_prev == seg_curr {
                            clip_prev
                        } else {
                            ov.segments
                                .get(seg_curr)
                                .map(|s| s.start_time.clamp(0.0, clip_dur))
                                .unwrap_or(clip_curr)
                        };

                        let smooth_slot_weight = hermite_cubic_blend(ov.blend_weight);
                        let mut windows = PieActionWindows::default();
                        if !ov.finished {
                            windows = sample_action_windows(
                                &clip.doc.notify_states,
                                clip_curr,
                                smooth_slot_weight,
                            );
                            if can_move_cancel(windows, has_move_input) {
                                if can_chain_attack(windows) {
                                    self.move_cancel_combo = Some(MoveCancelCombo {
                                        action_id: ov.action_id,
                                        clip: Arc::clone(clip),
                                        segments: ov.segments.clone(),
                                        time: ov.time,
                                        duration: ov.duration,
                                        play_rate: ov.play_rate,
                                        cancel_weight: smooth_slot_weight,
                                    });
                                }
                                ov.move_cancelled = true;
                                ov.finished = true;
                                ov.stopping = true;
                                cancelled_this_step = true;
                                windows = PieActionWindows::default();
                            }
                        }

                        // During a move cancel, locomotion owns facing and displacement even while the pose fades.
                        if let Some(target_yaw) = ov.target_yaw_rad.filter(|_| !ov.move_cancelled) {
                            if target_yaw.is_finite() {
                                let fwd = cc.quaternion * GlamVec3::Z;
                                let cur_yaw = fwd.x.atan2(fwd.z);
                                let mut diff = target_yaw - cur_yaw;
                                while diff > std::f32::consts::PI {
                                    diff -= std::f32::consts::TAU;
                                }
                                while diff < -std::f32::consts::PI {
                                    diff += std::f32::consts::TAU;
                                }
                                let max_step = if ov.turn_speed_deg >= 50000.0 {
                                    std::f32::consts::TAU
                                } else {
                                    ov.turn_speed_deg.to_radians() * dt
                                };
                                let next_yaw = cur_yaw + diff.clamp(-max_step, max_step);
                                cc.quaternion = GlamQuat::from_axis_angle(GlamVec3::Y, next_yaw);
                            }
                        }

                        if ov.action_pose.bone_count() != skel.bone_count() {
                            ov.action_pose = Pose::new(skel.bone_count());
                        }
                        if ov.base_pose.bone_count() != skel.bone_count() {
                            ov.base_pose = Pose::new(skel.bone_count());
                        }
                        if ov.slot_pose.bone_count() != skel.bone_count() {
                            ov.slot_pose = Pose::new(skel.bone_count());
                        }

                        if !ov.move_cancelled {
                            notify_sample = Some((ov.clip_path.clone(), safe_prev, clip_curr));
                        }

                        if ov.use_root_motion {
                            ov.action_pose.sample_clip_with_root_motion_loop(
                                clip, &binding, skel, safe_prev, clip_curr, true, false,
                            );
                        } else {
                            // The controller owns displacement even when it doesn't consume
                            // animation root motion. Keep the montage in place, like the outgoing pose.
                            ov.action_pose.sample_clip(clip, &binding, skel, clip_curr, true);
                        }

                        // If interrupting a previous Montage in the FullBody slot, advance & Hermite-crossfade from outgoing Montage
                        let mut clear_outgoing = false;
                        if let Some(ref mut out) = ov.outgoing {
                            out.fade_elapsed += dt;
                            let out_alpha = hermite_cubic_blend(
                                out.fade_elapsed / out.fade_duration.max(0.001),
                            );
                            if out_alpha >= 1.0 - 1e-4 {
                                ov.slot_pose.copy_from(&ov.action_pose);
                                clear_outgoing = true;
                            } else {
                                if let Some(out_clip) = asset_bank.clips.get(&out.clip_path) {
                                    let out_dur = out_clip.duration().max(0.01);
                                    out.duration = compute_montage_duration(
                                        &out.segments,
                                        out_dur,
                                        out.max_duration,
                                    );
                                    out.time = (out.time + dt * out.play_rate).min(out.duration);
                                    let out_binding = self
                                        .action_bindings
                                        .entry(out.clip_path.clone())
                                        .or_insert_with(|| Arc::new(skel.compile_binding(out_clip)))
                                        .clone();
                                    let (_, out_clip_t) = map_montage_time_to_clip(
                                        &out.segments,
                                        out.time,
                                        out_dur,
                                    );
                                    if out.pose.bone_count() != skel.bone_count() {
                                        out.pose = Pose::new(skel.bone_count());
                                        out.pose.reset_to_bind_pose(skel);
                                    }
                                    out.pose.sample_clip(
                                        out_clip,
                                        &out_binding,
                                        skel,
                                        out_clip_t,
                                        true,
                                    );
                                    ov.slot_pose.blend_into(&out.pose, &ov.action_pose, out_alpha);
                                } else if out.pose.bone_count() == skel.bone_count() {
                                    ov.slot_pose.blend_into(&out.pose, &ov.action_pose, out_alpha);
                                } else {
                                    ov.slot_pose.copy_from(&ov.action_pose);
                                    clear_outgoing = true;
                                }
                            }
                        } else {
                            ov.slot_pose.copy_from(&ov.action_pose);
                        }
                        if clear_outgoing {
                            ov.outgoing = None;
                        }

                        action_override_weight = smooth_slot_weight;
                        action_lock_move = !clear_action
                            && !ov.move_cancelled
                            && (ov.lock_movement || windows.disable_move);
                        action_hitbox_samples = if was_finished || ov.move_cancelled || ov.finished {
                            Vec::new()
                        } else {
                            active_hitbox_windows(
                                &clip.doc.notify_states,
                                clip_curr,
                                smooth_slot_weight,
                            )
                        };
                        if ov.use_root_motion && !ov.finished && smooth_slot_weight > 0.05 {
                            action_active_rm = Some(RootMotionDelta {
                                delta_pos: ov.action_pose.root_motion_delta.delta_pos
                                    * smooth_slot_weight,
                                delta_rot: ov.action_pose.root_motion_delta.delta_rot,
                            });
                        }

                        self.last_action_status = Some(PiePlayerActionStatus {
                            action_id: ov.action_id,
                            time: ov.time,
                            duration: ov.duration,
                            active: !ov.finished,
                            finished: ov.finished,
                            windows,
                            hit_detections: if was_finished || ov.move_cancelled {
                                Vec::new()
                            } else {
                                hit_detection_points(
                                    clip, &ov.segments, clip_dur, ov.prev_time, ov.time,
                                )
                            },
                            hitbox_windows: Vec::new(),
                            move_cancelled: ov.move_cancelled,
                            move_cancel_combo_open: false,
                        });
                    } else {
                        // Never hang action_override or blend an unsampled zero-initialized Pose
                        // when a montage clip is missing or was evicted.
                        warn!(
                            "Dojo PIE PlayerMotionMatchingRuntime: action clip '{}' is missing from MotionAssetBank; aborting action {}",
                            ov.clip_path, ov.action_id
                        );
                        ov.finished = true;
                        ov.stopping = true;
                        ov.blend_weight = 0.0;
                        clear_action = true;
                        skip_action_pose_blend = true;
                        self.last_action_status = Some(PiePlayerActionStatus {
                            action_id: ov.action_id,
                            time: ov.time,
                            duration: ov.duration,
                            active: false,
                            finished: true,
                            move_cancelled: ov.move_cancelled,
                            ..Default::default()
                        });
                    }
                }
            }
            if let Some(status) = &mut self.last_action_status {
                status.move_cancel_combo_open = self.move_cancel_combo.is_some();
            }

            let speed_2d = cc.velocity.x.hypot(cc.velocity.z);
            let sm_ctx = AnimStateEvalContext {
                is_moving: has_move_input && !action_lock_move,
                is_grounded: cc.is_grounded,
                is_sprinting: is_sprinting && !action_lock_move,
                is_crouching: effective_crouching,
                speed_2d,
                speed_y: cc.vertical_speed(),
            };

            let (step_info, drive_mode, active_curves) = {
                let sm = self.state_machine.as_mut().unwrap();
                // Always lock visual root bone to bind pose when clips carry baked root motion:
                // in steered RM mode we consume the extracted delta; in kinematic CMC mode the
                // procedural CharacterController owns world displacement while animation plays in-place.
                let strip_root_motion = self.extract_root_motion
                    || sm.drive_mode == MotionMatchingDriveMode::KinematicCmc;
                let info = if let Some(ref mut ov) = self.action_override.as_mut().filter(|_| !skip_action_pose_blend) {
                    let i = sm.update(dt, &sm_ctx, strip_root_motion, &mut ov.base_pose);
                    if self.current_pose.bone_count() != ov.base_pose.bone_count() {
                        self.current_pose = Pose::new(ov.base_pose.bone_count());
                    }
                    let slot_alpha = hermite_cubic_blend(ov.blend_weight);
                    self.current_pose
                        .blend_into(&ov.base_pose, &ov.slot_pose, slot_alpha);
                    if ov.move_cancelled {
                        // Only the visible pose fades; steered locomotion consumes its full root delta.
                        self.current_pose.root_motion_delta = ov.base_pose.root_motion_delta;
                    }
                    i
                } else {
                    sm.update(dt, &sm_ctx, strip_root_motion, &mut self.current_pose)
                };
                let t = info.active_clip_time;
                let flp = &self.foot_lock.params;
                let gip = &self.ground_ik.params;
                let eval_curve = |clip: &DanimClip, name: &str| {
                    let trimmed = name.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        clip.evaluate_curve_opt(trimmed, t)
                    }
                };
                let curves = if let Some(clip) = sm.active_clip() {
                    (
                        eval_curve(clip, &flp.left_contact_curve),
                        eval_curve(clip, &flp.right_contact_curve),
                        eval_curve(clip, &flp.left_disable_curve),
                        eval_curve(clip, &flp.right_disable_curve),
                        eval_curve(clip, &gip.disable_pelvis_curve),
                    )
                } else {
                    (None, None, None, None, None)
                };
                (info, sm.drive_mode, curves)
            };

            if let Some((clip_path, prev_t, curr_t)) = notify_sample {
                if let Some(clip) = asset_bank.clips.get(&clip_path) {
                    self.process_action_notify_states(clip, prev_t, curr_t);
                }
            }
            if cancelled_this_step {
                self.custom_move = None;
                self.clear_horiz_vel_next_step = false;
            }
            if clear_action {
                self.action_override = None;
            }
            if cancelled_this_step || clear_action {
                self.reset_action_notifies();
            }

            if self.clear_horiz_vel_next_step {
                self.clear_horiz_vel_next_step = false;
                cc.clear_horizontal_velocity();
                self.steerer.sync_world_velocity(cc.velocity);
            }

            // Physics & CharacterController step
            let mut custom_move_override: Option<CharacterControllerWorldMotionOverride> = None;
            let mut custom_move_finished = false;
            if let Some(ref mut cm) = self.custom_move {
                let dur = cm.duration.max(0.01);
                let prev_a = if cm.use_ease_out_curve {
                    eval_dash_attack_distance_curve(cm.elapsed / dur)
                } else {
                    (cm.elapsed / dur).clamp(0.0, 1.0)
                };
                let next_elapsed = (cm.elapsed + dt).min(dur);
                let next_a = if cm.use_ease_out_curve {
                    eval_dash_attack_distance_curve(next_elapsed / dur)
                } else {
                    (next_elapsed / dur).clamp(0.0, 1.0)
                };
                cm.elapsed = next_elapsed;
                let step_dist = cm.distance * (next_a - prev_a);
                let move_dir = if let Some(yaw) = cm.yaw_rad {
                    GlamVec3::new(yaw.sin(), 0.0, yaw.cos())
                } else {
                    let f = cc.quaternion * GlamVec3::Z;
                    GlamVec3::new(f.x, 0.0, f.z).normalize_or_zero()
                };
                let vel = move_dir * (step_dist / dt.max(1e-5));
                let facing_quat = if let Some(yaw) = cm.yaw_rad {
                    GlamQuat::from_axis_angle(GlamVec3::Y, yaw)
                } else {
                    cc.quaternion
                };
                custom_move_override = Some(CharacterControllerWorldMotionOverride {
                    velocity_xz: vel,
                    facing_quat,
                });
                if cm.elapsed >= dur - 1e-5 {
                    self.custom_move = None;
                    custom_move_finished = true;
                }
            }

            let use_steered_rm =
                self.extract_root_motion && drive_mode != MotionMatchingDriveMode::KinematicCmc;
            if custom_move_override.is_some() {
                cc.update(
                    physics,
                    dt,
                    GlamVec3::ZERO,
                    false,
                    false,
                    false,
                    RootMotionDelta::default(),
                    true,
                    Some(0.0),
                    None,
                    custom_move_override,
                    None,
                );
                if custom_move_finished {
                    // Custom moves (e.g. linear SnapToTarget or Dash) own exact end displacement;
                    // clear residual kinematic velocity so braking does not coast past the stop distance.
                    cc.clear_horizontal_velocity();
                }
                self.steerer.sync_world_velocity(cc.velocity);
            } else if let Some(rm) = action_active_rm {
                cc.update(
                    physics,
                    dt,
                    GlamVec3::ZERO,
                    false,
                    false,
                    true,
                    rm,
                    true,
                    Some(0.0),
                    None,
                    None,
                    None,
                );
                self.steerer.sync_world_velocity(cc.velocity);
            } else if action_lock_move {
                cc.update(
                    physics,
                    dt,
                    GlamVec3::ZERO,
                    false,
                    false,
                    false,
                    RootMotionDelta::default(),
                    true,
                    Some(0.0),
                    None,
                    None,
                    None,
                );
                self.steerer.sync_world_velocity(cc.velocity);
            } else if use_steered_rm {
                let steer_out = self.steerer.step(&RootMotionSteerInput {
                    dt,
                    raw_delta_pos: self.current_pose.root_motion_delta.delta_pos,
                    raw_delta_rot: self.current_pose.root_motion_delta.delta_rot,
                    char_quat: cc.quaternion,
                    move_input_dir: move_dir_norm,
                    is_grounded: cc.is_grounded,
                    is_pivoting: false,
                    did_jump: step_info.did_transition,
                    jump_blend_time: step_info.last_transition_blend_time,
                    target_max_speed,
                    desired_facing_yaw,
                });
                cc.update(
                    physics,
                    dt,
                    move_dir_norm,
                    is_sprinting,
                    input.jump_pressed,
                    true,
                    RootMotionDelta {
                        delta_pos: self.current_pose.root_motion_delta.delta_pos,
                        delta_rot: self.current_pose.root_motion_delta.delta_rot,
                    },
                    false,
                    Some(target_max_speed),
                    None,
                    Some(CharacterControllerWorldMotionOverride {
                        velocity_xz: steer_out.world_vel,
                        facing_quat: steer_out.facing_quat,
                    }),
                    desired_facing_yaw,
                );
                self.steerer.sync_world_velocity(cc.velocity);
            } else {
                cc.update(
                    physics,
                    dt,
                    move_dir_norm,
                    is_sprinting,
                    input.jump_pressed,
                    false,
                    RootMotionDelta::default(),
                    false,
                    Some(target_max_speed),
                    None,
                    None,
                    desired_facing_yaw,
                );
            }
            trigger_events.clear();
            { let _s = bevy::log::tracing::info_span!("pie_rapier_step").entered(); physics.step(dt, Some(trigger_events)); }

            // Phase 2 (Post-Physics): FootLock -> GroundFootIK -> Soft-IK Leg Solver -> Write bone Transforms
            let bp_fl = self
                .state_machine_cfg
                .as_ref()
                .map(|c| c.foot_lock_enabled)
                .unwrap_or(true);
            let bp_gik = self
                .state_machine_cfg
                .as_ref()
                .map(|c| c.ground_ik_enabled)
                .unwrap_or(true);
            let bp_lik = self
                .state_machine_cfg
                .as_ref()
                .map(|c| c.leg_ik_enabled)
                .unwrap_or(true);
            let action_suppresses_foot_ik = action_override_weight > 0.1;
            let allow_foot_lock = self.enable_foot_lock && bp_fl && !action_suppresses_foot_ik;
            let allow_foot_ik = self.enable_foot_ik && bp_gik && !action_suppresses_foot_ik;

            if let (Some((skel, _)), Some(legs)) = (&self.captured_skeleton, self.leg_bones)
            {
                self.left_target.reset_frame();
                self.right_target.reset_frame();

                let (contact_l, contact_r, disable_l, disable_r, disable_pelvis) = active_curves;
                let did_tp = self.did_teleport;
                self.did_teleport = false;

                self.foot_lock.evaluate(
                    &self.current_pose,
                    &FootLockEvalContext {
                        dt,
                        char_world_pos: cc.position,
                        char_world_quat: cc.quaternion,
                        is_grounded: cc.is_grounded,
                        allow_foot_lock,
                        did_teleport: did_tp,
                        sole_height: 0.08,
                        foot_l: legs.left_chain.end_idx,
                        ball_l: legs.ball_l,
                        foot_r: legs.right_chain.end_idx,
                        ball_r: legs.ball_r,
                        left_contact_curve: contact_l,
                        right_contact_curve: contact_r,
                        left_disable_curve: disable_l,
                        right_disable_curve: disable_r,
                    },
                    &mut self.left_target,
                    &mut self.right_target,
                );

                let player_collider = Some(cc.collider);
                self.foot_probes.fill(None);
                let mut probes = self.foot_probes.iter_mut();
                let pelvis_drop = self.ground_ik.evaluate(
                    &self.current_pose,
                    &GroundFootIkEvalContext {
                        dt,
                        char_world_pos: cc.position,
                        char_world_quat: cc.quaternion,
                        is_grounded: cc.is_grounded,
                        allow_foot_ik,
                        sole_height: 0.08,
                        foot_l: legs.left_chain.end_idx,
                        foot_r: legs.right_chain.end_idx,
                        disable_pelvis_curve: disable_pelvis,
                        left_weight_curve: None,
                        right_weight_curve: None,
                        left_disable_curve: disable_l,
                        right_disable_curve: disable_r,
                    },
                    &mut self.left_target,
                    &mut self.right_target,
                    |origin, ray_len| {
                        let hit = physics
                            .cast_solid_ray(origin, GlamVec3::NEG_Y, ray_len, player_collider)
                            .map(|h| GroundProbeHit {
                                hit_point: h.point,
                                hit_normal: h.normal,
                            });
                        if let Some(probe) = probes.next() {
                            *probe = Some(FootProbe {
                                origin,
                                length: ray_len,
                                hit,
                            });
                        }
                        hit
                    },
                );

                if bp_lik && (allow_foot_ik || allow_foot_lock) {
                    let leg_ik_params = self
                        .state_machine_cfg
                        .as_ref()
                        .map(|c| c.leg_ik_params)
                        .unwrap_or_default();
                    let char_mat =
                        GlamMat4::from_rotation_translation(cc.quaternion, cc.position);
                    let inv_char_mat = char_mat.inverse();
                    apply_leg_ik_pass(
                        &mut self.current_pose,
                        skel,
                        legs.pelvis,
                        pelvis_drop,
                        legs.left_chain,
                        legs.right_chain,
                        &mut self.left_target,
                        &mut self.right_target,
                        &inv_char_mat,
                        &leg_ik_params,
                    );
                }

                if !self.bone_dynamics.is_empty() {
                    self.current_pose.compute_component_space(skel);
                    let char_mat =
                        GlamMat4::from_rotation_translation(cc.quaternion, cc.position);
                    self.dynamics_colliders_scratch.clear();
                    if let Some(phys) = body_physics {
                        for c in &phys.colliders {
                            if !c.enabled {
                                continue;
                            }
                            let Some(bi) = skel.find_bone_index(&c.bone) else {
                                continue;
                            };
                            let bone_world = char_mat * self.current_pose.component_matrices[bi];
                            let (scale, _, _) = bone_world.to_scale_rotation_translation();
                            let start = bone_world.transform_point3(GlamVec3::from_array(c.start));
                            let end = match c.shape {
                                dojo_cloth::BodyShape::Sphere => start,
                                dojo_cloth::BodyShape::Capsule => {
                                    bone_world.transform_point3(GlamVec3::from_array(c.end))
                                }
                            };
                            let radius = c.radius * scale.abs().max_element();
                            self.dynamics_colliders_scratch.push(BoneDynamicsCollider {
                                start,
                                end,
                                radius,
                            });
                        }
                    }
                    let ctx = BoneDynamicsEvalContext {
                        dt,
                        char_world_pos: cc.position,
                        char_world_quat: cc.quaternion,
                        did_teleport: did_tp,
                        colliders: &self.dynamics_colliders_scratch,
                        winds,
                    };
                    for dyn_state in &mut self.bone_dynamics {
                        dyn_state.evaluate(&mut self.current_pose, skel, &ctx);
                    }
                }
                self.current_pose.compute_component_space(skel);
            }
            let resolved_hitbox_windows = self.resolve_hitbox_windows(
                &action_hitbox_samples,
                cc.position,
                cc.quaternion,
            );
            if let Some(status) = self.last_action_status.as_mut() {
                status.hitbox_windows = resolved_hitbox_windows;
            }
            let wrote_pose = self.write_bone_transforms(bone_transforms);

            let telemetry = PlayerAnimTelemetry {
                active_clip_time: step_info.active_clip_time,
                active_clip_duration: step_info.active_clip_duration,
                pose_index: 0,
                best_cost: 0.0,
                search_time_us: 0.0,
            };

            self.snapshot_emit_timer += dt;
            let debug_snapshot = if self.snapshot_emit_timer >= 0.066 {
                self.snapshot_emit_timer = 0.0;
                let bp_name = self
                    .state_machine_cfg
                    .as_ref()
                    .map(|c| c.blueprint_name.clone())
                    .unwrap_or_else(|| "StateMachine".to_string());
                let bp_path = self.desired_source_path.clone().unwrap_or_default();
                let clip_short = step_info
                    .active_clip_path
                    .rsplit('/')
                    .next()
                    .unwrap_or(&step_info.active_clip_path)
                    .strip_suffix(".danim")
                    .unwrap_or(&step_info.active_clip_path);
                Some(MotionMatchingDebugSnapshot {
                    active: true,
                    source_kind: MotionMatchingSourceKind::Database,
                    source_path: bp_path.clone(),
                    chooser_name: bp_name.clone(),
                    active_candidate_databases: vec![step_info.active_state_name.clone()],
                    winning_database_path: bp_path.clone(),
                    winning_database_name: step_info.active_state_name.clone(),
                    winning_database_tags: vec![step_info.active_state_name.clone()],
                    interrupt_mode: MotionMatchingInterruptMode::DoNotInterrupt,
                    motion_context: None,
                    database_path: bp_path,
                    database_name: bp_name,
                    schema_path: String::new(),
                    schema_name: "StateMachine".to_string(),
                    search_mode: PoseSearchMode::BruteForce,
                    drive_mode,
                    blend_mode: if step_info.is_blending {
                        "crossfade".to_string()
                    } else {
                        "none".to_string()
                    },
                    blend_time: step_info.last_transition_blend_time,
                    blend_remaining: if step_info.is_blending {
                        step_info.last_transition_blend_time * (1.0 - step_info.blend_alpha)
                    } else {
                        0.0
                    },
                    continuing_pose_cost_bias: 0.0,
                    pose_reselect_history: 0.0,
                    search_throttle_time: 0.0,
                    enable_play_rate_warping: false,
                    total_poses: 0,
                    total_assets: self
                        .state_machine_cfg
                        .as_ref()
                        .map(|c| c.state_machine.states.len())
                        .unwrap_or(0),
                    cardinality: 0,
                    pca_components: 0,
                    pca_explained_variance: 0.0,
                    current_clip_name: format!("[{}] {}", step_info.active_state_name, clip_short),
                    current_anim_path: step_info.active_clip_path,
                    current_time: step_info.active_clip_time,
                    current_pose_idx: 0,
                    is_continuing_pose: !step_info.did_transition,
                    wanted_play_rate: step_info.active_play_rate,
                    total_cost: 0.0,
                    dissimilarity_cost: 0.0,
                    continuing_cost_addend: 0.0,
                    notify_cost_addend: 0.0,
                    search_time_ms: 0.0,
                    candidates_evaluated: 0,
                    best_pose_pos_in_knn: 0,
                    jump_count: 0,
                    channel_costs: Vec::new(),
                    recent_transitions: Vec::new(),
                })
            } else {
                None
            };

            return PlayerAnimStepResult {
                animated_pose_applied: wrote_pose && telemetry.active_clip_duration > 0.0,
                telemetry,
                debug_snapshot,
                vfx_commands: std::mem::take(&mut self.pending_vfx_commands),
            };
        }

        // Fallback when 35-DB Chooser hasn't finished streaming yet: standard kinematic CC + physics
        if self.controller.is_none() {
            cc.update(
                physics,
                dt,
                move_dir_norm,
                is_sprinting,
                input.jump_pressed,
                false,
                RootMotionDelta::default(),
                false,
                Some(target_max_speed),
                None,
                None,
                desired_facing_yaw,
            );
            trigger_events.clear();
            { let _s = bevy::log::tracing::info_span!("pie_rapier_step").entered(); physics.step(dt, Some(trigger_events)); }
            return PlayerAnimStepResult {
                animated_pose_applied: false,
                telemetry: PlayerAnimTelemetry::default(),
                debug_snapshot: None,
                vfx_commands: std::mem::take(&mut self.pending_vfx_commands),
            };
        }

        // Phase 0: Physics-first on airborne / takeoff frames so Jump & Land route on exact frame
        let physics_first = !cc.is_grounded || input.jump_pressed;
        if physics_first {
            let jump_blend_time = self
                .controller
                .as_ref()
                .map(|c| c.last_transition_blend_time)
                .unwrap_or(0.2);
            let steer_out = self.steerer.step(&RootMotionSteerInput {
                dt,
                raw_delta_pos: self.current_pose.root_motion_delta.delta_pos,
                raw_delta_rot: self.current_pose.root_motion_delta.delta_rot,
                char_quat: cc.quaternion,
                move_input_dir: move_dir_norm,
                is_grounded: false,
                is_pivoting: false,
                did_jump: false,
                jump_blend_time,
                target_max_speed,
                desired_facing_yaw,
            });
            cc.update(
                physics,
                dt,
                move_dir_norm,
                is_sprinting,
                input.jump_pressed,
                true,
                RootMotionDelta {
                    delta_pos: self.current_pose.root_motion_delta.delta_pos,
                    delta_rot: self.current_pose.root_motion_delta.delta_rot,
                },
                false,
                Some(target_max_speed),
                None,
                Some(CharacterControllerWorldMotionOverride {
                    velocity_xz: steer_out.world_vel,
                    facing_quat: steer_out.facing_quat,
                }),
                desired_facing_yaw,
            );
            self.steerer.sync_world_velocity(cc.velocity);
            trigger_events.clear();
            { let _s = bevy::log::tracing::info_span!("pie_rapier_step").entered(); physics.step(dt, Some(trigger_events)); }
        }

        // Track landing edge, air time, and timers
        let grounded_now = cc.is_grounded;
        if !grounded_now {
            self.air_time += dt;
            self.last_air_vertical_speed = self.last_air_vertical_speed.min(cc.vertical_speed());
        } else {
            if !self.was_grounded && self.air_time >= 0.16 && self.last_air_vertical_speed <= -1.2 {
                if self.last_air_vertical_speed.abs() >= 7.0 {
                    self.land_heavy_timer = 0.12;
                    self.land_light_timer = 0.0;
                } else {
                    self.land_light_timer = 0.12;
                    self.land_heavy_timer = 0.0;
                }
            }
            self.air_time = 0.0;
            self.last_air_vertical_speed = 0.0;
        }
        self.was_grounded = grounded_now;

        if self.land_light_timer > 0.0 {
            self.land_light_timer = (self.land_light_timer - dt).max(0.0);
        }
        if self.land_heavy_timer > 0.0 {
            self.land_heavy_timer = (self.land_heavy_timer - dt).max(0.0);
        }
        if self.pivot_hold_timer > 0.0 {
            self.pivot_hold_timer = (self.pivot_hold_timer - dt).max(0.0);
        }

        self.smoothed_char_vel = cc.velocity;
        if self.smoothed_char_vel.length_squared() < 1e-4 {
            self.smoothed_char_vel = GlamVec3::ZERO;
        }

        // Assemble all 13 MotionMatchingQueryContext fields (1:1 parity with PlayerSimulationRuntime.ts)
        let speed_2d = self.smoothed_char_vel.x.hypot(self.smoothed_char_vel.z);
        if has_move_input && speed_2d > 1.2 && grounded_now {
            let inv_spd = 1.0 / speed_2d;
            let dot = (self.smoothed_char_vel.x * inv_spd) * move_dir_norm.x
                + (self.smoothed_char_vel.z * inv_spd) * move_dir_norm.z;
            if dot <= -0.45 {
                self.pivot_hold_timer = 0.22;
            }
        } else if !has_move_input {
            self.pivot_hold_timer = 0.0;
        }
        let is_pivoting = self.pivot_hold_timer > 0.0;

        let (future_vel, active_tags, cam_yaw_rate) = {
            let ctrl = self.controller.as_ref().unwrap();
            (
                ctrl.trajectory_predictor.get_velocity_at_time(0.5, 0.05),
                ctrl.active_database_tags().to_vec(),
                ctrl.trajectory_predictor.get_controller_yaw_rate().abs(),
            )
        };
        let future_speed = future_vel.x.hypot(future_vel.z).max(if has_move_input {
            target_max_speed
        } else {
            0.0
        });
        let in_pivot_db = active_tags.iter().any(|t| t == "Pivots");
        let is_pivoting_now = is_pivoting || in_pivot_db;
        let is_starting = grounded_now
            && has_move_input
            && !is_pivoting
            && !in_pivot_db
            && (future_speed - speed_2d) >= 1.0;

        let v_speed = cc.vertical_speed();
        let time_to_land = if !grounded_now && v_speed < -0.2 {
            (cc.position.y.max(0.0) / (-v_speed).max(0.5)).clamp(0.0, 2.0)
        } else if !grounded_now {
            0.8
        } else {
            0.0
        };

        let mut should_turn_in_place = false;
        if self.strafe_mode && grounded_now && !has_move_input && speed_2d < 0.25 {
            let fwd = cc.quaternion * GlamVec3::Z;
            let char_yaw = fwd.x.atan2(fwd.z);
            let mut yaw_diff = camera_forward_yaw - char_yaw;
            while yaw_diff > std::f32::consts::PI {
                yaw_diff -= std::f32::consts::TAU;
            }
            while yaw_diff < -std::f32::consts::PI {
                yaw_diff += std::f32::consts::TAU;
            }
            should_turn_in_place = yaw_diff.abs() > 0.35 || cam_yaw_rate > 0.85;
        }

        let ctx = MotionMatchingQueryContext {
            movement_mode: if grounded_now {
                MotionMovementMode::OnGround
            } else {
                MotionMovementMode::InAir
            },
            stance: if effective_crouching {
                MotionStance::Crouch
            } else {
                MotionStance::Stand
            },
            movement_state: if has_move_input {
                MotionMovementState::Moving
            } else {
                MotionMovementState::Idle
            },
            gait: active_gait,
            speed_2d,
            time_to_land,
            is_starting,
            is_pivoting,
            should_turn_in_place,
            should_spin_transition: false,
            just_landed_light: self.land_light_timer > 0.0,
            just_landed_heavy: self.land_heavy_timer > 0.0,
            just_traversed: false,
            current_database_tags: active_tags,
        };

        // Phase 1 (Pre-Physics): Step 35-DB Chooser MotionMatchingController
        let (did_jump_frame, jump_blend_time, active_curves) = {
            let ctrl = self.controller.as_mut().unwrap();
            ctrl.update(
                dt,
                cc.position,
                cc.quaternion,
                self.smoothed_char_vel,
                move_dir_norm,
                is_sprinting,
                true,
                &mut self.current_pose,
                Some(&ctx),
                Some(target_max_speed),
                Some(input.cam_yaw),
                grounded_now,
                desired_facing_yaw,
            );
            if (self.land_light_timer > 0.0 || self.land_heavy_timer > 0.0)
                && ctrl.active_database_tags().iter().any(|t| t == "Lands")
            {
                self.land_light_timer = 0.0;
                self.land_heavy_timer = 0.0;
            }

            let t = ctrl.active_time();
            let curves = if let Some(clip) = ctrl.active_clip() {
                (
                    clip.evaluate_curve_opt("contact_l", t),
                    clip.evaluate_curve_opt("contact_r", t),
                    clip.evaluate_curve_opt("disableleftfootik", t),
                    clip.evaluate_curve_opt("disablerightfootik", t),
                    clip.evaluate_curve_opt("disablepelvisadjustment", t),
                )
            } else {
                (None, None, None, None, None)
            };
            (
                ctrl.did_jump_this_frame,
                ctrl.last_transition_blend_time,
                curves,
            )
        };

        // Grounded Physics Step via RootMotionSteerer -> CharacterController -> physics.step
        if !physics_first {
            let steer_out = self.steerer.step(&RootMotionSteerInput {
                dt,
                raw_delta_pos: self.current_pose.root_motion_delta.delta_pos,
                raw_delta_rot: self.current_pose.root_motion_delta.delta_rot,
                char_quat: cc.quaternion,
                move_input_dir: move_dir_norm,
                is_grounded: grounded_now,
                is_pivoting: is_pivoting_now,
                did_jump: did_jump_frame,
                jump_blend_time,
                target_max_speed,
                desired_facing_yaw,
            });
            cc.update(
                physics,
                dt,
                move_dir_norm,
                is_sprinting,
                input.jump_pressed,
                true,
                RootMotionDelta {
                    delta_pos: self.current_pose.root_motion_delta.delta_pos,
                    delta_rot: self.current_pose.root_motion_delta.delta_rot,
                },
                false,
                Some(target_max_speed),
                None,
                Some(CharacterControllerWorldMotionOverride {
                    velocity_xz: steer_out.world_vel,
                    facing_quat: steer_out.facing_quat,
                }),
                desired_facing_yaw,
            );
            self.steerer.sync_world_velocity(cc.velocity);
            trigger_events.clear();
            { let _s = bevy::log::tracing::info_span!("pie_rapier_step").entered(); physics.step(dt, Some(trigger_events)); }
        }

        // Phase 2 (Post-Physics): FootLock -> GroundFootIK (Rapier floor raycasts) -> Soft-IK Leg Solver
        if let (Some((skel, _)), Some(legs)) = (&self.captured_skeleton, self.leg_bones) {
            self.left_target.reset_frame();
            self.right_target.reset_frame();

            let (contact_l, contact_r, disable_l, disable_r, disable_pelvis) = active_curves;
            let did_tp = self.did_teleport;
            self.did_teleport = false;

            self.foot_lock.evaluate(
                &self.current_pose,
                &FootLockEvalContext {
                    dt,
                    char_world_pos: cc.position,
                    char_world_quat: cc.quaternion,
                    is_grounded: cc.is_grounded,
                    allow_foot_lock: self.enable_foot_lock,
                    did_teleport: did_tp,
                    sole_height: 0.08,
                    foot_l: legs.left_chain.end_idx,
                    ball_l: legs.ball_l,
                    foot_r: legs.right_chain.end_idx,
                    ball_r: legs.ball_r,
                    left_contact_curve: contact_l,
                    right_contact_curve: contact_r,
                    left_disable_curve: disable_l,
                    right_disable_curve: disable_r,
                },
                &mut self.left_target,
                &mut self.right_target,
            );

            let player_collider = Some(cc.collider);
            self.foot_probes.fill(None);
            let mut probes = self.foot_probes.iter_mut();
            let pelvis_drop = self.ground_ik.evaluate(
                &self.current_pose,
                &GroundFootIkEvalContext {
                    dt,
                    char_world_pos: cc.position,
                    char_world_quat: cc.quaternion,
                    is_grounded: cc.is_grounded,
                    allow_foot_ik: self.enable_foot_ik,
                    sole_height: 0.08,
                    foot_l: legs.left_chain.end_idx,
                    foot_r: legs.right_chain.end_idx,
                    disable_pelvis_curve: disable_pelvis,
                    left_weight_curve: None,
                    right_weight_curve: None,
                    left_disable_curve: disable_l,
                    right_disable_curve: disable_r,
                },
                &mut self.left_target,
                &mut self.right_target,
                |origin, ray_len| {
                    let hit = physics
                        .cast_solid_ray(origin, GlamVec3::NEG_Y, ray_len, player_collider)
                        .map(|h| GroundProbeHit {
                            hit_point: h.point,
                            hit_normal: h.normal,
                        });
                    if let Some(probe) = probes.next() {
                        *probe = Some(FootProbe {
                            origin,
                            length: ray_len,
                            hit,
                        });
                    }
                    hit
                },
            );

            let char_mat = GlamMat4::from_rotation_translation(cc.quaternion, cc.position);
            let inv_char_mat = char_mat.inverse();
            apply_leg_ik_pass(
                &mut self.current_pose,
                skel,
                legs.pelvis,
                pelvis_drop,
                legs.left_chain,
                legs.right_chain,
                &mut self.left_target,
                &mut self.right_target,
                &inv_char_mat,
                &LegIkSolverParams::default(),
            );
        }
        let wrote_pose = self.write_bone_transforms(bone_transforms);

        // Collect telemetry + throttled (~15 Hz) MotionMatchingDebugSnapshot
        let ctrl = self.controller.as_ref().unwrap();
        let active_dur = ctrl.active_clip().map(|c| c.duration()).unwrap_or(0.0);
        let res = ctrl.last_result.as_ref();
        let telemetry = PlayerAnimTelemetry {
            active_clip_time: ctrl.active_time(),
            active_clip_duration: active_dur,
            pose_index: res.map(|r| r.pose_idx).unwrap_or(0),
            best_cost: res.map(|r| r.cost.total_cost).unwrap_or(0.0),
            search_time_us: res
                .map(|r| (r.search_time_ms * 1000.0) as f32)
                .unwrap_or(0.0),
        };

        self.snapshot_emit_timer += dt;
        let debug_snapshot = if self.snapshot_emit_timer >= 0.066 {
            self.snapshot_emit_timer = 0.0;
            Some(ctrl.get_debug_snapshot(true))
        } else {
            None
        };

        PlayerAnimStepResult {
            animated_pose_applied: wrote_pose && active_dur > 0.0,
            telemetry,
            debug_snapshot,
            vfx_commands: std::mem::take(&mut self.pending_vfx_commands),
        }
    }
}

#[cfg(test)]
mod action_window_tests {
    use super::*;

    #[test]
    fn attack_hit_points_fire_once_across_retimed_segments_and_skips() {
        let clip = DanimClip::decode(include_bytes!(
            "../../../assets/animations/SchoolGirl/SchoolGirl_Attack_04_03.danim"
        )).unwrap();
        let segments = [
            PieActionSegmentDoc { start_time: 0.14, end_time: 0.45, play_rate: 1.2 },
            PieActionSegmentDoc { start_time: 0.60, end_time: 1.20, play_rate: 1.5 },
        ];
        let sample = |prev, curr| hit_detection_points(&clip, &segments, clip.duration(), prev, curr);
        assert!(sample(0.0, 0.18).is_empty());
        assert_eq!(sample(0.18, 0.34), vec![4, 5], "one step can cross both points and a cut");
        assert!(sample(0.34, 0.34).is_empty());
        assert!(sample(0.34, 0.60).is_empty());
    }

    #[test]
    fn dragon_kick_only_cancels_into_locomotion_during_recovery_with_move_input() {
        let clip = DanimClip::decode(include_bytes!(
            "../../../assets/animations/SchoolGirl/SchoolGirl_Skill_DragonKick.danim"
        ))
        .unwrap();
        let sample = |t| sample_action_windows(&clip.doc.notify_states, t, 1.0);
        let startup = sample(0.2);
        assert!(startup.forbid_interrupt && startup.disable_move);
        assert!(startup.disable_attack && startup.disable_skills);
        assert!(!can_move_cancel(startup, true));
        let recovery = sample(0.6);
        assert!(can_move_cancel(recovery, true));
        assert!(!can_move_cancel(recovery, false));
        assert!(!can_move_cancel(sample(clip.duration()), true));
    }

    #[test]
    fn combo_windows_use_the_retimed_source_clip_and_do_not_open_blocked_inputs() {
        let clip = DanimClip::decode(include_bytes!(
            "../../../assets/animations/SchoolGirl/SchoolGirl_Attack_03.danim"
        ))
        .unwrap();
        let segments = [
            PieActionSegmentDoc {
                start_time: 0.0,
                end_time: 0.25,
                play_rate: 1.3,
            },
            PieActionSegmentDoc {
                start_time: 0.25,
                end_time: 0.41,
                play_rate: 1.5,
            },
            PieActionSegmentDoc {
                start_time: 0.41,
                end_time: 2.0,
                play_rate: 1.0,
            },
        ];
        let sample = |time| {
            let (_, clip_time) = map_montage_time_to_clip(&segments, time, clip.duration());
            sample_action_windows(&clip.doc.notify_states, clip_time, 1.0)
        };
        assert!(!sample(0.18).allow_next_attack_stage);
        let overlap = sample(0.25);
        assert!(overlap.allow_next_attack_stage && overlap.disable_attack);
        let recovery = sample(0.55);
        assert!(recovery.allow_next_attack_stage && !recovery.disable_attack);
        assert!(can_move_cancel(recovery, true));
        assert!(!sample(1.30).allow_next_attack_stage);

        let mut combo = MoveCancelCombo {
            action_id: 1,
            time: 0.70,
            duration: compute_montage_duration(&segments, clip.duration(), None),
            clip: Arc::new(clip),
            segments: segments.to_vec(),
            play_rate: 0.5,
            cancel_weight: 1.0,
        };
        assert!(
            combo.advance(0.9),
            "the retimed combo window outlives the visual fade"
        );
        assert!(
            !combo.advance(0.3),
            "the original source-clip window still expires"
        );
    }
}

#[cfg(test)]
mod action_motion_tests {
    use super::*;
    use bevy::ecs::system::SystemState;
    use dojo_physics::CharacterControllerConfig;

    #[test]
    fn schoolgirl_dash_keeps_mesh_on_capsule_through_blend_out() {
        const DASH: &str = "animations/SchoolGirl/SchoolGirl_Dash_8_02.danim";
        const BLUEPRINT: &str = "motion/ABP_SchoolGirl_EmptyHand.dabp.json";
        const DT: f32 = 1.0 / 60.0;
        let mut bank = MotionAssetBank::default();
        bank.register_danim_bytes(
            DASH,
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Dash_8_02.danim"),
        )
        .unwrap();
        bank.register_danim_bytes(
            "animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim",
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim"),
        )
        .unwrap();
        bank.register_anim_blueprint_json(
            BLUEPRINT,
            include_str!("../../../assets/motion/ABP_SchoolGirl_EmptyHand.dabp.json"),
        )
        .unwrap();

        let skeleton = Arc::new(DojoSkeleton::from_danim(&bank.clips[DASH]));
        let root_index = skeleton.root_bone_index;
        let mm_cache = MotionMatchingCacheRes::default();
        let mut world = World::new();
        let player = world.spawn_empty().id();
        let bone_entities: Vec<_> = (0..skeleton.bone_count())
            .map(|_| Some(world.spawn(Transform::default()).id()))
            .collect();
        let mut queries = SystemState::<(
            Query<&Children>,
            Query<&Name>,
            Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
        )>::new(&mut world);
        let (children, names, mut transforms) = queries.get_mut(&mut world).unwrap();

        // Test both displacement sources with the same authored root-motion track.
        for use_root_motion in [false, true] {
            let mut anim = PlayerMotionMatchingRuntime::with_pipeline(
                player,
                1.5,
                3.0,
                6.0,
                Some(BLUEPRINT.into()),
                false,
                false,
                false,
            );
            anim.captured_skeleton = Some((skeleton.clone(), bone_entities.clone()));
            let mut physics = PhysicsWorld::new([0.0, -9.81, 0.0]);
            let mut cc =
                CharacterController::new(&mut physics, None, CharacterControllerConfig::default());
            if !bank.has_loaded_source(BLUEPRINT) {
                // Cold PIE can see the uploaded blueprint (and some clips) before commit.
                anim.ensure_bound(&cc, &bank, &mm_cache, &children, &names, &transforms);
                assert!(anim.state_machine.is_none());
                bank.commit_motion_source(BLUEPRINT);
            }
            let mut triggers = Vec::new();
            anim.play_action(
                1,
                DASH.into(),
                1.0,
                0.1,
                0.25,
                use_root_motion,
                true,
                Some(0.0),
                999999.0,
                vec![],
                Some(0.5778),
            );

            let mut previous_z = 0.0;
            for frame in 0..45 {
                if !use_root_motion && frame == 4 {
                    anim.start_custom_move(3.5, 0.53, Some(0.0), true);
                }
                let result = anim.step_pie_character(
                    DT,
                    PlayerControlInput::default(),
                    &mut cc,
                    &mut physics,
                    &mut triggers,
                    &bank,
                    &mm_cache,
                    &children,
                    &names,
                    &mut transforms,
                    None,
                    &[],
                );
                assert!(result.animated_pose_applied, "first pose required in both runs");
                let root = anim.current_pose.local_pos[root_index];
                assert!(
                    root.x.hypot(root.z) < 1e-5,
                    "mesh root offset at frame {frame}: {root:?}"
                );
                assert!(
                    cc.position.z >= previous_z - 1e-5,
                    "capsule moved backward at frame {frame}"
                );
                previous_z = cc.position.z;
            }
            if use_root_motion {
                assert!(cc.position.z > 1.0, "root-motion delta must still move the capsule");
            } else {
                assert!(
                    (cc.position.z - 3.5).abs() < 0.01,
                    "actual dash distance: {}",
                    cc.position.z
                );
            }
        }
    }

    #[test]
    fn start_custom_move_syncs_action_target_yaw_including_zero_distance_snap() {
        let mut anim = PlayerMotionMatchingRuntime::new(Entity::from_bits(1), 3.0, 6.0, 6.0);
        anim.play_action(
            7,
            "animations/SchoolGirl/SchoolGirl_Attack_01.danim".into(),
            1.0,
            0.1,
            0.25,
            true,
            true,
            Some(0.2),
            3000.0,
            vec![],
            None,
        );

        // Zero-distance snap should align the active action facing and flag horizontal velocity clear.
        anim.start_custom_move(0.0, 0.1, Some(0.65), false);
        assert!(anim.custom_move.is_none());
        assert!(anim.clear_horiz_vel_next_step);
        assert_eq!(
            anim.action_override.as_ref().and_then(|ov| ov.target_yaw_rad),
            Some(0.65)
        );

        // Non-zero snap should both schedule translation and persist target_yaw_rad past custom_move end.
        anim.start_custom_move(1.25, 0.1, Some(-0.4), false);
        assert!(anim.custom_move.is_some());
        assert!(!anim.clear_horiz_vel_next_step);
        assert_eq!(
            anim.action_override.as_ref().and_then(|ov| ov.target_yaw_rad),
            Some(-0.4)
        );

        // A move-cancelled action must not have its facing overwritten.
        if let Some(ref mut ov) = anim.action_override {
            ov.move_cancelled = true;
        }
        anim.start_custom_move(0.0, 0.1, Some(1.5), false);
        assert_eq!(
            anim.action_override.as_ref().and_then(|ov| ov.target_yaw_rad),
            Some(-0.4)
        );
    }

    #[test]
    fn linear_snap_custom_move_stops_without_braking_overshoot() {
        const BLUEPRINT: &str = "motion/ABP_SchoolGirl_EmptyHand.dabp.json";
        const ATTACK: &str = "animations/SchoolGirl/SchoolGirl_Attack_01.danim";
        const DT: f32 = 1.0 / 60.0;

        let mut bank = MotionAssetBank::default();
        bank.register_danim_bytes(
            ATTACK,
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Attack_01.danim"),
        )
        .unwrap();
        bank.register_danim_bytes(
            "animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim",
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim"),
        )
        .unwrap();
        bank.register_anim_blueprint_json(
            BLUEPRINT,
            include_str!("../../../assets/motion/ABP_SchoolGirl_EmptyHand.dabp.json"),
        )
        .unwrap();
        bank.commit_motion_source(BLUEPRINT);

        let skeleton = Arc::new(DojoSkeleton::from_danim(&bank.clips[ATTACK]));
        let mm_cache = MotionMatchingCacheRes::default();
        let mut world = World::new();
        let player = world.spawn_empty().id();
        let bone_entities: Vec<_> = (0..skeleton.bone_count())
            .map(|_| Some(world.spawn(Transform::default()).id()))
            .collect();
        let mut queries = SystemState::<(
            Query<&Children>,
            Query<&Name>,
            Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
        )>::new(&mut world);
        let (children, names, mut transforms) = queries.get_mut(&mut world).unwrap();

        let mut physics = PhysicsWorld::new([0.0, -9.81, 0.0]);
        let mut anim = PlayerMotionMatchingRuntime::with_pipeline(
            player,
            3.0,
            6.0,
            6.0,
            Some(BLUEPRINT.into()),
            false,
            false,
            false,
        );
        anim.captured_skeleton = Some((skeleton, bone_entities));
        let mut cc =
            CharacterController::new(&mut physics, None, CharacterControllerConfig::default());

        let mut triggers = Vec::new();
        anim.play_action(
            1,
            ATTACK.into(),
            1.0,
            0.1,
            0.25,
            false,
            true,
            Some(0.0),
            3000.0,
            vec![],
            None,
        );
        // Simulate snapping across 1.7m in 0.1s (17 m/s linear speed) toward an enemy at z = 2.5m
        // so the character must stop at z = 1.7m (0.8m away from the enemy) with zero coasting.
        anim.start_custom_move(1.7, 0.1, Some(0.0), false);
        for _ in 0..30 {
            anim.step_pie_character(
                DT,
                PlayerControlInput::default(),
                &mut cc,
                &mut physics,
                &mut triggers,
                &bank,
                &mm_cache,
                &children,
                &names,
                &mut transforms,
                None,
                &[],
            );
        }
        assert!(
            (cc.position.z - 1.7).abs() < 0.01,
            "linear snap must stop at exact target distance without braking coast, got z={}",
            cc.position.z
        );
    }

    #[test]
    fn missing_action_clip_does_not_shrink_pose_or_hang_action() {
        const BLUEPRINT: &str = "motion/ABP_SchoolGirl_EmptyHand.dabp.json";
        const ATTACK: &str = "animations/SchoolGirl/SchoolGirl_Attack_01.danim";
        const DT: f32 = 1.0 / 60.0;

        let mut bank = MotionAssetBank::default();
        bank.register_danim_bytes(
            ATTACK,
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Attack_01.danim"),
        )
        .unwrap();
        bank.register_danim_bytes(
            "animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim",
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim"),
        )
        .unwrap();
        bank.register_anim_blueprint_json(
            BLUEPRINT,
            include_str!("../../../assets/motion/ABP_SchoolGirl_EmptyHand.dabp.json"),
        )
        .unwrap();
        bank.commit_motion_source(BLUEPRINT);

        let skeleton = Arc::new(DojoSkeleton::from_danim(&bank.clips[ATTACK]));
        let mm_cache = MotionMatchingCacheRes::default();
        let mut world = World::new();
        let player = world.spawn_empty().id();
        let bone_entities: Vec<_> = (0..skeleton.bone_count())
            .map(|_| Some(world.spawn(Transform::default()).id()))
            .collect();
        let mut queries = SystemState::<(
            Query<&Children>,
            Query<&Name>,
            Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
        )>::new(&mut world);
        let (children, names, mut transforms) = queries.get_mut(&mut world).unwrap();

        let mut physics = PhysicsWorld::new([0.0, -9.81, 0.0]);
        let mut anim = PlayerMotionMatchingRuntime::with_pipeline(
            player,
            3.0,
            6.0,
            6.0,
            Some(BLUEPRINT.into()),
            false,
            false,
            false,
        );
        anim.captured_skeleton = Some((skeleton.clone(), bone_entities));
        let mut cc =
            CharacterController::new(&mut physics, None, CharacterControllerConfig::default());
        let mut triggers = Vec::new();

        // Start a valid attack so blend_weight reaches 1.0, then interrupt with a missing clip
        // (matching mid-PIE clip eviction followed by Dash).
        anim.play_action(
            1,
            ATTACK.into(),
            1.0,
            0.05,
            0.15,
            false,
            false,
            None,
            0.0,
            vec![],
            None,
        );
        for _ in 0..8 {
            anim.step_pie_character(
                DT,
                PlayerControlInput::default(),
                &mut cc,
                &mut physics,
                &mut triggers,
                &bank,
                &mm_cache,
                &children,
                &names,
                &mut transforms,
                None,
                &[],
            );
        }
        anim.current_pose.compute_component_space(&skeleton);
        let baseline_max_y = anim
            .current_pose
            .component_matrices
            .iter()
            .map(|m| m.w_axis.y)
            .fold(0.0_f32, f32::max);
        assert!(baseline_max_y > 1.0, "expected full character height, got {baseline_max_y}");

        anim.play_action(
            2,
            "animations/SchoolGirl/Evicted_Missing_Dash.danim".into(),
            1.0,
            0.08,
            0.15,
            false,
            false,
            None,
            0.0,
            vec![],
            None,
        );
        anim.step_pie_character(
            DT,
            PlayerControlInput::default(),
            &mut cc,
            &mut physics,
            &mut triggers,
            &bank,
            &mm_cache,
            &children,
            &names,
            &mut transforms,
            None,
            &[],
        );

        assert!(
            anim.action_override.is_none(),
            "missing action clip must clear immediately instead of hanging"
        );
        let status = anim.take_action_status().expect("missing action must report completion");
        assert_eq!(status.action_id, 2);
        assert!(!status.active);
        assert!(status.finished);

        anim.current_pose.compute_component_space(&skeleton);
        let after_max_y = anim
            .current_pose
            .component_matrices
            .iter()
            .map(|m| m.w_axis.y)
            .fold(0.0_f32, f32::max);
        assert!(
            after_max_y > baseline_max_y * 0.85,
            "missing action clip must never shrink pose toward origin (baseline={baseline_max_y}, after={after_max_y})"
        );
    }

    #[test]
    fn start_custom_move_ignores_nan_duration() {
        let mut world = World::new();
        let player = world.spawn_empty().id();
        let mut anim = PlayerMotionMatchingRuntime::new(player, 2.5, 5.0, 7.0);
        anim.start_custom_move(3.0, f32::NAN, Some(0.5), true);
        assert!(anim.custom_move.is_none());
        anim.start_custom_move(3.0, f32::INFINITY, Some(0.5), true);
        assert!(anim.custom_move.is_none());
    }

    #[test]
    fn state_machine_ignores_strafe_toggle_so_facing_never_locks() {
        const BLUEPRINT: &str = "motion/ABP_SchoolGirl_EmptyHand.dabp.json";
        const IDLE: &str = "animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim";
        const RUN: &str = "animations/SchoolGirl/SchoolGirl_Sprint_1_Root.danim";
        const DT: f32 = 1.0 / 60.0;

        let mut bank = MotionAssetBank::default();
        bank.register_danim_bytes(
            IDLE,
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim"),
        )
        .unwrap();
        bank.register_danim_bytes(
            RUN,
            include_bytes!("../../../assets/animations/SchoolGirl/SchoolGirl_Sprint_1_Root.danim"),
        )
        .unwrap();
        bank.register_anim_blueprint_json(
            BLUEPRINT,
            include_str!("../../../assets/motion/ABP_SchoolGirl_EmptyHand.dabp.json"),
        )
        .unwrap();
        bank.commit_motion_source(BLUEPRINT);

        let skeleton = Arc::new(DojoSkeleton::from_danim(&bank.clips[IDLE]));
        let mm_cache = MotionMatchingCacheRes::default();
        let mut world = World::new();
        let player = world.spawn_empty().id();
        let bone_entities: Vec<_> = (0..skeleton.bone_count())
            .map(|_| Some(world.spawn(Transform::default()).id()))
            .collect();
        let mut queries = SystemState::<(
            Query<&Children>,
            Query<&Name>,
            Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
        )>::new(&mut world);
        let (children, names, mut transforms) = queries.get_mut(&mut world).unwrap();

        let mut physics = PhysicsWorld::new([0.0, -9.81, 0.0]);
        let mut anim = PlayerMotionMatchingRuntime::with_pipeline(
            player,
            3.0,
            6.0,
            6.0,
            Some(BLUEPRINT.into()),
            false,
            false,
            false,
        );
        anim.captured_skeleton = Some((skeleton, bone_entities));
        let mut cc =
            CharacterController::new(&mut physics, None, CharacterControllerConfig::default());
        let mut triggers = Vec::new();

        // Bind state machine on frame 0 and toggle strafe (Tab/T).
        anim.step_pie_character(
            DT,
            PlayerControlInput {
                strafe_toggled: true,
                ..Default::default()
            },
            &mut cc,
            &mut physics,
            &mut triggers,
            &bank,
            &mm_cache,
            &children,
            &names,
            &mut transforms,
            None,
            &[],
        );
        assert!(anim.state_machine.is_some());
        assert!(
            !anim.strafe_mode,
            "state machine blueprints must not enter camera-locked strafe mode"
        );

        // Move right (+X) and ensure character turns toward +X instead of staying locked at yaw 0.
        for _ in 0..30 {
            anim.step_pie_character(
                DT,
                PlayerControlInput {
                    move_dir: GlamVec3::X,
                    ..Default::default()
                },
                &mut cc,
                &mut physics,
                &mut triggers,
                &bank,
                &mm_cache,
                &children,
                &names,
                &mut transforms,
                None,
                &[],
            );
        }
        let forward = cc.quaternion * GlamVec3::Z;
        assert!(
            forward.x > 0.7,
            "character must turn toward movement direction after strafe toggle, got forward={forward:?}"
        );
    }
}
