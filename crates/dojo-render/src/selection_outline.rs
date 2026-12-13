//! Edit-only screen-space selection silhouette. Reuse Bevy's material depth prepass for
//! the selected meshes, without another camera, cloned mesh entities or material overrides.

use std::any::TypeId;

use bevy::{
    camera::{
        primitives::Aabb,
        visibility::{NoFrustumCulling, RenderLayers},
    },
    core_pipeline::{
        core_3d::CORE_3D_DEPTH_FORMAT,
        prepass::{AlphaMask3dPrepass, DepthPrepass, Opaque3dPrepass},
        schedule::Core3d,
        tonemapping::tonemapping,
        Core3dSystems, FullscreenShader,
    },
    ecs::schedule::ScheduleLabel,
    mesh::{morph::MeshMorphWeights, skinning::SkinnedMesh},
    pbr::{check_prepass_views_need_specialization, early_gpu_preprocess, RenderMeshInstances},
    prelude::*,
    render::{
        batching::gpu_preprocessing::{GpuPreprocessingMode, GpuPreprocessingSupport},
        camera::ExtractedCamera,
        render_phase::{BinnedRenderPhase, ViewBinnedRenderPhases},
        render_resource::*,
        renderer::{
            CurrentView, RenderContext, RenderDevice, RenderGraph, RenderGraphSystems, ViewQuery,
        },
        sync_world::{MainEntity, RenderEntity},
        texture::TextureCache,
        view::{
            collect_visible_cpu_culled_entities, ExtractedView, NoIndirectDrawing,
            RenderVisibleEntities, RetainedViewEntity, ViewTarget,
        },
        Extract, ExtractSchedule, GpuResourceAppExt, Render, RenderApp, RenderSystems,
    },
};

use crate::LfpStyleMaterial;

/// Entity hierarchy to outline, stored on the HDR Edit camera only.
#[derive(Component, Default, PartialEq, Eq)]
pub struct SelectionOutline(pub Option<Entity>);

pub(crate) struct SelectionOutlinePlugin;

#[derive(ScheduleLabel, Clone, Debug, PartialEq, Eq, Hash)]
struct OutlinePreprocess;

impl Plugin for SelectionOutlinePlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/selection_outline.wesl",
            include_bytes!("shaders/selection_outline.wesl"),
        );
        let Some(render_app) = app.get_sub_app_mut(RenderApp) else {
            return;
        };
        render_app
            .init_resource::<ExtractedSelection>()
            .init_resource::<OutlineMask>()
            .add_systems(ExtractSchedule, extract_selection)
            .add_systems(
                Render,
                (
                    // Bevy clears added/removed on *every* RenderVisibleEntities, even
                    // camera-less views. Publish our delta after that reset but before
                    // prepass specialization so retained bins follow A -> B selections.
                    prepare_mask_view
                        .in_set(RenderSystems::PrepareAssets)
                        .after(collect_visible_cpu_culled_entities)
                        .before(check_prepass_views_need_specialization),
                    prepare_mask_texture.in_set(RenderSystems::PrepareBindGroups),
                    retain_mask_phases.in_set(RenderSystems::Cleanup),
                ),
            )
            .init_gpu_resource::<OutlinePipeline>()
            .add_systems(OutlinePreprocess, early_gpu_preprocess)
            .add_systems(
                RenderGraph,
                preprocess_mask_view
                    .after(RenderGraphSystems::Begin)
                    .before(RenderGraphSystems::Render),
            )
            .add_systems(
                Core3d,
                draw_outline
                    .in_set(Core3dSystems::PostProcess)
                    .after(tonemapping)
                    .before(bevy::anti_alias::fxaa::fxaa),
            );
    }
}

#[derive(Resource, Default)]
struct ExtractedSelection {
    camera: Option<Entity>,
    scissor: Option<URect>,
    meshes: Vec<(Entity, MainEntity)>,
}

type OutlineMeshes<'w, 's> = Query<
    'w,
    's,
    (
        Option<RenderEntity>,
        &'static InheritedVisibility,
        &'static ViewVisibility,
        &'static GlobalTransform,
        Option<&'static Aabb>,
        Has<SkinnedMesh>,
        Has<MeshMorphWeights>,
        Has<NoFrustumCulling>,
    ),
    (
        With<Mesh3d>,
        Without<crate::mesh_overlay::OverlayDraw>,
        Or<(
            With<MeshMaterial3d<StandardMaterial>>,
            With<MeshMaterial3d<LfpStyleMaterial>>,
        )>,
    ),
>;

fn extract_selection(
    mut selection: ResMut<ExtractedSelection>,
    cameras: Extract<Query<(RenderEntity, &Camera, &GlobalTransform, &SelectionOutline)>>,
    children: Extract<Query<&Children>>,
    meshes: Extract<OutlineMeshes>,
    mut stack: Local<Vec<Entity>>,
) {
    selection.camera = None;
    selection.scissor = None;
    selection.meshes.clear();
    for (render_camera, camera, camera_transform, outline) in &cameras {
        let Some(root) = outline.0.filter(|_| camera.is_active) else {
            continue;
        };
        let viewport = camera.physical_viewport_rect();
        let clip_from_world = camera.clip_from_view() * camera_transform.to_matrix().inverse();
        let mut ndc_bounds = viewport.map(|_| Rect::EMPTY);
        // Visit only the selection subtree. This also picks up asynchronously spawned glTF
        // children, and uses the normal visibility results rather than culling a second view.
        stack.push(root);
        while let Some(node) = stack.pop() {
            if let Ok((render, inherited, visible, transform, aabb, skinned, morphed, uncullable)) =
                meshes.get(node)
            {
                if inherited.get() && visible.get() {
                    // Standard mesh prepass draw commands use MainEntity; a mesh is not
                    // necessarily synced as an ECS entity in the render world.
                    selection
                        .meshes
                        .push((render.unwrap_or(Entity::PLACEHOLDER), node.into()));
                    ndc_bounds = ndc_bounds.and_then(|bounds| {
                        // The local AABB isn't a reliable bound for deformed or custom-culling
                        // meshes. Retain the full viewport in those cases, never clip the edge.
                        if skinned || morphed || uncullable {
                            return None;
                        }
                        project_bounds(clip_from_world * transform.to_matrix(), aabb?)
                            .map(|mesh_bounds| bounds.union(mesh_bounds))
                    });
                }
            }
            if let Ok(children) = children.get(node) {
                stack.extend(children.iter());
            }
        }
        if !selection.meshes.is_empty() {
            selection.scissor = ndc_bounds
                .zip(viewport)
                .map(|(bounds, viewport)| outline_scissor(bounds, viewport));
            if selection.scissor.is_some_and(|rect| rect.is_empty()) {
                selection.meshes.clear();
            } else {
                // The renderer binary-searches this list by MainEntity when assets change.
                selection.meshes.sort_unstable_by_key(|&(_, main)| main);
                selection.camera = Some(render_camera);
            }
            break;
        }
    }
}

fn project_bounds(clip_from_local: Mat4, aabb: &Aabb) -> Option<Rect> {
    // Perspective extrema occur at the corners while all have positive w. If the
    // box crosses the camera plane, fall back to a full-viewport composite.
    let center = Vec3::from(aabb.center);
    let half_extents = Vec3::from(aabb.half_extents);
    let mut rect = Rect::EMPTY;
    for x in [-1.0, 1.0] {
        for y in [-1.0, 1.0] {
            for z in [-1.0, 1.0] {
                let local = center + half_extents * Vec3::new(x, y, z);
                let clip = clip_from_local * local.extend(1.0);
                if !clip.is_finite() || clip.w <= f32::EPSILON {
                    return None;
                }
                let point = clip.truncate().truncate() / clip.w;
                rect.min = rect.min.min(point);
                rect.max = rect.max.max(point);
            }
        }
    }
    Some(rect)
}

fn outline_scissor(ndc: Rect, viewport: URect) -> URect {
    // Pad by the two-pixel shader radius plus one pixel for rasterization rounding.
    const PAD: Vec2 = Vec2::splat(3.0);
    let origin = viewport.min.as_vec2();
    let end = viewport.max.as_vec2();
    let half_size = (end - origin) * 0.5;
    let to_pixels = |x, y| origin + Vec2::new(1.0 + x, 1.0 - y) * half_size;
    let min = (to_pixels(ndc.min.x, ndc.max.y) - PAD).floor();
    let max = (to_pixels(ndc.max.x, ndc.min.y) + PAD).ceil();
    URect {
        min: min.clamp(origin, end).as_uvec2(),
        max: max.clamp(origin, end).as_uvec2(),
    }
}

#[derive(Resource, Default)]
struct OutlineMask {
    view: Option<Entity>,
    key: Option<RetainedViewEntity>,
    opaque: Option<BinnedRenderPhase<Opaque3dPrepass>>,
    alpha: Option<BinnedRenderPhase<AlphaMask3dPrepass>>,
    texture: Option<OutlineTexture>,
}

// Keep the bind group until the mask texture is replaced (e.g. on viewport resize).
struct OutlineTexture {
    camera: Entity,
    depth: TextureView,
    bind_group: BindGroup,
}

// The extractor only retains phases for real cameras. Keep the mask's bins
// across extracts so unchanged selections stay queued without rebuilding them.
fn retain_mask_phases(
    mut mask: ResMut<OutlineMask>,
    mut opaque: ResMut<ViewBinnedRenderPhases<Opaque3dPrepass>>,
    mut alpha: ResMut<ViewBinnedRenderPhases<AlphaMask3dPrepass>>,
) {
    if let Some(key) = mask.key {
        mask.opaque = opaque.remove(&key);
        mask.alpha = alpha.remove(&key);
    }
}

/// Give Bevy's prepass queue/batcher a view containing just the selection. It has no
/// ExtractedCamera or color target, so no main, shadow or post-processing passes run for it.
fn prepare_mask_view(
    mut commands: Commands,
    mut selection: ResMut<ExtractedSelection>,
    mut mask: ResMut<OutlineMask>,
    cameras: Query<&ExtractedView, With<ExtractedCamera>>,
    mut mask_meshes: Query<&mut RenderVisibleEntities, Without<ExtractedCamera>>,
    mut opaque: ResMut<ViewBinnedRenderPhases<Opaque3dPrepass>>,
    mut alpha: ResMut<ViewBinnedRenderPhases<AlphaMask3dPrepass>>,
    support: Res<GpuPreprocessingSupport>,
) {
    let Some(view) = selection.camera.and_then(|id| cameras.get(id).ok()) else {
        if let Some(id) = mask.view.take() {
            commands.entity(id).despawn();
            *mask = OutlineMask::default();
        }
        return;
    };

    let mesh_type = TypeId::of::<Mesh3d>();
    let key = RetainedViewEntity::new(view.retained_view_entity.main_entity, None, u32::MAX);
    if mask.key.is_some_and(|old| old != key) {
        if let Some(id) = mask.view {
            commands.entity(id).despawn();
        }
        *mask = OutlineMask::default();
    }
    if let Some(id) = mask.view {
        let mut meshes = mask_meshes.get_mut(id).expect("outline mask view");
        let class = meshes.classes.get_mut(&mesh_type).unwrap();
        if class.entities_cpu_culling != selection.meshes {
            class.update_cpu_culled_entities(&selection.meshes);
        }
    } else {
        let mut meshes = RenderVisibleEntities::default();
        let class = meshes.classes.entry(mesh_type).or_default();
        class.added_entities.extend_from_slice(&selection.meshes);
        std::mem::swap(&mut class.entities_cpu_culling, &mut selection.meshes);
        let id = commands
            .spawn((
                meshes,
                // Membership comes only from the selected subtree, never from Bevy's
                // per-layer collection of unrelated NoCpuCulling meshes.
                RenderLayers::none(),
                // The silhouette is already padded/feathered in screen space. Do not
                // inherit the world camera's MSAA or resample it for every edge tap.
                Msaa::Off,
                NoIndirectDrawing,
                DepthPrepass,
                // Required by the queue and GPU batcher. The mask draw binds the actual Edit
                // view's uniforms, so this auxiliary view never needs camera synchronization.
                ExtractedView {
                    clip_from_view: Mat4::IDENTITY,
                    world_from_view: GlobalTransform::IDENTITY,
                    clip_from_world: None,
                    retained_view_entity: key,
                    target_format: view.target_format,
                    invert_culling: view.invert_culling,
                    viewport: view.viewport,
                    color_grading: default(),
                },
            ))
            .id();
        mask.view = Some(id);
    }
    mask.key = Some(key);
    if let Some(phase) = mask.opaque.take() {
        opaque.insert(key, phase);
    }
    if let Some(phase) = mask.alpha.take() {
        alpha.insert(key, phase);
    }
    let mode = support.min(GpuPreprocessingMode::PreprocessingOnly);
    opaque.prepare_for_new_frame(key, mode);
    alpha.prepare_for_new_frame(key, mode);
}

fn prepare_mask_texture(
    selection: Res<ExtractedSelection>,
    mut mask: ResMut<OutlineMask>,
    views: Query<&ExtractedCamera>,
    opaque: Res<ViewBinnedRenderPhases<Opaque3dPrepass>>,
    alpha: Res<ViewBinnedRenderPhases<AlphaMask3dPrepass>>,
    mut cache: ResMut<TextureCache>,
    device: Res<RenderDevice>,
    pipeline: Res<OutlinePipeline>,
) {
    let Some(view) = selection.camera else {
        return;
    };
    let (Ok(camera), Some(mask_view)) = (views.get(view), mask.key) else {
        mask.texture = None;
        return;
    };
    let Some(size) = camera.physical_target_size else {
        mask.texture = None;
        return;
    };
    if opaque.get(&mask_view).is_none_or(|phase| phase.is_empty())
        && alpha.get(&mask_view).is_none_or(|phase| phase.is_empty())
    {
        mask.texture = None;
        return;
    }
    let depth = cache
        .get(
            &device,
            TextureDescriptor {
                label: Some("selection outline depth"),
                size: Extent3d {
                    width: size.x,
                    height: size.y,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: CORE_3D_DEPTH_FORMAT,
                usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            },
        )
        .default_view;
    if mask
        .texture
        .as_ref()
        .is_some_and(|texture| texture.camera == view && texture.depth.id() == depth.id())
    {
        return;
    }
    let group = device.create_bind_group(
        "selection outline depth",
        &pipeline.layout,
        &BindGroupEntries::single(&depth),
    );
    mask.texture = Some(OutlineTexture {
        camera: view,
        depth,
        bind_group: group,
    });
}

// Each prepass phase allocates its GPU mesh uniforms per view. Bevy's camera
// driver never visits the camera-less mask view, so dispatch its direct work
// items here, after the GPU inputs are ready and before the Edit camera draws.
fn preprocess_mask_view(world: &mut World) {
    let mask = world.resource::<OutlineMask>();
    let (Some(view), Some(_)) = (mask.view, &mask.texture) else {
        return;
    };
    if !matches!(
        world.resource::<RenderMeshInstances>(),
        RenderMeshInstances::GpuBuilding(_)
    ) {
        return;
    }

    let previous_view = world.remove_resource::<CurrentView>();
    world.insert_resource(CurrentView(view));
    world.run_schedule(OutlinePreprocess);
    world.remove_resource::<CurrentView>();
    if let Some(previous_view) = previous_view {
        world.insert_resource(previous_view);
    }
}

#[derive(Resource)]
struct OutlinePipeline {
    layout: BindGroupLayout,
    pipeline: CachedRenderPipelineId,
}

impl FromWorld for OutlinePipeline {
    fn from_world(world: &mut World) -> Self {
        let cache = world.resource::<PipelineCache>();
        let shader = world
            .resource::<AssetServer>()
            .load("embedded://dojo_render/shaders/selection_outline.wesl");
        let layout = BindGroupLayoutDescriptor::new(
            "selection outline depth layout",
            &BindGroupLayoutEntries::single(
                ShaderStages::FRAGMENT,
                binding_types::texture_depth_2d(),
            ),
        );
        let pipeline = cache.queue_render_pipeline(RenderPipelineDescriptor {
            label: Some("selection outline composite".into()),
            layout: vec![layout.clone()],
            vertex: world.resource::<FullscreenShader>().to_vertex_state(),
            fragment: Some(FragmentState {
                shader,
                shader_defs: vec![],
                constants: default(),
                entry_point: Some("fragment".into()),
                targets: vec![Some(ColorTargetState {
                    format: TextureFormat::Rgba16Float,
                    blend: Some(BlendState::ALPHA_BLENDING),
                    write_mask: ColorWrites::COLOR,
                })],
            }),
            immediate_size: 0,
            primitive: default(),
            depth_stencil: None,
            multisample: default(),
            zero_initialize_workgroup_memory: false,
        });
        Self {
            layout: cache.get_bind_group_layout(&layout),
            pipeline,
        }
    }
}

fn draw_outline(
    world: &World,
    camera_view: ViewQuery<(&ExtractedCamera, &ViewTarget)>,
    mut context: RenderContext,
) {
    let view = camera_view.entity();
    let (camera, target) = camera_view.into_inner();
    let mask = world.resource::<OutlineMask>();
    let (Some(texture), Some(mask_view)) = (&mask.texture, mask.key) else {
        return;
    };
    if texture.camera != view || target.main_texture_format() != TextureFormat::Rgba16Float {
        return;
    }
    let pipeline = world.resource::<OutlinePipeline>().pipeline;
    let Some(pipeline) = world
        .resource::<PipelineCache>()
        .get_render_pipeline(pipeline)
    else {
        return;
    };
    let opaque = world.resource::<ViewBinnedRenderPhases<Opaque3dPrepass>>();
    let alpha = world.resource::<ViewBinnedRenderPhases<AlphaMask3dPrepass>>();
    {
        let mut pass = context.begin_tracked_render_pass(RenderPassDescriptor {
            label: Some("selection outline mask"),
            color_attachments: &[],
            depth_stencil_attachment: Some(RenderPassDepthStencilAttachment {
                view: &texture.depth,
                depth_ops: Some(Operations {
                    load: LoadOp::Clear(0.0),
                    store: StoreOp::Store,
                }),
                stencil_ops: None,
            }),
            ..default()
        });
        if let Some(viewport) = &camera.viewport {
            pass.set_camera_viewport(viewport);
        }
        if let Some(phase) = opaque.get(&mask_view) {
            if let Err(err) = phase.render(&mut pass, world, view) {
                error!("Selection outline opaque depth draw failed: {err:?}");
            }
        }
        if let Some(phase) = alpha.get(&mask_view) {
            if let Err(err) = phase.render(&mut pass, world, view) {
                error!("Selection outline alpha mask depth draw failed: {err:?}");
            }
        }
    }

    // Foreground editor feedback: composite without the scene depth, like the Gizmo
    // overlay. That camera draws afterward so its handles stay above the outline.
    let mut pass = context.begin_tracked_render_pass(RenderPassDescriptor {
        label: Some("selection outline composite"),
        color_attachments: &[Some(target.get_unsampled_color_attachment())],
        ..default()
    });
    if let Some(viewport) = &camera.viewport {
        pass.set_camera_viewport(viewport);
    }
    if let Some(rect) = world.resource::<ExtractedSelection>().scissor {
        pass.set_scissor_rect(rect.min.x, rect.min.y, rect.width(), rect.height());
    }
    pass.set_render_pipeline(pipeline);
    pass.set_bind_group(0, &texture.bind_group, &[]);
    pass.draw(0..3, 0..1);
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::render::MainWorld;

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    #[ignore = "requires a GPU adapter with GPU mesh preprocessing"]
    fn gpu_preprocessed_selection_outlines_an_occluded_mesh() {
        use bevy::{
            camera::{Hdr, RenderTarget},
            render::{
                gpu_readback::{Readback, ReadbackComplete},
                pipelined_rendering::PipelinedRenderingPlugin,
                settings::WgpuSettings,
                RenderPlugin,
            },
            winit::WinitPlugin,
        };

        #[derive(Resource, Default)]
        struct Frame(Vec<u8>);

        // Exercise direct GPU preprocessing, as used by WebGPU adapters without indirect drawing.
        let mut plugins = DefaultPlugins
            .build()
            .disable::<WinitPlugin>()
            .disable::<bevy::log::LogPlugin>()
            .set(RenderPlugin {
                render_creation: WgpuSettings {
                    disabled_features: Some(WgpuFeatures::INDIRECT_FIRST_INSTANCE),
                    ..default()
                }
                .into(),
                ..default()
            });
        if plugins.contains::<PipelinedRenderingPlugin>() {
            plugins = plugins.disable::<PipelinedRenderingPlugin>();
        }
        let mut app = App::new();
        app.add_plugins(plugins)
            .add_plugins(SelectionOutlinePlugin)
            .init_resource::<Frame>();
        app.finish();
        app.cleanup();

        let world = app.world_mut();
        let mut image = Image::new_target_texture(64, 64, TextureFormat::Rgba8UnormSrgb, None);
        image.texture_descriptor.usage |= TextureUsages::COPY_SRC;
        let image = world.resource_mut::<Assets<Image>>().add(image);
        world.spawn(Readback::texture(image.clone())).observe(
            |event: On<ReadbackComplete>, mut frame: ResMut<Frame>| {
                frame.0.clone_from(&event.data);
            },
        );
        let mesh = world.resource_mut::<Assets<Mesh>>().add(Cuboid::default());
        let material = world
            .resource_mut::<Assets<StandardMaterial>>()
            .add(StandardMaterial {
                base_color: Color::srgb(0.2, 0.2, 0.2),
                unlit: true,
                ..default()
            });
        let [left, right] = [-1.1, 1.1].map(|x| {
            world
                .spawn((
                    Mesh3d(mesh.clone()),
                    MeshMaterial3d(material.clone()),
                    Transform::from_xyz(x, 0.0, 0.0),
                ))
                .id()
        });
        world.spawn((
            Mesh3d(mesh),
            MeshMaterial3d(material),
            Transform::from_xyz(0.0, 0.0, 2.0).with_scale(Vec3::splat(2.0)),
        ));
        // Leave the camera's own prepass off so only the mask allocates prepass mesh data.
        let camera = world
            .spawn((
                Camera3d::default(),
                Hdr,
                Msaa::Off,
                RenderTarget::Image(image.into()),
                Transform::from_xyz(0.0, 0.0, 6.0),
                SelectionOutline(Some(left)),
            ))
            .id();

        let wait_for_frame = |app: &mut App, expected: [bool; 2]| {
            for _ in 0..150 {
                app.update();
                let frame = &app.world().resource::<Frame>().0;
                let mut yellow = [0usize; 2];
                for (pixel, p) in frame.chunks_exact(4).enumerate() {
                    if p[0] > 220 && p[1] > 150 && p[2] < 80 {
                        yellow[(pixel % 64) / 32] += 1;
                    }
                }
                if !frame.is_empty()
                    && yellow
                        .into_iter()
                        .zip(expected)
                        .all(|(n, on)| if on { n > 20 } else { n == 0 })
                {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            panic!("never read a frame with outlined halves {expected:?}");
        };
        wait_for_frame(&mut app, [true, false]);
        assert!(matches!(
            app.sub_app(RenderApp)
                .world()
                .resource::<RenderMeshInstances>(),
            RenderMeshInstances::GpuBuilding(_)
        ));
        // Switch directly, without an intervening empty selection that drops the mask view.
        for (selection, halves) in [
            (Some(right), [false, true]),
            (Some(left), [true, false]),
            (None, [false, false]),
        ] {
            app.world_mut()
                .get_mut::<SelectionOutline>(camera)
                .unwrap()
                .0 = selection;
            wait_for_frame(&mut app, halves);
        }
    }

    #[test]
    fn scissor_respects_viewport_offset_edge_padding_and_y_flip() {
        let viewport = URect::new(100, 50, 300, 150);
        assert_eq!(
            outline_scissor(Rect::new(-0.5, 0.0, 0.5, 0.5), viewport),
            URect::new(147, 72, 253, 103),
        );
        assert_eq!(
            outline_scissor(Rect::new(-2.0, -2.0, 2.0, 2.0), viewport),
            viewport
        );
        assert!(outline_scissor(Rect::new(1.5, 0.0, 2.0, 0.5), viewport).is_empty());
    }

    #[test]
    fn projects_local_bounds_and_falls_back_when_crossing_the_eye_plane() {
        let bounds = Aabb::from_min_max(Vec3::splat(-0.25), Vec3::splat(0.25));
        let translated = Mat4::from_translation(Vec3::new(0.5, 0.25, 0.0));
        assert_eq!(
            project_bounds(translated, &bounds),
            Some(Rect::new(0.25, 0.0, 0.75, 0.5))
        );
        let perspective = Mat4::perspective_infinite_reverse_rh(0.8, 1.5, 0.1);
        assert!(project_bounds(perspective, &bounds).is_none());
    }

    #[test]
    fn extracts_visible_descendant_without_a_synced_render_entity() {
        let mut app = App::new();
        app.init_resource::<MainWorld>()
            .init_resource::<ExtractedSelection>()
            .add_systems(Update, extract_selection);
        let camera = Entity::from_raw_u32(42).unwrap();
        let selected_mesh;
        {
            let mut main = app.world_mut().resource_mut::<MainWorld>();
            let root = main.spawn_empty().id();
            let root_camera = main
                .spawn((
                    Camera::default(),
                    RenderEntity::from(camera),
                    SelectionOutline(Some(root)),
                ))
                .id();
            let visible = ViewVisibility::VISIBLE;
            let mesh = (
                Mesh3d::default(),
                MeshMaterial3d::<StandardMaterial>::default(),
                InheritedVisibility::VISIBLE,
                visible,
            );
            main.spawn(mesh.clone()); // Unrelated scene mesh.
            let hidden = main
                .spawn(mesh.clone())
                .insert(InheritedVisibility::HIDDEN)
                .id();
            selected_mesh = main.spawn(mesh).id();
            main.entity_mut(root).add_children(&[hidden, selected_mesh]);
            assert!(main.get::<RenderEntity>(selected_mesh).is_none());
            assert!(main.get::<Camera>(root_camera).unwrap().is_active);
        }
        app.update();
        let outline = app.world().resource::<ExtractedSelection>();
        assert_eq!(outline.camera, Some(camera));
        assert_eq!(
            outline.meshes,
            [(Entity::PLACEHOLDER, selected_mesh.into())]
        );
    }
}
