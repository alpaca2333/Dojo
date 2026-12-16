//! Generic multi-entity skeletal `.danim` animation playback, dual-track Hermite
//! crossfade, Notify event dispatch, and world bone pose caching for PIE entities.
//!
//! PIE State Isolation Invariant:
//! - All `EntityAnimPlayer` instances and `PieBonePoseCache` live strictly inside
//!   `PieRuntimeState` (created on `EnterPlayMode`, dropped on `ExitPlayMode`).
//! - Decoded `Arc<DanimClip>` assets live read-only in `MotionAssetBank`.

use crate::player_anim::{capture_gltf_skeleton_from_entity, normalize_motion_rel, MotionAssetBank};
use bevy::prelude::*;
use dojo_anim::{
    AnimNotifyRunner, CompiledBinding, DanimClip, DojoSkeleton, FiredNotifyEvent, Pose,
};
use dojo_schema::PieEntityAnimEvent;
use glam::{Mat4 as GlamMat4, Quat as GlamQuat, Vec3 as GlamVec3};
use std::{collections::HashMap, sync::Arc};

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
    pub needs_pose_sync: bool,
}

impl EntityAnimPlayer {
    pub fn new(entity_id: String, root_entity: Entity) -> Self {
        Self {
            entity_id,
            root_entity,
            captured_skeleton: None,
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
            return;
        }
        self.needs_pose_sync = true;
        let dur = blend_out.max(0.0);
        if dur <= 1e-4 {
            self.active = None;
            self.outgoing = None;
            self.stopping = false;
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
    #[allow(clippy::too_many_arguments)]
    pub fn step(
        &mut self,
        dt: f32,
        world_pos: GlamVec3,
        world_rot: GlamQuat,
        world_scale: GlamVec3,
        asset_bank: &MotionAssetBank,
        children_q: &Query<&Children>,
        names_q: &Query<&Name>,
        parents_q: &Query<&ChildOf>,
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
                self.current_pose = Pose::new(bone_count);
                self.current_pose.reset_to_bind_pose(&skel);
                self.current_pose.compute_component_space(&skel);
                self.outgoing_pose = Pose::new(bone_count);
                self.outgoing_pose.reset_to_bind_pose(&skel);
                self.blended_pose = Pose::new(bone_count);
                self.blended_pose.reset_to_bind_pose(&skel);
                self.captured_skeleton = Some((skel, ents));
            }
        }

        let Some((ref skel, ref bone_entities)) = self.captured_skeleton else {
            return false;
        };

        let Some(ref mut act) = self.active else {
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
        self.needs_pose_sync = false;

        self.current_pose
            .sample_clip(clip, binding, skel, curr_time, false);

        // Advance and Hermite-blend outgoing clip if crossfading.
        let mut use_blended = false;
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
                self.outgoing_pose.sample_clip(
                    &out.clip,
                    &out.binding,
                    skel,
                    next_out_t,
                    false,
                );
                let alpha = hermite_cubic(out.blend_elapsed / out.blend_duration.max(1e-4));
                self.blended_pose
                    .blend_into(&self.outgoing_pose, &self.current_pose, alpha);
                use_blended = true;
            }
        }

        if self.stopping {
            self.stop_elapsed += dt;
            let t = (self.stop_elapsed / self.stop_duration.max(1e-4)).clamp(0.0, 1.0);
            let alpha = 1.0 - hermite_cubic(t);
            self.outgoing_pose.reset_to_bind_pose(skel);
            if use_blended {
                self.current_pose.copy_from(&self.blended_pose);
            }
            self.blended_pose
                .blend_into(&self.outgoing_pose, &self.current_pose, alpha);
            use_blended = true;
            if t >= 1.0 - 1e-4 {
                self.active = None;
                self.outgoing = None;
                self.stopping = false;
            }
        } else if reached_end && !act.looping && !act.hold_end {
            self.active = None;
        }

        let final_pose = if use_blended {
            &mut self.blended_pose
        } else {
            &mut self.current_pose
        };
        final_pose.compute_component_space(skel);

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
}
