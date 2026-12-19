//! Pure Bevy 0.20 UI + custom WGSL `UiMaterial` Mobile-Friendly Player Combat HUD.
//!
//! Renders the full combat HUD natively inside the Bevy render pipeline (both Browser WebGPU WASM
//! and Native `dojo-player` share the exact same visuals and multi-touch interaction):
//! - Top-left chamfered health, energy shield & Qi panel (delayed damage trail, 3 health tiers,
//!   hurt shake, 4-segment ticks, glowing live edge, low-HP pulse).
//! - Bottom-left virtual movement joystick (multi-touch thumb pad + live WASD/virtual axis feedback).
//! - Bottom-right ARPG combat cluster (large Basic Attack button, Dash/Defend utility buttons, and
//!   arc-arranged octagonal skill slots with 256px art, conic cooldown sweep, stack badge & keycap).
//! - Fullscreen directional damage source indicator (center-ring outward-convex crimson crescent +
//!   precision chevron tip + subtle directional edge flash + omnidirectional fallback).
//! - Continuous viewport-proportional scaling with strict compare-before-write dirty guards
//!   (zero `Assets::get_mut()` when idle).

use bevy::{
    asset::RenderAssetUsages,
    camera::CameraUpdateSystems,
    ecs::system::{lifetimeless::SRes, SystemParamItem},
    image::{CompressedImageFormats, ImageSampler, ImageType},
    input::{
        keyboard::KeyboardInput,
        mouse::MouseButtonInput,
        touch::Touches,
        ButtonState,
    },
    prelude::*,
    render::{
        render_asset::RenderAssets,
        render_resource::{
            binding_types::{sampler, texture_2d, uniform_buffer},
            encase, AsBindGroup, AsBindGroupError, BindGroupBuilder, BindGroupLayout,
            BindGroupLayoutEntries, BindGroupLayoutEntry, Buffer, BufferInitDescriptor,
            BufferUsages, SamplerBindingType, ShaderStages, ShaderType, TextureSampleType,
            TextureViewDimension, UnpreparedBindingResource,
        },
        renderer::{RenderDevice, RenderQueue},
        texture::GpuImage,
        Extract, ExtractSchedule, Render, RenderApp, RenderSystems,
    },
    shader::ShaderRef,
    text::{Font, FontSize, FontSource},
    ui::{UiTargetCamera, UiTransform, Val2},
    ui_render::prelude::{MaterialNode, UiMaterial, UiMaterialPlugin},
    window::PrimaryWindow,
};
use dojo_schema::{
    parse_hex_color_srgb, PieHudPointerInput, PiePlayerHudDamageIndicatorDoc,
    PiePlayerHudSkillDoc, PiePlayerHudStateDoc, RuntimeEvent,
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock},
};

const MAX_DAMAGE_INDICATORS: usize = 5;

const FONT_MEDIUM_BYTES: &[u8] = include_bytes!("../assets/hud/hud_medium.ttf");
const FONT_BOLD_BYTES: &[u8] = include_bytes!("../assets/hud/hud_bold.ttf");
const ICON_DRAGON_KICK_BYTES: &[u8] = include_bytes!("../assets/hud/dragon_kick.png");
const ICON_QI_BURST_BYTES: &[u8] = include_bytes!("../assets/hud/qi_burst.png");
const ICON_JUMP_SLAM_BYTES: &[u8] = include_bytes!("../assets/hud/jump_slam.png");
const ICON_BLACK_HOLE_BYTES: &[u8] = include_bytes!("../assets/hud/black_hole.png");

const SHADER_HEALTH_BAR_PATH: &str = "embedded://dojo_runtime/shaders/hud_health_bar.wesl";
const SHADER_SKILL_SLOT_PATH: &str = "embedded://dojo_runtime/shaders/hud_skill_slot.wesl";
const SHADER_DAMAGE_IND_PATH: &str = "embedded://dojo_runtime/shaders/hud_damage_indicator.wesl";

const SHADER_HEALTH_BAR_BYTES: &[u8] = include_bytes!("shaders/hud_health_bar.wesl");
const SHADER_SKILL_SLOT_BYTES: &[u8] = include_bytes!("shaders/hud_skill_slot.wesl");
const SHADER_DAMAGE_IND_BYTES: &[u8] = include_bytes!("shaders/hud_damage_indicator.wesl");

// ---------------------------------------------------------------------------
// Custom WGSL UiMaterials (std140-aligned vec4 uniforms)
// ---------------------------------------------------------------------------

#[derive(ShaderType, Debug, Clone, Copy, PartialEq)]
pub struct HudBarUniform {
    pub fill_start: Vec4,
    pub fill_end: Vec4,
    pub trail_start: Vec4,
    pub trail_end: Vec4,
    pub track_color: Vec4,
    /// x: ratio (0..1), y: trail_ratio (0..1), z: slant_px, w: pulse_boost
    pub params0: Vec4,
    /// x: corner_radius_px, y: show_ticks (0/1), z: show_tip (0/1), w: sheen_strength
    pub params1: Vec4,
}

#[derive(Debug)]
struct HudLiveUniformInner<T: Copy> {
    buffer: Option<Buffer>,
    latest: Option<T>,
}

impl<T: Copy> Default for HudLiveUniformInner<T> {
    fn default() -> Self {
        Self {
            buffer: None,
            latest: None,
        }
    }
}

/// Shared handle linking a HUD `UiMaterial` in the Main World to its GPU uniform
/// `Buffer` in the Render World so animated bars, cooldown sweeps, and damage
/// indicators update in place via `RenderQueue::write_buffer` without triggering
/// `Assets::get_mut()` or WebGPU bind-group/buffer recreation.
#[derive(Debug)]
pub struct HudLiveUniformSlot<T: Copy + Send + Sync + 'static>(Arc<RwLock<HudLiveUniformInner<T>>>);

impl<T: Copy + Send + Sync + 'static> Clone for HudLiveUniformSlot<T> {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

impl<T: Copy + Send + Sync + 'static> Default for HudLiveUniformSlot<T> {
    fn default() -> Self {
        Self(Arc::new(RwLock::new(HudLiveUniformInner::default())))
    }
}

impl<T: Copy + Send + Sync + 'static> HudLiveUniformSlot<T> {
    pub fn new() -> Self {
        Self::default()
    }

    fn stage(&self, uniform: T) {
        if let Ok(mut inner) = self.0.write() {
            inner.latest = Some(uniform);
        }
    }

    fn latest(&self) -> Option<T> {
        self.0.read().ok().and_then(|inner| inner.latest)
    }

    fn bind_buffer(&self, buffer: Buffer) {
        if let Ok(mut inner) = self.0.write() {
            inner.buffer = Some(buffer);
        }
    }

    fn buffer(&self) -> Option<Buffer> {
        self.0.read().ok().and_then(|inner| inner.buffer.clone())
    }
}

/// Per-frame queue of in-place HUD `UiMaterial` uniform writes collected in the Main World
/// and flushed via `RenderQueue::write_buffer` in `RenderSystems::PrepareResources`.
#[derive(Resource, Default)]
pub struct HudPendingUniformWrites {
    bars: Vec<(HudLiveUniformSlot<HudBarUniform>, HudBarUniform)>,
    slots: Vec<(HudLiveUniformSlot<HudSkillSlotUniform>, HudSkillSlotUniform)>,
    damage: Vec<(
        HudLiveUniformSlot<HudDamageIndicatorUniform>,
        HudDamageIndicatorUniform,
    )>,
}

impl HudPendingUniformWrites {
    fn push_bar(&mut self, slot: &HudLiveUniformSlot<HudBarUniform>, uniform: HudBarUniform) {
        slot.stage(uniform);
        self.bars.push((slot.clone(), uniform));
    }

    fn push_slot(
        &mut self,
        slot: &HudLiveUniformSlot<HudSkillSlotUniform>,
        uniform: HudSkillSlotUniform,
    ) {
        slot.stage(uniform);
        self.slots.push((slot.clone(), uniform));
    }

    fn push_damage(
        &mut self,
        slot: &HudLiveUniformSlot<HudDamageIndicatorUniform>,
        uniform: HudDamageIndicatorUniform,
    ) {
        slot.stage(uniform);
        self.damage.push((slot.clone(), uniform));
    }

    fn clear(&mut self) {
        self.bars.clear();
        self.slots.clear();
        self.damage.clear();
    }
}

#[derive(Resource, Default)]
struct ExtractedHudUniformWrites {
    bars: Vec<(HudLiveUniformSlot<HudBarUniform>, HudBarUniform)>,
    slots: Vec<(HudLiveUniformSlot<HudSkillSlotUniform>, HudSkillSlotUniform)>,
    damage: Vec<(
        HudLiveUniformSlot<HudDamageIndicatorUniform>,
        HudDamageIndicatorUniform,
    )>,
}

fn clear_hud_pending_uniform_writes(mut pending: ResMut<HudPendingUniformWrites>) {
    pending.clear();
}

fn extract_hud_live_uniforms(
    pending: Extract<Option<Res<HudPendingUniformWrites>>>,
    mut extracted: ResMut<ExtractedHudUniformWrites>,
) {
    extracted.bars.clear();
    extracted.slots.clear();
    extracted.damage.clear();
    if let Some(pending) = pending.as_ref() {
        extracted.bars.extend(pending.bars.iter().cloned());
        extracted.slots.extend(pending.slots.iter().cloned());
        extracted.damage.extend(pending.damage.iter().cloned());
    }
}

fn flush_hud_uniform_slice<T>(
    updates: &[(HudLiveUniformSlot<T>, T)],
    queue: &RenderQueue,
    scratch: &mut Vec<u8>,
) where
    T: Copy + Send + Sync + ShaderType + encase::internal::WriteInto + 'static,
{
    for (slot, uniform) in updates {
        let Some(buffer) = slot.buffer() else {
            continue;
        };
        scratch.clear();
        let mut writer = encase::UniformBuffer::new(std::mem::take(scratch));
        if writer.write(uniform).is_ok() {
            let bytes = writer.into_inner();
            queue.write_buffer(&buffer, 0, &bytes);
            *scratch = bytes;
        }
    }
}

fn flush_hud_live_uniforms(
    extracted: Res<ExtractedHudUniformWrites>,
    queue: Res<RenderQueue>,
    mut scratch: Local<Vec<u8>>,
) {
    flush_hud_uniform_slice(&extracted.bars, &queue, &mut scratch);
    flush_hud_uniform_slice(&extracted.slots, &queue, &mut scratch);
    flush_hud_uniform_slice(&extracted.damage, &queue, &mut scratch);
}

#[derive(Asset, TypePath, Debug, Clone)]
pub struct HudBarMaterial {
    pub params: HudBarUniform,
    pub live_uniform: Option<HudLiveUniformSlot<HudBarUniform>>,
}

impl AsBindGroup for HudBarMaterial {
    type Data = ();
    type Param = ();

    fn label() -> &'static str {
        "HudBarMaterial"
    }

    fn bind_group_data(&self) -> Self::Data {}

    fn build_bind_group(
        &self,
        _layout: &BindGroupLayout,
        render_device: &RenderDevice,
        _param: &mut SystemParamItem<'_, '_, Self::Param>,
        _force_no_bindless: bool,
        builder: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        let initial = self
            .live_uniform
            .as_ref()
            .and_then(HudLiveUniformSlot::latest)
            .unwrap_or(self.params);
        let mut uniform = encase::UniformBuffer::new(Vec::new());
        uniform.write(&initial).unwrap();
        let buffer = render_device.create_buffer_with_data(&BufferInitDescriptor {
            label: Some("hud_bar_uniform"),
            usage: BufferUsages::COPY_DST | BufferUsages::UNIFORM,
            contents: uniform.as_ref(),
        });
        if let Some(slot) = &self.live_uniform {
            slot.bind_buffer(buffer.clone());
        }
        builder
            .binding_resources
            .push((0, UnpreparedBindingResource::Buffer(buffer)));
        Ok(())
    }

    fn bind_group_layout_entries(
        _render_device: &RenderDevice,
        _force_no_bindless: bool,
    ) -> Vec<BindGroupLayoutEntry> {
        BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (uniform_buffer::<HudBarUniform>(false),),
        )
        .to_vec()
    }
}

impl UiMaterial for HudBarMaterial {
    fn fragment_shader() -> ShaderRef {
        SHADER_HEALTH_BAR_PATH.into()
    }
}

#[derive(ShaderType, Debug, Clone, Copy, PartialEq)]
pub struct HudSkillSlotUniform {
    pub accent: Vec4,
    pub frame_top: Vec4,
    pub frame_bot: Vec4,
    /// x: cd_fraction (0..1), y: ready_flash (0..1), z: active (0/1), w: low_resource (0/1)
    pub params0: Vec4,
    /// x: chamfer_px, y: border_px, z: icon_inset_px, w: in_cooldown (0/1)
    pub params1: Vec4,
}

#[derive(Asset, TypePath, Debug, Clone)]
pub struct HudSkillSlotMaterial {
    pub params: HudSkillSlotUniform,
    pub icon: Handle<Image>,
    pub live_uniform: Option<HudLiveUniformSlot<HudSkillSlotUniform>>,
}

impl AsBindGroup for HudSkillSlotMaterial {
    type Data = ();
    type Param = SRes<RenderAssets<GpuImage>>;

    fn label() -> &'static str {
        "HudSkillSlotMaterial"
    }

    fn bind_group_data(&self) -> Self::Data {}

    fn build_bind_group(
        &self,
        _layout: &BindGroupLayout,
        render_device: &RenderDevice,
        images: &mut SystemParamItem<'_, '_, Self::Param>,
        _force_no_bindless: bool,
        builder: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        let image = images
            .get(&self.icon)
            .ok_or(AsBindGroupError::RetryNextUpdate)?;
        let sample_type = image
            .texture_descriptor
            .format
            .sample_type(None, Some(render_device.features()));
        if sample_type != Some(TextureSampleType::Float { filterable: true }) {
            return Err(AsBindGroupError::InvalidSamplerType(
                2,
                format!("{sample_type:?}"),
                "Float { filterable: true }".into(),
            ));
        }

        let initial = self
            .live_uniform
            .as_ref()
            .and_then(HudLiveUniformSlot::latest)
            .unwrap_or(self.params);
        let mut uniform = encase::UniformBuffer::new(Vec::new());
        uniform.write(&initial).unwrap();
        let buffer = render_device.create_buffer_with_data(&BufferInitDescriptor {
            label: Some("hud_skill_slot_uniform"),
            usage: BufferUsages::COPY_DST | BufferUsages::UNIFORM,
            contents: uniform.as_ref(),
        });
        if let Some(slot) = &self.live_uniform {
            slot.bind_buffer(buffer.clone());
        }

        builder
            .binding_resources
            .push((0, UnpreparedBindingResource::Buffer(buffer)));
        builder.binding_resources.push((
            1,
            UnpreparedBindingResource::TextureView(
                TextureViewDimension::D2,
                image.texture_view.clone(),
            ),
        ));
        builder.binding_resources.push((
            2,
            UnpreparedBindingResource::Sampler(
                SamplerBindingType::Filtering,
                image.sampler.clone(),
            ),
        ));
        Ok(())
    }

    fn bind_group_layout_entries(
        _render_device: &RenderDevice,
        _force_no_bindless: bool,
    ) -> Vec<BindGroupLayoutEntry> {
        BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (
                uniform_buffer::<HudSkillSlotUniform>(false),
                texture_2d(TextureSampleType::Float { filterable: true }),
                sampler(SamplerBindingType::Filtering),
            ),
        )
        .to_vec()
    }
}

impl UiMaterial for HudSkillSlotMaterial {
    fn fragment_shader() -> ShaderRef {
        SHADER_SKILL_SLOT_PATH.into()
    }
}

#[derive(ShaderType, Debug, Clone, Copy, PartialEq)]
pub struct HudDamageIndicatorUniform {
    /// xy: viewport logical size, z: ring diameter px, w: active count (0..5)
    pub viewport_params: Vec4,
    /// x: angle_rad (CW from top), y: radial_shift_px, z: is_omni (0/1), w: reserved
    pub ind_geom: [Vec4; MAX_DAMAGE_INDICATORS],
    /// x: alpha, y: edge_alpha, z: hot_flash, w: intensity
    pub ind_vis: [Vec4; MAX_DAMAGE_INDICATORS],
}

impl Default for HudDamageIndicatorUniform {
    fn default() -> Self {
        Self {
            viewport_params: Vec4::new(1280.0, 720.0, 320.0, 0.0),
            ind_geom: [Vec4::ZERO; MAX_DAMAGE_INDICATORS],
            ind_vis: [Vec4::ZERO; MAX_DAMAGE_INDICATORS],
        }
    }
}

#[derive(Asset, TypePath, Debug, Clone)]
pub struct HudDamageIndicatorMaterial {
    pub params: HudDamageIndicatorUniform,
    pub live_uniform: Option<HudLiveUniformSlot<HudDamageIndicatorUniform>>,
}

impl AsBindGroup for HudDamageIndicatorMaterial {
    type Data = ();
    type Param = ();

    fn label() -> &'static str {
        "HudDamageIndicatorMaterial"
    }

    fn bind_group_data(&self) -> Self::Data {}

    fn build_bind_group(
        &self,
        _layout: &BindGroupLayout,
        render_device: &RenderDevice,
        _param: &mut SystemParamItem<'_, '_, Self::Param>,
        _force_no_bindless: bool,
        builder: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        let initial = self
            .live_uniform
            .as_ref()
            .and_then(HudLiveUniformSlot::latest)
            .unwrap_or(self.params);
        let mut uniform = encase::UniformBuffer::new(Vec::new());
        uniform.write(&initial).unwrap();
        let buffer = render_device.create_buffer_with_data(&BufferInitDescriptor {
            label: Some("hud_damage_indicator_uniform"),
            usage: BufferUsages::COPY_DST | BufferUsages::UNIFORM,
            contents: uniform.as_ref(),
        });
        if let Some(slot) = &self.live_uniform {
            slot.bind_buffer(buffer.clone());
        }
        builder
            .binding_resources
            .push((0, UnpreparedBindingResource::Buffer(buffer)));
        Ok(())
    }

    fn bind_group_layout_entries(
        _render_device: &RenderDevice,
        _force_no_bindless: bool,
    ) -> Vec<BindGroupLayoutEntry> {
        BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (uniform_buffer::<HudDamageIndicatorUniform>(false),),
        )
        .to_vec()
    }
}

impl UiMaterial for HudDamageIndicatorMaterial {
    fn fragment_shader() -> ShaderRef {
        SHADER_DAMAGE_IND_PATH.into()
    }
}

// ---------------------------------------------------------------------------
// Embedded Assets & Plugin
// ---------------------------------------------------------------------------

#[derive(Resource)]
pub struct PlayerHudAssets {
    pub font_medium: Handle<Font>,
    pub font_bold: Handle<Font>,
    pub icons: HashMap<&'static str, Handle<Image>>,
    pub fallback_icon: Handle<Image>,
}

pub struct PlayerHudPlugin;

impl Plugin for PlayerHudPlugin {
    fn build(&self, app: &mut App) {
        register_embedded_runtime_shader(
            app,
            "shaders/hud_health_bar.wesl",
            SHADER_HEALTH_BAR_BYTES,
        );
        register_embedded_runtime_shader(
            app,
            "shaders/hud_skill_slot.wesl",
            SHADER_SKILL_SLOT_BYTES,
        );
        register_embedded_runtime_shader(
            app,
            "shaders/hud_damage_indicator.wesl",
            SHADER_DAMAGE_IND_BYTES,
        );

        app.add_plugins((
            UiMaterialPlugin::<HudBarMaterial>::default(),
            UiMaterialPlugin::<HudSkillSlotMaterial>::default(),
            UiMaterialPlugin::<HudDamageIndicatorMaterial>::default(),
        ))
        .init_resource::<PiePlayerHudRuntime>()
        .init_resource::<HudVirtualInput>()
        .init_resource::<SharedHudHitLayout>()
        .init_resource::<HudPendingUniformWrites>()
        .add_systems(Startup, init_player_hud_assets)
        .add_systems(First, clear_hud_pending_uniform_writes)
        .add_systems(
            PreUpdate,
            (
                collect_native_hud_pointer_inputs,
                process_hud_pointer_inputs,
            )
                .chain(),
        )
        .add_systems(
            PostUpdate,
            sync_pie_player_hud
                .after(TransformSystems::Propagate)
                .after(CameraUpdateSystems)
                .before(bevy::ui::UiSystems::Layout),
        );

        if let Some(render_app) = app.get_sub_app_mut(RenderApp) {
            render_app
                .init_resource::<ExtractedHudUniformWrites>()
                .add_systems(ExtractSchedule, extract_hud_live_uniforms)
                .add_systems(
                    Render,
                    flush_hud_live_uniforms.in_set(RenderSystems::PrepareResources),
                );
        }
    }
}

fn register_embedded_runtime_shader(app: &mut App, rel_path: &str, bytes: &'static [u8]) {
    let Some(embedded) = app
        .world_mut()
        .get_resource_mut::<bevy::asset::io::embedded::EmbeddedAssetRegistry>()
    else {
        return;
    };
    let asset_path = std::path::PathBuf::from(format!("dojo_runtime/{rel_path}"));
    embedded.insert_asset(std::path::PathBuf::new(), &asset_path, bytes);
}

fn decode_embedded_png(bytes: &[u8]) -> Image {
    Image::from_buffer(
        bytes,
        ImageType::Extension("png"),
        CompressedImageFormats::NONE,
        true,
        ImageSampler::linear(),
        RenderAssetUsages::default(),
    )
    .unwrap_or_else(|err| {
        warn!("Failed to decode embedded HUD PNG: {err}");
        Image::new_fill(
            bevy::render::render_resource::Extent3d {
                width: 4,
                height: 4,
                depth_or_array_layers: 1,
            },
            bevy::render::render_resource::TextureDimension::D2,
            &[255, 255, 255, 255],
            bevy::render::render_resource::TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::default(),
        )
    })
}

fn init_player_hud_assets(
    mut commands: Commands,
    mut fonts: ResMut<Assets<Font>>,
    mut images: ResMut<Assets<Image>>,
) {
    let font_medium = fonts.add(Font::from_bytes(FONT_MEDIUM_BYTES.to_vec()));
    let font_bold = fonts.add(Font::from_bytes(FONT_BOLD_BYTES.to_vec()));

    let mut icons = HashMap::new();
    icons.insert(
        "dragon_kick",
        images.add(decode_embedded_png(ICON_DRAGON_KICK_BYTES)),
    );
    icons.insert(
        "qi_burst",
        images.add(decode_embedded_png(ICON_QI_BURST_BYTES)),
    );
    icons.insert(
        "jump_slam",
        images.add(decode_embedded_png(ICON_JUMP_SLAM_BYTES)),
    );
    icons.insert(
        "black_hole",
        images.add(decode_embedded_png(ICON_BLACK_HOLE_BYTES)),
    );

    // Subtle diamond fallback texture
    let fallback_icon = images.add(Image::new_fill(
        bevy::render::render_resource::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        bevy::render::render_resource::TextureDimension::D2,
        &[180, 200, 240, 128],
        bevy::render::render_resource::TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::default(),
    ));

    commands.insert_resource(PlayerHudAssets {
        font_medium,
        font_bold,
        icons,
        fallback_icon,
    });
}

// ---------------------------------------------------------------------------
// Mobile-Friendly Layout Geometry & Multi-Touch Virtual Input
// ---------------------------------------------------------------------------

const JOYSTICK_DEADZONE: f32 = 0.12;

#[derive(Debug, Clone)]
pub struct HudButtonLayout {
    pub key_code: String,
    pub center: Vec2,
    pub size: f32,
    pub hit_radius: f32,
}

#[derive(Debug, Clone)]
pub struct MobileHudLayout {
    pub vp_size: Vec2,
    pub u: f32,
    pub ctrl_u: f32,
    pub is_narrow: bool,
    // Top-left health card
    pub health_left: f32,
    pub health_top: f32,
    pub health_width: f32,
    // Bottom-left virtual joystick
    pub joy_center: Vec2,
    pub joy_size: f32,
    pub joy_knob_size: f32,
    pub joy_travel: f32,
    pub joy_hit_radius: f32,
    // Bottom-right ARPG combat cluster
    pub attack: HudButtonLayout,
    pub dash: HudButtonLayout,
    pub defend: HudButtonLayout,
    pub skills: Vec<HudButtonLayout>,
}

impl MobileHudLayout {
    pub fn hit_test_point(&self, pos: Vec2) -> bool {
        if pos.distance_squared(self.joy_center) <= self.joy_hit_radius * self.joy_hit_radius {
            return true;
        }
        self.hit_test_button(pos).is_some()
    }

    pub fn hit_test_button(&self, pos: Vec2) -> Option<&str> {
        // Test skills, dash, defend, then primary attack (prefer closest center if radii touch).
        let mut best: Option<(&str, f32)> = None;
        for btn in self
            .skills
            .iter()
            .chain([&self.dash, &self.defend, &self.attack])
        {
            let d2 = pos.distance_squared(btn.center);
            if d2 <= btn.hit_radius * btn.hit_radius {
                if best.is_none_or(|(_, best_d2)| d2 < best_d2) {
                    best = Some((btn.key_code.as_str(), d2));
                }
            }
        }
        best.map(|(code, _)| code)
    }
}

pub fn skill_key_code(skill: &PiePlayerHudSkillDoc) -> String {
    let trimmed = skill.key_label.trim();
    if trimmed.len() == 1 {
        let ch = trimmed.chars().next().unwrap();
        if ch.is_ascii_alphabetic() {
            return format!("Key{}", ch.to_ascii_uppercase());
        }
        if ch.is_ascii_digit() {
            return format!("Digit{ch}");
        }
    }
    match trimmed.to_ascii_uppercase().as_str() {
        "SPACE" | "SPC" => return "Space".to_string(),
        "LMB" => return "MouseLeft".to_string(),
        "RMB" => return "MouseRight".to_string(),
        _ => {}
    }
    match skill.slot.as_str() {
        "Slot1" => "KeyQ".to_string(),
        "Slot2" => "KeyE".to_string(),
        "Slot3" => "KeyF".to_string(),
        "Slot_Ultimate" => "KeyR".to_string(),
        "Slot_Attack" => "MouseLeft".to_string(),
        "Slot_Defend" => "MouseRight".to_string(),
        "Slot_Dash" => "Space".to_string(),
        _ => String::new(),
    }
}

pub fn compute_mobile_hud_layout(
    vp_size: Vec2,
    skills: &[PiePlayerHudSkillDoc],
) -> MobileHudLayout {
    let u = compute_hud_scale(vp_size.x, vp_size.y);
    let is_narrow = vp_size.x <= 520.0;
    let mut ctrl_u = (vp_size.x / 1080.0)
        .min(vp_size.y / 600.0)
        .clamp(0.52, 1.22);
    if vp_size.x < 560.0 {
        ctrl_u = ctrl_u.min((vp_size.x / 680.0).clamp(0.46, 0.82));
    }

    // Top-left health / shield / Qi card
    let health_left = if is_narrow { 12.0 } else { 20.0 } * u;
    let health_top = if is_narrow { 12.0 } else { 16.0 } * u;
    let health_width = (264.0 * u).min((vp_size.x * 0.46).max(124.0));

    // Bottom-left virtual joystick
    let joy_size = 136.0 * ctrl_u;
    let joy_radius = joy_size * 0.5;
    let joy_left = (26.0 * ctrl_u).max(12.0);
    let joy_bottom = (26.0 * ctrl_u).max(16.0);
    let joy_center = Vec2::new(joy_left + joy_radius, vp_size.y - joy_bottom - joy_radius);
    let joy_knob_size = 50.0 * ctrl_u;
    let joy_travel = (joy_radius - joy_knob_size * 0.5 - 5.0 * ctrl_u).max(14.0);
    let joy_hit_radius = joy_radius + 14.0 * ctrl_u;

    // Bottom-right ARPG combat cluster
    let attack_size = 84.0 * ctrl_u;
    let attack_radius = attack_size * 0.5;
    let attack_margin_r = (32.0 * ctrl_u).max(14.0);
    let attack_margin_b = (28.0 * ctrl_u).max(16.0);
    let attack_center = Vec2::new(
        vp_size.x - attack_margin_r - attack_radius,
        vp_size.y - attack_margin_b - attack_radius,
    );
    let attack = HudButtonLayout {
        key_code: "MouseLeft".to_string(),
        center: attack_center,
        size: attack_size,
        hit_radius: attack_radius + 6.0 * ctrl_u,
    };

    let util_size = 46.0 * ctrl_u;
    let util_radius = util_size * 0.5;
    let dash_center = Vec2::new(
        (attack_center.x - 76.0 * ctrl_u).max(util_radius + 6.0),
        (attack_center.y + 20.0 * ctrl_u).min(vp_size.y - util_radius - 6.0),
    );
    let dash = HudButtonLayout {
        key_code: "Space".to_string(),
        center: dash_center,
        size: util_size,
        hit_radius: util_radius + 5.0 * ctrl_u,
    };

    let defend_center = Vec2::new(
        (attack_center.x + 20.0 * ctrl_u).min(vp_size.x - util_radius - 6.0),
        (attack_center.y - 76.0 * ctrl_u).max(util_radius + 6.0),
    );
    let defend = HudButtonLayout {
        key_code: "MouseRight".to_string(),
        center: defend_center,
        size: util_size,
        hit_radius: util_radius + 5.0 * ctrl_u,
    };

    // Arc-arranged skill buttons around Basic Attack (182 deg left -> 86 deg top)
    let arc_radius = 148.0 * ctrl_u;
    let count = skills.len();
    let mut skill_layouts = Vec::with_capacity(count);
    for (idx, sk) in skills.iter().enumerate() {
        let angle_deg: f32 = match count {
            0 => 135.0,
            1 => 135.0,
            2 => if idx == 0 { 162.0 } else { 108.0 },
            3 => 174.0 - (idx as f32) * 44.0,
            _ => 182.0 - (idx as f32) * (96.0 / (count as f32 - 1.0)),
        };
        let rad = angle_deg.to_radians();
        let slot_size = if sk.is_ultimate { 58.0 } else { 54.0 } * ctrl_u;
        let half = slot_size * 0.5;
        let cx = (attack_center.x + rad.cos() * arc_radius)
            .clamp(half + 6.0, (vp_size.x - half - 6.0).max(half + 6.0));
        let cy = (attack_center.y - rad.sin() * arc_radius)
            .clamp(half + 6.0, (vp_size.y - half - 18.0 * ctrl_u).max(half + 6.0));
        skill_layouts.push(HudButtonLayout {
            key_code: skill_key_code(sk),
            center: Vec2::new(cx, cy),
            size: slot_size,
            hit_radius: half + 5.0 * ctrl_u,
        });
    }

    MobileHudLayout {
        vp_size,
        u,
        ctrl_u,
        is_narrow,
        health_left,
        health_top,
        health_width,
        joy_center,
        joy_size,
        joy_knob_size,
        joy_travel,
        joy_hit_radius,
        attack,
        dash,
        defend,
        skills: skill_layouts,
    }
}

/// Thread-safe handle to the active HUD hit-test layout so `dojo-web` can perform
/// synchronous zero-latency pointer hit-testing on `pointerdown`.
#[derive(Resource, Clone, Default)]
pub struct SharedHudHitLayout(pub Arc<Mutex<Option<MobileHudLayout>>>);

impl SharedHudHitLayout {
    pub fn set(&self, layout: Option<MobileHudLayout>) {
        if let Ok(mut guard) = self.0.lock() {
            *guard = layout;
        }
    }

    pub fn hit_test(&self, x: f32, y: f32) -> bool {
        if let Ok(guard) = self.0.lock() {
            if let Some(ref layout) = *guard {
                return layout.hit_test_point(Vec2::new(x, y));
            }
        }
        false
    }
}

/// PIE-scoped virtual joystick & combat button state driven by multi-touch or pointer clicks.
#[derive(Resource, Default)]
pub struct HudVirtualInput {
    pub layout: Option<MobileHudLayout>,
    joy_pointer: Option<i64>,
    pub joy_visual_offset: Vec2,
    pub move_axis: Vec2,
    button_pointers: HashMap<i64, String>,
    pressed_counts: HashMap<String, u32>,
    just_pressed: Vec<String>,
    key_transitions: Vec<(String, bool)>,
    pending_pointer_inputs: Vec<PieHudPointerInput>,
}

impl HudVirtualInput {
    pub fn push_pointer_input(&mut self, input: PieHudPointerInput) {
        self.pending_pointer_inputs.push(input);
    }

    pub fn is_joystick_active(&self) -> bool {
        self.joy_pointer.is_some()
    }

    pub fn is_key_down(&self, code: &str) -> bool {
        self.pressed_counts.get(code).copied().unwrap_or(0) > 0
    }

    pub fn keys_down_list(&self) -> Vec<String> {
        self.pressed_counts
            .iter()
            .filter_map(|(k, &c)| (c > 0).then(|| k.clone()))
            .collect()
    }

    pub fn take_just_pressed(&mut self) -> Vec<String> {
        std::mem::take(&mut self.just_pressed)
    }

    pub fn take_key_transitions(&mut self) -> Vec<(String, bool)> {
        std::mem::take(&mut self.key_transitions)
    }

    pub fn release_all_pointers(&mut self) {
        self.joy_pointer = None;
        self.joy_visual_offset = Vec2::ZERO;
        self.move_axis = Vec2::ZERO;
        self.button_pointers.clear();
        let active_keys: Vec<String> = self
            .pressed_counts
            .drain()
            .filter_map(|(k, c)| (c > 0).then_some(k))
            .collect();
        for code in active_keys {
            self.key_transitions.push((code, false));
        }
    }

    pub fn clear(&mut self) {
        self.release_all_pointers();
        self.just_pressed.clear();
        self.key_transitions.clear();
        self.pending_pointer_inputs.clear();
        self.layout = None;
    }

    fn press_key(&mut self, code: &str) {
        if code.is_empty() {
            return;
        }
        let count = self.pressed_counts.entry(code.to_string()).or_insert(0);
        if *count == 0 {
            self.just_pressed.push(code.to_string());
            self.key_transitions.push((code.to_string(), true));
        }
        *count += 1;
    }

    fn release_key(&mut self, code: &str) {
        if let Some(count) = self.pressed_counts.get_mut(code) {
            if *count > 0 {
                *count -= 1;
                if *count == 0 {
                    self.key_transitions.push((code.to_string(), false));
                }
            }
        }
    }

    fn update_joystick_from_point(&mut self, pos: Vec2, layout: &MobileHudLayout) {
        let delta = pos - layout.joy_center;
        let dist = delta.length();
        let travel = layout.joy_travel.max(1.0);
        let clamped_dist = dist.min(travel);
        let dir = if dist > 1e-4 { delta / dist } else { Vec2::ZERO };
        self.joy_visual_offset = dir * clamped_dist;
        let raw_mag = if dist > 1e-4 { clamped_dist / travel } else { 0.0 };
        if raw_mag > JOYSTICK_DEADZONE {
            // Screen +Y is down; game forward axis_y is +1 up.
            self.move_axis = Vec2::new(dir.x, -dir.y);
        } else {
            self.move_axis = Vec2::ZERO;
        }
    }

    pub fn handle_pointer_event(&mut self, input: &PieHudPointerInput) -> bool {
        let pos = Vec2::new(input.x, input.y);
        match input.phase.as_str() {
            "down" => {
                let Some(layout) = self.layout.clone() else {
                    return false;
                };
                if self.joy_pointer.is_none()
                    && pos.distance_squared(layout.joy_center)
                        <= layout.joy_hit_radius * layout.joy_hit_radius
                {
                    self.joy_pointer = Some(input.pointer_id);
                    self.update_joystick_from_point(pos, &layout);
                    return true;
                }
                if let Some(code) = layout.hit_test_button(pos) {
                    let code = code.to_string();
                    if let Some(prev) = self.button_pointers.insert(input.pointer_id, code.clone()) {
                        self.release_key(&prev);
                    }
                    self.press_key(&code);
                    return true;
                }
                false
            }
            "move" => {
                if self.joy_pointer == Some(input.pointer_id) {
                    if let Some(layout) = self.layout.clone() {
                        self.update_joystick_from_point(pos, &layout);
                    }
                    return true;
                }
                self.button_pointers.contains_key(&input.pointer_id)
            }
            "up" | "cancel" => {
                let mut consumed = false;
                if self.joy_pointer == Some(input.pointer_id) {
                    self.joy_pointer = None;
                    self.joy_visual_offset = Vec2::ZERO;
                    self.move_axis = Vec2::ZERO;
                    consumed = true;
                }
                if let Some(code) = self.button_pointers.remove(&input.pointer_id) {
                    self.release_key(&code);
                    consumed = true;
                }
                consumed
            }
            _ => false,
        }
    }
}

fn default_hud_mobile_mode() -> bool {
    cfg!(target_os = "android")
}

fn collect_native_hud_pointer_inputs(
    config: Res<super::DojoRuntimeConfig>,
    pie_slot: Res<super::PieWorldSlot>,
    touches: Option<Res<Touches>>,
    mut mouse_buttons: MessageReader<MouseButtonInput>,
    mut cursor_events: MessageReader<CursorMoved>,
    mut key_events: MessageReader<KeyboardInput>,
    windows: Query<&Window, With<PrimaryWindow>>,
    mut runtime: ResMut<PiePlayerHudRuntime>,
    mut hud_input: ResMut<HudVirtualInput>,
) {
    if !config.accept_native_camera_input || pie_slot.active.is_none() {
        mouse_buttons.clear();
        cursor_events.clear();
        key_events.clear();
        return;
    }
    let Ok(win) = windows.single() else {
        mouse_buttons.clear();
        cursor_events.clear();
        key_events.clear();
        return;
    };
    let vw = win.width().max(1.0);
    let vh = win.height().max(1.0);

    // Multi-touch events (Android / touchscreens)
    let mut saw_touch = false;
    if let Some(touches) = touches {
        for touch in touches.iter_just_pressed() {
            saw_touch = true;
            runtime.set_mobile_mode(true);
            let p = touch.position();
            hud_input.push_pointer_input(PieHudPointerInput {
                pointer_id: touch.id() as i64,
                phase: "down".into(),
                x: p.x,
                y: p.y,
                viewport_w: vw,
                viewport_h: vh,
            });
        }
        for touch in touches.iter() {
            saw_touch = true;
            let p = touch.position();
            hud_input.push_pointer_input(PieHudPointerInput {
                pointer_id: touch.id() as i64,
                phase: "move".into(),
                x: p.x,
                y: p.y,
                viewport_w: vw,
                viewport_h: vh,
            });
        }
        for touch in touches.iter_just_released() {
            saw_touch = true;
            let p = touch.position();
            hud_input.push_pointer_input(PieHudPointerInput {
                pointer_id: touch.id() as i64,
                phase: "up".into(),
                x: p.x,
                y: p.y,
                viewport_w: vw,
                viewport_h: vh,
            });
        }
        for touch in touches.iter_just_canceled() {
            saw_touch = true;
            let p = touch.position();
            hud_input.push_pointer_input(PieHudPointerInput {
                pointer_id: touch.id() as i64,
                phase: "cancel".into(),
                x: p.x,
                y: p.y,
                viewport_w: vw,
                viewport_h: vh,
            });
        }
    }

    // On non-Android desktop native builds, real keyboard or mouse activity returns to desktop HUD mode.
    let mut saw_mouse_or_key = false;
    for _ in cursor_events.read() {
        saw_mouse_or_key = true;
    }
    for _ in mouse_buttons.read() {
        saw_mouse_or_key = true;
    }
    for ev in key_events.read() {
        if ev.state == ButtonState::Pressed {
            saw_mouse_or_key = true;
        }
    }
    if !cfg!(target_os = "android") && saw_mouse_or_key && !saw_touch && runtime.is_mobile_mode() {
        runtime.set_mobile_mode(false);
        hud_input.release_all_pointers();
    }
}

fn process_hud_pointer_inputs(
    pie_slot: Res<super::PieWorldSlot>,
    runtime: Res<PiePlayerHudRuntime>,
    script_ui: Option<Res<super::script_ui::ScriptUiRuntime>>,
    mut hud_input: ResMut<HudVirtualInput>,
    mut ev_queue: ResMut<super::RuntimeEventQueue>,
) {
    if pie_slot.active.is_none() || !runtime.is_mobile_mode() {
        hud_input.pending_pointer_inputs.clear();
        if !runtime.is_mobile_mode() {
            hud_input.release_all_pointers();
        }
    } else if script_ui.as_deref().is_some_and(|ui| ui.is_input_captured()) {
        hud_input.pending_pointer_inputs.clear();
        hud_input.release_all_pointers();
    } else if !hud_input.pending_pointer_inputs.is_empty() {
        let pending = std::mem::take(&mut hud_input.pending_pointer_inputs);
        for ev in &pending {
            hud_input.handle_pointer_event(ev);
        }
    }

    for (code, down) in hud_input.take_key_transitions() {
        ev_queue
            .outgoing
            .push_back(RuntimeEvent::PieVirtualKey { code, down });
    }
}

// ---------------------------------------------------------------------------
// PIE-Scoped Runtime State & UI Tree Handles
// ---------------------------------------------------------------------------

#[derive(Resource)]
pub struct PiePlayerHudRuntime {
    latest_doc: Option<PiePlayerHudStateDoc>,
    doc_dirty: bool,
    mobile_mode: bool,
    active_camera: Option<Entity>,
    tree: Option<PlayerHudTree>,
}

impl Default for PiePlayerHudRuntime {
    fn default() -> Self {
        Self {
            latest_doc: None,
            doc_dirty: false,
            mobile_mode: default_hud_mobile_mode(),
            active_camera: None,
            tree: None,
        }
    }
}

impl PiePlayerHudRuntime {
    pub fn apply_doc(&mut self, doc: PiePlayerHudStateDoc) {
        self.latest_doc = Some(doc);
        self.doc_dirty = true;
    }

    pub fn is_mobile_mode(&self) -> bool {
        self.mobile_mode
    }

    pub fn set_mobile_mode(&mut self, enabled: bool) {
        let effective = enabled || cfg!(target_os = "android");
        if self.mobile_mode != effective {
            self.mobile_mode = effective;
            self.doc_dirty = true;
        }
    }

    pub fn clear(&mut self, commands: &mut Commands) {
        if let Some(tree) = self.tree.take() {
            commands.entity(tree.root).despawn();
        }
        self.latest_doc = None;
        self.doc_dirty = false;
        self.mobile_mode = default_hud_mobile_mode();
        self.active_camera = None;
    }
}

struct SkillSlotNodes {
    slot_key: String,
    key_code: String,
    root: Entity,
    ult_crown: Entity,
    frame_wrap: Entity,
    material_handle: Handle<HudSkillSlotMaterial>,
    live_uniform: HudLiveUniformSlot<HudSkillSlotUniform>,
    last_uniform: HudSkillSlotUniform,
    cd_text: Entity,
    cost_text: Entity,
    stacks_badge: Entity,
    stacks_text: Entity,
    keycap: Entity,
    keycap_text: Entity,
    name_text: Entity,
    // Local animation state
    was_in_cooldown: bool,
    ready_flash: f32,
    is_ultimate: bool,
    last_cd_text: String,
    last_cost_text: String,
    last_stacks_text: String,
    last_key_text: String,
    last_name_text: String,
    last_icon_id: String,
}

struct PlayerHudTree {
    root: Entity,
    // Damage indicator overlay
    dmg_node: Entity,
    dmg_live_uniform: HudLiveUniformSlot<HudDamageIndicatorUniform>,
    last_dmg_uniform: HudDamageIndicatorUniform,
    // Top-left health panel
    health_anchor: Entity,
    health_card: Entity,
    health_accent_strip: Entity,
    // Energy shield block (above HP, hidden when max <= 0)
    shield_section: Entity,
    shield_header: Entity,
    shield_label_text: Entity,
    shield_status_text: Entity,
    shield_val_text: Entity,
    shield_bar_node: Entity,
    shield_bar_live_uniform: HudLiveUniformSlot<HudBarUniform>,
    last_shield_uniform: HudBarUniform,
    health_header: Entity,
    health_tag: Entity,
    health_diamond: Entity,
    health_label: Entity,
    health_status_badge: Entity,
    health_status_text: Entity,
    health_numbers: Entity,
    health_cur_text: Entity,
    health_sep_text: Entity,
    health_max_text: Entity,
    hp_bar_node: Entity,
    hp_bar_live_uniform: HudLiveUniformSlot<HudBarUniform>,
    last_hp_uniform: HudBarUniform,
    mp_row: Entity,
    mp_bar_node: Entity,
    mp_bar_live_uniform: HudLiveUniformSlot<HudBarUniform>,
    last_mp_uniform: HudBarUniform,
    mp_val_text: Entity,
    // Bottom-left virtual joystick
    joy_pad: Entity,
    joy_inner_ring: Entity,
    joy_axis_x: Entity,
    joy_axis_y: Entity,
    joy_knob: Entity,
    joy_knob_dot: Entity,
    joy_label: Entity,
    // Bottom-right ARPG combat cluster
    attack_btn: Entity,
    attack_inner: Entity,
    attack_title: Entity,
    attack_sub: Entity,
    dash_btn: Entity,
    dash_title: Entity,
    dash_sub: Entity,
    defend_btn: Entity,
    defend_title: Entity,
    defend_sub: Entity,
    skill_bar_anchor: Entity,
    skill_bar_row: Entity,
    skill_slots: Vec<SkillSlotNodes>,
    // Cached layout & animation state
    layout_dirty: bool,
    last_u: f32,
    last_ctrl_u: f32,
    last_narrow: bool,
    last_mobile_mode: bool,
    last_vp: Vec2,
    last_visible: bool,
    last_joy_engaged: bool,
    last_joy_offset: Vec2,
    last_attack_pressed: bool,
    last_dash_pressed: bool,
    last_defend_pressed: bool,
    // Health animation state
    trail_ratio: f32,
    trail_hold_timer: f32,
    prev_hp_ratio: f32,
    last_damage_time: f32,
    hurt_shake_timer: f32,
    low_hp_phase: f32,
    // Cached strings to avoid unnecessary Text writes
    last_cur_str: String,
    last_max_str: String,
    last_status_str: String,
    last_mp_str: String,
    last_shield_val_str: String,
    last_shield_status_str: String,
    shield_trail_ratio: f32,
    prev_shield_ratio: f32,
}

// ---------------------------------------------------------------------------
// Helpers: Color, Formatting, Envelope Math
// ---------------------------------------------------------------------------

fn color_to_linear_vec4(c: Color) -> Vec4 {
    let l = c.to_linear();
    Vec4::new(l.red, l.green, l.blue, l.alpha)
}

fn srgba_linear(r: f32, g: f32, b: f32, a: f32) -> Vec4 {
    color_to_linear_vec4(Color::srgba(r, g, b, a))
}

fn parse_accent_color(hex: &str) -> Color {
    if hex.is_empty() {
        return Color::srgb(0.44, 0.72, 1.0);
    }
    let [r, g, b] = parse_hex_color_srgb(hex, [0.44, 0.72, 1.0]);
    Color::srgb(r, g, b)
}

fn short_skill_label<'a>(row_name: &str, display_name: &'a str) -> &'a str {
    match row_name {
        "EmptyHand_DragonKick" => "龙腾踢",
        "EmptyHand_QiBurstAttack" => "聚气击",
        "EmptyHand_JumpSlam" => "裂地跃击",
        "EmptyHand_QiSuck" => "黑洞",
        _ => display_name,
    }
}

pub(crate) fn format_cooldown_text(sec: f32) -> String {
    if sec >= 10.0 {
        format!("{}", sec.ceil() as i32)
    } else {
        format!("{:.1}", (sec * 10.0).ceil() / 10.0)
    }
}

pub(crate) fn compute_hud_scale(vp_width: f32, vp_height: f32) -> f32 {
    (vp_width / 1280.0).min(vp_height / 720.0).clamp(0.44, 1.35)
}

/// Evaluates the exact same envelope as the Web HUD damage indicator.
pub(crate) fn compute_indicator_envelope(ind: &PiePlayerHudDamageIndicatorDoc) -> (f32, f32, f32, f32) {
    let dur = ind.duration_sec.max(0.15);
    let t = (ind.age_sec / dur).clamp(0.0, 1.0);
    let fade_in = (t / 0.065).min(1.0);
    let fade_out = if t <= 0.36 {
        1.0
    } else {
        (1.0 - (t - 0.36) / 0.64).max(0.0).powf(2.15)
    };
    let alpha = fade_in * fade_out * (0.68 + ind.intensity * 0.28);
    let radial_shift = if t < 0.08 {
        (1.0 - t / 0.08) * 10.0
    } else {
        (t - 0.42).max(0.0) * 11.0
    };
    let edge_t = (ind.age_sec / 0.28).clamp(0.0, 1.0);
    let edge_alpha = (1.0 - edge_t) * (1.0 - edge_t) * (0.09 + ind.intensity * 0.08);
    let hot_flash = (1.0 - ind.age_sec / 0.14).max(0.0);
    (alpha, radial_shift, edge_alpha, hot_flash)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HealthTier {
    Healthy,
    Warn,
    Critical,
    Dead,
}

fn resolve_health_tier(ratio: f32, is_dead: bool) -> HealthTier {
    if is_dead {
        HealthTier::Dead
    } else if ratio <= 0.28 {
        HealthTier::Critical
    } else if ratio <= 0.55 {
        HealthTier::Warn
    } else {
        HealthTier::Healthy
    }
}

fn tier_palette(tier: HealthTier) -> (Color, Color, Color) {
    match tier {
        HealthTier::Healthy => (
            Color::srgb(0.11, 0.82, 0.545),
            Color::srgb(0.416, 0.969, 0.741),
            Color::srgba(1.0, 1.0, 1.0, 0.13),
        ),
        HealthTier::Warn => (
            Color::srgb(0.91, 0.588, 0.125),
            Color::srgb(1.0, 0.835, 0.392),
            Color::srgba(1.0, 1.0, 1.0, 0.13),
        ),
        HealthTier::Critical => (
            Color::srgb(0.863, 0.141, 0.263),
            Color::srgb(1.0, 0.42, 0.506),
            Color::srgba(1.0, 0.361, 0.463, 0.42),
        ),
        HealthTier::Dead => (
            Color::srgb(0.353, 0.365, 0.40),
            Color::srgb(0.51, 0.525, 0.569),
            Color::srgba(1.0, 1.0, 1.0, 0.10),
        ),
    }
}

fn quantized_font_px(base_px: f32, u: f32) -> f32 {
    // Round to integer px to avoid generating excessive Bevy font atlases during resize.
    (base_px * u).round().max(8.0)
}

// ---------------------------------------------------------------------------
// Spawning the Bevy UI Tree
// ---------------------------------------------------------------------------

fn spawn_hud_tree(
    commands: &mut Commands,
    camera: Entity,
    assets: &PlayerHudAssets,
    bar_materials: &mut Assets<HudBarMaterial>,
    dmg_materials: &mut Assets<HudDamageIndicatorMaterial>,
    layout: &MobileHudLayout,
    is_narrow: bool,
    mobile_mode: bool,
) -> PlayerHudTree {
    let u = layout.u;
    let cu = layout.ctrl_u;
    let mobile_disp = if mobile_mode {
        Display::Flex
    } else {
        Display::None
    };
    let root = commands
        .spawn((
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(0.0),
                top: Val::Px(0.0),
                width: Val::Percent(100.0),
                height: Val::Percent(100.0),
                overflow: Overflow::clip(),
                ..default()
            },
            GlobalZIndex(20),
            UiTargetCamera(camera),
        ))
        .id();

    // 1. Fullscreen Damage Direction Indicator overlay (1 draw call)
    let initial_dmg_uniform = HudDamageIndicatorUniform::default();
    let dmg_live_uniform = HudLiveUniformSlot::new();
    let dmg_material = dmg_materials.add(HudDamageIndicatorMaterial {
        params: initial_dmg_uniform,
        live_uniform: Some(dmg_live_uniform.clone()),
    });
    let dmg_node = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(0.0),
                top: Val::Px(0.0),
                width: Val::Percent(100.0),
                height: Val::Percent(100.0),
                display: Display::None,
                ..default()
            },
            MaterialNode(dmg_material.clone()),
        ))
        .id();

    // 2. Player Health, Energy Shield & Qi Card (Desktop: bottom-left; Mobile/Android: top-left)
    let (health_left, health_top, health_bottom, health_width) = if mobile_mode {
        (
            Val::Px(layout.health_left),
            Val::Px(layout.health_top),
            Val::Auto,
            layout.health_width,
        )
    } else {
        (
            Val::Px(if is_narrow { 14.0 } else { 24.0 } * u),
            Val::Auto,
            Val::Px(if is_narrow { 126.0 } else { 22.0 } * u),
            268.0 * u,
        )
    };
    let health_anchor = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Absolute,
                left: health_left,
                top: health_top,
                bottom: health_bottom,
                display: Display::None,
                ..default()
            },
        ))
        .id();

    let health_card = commands
        .spawn((
            ChildOf(health_anchor),
            Node {
                position_type: PositionType::Relative,
                width: Val::Px(health_width),
                padding: UiRect::axes(Val::Px(14.0 * u), Val::Px(10.0 * u)),
                flex_direction: FlexDirection::Column,
                border: UiRect::all(Val::Px((1.0 * u).max(1.0))),
                border_radius: BorderRadius {
                    top_left: Val::Px(6.0 * u).into(),
                    top_right: Val::Px(12.0 * u).into(),
                    bottom_right: Val::Px(6.0 * u).into(),
                    bottom_left: Val::Px(8.0 * u).into(),
                },
                ..default()
            },
            BackgroundColor(Color::srgba(0.052, 0.062, 0.095, 0.80)),
            BorderColor::all(Color::srgba(1.0, 1.0, 1.0, 0.13)),
            BoxShadow::new(
                Color::srgba(0.0, 0.0, 0.0, 0.44),
                Val::Px(0.0),
                Val::Px(10.0 * u),
                Val::Px(0.0),
                Val::Px(24.0 * u),
            ),
            UiTransform::IDENTITY,
        ))
        .id();

    // Left vertical accent strip
    let health_accent_strip = commands
        .spawn((
            ChildOf(health_card),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(0.0),
                top: Val::Px(8.0 * u),
                bottom: Val::Px(8.0 * u),
                width: Val::Px((2.5 * u).max(2.0)),
                border_radius: BorderRadius::all(Val::Px(2.0 * u)),
                ..default()
            },
            BackgroundColor(Color::srgb(0.416, 0.969, 0.741)),
        ))
        .id();

    // Energy Shield section (hidden until an energy shield is equipped)
    let shield_section = commands
        .spawn((
            ChildOf(health_card),
            Node {
                width: Val::Percent(100.0),
                flex_direction: FlexDirection::Column,
                margin: UiRect::bottom(Val::Px(7.0 * u)),
                display: Display::None,
                ..default()
            },
        ))
        .id();

    let shield_header = commands
        .spawn((
            ChildOf(shield_section),
            Node {
                width: Val::Percent(100.0),
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::Baseline,
                justify_content: JustifyContent::SpaceBetween,
                margin: UiRect::bottom(Val::Px(4.0 * u)),
                ..default()
            },
        ))
        .id();

    let shield_left_row = commands
        .spawn((
            ChildOf(shield_header),
            Node {
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::Center,
                column_gap: Val::Px(6.0 * u),
                ..default()
            },
        ))
        .id();

    let shield_label_text = commands
        .spawn((
            ChildOf(shield_left_row),
            Text::new("SHIELD"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(10.0, u)),
                ..default()
            },
            TextColor(Color::srgb(0.40, 0.86, 1.0)),
        ))
        .id();

    let shield_status_text = commands
        .spawn((
            ChildOf(shield_left_row),
            Text::new(""),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(9.0, u)),
                ..default()
            },
            TextColor(Color::srgba(0.75, 0.90, 1.0, 0.72)),
        ))
        .id();

    let shield_val_text = commands
        .spawn((
            ChildOf(shield_header),
            Text::new("0 / 0"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(12.0, u)),
                ..default()
            },
            TextColor(Color::srgb(0.68, 0.94, 1.0)),
        ))
        .id();

    let initial_shield_uniform = HudBarUniform {
        fill_start: srgba_linear(0.11, 0.56, 0.98, 1.0),
        fill_end: srgba_linear(0.38, 0.93, 1.0, 1.0),
        trail_start: srgba_linear(1.0, 0.25, 0.22, 0.92),
        trail_end: srgba_linear(1.0, 0.48, 0.36, 0.92),
        track_color: srgba_linear(0.025, 0.052, 0.095, 0.82),
        params0: Vec4::new(1.0, 1.0, 3.0 * u, 0.0),
        params1: Vec4::new(2.0 * u, 1.0, 1.0, 0.35),
    };
    let shield_bar_live_uniform = HudLiveUniformSlot::new();
    let shield_bar_material = bar_materials.add(HudBarMaterial {
        params: initial_shield_uniform,
        live_uniform: Some(shield_bar_live_uniform.clone()),
    });
    let shield_bar_node = commands
        .spawn((
            ChildOf(shield_section),
            Node {
                width: Val::Percent(100.0),
                height: Val::Px(7.5 * u),
                ..default()
            },
            MaterialNode(shield_bar_material.clone()),
        ))
        .id();

    // Header row (diamond + HP + status | current / max)
    let health_header = commands
        .spawn((
            ChildOf(health_card),
            Node {
                width: Val::Percent(100.0),
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::Baseline,
                justify_content: JustifyContent::SpaceBetween,
                margin: UiRect::bottom(Val::Px(6.0 * u)),
                ..default()
            },
        ))
        .id();

    let health_tag = commands
        .spawn((
            ChildOf(health_header),
            Node {
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::Center,
                column_gap: Val::Px(6.0 * u),
                ..default()
            },
        ))
        .id();

    let health_diamond = commands
        .spawn((
            ChildOf(health_tag),
            Node {
                width: Val::Px(7.0 * u),
                height: Val::Px(7.0 * u),
                border_radius: BorderRadius::all(Val::Px(1.0)),
                ..default()
            },
            BackgroundColor(Color::srgb(0.416, 0.969, 0.741)),
            UiTransform::from_rotation(Rot2::degrees(45.0)),
        ))
        .id();

    let health_label = commands
        .spawn((
            ChildOf(health_tag),
            Text::new("HP"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(11.0, u)),
                ..default()
            },
            TextColor(Color::srgba(0.91, 0.933, 0.973, 0.82)),
        ))
        .id();

    let health_status_badge = commands
        .spawn((
            ChildOf(health_tag),
            Node {
                display: Display::None,
                margin: UiRect::left(Val::Px(4.0 * u)),
                padding: UiRect::axes(Val::Px(6.0 * u), Val::Px(1.5 * u)),
                border_radius: BorderRadius::all(Val::Px(3.0 * u)),
                ..default()
            },
            BackgroundColor(Color::srgba(1.0, 0.18, 0.306, 0.24)),
        ))
        .id();

    let health_status_text = commands
        .spawn((
            ChildOf(health_status_badge),
            Text::new("DEFEATED"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(9.5, u)),
                ..default()
            },
            TextColor(Color::srgb(1.0, 0.69, 0.737)),
        ))
        .id();

    let health_numbers = commands
        .spawn((
            ChildOf(health_header),
            Node {
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::Baseline,
                column_gap: Val::Px(3.0 * u),
                ..default()
            },
        ))
        .id();

    let health_cur_text = commands
        .spawn((
            ChildOf(health_numbers),
            Text::new("100"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(20.0, u)),
                ..default()
            },
            TextColor(Color::srgb(0.965, 0.973, 0.988)),
            TextShadow {
                offset: Vec2::new(0.0, 1.0),
                color: Color::srgba(0.0, 0.0, 0.0, 0.65),
            },
        ))
        .id();

    let health_sep_text = commands
        .spawn((
            ChildOf(health_numbers),
            Text::new("/"),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(11.0, u)),
                ..default()
            },
            TextColor(Color::srgba(0.784, 0.824, 0.886, 0.44)),
        ))
        .id();

    let health_max_text = commands
        .spawn((
            ChildOf(health_numbers),
            Text::new("100"),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(12.0, u)),
                ..default()
            },
            TextColor(Color::srgba(0.808, 0.847, 0.91, 0.66)),
        ))
        .id();

    // Primary HP bar shader quad
    let initial_hp_uniform = HudBarUniform {
        fill_start: srgba_linear(0.11, 0.82, 0.545, 1.0),
        fill_end: srgba_linear(0.416, 0.969, 0.741, 1.0),
        trail_start: srgba_linear(1.0, 0.698, 0.40, 0.88),
        trail_end: srgba_linear(1.0, 0.941, 0.804, 0.96),
        track_color: srgba_linear(0.024, 0.031, 0.051, 0.82),
        params0: Vec4::new(1.0, 1.0, 5.0 * u, 0.0),
        params1: Vec4::new(3.0 * u, 1.0, 1.0, 0.24),
    };
    let hp_bar_live_uniform = HudLiveUniformSlot::new();
    let hp_bar_material = bar_materials.add(HudBarMaterial {
        params: initial_hp_uniform,
        live_uniform: Some(hp_bar_live_uniform.clone()),
    });
    let hp_bar_node = commands
        .spawn((
            ChildOf(health_card),
            Node {
                width: Val::Percent(100.0),
                height: Val::Px(11.0 * u),
                ..default()
            },
            MaterialNode(hp_bar_material.clone()),
        ))
        .id();

    // Slim Qi / Mana bar row
    let mp_row = commands
        .spawn((
            ChildOf(health_card),
            Node {
                width: Val::Percent(100.0),
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::Center,
                column_gap: Val::Px(8.0 * u),
                margin: UiRect::top(Val::Px(6.0 * u)),
                display: Display::None,
                ..default()
            },
        ))
        .id();

    let initial_mp_uniform = HudBarUniform {
        fill_start: srgba_linear(0.365, 0.482, 1.0, 1.0),
        fill_end: srgba_linear(0.757, 0.486, 1.0, 1.0),
        trail_start: Vec4::ZERO,
        trail_end: Vec4::ZERO,
        track_color: srgba_linear(0.031, 0.039, 0.071, 0.76),
        params0: Vec4::new(1.0, 1.0, 0.0, 0.0),
        params1: Vec4::new(2.0 * u, 0.0, 0.0, 0.10),
    };
    let mp_bar_live_uniform = HudLiveUniformSlot::new();
    let mp_bar_material = bar_materials.add(HudBarMaterial {
        params: initial_mp_uniform,
        live_uniform: Some(mp_bar_live_uniform.clone()),
    });
    let mp_bar_node = commands
        .spawn((
            ChildOf(mp_row),
            Node {
                flex_grow: 1.0,
                height: Val::Px((3.5 * u).max(2.0)),
                ..default()
            },
            MaterialNode(mp_bar_material.clone()),
        ))
        .id();

    let mp_val_text = commands
        .spawn((
            ChildOf(mp_row),
            Node {
                min_width: Val::Px(24.0 * u),
                ..default()
            },
            Text::new("100"),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(10.0, u)),
                ..default()
            },
            TextColor(Color::srgba(0.769, 0.729, 0.961, 0.76)),
            TextLayout {
                justify: Justify::Right,
                ..default()
            },
        ))
        .id();

    // 3. Bottom-Left Virtual Movement Joystick (visible only in Mobile / Android mode)
    let joy_r = layout.joy_size * 0.5;
    let joy_pad = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(layout.joy_center.x - joy_r),
                top: Val::Px(layout.joy_center.y - joy_r),
                width: Val::Px(layout.joy_size),
                height: Val::Px(layout.joy_size),
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                border: UiRect::all(Val::Px((1.5 * cu).max(1.0))),
                border_radius: BorderRadius::MAX,
                display: mobile_disp,
                ..default()
            },
            BackgroundColor(Color::srgba(0.055, 0.064, 0.092, 0.54)),
            BorderColor::all(Color::srgba(1.0, 1.0, 1.0, 0.16)),
            BoxShadow::new(
                Color::srgba(0.0, 0.0, 0.0, 0.36),
                Val::Px(0.0),
                Val::Px(6.0 * cu),
                Val::Px(0.0),
                Val::Px(18.0 * cu),
            ),
        ))
        .id();

    let joy_inner_ring = commands
        .spawn((
            ChildOf(joy_pad),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(8.0 * cu),
                top: Val::Px(8.0 * cu),
                right: Val::Px(8.0 * cu),
                bottom: Val::Px(8.0 * cu),
                border: UiRect::all(Val::Px(1.0)),
                border_radius: BorderRadius::MAX,
                ..default()
            },
            BorderColor::all(Color::srgba(1.0, 1.0, 1.0, 0.08)),
        ))
        .id();

    let joy_axis_x = commands
        .spawn((
            ChildOf(joy_pad),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(18.0 * cu),
                right: Val::Px(18.0 * cu),
                height: Val::Px(1.0),
                ..default()
            },
            BackgroundColor(Color::srgba(1.0, 1.0, 1.0, 0.11)),
        ))
        .id();

    let joy_axis_y = commands
        .spawn((
            ChildOf(joy_pad),
            Node {
                position_type: PositionType::Absolute,
                top: Val::Px(18.0 * cu),
                bottom: Val::Px(18.0 * cu),
                width: Val::Px(1.0),
                ..default()
            },
            BackgroundColor(Color::srgba(1.0, 1.0, 1.0, 0.11)),
        ))
        .id();

    let joy_knob = commands
        .spawn((
            ChildOf(joy_pad),
            Node {
                width: Val::Px(layout.joy_knob_size),
                height: Val::Px(layout.joy_knob_size),
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                border: UiRect::all(Val::Px((1.5 * cu).max(1.0))),
                border_radius: BorderRadius::MAX,
                ..default()
            },
            BackgroundColor(Color::srgba(0.18, 0.21, 0.28, 0.86)),
            BorderColor::all(Color::srgba(1.0, 1.0, 1.0, 0.28)),
            BoxShadow::new(
                Color::srgba(0.0, 0.0, 0.0, 0.45),
                Val::Px(0.0),
                Val::Px(4.0 * cu),
                Val::Px(0.0),
                Val::Px(10.0 * cu),
            ),
            UiTransform::IDENTITY,
        ))
        .id();

    let joy_knob_dot = commands
        .spawn((
            ChildOf(joy_knob),
            Node {
                width: Val::Px((10.0 * cu).max(6.0)),
                height: Val::Px((10.0 * cu).max(6.0)),
                border_radius: BorderRadius::MAX,
                ..default()
            },
            BackgroundColor(Color::srgba(0.92, 0.94, 0.98, 0.45)),
        ))
        .id();

    let joy_label = commands
        .spawn((
            ChildOf(joy_pad),
            Node {
                position_type: PositionType::Absolute,
                bottom: Val::Px(-18.0 * cu),
                ..default()
            },
            Text::new("MOVE"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(9.5, cu)),
                ..default()
            },
            TextColor(Color::srgba(0.84, 0.88, 0.94, 0.56)),
        ))
        .id();

    // 4. Bottom-Right ARPG Combat Cluster (visible only in Mobile / Android mode)
    let atk_r = layout.attack.size * 0.5;
    let attack_btn = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(layout.attack.center.x - atk_r),
                top: Val::Px(layout.attack.center.y - atk_r),
                width: Val::Px(layout.attack.size),
                height: Val::Px(layout.attack.size),
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                border: UiRect::all(Val::Px((2.5 * cu).max(1.5))),
                border_radius: BorderRadius::MAX,
                display: mobile_disp,
                ..default()
            },
            BackgroundColor(Color::srgba(0.16, 0.11, 0.08, 0.86)),
            BorderColor::all(Color::srgba(1.0, 0.72, 0.34, 0.86)),
            BoxShadow::new(
                Color::srgba(0.0, 0.0, 0.0, 0.52),
                Val::Px(0.0),
                Val::Px(6.0 * cu),
                Val::Px(0.0),
                Val::Px(18.0 * cu),
            ),
            UiTransform::IDENTITY,
        ))
        .id();

    let attack_inner = commands
        .spawn((
            ChildOf(attack_btn),
            Node {
                width: Val::Percent(82.0),
                height: Val::Percent(82.0),
                flex_direction: FlexDirection::Column,
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                row_gap: Val::Px(2.0 * cu),
                border: UiRect::all(Val::Px(1.0)),
                border_radius: BorderRadius::MAX,
                ..default()
            },
            BackgroundColor(Color::srgba(0.32, 0.18, 0.10, 0.52)),
            BorderColor::all(Color::srgba(1.0, 0.85, 0.56, 0.35)),
        ))
        .id();

    let attack_title = commands
        .spawn((
            ChildOf(attack_inner),
            Text::new("普攻"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(18.0, cu)),
                ..default()
            },
            TextColor(Color::srgb(1.0, 0.94, 0.82)),
            TextShadow {
                offset: Vec2::new(0.0, 1.5),
                color: Color::srgba(0.0, 0.0, 0.0, 0.85),
            },
        ))
        .id();

    let attack_sub = commands
        .spawn((
            ChildOf(attack_inner),
            Text::new("LMB"),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(9.0, cu)),
                ..default()
            },
            TextColor(Color::srgba(1.0, 0.82, 0.56, 0.78)),
        ))
        .id();

    // Dash button (inner-bottom-left of Attack, Mobile / Android mode only)
    let dash_r = layout.dash.size * 0.5;
    let dash_btn = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(layout.dash.center.x - dash_r),
                top: Val::Px(layout.dash.center.y - dash_r),
                width: Val::Px(layout.dash.size),
                height: Val::Px(layout.dash.size),
                flex_direction: FlexDirection::Column,
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                border: UiRect::all(Val::Px((1.5 * cu).max(1.0))),
                border_radius: BorderRadius::MAX,
                display: mobile_disp,
                ..default()
            },
            BackgroundColor(Color::srgba(0.07, 0.12, 0.19, 0.84)),
            BorderColor::all(Color::srgba(0.42, 0.78, 1.0, 0.65)),
            BoxShadow::new(
                Color::srgba(0.0, 0.0, 0.0, 0.45),
                Val::Px(0.0),
                Val::Px(4.0 * cu),
                Val::Px(0.0),
                Val::Px(12.0 * cu),
            ),
            UiTransform::IDENTITY,
        ))
        .id();

    let dash_title = commands
        .spawn((
            ChildOf(dash_btn),
            Text::new("闪"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(13.0, cu)),
                ..default()
            },
            TextColor(Color::srgb(0.86, 0.95, 1.0)),
        ))
        .id();

    let dash_sub = commands
        .spawn((
            ChildOf(dash_btn),
            Text::new("SPC"),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(8.0, cu)),
                ..default()
            },
            TextColor(Color::srgba(0.62, 0.84, 1.0, 0.72)),
        ))
        .id();

    // Defend button (inner-top-right of Attack, Mobile / Android mode only)
    let def_r = layout.defend.size * 0.5;
    let defend_btn = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Absolute,
                left: Val::Px(layout.defend.center.x - def_r),
                top: Val::Px(layout.defend.center.y - def_r),
                width: Val::Px(layout.defend.size),
                height: Val::Px(layout.defend.size),
                flex_direction: FlexDirection::Column,
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                border: UiRect::all(Val::Px((1.5 * cu).max(1.0))),
                border_radius: BorderRadius::MAX,
                display: mobile_disp,
                ..default()
            },
            BackgroundColor(Color::srgba(0.08, 0.13, 0.16, 0.84)),
            BorderColor::all(Color::srgba(0.44, 0.94, 0.80, 0.65)),
            BoxShadow::new(
                Color::srgba(0.0, 0.0, 0.0, 0.45),
                Val::Px(0.0),
                Val::Px(4.0 * cu),
                Val::Px(0.0),
                Val::Px(12.0 * cu),
            ),
            UiTransform::IDENTITY,
        ))
        .id();

    let defend_title = commands
        .spawn((
            ChildOf(defend_btn),
            Text::new("挡"),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(13.0, cu)),
                ..default()
            },
            TextColor(Color::srgb(0.84, 1.0, 0.94)),
        ))
        .id();

    let defend_sub = commands
        .spawn((
            ChildOf(defend_btn),
            Text::new("RMB"),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(8.0, cu)),
                ..default()
            },
            TextColor(Color::srgba(0.60, 0.94, 0.84, 0.72)),
        ))
        .id();

    // 5. Skill Bar container (Desktop: bottom-center row; Mobile: fullscreen arc cluster)
    let skill_bar_anchor_node = if mobile_mode {
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(0.0),
            right: Val::Auto,
            top: Val::Px(0.0),
            bottom: Val::Auto,
            width: Val::Percent(100.0),
            height: Val::Percent(100.0),
            justify_content: JustifyContent::Center,
            align_items: AlignItems::FlexEnd,
            display: Display::None,
            ..default()
        }
    } else {
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(0.0),
            right: Val::Px(0.0),
            top: Val::Auto,
            bottom: Val::Px(18.0 * u),
            width: Val::Auto,
            height: Val::Auto,
            justify_content: JustifyContent::Center,
            align_items: AlignItems::FlexEnd,
            display: Display::None,
            ..default()
        }
    };
    let skill_bar_anchor = commands
        .spawn((ChildOf(root), skill_bar_anchor_node))
        .id();

    let (skill_bar_row_node, skill_bar_row_bg) = if mobile_mode {
        (
            Node {
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::FlexEnd,
                width: Val::Percent(100.0),
                height: Val::Percent(100.0),
                column_gap: Val::Px(0.0),
                padding: UiRect::ZERO,
                border_radius: BorderRadius::ZERO,
                ..default()
            },
            BackgroundColor(Color::NONE),
        )
    } else {
        (
            Node {
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::FlexEnd,
                width: Val::Auto,
                height: Val::Auto,
                column_gap: Val::Px(14.0 * u),
                padding: UiRect {
                    left: Val::Px(14.0 * u),
                    right: Val::Px(14.0 * u),
                    top: Val::Px(6.0 * u),
                    bottom: Val::Px(4.0 * u),
                },
                border_radius: BorderRadius::all(Val::Px(16.0 * u)),
                ..default()
            },
            BackgroundColor(Color::srgba(0.035, 0.043, 0.071, 0.34)),
        )
    };
    let skill_bar_row = commands
        .spawn((ChildOf(skill_bar_anchor), skill_bar_row_node, skill_bar_row_bg))
        .id();

    PlayerHudTree {
        root,
        dmg_node,
        dmg_live_uniform,
        last_dmg_uniform: initial_dmg_uniform,
        health_anchor,
        health_card,
        health_accent_strip,
        shield_section,
        shield_header,
        shield_label_text,
        shield_status_text,
        shield_val_text,
        shield_bar_node,
        shield_bar_live_uniform,
        last_shield_uniform: initial_shield_uniform,
        health_header,
        health_tag,
        health_diamond,
        health_label,
        health_status_badge,
        health_status_text,
        health_numbers,
        health_cur_text,
        health_sep_text,
        health_max_text,
        hp_bar_node,
        hp_bar_live_uniform,
        last_hp_uniform: initial_hp_uniform,
        mp_row,
        mp_bar_node,
        mp_bar_live_uniform,
        last_mp_uniform: initial_mp_uniform,
        mp_val_text,
        joy_pad,
        joy_inner_ring,
        joy_axis_x,
        joy_axis_y,
        joy_knob,
        joy_knob_dot,
        joy_label,
        attack_btn,
        attack_inner,
        attack_title,
        attack_sub,
        dash_btn,
        dash_title,
        dash_sub,
        defend_btn,
        defend_title,
        defend_sub,
        skill_bar_anchor,
        skill_bar_row,
        skill_slots: Vec::new(),
        layout_dirty: true,
        last_u: -1.0,
        last_ctrl_u: -1.0,
        last_narrow: !is_narrow,
        last_mobile_mode: !mobile_mode,
        last_vp: Vec2::ZERO,
        last_visible: true,
        last_joy_engaged: false,
        last_joy_offset: Vec2::ZERO,
        last_attack_pressed: false,
        last_dash_pressed: false,
        last_defend_pressed: false,
        trail_ratio: 1.0,
        trail_hold_timer: 0.0,
        prev_hp_ratio: 1.0,
        last_damage_time: -10.0,
        hurt_shake_timer: 0.0,
        low_hp_phase: 0.0,
        last_cur_str: "100".to_string(),
        last_max_str: "100".to_string(),
        last_status_str: "DEFEATED".to_string(),
        last_mp_str: "100".to_string(),
        last_shield_val_str: String::new(),
        last_shield_status_str: String::new(),
        shield_trail_ratio: 1.0,
        prev_shield_ratio: 1.0,
    }
}

fn spawn_skill_slot_nodes(
    commands: &mut Commands,
    parent_cluster: Entity,
    skill: &PiePlayerHudSkillDoc,
    btn_layout: &HudButtonLayout,
    assets: &PlayerHudAssets,
    slot_materials: &mut Assets<HudSkillSlotMaterial>,
    slot_u: f32,
    mobile_mode: bool,
) -> SkillSlotNodes {
    let slot_size = if mobile_mode {
        btn_layout.size
    } else {
        (if skill.is_ultimate { 66.0 } else { 62.0 }) * slot_u
    };
    let half = slot_size * 0.5;
    let accent = parse_accent_color(&skill.accent_color);
    let icon_handle = assets
        .icons
        .get(skill.icon_id.as_str())
        .cloned()
        .unwrap_or_else(|| assets.fallback_icon.clone());

    let root_node = if mobile_mode {
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(btn_layout.center.x - half),
            top: Val::Px(btn_layout.center.y - half),
            width: Val::Px(slot_size),
            flex_direction: FlexDirection::Column,
            align_items: AlignItems::Center,
            ..default()
        }
    } else {
        Node {
            position_type: PositionType::Relative,
            left: Val::Auto,
            top: Val::Auto,
            width: Val::Auto,
            flex_direction: FlexDirection::Column,
            align_items: AlignItems::Center,
            ..default()
        }
    };
    let root = commands
        .spawn((ChildOf(parent_cluster), root_node, UiTransform::IDENTITY))
        .id();

    // Subtle ultimate diamond crown above the frame
    let ult_crown = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Absolute,
                top: Val::Px((if mobile_mode { -6.5 } else { -7.0 }) * slot_u),
                width: Val::Px(14.0 * slot_u),
                height: Val::Px(4.0 * slot_u),
                border_radius: BorderRadius::all(Val::Px(2.0 * slot_u)),
                display: if skill.is_ultimate {
                    Display::Flex
                } else {
                    Display::None
                },
                ..default()
            },
            BackgroundColor(Color::srgba(0.95, 0.85, 1.0, 0.92)),
        ))
        .id();

    // Outer frame wrapper (unclipped so stacks badge & keycap can overhang edges cleanly)
    let frame_wrap = commands
        .spawn((
            ChildOf(root),
            Node {
                position_type: PositionType::Relative,
                width: Val::Px(slot_size),
                height: Val::Px(slot_size),
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                ..default()
            },
        ))
        .id();

    let initial_slot_uniform = HudSkillSlotUniform {
        accent: color_to_linear_vec4(accent),
        frame_top: srgba_linear(1.0, 1.0, 1.0, 0.30),
        frame_bot: srgba_linear(1.0, 1.0, 1.0, 0.10),
        params0: Vec4::ZERO,
        params1: Vec4::new(
            (if mobile_mode { 9.0 } else { 10.0 }) * slot_u,
            (2.0 * slot_u).max(1.5),
            (if mobile_mode { 4.5 } else { 5.0 }) * slot_u,
            0.0,
        ),
    };
    let live_uniform = HudLiveUniformSlot::new();
    let material_handle = slot_materials.add(HudSkillSlotMaterial {
        params: initial_slot_uniform,
        icon: icon_handle,
        live_uniform: Some(live_uniform.clone()),
    });

    commands.spawn((
        ChildOf(frame_wrap),
        Node {
            position_type: PositionType::Absolute,
            left: Val::Px(0.0),
            top: Val::Px(0.0),
            width: Val::Percent(100.0),
            height: Val::Percent(100.0),
            ..default()
        },
        MaterialNode(material_handle.clone()),
    ));

    // Centered bold cooldown countdown text
    let cd_text = commands
        .spawn((
            ChildOf(frame_wrap),
            Node {
                display: Display::None,
                ..default()
            },
            Text::new(""),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(
                    if mobile_mode { 17.5 } else { 19.0 },
                    slot_u,
                )),
                ..default()
            },
            TextColor(Color::WHITE),
            TextShadow {
                offset: Vec2::new(0.0, 1.5),
                color: Color::srgba(0.0, 0.0, 0.0, 0.95),
            },
        ))
        .id();

    // Top-right low-mana cost hint
    let cost_text = commands
        .spawn((
            ChildOf(frame_wrap),
            Node {
                position_type: PositionType::Absolute,
                right: Val::Px((if mobile_mode { 4.5 } else { 5.0 }) * slot_u),
                top: Val::Px((if mobile_mode { 3.5 } else { 4.0 }) * slot_u),
                display: Display::None,
                ..default()
            },
            Text::new(""),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(
                    if mobile_mode { 9.5 } else { 10.0 },
                    slot_u,
                )),
                ..default()
            },
            TextColor(Color::srgb(0.576, 0.718, 1.0)),
            TextShadow {
                offset: Vec2::new(0.0, 1.0),
                color: Color::srgba(0.0, 0.0, 0.0, 0.95),
            },
        ))
        .id();

    // Top-right circular buff stacks badge (e.g. QiBurstAttack 10x)
    let stacks_badge = commands
        .spawn((
            ChildOf(frame_wrap),
            Node {
                position_type: PositionType::Absolute,
                top: Val::Px((if mobile_mode { -4.5 } else { -5.0 }) * slot_u),
                right: Val::Px((if mobile_mode { -4.5 } else { -5.0 }) * slot_u),
                min_width: Val::Px((if mobile_mode { 19.0 } else { 20.0 }) * slot_u),
                height: Val::Px((if mobile_mode { 19.0 } else { 20.0 }) * slot_u),
                padding: UiRect::horizontal(Val::Px(
                    (if mobile_mode { 4.0 } else { 4.5 }) * slot_u,
                )),
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                border: UiRect::all(Val::Px((1.5 * slot_u).max(1.0))),
                border_radius: BorderRadius::MAX,
                display: Display::None,
                ..default()
            },
            BackgroundColor(accent),
            BorderColor::all(Color::srgba(1.0, 1.0, 1.0, 0.90)),
            ZIndex(3),
        ))
        .id();

    let stacks_text = commands
        .spawn((
            ChildOf(stacks_badge),
            Text::new(""),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(
                    if mobile_mode { 10.0 } else { 10.5 },
                    slot_u,
                )),
                ..default()
            },
            TextColor(Color::WHITE),
            TextShadow {
                offset: Vec2::new(0.0, 1.0),
                color: Color::srgba(0.08, 0.02, 0.2, 0.92),
            },
        ))
        .id();

    // Bottom-center sculpted keycap badge (Desktop only; hidden on Mobile touch arc)
    let keycap = commands
        .spawn((
            ChildOf(frame_wrap),
            Node {
                position_type: PositionType::Absolute,
                display: if mobile_mode {
                    Display::None
                } else {
                    Display::Flex
                },
                bottom: Val::Px(-9.0 * slot_u),
                min_width: Val::Px(21.0 * slot_u),
                height: Val::Px(18.0 * slot_u),
                padding: UiRect::horizontal(Val::Px(5.0 * slot_u)),
                justify_content: JustifyContent::Center,
                align_items: AlignItems::Center,
                border: UiRect::all(Val::Px((1.0 * slot_u).max(1.0))),
                border_radius: BorderRadius::all(Val::Px(4.0 * slot_u)),
                ..default()
            },
            BackgroundColor(Color::srgb(0.11, 0.125, 0.17)),
            BorderColor::all(Color::srgba(1.0, 1.0, 1.0, 0.26)),
            BoxShadow::new(
                Color::srgba(0.0, 0.0, 0.0, 0.65),
                Val::Px(0.0),
                Val::Px(2.0 * slot_u),
                Val::Px(0.0),
                Val::Px(5.0 * slot_u),
            ),
            ZIndex(3),
        ))
        .id();

    let keycap_text = commands
        .spawn((
            ChildOf(keycap),
            Text::new(skill.key_label.clone()),
            TextFont {
                font: FontSource::Handle(assets.font_bold.clone()),
                font_size: FontSize::Px(quantized_font_px(10.5, slot_u)),
                ..default()
            },
            TextColor(Color::srgb(0.93, 0.945, 0.973)),
        ))
        .id();

    // Short CJK skill name below keycap
    let short_name = short_skill_label(&skill.row_name, &skill.display_name).to_string();
    let name_text = commands
        .spawn((
            ChildOf(root),
            Node {
                margin: UiRect::top(Val::Px((if mobile_mode { 4.0 } else { 13.0 }) * slot_u)),
                ..default()
            },
            Text::new(short_name.clone()),
            TextFont {
                font: FontSource::Handle(assets.font_medium.clone()),
                font_size: FontSize::Px(quantized_font_px(
                    if mobile_mode { 9.5 } else { 10.5 },
                    slot_u,
                )),
                ..default()
            },
            TextColor(Color::srgba(0.886, 0.91, 0.957, 0.78)),
            TextShadow {
                offset: Vec2::new(0.0, 1.0),
                color: Color::srgba(0.0, 0.0, 0.0, 0.90),
            },
        ))
        .id();

    SkillSlotNodes {
        slot_key: skill.slot.clone(),
        key_code: btn_layout.key_code.clone(),
        root,
        ult_crown,
        frame_wrap,
        material_handle,
        live_uniform,
        last_uniform: initial_slot_uniform,
        cd_text,
        cost_text,
        stacks_badge,
        stacks_text,
        keycap,
        keycap_text,
        name_text,
        was_in_cooldown: false,
        ready_flash: 0.0,
        is_ultimate: skill.is_ultimate,
        last_cd_text: String::new(),
        last_cost_text: String::new(),
        last_stacks_text: String::new(),
        last_key_text: skill.key_label.clone(),
        last_name_text: short_name,
        last_icon_id: skill.icon_id.clone(),
    }
}

// ---------------------------------------------------------------------------
// Per-Frame Sync System (Strict Compare-Before-Write)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn sync_pie_player_hud(
    mut commands: Commands,
    time: Res<Time>,
    pie_slot: Res<super::PieWorldSlot>,
    ui_scale: Res<UiScale>,
    assets: Option<Res<PlayerHudAssets>>,
    mut runtime: ResMut<PiePlayerHudRuntime>,
    mut hud_input: ResMut<HudVirtualInput>,
    shared_hit: Res<SharedHudHitLayout>,
    cameras: Query<&Camera>,
    mut bar_materials: ResMut<Assets<HudBarMaterial>>,
    mut slot_materials: ResMut<Assets<HudSkillSlotMaterial>>,
    mut dmg_materials: ResMut<Assets<HudDamageIndicatorMaterial>>,
    mut pending_hud_writes: ResMut<HudPendingUniformWrites>,
    mut nodes: Query<(
        &mut Node,
        Option<&mut BackgroundColor>,
        Option<&mut BorderColor>,
        Option<&mut UiTransform>,
    )>,
    mut texts: Query<(&mut Text, &mut TextFont, &mut TextColor)>,
) {
    let Some(pie) = &pie_slot.active else {
        if runtime.tree.is_some() || runtime.active_camera.is_some() {
            runtime.clear(&mut commands);
        }
        if hud_input.layout.is_some() {
            hud_input.clear();
            shared_hit.set(None);
        }
        return;
    };

    // If PIE restarted with a new camera entity, despawn old HUD cleanly.
    if runtime.active_camera != Some(pie.camera_entity) {
        if let Some(tree) = runtime.tree.take() {
            commands.entity(tree.root).despawn();
        }
        runtime.active_camera = Some(pie.camera_entity);
    }

    let Some(assets) = assets else {
        return;
    };
    let Some(doc) = runtime.latest_doc.clone() else {
        if hud_input.layout.is_some() {
            hud_input.layout = None;
            shared_hit.set(None);
        }
        return;
    };

    let Ok(camera) = cameras.get(pie.camera_entity) else {
        return;
    };
    let Some(vp_rect) = camera.logical_viewport_rect() else {
        return;
    };
    let scale_div = ui_scale.0.max(f32::EPSILON);
    let vp_size = vp_rect.size() / scale_div;
    if vp_size.x < 16.0 || vp_size.y < 16.0 {
        return;
    }

    let mobile_mode = runtime.mobile_mode;
    let layout = compute_mobile_hud_layout(vp_size, &doc.skills);
    let u = layout.u;
    let is_narrow = vp_size.x <= 440.0;

    // Lazy-spawn the HUD UI hierarchy on first active HUD payload.
    if runtime.tree.is_none() {
        if !doc.active {
            runtime.doc_dirty = false;
            return;
        }
        let tree = spawn_hud_tree(
            &mut commands,
            pie.camera_entity,
            &assets,
            &mut bar_materials,
            &mut dmg_materials,
            &layout,
            is_narrow,
            mobile_mode,
        );
        runtime.tree = Some(tree);
        runtime.doc_dirty = true;
    }

    let dt = if pie.paused {
        0.0
    } else {
        time.delta_secs().min(0.1)
    };

    let doc_dirty = runtime.doc_dirty;
    let tree = runtime.tree.as_mut().unwrap();
    let should_show = doc.active && camera.is_active;
    if tree.last_visible != should_show {
        if let Ok((mut root_node, _, _, _)) = nodes.get_mut(tree.root) {
            tree.last_visible = should_show;
            root_node.display = if should_show {
                Display::Flex
            } else {
                Display::None
            };
        }
    }
    if !should_show {
        runtime.doc_dirty = false;
        if hud_input.layout.is_some() {
            hud_input.release_all_pointers();
            hud_input.layout = None;
            shared_hit.set(None);
        }
        return;
    }

    let scale_changed = tree.layout_dirty
        || (u - tree.last_u).abs() > 0.004
        || (layout.ctrl_u - tree.last_ctrl_u).abs() > 0.004
        || is_narrow != tree.last_narrow
        || mobile_mode != tree.last_mobile_mode
        || (vp_size - tree.last_vp).length() > 1.0;

    let slot_layout_matches = tree.skill_slots.len() == doc.skills.len()
        && tree
            .skill_slots
            .iter()
            .zip(doc.skills.iter())
            .all(|(a, b)| a.slot_key == b.slot);

    let joy_engaged = mobile_mode && hud_input.is_joystick_active();
    let joy_offset = if mobile_mode {
        hud_input.joy_visual_offset
    } else {
        Vec2::ZERO
    };
    let attack_pressed = mobile_mode && hud_input.is_key_down("MouseLeft");
    let dash_pressed = mobile_mode && hud_input.is_key_down("Space");
    let defend_pressed = mobile_mode && hud_input.is_key_down("MouseRight");
    let mobile_ctrl_changed = joy_engaged != tree.last_joy_engaged
        || (joy_offset - tree.last_joy_offset).length_squared() > 0.04
        || attack_pressed != tree.last_attack_pressed
        || dash_pressed != tree.last_dash_pressed
        || defend_pressed != tree.last_defend_pressed;

    // Check if any continuous local animation is ticking so idle frames short-circuit completely.
    let hp_low_anim = doc
        .health
        .as_ref()
        .is_some_and(|h| !h.is_dead && h.ratio <= 0.28);
    let has_trail_anim =
        (tree.trail_ratio - tree.prev_hp_ratio).abs() > 0.0015 || tree.trail_hold_timer > 0.0;
    let has_shake_anim = tree.hurt_shake_timer > 0.0;
    let has_ready_flash = tree.skill_slots.iter().any(|s| s.ready_flash > 0.0);
    let has_dmg_ind = !doc.damage_indicators.is_empty();

    if !doc_dirty
        && !scale_changed
        && slot_layout_matches
        && !mobile_ctrl_changed
        && !hp_low_anim
        && !has_trail_anim
        && !has_shake_anim
        && !has_ready_flash
        && !has_dmg_ind
    {
        return;
    }

    // Update hit-test layout for multi-touch only when Mobile / Android HUD mode is active.
    if mobile_mode {
        if scale_changed || !slot_layout_matches || hud_input.layout.is_none() {
            hud_input.layout = Some(layout.clone());
            shared_hit.set(Some(layout.clone()));
        }
    } else if hud_input.layout.is_some() {
        hud_input.release_all_pointers();
        hud_input.layout = None;
        shared_hit.set(None);
    }

    // ---- A. Rebuild Skill Slots if count/keys changed ----
    let has_skills = !doc.skills.is_empty();
    let mut slots_rebuilt = false;
    if !slot_layout_matches {
        for old in tree.skill_slots.drain(..) {
            commands.entity(old.root).despawn();
        }
        if has_skills {
            let slot_u = if mobile_mode { layout.ctrl_u } else { u };
            for (idx, skill) in doc.skills.iter().enumerate() {
                let btn_layout = layout.skills.get(idx).cloned().unwrap_or(HudButtonLayout {
                    key_code: skill_key_code(skill),
                    center: Vec2::ZERO,
                    size: if skill.is_ultimate { 66.0 } else { 62.0 } * u,
                    hit_radius: 32.0 * u,
                });
                let slot_nodes = spawn_skill_slot_nodes(
                    &mut commands,
                    tree.skill_bar_row,
                    skill,
                    &btn_layout,
                    &assets,
                    &mut slot_materials,
                    slot_u,
                    mobile_mode,
                );
                tree.skill_slots.push(slot_nodes);
            }
        }
        slots_rebuilt = true;
    }

    // Newly-spawned tree or skill slot entities live in deferred `Commands` until the end of
    // this system. Keep `doc_dirty` and `layout_dirty` armed and sync them on the very next
    // frame once Bevy has materialized the entities in the World.
    let entities_ready =
        nodes.contains(tree.root) && tree.skill_slots.iter().all(|s| nodes.contains(s.root));
    if !entities_ready {
        tree.layout_dirty = true;
        runtime.doc_dirty = true;
        return;
    }

    runtime.doc_dirty = false;
    let tree = runtime.tree.as_mut().unwrap();

    // ---- A2. Responsive Viewport Rescale / Mode Switch (Desktop <-> Mobile) ----
    if scale_changed || slots_rebuilt {
        tree.layout_dirty = false;
        tree.last_u = u;
        tree.last_ctrl_u = layout.ctrl_u;
        tree.last_narrow = is_narrow;
        tree.last_mobile_mode = mobile_mode;
        tree.last_vp = vp_size;
        apply_viewport_scale(tree, &layout, is_narrow, mobile_mode, &mut nodes, &mut texts);
    }

    // ---- A3. Mobile Virtual Joystick & Combat Button Press Visuals ----
    if mobile_mode && mobile_ctrl_changed {
        tree.last_joy_engaged = joy_engaged;
        tree.last_joy_offset = joy_offset;
        tree.last_attack_pressed = attack_pressed;
        tree.last_dash_pressed = dash_pressed;
        tree.last_defend_pressed = defend_pressed;

        if let Ok((_, Some(mut bg), Some(mut border), _)) = nodes.get_mut(tree.joy_pad) {
            let next_bg = if joy_engaged {
                Color::srgba(0.075, 0.098, 0.145, 0.62)
            } else {
                Color::srgba(0.055, 0.064, 0.092, 0.54)
            };
            let next_border = BorderColor::all(if joy_engaged {
                Color::srgba(0.42, 0.72, 1.0, 0.56)
            } else {
                Color::srgba(1.0, 1.0, 1.0, 0.16)
            });
            if bg.0 != next_bg {
                bg.0 = next_bg;
            }
            if *border != next_border {
                *border = next_border;
            }
        }
        if let Ok((_, _, Some(mut border), Some(mut xform))) = nodes.get_mut(tree.joy_knob) {
            let next_tx = Val2::px(joy_offset.x, joy_offset.y);
            if xform.translation != next_tx {
                xform.translation = next_tx;
            }
            let next_border = BorderColor::all(if joy_engaged {
                Color::srgba(0.56, 0.82, 1.0, 0.75)
            } else {
                Color::srgba(1.0, 1.0, 1.0, 0.28)
            });
            if *border != next_border {
                *border = next_border;
            }
        }
        if let Ok((_, _, Some(mut border), Some(mut xform))) = nodes.get_mut(tree.attack_btn) {
            let next_scale = if attack_pressed {
                Vec2::splat(0.92)
            } else {
                Vec2::ONE
            };
            let next_border = BorderColor::all(if attack_pressed {
                Color::srgba(1.0, 0.92, 0.64, 1.0)
            } else {
                Color::srgba(1.0, 0.72, 0.34, 0.86)
            });
            if xform.scale != next_scale {
                xform.scale = next_scale;
            }
            if *border != next_border {
                *border = next_border;
            }
        }
        if let Ok((_, _, Some(mut border), Some(mut xform))) = nodes.get_mut(tree.dash_btn) {
            let next_scale = if dash_pressed {
                Vec2::splat(0.90)
            } else {
                Vec2::ONE
            };
            let next_border = BorderColor::all(if dash_pressed {
                Color::srgba(0.75, 0.94, 1.0, 1.0)
            } else {
                Color::srgba(0.42, 0.78, 1.0, 0.65)
            });
            if xform.scale != next_scale {
                xform.scale = next_scale;
            }
            if *border != next_border {
                *border = next_border;
            }
        }
        if let Ok((_, _, Some(mut border), Some(mut xform))) = nodes.get_mut(tree.defend_btn) {
            let next_scale = if defend_pressed {
                Vec2::splat(0.90)
            } else {
                Vec2::ONE
            };
            let next_border = BorderColor::all(if defend_pressed {
                Color::srgba(0.76, 1.0, 0.92, 1.0)
            } else {
                Color::srgba(0.44, 0.94, 0.80, 0.65)
            });
            if xform.scale != next_scale {
                xform.scale = next_scale;
            }
            if *border != next_border {
                *border = next_border;
            }
        }
    }

    // ---- B. Bottom-Left Health & Qi Panel ----
    if let Some(health) = &doc.health {
        let ratio = health.ratio.clamp(0.0, 1.0);
        if ratio > tree.prev_hp_ratio + 0.001 {
            tree.trail_ratio = ratio;
            tree.trail_hold_timer = 0.0;
        } else if ratio < tree.prev_hp_ratio - 0.001 {
            tree.trail_hold_timer = 0.18;
        }
        tree.prev_hp_ratio = ratio;

        if health.last_damage_time > tree.last_damage_time && health.last_damage_amount > 0.0 {
            tree.hurt_shake_timer = 0.22;
        }
        tree.last_damage_time = health.last_damage_time;

        if dt > 0.0 {
            if tree.trail_hold_timer > 0.0 {
                tree.trail_hold_timer = (tree.trail_hold_timer - dt).max(0.0);
            } else if tree.trail_ratio > ratio {
                let k = 1.0 - (-6.5 * dt).exp();
                tree.trail_ratio += (ratio - tree.trail_ratio) * k;
                if (tree.trail_ratio - ratio).abs() < 0.002 {
                    tree.trail_ratio = ratio;
                }
            }
            if tree.hurt_shake_timer > 0.0 {
                tree.hurt_shake_timer = (tree.hurt_shake_timer - dt).max(0.0);
            }
        }

        let tier = resolve_health_tier(ratio, health.is_dead);
        let (col_start, col_end, border_col) = tier_palette(tier);

        let pulse_boost = if tier == HealthTier::Critical {
            tree.low_hp_phase += dt * 5.46;
            0.13 * (1.0 - tree.low_hp_phase.cos())
        } else {
            tree.low_hp_phase = 0.0;
            0.0
        };

        // Ensure anchor is visible
        if let Ok((mut anchor_node, _, _, _)) = nodes.get_mut(tree.health_anchor) {
            if anchor_node.display != Display::Flex {
                anchor_node.display = Display::Flex;
            }
        }

        // Hurt shake + border flash
        let (shake_x, effective_border) = if tree.hurt_shake_timer > 0.0 {
            let p = 1.0 - (tree.hurt_shake_timer / 0.22).clamp(0.0, 1.0);
            let offset_u = if p < 0.25 {
                -4.0 * (p / 0.25)
            } else if p < 0.55 {
                -4.0 + 7.0 * ((p - 0.25) / 0.30)
            } else if p < 0.80 {
                3.0 - 4.5 * ((p - 0.55) / 0.25)
            } else {
                -1.5 * (1.0 - (p - 0.80) / 0.20)
            };
            let flash = (1.0 - p).powi(2);
            let b = Color::srgba(
                1.0,
                0.28 + (1.0 - flash) * 0.4,
                0.40 + (1.0 - flash) * 0.3,
                0.13 + flash * 0.65,
            );
            (offset_u * u, b)
        } else {
            (0.0, border_col)
        };

        if let Ok((_, _, Some(mut border), Some(mut xform))) = nodes.get_mut(tree.health_card) {
            let target_border = BorderColor::all(effective_border);
            if *border != target_border {
                *border = target_border;
            }
            let target_tx = Val2::px(shake_x, 0.0);
            if xform.translation != target_tx {
                xform.translation = target_tx;
            }
        }

        if let Ok((_, Some(mut bg), _, _)) = nodes.get_mut(tree.health_accent_strip) {
            if bg.0 != col_end {
                bg.0 = col_end;
            }
        }
        if let Ok((_, Some(mut bg), _, _)) = nodes.get_mut(tree.health_diamond) {
            if bg.0 != col_end {
                bg.0 = col_end;
            }
        }

        // Update numeric labels only when text actually changes
        let cur_rounded = if health.is_dead {
            0
        } else {
            health.current.ceil().max(0.0) as i32
        };
        let max_rounded = health.max.round().max(1.0) as i32;
        let cur_str = cur_rounded.to_string();
        if cur_str != tree.last_cur_str {
            tree.last_cur_str = cur_str.clone();
            if let Ok((mut txt, _, _)) = texts.get_mut(tree.health_cur_text) {
                txt.0 = cur_str;
            }
        }
        let max_str = max_rounded.to_string();
        if max_str != tree.last_max_str {
            tree.last_max_str = max_str.clone();
            if let Ok((mut txt, _, _)) = texts.get_mut(tree.health_max_text) {
                txt.0 = max_str;
            }
        }

        // Dead / Reviving status pill
        if let Ok((mut badge_node, _, _, _)) = nodes.get_mut(tree.health_status_badge) {
            let want_disp = if health.is_dead {
                Display::Flex
            } else {
                Display::None
            };
            if badge_node.display != want_disp {
                badge_node.display = want_disp;
            }
        }
        if health.is_dead {
            let status_str = if health.respawn_remaining > 0.0 {
                format!("REVIVE {:.1}s", health.respawn_remaining)
            } else {
                "DEFEATED".to_string()
            };
            if status_str != tree.last_status_str {
                tree.last_status_str = status_str.clone();
                if let Ok((mut txt, _, _)) = texts.get_mut(tree.health_status_text) {
                    txt.0 = status_str;
                }
            }
        }

        // Update HP bar UiMaterial (strict compare-before-write)
        let next_hp_uniform = HudBarUniform {
            fill_start: color_to_linear_vec4(col_start),
            fill_end: color_to_linear_vec4(col_end),
            trail_start: srgba_linear(1.0, 0.698, 0.40, 0.88),
            trail_end: srgba_linear(1.0, 0.941, 0.804, 0.96),
            track_color: srgba_linear(0.024, 0.031, 0.051, 0.82),
            params0: Vec4::new(ratio, tree.trail_ratio.max(ratio), 5.0 * u, pulse_boost),
            params1: Vec4::new(3.0 * u, 1.0, 1.0, 0.24),
        };
        if tree.last_hp_uniform != next_hp_uniform {
            tree.last_hp_uniform = next_hp_uniform;
            pending_hud_writes.push_bar(&tree.hp_bar_live_uniform, next_hp_uniform);
        }
    } else if let Ok((mut anchor_node, _, _, _)) = nodes.get_mut(tree.health_anchor) {
        if anchor_node.display != Display::None {
            anchor_node.display = Display::None;
        }
    }

    // ---- B2. Energy Shield Bar ----
    if let Some(shield) = doc.shield.as_ref().filter(|s| s.max > 0.0) {
        if let Ok((mut sh_node, _, _, _)) = nodes.get_mut(tree.shield_section) {
            if sh_node.display != Display::Flex {
                sh_node.display = Display::Flex;
            }
        }
        let s_ratio = shield.ratio.clamp(0.0, 1.0);
        if s_ratio > tree.prev_shield_ratio + 0.001 {
            tree.shield_trail_ratio = s_ratio;
        } else if dt > 0.0 && tree.shield_trail_ratio > s_ratio {
            let k = 1.0 - (-7.5 * dt).exp();
            tree.shield_trail_ratio += (s_ratio - tree.shield_trail_ratio) * k;
            if (tree.shield_trail_ratio - s_ratio).abs() < 0.002 {
                tree.shield_trail_ratio = s_ratio;
            }
        }
        tree.prev_shield_ratio = s_ratio;

        let pulse = if shield.regenerating { 0.16 } else { 0.0 };
        let next_shield_uniform = HudBarUniform {
            fill_start: srgba_linear(0.11, 0.56, 0.98, 1.0),
            fill_end: srgba_linear(0.38, 0.93, 1.0, 1.0),
            trail_start: srgba_linear(1.0, 0.24, 0.20, 0.92),
            trail_end: srgba_linear(1.0, 0.48, 0.34, 0.92),
            track_color: srgba_linear(0.025, 0.052, 0.095, 0.82),
            params0: Vec4::new(s_ratio, tree.shield_trail_ratio, 3.0 * u, pulse),
            params1: Vec4::new(2.0 * u, 1.0, 1.0, 0.35),
        };
        if tree.last_shield_uniform != next_shield_uniform {
            tree.last_shield_uniform = next_shield_uniform;
            pending_hud_writes.push_bar(&tree.shield_bar_live_uniform, next_shield_uniform);
        }
        let val_str = format!("{} / {}", shield.current.ceil().max(0.0) as i32, shield.max.round().max(1.0) as i32);
        if val_str != tree.last_shield_val_str {
            tree.last_shield_val_str = val_str.clone();
            if let Ok((mut txt, _, _)) = texts.get_mut(tree.shield_val_text) {
                txt.0 = val_str;
            }
        }
        let status_str = if shield.current <= 0.01 && shield.regen_delay_remaining > 0.05 {
            format!("BROKEN {:.1}s", shield.regen_delay_remaining)
        } else if shield.regen_delay_remaining > 0.05 && shield.current < shield.max - 0.5 {
            format!("DELAY {:.1}s", shield.regen_delay_remaining)
        } else if shield.regenerating {
            "RECHARGING".to_string()
        } else {
            String::new()
        };
        if status_str != tree.last_shield_status_str {
            tree.last_shield_status_str = status_str.clone();
            if let Ok((mut txt, _, _)) = texts.get_mut(tree.shield_status_text) {
                txt.0 = status_str;
            }
        }
    } else if let Ok((mut sh_node, _, _, _)) = nodes.get_mut(tree.shield_section) {
        if sh_node.display != Display::None {
            sh_node.display = Display::None;
        }
    }

    // ---- C. Slim Qi / Mana Bar ----
    if let Some(res) = &doc.resource {
        if let Ok((mut mp_node, _, _, _)) = nodes.get_mut(tree.mp_row) {
            if mp_node.display != Display::Flex {
                mp_node.display = Display::Flex;
            }
        }
        let mp_ratio = if res.max_mana > 0.0 {
            (res.mana / res.max_mana).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let next_mp_uniform = HudBarUniform {
            fill_start: srgba_linear(0.365, 0.482, 1.0, 1.0),
            fill_end: srgba_linear(0.757, 0.486, 1.0, 1.0),
            trail_start: Vec4::ZERO,
            trail_end: Vec4::ZERO,
            track_color: srgba_linear(0.031, 0.039, 0.071, 0.76),
            params0: Vec4::new(mp_ratio, mp_ratio, 0.0, 0.0),
            params1: Vec4::new(2.0 * u, 0.0, 0.0, 0.10),
        };
        if tree.last_mp_uniform != next_mp_uniform {
            tree.last_mp_uniform = next_mp_uniform;
            pending_hud_writes.push_bar(&tree.mp_bar_live_uniform, next_mp_uniform);
        }
        let mp_str = format!("{}", res.mana.floor().max(0.0) as i32);
        if mp_str != tree.last_mp_str {
            tree.last_mp_str = mp_str.clone();
            if let Ok((mut txt, _, _)) = texts.get_mut(tree.mp_val_text) {
                txt.0 = mp_str;
            }
        }
    } else if let Ok((mut mp_node, _, _, _)) = nodes.get_mut(tree.mp_row) {
        if mp_node.display != Display::None {
            mp_node.display = Display::None;
        }
    }

    // ---- D. Skill Bar (Desktop: bottom-center row; Mobile: bottom-right arc around Attack) ----
    if let Ok((mut bar_node, _, _, _)) = nodes.get_mut(tree.skill_bar_anchor) {
        let want = if has_skills {
            Display::Flex
        } else {
            Display::None
        };
        if bar_node.display != want {
            bar_node.display = want;
        }
    }

    if has_skills {
        let slot_u = if mobile_mode { layout.ctrl_u } else { u };
        for (slot_nodes, skill) in tree.skill_slots.iter_mut().zip(doc.skills.iter()) {
            let in_cd = skill.cooldown_remaining > 0.0 && skill.cooldown_total > 0.0;
            if slot_nodes.was_in_cooldown && !in_cd {
                slot_nodes.ready_flash = 1.0;
            }
            slot_nodes.was_in_cooldown = in_cd;
            if dt > 0.0 && slot_nodes.ready_flash > 0.0 {
                slot_nodes.ready_flash = (slot_nodes.ready_flash - dt / 0.42).max(0.0);
            }

            let cd_frac = if in_cd {
                (skill.cooldown_remaining / skill.cooldown_total).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let low_res = !in_cd && !skill.can_afford;
            let accent = parse_accent_color(&skill.accent_color);
            let is_pressed =
                skill.pressed || (mobile_mode && hud_input.is_key_down(&slot_nodes.key_code));

            let (frame_top, frame_bot) = if skill.active && !in_cd {
                (
                    srgba_linear(1.0, 1.0, 1.0, 0.96),
                    color_to_linear_vec4(accent),
                )
            } else if in_cd {
                (
                    srgba_linear(0.647, 0.698, 0.784, 0.24),
                    srgba_linear(0.275, 0.306, 0.369, 0.26),
                )
            } else {
                (
                    srgba_linear(1.0, 1.0, 1.0, 0.30),
                    srgba_linear(1.0, 1.0, 1.0, 0.10),
                )
            };

            let next_slot_uniform = HudSkillSlotUniform {
                accent: color_to_linear_vec4(accent),
                frame_top,
                frame_bot,
                params0: Vec4::new(
                    cd_frac,
                    slot_nodes.ready_flash,
                    if skill.active { 1.0 } else { 0.0 },
                    if low_res { 1.0 } else { 0.0 },
                ),
                params1: Vec4::new(
                    (if mobile_mode { 9.0 } else { 10.0 }) * slot_u,
                    (2.0 * slot_u).max(1.5),
                    (if mobile_mode { 4.5 } else { 5.0 }) * slot_u,
                    if in_cd { 1.0 } else { 0.0 },
                ),
            };

            let icon_changed = slot_nodes.last_icon_id != skill.icon_id;
            if icon_changed {
                if let Some(mut mat_mut) = slot_materials.get_mut(&slot_nodes.material_handle) {
                    mat_mut.params = next_slot_uniform;
                    mat_mut.icon = assets
                        .icons
                        .get(skill.icon_id.as_str())
                        .cloned()
                        .unwrap_or_else(|| assets.fallback_icon.clone());
                }
                slot_nodes.live_uniform.stage(next_slot_uniform);
                slot_nodes.last_uniform = next_slot_uniform;
                slot_nodes.last_icon_id = skill.icon_id.clone();
            } else if slot_nodes.last_uniform != next_slot_uniform {
                slot_nodes.last_uniform = next_slot_uniform;
                pending_hud_writes.push_slot(&slot_nodes.live_uniform, next_slot_uniform);
            }

            // Press feedback (translateY(2u) + scale(0.95))
            if let Ok((_, _, _, Some(mut xform))) = nodes.get_mut(slot_nodes.root) {
                let target_tx = if is_pressed {
                    Val2::px(0.0, 2.0 * slot_u)
                } else {
                    Val2::ZERO
                };
                let target_scale = if is_pressed {
                    Vec2::splat(if mobile_mode { 0.92 } else { 0.95 })
                } else {
                    Vec2::ONE
                };
                if xform.translation != target_tx || xform.scale != target_scale {
                    xform.translation = target_tx;
                    xform.scale = target_scale;
                }
            }

            // Cooldown countdown text
            if let Ok((mut cd_node, _, _, _)) = nodes.get_mut(slot_nodes.cd_text) {
                let want = if in_cd { Display::Flex } else { Display::None };
                if cd_node.display != want {
                    cd_node.display = want;
                }
            }
            if in_cd {
                let cd_str = format_cooldown_text(skill.cooldown_remaining);
                if cd_str != slot_nodes.last_cd_text {
                    slot_nodes.last_cd_text = cd_str.clone();
                    if let Ok((mut txt, _, _)) = texts.get_mut(slot_nodes.cd_text) {
                        txt.0 = cd_str;
                    }
                }
            }

            // Low-resource mana cost hint
            let show_cost = low_res && skill.mana_cost > 0.0;
            if let Ok((mut cost_node, _, _, _)) = nodes.get_mut(slot_nodes.cost_text) {
                let want = if show_cost {
                    Display::Flex
                } else {
                    Display::None
                };
                if cost_node.display != want {
                    cost_node.display = want;
                }
            }
            if show_cost {
                let cost_str = format!("{}", skill.mana_cost.round() as i32);
                if cost_str != slot_nodes.last_cost_text {
                    slot_nodes.last_cost_text = cost_str.clone();
                    if let Ok((mut txt, _, _)) = texts.get_mut(slot_nodes.cost_text) {
                        txt.0 = cost_str;
                    }
                }
            }

            // Buff stacks badge (e.g. QiBurstAttack 10x)
            let show_stacks = skill.stacks > 0;
            if let Ok((mut badge_node, Some(mut bg), _, _)) = nodes.get_mut(slot_nodes.stacks_badge)
            {
                let want = if show_stacks {
                    Display::Flex
                } else {
                    Display::None
                };
                if badge_node.display != want {
                    badge_node.display = want;
                }
                if bg.0 != accent {
                    bg.0 = accent;
                }
            }
            if show_stacks {
                let stacks_str = skill.stacks.to_string();
                if stacks_str != slot_nodes.last_stacks_text {
                    slot_nodes.last_stacks_text = stacks_str.clone();
                    if let Ok((mut txt, _, _)) = texts.get_mut(slot_nodes.stacks_text) {
                        txt.0 = stacks_str;
                    }
                }
            }

            // Keycap styling (highlight on pressed or active)
            let key_lit = is_pressed || skill.active;
            if let Ok((_, Some(mut bg), Some(mut border), _)) = nodes.get_mut(slot_nodes.keycap) {
                let target_bg = if key_lit {
                    let a = accent.to_srgba();
                    Color::srgb(
                        a.red * 0.48 + 0.09,
                        a.green * 0.48 + 0.10,
                        a.blue * 0.48 + 0.14,
                    )
                } else {
                    Color::srgb(0.11, 0.125, 0.17)
                };
                let target_border = BorderColor::all(if key_lit {
                    accent
                } else {
                    Color::srgba(1.0, 1.0, 1.0, 0.26)
                });
                if bg.0 != target_bg {
                    bg.0 = target_bg;
                }
                if *border != target_border {
                    *border = target_border;
                }
            }

            if doc_dirty {
                if slot_nodes.last_key_text != skill.key_label {
                    slot_nodes.last_key_text = skill.key_label.clone();
                    if let Ok((mut txt, _, _)) = texts.get_mut(slot_nodes.keycap_text) {
                        txt.0 = skill.key_label.clone();
                    }
                }
                let short = short_skill_label(&skill.row_name, &skill.display_name);
                if slot_nodes.last_name_text != short {
                    slot_nodes.last_name_text = short.to_string();
                    if let Ok((mut txt, _, _)) = texts.get_mut(slot_nodes.name_text) {
                        txt.0 = short.to_string();
                    }
                }
            }

            // Dim label during cooldown
            if let Ok((_, _, mut name_col)) = texts.get_mut(slot_nodes.name_text) {
                let target_col = if in_cd {
                    Color::srgba(0.714, 0.745, 0.816, 0.48)
                } else {
                    Color::srgba(0.886, 0.91, 0.957, 0.74)
                };
                if name_col.0 != target_col {
                    name_col.0 = target_col;
                }
            }
        }
    }

    // ---- E. Directional Damage Source Indicator ----
    let ind_count = doc.damage_indicators.len().min(MAX_DAMAGE_INDICATORS);
    if let Ok((mut dmg_node, _, _, _)) = nodes.get_mut(tree.dmg_node) {
        let want = if ind_count > 0 {
            Display::Flex
        } else {
            Display::None
        };
        if dmg_node.display != want {
            dmg_node.display = want;
        }
    }

    if ind_count > 0 {
        let ring_diam = (vp_size.x.min(vp_size.y) * 0.46).clamp(130.0, 440.0);
        let mut next_dmg = HudDamageIndicatorUniform {
            viewport_params: Vec4::new(vp_size.x, vp_size.y, ring_diam, ind_count as f32),
            ind_geom: [Vec4::ZERO; MAX_DAMAGE_INDICATORS],
            ind_vis: [Vec4::ZERO; MAX_DAMAGE_INDICATORS],
        };
        for (i, ind) in doc
            .damage_indicators
            .iter()
            .take(MAX_DAMAGE_INDICATORS)
            .enumerate()
        {
            let (alpha, radial_shift, edge_alpha, hot_flash) = compute_indicator_envelope(ind);
            next_dmg.ind_geom[i] = Vec4::new(
                ind.angle_deg.to_radians(),
                radial_shift,
                if ind.is_omnidirectional { 1.0 } else { 0.0 },
                0.0,
            );
            next_dmg.ind_vis[i] = Vec4::new(alpha, edge_alpha, hot_flash, ind.intensity);
        }
        if tree.last_dmg_uniform != next_dmg {
            tree.last_dmg_uniform = next_dmg;
            pending_hud_writes.push_damage(&tree.dmg_live_uniform, next_dmg);
        }
    }
}

fn apply_viewport_scale(
    tree: &PlayerHudTree,
    layout: &MobileHudLayout,
    is_narrow: bool,
    mobile_mode: bool,
    nodes: &mut Query<(
        &mut Node,
        Option<&mut BackgroundColor>,
        Option<&mut BorderColor>,
        Option<&mut UiTransform>,
    )>,
    texts: &mut Query<(&mut Text, &mut TextFont, &mut TextColor)>,
) {
    let u = layout.u;
    let cu = layout.ctrl_u;

    // Health anchor & card (Desktop: bottom-left; Mobile/Android: top-left)
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_anchor) {
        if mobile_mode {
            n.left = Val::Px(layout.health_left);
            n.top = Val::Px(layout.health_top);
            n.bottom = Val::Auto;
        } else {
            n.left = Val::Px(if is_narrow { 14.0 } else { 24.0 } * u);
            n.top = Val::Auto;
            n.bottom = Val::Px(if is_narrow { 126.0 } else { 22.0 } * u);
        }
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_card) {
        n.width = Val::Px(if mobile_mode {
            layout.health_width
        } else {
            268.0 * u
        });
        n.padding = UiRect::axes(Val::Px(14.0 * u), Val::Px(10.0 * u));
        n.border = UiRect::all(Val::Px((1.0 * u).max(1.0)));
        n.border_radius = BorderRadius {
            top_left: Val::Px(6.0 * u).into(),
            top_right: Val::Px(12.0 * u).into(),
            bottom_right: Val::Px(6.0 * u).into(),
            bottom_left: Val::Px(8.0 * u).into(),
        };
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_accent_strip) {
        n.top = Val::Px(8.0 * u);
        n.bottom = Val::Px(8.0 * u);
        n.width = Val::Px((2.5 * u).max(2.0));
        n.border_radius = BorderRadius::all(Val::Px(2.0 * u));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_header) {
        n.margin = UiRect::bottom(Val::Px(6.0 * u));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_tag) {
        n.column_gap = Val::Px(6.0 * u);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_diamond) {
        n.width = Val::Px(7.0 * u);
        n.height = Val::Px(7.0 * u);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_status_badge) {
        n.margin = UiRect::left(Val::Px(4.0 * u));
        n.padding = UiRect::axes(Val::Px(6.0 * u), Val::Px(1.5 * u));
        n.border_radius = BorderRadius::all(Val::Px(3.0 * u));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.health_numbers) {
        n.column_gap = Val::Px(3.0 * u);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.shield_section) {
        n.margin = UiRect::bottom(Val::Px(7.0 * u));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.shield_header) {
        n.margin = UiRect::bottom(Val::Px(4.0 * u));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.shield_bar_node) {
        n.height = Val::Px(7.5 * u);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.hp_bar_node) {
        n.height = Val::Px(11.0 * u);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.mp_row) {
        n.column_gap = Val::Px(8.0 * u);
        n.margin = UiRect::top(Val::Px(6.0 * u));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.mp_bar_node) {
        n.height = Val::Px((3.5 * u).max(2.0));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.mp_val_text) {
        n.min_width = Val::Px(24.0 * u);
    }

    let font_updates = [
        (tree.shield_label_text, 10.0),
        (tree.shield_status_text, 9.0),
        (tree.shield_val_text, 12.0),
        (tree.health_label, 11.0),
        (tree.health_status_text, 9.5),
        (tree.health_cur_text, 20.0),
        (tree.health_sep_text, 11.0),
        (tree.health_max_text, 12.0),
        (tree.mp_val_text, 10.0),
    ];
    for (ent, base_px) in font_updates {
        if let Ok((_, mut tf, _)) = texts.get_mut(ent) {
            let next = FontSize::Px(quantized_font_px(base_px, u));
            if tf.font_size != next {
                tf.font_size = next;
            }
        }
    }

    // Mobile-only touch controls (Joystick + Basic Attack + Dash + Defend)
    let mobile_disp = if mobile_mode {
        Display::Flex
    } else {
        Display::None
    };

    let joy_r = layout.joy_size * 0.5;
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.joy_pad) {
        n.display = mobile_disp;
        n.left = Val::Px(layout.joy_center.x - joy_r);
        n.top = Val::Px(layout.joy_center.y - joy_r);
        n.width = Val::Px(layout.joy_size);
        n.height = Val::Px(layout.joy_size);
        n.border = UiRect::all(Val::Px((1.5 * cu).max(1.0)));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.joy_inner_ring) {
        n.left = Val::Px(8.0 * cu);
        n.top = Val::Px(8.0 * cu);
        n.right = Val::Px(8.0 * cu);
        n.bottom = Val::Px(8.0 * cu);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.joy_axis_x) {
        n.left = Val::Px(18.0 * cu);
        n.right = Val::Px(18.0 * cu);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.joy_axis_y) {
        n.top = Val::Px(18.0 * cu);
        n.bottom = Val::Px(18.0 * cu);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.joy_knob) {
        n.width = Val::Px(layout.joy_knob_size);
        n.height = Val::Px(layout.joy_knob_size);
        n.border = UiRect::all(Val::Px((1.5 * cu).max(1.0)));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.joy_knob_dot) {
        let dot = (10.0 * cu).max(6.0);
        n.width = Val::Px(dot);
        n.height = Val::Px(dot);
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.joy_label) {
        n.bottom = Val::Px(-18.0 * cu);
    }

    let atk_r = layout.attack.size * 0.5;
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.attack_btn) {
        n.display = mobile_disp;
        n.left = Val::Px(layout.attack.center.x - atk_r);
        n.top = Val::Px(layout.attack.center.y - atk_r);
        n.width = Val::Px(layout.attack.size);
        n.height = Val::Px(layout.attack.size);
        n.border = UiRect::all(Val::Px((2.5 * cu).max(1.5)));
    }
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.attack_inner) {
        n.row_gap = Val::Px(2.0 * cu);
    }
    let dash_r = layout.dash.size * 0.5;
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.dash_btn) {
        n.display = mobile_disp;
        n.left = Val::Px(layout.dash.center.x - dash_r);
        n.top = Val::Px(layout.dash.center.y - dash_r);
        n.width = Val::Px(layout.dash.size);
        n.height = Val::Px(layout.dash.size);
        n.border = UiRect::all(Val::Px((1.5 * cu).max(1.0)));
    }
    let def_r = layout.defend.size * 0.5;
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.defend_btn) {
        n.display = mobile_disp;
        n.left = Val::Px(layout.defend.center.x - def_r);
        n.top = Val::Px(layout.defend.center.y - def_r);
        n.width = Val::Px(layout.defend.size);
        n.height = Val::Px(layout.defend.size);
        n.border = UiRect::all(Val::Px((1.5 * cu).max(1.0)));
    }

    for (ent, base_px) in [
        (tree.joy_label, 9.5),
        (tree.attack_title, 18.0),
        (tree.attack_sub, 9.0),
        (tree.dash_title, 13.0),
        (tree.dash_sub, 8.0),
        (tree.defend_title, 13.0),
        (tree.defend_sub, 8.0),
    ] {
        if let Ok((_, mut tf, _)) = texts.get_mut(ent) {
            let next = FontSize::Px(quantized_font_px(base_px, cu));
            if tf.font_size != next {
                tf.font_size = next;
            }
        }
    }

    // Skill bar & each slot (Desktop: bottom-center row; Mobile: bottom-right arc)
    if let Ok((mut n, _, _, _)) = nodes.get_mut(tree.skill_bar_anchor) {
        if mobile_mode {
            n.left = Val::Px(0.0);
            n.right = Val::Auto;
            n.top = Val::Px(0.0);
            n.bottom = Val::Auto;
            n.width = Val::Percent(100.0);
            n.height = Val::Percent(100.0);
        } else {
            n.left = Val::Px(0.0);
            n.right = Val::Px(0.0);
            n.top = Val::Auto;
            n.bottom = Val::Px(18.0 * u);
            n.width = Val::Auto;
            n.height = Val::Auto;
        }
    }
    if let Ok((mut n, Some(mut bg), _, _)) = nodes.get_mut(tree.skill_bar_row) {
        if mobile_mode {
            n.width = Val::Percent(100.0);
            n.height = Val::Percent(100.0);
            n.column_gap = Val::Px(0.0);
            n.padding = UiRect::ZERO;
            n.border_radius = BorderRadius::ZERO;
            bg.0 = Color::NONE;
        } else {
            n.width = Val::Auto;
            n.height = Val::Auto;
            n.column_gap = Val::Px(14.0 * u);
            n.padding = UiRect {
                left: Val::Px(14.0 * u),
                right: Val::Px(14.0 * u),
                top: Val::Px(6.0 * u),
                bottom: Val::Px(4.0 * u),
            };
            n.border_radius = BorderRadius::all(Val::Px(16.0 * u));
            bg.0 = Color::srgba(0.035, 0.043, 0.071, 0.34);
        }
    }

    let slot_u = if mobile_mode { cu } else { u };
    for (idx, slot) in tree.skill_slots.iter().enumerate() {
        let size = if mobile_mode {
            layout
                .skills
                .get(idx)
                .map_or((if slot.is_ultimate { 58.0 } else { 54.0 }) * cu, |b| b.size)
        } else {
            (if slot.is_ultimate { 66.0 } else { 62.0 }) * u
        };
        if let Ok((mut n, _, _, _)) = nodes.get_mut(slot.root) {
            if mobile_mode {
                let half = size * 0.5;
                let center = layout
                    .skills
                    .get(idx)
                    .map_or(Vec2::ZERO, |b| b.center);
                n.position_type = PositionType::Absolute;
                n.left = Val::Px(center.x - half);
                n.top = Val::Px(center.y - half);
                n.width = Val::Px(size);
            } else {
                n.position_type = PositionType::Relative;
                n.left = Val::Auto;
                n.top = Val::Auto;
                n.width = Val::Auto;
            }
        }
        if let Ok((mut n, _, _, _)) = nodes.get_mut(slot.ult_crown) {
            n.top = Val::Px((if mobile_mode { -6.5 } else { -7.0 }) * slot_u);
            n.width = Val::Px(14.0 * slot_u);
            n.height = Val::Px(4.0 * slot_u);
            n.border_radius = BorderRadius::all(Val::Px(2.0 * slot_u));
        }
        if let Ok((mut n, _, _, _)) = nodes.get_mut(slot.frame_wrap) {
            n.width = Val::Px(size);
            n.height = Val::Px(size);
        }
        if let Ok((mut n, _, _, _)) = nodes.get_mut(slot.cost_text) {
            n.right = Val::Px((if mobile_mode { 4.5 } else { 5.0 }) * slot_u);
            n.top = Val::Px((if mobile_mode { 3.5 } else { 4.0 }) * slot_u);
        }
        if let Ok((mut n, _, _, _)) = nodes.get_mut(slot.stacks_badge) {
            n.top = Val::Px((if mobile_mode { -4.5 } else { -5.0 }) * slot_u);
            n.right = Val::Px((if mobile_mode { -4.5 } else { -5.0 }) * slot_u);
            n.min_width = Val::Px((if mobile_mode { 19.0 } else { 20.0 }) * slot_u);
            n.height = Val::Px((if mobile_mode { 19.0 } else { 20.0 }) * slot_u);
            n.padding = UiRect::horizontal(Val::Px((if mobile_mode { 4.0 } else { 4.5 }) * slot_u));
            n.border = UiRect::all(Val::Px((1.5 * slot_u).max(1.0)));
        }
        if let Ok((mut n, _, _, _)) = nodes.get_mut(slot.keycap) {
            n.display = if mobile_mode {
                Display::None
            } else {
                Display::Flex
            };
            n.bottom = Val::Px(-9.0 * slot_u);
            n.min_width = Val::Px(21.0 * slot_u);
            n.height = Val::Px(18.0 * slot_u);
            n.padding = UiRect::horizontal(Val::Px(5.0 * slot_u));
            n.border = UiRect::all(Val::Px((1.0 * slot_u).max(1.0)));
            n.border_radius = BorderRadius::all(Val::Px(4.0 * slot_u));
        }
        if let Ok((mut n, _, _, _)) = nodes.get_mut(slot.name_text) {
            n.margin = UiRect::top(Val::Px((if mobile_mode { 4.0 } else { 13.0 }) * slot_u));
        }
        for (ent, base_px) in [
            (slot.cd_text, if mobile_mode { 17.5 } else { 19.0 }),
            (slot.cost_text, if mobile_mode { 9.5 } else { 10.0 }),
            (slot.stacks_text, if mobile_mode { 10.0 } else { 10.5 }),
            (slot.keycap_text, 10.5),
            (slot.name_text, if mobile_mode { 9.5 } else { 10.5 }),
        ] {
            if let Ok((_, mut tf, _)) = texts.get_mut(ent) {
                let next = FontSize::Px(quantized_font_px(base_px, slot_u));
                if tf.font_size != next {
                    tf.font_size = next;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_hud_layout_separates_top_left_health_bottom_left_stick_and_bottom_right_combat() {
        let make_skill = |slot: &str, key: &str, ult: bool| PiePlayerHudSkillDoc {
            slot: slot.into(),
            key_label: key.into(),
            row_name: String::new(),
            display_name: slot.into(),
            icon_id: String::new(),
            cooldown_remaining: 0.0,
            cooldown_total: 0.0,
            mana_cost: 0.0,
            can_afford: true,
            active: false,
            pressed: false,
            stacks: 0,
            is_ultimate: ult,
            accent_color: "#70b8ff".into(),
        };
        let skills = vec![
            make_skill("Slot1", "Q", false),
            make_skill("Slot2", "E", false),
            make_skill("Slot3", "F", false),
            make_skill("Slot_Ultimate", "R", true),
        ];

        for vp in [
            Vec2::new(1280.0, 720.0),
            Vec2::new(844.0, 390.0),
            Vec2::new(390.0, 844.0),
        ] {
            let layout = compute_mobile_hud_layout(vp, &skills);
            // Health is top-left
            assert!(layout.health_left < vp.x * 0.15);
            assert!(layout.health_top < vp.y * 0.15);
            // Joystick is bottom-left
            assert!(layout.joy_center.x < vp.x * 0.35);
            assert!(layout.joy_center.y > vp.y * 0.65);
            // Attack is bottom-right
            assert!(layout.attack.center.x > vp.x * 0.70);
            assert!(layout.attack.center.y > vp.y * 0.65);
            // Joystick does not overlap any combat button
            let joy_right = layout.joy_center.x + layout.joy_size * 0.5;
            for btn in layout
                .skills
                .iter()
                .chain([&layout.attack, &layout.dash, &layout.defend])
            {
                let btn_left = btn.center.x - btn.size * 0.5;
                assert!(
                    btn_left > joy_right + 10.0,
                    "overlap at vp={vp:?}: joy_right={joy_right}, btn_left={btn_left} ({})",
                    btn.key_code
                );
            }
            // All 4 skills do not overlap each other or attack button
            for i in 0..layout.skills.len() {
                let a = &layout.skills[i];
                let d_atk = a.center.distance(layout.attack.center);
                assert!(
                    d_atk > (a.size + layout.attack.size) * 0.5 + 8.0,
                    "skill {i} overlaps attack at vp={vp:?}"
                );
                for j in (i + 1)..layout.skills.len() {
                    let b = &layout.skills[j];
                    let d = a.center.distance(b.center);
                    assert!(
                        d > (a.size + b.size) * 0.5 + 4.0,
                        "skills {i} and {j} overlap at vp={vp:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn multi_touch_hud_handles_simultaneous_joystick_and_skill_buttons() {
        let skills = vec![PiePlayerHudSkillDoc {
            slot: "Slot1".into(),
            key_label: "Q".into(),
            row_name: String::new(),
            display_name: "DragonKick".into(),
            icon_id: "dragon_kick".into(),
            cooldown_remaining: 0.0,
            cooldown_total: 0.0,
            mana_cost: 0.0,
            can_afford: true,
            active: false,
            pressed: false,
            stacks: 0,
            is_ultimate: false,
            accent_color: "#ff6d2e".into(),
        }];
        let layout = compute_mobile_hud_layout(Vec2::new(844.0, 390.0), &skills);
        let mut input = HudVirtualInput::default();
        input.layout = Some(layout.clone());

        // Thumb #1 grabs joystick and pushes right-up
        assert!(input.handle_pointer_event(&PieHudPointerInput {
            pointer_id: 1,
            phase: "down".into(),
            x: layout.joy_center.x + 25.0,
            y: layout.joy_center.y - 25.0,
            viewport_w: 844.0,
            viewport_h: 390.0,
        }));
        assert!(input.is_joystick_active());
        assert!(input.move_axis.x > 0.5 && input.move_axis.y > 0.5);

        // Thumb #2 taps Basic Attack while thumb #1 holds joystick
        assert!(input.handle_pointer_event(&PieHudPointerInput {
            pointer_id: 2,
            phase: "down".into(),
            x: layout.attack.center.x,
            y: layout.attack.center.y,
            viewport_w: 844.0,
            viewport_h: 390.0,
        }));
        assert!(input.is_key_down("MouseLeft"));

        // Thumb #3 taps Skill Q simultaneously
        assert!(input.handle_pointer_event(&PieHudPointerInput {
            pointer_id: 3,
            phase: "down".into(),
            x: layout.skills[0].center.x,
            y: layout.skills[0].center.y,
            viewport_w: 844.0,
            viewport_h: 390.0,
        }));
        assert!(input.is_key_down("KeyQ"));
        assert!(input.is_joystick_active());

        // Releasing attack leaves joystick and Q intact
        assert!(input.handle_pointer_event(&PieHudPointerInput {
            pointer_id: 2,
            phase: "up".into(),
            x: layout.attack.center.x,
            y: layout.attack.center.y,
            viewport_w: 844.0,
            viewport_h: 390.0,
        }));
        assert!(!input.is_key_down("MouseLeft"));
        assert!(input.is_key_down("KeyQ"));
        assert!(input.is_joystick_active());

        // release_all_pointers cleanly resets everything
        input.release_all_pointers();
        assert!(!input.is_joystick_active());
        assert_eq!(input.move_axis, Vec2::ZERO);
        assert!(!input.is_key_down("KeyQ"));
    }

    #[test]
    fn hud_scale_clamps_smoothly_across_viewports() {
        assert!((compute_hud_scale(1280.0, 720.0) - 1.0).abs() < 1e-5);
        assert!((compute_hud_scale(640.0, 360.0) - 0.5).abs() < 1e-5);
        assert!((compute_hud_scale(320.0, 320.0) - 0.44).abs() < 1e-5);
        assert!((compute_hud_scale(2560.0, 1440.0) - 1.35).abs() < 1e-5);
    }

    #[test]
    fn cooldown_formatting_never_displays_zero_point_zero_while_positive() {
        assert_eq!(format_cooldown_text(0.01), "0.1");
        assert_eq!(format_cooldown_text(0.18), "0.2");
        assert_eq!(format_cooldown_text(2.34), "2.4");
        assert_eq!(format_cooldown_text(10.0), "10");
        assert_eq!(format_cooldown_text(12.2), "13");
    }

    #[test]
    fn damage_indicator_envelope_pops_in_and_fades_out() {
        let fresh = PiePlayerHudDamageIndicatorDoc {
            id: 1,
            angle_deg: 45.0,
            age_sec: 0.09,
            duration_sec: 1.25,
            intensity: 0.85,
            hit_count: 1,
            is_omnidirectional: false,
        };
        let (alpha_fresh, _, edge_fresh, hot_fresh) = compute_indicator_envelope(&fresh);
        assert!(alpha_fresh > 0.85);
        assert!(edge_fresh > 0.05);
        assert!(hot_fresh > 0.2);

        let expired = PiePlayerHudDamageIndicatorDoc {
            age_sec: 1.25,
            ..fresh
        };
        let (alpha_exp, _, edge_exp, hot_exp) = compute_indicator_envelope(&expired);
        assert!(alpha_exp < 1e-4);
        assert!(edge_exp < 1e-4);
        assert!(hot_exp < 1e-4);
    }

    #[test]
    fn embedded_hud_assets_decode_cleanly() {
        for bytes in [
            ICON_DRAGON_KICK_BYTES,
            ICON_QI_BURST_BYTES,
            ICON_JUMP_SLAM_BYTES,
            ICON_BLACK_HOLE_BYTES,
        ] {
            let img = decode_embedded_png(bytes);
            assert_eq!(img.width(), 256);
            assert_eq!(img.height(), 256);
        }
        assert!(FONT_MEDIUM_BYTES.len() > 4096);
        assert!(FONT_BOLD_BYTES.len() > 4096);
    }

    #[test]
    fn embedded_hud_wesl_shaders_compile_cleanly() {
        use bevy::shader::{Shader, ShaderCache, ShaderCacheSource, ValidateShader};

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
        let ui_vo_id = AssetId::<Shader>::Uuid {
            uuid: bevy::asset::uuid::Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_0001),
        };
        let ui_vo_src = r#"
struct UiVertexOutput {
    @location(0) uv: vec2<f32>,
    @location(1) border_widths: vec4<f32>,
    @location(2) border_radius_x: vec4<f32>,
    @location(3) border_radius_y: vec4<f32>,
    @location(4) @interpolate(flat) size: vec2<f32>,
    @builtin(position) position: vec4<f32>,
};
"#;
        cache.set_shader(
            ui_vo_id,
            Shader::from_wesl(ui_vo_src, "embedded://bevy_ui_render/ui_vertex_output.wesl"),
        );

        let shaders = [
            (
                0x1111_2222_3333_4444_5555_6666_7777_0002u128,
                include_str!("shaders/hud_health_bar.wesl"),
                SHADER_HEALTH_BAR_PATH,
            ),
            (
                0x1111_2222_3333_4444_5555_6666_7777_0003u128,
                include_str!("shaders/hud_skill_slot.wesl"),
                SHADER_SKILL_SLOT_PATH,
            ),
            (
                0x1111_2222_3333_4444_5555_6666_7777_0004u128,
                include_str!("shaders/hud_damage_indicator.wesl"),
                SHADER_DAMAGE_IND_PATH,
            ),
        ];

        for (uuid, src, path) in shaders {
            let id = AssetId::<Shader>::Uuid {
                uuid: bevy::asset::uuid::Uuid::from_u128(uuid),
            };
            cache.set_shader(id, Shader::from_wesl(src, path));
            let wgsl = cache
                .get(0, id, &[])
                .unwrap_or_else(|e| panic!("{path} failed WESL compile: {e:?}"));
            assert!(
                wgsl.contains("fn fragment("),
                "{path} compiled WGSL missing fragment entry"
            );
        }
    }

    #[test]
    fn desktop_hud_spawns_bottom_left_health_and_bottom_center_skill_slots_and_roundtrips_mobile_mode()
    {
        let make_skill = |slot: &str, key: &str, ult: bool| PiePlayerHudSkillDoc {
            slot: slot.into(),
            key_label: key.into(),
            row_name: String::new(),
            display_name: slot.into(),
            icon_id: String::new(),
            cooldown_remaining: 0.0,
            cooldown_total: 0.0,
            mana_cost: 0.0,
            can_afford: true,
            active: false,
            pressed: false,
            stacks: 0,
            is_ultimate: ult,
            accent_color: "#70b8ff".into(),
        };
        let skills = vec![
            make_skill("Slot1", "Q", false),
            make_skill("Slot2", "E", false),
            make_skill("Slot3", "F", false),
            make_skill("Slot_Ultimate", "R", true),
        ];

        let mut world = World::new();
        world.init_resource::<Assets<HudBarMaterial>>();
        world.init_resource::<Assets<HudSkillSlotMaterial>>();
        world.init_resource::<Assets<HudDamageIndicatorMaterial>>();
        let camera = world.spawn_empty().id();
        let assets = PlayerHudAssets {
            font_medium: Handle::default(),
            font_bold: Handle::default(),
            icons: HashMap::new(),
            fallback_icon: Handle::default(),
        };

        let vp = Vec2::new(1280.0, 720.0);
        let layout = compute_mobile_hud_layout(vp, &skills);
        let is_narrow = false;

        // 1. Spawn directly in desktop mode (mobile_mode = false)
        let mut tree = {
            let mut bar_materials = Assets::<HudBarMaterial>::default();
            let mut dmg_materials = Assets::<HudDamageIndicatorMaterial>::default();
            let mut slot_materials = Assets::<HudSkillSlotMaterial>::default();
            let mut commands = world.commands();
            let mut tree = spawn_hud_tree(
                &mut commands,
                camera,
                &assets,
                &mut bar_materials,
                &mut dmg_materials,
                &layout,
                is_narrow,
                false,
            );
            for (idx, skill) in skills.iter().enumerate() {
                let slot_nodes = spawn_skill_slot_nodes(
                    &mut commands,
                    tree.skill_bar_row,
                    skill,
                    &layout.skills[idx],
                    &assets,
                    &mut slot_materials,
                    layout.u,
                    false,
                );
                tree.skill_slots.push(slot_nodes);
            }
            tree
        };
        world.flush();

        // Verify spawned desktop layout even before apply_viewport_scale runs
        let assert_desktop = |world: &World, tree: &PlayerHudTree| {
            let health_anchor = world.get::<Node>(tree.health_anchor).unwrap();
            assert_eq!(health_anchor.left, Val::Px(24.0));
            assert_eq!(health_anchor.top, Val::Auto);
            assert_eq!(health_anchor.bottom, Val::Px(22.0));

            for mobile_ent in [tree.joy_pad, tree.attack_btn, tree.dash_btn, tree.defend_btn] {
                assert_eq!(world.get::<Node>(mobile_ent).unwrap().display, Display::None);
            }

            let bar_anchor = world.get::<Node>(tree.skill_bar_anchor).unwrap();
            assert_eq!(bar_anchor.left, Val::Px(0.0));
            assert_eq!(bar_anchor.right, Val::Px(0.0));
            assert_eq!(bar_anchor.top, Val::Auto);
            assert_eq!(bar_anchor.bottom, Val::Px(18.0));
            assert_eq!(bar_anchor.width, Val::Auto);
            assert_eq!(bar_anchor.height, Val::Auto);

            let bar_row = world.get::<Node>(tree.skill_bar_row).unwrap();
            assert_eq!(bar_row.width, Val::Auto);
            assert_eq!(bar_row.height, Val::Auto);
            assert_ne!(world.get::<BackgroundColor>(tree.skill_bar_row).unwrap().0, Color::NONE);

            assert_eq!(tree.skill_slots.len(), 4);
            for (idx, slot) in tree.skill_slots.iter().enumerate() {
                let root = world.get::<Node>(slot.root).unwrap();
                assert_eq!(root.position_type, PositionType::Relative);
                assert_eq!(root.left, Val::Auto);
                assert_eq!(root.top, Val::Auto);
                assert_eq!(root.width, Val::Auto);

                let frame = world.get::<Node>(slot.frame_wrap).unwrap();
                let expected = if idx == 3 { 66.0 } else { 62.0 };
                assert_eq!(frame.width, Val::Px(expected));
                assert_eq!(frame.height, Val::Px(expected));

                let keycap = world.get::<Node>(slot.keycap).unwrap();
                assert_eq!(keycap.display, Display::Flex);
            }
        };

        assert_desktop(&world, &tree);

        // Helper to invoke apply_viewport_scale against the real World
        let run_scale = |world: &mut World, tree: &PlayerHudTree, mobile_mode: bool| {
            let mut state = bevy::ecs::system::SystemState::<(
                Query<(
                    &mut Node,
                    Option<&mut BackgroundColor>,
                    Option<&mut BorderColor>,
                    Option<&mut UiTransform>,
                )>,
                Query<(&mut Text, &mut TextFont, &mut TextColor)>,
            )>::new(world);
            let (mut nodes, mut texts) = state.get_mut(world).unwrap();
            apply_viewport_scale(tree, &layout, is_narrow, mobile_mode, &mut nodes, &mut texts);
            state.apply(world);
        };

        // 2. Switch to Mobile / Android mode
        run_scale(&mut world, &tree, true);
        {
            let health_anchor = world.get::<Node>(tree.health_anchor).unwrap();
            assert_eq!(health_anchor.top, Val::Px(layout.health_top));
            assert_eq!(health_anchor.bottom, Val::Auto);
            for mobile_ent in [tree.joy_pad, tree.attack_btn, tree.dash_btn, tree.defend_btn] {
                assert_eq!(world.get::<Node>(mobile_ent).unwrap().display, Display::Flex);
            }
            for slot in &tree.skill_slots {
                assert_eq!(
                    world.get::<Node>(slot.root).unwrap().position_type,
                    PositionType::Absolute
                );
                assert_eq!(world.get::<Node>(slot.keycap).unwrap().display, Display::None);
            }
        }

        // 3. Switch back to Desktop keyboard/mouse mode
        run_scale(&mut world, &tree, false);
        assert_desktop(&world, &tree);

        // Verify PiePlayerHudRuntime non-Android defaults & mode transitions
        let mut rt = PiePlayerHudRuntime::default();
        if !cfg!(target_os = "android") {
            assert!(!rt.is_mobile_mode());
            rt.set_mobile_mode(true);
            assert!(rt.is_mobile_mode());
            assert!(rt.doc_dirty);
            rt.doc_dirty = false;
            rt.set_mobile_mode(false);
            assert!(!rt.is_mobile_mode());
            assert!(rt.doc_dirty);
        }
        tree.layout_dirty = false;
    }
}
