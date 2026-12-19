//! Generic multi-entity skeletal `.danim` animation playback, dual-track Hermite
//! crossfade, Notify event dispatch, and world bone pose caching for PIE entities.
//!
//! PIE State Isolation Invariant:
//! - All `EntityAnimPlayer` instances and `PieBonePoseCache` live strictly inside
//!   `PieRuntimeState` (created on `EnterPlayMode`, dropped on `ExitPlayMode`).
//! - Decoded `Arc<DanimClip>` assets live read-only in `MotionAssetBank`.

use crate::player_anim::{capture_gltf_skeleton_from_entity, normalize_motion_rel, MotionAssetBank};
use bevy::{
    camera::visibility::ViewVisibility,
    mesh::skinning::SkinnedMesh,
    prelude::*,
};
use dojo_anim::{
    AnimNotifyRunner, CompiledBinding, DanimClip, DojoSkeleton, FiredNotifyEvent, Pose,
};
use dojo_schema::PieEntityAnimEvent;
use glam::{Mat4 as GlamMat4, Quat as GlamQuat, Vec3 as GlamVec3};
use std::{collections::HashMap, sync::Arc};

/// Distance (meters) within which visible non-player skeletal meshes evaluate every frame.
pub const SKELETAL_NEAR_DISTANCE: f32 = 30.0;
/// Distance (meters) beyond which skeletal meshes stop updating poses even if inside frustum.
pub const SKELETAL_MAX_ANIM_DISTANCE: f32 = 75.0;
/// Pose evaluation cadence (seconds) for visible distant skeletal meshes (~30 Hz).
pub const SKELETAL_FAR_EVAL_INTERVAL_SECS: f32 = 1.0 / 30.0;

/// Skeletal animation evaluation priority derived from camera visibility and distance.
///
/// Clip clocks, crossfade timers, `AnimNotify`, `finished` events, and `Unselectable`
/// windows always advance every tick so gameplay stays deterministic. Only pose sampling,
/// FK matrix evaluation, and ECS bone `Transform` writes are throttled or skipped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkeletalSignificance {
    /// Visible and close to the active camera: sample pose and write bones every tick.
    VisibleNear,
    /// Visible but distant: sample pose and write bones at ~30 Hz.
    VisibleFar,
    /// Outside camera/shadow view frustums or beyond max distance: skip pose eval & bone writes.
    Offscreen,
}

#[inline]
pub fn classify_skeletal_significance(
    any_skinned_visible: bool,
    dist_sq: f32,
) -> SkeletalSignificance {
    if !any_skinned_visible || dist_sq > SKELETAL_MAX_ANIM_DISTANCE * SKELETAL_MAX_ANIM_DISTANCE {
        SkeletalSignificance::Offscreen
    } else if dist_sq > SKELETAL_NEAR_DISTANCE * SKELETAL_NEAR_DISTANCE {
        SkeletalSignificance::VisibleFar
    } else {
        SkeletalSignificance::VisibleNear
    }
}

fn collect_descendant_skinned_meshes(
    root: Entity,
    children_q: &Query<&Children>,
    skinned_visibility: &Query<&ViewVisibility, With<SkinnedMesh>>,
    out: &mut Vec<Entity>,
) {
    out.clear();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if skinned_visibility.contains(node) {
            out.push(node);
        }
        if let Ok(children) = children_q.get(node) {
            for c in children.iter() {
                stack.push(c);
            }
        }
    }
}

#[inline]
fn hermite_cubic(t: f32) -> f32 {
    let c = t.clamp(0.0, 1.0);
    c * c * (3.0 - 2.0 * c)
}

#[inline]
fn advance_clip_time(time: f32, dt: f32, play_rate: f32, dur: f32, looping: bool) -> (f32, f32, bool) {
    let prev = time;
    let delta = dt * play_rate.max(0.0);
    if dur <= 1e-4 {
        return (prev, 0.0, !looping);
    }
    if looping {
        let next = (time + delta).rem_euclid(dur);
        (prev, next, false)
    } else {
        let next = (time + delta).min(dur);
        let reached_end = next >= dur - 1e-5;
        (prev, next, reached_end)
    }
}

/// Computes the local transform matrix from `root_bone_ent` up to `entity_root` (exclusive)
/// so glTF `Armature` / `ModelMesh` wrapper offsets/scales are preserved when computing world bone poses.
fn compute_armature_to_entity_matrix(
    root_bone_ent: Entity,
    entity_root: Entity,
    parents_q: &Query<&ChildOf>,
    bone_transforms: &Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
    entity_transforms: &Query<&mut Transform, With<dojo_render::DojoEntityMarker>>,
) -> GlamMat4 {
    let mut chain: Vec<GlamMat4> = Vec::with_capacity(6);
    let mut cur = match parents_q.get(root_bone_ent) {
        Ok(p) => p.parent(),
        Err(_) => return GlamMat4::IDENTITY,
    };
    let mut steps = 0usize;
    while cur != entity_root && steps < 16 {
        steps += 1;
        let tr_opt = bone_transforms
            .get(cur)
            .ok()
            .or_else(|| entity_transforms.get(cur).ok());
        if let Some(tr) = tr_opt {
            chain.push(GlamMat4::from_scale_rotation_translation(
                GlamVec3::new(tr.scale.x, tr.scale.y, tr.scale.z),
                GlamQuat::from_xyzw(tr.rotation.x, tr.rotation.y, tr.rotation.z, tr.rotation.w),
                GlamVec3::new(tr.translation.x, tr.translation.y, tr.translation.z),
            ));
        }
        match parents_q.get(cur) {
            Ok(p) => cur = p.parent(),
            Err(_) => break,
        }
    }
    let mut mat = GlamMat4::IDENTITY;
    for m in chain.into_iter().rev() {
        mat *= m;
    }
    mat
}

#[derive(Clone)]
struct EntityBonePoseEntry {
    skeleton: Arc<DojoSkeleton>,
    armature_to_entity: GlamMat4,
    entity_world_mat: GlamMat4,
    component_matrices: Vec<GlamMat4>,
}

/// Per-PIE world-space bone pose cache shared read-only with WASM queries (`Weak<RwLock<...>>`).
#[derive(Default)]
pub struct PieBonePoseCache {
    entries: HashMap<String, EntityBonePoseEntry>,
}

impl PieBonePoseCache {
    pub fn upsert_pose(
        &mut self,
        entity_id: &str,
        skeleton: &Arc<DojoSkeleton>,
        armature_to_entity: GlamMat4,
        world_pos: GlamVec3,
        world_rot: GlamQuat,
        world_scale: GlamVec3,
        pose: &Pose,
    ) {
        let entity_world_mat =
            GlamMat4::from_scale_rotation_translation(world_scale, world_rot, world_pos);
        if let Some(entry) = self.entries.get_mut(entity_id) {
            if !Arc::ptr_eq(&entry.skeleton, skeleton) {
                entry.skeleton = Arc::clone(skeleton);
            }
            entry.armature_to_entity = armature_to_entity;
            entry.entity_world_mat = entity_world_mat;
            if entry.component_matrices.len() != pose.component_matrices.len() {
                entry.component_matrices.resize(pose.component_matrices.len(), GlamMat4::IDENTITY);
            }
            entry.component_matrices.copy_from_slice(&pose.component_matrices);
        } else {
            self.entries.insert(
                entity_id.to_string(),
                EntityBonePoseEntry {
                    skeleton: Arc::clone(skeleton),
                    armature_to_entity,
                    entity_world_mat,
                    component_matrices: pose.component_matrices.clone(),
                },
            );
        }
    }

    /// Updates only the actor's world transform matrix in-place without rewriting bone poses.
    /// Used when an off-screen or throttled skeleton skips pose evaluation for this tick.
    pub fn update_world_transform(
        &mut self,
        entity_id: &str,
        world_pos: GlamVec3,
        world_rot: GlamQuat,
        world_scale: GlamVec3,
    ) {
        if let Some(entry) = self.entries.get_mut(entity_id) {
            entry.entity_world_mat =
                GlamMat4::from_scale_rotation_translation(world_scale, world_rot, world_pos);
        }
    }

    pub fn remove_entity(&mut self, entity_id: &str) {
        self.entries.remove(entity_id);
    }

    /// Queries a bone's world-space position (with optional local offset in meters).
    pub fn query_bone_world_pos(
        &self,
        entity_id: &str,
        bone_name: &str,
        local_offset: [f32; 3],
    ) -> Option<[f32; 3]> {
        let (pos, rot) = self.query_bone_world_pose(entity_id, bone_name)?;
        let off = GlamVec3::from_array(local_offset);
        let wp = pos + rot * off;
        Some([wp.x, wp.y, wp.z])
    }

    /// Queries a bone's world-space `(position, rotation)`.
    pub fn query_bone_world_pose(
        &self,
        entity_id: &str,
        bone_name: &str,
    ) -> Option<(GlamVec3, GlamQuat)> {
        let entry = self.entries.get(entity_id)?;
        let bi = entry.skeleton.find_bone_index(bone_name)?;
        let comp = entry.component_matrices.get(bi)?;
        let world_mat = entry.entity_world_mat * entry.armature_to_entity * *comp;
        let (_, rot, pos) = world_mat.to_scale_rotation_translation();
        Some((pos, rot.normalize()))
    }

    /// Queries a bone's world-space `([x, y, z], [qx, qy, qz, qw])` with an optional local offset in meters.
    pub fn query_bone_world_pose_with_offset(
        &self,
        entity_id: &str,
        bone_name: &str,
        local_offset: [f32; 3],
    ) -> Option<([f32; 3], [f32; 4])> {
        let (pos, rot) = self.query_bone_world_pose(entity_id, bone_name)?;
        let off = GlamVec3::from_array(local_offset);
        let wp = pos + rot * off;
        Some(([wp.x, wp.y, wp.z], [rot.x, rot.y, rot.z, rot.w]))
    }
}

struct ClipTrackState {
    play_id: u32,
    clip_path: String,
    clip: Option<Arc<DanimClip>>,
    binding: Option<Arc<CompiledBinding>>,
    time: f32,
    looping: bool,
    play_rate: f32,
    hold_end: bool,
    finished_emitted: bool,
    first_step: bool,
    notify_runner: AnimNotifyRunner,
}

struct OutgoingTrackState {
    clip: Arc<DanimClip>,
    binding: Arc<CompiledBinding>,
    time: f32,
    looping: bool,
    play_rate: f32,
    blend_elapsed: f32,
    blend_duration: f32,
}

/// Generic skeletal clip player with true dual-track Hermite crossfade and Notify dispatch.
pub struct EntityAnimPlayer {
    pub entity_id: String,
    pub root_entity: Entity,
    captured_skeleton: Option<(Arc<DojoSkeleton>, Vec<Option<Entity>>)>,
    skinned_meshes: Vec<Entity>,
    armature_to_entity: GlamMat4,
    compiled_bindings: HashMap<String, Arc<CompiledBinding>>,
    active: Option<ClipTrackState>,
    outgoing: Option<OutgoingTrackState>,
    stopping: bool,
    stop_elapsed: f32,
    stop_duration: f32,
    current_pose: Pose,
    outgoing_pose: Pose,
    blended_pose: Pose,
    notify_scratch: Vec<FiredNotifyEvent>,
    unselectable: bool,
    overlay_unselectable_synced: bool,
    has_evaluated_pose: bool,
    pose_stale: bool,
    eval_accum: f32,
    last_significance: SkeletalSignificance,
    pub needs_pose_sync: bool,
}

fn sample_entity_unselectable_window(
    states: &[dojo_anim::danim::DanimNotifyState],
    clip_time: f32,
    weight: f32,
) -> bool {
    for state in states {
        if state.kind == "Unselectable"
            && state.duration > 0.0
            && clip_time >= state.start_time
            && clip_time < state.start_time + state.duration
            && weight >= state.min_weight
        {
            return true;
        }
    }
    false
}

impl EntityAnimPlayer {
    pub fn new(entity_id: String, root_entity: Entity) -> Self {
        Self {
            entity_id,
            root_entity,
            captured_skeleton: None,
            skinned_meshes: Vec::new(),
            armature_to_entity: GlamMat4::IDENTITY,
            compiled_bindings: HashMap::new(),
            active: None,
            outgoing: None,
            stopping: false,
            stop_elapsed: 0.0,
            stop_duration: 0.0,
            current_pose: Pose::new(0),
            outgoing_pose: Pose::new(0),
            blended_pose: Pose::new(0),
            notify_scratch: Vec::with_capacity(8),
            unselectable: false,
            overlay_unselectable_synced: false,
            has_evaluated_pose: false,
            pose_stale: false,
            eval_accum: 0.0,
            last_significance: SkeletalSignificance::VisibleNear,
            needs_pose_sync: false,
        }
    }

    pub fn play(
        &mut self,
        play_id: u32,
        clip_path: String,
        looping: bool,
        play_rate: f32,
        blend_in: f32,
        start_time: f32,
        hold_end: bool,
    ) {
        let norm = normalize_motion_rel(&clip_path);
        if norm.is_empty() {
            return;
        }
        self.stopping = false;
        self.stop_elapsed = 0.0;
        self.stop_duration = 0.0;

        // Move currently bound active track into outgoing so both clips advance smoothly during blend_in.
        let fade_dur = blend_in.max(0.0);
        if fade_dur > 1e-4 {
            if let Some(prev) = self.active.take() {
                if let (Some(clip), Some(binding)) = (prev.clip, prev.binding) {
                    self.outgoing = Some(OutgoingTrackState {
                        clip,
                        binding,
                        time: prev.time,
                        looping: prev.looping,
                        play_rate: prev.play_rate,
                        blend_elapsed: 0.0,
                        blend_duration: fade_dur,
                    });
                }
            }
        } else {
            self.outgoing = None;
        }

        self.active = Some(ClipTrackState {
            play_id,
            clip_path: norm,
            clip: None,
            binding: None,
            time: start_time.max(0.0),
            looping,
            play_rate: play_rate.max(0.0),
            hold_end,
            finished_emitted: false,
            first_step: true,
            notify_runner: AnimNotifyRunner::default(),
        });
        self.needs_pose_sync = true;
    }

    pub fn stop(&mut self, blend_out: f32) {
        if self.active.is_none() {
            self.unselectable = false;
            return;
        }
        self.needs_pose_sync = true;
        let dur = blend_out.max(0.0);
        if dur <= 1e-4 {
            self.active = None;
            self.outgoing = None;
            self.stopping = false;
            self.unselectable = false;
        } else {
            self.stopping = true;
            self.stop_elapsed = 0.0;
            self.stop_duration = dur;
        }
    }

    pub fn set_play_rate(&mut self, play_rate: f32) {
        if let Some(ref mut act) = self.active {
            act.play_rate = play_rate.max(0.0);
        }
    }

    pub fn is_unselectable(&self) -> bool {
        self.unselectable
    }

    /// Returns `Some(active)` only when this entity's `Unselectable` window state changes,
    /// avoiding redundant ECS component mutations on steady frames.
    pub fn take_unselectable_overlay_change(&mut self) -> Option<bool> {
        if self.unselectable != self.overlay_unselectable_synced {
            self.overlay_unselectable_synced = self.unselectable;
            Some(self.unselectable)
        } else {
            None
        }
    }

    /// Computes this actor's current `SkeletalSignificance` in O(skinned_prim_count) using
    /// cached descendant `SkinnedMesh` handles and their Bevy `ViewVisibility`.
    pub fn evaluate_significance(
        &self,
        entity_world_pos: GlamVec3,
        camera_world_pos: Option<GlamVec3>,
        skinned_visibility: &Query<&ViewVisibility, With<SkinnedMesh>>,
    ) -> SkeletalSignificance {
        if self.skinned_meshes.is_empty() {
            return SkeletalSignificance::VisibleNear;
        }
        let any_visible = self
            .skinned_meshes
            .iter()
            .any(|&e| skinned_visibility.get(e).is_ok_and(|v| v.get()));
        let dist_sq = camera_world_pos.map_or(0.0, |cam| entity_world_pos.distance_squared(cam));
        classify_skeletal_significance(any_visible, dist_sq)
    }

    pub fn last_significance(&self) -> SkeletalSignificance {
        self.last_significance
    }

    pub fn is_pose_stale(&self) -> bool {
        self.pose_stale
    }

    fn resolve_binding(
        compiled_bindings: &mut HashMap<String, Arc<CompiledBinding>>,
        clip_path: &str,
        clip: &DanimClip,
        skel: &DojoSkeleton,
    ) -> Arc<CompiledBinding> {
        compiled_bindings
            .entry(clip_path.to_string())
            .or_insert_with(|| Arc::new(skel.compile_binding(clip)))
            .clone()
    }

    /// Steps animation evaluation, crossfade, notifies, Bevy bone transforms, and `PieBonePoseCache`.
    ///
    /// Respects `significance` so off-screen or distant actors still advance clip clocks and fire
    /// gameplay notifies/windows deterministically while skipping expensive pose sampling and bone
    /// transform writes until visible again (or when a throttled tick fires).
    #[allow(clippy::too_many_arguments)]
    pub fn step(
        &mut self,
        dt: f32,
        world_pos: GlamVec3,
        world_rot: GlamQuat,
        world_scale: GlamVec3,
        significance: SkeletalSignificance,
        asset_bank: &MotionAssetBank,
        children_q: &Query<&Children>,
        names_q: &Query<&Name>,
        parents_q: &Query<&ChildOf>,
        skinned_visibility: &Query<&ViewVisibility, With<SkinnedMesh>>,
        bone_transforms: &mut Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
        entity_transforms: &Query<&mut Transform, With<dojo_render::DojoEntityMarker>>,
        events_out: &mut Vec<PieEntityAnimEvent>,
        bone_cache: Option<&mut PieBonePoseCache>,
    ) -> bool {
        if self.captured_skeleton.is_none() {
            let captured = capture_gltf_skeleton_from_entity(
                self.root_entity,
                children_q,
                names_q,
                bone_transforms,
            );
            if let Some((skel, ents)) = captured {
                let bone_count = skel.bone_count();
                if let Some(Some(root_bone_ent)) = ents.first().copied() {
                    self.armature_to_entity = compute_armature_to_entity_matrix(
                        root_bone_ent,
                        self.root_entity,
                        parents_q,
                        bone_transforms,
                        entity_transforms,
                    );
                }
                collect_descendant_skinned_meshes(
                    self.root_entity,
                    children_q,
                    skinned_visibility,
                    &mut self.skinned_meshes,
                );
                self.current_pose = Pose::new(bone_count);
                self.current_pose.reset_to_bind_pose(&skel);
                self.current_pose.compute_component_space(&skel);
                self.outgoing_pose = Pose::new(bone_count);
                self.outgoing_pose.reset_to_bind_pose(&skel);
                self.blended_pose = Pose::new(bone_count);
                self.blended_pose.reset_to_bind_pose(&skel);
                self.captured_skeleton = Some((skel, ents));
            }
        } else if self.skinned_meshes.is_empty() {
            collect_descendant_skinned_meshes(
                self.root_entity,
                children_q,
                skinned_visibility,
                &mut self.skinned_meshes,
            );
        }

        let Some((ref skel, ref bone_entities)) = self.captured_skeleton else {
            return false;
        };

        let Some(ref mut act) = self.active else {
            self.unselectable = false;
            return false;
        };

        if act.clip.is_none() {
            let Some(clip) = asset_bank.clips.get(&act.clip_path) else {
                return false;
            };
            let binding =
                Self::resolve_binding(&mut self.compiled_bindings, &act.clip_path, clip, skel);
            let dur = clip.duration().max(0.0);
            if dur > 1e-4 {
                act.time = if act.looping {
                    act.time.rem_euclid(dur)
                } else {
                    act.time.clamp(0.0, dur)
                };
            } else {
                act.time = 0.0;
            }
            act.clip = Some(Arc::clone(clip));
            act.binding = Some(binding);
        }

        let Some(clip) = act.clip.as_ref() else {
            return false;
        };
        let Some(binding) = act.binding.as_ref() else {
            return false;
        };

        let dur = clip.duration().max(0.0);
        let mut fired_any_notify = false;
        let (curr_time, reached_end) = if dt > 0.0 {
            let (prev_time, next_t, reached_end) =
                advance_clip_time(act.time, dt, act.play_rate, dur, act.looping);
            let notify_prev = if act.first_step && prev_time <= 1e-5 {
                -1e-4
            } else {
                prev_time
            };
            act.first_step = false;
            act.time = next_t;

            self.notify_scratch.clear();
            act.notify_runner
                .collect_fired(clip, notify_prev, next_t, &mut self.notify_scratch);
            fired_any_notify = !self.notify_scratch.is_empty();
            for ev in self.notify_scratch.drain(..) {
                events_out.push(PieEntityAnimEvent {
                    entity_id: self.entity_id.clone(),
                    play_id: act.play_id,
                    kind: "notify".to_string(),
                    notify_type: Some(ev.kind),
                    label: ev.label,
                    payload: if ev.payload.is_null() {
                        None
                    } else {
                        Some(ev.payload)
                    },
                    time: next_t,
                });
            }

            if reached_end && !act.finished_emitted {
                act.finished_emitted = true;
                events_out.push(PieEntityAnimEvent {
                    entity_id: self.entity_id.clone(),
                    play_id: act.play_id,
                    kind: "finished".to_string(),
                    notify_type: None,
                    label: None,
                    payload: None,
                    time: next_t,
                });
            }
            (next_t, reached_end)
        } else {
            (act.time, false)
        };

        // Advance crossfade & stop clocks unconditionally so gameplay windows and resume poses stay exact.
        let mut outgoing_alpha: Option<f32> = None;
        let mut active_weight = 1.0_f32;
        if let Some(ref mut out) = self.outgoing {
            out.blend_elapsed += dt;
            if out.blend_elapsed >= out.blend_duration {
                self.outgoing = None;
            } else {
                let out_dur = out.clip.duration().max(0.0);
                let (_, next_out_t, _) = advance_clip_time(
                    out.time,
                    dt,
                    out.play_rate,
                    out_dur,
                    out.looping,
                );
                out.time = next_out_t;
                let alpha = hermite_cubic(out.blend_elapsed / out.blend_duration.max(1e-4));
                active_weight = alpha;
                outgoing_alpha = Some(alpha);
            }
        }

        let unselectable_sample =
            sample_entity_unselectable_window(&clip.doc.notify_states, curr_time, active_weight);

        let mut clip_finished = false;
        let mut stop_alpha: Option<f32> = None;
        if self.stopping {
            self.stop_elapsed += dt;
            let t = (self.stop_elapsed / self.stop_duration.max(1e-4)).clamp(0.0, 1.0);
            let alpha = 1.0 - hermite_cubic(t);
            let stop_weight = active_weight * alpha;
            stop_alpha = Some(alpha);
            if t >= 1.0 - 1e-4 {
                self.outgoing = None;
                self.stopping = false;
                clip_finished = true;
            } else {
                self.unselectable = sample_entity_unselectable_window(
                    &clip.doc.notify_states,
                    curr_time,
                    stop_weight,
                );
            }
        } else if reached_end && !act.looping && !act.hold_end {
            clip_finished = true;
        }

        if clip_finished {
            self.unselectable = false;
        } else if !self.stopping {
            self.unselectable = unselectable_sample;
        }

        let forced_eval =
            !self.has_evaluated_pose || self.needs_pose_sync || fired_any_notify || clip_finished;
        let should_evaluate_pose = if forced_eval {
            self.eval_accum = 0.0;
            true
        } else {
            match significance {
                SkeletalSignificance::VisibleNear => {
                    self.eval_accum = 0.0;
                    true
                }
                SkeletalSignificance::VisibleFar => {
                    self.eval_accum += dt;
                    if self.last_significance == SkeletalSignificance::Offscreen
                        || self.eval_accum >= SKELETAL_FAR_EVAL_INTERVAL_SECS
                    {
                        self.eval_accum = 0.0;
                        true
                    } else {
                        false
                    }
                }
                SkeletalSignificance::Offscreen => {
                    self.eval_accum = 0.0;
                    false
                }
            }
        };
        self.last_significance = significance;
        self.needs_pose_sync = false;

        if !should_evaluate_pose {
            self.pose_stale = true;
            if let Some(cache) = bone_cache {
                cache.update_world_transform(&self.entity_id, world_pos, world_rot, world_scale);
            }
            return false;
        }

        self.current_pose
            .sample_clip(clip, binding, skel, curr_time, false);
        if clip_finished {
            self.active = None;
        }

        let mut use_blended = false;
        if let (Some(alpha), Some(out)) = (outgoing_alpha, self.outgoing.as_ref()) {
            self.outgoing_pose
                .sample_clip(&out.clip, &out.binding, skel, out.time, false);
            self.blended_pose
                .blend_into(&self.outgoing_pose, &self.current_pose, alpha);
            use_blended = true;
        }

        if let Some(alpha) = stop_alpha {
            self.outgoing_pose.reset_to_bind_pose(skel);
            if use_blended {
                self.current_pose.copy_from(&self.blended_pose);
            }
            self.blended_pose
                .blend_into(&self.outgoing_pose, &self.current_pose, alpha);
            use_blended = true;
        }

        let final_pose = if use_blended {
            &mut self.blended_pose
        } else {
            &mut self.current_pose
        };
        final_pose.compute_component_space(skel);
        self.has_evaluated_pose = true;
        self.pose_stale = false;

        if let Some(cache) = bone_cache {
            cache.upsert_pose(
                &self.entity_id,
                skel,
                self.armature_to_entity,
                world_pos,
                world_rot,
                world_scale,
                final_pose,
            );
        }

        let mut wrote_any = false;
        for (bi, ent_opt) in bone_entities.iter().enumerate() {
            let Some(ent) = *ent_opt else {
                continue;
            };
            if let Ok(mut tr) = bone_transforms.get_mut(ent) {
                let p = final_pose.local_pos[bi];
                let q = final_pose.local_rot[bi].normalize();
                let s = final_pose.local_scale[bi];
                let next_pos = Vec3::new(p.x, p.y, p.z);
                let next_rot = Quat::from_xyzw(q.x, q.y, q.z, q.w);
                let next_scale = Vec3::new(s.x, s.y, s.z);
                if tr.translation.distance_squared(next_pos) > 1e-10
                    || tr.rotation.dot(next_rot).abs() < 1.0 - 1e-6
                    || tr.scale.distance_squared(next_scale) > 1e-10
                {
                    tr.translation = next_pos;
                    tr.rotation = next_rot;
                    tr.scale = next_scale;
                }
                wrote_any = true;
            }
        }
        wrote_any
    }

    pub fn bone_world_pose(
        &self,
        bone_name: &str,
        world_pos: GlamVec3,
        world_rot: GlamQuat,
        world_scale: GlamVec3,
    ) -> Option<(GlamVec3, GlamQuat)> {
        let (skel, _) = self.captured_skeleton.as_ref()?;
        let bi = skel.find_bone_index(bone_name)?;
        let pose = if self.outgoing.is_some() || self.stopping {
            &self.blended_pose
        } else {
            &self.current_pose
        };
        let comp = pose.component_matrices.get(bi)?;
        let ent_world = GlamMat4::from_scale_rotation_translation(world_scale, world_rot, world_pos);
        let world_mat = ent_world * self.armature_to_entity * *comp;
        let (_, rot, pos) = world_mat.to_scale_rotation_translation();
        Some((pos, rot.normalize()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dojo_anim::danim::{
        DanimChannelDef, DanimDocument, DanimNotify, DanimRootMotionDef, DanimTrackDef,
    };
    use dojo_anim::skeleton::DojoBone;

    fn make_test_skeleton() -> Arc<DojoSkeleton> {
        Arc::new(DojoSkeleton::new(vec![
            DojoBone {
                index: 0,
                name: "root".into(),
                parent_index: None,
                bind_pos: GlamVec3::ZERO,
                bind_rot: GlamQuat::IDENTITY,
                bind_scale: GlamVec3::ONE,
            },
            DojoBone {
                index: 1,
                name: "hand_r".into(),
                parent_index: Some(0),
                bind_pos: GlamVec3::new(0.4, 1.0, 0.2),
                bind_rot: GlamQuat::IDENTITY,
                bind_scale: GlamVec3::ONE,
            },
        ]))
    }

    fn make_constant_clip(
        name: &str,
        dur: f32,
        looping: bool,
        hand_pos: [f32; 3],
        notifies: Vec<DanimNotify>,
    ) -> Arc<DanimClip> {
        let doc = DanimDocument {
            version: 1,
            name: name.into(),
            duration: dur,
            sample_rate: 30.0,
            frame_count: 31,
            loop_flag: looping,
            bone_names: vec!["root".into(), "hand_r".into()],
            root_bone: "root".into(),
            root_motion: DanimRootMotionDef::default(),
            tracks: vec![
                DanimTrackDef {
                    bone_index: 0,
                    pos: DanimChannelDef::Constant {
                        value: vec![0.0, 0.0, 0.0],
                    },
                    rot: DanimChannelDef::Constant {
                        value: vec![0.0, 0.0, 0.0, 1.0],
                    },
                    scale: DanimChannelDef::Omit,
                },
                DanimTrackDef {
                    bone_index: 1,
                    pos: DanimChannelDef::Constant {
                        value: hand_pos.to_vec(),
                    },
                    rot: DanimChannelDef::Constant {
                        value: vec![0.0, 0.0, 0.0, 1.0],
                    },
                    scale: DanimChannelDef::Omit,
                },
            ],
            curves: vec![],
            notifies,
            notify_states: vec![],
            sync_markers: vec![],
        };
        Arc::new(DanimClip {
            doc,
            binary_f32: vec![],
            looping,
            root_track_index: Some(0),
        })
    }

    #[test]
    fn hermite_crossfade_and_notify_and_hold_end_work_smoothly() {
        let skel = make_test_skeleton();
        let clip_a = make_constant_clip("A", 1.0, true, [0.0, 1.0, 0.0], vec![]);
        let clip_b = make_constant_clip(
            "B",
            0.5,
            false,
            [1.0, 1.0, 0.0],
            vec![DanimNotify {
                id: "n1".into(),
                track_id: String::new(),
                time: 0.25,
                kind: "AttackStrike".into(),
                label: Some("Hit".into()),
                min_weight: 0.0,
                payload: serde_json::json!({"dmg": 20}),
            }],
        );

        let mut cache = PieBonePoseCache::default();
        let bind_a = Arc::new(skel.compile_binding(&clip_a));
        let bind_b = Arc::new(skel.compile_binding(&clip_b));

        let mut pose_a = Pose::new(2);
        let mut pose_b = Pose::new(2);
        let mut blended = Pose::new(2);
        pose_a.sample_clip(&clip_a, &bind_a, &skel, 0.1, false);
        pose_b.sample_clip(&clip_b, &bind_b, &skel, 0.1, false);
        blended.blend_into(&pose_a, &pose_b, hermite_cubic(0.5));
        blended.compute_component_space(&skel);
        assert!((blended.local_pos[1].x - 0.5).abs() < 1e-5);

        cache.upsert_pose(
            "bot_1",
            &skel,
            GlamMat4::IDENTITY,
            GlamVec3::new(10.0, 0.0, 0.0),
            GlamQuat::IDENTITY,
            GlamVec3::ONE,
            &blended,
        );
        let world_hand = cache.query_bone_world_pos("bot_1", "hand_r", [0.0, 0.0, 0.5]).unwrap();
        assert!((world_hand[0] - 10.5).abs() < 1e-4);
        assert!((world_hand[2] - 0.5).abs() < 1e-4);

        let mut runner = AnimNotifyRunner::default();
        let mut fired = Vec::new();
        runner.collect_fired(&clip_b, 0.20, 0.30, &mut fired);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].kind, "AttackStrike");
    }

    #[test]
    fn entity_anim_unselectable_window_samples_and_tracks_edge_changes() {
        let states = vec![dojo_anim::danim::DanimNotifyState {
            id: "ns_uns".into(),
            track_id: "trk_action".into(),
            start_time: 0.125,
            duration: 0.25,
            kind: "Unselectable".into(),
            label: Some("Unselectable".into()),
            min_weight: 0.25,
            payload: serde_json::Value::Null,
        }];
        assert!(!sample_entity_unselectable_window(&states, 0.05, 1.0));
        assert!(!sample_entity_unselectable_window(&states, 0.20, 0.10));
        assert!(sample_entity_unselectable_window(&states, 0.125, 0.50));
        assert!(sample_entity_unselectable_window(&states, 0.37, 1.0));
        assert!(!sample_entity_unselectable_window(&states, 0.375, 1.0));

        let mut player = EntityAnimPlayer::new("npc_1".into(), Entity::from_bits(7));
        assert_eq!(player.take_unselectable_overlay_change(), None);
        player.unselectable = true;
        assert_eq!(player.take_unselectable_overlay_change(), Some(true));
        assert_eq!(player.take_unselectable_overlay_change(), None);
        player.stop(0.0);
        assert!(!player.is_unselectable());
        assert_eq!(player.take_unselectable_overlay_change(), Some(false));
        assert_eq!(player.take_unselectable_overlay_change(), None);
    }

    #[test]
    fn skeletal_significance_skips_offscreen_pose_writes_but_fires_notifies_and_resumes_cleanly() {
        assert_eq!(
            classify_skeletal_significance(true, 10.0 * 10.0),
            SkeletalSignificance::VisibleNear
        );
        assert_eq!(
            classify_skeletal_significance(true, 45.0 * 45.0),
            SkeletalSignificance::VisibleFar
        );
        assert_eq!(
            classify_skeletal_significance(true, 80.0 * 80.0),
            SkeletalSignificance::Offscreen
        );
        assert_eq!(
            classify_skeletal_significance(false, 2.0 * 2.0),
            SkeletalSignificance::Offscreen
        );

        let mut world = World::new();
        let root_ent = world
            .spawn((
                dojo_render::DojoEntityMarker {
                    domain_id: "pie:test".into(),
                    entity_id: "bot_1".into(),
                },
                Transform::default(),
            ))
            .id();
        let bone_root = world.spawn((Name::new("root"), Transform::default())).id();
        let bone_hand = world
            .spawn((Name::new("hand_r"), Transform::from_xyz(0.0, 0.0, 0.0)))
            .id();
        world.entity_mut(root_ent).add_child(bone_root);
        world.entity_mut(bone_root).add_child(bone_hand);

        let clip = make_constant_clip(
            "attack",
            1.0,
            false,
            [2.0, 1.5, 0.0],
            vec![DanimNotify {
                id: "hit".into(),
                track_id: String::new(),
                time: 0.25,
                kind: "AttackStrike".into(),
                label: Some("Hit".into()),
                min_weight: 0.0,
                payload: serde_json::Value::Null,
            }],
        );
        let mut bank = MotionAssetBank::default();
        bank.clips.insert("bot/attack.danim".into(), clip);

        let mut player = EntityAnimPlayer::new("bot_1".into(), root_ent);
        player.captured_skeleton = Some((
            make_test_skeleton(),
            vec![Some(bone_root), Some(bone_hand)],
        ));
        player.current_pose = Pose::new(2);
        player.outgoing_pose = Pose::new(2);
        player.blended_pose = Pose::new(2);
        player.play(1, "bot/attack.danim".into(), false, 1.0, 0.0, 0.0, true);

        let mut system_state: bevy::ecs::system::SystemState<(
            Query<&Children>,
            Query<&Name>,
            Query<&ChildOf>,
            Query<&ViewVisibility, With<SkinnedMesh>>,
            Query<&mut Transform, Without<dojo_render::DojoEntityMarker>>,
            Query<&mut Transform, With<dojo_render::DojoEntityMarker>>,
        )> = bevy::ecs::system::SystemState::new(&mut world);

        let mut events = Vec::new();
        let mut cache = PieBonePoseCache::default();

        // First step forces initial pose sync even if offscreen.
        {
            let (children_q, names_q, parents_q, skin_vis, mut bone_tr, ent_tr) =
                system_state.get_mut(&mut world).unwrap();
            let wrote = player.step(
                0.05,
                GlamVec3::ZERO,
                GlamQuat::IDENTITY,
                GlamVec3::ONE,
                SkeletalSignificance::Offscreen,
                &bank,
                &children_q,
                &names_q,
                &parents_q,
                &skin_vis,
                &mut bone_tr,
                &ent_tr,
                &mut events,
                Some(&mut cache),
            );
            assert!(wrote);
            assert!(!player.is_pose_stale());
        }

        // Subsequent offscreen step with no notify skips pose eval & bone writes.
        {
            let (children_q, names_q, parents_q, skin_vis, mut bone_tr, ent_tr) =
                system_state.get_mut(&mut world).unwrap();
            let wrote = player.step(
                0.10,
                GlamVec3::new(5.0, 0.0, 0.0),
                GlamQuat::IDENTITY,
                GlamVec3::ONE,
                SkeletalSignificance::Offscreen,
                &bank,
                &children_q,
                &names_q,
                &parents_q,
                &skin_vis,
                &mut bone_tr,
                &ent_tr,
                &mut events,
                Some(&mut cache),
            );
            assert!(!wrote);
            assert!(player.is_pose_stale());
            assert!(events.is_empty());
        }

        // Offscreen step crossing notify at t=0.25 still fires the gameplay notify!
        {
            let (children_q, names_q, parents_q, skin_vis, mut bone_tr, ent_tr) =
                system_state.get_mut(&mut world).unwrap();
            let wrote = player.step(
                0.15,
                GlamVec3::new(5.0, 0.0, 0.0),
                GlamQuat::IDENTITY,
                GlamVec3::ONE,
                SkeletalSignificance::Offscreen,
                &bank,
                &children_q,
                &names_q,
                &parents_q,
                &skin_vis,
                &mut bone_tr,
                &ent_tr,
                &mut events,
                Some(&mut cache),
            );
            assert!(wrote, "notify tick refreshes pose for accurate bone queries");
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].notify_type.as_deref(), Some("AttackStrike"));
        }

        // Offscreen again -> stale, then returning to VisibleNear evaluates immediately.
        {
            let (children_q, names_q, parents_q, skin_vis, mut bone_tr, ent_tr) =
                system_state.get_mut(&mut world).unwrap();
            assert!(!player.step(
                0.05,
                GlamVec3::ZERO,
                GlamQuat::IDENTITY,
                GlamVec3::ONE,
                SkeletalSignificance::Offscreen,
                &bank,
                &children_q,
                &names_q,
                &parents_q,
                &skin_vis,
                &mut bone_tr,
                &ent_tr,
                &mut events,
                Some(&mut cache),
            ));
            assert!(player.is_pose_stale());

            assert!(player.step(
                0.016,
                GlamVec3::ZERO,
                GlamQuat::IDENTITY,
                GlamVec3::ONE,
                SkeletalSignificance::VisibleNear,
                &bank,
                &children_q,
                &names_q,
                &parents_q,
                &skin_vis,
                &mut bone_tr,
                &ent_tr,
                &mut events,
                Some(&mut cache),
            ));
            assert!(!player.is_pose_stale());
        }
    }
}
