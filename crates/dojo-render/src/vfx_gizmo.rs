//! Editor-only, camera-facing VFX anchors. Drawing and selection share one pixel-space projection.

use bevy::{
    asset::RenderAssetUsages,
    camera::visibility::RenderLayers,
    image::{CompressedImageFormats, ImageSampler, ImageType},
    light::{NotShadowCaster, NotShadowReceiver},
    math::Affine2,
    prelude::*,
};
use dojo_schema::PickCandidate;

use crate::{gizmo::DEFAULT_GIZMO_OVERLAY_LAYER, DojoEntityMarker, KeepStandardMaterial};

// The atlas tile includes the rim and shadow; the solid circle itself is 28 px across.
const TILE_HALF_SIZE_PX: f32 = 16.0;
const HIT_RADIUS_PX: f32 = 19.0;

/// Attached to the authored scene entity, not to the transient effect or its particles.
#[derive(Component)]
pub struct VfxGizmoAnchor;

#[derive(Component)]
pub struct VfxGizmoBillboard {
    owner: Entity,
}

pub type VfxGizmoQuery<'w, 's> = Query<
    'w,
    's,
    (
        &'static DojoEntityMarker,
        &'static GlobalTransform,
        &'static InheritedVisibility,
    ),
    (With<VfxGizmoAnchor>, Without<VfxGizmoBillboard>),
>;

pub type VfxGizmoBillboardQuery<'w, 's> = Query<
    'w,
    's,
    (
        &'static VfxGizmoBillboard,
        &'static mut GlobalTransform,
        &'static mut InheritedVisibility,
        &'static mut MeshMaterial3d<StandardMaterial>,
    ),
>;

#[derive(Resource)]
pub struct VfxGizmoAssets {
    mesh: Handle<Mesh>,
    normal: Handle<StandardMaterial>,
    selected: Handle<StandardMaterial>,
}

fn icon_atlas() -> Image {
    // Editable source: icons/vfx-gizmo.svg. An embedded atlas avoids requests for editor chrome.
    Image::from_buffer(
        include_bytes!("../icons/vfx-gizmo.png"),
        ImageType::Extension("png"),
        CompressedImageFormats::NONE,
        true,
        ImageSampler::linear(),
        RenderAssetUsages::RENDER_WORLD,
    )
    .expect("valid embedded VFX gizmo atlas")
}

impl FromWorld for VfxGizmoAssets {
    fn from_world(world: &mut World) -> Self {
        let tex = world.resource_mut::<Assets<Image>>().add(icon_atlas());
        let mesh = world
            .resource_mut::<Assets<Mesh>>()
            .add(Rectangle::new(2.0, 2.0));
        let mut materials = world.resource_mut::<Assets<StandardMaterial>>();
        let mut make_material = |u_offset| {
            materials.add(StandardMaterial {
                base_color_texture: Some(tex.clone()),
                uv_transform: Affine2::from_scale_angle_translation(
                    Vec2::new(0.5, 1.0),
                    0.0,
                    Vec2::new(u_offset, 0.0),
                ),
                unlit: true,
                alpha_mode: AlphaMode::Blend,
                ..default()
            })
        };
        Self {
            mesh,
            normal: make_material(0.0),
            selected: make_material(0.5),
        }
    }
}

impl VfxGizmoAssets {
    pub(crate) fn spawn(&self, commands: &mut Commands, world_root: Entity, owner: Entity) {
        let icon = commands
            .spawn((
                Name::new("VFX Gizmo"),
                VfxGizmoBillboard { owner },
                Mesh3d(self.mesh.clone()),
                MeshMaterial3d(self.normal.clone()),
                KeepStandardMaterial,
                NotShadowCaster,
                NotShadowReceiver,
                RenderLayers::layer(DEFAULT_GIZMO_OVERLAY_LAYER),
            ))
            .id();
        // Parent to the scene root for cleanup, not the owner. This mesh must never be a
        // normal scene-ray hit; selection is driven by the projected icon footprint instead.
        commands.entity(world_root).add_child(icon);
        commands.entity(owner).insert(VfxGizmoAnchor);
    }
}

pub struct VfxGizmoView {
    view_projection: Mat4,
    viewport_size: Vec2,
    units_per_px_over_w: f32,
    rotation: Quat,
}

struct ProjectedAnchor {
    screen: Vec2,
    world_radius: f32,
}

impl ProjectedAnchor {
    fn hit(&self, pointer: Vec2) -> bool {
        self.screen.distance_squared(pointer) <= HIT_RADIUS_PX * HIT_RADIUS_PX
    }
}

impl VfxGizmoView {
    pub fn from_camera(camera: &Camera, transform: &GlobalTransform) -> Option<Self> {
        Self::new(
            camera.logical_viewport_size()?,
            camera.clip_from_view(),
            transform,
        )
    }

    fn new(viewport_size: Vec2, projection: Mat4, transform: &GlobalTransform) -> Option<Self> {
        if !viewport_size.cmpgt(Vec2::ONE).all() || projection.y_axis.y <= 0.0 {
            return None;
        }
        Some(Self {
            view_projection: projection * transform.to_matrix().inverse(),
            viewport_size,
            units_per_px_over_w: 2.0 / (viewport_size.y * projection.y_axis.y),
            rotation: transform.rotation(),
        })
    }

    fn project(&self, origin: Vec3) -> Option<ProjectedAnchor> {
        let clip = self.view_projection * origin.extend(1.0);
        if !clip.is_finite() || clip.w <= 0.0 || clip.z < 0.0 || clip.z > clip.w {
            return None;
        }
        let ndc = clip.truncate().truncate() / clip.w;
        let screen = (ndc * Vec2::new(0.5, -0.5) + Vec2::splat(0.5)) * self.viewport_size;
        let margin = Vec2::splat(HIT_RADIUS_PX);
        if !screen.cmpge(-margin).all() || !screen.cmple(self.viewport_size + margin).all() {
            return None;
        }
        Some(ProjectedAnchor {
            screen,
            world_radius: clip.w * self.units_per_px_over_w * TILE_HALF_SIZE_PX,
        })
    }

    pub fn sync_billboards(
        &self,
        billboards: &mut VfxGizmoBillboardQuery,
        anchors: &VfxGizmoQuery,
        assets: &VfxGizmoAssets,
        domain: &str,
        selected: Option<&str>,
    ) {
        // Run after transform/visibility propagation and before render visibility checks.
        // These leaf entities use a world transform and visibility resolved from their anchors.
        for (billboard, mut transform, mut visible, mut material) in billboards.iter_mut() {
            let icon = anchors
                .get(billboard.owner)
                .ok()
                .and_then(|(entity, pose, vis)| {
                    if entity.domain_id != domain || !vis.get() {
                        return None;
                    }
                    let origin = pose.translation();
                    let projected = self.project(origin)?;
                    Some((entity, origin, projected.world_radius))
                });
            let Some((entity, origin, size)) = icon else {
                visible.set_if_neq(InheritedVisibility::HIDDEN);
                continue;
            };
            visible.set_if_neq(InheritedVisibility::VISIBLE);
            transform.set_if_neq(GlobalTransform::from(Transform {
                translation: origin,
                rotation: self.rotation,
                scale: Vec3::splat(size),
            }));
            let handle = if selected == Some(entity.entity_id.as_str()) {
                &assets.selected
            } else {
                &assets.normal
            };
            if material.0 != *handle {
                material.0 = handle.clone();
            }
        }
    }

    pub fn pick(
        &self,
        pointer: Vec2,
        ray_origin: Vec3,
        anchors: &VfxGizmoQuery,
        domain: &str,
    ) -> Vec<PickCandidate> {
        let mut hits = Vec::new();
        for (entity, transform, visibility) in anchors.iter() {
            if entity.domain_id != domain || !visibility.get() {
                continue;
            }
            let origin = transform.translation();
            if self
                .project(origin)
                .is_some_and(|anchor| anchor.hit(pointer))
            {
                hits.push(PickCandidate {
                    entity_id: entity.entity_id.clone(),
                    distance: origin.distance(ray_origin),
                });
            }
        }
        hits.sort_unstable_by(|a, b| {
            a.distance
                .total_cmp(&b.distance)
                .then_with(|| a.entity_id.cmp(&b.entity_id))
        });
        hits
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atlas_contains_solid_badges_with_transparent_corners() {
        let image = icon_atlas();
        assert_eq!((image.width(), image.height()), (256, 128));
        let alpha = |x: usize, y: usize| image.data.as_ref().unwrap()[(y * 256 + x) * 4 + 3];
        for x_offset in [0, 128] {
            assert_eq!(alpha(x_offset, 0), 0);
            assert_eq!(alpha(x_offset + 64, 64), 255);
            assert_eq!(alpha(x_offset + 64, 94), 255);
        }
    }

    #[test]
    fn billboards_follow_owner_and_switch_to_selected_atlas_tile() {
        use bevy::ecs::system::SystemState;

        let mut world = World::new();
        world.init_resource::<Assets<Mesh>>();
        world.init_resource::<Assets<Image>>();
        world.init_resource::<Assets<StandardMaterial>>();
        world.init_resource::<VfxGizmoAssets>();
        let position = Vec3::new(0.25, 0.4, -5.0);
        let owner = world
            .spawn((
                VfxGizmoAnchor,
                DojoEntityMarker {
                    entity_id: "effect".into(),
                    domain_id: "scene".into(),
                },
                GlobalTransform::from_translation(position),
                InheritedVisibility::VISIBLE,
            ))
            .id();
        let icon = world
            .spawn((
                VfxGizmoBillboard { owner },
                GlobalTransform::IDENTITY,
                InheritedVisibility::HIDDEN,
                MeshMaterial3d::<StandardMaterial>::default(),
            ))
            .id();

        let mut state =
            SystemState::<(VfxGizmoQuery, VfxGizmoBillboardQuery, Res<VfxGizmoAssets>)>::new(
                &mut world,
            );
        let (anchors, mut billboards, assets) = state.get_mut(&mut world).unwrap();
        let projection = Mat4::perspective_infinite_reverse_rh(1.0, 1.6, 0.1);
        let view = VfxGizmoView::new(
            Vec2::new(800.0, 500.0),
            projection,
            &GlobalTransform::IDENTITY,
        )
        .unwrap();
        view.sync_billboards(&mut billboards, &anchors, &assets, "scene", Some("effect"));

        let icon = world.entity(icon);
        assert_eq!(
            icon.get::<GlobalTransform>().unwrap().translation(),
            position
        );
        assert!(icon.get::<InheritedVisibility>().unwrap().get());
        assert_eq!(
            icon.get::<MeshMaterial3d<StandardMaterial>>().unwrap().0,
            world.resource::<VfxGizmoAssets>().selected
        );
    }

    #[test]
    fn pick_ignores_hidden_and_other_sessions_and_sorts_overlapping_anchors() {
        use bevy::ecs::system::SystemState;

        let mut world = World::new();
        for (id, domain, depth, visibility) in [
            ("far", "scene", 10.0, InheritedVisibility::VISIBLE),
            ("near", "scene", 4.0, InheritedVisibility::VISIBLE),
            ("hidden", "scene", 3.0, InheritedVisibility::HIDDEN),
            ("other-session", "other", 2.0, InheritedVisibility::VISIBLE),
        ] {
            world.spawn((
                VfxGizmoAnchor,
                DojoEntityMarker {
                    entity_id: id.into(),
                    domain_id: domain.into(),
                },
                GlobalTransform::from_translation(Vec3::NEG_Z * depth),
                visibility,
            ));
        }
        let mut state = SystemState::<VfxGizmoQuery>::new(&mut world);
        let anchors = state.get(&world).unwrap();
        let projection = Mat4::perspective_infinite_reverse_rh(1.0, 1.6, 0.1);
        let view = VfxGizmoView::new(
            Vec2::new(800.0, 500.0),
            projection,
            &GlobalTransform::IDENTITY,
        )
        .unwrap();
        let hits = view.pick(Vec2::new(400.0, 250.0), Vec3::ZERO, &anchors, "scene");
        assert_eq!(
            hits.iter()
                .map(|hit| hit.entity_id.as_str())
                .collect::<Vec<_>>(),
            ["near", "far"]
        );
    }

    #[test]
    fn anchor_hit_and_screen_radius_are_stable_with_depth() {
        let projection = Mat4::perspective_infinite_reverse_rh(1.0, 1.6, 0.1);
        let camera = GlobalTransform::IDENTITY;
        let view = VfxGizmoView::new(Vec2::new(800.0, 500.0), projection, &camera).unwrap();
        for depth in [1.0, 100.0] {
            let origin = Vec3::NEG_Z * depth;
            let anchor = view.project(origin).unwrap();
            assert_eq!(anchor.screen, Vec2::new(400.0, 250.0));
            assert!(anchor.hit(anchor.screen + Vec2::X * TILE_HALF_SIZE_PX));
            assert!(!anchor.hit(anchor.screen + Vec2::X * (HIT_RADIUS_PX + 1.0)));
            let right = view
                .project(origin + Vec3::X * anchor.world_radius)
                .unwrap();
            assert!((right.screen.x - anchor.screen.x - TILE_HALF_SIZE_PX).abs() < 1e-3);
        }
        assert!(view.project(Vec3::Z).is_none());
        assert!(view.project(Vec3::new(200.0, 0.0, -1.0)).is_none());
    }
}
