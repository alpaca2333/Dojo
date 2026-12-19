//! Material slots and the optional second draw belong to the component instance.
//! Both roles resolve exactly the same .dmat asset and never mutate it.
use crate::cloth::ModelSidecar;
use bevy::{
    asset::LoadState,
    camera::visibility::{NoFrustumCulling, RenderLayers},
    ecs::system::SystemParam,
    gltf::GltfMaterialName,
    light::NotShadowCaster,
    mesh::{morph::MeshMorphWeights, skinning::SkinnedMesh},
    prelude::*,
};
use dojo_render::{
    mesh_overlay::{overlay_variant, phase_base_variant, ComponentMaterials, OverlayDraw},
    DojoEntityMarker, LfpLiveParametersSlot, LfpPendingParameterWrites, LfpStyleMaterial,
    ModelMaterialsReady, ModelMeshMeta, ModelMeshReady,
};
use dojo_schema::{
    overlay::{MeshOverlayBinding, MeshOverlayOverride},
    parse_hex_color_srgb, MeshOverlayDynamicParamsDoc,
};
use std::collections::{HashMap, HashSet};

#[cfg(test)]
mod tests;

/// Single-pass Bayer-dithered phase material applied to any character's base drawables
/// while an `Unselectable` animation window is active.
pub const UNSELECTABLE_PHASE_MATERIAL: &str = "materials/UnselectablePhase.dmat.json";

/// Shader-clock hologram silhouette material used for `Unselectable` displacement afterimages.
pub const UNSELECTABLE_AFTERIMAGE_MATERIAL: &str = "materials/UnselectableAfterimage.dmat.json";

#[derive(Component)]
pub(crate) struct OverlayOverride(MeshOverlayOverride);

/// Per-entity dynamic overlay uniform parameters (e.g. Dune shield ratio & world-space impact ripples).
/// Uses an entity-private `Handle<LfpStyleMaterial>` updated only when `revision` advances,
/// keeping idle frames at zero `Assets::get_mut()` calls.
#[derive(Component, Clone, Debug)]
pub(crate) struct OverlayDynamicParams {
    pub shield_ratio: f32,
    pub pulse_strength: f32,
    pub hit_radius: f32,
    pub hit_duration: f32,
    pub impact_0: Vec4,
    pub impact_1: Vec4,
    pub next_impact_slot: u8,
    pub impact_color: Vec4,
    pub revision: u64,
}

impl Default for OverlayDynamicParams {
    fn default() -> Self {
        Self {
            shield_ratio: 1.0,
            pulse_strength: 0.0,
            hit_radius: 0.55,
            hit_duration: 0.72,
            impact_0: Vec4::new(0.0, 0.0, 0.0, -999.0),
            impact_1: Vec4::new(0.0, 0.0, 0.0, -999.0),
            next_impact_slot: 0,
            impact_color: Vec4::new(4.2, 0.22, 0.12, 1.0),
            revision: 0,
        }
    }
}

impl OverlayDynamicParams {
    pub fn merge_patch(&mut self, patch: &MeshOverlayDynamicParamsDoc, shader_time: f32) -> bool {
        let mut changed = false;
        if let Some(r) = patch.shield_ratio {
            let clamped = r.clamp(0.0, 1.0);
            if (self.shield_ratio - clamped).abs() > 0.002 {
                self.shield_ratio = clamped;
                changed = true;
            }
        }
        if let Some(p) = patch.pulse_strength {
            if (self.pulse_strength - p).abs() > 0.002 {
                self.pulse_strength = p;
                changed = true;
            }
        }
        if let Some(rad) = patch.hit_radius {
            let v = rad.max(0.05);
            if (self.hit_radius - v).abs() > 0.002 {
                self.hit_radius = v;
                changed = true;
            }
        }
        if let Some(dur) = patch.hit_duration {
            let v = dur.max(0.05);
            if (self.hit_duration - v).abs() > 0.002 {
                self.hit_duration = v;
                changed = true;
            }
        }
        if let Some(hex) = patch.hit_color_hex.as_deref() {
            let rgb = parse_hex_color_srgb(hex, [1.0, 0.16, 0.10]);
            let lin = Color::srgb(rgb[0], rgb[1], rgb[2]).to_linear();
            let intensity = patch.hit_intensity.unwrap_or(self.impact_color.w).max(0.1);
            let next = Vec4::new(lin.red * 4.5, lin.green * 4.5, lin.blue * 4.5, intensity);
            if (self.impact_color - next).length_squared() > 1e-5 {
                self.impact_color = next;
                changed = true;
            }
        } else if let Some(intensity) = patch.hit_intensity {
            let v = intensity.max(0.1);
            if (self.impact_color.w - v).abs() > 0.002 {
                self.impact_color.w = v;
                changed = true;
            }
        }
        if let Some(pos) = patch.hit_world_pos {
            let entry = Vec4::new(pos[0], pos[1], pos[2], shader_time);
            if self.next_impact_slot == 0 {
                self.impact_0 = entry;
                self.next_impact_slot = 1;
            } else {
                self.impact_1 = entry;
                self.next_impact_slot = 0;
            }
            changed = true;
        }
        if changed {
            self.revision = self.revision.wrapping_add(1);
        }
        changed
    }

    pub fn apply_to_uniform(&self, u: &mut dojo_render::mesh_overlay::MaterialUniform) {
        u.dynamic_params = Vec4::new(
            self.shield_ratio,
            self.pulse_strength,
            self.hit_radius,
            self.hit_duration,
        );
        u.impact_0 = self.impact_0;
        u.impact_1 = self.impact_1;
        u.impact_color = self.impact_color;
    }
}

pub(crate) fn update_dynamic_params(
    commands: &mut Commands,
    entity: Entity,
    patch: MeshOverlayDynamicParamsDoc,
    shader_time: f32,
) {
    commands.queue(move |world: &mut World| {
        if let Ok(mut ent) = world.get_entity_mut(entity) {
            if let Some(mut existing) = ent.get_mut::<OverlayDynamicParams>() {
                existing.merge_patch(&patch, shader_time);
            } else {
                let mut created = OverlayDynamicParams::default();
                created.merge_patch(&patch, shader_time);
                ent.insert(created);
            }
        }
    });
}

/// Transient status overlay applied while a character is in an `Unselectable` window.
/// Takes precedence over script/component overlays without mutating or removing them,
/// so clearing it restores whatever `OverlayOverride` or component overlay was active.
#[derive(Component, Clone, Copy, Debug, Default)]
pub(crate) struct UnselectableOverlay;

pub(crate) fn set_unselectable_overlay(commands: &mut Commands, entity: Entity, active: bool) {
    if active {
        commands.entity(entity).insert(UnselectableOverlay);
    } else {
        commands.entity(entity).remove::<UnselectableOverlay>();
    }
}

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
    unselectable: bool,
    last_dynamic_revision: u64,
    sources: HashMap<Entity, Source>,
    initialized: bool,
    meta_applied: bool,
    pending_assigned: bool,
}
#[derive(Default)]
struct Source {
    original: Option<MeshMaterial3d<LfpStyleMaterial>>,
    standard: Option<MeshMaterial3d<StandardMaterial>>,
    assigned: Option<Handle<LfpStyleMaterial>>,
    draw: Option<(Entity, Handle<LfpStyleMaterial>)>,
    dynamic_draw_mat: Option<(OverlayVariantKey, Handle<LfpStyleMaterial>, LfpLiveParametersSlot)>,
    unselectable_phase_active: bool,
    had_not_shadow_caster: bool,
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
    not_shadow_caster: Option<&'static NotShadowCaster>,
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
            Has<ModelMaterialsReady>,
        ),
    >,
    children: Query<'w, 's, &'static Children>,
    parents: Query<'w, 's, &'static ChildOf>,
    overrides: Query<'w, 's, &'static OverlayOverride>,
    dynamic_params: Query<'w, 's, &'static OverlayDynamicParams>,
    unselectables: Query<'w, 's, (), With<UnselectableOverlay>>,
    owners: Query<'w, 's, (), With<DojoEntityMarker>>,
    new_drawables: Query<'w, 's, Entity, (Added<Mesh3d>, BaseDraw)>,
    model_markers: Query<'w, 's, (), With<ModelMeshMeta>>,
    drawables: Query<'w, 's, Drawable, BaseDraw>,
    meta_events: MessageReader<'w, 's, AssetEvent<ModelSidecar>>,
    material_events: MessageReader<'w, 's, AssetEvent<LfpStyleMaterial>>,
    standard_events: MessageReader<'w, 's, AssetEvent<StandardMaterial>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct OverlayVariantKey {
    overlay: AssetId<LfpStyleMaterial>,
    base_lfp: Option<AssetId<LfpStyleMaterial>>,
    base_std: Option<AssetId<StandardMaterial>>,
}

pub(crate) struct MaterialChanges {
    models: HashSet<Entity>,
    metas: HashSet<AssetId<ModelSidecar>>,
    assets: HashSet<AssetId<LfpStyleMaterial>>,
    standard_assets: HashSet<AssetId<StandardMaterial>>,
    /// Cached derived `LfpStyleMaterial` overlay variants so transient hitflash / status
    /// overlays reuse their already-prepared GPU material & bind group instead of calling
    /// `materials.add(...)` on every hit.
    variant_cache: HashMap<OverlayVariantKey, Handle<LfpStyleMaterial>>,
    /// Cached derived `LfpStyleMaterial` phase-base variants for `Unselectable` so re-entering
    /// dodge/invuln windows reuses precompiled opaque Bayer-dither materials with zero allocation.
    phase_variant_cache: HashMap<OverlayVariantKey, Handle<LfpStyleMaterial>>,
    /// Preloaded template handle for universal `Unselectable` phase base replacement so the
    /// very first dodge/invuln window renders immediately without async asset-load delay.
    unselectable_preload: Option<Handle<LfpStyleMaterial>>,
    stack: Vec<Entity>,
}

impl Default for MaterialChanges {
    fn default() -> Self {
        Self {
            models: HashSet::new(),
            metas: HashSet::new(),
            assets: HashSet::new(),
            standard_assets: HashSet::new(),
            variant_cache: HashMap::new(),
            phase_variant_cache: HashMap::new(),
            unselectable_preload: None,
            stack: Vec::new(),
        }
    }
}

pub(crate) fn prepare_mesh_overlays(
    mut commands: Commands,
    server: Res<AssetServer>,
    metas: Res<Assets<ModelSidecar>>,
    standard: Res<Assets<StandardMaterial>>,
    mut materials: ResMut<Assets<LfpStyleMaterial>>,
    mut pending_lfp_params: Option<ResMut<LfpPendingParameterWrites>>,
    mut q: MaterialQueries,
    mut changes: Local<MaterialChanges>,
) {
    for (entity, meta) in &q.new_models {
        let Some((stem, _)) = meta.asset_path.rsplit_once('.') else {
            commands.entity(entity).insert(ModelMaterialsReady);
            continue;
        };
        commands.entity(entity).insert(MaterialState {
            meta: server.load(format!("{stem}.dmesh.json")),
            ..default()
        });
    }
    let changes = &mut *changes;
    let unselectable_phase_handle = changes
        .unselectable_preload
        .get_or_insert_with(|| server.load(UNSELECTABLE_PHASE_MATERIAL))
        .clone();
    changes.models.clear();
    changes.assets.clear();
    changes.standard_assets.clear();
    changes.metas.clear();
    for event in q.meta_events.read() {
        if let AssetEvent::Added { id } | AssetEvent::Modified { id } | AssetEvent::Removed { id } =
            event
        {
            changes.metas.insert(*id);
        }
    }
    for event in q.material_events.read() {
        match event {
            AssetEvent::Added { id } | AssetEvent::Modified { id } => {
                changes.assets.insert(*id);
            }
            AssetEvent::Removed { id } => {
                changes.assets.insert(*id);
            }
            _ => {}
        }
    }
    for event in q.standard_events.read() {
        if let AssetEvent::Modified { id } | AssetEvent::Removed { id } = event {
            changes.standard_assets.insert(*id);
        }
    }
    if !changes.assets.is_empty() || !changes.standard_assets.is_empty() {
        let retain_valid = |key: &OverlayVariantKey, _: &mut Handle<LfpStyleMaterial>| {
            !changes.assets.contains(&key.overlay)
                && key.base_lfp.is_none_or(|id| !changes.assets.contains(&id))
                && key
                    .base_std
                    .is_none_or(|id| !changes.standard_assets.contains(&id))
        };
        changes.variant_cache.retain(retain_valid);
        changes.phase_variant_cache.retain(retain_valid);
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
    let phase_asset_changed = changes.assets.contains(&unselectable_phase_handle.id());
    for (entity, mut state, component, is_materials_ready) in &mut q.models {
        let meta_loaded = metas.contains(state.meta.id());
        let meta_settled = meta_loaded
            || matches!(server.get_load_state(&state.meta), Some(LoadState::Failed(_)));
        let pending_assigned_now_settled = !is_materials_ready
            && state.pending_assigned
            && state.sources.values().all(|s| {
                s.assigned.as_ref().is_none_or(|h| {
                    materials.contains(h.id())
                        || matches!(server.get_load_state(h), Some(LoadState::Failed(_)))
                })
            });
        let mut has_unselectable = q.unselectables.contains(entity);
        let mut binding = component.and_then(|c| c.overlay.as_ref());
        let mut found_override = false;
        let mut dynamic_param = q.dynamic_params.get(entity).ok();
        if let Ok(selection) = q.overrides.get(entity) {
            binding = match &selection.0 {
                MeshOverlayOverride::Material { binding } => Some(binding),
                MeshOverlayOverride::None => None,
                MeshOverlayOverride::Default => binding,
            };
            found_override = true;
        }
        for ancestor in q.parents.iter_ancestors(entity) {
            if q.unselectables.contains(ancestor) {
                has_unselectable = true;
            }
            if dynamic_param.is_none() {
                if let Ok(dp) = q.dynamic_params.get(ancestor) {
                    dynamic_param = Some(dp);
                }
            }
            if !found_override {
                if let Ok(selection) = q.overrides.get(ancestor) {
                    binding = match &selection.0 {
                        MeshOverlayOverride::Material { binding } => Some(binding),
                        MeshOverlayOverride::None => None,
                        MeshOverlayOverride::Default => binding,
                    };
                    found_override = true;
                }
            }
            if q.owners.contains(ancestor) {
                break;
            }
        }
        let effective_binding = if has_unselectable { None } else { binding };
        let dynamic_rev = dynamic_param.map_or(0, |d| d.revision);
        let dynamic_changed = dynamic_rev != state.last_dynamic_revision;
        let unselectable_switched = has_unselectable != state.unselectable;
        let switched = effective_binding != state.binding.as_ref();
        let refresh = switched
            || unselectable_switched
            || dynamic_changed
            || (has_unselectable && phase_asset_changed)
            || !state.initialized
            || (meta_loaded && !state.meta_applied)
            || pending_assigned_now_settled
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
            if !is_materials_ready && meta_settled && !state.pending_assigned {
                commands.entity(entity).insert(ModelMaterialsReady);
            }
            continue;
        }
        let state = &mut *state;
        state.initialized = true;
        if meta_loaded {
            state.meta_applied = true;
        }
        state.unselectable = has_unselectable;
        state.last_dynamic_revision = dynamic_rev;
        if switched {
            state.binding = effective_binding.cloned();
            state.overlay = effective_binding.map(|b| server.load(b.material.clone()));
        }
        let defaults = metas.get(&state.meta).map(|m| &m.materials);
        let overrides = component.map(|c| &c.slots);
        if state.sources.is_empty()
            && !has_unselectable
            && effective_binding.is_none()
            && defaults.is_none_or(HashMap::is_empty)
            && overrides.is_none_or(HashMap::is_empty)
        {
            state.pending_assigned = false;
            if !is_materials_ready && meta_settled {
                commands.entity(entity).insert(ModelMaterialsReady);
            }
            continue;
        }
        state.pending_assigned = false;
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
                had_not_shadow_caster: item.not_shadow_caster.is_some(),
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
            if let Some(assigned) = entry.assigned.as_ref() {
                if !materials.contains(assigned.id())
                    && !matches!(server.get_load_state(assigned), Some(LoadState::Failed(_)))
                {
                    state.pending_assigned = true;
                }
            }
            // During async loads (or for a broken reference) retain the original draw.
            // AssetEvent::Added will revisit the binding once the material is ready.
            let base_handle = entry
                .assigned
                .as_ref()
                .filter(|h| materials.contains(h.id()))
                .or_else(|| entry.original.as_ref().map(|h| &h.0));
            let base_lfp_id = base_handle.map(Handle::id);
            let base_std_id = if base_lfp_id.is_some() {
                None
            } else {
                entry.standard.as_ref().map(|h| h.0.id())
            };

            if has_unselectable {
                if let Some((draw, _)) = entry.draw.take() {
                    commands.entity(draw).try_despawn();
                }
                let phase_key = OverlayVariantKey {
                    overlay: unselectable_phase_handle.id(),
                    base_lfp: base_lfp_id,
                    base_std: base_std_id,
                };
                let cached_phase = changes
                    .phase_variant_cache
                    .get(&phase_key)
                    .filter(|h| materials.contains(h.id()))
                    .cloned();
                let phase_mat = if let Some(handle) = cached_phase {
                    Some(handle)
                } else if let Some(phase_template) = materials.get(&unselectable_phase_handle) {
                    let base = base_handle
                        .and_then(|h| materials.get(h))
                        .map(|m| &m.base)
                        .or_else(|| entry.standard.as_ref().and_then(|h| standard.get(&h.0)));
                    if let Some(base) = base {
                        let variant = phase_base_variant(phase_template, base);
                        let handle = materials.add(variant);
                        changes.phase_variant_cache.insert(phase_key, handle.clone());
                        Some(handle)
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(phase_handle) = phase_mat {
                    if item.lfp.is_none_or(|m| m.0 != phase_handle) {
                        commands
                            .entity(source)
                            .remove::<MeshMaterial3d<StandardMaterial>>()
                            .insert(MeshMaterial3d(phase_handle));
                    }
                    if !entry.unselectable_phase_active {
                        entry.unselectable_phase_active = true;
                        if !entry.had_not_shadow_caster {
                            commands.entity(source).insert(NotShadowCaster);
                        }
                    }
                }
                continue;
            }

            if entry.unselectable_phase_active {
                entry.unselectable_phase_active = false;
                if !entry.had_not_shadow_caster {
                    commands.entity(source).remove::<NotShadowCaster>();
                }
            }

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
            let overlay_handle = state
                .overlay
                .as_ref()
                .filter(|_| effective_binding.is_some_and(|b| b.includes(slot)));
            let overlay = overlay_handle.and_then(|h| materials.get(h));
            let Some((overlay_handle, overlay)) = overlay_handle.zip(overlay) else {
                if let Some((draw, _)) = entry.draw.take() {
                    commands.entity(draw).try_despawn();
                }
                continue;
            };
            let variant_key = OverlayVariantKey {
                overlay: overlay_handle.id(),
                base_lfp: base_lfp_id,
                base_std: base_std_id,
            };
            let material = if let Some(dp) = dynamic_param {
                let reuse_entry = entry
                    .dynamic_draw_mat
                    .as_ref()
                    .filter(|(k, h, _)| *k == variant_key && materials.contains(h.id()))
                    .map(|(_, h, slot)| (h.clone(), slot.clone()));
                if let Some((handle, live_slot)) = reuse_entry {
                    if overlay_changed {
                        let base_ref = base_handle
                            .and_then(|h| materials.get(h))
                            .map(|m| m.base.clone())
                            .or_else(|| {
                                entry
                                    .standard
                                    .as_ref()
                                    .and_then(|h| standard.get(&h.0))
                                    .cloned()
                            });
                        let template_clone = overlay.clone();
                        if let Some(mut mat_mut) = materials.get_mut(&handle) {
                            if let Some(base) = base_ref.as_ref() {
                                *mat_mut = overlay_variant(&template_clone, base);
                            }
                            dp.apply_to_uniform(&mut mat_mut.extension.parameters);
                            live_slot.stage(mat_mut.extension.parameters);
                            mat_mut.extension.live_parameters = Some(live_slot);
                        }
                    } else if dynamic_changed {
                        // Fast path: update binding 101 in-place via RenderQueue::write_buffer
                        // without mutating Assets<LfpStyleMaterial> (zero buffer/bind-group churn).
                        let mut next_params = live_slot
                            .latest()
                            .or_else(|| materials.get(&handle).map(|m| m.extension.parameters))
                            .unwrap_or_default();
                        dp.apply_to_uniform(&mut next_params);
                        if let Some(pending) = pending_lfp_params.as_deref_mut() {
                            pending.push(&live_slot, next_params);
                        } else if let Some(mut mat_mut) = materials.get_mut(&handle) {
                            mat_mut.extension.parameters = next_params;
                            live_slot.stage(next_params);
                        }
                    }
                    handle
                } else {
                    let base = base_handle
                        .and_then(|h| materials.get(h))
                        .map(|m| &m.base)
                        .or_else(|| entry.standard.as_ref().and_then(|h| standard.get(&h.0)));
                    let Some(base) = base else { continue };
                    let mut variant = overlay_variant(overlay, base);
                    dp.apply_to_uniform(&mut variant.extension.parameters);
                    let live_slot = LfpLiveParametersSlot::new(variant.extension.parameters);
                    variant.extension.live_parameters = Some(live_slot.clone());
                    let handle = materials.add(variant);
                    entry.dynamic_draw_mat = Some((variant_key, handle.clone(), live_slot));
                    handle
                }
            } else {
                let cached_handle = changes
                    .variant_cache
                    .get(&variant_key)
                    .filter(|h| materials.contains(h.id()))
                    .cloned();
                if let Some(handle) = cached_handle {
                    handle
                } else {
                    let base = base_handle
                        .and_then(|h| materials.get(h))
                        .map(|m| &m.base)
                        .or_else(|| entry.standard.as_ref().and_then(|h| standard.get(&h.0)));
                    let Some(base) = base else { continue };
                    let variant = overlay_variant(overlay, base);
                    let handle = materials.add(variant);
                    changes.variant_cache.insert(variant_key, handle.clone());
                    handle
                }
            };
            if let Some((draw_ent, handle)) = &mut entry.draw {
                if *handle != material {
                    *handle = material.clone();
                    commands
                        .entity(*draw_ent)
                        .insert(MeshMaterial3d(material));
                }
                continue;
            }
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
        if !is_materials_ready && meta_settled && !state.pending_assigned {
            commands.entity(entity).insert(ModelMaterialsReady);
        }
    }
}
