//! Renderer-owned, reversible session overrides. Authored scene values remain intact.
use crate::{
    LfpStyleMaterial, LightningArcMaterial, LightningFlareMaterial, ProceduralSkyMaterial,
    VfxUberMaterial,
};
use bevy::{
    anti_alias::fxaa::Fxaa,
    camera::{visibility::VisibilitySystems, CameraUpdateSystems, Hdr},
    core_pipeline::prepass::DepthPrepass,
    pbr::{DistanceFog, ScreenSpaceTransmission},
    post_process::bloom::Bloom,
    prelude::*,
    render::view::Tonemapping,
};

#[derive(Resource, Default, Clone)]
pub struct RenderFeatureSettings(pub dojo_schema::RenderFeatures);

/// Tracks whether any refractive VFX (`refraction_enabled`) is currently active in the
/// active viewport so Android can skip the full-screen `ScreenSpaceTransmission` opaque
/// framebuffer copy & mipmap pass on the 99% of frames with zero refraction on screen.
#[derive(Resource, Default, Clone, Copy, Debug, PartialEq, Eq)]
pub struct ActiveRefractionVfx(pub bool);

#[derive(Component)]
pub struct RenderFeatureCamera {
    pub overlay: bool,
}

#[derive(Component, Clone)]
pub struct AuthoredFog(pub Option<DistanceFog>);

#[derive(Component)]
struct VisibilityOverride {
    authored: Visibility,
    applied: Visibility,
}

#[derive(Component)]
struct LightOverride {
    intensity: f32,
    applied_intensity: f32,
    shadows: bool,
    applied_shadows: bool,
}

pub struct RenderFeaturesPlugin;
impl Plugin for RenderFeaturesPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<RenderFeatureSettings>()
            .init_resource::<ActiveRefractionVfx>()
            .add_systems(
                PostUpdate,
                (
                    apply_camera_features.before(CameraUpdateSystems),
                    apply_visibility_features.before(VisibilitySystems::VisibilityPropagate),
                    apply_light_features,
                ),
            );
    }
}

fn apply_camera_features(
    mut commands: Commands,
    settings: Res<RenderFeatureSettings>,
    active_refraction: Option<Res<ActiveRefractionVfx>>,
    cameras: Query<(Entity, Ref<RenderFeatureCamera>, Option<Ref<AuthoredFog>>)>,
) {
    let f = &settings.0;
    let refraction_changed = cfg!(target_os = "android")
        && active_refraction.as_ref().is_some_and(|r| r.is_changed());
    let refraction_needed = if cfg!(target_os = "android") {
        f.transmission && active_refraction.as_ref().is_some_and(|r| r.0)
    } else {
        f.transmission
    };
    for (entity, camera, fog) in &cameras {
        let mut e = commands.entity(entity);
        if settings.is_changed() || camera.is_added() {
            e.insert(if f.msaa { Msaa::Sample4 } else { Msaa::Off });
            // One scene pass, after tonemapping/outline. Never filter the scene a second
            // time through the separately composited editor overlay, or stack with MSAA.
            if f.fxaa && !f.msaa && !camera.overlay {
                e.insert(Fxaa::default());
            } else {
                e.remove::<Fxaa>();
            }
            if !camera.overlay {
                if f.hdr {
                    e.insert(Hdr);
                } else {
                    e.remove::<Hdr>();
                }
                if f.hdr && f.bloom {
                    e.insert(crate::camera::dojo_bloom());
                } else {
                    e.remove::<Bloom>();
                }
                e.insert(if f.hdr && f.tonemapping {
                    Tonemapping::AcesFitted
                } else {
                    Tonemapping::None
                });
                if f.depth_prepass {
                    e.insert(DepthPrepass);
                } else {
                    e.remove::<DepthPrepass>();
                }
                if refraction_needed {
                    e.insert(ScreenSpaceTransmission::default());
                } else {
                    e.remove::<ScreenSpaceTransmission>();
                }
            }
        } else if !camera.overlay && refraction_changed {
            if refraction_needed {
                e.insert(ScreenSpaceTransmission::default());
            } else {
                e.remove::<ScreenSpaceTransmission>();
            }
        }
        if !camera.overlay
            && (settings.is_changed()
                || camera.is_added()
                || fog.as_ref().is_some_and(|v| v.is_changed()))
        {
            if let Some(value) = fog.as_ref().and_then(|v| v.0.as_ref()).filter(|_| f.fog) {
                e.insert(value.clone());
            } else {
                e.remove::<DistanceFog>();
            }
        }
    }
}

type Visuals<'w, 's> = Query<
    'w,
    's,
    (
        Entity,
        &'static mut Visibility,
        Option<&'static mut VisibilityOverride>,
        Has<MeshMaterial3d<ProceduralSkyMaterial>>,
        Has<MeshMaterial3d<VfxUberMaterial>>,
        Has<MeshMaterial3d<LightningArcMaterial>>,
        Has<MeshMaterial3d<LightningFlareMaterial>>,
    ),
    Or<(
        With<MeshMaterial3d<ProceduralSkyMaterial>>,
        With<MeshMaterial3d<VfxUberMaterial>>,
        With<MeshMaterial3d<LightningArcMaterial>>,
        With<MeshMaterial3d<LightningFlareMaterial>>,
        With<MeshMaterial3d<LfpStyleMaterial>>,
        With<MeshMaterial3d<StandardMaterial>>,
    )>,
>;

fn apply_visibility_features(
    mut commands: Commands,
    settings: Res<RenderFeatureSettings>,
    mut visuals: Visuals,
) {
    for (entity, mut visibility, saved, sky, vfx, arc, flare) in &mut visuals {
        if !settings.is_changed() && !visibility.is_changed() && saved.is_some() {
            continue;
        }
        let enabled = if sky {
            settings.0.sky
        } else if vfx || arc || flare {
            settings.0.vfx
        } else {
            settings.0.geometry
        };
        if let Some(mut saved) = saved {
            if *visibility != saved.applied {
                saved.authored = *visibility;
            }
            let next = if enabled {
                saved.authored
            } else {
                Visibility::Hidden
            };
            visibility.set_if_neq(next);
            if saved.applied != next {
                saved.applied = next;
            }
        } else {
            let authored = *visibility;
            let applied = if enabled {
                authored
            } else {
                Visibility::Hidden
            };
            visibility.set_if_neq(applied);
            commands
                .entity(entity)
                .insert(VisibilityOverride { authored, applied });
        }
    }
}

fn light_override(
    commands: &mut Commands,
    entity: Entity,
    intensity: &mut f32,
    shadows: &mut bool,
    saved: Option<Mut<LightOverride>>,
    enabled: bool,
    shadows_enabled: bool,
) {
    if let Some(mut saved) = saved {
        if *intensity != saved.applied_intensity {
            saved.intensity = *intensity;
        }
        if *shadows != saved.applied_shadows {
            saved.shadows = *shadows;
        }
        *intensity = if enabled { saved.intensity } else { 0.0 };
        *shadows = shadows_enabled && saved.shadows;
        saved.applied_intensity = *intensity;
        saved.applied_shadows = *shadows;
    } else {
        let original_intensity = *intensity;
        let original_shadows = *shadows;
        if !enabled {
            *intensity = 0.0;
        }
        *shadows &= shadows_enabled;
        commands.entity(entity).insert(LightOverride {
            intensity: original_intensity,
            applied_intensity: *intensity,
            shadows: original_shadows,
            applied_shadows: *shadows,
        });
    }
}

fn apply_light_features(
    mut commands: Commands,
    settings: Res<RenderFeatureSettings>,
    mut lights: ParamSet<(
        Query<(Entity, &mut DirectionalLight, Option<&mut LightOverride>)>,
        Query<(Entity, &mut PointLight, Option<&mut LightOverride>)>,
        Query<(Entity, &mut SpotLight, Option<&mut LightOverride>)>,
    )>,
) {
    let f = &settings.0;
    for (entity, mut light, saved) in &mut lights.p0() {
        if !settings.is_changed() && !light.is_changed() && saved.is_some() {
            continue;
        }
        let (mut intensity, mut shadows) = (light.illuminance, light.shadow_maps_enabled);
        light_override(
            &mut commands,
            entity,
            &mut intensity,
            &mut shadows,
            saved,
            f.directional_lights,
            f.shadows,
        );
        if light.illuminance != intensity {
            light.illuminance = intensity;
        }
        if light.shadow_maps_enabled != shadows {
            light.shadow_maps_enabled = shadows;
        }
    }
    for (entity, mut light, saved) in &mut lights.p1() {
        if !settings.is_changed() && !light.is_changed() && saved.is_some() {
            continue;
        }
        let (mut intensity, mut shadows) = (light.intensity, light.shadow_maps_enabled);
        light_override(
            &mut commands,
            entity,
            &mut intensity,
            &mut shadows,
            saved,
            f.point_lights,
            f.shadows,
        );
        if light.intensity != intensity {
            light.intensity = intensity;
        }
        if light.shadow_maps_enabled != shadows {
            light.shadow_maps_enabled = shadows;
        }
    }
    for (entity, mut light, saved) in &mut lights.p2() {
        if !settings.is_changed() && !light.is_changed() && saved.is_some() {
            continue;
        }
        let (mut intensity, mut shadows) = (light.intensity, light.shadow_maps_enabled);
        light_override(
            &mut commands,
            entity,
            &mut intensity,
            &mut shadows,
            saved,
            f.point_lights,
            f.shadows,
        );
        if light.intensity != intensity {
            light.intensity = intensity;
        }
        if light.shadow_maps_enabled != shadows {
            light.shadow_maps_enabled = shadows;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cameras_restore_dependencies_and_new_cameras_inherit() {
        let mut app = App::new();
        app.init_resource::<RenderFeatureSettings>()
            .add_systems(Update, apply_camera_features);
        let entity = app
            .world_mut()
            .spawn(RenderFeatureCamera { overlay: false })
            .id();
        app.update();
        assert!(app.world().get::<Hdr>(entity).is_some());
        app.world_mut()
            .resource_mut::<RenderFeatureSettings>()
            .0
            .hdr = false;
        app.update();
        assert!(app.world().get::<Hdr>(entity).is_none());
        assert!(app.world().get::<Bloom>(entity).is_none());
        assert!(app.world().get::<DepthPrepass>(entity).is_some());
        let next = app
            .world_mut()
            .spawn(RenderFeatureCamera { overlay: false })
            .id();
        app.update();
        assert!(app.world().get::<Hdr>(next).is_none());
        app.world_mut()
            .resource_mut::<RenderFeatureSettings>()
            .0
            .hdr = true;
        app.update();
        assert!(app.world().get::<Bloom>(entity).is_some());
        assert!(app.world().get::<Bloom>(next).is_some());
    }
    #[test]
    fn fxaa_is_default_and_exclusive_with_msaa() {
        let mut app = App::new();
        app.init_resource::<RenderFeatureSettings>()
            .add_systems(Update, apply_camera_features);
        let main = app
            .world_mut()
            .spawn(RenderFeatureCamera { overlay: false })
            .id();
        let overlay = app
            .world_mut()
            .spawn(RenderFeatureCamera { overlay: true })
            .id();
        app.update();
        assert_eq!(*app.world().get::<Msaa>(main).unwrap(), Msaa::Off);
        assert!(app.world().get::<Fxaa>(main).unwrap().enabled);
        assert_eq!(*app.world().get::<Msaa>(overlay).unwrap(), Msaa::Off);
        assert!(app.world().get::<Fxaa>(overlay).is_none());

        // Retain the requested FXAA choice, but never stack the two passes.
        app.world_mut()
            .resource_mut::<RenderFeatureSettings>()
            .0
            .msaa = true;
        app.update();
        assert_eq!(*app.world().get::<Msaa>(main).unwrap(), Msaa::Sample4);
        assert_eq!(*app.world().get::<Msaa>(overlay).unwrap(), Msaa::Sample4);
        assert!(app.world().get::<Fxaa>(main).is_none());
        let preview = app
            .world_mut()
            .spawn(RenderFeatureCamera { overlay: false })
            .id();
        app.update();
        assert_eq!(*app.world().get::<Msaa>(preview).unwrap(), Msaa::Sample4);
        assert!(app.world().get::<Fxaa>(preview).is_none());

        {
            let mut settings = app.world_mut().resource_mut::<RenderFeatureSettings>();
            settings.0.msaa = false;
            settings.0.fxaa = false;
        }
        app.update();
        assert_eq!(*app.world().get::<Msaa>(main).unwrap(), Msaa::Off);
        assert!(app.world().get::<Fxaa>(main).is_none());
        *app.world_mut().resource_mut::<RenderFeatureSettings>() = RenderFeatureSettings::default();
        app.update();
        assert!(app.world().get::<Fxaa>(main).is_some());
        assert!(app.world().get::<Fxaa>(preview).is_some());
        assert!(app.world().get::<Fxaa>(overlay).is_none());
        // FXAA remains usable without HDR; it must not depend on Bloom/ACES.
        app.world_mut()
            .resource_mut::<RenderFeatureSettings>()
            .0
            .hdr = false;
        app.update();
        assert!(app.world().get::<Fxaa>(main).is_some());
        assert!(app.world().get::<Hdr>(main).is_none());
    }
    #[test]
    fn shadows_and_visibility_restore_authored_values() {
        let mut app = App::new();
        app.init_resource::<RenderFeatureSettings>()
            .add_systems(Update, (apply_light_features, apply_visibility_features));
        let light = app
            .world_mut()
            .spawn(DirectionalLight {
                illuminance: 123.0,
                shadow_maps_enabled: true,
                ..default()
            })
            .id();
        let hidden = app
            .world_mut()
            .spawn((
                MeshMaterial3d::<StandardMaterial>::default(),
                Visibility::Hidden,
            ))
            .id();
        app.update();
        {
            let mut s = app.world_mut().resource_mut::<RenderFeatureSettings>();
            s.0.directional_lights = false;
            s.0.shadows = false;
            s.0.geometry = false;
        }
        app.update();
        assert_eq!(
            app.world()
                .get::<DirectionalLight>(light)
                .unwrap()
                .illuminance,
            0.0
        );
        *app.world_mut().resource_mut::<RenderFeatureSettings>() = RenderFeatureSettings::default();
        app.update();
        let light = app.world().get::<DirectionalLight>(light).unwrap();
        assert_eq!(light.illuminance, 123.0);
        assert!(light.shadow_maps_enabled);
        assert_eq!(
            *app.world().get::<Visibility>(hidden).unwrap(),
            Visibility::Hidden
        );
    }
}
