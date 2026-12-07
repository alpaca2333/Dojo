//! Full PoseSearch Motion Matching core:
//! - Serde data models for `.dschema.json`, `.dmm.json`, `.dnorm.json`
//! - Schema compiler (`velocityDirXZ`, bone `rotation` dual-axis Heading, normalization groups)
//! - Faithful feature extraction honoring `samplingRange`, `loopingOverride`, `excludeFromDatabaseStart/End`,
//!   cost biases, and `.danim` PoseSearch notify states
//! - Single-DB & Cross-DB NormalizationSet vector-norm L2 MAD normalization
//! - Jacobi symmetric eigensolver PCA + axis-aligned KD-Tree over non-blocked poses
//! - `Arc`-enforced immutable `ReadonlyMotionMatchingBundle` & `MotionMatchingAssetCache`

use crate::{
    chooser::{MotionMatchingSourceKind, PoseSearchChooserDoc},
    danim::DanimClip,
    pose::{sample_clip_root_transform_extended_with_loop, Pose},
    skeleton::{CompiledBinding, DojoSkeleton},
};
use glam::{Quat, Vec3};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub use crate::chooser::{
    build_chooser_table_map, collect_chooser_database_paths, evaluate_chooser_cell,
    evaluate_chooser_row, evaluate_motion_chooser, evaluate_motion_chooser_with_scratch,
    ChooserCellCondition, ChooserColumnDef, ChooserColumnKind, ChooserEnumOp,
    ChooserEvaluationMode, ChooserRowDef, ChooserRowOutput, ChooserTableNode, MotionContextField,
    MotionGait, MotionMatchingInterruptMode, MotionMatchingQueryContext, MotionMovementMode,
    MotionMovementState, MotionStance,
};
pub use crate::controller::{
    ChannelCostEntry, MotionMatchingController, MotionMatchingDebugSnapshot,
    MotionMatchingDriveMode, MotionMatchingRuntimeOverrides, MotionMatchingTransitionLog,
    PoseHistory, PoseInertializer, PoseSearchCost, PoseSearchResult,
};
pub use crate::steerer::{
    RootMotionSteerInput, RootMotionSteerOutput, RootMotionSteerer, RootMotionSteererConfig,
};
pub use crate::trajectory::{
    TrajectoryPredictor, TrajectoryPredictorConfig, TransformTrajectory, TransformTrajectorySample,
};

// ===========================================================================
// 1. Schema, Database & NormalizationSet Serde Data Models (1:1 JSON Parity)
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PoseSearchDataPreprocessor {
    None,
    #[default]
    Normalize,
    NormalizeOnlyByDeviation,
    NormalizeWithCommonSchema,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum PoseSearchInputQueryPose {
    #[default]
    UseContinuingPose,
    UseCharacterPose,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrajectorySampleDef {
    #[serde(default)]
    pub id: String,
    pub offset: f32,
    #[serde(default)]
    pub flags: Vec<String>,
    #[serde(default = "default_one")]
    pub weight: f32,
    #[serde(default)]
    pub normalization_group: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseBoneSampleDef {
    #[serde(default)]
    pub id: String,
    pub bone_name: String,
    #[serde(default)]
    pub flags: Vec<String>,
    #[serde(default = "default_one")]
    pub weight: f32,
    #[serde(default)]
    pub normalization_group: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SchemaChannelDef {
    #[serde(rename_all = "camelCase")]
    Trajectory {
        #[serde(default)]
        id: String,
        #[serde(default)]
        label: String,
        #[serde(default = "default_one")]
        weight: f32,
        #[serde(default)]
        samples: Vec<TrajectorySampleDef>,
    },
    #[serde(rename_all = "camelCase")]
    Pose {
        #[serde(default)]
        id: String,
        #[serde(default)]
        label: String,
        #[serde(default = "default_one")]
        weight: f32,
        #[serde(default)]
        input_query_pose: PoseSearchInputQueryPose,
        #[serde(default = "default_true")]
        use_character_space_velocities: bool,
        #[serde(default)]
        sampled_bones: Vec<PoseBoneSampleDef>,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSearchSchemaDoc {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_sr")]
    pub sample_rate: u32,
    #[serde(default)]
    pub data_preprocessor: PoseSearchDataPreprocessor,
    #[serde(default)]
    pub channels: Vec<SchemaChannelDef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PoseSearchMode {
    #[default]
    PcaKdtree,
    BruteForce,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LoopingOverride {
    #[default]
    Default,
    Loop,
    NoLoop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSearchDatabaseAssetEntry {
    #[serde(default)]
    pub id: String,
    pub anim_path: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub disable_reselection: bool,
    #[serde(default)]
    pub looping_override: LoopingOverride,
    #[serde(default)]
    pub sampling_range: [f32; 2],
    #[serde(default)]
    pub cost_bias: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSearchDatabaseDoc {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub schema_path: String,
    #[serde(default)]
    pub preview_model_path: Option<String>,
    #[serde(default)]
    pub normalization_set_path: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,

    #[serde(default = "default_cont_bias")]
    pub continuing_pose_cost_bias: f32,
    #[serde(default)]
    pub base_cost_bias: f32,
    #[serde(default = "default_loop_bias")]
    pub looping_cost_bias: f32,

    #[serde(default)]
    pub exclude_from_database_start: f32,
    #[serde(default = "default_exclude_end")]
    pub exclude_from_database_end: f32,

    #[serde(default)]
    pub search_mode: PoseSearchMode,
    #[serde(default = "default_pcs")]
    pub number_of_principal_components: usize,
    #[serde(default = "default_leaf")]
    pub kd_tree_max_leaf_size: usize,
    #[serde(default = "default_knn")]
    pub kd_tree_query_num_neighbors: usize,

    #[serde(default = "default_jump_thresh")]
    pub pose_jump_threshold_time: [f32; 2],
    #[serde(default = "default_reselect_hist")]
    pub pose_reselect_history: f32,
    #[serde(default)]
    pub search_throttle_time: f32,

    #[serde(default = "default_blend_time")]
    pub blend_time: f32,
    #[serde(default = "default_true")]
    pub use_inertialization: bool,
    #[serde(default = "default_play_rate")]
    pub play_rate_range: [f32; 2],

    #[serde(default)]
    pub assets: Vec<PoseSearchDatabaseAssetEntry>,
}

impl Default for PoseSearchDatabaseDoc {
    fn default() -> Self {
        Self {
            version: 1,
            name: "PSD_Default".to_string(),
            schema_path: String::new(),
            preview_model_path: None,
            normalization_set_path: None,
            tags: Vec::new(),
            continuing_pose_cost_bias: -0.01,
            base_cost_bias: 0.0,
            looping_cost_bias: -0.005,
            exclude_from_database_start: 0.0,
            exclude_from_database_end: -0.3,
            search_mode: PoseSearchMode::PcaKdtree,
            number_of_principal_components: 4,
            kd_tree_max_leaf_size: 16,
            kd_tree_query_num_neighbors: 200,
            pose_jump_threshold_time: [-0.15, 0.15],
            pose_reselect_history: 0.3,
            search_throttle_time: 0.0,
            blend_time: 0.2,
            use_inertialization: true,
            play_rate_range: [0.85, 1.15],
            assets: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSearchNormalizationSetDoc {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub databases: Vec<String>,
}

fn default_one() -> f32 {
    1.0
}
fn default_true() -> bool {
    true
}
fn default_v1() -> u32 {
    1
}
fn default_sr() -> u32 {
    30
}
fn default_cont_bias() -> f32 {
    -0.01
}
fn default_loop_bias() -> f32 {
    -0.005
}
fn default_exclude_end() -> f32 {
    -0.3
}
fn default_pcs() -> usize {
    4
}
fn default_leaf() -> usize {
    16
}
fn default_knn() -> usize {
    200
}
fn default_jump_thresh() -> [f32; 2] {
    [-0.15, 0.15]
}
fn default_reselect_hist() -> f32 {
    0.3
}
fn default_blend_time() -> f32 {
    0.2
}
fn default_play_rate() -> [f32; 2] {
    [0.85, 1.15]
}

fn parse_css_hex_color(hex: Option<&str>, fallback: u32) -> u32 {
    let Some(s) = hex else {
        return fallback;
    };
    let clean = s.trim().trim_start_matches('#');
    u32::from_str_radix(clean, 16).unwrap_or(fallback)
}

// ===========================================================================
// 2. Compiled Schema & Feature Encoding Helpers
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeatureSource {
    Trajectory,
    Bone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeatureKind {
    Position,
    Velocity,
    Heading,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HeadingAxis {
    X,
    Y,
    Z,
}

impl HeadingAxis {
    #[inline]
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::X => "x",
            Self::Y => "y",
            Self::Z => "z",
        }
    }

    #[inline]
    pub fn rotate_by(&self, q: Quat) -> Vec3 {
        let base = match self {
            Self::X => Vec3::X,
            Self::Y => Vec3::Y,
            Self::Z => Vec3::Z,
        };
        q * base
    }
}

#[derive(Debug, Clone)]
pub struct CompiledFeatureChannel {
    pub index: usize,
    pub parent_channel_id: String,
    pub parent_label: String,
    pub label: String,
    pub source: FeatureSource,
    pub kind: FeatureKind,
    pub offset: usize,
    pub cardinality: usize,
    pub strip_y: bool,
    pub normalize: bool,
    pub weight: f32,
    pub normalization_group: String,
    pub sample_time_offset: f32,
    pub bone_name: String,
    pub heading_axis: HeadingAxis,
    pub input_query_pose: PoseSearchInputQueryPose,
    pub use_character_space_velocities: bool,
    pub color_hex: u32,
}

#[derive(Debug, Clone)]
pub struct CompiledSchema {
    pub name: String,
    pub sample_rate: u32,
    pub data_preprocessor: PoseSearchDataPreprocessor,
    pub feature_dim: usize,
    pub channels: Vec<CompiledFeatureChannel>,
    pub required_bone_names: Vec<String>,
    /// Indices of non-normalized trajectory velocity channels (for PlayRate speed-ratio warping).
    pub trajectory_velocity_channel_indices: Vec<usize>,
    /// Deterministic structural key for per-schema query vector caching across candidate DBs.
    pub schema_key: String,
}

pub fn compile_pose_search_schema(doc: &PoseSearchSchemaDoc) -> CompiledSchema {
    let sample_rate = doc.sample_rate.clamp(5, 240);
    let mut channels = Vec::new();
    let mut required_bone_names = Vec::new();
    let mut bone_seen = HashSet::new();
    let mut trajectory_velocity_channel_indices = Vec::new();
    let mut cursor = 0usize;

    let mut push = |mut spec: CompiledFeatureChannel| {
        let idx = channels.len();
        spec.index = idx;
        spec.offset = cursor;
        if spec.source == FeatureSource::Trajectory
            && spec.kind == FeatureKind::Velocity
            && !spec.normalize
        {
            trajectory_velocity_channel_indices.push(idx);
        }
        cursor += spec.cardinality;
        channels.push(spec);
    };

    for ch in &doc.channels {
        match ch {
            SchemaChannelDef::Trajectory {
                id,
                label,
                weight: parent_w,
                samples,
            } => {
                let pw = parent_w.max(0.0);
                let p_label = if label.is_empty() {
                    "Trajectory".to_string()
                } else {
                    label.clone()
                };
                for s in samples {
                    let w = s.weight.max(0.0) * pw;
                    let color_hex = parse_css_hex_color(s.color.as_deref(), 0x2f81f7);
                    let offset_tag = format!("{:+.2}s", s.offset);
                    let norm_group = s
                        .normalization_group
                        .as_deref()
                        .unwrap_or("")
                        .trim()
                        .to_string();

                    let has_pos_3d = s.flags.iter().any(|f| f == "position");
                    let has_pos_xz = s.flags.iter().any(|f| f == "positionXZ");
                    if has_pos_3d || has_pos_xz {
                        let strip_y = !has_pos_3d && has_pos_xz;
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!(
                                "Traj Pos{} {}",
                                if strip_y { "_XZ" } else { "" },
                                offset_tag
                            ),
                            source: FeatureSource::Trajectory,
                            kind: FeatureKind::Position,
                            offset: 0,
                            cardinality: if strip_y { 2 } else { 3 },
                            strip_y,
                            normalize: false,
                            weight: w,
                            normalization_group: norm_group.clone(),
                            sample_time_offset: s.offset,
                            bone_name: "root".to_string(),
                            heading_axis: HeadingAxis::Z,
                            input_query_pose: PoseSearchInputQueryPose::UseCharacterPose,
                            use_character_space_velocities: false,
                            color_hex,
                        });
                    }

                    let has_vel_3d = s.flags.iter().any(|f| f == "velocity");
                    let has_vel_xz = s.flags.iter().any(|f| f == "velocityXZ");
                    if has_vel_3d || has_vel_xz {
                        let strip_y = !has_vel_3d && has_vel_xz;
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!(
                                "Traj Vel{} {}",
                                if strip_y { "_XZ" } else { "" },
                                offset_tag
                            ),
                            source: FeatureSource::Trajectory,
                            kind: FeatureKind::Velocity,
                            offset: 0,
                            cardinality: if strip_y { 2 } else { 3 },
                            strip_y,
                            normalize: false,
                            weight: w,
                            normalization_group: norm_group.clone(),
                            sample_time_offset: s.offset,
                            bone_name: "root".to_string(),
                            heading_axis: HeadingAxis::Z,
                            input_query_pose: PoseSearchInputQueryPose::UseCharacterPose,
                            use_character_space_velocities: false,
                            color_hex,
                        });
                    }

                    if s.flags.iter().any(|f| f == "velocityDirXZ") {
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!("Traj VelDir_XZ {}", offset_tag),
                            source: FeatureSource::Trajectory,
                            kind: FeatureKind::Velocity,
                            offset: 0,
                            cardinality: 2,
                            strip_y: true,
                            normalize: true,
                            weight: w,
                            normalization_group: norm_group.clone(),
                            sample_time_offset: s.offset,
                            bone_name: "root".to_string(),
                            heading_axis: HeadingAxis::Z,
                            input_query_pose: PoseSearchInputQueryPose::UseCharacterPose,
                            use_character_space_velocities: false,
                            color_hex,
                        });
                    }

                    let has_face_3d = s.flags.iter().any(|f| f == "facing" || f == "heading");
                    let has_face_xz = s.flags.iter().any(|f| f == "facingXZ" || f == "headingXZ");
                    if has_face_3d || has_face_xz {
                        let strip_y = !has_face_3d && has_face_xz;
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!(
                                "Traj Face{} {}",
                                if strip_y { "_XZ" } else { "" },
                                offset_tag
                            ),
                            source: FeatureSource::Trajectory,
                            kind: FeatureKind::Heading,
                            offset: 0,
                            cardinality: if strip_y { 2 } else { 3 },
                            strip_y,
                            normalize: true,
                            weight: w,
                            normalization_group: norm_group,
                            sample_time_offset: s.offset,
                            bone_name: "root".to_string(),
                            heading_axis: HeadingAxis::Z,
                            input_query_pose: PoseSearchInputQueryPose::UseCharacterPose,
                            use_character_space_velocities: false,
                            color_hex,
                        });
                    }
                }
            }
            SchemaChannelDef::Pose {
                id,
                label,
                weight: parent_w,
                input_query_pose,
                use_character_space_velocities,
                sampled_bones,
            } => {
                let pw = parent_w.max(0.0);
                let p_label = if label.is_empty() {
                    "Pose".to_string()
                } else {
                    label.clone()
                };
                for b in sampled_bones {
                    let bone_name = b.bone_name.trim().to_string();
                    if bone_name.is_empty() {
                        continue;
                    }
                    if bone_seen.insert(bone_name.clone()) {
                        required_bone_names.push(bone_name.clone());
                    }

                    let w = b.weight.max(0.0) * pw;
                    let color_hex = parse_css_hex_color(b.color.as_deref(), 0x22c55e);
                    let norm_group = b
                        .normalization_group
                        .as_deref()
                        .unwrap_or("")
                        .trim()
                        .to_string();

                    if b.flags.iter().any(|f| f == "position") {
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!("Pos {}", bone_name),
                            source: FeatureSource::Bone,
                            kind: FeatureKind::Position,
                            offset: 0,
                            cardinality: 3,
                            strip_y: false,
                            normalize: false,
                            weight: w,
                            normalization_group: norm_group.clone(),
                            sample_time_offset: 0.0,
                            bone_name: bone_name.clone(),
                            heading_axis: HeadingAxis::Z,
                            input_query_pose: *input_query_pose,
                            use_character_space_velocities: *use_character_space_velocities,
                            color_hex,
                        });
                    }

                    if b.flags.iter().any(|f| f == "velocity") {
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!("Vel {}", bone_name),
                            source: FeatureSource::Bone,
                            kind: FeatureKind::Velocity,
                            offset: 0,
                            cardinality: 3,
                            strip_y: false,
                            normalize: false,
                            weight: w,
                            normalization_group: norm_group.clone(),
                            sample_time_offset: 0.0,
                            bone_name: bone_name.clone(),
                            heading_axis: HeadingAxis::Z,
                            input_query_pose: *input_query_pose,
                            use_character_space_velocities: *use_character_space_velocities,
                            color_hex,
                        });
                    }

                    if b.flags.iter().any(|f| f == "rotation") {
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!("RotX {}", bone_name),
                            source: FeatureSource::Bone,
                            kind: FeatureKind::Heading,
                            offset: 0,
                            cardinality: 3,
                            strip_y: false,
                            normalize: true,
                            weight: w,
                            normalization_group: norm_group.clone(),
                            sample_time_offset: 0.0,
                            bone_name: bone_name.clone(),
                            heading_axis: HeadingAxis::X,
                            input_query_pose: *input_query_pose,
                            use_character_space_velocities: *use_character_space_velocities,
                            color_hex,
                        });
                        push(CompiledFeatureChannel {
                            index: 0,
                            parent_channel_id: id.clone(),
                            parent_label: p_label.clone(),
                            label: format!("RotZ {}", bone_name),
                            source: FeatureSource::Bone,
                            kind: FeatureKind::Heading,
                            offset: 0,
                            cardinality: 3,
                            strip_y: false,
                            normalize: true,
                            weight: w,
                            normalization_group: norm_group,
                            sample_time_offset: 0.0,
                            bone_name,
                            heading_axis: HeadingAxis::Z,
                            input_query_pose: *input_query_pose,
                            use_character_space_velocities: *use_character_space_velocities,
                            color_hex,
                        });
                    }
                }
            }
            SchemaChannelDef::Other => {}
        }
    }

    // Build deterministic structural key for per-schema query vector sharing
    let mut schema_key = format!("{}|sr={}|dim={}", doc.name, sample_rate, cursor);
    for ch in &channels {
        schema_key.push('|');
        schema_key.push_str(&compute_common_channel_normalization_key(ch));
        schema_key.push_str(match ch.input_query_pose {
            PoseSearchInputQueryPose::UseContinuingPose => ":c",
            PoseSearchInputQueryPose::UseCharacterPose => ":h",
        });
        schema_key.push(if ch.use_character_space_velocities {
            '1'
        } else {
            '0'
        });
    }

    CompiledSchema {
        name: doc.name.clone(),
        sample_rate,
        data_preprocessor: doc.data_preprocessor,
        feature_dim: cursor,
        channels,
        required_bone_names,
        trajectory_velocity_channel_indices,
        schema_key,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeatureNormalizeMode {
    None,
    Unit,
    ClampUnit,
}

/// Encodes a 3D vector into a feature vector buffer with optional XZ projection and
/// normalization / unit-disk clamping (UE 5.8 `FFeatureVectorHelper::EncodeVector`).
#[inline]
pub fn encode_feature_vec3(
    out: &mut [f32],
    offset: usize,
    v: Vec3,
    strip_y: bool,
    mode: FeatureNormalizeMode,
) {
    if strip_y {
        let mut x = v.x;
        let mut z = v.z;
        match mode {
            FeatureNormalizeMode::ClampUnit => {
                let len = x.hypot(z);
                if len > 1.0 {
                    x /= len;
                    z /= len;
                }
            }
            FeatureNormalizeMode::Unit => {
                let len = x.hypot(z);
                if len > 1e-5 {
                    x /= len;
                    z /= len;
                } else {
                    x = 0.0;
                    z = 0.0;
                }
            }
            FeatureNormalizeMode::None => {}
        }
        out[offset] = x;
        out[offset + 1] = z;
    } else {
        let mut x = v.x;
        let mut y = v.y;
        let mut z = v.z;
        match mode {
            FeatureNormalizeMode::ClampUnit => {
                let len = (x * x + y * y + z * z).sqrt();
                if len > 1.0 {
                    x /= len;
                    y /= len;
                    z /= len;
                }
            }
            FeatureNormalizeMode::Unit => {
                let len = (x * x + y * y + z * z).sqrt();
                if len > 1e-5 {
                    x /= len;
                    y /= len;
                    z /= len;
                } else {
                    x = 0.0;
                    y = 0.0;
                    z = 0.0;
                }
            }
            FeatureNormalizeMode::None => {}
        }
        out[offset] = x;
        out[offset + 1] = y;
        out[offset + 2] = z;
    }
}

#[inline]
pub fn decode_feature_vec3(vec: &[f32], offset: usize, strip_y: bool) -> Vec3 {
    if strip_y {
        Vec3::new(vec[offset], 0.0, vec[offset + 1])
    } else {
        Vec3::new(vec[offset], vec[offset + 1], vec[offset + 2])
    }
}

/// Estimates speed ratio between query and matched pose using non-normalized trajectory
/// velocity channels (UE 5.8 `UPoseSearchFeatureChannel_Trajectory::GetEstimatedSpeedRatio`).
pub fn estimate_trajectory_speed_ratio(
    schema: &CompiledSchema,
    query_vec: &[f32],
    pose_vec: &[f32],
) -> f32 {
    let mut query_speed_sum = 0.0_f32;
    let mut pose_speed_sum = 0.0_f32;
    for &ch_idx in &schema.trajectory_velocity_channel_indices {
        let ch = &schema.channels[ch_idx];
        let qv = decode_feature_vec3(query_vec, ch.offset, ch.strip_y);
        let pv = decode_feature_vec3(pose_vec, ch.offset, ch.strip_y);
        query_speed_sum += qv.length();
        pose_speed_sum += pv.length();
    }
    if pose_speed_sum > 0.15 {
        query_speed_sum / pose_speed_sum
    } else {
        1.0
    }
}

// ===========================================================================
// 3. Normalization Keys & Feature Extraction
// ===========================================================================

const MIN_FEATURE_MEAN_DEVIATION: f64 = 0.1;

fn compute_self_normalization_group_key(ch: &CompiledFeatureChannel) -> String {
    if !ch.normalization_group.is_empty() {
        format!(
            "grp:{}:{}:{}",
            match ch.kind {
                FeatureKind::Position => "position",
                FeatureKind::Velocity => "velocity",
                FeatureKind::Heading => "heading",
            },
            ch.cardinality,
            ch.normalization_group
        )
    } else {
        format!("ch:{}", ch.index)
    }
}

/// Semantic key used across multiple databases/schemas inside a NormalizationSet
/// (`NormalizeWithCommonSchema`). Channels with the same physical feature definition
/// (or explicit `normalization_group`) pool raw samples to compute a single shared L2 MAD.
pub fn compute_common_channel_normalization_key(ch: &CompiledFeatureChannel) -> String {
    let src = match ch.source {
        FeatureSource::Trajectory => "trajectory",
        FeatureSource::Bone => "bone",
    };
    let kind = match ch.kind {
        FeatureKind::Position => "position",
        FeatureKind::Velocity => "velocity",
        FeatureKind::Heading => "heading",
    };
    let sy = if ch.strip_y { 1 } else { 0 };
    let nm = if ch.normalize { 1 } else { 0 };
    if !ch.normalization_group.is_empty() {
        format!(
            "grp:{src}:{kind}:{}:{sy}:{nm}:{}",
            ch.cardinality, ch.normalization_group
        )
    } else {
        format!(
            "sem:{src}:{kind}:{}:{sy}:{nm}:{:.4}:{}:{}",
            ch.cardinality,
            ch.sample_time_offset,
            ch.bone_name,
            ch.heading_axis.as_str()
        )
    }
}

#[inline]
fn wrap_or_clamp_time(t: f32, dur: f32, is_looping: bool) -> f32 {
    if is_looping && dur > 1e-4 {
        t.rem_euclid(dur)
    } else {
        t.clamp(0.0, dur)
    }
}

/// Extracts a full raw feature vector for a single clip at `sample_time` according to `schema`.
#[allow(clippy::too_many_arguments)]
pub fn extract_clip_feature_vector_at_time(
    clip: &DanimClip,
    binding: &CompiledBinding,
    skeleton: &DojoSkeleton,
    schema: &CompiledSchema,
    channel_bone_indices: &[Option<usize>],
    sample_time: f32,
    is_looping: bool,
    out_vec: &mut [f32],
    pose_cur: &mut Pose,
    pose_prev: &mut Pose,
    pose_next: &mut Pose,
) {
    let dt = 1.0 / (schema.sample_rate.max(10) as f32);
    let dur = clip.duration();

    let (origin_pos, origin_rot) =
        sample_clip_root_transform_extended_with_loop(clip, sample_time, is_looping);
    let inv_origin_rot = origin_rot.inverse();

    let has_bone_channels = !schema.required_bone_names.is_empty();
    let prev_sample_time = wrap_or_clamp_time(sample_time - dt, dur, is_looping);
    let next_sample_time = wrap_or_clamp_time(sample_time + dt, dur, is_looping);

    if has_bone_channels {
        let strip_rm = clip.has_root_motion();
        pose_cur.sample_clip(clip, binding, skeleton, sample_time, strip_rm);
        pose_cur.compute_component_space(skeleton);

        pose_prev.sample_clip(clip, binding, skeleton, prev_sample_time, strip_rm);
        pose_prev.compute_component_space(skeleton);

        pose_next.sample_clip(clip, binding, skeleton, next_sample_time, strip_rm);
        pose_next.compute_component_space(skeleton);
    }

    for (ci, ch) in schema.channels.iter().enumerate() {
        let off = ch.offset;
        match ch.source {
            FeatureSource::Trajectory => {
                let target_t = sample_time + ch.sample_time_offset;
                match ch.kind {
                    FeatureKind::Position => {
                        let (rp, _) = sample_clip_root_transform_extended_with_loop(
                            clip, target_t, is_looping,
                        );
                        let local = inv_origin_rot * (rp - origin_pos);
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
                        let (pa, _) = sample_clip_root_transform_extended_with_loop(
                            clip,
                            target_t - dt,
                            is_looping,
                        );
                        let (pb, _) = sample_clip_root_transform_extended_with_loop(
                            clip,
                            target_t + dt,
                            is_looping,
                        );
                        let vel_local = inv_origin_rot * ((pb - pa) / (2.0 * dt));
                        encode_feature_vec3(
                            out_vec,
                            off,
                            vel_local,
                            ch.strip_y,
                            if ch.normalize {
                                FeatureNormalizeMode::ClampUnit
                            } else {
                                FeatureNormalizeMode::None
                            },
                        );
                    }
                    FeatureKind::Heading => {
                        let (_, rr) = sample_clip_root_transform_extended_with_loop(
                            clip, target_t, is_looping,
                        );
                        let rel_rot = (inv_origin_rot * rr).normalize();
                        let axis_v = ch.heading_axis.rotate_by(rel_rot);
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
                let Some(bone_idx) = channel_bone_indices.get(ci).copied().flatten() else {
                    for k in 0..ch.cardinality {
                        out_vec[off + k] = 0.0;
                    }
                    continue;
                };

                match ch.kind {
                    FeatureKind::Position => {
                        let p = pose_cur.component_position(bone_idx);
                        encode_feature_vec3(
                            out_vec,
                            off,
                            p,
                            ch.strip_y,
                            if ch.normalize {
                                FeatureNormalizeMode::Unit
                            } else {
                                FeatureNormalizeMode::None
                            },
                        );
                    }
                    FeatureKind::Velocity => {
                        let span = if is_looping {
                            2.0 * dt
                        } else {
                            (next_sample_time - prev_sample_time).max(1e-4)
                        };
                        let pa = pose_prev.component_position(bone_idx);
                        let pb = pose_next.component_position(bone_idx);
                        let vel = if ch.use_character_space_velocities {
                            (pb - pa) / span
                        } else {
                            let (rpa, rra) = sample_clip_root_transform_extended_with_loop(
                                clip,
                                sample_time - dt,
                                is_looping,
                            );
                            let (rpb, rrb) = sample_clip_root_transform_extended_with_loop(
                                clip,
                                sample_time + dt,
                                is_looping,
                            );
                            let wa = rra * pa + rpa;
                            let wb = rrb * pb + rpb;
                            inv_origin_rot * ((wb - wa) / (2.0 * dt))
                        };
                        encode_feature_vec3(
                            out_vec,
                            off,
                            vel,
                            ch.strip_y,
                            if ch.normalize {
                                FeatureNormalizeMode::ClampUnit
                            } else {
                                FeatureNormalizeMode::None
                            },
                        );
                    }
                    FeatureKind::Heading => {
                        let rot = pose_cur.component_rotation(bone_idx);
                        let axis_v = ch.heading_axis.rotate_by(rot);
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

// ===========================================================================
// 4. Jacobi Symmetric Eigensolver PCA + KD-Tree
// ===========================================================================

#[derive(Debug, Clone)]
pub struct PcaModel {
    pub input_dim: usize,
    pub num_components: usize,
    pub mean: Vec<f32>,
    /// Row-major `[num_components][input_dim]` orthonormal basis vectors.
    pub basis: Vec<f32>,
    pub explained_variance_ratio: f32,
}

impl PcaModel {
    pub fn fit(data: &[f32], num_rows: usize, dim: usize, target_k: usize) -> Self {
        let k = target_k.min(dim).clamp(1, 64);
        if num_rows == 0 || dim == 0 {
            return Self {
                input_dim: dim,
                num_components: if dim == 0 { 0 } else { k },
                mean: vec![0.0; dim],
                basis: vec![0.0; if dim == 0 { 0 } else { k * dim }],
                explained_variance_ratio: 1.0,
            };
        }

        let mut mean = vec![0.0_f64; dim];
        for r in 0..num_rows {
            let row = &data[r * dim..(r + 1) * dim];
            for c in 0..dim {
                mean[c] += row[c] as f64;
            }
        }
        let inv_n = 1.0 / (num_rows as f64);
        for m in &mut mean {
            *m *= inv_n;
        }

        // Covariance matrix (symmetric dim x dim)
        let mut cov = vec![0.0_f64; dim * dim];
        let inv_denom = 1.0 / (num_rows.saturating_sub(1).max(1) as f64);
        let mut centered_row = vec![0.0_f64; dim];
        for r in 0..num_rows {
            let row = &data[r * dim..(r + 1) * dim];
            for i in 0..dim {
                centered_row[i] = row[i] as f64 - mean[i];
            }
            for i in 0..dim {
                let di = centered_row[i];
                let cov_i = i * dim;
                for j in i..dim {
                    cov[cov_i + j] += di * centered_row[j];
                }
            }
        }
        for i in 0..dim {
            for j in i..dim {
                let v = cov[i * dim + j] * inv_denom;
                cov[i * dim + j] = v;
                cov[j * dim + i] = v;
            }
        }

        // Classical Jacobi cyclic rotations for exact orthonormal eigenvectors
        let mut vecs = vec![0.0_f64; dim * dim];
        for i in 0..dim {
            vecs[i * dim + i] = 1.0;
        }

        let max_sweeps = 64;
        for _ in 0..max_sweeps {
            let mut max_off = 0.0_f64;
            for p in 0..dim {
                for q in (p + 1)..dim {
                    let apq = cov[p * dim + q];
                    if apq.abs() > max_off {
                        max_off = apq.abs();
                    }
                    if apq.abs() < 1e-12 {
                        continue;
                    }
                    let app = cov[p * dim + p];
                    let aqq = cov[q * dim + q];
                    let tau = (aqq - app) / (2.0 * apq);
                    let t = if tau >= 0.0 {
                        1.0 / (tau + (1.0 + tau * tau).sqrt())
                    } else {
                        -1.0 / (-tau + (1.0 + tau * tau).sqrt())
                    };
                    let c = 1.0 / (1.0 + t * t).sqrt();
                    let s = t * c;

                    cov[p * dim + p] = app - t * apq;
                    cov[q * dim + q] = aqq + t * apq;
                    cov[p * dim + q] = 0.0;
                    cov[q * dim + p] = 0.0;

                    for r in 0..dim {
                        if r != p && r != q {
                            let arp = cov[r * dim + p];
                            let arq = cov[r * dim + q];
                            let nrp = c * arp - s * arq;
                            let nrq = s * arp + c * arq;
                            cov[r * dim + p] = nrp;
                            cov[p * dim + r] = nrp;
                            cov[r * dim + q] = nrq;
                            cov[q * dim + r] = nrq;
                        }
                    }

                    for r in 0..dim {
                        let vrp = vecs[r * dim + p];
                        let vrq = vecs[r * dim + q];
                        vecs[r * dim + p] = c * vrp - s * vrq;
                        vecs[r * dim + q] = s * vrp + c * vrq;
                    }
                }
            }
            if max_off < 1e-10 {
                break;
            }
        }

        let mut eig_pairs: Vec<(usize, f64)> = (0..dim)
            .map(|i| (i, cov[i * dim + i].max(0.0)))
            .collect();
        eig_pairs.sort_by(|a, b| b.1.total_cmp(&a.1));

        let total_var: f64 = eig_pairs.iter().map(|(_, v)| *v).sum();
        let kept_var: f64 = eig_pairs.iter().take(k).map(|(_, v)| *v).sum();

        let mut basis = vec![0.0_f32; k * dim];
        for (comp_i, &(col_idx, _)) in eig_pairs.iter().take(k).enumerate() {
            let mut norm_sq = 0.0_f64;
            for r in 0..dim {
                let v = vecs[r * dim + col_idx];
                norm_sq += v * v;
            }
            let inv_norm = 1.0 / norm_sq.sqrt().max(1e-12);
            for r in 0..dim {
                basis[comp_i * dim + r] = (vecs[r * dim + col_idx] * inv_norm) as f32;
            }
        }

        let explained = if total_var > 1e-8 {
            (kept_var / total_var).clamp(0.0, 1.0) as f32
        } else {
            1.0
        };

        Self {
            input_dim: dim,
            num_components: k,
            mean: mean.into_iter().map(|v| v as f32).collect(),
            basis,
            explained_variance_ratio: explained,
        }
    }

    #[inline]
    pub fn project(&self, weighted_feature: &[f32], out_pca: &mut [f32]) {
        for c in 0..self.num_components {
            let b_row = &self.basis[c * self.input_dim..(c + 1) * self.input_dim];
            let mut sum = 0.0_f32;
            for d in 0..self.input_dim {
                sum += (weighted_feature[d] - self.mean[d]) * b_row[d];
            }
            out_pca[c] = sum;
        }
    }

    /// Projects a raw query feature directly into weighted-centered PCA subspace without allocating.
    #[inline]
    pub fn project_raw(&self, raw_query: &[f32], weights_sqrt: &[f32], out_pca: &mut [f32]) {
        for c in 0..self.num_components {
            let b_row = &self.basis[c * self.input_dim..(c + 1) * self.input_dim];
            let mut sum = 0.0_f32;
            for d in 0..self.input_dim {
                sum += (raw_query[d] * weights_sqrt[d] - self.mean[d]) * b_row[d];
            }
            out_pca[c] = sum;
        }
    }
}

#[derive(Debug, Clone)]
enum KdNode {
    Leaf {
        start: usize,
        end: usize,
    },
    Split {
        axis: usize,
        split_val: f32,
        left: usize,
        right: usize,
    },
}

#[derive(Debug, Clone)]
pub struct KdTree {
    dim: usize,
    indices: Vec<usize>,
    nodes: Vec<KdNode>,
}

impl KdTree {
    pub fn build(points: &[f32], count: usize, dim: usize, max_leaf_size: usize) -> Self {
        let selectable: Vec<usize> = (0..count).collect();
        Self::build_indexed(points, selectable, dim, max_leaf_size)
    }

    pub fn build_indexed(
        points: &[f32],
        mut selectable_indices: Vec<usize>,
        dim: usize,
        max_leaf_size: usize,
    ) -> Self {
        let count = selectable_indices.len();
        let mut nodes = Vec::new();
        if count > 0 && dim > 0 {
            Self::build_rec(
                points,
                dim,
                max_leaf_size.max(1),
                &mut selectable_indices,
                0,
                count,
                &mut nodes,
            );
        }
        Self {
            dim,
            indices: selectable_indices,
            nodes,
        }
    }

    pub fn point_count(&self) -> usize {
        self.indices.len()
    }

    fn build_rec(
        points: &[f32],
        dim: usize,
        max_leaf: usize,
        indices: &mut [usize],
        start: usize,
        end: usize,
        nodes: &mut Vec<KdNode>,
    ) -> usize {
        let count = end - start;
        if count <= max_leaf {
            let id = nodes.len();
            nodes.push(KdNode::Leaf { start, end });
            return id;
        }

        let mut best_axis = 0usize;
        let mut best_span = -1.0_f32;
        for a in 0..dim {
            let mut lo = f32::INFINITY;
            let mut hi = f32::NEG_INFINITY;
            for &idx in &indices[start..end] {
                let v = points[idx * dim + a];
                if v < lo {
                    lo = v;
                }
                if v > hi {
                    hi = v;
                }
            }
            let span = hi - lo;
            if span > best_span {
                best_span = span;
                best_axis = a;
            }
        }

        if best_span <= 1e-7 {
            let id = nodes.len();
            nodes.push(KdNode::Leaf { start, end });
            return id;
        }

        let mid = start + count / 2;
        indices[start..end].select_nth_unstable_by(mid - start, |&ia, &ib| {
            let va = points[ia * dim + best_axis];
            let vb = points[ib * dim + best_axis];
            va.total_cmp(&vb)
        });
        let split_val = points[indices[mid] * dim + best_axis];

        let node_id = nodes.len();
        nodes.push(KdNode::Leaf { start: 0, end: 0 });
        let left = Self::build_rec(points, dim, max_leaf, indices, start, mid, nodes);
        let right = Self::build_rec(points, dim, max_leaf, indices, mid, end, nodes);
        nodes[node_id] = KdNode::Split {
            axis: best_axis,
            split_val,
            left,
            right,
        };
        node_id
    }

    /// Exact kNN search returning `(pose_idx, sq_dist)` sorted ascending by `sq_dist`.
    pub fn knn_search(
        &self,
        points: &[f32],
        query: &[f32],
        k: usize,
        exclude: Option<&[bool]>,
    ) -> Vec<(usize, f32)> {
        let mut out = Vec::with_capacity(k);
        self.knn_search_into(points, query, k, |idx| {
            exclude.and_then(|ex| ex.get(idx).copied()).unwrap_or(false)
        }, &mut out);
        out
    }

    /// Zero-allocation kNN search into reusable `out` buffer with custom exclusion predicate.
    pub fn knn_search_into<F>(
        &self,
        points: &[f32],
        query: &[f32],
        k: usize,
        is_excluded: F,
        out: &mut Vec<(usize, f32)>,
    ) where
        F: Fn(usize) -> bool,
    {
        out.clear();
        if self.nodes.is_empty() || k == 0 {
            return;
        }
        self.search_rec(0, points, query, k, &is_excluded, out);
        out.sort_by(|a, b| a.1.total_cmp(&b.1));
    }

    fn search_rec<F>(
        &self,
        node_idx: usize,
        points: &[f32],
        query: &[f32],
        k: usize,
        is_excluded: &F,
        best: &mut Vec<(usize, f32)>,
    ) where
        F: Fn(usize) -> bool,
    {
        match self.nodes[node_idx] {
            KdNode::Leaf { start, end } => {
                for &idx in &self.indices[start..end] {
                    if is_excluded(idx) {
                        continue;
                    }
                    let row = &points[idx * self.dim..(idx + 1) * self.dim];
                    let mut sq = 0.0_f32;
                    for d in 0..self.dim {
                        let diff = row[d] - query[d];
                        sq += diff * diff;
                    }
                    if best.len() < k {
                        best.push((idx, sq));
                        if best.len() == k {
                            best.sort_by(|a, b| a.1.total_cmp(&b.1));
                        }
                    } else if sq < best[k - 1].1 {
                        best[k - 1] = (idx, sq);
                        let mut i = k - 1;
                        while i > 0 && best[i].1 < best[i - 1].1 {
                            best.swap(i, i - 1);
                            i -= 1;
                        }
                    }
                }
            }
            KdNode::Split {
                axis,
                split_val,
                left,
                right,
            } => {
                let diff = query[axis] - split_val;
                let (near, far) = if diff <= 0.0 {
                    (left, right)
                } else {
                    (right, left)
                };
                self.search_rec(near, points, query, k, is_excluded, best);
                let worst_sq = if best.len() < k {
                    f32::INFINITY
                } else {
                    best[k - 1].1
                };
                if diff * diff <= worst_sq {
                    self.search_rec(far, points, query, k, is_excluded, best);
                }
            }
        }
    }
}

// ===========================================================================
// 5. PoseSearchIndex, NormalizationSet Builder & Readonly Cache
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NormalizationSource {
    #[default]
    SelfOnly,
    NormalizationSet,
}

#[derive(Debug, Clone)]
pub struct IndexedPoseMeta {
    pub pose_idx: usize,
    pub index_asset_idx: usize,
    pub source_asset_idx: usize,
    /// Legacy alias matching `source_asset_idx` for single-index callers.
    pub clip_index: usize,
    pub anim_path: String,
    pub clip_name: String,
    pub sample_time: f32,
    pub cost_bias: f32,
    pub block_transition: bool,
    pub speed: f32,
}

#[derive(Debug, Clone)]
pub struct SearchIndexAsset {
    pub index_asset_idx: usize,
    pub source_asset_idx: usize,
    pub anim_path: String,
    pub clip_name: String,
    pub duration: f32,
    pub looping: bool,
    pub disable_reselection: bool,
    pub first_pose_idx: usize,
    pub pose_count: usize,
    pub first_sample_idx: usize,
    pub last_sample_idx: usize,
    pub first_sample_time: f32,
    pub last_sample_time: f32,
}

#[derive(Debug, Clone, Default)]
pub struct SearchIndexStats {
    pub total_poses: usize,
    pub total_assets: usize,
    pub active_assets: usize,
    pub cardinality: usize,
    pub pca_components: usize,
    pub pca_explained_variance: f32,
    pub average_speed: f32,
    pub max_speed: f32,
    pub average_acceleration: f32,
    pub max_acceleration: f32,
    pub memory_bytes: usize,
    pub build_time_ms: f64,
}

#[derive(Debug, Clone)]
pub struct ExtractedDatabaseRawFeatures {
    pub db_path: String,
    pub db_doc: PoseSearchDatabaseDoc,
    pub schema_path: String,
    pub schema: CompiledSchema,
    pub raw_features: Vec<f32>,
    pub pose_meta: Vec<IndexedPoseMeta>,
    pub assets: Vec<SearchIndexAsset>,
    pub clips_by_anim_path: HashMap<String, Arc<DanimClip>>,
    pub active_assets: usize,
    pub average_speed: f32,
    pub max_speed: f32,
    pub average_acceleration: f32,
    pub max_acceleration: f32,
    pub extract_time_ms: f64,
}

#[derive(Debug, Clone)]
pub struct NormalizationChannelDeviationSummary {
    pub group_key: String,
    pub label: String,
    pub source: FeatureSource,
    pub cardinality: usize,
    pub deviation: f32,
    pub sample_count: usize,
    pub schema_names: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct NormalizationSetBuildResult {
    pub indices_by_path: HashMap<String, Arc<PoseSearchIndex>>,
    pub shared_deviations_by_group_key: HashMap<String, f32>,
    pub channel_summaries: Vec<NormalizationChannelDeviationSummary>,
    pub total_poses: usize,
    pub total_build_time_ms: f64,
}

#[derive(Debug, Clone)]
pub struct PoseSearchIndex {
    pub db_path: String,
    pub db_doc: PoseSearchDatabaseDoc,
    pub schema_path: String,
    pub schema: CompiledSchema,
    pub normalization_source: NormalizationSource,
    pub pose_count: usize,
    pub raw_features: Vec<f32>,
    pub deviations: Vec<f32>,
    pub weights_sqrt: Vec<f32>,
    pub weighted_features: Vec<f32>,
    pub pca: PcaModel,
    pub pca_features: Vec<f32>,
    pub kd_tree: KdTree,
    pub pose_meta: Vec<IndexedPoseMeta>,
    pub assets: Vec<SearchIndexAsset>,
    pub assets_by_anim_path: HashMap<String, Vec<usize>>,
    pub clips_by_anim_path: HashMap<String, Arc<DanimClip>>,
    pub stats: SearchIndexStats,
}

#[cfg(not(target_arch = "wasm32"))]
fn now_ms() -> std::time::Instant {
    std::time::Instant::now()
}

#[cfg(not(target_arch = "wasm32"))]
fn elapsed_ms(t: std::time::Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

struct ExtractingClip {
    clip: Arc<DanimClip>,
    binding: CompiledBinding,
    first_sample: usize,
    last_sample: usize,
    next_sample: usize,
    first_pose: usize,
    looping: bool,
    prev_velocity: Option<Vec3>,
}

/// Resumable stage A. Native can drain it in one call; WASM can yield inside a database
/// or even inside a large clip, keeping the same ordering and normalization inputs.
pub struct DatabaseFeatureExtractor {
    raw: ExtractedDatabaseRawFeatures,
    asset_cursor: usize,
    active_clip: Option<ExtractingClip>,
    channel_bones: Vec<Option<usize>>,
    pose_cur: Pose,
    pose_prev: Pose,
    pose_next: Pose,
    feature_scratch: Vec<f32>,
    speed_sum: f64,
    accel_sum: f64,
    accel_samples: usize,
}

impl DatabaseFeatureExtractor {
    pub fn new(
        db_doc: PoseSearchDatabaseDoc,
        schema: CompiledSchema,
        skeleton: &DojoSkeleton,
        db_path: String,
        schema_path: String,
    ) -> Self {
        let channel_bones = schema
            .channels
            .iter()
            .map(|ch| {
                if ch.source == FeatureSource::Bone {
                    skeleton.find_bone_index(&ch.bone_name)
                } else {
                    None
                }
            })
            .collect();
        let dim = schema.feature_dim;
        Self {
            raw: ExtractedDatabaseRawFeatures {
                db_path,
                db_doc,
                schema_path,
                schema,
                raw_features: Vec::new(),
                pose_meta: Vec::new(),
                assets: Vec::new(),
                clips_by_anim_path: HashMap::new(),
                active_assets: 0,
                average_speed: 0.0,
                max_speed: 0.0,
                average_acceleration: 0.0,
                max_acceleration: 0.0,
                extract_time_ms: 0.0,
            },
            asset_cursor: 0,
            active_clip: None,
            channel_bones,
            pose_cur: Pose::new(skeleton.bone_count()),
            pose_prev: Pose::new(skeleton.bone_count()),
            pose_next: Pose::new(skeleton.bone_count()),
            feature_scratch: vec![0.0; dim],
            speed_sum: 0.0,
            accel_sum: 0.0,
            accel_samples: 0,
        }
    }

    pub fn assets_finished(&self) -> usize {
        self.asset_cursor
    }

    pub fn pose_count(&self) -> usize {
        self.raw.pose_meta.len()
    }

    /// Each budget unit either samples one pose or skips a disabled/unavailable asset.
    pub fn advance(
        &mut self,
        skeleton: &DojoSkeleton,
        clips: &HashMap<String, Arc<DanimClip>>,
        budget: usize,
    ) -> bool {
        for _ in 0..budget {
            if self.asset_cursor == self.raw.db_doc.assets.len() {
                return true;
            }
            if self.active_clip.is_none() {
                self.active_clip = self.start_clip(skeleton, clips);
                if self.active_clip.is_none() {
                    self.asset_cursor += 1;
                    continue;
                }
            }
            self.sample_pose(skeleton);
            let state = self.active_clip.as_mut().unwrap();
            if state.next_sample == state.last_sample {
                self.finish_clip();
                self.asset_cursor += 1;
            } else {
                state.next_sample += 1;
            }
        }
        self.asset_cursor == self.raw.db_doc.assets.len()
    }

    fn start_clip(
        &mut self,
        skeleton: &DojoSkeleton,
        clips: &HashMap<String, Arc<DanimClip>>,
    ) -> Option<ExtractingClip> {
        let raw = &mut self.raw;
        let db_doc = &raw.db_doc;
        let entry = &db_doc.assets[self.asset_cursor];
        let clip = clips.get(&entry.anim_path)?;
        if !entry.enabled || clip.duration() <= 1e-4 {
            return None;
        }
        raw.clips_by_anim_path
            .entry(entry.anim_path.clone())
            .or_insert_with(|| clip.clone());
        raw.active_assets += 1;
        let sr = raw.schema.sample_rate as f32;

        let has_custom_range = entry.sampling_range[0] != 0.0 || entry.sampling_range[1] != 0.0;
        let mut min_t = if has_custom_range {
            entry.sampling_range[0].max(0.0)
        } else {
            0.0
        };
        let mut max_t = if has_custom_range {
            entry.sampling_range[1].min(clip.duration())
        } else {
            clip.duration()
        };

        let is_looping = match entry.looping_override {
            LoopingOverride::Loop => true,
            LoopingOverride::NoLoop => false,
            LoopingOverride::Default => clip.looping && !has_custom_range,
        };
        if !is_looping {
            min_t = min_t.max(db_doc.exclude_from_database_start);
            max_t = max_t.min(clip.duration() + db_doc.exclude_from_database_end);
        }

        if max_t < min_t {
            min_t = 0.0;
            max_t = (clip.duration() * 0.5).max(0.0);
        }

        let first_sample_idx = (min_t * sr).ceil().max(0.0) as usize;
        let mut last_sample_idx = (max_t * sr).floor().max(0.0) as usize;
        if is_looping
            && last_sample_idx > first_sample_idx
            && (last_sample_idx as f32 / sr) >= clip.duration() - 1e-4
        {
            last_sample_idx -= 1;
        }
        if last_sample_idx < first_sample_idx {
            last_sample_idx = first_sample_idx;
        }

        Some(ExtractingClip {
            clip: clip.clone(),
            binding: skeleton.compile_binding(clip),
            first_sample: first_sample_idx,
            last_sample: last_sample_idx,
            next_sample: first_sample_idx,
            first_pose: raw.pose_meta.len(),
            looping: is_looping,
            prev_velocity: None,
        })
    }

    fn sample_pose(&mut self, skeleton: &DojoSkeleton) {
        let active = self.active_clip.as_mut().unwrap();
        let raw = &mut self.raw;
        let db_doc = &raw.db_doc;
        let src_idx = self.asset_cursor;
        let entry = &db_doc.assets[src_idx];
        let clip = &active.clip;
        let sr = raw.schema.sample_rate as f32;
        let dt = 1.0 / sr;
        let t = (active.next_sample as f32 / sr).min(clip.duration());

        let mut excluded = false;
        let mut block_transition = false;
        let mut notify_cost_addend = 0.0_f32;
        for ns in &clip.doc.notify_states {
            if t >= ns.start_time && t <= ns.start_time + ns.duration {
                match ns.kind.as_str() {
                    "PoseSearchExclude" | "AnimNotifyState_PoseSearchExcludeFromDatabase" => {
                        excluded = true;
                        break;
                    }
                    "PoseSearchBlockTransition" | "AnimNotifyState_PoseSearchBlockTransition" => {
                        block_transition = true;
                    }
                    "PoseSearchModifyCost" | "AnimNotifyState_PoseSearchModifyCost" => {
                        let add = ns
                            .payload
                            .get("costAddend")
                            .and_then(|v| v.as_f64())
                            .or_else(|| ns.payload.get("costModifier").and_then(|v| v.as_f64()))
                            .unwrap_or(0.0) as f32;
                        notify_cost_addend += add;
                    }
                    _ => {}
                }
            }
        }
        if excluded {
            return;
        }

        extract_clip_feature_vector_at_time(
            clip,
            &active.binding,
            skeleton,
            &raw.schema,
            &self.channel_bones,
            t,
            active.looping,
            &mut self.feature_scratch,
            &mut self.pose_cur,
            &mut self.pose_prev,
            &mut self.pose_next,
        );
        raw.raw_features.extend_from_slice(&self.feature_scratch);

        let (rpa, _) = sample_clip_root_transform_extended_with_loop(clip, t - dt, active.looping);
        let (rpb, _) = sample_clip_root_transform_extended_with_loop(clip, t + dt, active.looping);
        let r_vel = (rpb - rpa) / (2.0 * dt);
        let speed = r_vel.x.hypot(r_vel.z);
        self.speed_sum += speed as f64;
        raw.max_speed = raw.max_speed.max(speed);
        if let Some(prev_vel) = active.prev_velocity {
            let accel = r_vel.distance(prev_vel) / dt;
            self.accel_sum += accel as f64;
            raw.max_acceleration = raw.max_acceleration.max(accel);
            self.accel_samples += 1;
        }
        active.prev_velocity = Some(r_vel);

        let cost_bias = db_doc.base_cost_bias
            + if active.looping {
                db_doc.looping_cost_bias
            } else {
                0.0
            }
            + entry.cost_bias
            + notify_cost_addend;

        raw.pose_meta.push(IndexedPoseMeta {
            pose_idx: raw.pose_meta.len(),
            index_asset_idx: raw.assets.len(),
            source_asset_idx: src_idx,
            clip_index: src_idx,
            anim_path: entry.anim_path.clone(),
            clip_name: clip.doc.name.clone(),
            sample_time: t,
            cost_bias,
            block_transition,
            speed,
        });
    }

    fn finish_clip(&mut self) {
        let active = self.active_clip.take().unwrap();
        let raw = &mut self.raw;
        let count = raw.pose_meta.len() - active.first_pose;
        if count == 0 {
            return;
        }
        let entry = &raw.db_doc.assets[self.asset_cursor];
        let sr = raw.schema.sample_rate as f32;
        let last_sample_idx = active.first_sample + count - 1;
        raw.assets.push(SearchIndexAsset {
            index_asset_idx: raw.assets.len(),
            source_asset_idx: self.asset_cursor,
            anim_path: entry.anim_path.clone(),
            clip_name: active.clip.doc.name.clone(),
            duration: active.clip.duration(),
            looping: active.looping,
            disable_reselection: entry.disable_reselection,
            first_pose_idx: active.first_pose,
            pose_count: count,
            first_sample_idx: active.first_sample,
            last_sample_idx,
            first_sample_time: active.first_sample as f32 / sr,
            last_sample_time: last_sample_idx as f32 / sr,
        });
    }

    pub fn finish(mut self) -> ExtractedDatabaseRawFeatures {
        debug_assert_eq!(self.asset_cursor, self.raw.db_doc.assets.len());
        self.raw.average_speed = (self.speed_sum / self.raw.pose_meta.len().max(1) as f64) as f32;
        self.raw.average_acceleration = (self.accel_sum / self.accel_samples.max(1) as f64) as f32;
        self.raw
    }
}

/// Synchronous extraction for native builds and offline tools.
pub fn extract_database_raw_features(
    db_doc: PoseSearchDatabaseDoc,
    schema: CompiledSchema,
    skeleton: &DojoSkeleton,
    clips_by_anim_path: &HashMap<String, Arc<DanimClip>>,
    db_path: String,
    schema_path: String,
) -> ExtractedDatabaseRawFeatures {
    #[cfg(not(target_arch = "wasm32"))]
    let start = now_ms();
    let mut extractor =
        DatabaseFeatureExtractor::new(db_doc, schema, skeleton, db_path, schema_path);
    while !extractor.advance(skeleton, clips_by_anim_path, usize::MAX) {}
    let raw = extractor.finish();
    #[cfg(not(target_arch = "wasm32"))]
    let raw = ExtractedDatabaseRawFeatures {
        extract_time_ms: elapsed_ms(start),
        ..raw
    };
    raw
}

/// Computes single-database vector-norm L2 MAD deviations per normalization group.
fn compute_self_deviations(raw: &ExtractedDatabaseRawFeatures) -> Vec<f32> {
    let dim = raw.schema.feature_dim;
    let num_poses = raw.pose_meta.len();
    let mut deviations = vec![1.0_f32; dim];

    if num_poses == 0 || raw.schema.data_preprocessor == PoseSearchDataPreprocessor::None {
        return deviations;
    }

    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    for (ci, ch) in raw.schema.channels.iter().enumerate() {
        let key = compute_self_normalization_group_key(ch);
        groups.entry(key).or_default().push(ci);
    }

    for ch_indices in groups.values() {
        let card = raw.schema.channels[ch_indices[0]].cardinality;
        if card == 0 {
            continue;
        }
        let total_rows = num_poses * ch_indices.len();
        let mut mean_vec = vec![0.0_f64; card];

        for &ci in ch_indices {
            let off = raw.schema.channels[ci].offset;
            for p in 0..num_poses {
                let base = p * dim + off;
                for c in 0..card {
                    mean_vec[c] += raw.raw_features[base + c] as f64;
                }
            }
        }
        for m in &mut mean_vec {
            *m /= total_rows as f64;
        }

        let mut norm_sum = 0.0_f64;
        for &ci in ch_indices {
            let off = raw.schema.channels[ci].offset;
            for p in 0..num_poses {
                let base = p * dim + off;
                let mut sq = 0.0_f64;
                for c in 0..card {
                    let diff = raw.raw_features[base + c] as f64 - mean_vec[c];
                    sq += diff * diff;
                }
                norm_sum += sq.sqrt();
            }
        }

        let mad = norm_sum / total_rows as f64;
        let dev = if mad > MIN_FEATURE_MEAN_DEVIATION {
            mad as f32
        } else {
            1.0
        };

        for &ci in ch_indices {
            let off = raw.schema.channels[ci].offset;
            for c in 0..card {
                deviations[off + c] = dev;
            }
        }
    }

    deviations
}

/// Stage B (single database): Given raw extracted features and either self or shared L2 MAD
/// deviations, computes normalized `weights_sqrt`, Jacobi PCA projection, and KD-Tree.
pub fn assemble_pose_search_index_from_raw(
    raw: ExtractedDatabaseRawFeatures,
    override_deviations: Option<&[f32]>,
    normalization_source: NormalizationSource,
) -> PoseSearchIndex {
    #[cfg(not(target_arch = "wasm32"))]
    let t_b = now_ms();

    let dim = raw.schema.feature_dim;
    let num_poses = raw.pose_meta.len();
    let preprocessor = raw.schema.data_preprocessor;

    let deviations = match override_deviations {
        Some(ov) if ov.len() == dim => ov.to_vec(),
        _ => compute_self_deviations(&raw),
    };

    // Preprocess WeightsSqrt (UE 5.8 PreprocessSearchIndexWeights)
    let mut weights_sqrt = vec![0.0_f32; dim];
    let mut weight_sum = 0.0_f32;
    for ch in &raw.schema.channels {
        let w = ch.weight.max(0.0);
        for c in 0..ch.cardinality {
            weights_sqrt[ch.offset + c] = w;
            weight_sum += w;
        }
    }

    if matches!(
        preprocessor,
        PoseSearchDataPreprocessor::Normalize
            | PoseSearchDataPreprocessor::NormalizeWithCommonSchema
    ) && weight_sum > 1e-6
    {
        let inv_sum = 1.0 / weight_sum;
        for w in &mut weights_sqrt {
            *w *= inv_sum;
        }
    }

    for d in 0..dim {
        let mut ws = weights_sqrt[d].sqrt();
        if preprocessor != PoseSearchDataPreprocessor::None && deviations[d] > 1e-6 {
            ws /= deviations[d];
        }
        weights_sqrt[d] = ws;
    }

    // Weighted features
    let mut weighted_features = vec![0.0_f32; num_poses * dim];
    for p in 0..num_poses {
        let base = p * dim;
        for d in 0..dim {
            weighted_features[base + d] = raw.raw_features[base + d] * weights_sqrt[d];
        }
    }

    // Jacobi PCA
    let target_pcs = raw.db_doc.number_of_principal_components.clamp(1, 64);
    let pca = PcaModel::fit(&weighted_features, num_poses, dim, target_pcs);
    let k = pca.num_components;

    let mut pca_features = vec![0.0_f32; num_poses * k];
    if k > 0 {
        for p in 0..num_poses {
            pca.project(
                &weighted_features[p * dim..(p + 1) * dim],
                &mut pca_features[p * k..(p + 1) * k],
            );
        }
    }

    // Build KD-Tree strictly over non-blocked selectable poses
    let selectable: Vec<usize> = raw
        .pose_meta
        .iter()
        .enumerate()
        .filter_map(|(i, m)| if !m.block_transition { Some(i) } else { None })
        .collect();
    let kd_tree = KdTree::build_indexed(
        &pca_features,
        selectable,
        k,
        raw.db_doc.kd_tree_max_leaf_size.max(1),
    );

    let mut assets_by_anim_path: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, a) in raw.assets.iter().enumerate() {
        assets_by_anim_path
            .entry(a.anim_path.clone())
            .or_default()
            .push(i);
    }

    #[cfg(not(target_arch = "wasm32"))]
    let stage_b_ms = elapsed_ms(t_b);
    #[cfg(target_arch = "wasm32")]
    let stage_b_ms = 0.0;

    let memory_bytes = (raw.raw_features.len()
        + deviations.len()
        + weights_sqrt.len()
        + weighted_features.len()
        + pca.mean.len()
        + pca.basis.len()
        + pca_features.len())
        * 4
        + num_poses * 48;

    let stats = SearchIndexStats {
        total_poses: num_poses,
        total_assets: raw.db_doc.assets.len(),
        active_assets: raw.active_assets,
        cardinality: dim,
        pca_components: k,
        pca_explained_variance: pca.explained_variance_ratio,
        average_speed: raw.average_speed,
        max_speed: raw.max_speed,
        average_acceleration: raw.average_acceleration,
        max_acceleration: raw.max_acceleration,
        memory_bytes,
        build_time_ms: raw.extract_time_ms + stage_b_ms,
    };

    PoseSearchIndex {
        db_path: raw.db_path,
        db_doc: raw.db_doc,
        schema_path: raw.schema_path,
        schema: raw.schema,
        normalization_source,
        pose_count: num_poses,
        raw_features: raw.raw_features,
        deviations,
        weights_sqrt,
        weighted_features,
        pca,
        pca_features,
        kd_tree,
        pose_meta: raw.pose_meta,
        assets: raw.assets,
        assets_by_anim_path,
        clips_by_anim_path: raw.clips_by_anim_path,
        stats,
    }
}

/// Stage B.1 (NormalizationSet): Computes unified vector-norm L2 MAD deviations pooled across
/// all member databases by `compute_common_channel_normalization_key(ch)`.
pub fn compute_shared_normalization_deviations(
    raw_entries: &[ExtractedDatabaseRawFeatures],
) -> (
    HashMap<String, f32>,
    Vec<NormalizationChannelDeviationSummary>,
    usize,
) {
    struct GroupBucket {
        group_key: String,
        label: String,
        source: FeatureSource,
        cardinality: usize,
        schema_names: Vec<String>,
        schema_seen: HashSet<String>,
        /// `(raw_entry_idx, channel_idx)`
        refs: Vec<(usize, usize)>,
    }

    let mut bucket_order: Vec<String> = Vec::new();
    let mut buckets: HashMap<String, GroupBucket> = HashMap::new();
    let mut total_poses = 0usize;

    for (raw_idx, raw) in raw_entries.iter().enumerate() {
        total_poses += raw.pose_meta.len();
        if raw.schema.data_preprocessor == PoseSearchDataPreprocessor::None {
            continue;
        }
        let s_name = if !raw.schema.name.is_empty() {
            raw.schema.name.clone()
        } else {
            raw.schema_path.clone()
        };
        for (ch_idx, ch) in raw.schema.channels.iter().enumerate() {
            if ch.cardinality == 0 {
                continue;
            }
            let key = compute_common_channel_normalization_key(ch);
            let bucket = buckets.entry(key.clone()).or_insert_with(|| {
                bucket_order.push(key.clone());
                GroupBucket {
                    group_key: key,
                    label: if !ch.normalization_group.is_empty() {
                        format!("{} [grp:{}]", ch.label, ch.normalization_group)
                    } else {
                        ch.label.clone()
                    },
                    source: ch.source,
                    cardinality: ch.cardinality,
                    schema_names: Vec::new(),
                    schema_seen: HashSet::new(),
                    refs: Vec::new(),
                }
            });
            if bucket.schema_seen.insert(s_name.clone()) {
                bucket.schema_names.push(s_name.clone());
            }
            bucket.refs.push((raw_idx, ch_idx));
        }
    }

    let mut shared_deviations_by_group_key: HashMap<String, f32> = HashMap::new();
    let mut channel_summaries: Vec<NormalizationChannelDeviationSummary> =
        Vec::with_capacity(bucket_order.len());

    for key in &bucket_order {
        let bucket = &buckets[key];
        let card = bucket.cardinality;
        let mut total_rows = 0usize;
        for &(raw_idx, _) in &bucket.refs {
            total_rows += raw_entries[raw_idx].pose_meta.len();
        }

        if total_rows == 0 {
            shared_deviations_by_group_key.insert(bucket.group_key.clone(), 1.0);
            channel_summaries.push(NormalizationChannelDeviationSummary {
                group_key: bucket.group_key.clone(),
                label: bucket.label.clone(),
                source: bucket.source,
                cardinality: card,
                deviation: 1.0,
                sample_count: 0,
                schema_names: bucket.schema_names.clone(),
            });
            continue;
        }

        let mut mean_vec = vec![0.0_f64; card];
        for &(raw_idx, ch_idx) in &bucket.refs {
            let raw = &raw_entries[raw_idx];
            let n = raw.pose_meta.len();
            let dim = raw.schema.feature_dim;
            let off = raw.schema.channels[ch_idx].offset;
            for p in 0..n {
                let base = p * dim + off;
                for c in 0..card {
                    mean_vec[c] += raw.raw_features[base + c] as f64;
                }
            }
        }
        for m in &mut mean_vec {
            *m /= total_rows as f64;
        }

        let mut norm_sum = 0.0_f64;
        for &(raw_idx, ch_idx) in &bucket.refs {
            let raw = &raw_entries[raw_idx];
            let n = raw.pose_meta.len();
            let dim = raw.schema.feature_dim;
            let off = raw.schema.channels[ch_idx].offset;
            for p in 0..n {
                let base = p * dim + off;
                let mut sq = 0.0_f64;
                for c in 0..card {
                    let diff = raw.raw_features[base + c] as f64 - mean_vec[c];
                    sq += diff * diff;
                }
                norm_sum += sq.sqrt();
            }
        }

        let mad = norm_sum / total_rows as f64;
        let dev = if mad > MIN_FEATURE_MEAN_DEVIATION {
            mad as f32
        } else {
            1.0
        };
        shared_deviations_by_group_key.insert(bucket.group_key.clone(), dev);

        channel_summaries.push(NormalizationChannelDeviationSummary {
            group_key: bucket.group_key.clone(),
            label: bucket.label.clone(),
            source: bucket.source,
            cardinality: card,
            deviation: dev,
            sample_count: total_rows,
            schema_names: bucket.schema_names.clone(),
        });
    }

    (shared_deviations_by_group_key, channel_summaries, total_poses)
}

/// Stage B (NormalizationSet): Pools raw feature slices across all member databases by
/// `compute_common_channel_normalization_key(ch)`, computes unified vector-norm L2 MAD
/// deviations, and assembles each member's `PoseSearchIndex` using the shared scale.
pub fn build_normalized_pose_search_indices(
    raw_entries: Vec<ExtractedDatabaseRawFeatures>,
) -> NormalizationSetBuildResult {
    #[cfg(not(target_arch = "wasm32"))]
    let t_start = now_ms();

    let (shared_deviations_by_group_key, channel_summaries, total_poses) =
        compute_shared_normalization_deviations(&raw_entries);

    let extract_ms_sum: f64 = raw_entries.iter().map(|r| r.extract_time_ms).sum();

    // Assemble each member DB index using shared deviations (parallel on native when > 1 DB)
    let mut indices_by_path: HashMap<String, Arc<PoseSearchIndex>> =
        HashMap::with_capacity(raw_entries.len());

    #[cfg(not(target_arch = "wasm32"))]
    let built_pairs: Vec<(String, Arc<PoseSearchIndex>)> = if raw_entries.len() > 2 {
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(raw_entries.len());
        let shared_ref = &shared_deviations_by_group_key;
        let mut chunks: Vec<Vec<ExtractedDatabaseRawFeatures>> =
            (0..num_threads).map(|_| Vec::new()).collect();
        for (i, entry) in raw_entries.into_iter().enumerate() {
            chunks[i % num_threads].push(entry);
        }
        std::thread::scope(|s| {
            let handles: Vec<_> = chunks
                .into_iter()
                .map(|chunk| {
                    s.spawn(move || {
                        chunk
                            .into_iter()
                            .map(|raw| {
                                let key = if !raw.db_path.is_empty() {
                                    raw.db_path.clone()
                                } else {
                                    raw.db_doc.name.clone()
                                };
                                let override_devs = build_override_devs(&raw, shared_ref);
                                let idx = assemble_pose_search_index_from_raw(
                                    raw,
                                    override_devs.as_deref(),
                                    NormalizationSource::NormalizationSet,
                                );
                                (key, Arc::new(idx))
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            let mut out = Vec::new();
            for h in handles {
                out.extend(h.join().expect("normalization index worker panicked"));
            }
            out
        })
    } else {
        raw_entries
            .into_iter()
            .map(|raw| {
                let key = if !raw.db_path.is_empty() {
                    raw.db_path.clone()
                } else {
                    raw.db_doc.name.clone()
                };
                let override_devs =
                    build_override_devs(&raw, &shared_deviations_by_group_key);
                let idx = assemble_pose_search_index_from_raw(
                    raw,
                    override_devs.as_deref(),
                    NormalizationSource::NormalizationSet,
                );
                (key, Arc::new(idx))
            })
            .collect()
    };

    #[cfg(target_arch = "wasm32")]
    let built_pairs: Vec<(String, Arc<PoseSearchIndex>)> = raw_entries
        .into_iter()
        .map(|raw| {
            let key = if !raw.db_path.is_empty() {
                raw.db_path.clone()
            } else {
                raw.db_doc.name.clone()
            };
            let override_devs = build_override_devs(&raw, &shared_deviations_by_group_key);
            let idx = assemble_pose_search_index_from_raw(
                raw,
                override_devs.as_deref(),
                NormalizationSource::NormalizationSet,
            );
            (key, Arc::new(idx))
        })
        .collect();

    for (k, v) in built_pairs {
        indices_by_path.insert(k, v);
    }

    #[cfg(not(target_arch = "wasm32"))]
    let stage_b_ms = elapsed_ms(t_start);
    #[cfg(target_arch = "wasm32")]
    let stage_b_ms = 0.0;

    NormalizationSetBuildResult {
        indices_by_path,
        shared_deviations_by_group_key,
        channel_summaries,
        total_poses,
        total_build_time_ms: extract_ms_sum + stage_b_ms,
    }
}

pub fn build_override_devs(
    raw: &ExtractedDatabaseRawFeatures,
    shared_devs: &HashMap<String, f32>,
) -> Option<Vec<f32>> {
    if raw.schema.data_preprocessor == PoseSearchDataPreprocessor::None {
        return None;
    }
    let dim = raw.schema.feature_dim;
    let mut devs = vec![1.0_f32; dim];
    for ch in &raw.schema.channels {
        let key = compute_common_channel_normalization_key(ch);
        let dev = shared_devs.get(&key).copied().unwrap_or(1.0);
        for c in 0..ch.cardinality {
            devs[ch.offset + c] = dev;
        }
    }
    Some(devs)
}

impl PoseSearchIndex {
    /// Builds a complete vector-norm L2 MAD normalized, Jacobi-PCA projected, KD-Tree indexed
    /// search table directly from a slice of clips (backward-compatible entrypoint).
    pub fn build(
        schema: CompiledSchema,
        clips: &[Arc<DanimClip>],
        skeleton: &DojoSkeleton,
        num_pcs: usize,
        max_leaf_size: usize,
    ) -> Self {
        let mut db_doc = PoseSearchDatabaseDoc {
            name: format!("PSD_{}", schema.name),
            number_of_principal_components: num_pcs,
            kd_tree_max_leaf_size: max_leaf_size,
            exclude_from_database_start: 0.0,
            exclude_from_database_end: 0.0,
            ..PoseSearchDatabaseDoc::default()
        };
        let mut clips_map = HashMap::with_capacity(clips.len());
        for (i, c) in clips.iter().enumerate() {
            let path = if c.doc.name.is_empty() {
                format!("clip_{i}")
            } else {
                format!("clip_{i}_{}", c.doc.name)
            };
            db_doc.assets.push(PoseSearchDatabaseAssetEntry {
                id: format!("a_{i}"),
                anim_path: path.clone(),
                enabled: true,
                disable_reselection: false,
                looping_override: LoopingOverride::Default,
                sampling_range: [0.0, 0.0],
                cost_bias: 0.0,
            });
            clips_map.insert(path, c.clone());
        }
        let raw = extract_database_raw_features(
            db_doc,
            schema,
            skeleton,
            &clips_map,
            String::new(),
            String::new(),
        );
        assemble_pose_search_index_from_raw(raw, None, NormalizationSource::SelfOnly)
    }

    /// Builds a single `PoseSearchIndex` from a full `PoseSearchDatabaseDoc`.
    pub fn build_from_database(
        db_doc: PoseSearchDatabaseDoc,
        schema: CompiledSchema,
        skeleton: &DojoSkeleton,
        clips_by_anim_path: &HashMap<String, Arc<DanimClip>>,
        db_path: String,
        override_deviations: Option<&[f32]>,
        normalization_source: NormalizationSource,
    ) -> Self {
        let schema_path = db_doc.schema_path.clone();
        let raw = extract_database_raw_features(
            db_doc,
            schema,
            skeleton,
            clips_by_anim_path,
            db_path,
            schema_path,
        );
        assemble_pose_search_index_from_raw(raw, override_deviations, normalization_source)
    }

    #[inline]
    pub fn pose_vector_slice(&self, pose_idx: usize) -> &[f32] {
        let dim = self.schema.feature_dim;
        &self.raw_features[pose_idx * dim..(pose_idx + 1) * dim]
    }

    /// Projects a raw full-dimensional query vector into weighted-centered PCA subspace.
    #[inline]
    pub fn project_query_to_pca(&self, raw_query: &[f32], out_pca: &mut [f32]) {
        self.pca
            .project_raw(raw_query, &self.weights_sqrt, out_pca);
    }

    /// Weighted squared L2 distance: `sum_d ((pose[d] - query[d]) * weights_sqrt[d])^2`.
    #[inline]
    pub fn compare_pose_to_query(&self, pose_idx: usize, raw_query: &[f32]) -> f32 {
        let dim = self.schema.feature_dim;
        let base = pose_idx * dim;
        let mut sum = 0.0_f32;
        for d in 0..dim {
            let diff = (self.raw_features[base + d] - raw_query[d]) * self.weights_sqrt[d];
            sum += diff * diff;
        }
        sum
    }

    /// Computes per-channel dissimilarity cost breakdown for the UI debugger.
    pub fn compute_channel_costs(
        &self,
        pose_idx: usize,
        raw_query: &[f32],
    ) -> Vec<ChannelCostEntry> {
        let dim = self.schema.feature_dim;
        let base = pose_idx * dim;
        let mut out = Vec::with_capacity(self.schema.channels.len());
        for ch in &self.schema.channels {
            let mut cost = 0.0_f32;
            for k in 0..ch.cardinality {
                let d = ch.offset + k;
                let diff = (self.raw_features[base + d] - raw_query[d]) * self.weights_sqrt[d];
                cost += diff * diff;
            }
            out.push(ChannelCostEntry {
                channel_index: ch.index,
                label: ch.label.clone(),
                parent_label: ch.parent_label.clone(),
                source: ch.source,
                cost,
                weight: ch.weight,
                color_hex: ch.color_hex,
            });
        }
        out
    }

    /// O(1) lookup by `anim_path` + O(log P) binary search over `pose_meta[].sample_time`
    /// for exact Continuing Pose resolution (handles ExcludeFromDatabase gaps & loop seams).
    pub fn find_pose_index_for_clip_time(&self, anim_path: &str, time: f32) -> Option<usize> {
        let candidates = self.assets_by_anim_path.get(anim_path)?;
        let max_tol = 0.06_f32.max(1.5 / (self.schema.sample_rate.max(10) as f32));

        for &asset_idx in candidates {
            let a = &self.assets[asset_idx];
            if a.pose_count == 0 {
                continue;
            }
            let query_t = if a.looping && a.duration > 1e-4 {
                time.rem_euclid(a.duration)
            } else {
                time
            };

            let start = a.first_pose_idx;
            let end = start + a.pose_count - 1;
            let first_t = self.pose_meta[start].sample_time;
            let last_t = self.pose_meta[end].sample_time;

            if !a.looping && (query_t < first_t - max_tol || query_t > last_t + max_tol) {
                continue;
            }

            let mut lo = start;
            let mut hi = end;
            while lo < hi {
                let mid = (lo + hi) / 2;
                if self.pose_meta[mid].sample_time < query_t {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }

            let mut best_idx = lo;
            let mut best_dist = (self.pose_meta[lo].sample_time - query_t).abs();
            if lo > start {
                let prev_dist = (self.pose_meta[lo - 1].sample_time - query_t).abs();
                if prev_dist < best_dist {
                    best_dist = prev_dist;
                    best_idx = lo - 1;
                }
            }

            if a.looping {
                let wrap_first = (first_t + a.duration - query_t).abs();
                if wrap_first < best_dist {
                    best_dist = wrap_first;
                    best_idx = start;
                }
                let wrap_last = (query_t + a.duration - last_t).abs();
                if wrap_last < best_dist {
                    best_idx = end;
                }
                return Some(best_idx);
            }

            if best_dist <= max_tol {
                return Some(best_idx);
            }
        }
        None
    }

    /// Single-database search helper (backward compatible with existing callers/tests).
    pub fn search_best(
        &self,
        raw_query: &[f32],
        k_neighbors: usize,
        continuing_pose_idx: Option<usize>,
        continuing_bias: f32,
        exclude: Option<&[bool]>,
    ) -> Option<(usize, f32)> {
        if self.pose_count == 0 || raw_query.len() < self.schema.feature_dim {
            return None;
        }
        let mut pca_q = vec![0.0_f32; self.pca.num_components];
        self.project_query_to_pca(raw_query, &mut pca_q);

        let candidates = self
            .kd_tree
            .knn_search(&self.pca_features, &pca_q, k_neighbors, exclude);

        let mut best_idx = None;
        let mut best_cost = f32::INFINITY;

        if let Some(c_idx) = continuing_pose_idx {
            if c_idx < self.pose_count {
                let cost = self.compare_pose_to_query(c_idx, raw_query)
                    + self.pose_meta[c_idx].cost_bias
                    + continuing_bias;
                best_cost = cost;
                best_idx = Some(c_idx);
            }
        }

        for &(idx, _) in &candidates {
            if self.pose_meta[idx].block_transition {
                continue;
            }
            let cost =
                self.compare_pose_to_query(idx, raw_query) + self.pose_meta[idx].cost_bias;
            if cost < best_cost {
                best_cost = cost;
                best_idx = Some(idx);
            }
        }

        best_idx.map(|idx| (idx, best_cost))
    }
}

// ===========================================================================
// 6. ReadonlyMotionMatchingBundle & MotionMatchingAssetCache
// ===========================================================================

fn normalize_asset_path(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

pub fn is_motion_related_asset_path(rel_path: &str) -> bool {
    let lower = normalize_asset_path(rel_path).to_lowercase();
    lower.ends_with(".dchooser.json")
        || lower.ends_with(".dmm.json")
        || lower.ends_with(".dschema.json")
        || lower.ends_with(".dnorm.json")
        || lower.ends_with(".danim")
}

/// Strictly immutable compiled Motion Matching bundle cached across PIE runs.
/// Supports both single-database and multi-database Chooser + NormalizationSet bundles.
/// Rust's `Arc<T>` guarantees compile-time immutability (zero mutable cursors can ever leak).
pub struct ReadonlyMotionMatchingBundle {
    pub source_kind: MotionMatchingSourceKind,
    pub source_path: String,
    pub skeleton_signature: String,
    pub chooser_doc: Option<PoseSearchChooserDoc>,
    pub indices_by_path: HashMap<String, Arc<PoseSearchIndex>>,
    pub primary_database_path: String,
    pub clips_by_path: HashMap<String, Arc<DanimClip>>,
    pub total_poses: usize,
    pub total_assets: usize,
    /// Convenience fields for single-index / legacy accessors
    pub clips: Vec<Arc<DanimClip>>,
    pub index: Arc<PoseSearchIndex>,
    pub normalization_sets: HashMap<String, PoseSearchNormalizationSetDoc>,
}

impl ReadonlyMotionMatchingBundle {
    /// Constructs a single-database readonly bundle (backward-compatible helper).
    pub fn from_single_index(
        source_path: String,
        skeleton_signature: String,
        clips: Vec<Arc<DanimClip>>,
        index: PoseSearchIndex,
    ) -> Self {
        let total_poses = index.pose_count;
        let total_assets = index.stats.active_assets;
        let db_key = if !source_path.is_empty() {
            source_path.clone()
        } else if !index.db_path.is_empty() {
            index.db_path.clone()
        } else {
            index.db_doc.name.clone()
        };
        let clips_by_path = index.clips_by_anim_path.clone();
        let index_arc = Arc::new(index);
        let mut indices_by_path = HashMap::with_capacity(1);
        indices_by_path.insert(db_key.clone(), index_arc.clone());

        Self {
            source_kind: MotionMatchingSourceKind::Database,
            source_path,
            skeleton_signature,
            chooser_doc: None,
            indices_by_path,
            primary_database_path: db_key,
            clips_by_path,
            total_poses,
            total_assets,
            clips,
            index: index_arc,
            normalization_sets: HashMap::new(),
        }
    }

    /// Constructs a multi-database Chooser readonly bundle.
    #[allow(clippy::too_many_arguments)]
    pub fn from_chooser(
        source_path: String,
        skeleton_signature: String,
        chooser_doc: PoseSearchChooserDoc,
        indices_by_path: HashMap<String, Arc<PoseSearchIndex>>,
        primary_database_path: String,
        clips_by_path: HashMap<String, Arc<DanimClip>>,
        normalization_sets: HashMap<String, PoseSearchNormalizationSetDoc>,
    ) -> Option<Self> {
        let primary_idx = indices_by_path
            .get(&primary_database_path)
            .or_else(|| indices_by_path.values().find(|i| i.pose_count > 0))
            .or_else(|| indices_by_path.values().next())?
            .clone();

        let total_poses = indices_by_path.values().map(|i| i.pose_count).sum();
        let total_assets = indices_by_path.values().map(|i| i.stats.active_assets).sum();
        let clips: Vec<Arc<DanimClip>> = clips_by_path.values().cloned().collect();

        Some(Self {
            source_kind: MotionMatchingSourceKind::Chooser,
            source_path,
            skeleton_signature,
            chooser_doc: Some(chooser_doc),
            indices_by_path,
            primary_database_path,
            clips_by_path,
            total_poses,
            total_assets,
            clips,
            index: primary_idx,
            normalization_sets,
        })
    }

    pub fn referenced_asset_paths(&self) -> HashSet<String> {
        let mut set = HashSet::new();
        if !self.source_path.is_empty() {
            set.insert(normalize_asset_path(&self.source_path));
        }
        if !self.primary_database_path.is_empty() {
            set.insert(normalize_asset_path(&self.primary_database_path));
        }
        for ns_path in self.normalization_sets.keys() {
            set.insert(normalize_asset_path(ns_path));
        }
        for (db_path, idx) in &self.indices_by_path {
            set.insert(normalize_asset_path(db_path));
            if !idx.schema_path.is_empty() {
                set.insert(normalize_asset_path(&idx.schema_path));
            }
            if let Some(ref ns) = idx.db_doc.normalization_set_path {
                if !ns.is_empty() {
                    set.insert(normalize_asset_path(ns));
                }
            }
            for anim_path in idx.clips_by_anim_path.keys() {
                set.insert(normalize_asset_path(anim_path));
            }
        }
        for anim_path in self.clips_by_path.keys() {
            set.insert(normalize_asset_path(anim_path));
        }
        set
    }
}

struct CacheEntry {
    bundle: Arc<ReadonlyMotionMatchingBundle>,
    source_path: String,
    referenced_paths: HashSet<String>,
}

#[derive(Default)]
pub struct MotionMatchingAssetCache {
    entries: HashMap<(String, String), CacheEntry>,
}

impl MotionMatchingAssetCache {
    pub fn get(
        &self,
        source_path: &str,
        skeleton_signature: &str,
    ) -> Option<Arc<ReadonlyMotionMatchingBundle>> {
        let key = (normalize_asset_path(source_path), skeleton_signature.to_string());
        self.entries.get(&key).map(|e| e.bundle.clone())
    }

    pub fn insert(&mut self, bundle: Arc<ReadonlyMotionMatchingBundle>) {
        let norm_src = normalize_asset_path(&bundle.source_path);
        let key = (norm_src.clone(), bundle.skeleton_signature.clone());
        let referenced_paths = bundle.referenced_asset_paths();
        self.entries.insert(
            key,
            CacheEntry {
                bundle,
                source_path: norm_src,
                referenced_paths,
            },
        );
    }

    pub fn invalidate_path(&mut self, path: &str) -> usize {
        let norm = normalize_asset_path(path);
        let before = self.entries.len();
        self.entries
            .retain(|_, e| e.source_path != norm && !e.referenced_paths.contains(&norm));
        before - self.entries.len()
    }

    pub fn invalidate_by_asset_paths(&mut self, changed_paths: &[&str]) -> usize {
        if self.entries.is_empty() {
            return 0;
        }
        if changed_paths.is_empty() {
            let count = self.entries.len();
            self.entries.clear();
            return count;
        }
        let norm_changed: Vec<String> = changed_paths
            .iter()
            .map(|p| normalize_asset_path(p))
            .filter(|p| !p.is_empty() && is_motion_related_asset_path(p))
            .collect();
        if norm_changed.is_empty() {
            return 0;
        }
        let before = self.entries.len();
        self.entries.retain(|_, e| {
            !norm_changed
                .iter()
                .any(|c| e.source_path == *c || e.referenced_paths.contains(c))
        });
        before - self.entries.len()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}
