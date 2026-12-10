use crate::{
    danim::DanimClip,
    skeleton::{CompiledBinding, DojoSkeleton},
};
use glam::{EulerRot, Mat4, Quat, Vec3};

#[derive(Debug, Clone, Copy, Default)]
pub struct AnimRootMotionDelta {
    pub delta_pos: Vec3,
    pub delta_rot: Quat,
}

impl AnimRootMotionDelta {
    pub fn reset(&mut self) {
        self.delta_pos = Vec3::ZERO;
        self.delta_rot = Quat::IDENTITY;
    }

    pub fn blend(a: Self, b: Self, alpha: f32) -> Self {
        let mut qb = b.delta_rot;
        if a.delta_rot.dot(qb) < 0.0 {
            qb = -qb;
        }
        Self {
            delta_pos: a.delta_pos.lerp(b.delta_pos, alpha),
            delta_rot: a.delta_rot.slerp(qb, alpha).normalize(),
        }
    }
}

/// Computes local-space transform delta `T(t0)^-1 * T(t1)`.
#[inline]
fn compute_segment_delta(pos0: Vec3, rot0: Quat, pos1: Vec3, rot1: Quat) -> (Vec3, Quat) {
    let inv_rot0 = rot0.inverse();
    let delta_pos = inv_rot0 * (pos1 - pos0);
    let delta_rot = (inv_rot0 * rot1).normalize();
    (delta_pos, delta_rot)
}

/// Samples a clip's root bone transform at arbitrary time `t`, handling:
/// - Looping animations: accumulates full cycle root translation & rotation when `t < 0` or `t > duration`.
/// - Non-looping animations: linearly extrapolates using boundary root velocity.
pub fn sample_clip_root_transform_extended(clip: &DanimClip, t: f32) -> (Vec3, Quat) {
    sample_clip_root_transform_extended_with_loop(clip, t, clip.looping)
}

/// Same as [`sample_clip_root_transform_extended`] with explicit `is_looping` override
/// (honoring database entry `loopingOverride`).
pub fn sample_clip_root_transform_extended_with_loop(
    clip: &DanimClip,
    t: f32,
    is_looping: bool,
) -> (Vec3, Quat) {
    let dur = clip.duration();
    if !clip.has_root_motion() || dur <= 1e-4 {
        return clip.sample_root_transform(t.clamp(0.0, dur));
    }

    if t >= 0.0 && t <= dur {
        return clip.sample_root_transform(t);
    }

    if is_looping {
        let cycles = (t / dur).floor() as i32;
        let local_t = (t - (cycles as f32) * dur).clamp(0.0, dur);

        let (root_pos_start, root_rot_start) = clip.sample_root_transform(0.0);
        let (root_pos_end, root_rot_end) = clip.sample_root_transform(dur);
        let (local_pos, local_rot) = clip.sample_root_transform(local_t);

        let inv_rot_start = root_rot_start.inverse();
        let cycle_delta_pos = inv_rot_start * (root_pos_end - root_pos_start);
        let cycle_delta_rot = (inv_rot_start * root_rot_end).normalize();

        let mut acc_pos = Vec3::ZERO;
        let mut acc_rot = Quat::IDENTITY;
        let step_count = cycles.unsigned_abs();

        if cycles > 0 {
            for _ in 0..step_count {
                acc_pos += acc_rot * cycle_delta_pos;
                acc_rot = (acc_rot * cycle_delta_rot).normalize();
            }
        } else if cycles < 0 {
            let inv_cycle_rot = cycle_delta_rot.inverse();
            let neg_cycle_pos = inv_cycle_rot * (-cycle_delta_pos);
            for _ in 0..step_count {
                acc_pos += acc_rot * neg_cycle_pos;
                acc_rot = (acc_rot * inv_cycle_rot).normalize();
            }
        }

        // Combine: T(cycles) * (T_start^-1 * T_local) -> in start space + root_pos_start
        let rel_local = inv_rot_start * (local_pos - root_pos_start);
        let out_pos = root_pos_start + root_rot_start * (acc_pos + acc_rot * rel_local);
        let out_rot = (root_rot_start * acc_rot * inv_rot_start * local_rot).normalize();
        return (out_pos, out_rot);
    }

    // Non-looping boundary extrapolation
    let eps = 0.05_f32.min(dur * 0.25);
    if t < 0.0 {
        let (p0, r0) = clip.sample_root_transform(0.0);
        let (p1, _) = clip.sample_root_transform(eps);
        let ratio = t / eps.max(1e-4); // negative
        (p0 + (p1 - p0) * ratio, r0)
    } else {
        let (p0, _) = clip.sample_root_transform((dur - eps).max(0.0));
        let (p1, r1) = clip.sample_root_transform(dur);
        let ratio = (t - dur) / eps.max(1e-4); // positive
        (p1 + (p1 - p0) * ratio, r1)
    }
}

/// Flat contiguous Pose buffer (UE FCompactPose + ComponentSpace equivalent), zero per-frame allocations.
#[derive(Debug, Clone)]
pub struct Pose {
    pub local_pos: Vec<Vec3>,
    pub local_rot: Vec<Quat>,
    pub local_scale: Vec<Vec3>,
    pub component_matrices: Vec<Mat4>,
    pub root_motion_delta: AnimRootMotionDelta,
}

impl Pose {
    pub fn new(bone_count: usize) -> Self {
        Self {
            local_pos: vec![Vec3::ZERO; bone_count],
            local_rot: vec![Quat::IDENTITY; bone_count],
            local_scale: vec![Vec3::ONE; bone_count],
            component_matrices: vec![Mat4::IDENTITY; bone_count],
            root_motion_delta: AnimRootMotionDelta::default(),
        }
    }

    pub fn bone_count(&self) -> usize {
        self.local_pos.len()
    }

    pub fn reset_to_bind_pose(&mut self, skeleton: &DojoSkeleton) {
        for (i, b) in skeleton.bones.iter().enumerate() {
            self.local_pos[i] = b.bind_pos;
            self.local_rot[i] = b.bind_rot;
            self.local_scale[i] = b.bind_scale;
        }
        self.root_motion_delta.reset();
    }

    pub fn copy_from(&mut self, other: &Pose) {
        self.local_pos.copy_from_slice(&other.local_pos);
        self.local_rot.copy_from_slice(&other.local_rot);
        self.local_scale.copy_from_slice(&other.local_scale);
        self.component_matrices.copy_from_slice(&other.component_matrices);
        self.root_motion_delta = other.root_motion_delta;
    }

    /// Evaluates a `.danim` clip at `time` into this pose using its pre-compiled binding (zero hash lookups).
    pub fn sample_clip(
        &mut self,
        clip: &DanimClip,
        binding: &CompiledBinding,
        skeleton: &DojoSkeleton,
        time: f32,
        strip_root_motion_xz: bool,
    ) {
        self.reset_to_bind_pose(skeleton);
        let (f0, f1, alpha) = clip.sample_frame_alpha(time);

        for (ti, track) in clip.doc.tracks.iter().enumerate() {
            let Some(bone_idx) = binding.track_to_bone[ti] else {
                continue;
            };
            let b = &skeleton.bones[bone_idx];
            self.local_pos[bone_idx] = clip.sample_vec3(&track.pos, f0, f1, alpha, b.bind_pos);
            self.local_rot[bone_idx] = clip.sample_quat(&track.rot, f0, f1, alpha, b.bind_rot);
            self.local_scale[bone_idx] =
                clip.sample_vec3(&track.scale, f0, f1, alpha, b.bind_scale);
        }

        if strip_root_motion_xz && clip.doc.root_motion.enabled {
            let ri = skeleton.root_bone_index;
            if ri < self.local_pos.len() {
                if clip.doc.root_motion.axes.xz {
                    self.local_pos[ri].x = skeleton.bones[ri].bind_pos.x;
                    self.local_pos[ri].z = skeleton.bones[ri].bind_pos.z;
                }
                if clip.doc.root_motion.axes.yaw {
                    self.local_rot[ri] = skeleton.bones[ri].bind_rot;
                }
            }
        }
    }

    /// Evaluates a `.danim` clip over `[prev_time, curr_time]` and computes exact
    /// `self.root_motion_delta` (`delta_pos`, `delta_rot`), matching `AnimClip.ts` 1:1.
    pub fn sample_clip_with_root_motion(
        &mut self,
        clip: &DanimClip,
        binding: &CompiledBinding,
        skeleton: &DojoSkeleton,
        prev_time: f32,
        curr_time: f32,
        extract_root_motion: bool,
    ) {
        self.sample_clip_with_root_motion_loop(
            clip,
            binding,
            skeleton,
            prev_time,
            curr_time,
            extract_root_motion,
            clip.looping,
        );
    }

    /// Same as [`Self::sample_clip_with_root_motion`] with explicit `is_looping` override.
    #[allow(clippy::too_many_arguments)]
    pub fn sample_clip_with_root_motion_loop(
        &mut self,
        clip: &DanimClip,
        binding: &CompiledBinding,
        skeleton: &DojoSkeleton,
        prev_time: f32,
        curr_time: f32,
        extract_root_motion: bool,
        is_looping: bool,
    ) {
        self.reset_to_bind_pose(skeleton);
        let (f0, f1, alpha) = clip.sample_frame_alpha(curr_time);

        for (ti, track) in clip.doc.tracks.iter().enumerate() {
            let Some(bone_idx) = binding.track_to_bone[ti] else {
                continue;
            };
            let b = &skeleton.bones[bone_idx];
            self.local_pos[bone_idx] = clip.sample_vec3(&track.pos, f0, f1, alpha, b.bind_pos);
            self.local_rot[bone_idx] = clip.sample_quat(&track.rot, f0, f1, alpha, b.bind_rot);
            self.local_scale[bone_idx] =
                clip.sample_vec3(&track.scale, f0, f1, alpha, b.bind_scale);
        }

        if clip.has_root_motion() && extract_root_motion {
            let dur = clip.duration();
            let (mut delta_pos, mut delta_rot) = if is_looping && curr_time < prev_time {
                let (p0, r0) = clip.sample_root_transform(prev_time);
                let (p1, r1) = clip.sample_root_transform(dur);
                let (dp_a, dr_a) = compute_segment_delta(p0, r0, p1, r1);

                let (p2, r2) = clip.sample_root_transform(0.0);
                let (p3, r3) = clip.sample_root_transform(curr_time);
                let (dp_b, dr_b) = compute_segment_delta(p2, r2, p3, r3);

                (dp_a + dr_a * dp_b, (dr_a * dr_b).normalize())
            } else {
                let (p0, r0) = clip.sample_root_transform(prev_time);
                let (p1, r1) = clip.sample_root_transform(curr_time);
                compute_segment_delta(p0, r0, p1, r1)
            };

            let axes = &clip.doc.root_motion.axes;
            if !axes.xz {
                delta_pos.x = 0.0;
                delta_pos.z = 0.0;
            }
            if !axes.y {
                delta_pos.y = 0.0;
            }
            if !axes.yaw {
                delta_rot = Quat::IDENTITY;
            } else {
                let (yaw, _, _) = delta_rot.to_euler(EulerRot::YXZ);
                delta_rot = Quat::from_axis_angle(Vec3::Y, yaw);
            }

            self.root_motion_delta.delta_pos = delta_pos;
            self.root_motion_delta.delta_rot = delta_rot;

            // Lock mesh root bone to bind pose so the capsule owns world displacement
            let ri = skeleton.root_bone_index;
            if ri < self.local_pos.len() {
                self.local_pos[ri] = skeleton.bones[ri].bind_pos;
                self.local_rot[ri] = skeleton.bones[ri].bind_rot;
            }
        } else {
            self.root_motion_delta.reset();
        }
    }

    /// Forward kinematics: LocalPose -> ComponentSpace (character root space).
    pub fn compute_component_space(&mut self, skeleton: &DojoSkeleton) {
        self.compute_component_space_from(skeleton, 0);
    }

    /// Incremental forward kinematics starting from `start_bone` (topologically ordered skeleton).
    pub fn compute_component_space_from(&mut self, skeleton: &DojoSkeleton, start_bone: usize) {
        let n = skeleton.bones.len().min(self.local_pos.len());
        for i in start_bone..n {
            let b = &skeleton.bones[i];
            let local = Mat4::from_scale_rotation_translation(
                self.local_scale[i],
                self.local_rot[i],
                self.local_pos[i],
            );
            self.component_matrices[i] = match b.parent_index {
                Some(p) if p < i => self.component_matrices[p] * local,
                _ => local,
            };
        }
    }

    #[inline]
    pub fn component_position(&self, bone_idx: usize) -> Vec3 {
        self.component_matrices[bone_idx].w_axis.truncate()
    }

    #[inline]
    pub fn component_pos_rot(&self, bone_idx: usize) -> (Vec3, Quat) {
        let (_, rot, pos) = self.component_matrices[bone_idx].to_scale_rotation_translation();
        (pos, rot.normalize())
    }

    #[inline]
    pub fn component_rotation(&self, bone_idx: usize) -> Quat {
        let (_, rot, _) = self.component_matrices[bone_idx].to_scale_rotation_translation();
        rot.normalize()
    }

    pub fn blend_into(&mut self, a: &Pose, b: &Pose, alpha: f32) {
        let t = alpha.clamp(0.0, 1.0);
        for i in 0..self.local_pos.len() {
            self.local_pos[i] = a.local_pos[i].lerp(b.local_pos[i], t);
            let mut qb = b.local_rot[i];
            if a.local_rot[i].dot(qb) < 0.0 {
                qb = -qb;
            }
            self.local_rot[i] = a.local_rot[i].slerp(qb, t).normalize();
            self.local_scale[i] = a.local_scale[i].lerp(b.local_scale[i], t);
        }
        self.root_motion_delta =
            AnimRootMotionDelta::blend(a.root_motion_delta, b.root_motion_delta, t);
    }
}

#[derive(Debug, Clone)]
pub struct FiredNotifyEvent {
    pub notify_id: String,
    pub kind: String,
    pub label: Option<String>,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone)]
pub struct FiredNotifyStateEvent {
    pub notify_id: String,
    pub kind: String,
    pub began: bool,
    pub payload: serde_json::Value,
}

/// Evaluates point notifies and notify states over `[prev_time, curr_time]`, supporting loop wrap-around.
#[derive(Debug, Default)]
pub struct AnimNotifyRunner {
    pub active_state_ids: Vec<String>,
    active_state_records: Vec<(String, String, serde_json::Value)>,
}

impl AnimNotifyRunner {
    pub fn reset_states(&mut self, out_states: &mut Vec<FiredNotifyStateEvent>) {
        for (id, kind, payload) in self.active_state_records.drain(..) {
            out_states.push(FiredNotifyStateEvent {
                notify_id: id,
                kind,
                began: false,
                payload,
            });
        }
        self.active_state_ids.clear();
    }

    pub fn collect_fired(
        &mut self,
        clip: &DanimClip,
        prev_time: f32,
        curr_time: f32,
        out: &mut Vec<FiredNotifyEvent>,
    ) {
        let mut dummy_states = Vec::new();
        self.collect_fired_with_states(clip, prev_time, curr_time, out, &mut dummy_states);
    }

    pub fn collect_fired_with_states(
        &mut self,
        clip: &DanimClip,
        prev_time: f32,
        curr_time: f32,
        out: &mut Vec<FiredNotifyEvent>,
        out_states: &mut Vec<FiredNotifyStateEvent>,
    ) {
        let wrapped = curr_time < prev_time;
        for n in &clip.doc.notifies {
            let hit = if !wrapped {
                n.time > prev_time && n.time <= curr_time
            } else {
                n.time > prev_time || n.time <= curr_time
            };
            if hit {
                out.push(FiredNotifyEvent {
                    notify_id: n.id.clone(),
                    kind: n.kind.clone(),
                    label: n.label.clone(),
                    payload: n.payload.clone(),
                });
            }
        }

        let mut next_ids: Vec<String> = Vec::new();
        let mut next_records: Vec<(String, String, serde_json::Value)> = Vec::new();
        for ns in &clip.doc.notify_states {
            let inside = curr_time >= ns.start_time && curr_time <= ns.start_time + ns.duration;
            if inside {
                next_ids.push(ns.id.clone());
                next_records.push((ns.id.clone(), ns.kind.clone(), ns.payload.clone()));
                if !self.active_state_ids.iter().any(|id| id == &ns.id) {
                    out_states.push(FiredNotifyStateEvent {
                        notify_id: ns.id.clone(),
                        kind: ns.kind.clone(),
                        began: true,
                        payload: ns.payload.clone(),
                    });
                }
            }
        }
        for (old_id, old_kind, old_payload) in &self.active_state_records {
            if !next_ids.iter().any(|id| id == old_id) {
                out_states.push(FiredNotifyStateEvent {
                    notify_id: old_id.clone(),
                    kind: old_kind.clone(),
                    began: false,
                    payload: old_payload.clone(),
                });
            }
        }
        self.active_state_ids = next_ids;
        self.active_state_records = next_records;
    }
}
