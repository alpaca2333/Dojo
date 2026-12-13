//! Material slots and the optional second draw belong to the component instance.
//! Both roles resolve exactly the same .dmat asset and never mutate it.
use crate::cloth::ModelSidecar;
use bevy::{
    camera::visibility::{NoFrustumCulling, RenderLayers},
    ecs::system::SystemParam,
    gltf::GltfMaterialName,
    light::NotShadowCaster,
    mesh::{morph::MeshMorphWeights, skinning::SkinnedMesh},
    prelude::*,
};
use dojo_render::{
    mesh_overlay::{overlay_variant, ComponentMaterials, OverlayDraw},
    DojoEntityMarker, LfpStyleMaterial, ModelMeshMeta, ModelMeshReady,
};
use dojo_schema::overlay::{MeshOverlayBinding, MeshOverlayOverride};
use std::collections::{HashMap, HashSet};

#[cfg(test)]
mod tests;

#[derive(Component)]
pub(crate) struct OverlayOverride(MeshOverlayOverride);

pub(crate) fn set_override(
    commands: &mut Commands,
    entity: Entity,
    selection: MeshOverlayOverride,
) {
    match &selection {
        MeshOverlayOverride::Default => {
            commands.entity(entity).remove::<OverlayOverride>();
        }
        MeshOverlayOverride::Material { binding } if !binding.is_valid() => {
            warn!("Invalid material: {}", binding.material)
        }
        _ => {
            commands.entity(entity).insert(OverlayOverride(selection));
        }
    }
}

#[derive(Component, Default)]
pub(crate) struct MaterialState {
    meta: Handle<ModelSidecar>,
    binding: Option<MeshOverlayBinding>,
    overlay: Option<Handle<LfpStyleMaterial>>,
    sources: HashMap<Entity, Source>,
    initialized: bool,
}
#[derive(Default)]
struct Source {
    original: Option<MeshMaterial3d<LfpStyleMaterial>>,
    standard: Option<MeshMaterial3d<StandardMaterial>>,
    assigned: Option<Handle<LfpStyleMaterial>>,
    draw: Option<(Entity, Handle<LfpStyleMaterial>)>,
}

#[derive(bevy::ecs::query::QueryData)]
struct Drawable {
    mesh: &'static Mesh3d,
    skin: Option<&'static SkinnedMesh>,
    morph: Option<&'static MeshMorphWeights>,
    slot: Option<&'static GltfMaterialName>,
    layers: Option<&'static RenderLayers>,
    standard: Option<&'static MeshMaterial3d<StandardMaterial>>,
    lfp: Option<&'static MeshMaterial3d<LfpStyleMaterial>>,
}

type BaseDraw = (
    Without<OverlayDraw>,
    Or<(
        With<MeshMaterial3d<StandardMaterial>>,
        With<MeshMaterial3d<LfpStyleMaterial>>,
    )>,
);
#[derive(SystemParam)]
pub(crate) struct MaterialQueries<'w, 's> {
    new_models: Query<
        'w,
        's,
        (Entity, &'static ModelMeshMeta),
        (With<ModelMeshReady>, Without<MaterialState>),
    >,
    models: Query<
        'w,
        's,
        (
            Entity,
            &'static mut MaterialState,
            Option<&'static ComponentMaterials>,
        ),
    >,
    children: Query<'w, 's, &'static Children>,
    parents: Query<'w, 's, &'static ChildOf>,
    overrides: Query<'w, 's, &'static OverlayOverride>,
    owners: Query<'w, 's, (), With<DojoEntityMarker>>,
    new_drawables: Query<'w, 's, Entity, (Added<Mesh3d>, BaseDraw)>,
    model_markers: Query<'w, 's, (), With<ModelMeshMeta>>,
    drawables: Query<'w, 's, Drawable, BaseDraw>,
    meta_events: MessageReader<'w, 's, AssetEvent<ModelSidecar>>,
    material_events: MessageReader<'w, 's, AssetEvent<LfpStyleMaterial>>,
}

#[derive(Default)]
pub(crate) struct MaterialChanges {
    models: HashSet<Entity>,
    metas: HashSet<AssetId<ModelSidecar>>,
    assets: HashSet<AssetId<LfpStyleMaterial>>,
    stack: Vec<Entity>,
}

pub(crate) fn prepare_mesh_overlays(
    mut commands: Commands,
    server: Res<AssetServer>,
    metas: Res<Assets<ModelSidecar>>,
    standard: Res<Assets<StandardMaterial>>,
    mut materials: ResMut<Assets<LfpStyleMaterial>>,
    mut q: MaterialQueries,
    mut changes: Local<MaterialChanges>,
) {
    for (entity, meta) in &q.new_models {
        let Some((stem, _)) = meta.asset_path.rsplit_once('.') else {
            continue;
        };
        commands.entity(entity).insert(MaterialState {
            meta: server.load(format!("{stem}.dmesh.json")),
            ..default()
        });
    }
    let changes = &mut *changes;
    changes.models.clear();
    changes.assets.clear();
    changes.metas.clear();
    for event in q.meta_events.read() {
        if let AssetEvent::Added { id } | AssetEvent::Modified { id } | AssetEvent::Removed { id } =
            event
        {
            changes.metas.insert(*id);
        }
    }
    for event in q.material_events.read() {
        if let AssetEvent::Added { id } | AssetEvent::Modified { id } = event {
            changes.assets.insert(*id);
        }
    }
    for entity in &q.new_drawables {
        if let Some(model) = q
            .parents
            .iter_ancestors(entity)
            .find(|&e| q.model_markers.contains(e))
        {
            changes.models.insert(model);
        }
    }
    for (entity, mut state, component) in &mut q.models {
        let mut binding = component.and_then(|c| c.overlay.as_ref());
        for ancestor in q.parents.iter_ancestors(entity) {
            if let Ok(selection) = q.overrides.get(ancestor) {
                binding = match &selection.0 {
                    MeshOverlayOverride::Material { binding } => Some(binding),
                    MeshOverlayOverride::None => None,
                    MeshOverlayOverride::Default => binding,
                };
                break;
            }
            if q.owners.contains(ancestor) {
                break;
            }
        }
        let switched = binding != state.binding.as_ref();
        let refresh = switched
            || !state.initialized
            || changes.models.contains(&entity)
            || changes.metas.contains(&state.meta.id());
        let overlay_changed = state
            .overlay
            .as_ref()
            .is_some_and(|h| changes.assets.contains(&h.id()));
        if !refresh
            && !overlay_changed
            && (changes.assets.is_empty()
                || !state.sources.values().any(|s| {
                    s.assigned
                        .as_ref()
                        .is_some_and(|h| changes.assets.contains(&h.id()))
                }))
        {
            continue;
        }
        let state = &mut *state;
        state.initialized = true;
        if switched {
            state.binding = binding.cloned();
            state.overlay = binding.map(|b| server.load(b.material.clone()));
        }
        let defaults = metas.get(&state.meta).map(|m| &m.materials);
        let overrides = component.map(|c| &c.slots);
        if state.sources.is_empty()
            && binding.is_none()
            && defaults.is_none_or(HashMap::is_empty)
            && overrides.is_none_or(HashMap::is_empty)
        {
            continue;
        }
        state
            .sources
            .retain(|source, _| q.drawables.contains(*source));
        let stack = &mut changes.stack;
        stack.clear();
        stack.push(entity);
        while let Some(source) = stack.pop() {
            if source != entity && (q.model_markers.contains(source) || q.owners.contains(source)) {
                continue;
            }
            if let Ok(children) = q.children.get(source) {
                stack.extend(children.iter());
            }
            let Ok(item) = q.drawables.get(source) else {
                continue;
            };
            let slot = item.slot.map(|s| s.0.as_str());
            let path = slot.and_then(|name| {
                overrides
                    .and_then(|m| m.get(name))
                    .or_else(|| defaults.and_then(|m| m.get(name)))
            });
            let entry = state.sources.entry(source).or_insert_with(|| Source {
                original: item.lfp.cloned(),
                standard: item.standard.cloned(),
                ..default()
            });
            if entry
                .assigned
                .as_ref()
                .and_then(|h| h.path())
                .map(|p| p.path())
                != path.map(std::path::Path::new)
            {
                entry.assigned = path.map(|p| server.load(p.clone()));
            }
            // During async loads (or for a broken reference) retain the original draw.
            // AssetEvent::Added will revisit the binding once the material is ready.
            let base_handle = entry
                .assigned
                .as_ref()
                .filter(|h| materials.contains(h.id()))
                .or_else(|| entry.original.as_ref().map(|h| &h.0));
            if let Some(handle) = base_handle {
                if item.lfp.is_none_or(|m| m.0 != *handle) {
                    commands
                        .entity(source)
                        .remove::<MeshMaterial3d<StandardMaterial>>()
                        .insert(MeshMaterial3d(handle.clone()));
                }
            } else if let Some(original) = &entry.standard {
                if item.standard.is_none() {
                    commands
                        .entity(source)
                        .remove::<MeshMaterial3d<LfpStyleMaterial>>()
                        .insert(original.clone());
                }
            }
            let overlay = state
                .overlay
                .as_ref()
                .filter(|_| binding.is_some_and(|b| b.includes(slot)))
                .and_then(|h| materials.get(h));
            let Some(overlay) = overlay else {
                if let Some((draw, _)) = entry.draw.take() {
                    commands.entity(draw).try_despawn();
                }
                continue;
            };
            let base = base_handle
                .and_then(|h| materials.get(h))
                .map(|m| &m.base)
                .or_else(|| entry.standard.as_ref().and_then(|h| standard.get(&h.0)));
            let Some(base) = base else { continue };
            let variant = overlay_variant(overlay, base);
            if let Some((_, handle)) = &entry.draw {
                if switched
                    || overlay_changed
                    || base_handle.is_some_and(|h| changes.assets.contains(&h.id()))
                    || changes.metas.contains(&state.meta.id())
                {
                    if let Some(mut target) = materials.get_mut(handle) {
                        *target = variant;
                    }
                }
                continue;
            }
            let material = materials.add(variant);
            let mut draw = commands.spawn((
                Name::new("Mesh Overlay"),
                OverlayDraw,
                NotShadowCaster,
                item.mesh.clone(),
                MeshMaterial3d(material.clone()),
                Transform::IDENTITY,
                Visibility::Inherited,
                ChildOf(source),
                item.layers.cloned().unwrap_or_default(),
                NoFrustumCulling,
            ));
            if let Some(skin) = item.skin {
                draw.insert(SkinnedMesh {
                    inverse_bindposes: skin.inverse_bindposes.clone(),
                    joints: skin.joints.clone(),
                });
            }
            if let Some(morph) = item.morph {
                draw.insert(morph.clone());
            }
            entry.draw = Some((draw.id(), material));
        }
    }
}
