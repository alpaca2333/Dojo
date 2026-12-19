//! Pure-Rust declarative UI schema for TS-driven Bevy native UI (`world.ui`).
//!
//! Zero Bevy/wgpu dependencies: shared identically between Browser WebGPU WASM
//! (`RuntimeCommand` / `RuntimeEvent`), Native `dojo-player` (`QuickJsScriptVm`),
//! and headless tests.

use serde::{Deserialize, Serialize};

/// Parses `#RGB`, `#RGBA`, `#RRGGBB`, or `#RRGGBBAA` hex color strings into sRGBA `[0..1; 4]`.
pub fn parse_hex_color_srgba(hex: &str, fallback: [f32; 4]) -> [f32; 4] {
    let raw = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    let parse_nibble = |b: u8| -> Option<f32> {
        let v = match b {
            b'0'..=b'9' => b - b'0',
            b'a'..=b'f' => b - b'a' + 10,
            b'A'..=b'F' => b - b'A' + 10,
            _ => return None,
        };
        Some(((v << 4) | v) as f32 / 255.0)
    };
    let parse_byte = |s: &str| -> Option<f32> { u8::from_str_radix(s, 16).ok().map(|v| v as f32 / 255.0) };
    match raw.len() {
        3 => {
            let bytes = raw.as_bytes();
            match (
                parse_nibble(bytes[0]),
                parse_nibble(bytes[1]),
                parse_nibble(bytes[2]),
            ) {
                (Some(r), Some(g), Some(b)) => [r, g, b, 1.0],
                _ => fallback,
            }
        }
        4 => {
            let bytes = raw.as_bytes();
            match (
                parse_nibble(bytes[0]),
                parse_nibble(bytes[1]),
                parse_nibble(bytes[2]),
                parse_nibble(bytes[3]),
            ) {
                (Some(r), Some(g), Some(b), Some(a)) => [r, g, b, a],
                _ => fallback,
            }
        }
        6 => match (parse_byte(&raw[0..2]), parse_byte(&raw[2..4]), parse_byte(&raw[4..6])) {
            (Some(r), Some(g), Some(b)) => [r, g, b, 1.0],
            _ => fallback,
        },
        8 => match (
            parse_byte(&raw[0..2]),
            parse_byte(&raw[2..4]),
            parse_byte(&raw[4..6]),
            parse_byte(&raw[6..8]),
        ) {
            (Some(r), Some(g), Some(b), Some(a)) => [r, g, b, a],
            _ => fallback,
        },
        _ => fallback,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptUiNodeKind {
    #[default]
    Box,
    Text,
    Image,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptUiStyleDoc {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottom: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_pct: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_pct: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width_pct: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height_pct: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_height: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_height: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_direction: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub justify_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align_items: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align_self: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_grow: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_shrink: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_wrap: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_cols: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_col_px: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_row_px: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gap: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_gap: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub col_gap: Option<f32>,
    /// `[top, right, bottom, left]` in reference logical pixels (1280x720 scaled).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub padding: Option<[f32; 4]>,
    /// `[top, right, bottom, left]` in reference logical pixels (1280x720 scaled).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin: Option<[f32; 4]>,
    #[serde(default)]
    pub overflow_clip: bool,
    /// When true, `left`/`top`/`width`/`height` are treated as raw viewport logical px
    /// (unscaled by `u`), useful for pointer-following drag ghosts and tooltips.
    #[serde(default)]
    pub raw_px: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_color_bottom: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_radius: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chamfer_px: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glow_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glow_intensity: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_pattern: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_fraction: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_align: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_tint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub z_index: Option<i32>,
}

impl ScriptUiStyleDoc {
    /// Returns true if this box requires the custom WGSL `ScriptUiSurfaceMaterial`
    /// (gradient, chamfered corners, rarity glow, subtle tactical grid, or radial cooldown).
    pub fn needs_surface_material(&self) -> bool {
        self.bg_color_bottom.is_some()
            || self.chamfer_px.unwrap_or(0.0) > 0.01
            || self.glow_intensity.unwrap_or(0.0) > 0.01
            || self.grid_pattern.unwrap_or(0.0) > 0.01
            || self.cooldown_fraction.unwrap_or(0.0) > 0.001
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptUiNodeDoc {
    pub id: String,
    #[serde(default)]
    pub kind: ScriptUiNodeKind,
    #[serde(default)]
    pub style: ScriptUiStyleDoc,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default)]
    pub pointer_events: bool,
    #[serde(default)]
    pub children: Vec<ScriptUiNodeDoc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptUiLayerDoc {
    pub layer_id: String,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default)]
    pub z_index: i32,
    #[serde(default)]
    pub capture_input: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<ScriptUiNodeDoc>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptUiPointerInput {
    /// `"move"` | `"down"` | `"up"` | `"leave"`
    pub kind: String,
    /// `0` = Left, `1` = Middle, `2` = Right
    #[serde(default)]
    pub button: u8,
    pub x: f32,
    pub y: f32,
    pub viewport_w: f32,
    pub viewport_h: f32,
    #[serde(default)]
    pub shift_key: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptUiEvent {
    /// `"hoverEnter"` | `"hoverLeave"` | `"pointerDown"` | `"pointerUp"` | `"click"` | `"rightClick"` | `"pointerMove"`
    pub kind: String,
    pub node_id: String,
    #[serde(default)]
    pub button: u8,
    pub x: f32,
    pub y: f32,
    pub viewport_w: f32,
    pub viewport_h: f32,
    #[serde(default)]
    pub shift_key: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_srgba_variants() {
        let c = parse_hex_color_srgba("#3BA7FF80", [0.0; 4]);
        assert!((c[0] - 59.0 / 255.0).abs() < 1e-4);
        assert!((c[1] - 167.0 / 255.0).abs() < 1e-4);
        assert!((c[2] - 1.0).abs() < 1e-4);
        assert!((c[3] - 128.0 / 255.0).abs() < 1e-4);

        let c2 = parse_hex_color_srgba("#f08", [0.0; 4]);
        assert!((c2[0] - 1.0).abs() < 1e-4);
        assert!((c2[1] - 0.0).abs() < 1e-4);
        assert!((c2[2] - 0x88 as f32 / 255.0).abs() < 1e-4);
        assert!((c2[3] - 1.0).abs() < 1e-4);
    }

    #[test]
    fn ui_layer_roundtrips_json() {
        let layer = ScriptUiLayerDoc {
            layer_id: "inventory".into(),
            visible: true,
            z_index: 100,
            capture_input: true,
            root: Some(ScriptUiNodeDoc {
                id: "inv_root".into(),
                kind: ScriptUiNodeKind::Box,
                style: ScriptUiStyleDoc {
                    grid_cols: Some(6),
                    chamfer_px: Some(8.0),
                    ..Default::default()
                },
                text: None,
                image: None,
                pointer_events: true,
                children: vec![],
            }),
        };
        let encoded = serde_json::to_string(&layer).expect("serialize");
        let decoded: ScriptUiLayerDoc = serde_json::from_str(&encoded).expect("deserialize");
        assert_eq!(layer, decoded);
    }
}
