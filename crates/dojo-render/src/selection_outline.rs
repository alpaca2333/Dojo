//! Edit-only screen-space selection silhouette. Reuse Bevy's material depth prepass for
//! the selected meshes, without another camera, cloned mesh entities or material overrides.

use std::any::TypeId;

use bevy::{
    core_pipeline::{
        core_3d::{
            graph::{Core3d, Node3d},
            CORE_3D_DEPTH_FORMAT,
        },
        fullscreen_vertex_shader::fullscreen_shader_vertex_state,
        prepass::{AlphaMask3dPrepass, DepthPrepass, Opaque3dPrepass},
    },
    ecs::query::QueryItem,
    pbr::{MeshInputUniform, MeshPipeline, MeshUniform},
    prelude::*,
    render::{
        batching::gpu_preprocessing::{
            delete_old_work_item_buffers, BatchedInstanceBuffers, PreprocessWorkItemBuffer,
        },
        camera::ExtractedCamera,
        render_graph::{
            NodeRunError, RenderGraphApp, RenderGraphContext, RenderLabel, ViewNode, ViewNodeRunner,
        },
        render_phase::ViewBinnedRenderPhases,
        render_resource::*,
        renderer::{RenderContext, RenderDevice},
        sync_world::{MainEntity, RenderEntity},
        texture::TextureCache,
        view::{ExtractedView, RenderVisibleEntities, ViewTarget},
        Extract, ExtractSchedule, Render, RenderApp, RenderSet,
    },
};

use crate::LfpStyleMaterial;

/// Entity hierarchy to outline, stored on the HDR Edit camera only.
#[derive(Component, Default, PartialEq, Eq)]
pub struct SelectionOutline(pub Option<Entity>);

pub(crate) struct SelectionOutlinePlugin;

impl Plugin for SelectionOutlinePlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/selection_outline.wgsl",
            include_bytes!("shaders/selection_outline.wgsl"),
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
                    retain_mask_work_items
                        .in_set(RenderSet::ManageViews)
                        .before(delete_old_work_item_buffers::<MeshPipeline>),
                    prepare_mask_view
                        .in_set(RenderSet::ManageViews)
                        .after(delete_old_work_item_buffers::<MeshPipeline>),
                    prepare_mask_texture.in_set(RenderSet::PrepareBindGroups),
                ),
            )
            .add_render_graph_node::<ViewNodeRunner<OutlineNode>>(Core3d, OutlineLabel)
            .add_render_graph_edges(
                Core3d,
                (
                    Node3d::Tonemapping,
                    OutlineLabel,
                    Node3d::EndMainPassPostProcessing,
                ),
            );
    }

    fn finish(&self, app: &mut App) {
        if let Some(render_app) = app.get_sub_app_mut(RenderApp) {
            render_app.init_resource::<OutlinePipeline>();
        }
    }
}

#[derive(Resource, Default)]
struct ExtractedSelection {
    camera: Option<Entity>,
    meshes: Vec<(Entity, MainEntity)>,
}

type OutlineMeshes<'w, 's> = Query<
    'w,
    's,
    (
        Option<RenderEntity>,
        &'static InheritedVisibility,
        &'static ViewVisibility,
    ),
    (
        With<Mesh3d>,
        Or<(
            With<MeshMaterial3d<StandardMaterial>>,
            With<MeshMaterial3d<LfpStyleMaterial>>,
        )>,
    ),
>;

fn extract_selection(
    mut selection: ResMut<ExtractedSelection>,
    cameras: Extract<Query<(RenderEntity, &Camera, &SelectionOutline)>>,
    children: Extract<Query<&Children>>,
    meshes: Extract<OutlineMeshes>,
    mut stack: Local<Vec<Entity>>,
) {
    selection.camera = None;
    selection.meshes.clear();
    for (render_camera, camera, outline) in &cameras {
        let Some(root) = outline.0.filter(|_| camera.is_active) else {
            continue;
        };
        // Visit only the selection subtree. This also picks up asynchronously spawned glTF
        // children, and uses the normal visibility results rather than culling a second view.
        stack.push(root);
        while let Some(node) = stack.pop() {
            if let Ok((render_entity, inherited, visible)) = meshes.get(node) {
                if inherited.get() && visible.get() {
                    // Standard mesh prepass draw commands use MainEntity; a mesh is not
                    // necessarily synced as an ECS entity in the render world.
                    selection
                        .meshes
                        .push((render_entity.unwrap_or(Entity::PLACEHOLDER), node.into()));
                }
            }
            if let Ok(children) = children.get(node) {
                stack.extend(children.iter().copied());
            }
        }
        if !selection.meshes.is_empty() {
            selection.camera = Some(render_camera);
            break;
        }
    }
}

#[derive(Resource, Default)]
struct OutlineMask {
    view: Option<Entity>,
    work_items: Option<PreprocessWorkItemBuffer>,
    texture: Option<OutlineTexture>,
}

// Keep the bind group until the mask texture is replaced (e.g. on viewport resize).
struct OutlineTexture {
    camera: Entity,
    depth: TextureView,
    bind_group: BindGroup,
}

type MeshBatchBuffers = BatchedInstanceBuffers<MeshUniform, MeshInputUniform>;

fn retain_mask_work_items(
    mut mask: ResMut<OutlineMask>,
    batches: Option<ResMut<MeshBatchBuffers>>,
) {
    // Bevy 0.15 removes GPU batching buffers for views without a color target. Hold our
    // depth-only view's buffer across that cleanup so an idle selection does not reallocate it.
    if let (Some(view), Some(mut batches)) = (mask.view, batches) {
        mask.work_items = batches.work_item_buffers.remove(&view);
    }
}

/// Give Bevy's prepass queue/batcher a view containing just the selection. It has no
/// ExtractedCamera or color target, so no main, shadow or post-processing passes run for it.
fn prepare_mask_view(
    mut commands: Commands,
    mut selection: ResMut<ExtractedSelection>,
    mut mask: ResMut<OutlineMask>,
    cameras: Query<(&ExtractedCamera, &ExtractedView, &Msaa)>,
    mut mask_meshes: Query<(&mut RenderVisibleEntities, &mut Msaa), Without<ExtractedCamera>>,
    mut opaque: ResMut<ViewBinnedRenderPhases<Opaque3dPrepass>>,
    mut alpha: ResMut<ViewBinnedRenderPhases<AlphaMask3dPrepass>>,
    batches: Option<ResMut<MeshBatchBuffers>>,
) {
    let work_items = mask.work_items.take();
    let Some((_, view, msaa)) = selection.camera.and_then(|id| cameras.get(id).ok()) else {
        if let Some(id) = mask.view.take() {
            commands.entity(id).despawn();
            mask.texture = None;
        }
        return;
    };

    let mesh_type = TypeId::of::<With<Mesh3d>>();
    let id = if let Some(id) = mask.view {
        let (mut meshes, mut mask_msaa) = mask_meshes.get_mut(id).expect("outline mask view");
        mask_msaa.set_if_neq(*msaa);
        // Reuse the two vectors on either side of extraction.
        std::mem::swap(
            meshes.entities.get_mut(&mesh_type).unwrap(),
            &mut selection.meshes,
        );
        id
    } else {
        let mut meshes = RenderVisibleEntities::default();
        meshes
            .entities
            .insert(mesh_type, std::mem::take(&mut selection.meshes));
        let id = commands
            .spawn((
                meshes,
                *msaa,
                DepthPrepass,
                // Required by the queue and GPU batcher. The mask draw binds the actual Edit
                // view's uniforms, so this auxiliary view never needs camera synchronization.
                ExtractedView {
                    clip_from_view: Mat4::IDENTITY,
                    world_from_view: GlobalTransform::IDENTITY,
                    clip_from_world: None,
                    hdr: false,
                    viewport: view.viewport,
                    color_grading: default(),
                },
            ))
            .id();
        mask.view = Some(id);
        id
    };
    if let (Some(items), Some(mut batches)) = (work_items, batches) {
        batches.work_item_buffers.insert(id, items);
    }
    opaque.insert_or_clear(id);
    alpha.insert_or_clear(id);
}

fn prepare_mask_texture(
    selection: Res<ExtractedSelection>,
    mut mask: ResMut<OutlineMask>,
    views: Query<(&ExtractedCamera, &Msaa)>,
    opaque: Res<ViewBinnedRenderPhases<Opaque3dPrepass>>,
    alpha: Res<ViewBinnedRenderPhases<AlphaMask3dPrepass>>,
    mut cache: ResMut<TextureCache>,
    device: Res<RenderDevice>,
    pipeline: Res<OutlinePipeline>,
) {
    let Some(view) = selection.camera else {
        return;
    };
    let (Ok((camera, msaa)), Some(mask_view)) = (views.get(view), mask.view) else {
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
                sample_count: msaa.samples(),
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
    let variant = pipeline.variant(*msaa);
    let group = device.create_bind_group(
        "selection outline depth",
        &variant.layout,
        &BindGroupEntries::single(&depth),
    );
    mask.texture = Some(OutlineTexture {
        camera: view,
        depth,
        bind_group: group,
    });
}

#[derive(Resource)]
struct OutlinePipeline([OutlineVariant; 2]);

struct OutlineVariant {
    layout: BindGroupLayout,
    pipeline: CachedRenderPipelineId,
}

impl OutlinePipeline {
    fn variant(&self, msaa: Msaa) -> &OutlineVariant {
        &self.0[usize::from(msaa != Msaa::Off)]
    }
}

impl FromWorld for OutlinePipeline {
    fn from_world(world: &mut World) -> Self {
        let device = world.resource::<RenderDevice>();
        let cache = world.resource::<PipelineCache>();
        let shader = world
            .resource::<AssetServer>()
            .load("embedded://dojo_render/shaders/selection_outline.wgsl");
        Self([false, true].map(|multisampled| {
            use binding_types::{texture_depth_2d, texture_depth_2d_multisampled};
            let depth = if multisampled {
                texture_depth_2d_multisampled
            } else {
                texture_depth_2d
            };
            let layout = device.create_bind_group_layout(
                "selection outline depth layout",
                &BindGroupLayoutEntries::single(ShaderStages::FRAGMENT, depth()),
            );
            let pipeline = cache.queue_render_pipeline(RenderPipelineDescriptor {
                label: Some("selection outline composite".into()),
                layout: vec![layout.clone()],
                vertex: fullscreen_shader_vertex_state(),
                fragment: Some(FragmentState {
                    shader: shader.clone(),
                    shader_defs: if multisampled {
                        vec!["MULTISAMPLED".into()]
                    } else {
                        vec![]
                    },
                    entry_point: "fragment".into(),
                    targets: vec![Some(ColorTargetState {
                        format: ViewTarget::TEXTURE_FORMAT_HDR,
                        blend: Some(BlendState::ALPHA_BLENDING),
                        write_mask: ColorWrites::COLOR,
                    })],
                }),
                push_constant_ranges: vec![],
                primitive: default(),
                depth_stencil: None,
                multisample: default(),
                zero_initialize_workgroup_memory: false,
            });
            OutlineVariant { layout, pipeline }
        }))
    }
}

#[derive(Debug, Hash, PartialEq, Eq, Clone, RenderLabel)]
struct OutlineLabel;

#[derive(Default)]
struct OutlineNode;

impl ViewNode for OutlineNode {
    type ViewQuery = (&'static ExtractedCamera, &'static ViewTarget, &'static Msaa);

    fn run<'w>(
        &self,
        graph: &mut RenderGraphContext,
        context: &mut RenderContext<'w>,
        (camera, target, msaa): QueryItem<'w, Self::ViewQuery>,
        world: &'w World,
    ) -> Result<(), NodeRunError> {
        let mask = world.resource::<OutlineMask>();
        let (Some(texture), Some(mask_view)) = (&mask.texture, mask.view) else {
            return Ok(());
        };
        let view = graph.view_entity();
        if texture.camera != view || !target.is_hdr() {
            return Ok(());
        }
        let variant = world.resource::<OutlinePipeline>().variant(*msaa);
        let Some(pipeline) = world
            .resource::<PipelineCache>()
            .get_render_pipeline(variant.pipeline)
        else {
            return Ok(());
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
        pass.set_render_pipeline(pipeline);
        pass.set_bind_group(0, &texture.bind_group, &[]);
        pass.draw(0..3, 0..1);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::render::MainWorld;

    #[test]
    fn extracts_visible_descendant_without_a_synced_render_entity() {
        let mut app = App::new();
        app.init_resource::<MainWorld>()
            .init_resource::<ExtractedSelection>()
            .add_systems(Update, extract_selection);
        let camera = Entity::from_raw(42);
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
            let mut visible = ViewVisibility::default();
            visible.set();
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
