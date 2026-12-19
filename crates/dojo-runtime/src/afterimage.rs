//! PIE-isolated displacement afterimage snapshots for `Unselectable` characters.
//!
//! Spawns frozen pose silhouettes on entry and along motion paths (e.g. Dash i-frames),
//! sharing skinned mesh geometry and using pooled shader-clock materials so ghosts fade
//! smoothly on the GPU with zero per-frame `Assets::get_mut()` mutations.
use crate::{
    cloth::ClothOutputDraw,
    mesh_overlay::{UnselectableOverlay, UNSELECTABLE_AFTERIMAGE_MATERIAL},
    PieWorldSlot,
};
use bevy::{
    camera::visibility::{NoFrustumCulling, RenderLayers},
    ecs::system::SystemParam,
    light::NotShadowCaster,
    mesh::{morph::MeshMorphWeights, skinning::SkinnedMesh},
    prelude::*,
};
use dojo_render::{
    mesh_overlay::{apply_afterimage_variant, OverlayDraw},
    DojoEntityMarker, LfpStyleMaterial,
};
use std::collections::{HashMap, HashSet};

const DEFAULT_GHOST_LIFETIME_SECS: f32 = 0.34;
const FAST_SPAWN_INTERVAL_SECS: f32 = 0.045;
const FAST_SPAWN_DISTANCE_M: f32 = 0.38;
const SLOW_SPAWN_INTERVAL_SECS: f32 = 0.075;
const SLOW_SPAWN_DISTANCE_M: f32 = 0.14;
const MAX_GHOSTS_PER_ACTOR: usize = 5;
const MAX_POOL_SLOTS: usize = 64;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct GhostMatDedupKey {
    double_sided: bool,
    mask_tex: Option<AssetId<Image>>,
    cutoff_bits: u32,
    alpha_bits: u32,
    use_uv1: bool,
}

struct LiveGhost {
    actor: Entity,
    root: Entity,
    expire_at: f32,
    pool_slots: Vec<usize>,
}

struct ActorTracker {
    last_spawn_pos: Vec3,
    last_spawn_time: f32,
}

/// Ephemeral PIE-scoped afterimage runtime state. Created fresh on `EnterPlayMode`
/// and dropped on `ExitPlayMode` (while ghost entities are children of `pie.root_entity`).
#[derive(Default)]
pub(crate) struct PieAfterimageState {
    ghosts: Vec<LiveGhost>,
    trackers: HashMap<Entity, ActorTracker>,
}

/// Reusable GPU material pool persisted across PIE runs so repeated dashes recycle
/// existing `LfpStyleMaterial` handles instead of leaking assets or rebuilding pipelines.
#[derive(Default)]
pub(crate) struct AfterimageMaterialPool {
    template: Option<Handle<LfpStyleMaterial>>,
    handles: Vec<Handle<LfpStyleMaterial>>,
    free_slots: Vec<usize>,
    active_pie_root: Option<Entity>,
    stack: Vec<Entity>,
    seen_actors: HashSet<Entity>,
    joint_map: HashMap<Entity, Entity>,
    mat_dedup: HashMap<GhostMatDedupKey, Handle<LfpStyleMaterial>>,
}

impl AfterimageMaterialPool {
    fn reset_slots(&mut self) {
        self.free_slots.clear();
        self.free_slots.extend(0..self.handles.len());
    }

    fn acquire_slot(
        &mut self,
        materials: &mut Assets<LfpStyleMaterial>,
        template: &LfpStyleMaterial,
    ) -> Option<(usize, Handle<LfpStyleMaterial>)> {
        if let Some(slot) = self.free_slots.pop() {
            if let Some(handle) = self.handles.get(slot) {
                if materials.contains(handle.id()) {
                    return Some((slot, handle.clone()));
                }
            }
        }
        if self.handles.len() >= MAX_POOL_SLOTS {
            return None;
        }
        let slot = self.handles.len();
        let handle = materials.add(template.clone());
        self.handles.push(handle.clone());
        Some((slot, handle))
    }

    fn release_slots(&mut self, slots: &mut Vec<usize>) {
        self.free_slots.extend(slots.drain(..));
    }
}

#[derive(bevy::ecs::query::QueryData)]
struct SnapshotDrawable {
    mesh: &'static Mesh3d,
    global_transform: &'static GlobalTransform,
    visibility: &'static InheritedVisibility,
    skin: Option<&'static SkinnedMesh>,
    morph: Option<&'static MeshMorphWeights>,
    layers: Option<&'static RenderLayers>,
    lfp: Option<&'static MeshMaterial3d<LfpStyleMaterial>>,
    standard: Option<&'static MeshMaterial3d<StandardMaterial>>,
    cloth_output: Option<&'static ClothOutputDraw>,
}

#[derive(SystemParam)]
pub(crate) struct AfterimageQueries<'w, 's> {
    unselectables: Query<
        'w,
        's,
        (Entity, &'static GlobalTransform, &'static InheritedVisibility),
        With<UnselectableOverlay>,
    >,
    children: Query<'w, 's, &'static Children>,
    parents: Query<'w, 's, &'static ChildOf>,
    owners: Query<'w, 's, (), With<DojoEntityMarker>>,
    globals: Query<'w, 's, &'static GlobalTransform>,
    drawables: Query<'w, 's, SnapshotDrawable, Without<OverlayDraw>>,
}

fn source_alpha_and_key(
    lfp: Option<&LfpStyleMaterial>,
    std_mat: Option<&StandardMaterial>,
) -> (f32, GhostMatDedupKey) {
    if let Some(mat) = lfp {
        let uses_inherited_ext = mat.extension.mask.is_some()
            || mat.extension.parameters.alpha.x >= 0.0
            || mat.extension.parameters.source_color != Vec4::ONE;
        if uses_inherited_ext {
            let cutoff = mat.extension.parameters.alpha.x;
            let src_alpha = mat.extension.parameters.alpha.y;
            let has_tex = mat.extension.parameters.alpha.z > 0.5;
            let use_uv1 = mat.extension.parameters.alpha.w > 0.5;
            let needs_mask = has_tex && (cutoff >= 0.0 || src_alpha < 0.99);
            let key = GhostMatDedupKey {
                double_sided: mat.base.double_sided,
                mask_tex: if needs_mask {
                    mat.extension.mask.as_ref().map(Handle::id)
                } else {
                    None
                },
                cutoff_bits: cutoff.to_bits(),
                alpha_bits: src_alpha.to_bits(),
                use_uv1,
            };
            return (src_alpha, key);
        }
        return source_alpha_and_key(None, Some(&mat.base));
    }
    if let Some(mat) = std_mat {
        let cutoff = match mat.alpha_mode {
            AlphaMode::Mask(c) => c,
            _ => -1.0,
        };
        let src_alpha = mat.base_color.to_linear().alpha;
        let needs_mask = mat.base_color_texture.is_some() && (cutoff >= 0.0 || src_alpha < 0.99);
        let key = GhostMatDedupKey {
            double_sided: mat.double_sided,
            mask_tex: if needs_mask {
                mat.base_color_texture.as_ref().map(Handle::id)
            } else {
                None
            },
            cutoff_bits: cutoff.to_bits(),
            alpha_bits: src_alpha.to_bits(),
            use_uv1: mat.base_color_channel == bevy::mesh::UvChannel::Uv1,
        };
        return (src_alpha, key);
    }
    (
        1.0,
        GhostMatDedupKey {
            double_sided: false,
            mask_tex: None,
            cutoff_bits: (-1.0f32).to_bits(),
            alpha_bits: 1.0f32.to_bits(),
            use_uv1: false,
        },
    )
}

fn is_descendant_of(entity: Entity, ancestor: Entity, parents: &Query<&ChildOf>) -> bool {
    entity == ancestor || parents.iter_ancestors(entity).any(|e| e == ancestor)
}

pub(crate) fn step_unselectable_afterimages(
    mut commands: Commands,
    server: Res<AssetServer>,
    sim_time: Res<Time<Virtual>>,
    mut pie_slot: ResMut<PieWorldSlot>,
    mut meshes: ResMut<Assets<Mesh>>,
    standard_mats: Res<Assets<StandardMaterial>>,
    mut lfp_mats: ResMut<Assets<LfpStyleMaterial>>,
    q: AfterimageQueries,
    mut pool: Local<AfterimageMaterialPool>,
) {
    let pool = &mut *pool;
    let template_handle = pool
        .template
        .get_or_insert_with(|| server.load(UNSELECTABLE_AFTERIMAGE_MATERIAL))
        .clone();

    let Some(pie) = pie_slot.active.as_mut() else {
        if pool.active_pie_root.take().is_some() {
            pool.reset_slots();
        }
        return;
    };

    if pool.active_pie_root != Some(pie.root_entity) {
        pool.active_pie_root = Some(pie.root_entity);
        pool.reset_slots();
    }

    let now = pie.elapsed_time;
    let globals_time = sim_time.elapsed_secs_wrapped();

    // 1. Expire finished ghosts and return their pooled material slots.
    let mut i = 0;
    while i < pie.afterimages.ghosts.len() {
        if now >= pie.afterimages.ghosts[i].expire_at {
            let mut expired = pie.afterimages.ghosts.swap_remove(i);
            commands.entity(expired.root).try_despawn();
            pool.release_slots(&mut expired.pool_slots);
        } else {
            i += 1;
        }
    }

    let Some(template) = lfp_mats.get(&template_handle).cloned() else {
        return;
    };
    let lifetime = if template.extension.parameters.rim_noise.w > 0.05 {
        template.extension.parameters.rim_noise.w
    } else {
        DEFAULT_GHOST_LIFETIME_SECS
    };

    // 2. Track active Unselectable actors in this PIE world and spawn ghosts on entry / displacement.
    pool.seen_actors.clear();
    for (actor, actor_global, actor_vis) in &q.unselectables {
        if !actor_vis.get() || !is_descendant_of(actor, pie.root_entity, &q.parents) {
            continue;
        }
        pool.seen_actors.insert(actor);
        let pos = actor_global.translation();
        let should_spawn = match pie.afterimages.trackers.get(&actor) {
            None => true,
            Some(tracker) => {
                let dt = (now - tracker.last_spawn_time).max(0.0);
                let dist = pos.distance(tracker.last_spawn_pos);
                (dist >= FAST_SPAWN_DISTANCE_M && dt >= FAST_SPAWN_INTERVAL_SECS)
                    || (dist >= SLOW_SPAWN_DISTANCE_M && dt >= SLOW_SPAWN_INTERVAL_SECS)
            }
        };
        if !should_spawn {
            continue;
        }

        // Enforce per-actor cap by recycling oldest ghost first.
        let actor_ghost_count = pie
            .afterimages
            .ghosts
            .iter()
            .filter(|g| g.actor == actor)
            .count();
        if actor_ghost_count >= MAX_GHOSTS_PER_ACTOR {
            if let Some((oldest_idx, _)) = pie
                .afterimages
                .ghosts
                .iter()
                .enumerate()
                .filter(|(_, g)| g.actor == actor)
                .min_by(|(_, a), (_, b)| {
                    a.expire_at
                        .partial_cmp(&b.expire_at)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
            {
                let mut evicted = pie.afterimages.ghosts.swap_remove(oldest_idx);
                commands.entity(evicted.root).try_despawn();
                pool.release_slots(&mut evicted.pool_slots);
            }
        }

        // Gather visible drawables belonging to this actor (stopping at nested gameplay owners).
        pool.stack.clear();
        pool.stack.push(actor);
        let mut draw_sources: Vec<Entity> = Vec::new();
        while let Some(node) = pool.stack.pop() {
            if node != actor && q.owners.contains(node) {
                continue;
            }
            if let Ok(children) = q.children.get(node) {
                pool.stack.extend(children.iter());
            }
            if let Ok(item) = q.drawables.get(node) {
                if item.visibility.get() {
                    draw_sources.push(node);
                }
            }
        }
        if draw_sources.is_empty() {
            continue;
        }

        let ghost_root = commands
            .spawn((
                Name::new("Unselectable Afterimage"),
                OverlayDraw,
                Transform::IDENTITY,
                GlobalTransform::IDENTITY,
                Visibility::Visible,
                ChildOf(pie.root_entity),
            ))
            .id();

        pool.joint_map.clear();
        pool.mat_dedup.clear();
        let mut used_slots: Vec<usize> = Vec::new();
        let mut spawned_any = false;

        for source_entity in draw_sources {
            let Ok(item) = q.drawables.get(source_entity) else {
                continue;
            };
            let source_lfp = item.lfp.and_then(|h| lfp_mats.get(&h.0)).cloned();
            let source_std = item.standard.and_then(|h| standard_mats.get(&h.0));
            let (src_alpha, dedup_key) = source_alpha_and_key(source_lfp.as_ref(), source_std);
            if src_alpha < 0.08 {
                continue;
            }

            let ghost_mat = if let Some(existing) = pool.mat_dedup.get(&dedup_key) {
                existing.clone()
            } else {
                let Some((slot, handle)) = pool.acquire_slot(&mut lfp_mats, &template) else {
                    break;
                };
                if let Some(mut mat) = lfp_mats.get_mut(&handle) {
                    apply_afterimage_variant(
                        &mut mat,
                        &template,
                        source_lfp.as_ref(),
                        source_std,
                        globals_time,
                        lifetime,
                    );
                }
                used_slots.push(slot);
                pool.mat_dedup.insert(dedup_key, handle.clone());
                handle
            };

            let frozen_mesh = if item.cloth_output.is_some() {
                let Some(cloned) = meshes.get(&item.mesh.0).cloned() else {
                    continue;
                };
                Mesh3d(meshes.add(cloned))
            } else {
                item.mesh.clone()
            };

            let frozen_skin = item.skin.map(|skin| {
                let mut frozen_joints = Vec::with_capacity(skin.joints.len());
                for &orig_joint in &skin.joints {
                    let dummy_joint = *pool.joint_map.entry(orig_joint).or_insert_with(|| {
                        let joint_global = q
                            .globals
                            .get(orig_joint)
                            .copied()
                            .unwrap_or(GlobalTransform::IDENTITY);
                        let joint_tr = joint_global.compute_transform();
                        commands
                            .spawn((
                                OverlayDraw,
                                joint_tr,
                                joint_global,
                                ChildOf(ghost_root),
                            ))
                            .id()
                    });
                    frozen_joints.push(dummy_joint);
                }
                SkinnedMesh {
                    inverse_bindposes: skin.inverse_bindposes.clone(),
                    joints: frozen_joints,
                }
            });

            let world_tr = item.global_transform.compute_transform();
            let mut draw_cmd = commands.spawn((
                Name::new("Afterimage Primitive"),
                OverlayDraw,
                NotShadowCaster,
                NoFrustumCulling,
                frozen_mesh,
                MeshMaterial3d(ghost_mat),
                world_tr,
                *item.global_transform,
                Visibility::Inherited,
                ChildOf(ghost_root),
                item.layers.cloned().unwrap_or_default(),
            ));

            if let Some(skin) = frozen_skin {
                draw_cmd.insert(skin);
            }
            if let Some(morph) = item.morph {
                draw_cmd.insert(morph.clone());
            }
            spawned_any = true;
        }

        if spawned_any {
            pie.afterimages.trackers.insert(
                actor,
                ActorTracker {
                    last_spawn_pos: pos,
                    last_spawn_time: now,
                },
            );
            pie.afterimages.ghosts.push(LiveGhost {
                actor,
                root: ghost_root,
                expire_at: now + lifetime,
                pool_slots: used_slots,
            });
        } else {
            commands.entity(ghost_root).try_despawn();
            pool.release_slots(&mut used_slots);
        }
    }

    // Drop trackers for actors that exited Unselectable so re-entry triggers an immediate entry ghost.
    pie.afterimages
        .trackers
        .retain(|actor, _| pool.seen_actors.contains(actor));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PieRuntimeState;
    use bevy::asset::AssetPlugin;
    use bevy::ecs::system::RunSystemOnce;

    #[test]
    fn afterimage_spawns_on_entry_displacement_and_recycles_on_expiry() {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Mesh>()
            .init_asset::<StandardMaterial>()
            .init_asset::<LfpStyleMaterial>()
            .init_resource::<PieWorldSlot>()
            .add_systems(Update, step_unselectable_afterimages);

        let world = app.world_mut();
        let tpl_handle: Handle<LfpStyleMaterial> = world
            .resource::<AssetServer>()
            .load(UNSELECTABLE_AFTERIMAGE_MATERIAL);
        let mut tpl = LfpStyleMaterial::default();
        tpl.extension.parameters.rim_noise.w = 0.30;
        world
            .resource_mut::<Assets<LfpStyleMaterial>>()
            .insert(tpl_handle.id(), tpl)
            .unwrap();
        let base_mat = world
            .resource_mut::<Assets<LfpStyleMaterial>>()
            .add(LfpStyleMaterial::default());
        let mesh = world
            .resource_mut::<Assets<Mesh>>()
            .add(Mesh::from(Cuboid::default()));

        let pie_root = world
            .spawn((
                Transform::IDENTITY,
                GlobalTransform::IDENTITY,
                Visibility::Visible,
                InheritedVisibility::VISIBLE,
            ))
            .id();
        let actor = world
            .spawn((
                ChildOf(pie_root),
                Transform::IDENTITY,
                GlobalTransform::IDENTITY,
                Visibility::Visible,
                InheritedVisibility::VISIBLE,
                UnselectableOverlay,
            ))
            .id();
        world.spawn((
            ChildOf(actor),
            Mesh3d(mesh),
            MeshMaterial3d(base_mat),
            Transform::IDENTITY,
            GlobalTransform::IDENTITY,
            Visibility::Visible,
            InheritedVisibility::VISIBLE,
        ));

        world.resource_mut::<PieWorldSlot>().active =
            Some(PieRuntimeState::minimal_for_afterimage_test(pie_root));

        // Frame 1: entry immediately spawns 1 ghost.
        app.update();
        let count_after_entry = app
            .world()
            .resource::<PieWorldSlot>()
            .active
            .as_ref()
            .unwrap()
            .afterimages
            .ghosts
            .len();
        assert_eq!(count_after_entry, 1, "Entering Unselectable must spawn entry ghost");

        // Frame 2: moving 0.5m after 0.06s spawns a second displacement ghost.
        {
            let world = app.world_mut();
            world
                .resource_mut::<PieWorldSlot>()
                .active
                .as_mut()
                .unwrap()
                .elapsed_time = 0.06;
            *world.get_mut::<GlobalTransform>(actor).unwrap() =
                GlobalTransform::from_translation(Vec3::new(0.5, 0.0, 0.0));
        }
        app.update();
        let count_after_dash = app
            .world()
            .resource::<PieWorldSlot>()
            .active
            .as_ref()
            .unwrap()
            .afterimages
            .ghosts
            .len();
        assert_eq!(
            count_after_dash, 2,
            "Displacing during Unselectable must spawn a trailing ghost"
        );

        // Frame 3: advancing past lifetime despawns both ghosts cleanly.
        {
            let world = app.world_mut();
            world.entity_mut(actor).remove::<UnselectableOverlay>();
            world
                .resource_mut::<PieWorldSlot>()
                .active
                .as_mut()
                .unwrap()
                .elapsed_time = 0.50;
        }
        app.update();
        let world = app.world_mut();
        let active_ghosts = world
            .resource::<PieWorldSlot>()
            .active
            .as_ref()
            .unwrap()
            .afterimages
            .ghosts
            .len();
        assert_eq!(active_ghosts, 0, "Expired ghosts must be despawned");
        let remaining_overlays = world
            .query_filtered::<Entity, With<OverlayDraw>>()
            .iter(world)
            .count();
        assert_eq!(
            remaining_overlays, 0,
            "No ghost draw entities may remain after expiry"
        );
        let _ = world.run_system_once(|| {});
    }
}
