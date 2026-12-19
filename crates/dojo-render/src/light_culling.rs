//! Distance & facing budget culling for dense `PointLight` scenes.
//!
//! When a scene contains dozens of local point lights (e.g. AsterPort's 55 point lights with
//! 5-10 m ranges), Bevy's single-threaded WASM CPU clustering must test all of them against
//! thousands of frustum clusters every frame. This system activates only when the active view's
//! layer exceeds `MAX_ACTIVE_POINT_LIGHTS` (16), keeping the nearest in-front lights visible and
//! hiding distant/behind-camera lights without mutating unchanged `Visibility` components.

use bevy::{
    camera::visibility::{RenderLayers, VisibilitySystems},
    prelude::*,
    transform::TransformSystems,
};

/// Maximum simultaneous `PointLight`s kept visible per active 3D view layer before distance culling.
pub const MAX_ACTIVE_POINT_LIGHTS: usize = 16;

/// Extra margin (meters) beyond a `PointLight`'s own `range` before it can be culled by distance.
const POINT_LIGHT_CULL_MARGIN_M: f32 = 34.0;

/// Tracks a `PointLight`'s authored visibility before distance culling hides/restores it so
/// intentionally hidden lights stay hidden.
#[derive(Component, Debug, Clone, Copy)]
struct PointLightCullState {
    culled: bool,
}

#[allow(clippy::type_complexity)]
fn cull_distant_point_lights(
    mut commands: Commands,
    cameras: Query<
        (&Camera, &GlobalTransform, Option<&RenderLayers>),
        With<Camera3d>,
    >,
    mut lights: Query<(
        Entity,
        &PointLight,
        &GlobalTransform,
        &mut Visibility,
        Option<&RenderLayers>,
        Option<&mut PointLightCullState>,
    )>,
    mut candidates: Local<Vec<(f32, Entity)>>,
) {
    // Fast path: small scenes with <= budget total point lights pay virtually zero cost.
    if lights.iter().len() <= MAX_ACTIVE_POINT_LIGHTS {
        for (_, _, _, mut vis, _, cull_state) in &mut lights {
            if let Some(mut state) = cull_state {
                if state.culled {
                    state.culled = false;
                    if *vis == Visibility::Hidden {
                        *vis = Visibility::Inherited;
                    }
                }
            }
        }
        return;
    }

    let Some((_, cam_gxf, cam_layers_opt)) = cameras.iter().find(|(cam, _, _)| cam.is_active)
    else {
        return;
    };
    let cam_layers = cam_layers_opt.cloned().unwrap_or_default();
    let cam_pos = cam_gxf.translation();
    let cam_fwd = cam_gxf.forward().as_vec3();

    candidates.clear();
    let mut layer_light_count = 0usize;

    for (ent, pl, gxf, vis, layers_opt, cull_state) in &lights {
        let layers = layers_opt.cloned().unwrap_or_default();
        if !layers.intersects(&cam_layers) {
            continue;
        }
        // Respect lights that were authored/script-hidden by something other than this culler.
        let was_culled = cull_state.as_ref().is_some_and(|s| s.culled);
        if *vis == Visibility::Hidden && !was_culled {
            continue;
        }
        layer_light_count += 1;
        if pl.intensity <= 1e-3 || pl.range <= 0.01 {
            continue;
        }
        let to_light = gxf.translation() - cam_pos;
        let dist_sq = to_light.length_squared();
        let max_dist = pl.range + POINT_LIGHT_CULL_MARGIN_M;
        if dist_sq > max_dist * max_dist {
            continue;
        }
        let forward_dot = to_light.dot(cam_fwd);
        // Cull lights well behind the camera (keeping lights whose illumination sphere reaches the camera).
        if forward_dot < -(pl.range + 2.0) {
            continue;
        }
        let dist = dist_sq.sqrt();
        // Prioritize lights whose influence sphere is closest to the camera (and boost shadow casters).
        let score = dist - pl.range - if pl.shadow_maps_enabled { 20.0 } else { 0.0 };
        candidates.push((score, ent));
    }

    if layer_light_count <= MAX_ACTIVE_POINT_LIGHTS {
        for (_, _, _, mut vis, layers_opt, cull_state) in &mut lights {
            let layers = layers_opt.cloned().unwrap_or_default();
            if !layers.intersects(&cam_layers) {
                continue;
            }
            if let Some(mut state) = cull_state {
                if state.culled {
                    state.culled = false;
                    if *vis == Visibility::Hidden {
                        *vis = Visibility::Inherited;
                    }
                }
            }
        }
        return;
    }

    if candidates.len() > MAX_ACTIVE_POINT_LIGHTS {
        candidates.select_nth_unstable_by(MAX_ACTIVE_POINT_LIGHTS - 1, |a, b| a.0.total_cmp(&b.0));
        candidates.truncate(MAX_ACTIVE_POINT_LIGHTS);
    }

    for (ent, _, _, mut vis, layers_opt, cull_state) in &mut lights {
        let layers = layers_opt.cloned().unwrap_or_default();
        if !layers.intersects(&cam_layers) {
            continue;
        }
        let was_culled = cull_state.as_ref().is_some_and(|s| s.culled);
        if *vis == Visibility::Hidden && !was_culled {
            continue;
        }
        let keep_visible = candidates.iter().any(|&(_, keep_ent)| keep_ent == ent);
        if keep_visible {
            if was_culled {
                if let Some(mut state) = cull_state {
                    state.culled = false;
                }
                if *vis != Visibility::Inherited {
                    *vis = Visibility::Inherited;
                }
            }
        } else if !was_culled {
            if let Some(mut state) = cull_state {
                state.culled = true;
            } else {
                commands
                    .entity(ent)
                    .insert(PointLightCullState { culled: true });
            }
            if *vis != Visibility::Hidden {
                *vis = Visibility::Hidden;
            }
        }
    }
}

pub struct PointLightCullingPlugin;

impl Plugin for PointLightCullingPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            PostUpdate,
            cull_distant_point_lights
                .after(TransformSystems::Propagate)
                .before(VisibilitySystems::VisibilityPropagate),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn culls_dense_point_lights_to_nearest_budget_and_preserves_authored_hidden() {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, TransformPlugin, PointLightCullingPlugin));

        app.world_mut().spawn((
            Camera3d::default(),
            Camera {
                is_active: true,
                ..default()
            },
            Transform::from_xyz(0.0, 2.0, 0.0).looking_at(Vec3::new(0.0, 2.0, -10.0), Vec3::Y),
            RenderLayers::layer(1),
        ));

        let mut spawned = Vec::new();
        for i in 0..40 {
            let z = -(i as f32 * 1.5);
            let e = app
                .world_mut()
                .spawn((
                    PointLight {
                        intensity: 1000.0,
                        range: 8.0,
                        ..default()
                    },
                    Transform::from_xyz(0.0, 2.0, z),
                    Visibility::Inherited,
                    RenderLayers::layer(1),
                ))
                .id();
            spawned.push(e);
        }
        // Authored hidden light right in front of the camera must stay hidden.
        let authored_hidden = app
            .world_mut()
            .spawn((
                PointLight {
                    intensity: 1000.0,
                    range: 8.0,
                    ..default()
                },
                Transform::from_xyz(0.0, 2.0, -1.0),
                Visibility::Hidden,
                RenderLayers::layer(1),
            ))
            .id();

        app.update();

        let visible_count = spawned
            .iter()
            .filter(|&&e| *app.world().get::<Visibility>(e).unwrap() != Visibility::Hidden)
            .count();
        assert_eq!(visible_count, MAX_ACTIVE_POINT_LIGHTS);
        assert_eq!(
            *app.world().get::<Visibility>(authored_hidden).unwrap(),
            Visibility::Hidden
        );
    }
}
