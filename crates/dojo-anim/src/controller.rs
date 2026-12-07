//! Runtime Motion Matching Controller, PoseHistory, and C2-Continuous PoseInertializer
//! (1:1 port of `MotionMatchingController.ts`, `PoseHistory.ts`, `Inertializer.ts`).

use crate::{
    chooser::{
        build_chooser_table_map, evaluate_motion_chooser_with_scratch, MotionGait,
        MotionMatchingInterruptMode, MotionMatchingQueryContext, MotionMatchingSourceKind,
        MotionMovementMode, MotionMovementState, MotionStance, PoseSearchChooserDoc,
    },
    danim::DanimClip,
    motion_matching::{
        encode_feature_vec3, estimate_trajectory_speed_ratio, CompiledSchema, FeatureKind,
        FeatureNormalizeMode, FeatureSource, PoseSearchIndex, PoseSearchInputQueryPose,
        PoseSearchMode, ReadonlyMotionMatchingBundle,
    },
    pose::Pose,
    skeleton::{CompiledBinding, DojoSkeleton},
    trajectory::TrajectoryPredictor,
};
use glam::{Quat, Vec3};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
};

// ===========================================================================
// 1. PoseHistory (Ring Buffer of Component-Space Bone Transforms + Cooldowns)
// ===========================================================================

#[derive(Debug, Clone)]
struct PoseHistoryFrame {
    time: f32,
    root_world_pos: Vec3,
    root_world_quat: Quat,
    comp_positions: Vec<Vec3>,
    comp_rotations: Vec<Quat>,
}

/// Tracks recently evaluated component-space bone transforms and selected pose cooldowns
/// (UE 5.8 `FPoseSearchHistory` + `FPoseIndicesHistory`).
#[derive(Debug, Clone)]
pub struct PoseHistory {
    max_frames: usize,
    bone_count: usize,
    frames: VecDeque<PoseHistoryFrame>,
    clock: f32,
    /// Map from `pose_idx -> elapsed seconds since that pose was selected`.
    pub pose_indices_history: HashMap<usize, f32>,
}

impl PoseHistory {
    pub fn new(bone_count: usize, max_frames: usize) -> Self {
        let cap = max_frames.max(2);
        Self {
            max_frames: cap,
            bone_count,
            frames: VecDeque::with_capacity(cap),
            clock: 0.0,
            pose_indices_history: HashMap::new(),
        }
    }

    pub fn reset(&mut self) {
        self.frames.clear();
        self.pose_indices_history.clear();
        self.clock = 0.0;
    }

    #[inline]
    pub fn has_history(&self) -> bool {
        !self.frames.is_empty()
    }

    /// Records a snapshot of the character's evaluated pose after FK component matrices are updated.
    pub fn record_pose(
        &mut self,
        dt: f32,
        pose: &Pose,
        skeleton: &DojoSkeleton,
        root_world_pos: Vec3,
        root_world_quat: Quat,
    ) {
        self.clock += dt.max(0.0);
        let q_norm = root_world_quat.normalize();

        let mut frame = if self.frames.len() < self.max_frames {
            PoseHistoryFrame {
                time: self.clock,
                root_world_pos,
                root_world_quat: q_norm,
                comp_positions: vec![Vec3::ZERO; self.bone_count],
                comp_rotations: vec![Quat::IDENTITY; self.bone_count],
            }
        } else {
            let mut recycled = self.frames.pop_front().unwrap();
            recycled.time = self.clock;
            recycled.root_world_pos = root_world_pos;
            recycled.root_world_quat = q_norm;
            recycled
        };

        let count = self.bone_count.min(skeleton.bone_count()).min(pose.bone_count());
        for i in 0..count {
            let (p, r) = pose.component_pos_rot(i);
            frame.comp_positions[i] = p;
            frame.comp_rotations[i] = r;
        }
        self.frames.push_back(frame);
    }

    pub fn update_pose_indices_history(
        &mut self,
        dt: f32,
        max_history_time: f32,
        selected_pose_idx: Option<usize>,
    ) {
        if dt > 0.0 {
            self.pose_indices_history.retain(|_, age| {
                *age += dt;
                *age < max_history_time
            });
        }
        if let Some(p_idx) = selected_pose_idx {
            if max_history_time > 0.0 {
                self.pose_indices_history.insert(p_idx, 0.0);
            }
        }
    }

    /// Samples component-space bone position & rotation at `time_offset <= 0` relative to latest frame.
    pub fn get_bone_component_transform(
        &self,
        bone_idx: usize,
        time_offset: f32,
    ) -> Option<(Vec3, Quat)> {
        let n = self.frames.len();
        if n == 0 || bone_idx >= self.bone_count {
            return None;
        }
        let latest = &self.frames[n - 1];
        let target_time = latest.time + time_offset;

        if n == 1 || target_time >= latest.time {
            return Some((latest.comp_positions[bone_idx], latest.comp_rotations[bone_idx]));
        }
        let oldest = &self.frames[0];
        if target_time <= oldest.time {
            return Some((oldest.comp_positions[bone_idx], oldest.comp_rotations[bone_idx]));
        }

        let mut idx = n - 2;
        while idx > 0 && self.frames[idx].time > target_time {
            idx -= 1;
        }
        let f0 = &self.frames[idx];
        let f1 = &self.frames[idx + 1];
        let span = f1.time - f0.time;
        let alpha = if span > 1e-5 {
            (target_time - f0.time) / span
        } else {
            0.0
        };

        let pos = f0.comp_positions[bone_idx].lerp(f1.comp_positions[bone_idx], alpha);
        let q0 = f0.comp_rotations[bone_idx];
        let mut q1 = f1.comp_rotations[bone_idx];
        if q0.dot(q1) < 0.0 {
            q1 = -q1;
        }
        Some((pos, q0.slerp(q1, alpha).normalize()))
    }

    /// Estimates bone velocity in character space (or world space rotated into latest root frame).
    pub fn get_bone_velocity(&self, bone_idx: usize, use_character_space: bool) -> Option<Vec3> {
        let n = self.frames.len();
        if n < 2 || bone_idx >= self.bone_count {
            return None;
        }

        let f_latest = &self.frames[n - 1];
        let mut prev_idx = n - 2;
        while prev_idx > 0 && f_latest.time - self.frames[prev_idx].time < 0.03 {
            prev_idx -= 1;
        }
        let f_prev = &self.frames[prev_idx];
        let dt = f_latest.time - f_prev.time;
        if dt < 1e-5 {
            return None;
        }

        let p0 = f_prev.comp_positions[bone_idx];
        let p1 = f_latest.comp_positions[bone_idx];
        if use_character_space {
            Some((p1 - p0) / dt)
        } else {
            let w0 = f_prev.root_world_quat * p0 + f_prev.root_world_pos;
            let w1 = f_latest.root_world_quat * p1 + f_latest.root_world_pos;
            let inv_root = f_latest.root_world_quat.inverse();
            Some(inv_root * ((w1 - w0) / dt))
        }
    }
}

// ===========================================================================
// 2. C2-Continuous Quintic PoseInertializer + Crossfade (Bollo GDC 2018)
// ===========================================================================

/// Evaluates David Bollo's GDC 2018 C2-continuous quintic inertialization polynomial
/// from `(x0, v0)` to `(0, 0, 0)` over duration `t1` with overshoot clamping.
#[inline]
fn evaluate_inertial_scalar(x0: f32, v0: f32, t: f32, duration: f32) -> f32 {
    if duration <= 1e-5 || t >= duration || x0.abs() < 1e-6 {
        return 0.0;
    }

    let mut t1 = duration;
    if x0 * v0 < 0.0 {
        let max_no_overshoot = -5.0 * (x0 / v0);
        if max_no_overshoot < t1 {
            t1 = max_no_overshoot.max(1e-4);
        }
    }
    if t >= t1 {
        return 0.0;
    }

    let mut a0 = (-8.0 * v0 * t1 - 20.0 * x0) / (t1 * t1);
    if x0 > 0.0 && a0 > 0.0 {
        a0 = 0.0;
    }
    if x0 < 0.0 && a0 < 0.0 {
        a0 = 0.0;
    }

    let t1_2 = t1 * t1;
    let t1_3 = t1_2 * t1;
    let t1_4 = t1_3 * t1;
    let t1_5 = t1_4 * t1;

    let a = -(a0 * t1_2 + 6.0 * v0 * t1 + 12.0 * x0) / (2.0 * t1_5);
    let b = (3.0 * a0 * t1_2 + 16.0 * v0 * t1 + 30.0 * x0) / (2.0 * t1_4);
    let c = -(3.0 * a0 * t1_2 + 12.0 * v0 * t1 + 20.0 * x0) / (2.0 * t1_3);

    let t2 = t * t;
    let t3 = t2 * t;
    let t4 = t3 * t;
    let t5 = t4 * t;

    a * t5 + b * t4 + c * t3 + 0.5 * a0 * t2 + v0 * t + x0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InertialMode {
    None,
    Inertialization,
    Crossfade,
}

/// C2-continuous quintic inertialization & crossfade blender eliminating pose pops on
/// Motion Matching pose jumps (UE5 Inertialization node equivalent).
#[derive(Debug, Clone)]
pub struct PoseInertializer {
    bone_count: usize,
    prev_pose: Pose,
    prev2_pose: Pose,
    prev_dt: f32,
    history_count: u8,

    pos_x0: Vec<f32>,
    pos_v0: Vec<f32>,
    pos_axis: Vec<Vec3>,

    rot_angle0: Vec<f32>,
    rot_vel0: Vec<f32>,
    rot_axis: Vec<Vec3>,

    crossfade_source_pose: Pose,
    active_mode: InertialMode,
    elapsed: f32,
    duration: f32,
}

impl PoseInertializer {
    pub fn new(bone_count: usize) -> Self {
        Self {
            bone_count,
            prev_pose: Pose::new(bone_count),
            prev2_pose: Pose::new(bone_count),
            prev_dt: 1.0 / 60.0,
            history_count: 0,
            pos_x0: vec![0.0; bone_count],
            pos_v0: vec![0.0; bone_count],
            pos_axis: vec![Vec3::Y; bone_count],
            rot_angle0: vec![0.0; bone_count],
            rot_vel0: vec![0.0; bone_count],
            rot_axis: vec![Vec3::Y; bone_count],
            crossfade_source_pose: Pose::new(bone_count),
            active_mode: InertialMode::None,
            elapsed: 0.0,
            duration: 0.2,
        }
    }

    pub fn reset(&mut self) {
        self.active_mode = InertialMode::None;
        self.elapsed = 0.0;
        self.history_count = 0;
    }

    #[inline]
    pub fn is_blending(&self) -> bool {
        self.active_mode != InertialMode::None && self.elapsed < self.duration
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.is_blending()
    }

    #[inline]
    pub fn remaining_time(&self) -> f32 {
        if self.is_blending() {
            (self.duration - self.elapsed).max(0.0)
        } else {
            0.0
        }
    }

    /// Triggers a smooth transition from the last recorded output pose toward `new_target_pose`.
    pub fn trigger_transition(
        &mut self,
        new_target_pose: &Pose,
        blend_time: f32,
        use_inertialization: bool,
    ) {
        if blend_time <= 1e-4 || self.history_count == 0 {
            self.active_mode = InertialMode::None;
            return;
        }

        self.duration = blend_time.max(0.02);
        self.elapsed = 0.0;

        if !use_inertialization {
            self.crossfade_source_pose.copy_from(&self.prev_pose);
            self.active_mode = InertialMode::Crossfade;
            return;
        }

        self.active_mode = InertialMode::Inertialization;
        let inv_dt = if self.history_count >= 2 {
            1.0 / self.prev_dt.max(1e-4)
        } else {
            0.0
        };

        let n = self.bone_count.min(new_target_pose.bone_count());
        for i in 0..n {
            // 1) Position residual along unit offset direction
            let v_diff = self.prev_pose.local_pos[i] - new_target_pose.local_pos[i];
            let x0 = v_diff.length();
            self.pos_x0[i] = x0;
            if x0 > 1e-5 {
                let ax = v_diff / x0;
                self.pos_axis[i] = ax;
                if inv_dt > 0.0 {
                    let v_prev_diff = self.prev2_pose.local_pos[i] - new_target_pose.local_pos[i];
                    let x_prev = v_prev_diff.dot(ax);
                    self.pos_v0[i] = (x0 - x_prev) * inv_dt;
                } else {
                    self.pos_v0[i] = 0.0;
                }
            } else {
                self.pos_v0[i] = 0.0;
            }

            // 2) Rotation residual: q_delta = q_prev * inv(q_target)
            let q_prev = self.prev_pose.local_rot[i];
            let q_target_inv = new_target_pose.local_rot[i].inverse();
            let mut q_delta = (q_prev * q_target_inv).normalize();
            if q_delta.w < 0.0 {
                q_delta = -q_delta;
            }
            let sin_half = (q_delta.x * q_delta.x + q_delta.y * q_delta.y + q_delta.z * q_delta.z)
                .sqrt();
            let angle0 = 2.0 * sin_half.atan2(q_delta.w);
            self.rot_angle0[i] = angle0;

            if sin_half > 1e-5 && angle0 > 1e-5 {
                let r_axis = Vec3::new(q_delta.x, q_delta.y, q_delta.z) / sin_half;
                self.rot_axis[i] = r_axis;
                if inv_dt > 0.0 {
                    let mut q_delta_prev = (self.prev2_pose.local_rot[i] * q_target_inv).normalize();
                    if q_delta_prev.w < 0.0 {
                        q_delta_prev = -q_delta_prev;
                    }
                    let proj_sin = q_delta_prev.x * r_axis.x
                        + q_delta_prev.y * r_axis.y
                        + q_delta_prev.z * r_axis.z;
                    let prev_angle = 2.0 * proj_sin.atan2(q_delta_prev.w);
                    self.rot_vel0[i] = (angle0 - prev_angle) * inv_dt;
                } else {
                    self.rot_vel0[i] = 0.0;
                }
            } else {
                self.rot_vel0[i] = 0.0;
            }
        }
    }

    /// Applies active inertialization / crossfade onto `pose`, then archives `pose` for velocity continuity.
    pub fn apply_and_record(&mut self, dt: f32, pose: &mut Pose) {
        if self.active_mode != InertialMode::None && dt >= 0.0 {
            self.elapsed += dt;
            if self.elapsed >= self.duration {
                self.active_mode = InertialMode::None;
            } else if self.active_mode == InertialMode::Crossfade {
                let u = (self.elapsed / self.duration).clamp(0.0, 1.0);
                let smooth = u * u * (3.0 - 2.0 * u);
                let n = self.bone_count.min(pose.bone_count());
                for i in 0..n {
                    pose.local_pos[i] = self.crossfade_source_pose.local_pos[i]
                        .lerp(pose.local_pos[i], smooth);
                    let qa = self.crossfade_source_pose.local_rot[i];
                    let mut qb = pose.local_rot[i];
                    if qa.dot(qb) < 0.0 {
                        qb = -qb;
                    }
                    pose.local_rot[i] = qa.slerp(qb, smooth).normalize();
                    pose.local_scale[i] = self.crossfade_source_pose.local_scale[i]
                        .lerp(pose.local_scale[i], smooth);
                }
            } else if self.active_mode == InertialMode::Inertialization {
                let t = self.elapsed;
                let dur = self.duration;
                let n = self.bone_count.min(pose.bone_count());
                for i in 0..n {
                    let x0 = self.pos_x0[i];
                    if x0 > 1e-5 {
                        let mag = evaluate_inertial_scalar(x0, self.pos_v0[i], t, dur);
                        pose.local_pos[i] += self.pos_axis[i] * mag;
                    }
                    let a0 = self.rot_angle0[i];
                    if a0 > 1e-5 {
                        let ang = evaluate_inertial_scalar(a0, self.rot_vel0[i], t, dur);
                        if ang.abs() > 1e-5 {
                            let q_off = Quat::from_axis_angle(self.rot_axis[i], ang);
                            pose.local_rot[i] = (q_off * pose.local_rot[i]).normalize();
                        }
                    }
                }
            }
        }

        // Archive output poses for finite-difference velocity on future transitions
        if dt > 1e-5 || self.history_count == 0 {
            if self.history_count >= 1 {
                self.prev2_pose.copy_from(&self.prev_pose);
            }
            self.prev_pose.copy_from(pose);
            if dt > 1e-5 {
                self.prev_dt = dt;
            }
            self.history_count = (self.history_count + 1).min(2);
        }
    }

    /// Legacy compatibility wrapper: initiates an inertialization blend explicitly from `from_pose` -> `to_pose`.
    pub fn request_transition(&mut self, from_pose: &Pose, to_pose: &Pose, duration: f32) {
        self.prev_pose.copy_from(from_pose);
        self.history_count = 1;
        self.trigger_transition(to_pose, duration, true);
    }

    /// Legacy compatibility wrapper: applies active blend for `dt`.
    pub fn apply(&mut self, pose: &mut Pose, dt: f32) {
        self.apply_and_record(dt, pose);
    }
}

// ===========================================================================
// 3. Telemetry, Results & Runtime Overrides
// ===========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCostEntry {
    pub channel_index: usize,
    pub label: String,
    pub parent_label: String,
    pub source: FeatureSource,
    pub cost: f32,
    pub weight: f32,
    pub color_hex: u32,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSearchCost {
    pub total_cost: f32,
    pub dissimilarity_cost: f32,
    pub notify_cost_addend: f32,
    pub continuing_pose_cost_addend: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSearchResult {
    pub valid: bool,
    pub pose_idx: usize,
    pub index_asset_idx: usize,
    pub source_asset_idx: usize,
    pub anim_path: String,
    pub clip_name: String,
    pub asset_time: f32,
    pub cost: PoseSearchCost,
    pub is_continuing_pose: bool,
    pub wanted_play_rate: f32,
    pub search_time_ms: f64,
    pub candidates_evaluated: usize,
    pub best_pose_pos_in_knn: i32,
    pub channel_costs: Vec<ChannelCostEntry>,
    pub database_path: String,
    pub database_name: String,
    pub database_tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionMatchingTransitionLog {
    pub id: u64,
    pub timestamp: f32,
    pub from_clip: String,
    pub from_time: f32,
    pub to_clip: String,
    pub to_time: f32,
    pub pose_idx: usize,
    pub total_cost: f32,
    pub blend_mode: String,
    pub from_database: String,
    pub to_database: String,
    pub interrupt_mode: MotionMatchingInterruptMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionMatchingDriveMode {
    #[default]
    SteeredRootMotion,
    RawRootMotion,
    KinematicCmc,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionMatchingRuntimeOverrides {
    pub search_mode: Option<PoseSearchMode>,
    pub use_inertialization: Option<bool>,
    pub blend_time: Option<f32>,
    pub continuing_pose_cost_bias: Option<f32>,
    pub pose_reselect_history: Option<f32>,
    pub search_throttle_time: Option<f32>,
    pub enable_play_rate_warping: bool,
    pub drive_mode: MotionMatchingDriveMode,
}

impl Default for MotionMatchingRuntimeOverrides {
    fn default() -> Self {
        Self {
            search_mode: None,
            use_inertialization: None,
            blend_time: None,
            continuing_pose_cost_bias: None,
            pose_reselect_history: None,
            search_throttle_time: None,
            enable_play_rate_warping: true,
            drive_mode: MotionMatchingDriveMode::SteeredRootMotion,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionMatchingDebugSnapshot {
    pub active: bool,
    pub source_kind: MotionMatchingSourceKind,
    pub source_path: String,
    pub chooser_name: String,
    pub active_candidate_databases: Vec<String>,
    pub winning_database_path: String,
    pub winning_database_name: String,
    pub winning_database_tags: Vec<String>,
    pub interrupt_mode: MotionMatchingInterruptMode,
    pub motion_context: Option<MotionMatchingQueryContext>,

    pub database_path: String,
    pub database_name: String,
    pub schema_path: String,
    pub schema_name: String,
    pub search_mode: PoseSearchMode,
    pub drive_mode: MotionMatchingDriveMode,
    pub blend_mode: String,
    pub blend_time: f32,
    pub blend_remaining: f32,
    pub continuing_pose_cost_bias: f32,
    pub pose_reselect_history: f32,
    pub search_throttle_time: f32,
    pub enable_play_rate_warping: bool,

    pub total_poses: usize,
    pub total_assets: usize,
    pub cardinality: usize,
    pub pca_components: usize,
    pub pca_explained_variance: f32,

    pub current_clip_name: String,
    pub current_anim_path: String,
    pub current_time: f32,
    pub current_pose_idx: i32,
    pub is_continuing_pose: bool,
    pub wanted_play_rate: f32,

    pub total_cost: f32,
    pub dissimilarity_cost: f32,
    pub continuing_cost_addend: f32,
    pub notify_cost_addend: f32,
    pub search_time_ms: f64,
    pub candidates_evaluated: usize,
    pub best_pose_pos_in_knn: i32,
    pub jump_count: u64,

    pub channel_costs: Vec<ChannelCostEntry>,
    pub recent_transitions: Vec<MotionMatchingTransitionLog>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CoreMotionStateSnapshot {
    movement_mode: MotionMovementMode,
    stance: MotionStance,
    movement_state: MotionMovementState,
    gait: MotionGait,
}

// ===========================================================================
// 4. MotionMatchingController (Multi-DB Chooser + Continuing Pose + PCA/KDTree)
// ===========================================================================

/// Core Runtime Motion Matching Controller (1:1 port of UE 5.8 `FAnimNode_MotionMatching` /
/// Dojo `MotionMatchingController.ts`).
///
/// Strictly ephemeral per-PIE run (never cached in `MotionMatchingAssetCache`).
pub struct MotionMatchingController {
    pub skeleton: Arc<DojoSkeleton>,
    pub trajectory_predictor: TrajectoryPredictor,
    pub pose_history: PoseHistory,
    pub inertializer: PoseInertializer,
    pub overrides: MotionMatchingRuntimeOverrides,

    // Mounted readonly source
    source_kind: MotionMatchingSourceKind,
    source_path: String,
    chooser_doc: Option<PoseSearchChooserDoc>,
    chooser_table_map: HashMap<String, usize>,
    indices_by_path: HashMap<String, Arc<PoseSearchIndex>>,
    primary_database_path: String,

    // Pre-compiled clip bindings for O(1) playback sampling
    binding_cache: HashMap<String, CompiledBinding>,

    // Active playback & database state
    active_index: Option<Arc<PoseSearchIndex>>,
    active_database_path: String,
    active_database_tags: Vec<String>,
    active_clip: Option<Arc<DanimClip>>,
    active_anim_path: String,
    active_clip_looping: bool,
    active_time: f32,
    prev_time: f32,
    active_pose_idx: Option<usize>,
    wanted_play_rate: f32,
    elapsed_since_search: f32,
    jump_count: u64,
    transition_seq: u64,
    clock: f32,

    // Per-database pose reselection cooldown history: db_path -> (pose_idx -> age_seconds)
    pose_history_by_db: HashMap<String, HashMap<usize, f32>>,

    // Reusable zero-GC query & search scratch buffers
    last_query_vector: Vec<f32>,
    query_vec_cache_by_schema: HashMap<String, Vec<f32>>,
    pca_query_scratch: Vec<f32>,
    knn_scratch: Vec<(usize, f32)>,
    exclude_stamps: Vec<u32>,
    exclude_stamp_gen: u32,
    target_pose_scratch: Pose,
    bind_pose_cache: Pose,
    candidate_paths_scratch: Vec<String>,
    seen_paths_scratch: HashSet<String>,
    visited_tables_scratch: HashSet<usize>,

    // State transition tracking for InterruptOnDatabaseChange
    prev_core_state: Option<CoreMotionStateSnapshot>,
    last_interrupt_mode: MotionMatchingInterruptMode,
    last_active_candidate_names: Vec<String>,
    last_motion_context: Option<MotionMatchingQueryContext>,

    // Telemetry
    pub last_result: Option<PoseSearchResult>,
    pub did_jump_this_frame: bool,
    pub last_transition_blend_time: f32,
    recent_transitions: VecDeque<MotionMatchingTransitionLog>,
    max_transition_logs: usize,
}

impl MotionMatchingController {
    pub fn new(skeleton: Arc<DojoSkeleton>) -> Self {
        let bone_count = skeleton.bone_count();
        let mut bind_pose_cache = Pose::new(bone_count);
        bind_pose_cache.reset_to_bind_pose(&skeleton);
        bind_pose_cache.compute_component_space(&skeleton);

        Self {
            skeleton,
            trajectory_predictor: TrajectoryPredictor::default(),
            pose_history: PoseHistory::new(bone_count, 18),
            inertializer: PoseInertializer::new(bone_count),
            overrides: MotionMatchingRuntimeOverrides::default(),
            source_kind: MotionMatchingSourceKind::Database,
            source_path: String::new(),
            chooser_doc: None,
            chooser_table_map: HashMap::new(),
            indices_by_path: HashMap::new(),
            primary_database_path: String::new(),
            binding_cache: HashMap::new(),
            active_index: None,
            active_database_path: String::new(),
            active_database_tags: Vec::new(),
            active_clip: None,
            active_anim_path: String::new(),
            active_clip_looping: true,
            active_time: 0.0,
            prev_time: 0.0,
            active_pose_idx: None,
            wanted_play_rate: 1.0,
            elapsed_since_search: 999.0,
            jump_count: 0,
            transition_seq: 0,
            clock: 0.0,
            pose_history_by_db: HashMap::new(),
            last_query_vector: Vec::new(),
            query_vec_cache_by_schema: HashMap::new(),
            pca_query_scratch: vec![0.0; 64],
            knn_scratch: Vec::with_capacity(256),
            exclude_stamps: Vec::new(),
            exclude_stamp_gen: 0,
            target_pose_scratch: Pose::new(bone_count),
            bind_pose_cache,
            candidate_paths_scratch: Vec::new(),
            seen_paths_scratch: HashSet::new(),
            visited_tables_scratch: HashSet::new(),
            prev_core_state: None,
            last_interrupt_mode: MotionMatchingInterruptMode::DoNotInterrupt,
            last_active_candidate_names: Vec::new(),
            last_motion_context: None,
            last_result: None,
            did_jump_this_frame: false,
            last_transition_blend_time: 0.2,
            recent_transitions: VecDeque::with_capacity(24),
            max_transition_logs: 24,
        }
    }

    /// Mounts a single `PoseSearchIndex` (single-database mode).
    pub fn set_index(&mut self, index: Option<Arc<PoseSearchIndex>>, database_path: String) {
        self.source_kind = MotionMatchingSourceKind::Database;
        self.source_path = database_path.clone();
        self.chooser_doc = None;
        self.chooser_table_map.clear();
        self.indices_by_path.clear();
        self.query_vec_cache_by_schema.clear();
        self.binding_cache.clear();

        if let Some(idx) = index {
            let key = if !database_path.is_empty() {
                database_path
            } else if !idx.db_path.is_empty() {
                idx.db_path.clone()
            } else {
                idx.db_doc.name.clone()
            };
            self.ensure_pca_scratch(idx.pca.num_components);
            self.query_vec_cache_by_schema
                .insert(idx.schema.schema_key.clone(), vec![0.0; idx.schema.feature_dim]);
            self.last_query_vector = vec![0.0; idx.schema.feature_dim];
            self.active_database_tags = idx.db_doc.tags.clone();
            self.primary_database_path = key.clone();
            self.active_database_path = key.clone();
            self.active_index = Some(idx.clone());
            self.indices_by_path.insert(key, idx);
        } else {
            self.primary_database_path.clear();
            self.active_index = None;
            self.active_database_path.clear();
            self.active_database_tags.clear();
            self.last_query_vector.clear();
        }
        self.reset_state(None, None);
    }

    /// Mounts a compiled `ReadonlyMotionMatchingBundle` (single-DB or multi-DB Chooser).
    pub fn set_bundle(&mut self, bundle: &ReadonlyMotionMatchingBundle) {
        self.set_chooser_runtime(
            bundle.source_kind,
            bundle.source_path.clone(),
            bundle.chooser_doc.clone(),
            bundle.indices_by_path.clone(),
            bundle.primary_database_path.clone(),
        );
    }

    /// Mounts a multi-bucket Chooser runtime directly.
    pub fn set_chooser_runtime(
        &mut self,
        source_kind: MotionMatchingSourceKind,
        source_path: String,
        chooser_doc: Option<PoseSearchChooserDoc>,
        indices_by_path: HashMap<String, Arc<PoseSearchIndex>>,
        primary_database_path: String,
    ) {
        self.source_kind = source_kind;
        self.source_path = source_path;
        self.chooser_table_map = chooser_doc
            .as_ref()
            .map(build_chooser_table_map)
            .unwrap_or_default();
        self.chooser_doc = chooser_doc;
        self.indices_by_path = indices_by_path;
        self.primary_database_path = primary_database_path.clone();
        self.query_vec_cache_by_schema.clear();
        self.binding_cache.clear();

        let mut max_pca = 4usize;
        for idx in self.indices_by_path.values() {
            self.query_vec_cache_by_schema
                .entry(idx.schema.schema_key.clone())
                .or_insert_with(|| vec![0.0; idx.schema.feature_dim]);
            if idx.pca.num_components > max_pca {
                max_pca = idx.pca.num_components;
            }
        }
        self.ensure_pca_scratch(max_pca);

        let primary_cand = self.indices_by_path.get(&primary_database_path).cloned();
        let primary = primary_cand
            .as_ref()
            .filter(|i| i.pose_count > 0 && i.schema.feature_dim > 0)
            .cloned()
            .or_else(|| {
                self.indices_by_path
                    .values()
                    .find(|i| i.pose_count > 0 && i.schema.feature_dim > 0)
                    .cloned()
            })
            .or(primary_cand)
            .or_else(|| self.indices_by_path.values().next().cloned());

        if let Some(ref p) = primary {
            self.active_database_path = if !p.db_path.is_empty() {
                p.db_path.clone()
            } else {
                primary_database_path
            };
            self.active_database_tags = p.db_doc.tags.clone();
            self.last_query_vector = vec![0.0; p.schema.feature_dim];
        } else {
            self.active_database_path.clear();
            self.active_database_tags.clear();
            self.last_query_vector.clear();
        }
        self.active_index = primary;
        self.reset_state(None, None);
    }

    fn ensure_pca_scratch(&mut self, pca_components: usize) {
        let needed = pca_components.max(1);
        if self.pca_query_scratch.len() < needed {
            self.pca_query_scratch.resize(needed, 0.0);
        }
    }

    pub fn active_database_tags(&self) -> &[String] {
        &self.active_database_tags
    }

    pub fn active_database_path(&self) -> &str {
        if !self.active_database_path.is_empty() {
            &self.active_database_path
        } else {
            &self.source_path
        }
    }

    pub fn active_clip(&self) -> Option<&Arc<DanimClip>> {
        self.active_clip.as_ref()
    }

    pub fn active_time(&self) -> f32 {
        self.active_time
    }

    pub fn prev_time(&self) -> f32 {
        self.prev_time
    }

    pub fn last_query_vector(&self) -> &[f32] {
        &self.last_query_vector
    }

    /// The last valid match and its owning index, which may differ from the current playback DB.
    pub fn matched_pose(&self) -> Option<(&PoseSearchIndex, usize)> {
        let result = self.last_result.as_ref().filter(|result| result.valid)?;
        let index = self
            .active_index
            .as_deref()
            .filter(|index| index.db_path == result.database_path)
            .or_else(|| self.indices_by_path.get(&result.database_path).map(Arc::as_ref))?;
        (result.pose_idx < index.pose_count).then_some((index, result.pose_idx))
    }

    pub fn reset_state(&mut self, char_pos: Option<Vec3>, char_facing: Option<Quat>) {
        self.active_clip = None;
        self.active_anim_path.clear();
        self.active_time = 0.0;
        self.prev_time = 0.0;
        self.active_pose_idx = None;
        self.wanted_play_rate = 1.0;
        self.elapsed_since_search = 999.0;
        self.jump_count = 0;
        self.transition_seq = 0;
        self.clock = 0.0;
        self.last_result = None;
        self.did_jump_this_frame = false;
        self.last_transition_blend_time = 0.2;
        self.recent_transitions.clear();
        self.pose_history.reset();
        self.pose_history_by_db.clear();
        self.inertializer.reset();
        self.prev_core_state = None;
        self.last_interrupt_mode = MotionMatchingInterruptMode::DoNotInterrupt;
        self.last_active_candidate_names.clear();
        self.last_motion_context = None;

        if let Some(primary) = self.indices_by_path.get(&self.primary_database_path).cloned() {
            self.active_database_path = self.primary_database_path.clone();
            self.active_database_tags = primary.db_doc.tags.clone();
            self.active_index = Some(primary);
        }

        if let (Some(pos), Some(rot)) = (char_pos, char_facing) {
            self.trajectory_predictor.reset(pos, rot);
        }
    }

    fn effective_search_mode(&self, idx: Option<&PoseSearchIndex>) -> PoseSearchMode {
        self.overrides
            .search_mode
            .or_else(|| idx.map(|i| i.db_doc.search_mode))
            .or_else(|| self.active_index.as_ref().map(|i| i.db_doc.search_mode))
            .unwrap_or(PoseSearchMode::PcaKdtree)
    }

    fn effective_use_inertialization(&self, idx: Option<&PoseSearchIndex>) -> bool {
        self.overrides
            .use_inertialization
            .or_else(|| idx.map(|i| i.db_doc.use_inertialization))
            .or_else(|| self.active_index.as_ref().map(|i| i.db_doc.use_inertialization))
            .unwrap_or(true)
    }

    fn effective_blend_time(
        &self,
        target_idx: Option<&PoseSearchIndex>,
        ctx: Option<&MotionMatchingQueryContext>,
    ) -> f32 {
        let base = self
            .overrides
            .blend_time
            .or_else(|| target_idx.map(|i| i.db_doc.blend_time))
            .or_else(|| self.active_index.as_ref().map(|i| i.db_doc.blend_time))
            .unwrap_or(0.2);
        if let Some(c) = ctx {
            if c.just_landed_light || c.just_landed_heavy {
                return base.min(0.1);
            }
            if c.movement_mode == MotionMovementMode::InAir {
                return base.min(0.12);
            }
        }
        base
    }

    fn effective_continuing_bias(&self, idx: Option<&PoseSearchIndex>) -> f32 {
        self.overrides
            .continuing_pose_cost_bias
            .or_else(|| idx.map(|i| i.db_doc.continuing_pose_cost_bias))
            .or_else(|| {
                self.active_index
                    .as_ref()
                    .map(|i| i.db_doc.continuing_pose_cost_bias)
            })
            .unwrap_or(-0.01)
    }

    fn effective_reselect_history(&self, idx: Option<&PoseSearchIndex>) -> f32 {
        self.overrides
            .pose_reselect_history
            .or_else(|| idx.map(|i| i.db_doc.pose_reselect_history))
            .or_else(|| {
                self.active_index
                    .as_ref()
                    .map(|i| i.db_doc.pose_reselect_history)
            })
            .unwrap_or(0.3)
    }

    fn effective_search_throttle(&self, idx: Option<&PoseSearchIndex>) -> f32 {
        self.overrides
            .search_throttle_time
            .or_else(|| idx.map(|i| i.db_doc.search_throttle_time))
            .or_else(|| {
                self.active_index
                    .as_ref()
                    .map(|i| i.db_doc.search_throttle_time)
            })
            .unwrap_or(0.0)
    }

    fn update_per_db_pose_history(
        &mut self,
        dt: f32,
        max_history_time: f32,
        record: Option<(&str, usize)>,
    ) {
        if dt > 0.0 {
            for map in self.pose_history_by_db.values_mut() {
                map.retain(|_, age| {
                    *age += dt;
                    *age < max_history_time
                });
            }
        }
        if let Some((db_path, pose_idx)) = record {
            if !db_path.is_empty() && max_history_time > 0.0 {
                self.pose_history_by_db
                    .entry(db_path.to_string())
                    .or_default()
                    .insert(pose_idx, 0.0);
            }
        }
    }

    fn get_or_compile_binding<'a>(
        binding_cache: &'a mut HashMap<String, CompiledBinding>,
        skeleton: &DojoSkeleton,
        anim_path: &str,
        clip: &DanimClip,
    ) -> &'a CompiledBinding {
        if !binding_cache.contains_key(anim_path) {
            let compiled = skeleton.compile_binding(clip);
            binding_cache.insert(anim_path.to_string(), compiled);
        }
        &binding_cache[anim_path]
    }

    /// Steps Motion Matching for one simulation frame and writes evaluated `Pose` + `RootMotionDelta`.
    #[allow(clippy::too_many_arguments)]
    pub fn update(
        &mut self,
        dt: f32,
        char_pos: Vec3,
        char_facing: Quat,
        char_velocity: Vec3,
        desired_input_dir: Vec3,
        is_sprinting: bool,
        extract_root_motion: bool,
        out_pose: &mut Pose,
        motion_context: Option<&MotionMatchingQueryContext>,
        target_max_speed: Option<f32>,
        controller_yaw_rad: Option<f32>,
        is_grounded: bool,
        desired_facing_yaw_rad: Option<f32>,
    ) {
        self.did_jump_this_frame = false;

        if self.indices_by_path.is_empty() {
            out_pose.reset_to_bind_pose(&self.skeleton);
            return;
        }

        self.clock += dt.max(0.0);

        // 1) Update trajectory history + future movement prediction
        self.trajectory_predictor.update(
            dt,
            char_pos,
            char_facing,
            char_velocity,
            desired_input_dir,
            is_sprinting,
            target_max_speed,
            controller_yaw_rad,
            is_grounded,
            desired_facing_yaw_rad,
        );

        // 2) Advance currently playing clip time & pose cooldown history
        self.prev_time = self.active_time;
        if let Some(ref clip) = self.active_clip {
            if dt > 0.0 {
                self.active_time += dt * self.wanted_play_rate;
                let dur = clip.duration();
                if self.active_clip_looping && dur > 1e-4 {
                    self.active_time = self.active_time.rem_euclid(dur);
                } else {
                    self.active_time = self.active_time.min(dur);
                }
            }
        }

        let reselect_history = self.effective_reselect_history(None);
        if dt > 0.0 {
            self.pose_history
                .update_pose_indices_history(dt, reselect_history, None);
            self.update_per_db_pose_history(dt, reselect_history, None);
        }

        // 3) Evaluate Chooser (or single database) to determine candidate buckets this frame
        let effective_ctx: Option<MotionMatchingQueryContext> = motion_context.map(|mc| {
            let mut c = mc.clone();
            if c.current_database_tags.is_empty() && !self.active_database_tags.is_empty() {
                c.current_database_tags = self.active_database_tags.clone();
            }
            c
        });
        if let Some(ref c) = effective_ctx {
            self.last_motion_context = Some(c.clone());
        }

        let mut candidate_indices: Vec<Arc<PoseSearchIndex>> = Vec::new();
        if let (Some(ref chooser), Some(ref ctx)) = (&self.chooser_doc, &effective_ctx) {
            evaluate_motion_chooser_with_scratch(
                chooser,
                ctx,
                &self.chooser_table_map,
                &mut self.candidate_paths_scratch,
                &mut self.seen_paths_scratch,
                &mut self.visited_tables_scratch,
            );
            for p in &self.candidate_paths_scratch {
                if let Some(idx) = self.indices_by_path.get(p) {
                    if idx.pose_count > 0 && idx.schema.feature_dim > 0 {
                        candidate_indices.push(idx.clone());
                    }
                }
            }
        }

        // Fallback to primary, active, or any valid non-empty index
        if candidate_indices.is_empty() {
            let fallback = self
                .indices_by_path
                .get(&self.primary_database_path)
                .filter(|i| i.pose_count > 0 && i.schema.feature_dim > 0)
                .cloned()
                .or_else(|| {
                    self.active_index
                        .as_ref()
                        .filter(|i| i.pose_count > 0 && i.schema.feature_dim > 0)
                        .cloned()
                })
                .or_else(|| {
                    self.indices_by_path
                        .values()
                        .find(|i| i.pose_count > 0 && i.schema.feature_dim > 0)
                        .cloned()
                });
            if let Some(fb) = fallback {
                candidate_indices.push(fb);
            }
        }

        if candidate_indices.is_empty() {
            out_pose.reset_to_bind_pose(&self.skeleton);
            return;
        }

        self.last_active_candidate_names = candidate_indices
            .iter()
            .map(|i| i.db_doc.name.clone())
            .collect();

        // 4) Determine InterruptMode (GASP Get_MMInterruptMode)
        let active_db_in_candidates = self
            .active_index
            .as_ref()
            .map(|act| candidate_indices.iter().any(|c| Arc::ptr_eq(c, act)))
            .unwrap_or(false);

        let core_state_changed = match (&effective_ctx, self.prev_core_state) {
            (Some(c), Some(prev)) => {
                c.movement_mode != prev.movement_mode
                    || c.stance != prev.stance
                    || c.movement_state != prev.movement_state
                    || c.gait != prev.gait
            }
            _ => false,
        };

        let urgent_trigger = effective_ctx
            .as_ref()
            .map(|c| {
                c.just_landed_light
                    || c.just_landed_heavy
                    || c.movement_mode == MotionMovementMode::InAir
            })
            .unwrap_or(false);

        let interrupt_mode = if core_state_changed || (!active_db_in_candidates && urgent_trigger) {
            MotionMatchingInterruptMode::InterruptOnDatabaseChange
        } else {
            MotionMatchingInterruptMode::DoNotInterrupt
        };
        self.last_interrupt_mode = interrupt_mode;

        if let Some(ref c) = effective_ctx {
            self.prev_core_state = Some(CoreMotionStateSnapshot {
                movement_mode: c.movement_mode,
                stance: c.stance,
                movement_state: c.movement_state,
                gait: c.gait,
            });
        }

        // 5) Locate continuing pose index in currently playing database
        let continuing_idx = self.active_index.clone();
        let continuing_pose_idx = match (&continuing_idx, self.active_anim_path.is_empty()) {
            (Some(idx), false) => {
                idx.find_pose_index_for_clip_time(&self.active_anim_path, self.active_time)
            }
            _ => None,
        };

        let force_interrupt = interrupt_mode
            == MotionMatchingInterruptMode::InterruptOnDatabaseChange
            && !active_db_in_candidates;
        let allow_continuing_pose = !force_interrupt && continuing_pose_idx.is_some();

        // 6) Determine if we should perform a search this frame
        self.elapsed_since_search += dt;
        let throttle = self.effective_search_throttle(continuing_idx.as_deref());
        let active_exclude_end = continuing_idx
            .as_ref()
            .map(|i| i.db_doc.exclude_from_database_end)
            .unwrap_or(-0.3);
        let clip_near_end = self.active_clip.as_ref().is_some_and(|clip| {
            !self.active_clip_looping
                && self.active_time >= clip.duration() + active_exclude_end.min(-0.05)
        });

        let force_search = self.active_clip.is_none()
            || continuing_pose_idx.is_none()
            || force_interrupt
            || clip_near_end;
        let should_search = force_search || (dt > 0.0 && self.elapsed_since_search >= throttle);

        if should_search {
            self.elapsed_since_search = 0.0;

            let (mut result, winner_index, winner_query_vec) = self.perform_joint_search(
                &candidate_indices,
                continuing_idx.as_ref(),
                continuing_pose_idx,
                allow_continuing_pose,
                char_pos,
                char_facing,
            );

            if result.valid {
                if let Some(winner_idx) = winner_index {
                    self.last_query_vector = winner_query_vec;

                    let switched_db = self
                        .active_index
                        .as_ref()
                        .map(|a| !Arc::ptr_eq(a, &winner_idx))
                        .unwrap_or(true);
                    let jumped = !result.is_continuing_pose
                        && (switched_db
                            || result.anim_path != self.active_anim_path
                            || (result.asset_time - self.active_time).abs() > 1e-3);

                    // Dynamic PlayRate speed-ratio warping
                    if self.overrides.enable_play_rate_warping {
                        let [min_rate, max_rate] = winner_idx.db_doc.play_rate_range;
                        if max_rate > min_rate + 1e-4 {
                            let pose_slice = winner_idx.pose_vector_slice(result.pose_idx);
                            let raw_ratio = estimate_trajectory_speed_ratio(
                                &winner_idx.schema,
                                &self.last_query_vector,
                                pose_slice,
                            );
                            self.wanted_play_rate = raw_ratio.clamp(min_rate, max_rate);
                        } else {
                            self.wanted_play_rate = min_rate;
                        }
                    } else {
                        self.wanted_play_rate = 1.0;
                    }
                    result.wanted_play_rate = self.wanted_play_rate;

                    if jumped {
                        let prev_clip_name = self
                            .active_clip
                            .as_ref()
                            .map(|c| c.doc.name.clone())
                            .unwrap_or_else(|| "-".to_string());
                        let prev_db_name = self
                            .active_index
                            .as_ref()
                            .map(|i| i.db_doc.name.clone())
                            .unwrap_or_else(|| "-".to_string());
                        let prev_clip_time = self.active_time;

                        if let Some(next_clip) =
                            winner_idx.clips_by_anim_path.get(&result.anim_path).cloned()
                        {
                            let binding = Self::get_or_compile_binding(
                                &mut self.binding_cache,
                                &self.skeleton,
                                &result.anim_path,
                                &next_clip,
                            );
                            self.target_pose_scratch.sample_clip_with_root_motion(
                                &next_clip,
                                binding,
                                &self.skeleton,
                                result.asset_time,
                                result.asset_time,
                                extract_root_motion,
                            );

                            let use_inertial =
                                self.effective_use_inertialization(Some(&winner_idx));
                            let blend_time = self.effective_blend_time(
                                Some(&winner_idx),
                                effective_ctx.as_ref(),
                            );
                            self.inertializer.trigger_transition(
                                &self.target_pose_scratch,
                                blend_time,
                                use_inertial,
                            );
                            self.did_jump_this_frame = true;
                            self.last_transition_blend_time = blend_time;

                            if let Some(prev_pose_idx) = self.active_pose_idx {
                                if reselect_history > 0.0 {
                                    self.pose_history.update_pose_indices_history(
                                        0.0,
                                        reselect_history,
                                        Some(prev_pose_idx),
                                    );
                                    let prev_db_path = self.active_database_path.clone();
                                    self.update_per_db_pose_history(
                                        0.0,
                                        reselect_history,
                                        Some((&prev_db_path, prev_pose_idx)),
                                    );
                                }
                            }

                            let win_asset = winner_idx.assets.get(result.index_asset_idx);
                            let next_looping =
                                win_asset.map(|a| a.looping).unwrap_or(next_clip.looping);

                            self.active_database_path = if !winner_idx.db_path.is_empty() {
                                winner_idx.db_path.clone()
                            } else {
                                winner_idx.db_doc.name.clone()
                            };
                            self.active_database_tags = winner_idx.db_doc.tags.clone();
                            self.active_index = Some(winner_idx.clone());
                            self.active_clip = Some(next_clip.clone());
                            self.active_clip_looping = next_looping;
                            self.active_anim_path = result.anim_path.clone();
                            self.prev_time = result.asset_time;

                            if dt > 0.0 {
                                let mut next_t = result.asset_time + dt * self.wanted_play_rate;
                                let dur = next_clip.duration();
                                if next_looping && dur > 1e-4 {
                                    next_t = next_t.rem_euclid(dur);
                                } else {
                                    next_t = next_t.min(dur);
                                }
                                self.active_time = next_t;
                            } else {
                                self.active_time = result.asset_time;
                            }
                            self.active_pose_idx = Some(result.pose_idx);
                            self.jump_count += 1;
                            self.transition_seq += 1;

                            self.recent_transitions.push_front(MotionMatchingTransitionLog {
                                id: self.transition_seq,
                                timestamp: self.clock,
                                from_clip: prev_clip_name,
                                from_time: prev_clip_time,
                                to_clip: next_clip.doc.name.clone(),
                                to_time: result.asset_time,
                                pose_idx: result.pose_idx,
                                total_cost: result.cost.total_cost,
                                blend_mode: if use_inertial {
                                    "inertialization".to_string()
                                } else {
                                    "crossfade".to_string()
                                },
                                from_database: prev_db_name,
                                to_database: winner_idx.db_doc.name.clone(),
                                interrupt_mode,
                            });
                            if self.recent_transitions.len() > self.max_transition_logs {
                                self.recent_transitions.pop_back();
                            }
                        }
                    } else {
                        self.active_pose_idx = Some(result.pose_idx);
                    }
                }
            }
            self.last_result = Some(result);
        }

        // 7) Sample active clip into out_pose with exact root motion delta
        if let Some(ref clip) = self.active_clip {
            let binding = Self::get_or_compile_binding(
                &mut self.binding_cache,
                &self.skeleton,
                &self.active_anim_path,
                clip,
            );
            out_pose.sample_clip_with_root_motion_loop(
                clip,
                binding,
                &self.skeleton,
                self.prev_time,
                self.active_time,
                extract_root_motion,
                self.active_clip_looping,
            );
        } else {
            out_pose.reset_to_bind_pose(&self.skeleton);
        }

        // 8) Apply C2 Inertialization / Crossfade & record pose for velocity continuity
        self.inertializer.apply_and_record(dt, out_pose);

        // 9) Compute component space & record PoseHistory for UseCharacterPose queries
        out_pose.compute_component_space(&self.skeleton);
        self.pose_history
            .record_pose(dt, out_pose, &self.skeleton, char_pos, char_facing);
    }

    /// Assembles runtime Query Feature Vector for a specific `CompiledSchema`.
    #[allow(clippy::too_many_arguments)]
    fn build_query_vector_for_schema(
        schema: &CompiledSchema,
        out_vec: &mut [f32],
        trajectory_predictor: &TrajectoryPredictor,
        pose_history: &PoseHistory,
        bind_pose_cache: &Pose,
        skeleton: &DojoSkeleton,
        char_pos: Vec3,
        char_facing: Quat,
        continuing_idx: Option<&Arc<PoseSearchIndex>>,
        continuing_pose_idx: Option<usize>,
    ) {
        let inv_root_quat = char_facing.inverse();

        let continuing_slice = match (continuing_idx, continuing_pose_idx) {
            (Some(c_idx), Some(p_idx))
                if c_idx.schema.schema_key == schema.schema_key && p_idx < c_idx.pose_count =>
            {
                Some(c_idx.pose_vector_slice(p_idx))
            }
            _ => None,
        };

        let vel_delta = 1.0 / (schema.sample_rate.max(10) as f32);

        for ch in &schema.channels {
            let off = ch.offset;
            match ch.source {
                FeatureSource::Trajectory => {
                    let t_off = ch.sample_time_offset;
                    match ch.kind {
                        FeatureKind::Position => {
                            let (sample_pos, _) =
                                trajectory_predictor.get_sample_at_time(t_off, true);
                            let local = inv_root_quat * (sample_pos - char_pos);
                            encode_feature_vec3(
                                out_vec,
                                off,
                                local,
                                ch.strip_y,
                                if ch.normalize {
                                    FeatureNormalizeMode::Unit
                                } else {
                                    FeatureNormalizeMode::None
                                },
                            );
                        }
                        FeatureKind::Velocity => {
                            let sample_vel =
                                trajectory_predictor.get_velocity_at_time(t_off, vel_delta);
                            let local = inv_root_quat * sample_vel;
                            encode_feature_vec3(
                                out_vec,
                                off,
                                local,
                                ch.strip_y,
                                if ch.normalize {
                                    FeatureNormalizeMode::ClampUnit
                                } else {
                                    FeatureNormalizeMode::None
                                },
                            );
                        }
                        FeatureKind::Heading => {
                            let (_, sample_facing) =
                                trajectory_predictor.get_sample_at_time(t_off, true);
                            let rel_quat = (inv_root_quat * sample_facing).normalize();
                            let axis_v = ch.heading_axis.rotate_by(rel_quat);
                            encode_feature_vec3(
                                out_vec,
                                off,
                                axis_v,
                                ch.strip_y,
                                FeatureNormalizeMode::Unit,
                            );
                        }
                    }
                }
                FeatureSource::Bone => {
                    if ch.input_query_pose == PoseSearchInputQueryPose::UseContinuingPose {
                        if let Some(c_slice) = continuing_slice {
                            out_vec[off..off + ch.cardinality]
                                .copy_from_slice(&c_slice[off..off + ch.cardinality]);
                            continue;
                        }
                    }

                    let Some(bone_idx) = skeleton.find_bone_index(&ch.bone_name) else {
                        for k in 0..ch.cardinality {
                            out_vec[off + k] = 0.0;
                        }
                        continue;
                    };

                    if !pose_history.has_history() {
                        if let Some(c_slice) = continuing_slice {
                            out_vec[off..off + ch.cardinality]
                                .copy_from_slice(&c_slice[off..off + ch.cardinality]);
                        } else if ch.kind == FeatureKind::Position {
                            let bp = bind_pose_cache.component_position(bone_idx);
                            encode_feature_vec3(
                                out_vec,
                                off,
                                bp,
                                ch.strip_y,
                                if ch.normalize {
                                    FeatureNormalizeMode::Unit
                                } else {
                                    FeatureNormalizeMode::None
                                },
                            );
                        } else if ch.kind == FeatureKind::Heading {
                            let brot = bind_pose_cache.component_rotation(bone_idx);
                            let axis_v = ch.heading_axis.rotate_by(brot);
                            encode_feature_vec3(
                                out_vec,
                                off,
                                axis_v,
                                ch.strip_y,
                                FeatureNormalizeMode::Unit,
                            );
                        } else {
                            for k in 0..ch.cardinality {
                                out_vec[off + k] = 0.0;
                            }
                        }
                        continue;
                    }

                    match ch.kind {
                        FeatureKind::Position => {
                            let (bp, _) = pose_history
                                .get_bone_component_transform(bone_idx, ch.sample_time_offset)
                                .unwrap_or((Vec3::ZERO, Quat::IDENTITY));
                            encode_feature_vec3(
                                out_vec,
                                off,
                                bp,
                                ch.strip_y,
                                if ch.normalize {
                                    FeatureNormalizeMode::Unit
                                } else {
                                    FeatureNormalizeMode::None
                                },
                            );
                        }
                        FeatureKind::Velocity => {
                            let bv = pose_history
                                .get_bone_velocity(bone_idx, ch.use_character_space_velocities)
                                .unwrap_or(Vec3::ZERO);
                            encode_feature_vec3(
                                out_vec,
                                off,
                                bv,
                                ch.strip_y,
                                if ch.normalize {
                                    FeatureNormalizeMode::ClampUnit
                                } else {
                                    FeatureNormalizeMode::None
                                },
                            );
                        }
                        FeatureKind::Heading => {
                            let (_, brot) = pose_history
                                .get_bone_component_transform(bone_idx, ch.sample_time_offset)
                                .unwrap_or((Vec3::ZERO, Quat::IDENTITY));
                            let axis_v = ch.heading_axis.rotate_by(brot);
                            encode_feature_vec3(
                                out_vec,
                                off,
                                axis_v,
                                ch.strip_y,
                                FeatureNormalizeMode::Unit,
                            );
                        }
                    }
                }
            }
        }
    }

    fn ensure_query_vector_built(
        &mut self,
        schema: &CompiledSchema,
        built_schemas: &mut HashSet<String>,
        char_pos: Vec3,
        char_facing: Quat,
        continuing_idx: Option<&Arc<PoseSearchIndex>>,
        continuing_pose_idx: Option<usize>,
    ) {
        let key = &schema.schema_key;
        let entry = self
            .query_vec_cache_by_schema
            .entry(key.clone())
            .or_insert_with(|| vec![0.0; schema.feature_dim]);
        if entry.len() != schema.feature_dim {
            entry.resize(schema.feature_dim, 0.0);
        }
        if !built_schemas.contains(key) {
            Self::build_query_vector_for_schema(
                schema,
                entry,
                &self.trajectory_predictor,
                &self.pose_history,
                &self.bind_pose_cache,
                &self.skeleton,
                char_pos,
                char_facing,
                continuing_idx,
                continuing_pose_idx,
            );
            built_schemas.insert(key.clone());
        }
    }

    fn begin_exclude_stamp(&mut self, pose_count: usize) -> u32 {
        if self.exclude_stamps.len() < pose_count {
            self.exclude_stamps.resize(pose_count, 0);
        }
        self.exclude_stamp_gen = self.exclude_stamp_gen.wrapping_add(1);
        if self.exclude_stamp_gen == 0 {
            self.exclude_stamps.fill(0);
            self.exclude_stamp_gen = 1;
        }
        self.exclude_stamp_gen
    }

    /// Executes joint search across all active candidate databases + optional Continuing Pose.
    #[allow(clippy::too_many_arguments)]
    fn perform_joint_search(
        &mut self,
        candidates: &[Arc<PoseSearchIndex>],
        continuing_idx: Option<&Arc<PoseSearchIndex>>,
        continuing_pose_idx: Option<usize>,
        allow_continuing_pose: bool,
        char_pos: Vec3,
        char_facing: Quat,
    ) -> (PoseSearchResult, Option<Arc<PoseSearchIndex>>, Vec<f32>) {
        #[cfg(not(target_arch = "wasm32"))]
        let t_start = std::time::Instant::now();

        let mut built_schemas: HashSet<String> = HashSet::new();

        let mut best_index: Option<Arc<PoseSearchIndex>> = None;
        let mut best_schema_key = String::new();
        let mut best_pose_idx: Option<usize> = None;
        let mut best_total_cost = f32::INFINITY;
        let mut best_dissim = f32::INFINITY;
        let mut best_notify_cost = 0.0_f32;
        let mut best_continuing_addend = 0.0_f32;
        let mut best_is_continuing = false;
        let mut best_pose_pos_in_knn: i32 = -1;
        let mut candidates_evaluated = 0usize;

        // 1) Evaluate Continuing Pose first (when allowed by InterruptMode)
        if allow_continuing_pose {
            if let (Some(c_idx), Some(p_idx)) = (continuing_idx, continuing_pose_idx) {
                if p_idx < c_idx.pose_count {
                    self.ensure_query_vector_built(
                        &c_idx.schema,
                        &mut built_schemas,
                        char_pos,
                        char_facing,
                        continuing_idx,
                        continuing_pose_idx,
                    );
                    let q_vec = &self.query_vec_cache_by_schema[&c_idx.schema.schema_key];
                    let cont_bias = self.effective_continuing_bias(Some(c_idx));
                    let meta = &c_idx.pose_meta[p_idx];
                    let dissim = c_idx.compare_pose_to_query(p_idx, q_vec);
                    let total = dissim + meta.cost_bias + cont_bias;

                    best_index = Some(c_idx.clone());
                    best_schema_key = c_idx.schema.schema_key.clone();
                    best_pose_idx = Some(p_idx);
                    best_total_cost = total;
                    best_dissim = dissim;
                    best_notify_cost = meta.cost_bias;
                    best_continuing_addend = cont_bias;
                    best_is_continuing = true;
                    candidates_evaluated += 1;
                }
            }
        }

        // 2) Jointly search all candidate buckets returned by Chooser
        for idx in candidates {
            if idx.pose_count == 0 || idx.schema.feature_dim == 0 {
                continue;
            }

            let db_key = if !idx.db_path.is_empty() {
                idx.db_path.clone()
            } else {
                idx.db_doc.name.clone()
            };

            self.ensure_query_vector_built(
                &idx.schema,
                &mut built_schemas,
                char_pos,
                char_facing,
                continuing_idx,
                continuing_pose_idx,
            );

            // Build zero-allocation NonSelectable stamp filter for this database
            let stamp = self.begin_exclude_stamp(idx.pose_count);
            if let Some(db_hist) = self.pose_history_by_db.get(&db_key) {
                for &hist_p in db_hist.keys() {
                    if hist_p < idx.pose_count {
                        self.exclude_stamps[hist_p] = stamp;
                    }
                }
            }

            if let (Some(c_idx), Some(cont_p)) = (continuing_idx, continuing_pose_idx) {
                if Arc::ptr_eq(idx, c_idx) && cont_p < idx.pose_count {
                    self.exclude_stamps[cont_p] = stamp;
                    let cont_meta = &idx.pose_meta[cont_p];
                    if let Some(cont_asset) = idx.assets.get(cont_meta.index_asset_idx) {
                        if cont_asset.disable_reselection {
                            for p in 0..cont_asset.pose_count {
                                let pi = cont_asset.first_pose_idx + p;
                                if pi < idx.pose_count {
                                    self.exclude_stamps[pi] = stamp;
                                }
                            }
                        } else {
                            let [min_jump, max_jump] = idx.db_doc.pose_jump_threshold_time;
                            if max_jump > min_jump && cont_asset.pose_count > 0 {
                                let sr = idx.schema.sample_rate as f32;
                                let start_off = (min_jump * sr).floor() as isize;
                                let end_off = (max_jump * sr).ceil() as isize;
                                let rel_cont = (cont_p - cont_asset.first_pose_idx) as isize;
                                let pc = cont_asset.pose_count as isize;
                                for off in start_off..=end_off {
                                    let target_rel = rel_cont + off;
                                    if cont_asset.looping {
                                        let wrapped = target_rel.rem_euclid(pc) as usize;
                                        let pi = cont_asset.first_pose_idx + wrapped;
                                        if pi < idx.pose_count {
                                            self.exclude_stamps[pi] = stamp;
                                        }
                                    } else if target_rel >= 0 && target_rel < pc {
                                        let pi = cont_asset.first_pose_idx + target_rel as usize;
                                        if pi < idx.pose_count {
                                            self.exclude_stamps[pi] = stamp;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let search_mode = self.effective_search_mode(Some(idx));
            let pca_k = idx.pca.num_components;
            let schema_key = idx.schema.schema_key.clone();

            if search_mode == PoseSearchMode::PcaKdtree && idx.kd_tree.point_count() > 0 && pca_k > 0
            {
                self.ensure_pca_scratch(pca_k);
                let q_vec = &self.query_vec_cache_by_schema[&schema_key];
                idx.project_query_to_pca(q_vec, &mut self.pca_query_scratch[..pca_k]);
                let k = idx
                    .db_doc
                    .kd_tree_query_num_neighbors
                    .clamp(1, idx.pose_count);

                let stamps_ref = &self.exclude_stamps;
                idx.kd_tree.knn_search_into(
                    &idx.pca_features,
                    &self.pca_query_scratch[..pca_k],
                    k,
                    |p| stamps_ref[p] == stamp,
                    &mut self.knn_scratch,
                );

                for (ni, &(pose_idx, _)) in self.knn_scratch.iter().enumerate() {
                    let meta = &idx.pose_meta[pose_idx];
                    if meta.block_transition {
                        continue;
                    }
                    let dissim = idx.compare_pose_to_query(pose_idx, q_vec);
                    let total = dissim + meta.cost_bias;
                    candidates_evaluated += 1;

                    if total < best_total_cost {
                        best_index = Some(idx.clone());
                        best_schema_key = schema_key.clone();
                        best_pose_idx = Some(pose_idx);
                        best_total_cost = total;
                        best_dissim = dissim;
                        best_notify_cost = meta.cost_bias;
                        best_continuing_addend = 0.0;
                        best_is_continuing = false;
                        best_pose_pos_in_knn = ni as i32;
                    }
                }
            } else {
                let q_vec = &self.query_vec_cache_by_schema[&schema_key];
                for pose_idx in 0..idx.pose_count {
                    if self.exclude_stamps[pose_idx] == stamp {
                        continue;
                    }
                    let meta = &idx.pose_meta[pose_idx];
                    if meta.block_transition {
                        continue;
                    }
                    let dissim = idx.compare_pose_to_query(pose_idx, q_vec);
                    let total = dissim + meta.cost_bias;
                    candidates_evaluated += 1;

                    if total < best_total_cost {
                        best_index = Some(idx.clone());
                        best_schema_key = schema_key.clone();
                        best_pose_idx = Some(pose_idx);
                        best_total_cost = total;
                        best_dissim = dissim;
                        best_notify_cost = meta.cost_bias;
                        best_continuing_addend = 0.0;
                        best_is_continuing = false;
                        best_pose_pos_in_knn = -1;
                    }
                }
            }
        }

        // Fallback if every pose across all candidate buckets was filtered out
        if (best_pose_idx.is_none() || best_index.is_none()) && !candidates.is_empty() {
            let fb = &candidates[0];
            if fb.pose_count > 0 {
                self.ensure_query_vector_built(
                    &fb.schema,
                    &mut built_schemas,
                    char_pos,
                    char_facing,
                    continuing_idx,
                    continuing_pose_idx,
                );
                let q_vec = &self.query_vec_cache_by_schema[&fb.schema.schema_key];
                let meta = &fb.pose_meta[0];
                best_dissim = fb.compare_pose_to_query(0, q_vec);
                best_notify_cost = meta.cost_bias;
                best_total_cost = best_dissim + best_notify_cost;
                best_continuing_addend = 0.0;
                best_is_continuing = false;
                best_pose_idx = Some(0);
                best_schema_key = fb.schema.schema_key.clone();
                best_index = Some(fb.clone());
            }
        }

        #[cfg(not(target_arch = "wasm32"))]
        let search_time_ms = t_start.elapsed().as_secs_f64() * 1000.0;
        #[cfg(target_arch = "wasm32")]
        let search_time_ms = 0.0;

        let (Some(win_idx), Some(win_pose_idx)) = (best_index, best_pose_idx) else {
            return (
                PoseSearchResult {
                    valid: false,
                    pose_idx: 0,
                    index_asset_idx: 0,
                    source_asset_idx: 0,
                    anim_path: String::new(),
                    clip_name: String::new(),
                    asset_time: 0.0,
                    cost: PoseSearchCost {
                        total_cost: f32::INFINITY,
                        dissimilarity_cost: f32::INFINITY,
                        notify_cost_addend: 0.0,
                        continuing_pose_cost_addend: 0.0,
                    },
                    is_continuing_pose: false,
                    wanted_play_rate: 1.0,
                    search_time_ms,
                    candidates_evaluated,
                    best_pose_pos_in_knn: -1,
                    channel_costs: Vec::new(),
                    database_path: String::new(),
                    database_name: String::new(),
                    database_tags: Vec::new(),
                },
                None,
                self.last_query_vector.clone(),
            );
        };

        let win_q_vec = self
            .query_vec_cache_by_schema
            .get(&best_schema_key)
            .cloned()
            .unwrap_or_default();
        let win_meta = &win_idx.pose_meta[win_pose_idx];
        let channel_costs = win_idx.compute_channel_costs(win_pose_idx, &win_q_vec);

        let result = PoseSearchResult {
            valid: true,
            pose_idx: win_pose_idx,
            index_asset_idx: win_meta.index_asset_idx,
            source_asset_idx: win_meta.source_asset_idx,
            anim_path: win_meta.anim_path.clone(),
            clip_name: win_meta.clip_name.clone(),
            asset_time: if best_is_continuing {
                self.active_time
            } else {
                win_meta.sample_time
            },
            cost: PoseSearchCost {
                total_cost: best_total_cost,
                dissimilarity_cost: best_dissim,
                notify_cost_addend: best_notify_cost,
                continuing_pose_cost_addend: best_continuing_addend,
            },
            is_continuing_pose: best_is_continuing,
            wanted_play_rate: self.wanted_play_rate,
            search_time_ms,
            candidates_evaluated,
            best_pose_pos_in_knn,
            channel_costs,
            database_path: win_idx.db_path.clone(),
            database_name: win_idx.db_doc.name.clone(),
            database_tags: win_idx.db_doc.tags.clone(),
        };

        (result, Some(win_idx), win_q_vec)
    }

    /// Exports the full Motion Matching telemetry snapshot for Editor HUD / Inspector / Debugger.
    pub fn get_debug_snapshot(&self, active: bool) -> MotionMatchingDebugSnapshot {
        let idx = self.active_index.as_deref();
        let res = self.last_result.as_ref();
        let use_inertial = self.effective_use_inertialization(idx);

        let (total_poses, total_assets) = if self.source_kind == MotionMatchingSourceKind::Chooser {
            (
                self.indices_by_path.values().map(|d| d.stats.total_poses).sum(),
                self.indices_by_path.values().map(|d| d.stats.active_assets).sum(),
            )
        } else if let Some(i) = idx {
            (i.stats.total_poses, i.stats.active_assets)
        } else {
            (0, 0)
        };

        let database_name = if self.source_kind == MotionMatchingSourceKind::Chooser {
            if let Some(ref c) = self.chooser_doc {
                format!("{} ({} buckets)", c.name, self.indices_by_path.len())
            } else {
                "Chooser".to_string()
            }
        } else {
            idx.map(|i| i.db_doc.name.clone())
                .unwrap_or_else(|| "No Database".to_string())
        };

        let motion_context = self.last_motion_context.as_ref().map(|c| {
            let mut copy = c.clone();
            copy.current_database_tags = self.active_database_tags.clone();
            copy
        });

        MotionMatchingDebugSnapshot {
            active: active && !self.indices_by_path.is_empty(),
            source_kind: self.source_kind,
            source_path: self.source_path.clone(),
            chooser_name: self
                .chooser_doc
                .as_ref()
                .map(|c| c.name.clone())
                .unwrap_or_default(),
            active_candidate_databases: self.last_active_candidate_names.clone(),
            winning_database_path: self.active_database_path.clone(),
            winning_database_name: idx
                .map(|i| i.db_doc.name.clone())
                .unwrap_or_else(|| "No Database".to_string()),
            winning_database_tags: self.active_database_tags.clone(),
            interrupt_mode: self.last_interrupt_mode,
            motion_context,
            database_path: if !self.source_path.is_empty() {
                self.source_path.clone()
            } else {
                self.active_database_path.clone()
            },
            database_name,
            schema_path: idx.map(|i| i.db_doc.schema_path.clone()).unwrap_or_default(),
            schema_name: idx
                .map(|i| i.schema.name.clone())
                .unwrap_or_else(|| "-".to_string()),
            search_mode: self.effective_search_mode(idx),
            drive_mode: self.overrides.drive_mode,
            blend_mode: if use_inertial {
                "inertialization".to_string()
            } else {
                "crossfade".to_string()
            },
            blend_time: self.effective_blend_time(idx, self.last_motion_context.as_ref()),
            blend_remaining: self.inertializer.remaining_time(),
            continuing_pose_cost_bias: self.effective_continuing_bias(idx),
            pose_reselect_history: self.effective_reselect_history(idx),
            search_throttle_time: self.effective_search_throttle(idx),
            enable_play_rate_warping: self.overrides.enable_play_rate_warping,
            total_poses,
            total_assets,
            cardinality: idx.map(|i| i.stats.cardinality).unwrap_or(0),
            pca_components: idx.map(|i| i.stats.pca_components).unwrap_or(0),
            pca_explained_variance: idx.map(|i| i.stats.pca_explained_variance).unwrap_or(0.0),
            current_clip_name: self
                .active_clip
                .as_ref()
                .map(|c| c.doc.name.clone())
                .unwrap_or_else(|| "-".to_string()),
            current_anim_path: self.active_anim_path.clone(),
            current_time: self.active_time,
            current_pose_idx: self.active_pose_idx.map(|p| p as i32).unwrap_or(-1),
            is_continuing_pose: res.map(|r| r.is_continuing_pose).unwrap_or(false),
            wanted_play_rate: self.wanted_play_rate,
            total_cost: res.filter(|r| r.valid).map(|r| r.cost.total_cost).unwrap_or(0.0),
            dissimilarity_cost: res
                .filter(|r| r.valid)
                .map(|r| r.cost.dissimilarity_cost)
                .unwrap_or(0.0),
            continuing_cost_addend: res
                .filter(|r| r.valid)
                .map(|r| r.cost.continuing_pose_cost_addend)
                .unwrap_or(0.0),
            notify_cost_addend: res
                .filter(|r| r.valid)
                .map(|r| r.cost.notify_cost_addend)
                .unwrap_or(0.0),
            search_time_ms: res.map(|r| r.search_time_ms).unwrap_or(0.0),
            candidates_evaluated: res.map(|r| r.candidates_evaluated).unwrap_or(0),
            best_pose_pos_in_knn: res.map(|r| r.best_pose_pos_in_knn).unwrap_or(-1),
            jump_count: self.jump_count,
            channel_costs: res.map(|r| r.channel_costs.clone()).unwrap_or_default(),
            recent_transitions: self.recent_transitions.iter().cloned().collect(),
        }
    }
}
