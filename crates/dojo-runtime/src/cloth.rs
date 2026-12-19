//! Character cloth integration. Instance components die with their preview/PIE entity tree.

/// Master switch for runtime cloth mesh simulation. Disabled while keeping `ModelSidecar`
/// and `PhysicsBodyAsset` loading intact for skeletal bone dynamics.
pub(crate) const CLOTH_SIMULATION_ENABLED: bool = false;

use crate::{ActiveViewportState, AssetPreviewWorld, PieWorldSlot};
use bevy::{
    asset::{AssetLoader, LoadContext, io::Reader},
    camera::visibility::{NoFrustumCulling, RenderLayers},
    ecs::system::SystemParam,
    mesh::{
        VertexAttributeValues,
        skinning::{SkinnedMesh, SkinnedMeshInverseBindposes},
    },
    prelude::*,
};
use dojo_cloth::{
    BodyShape, ClothDocument, ClothSolver, ClothWind, CollisionCapsule, PhysicsAsset,
    SurfaceBinding,
};
use dojo_render::{
    DojoEntityMarker, DojoWorldRoot, LfpStyleMaterial, ModelMeshMeta, PreviewDebugDrawBuffer,
    WindZoneComponent,
};
use dojo_schema::ViewportTargetKind;
use std::{
    collections::HashMap,
    hash::{Hash, Hasher},
    io,
    sync::Arc,
};

/// Read-only topology compilation, shared across actors/PIE. No positions or velocities here.
#[derive(Resource, Default)]
pub(crate) struct ClothBindingCache(HashMap<(AssetId<Mesh>, u64), Arc<Vec<SurfaceBinding>>>);
impl ClothBindingCache {
    pub(crate) fn clear(&mut self) {
        self.0.clear();
    }
}
fn topology_key(surface: &dojo_cloth::ClothSurface) -> u64 {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    for v in &surface.vertices {
        v.position.map(f32::to_bits).hash(&mut hash);
        v.source_vertex.hash(&mut hash);
    }
    surface.triangles.hash(&mut hash);
    hash.finish()
}

#[derive(Asset, TypePath)]
pub(crate) struct ClothAsset {
    doc: ClothDocument,
    #[dependency]
    physics: Handle<PhysicsBodyAsset>,
}
#[derive(Asset, TypePath)]
pub(crate) struct PhysicsBodyAsset(pub PhysicsAsset);
#[derive(Asset, TypePath, Default)]
pub(crate) struct ModelSidecar {
    pub(crate) materials: HashMap<String, String>,
    #[dependency]
    cloth: Option<Handle<ClothAsset>>,
    #[dependency]
    physics: Option<Handle<PhysicsBodyAsset>>,
}
#[derive(Default, TypePath)]
pub(crate) struct ClothAssetLoader;
#[derive(Default, TypePath)]
pub(crate) struct PhysicsBodyLoader;
#[derive(Default, TypePath)]
pub(crate) struct ModelSidecarLoader;
impl AssetLoader for ClothAssetLoader {
    type Asset = ClothAsset;
    type Settings = ();
    type Error = io::Error;
    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        ctx: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let doc: ClothDocument = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        doc.validate().map_err(io::Error::other)?;
        let physics = ctx.load(doc.physics_asset.clone());
        Ok(ClothAsset { doc, physics })
    }
    fn extensions(&self) -> &[&str] {
        &["dcloth.json"]
    }
}
impl AssetLoader for PhysicsBodyLoader {
    type Asset = PhysicsBodyAsset;
    type Settings = ();
    type Error = io::Error;
    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        _: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let doc: PhysicsAsset = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        doc.validate().map_err(io::Error::other)?;
        Ok(PhysicsBodyAsset(doc))
    }
    fn extensions(&self) -> &[&str] {
        &["dphysics.json"]
    }
}
impl AssetLoader for ModelSidecarLoader {
    type Asset = ModelSidecar;
    type Settings = ();
    type Error = io::Error;
    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        ctx: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let meta: serde_json::Value = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        let materials = meta.get("materialSlots").and_then(|value| value.as_object())
            .into_iter().flatten().filter_map(|(slot, value)| {
                let path = value.as_str()?;
                dojo_schema::surface::project_file(path, ".dmat.json").then(|| (slot.clone(), path.to_owned()))
            }).collect();
        Ok(ModelSidecar {
            materials,
            cloth: meta
                .get("clothAsset")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .map(|p| ctx.load(p.to_owned())),
            physics: meta
                .get("physicsAsset")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .map(|p| ctx.load(p.to_owned())),
        })
    }
    fn extensions(&self) -> &[&str] {
        &["dmesh.json"]
    }
}

#[derive(Clone, Default)]
pub(crate) struct PreviewClothConfig {
    pub cloth: Option<ClothDocument>,
    pub physics: Option<PhysicsAsset>,
    pub show_proxy: bool,
    pub show_colliders: bool,
    pub simulate: bool,
    pub revision: u64,
}
#[derive(Resource, Default)]
pub(crate) struct ClothPreviewOverrides(pub HashMap<String, PreviewClothConfig>);
#[derive(Resource, Default)]
pub(crate) struct ClothDiagnosticsRequests(pub Vec<u32>);
impl ClothPreviewOverrides {
    pub fn configure(
        &mut self,
        owner: String,
        cloth: Option<serde_json::Value>,
        physics: Option<serde_json::Value>,
        show_proxy: bool,
        show_colliders: bool,
        simulate: bool,
        reset: bool,
    ) -> Result<(), String> {
        let cloth: Option<ClothDocument> = cloth
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| e.to_string())?;
        let physics: Option<PhysicsAsset> = physics
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| e.to_string())?;
        if let Some(c) = &cloth {
            c.validate()?;
        }
        if let Some(p) = &physics {
            p.validate()?;
        }
        if let (Some(c), Some(p)) = (&cloth, &physics) {
            if c.model_path != p.model_path {
                return Err("Cloth and physics asset modelPath differ".into());
            }
        }
        let revision = self.0.get(&owner).map_or(1, |v| {
            v.revision
                + u64::from(
                    reset || v.cloth != cloth || v.physics != physics || v.simulate != simulate,
                )
        });
        self.0.insert(
            owner,
            PreviewClothConfig {
                cloth,
                physics,
                show_proxy,
                show_colliders,
                simulate,
                revision,
            },
        );
        Ok(())
    }
}

#[derive(Component)]
pub(crate) struct ClothModelSource {
    meta: Handle<ModelSidecar>,
    owner: Option<String>,
    pie: bool,
    revision: u64,
    ready: bool,
}

/// Resolves the `.dphysics.json` body collider asset attached to a PIE actor (if any).
pub(crate) fn find_pie_physics_asset<'a>(
    root: Entity,
    models: &Query<&ClothModelSource>,
    children_q: &Query<&Children>,
    metas: &Assets<ModelSidecar>,
    cloths: &Assets<ClothAsset>,
    physics: &'a Assets<PhysicsBodyAsset>,
) -> Option<&'a PhysicsAsset> {
    let mut stack = [root; 16];
    let mut sp = 1usize;
    while sp > 0 {
        sp -= 1;
        let e = stack[sp];
        if let Ok(src) = models.get(e) {
            if let Some(meta) = metas.get(&src.meta) {
                if let Some(phys_h) = meta.physics.as_ref() {
                    if let Some(phys) = physics.get(phys_h) {
                        return Some(&phys.0);
                    }
                }
                if let Some(cloth_h) = meta.cloth.as_ref() {
                    if let Some(cloth) = cloths.get(cloth_h) {
                        if let Some(phys) = physics.get(&cloth.physics) {
                            return Some(&phys.0);
                        }
                    }
                }
            }
        }
        if let Ok(children) = children_q.get(e) {
            for child in children.iter() {
                if sp < stack.len() {
                    stack[sp] = child;
                    sp += 1;
                }
            }
        }
    }
    None
}
struct ColliderBinding {
    joint: Entity,
    local_start: Vec3,
    local_end: Vec3,
    radius: f32,
}
#[derive(Component)]
struct BodyPreview {
    owner: String,
    colliders: Vec<ColliderBinding>,
}
/// Marker on dynamic cloth output mesh entities so snapshot systems (such as afterimages)
/// know to freeze-clone the per-frame deformed mesh rather than sharing the live handle.
#[derive(Component, Clone, Copy, Debug, Default)]
pub(crate) struct ClothOutputDraw;

#[derive(Component)]
struct ClothInstance {
    root: Entity,
    owner: Option<String>,
    pie: bool,
    revision: u64,
    output: Entity,
    mesh: Handle<Mesh>,
    solver: ClothSolver,
    joints: Vec<Entity>,
    inverse_bind: Vec<Mat4>,
    matrices: Vec<Mat4>,
    positions: Vec<Vec3>,
    skin_indices: Vec<[u16; 4]>,
    skin_weights: Vec<[f32; 4]>,
    proxy: Vec<(Vec3, usize)>,
    reference_joint: Option<usize>,
    blend_reference_by_weight: bool,
    references: Vec<Vec3>,
    proxy_normals: Vec<Vec3>,
    bindings: Arc<Vec<SurfaceBinding>>,
    triangles: Vec<[u32; 3]>,
    proxy_triangles: Vec<[u32; 3]>,
    proxy_weights: Vec<f32>,
    normals: Vec<Vec3>,
    uvs: Vec<Vec2>,
    tangents: Vec<Vec3>,
    bitangents: Vec<Vec3>,
    output_positions: Vec<Vec3>,
    collider_bindings: Vec<ColliderBinding>,
    colliders: Vec<CollisionCapsule>,
    active_colliders: Vec<CollisionCapsule>,
    playback_clock: dojo_cloth::ClothPlaybackClock,
    thickness: f32,
}

#[derive(SystemParam)]
pub(crate) struct ClothQueries<'w, 's> {
    models: Query<
        'w,
        's,
        (
            Entity,
            &'static ModelMeshMeta,
            Option<&'static dojo_render::ModelMeshReady>,
        ),
        Without<ClothModelSource>,
    >,
    sources: Query<
        'w,
        's,
        (
            Entity,
            &'static ModelMeshMeta,
            &'static mut ClothModelSource,
        ),
    >,
    parents: Query<'w, 's, &'static ChildOf>,
    children: Query<'w, 's, &'static Children>,
    worlds: Query<'w, 's, &'static DojoWorldRoot>,
    names: Query<'w, 's, &'static Name>,
    slots: Query<'w, 's, &'static bevy::gltf::GltfMaterialName>,
    globals: Query<'w, 's, &'static GlobalTransform>,
    visibility: Query<'w, 's, &'static InheritedVisibility>,
    originals: Query<
        'w,
        's,
        (
            Entity,
            &'static Mesh3d,
            &'static SkinnedMesh,
            &'static Transform,
            Option<&'static RenderLayers>,
            Option<&'static MeshMaterial3d<LfpStyleMaterial>>,
            Option<&'static MeshMaterial3d<StandardMaterial>>,
        ),
        (Without<ClothInstance>, Without<dojo_render::mesh_overlay::OverlayDraw>),
    >,
    instances: Query<'w, 's, (Entity, &'static GlobalTransform, &'static mut ClothInstance)>,
    bodies: Query<'w, 's, (Entity, &'static BodyPreview)>,
}
fn collect_descendants(root: Entity, children: &Query<&Children>, out: &mut Vec<Entity>) {
    out.push(root);
    if let Ok(kids) = children.get(root) {
        for child in kids.iter() {
            collect_descendants(child, children, out);
        }
    }
}
fn resolve_colliders(
    doc: &PhysicsAsset,
    names: &HashMap<String, Entity>,
) -> Result<Vec<ColliderBinding>, String> {
    doc.colliders
        .iter()
        .filter(|c| c.enabled)
        .map(|c| {
            let joint = *names
                .get(&c.bone)
                .ok_or_else(|| format!("Physics bone not found: {}", c.bone))?;
            Ok(ColliderBinding {
                joint,
                local_start: Vec3::from_array(c.start),
                local_end: Vec3::from_array(if c.shape == BodyShape::Sphere {
                    c.start
                } else {
                    c.end
                }),
                radius: c.radius,
            })
        })
        .collect()
}
fn capsule(
    binding: &ColliderBinding,
    globals: &Query<&GlobalTransform>,
) -> Option<CollisionCapsule> {
    let tr = globals.get(binding.joint).ok()?;
    let scale = tr.to_scale_rotation_translation().0.abs().max_element();
    Some(CollisionCapsule {
        start: tr.transform_point(binding.local_start),
        end: tr.transform_point(binding.local_end),
        radius: binding.radius * scale,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_cloth(
    mut commands: Commands,
    server: Res<AssetServer>,
    metas: Res<Assets<ModelSidecar>>,
    cloths: Res<Assets<ClothAsset>>,
    physics: Res<Assets<PhysicsBodyAsset>>,
    inverse_binds: Res<Assets<SkinnedMeshInverseBindposes>>,
    mut meshes: ResMut<Assets<Mesh>>,
    previews: Res<AssetPreviewWorld>,
    overrides: Res<ClothPreviewOverrides>,
    mut cache: ResMut<ClothBindingCache>,
    mut q: ClothQueries,
) {
    for (entity, meta, model_ready) in &q.models {
        let mut ancestor = entity;
        let mut owner = None;
        let mut pie = false;
        loop {
            for (id, s) in &previews.sessions {
                if previews
                    .pool
                    .get(s.slot_index)
                    .is_some_and(|p| p.entity == ancestor)
                {
                    owner = Some(id.clone());
                    break;
                }
            }
            if let Ok(world) = q.worlds.get(ancestor) {
                pie = world.domain_id.starts_with("pie:");
                break;
            }
            let Ok(parent) = q.parents.get(ancestor) else {
                break;
            };
            ancestor = parent.parent();
        }
        let mut eligible = pie || owner.is_some();
        if eligible {
            if model_ready.is_none() {
                continue;
            }
            let mut descendants = Vec::new();
            collect_descendants(entity, &q.children, &mut descendants);
            eligible = descendants.iter().any(|e| q.originals.get(*e).is_ok());
        }
        let path = meta
            .asset_path
            .rsplit_once('.')
            .map(|(base, _)| format!("{base}.dmesh.json"))
            .unwrap_or_default();
        commands.entity(entity).insert(ClothModelSource {
            meta: if eligible {
                server.load(path)
            } else {
                Handle::default()
            },
            owner,
            pie,
            revision: 0,
            ready: !eligible,
        });
    }
    // Config edits reset only this preview's ephemeral instances, never another tab or PIE.
    for (entity, _, instance) in &q.instances {
        let revision = instance
            .owner
            .as_ref()
            .and_then(|o| overrides.0.get(o))
            .map_or(0, |c| c.revision);
        if revision != instance.revision {
            commands.entity(instance.output).despawn();
            commands
                .entity(entity)
                .remove::<ClothInstance>()
                .insert(Visibility::Inherited);
        }
    }
    for (root, model, mut source) in &mut q.sources {
        if !source.pie && source.owner.is_none() {
            continue;
        }
        let config = source.owner.as_ref().and_then(|id| overrides.0.get(id));
        let revision = config.map_or(0, |c| c.revision);
        if source.ready && revision == source.revision {
            continue;
        }
        if revision != source.revision {
            source.ready = false;
            source.revision = revision;
        }
        if config.is_none() && !server.is_loaded_with_dependencies(source.meta.id()) {
            continue;
        }
        let meta = metas.get(&source.meta);
        if meta.is_some_and(|m| m.cloth.is_none()) && config.is_none() {
            source.ready = true;
            continue;
        }
        let loaded = meta
            .and_then(|m| m.cloth.as_ref())
            .and_then(|h| cloths.get(h));
        let cloth = config
            .and_then(|c| c.cloth.as_ref())
            .or_else(|| loaded.map(|a| &a.doc));
        let physics = config
            .and_then(|c| c.physics.as_ref())
            .or_else(|| loaded.and_then(|c| physics.get(&c.physics).map(|a| &a.0)));
        let Some(physics) = physics else {
            continue;
        };
        if physics.model_path != model.asset_path {
            warn!("Cloth physics model mismatch: {}", model.asset_path);
            source.ready = true;
            continue;
        }
        if q.instances
            .iter()
            .any(|(_, _, i)| i.root == root && i.revision != revision)
        {
            continue;
        }
        let mut descendants = Vec::new();
        collect_descendants(root, &q.children, &mut descendants);
        let names: HashMap<_, _> = descendants
            .iter()
            .filter_map(|&e| q.names.get(e).ok().map(|n| (n.as_str().to_owned(), e)))
            .collect();
        if names.is_empty() {
            continue;
        }
        let collider_bindings = match resolve_colliders(physics, &names) {
            Ok(b) => b,
            Err(error) => {
                warn!("Cloth collision setup rejected: {error}");
                source.ready = true;
                continue;
            }
        };
        if let Some(owner) = &source.owner {
            commands.entity(root).insert(BodyPreview {
                owner: owner.clone(),
                colliders: collider_bindings,
            });
        }
        if !CLOTH_SIMULATION_ENABLED {
            source.ready = true;
            continue;
        }
        let Some(cloth) = cloth else {
            source.ready = true;
            continue;
        };
        if cloth.model_path != model.asset_path {
            warn!("Cloth model mismatch: {}", model.asset_path);
            source.ready = true;
            continue;
        }
        let mut found = q
            .instances
            .iter()
            .filter(|(_, _, i)| i.root == root && i.revision == revision)
            .count();
        for entity in descendants {
            let Ok((_, mesh_handle, skin, transform, layers, lfp, standard)) =
                q.originals.get(entity)
            else {
                continue;
            };
            let Some(path) = server.get_path(mesh_handle.0.id()) else {
                continue;
            };
            let Some(surface) = cloth
                .surfaces
                .iter()
                .find(|s| Some(s.mesh.as_str()) == path.label())
            else {
                continue;
            };
            let Some(mesh) = meshes.get(&mesh_handle.0) else {
                continue;
            };
            let Some(inverse) = inverse_binds.get(&skin.inverse_bindposes) else {
                continue;
            };
            let Some(VertexAttributeValues::Float32x3(positions)) =
                mesh.attribute(Mesh::ATTRIBUTE_POSITION)
            else {
                continue;
            };
            let Some(VertexAttributeValues::Uint16x4(indices)) =
                mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX)
            else {
                continue;
            };
            let Some(VertexAttributeValues::Float32x4(weights)) =
                mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT)
            else {
                continue;
            };
            if surface
                .vertices
                .iter()
                .any(|v| v.source_vertex as usize >= positions.len())
            {
                warn!("Cloth sourceVertex out of bounds");
                source.ready = true;
                continue;
            }
            let reference_joint = if let Some(name) = &surface.reference_bone {
                let joint = names
                    .get(name)
                    .and_then(|entity| skin.joints.iter().position(|j| j == entity));
                let Some(joint) = joint else {
                    warn!("Cloth reference bone {name} is not in the primitive's skin");
                    source.ready = true;
                    continue;
                };
                Some(joint)
            } else {
                None
            };
            let rest: Vec<_> = surface
                .vertices
                .iter()
                .map(|v| Vec3::from_array(v.position))
                .collect();
            let mut proxy_normals = vec![Vec3::ZERO; rest.len()];
            dojo_cloth::surface_normals(&rest, &surface.triangles, &mut proxy_normals);
            let original_positions: Vec<_> =
                positions.iter().map(|p| Vec3::from_array(*p)).collect();
            let triangles: Vec<_> = mesh
                .indices()
                .map(|i| {
                    i.iter()
                        .collect::<Vec<_>>()
                        .chunks_exact(3)
                        .map(|t| [t[0] as u32, t[1] as u32, t[2] as u32])
                        .collect()
                })
                .unwrap_or_default();
            let key = (mesh_handle.0.id(), topology_key(surface));
            let bindings = if let Some(compiled) = cache.0.get(&key) {
                compiled.clone()
            } else {
                let proxy_sources: Vec<_> =
                    surface.vertices.iter().map(|v| v.source_vertex).collect();
                let Some(bindings) = SurfaceBinding::bind_mesh(
                    &original_positions,
                    &triangles,
                    &rest,
                    &proxy_sources,
                    &surface.triangles,
                    &proxy_normals,
                ) else {
                    continue;
                };
                let compiled = Arc::new(bindings);
                if cache.0.len() >= 64 {
                    cache.0.clear();
                }
                cache.0.insert(key, compiled.clone());
                compiled
            };
            let collider_bindings = resolve_colliders(physics, &names).unwrap();
            let solver = ClothSolver::new(surface, collider_bindings.len()).unwrap();
            let skin_indices = indices.clone();
            let skin_weights = weights
                .iter()
                .map(|w| {
                    let sum: f32 = w.iter().sum();
                    if sum > 1e-8 {
                        w.map(|v| v / sum)
                    } else {
                        [1., 0., 0., 0.]
                    }
                })
                .collect();
            let vertex_count = positions.len();
            let uvs = match mesh.attribute(Mesh::ATTRIBUTE_UV_0) {
                Some(VertexAttributeValues::Float32x2(uvs))
                    if mesh.contains_attribute(Mesh::ATTRIBUTE_TANGENT)
                        && uvs.len() == vertex_count =>
                {
                    uvs.iter()
                        .copied()
                        .map(Vec2::from_array)
                        .collect::<Vec<_>>()
                }
                _ => Vec::new(),
            };
            let tangent_count = uvs.len();
            let mut output_mesh = mesh.clone();
            output_mesh.remove_attribute(Mesh::ATTRIBUTE_JOINT_INDEX);
            output_mesh.remove_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT);
            let output_mesh = meshes.add(output_mesh);
            let mut output = commands.spawn((
                Name::new(format!("Cloth: {}", surface.name)),
                ClothOutputDraw,
                Mesh3d(output_mesh.clone()),
                *transform,
                Visibility::Inherited,
                NoFrustumCulling,
                layers.cloned().unwrap_or_default(),
            ));
            if let Some(mat) = lfp {
                output.insert(mat.clone());
            }
            if let Some(mat) = standard {
                output.insert(mat.clone());
            }
            if let Ok(slot) = q.slots.get(entity) {
                output.insert(bevy::gltf::GltfMaterialName(slot.0.clone()));
            }
            let output = output.id();
            if let Ok(parent) = q.parents.get(entity) {
                commands.entity(parent.parent()).add_child(output);
            }
            commands.entity(entity).insert((
                Visibility::Hidden,
                ClothInstance {
                    root,
                    owner: source.owner.clone(),
                    pie: source.pie,
                    revision,
                    output,
                    mesh: output_mesh,
                    solver,
                    joints: skin.joints.clone(),
                    inverse_bind: inverse.iter().copied().collect(),
                    matrices: vec![Mat4::IDENTITY; skin.joints.len()],
                    positions: original_positions,
                    skin_indices,
                    skin_weights,
                    proxy: surface
                        .vertices
                        .iter()
                        .map(|v| (Vec3::from_array(v.position), v.source_vertex as usize))
                        .collect(),
                    reference_joint,
                    blend_reference_by_weight: surface.blend_reference_by_weight,
                    references: rest,
                    proxy_normals,
                    bindings,
                    triangles,
                    proxy_triangles: surface.triangles.clone(),
                    proxy_weights: surface.vertices.iter().map(|v| v.weight).collect(),
                    normals: vec![Vec3::ZERO; vertex_count],
                    uvs,
                    tangents: vec![Vec3::ZERO; tangent_count],
                    bitangents: vec![Vec3::ZERO; tangent_count],
                    output_positions: vec![Vec3::ZERO; vertex_count],
                    colliders: vec![CollisionCapsule::default(); collider_bindings.len()],
                    active_colliders: Vec::with_capacity(collider_bindings.len()),
                    collider_bindings,
                    playback_clock: Default::default(),
                    thickness: surface.settings.thickness,
                },
            ));
            found += 1;
        }
        // Do not repeatedly rescan immutable topology when a source primitive is invalid.
        source.ready = true;
        if found == cloth.surfaces.len() {
            info!(
                "Cloth ready: {} ({} surfaces, preview={:?}, PIE={})",
                model.asset_path, found, source.owner, source.pie
            );
        } else {
            warn!(
                "Cloth {}: initialized {found}/{} surfaces; check primitive labels/source vertices",
                model.asset_path,
                cloth.surfaces.len()
            );
        }
    }
}

pub(crate) fn report_cloth(
    mut requests: ResMut<ClothDiagnosticsRequests>,
    mut events: ResMut<crate::RuntimeEventQueue>,
    meshes: Res<Assets<Mesh>>,
    overrides: Res<ClothPreviewOverrides>,
    draw_meshes: Query<(
        &Mesh3d,
        &Visibility,
        Option<&InheritedVisibility>,
        Option<&ViewVisibility>,
        Option<&SkinnedMesh>,
    )>,
    q: ClothQueries,
) {
    for request_id in requests.0.drain(..) {
        let instances=q.instances.iter().map(|(entity,transform,i)| {
            let mut min_gap=f32::INFINITY;
            let mut max_offset=0f32;
            let mut fixed_error=0f32;
            for (n,p) in i.solver.positions.iter().enumerate() {
                max_offset=max_offset.max(p.distance(i.references[n]));
                if i.proxy_weights[n]==0. { fixed_error=fixed_error.max(p.distance(i.references[n])); }
            }
            for (n,p) in i.output_positions.iter().enumerate() {
                if i.bindings[n].weight(&i.proxy_weights)<=1e-6 { continue; }
                let world=transform.transform_point(*p);
                for c in &i.colliders { min_gap=min_gap.min(c.signed_distance(world)); }
            }
            // Inspect the actual drawable, not just the solver or its CPU scratch buffer.
            // This scan runs only on an explicit diagnostics request, never on idle frames.
            let source_hidden = draw_meshes.get(entity).is_ok_and(|(_, visibility, _, _, _)| *visibility == Visibility::Hidden);
            let drawable = draw_meshes.get(i.output).ok();
            let positions = drawable.and_then(|(handle, _, _, _, _)| meshes.get(&handle.0))
                .and_then(|mesh| match mesh.attribute(Mesh::ATTRIBUTE_POSITION) {
                    Some(VertexAttributeValues::Float32x3(p)) => Some(p), _ => None,
                });
            let mesh_matches_output = positions.is_some_and(|p| p.len() == i.output_positions.len()
                && p.iter().zip(&i.output_positions).all(|(a, b)| Vec3::from_array(*a) == *b));
            let output_global = q.globals.get(i.output).ok();
            let mut skin_error_squared = 0f32;
            let mut max_world_write_error = 0f32;
            if let (Some(points), Some(global)) = (positions, output_global) {
                for (n, p) in points.iter().enumerate().take(i.output_positions.len()) {
                    let actual = global.transform_point(Vec3::from_array(*p));
                    max_world_write_error = max_world_write_error.max(actual.distance(transform.transform_point(i.output_positions[n])));
                    let skinned = skin_point(i.positions[n], n, &i.matrices, &i.skin_indices, &i.skin_weights);
                    skin_error_squared += actual.distance_squared(skinned);
                }
            }
            serde_json::json!({"entity":entity.to_bits(),"owner":i.owner,"pie":i.pie,
                "outputEntity": i.output.to_bits(), "sourceHidden":source_hidden,
                "outputInheritedVisible":drawable.is_some_and(|(_, _, inherited, _, _)| inherited.is_some_and(|v| v.get())),
                "outputViewVisible":drawable.is_some_and(|(_, _, _, view, _)| view.is_some_and(|v| v.get())),
                "outputHasSkinning":drawable.is_some_and(|(_, _, _, _, skin)| skin.is_some()),
                "outputMeshMatchesHandle":drawable.is_some_and(|(handle, _, _, _, _)| handle.0 == i.mesh),
                "outputMeshMatchesCpuOutput":mesh_matches_output,
                "simulationEnabled":i.owner.as_ref().and_then(|owner|overrides.0.get(owner)).is_none_or(|config|config.simulate),
                "outputWorldWriteError":if positions.is_some() && output_global.is_some(){Some(max_world_write_error)}else{None},
                "outputVsSkinRms":if positions.is_some() && !i.positions.is_empty(){Some((skin_error_squared / i.positions.len() as f32).sqrt())}else{None},
                "points":i.references.len(),"renderVertices":i.positions.len(),"steps":i.solver.steps,
                "maxProxyOffset":max_offset,"fixedError":fixed_error,"minRenderBodyGap":if min_gap.is_finite(){Some(min_gap)}else{None},
                "visible":q.visibility.get(i.root).is_ok_and(|v|v.get())})
        }).collect();
        events
            .outgoing
            .push_back(dojo_schema::RuntimeEvent::ClothDiagnostics {
                request_id,
                instances,
            });
    }
}

fn skin_point(
    p: Vec3,
    index: usize,
    matrices: &[Mat4],
    indices: &[[u16; 4]],
    weights: &[[f32; 4]],
) -> Vec3 {
    let mut result = Vec3::ZERO;
    for lane in 0..4 {
        let w = weights[index][lane];
        if w > 0. {
            if let Some(m) = matrices.get(indices[index][lane] as usize) {
                result += m.transform_point3(p) * w;
            }
        }
    }
    result
}
fn draw_capsule(debug: &mut dojo_render::DebugDrawBuffer, c: CollisionCapsule, color: Color) {
    debug.wire_sphere(c.start, c.radius, 12, color);
    debug.wire_sphere(c.end, c.radius, 12, color);
    let axis = (c.end - c.start).try_normalize().unwrap_or(Vec3::Y);
    let x = axis.any_orthonormal_vector() * c.radius;
    let y = axis.cross(x);
    for v in [x, -x, y, -y] {
        debug.line(c.start + v, c.end + v, color);
    }
}
#[allow(clippy::too_many_arguments)]
pub(crate) fn step_cloth(
    time: Res<Time<Real>>,
    active: Res<ActiveViewportState>,
    previews: Res<AssetPreviewWorld>,
    pie: Res<PieWorldSlot>,
    overrides: Res<ClothPreviewOverrides>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut debug: ResMut<PreviewDebugDrawBuffer>,
    wind_zones: Query<(
        &DojoEntityMarker,
        &WindZoneComponent,
        &GlobalTransform,
        &InheritedVisibility,
    )>,
    mut wind_scratch: Local<Vec<ClothWind>>,
    mut q: ClothQueries,
) {
    if !CLOTH_SIMULATION_ENABLED && q.bodies.is_empty() {
        return;
    }
    wind_scratch.clear();
    if let Some(p) = pie.active.as_ref() {
        let pie_session = p.session_id.as_str();
        for (marker, zone, gtr, vis) in &wind_zones {
            if !vis.get() || marker.domain_id.strip_prefix("pie:") != Some(pie_session) {
                continue;
            }
            if zone.strength <= 0.0 && zone.turbulence <= 0.0 {
                continue;
            }
            let (_, rot, _) = gtr.to_scale_rotation_translation();
            wind_scratch.push(ClothWind {
                direction: (rot * Vec3::Z).normalize_or_zero(),
                strength: zone.strength,
                turbulence: zone.turbulence,
                frequency: zone.turbulence_frequency,
            });
        }
    }
    for (root, body) in &q.bodies {
        if q.visibility.get(root).is_ok_and(|v| !v.get()) {
            continue;
        }
        if active.target != ViewportTargetKind::Preview || active.id != body.owner {
            continue;
        }
        if !overrides
            .0
            .get(&body.owner)
            .is_some_and(|c| c.show_colliders)
        {
            continue;
        }
        for b in &body.colliders {
            if let Some(c) = capsule(b, &q.globals) {
                draw_capsule(&mut debug.0, c, Color::srgb(0.2, 0.9, 1.));
            }
        }
    }
    for (_, mesh_transform, mut instance) in &mut q.instances {
        let instance = &mut *instance;
        if q.visibility.get(instance.root).is_ok_and(|v| !v.get()) {
            instance.playback_clock.clear();
            continue;
        }
        let config = instance.owner.as_ref().and_then(|o| overrides.0.get(o));
        let (dt, clock, timeline_revision) = if instance.pie {
            let Some(p) = pie.active.as_ref() else {
                continue;
            };
            (
                if p.paused
                    || p.browser_scripts
                        .as_ref()
                        .is_some_and(|host| !host.ready)
                {
                    0.
                } else {
                    (time.delta_secs() * p.time_scale).min(0.05)
                },
                p.elapsed_time,
                None,
            )
        } else {
            let Some(owner) = instance.owner.as_ref() else {
                continue;
            };
            if active.target != ViewportTargetKind::Preview || active.id != *owner {
                continue;
            }
            let Some(session) = previews.sessions.get(owner) else {
                continue;
            };
            (
                if previews.paused || config.is_some_and(|c| !c.simulate) {
                    0.
                } else {
                    time.delta_secs() * previews.time_scale
                },
                session.time_sec,
                Some(session.timeline_revision),
            )
        };
        let simulate = config.is_none_or(|c| c.simulate);
        let reset = instance
            .playback_clock
            .observe(clock, dt, timeline_revision);
        if dt > 0. || reset {
            let mut ready = true;
            for i in 0..instance.joints.len() {
                if let Ok(global) = q.globals.get(instance.joints[i]) {
                    instance.matrices[i] = global.to_matrix() * instance.inverse_bind[i];
                } else {
                    ready = false;
                    break;
                }
            }
            if !ready {
                instance.playback_clock.clear();
                continue;
            }
            for (i, (position, source)) in instance.proxy.iter().enumerate() {
                instance.references[i] = if let Some(joint) = instance.reference_joint {
                    let reference = instance.matrices[joint].transform_point3(*position);
                    let weight = instance.proxy_weights[i];
                    if instance.blend_reference_by_weight && weight < 1.0 {
                        skin_point(
                            *position,
                            *source,
                            &instance.matrices,
                            &instance.skin_indices,
                            &instance.skin_weights,
                        )
                        .lerp(reference, weight)
                    } else {
                        reference
                    }
                } else {
                    skin_point(
                        *position,
                        *source,
                        &instance.matrices,
                        &instance.skin_indices,
                        &instance.skin_weights,
                    )
                };
            }
            for (i, b) in instance.collider_bindings.iter().enumerate() {
                if let Some(c) = capsule(b, &q.globals) {
                    instance.colliders[i] = c;
                }
            }
            let scale = mesh_transform
                .to_scale_rotation_translation()
                .0
                .abs()
                .max_element();
            instance.solver.set_rest_scale(scale);
            if reset {
                instance
                    .solver
                    .reset(&instance.references, &instance.colliders);
            }
            let active_winds: &[ClothWind] = if instance.pie { &wind_scratch } else { &[] };
            let changed = instance.solver.advance_with_wind(
                dt,
                &instance.references,
                &instance.colliders,
                active_winds,
            ) || reset;
            if changed {
                dojo_cloth::surface_normals(
                    &instance.solver.positions,
                    &instance.proxy_triangles,
                    &mut instance.proxy_normals,
                );
                dojo_cloth::filter_active_colliders(
                    &instance.solver.positions,
                    instance.thickness * scale + 0.08 * scale,
                    &instance.colliders,
                    &mut instance.active_colliders,
                );
                let inv = mesh_transform.to_matrix().inverse();
                for i in 0..instance.positions.len() {
                    let p = if simulate {
                        instance.bindings[i].deform_with_body(
                            &instance.solver.positions,
                            &instance.proxy_normals,
                            &instance.proxy_weights,
                            &instance.active_colliders,
                            instance.thickness * scale,
                            scale,
                        )
                    } else {
                        skin_point(
                            instance.positions[i],
                            i,
                            &instance.matrices,
                            &instance.skin_indices,
                            &instance.skin_weights,
                        )
                    };
                    instance.output_positions[i] = inv.transform_point3(p);
                }
                instance.normals.fill(Vec3::ZERO);
                instance.tangents.fill(Vec3::ZERO);
                instance.bitangents.fill(Vec3::ZERO);
                for &[a, b, c] in &instance.triangles {
                    let [a, b, c] = [a as usize, b as usize, c as usize];
                    let n = (instance.output_positions[b] - instance.output_positions[a])
                        .cross(instance.output_positions[c] - instance.output_positions[a]);
                    instance.normals[a] += n;
                    instance.normals[b] += n;
                    instance.normals[c] += n;
                    if !instance.uvs.is_empty() {
                        let uv1 = instance.uvs[b] - instance.uvs[a];
                        let uv2 = instance.uvs[c] - instance.uvs[a];
                        let determinant = uv1.perp_dot(uv2);
                        if determinant.abs() > 1e-12 {
                            let e1 = instance.output_positions[b] - instance.output_positions[a];
                            let e2 = instance.output_positions[c] - instance.output_positions[a];
                            let tangent = (e1 * uv2.y - e2 * uv1.y) / determinant;
                            let bitangent = (e2 * uv1.x - e1 * uv2.x) / determinant;
                            for v in [a, b, c] {
                                instance.tangents[v] += tangent;
                                instance.bitangents[v] += bitangent;
                            }
                        }
                    }
                }
                if let Some(mut mesh) = meshes.get_mut(&instance.mesh) {
                    if let Some(VertexAttributeValues::Float32x3(points)) =
                        mesh.attribute_mut(Mesh::ATTRIBUTE_POSITION)
                    {
                        for (p, v) in points.iter_mut().zip(&instance.output_positions) {
                            *p = v.to_array();
                        }
                    }
                    if !instance.uvs.is_empty() {
                        if let Some(VertexAttributeValues::Float32x4(tangents)) =
                            mesh.attribute_mut(Mesh::ATTRIBUTE_TANGENT)
                        {
                            for (i, tangent) in tangents.iter_mut().enumerate() {
                                let n = instance.normals[i].normalize_or(Vec3::Y);
                                let t = (instance.tangents[i] - n * n.dot(instance.tangents[i]))
                                    .try_normalize()
                                    .unwrap_or_else(|| n.any_orthonormal_vector());
                                let sign = if n.cross(t).dot(instance.bitangents[i]) < 0. {
                                    -1.
                                } else {
                                    1.
                                };
                                *tangent = [t.x, t.y, t.z, sign];
                            }
                        }
                    }
                    if let Some(VertexAttributeValues::Float32x3(normals)) =
                        mesh.attribute_mut(Mesh::ATTRIBUTE_NORMAL)
                    {
                        for (n, v) in normals.iter_mut().zip(&instance.normals) {
                            *n = v.normalize_or_zero().to_array();
                        }
                    }
                }
            }
        }
        if config.is_some_and(|c| c.show_proxy) {
            for &[a, b, c] in &instance.proxy_triangles {
                for (a, b) in [(a, b), (b, c), (c, a)] {
                    let w = instance.proxy_weights[a as usize];
                    debug.0.line(
                        instance.solver.positions[a as usize],
                        instance.solver.positions[b as usize],
                        Color::srgb(w, 0.15, 1. - w),
                    );
                }
            }
        }
    }
}
