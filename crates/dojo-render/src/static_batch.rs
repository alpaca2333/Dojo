//! Spatial static mesh batcher for PIE worlds.
//!
//! Merges non-skinned, non-script-controlled `DojoEntityMobility(EntityMobility::Static)` meshes
//! sharing the same deduplicated `LfpStyleMaterial`, shadow flags, and coarse spatial cell into a
//! small set of world-space baked `Mesh`es, then strips the original child `Mesh3d` components
//! (despawning leaf-only glTF mesh nodes) while keeping all root entities, physics colliders, and
//! scripts intact.
//!
//! Collapses dense multi-material glTF scenes (e.g. AsterPort's 107 static models / ~1,218
//! submeshes / 860 draw calls) down to ~40-65 spatial-cell batches (~120 draw calls) with exact
//! per-cell frustum culling and zero retained CPU vertex RAM (`RenderAssetUsages::RENDER_WORLD`).

use std::collections::HashMap;

use bevy::{
    asset::RenderAssetUsages,
    camera::{
        primitives::Aabb,
        visibility::{InheritedVisibility, RenderLayers},
    },
    ecs::query::QueryData,
    light::{NotShadowCaster, NotShadowReceiver},
    mesh::{
        morph::MeshMorphWeights, skinning::SkinnedMesh, Indices, PrimitiveTopology,
        VertexAttributeValues,
    },
    prelude::*,
    transform::TransformSystems,
};
use dojo_schema::EntityMobility;

use crate::{
    mesh_overlay::{ComponentMaterials, OverlayDraw},
    DojoEntityMarker, DojoEntityMobility, LfpStyleMaterial, ModelMeshMeta, ModelMeshReady,
};

/// Default coarse spatial cell size (in meters) for static mesh batching.
/// Centered on the world origin (`[-cell/2, +cell/2]`) so arenas centered around `(0, 0)`
/// collapse into minimal draw calls (~30/pass on AsterPort) while larger worlds still
/// partition into frustum-cullable spatial chunks.
pub const DEFAULT_STATIC_BATCH_CELL_SIZE: f32 = 160.0;

/// Maximum vertices per merged static batch mesh before spilling into an extra chunk.
const MAX_VERTS_PER_BATCH: usize = 350_000;

/// Marker inserted on a `ModelMeshMeta` entity once its optional `.dmesh.json` sidecar and
/// assigned `.dmat.json` material slots have finished loading and been applied to child drawables.
/// `batch_static_scene_meshes` waits for this marker before baking any static model so sidecar
/// materials (including textures/normal maps) are never raced by placeholder glTF materials.
#[derive(Component, Debug, Default, Clone, Copy)]
pub struct ModelMaterialsReady;

/// Marker placed on a world root (e.g. PIE `root_entity`) to enable automatic one-shot static
/// mesh batching once all static glTF models and material upgrades under this root are ready.
#[derive(Component, Debug, Clone)]
pub struct StaticBatchRoot {
    pub layer: RenderLayers,
    pub cell_size: f32,
    pub batched: bool,
}

impl StaticBatchRoot {
    pub fn new(layer: RenderLayers) -> Self {
        Self {
            layer,
            cell_size: DEFAULT_STATIC_BATCH_CELL_SIZE,
            batched: false,
        }
    }
}

/// Marker opting a `Static` root entity out of static mesh batching (e.g. entities with scripts
/// that may toggle visibility/enable state or attach dynamic overlays at runtime).
#[derive(Component, Debug, Default, Clone, Copy)]
pub struct StaticBatchExcluded;

/// Marker placed on merged static batch mesh entities spawned under a `StaticBatchRoot`.
#[derive(Component, Debug, Default, Clone, Copy)]
pub struct StaticBatchMesh;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct BatchBucketKey {
    cell_x: i32,
    cell_z: i32,
    material_id: AssetId<LfpStyleMaterial>,
    cast_shadow: bool,
    receive_shadow: bool,
    needs_uv: bool,
    needs_tangent: bool,
    has_color: bool,
}

struct CandidateSubmesh {
    entity: Entity,
    is_root_marker: bool,
    has_children: bool,
    mesh_id: AssetId<Mesh>,
    material: Handle<LfpStyleMaterial>,
    world_transform: GlobalTransform,
}

fn material_needs_uv(mat: &LfpStyleMaterial) -> bool {
    let b = &mat.base;
    mat.extension.shader.is_some()
        || mat.extension.vertex_shader.is_some()
        || mat.extension.mask.is_some()
        || b.base_color_texture.is_some()
        || b.emissive_texture.is_some()
        || b.metallic_roughness_texture.is_some()
        || b.normal_map_texture.is_some()
        || b.occlusion_texture.is_some()
        || b.depth_map.is_some()
}

fn material_needs_tangent(mat: &LfpStyleMaterial) -> bool {
    mat.base.normal_map_texture.is_some()
}

fn mesh_local_center(mesh: &Mesh) -> Option<Vec3> {
    let Some(VertexAttributeValues::Float32x3(positions)) =
        mesh.attribute(Mesh::ATTRIBUTE_POSITION)
    else {
        return None;
    };
    if positions.is_empty() {
        return None;
    }
    let mut min = Vec3::splat(f32::INFINITY);
    let mut max = Vec3::splat(f32::NEG_INFINITY);
    for &p in positions {
        let v = Vec3::from_array(p);
        min = min.min(v);
        max = max.max(v);
    }
    Some((min + max) * 0.5)
}

struct MergedChunk {
    mesh: Mesh,
    aabb: Aabb,
    sources: Vec<(Entity, bool, bool)>,
}

fn build_merged_chunks(
    candidates: &[CandidateSubmesh],
    meshes: &Assets<Mesh>,
    needs_uv: bool,
    needs_tangent: bool,
    has_color: bool,
) -> Vec<MergedChunk> {
    let mut chunks = Vec::new();
    let mut positions: Vec<[f32; 3]> = Vec::new();
    let mut normals: Vec<[f32; 3]> = Vec::new();
    let mut uvs: Vec<[f32; 2]> = Vec::new();
    let mut tangents: Vec<[f32; 4]> = Vec::new();
    let mut colors: Vec<[f32; 4]> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut sources: Vec<(Entity, bool, bool)> = Vec::new();
    let mut min = Vec3::splat(f32::INFINITY);
    let mut max = Vec3::splat(f32::NEG_INFINITY);

    let flush_chunk = |positions: &mut Vec<[f32; 3]>,
                       normals: &mut Vec<[f32; 3]>,
                       uvs: &mut Vec<[f32; 2]>,
                       tangents: &mut Vec<[f32; 4]>,
                       colors: &mut Vec<[f32; 4]>,
                       indices: &mut Vec<u32>,
                       sources: &mut Vec<(Entity, bool, bool)>,
                       min: &mut Vec3,
                       max: &mut Vec3,
                       chunks: &mut Vec<MergedChunk>| {
        if positions.is_empty() || indices.is_empty() {
            positions.clear();
            normals.clear();
            uvs.clear();
            tangents.clear();
            colors.clear();
            indices.clear();
            sources.clear();
            *min = Vec3::splat(f32::INFINITY);
            *max = Vec3::splat(f32::NEG_INFINITY);
            return;
        }
        let mut merged = Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::RENDER_WORLD,
        );
        merged.insert_attribute(Mesh::ATTRIBUTE_POSITION, std::mem::take(positions));
        merged.insert_attribute(Mesh::ATTRIBUTE_NORMAL, std::mem::take(normals));
        if needs_uv {
            merged.insert_attribute(Mesh::ATTRIBUTE_UV_0, std::mem::take(uvs));
        } else {
            uvs.clear();
        }
        if needs_tangent {
            merged.insert_attribute(Mesh::ATTRIBUTE_TANGENT, std::mem::take(tangents));
        } else {
            tangents.clear();
        }
        if has_color {
            merged.insert_attribute(Mesh::ATTRIBUTE_COLOR, std::mem::take(colors));
        } else {
            colors.clear();
        }
        merged.insert_indices(Indices::U32(std::mem::take(indices)));
        let aabb = Aabb::from_min_max(*min, *max);
        chunks.push(MergedChunk {
            mesh: merged,
            aabb,
            sources: std::mem::take(sources),
        });
        *min = Vec3::splat(f32::INFINITY);
        *max = Vec3::splat(f32::NEG_INFINITY);
    };

    for cand in candidates {
        let Some(src_mesh) = meshes.get(cand.mesh_id) else {
            continue;
        };
        if src_mesh.primitive_topology() != PrimitiveTopology::TriangleList {
            continue;
        }
        let Some(VertexAttributeValues::Float32x3(src_pos)) =
            src_mesh.attribute(Mesh::ATTRIBUTE_POSITION)
        else {
            continue;
        };
        let Some(VertexAttributeValues::Float32x3(src_norm)) =
            src_mesh.attribute(Mesh::ATTRIBUTE_NORMAL)
        else {
            continue;
        };
        if src_pos.is_empty() || src_pos.len() != src_norm.len() {
            continue;
        }
        let src_uv = if needs_uv {
            match src_mesh.attribute(Mesh::ATTRIBUTE_UV_0) {
                Some(VertexAttributeValues::Float32x2(v)) if v.len() == src_pos.len() => Some(v),
                _ => None,
            }
        } else {
            None
        };
        let src_tan = if needs_tangent {
            match src_mesh.attribute(Mesh::ATTRIBUTE_TANGENT) {
                Some(VertexAttributeValues::Float32x4(v)) if v.len() == src_pos.len() => Some(v),
                _ => None,
            }
        } else {
            None
        };
        let src_col = if has_color {
            match src_mesh.attribute(Mesh::ATTRIBUTE_COLOR) {
                Some(VertexAttributeValues::Float32x4(v)) if v.len() == src_pos.len() => Some(v),
                _ => None,
            }
        } else {
            None
        };

        if !positions.is_empty() && positions.len() + src_pos.len() > MAX_VERTS_PER_BATCH {
            flush_chunk(
                &mut positions,
                &mut normals,
                &mut uvs,
                &mut tangents,
                &mut colors,
                &mut indices,
                &mut sources,
                &mut min,
                &mut max,
                &mut chunks,
            );
        }

        let base_vertex = positions.len() as u32;
        let affine = cand.world_transform.affine();
        let det = affine.matrix3.determinant();
        let flip_winding = det < 0.0;
        let normal_mat = if det.abs() > 1e-12 {
            affine.matrix3.inverse().transpose()
        } else {
            affine.matrix3
        };

        positions.reserve(src_pos.len());
        normals.reserve(src_norm.len());
        for (&p, &n) in src_pos.iter().zip(src_norm.iter()) {
            let wp = affine.transform_point3(Vec3::from_array(p));
            min = min.min(wp);
            max = max.max(wp);
            positions.push(wp.to_array());
            let wn = normal_mat.mul_vec3(Vec3::from_array(n)).normalize_or_zero();
            normals.push(wn.to_array());
        }
        if needs_uv {
            if let Some(u) = src_uv {
                uvs.extend_from_slice(u);
            } else {
                uvs.resize(positions.len(), [0.0, 0.0]);
            }
        }
        if needs_tangent {
            if let Some(t) = src_tan {
                tangents.reserve(t.len());
                let sign = if flip_winding { -1.0 } else { 1.0 };
                for &tv in t {
                    let wt = affine
                        .matrix3
                        .mul_vec3(Vec3::new(tv[0], tv[1], tv[2]))
                        .normalize_or_zero();
                    tangents.push([wt.x, wt.y, wt.z, tv[3] * sign]);
                }
            } else {
                tangents.resize(positions.len(), [1.0, 0.0, 0.0, 1.0]);
            }
        }
        if has_color {
            if let Some(c) = src_col {
                colors.extend_from_slice(c);
            } else {
                colors.resize(positions.len(), [1.0, 1.0, 1.0, 1.0]);
            }
        }

        match src_mesh.indices() {
            Some(Indices::U16(idx)) => {
                indices.reserve(idx.len());
                for tri in idx.chunks_exact(3) {
                    if flip_winding {
                        indices.push(base_vertex + tri[0] as u32);
                        indices.push(base_vertex + tri[2] as u32);
                        indices.push(base_vertex + tri[1] as u32);
                    } else {
                        indices.push(base_vertex + tri[0] as u32);
                        indices.push(base_vertex + tri[1] as u32);
                        indices.push(base_vertex + tri[2] as u32);
                    }
                }
            }
            Some(Indices::U32(idx)) => {
                indices.reserve(idx.len());
                for tri in idx.chunks_exact(3) {
                    if flip_winding {
                        indices.push(base_vertex + tri[0]);
                        indices.push(base_vertex + tri[2]);
                        indices.push(base_vertex + tri[1]);
                    } else {
                        indices.push(base_vertex + tri[0]);
                        indices.push(base_vertex + tri[1]);
                        indices.push(base_vertex + tri[2]);
                    }
                }
            }
            None => {
                let count = src_pos.len() as u32;
                indices.reserve(src_pos.len());
                for i in (0..count - (count % 3)).step_by(3) {
                    if flip_winding {
                        indices.push(base_vertex + i);
                        indices.push(base_vertex + i + 2);
                        indices.push(base_vertex + i + 1);
                    } else {
                        indices.push(base_vertex + i);
                        indices.push(base_vertex + i + 1);
                        indices.push(base_vertex + i + 2);
                    }
                }
            }
        }

        sources.push((cand.entity, cand.is_root_marker, cand.has_children));
    }

    flush_chunk(
        &mut positions,
        &mut normals,
        &mut uvs,
        &mut tangents,
        &mut colors,
        &mut indices,
        &mut sources,
        &mut min,
        &mut max,
        &mut chunks,
    );
    chunks
}

#[derive(QueryData)]
struct SubmeshNode {
    mesh3d: Option<&'static Mesh3d>,
    lfp_mat: Option<&'static MeshMaterial3d<LfpStyleMaterial>>,
    has_std_mat: Has<MeshMaterial3d<StandardMaterial>>,
    gxf: Option<&'static GlobalTransform>,
    inh_vis: Option<&'static InheritedVisibility>,
    has_skin: Has<SkinnedMesh>,
    has_morph: Has<MeshMorphWeights>,
    no_shadow_cast: Has<NotShadowCaster>,
    no_shadow_recv: Has<NotShadowReceiver>,
    is_overlay: Has<OverlayDraw>,
    is_root_marker: Has<DojoEntityMarker>,
    has_model_meta: Has<ModelMeshMeta>,
    has_model_ready: Has<ModelMeshReady>,
    has_materials_ready: Has<ModelMaterialsReady>,
    comp_mats: Option<&'static ComponentMaterials>,
    node_children: Option<&'static Children>,
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn batch_static_scene_meshes(
    mut commands: Commands,
    mut meshes: ResMut<Assets<Mesh>>,
    lfp_mats: Res<Assets<LfpStyleMaterial>>,
    mut roots: Query<(Entity, &mut StaticBatchRoot, &Children)>,
    children_q: Query<&Children>,
    static_markers: Query<(&DojoEntityMobility, Has<StaticBatchExcluded>), With<DojoEntityMarker>>,
    submesh_q: Query<SubmeshNode>,
) {
    for (root_ent, mut batch_root, root_children) in &mut roots {
        if batch_root.batched {
            continue;
        }

        let cell_size = batch_root.cell_size.max(8.0);
        let half_cell = cell_size * 0.5;
        let mut waiting_for_assets = false;
        let mut eligible_roots: Vec<Entity> = Vec::new();

        // 1. Collect all Static DojoEntityMarker entities under this world root (DFS through
        //    entity hierarchy so nested static entities are discovered too).
        let mut scan_stack: Vec<(Entity, bool)> =
            root_children.iter().map(|e| (e, false)).collect();
        while let Some((ent, ancestor_excluded)) = scan_stack.pop() {
            if let Ok((mobility, excluded)) = static_markers.get(ent) {
                let is_excluded =
                    ancestor_excluded || excluded || mobility.0 != EntityMobility::Static;
                if !is_excluded {
                    eligible_roots.push(ent);
                }
                if let Ok(ch) = children_q.get(ent) {
                    for c in ch.iter() {
                        scan_stack.push((c, is_excluded));
                    }
                }
            }
        }

        // 2. Gather candidate submeshes for every eligible static root.
        //    Note: `ModelMeshMeta`, `ModelMeshReady`, `ModelMaterialsReady`, and
        //    `ComponentMaterials` live on the child `ModelMesh:<id>` entity spawned by
        //    `scene_spawner`, so readiness and overlay checks MUST happen during this subtree walk.
        let mut buckets: HashMap<BatchBucketKey, Vec<CandidateSubmesh>> = HashMap::new();
        let mut subtree_stack: Vec<Entity> = Vec::new();

        'roots: for static_root in eligible_roots {
            // Check if this static entity's own mesh subtree contains skinned/morph/un-upgraded meshes.
            subtree_stack.clear();
            subtree_stack.push(static_root);
            let mut local_candidates: Vec<(BatchBucketKey, CandidateSubmesh)> = Vec::new();
            let mut skip_subtree = false;

            while let Some(node) = subtree_stack.pop() {
                if node != static_root && static_markers.contains(node) {
                    // Nested DojoEntityMarker is handled as its own entry in `eligible_roots`.
                    continue;
                }
                let Ok(item) = submesh_q.get(node) else {
                    continue;
                };
                if item.has_skin
                    || item.has_morph
                    || item.is_overlay
                    || item.comp_mats.is_some_and(|cm| cm.overlay.is_some())
                {
                    skip_subtree = true;
                    break;
                }
                if item.has_model_meta && (!item.has_model_ready || !item.has_materials_ready) {
                    waiting_for_assets = true;
                    break 'roots;
                }
                if item.has_std_mat {
                    waiting_for_assets = true;
                    break 'roots;
                }
                if let Some(ch) = item.node_children {
                    for c in ch.iter() {
                        subtree_stack.push(c);
                    }
                }
                let (Some(mesh3d), Some(lfp_mat), Some(gxf)) =
                    (item.mesh3d, item.lfp_mat, item.gxf)
                else {
                    continue;
                };
                if item.inh_vis.is_some_and(|v| !v.get()) {
                    continue;
                }
                let Some(src_mesh) = meshes.get(&mesh3d.0) else {
                    waiting_for_assets = true;
                    break 'roots;
                };
                let Some(mat_asset) = lfp_mats.get(&lfp_mat.0) else {
                    waiting_for_assets = true;
                    break 'roots;
                };
                if src_mesh.primitive_topology() != PrimitiveTopology::TriangleList {
                    continue;
                }
                let needs_uv = material_needs_uv(mat_asset);
                if needs_uv && src_mesh.attribute(Mesh::ATTRIBUTE_UV_1).is_some() {
                    continue;
                }
                let Some(local_center) = mesh_local_center(src_mesh) else {
                    continue;
                };
                let world_center = gxf.affine().transform_point3(local_center);
                let key = BatchBucketKey {
                    cell_x: ((world_center.x + half_cell) / cell_size).floor() as i32,
                    cell_z: ((world_center.z + half_cell) / cell_size).floor() as i32,
                    material_id: lfp_mat.0.id(),
                    cast_shadow: !item.no_shadow_cast,
                    receive_shadow: !item.no_shadow_recv,
                    needs_uv,
                    needs_tangent: material_needs_tangent(mat_asset),
                    has_color: src_mesh.attribute(Mesh::ATTRIBUTE_COLOR).is_some(),
                };
                local_candidates.push((
                    key,
                    CandidateSubmesh {
                        entity: node,
                        is_root_marker: item.is_root_marker,
                        has_children: item.node_children.is_some_and(|c| !c.is_empty()),
                        mesh_id: mesh3d.0.id(),
                        material: lfp_mat.0.clone(),
                        world_transform: *gxf,
                    },
                ));
            }
            if !skip_subtree {
                for (key, cand) in local_candidates {
                    buckets.entry(key).or_default().push(cand);
                }
            }
        }

        if waiting_for_assets {
            continue;
        }

        // 3. Merge every bucket with >= 2 submeshes into spatial-cell baked meshes.
        let mut merged_submeshes = 0usize;
        let mut spawned_batches = 0usize;
        let mut uv_batches = 0usize;
        let mut tangent_batches = 0usize;
        let mut despawned_nodes = 0usize;

        for (key, mut cands) in buckets {
            if cands.len() < 2 {
                continue;
            }
            cands.sort_by_key(|c| c.entity.index());
            let mat_handle = cands[0].material.clone();
            let chunks = build_merged_chunks(
                &cands,
                &meshes,
                key.needs_uv,
                key.needs_tangent,
                key.has_color,
            );
            for chunk in chunks {
                if chunk.sources.len() < 2 {
                    continue;
                }
                let mesh_handle = meshes.add(chunk.mesh);
                let mut ec = commands.spawn((
                    Name::new(format!("StaticBatch({},{})", key.cell_x, key.cell_z)),
                    StaticBatchMesh,
                    Mesh3d(mesh_handle),
                    MeshMaterial3d(mat_handle.clone()),
                    chunk.aabb,
                    Transform::IDENTITY,
                    Visibility::Visible,
                    batch_root.layer.clone(),
                ));
                if !key.cast_shadow {
                    ec.insert(NotShadowCaster);
                }
                if !key.receive_shadow {
                    ec.insert(NotShadowReceiver);
                }
                let batch_ent = ec.id();
                commands.entity(root_ent).add_child(batch_ent);
                spawned_batches += 1;
                if key.needs_uv {
                    uv_batches += 1;
                }
                if key.needs_tangent {
                    tangent_batches += 1;
                }

                for (src_ent, is_root_marker, has_children) in chunk.sources {
                    merged_submeshes += 1;
                    if !is_root_marker && !has_children {
                        commands.entity(src_ent).try_despawn();
                        despawned_nodes += 1;
                    } else {
                        commands
                            .entity(src_ent)
                            .remove::<(Mesh3d, MeshMaterial3d<LfpStyleMaterial>)>();
                    }
                }
            }
        }

        batch_root.batched = true;
        if spawned_batches > 0 {
            info!(
                "Dojo StaticBatch: merged {merged_submeshes} static submesh(es) into {spawned_batches} spatial batch mesh(es) ({uv_batches} UV, {tangent_batches} tangent, despawned {despawned_nodes} leaf node(s))"
            );
        }
    }
}

pub struct StaticBatchPlugin;

impl Plugin for StaticBatchPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            PostUpdate,
            batch_static_scene_meshes.after(TransformSystems::Propagate),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit_tri_mesh() -> Mesh {
        let mut m = Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::default(),
        );
        m.insert_attribute(
            Mesh::ATTRIBUTE_POSITION,
            vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
        );
        m.insert_attribute(
            Mesh::ATTRIBUTE_NORMAL,
            vec![[0.0, 0.0, 1.0], [0.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
        );
        m.insert_indices(Indices::U16(vec![0, 1, 2]));
        m
    }

    #[test]
    fn merges_static_meshes_and_preserves_excluded_or_movable() {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, TransformPlugin, StaticBatchPlugin))
            .init_resource::<Assets<Mesh>>()
            .init_resource::<Assets<LfpStyleMaterial>>();

        let (mesh_handle, mat_handle) = {
            let mut meshes = app.world_mut().resource_mut::<Assets<Mesh>>();
            let mh = meshes.add(unit_tri_mesh());
            let mut mats = app.world_mut().resource_mut::<Assets<LfpStyleMaterial>>();
            let lfp = mats.add(LfpStyleMaterial::default());
            (mh, lfp)
        };

        let root = app
            .world_mut()
            .spawn((
                StaticBatchRoot::new(RenderLayers::layer(1)),
                Transform::IDENTITY,
                Visibility::Visible,
            ))
            .id();

        // Two static entities (one with mirrored scale) should merge into 1 batch mesh.
        let s1 = app
            .world_mut()
            .spawn((
                DojoEntityMarker {
                    entity_id: "s1".into(),
                    domain_id: "pie".into(),
                },
                DojoEntityMobility(EntityMobility::Static),
                Mesh3d(mesh_handle.clone()),
                MeshMaterial3d(mat_handle.clone()),
                Transform::from_xyz(1.0, 0.0, 0.0),
                Visibility::Visible,
                InheritedVisibility::VISIBLE,
            ))
            .id();
        let s2 = app
            .world_mut()
            .spawn((
                DojoEntityMarker {
                    entity_id: "s2".into(),
                    domain_id: "pie".into(),
                },
                DojoEntityMobility(EntityMobility::Static),
                Mesh3d(mesh_handle.clone()),
                MeshMaterial3d(mat_handle.clone()),
                Transform::from_xyz(3.0, 0.0, 0.0).with_scale(Vec3::new(-1.0, 1.0, 1.0)),
                Visibility::Visible,
                InheritedVisibility::VISIBLE,
            ))
            .id();
        // One movable entity must remain untouched.
        let m1 = app
            .world_mut()
            .spawn((
                DojoEntityMarker {
                    entity_id: "m1".into(),
                    domain_id: "pie".into(),
                },
                DojoEntityMobility(EntityMobility::Movable),
                Mesh3d(mesh_handle.clone()),
                MeshMaterial3d(mat_handle.clone()),
                Transform::from_xyz(5.0, 0.0, 0.0),
                Visibility::Visible,
                InheritedVisibility::VISIBLE,
            ))
            .id();
        app.world_mut().entity_mut(root).add_children(&[s1, s2, m1]);

        app.update();

        let world = app.world();
        assert!(world.get::<StaticBatchRoot>(root).unwrap().batched);
        assert!(world.get::<Mesh3d>(s1).is_none(), "s1 Mesh3d should be stripped");
        assert!(world.get::<Mesh3d>(s2).is_none(), "s2 Mesh3d should be stripped");
        assert!(world.get::<Mesh3d>(m1).is_some(), "movable m1 must keep Mesh3d");

        let mut batch_q = app.world_mut().query_filtered::<&Mesh3d, With<StaticBatchMesh>>();
        let batches: Vec<_> = batch_q.iter(app.world()).collect();
        assert_eq!(batches.len(), 1);
        let merged = app.world().resource::<Assets<Mesh>>().get(&batches[0].0).unwrap();
        assert_eq!(merged.count_vertices(), 6);
        let Indices::U32(idx) = merged.indices().unwrap() else {
            panic!("expected u32 indices");
        };
        // Second triangle had negative scale determinant so winding must be flipped [3, 5, 4].
        assert_eq!(idx.as_slice(), &[0, 1, 2, 3, 5, 4]);
    }

    #[test]
    fn waits_for_model_materials_ready_and_preserves_uv_tangent_across_origin() {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            TransformPlugin,
            StaticBatchPlugin,
        ));
        app.init_asset::<Mesh>();
        app.init_asset::<Image>();
        app.init_asset::<LfpStyleMaterial>();

        let mut tri = Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::default(),
        );
        tri.insert_attribute(
            Mesh::ATTRIBUTE_POSITION,
            vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
        );
        tri.insert_attribute(
            Mesh::ATTRIBUTE_NORMAL,
            vec![[0.0, 0.0, 1.0]; 3],
        );
        tri.insert_attribute(
            Mesh::ATTRIBUTE_UV_0,
            vec![[0.0, 0.0], [1.0, 0.0], [0.0, 1.0]],
        );
        tri.insert_attribute(
            Mesh::ATTRIBUTE_TANGENT,
            vec![[1.0, 0.0, 0.0, 1.0]; 3],
        );
        tri.insert_indices(Indices::U16(vec![0, 1, 2]));
        let mesh_handle = app.world_mut().resource_mut::<Assets<Mesh>>().add(tri);

        let dummy_tex = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        let placeholder_mat = app
            .world_mut()
            .resource_mut::<Assets<LfpStyleMaterial>>()
            .add(LfpStyleMaterial {
                base: StandardMaterial::default(),
                extension: crate::LfpStyleExtension::default(),
            });
        let sidecar_textured_mat = app
            .world_mut()
            .resource_mut::<Assets<LfpStyleMaterial>>()
            .add(LfpStyleMaterial {
                base: StandardMaterial {
                    base_color: Color::srgb(0.48, 0.58, 0.69),
                    base_color_texture: Some(dummy_tex.clone()),
                    normal_map_texture: Some(dummy_tex),
                    ..default()
                },
                extension: crate::LfpStyleExtension::default(),
            });

        let root = app
            .world_mut()
            .spawn((
                StaticBatchRoot::new(RenderLayers::layer(1)),
                Transform::IDENTITY,
                Visibility::Visible,
            ))
            .id();

        // Spawn two static models on opposite sides of the world origin (-5 and +5) using the
        // EXACT 3-level scene_spawner hierarchy:
        //   StaticBatchRoot -> DojoEntityMarker -> ModelMeshMeta (child) -> glTF leaf Mesh3d.
        let mut spawn_model_entity = |id: &str, pos: Vec3| -> (Entity, Entity, Entity) {
            let marker = app
                .world_mut()
                .spawn((
                    DojoEntityMarker {
                        entity_id: id.into(),
                        domain_id: "pie".into(),
                    },
                    DojoEntityMobility(EntityMobility::Static),
                    Transform::from_translation(pos),
                    Visibility::Visible,
                    InheritedVisibility::VISIBLE,
                ))
                .id();
            let model_child = app
                .world_mut()
                .spawn((
                    ModelMeshMeta {
                        asset_path: "models/AsterPort/Apron.glb".into(),
                        cast_shadow: true,
                        receive_shadow: true,
                    },
                    ModelMeshReady,
                    Transform::IDENTITY,
                    Visibility::Inherited,
                    InheritedVisibility::VISIBLE,
                ))
                .id();
            let leaf_mesh = app
                .world_mut()
                .spawn((
                    Mesh3d(mesh_handle.clone()),
                    MeshMaterial3d(placeholder_mat.clone()),
                    Transform::IDENTITY,
                    Visibility::Inherited,
                    InheritedVisibility::VISIBLE,
                ))
                .id();
            app.world_mut().entity_mut(model_child).add_child(leaf_mesh);
            app.world_mut().entity_mut(marker).add_child(model_child);
            (marker, model_child, leaf_mesh)
        };

        let (e1, mc1, leaf1) = spawn_model_entity("panel_neg", Vec3::new(-5.0, 0.0, -5.0));
        let (e2, mc2, leaf2) = spawn_model_entity("panel_pos", Vec3::new(5.0, 0.0, 5.0));
        app.world_mut().entity_mut(root).add_children(&[e1, e2]);

        // Frame 1: Must NOT batch before child ModelMeshMeta receives ModelMaterialsReady.
        app.update();
        assert!(
            !app.world().get::<StaticBatchRoot>(root).unwrap().batched,
            "batcher must wait for child ModelMeshMeta's ModelMaterialsReady before baking"
        );
        assert!(app.world().get::<Mesh3d>(leaf1).is_some());

        // Frame 2: Sidecar .dmat.json swaps textured material onto leaves and marks model_child ready.
        for (mc, leaf) in [(mc1, leaf1), (mc2, leaf2)] {
            app.world_mut()
                .entity_mut(leaf)
                .insert(MeshMaterial3d(sidecar_textured_mat.clone()));
            app.world_mut().entity_mut(mc).insert(ModelMaterialsReady);
        }
        app.update();

        assert!(app.world().get::<StaticBatchRoot>(root).unwrap().batched);
        let mut batch_q = app
            .world_mut()
            .query_filtered::<(&Mesh3d, &MeshMaterial3d<LfpStyleMaterial>), With<StaticBatchMesh>>();
        let batches: Vec<_> = batch_q.iter(app.world()).collect();
        assert_eq!(
            batches.len(),
            1,
            "origin-centered 160m cell must keep (-5,-5) and (+5,+5) in the same batch"
        );
        assert_eq!(batches[0].1 .0.id(), sidecar_textured_mat.id());
        let merged = app.world().resource::<Assets<Mesh>>().get(&batches[0].0 .0).unwrap();
        assert!(
            merged.attribute(Mesh::ATTRIBUTE_UV_0).is_some(),
            "textured .dmat.json batch must preserve UV_0"
        );
        assert!(
            merged.attribute(Mesh::ATTRIBUTE_TANGENT).is_some(),
            "normal-mapped .dmat.json batch must preserve TANGENT"
        );
    }
}
