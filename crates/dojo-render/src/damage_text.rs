//! GPU-instanced floating damage numbers renderer (`Core3d` post-tonemapping pass).
//!
//! Renders up to [`DAMAGE_RING_CAPACITY`] (32,768) simultaneous bold-italic, outlined,
//! custom-colored damage numbers in a single GPU draw call with zero per-frame ECS/mesh
//! churn and zero runtime GPU buffer/bind-group allocations:
//! - Fixed pre-allocated `VertexStepMode::Instance` ring buffer (48 bytes/number = 1.5 MiB).
//! - Incremental dirty-slice upload via `RenderQueue::write_buffer` (0 bytes when idle,
//!   at most 2 writes on ring wrap-around).
//! - 100% vertex-shader animation curve (`0 -> 1.5x -> 1.0x -> float upward + fade out`)
//!   driven by `sim_time - spawn_time`.
//! - Live customizable [`DamageTextStyle`] (size, weight, italic shear, outline width/color,
//!   letter spacing, rise height, and 2D R2 non-overlapping random scatter) updated via a
//!   persistent uniform buffer without recreating pipelines or bind groups.
//! - Embedded single-channel `R8Unorm` Euclidean-EDT bold-italic SDF atlas (`512x512`, 4x4 grid)
//!   with `fwidth` anti-aliasing and independent per-number fill & outline RGBA colors.

use bevy::{
    asset::RenderAssetUsages,
    core_pipeline::{schedule::Core3d, tonemapping::tonemapping, Core3dSystems},
    image::{
        CompressedImageFormats, ImageAddressMode, ImageFilterMode, ImageSampler,
        ImageSamplerDescriptor, ImageType,
    },
    mesh::VertexBufferLayout,
    prelude::*,
    render::{
        camera::ExtractedCamera,
        extract_resource::{ExtractResource, ExtractResourcePlugin},
        render_asset::RenderAssets,
        render_resource::{
            binding_types::{sampler, texture_2d, uniform_buffer_sized},
            BindGroup, BindGroupEntries, BindGroupLayoutDescriptor, BindGroupLayoutEntries,
            BlendState, Buffer, BufferDescriptor, BufferUsages, CachedRenderPipelineId,
            ColorTargetState, ColorWrites, FragmentState, MultisampleState, PipelineCache,
            PrimitiveState, PrimitiveTopology, RenderPassDescriptor, RenderPipelineDescriptor,
            SamplerBindingType, ShaderStages, SpecializedRenderPipeline, SpecializedRenderPipelines,
            TextureFormat, TextureSampleType, VertexAttribute, VertexFormat, VertexState,
            VertexStepMode,
        },
        renderer::{RenderContext, RenderDevice, RenderQueue, ViewQuery},
        sync_world::RenderEntity,
        texture::GpuImage,
        view::{ExtractedView, ViewTarget},
        Extract, ExtractSchedule, GpuResourceAppExt, Render, RenderApp, RenderStartup,
        RenderSystems,
    },
    shader::Shader,
};

/// Maximum simultaneous damage numbers stored in the fixed GPU instance ring buffer.
pub const DAMAGE_RING_CAPACITY: usize = 32_768;
/// Maximum packed glyphs per damage number (`0..=9` -> up to 60 vertices per instance).
pub const DAMAGE_MAX_GLYPHS: usize = 10;
/// Default floating number lifetime in seconds.
pub const DEFAULT_DAMAGE_DURATION_SECS: f32 = 0.95;
/// Default dark outline color (`0xRRGGBBAA` sRGB).
pub const DEFAULT_DAMAGE_OUTLINE_RGBA: u32 = 0x0A0A0FF2;
/// Default white fill color (`0xRRGGBBAA` sRGB).
pub const DEFAULT_DAMAGE_FILL_RGBA: u32 = 0xFFFFFFFF;
/// Default upward float distance in logical screen pixels.
pub const DEFAULT_DAMAGE_RISE_PX: f32 = 56.0;
/// Default 1.0x glyph cell size in logical pixels (~17 logical px cap-height at rest, ~25px at 1.5x peak).
pub const DEFAULT_DAMAGE_CELL_PX: f32 = 36.0;
/// Default 2D screen X scatter radius in logical pixels for simultaneous hits.
pub const DEFAULT_DAMAGE_SPREAD_X_PX: f32 = 48.0;
/// Default 2D screen Y scatter radius in logical pixels for simultaneous hits.
pub const DEFAULT_DAMAGE_SPREAD_Y_PX: f32 = 28.0;
/// SDF outline thickness in normalized SDF units (0.5 = glyph edge, spread = 18/128 cell px).
pub const DEFAULT_SDF_OUTLINE_WIDTH: f32 = 0.145;
/// Minimum SDF anti-aliasing half-width to avoid shimmering at extreme angles/sizes.
pub const DEFAULT_SDF_MIN_AA: f32 = 0.014;

/// Prefix positive values with `'+'` (e.g. healing numbers).
pub const DAMAGE_FLAG_SHOW_PLUS: u32 = 1 << 0;
/// Prefix positive values with `'-'` (negative values always show `'-'`).
pub const DAMAGE_FLAG_SHOW_MINUS: u32 = 1 << 1;
/// Append `'!'` suffix (e.g. critical hits).
pub const DAMAGE_FLAG_CRIT_BANG: u32 = 1 << 2;

// Animation phase constants — MUST stay 1:1 with `crates/dojo-render/src/shaders/damage_text.wesl`.
const POP_IN_END: f32 = 0.09;
const SETTLE_END: f32 = 0.21;
const PEAK_SCALE: f32 = 1.5;
const REST_SCALE: f32 = 1.0;

// 2D R2 plastic-constant low-discrepancy sequence constants (1/phi_2, 1/phi_2^2).
const R2_ALPHA_1: f64 = 0.7548776662466927;
const R2_ALPHA_2: f64 = 0.5698402909980532;

// Atlas glyph indices (4x4 grid in `crates/dojo-render/icons/damage-digits-sdf.png`):
//   0..=9: '0'..='9'
//   10: '-'   11: '+'   12: '!'   13: '.'   14: ','   15: 'K'
const GLYPH_MINUS: u8 = 10;
const GLYPH_PLUS: u8 = 11;
const GLYPH_BANG: u8 = 12;
const GLYPH_K: u8 = 15;

/// Marker component attached to cameras that should render floating damage numbers (e.g. PIE camera).
#[derive(Component, Clone, Copy, Debug, Default)]
pub struct DamageTextCamera;

/// Live-tunable global style settings for floating damage numbers.
///
/// Persists across PIE `clear()` cycles; GPU uniform parameters (`font_size_px`, `font_weight`,
/// `italic_shear`, `outline_width`, `letter_spacing`) take effect immediately on both live and
/// newly spawned numbers with zero GPU resource recreation.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DamageTextStyle {
    /// 1.0x glyph cell size in logical pixels (`12.0..=128.0`, default `36.0`).
    pub font_size_px: f32,
    /// SDF fill threshold bias (`-0.09..=0.09`, default `0.0`; positive = bolder, negative = thinner).
    pub font_weight: f32,
    /// Extra vertex horizontal italic shear (`-0.35..=0.45`, default `0.0`; atlas is already bold-italic).
    pub italic_shear: f32,
    /// SDF outline thickness (`0.0..=0.28`, default `0.145`).
    pub outline_width: f32,
    /// Fallback outline color (`0xRRGGBBAA` sRGB) used when `spawn.outline_rgba == 0`.
    pub default_outline_rgba: u32,
    /// Glyph advance multiplier (`0.60..=1.50`, default `1.0`).
    pub letter_spacing: f32,
    /// Upward float height in logical pixels (`10.0..=240.0`, default `56.0`).
    pub rise_px: f32,
    /// Random 2D screen X scatter radius in logical pixels (`0.0..=200.0`, default `48.0`).
    pub spread_x_px: f32,
    /// Random 2D screen Y scatter radius in logical pixels (`0.0..=160.0`, default `28.0`).
    pub spread_y_px: f32,
}

impl Default for DamageTextStyle {
    fn default() -> Self {
        Self {
            font_size_px: DEFAULT_DAMAGE_CELL_PX,
            font_weight: 0.0,
            italic_shear: 0.0,
            outline_width: DEFAULT_SDF_OUTLINE_WIDTH,
            default_outline_rgba: DEFAULT_DAMAGE_OUTLINE_RGBA,
            letter_spacing: 1.0,
            rise_px: DEFAULT_DAMAGE_RISE_PX,
            spread_x_px: DEFAULT_DAMAGE_SPREAD_X_PX,
            spread_y_px: DEFAULT_DAMAGE_SPREAD_Y_PX,
        }
    }
}

impl DamageTextStyle {
    /// Clamps every parameter into its safe runtime range and replaces NaN/Inf with defaults.
    pub fn sanitized(self) -> Self {
        let def = Self::default();
        let sanitize = |v: f32, fallback: f32, min: f32, max: f32| {
            if v.is_finite() {
                v.clamp(min, max)
            } else {
                fallback
            }
        };
        Self {
            font_size_px: sanitize(self.font_size_px, def.font_size_px, 12.0, 128.0),
            font_weight: sanitize(self.font_weight, def.font_weight, -0.09, 0.09),
            italic_shear: sanitize(self.italic_shear, def.italic_shear, -0.35, 0.45),
            outline_width: sanitize(self.outline_width, def.outline_width, 0.0, 0.28),
            default_outline_rgba: self.default_outline_rgba,
            letter_spacing: sanitize(self.letter_spacing, def.letter_spacing, 0.60, 1.50),
            rise_px: sanitize(self.rise_px, def.rise_px, 10.0, 240.0),
            spread_x_px: sanitize(self.spread_x_px, def.spread_x_px, 0.0, 200.0),
            spread_y_px: sanitize(self.spread_y_px, def.spread_y_px, 0.0, 160.0),
        }
    }
}

/// CPU-side spawn descriptor pushed into [`DamageTextRing`].
#[derive(Clone, Copy, Debug)]
pub struct DamageNumberSpawn {
    pub world_pos: Vec3,
    pub value: i32,
    pub fill_rgba: u32,
    pub outline_rgba: u32,
    pub scale: f32,
    pub duration: f32,
    pub flags: u32,
}

impl Default for DamageNumberSpawn {
    fn default() -> Self {
        Self {
            world_pos: Vec3::ZERO,
            value: 0,
            fill_rgba: DEFAULT_DAMAGE_FILL_RGBA,
            outline_rgba: DEFAULT_DAMAGE_OUTLINE_RGBA,
            scale: 1.0,
            duration: DEFAULT_DAMAGE_DURATION_SECS,
            flags: 0,
        }
    }
}

/// 48-byte GPU instance record uploaded directly into the `VertexStepMode::Instance` ring buffer.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct DamageNumberInstance {
    /// `xyz` = world anchor, `w` = `spawn_time` (seconds on active PIE sim clock).
    pub world_pos_spawn_time: [f32; 4],
    /// `x` = base_scale, `y` = duration_secs, `z` = rise_px, `w` = jitter_x_px.
    pub motion_params: [f32; 4],
    /// `x` = `fill_rgba` (0xRRGGBBAA sRGB),
    /// `y` = `outline_rgba` (0xRRGGBBAA sRGB),
    /// `z` = `packed_digits_lo` (glyphs 0..8, 4 bits each),
    /// `w` = bits 0..4 glyph 8 | bits 4..8 glyph 9 | bits 8..12 count | bits 12..16 flags
    ///     | bits 16..32 signed `i16` `jitter_y_px` in quarter-pixel units.
    pub visual_and_digits: [u32; 4],
}

const _: () = assert!(std::mem::size_of::<DamageNumberInstance>() == 48);

/// Evaluates the exact floating damage number animation curve shared with `damage_text.wesl`.
///
/// Returns `(scale, y_offset_px, alpha)`:
/// 1. `0.00s -> 0.09s`: scale `0.0 -> 1.5` (ease-out cubic), `y_offset_px = 0`, `alpha = 1.0`.
/// 2. `0.09s -> 0.21s`: scale `1.5 -> 1.0` (snappy ease-out cubic), `y_offset_px = 0`, `alpha = 1.0`.
/// 3. `0.21s -> duration`: scale `1.0`, upward float `0 -> rise_px` (ease-out quad),
///    fade out `alpha: 1.0 -> 0.0` (`1 - u^2`).
/// 4. Outside `[0, duration)` or `duration <= 0`: `(0.0, 0.0, 0.0)`.
pub fn evaluate_damage_curve(age: f32, duration: f32, rise_px: f32) -> (f32, f32, f32) {
    if duration <= 0.0 || age < 0.0 || age >= duration {
        return (0.0, 0.0, 0.0);
    }
    let t_pop = POP_IN_END.min(duration * 0.25);
    let t_settle = SETTLE_END.min(duration * 0.50);

    if age < t_pop {
        let u = (age / t_pop.max(1e-4)).clamp(0.0, 1.0);
        let inv = 1.0 - u;
        let ease = 1.0 - inv * inv * inv;
        return (PEAK_SCALE * ease, 0.0, 1.0);
    }
    if age < t_settle {
        let u = ((age - t_pop) / (t_settle - t_pop).max(1e-4)).clamp(0.0, 1.0);
        let inv = 1.0 - u;
        let ease = 1.0 - inv * inv * inv;
        let scale = PEAK_SCALE + (REST_SCALE - PEAK_SCALE) * ease;
        return (scale, 0.0, 1.0);
    }

    let u = ((age - t_settle) / (duration - t_settle).max(1e-4)).clamp(0.0, 1.0);
    let inv = 1.0 - u;
    let y_offset = rise_px * (1.0 - inv * inv);
    let alpha = 1.0 - u * u;
    (REST_SCALE, y_offset, alpha)
}

/// Packs signed `jitter_y_px` into a quarter-pixel `i16` bit pattern for bits `16..32` of
/// `visual_and_digits[3]`.
#[inline]
pub(crate) fn pack_jitter_y_q4(jitter_y_px: f32) -> u16 {
    let q4 = if jitter_y_px.is_finite() {
        (jitter_y_px * 4.0).round().clamp(-32767.0, 32767.0) as i16
    } else {
        0i16
    };
    q4 as u16
}

/// Unpacks signed `jitter_y_px` from bits `16..32` of `visual_and_digits[3]` using the exact
/// arithmetic right-shift sign extension executed in `damage_text.wesl`.
#[cfg(test)]
#[inline]
pub(crate) fn unpack_jitter_y_px(digits_hi: u32) -> f32 {
    let q4 = (digits_hi as i32) >> 16;
    q4 as f32 * 0.25
}

/// Packs `value`, `flags` (lower 4 bits), and `jitter_y_px` into `(digits_lo, digits_hi_with_meta)`
/// for up to [`DAMAGE_MAX_GLYPHS`] 4-bit glyph indices. Handles the full `i32::MIN..=i32::MAX`
/// range without allocating or panicking; if exact decimal formatting plus prefix/suffix would
/// exceed 10 glyphs, compacts by dividing by 1000 and appending `'K'`.
pub(crate) fn pack_damage_glyphs(value: i32, flags: u32, jitter_y_px: f32) -> (u32, u32) {
    let prefix = if value < 0 {
        Some(GLYPH_MINUS)
    } else if value > 0 && (flags & DAMAGE_FLAG_SHOW_MINUS) != 0 {
        Some(GLYPH_MINUS)
    } else if value > 0 && (flags & DAMAGE_FLAG_SHOW_PLUS) != 0 {
        Some(GLYPH_PLUS)
    } else {
        None
    };
    let show_bang = (flags & DAMAGE_FLAG_CRIT_BANG) != 0;

    let abs_val = value.unsigned_abs();
    let mut rev_digits = [0u8; 10];
    let mut digit_len = 0usize;
    let mut compact_k = false;

    let mut num = abs_val;
    loop {
        rev_digits[digit_len] = (num % 10) as u8;
        digit_len += 1;
        num /= 10;
        if num == 0 {
            break;
        }
    }

    let extra = usize::from(prefix.is_some()) + usize::from(show_bang);
    if digit_len + extra > DAMAGE_MAX_GLYPHS {
        compact_k = true;
        digit_len = 0;
        let mut k_num = abs_val / 1000;
        loop {
            rev_digits[digit_len] = (k_num % 10) as u8;
            digit_len += 1;
            k_num /= 10;
            if k_num == 0 {
                break;
            }
        }
    }

    let mut glyphs = [0u8; DAMAGE_MAX_GLYPHS];
    let mut count = 0usize;
    if let Some(p) = prefix {
        glyphs[count] = p;
        count += 1;
    }
    for i in (0..digit_len).rev() {
        if count < DAMAGE_MAX_GLYPHS {
            glyphs[count] = rev_digits[i];
            count += 1;
        }
    }
    if compact_k && count < DAMAGE_MAX_GLYPHS {
        glyphs[count] = GLYPH_K;
        count += 1;
    }
    if show_bang && count < DAMAGE_MAX_GLYPHS {
        glyphs[count] = GLYPH_BANG;
        count += 1;
    }

    let mut lo = 0u32;
    let mut hi = 0u32;
    for (slot, &g) in glyphs.iter().enumerate().take(count) {
        let nibble = u32::from(g & 0x0F);
        if slot < 8 {
            lo |= nibble << (slot * 4);
        } else {
            hi |= nibble << ((slot - 8) * 4);
        }
    }
    hi |= ((count as u32) & 0x0F) << 8;
    hi |= (flags & 0x0F) << 12;
    hi |= u32::from(pack_jitter_y_q4(jitter_y_px)) << 16;
    (lo, hi)
}

/// Deterministic 2D R2 plastic-constant low-discrepancy scatter + small hash jitter so
/// simultaneous damage numbers spawned at the exact same world position fan out cleanly in 2D
/// without overlapping.
fn compute_2d_scatter(seq: u64, spread_x_px: f32, spread_y_px: f32) -> (f32, f32) {
    let nf = (seq + 1) as f64;
    let r2_x = ((0.5 + nf * R2_ALPHA_1).fract() as f32) * 2.0 - 1.0;
    let r2_y = ((0.5 + nf * R2_ALPHA_2).fract() as f32) * 2.0 - 1.0;

    // Small hash perturbation (±0.07 normalized) adds organic feel while preserving R2 separation.
    let mut h = (seq as u32).wrapping_mul(0x9E37_79B9);
    h ^= h >> 16;
    h = h.wrapping_mul(0x7FEB_352D);
    h ^= h >> 15;
    let hx = ((h & 0xFF) as f32 / 255.0 * 2.0 - 1.0) * 0.07;
    let hy = (((h >> 8) & 0xFF) as f32 / 255.0 * 2.0 - 1.0) * 0.07;

    let nx = (r2_x + hx).clamp(-1.0, 1.0);
    let ny = (r2_y + hy).clamp(-1.0, 1.0);
    (nx * spread_x_px, ny * spread_y_px)
}

/// Contiguous slot slice `[start .. start + len]` within the GPU instance ring buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DirtyRingSlice {
    pub start: usize,
    pub len: usize,
}

/// Up to 2 contiguous slices covering all slots written since the previous render extraction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct DirtyRingRanges {
    pub first: Option<DirtyRingSlice>,
    pub second: Option<DirtyRingSlice>,
}

/// Main-world fixed-capacity ring buffer of active floating damage numbers.
///
/// Pre-allocates all [`DAMAGE_RING_CAPACITY`] slots once; pushing or clearing performs zero heap
/// allocations. Only newly written slots since the last render extract are uploaded to the GPU.
#[derive(Resource)]
pub struct DamageTextRing {
    instances: Vec<DamageNumberInstance>,
    write_cursor: usize,
    active_count: usize,
    epoch: u64,
    epoch_written: u64,
    total_spawned: u64,
    sim_time: f32,
    max_end_time: f32,
    style: DamageTextStyle,
}

impl Default for DamageTextRing {
    fn default() -> Self {
        Self::new()
    }
}

impl DamageTextRing {
    pub fn new() -> Self {
        Self {
            instances: vec![DamageNumberInstance::default(); DAMAGE_RING_CAPACITY],
            write_cursor: 0,
            active_count: 0,
            epoch: 1,
            epoch_written: 0,
            total_spawned: 0,
            sim_time: 0.0,
            max_end_time: 0.0,
            style: DamageTextStyle::default(),
        }
    }

    /// Returns the current global floating damage text style.
    pub fn style(&self) -> DamageTextStyle {
        self.style
    }

    /// Updates the global floating damage text style (clamping/sanitizing all fields).
    /// Persists across [`Self::clear`] calls and takes effect immediately on live numbers.
    pub fn set_style(&mut self, style: DamageTextStyle) {
        self.style = style.sanitized();
    }

    /// Updates the current simulation time (seconds, matching PIE `elapsed_time`).
    /// When time advances past every active number's expiry, automatically resets the active range
    /// to 0 so idle frames perform zero GPU draws and subsequent spawns start compactly at slot 0.
    pub fn set_sim_time(&mut self, sim_time: f32) {
        self.sim_time = sim_time;
        if self.active_count > 0 && sim_time > self.max_end_time {
            self.write_cursor = 0;
            self.active_count = 0;
            self.epoch = self.epoch.wrapping_add(1).max(1);
            self.epoch_written = 0;
            self.max_end_time = sim_time;
        }
    }

    pub fn sim_time(&self) -> f32 {
        self.sim_time
    }

    /// Appends a floating damage number at the current ring cursor (overwriting the oldest slot
    /// when capacity wraps). Zero heap allocation.
    pub fn push(&mut self, spawn: DamageNumberSpawn) {
        let fill_rgba = if spawn.fill_rgba == 0 {
            DEFAULT_DAMAGE_FILL_RGBA
        } else {
            spawn.fill_rgba
        };
        let outline_rgba = if spawn.outline_rgba == 0 {
            self.style.default_outline_rgba
        } else {
            spawn.outline_rgba
        };
        let scale = if spawn.scale.is_finite() && spawn.scale > 0.0 {
            spawn.scale
        } else {
            1.0
        };
        let duration = if spawn.duration.is_finite() && spawn.duration > 0.0 {
            spawn.duration
        } else {
            DEFAULT_DAMAGE_DURATION_SECS
        };

        let (jitter_x, jitter_y) = compute_2d_scatter(
            self.total_spawned,
            self.style.spread_x_px,
            self.style.spread_y_px,
        );
        let (digits_lo, digits_hi) = pack_damage_glyphs(spawn.value, spawn.flags, jitter_y);

        let slot = self.write_cursor;
        self.instances[slot] = DamageNumberInstance {
            world_pos_spawn_time: [
                spawn.world_pos.x,
                spawn.world_pos.y,
                spawn.world_pos.z,
                self.sim_time,
            ],
            motion_params: [scale, duration, self.style.rise_px, jitter_x],
            visual_and_digits: [fill_rgba, outline_rgba, digits_lo, digits_hi],
        };

        self.write_cursor = (slot + 1) % DAMAGE_RING_CAPACITY;
        self.active_count = (self.active_count + 1).min(DAMAGE_RING_CAPACITY);
        self.epoch_written += 1;
        self.total_spawned += 1;
        let end_time = self.sim_time + duration;
        if self.active_count == 1 || end_time > self.max_end_time {
            self.max_end_time = end_time;
        }
    }

    /// Clears all active damage numbers (e.g. on `EnterPlayMode` / `ExitPlayMode`) without
    /// deallocating or zeroing the backing buffer. Preserves [`Self::style`].
    pub fn clear(&mut self) {
        self.write_cursor = 0;
        self.active_count = 0;
        self.epoch = self.epoch.wrapping_add(1).max(1);
        self.epoch_written = 0;
        self.max_end_time = 0.0;
    }

    /// Number of active (unexpired-epoch) instance slots in the ring (`0..=DAMAGE_RING_CAPACITY`).
    pub fn active_count(&self) -> usize {
        self.active_count
    }

    /// Monotonic count of all damage numbers pushed into this ring.
    pub fn total_spawned(&self) -> u64 {
        self.total_spawned
    }

    pub(crate) fn dirty_ranges_since(
        &self,
        last_epoch: u64,
        last_written: u64,
    ) -> DirtyRingRanges {
        if self.active_count == 0 {
            return DirtyRingRanges::default();
        }
        let delta = if last_epoch == self.epoch {
            self.epoch_written.saturating_sub(last_written)
        } else {
            self.epoch_written
        };
        if delta == 0 {
            return DirtyRingRanges::default();
        }
        let count = (delta as usize).min(DAMAGE_RING_CAPACITY);
        let start = (self.write_cursor + DAMAGE_RING_CAPACITY - count) % DAMAGE_RING_CAPACITY;
        if start + count <= DAMAGE_RING_CAPACITY {
            DirtyRingRanges {
                first: Some(DirtyRingSlice { start, len: count }),
                second: None,
            }
        } else {
            let tail = DAMAGE_RING_CAPACITY - start;
            let head = count - tail;
            DirtyRingRanges {
                first: Some(DirtyRingSlice { start, len: tail }),
                second: Some(DirtyRingSlice { start: 0, len: head }),
            }
        }
    }
}

/// Embedded single-channel `R8Unorm` SDF glyph atlas handle.
#[derive(Resource, Clone, ExtractResource)]
#[extract_app(RenderApp)]
struct DamageTextAtlasHandle(Handle<Image>);

fn load_sdf_atlas_image() -> Image {
    let mut image = Image::from_buffer(
        include_bytes!("../icons/damage-digits-sdf.png"),
        ImageType::Extension("png"),
        CompressedImageFormats::NONE,
        false,
        ImageSampler::Descriptor(ImageSamplerDescriptor {
            label: Some("dojo_damage_text_sdf_sampler".to_string()),
            address_mode_u: ImageAddressMode::ClampToEdge,
            address_mode_v: ImageAddressMode::ClampToEdge,
            address_mode_w: ImageAddressMode::ClampToEdge,
            mag_filter: ImageFilterMode::Linear,
            min_filter: ImageFilterMode::Linear,
            mipmap_filter: ImageFilterMode::Nearest,
            ..default()
        }),
        // Retain CPU bytes so WebGPU / native device recovery can re-upload automatically.
        RenderAssetUsages::default(),
    )
    .expect("valid embedded damage-digits-sdf.png atlas");

    // Guarantee single-channel R8Unorm (filterable float in WebGPU core spec) even if a decoder
    // returns Rgba8Unorm.
    if image.texture_descriptor.format != TextureFormat::R8Unorm {
        if let Some(ref raw) = image.data {
            let bpp = image
                .texture_descriptor
                .format
                .block_copy_size(None)
                .unwrap_or(4) as usize;
            let pixel_count = (image.width() as usize) * (image.height() as usize);
            if bpp > 1 && raw.len() == pixel_count * bpp {
                let single: Vec<u8> = raw.chunks_exact(bpp).map(|px| px[0]).collect();
                image.data = Some(single);
                image.texture_descriptor.format = TextureFormat::R8Unorm;
            }
        }
    }
    image
}

/// Render-world plugin registering the damage-text SDF atlas, ring resource, extraction,
/// single-pipeline GPU preparation, and post-tonemapping `Core3d` render pass.
pub struct DamageTextPlugin;

impl Plugin for DamageTextPlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/damage_text.wesl",
            include_bytes!("shaders/damage_text.wesl"),
        );

        let atlas_handle = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(load_sdf_atlas_image());

        app.init_resource::<DamageTextRing>()
            .insert_resource(DamageTextAtlasHandle(atlas_handle))
            .add_plugins(ExtractResourcePlugin::<DamageTextAtlasHandle>::default());

        let Some(render_app) = app.get_sub_app_mut(RenderApp) else {
            return;
        };

        render_app
            .init_resource::<ExtractedDamageText>()
            .init_resource::<DamageTextGpuState>()
            .init_gpu_resource::<DamageTextPipeline>()
            .init_gpu_resource::<SpecializedRenderPipelines<DamageTextPipeline>>()
            .add_systems(RenderStartup, reset_damage_text_gpu)
            .add_systems(ExtractSchedule, extract_damage_text)
            .add_systems(
                Render,
                prepare_damage_text.in_set(RenderSystems::PrepareBindGroups),
            )
            .add_systems(
                Core3d,
                draw_damage_text
                    .in_set(Core3dSystems::PostProcess)
                    .after(tonemapping)
                    .after(bevy::anti_alias::fxaa::fxaa),
            );
    }
}

// ==================== Render-World State & Systems ====================

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, bytemuck::Pod, bytemuck::Zeroable)]
struct DamageTextUniform {
    clip_from_world: [[f32; 4]; 4],
    /// `xy` = logical viewport size (px), `z` = `sim_time`, `w` = `font_size_px`.
    viewport_time_size: [f32; 4],
    /// `x` = `outline_width`, `y` = `min_aa_sdf`, `z` = `font_weight`, `w` = `italic_shear`.
    sdf_params: [f32; 4],
    /// `x` = `letter_spacing`, `yzw` = reserved.
    style_extra: [f32; 4],
}

const _: () = assert!(std::mem::size_of::<DamageTextUniform>() == 112);

#[derive(Clone, Copy, Debug)]
struct StagedUploadSlice {
    ring_slot_offset: usize,
    staging_start: usize,
    len: usize,
}

#[derive(Resource, Default)]
struct ExtractedDamageText {
    sim_time: f32,
    active_count: usize,
    max_end_time: f32,
    style: DamageTextStyle,
    camera_render_entity: Option<Entity>,
    logical_viewport_size: Option<Vec2>,
    uploaded_epoch: u64,
    uploaded_written: u64,
    staging_instances: Vec<DamageNumberInstance>,
    pending_uploads: [Option<StagedUploadSlice>; 2],
}

#[derive(Resource, Default)]
struct DamageTextGpuState {
    instance_buffer: Option<Buffer>,
    uniform_buffer: Option<Buffer>,
    bind_group: Option<BindGroup>,
    bound_atlas_id: Option<AssetId<Image>>,
    prepared_camera: Option<Entity>,
    prepared_pipeline: Option<(TextureFormat, CachedRenderPipelineId)>,
}

#[derive(Resource)]
struct DamageTextPipeline {
    layout: BindGroupLayoutDescriptor,
    shader: Handle<Shader>,
}

impl FromWorld for DamageTextPipeline {
    fn from_world(world: &mut World) -> Self {
        let shader = world
            .resource::<AssetServer>()
            .load("embedded://dojo_render/shaders/damage_text.wesl");
        let layout = BindGroupLayoutDescriptor::new(
            "dojo_damage_text_bind_group_layout",
            &BindGroupLayoutEntries::sequential(
                ShaderStages::VERTEX_FRAGMENT,
                (
                    uniform_buffer_sized(
                        false,
                        std::num::NonZeroU64::new(std::mem::size_of::<DamageTextUniform>() as u64),
                    ),
                    texture_2d(TextureSampleType::Float { filterable: true }),
                    sampler(SamplerBindingType::Filtering),
                ),
            ),
        );
        Self { layout, shader }
    }
}

impl SpecializedRenderPipeline for DamageTextPipeline {
    type Key = TextureFormat;

    fn specialize(&self, key: Self::Key) -> RenderPipelineDescriptor {
        RenderPipelineDescriptor {
            label: Some("dojo_damage_text_pipeline".into()),
            layout: vec![self.layout.clone()],
            vertex: VertexState {
                shader: self.shader.clone(),
                shader_defs: vec![],
                constants: default(),
                entry_point: Some("vertex".into()),
                buffers: vec![VertexBufferLayout {
                    array_stride: std::mem::size_of::<DamageNumberInstance>() as u64,
                    step_mode: VertexStepMode::Instance,
                    attributes: vec![
                        VertexAttribute {
                            format: VertexFormat::Float32x4,
                            offset: 0,
                            shader_location: 0,
                        },
                        VertexAttribute {
                            format: VertexFormat::Float32x4,
                            offset: 16,
                            shader_location: 1,
                        },
                        VertexAttribute {
                            format: VertexFormat::Uint32x4,
                            offset: 32,
                            shader_location: 2,
                        },
                    ],
                }],
            },
            fragment: Some(FragmentState {
                shader: self.shader.clone(),
                shader_defs: vec![],
                constants: default(),
                entry_point: Some("fragment".into()),
                targets: vec![Some(ColorTargetState {
                    format: key,
                    blend: Some(BlendState::ALPHA_BLENDING),
                    write_mask: ColorWrites::COLOR,
                })],
            }),
            immediate_size: 0,
            primitive: PrimitiveState {
                topology: PrimitiveTopology::TriangleList,
                cull_mode: None,
                ..default()
            },
            depth_stencil: None,
            multisample: MultisampleState::default(),
            zero_initialize_workgroup_memory: false,
        }
    }
}

fn reset_damage_text_gpu(
    mut gpu: ResMut<DamageTextGpuState>,
    mut extracted: ResMut<ExtractedDamageText>,
) {
    *gpu = DamageTextGpuState::default();
    extracted.uploaded_epoch = 0;
    extracted.uploaded_written = 0;
}

fn extract_damage_text(
    ring: Extract<Res<DamageTextRing>>,
    cameras: Extract<Query<(RenderEntity, &Camera), With<DamageTextCamera>>>,
    mut extracted: ResMut<ExtractedDamageText>,
) {
    extracted.sim_time = ring.sim_time;
    extracted.active_count = ring.active_count;
    extracted.max_end_time = ring.max_end_time;
    extracted.style = ring.style;

    extracted.camera_render_entity = None;
    extracted.logical_viewport_size = None;
    for (render_entity, camera) in cameras.iter() {
        if camera.is_active {
            extracted.camera_render_entity = Some(render_entity);
            extracted.logical_viewport_size = camera.logical_viewport_size();
            break;
        }
    }

    extracted.staging_instances.clear();
    extracted.pending_uploads = [None, None];

    if ring.active_count == 0 {
        extracted.uploaded_epoch = ring.epoch;
        extracted.uploaded_written = ring.epoch_written;
        return;
    }

    let dirty = ring.dirty_ranges_since(extracted.uploaded_epoch, extracted.uploaded_written);
    let mut upload_idx = 0usize;
    for slice in [dirty.first, dirty.second].into_iter().flatten() {
        let staging_start = extracted.staging_instances.len();
        extracted
            .staging_instances
            .extend_from_slice(&ring.instances[slice.start..slice.start + slice.len]);
        extracted.pending_uploads[upload_idx] = Some(StagedUploadSlice {
            ring_slot_offset: slice.start,
            staging_start,
            len: slice.len,
        });
        upload_idx += 1;
    }
    extracted.uploaded_epoch = ring.epoch;
    extracted.uploaded_written = ring.epoch_written;
}

#[allow(clippy::too_many_arguments)]
fn prepare_damage_text(
    render_device: Res<RenderDevice>,
    render_queue: Res<RenderQueue>,
    pipeline_cache: Res<PipelineCache>,
    damage_pipeline: Res<DamageTextPipeline>,
    mut specialized_pipelines: ResMut<SpecializedRenderPipelines<DamageTextPipeline>>,
    atlas_handle: Res<DamageTextAtlasHandle>,
    gpu_images: Res<RenderAssets<GpuImage>>,
    extracted: Res<ExtractedDamageText>,
    views: Query<(Entity, &ExtractedCamera, &ExtractedView)>,
    mut gpu: ResMut<DamageTextGpuState>,
) {
    gpu.prepared_camera = None;

    // Lazy one-time allocation of fixed GPU ring + uniform buffers (never reallocated during play).
    if gpu.instance_buffer.is_none() {
        gpu.instance_buffer = Some(render_device.create_buffer(&BufferDescriptor {
            label: Some("dojo_damage_text_instance_ring"),
            size: (DAMAGE_RING_CAPACITY * std::mem::size_of::<DamageNumberInstance>()) as u64,
            usage: BufferUsages::VERTEX | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }));
    }
    if gpu.uniform_buffer.is_none() {
        gpu.uniform_buffer = Some(render_device.create_buffer(&BufferDescriptor {
            label: Some("dojo_damage_text_uniform"),
            size: std::mem::size_of::<DamageTextUniform>() as u64,
            usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }));
    }

    // Upload only newly written ring slices (0 bytes when idle, <= 2 writes on wrap-around).
    if let Some(ref inst_buf) = gpu.instance_buffer {
        let stride = std::mem::size_of::<DamageNumberInstance>();
        for upload in extracted.pending_uploads.iter().flatten() {
            let slice = &extracted.staging_instances
                [upload.staging_start..upload.staging_start + upload.len];
            let byte_offset = (upload.ring_slot_offset * stride) as u64;
            render_queue.write_buffer(inst_buf, byte_offset, bytemuck::cast_slice(slice));
        }
    }

    // Build persistent BindGroup once when the SDF atlas GpuImage is ready (zero per-frame churn).
    let atlas_id = atlas_handle.0.id();
    if gpu.bind_group.is_none() || gpu.bound_atlas_id != Some(atlas_id) {
        if let (Some(atlas_gpu), Some(uniform_buf)) =
            (gpu_images.get(atlas_id), gpu.uniform_buffer.as_ref())
        {
            let layout = pipeline_cache.get_bind_group_layout(&damage_pipeline.layout);
            gpu.bind_group = Some(render_device.create_bind_group(
                "dojo_damage_text_bind_group",
                &layout,
                &BindGroupEntries::sequential((
                    uniform_buf.as_entire_binding(),
                    &atlas_gpu.texture_view,
                    &atlas_gpu.sampler,
                )),
            ));
            gpu.bound_atlas_id = Some(atlas_id);
        }
    }

    let Some(target_cam) = extracted.camera_render_entity else {
        return;
    };
    let Ok((entity, _camera, view)) = views.get(target_cam) else {
        return;
    };

    // Specialize pipeline only when the active camera's ViewTarget format changes (HDR <-> SDR).
    if gpu
        .prepared_pipeline
        .is_none_or(|(fmt, _)| fmt != view.target_format)
    {
        let pipeline_id =
            specialized_pipelines.specialize(&pipeline_cache, &damage_pipeline, view.target_format);
        gpu.prepared_pipeline = Some((view.target_format, pipeline_id));
    }

    // Skip uniform upload on idle frames when there are no live damage numbers.
    if extracted.active_count == 0 || extracted.sim_time > extracted.max_end_time {
        return;
    }

    let clip_from_world = view.clip_from_world.unwrap_or_else(|| {
        view.clip_from_view * view.world_from_view.to_matrix().inverse()
    });
    let logical_vp = extracted
        .logical_viewport_size
        .unwrap_or_else(|| view.viewport.zw().as_vec2())
        .max(Vec2::ONE);

    let style = extracted.style;
    let uniform = DamageTextUniform {
        clip_from_world: clip_from_world.to_cols_array_2d(),
        viewport_time_size: [
            logical_vp.x,
            logical_vp.y,
            extracted.sim_time,
            style.font_size_px,
        ],
        sdf_params: [
            style.outline_width,
            DEFAULT_SDF_MIN_AA,
            style.font_weight,
            style.italic_shear,
        ],
        style_extra: [style.letter_spacing, 0.0, 0.0, 0.0],
    };
    if let Some(ref uniform_buf) = gpu.uniform_buffer {
        render_queue.write_buffer(uniform_buf, 0, bytemuck::bytes_of(&uniform));
        gpu.prepared_camera = Some(entity);
    }
}

fn draw_damage_text(
    world: &World,
    camera_view: ViewQuery<(&ExtractedCamera, &ViewTarget)>,
    mut context: RenderContext,
) {
    let view_entity = camera_view.entity();
    let (camera, target) = camera_view.into_inner();

    let extracted = world.resource::<ExtractedDamageText>();
    if extracted.active_count == 0 || extracted.sim_time > extracted.max_end_time {
        return;
    }

    let gpu = world.resource::<DamageTextGpuState>();
    if gpu.prepared_camera != Some(view_entity) {
        return;
    }
    let (Some(inst_buf), Some(bind_group), Some((fmt, pipeline_id))) = (
        gpu.instance_buffer.as_ref(),
        gpu.bind_group.as_ref(),
        gpu.prepared_pipeline,
    ) else {
        return;
    };
    if fmt != target.main_texture_format() {
        return;
    }
    let Some(pipeline) = world
        .resource::<PipelineCache>()
        .get_render_pipeline(pipeline_id)
    else {
        return;
    };

    let mut pass = context.begin_tracked_render_pass(RenderPassDescriptor {
        label: Some("dojo_damage_text"),
        color_attachments: &[Some(target.get_unsampled_color_attachment())],
        ..default()
    });
    if let Some(viewport) = &camera.viewport {
        pass.set_camera_viewport(viewport);
    }
    pass.set_render_pipeline(pipeline);
    pass.set_bind_group(0, bind_group, &[]);
    pass.set_vertex_buffer(0, inst_buf.slice(..));
    pass.draw(
        0..(6 * DAMAGE_MAX_GLYPHS as u32),
        0..extracted.active_count as u32,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_packed_glyphs(lo: u32, hi: u32) -> (Vec<u8>, u32, f32) {
        let count = ((hi >> 8) & 0x0F) as usize;
        let flags = (hi >> 12) & 0x0F;
        let jitter_y = unpack_jitter_y_px(hi);
        let mut out = Vec::with_capacity(count);
        for slot in 0..count {
            let g = if slot < 8 {
                (lo >> (slot * 4)) & 0x0F
            } else {
                (hi >> ((slot - 8) * 4)) & 0x0F
            };
            out.push(g as u8);
        }
        (out, flags, jitter_y)
    }

    fn glyphs_to_string(glyphs: &[u8]) -> String {
        const TABLE: [char; 16] = [
            '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '-', '+', '!', '.', ',', 'K',
        ];
        glyphs.iter().map(|&g| TABLE[g as usize]).collect()
    }

    #[test]
    fn damage_curve_hits_zero_peak_settle_float_and_fade() {
        let dur = DEFAULT_DAMAGE_DURATION_SECS;
        let rise = DEFAULT_DAMAGE_RISE_PX;

        assert_eq!(evaluate_damage_curve(-0.01, dur, rise), (0.0, 0.0, 0.0));
        assert_eq!(evaluate_damage_curve(dur, dur, rise), (0.0, 0.0, 0.0));
        assert_eq!(evaluate_damage_curve(dur + 0.5, dur, rise), (0.0, 0.0, 0.0));
        assert_eq!(evaluate_damage_curve(0.1, 0.0, rise), (0.0, 0.0, 0.0));

        let (s0, y0, a0) = evaluate_damage_curve(0.0, dur, rise);
        assert!(s0.abs() < 1e-6);
        assert_eq!(y0, 0.0);
        assert_eq!(a0, 1.0);

        let (s_mid_pop, y_mid_pop, a_mid_pop) = evaluate_damage_curve(0.045, dur, rise);
        assert!(s_mid_pop > 1.0 && s_mid_pop < 1.5, "got {s_mid_pop}");
        assert_eq!(y_mid_pop, 0.0);
        assert_eq!(a_mid_pop, 1.0);

        let (s_peak, y_peak, a_peak) = evaluate_damage_curve(0.09, dur, rise);
        assert!((s_peak - 1.5).abs() < 1e-5, "got {s_peak}");
        assert_eq!(y_peak, 0.0);
        assert_eq!(a_peak, 1.0);

        let (s_mid_settle, y_mid_settle, a_mid_settle) = evaluate_damage_curve(0.15, dur, rise);
        assert!(s_mid_settle > 1.0 && s_mid_settle < 1.5, "got {s_mid_settle}");
        assert_eq!(y_mid_settle, 0.0);
        assert_eq!(a_mid_settle, 1.0);

        let (s_settle, y_settle, a_settle) = evaluate_damage_curve(0.21, dur, rise);
        assert!((s_settle - 1.0).abs() < 1e-5, "got {s_settle}");
        assert!(y_settle.abs() < 1e-5, "got {y_settle}");
        assert!((a_settle - 1.0).abs() < 1e-5, "got {a_settle}");

        let (s_float, y_float, a_float) = evaluate_damage_curve(0.58, dur, rise);
        assert!((s_float - 1.0).abs() < 1e-5);
        assert!((y_float - rise * 0.75).abs() < 1e-3, "got {y_float}");
        assert!((a_float - 0.75).abs() < 1e-3, "got {a_float}");

        let (s_end, y_end, a_end) = evaluate_damage_curve(0.949, dur, rise);
        assert!((s_end - 1.0).abs() < 1e-5);
        assert!(y_end > rise * 0.99 && y_end <= rise);
        assert!(a_end > 0.0 && a_end < 0.01);
    }

    #[test]
    fn digit_packing_handles_zero_negative_flags_jitter_y_and_extreme_values() {
        let cases = [
            (0, 0, 0.0, "0"),
            (0, DAMAGE_FLAG_CRIT_BANG, -12.5, "0!"),
            (42, 0, 27.75, "42"),
            (12345, 0, -0.25, "12345"),
            (-250, 0, 0.25, "-250"),
            (320, DAMAGE_FLAG_SHOW_PLUS, -159.75, "+320"),
            (320, DAMAGE_FLAG_SHOW_MINUS, 159.75, "-320"),
            (9999, DAMAGE_FLAG_CRIT_BANG, -42.0, "9999!"),
            (
                8888,
                DAMAGE_FLAG_SHOW_PLUS | DAMAGE_FLAG_CRIT_BANG,
                18.5,
                "+8888!",
            ),
            (-99_999_999, DAMAGE_FLAG_CRIT_BANG, -28.25, "-99999999!"),
            (2_147_483_647, 0, 31.25, "2147483647"),
            (i32::MIN, DAMAGE_FLAG_CRIT_BANG, -100.5, "-2147483K!"),
            (
                i32::MAX,
                DAMAGE_FLAG_SHOW_PLUS | DAMAGE_FLAG_CRIT_BANG,
                100.5,
                "+2147483K!",
            ),
        ];

        for (value, flags, jitter_y, expected) in cases {
            let (lo, hi) = pack_damage_glyphs(value, flags, jitter_y);
            let (glyphs, decoded_flags, decoded_jitter_y) = decode_packed_glyphs(lo, hi);
            assert!(glyphs.len() <= DAMAGE_MAX_GLYPHS);
            assert_eq!(
                glyphs_to_string(&glyphs),
                expected,
                "value={value} flags={flags}"
            );
            assert_eq!(decoded_flags, flags);
            assert!(
                (decoded_jitter_y - jitter_y).abs() < 1e-5,
                "jitter_y expected {jitter_y}, got {decoded_jitter_y}"
            );
        }
    }

    #[test]
    fn damage_text_style_sanitizes_clamps_and_persists_across_clear() {
        let mut ring = DamageTextRing::new();
        let def = ring.style();
        assert_eq!(def.font_size_px, 36.0);
        assert_eq!(def.rise_px, 56.0);
        assert_eq!(def.spread_x_px, 48.0);
        assert_eq!(def.spread_y_px, 28.0);
        assert_eq!(def.default_outline_rgba, DEFAULT_DAMAGE_OUTLINE_RGBA);

        // Extreme and NaN inputs are clamped / replaced with defaults
        ring.set_style(DamageTextStyle {
            font_size_px: 999.0,
            font_weight: -0.5,
            italic_shear: f32::NAN,
            outline_width: 1.2,
            default_outline_rgba: 0x221100EE,
            letter_spacing: 0.1,
            rise_px: 500.0,
            spread_x_px: -10.0,
            spread_y_px: f32::INFINITY,
        });
        let s = ring.style();
        assert_eq!(s.font_size_px, 128.0);
        assert_eq!(s.font_weight, -0.09);
        assert_eq!(s.italic_shear, 0.0);
        assert_eq!(s.outline_width, 0.28);
        assert_eq!(s.default_outline_rgba, 0x221100EE);
        assert_eq!(s.letter_spacing, 0.60);
        assert_eq!(s.rise_px, 240.0);
        assert_eq!(s.spread_x_px, 0.0);
        assert_eq!(s.spread_y_px, DEFAULT_DAMAGE_SPREAD_Y_PX);

        // Push with outline_rgba == 0 uses custom default_outline_rgba and custom rise_px
        ring.push(DamageNumberSpawn {
            value: 777,
            outline_rgba: 0,
            ..default()
        });
        assert_eq!(ring.instances[0].visual_and_digits[1], 0x221100EE);
        assert_eq!(ring.instances[0].motion_params[2], 240.0);

        // Style persists across clear() and expiry auto-reclaim
        ring.clear();
        assert_eq!(ring.active_count(), 0);
        assert_eq!(ring.style(), s);

        ring.push(DamageNumberSpawn {
            value: 50,
            ..default()
        });
        ring.set_sim_time(DEFAULT_DAMAGE_DURATION_SECS + 0.5);
        assert_eq!(ring.active_count(), 0);
        assert_eq!(ring.style(), s);
    }

    #[test]
    fn simultaneous_spawns_at_same_position_fan_out_in_2d_without_overlapping() {
        let mut ring = DamageTextRing::new();
        let burst = 12usize;
        for i in 0..burst {
            ring.push(DamageNumberSpawn {
                world_pos: Vec3::new(0.0, 2.0, 0.0),
                value: 100 + i as i32,
                ..default()
            });
        }

        let mut offsets = Vec::with_capacity(burst);
        for i in 0..burst {
            let inst = ring.instances[i];
            let jx = inst.motion_params[3];
            let jy = unpack_jitter_y_px(inst.visual_and_digits[3]);
            assert!(jx.abs() <= DEFAULT_DAMAGE_SPREAD_X_PX + 0.01);
            assert!(jy.abs() <= DEFAULT_DAMAGE_SPREAD_Y_PX + 0.26);
            offsets.push(Vec2::new(jx, jy));
        }

        // Verify both axes have genuine 2D spread (both negative & positive offsets)
        assert!(offsets.iter().any(|p| p.x < -15.0) && offsets.iter().any(|p| p.x > 15.0));
        assert!(offsets.iter().any(|p| p.y < -8.0) && offsets.iter().any(|p| p.y > 8.0));

        // Verify consecutive spawns are well separated in 2D (no stacking on same pixel)
        let mut min_consec_dist = f32::INFINITY;
        for w in offsets.windows(2) {
            min_consec_dist = min_consec_dist.min(w[0].distance(w[1]));
        }
        assert!(
            min_consec_dist > 18.0,
            "consecutive simultaneous hits too close: min_consec_dist={min_consec_dist:.2}px"
        );

        // Verify pairwise minimum distance across all 12 simultaneous hits stays well separated
        let mut min_pair_dist = f32::INFINITY;
        for i in 0..burst {
            for j in (i + 1)..burst {
                min_pair_dist = min_pair_dist.min(offsets[i].distance(offsets[j]));
            }
        }
        assert!(
            min_pair_dist > 10.0,
            "simultaneous hits overlapped too closely: min_pair_dist={min_pair_dist:.2}px"
        );
    }

    #[test]
    fn ring_wrap_around_dirty_ranges_and_clear_are_exact() {
        let mut ring = DamageTextRing::new();
        assert_eq!(ring.active_count(), 0);
        assert_eq!(ring.total_spawned(), 0);

        let mut last_epoch = ring.epoch;
        let mut last_written = ring.epoch_written;
        assert_eq!(
            ring.dirty_ranges_since(last_epoch, last_written),
            DirtyRingRanges::default()
        );

        for i in 0..5 {
            ring.push(DamageNumberSpawn {
                world_pos: Vec3::new(i as f32, 1.0, 0.0),
                value: 100 + i,
                ..default()
            });
        }
        assert_eq!(ring.active_count(), 5);
        assert_eq!(ring.total_spawned(), 5);
        assert_eq!(
            ring.dirty_ranges_since(last_epoch, last_written),
            DirtyRingRanges {
                first: Some(DirtyRingSlice { start: 0, len: 5 }),
                second: None,
            }
        );
        last_epoch = ring.epoch;
        last_written = ring.epoch_written;
        assert_eq!(
            ring.dirty_ranges_since(last_epoch, last_written),
            DirtyRingRanges::default()
        );

        let to_near_end = DAMAGE_RING_CAPACITY - 8;
        for _ in 0..to_near_end {
            ring.push(DamageNumberSpawn {
                value: 7,
                ..default()
            });
        }
        last_epoch = ring.epoch;
        last_written = ring.epoch_written;
        assert_eq!(ring.write_cursor, DAMAGE_RING_CAPACITY - 3);

        for i in 0..10 {
            ring.push(DamageNumberSpawn {
                value: 500 + i,
                ..default()
            });
        }
        assert_eq!(ring.active_count(), DAMAGE_RING_CAPACITY);
        assert_eq!(ring.write_cursor, 7);
        assert_eq!(
            ring.dirty_ranges_since(last_epoch, last_written),
            DirtyRingRanges {
                first: Some(DirtyRingSlice {
                    start: DAMAGE_RING_CAPACITY - 3,
                    len: 3,
                }),
                second: Some(DirtyRingSlice { start: 0, len: 7 }),
            }
        );

        let spawned_before_clear = ring.total_spawned();
        ring.clear();
        assert_eq!(ring.active_count(), 0);
        assert_eq!(ring.total_spawned(), spawned_before_clear);
        assert_eq!(
            ring.dirty_ranges_since(last_epoch, last_written),
            DirtyRingRanges::default()
        );

        ring.push(DamageNumberSpawn {
            value: 999,
            ..default()
        });
        assert_eq!(ring.active_count(), 1);
        assert_eq!(
            ring.dirty_ranges_since(last_epoch, last_written),
            DirtyRingRanges {
                first: Some(DirtyRingSlice { start: 0, len: 1 }),
                second: None,
            }
        );

        ring.set_sim_time(DEFAULT_DAMAGE_DURATION_SECS + 0.1);
        assert_eq!(ring.active_count(), 0);

        ring.clear();
        let epoch_before = ring.epoch;
        let written_before = ring.epoch_written;
        for i in 0..(DAMAGE_RING_CAPACITY + 5) {
            ring.push(DamageNumberSpawn {
                value: i as i32,
                ..default()
            });
        }
        assert_eq!(ring.active_count(), DAMAGE_RING_CAPACITY);
        assert_eq!(ring.write_cursor, 5);
        assert_eq!(
            ring.dirty_ranges_since(epoch_before, written_before),
            DirtyRingRanges {
                first: Some(DirtyRingSlice {
                    start: 5,
                    len: DAMAGE_RING_CAPACITY - 5,
                }),
                second: Some(DirtyRingSlice { start: 0, len: 5 }),
            }
        );
    }

    #[test]
    fn embedded_sdf_atlas_loads_as_512x512_r8unorm_with_clean_cell_borders() {
        let image = load_sdf_atlas_image();
        assert_eq!((image.width(), image.height()), (512, 512));
        assert_eq!(image.texture_descriptor.format, TextureFormat::R8Unorm);
        let data = image.data.as_ref().expect("atlas pixel data");
        assert_eq!(data.len(), 512 * 512);
        for idx in 0..16 {
            let row = idx / 4;
            let col = idx % 4;
            let x0 = col * 128;
            let y0 = row * 128;
            let mut max_interior = 0u8;
            for y in 0..128 {
                for x in 0..128 {
                    let v = data[(y0 + y) * 512 + (x0 + x)];
                    if x == 0 || x == 127 || y == 0 || y == 127 {
                        assert_eq!(v, 0, "glyph {idx} bled into border at ({x},{y})");
                    }
                    max_interior = max_interior.max(v);
                }
            }
            assert!(
                max_interior > 160,
                "glyph {idx} interior SDF too weak: {max_interior}"
            );
        }
    }

    #[test]
    fn embedded_damage_text_wesl_compiles_cleanly_with_vertex_and_fragment() {
        use bevy::shader::{ShaderCache, ShaderCacheSource, ValidateShader};

        fn capture_wgsl(
            _device: &(),
            source: ShaderCacheSource,
            _validate: &ValidateShader,
        ) -> Result<String, bevy::shader::ShaderCacheError> {
            match source {
                ShaderCacheSource::Wgsl(wgsl) => Ok(wgsl),
                other => panic!("expected compiled WGSL output, got {other:?}"),
            }
        }

        let mut cache = ShaderCache::new((), capture_wgsl);
        let id = AssetId::<Shader>::default();
        let shader = Shader::from_wesl(
            include_str!("shaders/damage_text.wesl"),
            "embedded://dojo_render/shaders/damage_text.wesl",
        );
        cache.set_shader(id, shader);
        let wgsl = cache
            .get(0, id, &[])
            .expect("damage_text.wesl must compile cleanly via Bevy WESL ShaderCache");
        assert!(wgsl.contains("fn vertex("), "compiled WGSL missing vertex entry");
        assert!(
            wgsl.contains("fn fragment("),
            "compiled WGSL missing fragment entry"
        );
        assert!(
            wgsl.contains("textureSample(atlas_tex, atlas_sampler"),
            "iPad Safari WebGPU rule: must pass module-level texture/sampler directly to textureSample"
        );
    }
}
