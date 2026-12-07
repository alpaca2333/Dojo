//! PoseSearch Chooser Table data model & recursive evaluator (1:1 parity with UE5 / Dojo `.dchooser.json`).

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionMovementMode {
    #[default]
    OnGround,
    InAir,
}

impl MotionMovementMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::OnGround => "on_ground",
            Self::InAir => "in_air",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionStance {
    #[default]
    Stand,
    Crouch,
}

impl MotionStance {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Stand => "stand",
            Self::Crouch => "crouch",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionMovementState {
    #[default]
    Idle,
    Moving,
}

impl MotionMovementState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Moving => "moving",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionGait {
    Walk,
    #[default]
    Run,
    Sprint,
}

impl MotionGait {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Walk => "walk",
            Self::Run => "run",
            Self::Sprint => "sprint",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionMatchingInterruptMode {
    #[default]
    DoNotInterrupt,
    InterruptOnDatabaseChange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionMatchingSourceKind {
    #[default]
    Database,
    Chooser,
}

/// Runtime gameplay & locomotion context passed to PoseSearch Chooser evaluation (all 13 fields + tags).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionMatchingQueryContext {
    #[serde(default)]
    pub movement_mode: MotionMovementMode,
    #[serde(default)]
    pub stance: MotionStance,
    #[serde(default)]
    pub movement_state: MotionMovementState,
    #[serde(default)]
    pub gait: MotionGait,
    #[serde(default, rename = "speed2D")]
    pub speed_2d: f32,
    #[serde(default)]
    pub time_to_land: f32,
    #[serde(default)]
    pub is_starting: bool,
    #[serde(default)]
    pub is_pivoting: bool,
    #[serde(default)]
    pub should_turn_in_place: bool,
    #[serde(default)]
    pub should_spin_transition: bool,
    #[serde(default)]
    pub just_landed_light: bool,
    #[serde(default)]
    pub just_landed_heavy: bool,
    #[serde(default)]
    pub just_traversed: bool,
    #[serde(default)]
    pub current_database_tags: Vec<String>,
}

impl Default for MotionMatchingQueryContext {
    fn default() -> Self {
        Self {
            movement_mode: MotionMovementMode::OnGround,
            stance: MotionStance::Stand,
            movement_state: MotionMovementState::Idle,
            gait: MotionGait::Run,
            speed_2d: 0.0,
            time_to_land: 0.0,
            is_starting: false,
            is_pivoting: false,
            should_turn_in_place: false,
            should_spin_transition: false,
            just_landed_light: false,
            just_landed_heavy: false,
            just_traversed: false,
            current_database_tags: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ChooserEvaluationMode {
    #[default]
    AllResults,
    FirstMatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChooserColumnKind {
    Enum,
    MultiEnum,
    Bool,
    FloatRange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MotionContextField {
    MovementMode,
    Stance,
    MovementState,
    Gait,
    #[serde(rename = "speed2D")]
    Speed2D,
    TimeToLand,
    IsStarting,
    IsPivoting,
    ShouldTurnInPlace,
    ShouldSpinTransition,
    JustLandedLight,
    JustLandedHeavy,
    JustTraversed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ChooserEnumOp {
    #[default]
    Equal,
    NotEqual,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChooserCellCondition {
    Any,
    Enum {
        #[serde(default)]
        op: ChooserEnumOp,
        value: String,
    },
    MultiEnum {
        #[serde(default)]
        values: Vec<String>,
    },
    Bool {
        value: bool,
    },
    #[serde(rename_all = "camelCase")]
    FloatRange {
        #[serde(default)]
        min: Option<f32>,
        #[serde(default)]
        max: Option<f32>,
        #[serde(default)]
        min_inclusive: Option<bool>,
        #[serde(default)]
        max_inclusive: Option<bool>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChooserColumnDef {
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub field: MotionContextField,
    pub kind: ChooserColumnKind,
    #[serde(default)]
    pub enum_options: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChooserRowOutput {
    #[serde(rename_all = "camelCase")]
    Database { database_path: String },
    #[serde(rename_all = "camelCase")]
    Nested { table_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChooserRowDef {
    pub id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub cells: HashMap<String, ChooserCellCondition>,
    pub output: ChooserRowOutput,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChooserTableNode {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub mode: Option<ChooserEvaluationMode>,
    #[serde(default)]
    pub columns: Vec<ChooserColumnDef>,
    #[serde(default)]
    pub rows: Vec<ChooserRowDef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSearchChooserDoc {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub mode: ChooserEvaluationMode,
    #[serde(default)]
    pub fallback_database_path: Option<String>,
    #[serde(default)]
    pub preview_model_path: Option<String>,
    #[serde(default = "default_root_id")]
    pub root_table_id: String,
    #[serde(default)]
    pub tables: Vec<ChooserTableNode>,
}

fn default_v1() -> u32 {
    1
}
fn default_root_id() -> String {
    "root".to_string()
}

/// Builds an O(1) `table_id -> index into doc.tables` lookup map.
pub fn build_chooser_table_map(doc: &PoseSearchChooserDoc) -> HashMap<String, usize> {
    let mut map = HashMap::with_capacity(doc.tables.len());
    for (idx, t) in doc.tables.iter().enumerate() {
        map.insert(t.id.clone(), idx);
    }
    map
}

#[inline]
fn ctx_field_enum_str(field: MotionContextField, ctx: &MotionMatchingQueryContext) -> &'static str {
    match field {
        MotionContextField::MovementMode => ctx.movement_mode.as_str(),
        MotionContextField::Stance => ctx.stance.as_str(),
        MotionContextField::MovementState => ctx.movement_state.as_str(),
        MotionContextField::Gait => ctx.gait.as_str(),
        MotionContextField::IsStarting => if ctx.is_starting { "true" } else { "false" },
        MotionContextField::IsPivoting => if ctx.is_pivoting { "true" } else { "false" },
        MotionContextField::ShouldTurnInPlace => {
            if ctx.should_turn_in_place { "true" } else { "false" }
        }
        MotionContextField::ShouldSpinTransition => {
            if ctx.should_spin_transition { "true" } else { "false" }
        }
        MotionContextField::JustLandedLight => {
            if ctx.just_landed_light { "true" } else { "false" }
        }
        MotionContextField::JustLandedHeavy => {
            if ctx.just_landed_heavy { "true" } else { "false" }
        }
        MotionContextField::JustTraversed => {
            if ctx.just_traversed { "true" } else { "false" }
        }
        MotionContextField::Speed2D | MotionContextField::TimeToLand => "",
    }
}

#[inline]
fn ctx_field_bool(field: MotionContextField, ctx: &MotionMatchingQueryContext) -> bool {
    match field {
        MotionContextField::IsStarting => ctx.is_starting,
        MotionContextField::IsPivoting => ctx.is_pivoting,
        MotionContextField::ShouldTurnInPlace => ctx.should_turn_in_place,
        MotionContextField::ShouldSpinTransition => ctx.should_spin_transition,
        MotionContextField::JustLandedLight => ctx.just_landed_light,
        MotionContextField::JustLandedHeavy => ctx.just_landed_heavy,
        MotionContextField::JustTraversed => ctx.just_traversed,
        MotionContextField::Speed2D => ctx.speed_2d != 0.0,
        MotionContextField::TimeToLand => ctx.time_to_land != 0.0,
        _ => false,
    }
}

#[inline]
fn ctx_field_float(field: MotionContextField, ctx: &MotionMatchingQueryContext) -> f32 {
    match field {
        MotionContextField::Speed2D => ctx.speed_2d,
        MotionContextField::TimeToLand => ctx.time_to_land,
        _ => if ctx_field_bool(field, ctx) { 1.0 } else { 0.0 },
    }
}

/// Evaluates a single cell condition against the runtime motion context.
pub fn evaluate_chooser_cell(
    column: &ChooserColumnDef,
    condition: Option<&ChooserCellCondition>,
    ctx: &MotionMatchingQueryContext,
) -> bool {
    let Some(cond) = condition else {
        return true;
    };
    match cond {
        ChooserCellCondition::Any => true,
        ChooserCellCondition::Enum { op, value } => {
            let actual = ctx_field_enum_str(column.field, ctx);
            match op {
                ChooserEnumOp::Equal => actual == value.as_str(),
                ChooserEnumOp::NotEqual => actual != value.as_str(),
            }
        }
        ChooserCellCondition::MultiEnum { values } => {
            if values.is_empty() {
                return true;
            }
            let actual = ctx_field_enum_str(column.field, ctx);
            values.iter().any(|v| v.as_str() == actual)
        }
        ChooserCellCondition::Bool { value } => ctx_field_bool(column.field, ctx) == *value,
        ChooserCellCondition::FloatRange {
            min,
            max,
            min_inclusive,
            max_inclusive,
        } => {
            let num = ctx_field_float(column.field, ctx);
            if !num.is_finite() {
                return false;
            }
            if let Some(lo) = *min {
                if lo.is_finite() {
                    let ok = if *min_inclusive == Some(false) {
                        num > lo
                    } else {
                        num >= lo
                    };
                    if !ok {
                        return false;
                    }
                }
            }
            if let Some(hi) = *max {
                if hi.is_finite() {
                    let ok = if *max_inclusive == Some(false) {
                        num < hi
                    } else {
                        num <= hi
                    };
                    if !ok {
                        return false;
                    }
                }
            }
            true
        }
    }
}

pub fn evaluate_chooser_row(
    table: &ChooserTableNode,
    row: &ChooserRowDef,
    ctx: &MotionMatchingQueryContext,
) -> bool {
    if !row.enabled {
        return false;
    }
    for col in &table.columns {
        let cond = row.cells.get(&col.id);
        if !evaluate_chooser_cell(col, cond, ctx) {
            return false;
        }
    }
    true
}

/// Evaluates a `PoseSearchChooserDoc` recursively (supporting nested tables, `all_results` and
/// `first_match`, cycle protection, deduplication in evaluation order, and `fallback_database_path`).
pub fn evaluate_motion_chooser(
    doc: &PoseSearchChooserDoc,
    ctx: &MotionMatchingQueryContext,
    table_map: Option<&HashMap<String, usize>>,
    out_paths: &mut Vec<String>,
) {
    let owned_map;
    let t_map = match table_map {
        Some(m) => m,
        None => {
            owned_map = build_chooser_table_map(doc);
            &owned_map
        }
    };

    let mut seen = HashSet::new();
    let mut visited = HashSet::new();
    evaluate_motion_chooser_with_scratch(doc, ctx, t_map, out_paths, &mut seen, &mut visited);
}

/// Scratch-reusing version of [`evaluate_motion_chooser`] for hot per-frame evaluation.
pub fn evaluate_motion_chooser_with_scratch(
    doc: &PoseSearchChooserDoc,
    ctx: &MotionMatchingQueryContext,
    table_map: &HashMap<String, usize>,
    out_paths: &mut Vec<String>,
    seen: &mut HashSet<String>,
    visited: &mut HashSet<usize>,
) {
    out_paths.clear();
    seen.clear();
    visited.clear();

    #[allow(clippy::too_many_arguments)]
    fn eval_table(
        doc: &PoseSearchChooserDoc,
        table_idx: usize,
        inherited_mode: ChooserEvaluationMode,
        ctx: &MotionMatchingQueryContext,
        table_map: &HashMap<String, usize>,
        out_paths: &mut Vec<String>,
        seen: &mut HashSet<String>,
        visited: &mut HashSet<usize>,
    ) {
        if !visited.insert(table_idx) {
            return; // Guard against cyclic nested tables
        }
        let table = &doc.tables[table_idx];
        let mode = table.mode.unwrap_or(inherited_mode);

        for row in &table.rows {
            if !evaluate_chooser_row(table, row, ctx) {
                continue;
            }
            match &row.output {
                ChooserRowOutput::Database { database_path } => {
                    let db_path = database_path.trim();
                    if !db_path.is_empty() && seen.insert(db_path.to_string()) {
                        out_paths.push(db_path.to_string());
                    }
                    if mode == ChooserEvaluationMode::FirstMatch && !out_paths.is_empty() {
                        visited.remove(&table_idx);
                        return;
                    }
                }
                ChooserRowOutput::Nested { table_id } => {
                    if let Some(&child_idx) = table_map.get(table_id) {
                        let before = out_paths.len();
                        eval_table(
                            doc,
                            child_idx,
                            mode,
                            ctx,
                            table_map,
                            out_paths,
                            seen,
                            visited,
                        );
                        if mode == ChooserEvaluationMode::FirstMatch && out_paths.len() > before {
                            visited.remove(&table_idx);
                            return;
                        }
                    }
                }
            }
        }
        visited.remove(&table_idx);
    }

    if let Some(&root_idx) = table_map.get(&doc.root_table_id) {
        eval_table(
            doc,
            root_idx,
            doc.mode,
            ctx,
            table_map,
            out_paths,
            seen,
            visited,
        );
    }

    if out_paths.is_empty() {
        if let Some(ref fb) = doc.fallback_database_path {
            let trimmed = fb.trim();
            if !trimmed.is_empty() {
                out_paths.push(trimmed.to_string());
            }
        }
    }
}

/// Collects every unique `.dmm.json` database path referenced anywhere in a Chooser document
/// (including nested tables and `fallback_database_path`), preserving deterministic encounter order.
pub fn collect_chooser_database_paths(doc: &PoseSearchChooserDoc) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for table in &doc.tables {
        for row in &table.rows {
            if let ChooserRowOutput::Database { database_path } = &row.output {
                let p = database_path.trim();
                if !p.is_empty() && seen.insert(p.to_string()) {
                    out.push(p.to_string());
                }
            }
        }
    }
    if let Some(ref fb) = doc.fallback_database_path {
        let p = fb.trim();
        if !p.is_empty() && seen.insert(p.to_string()) {
            out.push(p.to_string());
        }
    }
    out
}
