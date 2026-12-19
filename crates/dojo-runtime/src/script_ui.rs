//! TS-driven Bevy 0.20 Native UI (`world.ui`) runtime.
//!
//! Renders declarative UI layer trees submitted by `assets/scripts/**/*.ts` identically
//! on Browser WebGPU WASM and Native `dojo-player` (QuickJS-NG):
//! - Incremental entity reconciliation keyed by `(layer_id, node.id)` with strict
//!   compare-before-write dirty guards (zero component or material churn when idle).
//! - Native Bevy Taffy Flexbox & CSS Grid layout with continuous viewport-proportional
//!   scaling (`u = compute_hud_scale(w, h)`) matching `player_hud.rs`.
//! - Dynamic PNG icon loading via `AssetServer` (cached by relative `assets/` path).
//! - Unified cross-platform pointer hit-testing (Web `PieUiPointer` + Native `CursorMoved`/
//!   `MouseButtonInput`) against Bevy `ComputedNode` + `UiGlobalTransform`, returning
//!   `ScriptUiEvent`s directly to TS scripts and supporting modal `capture_input`.

use crate::player_hud::{compute_hud_scale, PlayerHudAssets};
use crate::PieWorldSlot;
use bevy::{
    camera::CameraUpdateSystems,
    input::mouse::MouseButtonInput,
    prelude::*,
    render::render_resource::{AsBindGroup, ShaderType},
    shader::ShaderRef,
    text::{FontSize, FontSource},
    ui::{
        ComputedNode, Display, FlexDirection, FlexWrap, GridTrack, JustifyContent, Node, Overflow,
        PositionType, RepeatedGridTrack, UiGlobalTransform, UiTargetCamera, Val,
    },
    ui_render::prelude::{MaterialNode, UiMaterial, UiMaterialPlugin},
    window::PrimaryWindow,
};
use dojo_schema::{
    parse_hex_color_srgba, ScriptUiEvent, ScriptUiLayerDoc, ScriptUiNodeDoc, ScriptUiNodeKind,
    ScriptUiPointerInput, ScriptUiStyleDoc,
};
use std::collections::{HashMap, HashSet};

const SHADER_SCRIPT_UI_SURFACE_PATH: &str = "embedded://dojo_runtime/shaders/script_ui_surface.wesl";
const SHADER_SCRIPT_UI_SURFACE_BYTES: &[u8] = include_bytes!("shaders/script_ui_surface.wesl");

// ---------------------------------------------------------------------------
// Universal WGSL UiMaterial for TS-driven cards, slots, gradients & rarity glow
// ---------------------------------------------------------------------------

#[derive(ShaderType, Debug, Clone, Copy, PartialEq)]
pub struct ScriptUiSurfaceUniform {
    pub bg_top: Vec4,
    pub bg_bot: Vec4,
    pub border_color: Vec4,
    pub glow_color: Vec4,
    /// x: border_px, y: corner_radius_px, z: chamfer_px, w: glow_intensity
    pub params0: Vec4,
    /// x: grid_pattern_strength, y: cooldown_fraction, z: 0, w: 0
    pub params1: Vec4,
}

#[derive(AsBindGroup, Asset, TypePath, Debug, Clone, PartialEq)]
pub struct ScriptUiSurfaceMaterial {
    #[uniform(0)]
    pub params: ScriptUiSurfaceUniform,
}

impl UiMaterial for ScriptUiSurfaceMaterial {
    fn fragment_shader() -> ShaderRef {
        SHADER_SCRIPT_UI_SURFACE_PATH.into()
    }
}

// ---------------------------------------------------------------------------
// ECS Marker & Runtime State (strictly PIE-scoped; cleared on ExitPlayMode)
// ---------------------------------------------------------------------------

#[derive(Component)]
pub struct ScriptUiNodeTag {
    pub layer_id: String,
    pub node_id: String,
    pub pointer_events: bool,
    pub order_key: (i32, i32, u32),
}

struct MountedNodeState {
    entity: Entity,
    last_doc: ScriptUiNodeDoc,
    last_scale: f32,
    last_order_key: (i32, i32, u32),
    surface_mat: Option<Handle<ScriptUiSurfaceMaterial>>,
    parent: Entity,
    child_order: Vec<String>,
}

struct MountedLayerState {
    root_entity: Entity,
    last_root_child: Option<Entity>,
    doc: ScriptUiLayerDoc,
    dirty: bool,
    last_scale: f32,
    nodes: HashMap<String, MountedNodeState>,
}

const WARMUP_GLYPH_SET: &str =
    "0123456789+-/%:.()[]!?,·xXABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz\
     装备道具背包品质普通精良史诗传说神话攻击防御生命护盾暴击速度移速冷却技能连击破防闪避格挡\
     使用丢弃确认取消关闭获得击败奖励等级经验任务目标提示警告系统波次剩余数量已满空槽位详情属性";

#[derive(Resource, Default)]
pub struct ScriptUiRuntime {
    layers: HashMap<String, MountedLayerState>,
    image_cache: HashMap<String, Handle<Image>>,
    /// Latest viewport pointer state: `[x, y, viewport_w, viewport_h]` in logical px.
    pointer: Option<[f32; 4]>,
    pointer_inside: bool,
    hovered_node: Option<String>,
    pressed_left_node: Option<String>,
    pressed_right_node: Option<String>,
    pending_pointer_inputs: Vec<ScriptUiPointerInput>,
    pending_events: Vec<ScriptUiEvent>,
    /// True if any visible layer requests modal input capture.
    input_captured: bool,
    /// Ephemeral transparent warmup node spawned on PIE start to pre-compile the
    /// `ScriptUiSurfaceMaterial` pipeline and pre-rasterize common CJK/ASCII font atlas
    /// glyphs before combat starts (eliminates 11-15ms mid-combat `ui_pass` / `GpuImage` spikes).
    warmup_entity: Option<(Entity, u8)>,
    warmup_done_for_camera: Option<Entity>,
}

impl ScriptUiRuntime {
    pub fn set_layer(&mut self, layer: ScriptUiLayerDoc) {
        if let Some(existing) = self.layers.get_mut(&layer.layer_id) {
            if existing.doc == layer {
                return;
            }
            existing.doc = layer;
            existing.dirty = true;
        } else {
            self.layers.insert(
                layer.layer_id.clone(),
                MountedLayerState {
                    root_entity: Entity::PLACEHOLDER,
                    last_root_child: None,
                    doc: layer,
                    dirty: true,
                    last_scale: -1.0,
                    nodes: HashMap::new(),
                },
            );
        }
        self.recompute_input_capture();
    }

    pub fn remove_layer(&mut self, commands: &mut Commands, layer_id: &str) {
        if let Some(layer) = self.layers.remove(layer_id) {
            if layer.root_entity != Entity::PLACEHOLDER {
                commands.entity(layer.root_entity).try_despawn();
            }
        }
        self.recompute_input_capture();
    }

    pub fn clear(&mut self, commands: &mut Commands) {
        for (_, layer) in self.layers.drain() {
            if layer.root_entity != Entity::PLACEHOLDER {
                commands.entity(layer.root_entity).try_despawn();
            }
        }
        if let Some((ent, _)) = self.warmup_entity.take() {
            commands.entity(ent).try_despawn();
        }
        self.warmup_done_for_camera = None;
        self.hovered_node = None;
        self.pressed_left_node = None;
        self.pressed_right_node = None;
        self.pending_pointer_inputs.clear();
        self.pending_events.clear();
        self.input_captured = false;
    }

    pub fn push_pointer_input(&mut self, input: ScriptUiPointerInput) {
        self.pending_pointer_inputs.push(input);
    }

    pub fn take_events(&mut self) -> Vec<ScriptUiEvent> {
        std::mem::take(&mut self.pending_events)
    }

    pub fn pointer_state(&self) -> Option<[f32; 4]> {
        self.pointer
    }

    pub fn is_input_captured(&self) -> bool {
        self.input_captured
    }

    fn recompute_input_capture(&mut self) {
        self.input_captured = self
            .layers
            .values()
            .any(|l| l.doc.visible && l.doc.capture_input);
    }
}

// ---------------------------------------------------------------------------
// Plugin Registration
// ---------------------------------------------------------------------------

pub struct ScriptUiPlugin;

impl Plugin for ScriptUiPlugin {
    fn build(&self, app: &mut App) {
        if let Some(embedded) = app
            .world_mut()
            .get_resource_mut::<bevy::asset::io::embedded::EmbeddedAssetRegistry>()
        {
            let asset_path = std::path::PathBuf::from("dojo_runtime/shaders/script_ui_surface.wesl");
            embedded.insert_asset(
                std::path::PathBuf::new(),
                &asset_path,
                SHADER_SCRIPT_UI_SURFACE_BYTES,
            );
        }

        app.add_plugins(UiMaterialPlugin::<ScriptUiSurfaceMaterial>::default())
            .init_resource::<ScriptUiRuntime>()
            .add_systems(
                PreUpdate,
                collect_native_ui_pointer_inputs,
            )
            .add_systems(
                PostUpdate,
                (
                    sync_script_ui_layers
                        .after(TransformSystems::Propagate)
                        .after(CameraUpdateSystems)
                        .before(bevy::ui::UiSystems::Layout),
                    process_script_ui_pointer_events.after(bevy::ui::UiSystems::Layout),
                ),
            );
    }
}

// ---------------------------------------------------------------------------
// Style & Material Conversion Helpers
// ---------------------------------------------------------------------------

fn hex_to_color(hex: &str, fallback: [f32; 4]) -> Color {
    let [r, g, b, a] = parse_hex_color_srgba(hex, fallback);
    Color::srgba(r, g, b, a)
}

fn hex_to_linear_vec4(hex: &str, fallback: [f32; 4]) -> Vec4 {
    let lin = hex_to_color(hex, fallback).to_linear();
    Vec4::new(lin.red, lin.green, lin.blue, lin.alpha)
}

fn scaled_px(v: f32, u: f32, raw_px: bool) -> Val {
    Val::Px(if raw_px { v } else { v * u })
}

fn build_bevy_node(style: &ScriptUiStyleDoc, u: f32) -> Node {
    let raw = style.raw_px;
    let mut node = Node::default();

    if let Some(d) = style.display.as_deref() {
        node.display = match d {
            "none" => Display::None,
            "grid" => Display::Grid,
            _ => Display::Flex,
        };
    } else if style.grid_cols.is_some() {
        node.display = Display::Grid;
    }

    if let Some(pos) = style.position.as_deref() {
        node.position_type = match pos {
            "absolute" => PositionType::Absolute,
            _ => PositionType::Relative,
        };
    }

    if let Some(v) = style.left_pct {
        node.left = Val::Percent(v);
    } else if let Some(v) = style.left {
        node.left = scaled_px(v, u, raw);
    }
    if let Some(v) = style.right {
        node.right = scaled_px(v, u, raw);
    }
    if let Some(v) = style.top_pct {
        node.top = Val::Percent(v);
    } else if let Some(v) = style.top {
        node.top = scaled_px(v, u, raw);
    }
    if let Some(v) = style.bottom {
        node.bottom = scaled_px(v, u, raw);
    }

    if let Some(v) = style.width_pct {
        node.width = Val::Percent(v);
    } else if let Some(v) = style.width {
        node.width = scaled_px(v, u, raw);
    }
    if let Some(v) = style.height_pct {
        node.height = Val::Percent(v);
    } else if let Some(v) = style.height {
        node.height = scaled_px(v, u, raw);
    }
    if let Some(v) = style.min_width {
        node.min_width = scaled_px(v, u, raw);
    }
    if let Some(v) = style.min_height {
        node.min_height = scaled_px(v, u, raw);
    }
    if let Some(v) = style.max_width {
        node.max_width = scaled_px(v, u, raw);
    }
    if let Some(v) = style.max_height {
        node.max_height = scaled_px(v, u, raw);
    }

    if let Some(fd) = style.flex_direction.as_deref() {
        node.flex_direction = match fd {
            "column" => FlexDirection::Column,
            "row-reverse" => FlexDirection::RowReverse,
            "column-reverse" => FlexDirection::ColumnReverse,
            _ => FlexDirection::Row,
        };
    }
    if let Some(jc) = style.justify_content.as_deref() {
        node.justify_content = match jc {
            "center" => JustifyContent::Center,
            "end" | "flex-end" => JustifyContent::FlexEnd,
            "space-between" => JustifyContent::SpaceBetween,
            "space-around" => JustifyContent::SpaceAround,
            "space-evenly" => JustifyContent::SpaceEvenly,
            _ => JustifyContent::FlexStart,
        };
    }
    if let Some(ai) = style.align_items.as_deref() {
        node.align_items = match ai {
            "center" => AlignItems::Center,
            "end" | "flex-end" => AlignItems::FlexEnd,
            "start" | "flex-start" => AlignItems::FlexStart,
            _ => AlignItems::Stretch,
        };
    }
    if let Some(al) = style.align_self.as_deref() {
        node.align_self = match al {
            "center" => AlignSelf::Center,
            "end" | "flex-end" => AlignSelf::FlexEnd,
            "start" | "flex-start" => AlignSelf::FlexStart,
            "stretch" => AlignSelf::Stretch,
            _ => AlignSelf::Auto,
        };
    }
    if let Some(v) = style.flex_grow {
        node.flex_grow = v;
    }
    if let Some(v) = style.flex_shrink {
        node.flex_shrink = v;
    }
    if let Some(fw) = style.flex_wrap.as_deref() {
        node.flex_wrap = match fw {
            "wrap" => FlexWrap::Wrap,
            _ => FlexWrap::NoWrap,
        };
    }

    if let Some(cols) = style.grid_cols {
        let count = cols.max(1);
        if let Some(col_px) = style.grid_col_px {
            node.grid_template_columns = RepeatedGridTrack::px(count, col_px * u);
        } else {
            node.grid_template_columns = RepeatedGridTrack::flex(count, 1.0);
        }
    }
    if let Some(row_px) = style.grid_row_px {
        node.grid_auto_rows = vec![GridTrack::px(row_px * u)];
    }

    if let Some(g) = style.gap {
        let val = scaled_px(g, u, raw);
        node.row_gap = val;
        node.column_gap = val;
    }
    if let Some(rg) = style.row_gap {
        node.row_gap = scaled_px(rg, u, raw);
    }
    if let Some(cg) = style.col_gap {
        node.column_gap = scaled_px(cg, u, raw);
    }

    if let Some([t, r, b, l]) = style.padding {
        node.padding = UiRect {
            top: scaled_px(t, u, raw),
            right: scaled_px(r, u, raw),
            bottom: scaled_px(b, u, raw),
            left: scaled_px(l, u, raw),
        };
    }
    if let Some([t, r, b, l]) = style.margin {
        node.margin = UiRect {
            top: scaled_px(t, u, raw),
            right: scaled_px(r, u, raw),
            bottom: scaled_px(b, u, raw),
            left: scaled_px(l, u, raw),
        };
    }

    if !style.needs_surface_material() {
        if let Some(bw) = style.border_width {
            if bw > 0.0 {
                node.border = UiRect::all(Val::Px((bw * u).max(1.0)));
            }
        }
    }

    if style.overflow_clip {
        node.overflow = Overflow::clip();
    }

    node
}

fn build_surface_uniform(style: &ScriptUiStyleDoc, u: f32) -> ScriptUiSurfaceUniform {
    let top_hex = style.bg_color.as_deref().unwrap_or("#0d1118e6");
    let bg_top = hex_to_linear_vec4(top_hex, [0.05, 0.07, 0.09, 0.9]);
    let bg_bot = style
        .bg_color_bottom
        .as_deref()
        .map(|h| hex_to_linear_vec4(h, [0.05, 0.07, 0.09, 0.9]))
        .unwrap_or(bg_top);
    let border_color = style
        .border_color
        .as_deref()
        .map(|h| hex_to_linear_vec4(h, [0.3, 0.4, 0.5, 0.0]))
        .unwrap_or(Vec4::ZERO);
    let glow_color = style
        .glow_color
        .as_deref()
        .map(|h| hex_to_linear_vec4(h, [0.23, 0.65, 1.0, 1.0]))
        .unwrap_or(border_color);
    let border_px = style.border_width.unwrap_or(0.0) * u;
    let radius_px = style.border_radius.unwrap_or(0.0) * u;
    let chamfer_px = style.chamfer_px.unwrap_or(0.0) * u;
    let glow_intensity = style.glow_intensity.unwrap_or(0.0);
    let grid_pattern = style.grid_pattern.unwrap_or(0.0);
    let cooldown = style.cooldown_fraction.unwrap_or(0.0);

    ScriptUiSurfaceUniform {
        bg_top,
        bg_bot,
        border_color,
        glow_color,
        params0: Vec4::new(border_px, radius_px, chamfer_px, glow_intensity),
        params1: Vec4::new(grid_pattern, cooldown, 0.0, 0.0),
    }
}

fn quantized_font_px(base_px: f32, u: f32) -> f32 {
    // Snap to 2px steps to halve distinct Bevy FontAtlas textures and avoid mid-combat atlas uploads.
    (((base_px * u) * 0.5).round() * 2.0).clamp(10.0, 48.0)
}

fn resolve_image_handle(
    cache: &mut HashMap<String, Handle<Image>>,
    asset_server: &AssetServer,
    fallback: &Handle<Image>,
    path: Option<&str>,
) -> Handle<Image> {
    let Some(raw) = path.map(str::trim).filter(|s| !s.is_empty()) else {
        return fallback.clone();
    };
    let clean = raw
        .trim_start_matches('/')
        .strip_prefix("assets/")
        .unwrap_or(raw.trim_start_matches('/'))
        .to_string();
    if let Some(existing) = cache.get(&clean) {
        return existing.clone();
    }
    let handle: Handle<Image> = asset_server.load(clean.clone());
    cache.insert(clean, handle.clone());
    handle
}

// ---------------------------------------------------------------------------
// Incremental Tree Reconciliation System
// ---------------------------------------------------------------------------

fn sync_script_ui_layers(
    mut commands: Commands,
    pie_slot: Res<PieWorldSlot>,
    hud_assets: Option<Res<PlayerHudAssets>>,
    asset_server: Res<AssetServer>,
    mut surface_mats: ResMut<Assets<ScriptUiSurfaceMaterial>>,
    mut runtime: ResMut<ScriptUiRuntime>,
    cameras: Query<&Camera>,
) {
    let Some(pie) = pie_slot.active.as_ref() else {
        if !runtime.layers.is_empty() {
            runtime.clear(&mut commands);
        }
        return;
    };
    let Some(hud_assets) = hud_assets else {
        return;
    };

    let vp = cameras
        .get(pie.camera_entity)
        .ok()
        .and_then(|c| c.logical_viewport_size())
        .unwrap_or(Vec2::new(1280.0, 720.0));
    let u = compute_hud_scale(vp.x, vp.y);

    // Pre-warm ScriptUiSurfaceMaterial pipeline and common CJK/ASCII glyphs on PIE entry
    // so mid-combat popups never trigger a 10-15ms pipeline compile or FontAtlas GpuImage stall.
    if let Some((warmup_ent, frames_left)) = runtime.warmup_entity {
        if frames_left == 0 {
            commands.entity(warmup_ent).try_despawn();
            runtime.warmup_entity = None;
        } else {
            runtime.warmup_entity = Some((warmup_ent, frames_left - 1));
        }
    } else if runtime.warmup_done_for_camera != Some(pie.camera_entity) {
        runtime.warmup_done_for_camera = Some(pie.camera_entity);
        let mat_handle = surface_mats.add(ScriptUiSurfaceMaterial {
            params: ScriptUiSurfaceUniform {
                bg_top: Vec4::ZERO,
                bg_bot: Vec4::ZERO,
                border_color: Vec4::ZERO,
                glow_color: Vec4::ZERO,
                params0: Vec4::ZERO,
                params1: Vec4::ZERO,
            },
        });
        let warmup_root = commands
            .spawn((
                Name::new("ScriptUiWarmup"),
                UiTargetCamera(pie.camera_entity),
                GlobalZIndex(-100),
                Node {
                    position_type: PositionType::Absolute,
                    left: Val::Px(-4.0),
                    top: Val::Px(-4.0),
                    width: Val::Px(2.0),
                    height: Val::Px(2.0),
                    overflow: Overflow::clip(),
                    ..default()
                },
                MaterialNode(mat_handle),
            ))
            .id();
        let transparent = TextColor(Color::srgba(0.0, 0.0, 0.0, 0.0));
        for &(base_px, bold) in &[(12.0_f32, false), (14.0_f32, false), (14.0_f32, true)] {
            let font = if bold {
                hud_assets.font_bold.clone()
            } else {
                hud_assets.font_medium.clone()
            };
            let px = quantized_font_px(base_px, u);
            let child = commands
                .spawn((
                    Node::default(),
                    Text::new(WARMUP_GLYPH_SET),
                    TextFont {
                        font: FontSource::Handle(font),
                        font_size: FontSize::Px(px),
                        ..default()
                    },
                    transparent,
                ))
                .id();
            commands.entity(warmup_root).add_child(child);
        }
        runtime.warmup_entity = Some((warmup_root, 3));
    }

    let layer_ids: Vec<String> = runtime.layers.keys().cloned().collect();
    for layer_id in layer_ids {
        let needs_sync = runtime.layers.get(&layer_id).is_some_and(|l| {
            l.dirty
                || l.root_entity == Entity::PLACEHOLDER
                || (l.last_scale - u).abs() > 0.004
        });
        if !needs_sync {
            continue;
        }

        let Some(mut layer_state) = runtime.layers.remove(&layer_id) else {
            continue;
        };

        if layer_state.root_entity == Entity::PLACEHOLDER {
            let root_ent = commands
                .spawn((
                    Name::new(format!("ScriptUiLayer:{layer_id}")),
                    UiTargetCamera(pie.camera_entity),
                    GlobalZIndex(20 + layer_state.doc.z_index),
                    Node {
                        position_type: PositionType::Absolute,
                        left: Val::Px(0.0),
                        top: Val::Px(0.0),
                        width: Val::Percent(100.0),
                        height: Val::Percent(100.0),
                        ..default()
                    },
                    if layer_state.doc.visible {
                        Visibility::Inherited
                    } else {
                        Visibility::Hidden
                    },
                ))
                .id();
            layer_state.root_entity = root_ent;
        } else {
            commands.entity(layer_state.root_entity).insert((
                GlobalZIndex(20 + layer_state.doc.z_index),
                if layer_state.doc.visible {
                    Visibility::Inherited
                } else {
                    Visibility::Hidden
                },
            ));
        }

        let mut alive_ids = HashSet::new();
        let mut paint_order: u32 = 0;

        if let Some(root_doc) = layer_state.doc.root.clone() {
            let layer_z = layer_state.doc.z_index;
            let root_parent = layer_state.root_entity;
            reconcile_node_recursive(
                &mut commands,
                &asset_server,
                &hud_assets,
                &mut surface_mats,
                &mut runtime.image_cache,
                &mut layer_state.nodes,
                &mut alive_ids,
                &mut paint_order,
                &layer_id,
                layer_z,
                root_parent,
                &root_doc,
                u,
            );
            // Attach root node to layer container only when root entity actually changed
            if let Some(root_mounted) = layer_state.nodes.get(&root_doc.id) {
                if layer_state.last_root_child != Some(root_mounted.entity) {
                    layer_state.last_root_child = Some(root_mounted.entity);
                    commands
                        .entity(layer_state.root_entity)
                        .replace_children(&[root_mounted.entity]);
                }
            }
        }

        // Despawn removed nodes
        let stale_ids: Vec<String> = layer_state
            .nodes
            .keys()
            .filter(|id| !alive_ids.contains(*id))
            .cloned()
            .collect();
        for stale_id in stale_ids {
            if let Some(stale) = layer_state.nodes.remove(&stale_id) {
                commands.entity(stale.entity).try_despawn();
            }
        }

        layer_state.dirty = false;
        layer_state.last_scale = u;
        runtime.layers.insert(layer_id, layer_state);
    }
}

#[allow(clippy::too_many_arguments)]
fn reconcile_node_recursive(
    commands: &mut Commands,
    asset_server: &AssetServer,
    hud_assets: &PlayerHudAssets,
    surface_mats: &mut Assets<ScriptUiSurfaceMaterial>,
    image_cache: &mut HashMap<String, Handle<Image>>,
    nodes: &mut HashMap<String, MountedNodeState>,
    alive_ids: &mut HashSet<String>,
    paint_order: &mut u32,
    layer_id: &str,
    layer_z: i32,
    parent_entity: Entity,
    doc: &ScriptUiNodeDoc,
    u: f32,
) -> Entity {
    alive_ids.insert(doc.id.clone());
    *paint_order += 1;
    let order_key = (layer_z, doc.style.z_index.unwrap_or(0), *paint_order);

    let child_ids: Vec<String> = doc.children.iter().map(|c| c.id.clone()).collect();

    // Check if existing node can be reused
    let needs_respawn = nodes
        .get(&doc.id)
        .is_some_and(|existing| existing.last_doc.kind != doc.kind);
    if needs_respawn {
        if let Some(old) = nodes.remove(&doc.id) {
            commands.entity(old.entity).try_despawn();
        }
    }

    let entity = if let Some(existing) = nodes.get_mut(&doc.id) {
        let ent = existing.entity;
        let doc_changed = existing.last_doc.style != doc.style
            || existing.last_doc.text != doc.text
            || existing.last_doc.image != doc.image
            || existing.last_doc.pointer_events != doc.pointer_events
            || (existing.last_scale - u).abs() > 0.004;

        if doc_changed {
            apply_node_visuals(
                commands,
                ent,
                doc,
                u,
                asset_server,
                hud_assets,
                surface_mats,
                image_cache,
                &mut existing.surface_mat,
                layer_id,
                order_key,
            );
            existing.last_doc = ScriptUiNodeDoc {
                children: Vec::new(),
                ..doc.clone()
            };
            existing.last_scale = u;
            existing.last_order_key = order_key;
        } else if existing.last_order_key != order_key {
            // Keep paint order fresh for hit testing only when ordering actually changed
            existing.last_order_key = order_key;
            commands.entity(ent).insert(ScriptUiNodeTag {
                layer_id: layer_id.to_string(),
                node_id: doc.id.clone(),
                pointer_events: doc.pointer_events,
                order_key,
            });
        }
        existing.parent = parent_entity;
        ent
    } else {
        let mut surface_mat = None;
        let ent = commands
            .spawn((
                Name::new(format!("ScriptUi:{}", doc.id)),
                Node::default(),
            ))
            .id();
        apply_node_visuals(
            commands,
            ent,
            doc,
            u,
            asset_server,
            hud_assets,
            surface_mats,
            image_cache,
            &mut surface_mat,
            layer_id,
            order_key,
        );
        nodes.insert(
            doc.id.clone(),
            MountedNodeState {
                entity: ent,
                last_doc: ScriptUiNodeDoc {
                    children: Vec::new(),
                    ..doc.clone()
                },
                last_scale: u,
                last_order_key: order_key,
                surface_mat,
                parent: parent_entity,
                child_order: Vec::new(),
            },
        );
        ent
    };

    let mut child_entities = Vec::with_capacity(doc.children.len());
    for child in &doc.children {
        let child_ent = reconcile_node_recursive(
            commands,
            asset_server,
            hud_assets,
            surface_mats,
            image_cache,
            nodes,
            alive_ids,
            paint_order,
            layer_id,
            layer_z,
            entity,
            child,
            u,
        );
        child_entities.push(child_ent);
    }

    if let Some(mounted) = nodes.get_mut(&doc.id) {
        if mounted.child_order != child_ids {
            mounted.child_order = child_ids;
            if child_entities.is_empty() {
                commands.entity(entity).detach_all_children();
            } else {
                commands.entity(entity).replace_children(&child_entities);
            }
        }
    }

    entity
}

#[allow(clippy::too_many_arguments)]
fn apply_node_visuals(
    commands: &mut Commands,
    entity: Entity,
    doc: &ScriptUiNodeDoc,
    u: f32,
    asset_server: &AssetServer,
    hud_assets: &PlayerHudAssets,
    surface_mats: &mut Assets<ScriptUiSurfaceMaterial>,
    image_cache: &mut HashMap<String, Handle<Image>>,
    surface_mat_slot: &mut Option<Handle<ScriptUiSurfaceMaterial>>,
    layer_id: &str,
    order_key: (i32, i32, u32),
) {
    let node = build_bevy_node(&doc.style, u);
    let mut ec = commands.entity(entity);
    ec.insert((
        node,
        ScriptUiNodeTag {
            layer_id: layer_id.to_string(),
            node_id: doc.id.clone(),
            pointer_events: doc.pointer_events,
            order_key,
        },
    ));
    if let Some(z) = doc.style.z_index {
        ec.insert(ZIndex(z));
    } else {
        ec.remove::<ZIndex>();
    }

    match doc.kind {
        ScriptUiNodeKind::Box => {
            if doc.style.needs_surface_material() {
                let uniform = build_surface_uniform(&doc.style, u);
                let handle = if let Some(existing_handle) = surface_mat_slot.as_ref() {
                    // Compare-before-write: calling `Assets::get_mut` unconditionally emits
                    // `AssetEvent::Modified` and forces GPU bind group recreation even when equal.
                    if surface_mats
                        .get(existing_handle)
                        .is_some_and(|m| m.params != uniform)
                    {
                        if let Some(mut mat) = surface_mats.get_mut(existing_handle) {
                            mat.params = uniform;
                        }
                    }
                    existing_handle.clone()
                } else {
                    let h = surface_mats.add(ScriptUiSurfaceMaterial { params: uniform });
                    *surface_mat_slot = Some(h.clone());
                    h
                };
                ec.remove::<BackgroundColor>()
                    .remove::<BorderColor>()
                    .insert(MaterialNode(handle));
            } else {
                ec.remove::<MaterialNode<ScriptUiSurfaceMaterial>>();
                if let Some(bg) = doc.style.bg_color.as_deref() {
                    ec.insert(BackgroundColor(hex_to_color(bg, [0.0, 0.0, 0.0, 0.0])));
                } else {
                    ec.remove::<BackgroundColor>();
                }
                if let Some(bc) = doc.style.border_color.as_deref() {
                    if doc.style.border_width.unwrap_or(0.0) > 0.0 {
                        ec.insert(BorderColor::all(hex_to_color(bc, [1.0, 1.0, 1.0, 0.2])));
                    } else {
                        ec.remove::<BorderColor>();
                    }
                } else {
                    ec.remove::<BorderColor>();
                }
            }
        }
        ScriptUiNodeKind::Text => {
            let font_handle = match doc.style.font_weight.as_deref() {
                Some("bold") => hud_assets.font_bold.clone(),
                _ => hud_assets.font_medium.clone(),
            };
            let px = quantized_font_px(doc.style.font_size.unwrap_or(13.0), u);
            let color = doc
                .style
                .text_color
                .as_deref()
                .map(|h| hex_to_color(h, [0.92, 0.94, 0.97, 1.0]))
                .unwrap_or(Color::srgb(0.92, 0.94, 0.97));
            let justify = match doc.style.text_align.as_deref() {
                Some("center") => Justify::Center,
                Some("right") => Justify::Right,
                _ => Justify::Left,
            };
            ec.insert((
                Text::new(doc.text.clone().unwrap_or_default()),
                TextFont {
                    font: FontSource::Handle(font_handle),
                    font_size: FontSize::Px(px),
                    ..default()
                },
                TextColor(color),
                TextLayout::justify(justify),
            ));
        }
        ScriptUiNodeKind::Image => {
            let handle = resolve_image_handle(
                image_cache,
                asset_server,
                &hud_assets.fallback_icon,
                doc.image.as_deref(),
            );
            let tint = doc
                .style
                .image_tint
                .as_deref()
                .map(|h| hex_to_color(h, [1.0, 1.0, 1.0, 1.0]))
                .unwrap_or(Color::WHITE);
            ec.insert(ImageNode::new(handle).with_color(tint));
        }
    }
}

// ---------------------------------------------------------------------------
// Unified Cross-Platform Pointer Input & Hit-Testing
// ---------------------------------------------------------------------------

fn collect_native_ui_pointer_inputs(
    pie_slot: Res<PieWorldSlot>,
    windows: Query<&Window, With<PrimaryWindow>>,
    mut cursor_events: MessageReader<CursorMoved>,
    mut mouse_buttons: MessageReader<MouseButtonInput>,
    keys: Res<ButtonInput<KeyCode>>,
    mut runtime: ResMut<ScriptUiRuntime>,
) {
    if pie_slot.active.is_none() || runtime.layers.is_empty() {
        cursor_events.clear();
        mouse_buttons.clear();
        return;
    }
    let Ok(win) = windows.single() else {
        cursor_events.clear();
        mouse_buttons.clear();
        return;
    };
    let vw = win.width().max(1.0);
    let vh = win.height().max(1.0);
    let shift = keys.pressed(KeyCode::ShiftLeft) || keys.pressed(KeyCode::ShiftRight);

    let mut latest_pos = win.cursor_position();
    for ev in cursor_events.read() {
        latest_pos = Some(ev.position);
        runtime.push_pointer_input(ScriptUiPointerInput {
            kind: "move".into(),
            button: 0,
            x: ev.position.x,
            y: ev.position.y,
            viewport_w: vw,
            viewport_h: vh,
            shift_key: shift,
        });
    }

    for ev in mouse_buttons.read() {
        let button = match ev.button {
            MouseButton::Left => 0,
            MouseButton::Middle => 1,
            MouseButton::Right => 2,
            _ => continue,
        };
        let pos = latest_pos.unwrap_or(Vec2::new(vw * 0.5, vh * 0.5));
        runtime.push_pointer_input(ScriptUiPointerInput {
            kind: if ev.state.is_pressed() {
                "down".into()
            } else {
                "up".into()
            },
            button,
            x: pos.x,
            y: pos.y,
            viewport_w: vw,
            viewport_h: vh,
            shift_key: shift,
        });
    }
}

fn hit_test_script_ui(
    x: f32,
    y: f32,
    scale_factor: f32,
    nodes: &Query<(&ScriptUiNodeTag, &ComputedNode, &UiGlobalTransform, &InheritedVisibility)>,
    layers: &HashMap<String, MountedLayerState>,
) -> Option<String> {
    let px = x * scale_factor;
    let py = y * scale_factor;
    let mut best: Option<((i32, i32, u32), &str)> = None;

    for (tag, computed, transform, vis) in nodes.iter() {
        if !tag.pointer_events || !vis.get() {
            continue;
        }
        if !layers
            .get(&tag.layer_id)
            .is_some_and(|l| l.doc.visible)
        {
            continue;
        }
        let size = computed.size();
        if size.x <= 0.5 || size.y <= 0.5 {
            continue;
        }
        let center = transform.translation;
        let half = size * 0.5;
        if px >= center.x - half.x
            && px <= center.x + half.x
            && py >= center.y - half.y
            && py <= center.y + half.y
        {
            if best.is_none_or(|(best_key, _)| tag.order_key >= best_key) {
                best = Some((tag.order_key, tag.node_id.as_str()));
            }
        }
    }

    best.map(|(_, id)| id.to_string())
}

fn process_script_ui_pointer_events(
    pie_slot: Res<PieWorldSlot>,
    mut runtime: ResMut<ScriptUiRuntime>,
    cameras: Query<&Camera>,
    nodes: Query<(&ScriptUiNodeTag, &ComputedNode, &UiGlobalTransform, &InheritedVisibility)>,
) {
    if pie_slot.active.is_none() || runtime.pending_pointer_inputs.is_empty() {
        return;
    }

    let scale_factor = pie_slot
        .active
        .as_ref()
        .and_then(|pie| cameras.get(pie.camera_entity).ok())
        .and_then(|cam| {
            let phys = cam.physical_viewport_size()?;
            let log = cam.logical_viewport_size()?;
            (log.x > 0.5).then_some(phys.x as f32 / log.x)
        })
        .unwrap_or(1.0);

    let inputs = std::mem::take(&mut runtime.pending_pointer_inputs);
    for input in inputs {
        let vw = input.viewport_w.max(1.0);
        let vh = input.viewport_h.max(1.0);

        if input.kind == "leave" {
            runtime.pointer_inside = false;
            if let Some(prev) = runtime.hovered_node.take() {
                runtime.pending_events.push(ScriptUiEvent {
                    kind: "hoverLeave".into(),
                    node_id: prev,
                    button: 0,
                    x: input.x,
                    y: input.y,
                    viewport_w: vw,
                    viewport_h: vh,
                    shift_key: input.shift_key,
                });
            }
            continue;
        }

        runtime.pointer_inside = true;
        runtime.pointer = Some([input.x, input.y, vw, vh]);

        let hit = hit_test_script_ui(input.x, input.y, scale_factor, &nodes, &runtime.layers);

        if hit != runtime.hovered_node {
            if let Some(prev) = runtime.hovered_node.take() {
                runtime.pending_events.push(ScriptUiEvent {
                    kind: "hoverLeave".into(),
                    node_id: prev,
                    button: 0,
                    x: input.x,
                    y: input.y,
                    viewport_w: vw,
                    viewport_h: vh,
                    shift_key: input.shift_key,
                });
            }
            if let Some(next) = hit.clone() {
                runtime.hovered_node = Some(next.clone());
                runtime.pending_events.push(ScriptUiEvent {
                    kind: "hoverEnter".into(),
                    node_id: next,
                    button: 0,
                    x: input.x,
                    y: input.y,
                    viewport_w: vw,
                    viewport_h: vh,
                    shift_key: input.shift_key,
                });
            }
        }

        match input.kind.as_str() {
            "move" => {
                // Only emit pointerMove when input is captured (e.g. inventory open for drag/tooltip)
                if runtime.input_captured {
                    runtime.pending_events.push(ScriptUiEvent {
                        kind: "pointerMove".into(),
                        node_id: hit.unwrap_or_default(),
                        button: input.button,
                        x: input.x,
                        y: input.y,
                        viewport_w: vw,
                        viewport_h: vh,
                        shift_key: input.shift_key,
                    });
                }
            }
            "down" => {
                let target = hit.clone().unwrap_or_default();
                if input.button == 0 {
                    runtime.pressed_left_node = hit.clone();
                } else if input.button == 2 {
                    runtime.pressed_right_node = hit.clone();
                }
                if !target.is_empty() || runtime.input_captured {
                    runtime.pending_events.push(ScriptUiEvent {
                        kind: "pointerDown".into(),
                        node_id: target,
                        button: input.button,
                        x: input.x,
                        y: input.y,
                        viewport_w: vw,
                        viewport_h: vh,
                        shift_key: input.shift_key,
                    });
                }
            }
            "up" => {
                let target = hit.clone().unwrap_or_default();
                let pressed_match = if input.button == 0 {
                    runtime.pressed_left_node.take()
                } else if input.button == 2 {
                    runtime.pressed_right_node.take()
                } else {
                    None
                };
                if !target.is_empty() || runtime.input_captured || pressed_match.is_some() {
                    runtime.pending_events.push(ScriptUiEvent {
                        kind: "pointerUp".into(),
                        node_id: target.clone(),
                        button: input.button,
                        x: input.x,
                        y: input.y,
                        viewport_w: vw,
                        viewport_h: vh,
                        shift_key: input.shift_key,
                    });
                }
                if let (Some(down_id), Some(up_id)) = (pressed_match, hit) {
                    if down_id == up_id {
                        runtime.pending_events.push(ScriptUiEvent {
                            kind: if input.button == 2 {
                                "rightClick".into()
                            } else {
                                "click".into()
                            },
                            node_id: up_id,
                            button: input.button,
                            x: input.x,
                            y: input.y,
                            viewport_w: vw,
                            viewport_h: vh,
                            shift_key: input.shift_key,
                        });
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_tracks_capture_input_and_deduplicates_layers() {
        let mut rt = ScriptUiRuntime::default();
        assert!(!rt.is_input_captured());

        let layer = ScriptUiLayerDoc {
            layer_id: "inv".into(),
            visible: true,
            z_index: 100,
            capture_input: true,
            root: None,
        };
        rt.set_layer(layer.clone());
        assert!(rt.is_input_captured());
        assert!(rt.layers["inv"].dirty);

        rt.layers.get_mut("inv").unwrap().dirty = false;
        // Identical layer should not mark dirty
        rt.set_layer(layer);
        assert!(!rt.layers["inv"].dirty);

        // Hiding layer releases capture_input
        rt.set_layer(ScriptUiLayerDoc {
            layer_id: "inv".into(),
            visible: false,
            z_index: 100,
            capture_input: true,
            root: None,
        });
        assert!(!rt.is_input_captured());
    }
}
