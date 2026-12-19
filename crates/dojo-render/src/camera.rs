use bevy::{
    camera::{visibility::RenderLayers, CameraOutputMode, Hdr, MsaaWriteback},
    core_pipeline::prepass::DepthPrepass,
    input::mouse::{MouseMotion, MouseWheel},
    light::{cluster::ClusterConfig, ShadowFilteringMethod},
    pbr::{DistanceFog, FogFalloff, ScreenSpaceTransmission},
    post_process::bloom::{Bloom, BloomCompositeMode, BloomPrefilter},
    prelude::*,
    render::{render_resource::BlendState, view::Tonemapping},
    transform::TransformSystems,
};
use dojo_schema::{parse_hex_color_srgb, SkyPreset, WorldSettingsDoc};

#[derive(Component, Debug, Clone)]
pub struct DojoOrbitCamera {
    pub target: Vec3,
    pub yaw: f32,
    /// Radians. Positive values look down at the target.
    pub pitch: f32,
    pub distance: f32,
    pub min_distance: f32,
    pub max_distance: f32,
    /// When false, mouse/wheel input is fed exclusively via `RuntimeCommand` (Browser WASM Editor mode).
    pub accept_native_input: bool,
    /// Keep `pitch` fixed. Yaw orbit and dolly still apply, and dolly is a hard clamp
    /// to `min_distance`..=`max_distance` (play-mode follow cameras).
    pub lock_pitch: bool,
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
            lock_pitch: false,
        }
    }
}

const CAMERA_PITCH_LIMIT: f32 = 1.48;
const EDITOR_FLY_SPEED: f32 = 8.0; // meters per second

impl DojoOrbitCamera {
    fn forward(&self) -> Vec3 {
        let (sin_yaw, cos_yaw) = self.yaw.sin_cos();
        let (sin_pitch, cos_pitch) = self
            .pitch
            .clamp(-CAMERA_PITCH_LIMIT, CAMERA_PITCH_LIMIT)
            .sin_cos();
        Vec3::new(-sin_yaw * cos_pitch, -sin_pitch, -cos_yaw * cos_pitch)
    }

    pub fn compute_transform(&self) -> Transform {
        let forward = self.forward();
        // A surface-anchored pivot can be closer or farther than the usual dolly bounds.
        Transform::from_translation(self.target - forward * self.distance)
            .looking_to(forward, Vec3::Y)
    }

    pub fn orbit(&mut self, delta_yaw: f32, delta_pitch: f32) {
        self.yaw += delta_yaw;
        if self.lock_pitch {
            return;
        }
        self.pitch = (self.pitch + delta_pitch).clamp(-CAMERA_PITCH_LIMIT, CAMERA_PITCH_LIMIT);
    }

    /// Look around from the current eye rather than orbiting the target.
    pub fn look(&mut self, delta_yaw: f32, delta_pitch: f32) {
        let eye = self.target - self.forward() * self.distance;
        self.orbit(delta_yaw, delta_pitch);
        self.target = eye + self.forward() * self.distance;
    }

    /// X is right, Y is world up, Z is forward. LMB movement ignores view pitch.
    pub fn fly(&mut self, direction: Vec3, level_forward: bool, dt: f32) {
        let (sin_yaw, cos_yaw) = self.yaw.sin_cos();
        let heading = Vec3::new(-sin_yaw, 0.0, -cos_yaw);
        let forward = if level_forward {
            heading
        } else {
            self.forward()
        };
        let offset =
            heading.cross(Vec3::Y) * direction.x + Vec3::Y * direction.y + forward * direction.z;
        self.target += offset.normalize_or_zero() * (EDITOR_FLY_SPEED * dt);
    }

    pub fn pan(&mut self, delta_x: f32, delta_y: f32) {
        let tr = self.compute_transform();
        let right = tr.right().as_vec3();
        let up = tr.up().as_vec3();
        let scale = self.distance * 0.0016;
        self.target += (-right * delta_x + up * delta_y) * scale;
    }

    /// Move by screen pixels, then project the pivot along the panned view's center ray.
    /// Re-anchoring changes only the pivot depth, not the eye or viewing direction.
    pub fn pan_pixels_to_surface(
        &mut self,
        delta: Vec2,
        viewport_height: f32,
        vertical_fov: f32,
        surface_distance: impl FnOnce(Ray3d) -> Option<f32>,
    ) {
        if delta == Vec2::ZERO {
            return;
        }
        let view = self.compute_transform();
        let units_per_pixel = 2.0 * self.distance * (vertical_fov * 0.5).tan() / viewport_height;
        let offset =
            (-view.right().as_vec3() * delta.x + view.up().as_vec3() * delta.y) * units_per_pixel;
        self.target += offset;
        let ray = Ray3d::new(view.translation + offset, view.forward());
        if let Some(depth) = surface_distance(ray) {
            self.target = ray.get_point(depth);
            self.distance = depth;
        }
    }

    pub fn zoom(&mut self, delta: f32) {
        if self.lock_pitch {
            // A typical browser notch is ~140 delta units and moves about one meter,
            // so a short 16–24 m arm can stop between the ends.
            let next = self.distance + delta * 0.007;
            self.distance = next.clamp(self.min_distance, self.max_distance);
            return;
        }
        let factor = (1.0 + delta * 0.0015).clamp(0.75, 1.35);
        let distance = self.distance;
        self.distance = (distance * factor).clamp(
            self.min_distance.min(distance),
            self.max_distance.max(distance),
        );
    }

    pub fn reset(&mut self) {
        if self.lock_pitch {
            self.distance = self.distance.clamp(self.min_distance, self.max_distance);
            return;
        }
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
        let fog = DistanceFog {
            color: srgb_to_aces_pre_exposed_color(rgb),
            falloff: FogFalloff::Linear { start, end },
            ..default()
        };
        commands.entity(camera_entity).insert((fog.clone(), crate::render_features::AuthoredFog(Some(fog))));
    } else {
        commands.entity(camera_entity).remove::<DistanceFog>().insert(crate::render_features::AuthoredFog(None));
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
    let shadow_filter = if cfg!(target_os = "android") {
        ShadowFilteringMethod::Hardware2x2
    } else {
        ShadowFilteringMethod::Gaussian
    };
    let transform = orbit.compute_transform();
    commands
        .spawn((
            Camera3d::default(),
            crate::render_features::RenderFeatureCamera { overlay: false },
            // 1024 clusters (12 Z slices) is 4x lighter than Bevy's 4096 default while
            // remaining visually identical with Dojo's <=16 active point light budget.
            ClusterConfig::FixedZ {
                total: 1024,
                z_slices: 12,
                z_config: default(),
                dynamic_resizing: true,
            },
            shadow_filter,
            Msaa::Off,
            Hdr,
            ScreenSpaceTransmission::default(),
            Camera {
                is_active,
                clear_color: ClearColorConfig::Custom(clear_color),
                ..default()
            },
            Projection::Perspective(projection),
            Tonemapping::AcesFitted,
            dojo_bloom(),
            DepthPrepass,
            transform,
            orbit,
            layers,
        ))
        .id()
}

pub(crate) fn dojo_bloom() -> Bloom {
    Bloom {
        intensity: 0.20,
        low_frequency_boost: 0.35,
        low_frequency_boost_curvature: 0.55,
        high_pass_frequency: 1.0,
        prefilter: BloomPrefilter { threshold: 2.35, threshold_softness: 0.35 },
        composite_mode: BloomCompositeMode::Additive,
        max_mip_dimension: 128,
        ..default()
    }
}

/// Spawns an always-on-top overlay camera that composites unlit handle/debug geometry over the
/// camera rendering the same target at `order - 1`.
///
/// The overlay gets its own depth buffer, so its content is never occluded by world meshes, which
/// is what a depth-tested debug line on a shared camera can never guarantee. Keep the overlay
/// transform/projection in sync with its source camera every frame (see
/// `dojo_runtime::reconcile_active_viewport_cameras`), and keep it inactive while the viewport is
/// not showing.
pub fn spawn_dojo_overlay_camera(
    commands: &mut Commands,
    transform: Transform,
    projection: PerspectiveProjection,
    layers: RenderLayers,
    order: isize,
    is_active: bool,
) -> Entity {
    commands
        .spawn((
            Camera3d::default(),
            crate::render_features::RenderFeatureCamera { overlay: true },
            ShadowFilteringMethod::Gaussian,
            Msaa::Off,
            Camera {
                order,
                is_active,
                // Composite over the already tone-mapped world output; don't run the world
                // camera's ACES curve over the handles or its previous camera output again.
                clear_color: ClearColorConfig::Custom(Color::NONE),
                msaa_writeback: MsaaWriteback::Off,
                output_mode: CameraOutputMode::Write {
                    blend_state: Some(BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    clear_color: ClearColorConfig::None,
                },
                ..default()
            },
            Tonemapping::None,
            // Minimize clustering for the unlit overlay. In Bevy 0.20 the GPU cluster pass
            // allocates a texture even for `None` (zero dimensions).
            ClusterConfig::Single,
            Projection::Perspective(projection),
            transform,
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
                    .before(TransformSystems::Propagate),
            );
    }
}

fn drive_native_orbit_camera(
    buttons: Res<ButtonInput<MouseButton>>,
    mut motion_evr: MessageReader<MouseMotion>,
    mut wheel_evr: MessageReader<MouseWheel>,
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
    fn shared_cameras_use_gaussian_shadow_filtering() {
        let mut app = App::new();
        app.add_systems(Startup, |mut commands: Commands| {
            spawn_dojo_camera(
                &mut commands, DojoOrbitCamera::default(), RenderLayers::default(), Color::BLACK, true,
            );
            spawn_dojo_camera_with_projection(
                &mut commands, DojoOrbitCamera::default(), RenderLayers::default(), Color::BLACK,
                true, PerspectiveProjection::default(),
            );
            spawn_dojo_overlay_camera(
                &mut commands, Transform::default(), PerspectiveProjection::default(),
                RenderLayers::default(), 1, true,
            );
        });
        app.update();
        let mut cameras = app.world_mut().query_filtered::<&ShadowFilteringMethod, With<Camera3d>>();
        let filters: Vec<_> = cameras.iter(app.world()).collect();
        assert_eq!(filters.len(), 3);
        assert!(filters.iter().all(|f| matches!(f, ShadowFilteringMethod::Gaussian)));
    }

    #[test]
    fn orbit_target_reaches_render_and_overlay_transforms_in_the_same_frame() {
        #[derive(Component)]
        struct Overlay;

        let mut app = App::new();
        app.add_plugins((bevy::transform::TransformPlugin, DojoCameraPlugin))
            .init_resource::<ButtonInput<MouseButton>>()
            .add_message::<MouseMotion>()
            .add_message::<MouseWheel>()
            .add_systems(Update, |mut orbits: Query<&mut DojoOrbitCamera>| {
                for mut orbit in &mut orbits {
                    orbit.target += Vec3::new(0.5, 0.25, 1.0);
                }
            })
            .add_systems(
                PostUpdate,
                (|source: Query<&Transform, (With<DojoOrbitCamera>, Without<Overlay>)>,
                  mut overlays: Query<&mut Transform, With<Overlay>>| {
                    *overlays.single_mut().unwrap() = *source.single().unwrap();
                })
                .after(OrbitCameraTransformSync)
                .before(TransformSystems::Propagate),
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
    fn touch_pan_uses_the_translated_ray_and_preserves_the_camera_at_close_hits() {
        let mut orbit = DojoOrbitCamera::default();
        let initial = orbit.compute_transform();
        let depth = 0.3; // Within the near clip, but closer than the normal dolly limit.
        let delta = Vec2::new(25.0, -12.0);
        let fov = 48.0_f32.to_radians();
        let height = 540.0;
        let shift = (-initial.right().as_vec3() * delta.x + initial.up().as_vec3() * delta.y)
            * (2.0 * orbit.distance * (fov * 0.5).tan() / height);
        let expected_eye = initial.translation + shift;

        orbit.pan_pixels_to_surface(delta, height, fov, |ray| {
            assert!(ray.origin.abs_diff_eq(expected_eye, 1e-5));
            assert!(ray
                .direction
                .as_vec3()
                .abs_diff_eq(initial.forward().as_vec3(), 1e-5));
            Some(depth)
        });
        let anchored = orbit.compute_transform();
        assert_eq!(orbit.distance, depth);
        assert!(anchored.translation.abs_diff_eq(expected_eye, 1e-5));
        assert!(anchored
            .forward()
            .as_vec3()
            .abs_diff_eq(initial.forward().as_vec3(), 1e-5));
        let anchor = orbit.target;

        orbit.pan_pixels_to_surface(Vec2::ZERO, height, fov, |_| panic!("no pan, no ray"));
        orbit.pan_pixels_to_surface(Vec2::new(20.0, 0.0), height, fov, |_| None);
        assert_eq!(orbit.distance, depth);
        assert!(orbit.target.distance(anchor) > 0.005);
        orbit.zoom(20.0);
        assert!(orbit.distance > depth && orbit.distance < orbit.min_distance);
    }

    #[test]
    fn locked_pitch_ignores_orbit_and_dolly_stays_inside_the_authored_range() {
        let mut orbit = DojoOrbitCamera {
            yaw: 1.0,
            pitch: 45.0_f32.to_radians(),
            distance: 20.0,
            min_distance: 16.0,
            max_distance: 24.0,
            lock_pitch: true,
            ..Default::default()
        };
        let pitch = orbit.pitch;
        let target = orbit.target;
        orbit.orbit(0.35, -1.2);
        orbit.look(-0.1, 0.8);
        assert!((orbit.pitch - pitch).abs() < 1e-6);
        assert!((orbit.yaw - 1.25).abs() < 1e-5);
        let looked_target = orbit.target;
        orbit.zoom(10_000.0);
        assert!((orbit.distance - 24.0).abs() < 1e-4);
        orbit.zoom(-10_000.0);
        assert!((orbit.distance - 16.0).abs() < 1e-4);
        orbit.zoom(140.0);
        assert!((orbit.distance - 16.98).abs() < 1e-3);
        orbit.reset();
        assert!((orbit.pitch - pitch).abs() < 1e-6);
        assert_eq!(orbit.target, looked_target);
        assert_ne!(orbit.target, target);
        assert!((orbit.distance - 16.98).abs() < 1e-3);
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
