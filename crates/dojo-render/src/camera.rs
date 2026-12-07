use bevy::{
    core_pipeline::{
        bloom::{Bloom, BloomCompositeMode, BloomPrefilter},
        prepass::DepthPrepass,
        tonemapping::Tonemapping,
    },
    input::mouse::{MouseMotion, MouseWheel},
    pbr::{DistanceFog, FogFalloff},
    prelude::*,
    render::view::RenderLayers,
    transform::TransformSystem,
};
use dojo_schema::{parse_hex_color_srgb, SkyPreset, WorldSettingsDoc};

#[derive(Component, Debug, Clone)]
pub struct DojoOrbitCamera {
    pub target: Vec3,
    pub yaw: f32,
    pub pitch: f32,
    pub distance: f32,
    pub min_distance: f32,
    pub max_distance: f32,
    /// When false, mouse/wheel input is fed exclusively via `RuntimeCommand` (Browser WASM Editor mode).
    pub accept_native_input: bool,
}

impl Default for DojoOrbitCamera {
    fn default() -> Self {
        Self {
            target: Vec3::new(0.0, 1.0, 0.0),
            yaw: 0.62,
            pitch: 0.36,
            distance: 11.5,
            min_distance: 1.0,
            max_distance: 140.0,
            accept_native_input: true,
        }
    }
}

impl DojoOrbitCamera {
    pub fn compute_transform(&self) -> Transform {
        let pitch = self.pitch.clamp(-1.48, 1.48);
        let dist = self.distance.clamp(self.min_distance, self.max_distance);
        let cp = pitch.cos();
        let offset = Vec3::new(
            self.yaw.sin() * cp * dist,
            pitch.sin() * dist,
            self.yaw.cos() * cp * dist,
        );
        Transform::from_translation(self.target + offset).looking_at(self.target, Vec3::Y)
    }

    pub fn orbit(&mut self, delta_yaw: f32, delta_pitch: f32) {
        self.yaw += delta_yaw;
        self.pitch = (self.pitch + delta_pitch).clamp(-1.48, 1.48);
    }

    pub fn pan(&mut self, delta_x: f32, delta_y: f32) {
        let tr = self.compute_transform();
        let right = tr.right().as_vec3();
        let up = tr.up().as_vec3();
        let scale = self.distance * 0.0016;
        self.target += (-right * delta_x + up * delta_y) * scale;
    }

    pub fn zoom(&mut self, delta: f32) {
        let factor = (1.0 + delta * 0.0015).clamp(0.75, 1.35);
        self.distance = (self.distance * factor).clamp(self.min_distance, self.max_distance);
    }

    pub fn reset(&mut self) {
        self.target = Vec3::new(0.0, 1.0, 0.0);
        self.yaw = 0.62;
        self.pitch = 0.36;
        self.distance = 11.5;
    }
}

/// Pre-exposure scale matching Three.js `ACESFilmicToneMapping` (`toneMappingExposure / 0.6`).
/// Three.js multiplies every linear pixel by `1.08 / 0.6 = 1.80` before Stephen Hill's ACES curve,
/// whereas Bevy 0.15 `Tonemapping::AcesFitted` uses `1.0×`.
pub const DOJO_ACES_PRE_EXPOSURE: f32 = 1.08 / 0.6;

/// Converts an sRGB `[r, g, b]` color to linear space and scales it by `DOJO_ACES_PRE_EXPOSURE`
/// so Bevy `DistanceFog` and camera `ClearColor` match Three.js ACES brightness 1:1.
pub fn srgb_to_aces_pre_exposed_color(rgb: [f32; 3]) -> Color {
    let lin = Color::srgb(rgb[0], rgb[1], rgb[2]).to_linear();
    Color::linear_rgb(
        lin.red * DOJO_ACES_PRE_EXPOSURE,
        lin.green * DOJO_ACES_PRE_EXPOSURE,
        lin.blue * DOJO_ACES_PRE_EXPOSURE,
    )
}

/// Applies or removes Bevy `DistanceFog` on a camera entity to match `WorldSettingsDoc` 1:1 with Three.js.
pub fn apply_world_fog_to_camera(
    commands: &mut Commands,
    camera_entity: Entity,
    world_settings: &WorldSettingsDoc,
) {
    if world_settings.fog_enabled && world_settings.sky_preset != SkyPreset::Studio {
        let rgb = parse_hex_color_srgb(&world_settings.fog_color, [0.753, 0.839, 0.933]);
        let start = world_settings.fog_near.max(0.1);
        let end = world_settings.fog_far.max(start + 1.0);
        commands.entity(camera_entity).insert(DistanceFog {
            color: srgb_to_aces_pre_exposed_color(rgb),
            falloff: FogFalloff::Linear { start, end },
            ..default()
        });
    } else {
        commands.entity(camera_entity).remove::<DistanceFog>();
    }
}

/// Spawns a Dojo HDR Camera configured with selective Jimenez Bloom (threshold 2.35), ACES Tonemapping,
/// and native `DepthPrepass` (for soft particles & intersection glow).
pub fn spawn_dojo_camera(
    commands: &mut Commands,
    orbit: DojoOrbitCamera,
    layers: RenderLayers,
    clear_color: Color,
    is_active: bool,
) -> Entity {
    spawn_dojo_camera_with_projection(
        commands,
        orbit,
        layers,
        clear_color,
        is_active,
        PerspectiveProjection {
            fov: 48.0_f32.to_radians(),
            near: 0.1,
            far: 500.0,
            ..default()
        },
    )
}

pub fn spawn_dojo_camera_with_projection(
    commands: &mut Commands,
    orbit: DojoOrbitCamera,
    layers: RenderLayers,
    clear_color: Color,
    is_active: bool,
    projection: PerspectiveProjection,
) -> Entity {
    let transform = orbit.compute_transform();
    commands
        .spawn((
            Camera3d {
                screen_space_specular_transmission_steps: 1,
                ..default()
            },
            Camera {
                hdr: true,
                is_active,
                clear_color: ClearColorConfig::Custom(clear_color),
                ..default()
            },
            Projection::Perspective(projection),
            Tonemapping::AcesFitted,
            Bloom {
                intensity: 0.20,
                low_frequency_boost: 0.35,
                low_frequency_boost_curvature: 0.55,
                high_pass_frequency: 1.0,
                prefilter: BloomPrefilter {
                    threshold: 2.35,
                    threshold_softness: 0.35,
                },
                composite_mode: BloomCompositeMode::Additive,
                ..default()
            },
            DepthPrepass,
            transform,
            orbit,
            layers,
        ))
        .id()
}

/// Publishes orbit changes after simulation and before any viewport copies the camera pose.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct OrbitCameraTransformSync;

pub struct DojoCameraPlugin;

impl Plugin for DojoCameraPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(Update, drive_native_orbit_camera)
            .add_systems(
                PostUpdate,
                sync_orbit_camera_transform
                    .in_set(OrbitCameraTransformSync)
                    .before(TransformSystem::TransformPropagate),
            );
    }
}

fn drive_native_orbit_camera(
    buttons: Res<ButtonInput<MouseButton>>,
    mut motion_evr: EventReader<MouseMotion>,
    mut wheel_evr: EventReader<MouseWheel>,
    mut query: Query<(&Camera, &mut DojoOrbitCamera)>,
) {
    let mut delta = Vec2::ZERO;
    for ev in motion_evr.read() {
        delta += ev.delta;
    }
    let mut scroll = 0.0_f32;
    for ev in wheel_evr.read() {
        scroll += ev.y;
    }

    for (cam, mut orbit) in &mut query {
        if !cam.is_active || !orbit.accept_native_input {
            continue;
        }
        if buttons.pressed(MouseButton::Right) || buttons.pressed(MouseButton::Left) {
            orbit.orbit(-delta.x * 0.0055, delta.y * 0.0055);
        } else if buttons.pressed(MouseButton::Middle) {
            orbit.pan(delta.x, delta.y);
        }
        if scroll.abs() > 0.0001 {
            orbit.zoom(-scroll * 45.0);
        }
    }
}

fn sync_orbit_camera_transform(
    mut query: Query<(&DojoOrbitCamera, &mut Transform), Changed<DojoOrbitCamera>>,
) {
    for (orbit, mut tr) in &mut query {
        *tr = orbit.compute_transform();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{lfp_style::LfpEnvironmentLighting, procedural_sky::sky_uniform_for_preset};

    #[test]
    fn orbit_target_reaches_render_and_overlay_transforms_in_the_same_frame() {
        #[derive(Component)]
        struct Overlay;

        let mut app = App::new();
        app.add_plugins((bevy::transform::TransformPlugin, DojoCameraPlugin))
            .init_resource::<ButtonInput<MouseButton>>()
            .add_event::<MouseMotion>()
            .add_event::<MouseWheel>()
            .add_systems(Update, |mut orbits: Query<&mut DojoOrbitCamera>| {
                for mut orbit in &mut orbits {
                    orbit.target += Vec3::new(0.5, 0.25, 1.0);
                }
            })
            .add_systems(
                PostUpdate,
                (|source: Query<&Transform, (With<DojoOrbitCamera>, Without<Overlay>)>,
                  mut overlays: Query<&mut Transform, With<Overlay>>| {
                    *overlays.single_mut() = *source.single();
                })
                .after(OrbitCameraTransformSync)
                .before(TransformSystem::TransformPropagate),
            );

        let orbit = DojoOrbitCamera::default();
        let initial_translation = orbit.compute_transform().translation;
        let camera = app.world_mut().spawn((orbit, Transform::default())).id();
        let overlay = app.world_mut().spawn((Overlay, Transform::default())).id();
        for frame in 1..=3 {
            app.update();
            let expected = initial_translation + Vec3::new(0.5, 0.25, 1.0) * frame as f32;
            for entity in [camera, overlay] {
                let position = app
                    .world()
                    .get::<GlobalTransform>(entity)
                    .unwrap()
                    .translation();
                assert!(
                    position.abs_diff_eq(expected, 1e-5),
                    "frame {frame}: {position:?} != {expected:?}"
                );
            }
        }
    }

    #[test]
    fn aces_pre_exposure_matches_threejs_ratio() {
        assert!((DOJO_ACES_PRE_EXPOSURE - 1.8).abs() < 1e-5);
        let env = LfpEnvironmentLighting::default();
        assert!((env.exposure_scale - DOJO_ACES_PRE_EXPOSURE).abs() < 1e-5);
        let sky = sky_uniform_for_preset(SkyPreset::Daylight);
        assert!((sky.sun_color.w - DOJO_ACES_PRE_EXPOSURE).abs() < 1e-5);

        let raw = Color::srgb(0.753, 0.839, 0.933).to_linear();
        let scaled = srgb_to_aces_pre_exposed_color([0.753, 0.839, 0.933]).to_linear();
        assert!((scaled.red - raw.red * DOJO_ACES_PRE_EXPOSURE).abs() < 1e-5);
        assert!((scaled.green - raw.green * DOJO_ACES_PRE_EXPOSURE).abs() < 1e-5);
        assert!((scaled.blue - raw.blue * DOJO_ACES_PRE_EXPOSURE).abs() < 1e-5);
    }
}
