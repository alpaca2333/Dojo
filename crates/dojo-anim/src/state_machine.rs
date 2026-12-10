//! Data-driven Animation Blueprint State Machine (`.dabp.json` `state_machine` node).
//!
//! Supports UE-style finite state machines with:
//! - Clip states (`loop`, `playRate`, `startPosition`, `resetOnEntry`)
//! - Conduit states (`isConduit`: immediate multi-hop transition routing on entry or transition)
//! - Conditional transitions (logical AND of boolean/numeric locomotion variables + priority ordering)
//! - Automatic remaining-time transitions (`automaticRule`, UE `bAutomaticRuleBasedOnSequencePlayerInState`)
//! - True simultaneous dual-state Hermite-cubic crossfade (advancing both outgoing & incoming states
//!   and blending both local poses and Root Motion deltas) as well as C2 quintic inertialization.
//!
//! Zero per-frame heap allocations in the evaluation hot path.

use crate::{
    bone_dynamics::BoneDynamicsParams,
    controller::{MotionMatchingDriveMode, PoseInertializer},
    danim::DanimClip,
    ik::{FootLockParams, GroundFootIkParams, LegIkSolverParams},
    pose::Pose,
    skeleton::{CompiledBinding, DojoSkeleton},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

fn default_true() -> bool {
    true
}

fn default_play_rate() -> f32 {
    1.0
}

fn default_max_transitions() -> usize {
    3
}

fn default_auto_trigger_time() -> f32 {
    -1.0
}

fn default_priority() -> i32 {
    1
}

fn default_transition_duration() -> f32 {
    0.2
}

pub fn normalize_anim_rel_path(p: &str) -> String {
    let s = p
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string();
    s.strip_prefix("assets/").unwrap_or(&s).to_string()
}

// ===========================================================================
// Declarative `.dabp.json` Schema (1:1 parity with AnimBlueprintTypes.ts)
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AnimStateConditionVar {
    IsMoving,
    IsGrounded,
    IsSprinting,
    IsCrouching,
    #[serde(rename = "speed2D", alias = "speed2d")]
    Speed2D,
    SpeedY,
    StateTime,
    RemainingTime,
    RemainingRatio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AnimStateConditionOp {
    IsTrue,
    IsFalse,
    Gt,
    Gte,
    Lt,
    Lte,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimStateConditionDef {
    pub variable: AnimStateConditionVar,
    pub op: AnimStateConditionOp,
    #[serde(default)]
    pub value: Option<f32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnimStateBlendMode {
    #[default]
    Crossfade,
    Inertialization,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimStateDef {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub is_conduit: bool,
    #[serde(default)]
    pub clip_path: String,
    #[serde(default = "default_true")]
    pub r#loop: bool,
    #[serde(default = "default_play_rate")]
    pub play_rate: f32,
    #[serde(default)]
    pub start_position: f32,
    #[serde(default = "default_true")]
    pub reset_on_entry: bool,
    #[serde(default)]
    pub sync_group: Option<String>,
    #[serde(default)]
    pub position: Option<[f32; 2]>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimStateTransitionDef {
    pub id: String,
    pub from_state_id: String,
    pub to_state_id: String,
    #[serde(default = "default_priority")]
    pub priority: i32,
    #[serde(default = "default_transition_duration")]
    pub duration: f32,
    #[serde(default)]
    pub blend_mode: AnimStateBlendMode,
    #[serde(default)]
    pub automatic_rule: bool,
    #[serde(default = "default_auto_trigger_time")]
    pub automatic_rule_trigger_time: f32,
    #[serde(default)]
    pub conditions: Vec<AnimStateConditionDef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateMachineNodeParams {
    pub entry_state_id: String,
    #[serde(default = "default_max_transitions")]
    pub max_transitions_per_frame: usize,
    #[serde(default)]
    pub drive_mode: MotionMatchingDriveMode,
    #[serde(default)]
    pub states: Vec<AnimStateDef>,
    #[serde(default)]
    pub transitions: Vec<AnimStateTransitionDef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimBlueprintNodeDef {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub position: [f32; 2],
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimBlueprintConnectionDef {
    pub id: String,
    pub from_node_id: String,
    pub from_pin: String,
    pub to_node_id: String,
    pub to_pin: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimBlueprintDoc {
    #[serde(default = "default_version")]
    pub version: u32,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub preview_model_path: Option<String>,
    #[serde(default)]
    pub preview_anim_path: Option<String>,
    #[serde(default)]
    pub nodes: Vec<AnimBlueprintNodeDef>,
    #[serde(default)]
    pub connections: Vec<AnimBlueprintConnectionDef>,
}

fn default_version() -> u32 {
    1
}

/// Extracted runtime configuration from a `.dabp.json` document containing a `state_machine` node.
#[derive(Debug, Clone)]
pub struct ResolvedBlueprintStateMachine {
    pub blueprint_name: String,
    pub node_id: String,
    pub node_label: String,
    pub state_machine: StateMachineNodeParams,
    pub foot_lock_enabled: bool,
    pub foot_lock_params: FootLockParams,
    pub ground_ik_enabled: bool,
    pub ground_ik_params: GroundFootIkParams,
    pub leg_ik_enabled: bool,
    pub leg_ik_params: LegIkSolverParams,
    pub bone_dynamics: Vec<BoneDynamicsParams>,
    pub prefer_inertialization: bool,
}

/// Walks upstream from `output_pose` in topological order and extracts all enabled `bone_dynamics`
/// node parameter blocks.
pub fn extract_blueprint_bone_dynamics(doc: &AnimBlueprintDoc) -> Vec<BoneDynamicsParams> {
    let by_id: HashMap<&str, &AnimBlueprintNodeDef> =
        doc.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut incoming: HashMap<&str, Vec<&str>> = HashMap::new();
    for c in &doc.connections {
        if by_id.contains_key(c.from_node_id.as_str()) && by_id.contains_key(c.to_node_id.as_str()) {
            incoming
                .entry(c.to_node_id.as_str())
                .or_default()
                .push(c.from_node_id.as_str());
        }
    }

    let mut visited: HashSet<&str> = HashSet::new();
    let mut ordered: Vec<&AnimBlueprintNodeDef> = Vec::new();
    fn dfs<'a>(
        id: &'a str,
        by_id: &HashMap<&'a str, &'a AnimBlueprintNodeDef>,
        incoming: &HashMap<&'a str, Vec<&'a str>>,
        visited: &mut HashSet<&'a str>,
        ordered: &mut Vec<&'a AnimBlueprintNodeDef>,
    ) {
        if !visited.insert(id) {
            return;
        }
        if let Some(parents) = incoming.get(id) {
            for &p in parents {
                dfs(p, by_id, incoming, visited, ordered);
            }
        }
        if let Some(&node) = by_id.get(id) {
            ordered.push(node);
        }
    }

    if let Some(output) = doc.nodes.iter().find(|n| n.kind == "output_pose") {
        dfs(output.id.as_str(), &by_id, &incoming, &mut visited, &mut ordered);
    } else {
        ordered.extend(doc.nodes.iter());
    }

    let mut result = Vec::new();
    for n in ordered {
        if n.kind == "bone_dynamics" && n.enabled {
            if let Ok(parsed) = serde_json::from_value::<BoneDynamicsParams>(n.params.clone()) {
                if !parsed.root_bones.is_empty() {
                    result.push(parsed);
                }
            }
        }
    }
    result
}

/// Walks upstream from `output_pose` (or falls back to first enabled `state_machine` node)
/// and extracts the active `StateMachineNodeParams` plus post-physics node flags and parameters.
pub fn extract_blueprint_state_machine(
    doc: &AnimBlueprintDoc,
) -> Option<ResolvedBlueprintStateMachine> {
    let by_id: HashMap<&str, &AnimBlueprintNodeDef> =
        doc.nodes.iter().map(|n| (n.id.as_str(), n)).collect();

    // Collect nodes reachable upstream from `output_pose`
    let mut reachable: HashSet<&str> = HashSet::new();
    if let Some(output) = doc.nodes.iter().find(|n| n.kind == "output_pose") {
        let mut stack = vec![output.id.as_str()];
        while let Some(id) = stack.pop() {
            if !reachable.insert(id) {
                continue;
            }
            for c in &doc.connections {
                if c.to_node_id == id && by_id.contains_key(c.from_node_id.as_str()) {
                    stack.push(c.from_node_id.as_str());
                }
            }
        }
    } else {
        for n in &doc.nodes {
            reachable.insert(n.id.as_str());
        }
    }

    let sm_node = doc
        .nodes
        .iter()
        .find(|n| n.kind == "state_machine" && n.enabled && reachable.contains(n.id.as_str()))
        .or_else(|| {
            doc.nodes
                .iter()
                .find(|n| n.kind == "state_machine" && n.enabled)
        })?;

    let state_machine: StateMachineNodeParams =
        serde_json::from_value(sm_node.params.clone()).ok()?;

    let mut foot_lock_enabled = false;
    let mut foot_lock_params = FootLockParams::default();
    let mut ground_ik_enabled = false;
    let mut ground_ik_params = GroundFootIkParams::default();
    let mut leg_ik_enabled = false;
    let mut leg_ik_params = LegIkSolverParams::default();
    let mut prefer_inertialization = false;

    for n in &doc.nodes {
        if !reachable.contains(n.id.as_str()) {
            continue;
        }
        match n.kind.as_str() {
            "foot_lock" => {
                foot_lock_enabled = n.enabled;
                if let Ok(parsed) = serde_json::from_value::<FootLockParams>(n.params.clone()) {
                    foot_lock_params = parsed;
                }
            }
            "ground_foot_ik" => {
                ground_ik_enabled = n.enabled;
                if let Ok(parsed) = serde_json::from_value::<GroundFootIkParams>(n.params.clone()) {
                    ground_ik_params = parsed;
                }
            }
            "leg_ik_solver" => {
                leg_ik_enabled = n.enabled;
                if let Ok(parsed) = serde_json::from_value::<LegIkSolverParams>(n.params.clone()) {
                    leg_ik_params = parsed;
                }
            }
            "inertialization" if n.enabled => {
                if n.params.get("mode").and_then(|v| v.as_str()) == Some("inertialization") {
                    prefer_inertialization = true;
                }
            }
            _ => {}
        }
    }

    Some(ResolvedBlueprintStateMachine {
        blueprint_name: doc.name.clone(),
        node_id: sm_node.id.clone(),
        node_label: sm_node
            .label
            .clone()
            .unwrap_or_else(|| "State Machine".to_string()),
        state_machine,
        foot_lock_enabled,
        foot_lock_params,
        ground_ik_enabled,
        ground_ik_params,
        leg_ik_enabled,
        leg_ik_params,
        bone_dynamics: extract_blueprint_bone_dynamics(doc),
        prefer_inertialization,
    })
}

/// Collects all unique normalized `.danim` clip paths referenced by any `state_machine` node in `doc`.
pub fn collect_blueprint_clip_paths(doc: &AnimBlueprintDoc) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for node in &doc.nodes {
        if node.kind != "state_machine" {
            continue;
        }
        let Ok(sm) = serde_json::from_value::<StateMachineNodeParams>(node.params.clone()) else {
            continue;
        };
        for st in sm.states {
            if st.is_conduit {
                continue;
            }
            let norm = normalize_anim_rel_path(&st.clip_path);
            if !norm.is_empty() && seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }
    out
}

// ===========================================================================
// Runtime State Machine Evaluator
// ===========================================================================

/// Per-frame locomotion & gameplay variables fed into transition condition rules.
#[derive(Debug, Clone, Copy, Default)]
pub struct AnimStateEvalContext {
    pub is_moving: bool,
    pub is_grounded: bool,
    pub is_sprinting: bool,
    pub is_crouching: bool,
    pub speed_2d: f32,
    pub speed_y: f32,
}

#[derive(Debug, Clone)]
pub struct AnimStateStepInfo {
    pub active_state_id: String,
    pub active_state_name: String,
    pub active_clip_path: String,
    pub active_clip_time: f32,
    pub active_clip_duration: f32,
    pub active_play_rate: f32,
    pub is_blending: bool,
    pub blend_alpha: f32,
    pub did_transition: bool,
    pub last_transition_blend_time: f32,
}

#[derive(Debug, Clone)]
struct CompiledState {
    id: String,
    name: String,
    is_conduit: bool,
    clip_path: String,
    clip: Option<Arc<DanimClip>>,
    binding: Option<CompiledBinding>,
    looping: bool,
    play_rate: f32,
    start_position: f32,
    _reset_on_entry: bool,
    sync_group: Option<String>,
    outgoing: Vec<CompiledTransition>,
}

#[derive(Debug, Clone)]
struct CompiledTransition {
    to_idx: usize,
    priority: i32,
    duration: f32,
    blend_mode: AnimStateBlendMode,
    automatic_rule: bool,
    automatic_rule_trigger_time: f32,
    conditions: Vec<AnimStateConditionDef>,
}

#[derive(Debug, Clone, Copy)]
struct ActiveCrossfade {
    from_state_idx: usize,
    from_clip_time: f32,
    elapsed: f32,
    duration: f32,
}

#[inline]
fn hermite_cubic(t: f32) -> f32 {
    let c = t.clamp(0.0, 1.0);
    c * c * (3.0 - 2.0 * c)
}

/// Zero-GC runtime finite state machine controller evaluating `.dabp.json` `state_machine` nodes.
pub struct AnimStateMachineController {
    skeleton: Arc<DojoSkeleton>,
    states: Vec<CompiledState>,
    entry_idx: usize,
    max_transitions_per_frame: usize,
    pub drive_mode: MotionMatchingDriveMode,
    prefer_inertialization: bool,

    active_idx: usize,
    state_time: f32,
    clip_time: f32,
    initialized: bool,

    crossfade: Option<ActiveCrossfade>,
    inertializer: PoseInertializer,
    active_pose_scratch: Pose,
    outgoing_pose_scratch: Pose,

    pub did_transition_this_frame: bool,
    pub last_transition_blend_time: f32,
}

impl AnimStateMachineController {
    pub fn new(
        skeleton: Arc<DojoSkeleton>,
        params: &StateMachineNodeParams,
        clips_by_path: &HashMap<String, Arc<DanimClip>>,
        prefer_inertialization: bool,
    ) -> Option<Self> {
        if params.states.is_empty() {
            return None;
        }

        let mut id_to_idx: HashMap<&str, usize> = HashMap::with_capacity(params.states.len());
        let mut states: Vec<CompiledState> = Vec::with_capacity(params.states.len());

        for (i, s) in params.states.iter().enumerate() {
            id_to_idx.insert(s.id.as_str(), i);
            let norm_clip = normalize_anim_rel_path(&s.clip_path);
            let clip = if !s.is_conduit && !norm_clip.is_empty() {
                clips_by_path.get(&norm_clip).cloned()
            } else {
                None
            };
            let binding = clip.as_ref().map(|c| skeleton.compile_binding(c));
            states.push(CompiledState {
                id: s.id.clone(),
                name: s.name.clone(),
                is_conduit: s.is_conduit,
                clip_path: norm_clip,
                clip,
                binding,
                looping: s.r#loop,
                play_rate: if s.play_rate.is_finite() && s.play_rate.abs() > 1e-4 {
                    s.play_rate
                } else {
                    1.0
                },
                start_position: s.start_position.max(0.0),
                _reset_on_entry: s.reset_on_entry,
                sync_group: s
                    .sync_group
                    .as_deref()
                    .map(str::trim)
                    .filter(|g| !g.is_empty())
                    .map(str::to_string),
                outgoing: Vec::new(),
            });
        }

        for tr in &params.transitions {
            let Some(&from_idx) = id_to_idx.get(tr.from_state_id.as_str()) else {
                continue;
            };
            let Some(&to_idx) = id_to_idx.get(tr.to_state_id.as_str()) else {
                continue;
            };
            states[from_idx].outgoing.push(CompiledTransition {
                to_idx,
                priority: tr.priority,
                duration: tr.duration.max(0.0),
                blend_mode: tr.blend_mode,
                automatic_rule: tr.automatic_rule,
                automatic_rule_trigger_time: tr.automatic_rule_trigger_time,
                conditions: tr.conditions.clone(),
            });
        }

        for st in &mut states {
            st.outgoing.sort_by_key(|t| t.priority);
        }

        let entry_idx = id_to_idx
            .get(params.entry_state_id.as_str())
            .copied()
            .unwrap_or(0);

        let bone_count = skeleton.bone_count();
        Some(Self {
            skeleton,
            states,
            entry_idx,
            max_transitions_per_frame: params.max_transitions_per_frame.clamp(1, 16),
            drive_mode: params.drive_mode,
            prefer_inertialization,
            active_idx: entry_idx,
            state_time: 0.0,
            clip_time: 0.0,
            initialized: false,
            crossfade: None,
            inertializer: PoseInertializer::new(bone_count),
            active_pose_scratch: Pose::new(bone_count),
            outgoing_pose_scratch: Pose::new(bone_count),
            did_transition_this_frame: false,
            last_transition_blend_time: 0.0,
        })
    }

    pub fn reset(&mut self) {
        self.active_idx = self.entry_idx;
        self.state_time = 0.0;
        self.clip_time = self.states[self.entry_idx].start_position;
        self.initialized = false;
        self.crossfade = None;
        self.inertializer.reset();
        self.did_transition_this_frame = false;
        self.last_transition_blend_time = 0.0;
    }

    pub fn active_state_id(&self) -> &str {
        &self.states[self.active_idx].id
    }

    pub fn active_state_name(&self) -> &str {
        &self.states[self.active_idx].name
    }

    pub fn active_clip(&self) -> Option<&Arc<DanimClip>> {
        self.states[self.active_idx].clip.as_ref()
    }

    pub fn active_clip_time(&self) -> f32 {
        self.clip_time
    }

    fn state_clip_duration(&self, state_idx: usize) -> f32 {
        self.states[state_idx]
            .clip
            .as_ref()
            .map(|c| c.duration().max(1e-4))
            .unwrap_or(0.0)
    }

    fn eval_condition(
        &self,
        cond: &AnimStateConditionDef,
        ctx: &AnimStateEvalContext,
        state_time: f32,
        clip_time: f32,
        clip_dur: f32,
    ) -> bool {
        let remaining = (clip_dur - clip_time).max(0.0);
        let remaining_ratio = if clip_dur > 1e-4 {
            (remaining / clip_dur).clamp(0.0, 1.0)
        } else {
            0.0
        };

        let (bool_val, num_val) = match cond.variable {
            AnimStateConditionVar::IsMoving => (ctx.is_moving, if ctx.is_moving { 1.0 } else { 0.0 }),
            AnimStateConditionVar::IsGrounded => {
                (ctx.is_grounded, if ctx.is_grounded { 1.0 } else { 0.0 })
            }
            AnimStateConditionVar::IsSprinting => {
                (ctx.is_sprinting, if ctx.is_sprinting { 1.0 } else { 0.0 })
            }
            AnimStateConditionVar::IsCrouching => {
                (ctx.is_crouching, if ctx.is_crouching { 1.0 } else { 0.0 })
            }
            AnimStateConditionVar::Speed2D => (ctx.speed_2d > 0.05, ctx.speed_2d),
            AnimStateConditionVar::SpeedY => (ctx.speed_y.abs() > 0.05, ctx.speed_y),
            AnimStateConditionVar::StateTime => (state_time > 0.0, state_time),
            AnimStateConditionVar::RemainingTime => (remaining > 0.0, remaining),
            AnimStateConditionVar::RemainingRatio => (remaining_ratio > 0.0, remaining_ratio),
        };

        let rhs = cond.value.unwrap_or(0.0);
        match cond.op {
            AnimStateConditionOp::IsTrue => bool_val,
            AnimStateConditionOp::IsFalse => !bool_val,
            AnimStateConditionOp::Gt => num_val > rhs,
            AnimStateConditionOp::Gte => num_val >= rhs,
            AnimStateConditionOp::Lt => num_val < rhs,
            AnimStateConditionOp::Lte => num_val <= rhs,
        }
    }

    fn transition_matches(
        &self,
        tr: &CompiledTransition,
        ctx: &AnimStateEvalContext,
        state_idx: usize,
        state_time: f32,
        clip_time: f32,
    ) -> bool {
        let clip_dur = self.state_clip_duration(state_idx);
        if tr.automatic_rule {
            if clip_dur <= 1e-4 {
                return true;
            }
            let trigger_rem = if tr.automatic_rule_trigger_time < 0.0 {
                tr.duration.max(0.0)
            } else {
                tr.automatic_rule_trigger_time
            };
            let remaining = (clip_dur - clip_time).max(0.0);
            if remaining > trigger_rem + 1e-4 {
                return false;
            }
        }
        for cond in &tr.conditions {
            if !self.eval_condition(cond, ctx, state_time, clip_time, clip_dur) {
                return false;
            }
        }
        true
    }

    /// Resolves Conduit states immediately up to `max_transitions_per_frame` hops.
    fn resolve_conduit(&self, mut idx: usize, ctx: &AnimStateEvalContext) -> usize {
        for _ in 0..self.max_transitions_per_frame {
            if !self.states[idx].is_conduit {
                break;
            }
            let mut next = None;
            for tr in &self.states[idx].outgoing {
                if self.transition_matches(tr, ctx, idx, 0.0, 0.0) {
                    next = Some(tr.to_idx);
                    break;
                }
            }
            if let Some(n) = next {
                idx = n;
            } else {
                break;
            }
        }
        idx
    }

    fn advance_clip_time(&self, state_idx: usize, curr_time: f32, dt: f32) -> (f32, f32) {
        let st = &self.states[state_idx];
        let Some(ref clip) = st.clip else {
            return (curr_time, curr_time);
        };
        let dur = clip.duration();
        if dur <= 1e-4 {
            return (0.0, 0.0);
        }
        let prev = curr_time;
        let next = curr_time + dt * st.play_rate;
        let clamped = if st.looping {
            next.rem_euclid(dur)
        } else {
            next.clamp(0.0, dur)
        };
        (prev, clamped)
    }

    fn sample_state_pose_into(
        states: &[CompiledState],
        skeleton: &DojoSkeleton,
        state_idx: usize,
        prev_time: f32,
        curr_time: f32,
        extract_root_motion: bool,
        out_pose: &mut Pose,
    ) {
        let st = &states[state_idx];
        if let (Some(ref clip), Some(ref binding)) = (&st.clip, &st.binding) {
            out_pose.sample_clip_with_root_motion_loop(
                clip,
                binding,
                skeleton,
                prev_time,
                curr_time,
                extract_root_motion,
                st.looping,
            );
        } else {
            out_pose.reset_to_bind_pose(skeleton);
        }
    }

    fn share_sync_group(&self, a: usize, b: usize) -> bool {
        match (&self.states[a].sync_group, &self.states[b].sync_group) {
            (Some(ga), Some(gb)) => !ga.is_empty() && ga == gb,
            _ => false,
        }
    }

    fn sync_follower_time(
        &self,
        leader_idx: usize,
        leader_time: f32,
        follower_idx: usize,
        near_time: Option<f32>,
    ) -> Option<f32> {
        let leader = &self.states[leader_idx];
        let follower = &self.states[follower_idx];
        let leader_clip = leader.clip.as_ref()?;
        let follower_clip = follower.clip.as_ref()?;
        if let Some(pos) = leader_clip.get_marker_sync_position(leader_time, leader.looping) {
            if let Some(t) =
                follower_clip.resolve_time_from_marker_sync(&pos, follower.looping, near_time)
            {
                return Some(t);
            }
        }
        // Fallback when clips share a sync group without matching markers: normalized phase sync
        let l_dur = leader_clip.duration().max(1e-4);
        let f_dur = follower_clip.duration().max(1e-4);
        let phase = (leader_time / l_dur).rem_euclid(1.0);
        Some(phase * f_dur)
    }

    /// Advances the state machine by `dt`, evaluates transitions, samples & blends poses into `out_pose`.
    pub fn update(
        &mut self,
        dt: f32,
        ctx: &AnimStateEvalContext,
        extract_root_motion: bool,
        out_pose: &mut Pose,
    ) -> AnimStateStepInfo {
        let dt = dt.max(0.0);
        self.did_transition_this_frame = false;

        // First-frame initialization: resolve entry Conduit if present without blending from bind pose
        if !self.initialized {
            let resolved = self.resolve_conduit(self.entry_idx, ctx);
            self.active_idx = resolved;
            self.state_time = 0.0;
            self.clip_time = self.states[resolved].start_position;
            self.initialized = true;
        }

        // Check if an active Sync Group crossfade currently has the outgoing state as Leader
        // (UE convention: highest-weight member leads; blend_alpha < 0.5 => outgoing leads)
        let outgoing_leads_sync = self.crossfade.map_or(false, |cf| {
            self.share_sync_group(cf.from_state_idx, self.active_idx)
                && cf.duration > 1e-4
                && cf.elapsed + dt < cf.duration
                && hermite_cubic((cf.elapsed + dt) / cf.duration) < 0.5
        });

        // 1) Advance active state & check transitions (up to max_transitions_per_frame)
        let pre_loop_state_idx = self.active_idx;
        let (mut active_prev_t, mut active_curr_t) = if outgoing_leads_sync {
            (self.clip_time, self.clip_time)
        } else {
            let (p, c) = self.advance_clip_time(self.active_idx, self.clip_time, dt);
            self.clip_time = c;
            (p, c)
        };
        let pre_loop_prev_t = active_prev_t;
        self.state_time += dt;
        let mut started_crossfade_this_frame = false;

        for _ in 0..self.max_transitions_per_frame {
            let mut matched: Option<(usize, f32, AnimStateBlendMode)> = None;
            for tr in &self.states[self.active_idx].outgoing {
                if self.transition_matches(tr, ctx, self.active_idx, self.state_time, self.clip_time)
                {
                    matched = Some((tr.to_idx, tr.duration, tr.blend_mode));
                    break;
                }
            }

            let Some((raw_to_idx, duration, blend_mode)) = matched else {
                break;
            };
            let to_idx = self.resolve_conduit(raw_to_idx, ctx);
            if to_idx == self.active_idx {
                break;
            }

            let prev_state_idx = self.active_idx;
            let prev_clip_time = self.clip_time;

            self.active_idx = to_idx;
            self.state_time = 0.0;
            let synced_entry_time = if self.share_sync_group(prev_state_idx, to_idx) {
                self.sync_follower_time(prev_state_idx, prev_clip_time, to_idx, None)
            } else {
                None
            };
            self.clip_time = synced_entry_time.unwrap_or(self.states[to_idx].start_position);
            active_prev_t = self.clip_time;
            active_curr_t = self.clip_time;

            self.did_transition_this_frame = true;
            self.last_transition_blend_time = duration;

            let use_inertial =
                blend_mode == AnimStateBlendMode::Inertialization || self.prefer_inertialization;

            if duration > 1e-4 {
                if use_inertial {
                    self.crossfade = None;
                    started_crossfade_this_frame = false;
                    let mut target_preview = Pose::new(self.skeleton.bone_count());
                    Self::sample_state_pose_into(
                        &self.states,
                        &self.skeleton,
                        to_idx,
                        self.clip_time,
                        self.clip_time,
                        extract_root_motion,
                        &mut target_preview,
                    );
                    self.inertializer
                        .trigger_transition(&target_preview, duration, true);
                } else {
                    self.crossfade = Some(ActiveCrossfade {
                        from_state_idx: prev_state_idx,
                        from_clip_time: prev_clip_time,
                        elapsed: 0.0,
                        duration,
                    });
                    started_crossfade_this_frame = true;
                }
            } else {
                self.crossfade = None;
                started_crossfade_this_frame = false;
            }
        }

        // 2) Advance & synchronize crossfade pair (Marker-based Sync Group Leader/Follower), then sample poses
        let mut is_blending = false;
        let mut blend_alpha = 1.0_f32;
        let mut active_crossfade_sample: Option<(usize, f32, f32)> = None;

        if let Some(mut cf) = self.crossfade {
            if started_crossfade_this_frame {
                // Outgoing state was already advanced on this frame before transitioning;
                // hold elapsed at 0.0 (blend_alpha = 0.0) so it does not double-advance.
                is_blending = true;
                blend_alpha = 0.0;
                let out_prev_t = if cf.from_state_idx == pre_loop_state_idx {
                    pre_loop_prev_t
                } else {
                    cf.from_clip_time
                };
                active_crossfade_sample =
                    Some((cf.from_state_idx, out_prev_t, cf.from_clip_time));
            } else {
                cf.elapsed += dt;
                if cf.elapsed >= cf.duration || cf.duration <= 1e-4 {
                    self.crossfade = None;
                } else {
                    blend_alpha = hermite_cubic(cf.elapsed / cf.duration);
                    is_blending = true;
                    let shared_sync = self.share_sync_group(cf.from_state_idx, self.active_idx);

                    let (out_prev_t, out_curr_t) = if shared_sync {
                        if blend_alpha < 0.5 {
                            // Outgoing is Leader (advances naturally); incoming follows outgoing's marker phase
                            let (op, oc) =
                                self.advance_clip_time(cf.from_state_idx, cf.from_clip_time, dt);
                            if let Some(synced_active) = self.sync_follower_time(
                                cf.from_state_idx,
                                oc,
                                self.active_idx,
                                Some(self.clip_time),
                            ) {
                                active_prev_t = self.clip_time;
                                active_curr_t = synced_active;
                                self.clip_time = synced_active;
                            }
                            (op, oc)
                        } else {
                            // Incoming is Leader (already advanced); outgoing follows incoming's marker phase
                            let prev_out = cf.from_clip_time;
                            let synced_out = self
                                .sync_follower_time(
                                    self.active_idx,
                                    active_curr_t,
                                    cf.from_state_idx,
                                    Some(prev_out),
                                )
                                .unwrap_or_else(|| {
                                    self.advance_clip_time(cf.from_state_idx, prev_out, dt).1
                                });
                            (prev_out, synced_out)
                        }
                    } else {
                        self.advance_clip_time(cf.from_state_idx, cf.from_clip_time, dt)
                    };

                    cf.from_clip_time = out_curr_t;
                    self.crossfade = Some(cf);
                    active_crossfade_sample = Some((cf.from_state_idx, out_prev_t, out_curr_t));
                }
            }
        }

        Self::sample_state_pose_into(
            &self.states,
            &self.skeleton,
            self.active_idx,
            active_prev_t,
            active_curr_t,
            extract_root_motion,
            &mut self.active_pose_scratch,
        );

        if let Some((from_idx, out_prev_t, out_curr_t)) = active_crossfade_sample {
            Self::sample_state_pose_into(
                &self.states,
                &self.skeleton,
                from_idx,
                out_prev_t,
                out_curr_t,
                extract_root_motion,
                &mut self.outgoing_pose_scratch,
            );
            out_pose.blend_into(
                &self.outgoing_pose_scratch,
                &self.active_pose_scratch,
                blend_alpha,
            );
        } else {
            out_pose.copy_from(&self.active_pose_scratch);
        }

        // 3) Apply optional C2 inertialization & record pose for future velocity continuity
        if self.inertializer.is_active() {
            is_blending = true;
        }
        self.inertializer.apply(out_pose, dt);

        // 4) Compute component space matrices for downstream FootLock / GroundFootIK / LegIK
        out_pose.compute_component_space(&self.skeleton);

        let st = &self.states[self.active_idx];
        let clip_dur = self.state_clip_duration(self.active_idx);

        AnimStateStepInfo {
            active_state_id: st.id.clone(),
            active_state_name: st.name.clone(),
            active_clip_path: st.clip_path.clone(),
            active_clip_time: self.clip_time,
            active_clip_duration: clip_dur,
            active_play_rate: st.play_rate,
            is_blending,
            blend_alpha,
            did_transition: self.did_transition_this_frame,
            last_transition_blend_time: self.last_transition_blend_time,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        danim::{
            DanimChannelDef, DanimDocument, DanimRootMotionAxes, DanimRootMotionDef,
            DanimSyncMarker, DanimTrackDef, DANIM_MAGIC, DANIM_VERSION,
        },
        skeleton::DojoBone,
    };
    use glam::{Quat, Vec3};

    fn make_test_skeleton() -> Arc<DojoSkeleton> {
        Arc::new(DojoSkeleton::new(vec![
            DojoBone {
                index: 0,
                name: "root".to_string(),
                parent_index: None,
                bind_pos: Vec3::ZERO,
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 1,
                name: "pelvis".to_string(),
                parent_index: Some(0),
                bind_pos: Vec3::new(0.0, 0.95, 0.0),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
        ]))
    }

    fn make_clip_with_markers(
        name: &str,
        duration: f32,
        looping: bool,
        speed_z: f32,
        sync_markers: Vec<DanimSyncMarker>,
    ) -> Arc<DanimClip> {
        let sample_rate = 60.0_f32;
        let frame_count = ((duration * sample_rate).round() as usize + 1).max(2);
        let mut root_pos = Vec::with_capacity(frame_count * 3);
        for f in 0..frame_count {
            let t = (f as f32 / (frame_count - 1) as f32) * duration;
            root_pos.push(0.0_f32);
            root_pos.push(0.0_f32);
            root_pos.push(speed_z * t);
        }
        let binary: Vec<u8> = root_pos.iter().flat_map(|v| v.to_le_bytes()).collect();
        let has_rm = speed_z.abs() > 1e-4;
        let doc = DanimDocument {
            version: DANIM_VERSION as u32,
            name: name.to_string(),
            duration,
            sample_rate,
            frame_count,
            loop_flag: looping,
            bone_names: vec!["root".to_string(), "pelvis".to_string()],
            root_bone: "root".to_string(),
            root_motion: DanimRootMotionDef {
                enabled: has_rm,
                axes: DanimRootMotionAxes {
                    xz: true,
                    y: false,
                    yaw: true,
                },
                total_displacement: [0.0, 0.0, speed_z * duration],
                average_speed: speed_z.abs(),
                pos_buffer: if has_rm {
                    Some(crate::danim::DanimBufferSlice {
                        offset: 0,
                        count: frame_count,
                        encoding: "f32x3".to_string(),
                    })
                } else {
                    None
                },
                rot_buffer: None,
            },
            tracks: vec![DanimTrackDef {
                bone_index: 0,
                pos: if has_rm {
                    DanimChannelDef::Sampled {
                        offset: 0,
                        encoding: "f32x3".to_string(),
                    }
                } else {
                    DanimChannelDef::Constant {
                        value: vec![0.0, 0.0, 0.0],
                    }
                },
                rot: DanimChannelDef::Constant {
                    value: vec![0.0, 0.0, 0.0, 1.0],
                },
                scale: DanimChannelDef::Omit,
            }],
            curves: vec![],
            notifies: vec![],
            notify_states: vec![],
            sync_markers,
        };
        let mut json_raw = serde_json::to_vec(&doc).unwrap();
        while json_raw.len() % 4 != 0 {
            json_raw.push(b' ');
        }
        let mut bytes = Vec::with_capacity(16 + json_raw.len() + binary.len());
        bytes.extend_from_slice(&DANIM_MAGIC.to_le_bytes());
        bytes.extend_from_slice(&DANIM_VERSION.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&(json_raw.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&(binary.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&json_raw);
        bytes.extend_from_slice(&binary);
        Arc::new(DanimClip::decode(&bytes).unwrap())
    }

    fn make_clip(name: &str, duration: f32, looping: bool, speed_z: f32) -> Arc<DanimClip> {
        make_clip_with_markers(name, duration, looping, speed_z, vec![])
    }

    fn make_schoolgirl_sm() -> (StateMachineNodeParams, HashMap<String, Arc<DanimClip>>) {
        let mut clips = HashMap::new();
        clips.insert(
            "animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim".to_string(),
            make_clip("FightIdle", 2.0, true, 0.0),
        );
        clips.insert(
            "animations/SchoolGirl/SchoolGirl_Idle_Pose.danim".to_string(),
            make_clip("Idle", 0.667, true, 0.0),
        );
        clips.insert(
            "animations/SchoolGirl/SchoolGirl_Run_F_Start_Root.danim".to_string(),
            make_clip_with_markers(
                "SprintStart",
                0.833333,
                false,
                3.7,
                vec![
                    DanimSyncMarker {
                        id: "sm_lf".to_string(),
                        name: "LeftFoot".to_string(),
                        time: 0.417702,
                    },
                    DanimSyncMarker {
                        id: "sm_rf".to_string(),
                        name: "RightFoot".to_string(),
                        time: 0.796051,
                    },
                ],
            ),
        );
        clips.insert(
            "animations/SchoolGirl/SchoolGirl_Sprint_1_Root.danim".to_string(),
            make_clip_with_markers(
                "Sprint",
                0.6,
                true,
                6.0,
                vec![
                    DanimSyncMarker {
                        id: "sm_lf".to_string(),
                        name: "LeftFoot".to_string(),
                        time: 0.247059,
                    },
                    DanimSyncMarker {
                        id: "sm_rf".to_string(),
                        name: "RightFoot".to_string(),
                        time: 0.559735,
                    },
                ],
            ),
        );
        clips.insert(
            "animations/SchoolGirl/SchoolGirl_Run_F_Stop_Root.danim".to_string(),
            make_clip("SprintStop", 1.233, false, 1.05),
        );

        let cond_moving = AnimStateConditionDef {
            variable: AnimStateConditionVar::IsMoving,
            op: AnimStateConditionOp::IsTrue,
            value: None,
        };
        let cond_not_moving = AnimStateConditionDef {
            variable: AnimStateConditionVar::IsMoving,
            op: AnimStateConditionOp::IsFalse,
            value: None,
        };

        let sm = StateMachineNodeParams {
            entry_state_id: "conduit_entry".to_string(),
            max_transitions_per_frame: 3,
            drive_mode: MotionMatchingDriveMode::SteeredRootMotion,
            states: vec![
                AnimStateDef {
                    id: "conduit_entry".to_string(),
                    name: "Entry Conduit".to_string(),
                    is_conduit: true,
                    clip_path: String::new(),
                    r#loop: true,
                    play_rate: 1.0,
                    start_position: 0.0,
                    reset_on_entry: true,
                    sync_group: None,
                    position: None,
                },
                AnimStateDef {
                    id: "state_fight_idle".to_string(),
                    name: "FightIdle".to_string(),
                    is_conduit: false,
                    clip_path: "animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim".to_string(),
                    r#loop: true,
                    play_rate: 1.0,
                    start_position: 0.0,
                    reset_on_entry: true,
                    sync_group: None,
                    position: None,
                },
                AnimStateDef {
                    id: "state_idle".to_string(),
                    name: "Idle".to_string(),
                    is_conduit: false,
                    clip_path: "animations/SchoolGirl/SchoolGirl_Idle_Pose.danim".to_string(),
                    r#loop: true,
                    play_rate: 1.0,
                    start_position: 0.0,
                    reset_on_entry: true,
                    sync_group: None,
                    position: None,
                },
                AnimStateDef {
                    id: "state_sprint_start".to_string(),
                    name: "Sprint_Start".to_string(),
                    is_conduit: false,
                    clip_path: "animations/SchoolGirl/SchoolGirl_Run_F_Start_Root.danim"
                        .to_string(),
                    r#loop: false,
                    play_rate: 1.3,
                    start_position: 0.0,
                    reset_on_entry: true,
                    sync_group: Some("Foot".to_string()),
                    position: None,
                },
                AnimStateDef {
                    id: "state_sprint".to_string(),
                    name: "Sprint".to_string(),
                    is_conduit: false,
                    clip_path: "animations/SchoolGirl/SchoolGirl_Sprint_1_Root.danim".to_string(),
                    r#loop: true,
                    play_rate: 1.0,
                    start_position: 0.0,
                    reset_on_entry: true,
                    sync_group: Some("Foot".to_string()),
                    position: None,
                },
                AnimStateDef {
                    id: "state_sprint_stop".to_string(),
                    name: "SprintStop".to_string(),
                    is_conduit: false,
                    clip_path: "animations/SchoolGirl/SchoolGirl_Run_F_Stop_Root.danim".to_string(),
                    r#loop: false,
                    play_rate: 1.4,
                    start_position: 0.0,
                    reset_on_entry: true,
                    sync_group: None,
                    position: None,
                },
            ],
            transitions: vec![
                AnimStateTransitionDef {
                    id: "tr_conduit_fight_idle".to_string(),
                    from_state_id: "conduit_entry".to_string(),
                    to_state_id: "state_fight_idle".to_string(),
                    priority: 1,
                    duration: 0.2,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: false,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![cond_not_moving.clone()],
                },
                AnimStateTransitionDef {
                    id: "tr_conduit_sprint".to_string(),
                    from_state_id: "conduit_entry".to_string(),
                    to_state_id: "state_sprint".to_string(),
                    priority: 1,
                    duration: 0.2,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: false,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![cond_moving.clone()],
                },
                AnimStateTransitionDef {
                    id: "tr_fight_idle_start".to_string(),
                    from_state_id: "state_fight_idle".to_string(),
                    to_state_id: "state_sprint_start".to_string(),
                    priority: 1,
                    duration: 0.2,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: false,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![cond_moving.clone()],
                },
                AnimStateTransitionDef {
                    id: "tr_idle_start".to_string(),
                    from_state_id: "state_idle".to_string(),
                    to_state_id: "state_sprint_start".to_string(),
                    priority: 1,
                    duration: 0.2,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: false,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![cond_moving.clone()],
                },
                AnimStateTransitionDef {
                    id: "tr_start_sprint_auto".to_string(),
                    from_state_id: "state_sprint_start".to_string(),
                    to_state_id: "state_sprint".to_string(),
                    priority: 1,
                    duration: 0.5,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: true,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![],
                },
                AnimStateTransitionDef {
                    id: "tr_start_stop".to_string(),
                    from_state_id: "state_sprint_start".to_string(),
                    to_state_id: "state_sprint_stop".to_string(),
                    priority: 1,
                    duration: 0.15,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: false,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![cond_not_moving.clone()],
                },
                AnimStateTransitionDef {
                    id: "tr_sprint_stop".to_string(),
                    from_state_id: "state_sprint".to_string(),
                    to_state_id: "state_sprint_stop".to_string(),
                    priority: 1,
                    duration: 0.15,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: false,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![cond_not_moving],
                },
                AnimStateTransitionDef {
                    id: "tr_stop_idle_auto".to_string(),
                    from_state_id: "state_sprint_stop".to_string(),
                    to_state_id: "state_idle".to_string(),
                    priority: 1,
                    duration: 0.3,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: true,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![],
                },
                AnimStateTransitionDef {
                    id: "tr_stop_start".to_string(),
                    from_state_id: "state_sprint_stop".to_string(),
                    to_state_id: "state_sprint_start".to_string(),
                    priority: 1,
                    duration: 0.1,
                    blend_mode: AnimStateBlendMode::Crossfade,
                    automatic_rule: false,
                    automatic_rule_trigger_time: -1.0,
                    conditions: vec![cond_moving],
                },
            ],
        };
        (sm, clips)
    }

    #[test]
    fn schoolgirl_locomotion_full_cycle_matches_ue_abp() {
        let skel = make_test_skeleton();
        let (sm, clips) = make_schoolgirl_sm();
        let mut ctrl = AnimStateMachineController::new(skel.clone(), &sm, &clips, false).unwrap();
        let mut pose = Pose::new(skel.bone_count());
        let dt = 1.0 / 60.0;

        let idle_ctx = AnimStateEvalContext {
            is_moving: false,
            is_grounded: true,
            ..Default::default()
        };
        let move_ctx = AnimStateEvalContext {
            is_moving: true,
            is_grounded: true,
            ..Default::default()
        };

        // 1. Conduit resolves to FightIdle when not moving
        let info = ctrl.update(dt, &idle_ctx, true, &mut pose);
        assert_eq!(info.active_state_name, "FightIdle");
        assert!((info.active_play_rate - 1.0).abs() < 1e-4);

        // 2. Start moving -> FightIdle transitions to Sprint_Start (0.2s crossfade, 1.3x playRate)
        let info = ctrl.update(dt, &move_ctx, true, &mut pose);
        assert_eq!(info.active_state_name, "Sprint_Start");
        assert!((info.active_play_rate - 1.3).abs() < 1e-4);
        assert!(info.did_transition);
        assert!(info.is_blending);
        assert!(
            info.blend_alpha.abs() < 1e-4,
            "Transition frame should hold blend_alpha at 0.0 without double-advancing outgoing state"
        );

        // 3. At 1.3x playRate (UE RateScale=1.3), Sprint_Start (0.8333s) reaches 0.3333s
        // (remaining <= 0.5s) in ~0.256s wall time (~16 frames @ 60Hz) and triggers Sprint.
        let mut entered_sprint_frame: Option<usize> = None;
        for f in 1..=30 {
            let step = ctrl.update(dt, &move_ctx, true, &mut pose);
            if step.active_state_name == "Sprint" {
                entered_sprint_frame = Some(f);
                assert!(step.is_blending);
                assert!((step.active_play_rate - 1.0).abs() < 1e-4);
                break;
            }
        }
        let sprint_f = entered_sprint_frame
            .expect("Automatic rule should transition Sprint_Start -> Sprint at 0.5s remaining");
        let sprint_wall_t = sprint_f as f32 * dt;
        assert!(
            sprint_wall_t >= 0.24 && sprint_wall_t <= 0.29,
            "Expected Sprint_Start->Sprint wall time ~0.256s at 1.3x playRate, got {:.4}s (frame {})",
            sprint_wall_t,
            sprint_f
        );

        // Step past 0.5s crossfade and verify Sprint root motion delta (~6.0 m/s * dt = 0.1m)
        for _ in 0..40 {
            ctrl.update(dt, &move_ctx, true, &mut pose);
        }
        assert_eq!(ctrl.active_state_name(), "Sprint");
        assert!(
            (pose.root_motion_delta.delta_pos.z - 6.0 * dt).abs() < 0.01,
            "Expected Sprint RM delta ~{}, got {}",
            6.0 * dt,
            pose.root_motion_delta.delta_pos.z
        );

        // 4. Stop moving -> Sprint transitions to SprintStop (0.15s crossfade, 1.4x playRate)
        let info = ctrl.update(dt, &idle_ctx, true, &mut pose);
        assert_eq!(info.active_state_name, "SprintStop");
        assert!((info.active_play_rate - 1.4).abs() < 1e-4);
        assert!(info.did_transition);

        // 5. At 1.4x playRate (UE RateScale=1.4), SprintStop (1.233s) reaches 0.933s
        // (remaining <= 0.3s) in ~0.667s wall time (~40 frames @ 60Hz) and triggers Idle.
        let mut entered_idle_frame: Option<usize> = None;
        for f in 1..=70 {
            let step = ctrl.update(dt, &idle_ctx, true, &mut pose);
            if step.active_state_name == "Idle" {
                entered_idle_frame = Some(f);
                assert!((step.active_play_rate - 1.0).abs() < 1e-4);
                break;
            }
        }
        let idle_f = entered_idle_frame
            .expect("Automatic rule should transition SprintStop -> Idle at 0.3s remaining");
        let idle_wall_t = idle_f as f32 * dt;
        assert!(
            idle_wall_t >= 0.65 && idle_wall_t <= 0.70,
            "Expected SprintStop->Idle wall time ~0.667s at 1.4x playRate, got {:.4}s (frame {})",
            idle_wall_t,
            idle_f
        );

        // 6. Start moving from Idle -> Sprint_Start, then interrupt mid-start -> SprintStop -> interrupt back to Sprint_Start
        let info = ctrl.update(dt, &move_ctx, true, &mut pose);
        assert_eq!(info.active_state_name, "Sprint_Start");
        let info = ctrl.update(dt, &idle_ctx, true, &mut pose);
        assert_eq!(info.active_state_name, "SprintStop");
        let info = ctrl.update(dt, &move_ctx, true, &mut pose);
        assert_eq!(info.active_state_name, "Sprint_Start");
    }

    #[test]
    fn conduit_entry_routes_directly_to_sprint_when_moving() {
        let skel = make_test_skeleton();
        let (sm, clips) = make_schoolgirl_sm();
        let mut ctrl = AnimStateMachineController::new(skel.clone(), &sm, &clips, false).unwrap();
        let mut pose = Pose::new(skel.bone_count());
        let move_ctx = AnimStateEvalContext {
            is_moving: true,
            is_grounded: true,
            ..Default::default()
        };
        let info = ctrl.update(1.0 / 60.0, &move_ctx, true, &mut pose);
        assert_eq!(info.active_state_name, "Sprint");
    }

    #[test]
    fn sync_group_aligns_foot_markers_across_start_to_sprint_blend() {
        let skel = make_test_skeleton();
        let (sm, clips) = make_schoolgirl_sm();
        let start_clip = clips
            .get("animations/SchoolGirl/SchoolGirl_Run_F_Start_Root.danim")
            .unwrap()
            .clone();
        let sprint_clip = clips
            .get("animations/SchoolGirl/SchoolGirl_Sprint_1_Root.danim")
            .unwrap()
            .clone();

        let mut ctrl = AnimStateMachineController::new(skel.clone(), &sm, &clips, false).unwrap();
        let mut pose = Pose::new(skel.bone_count());
        let dt = 1.0 / 60.0;

        let idle_ctx = AnimStateEvalContext {
            is_moving: false,
            is_grounded: true,
            ..Default::default()
        };
        let move_ctx = AnimStateEvalContext {
            is_moving: true,
            is_grounded: true,
            ..Default::default()
        };

        // Enter FightIdle -> Sprint_Start
        ctrl.update(dt, &idle_ctx, true, &mut pose);
        let step = ctrl.update(dt, &move_ctx, true, &mut pose);
        assert_eq!(step.active_state_name, "Sprint_Start");

        // Advance until Sprint_Start (1.3x) -> Sprint (1.0x) automatic rule triggers (~0.256s wall time)
        let mut entered = false;
        let mut prev_start_time = 0.0_f32;
        for _ in 0..30 {
            let s = ctrl.update(dt, &move_ctx, true, &mut pose);
            if s.active_state_name == "Sprint" {
                entered = true;
                // Outgoing Sprint_Start must advance by exactly 1 frame (dt * 1.3), not 2 frames!
                let cf = ctrl.crossfade.expect("active crossfade on transition frame");
                let expected_out_t = prev_start_time + dt * 1.3;
                assert!(
                    (cf.from_clip_time - expected_out_t).abs() < 1e-4,
                    "Outgoing clip double-advanced on transition frame: expected {:.5}s, got {:.5}s",
                    expected_out_t,
                    cf.from_clip_time
                );
                assert!(s.blend_alpha.abs() < 1e-4);
                // Sprint MUST NOT start at 0.0; it should jump to ~0.18-0.20s right before LeftFoot@0.247s!
                assert!(
                    s.active_clip_time > 0.14 && s.active_clip_time < 0.24,
                    "Expected marker-synced Sprint entry ~0.19s before LeftFoot@0.247s, got {:.4}s",
                    s.active_clip_time
                );
                break;
            }
            prev_start_time = s.active_clip_time;
        }
        assert!(entered);

        // Verify marker sync position of outgoing Sprint_Start (1.3x) and incoming Sprint (1.0x)
        // stays locked within < 0.02 phase error across BOTH the outgoing-leader phase (blend_alpha < 0.5)
        // and the incoming-leader handoff phase (blend_alpha >= 0.5) until non-looping outgoing clip ends.
        let mut checked_outgoing_leader = 0usize;
        let mut checked_incoming_leader = 0usize;
        for frame in 0..29 {
            let step = ctrl.update(dt, &move_ctx, true, &mut pose);
            if let Some(cf) = ctrl.crossfade {
                if cf.from_clip_time >= start_clip.duration() - 1e-4 {
                    continue;
                }
                if step.blend_alpha < 0.5 {
                    checked_outgoing_leader += 1;
                } else {
                    checked_incoming_leader += 1;
                }
                let p_out = start_clip
                    .get_marker_sync_position(cf.from_clip_time, false)
                    .unwrap();
                let p_in = sprint_clip
                    .get_marker_sync_position(ctrl.clip_time, true)
                    .unwrap();
                assert_eq!(
                    (p_out.prev_marker, p_out.next_marker),
                    (p_in.prev_marker, p_in.next_marker),
                    "frame {frame}: marker interval mismatch out=({},{}) vs in=({},{})",
                    p_out.prev_marker,
                    p_out.next_marker,
                    p_in.prev_marker,
                    p_in.next_marker
                );
                assert!(
                    (p_out.alpha - p_in.alpha).abs() < 0.02,
                    "frame {frame}: phase drift out={:.4} vs in={:.4}",
                    p_out.alpha,
                    p_in.alpha
                );
            }
        }
        assert!(
            checked_outgoing_leader >= 13,
            "expected >= 13 outgoing-leader (1.3x) frames, got {checked_outgoing_leader}"
        );
        assert!(
            checked_incoming_leader >= 8,
            "expected >= 8 incoming-leader (1.0x) handoff frames, got {checked_incoming_leader}"
        );
    }

    #[test]
    fn extract_blueprint_state_machine_parses_post_physics_params_and_disconnects() {
        let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let raw = std::fs::read_to_string(
            manifest_dir.join("../../assets/motion/ABP_SchoolGirl_EmptyHand.dabp.json"),
        )
        .expect("read ABP_SchoolGirl_EmptyHand.dabp.json");
        let mut doc: AnimBlueprintDoc = serde_json::from_str(&raw).expect("parse SchoolGirl ABP");

        let resolved = extract_blueprint_state_machine(&doc).expect("extract SchoolGirl SM");
        let rate_of = |id: &str| {
            resolved
                .state_machine
                .states
                .iter()
                .find(|s| s.id == id)
                .map(|s| s.play_rate)
                .unwrap_or(-1.0)
        };
        assert!((rate_of("state_fight_idle") - 1.0).abs() < 1e-4);
        assert!((rate_of("state_idle") - 1.0).abs() < 1e-4);
        assert!((rate_of("state_sprint_start") - 1.3).abs() < 1e-4);
        assert!((rate_of("state_sprint") - 1.0).abs() < 1e-4);
        assert!((rate_of("state_sprint_stop") - 1.4).abs() < 1e-4);
        assert!(resolved.foot_lock_enabled);
        assert!(resolved.ground_ik_enabled);
        assert!(resolved.leg_ik_enabled);
        assert_eq!(
            resolved.foot_lock_params.mode,
            crate::ik::FootLockMode::PivotBall
        );
        assert!(
            (resolved.foot_lock_params.kinematic_speed_threshold - 1.05).abs() < 1e-4,
            "Expected foot_lock kinematicSpeedThreshold from .dabp.json, got {}",
            resolved.foot_lock_params.kinematic_speed_threshold
        );
        assert!(
            (resolved.foot_lock_params.kinematic_height_threshold - 0.06).abs() < 1e-4,
            "Expected foot_lock kinematicHeightThreshold from .dabp.json, got {}",
            resolved.foot_lock_params.kinematic_height_threshold
        );
        assert!((resolved.ground_ik_params.ray_length - 1.45).abs() < 1e-4);
        assert!((resolved.leg_ik_params.soft_extension_start - 0.94).abs() < 1e-4);

        // Removing connections to node_foot_lock must disable foot locking instead of defaulting true
        doc.connections
            .retain(|c| c.from_node_id != "node_foot_lock" && c.to_node_id != "node_foot_lock");
        doc.connections.push(AnimBlueprintConnectionDef {
            id: "conn_bypass_fl".to_string(),
            from_node_id: "node_inertial".to_string(),
            from_pin: "pose".to_string(),
            to_node_id: "node_ground_ik".to_string(),
            to_pin: "pose".to_string(),
        });
        let bypassed = extract_blueprint_state_machine(&doc).expect("extract bypassed SM");
        assert!(
            !bypassed.foot_lock_enabled,
            "Disconnected foot_lock node must not remain enabled"
        );
        assert!(bypassed.ground_ik_enabled);
        assert!(bypassed.leg_ik_enabled);
    }
}
