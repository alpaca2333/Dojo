//! Analytical Two-Bone IK, Soft-Extension Leg IK, Pivot-Around-Ball Foot Locking,
//! and Ground Foot IK with Pelvis Drop & Slope Alignment (1:1 parity with `IK.ts` & `ABP_GASP_Locomotion`).

use crate::{pose::Pose, skeleton::DojoSkeleton};
use glam::{Mat4, Quat, Vec3};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy)]
pub struct TwoBoneIkChain {
    pub upper_idx: usize,
    pub mid_idx: usize,
    pub end_idx: usize,
}

/// Legacy simple analytical two-bone IK solver (preserved for backward compatibility).
pub fn solve_two_bone_ik(
    pose: &mut Pose,
    skeleton: &DojoSkeleton,
    chain: TwoBoneIkChain,
    target_cs: Vec3,
    weight: f32,
) {
    let w = weight.clamp(0.0, 1.0);
    if w <= 1e-4 {
        return;
    }
    pose.compute_component_space(skeleton);
    let pole = compute_dynamic_knee_pole(
        pose,
        chain.upper_idx,
        chain.mid_idx,
        chain.end_idx,
        Vec3::Z,
    );
    solve_soft_leg_ik(
        pose,
        skeleton,
        &SoftLegIkParams {
            upper_bone_idx: chain.upper_idx,
            mid_bone_idx: chain.mid_idx,
            end_bone_idx: chain.end_idx,
            target_comp_pos: target_cs,
            pole_comp_dir: pole,
            desired_end_comp_rot: None,
            end_align_normal_comp: None,
            soft_extension_start: 0.94,
            max_extension_ratio: 0.996,
            weight: w,
        },
    );
}

/// Legacy simple FootLock channel (preserved for backward compatibility).
#[derive(Debug, Clone, Default)]
pub struct FootLockChannel {
    pub locked: bool,
    pub lock_world_pos: Vec3,
    pub blend_weight: f32,
}

impl FootLockChannel {
    pub fn update(&mut self, should_lock: bool, current_foot_world: Vec3, dt: f32) {
        if should_lock {
            if !self.locked {
                self.locked = true;
                self.lock_world_pos = current_foot_world;
            }
            self.blend_weight = (self.blend_weight + dt * 14.0).min(1.0);
        } else {
            self.locked = false;
            self.blend_weight = (self.blend_weight - dt * 10.0).max(0.0);
        }
    }

    pub fn effective_target(&self, current_foot_world: Vec3) -> Vec3 {
        current_foot_world.lerp(self.lock_world_pos, self.blend_weight)
    }
}

// ===========================================================================
// Bone-Axis-Agnostic Analytical Soft-Extension Two-Bone Leg IK (IK.ts 1:1)
// ===========================================================================

#[derive(Debug, Clone, Copy)]
pub struct SoftLegIkParams {
    pub upper_bone_idx: usize,
    pub mid_bone_idx: usize,
    pub end_bone_idx: usize,
    /// Target end-effector position in Character Component Space.
    pub target_comp_pos: Vec3,
    /// Pole vector direction in Character Component Space (e.g. knee forward `+Z`).
    pub pole_comp_dir: Vec3,
    /// Optional desired end-effector rotation in Component Space.
    pub desired_end_comp_rot: Option<Quat>,
    /// Optional ground normal in Character Component Space to align the foot.
    pub end_align_normal_comp: Option<Vec3>,
    /// Soft-IK knee pop damping start ratio of full limb length (default `0.94`, `<= 0` disables).
    pub soft_extension_start: f32,
    /// Maximum reach ratio of full limb length (default `0.996`).
    pub max_extension_ratio: f32,
    pub weight: f32,
}

impl Default for SoftLegIkParams {
    fn default() -> Self {
        Self {
            upper_bone_idx: 0,
            mid_bone_idx: 0,
            end_bone_idx: 0,
            target_comp_pos: Vec3::ZERO,
            pole_comp_dir: Vec3::Z,
            desired_end_comp_rot: None,
            end_align_normal_comp: None,
            soft_extension_start: 0.94,
            max_extension_ratio: 0.996,
            weight: 1.0,
        }
    }
}

/// Extracts the current knee/elbow bend pole direction from the FK pose in Component Space.
/// Preserves authentic knee orientation during strafing, turning, and crouching, falling back
/// to `fallback_pole` only when the limb is nearly straight.
pub fn compute_dynamic_knee_pole(
    pose: &Pose,
    upper_bone_idx: usize,
    mid_bone_idx: usize,
    end_bone_idx: usize,
    fallback_pole: Vec3,
) -> Vec3 {
    let n = pose.bone_count();
    if upper_bone_idx >= n || mid_bone_idx >= n || end_bone_idx >= n {
        return fallback_pole.normalize_or_zero();
    }
    let pos_a = pose.component_position(upper_bone_idx);
    let pos_b = pose.component_position(mid_bone_idx);
    let pos_c = pose.component_position(end_bone_idx);

    let ac = pos_c - pos_a;
    let ac_len_sq = ac.length_squared();
    if ac_len_sq < 1e-6 {
        return fallback_pole.normalize_or_zero();
    }
    let ab = pos_b - pos_a;
    let proj = ab.dot(ac) / ac_len_sq;
    let mut out = ab - ac * proj;
    let bend_sq = out.length_squared();
    if bend_sq < 1e-5 {
        return fallback_pole.normalize_or_zero();
    }
    let bend_len = bend_sq.sqrt();
    out /= bend_len;
    if bend_len < 0.035 {
        let t = ((bend_len - 0.005) / 0.03).clamp(0.0, 1.0);
        out = out.lerp(fallback_pole.normalize_or_zero(), 1.0 - t).normalize_or_zero();
    }
    out
}

fn set_bone_comp_rotation(
    pose: &mut Pose,
    skeleton: &DojoSkeleton,
    bone_idx: usize,
    desired_comp_rot: Quat,
    weight: f32,
) {
    let inv_parent_rot = match skeleton.bones[bone_idx].parent_index {
        Some(parent_idx) => pose.component_rotation(parent_idx).inverse(),
        None => Quat::IDENTITY,
    };

    let mut new_local_rot = (inv_parent_rot * desired_comp_rot).normalize();
    let orig_local_rot = pose.local_rot[bone_idx];
    if orig_local_rot.dot(new_local_rot) < 0.0 {
        new_local_rot = -new_local_rot;
    }
    pose.local_rot[bone_idx] = orig_local_rot.slerp(new_local_rot, weight).normalize();
}

/// Bone-axis-agnostic analytical Two-Bone IK solver in Component Space with C1-smooth
/// Soft-IK asymptotic extension damping (`soft_extension_start: 0.94`, `max_extension_ratio: 0.996`).
pub fn solve_soft_leg_ik(pose: &mut Pose, skeleton: &DojoSkeleton, params: &SoftLegIkParams) {
    let n = pose.bone_count();
    let w = params.weight.clamp(0.0, 1.0);
    if params.upper_bone_idx >= n
        || params.mid_bone_idx >= n
        || params.end_bone_idx >= n
        || w <= 1e-4
    {
        return;
    }

    let pos_a = pose.component_position(params.upper_bone_idx);
    let pos_b = pose.component_position(params.mid_bone_idx);
    let pos_c = pose.component_position(params.end_bone_idx);

    // Preserve original end-effector component rotation before modifying upper/mid bones
    let mut orig_end_comp_rot = pose.component_rotation(params.end_bone_idx);

    let ab = pos_b - pos_a;
    let bc = pos_c - pos_b;
    let len_ab = ab.length();
    let len_bc = bc.length();
    if len_ab < 1e-5 || len_bc < 1e-5 {
        return;
    }

    // Clamp target reach smoothly within triangle inequality bounds + Soft-IK damping
    let full_len = len_ab + len_bc;
    let fk_dist = pos_c.distance(pos_a);
    let min_reach = (len_ab - len_bc).abs() + 1e-4;
    let max_ext_ratio = params.max_extension_ratio.clamp(0.8, 0.9995);
    let max_reach = full_len * max_ext_ratio;

    let at = params.target_comp_pos - pos_a;
    let mut dist = at.length();
    if dist < 1e-5 {
        return;
    }

    let soft_start_ratio = params.soft_extension_start;
    if soft_start_ratio > 0.0 && soft_start_ratio < max_ext_ratio {
        // Never compress a leg already extended past soft_start_ratio in source FK pose
        let soft_start = (full_len * soft_start_ratio)
            .max(fk_dist)
            .min(max_reach - 1e-4);
        if dist > soft_start {
            let margin = (max_reach - soft_start).max(1e-4);
            let excess = dist - soft_start;
            dist = soft_start + margin * (1.0 - (-excess / margin).exp());
        }
    }
    dist = dist.clamp(min_reach, max_reach);

    let u_hat = at.normalize();
    let target = pos_a + u_hat * dist;

    // Orthogonalize pole direction against hip->target axis u_hat
    let mut p_hat = params.pole_comp_dir - u_hat * params.pole_comp_dir.dot(u_hat);
    if p_hat.length_squared() < 1e-6 {
        p_hat = ab - u_hat * ab.dot(u_hat);
        if p_hat.length_squared() < 1e-6 {
            p_hat = Vec3::Z;
        }
    }
    p_hat = p_hat.normalize();

    // Law of cosines for exact mid-joint (knee/elbow) position
    let cos_alpha = ((len_ab * len_ab + dist * dist - len_bc * len_bc)
        / (2.0 * len_ab * dist))
        .clamp(-1.0, 1.0);
    let sin_alpha = (1.0 - cos_alpha * cos_alpha).max(0.0).sqrt();

    let desired_b = pos_a + u_hat * (len_ab * cos_alpha) + p_hat * (len_ab * sin_alpha);

    // 1) Swing upper bone from current AB -> desired AB'
    let upper_comp_rot = pose.component_rotation(params.upper_bone_idx);
    let cur_dir = ab.normalize();
    let des_dir = (desired_b - pos_a).normalize();
    let swing_upper = Quat::from_rotation_arc(cur_dir, des_dir);
    let new_upper_comp_rot = (swing_upper * upper_comp_rot).normalize();
    set_bone_comp_rotation(pose, skeleton, params.upper_bone_idx, new_upper_comp_rot, w);
    pose.compute_component_space_from(skeleton, params.upper_bone_idx);

    // 2) Swing mid bone from updated B'C' -> B'Target
    let pos_b_new = pose.component_position(params.mid_bone_idx);
    let pos_c_new = pose.component_position(params.end_bone_idx);
    let mid_comp_rot = pose.component_rotation(params.mid_bone_idx);
    let cur_bc = (pos_c_new - pos_b_new).normalize_or_zero();
    let des_bc = (target - pos_b_new).normalize_or_zero();
    if cur_bc.length_squared() > 1e-6 && des_bc.length_squared() > 1e-6 {
        let swing_mid = Quat::from_rotation_arc(cur_bc, des_bc);
        let new_mid_comp_rot = (swing_mid * mid_comp_rot).normalize();
        set_bone_comp_rotation(pose, skeleton, params.mid_bone_idx, new_mid_comp_rot, w);
        pose.compute_component_space_from(skeleton, params.mid_bone_idx);
    }

    // 3) Align end bone (foot) to desired rotation and/or ground slope normal
    if let Some(des_end) = params.desired_end_comp_rot {
        orig_end_comp_rot = des_end.normalize();
    }
    if let Some(normal) = params.end_align_normal_comp {
        let n_unit = normal.normalize_or_zero();
        if n_unit.length_squared() > 1e-6 {
            let tilt = Quat::from_rotation_arc(Vec3::Y, n_unit);
            orig_end_comp_rot = (tilt * orig_end_comp_rot).normalize();
        }
    }
    set_bone_comp_rotation(pose, skeleton, params.end_bone_idx, orig_end_comp_rot, w);
    pose.compute_component_space_from(skeleton, params.end_bone_idx);
}

// ===========================================================================
// Pivot-Around-Ball FootLockState (ABP_GASP_Locomotion)
// ===========================================================================

#[inline]
fn step_critically_damped_scalar(x: f32, v: f32, omega: f32, dt: f32) -> (f32, f32) {
    let e = (-omega * dt).exp();
    let c = v + omega * x;
    ((x + c * dt) * e, (v - omega * c * dt) * e)
}

#[inline]
fn step_critically_damped_vec3(pos: &mut Vec3, vel: &mut Vec3, omega: f32, dt: f32) {
    let e = (-omega * dt).exp();
    let c = *vel + *pos * omega;
    *pos = (*pos + c * dt) * e;
    *vel = (*vel - c * (omega * dt)) * e;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum FootLockMode {
    #[default]
    PivotBall,
    LockPosRot,
    LockPosOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum FootLockSignalSource {
    #[default]
    Auto,
    Curve,
    Kinematic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum FootLockRuntimeState {
    #[default]
    Free,
    Locked,
    Releasing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FootLockParams {
    pub mode: FootLockMode,
    pub signal_source: FootLockSignalSource,
    pub left_contact_curve: String,
    pub right_contact_curve: String,
    pub left_disable_curve: String,
    pub right_disable_curve: String,
    pub lock_threshold: f32,
    pub unlock_threshold: f32,
    pub kinematic_speed_threshold: f32,
    pub kinematic_height_threshold: f32,
    pub unplant_radius: f32,
    pub unplant_angle_deg: f32,
    pub release_duration: f32,
    pub lock_weight: f32,
}

impl Default for FootLockParams {
    fn default() -> Self {
        Self {
            mode: FootLockMode::PivotBall,
            signal_source: FootLockSignalSource::Auto,
            left_contact_curve: "contact_l".to_string(),
            right_contact_curve: "contact_r".to_string(),
            left_disable_curve: "disableleftfootik".to_string(),
            right_disable_curve: "disablerightfootik".to_string(),
            lock_threshold: 0.7,
            unlock_threshold: 0.35,
            kinematic_speed_threshold: 0.38,
            kinematic_height_threshold: 0.13,
            unplant_radius: 0.38,
            unplant_angle_deg: 45.0,
            release_duration: 0.12,
            lock_weight: 1.0,
        }
    }
}

/// Shared merged per-foot IK target channel written by `FootLockState` + `GroundFootIkState`
/// and consumed by `apply_leg_ik_pass`.
#[derive(Debug, Clone)]
pub struct FootIkTarget {
    pub has_target: bool,
    pub target_world_pos: Vec3,
    pub target_comp_pos: Vec3,
    pub has_target_rotation: bool,
    pub target_world_quat: Quat,
    pub target_comp_quat: Quat,
    pub lock_anchor_world_pos: Vec3,
    pub fk_foot_world_pos: Vec3,
    pub fk_pivot_world_pos: Vec3,
    pub ik_weight: f32,
    pub lock_alpha: f32,
    pub lock_state: FootLockRuntimeState,
    pub contact_value: f32,
    pub used_curve: bool,
    pub offset_distance: f32,
    pub has_ground_hit: bool,
    pub ground_hit_y: f32,
    pub ground_delta_y: f32,
    pub ground_normal_world: Vec3,
    pub ground_normal_comp: Vec3,
    pub align_normal: bool,
}

impl Default for FootIkTarget {
    fn default() -> Self {
        Self {
            has_target: false,
            target_world_pos: Vec3::ZERO,
            target_comp_pos: Vec3::ZERO,
            has_target_rotation: false,
            target_world_quat: Quat::IDENTITY,
            target_comp_quat: Quat::IDENTITY,
            lock_anchor_world_pos: Vec3::ZERO,
            fk_foot_world_pos: Vec3::ZERO,
            fk_pivot_world_pos: Vec3::ZERO,
            ik_weight: 0.0,
            lock_alpha: 0.0,
            lock_state: FootLockRuntimeState::Free,
            contact_value: 0.0,
            used_curve: false,
            offset_distance: 0.0,
            has_ground_hit: false,
            ground_hit_y: 0.0,
            ground_delta_y: 0.0,
            ground_normal_world: Vec3::Y,
            ground_normal_comp: Vec3::Y,
            align_normal: false,
        }
    }
}

impl FootIkTarget {
    pub fn reset_frame(&mut self) {
        self.has_target = false;
        self.has_target_rotation = false;
        self.ik_weight = 0.0;
        self.has_ground_hit = false;
        self.align_normal = false;
        self.ground_normal_world = Vec3::Y;
        self.ground_normal_comp = Vec3::Y;
    }
}

#[derive(Debug, Clone)]
pub struct FootLockLegState {
    pub state: FootLockRuntimeState,
    pub lock_world_pos: Vec3,
    pub lock_world_quat: Quat,
    release_offset_comp_pos: Vec3,
    release_vel_comp_pos: Vec3,
    release_rot_axis: Vec3,
    release_rot_angle: f32,
    release_rot_vel: f32,
    prev_comp_offset: Vec3,
    comp_offset_vel: Vec3,
    has_prev_comp_offset: bool,
    active_weight: f32,
    blocked_until_uncontact: bool,
    prev_fk_pivot_world_pos: Vec3,
    prev_fk_pivot_comp_pos: Vec3,
    has_prev_fk_pivot: bool,
    pub lock_alpha: f32,
}

impl Default for FootLockLegState {
    fn default() -> Self {
        Self {
            state: FootLockRuntimeState::Free,
            lock_world_pos: Vec3::ZERO,
            lock_world_quat: Quat::IDENTITY,
            release_offset_comp_pos: Vec3::ZERO,
            release_vel_comp_pos: Vec3::ZERO,
            release_rot_axis: Vec3::Y,
            release_rot_angle: 0.0,
            release_rot_vel: 0.0,
            prev_comp_offset: Vec3::ZERO,
            comp_offset_vel: Vec3::ZERO,
            has_prev_comp_offset: false,
            active_weight: 0.0,
            blocked_until_uncontact: false,
            prev_fk_pivot_world_pos: Vec3::ZERO,
            prev_fk_pivot_comp_pos: Vec3::ZERO,
            has_prev_fk_pivot: false,
            lock_alpha: 0.0,
        }
    }
}

/// World-space Pivot-Around-Ball FootLock runtime state (left + right legs).
#[derive(Debug, Clone)]
pub struct FootLockState {
    pub params: FootLockParams,
    pub left: FootLockLegState,
    pub right: FootLockLegState,
    prev_char_pos: Vec3,
    has_prev_char_pos: bool,
}

impl Default for FootLockState {
    fn default() -> Self {
        Self {
            params: FootLockParams::default(),
            left: FootLockLegState::default(),
            right: FootLockLegState::default(),
            prev_char_pos: Vec3::ZERO,
            has_prev_char_pos: false,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct FootLockEvalContext {
    pub dt: f32,
    pub char_world_pos: Vec3,
    pub char_world_quat: Quat,
    pub is_grounded: bool,
    pub allow_foot_lock: bool,
    pub did_teleport: bool,
    pub sole_height: f32,
    pub foot_l: usize,
    pub ball_l: Option<usize>,
    pub foot_r: usize,
    pub ball_r: Option<usize>,
    pub left_contact_curve: Option<f32>,
    pub right_contact_curve: Option<f32>,
    pub left_disable_curve: Option<f32>,
    pub right_disable_curve: Option<f32>,
}

impl FootLockState {
    pub fn with_params(params: FootLockParams) -> Self {
        Self {
            params,
            ..Self::default()
        }
    }

    pub fn reset(&mut self) {
        self.left = FootLockLegState::default();
        self.right = FootLockLegState::default();
        self.has_prev_char_pos = false;
    }

    pub fn evaluate(
        &mut self,
        pose: &Pose,
        ctx: &FootLockEvalContext,
        left_target: &mut FootIkTarget,
        right_target: &mut FootIkTarget,
    ) {
        let char_world_mat = Mat4::from_rotation_translation(ctx.char_world_quat, ctx.char_world_pos);
        let inv_char_world_mat = char_world_mat.inverse();
        let inv_char_world_quat = ctx.char_world_quat.inverse();

        let mut teleported = ctx.did_teleport;
        if self.has_prev_char_pos
            && self.prev_char_pos.distance_squared(ctx.char_world_pos) > 0.64
        {
            teleported = true;
        }
        self.prev_char_pos = ctx.char_world_pos;
        self.has_prev_char_pos = true;

        if !ctx.allow_foot_lock || teleported {
            self.left = FootLockLegState::default();
            self.right = FootLockLegState::default();
            Self::populate_passive(
                pose,
                &char_world_mat,
                ctx.foot_l,
                ctx.ball_l,
                ctx.left_contact_curve,
                left_target,
            );
            Self::populate_passive(
                pose,
                &char_world_mat,
                ctx.foot_r,
                ctx.ball_r,
                ctx.right_contact_curve,
                right_target,
            );
            return;
        }

        let params = self.params.clone();
        Self::evaluate_foot(
            &params,
            pose,
            ctx,
            &char_world_mat,
            &inv_char_world_mat,
            inv_char_world_quat,
            &mut self.left,
            ctx.foot_l,
            ctx.ball_l,
            ctx.left_contact_curve,
            ctx.left_disable_curve,
            left_target,
        );
        Self::evaluate_foot(
            &params,
            pose,
            ctx,
            &char_world_mat,
            &inv_char_world_mat,
            inv_char_world_quat,
            &mut self.right,
            ctx.foot_r,
            ctx.ball_r,
            ctx.right_contact_curve,
            ctx.right_disable_curve,
            right_target,
        );
    }

    fn populate_passive(
        pose: &Pose,
        char_world_mat: &Mat4,
        foot_idx: usize,
        ball_idx: Option<usize>,
        contact_val: Option<f32>,
        target: &mut FootIkTarget,
    ) {
        let fk_foot_comp = pose.component_position(foot_idx);
        target.fk_foot_world_pos = char_world_mat.transform_point3(fk_foot_comp);
        target.fk_pivot_world_pos = if let Some(bi) = ball_idx {
            char_world_mat.transform_point3(pose.component_position(bi))
        } else {
            target.fk_foot_world_pos
        };
        target.contact_value = contact_val.unwrap_or(0.0);
        target.used_curve = contact_val.is_some();
        target.lock_state = FootLockRuntimeState::Free;
        target.lock_alpha = 0.0;
        target.offset_distance = 0.0;
    }

    #[allow(clippy::too_many_arguments)]
    fn evaluate_foot(
        p: &FootLockParams,
        pose: &Pose,
        ctx: &FootLockEvalContext,
        char_world_mat: &Mat4,
        inv_char_world_mat: &Mat4,
        inv_char_world_quat: Quat,
        leg: &mut FootLockLegState,
        foot_idx: usize,
        ball_idx: Option<usize>,
        raw_contact: Option<f32>,
        disable_val: Option<f32>,
        target: &mut FootIkTarget,
    ) {
        let dt = ctx.dt;
        let (fk_foot_comp_pos, fk_foot_comp_quat) = pose.component_pos_rot(foot_idx);
        let fk_foot_world_pos = char_world_mat.transform_point3(fk_foot_comp_pos);
        let fk_foot_world_quat = (ctx.char_world_quat * fk_foot_comp_quat).normalize();

        let use_ball_pivot = p.mode == FootLockMode::PivotBall && ball_idx.is_some();
        let (fk_ball_comp_pos, fk_ball_world_pos, fk_pivot_comp_pos, fk_pivot_world_pos) =
            if let (true, Some(bi)) = (use_ball_pivot, ball_idx) {
                let bcp = pose.component_position(bi);
                let bwp = char_world_mat.transform_point3(bcp);
                (bcp, bwp, bcp, bwp)
            } else {
                (
                    fk_foot_comp_pos,
                    fk_foot_world_pos,
                    fk_foot_comp_pos,
                    fk_foot_world_pos,
                )
            };

        target.fk_foot_world_pos = fk_foot_world_pos;
        target.fk_pivot_world_pos = fk_pivot_world_pos;

        // Kinematic foot speed: when the clip carries authored root motion (e.g. baked RM clips
        // driven by `kinematic_cmc` or steered RM where capsule velocity diverges from clip speed),
        // measure the pivot speed in the clip's own root-motion frame so speed mismatch does not
        // mask planted stances. For in-place / idle clips (zero RM delta), use world-space speed.
        let mut fk_pivot_speed_xz = 0.0_f32;
        if leg.has_prev_fk_pivot && dt > 1e-5 {
            let rm_pos = pose.root_motion_delta.delta_pos;
            let rm_rot = pose.root_motion_delta.delta_rot;
            let has_authored_rm =
                rm_pos.length_squared() > 1e-8 || (1.0 - rm_rot.w.abs()) > 1e-6;
            if has_authored_rm {
                let authored_curr = rm_pos + rm_rot * fk_pivot_comp_pos;
                let authored_delta = authored_curr - leg.prev_fk_pivot_comp_pos;
                fk_pivot_speed_xz = authored_delta.x.hypot(authored_delta.z) / dt;
            } else {
                let vx = (fk_pivot_world_pos.x - leg.prev_fk_pivot_world_pos.x) / dt;
                let vz = (fk_pivot_world_pos.z - leg.prev_fk_pivot_world_pos.z) / dt;
                fk_pivot_speed_xz = vx.hypot(vz);
            }
        }
        leg.prev_fk_pivot_world_pos = fk_pivot_world_pos;
        leg.prev_fk_pivot_comp_pos = fk_pivot_comp_pos;
        leg.has_prev_fk_pivot = true;

        let curve_disabled = disable_val.map(|v| v >= 0.5).unwrap_or(false);
        let use_curve = p.signal_source == FootLockSignalSource::Curve
            || (p.signal_source == FootLockSignalSource::Auto && raw_contact.is_some());

        let lock_thresh = p.lock_threshold.clamp(0.05, 0.99);
        let unlock_thresh = p.unlock_threshold.min(lock_thresh - 0.05).clamp(0.01, 0.95);

        let pivot_height_above_ground = if use_ball_pivot {
            fk_ball_comp_pos.y.max(0.0)
        } else {
            (fk_foot_comp_pos.y - ctx.sole_height).max(0.0)
        };
        let max_entry_height = 0.14_f32.max(p.kinematic_height_threshold * 1.25);
        let near_ground_for_entry = pivot_height_above_ground <= max_entry_height;

        let want_lock = if use_curve {
            let sig = raw_contact.unwrap_or(0.0);
            target.contact_value = sig;
            target.used_curve = true;
            !curve_disabled
                && ctx.is_grounded
                && if leg.state == FootLockRuntimeState::Locked {
                    sig > unlock_thresh
                } else {
                    sig >= lock_thresh && near_ground_for_entry
                }
        } else {
            let speed_thresh = p.kinematic_speed_threshold.max(0.05);
            let height_thresh = p.kinematic_height_threshold.max(0.02);
            let wl = !curve_disabled
                && ctx.is_grounded
                && if leg.state == FootLockRuntimeState::Locked {
                    pivot_height_above_ground <= height_thresh * 1.65
                        && fk_pivot_speed_xz <= speed_thresh * 1.9
                } else {
                    pivot_height_above_ground <= height_thresh
                        && fk_pivot_speed_xz <= speed_thresh
                };
            target.contact_value = if wl { 1.0 } else { 0.0 };
            target.used_curve = false;
            wl
        };

        if !want_lock {
            leg.blocked_until_uncontact = false;
        }

        let lock_weight = p.lock_weight.clamp(0.0, 1.0);
        let unplant_radius = p.unplant_radius.max(0.08);
        let unplant_angle_rad = p.unplant_angle_deg.clamp(5.0, 175.0).to_radians();
        let lock_rotation = p.mode == FootLockMode::LockPosRot;

        // State machine: Free -> Locked -> Releasing -> Free
        if leg.state == FootLockRuntimeState::Free {
            if want_lock && !leg.blocked_until_uncontact {
                leg.lock_world_pos = fk_pivot_world_pos;
                leg.lock_world_quat = fk_foot_world_quat;
                leg.release_offset_comp_pos = Vec3::ZERO;
                leg.release_vel_comp_pos = Vec3::ZERO;
                leg.release_rot_angle = 0.0;
                leg.release_rot_vel = 0.0;
                leg.prev_comp_offset = Vec3::ZERO;
                leg.comp_offset_vel = Vec3::ZERO;
                leg.has_prev_comp_offset = false;
                leg.state = FootLockRuntimeState::Locked;
                leg.lock_alpha = 1.0;
            } else if dt > 0.0 && leg.active_weight > 0.0 {
                leg.active_weight = (leg.active_weight - dt * 18.0).max(0.0);
            }
        } else if leg.state == FootLockRuntimeState::Releasing {
            let replant_lim = unplant_radius * 0.28;
            if want_lock
                && !leg.blocked_until_uncontact
                && leg.release_offset_comp_pos.length_squared() <= replant_lim * replant_lim
            {
                let blended_comp_pos = fk_foot_comp_pos + leg.release_offset_comp_pos;
                let blended_world_pos = char_world_mat.transform_point3(blended_comp_pos);
                if use_ball_pivot {
                    let ball_to_foot_world = fk_foot_world_pos - fk_ball_world_pos;
                    leg.lock_world_pos = blended_world_pos - ball_to_foot_world;
                } else {
                    leg.lock_world_pos = blended_world_pos;
                }
                let spring_q = Quat::from_axis_angle(leg.release_rot_axis, leg.release_rot_angle);
                leg.lock_world_quat =
                    (ctx.char_world_quat * spring_q * fk_foot_comp_quat).normalize();
                leg.prev_comp_offset = leg.release_offset_comp_pos;
                leg.comp_offset_vel = leg.release_vel_comp_pos;
                leg.has_prev_comp_offset = true;
                leg.release_offset_comp_pos = Vec3::ZERO;
                leg.release_vel_comp_pos = Vec3::ZERO;
                leg.release_rot_angle = 0.0;
                leg.release_rot_vel = 0.0;
                leg.state = FootLockRuntimeState::Locked;
                leg.lock_alpha = 1.0;
            }
        }

        if leg.state == FootLockRuntimeState::Locked {
            let ball_to_foot_world = fk_foot_world_pos - fk_ball_world_pos;
            let mut desired_foot_world_pos = if use_ball_pivot {
                leg.lock_world_pos + ball_to_foot_world
            } else {
                leg.lock_world_pos
            };

            let mut dx = desired_foot_world_pos.x - fk_foot_world_pos.x;
            let mut dz = desired_foot_world_pos.z - fk_foot_world_pos.z;
            let mut dy = (desired_foot_world_pos.y - fk_foot_world_pos.y).abs();
            let mut horiz_dist = dx.hypot(dz);

            // Gentle edge soft-drag in [78%, 100%] of unplant_radius
            let soft_drag_start = unplant_radius * 0.78;
            if horiz_dist > soft_drag_start && horiz_dist <= unplant_radius && dt > 0.0 {
                let edge_ratio =
                    (horiz_dist - soft_drag_start) / (unplant_radius - soft_drag_start).max(1e-4);
                let drag_alpha = 1.0 - (-edge_ratio * edge_ratio * 10.0 * dt).exp();
                leg.lock_world_pos.x += (fk_pivot_world_pos.x - leg.lock_world_pos.x) * drag_alpha;
                leg.lock_world_pos.z += (fk_pivot_world_pos.z - leg.lock_world_pos.z) * drag_alpha;
                desired_foot_world_pos = if use_ball_pivot {
                    leg.lock_world_pos + ball_to_foot_world
                } else {
                    leg.lock_world_pos
                };
                dx = desired_foot_world_pos.x - fk_foot_world_pos.x;
                dz = desired_foot_world_pos.z - fk_foot_world_pos.z;
                dy = (desired_foot_world_pos.y - fk_foot_world_pos.y).abs();
                horiz_dist = dx.hypot(dz);
            }

            let locked_comp_pos = inv_char_world_mat.transform_point3(desired_foot_world_pos);
            let cur_comp_offset = locked_comp_pos - fk_foot_comp_pos;
            if leg.has_prev_comp_offset && dt > 1e-5 {
                let mut frame_vel = (cur_comp_offset - leg.prev_comp_offset) / dt;
                let spd = frame_vel.length();
                if spd > 4.5 {
                    frame_vel *= 4.5 / spd;
                }
                let vel_smooth = 1.0 - (-20.0 * dt).exp();
                leg.comp_offset_vel = leg.comp_offset_vel.lerp(frame_vel, vel_smooth);
            }
            leg.prev_comp_offset = cur_comp_offset;
            leg.has_prev_comp_offset = true;

            let rot_diff = if lock_rotation {
                leg.lock_world_quat.angle_between(fk_foot_world_quat)
            } else {
                0.0
            };

            let safety_unplant = horiz_dist > unplant_radius
                || dy > unplant_radius * 1.15
                || (lock_rotation && rot_diff > unplant_angle_rad);

            if !want_lock || safety_unplant {
                leg.release_offset_comp_pos = cur_comp_offset;
                leg.release_vel_comp_pos = leg.comp_offset_vel;

                if lock_rotation {
                    let locked_comp_quat = (inv_char_world_quat * leg.lock_world_quat).normalize();
                    let mut dq = (locked_comp_quat * fk_foot_comp_quat.inverse()).normalize();
                    if dq.w < 0.0 {
                        dq = -dq;
                    }
                    let sin_half = (dq.x * dq.x + dq.y * dq.y + dq.z * dq.z).sqrt();
                    if sin_half > 1e-5 {
                        leg.release_rot_axis = Vec3::new(dq.x, dq.y, dq.z) / sin_half;
                        leg.release_rot_angle = 2.0 * sin_half.atan2(dq.w);
                    } else {
                        leg.release_rot_axis = Vec3::Y;
                        leg.release_rot_angle = 0.0;
                    }
                    leg.release_rot_vel = 0.0;
                } else {
                    leg.release_rot_angle = 0.0;
                    leg.release_rot_vel = 0.0;
                }

                if safety_unplant {
                    leg.blocked_until_uncontact = true;
                }
                leg.state = FootLockRuntimeState::Releasing;
            } else {
                if dt > 0.0 {
                    leg.active_weight += (1.0 - leg.active_weight) * (1.0 - (-32.0 * dt).exp());
                } else {
                    leg.active_weight = 1.0;
                }

                target.has_target = true;
                target.target_world_pos = desired_foot_world_pos;
                target.target_comp_pos = locked_comp_pos;
                target.lock_anchor_world_pos = leg.lock_world_pos;

                if lock_rotation {
                    target.has_target_rotation = true;
                    target.target_world_quat = leg.lock_world_quat;
                    target.target_comp_quat =
                        (inv_char_world_quat * leg.lock_world_quat).normalize();
                }

                target.ik_weight = target.ik_weight.max(lock_weight * leg.active_weight);
                target.lock_alpha = leg.active_weight;
                target.lock_state = FootLockRuntimeState::Locked;
                target.offset_distance = horiz_dist;
                return;
            }
        }

        if leg.state == FootLockRuntimeState::Releasing {
            if dt > 0.0 {
                let omega = 4.2 / p.release_duration.max(0.03);
                step_critically_damped_vec3(
                    &mut leg.release_offset_comp_pos,
                    &mut leg.release_vel_comp_pos,
                    omega,
                    dt,
                );
                if leg.release_rot_angle.abs() > 1e-4 || leg.release_rot_vel.abs() > 1e-4 {
                    let (next_ang, next_vel) = step_critically_damped_scalar(
                        leg.release_rot_angle,
                        leg.release_rot_vel,
                        omega * 1.15,
                        dt,
                    );
                    leg.release_rot_angle = next_ang;
                    leg.release_rot_vel = next_vel;
                }
            }

            let pos_len = leg.release_offset_comp_pos.length();
            let vel_len = leg.release_vel_comp_pos.length();
            let rot_ang = leg.release_rot_angle.abs();

            if pos_len < 0.002 && vel_len < 0.02 && rot_ang < 0.008 {
                leg.release_offset_comp_pos = Vec3::ZERO;
                leg.release_vel_comp_pos = Vec3::ZERO;
                leg.release_rot_angle = 0.0;
                leg.release_rot_vel = 0.0;
                leg.active_weight = 0.0;
                leg.blocked_until_uncontact = false;
                leg.state = FootLockRuntimeState::Free;
                leg.lock_alpha = 0.0;
                target.lock_state = FootLockRuntimeState::Free;
                target.lock_alpha = 0.0;
                target.offset_distance = 0.0;
                return;
            }

            let pos_factor = (pos_len / 0.025).clamp(0.0, 1.0);
            let rot_factor = (rot_ang / 0.08).clamp(0.0, 1.0);
            let residual_factor = pos_factor.max(rot_factor);
            let smooth_weight = residual_factor * residual_factor * (3.0 - 2.0 * residual_factor);
            leg.active_weight = leg.active_weight.min(smooth_weight.max(0.05));

            leg.lock_alpha = (pos_len / (unplant_radius * 0.45).max(0.05))
                .max(rot_ang / 0.5)
                .clamp(0.04, 1.0);

            target.has_target = true;
            target.target_comp_pos = fk_foot_comp_pos + leg.release_offset_comp_pos;
            target.target_world_pos = char_world_mat.transform_point3(target.target_comp_pos);
            target.lock_anchor_world_pos = target.target_world_pos;

            if rot_ang > 0.004 {
                target.has_target_rotation = true;
                let sq = Quat::from_axis_angle(leg.release_rot_axis, leg.release_rot_angle);
                target.target_comp_quat = (sq * fk_foot_comp_quat).normalize();
                target.target_world_quat = (ctx.char_world_quat * target.target_comp_quat).normalize();
            }

            target.ik_weight = target.ik_weight.max(lock_weight * smooth_weight);
            target.lock_alpha = leg.lock_alpha;
            target.lock_state = FootLockRuntimeState::Releasing;
            target.offset_distance = pos_len;
            return;
        }

        target.lock_state = FootLockRuntimeState::Free;
        target.lock_alpha = 0.0;
        target.offset_distance = 0.0;
    }
}

// ===========================================================================
// GroundFootIkState (Pelvis Drop Compensation + Terrain Slope Alignment)
// ===========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GroundFootIkParams {
    pub ray_start_offset: f32,
    pub ray_length: f32,
    pub max_foot_offset: f32,
    pub foot_smooth_speed: f32,
    pub pelvis_smooth_speed: f32,
    pub disable_pelvis_curve: String,
    pub align_foot_to_slope: bool,
    pub weight: f32,
}

impl Default for GroundFootIkParams {
    fn default() -> Self {
        Self {
            ray_start_offset: 0.9,
            ray_length: 1.45,
            max_foot_offset: 0.38,
            foot_smooth_speed: 18.0,
            pelvis_smooth_speed: 14.0,
            disable_pelvis_curve: "disablepelvisadjustment".to_string(),
            align_foot_to_slope: true,
            weight: 1.0,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct GroundProbeHit {
    pub hit_point: Vec3,
    pub hit_normal: Vec3,
}

#[derive(Debug, Clone)]
pub struct GroundFootIkState {
    pub params: GroundFootIkParams,
    pub smoothed_pelvis_offset_y: f32,
    pub smoothed_foot_offset_l: f32,
    pub smoothed_foot_offset_r: f32,
}

impl Default for GroundFootIkState {
    fn default() -> Self {
        Self {
            params: GroundFootIkParams::default(),
            smoothed_pelvis_offset_y: 0.0,
            smoothed_foot_offset_l: 0.0,
            smoothed_foot_offset_r: 0.0,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct GroundFootIkEvalContext {
    pub dt: f32,
    pub char_world_pos: Vec3,
    pub char_world_quat: Quat,
    pub is_grounded: bool,
    pub allow_foot_ik: bool,
    pub sole_height: f32,
    pub foot_l: usize,
    pub foot_r: usize,
    pub disable_pelvis_curve: Option<f32>,
    pub left_weight_curve: Option<f32>,
    pub right_weight_curve: Option<f32>,
    pub left_disable_curve: Option<f32>,
    pub right_disable_curve: Option<f32>,
}

impl GroundFootIkState {
    pub fn with_params(params: GroundFootIkParams) -> Self {
        Self {
            params,
            ..Self::default()
        }
    }

    pub fn reset(&mut self) {
        self.smoothed_pelvis_offset_y = 0.0;
        self.smoothed_foot_offset_l = 0.0;
        self.smoothed_foot_offset_r = 0.0;
    }

    /// Evaluates terrain probes beneath each foot's locked (or FK) XZ coordinate, computes
    /// smoothed pelvis drop compensation, and updates `left_target` / `right_target` with
    /// slope-aligned normals and non-penetrating heights. Returns `pelvis_offset_y`.
    pub fn evaluate<F>(
        &mut self,
        pose: &Pose,
        ctx: &GroundFootIkEvalContext,
        left_target: &mut FootIkTarget,
        right_target: &mut FootIkTarget,
        mut raycast_down: F,
    ) -> f32
    where
        F: FnMut(Vec3, f32) -> Option<GroundProbeHit>,
    {
        let dt = if ctx.dt > 0.0 { ctx.dt } else { 1.0 / 60.0 };
        if !ctx.allow_foot_ik || !ctx.is_grounded {
            if ctx.dt > 0.0 {
                let decay = (-12.0 * ctx.dt).exp();
                self.smoothed_pelvis_offset_y *= decay;
                self.smoothed_foot_offset_l *= decay;
                self.smoothed_foot_offset_r *= decay;
            }
            return self.smoothed_pelvis_offset_y;
        }

        let char_world_mat = Mat4::from_rotation_translation(ctx.char_world_quat, ctx.char_world_pos);
        let inv_char_world_mat = char_world_mat.inverse();
        let inv_char_world_quat = ctx.char_world_quat.inverse();
        let p = &self.params;

        let mut probe_side = |foot_idx: usize, target: &FootIkTarget| -> (bool, f32, f32, Vec3, f32) {
            let fk_comp = pose.component_position(foot_idx);
            let fk_world = char_world_mat.transform_point3(fk_comp);
            let probe_x = if target.has_target {
                target.target_world_pos.x
            } else {
                fk_world.x
            };
            let probe_z = if target.has_target {
                target.target_world_pos.z
            } else {
                fk_world.z
            };
            let ray_origin = Vec3::new(probe_x, ctx.char_world_pos.y + p.ray_start_offset, probe_z);
            if let Some(hit) = raycast_down(ray_origin, p.ray_length) {
                let delta_y = (hit.hit_point.y - ctx.char_world_pos.y)
                    .clamp(-p.max_foot_offset, p.max_foot_offset);
                (
                    true,
                    delta_y,
                    hit.hit_point.y,
                    hit.hit_normal.normalize_or_zero(),
                    fk_comp.y,
                )
            } else {
                (false, 0.0, ctx.char_world_pos.y, Vec3::Y, fk_comp.y)
            }
        };

        let (hit_l, delta_l, hit_y_l, norm_l, anim_y_l) = probe_side(ctx.foot_l, left_target);
        let (hit_r, delta_r, hit_y_r, norm_r, anim_y_r) = probe_side(ctx.foot_r, right_target);

        if !hit_l && !hit_r {
            return self.smoothed_pelvis_offset_y;
        }

        let foot_smooth = 1.0 - (-p.foot_smooth_speed.max(1.0) * dt).exp();
        self.smoothed_foot_offset_l +=
            ((if hit_l { delta_l } else { 0.0 }) - self.smoothed_foot_offset_l) * foot_smooth;
        self.smoothed_foot_offset_r +=
            ((if hit_r { delta_r } else { 0.0 }) - self.smoothed_foot_offset_r) * foot_smooth;

        let pelvis_disabled = ctx.disable_pelvis_curve.map(|v| v >= 0.5).unwrap_or(false);
        let desired_pelvis_drop = if pelvis_disabled {
            0.0
        } else {
            0.0_f32
                .min(self.smoothed_foot_offset_l)
                .min(self.smoothed_foot_offset_r)
        };
        let pelvis_smooth = 1.0 - (-p.pelvis_smooth_speed.max(1.0) * dt).exp();
        self.smoothed_pelvis_offset_y +=
            (desired_pelvis_drop - self.smoothed_pelvis_offset_y) * pelvis_smooth;

        let apply_ground = |foot_idx: usize,
                            target: &mut FootIkTarget,
                            hit: bool,
                            hit_y: f32,
                            anim_comp_y: f32,
                            smoothed_offset: f32,
                            hit_normal_world: Vec3,
                            curve_weight: Option<f32>,
                            disable_foot: Option<f32>| {
            if !hit {
                return;
            }
            if disable_foot.map(|v| v >= 0.5).unwrap_or(false) {
                return;
            }

            let fk_comp = pose.component_position(foot_idx);
            let fk_world = char_world_mat.transform_point3(fk_comp);

            let height_above_stance = (anim_comp_y - ctx.sole_height).max(0.0);
            let base_w = match curve_weight {
                Some(cw) => cw.clamp(0.0, 1.0),
                None => (1.0 - height_above_stance * 3.2).clamp(0.2, 1.0),
            };
            let ground_weight = base_w * p.weight.clamp(0.0, 1.0);

            let ground_adapted_y = ctx.char_world_pos.y + smoothed_offset + anim_comp_y;
            let min_no_penetrate_y = hit_y + ctx.sole_height * 0.85;

            if target.has_target {
                if smoothed_offset.abs() > 0.004 {
                    let lerped = target.target_world_pos.y
                        + (ground_adapted_y - target.target_world_pos.y) * 0.85;
                    target.target_world_pos.y = lerped.max(min_no_penetrate_y);
                } else if target.target_world_pos.y < min_no_penetrate_y {
                    target.target_world_pos.y = min_no_penetrate_y;
                }
            } else {
                target.has_target = true;
                let desired_y = fk_world.y.max(ground_adapted_y);
                target.target_world_pos = Vec3::new(fk_world.x, desired_y, fk_world.z);
            }

            target.target_comp_pos = inv_char_world_mat.transform_point3(target.target_world_pos);
            target.has_ground_hit = true;
            target.ground_hit_y = hit_y;
            target.ground_delta_y = smoothed_offset;
            target.ground_normal_world = hit_normal_world;
            target.ground_normal_comp = (inv_char_world_quat * hit_normal_world).normalize_or_zero();
            target.align_normal = p.align_foot_to_slope;
            target.ik_weight = target.ik_weight.max(ground_weight);
        };

        apply_ground(
            ctx.foot_l,
            left_target,
            hit_l,
            hit_y_l,
            anim_y_l,
            self.smoothed_foot_offset_l,
            norm_l,
            ctx.left_weight_curve,
            ctx.left_disable_curve,
        );
        apply_ground(
            ctx.foot_r,
            right_target,
            hit_r,
            hit_y_r,
            anim_y_r,
            self.smoothed_foot_offset_r,
            norm_r,
            ctx.right_weight_curve,
            ctx.right_disable_curve,
        );

        self.smoothed_pelvis_offset_y
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LegIkSolverParams {
    pub soft_extension_start: f32,
    pub max_extension_ratio: f32,
    pub use_dynamic_knee_pole: bool,
    pub weight: f32,
}

impl Default for LegIkSolverParams {
    fn default() -> Self {
        Self {
            soft_extension_start: 0.94,
            max_extension_ratio: 0.996,
            use_dynamic_knee_pole: true,
            weight: 1.0,
        }
    }
}

/// Applies pelvis vertical drop compensation once, then solves both legs using `solve_soft_leg_ik`.
#[allow(clippy::too_many_arguments)]
pub fn apply_leg_ik_pass(
    pose: &mut Pose,
    skeleton: &DojoSkeleton,
    pelvis_idx: Option<usize>,
    pelvis_offset_y: f32,
    left_chain: TwoBoneIkChain,
    right_chain: TwoBoneIkChain,
    left_target: &mut FootIkTarget,
    right_target: &mut FootIkTarget,
    inv_char_world_mat: &Mat4,
    params: &LegIkSolverParams,
) {
    let global_w = params.weight.clamp(0.0, 1.0);
    if global_w <= 1e-4 {
        return;
    }

    // 1) Apply pelvis vertical offset once before leg IK
    if let Some(p_idx) = pelvis_idx {
        if p_idx < pose.bone_count() && pelvis_offset_y.abs() > 1e-4 {
            pose.local_pos[p_idx].y += pelvis_offset_y;
            pose.compute_component_space_from(skeleton, p_idx);
        }
    }

    // 2) Solve each leg from merged FootIkTarget channel
    for (chain, target) in [(left_chain, left_target), (right_chain, right_target)] {
        if !target.has_target || target.ik_weight <= 1e-4 {
            continue;
        }
        // Refresh component target from world target (invariant to pelvis drop)
        target.target_comp_pos = inv_char_world_mat.transform_point3(target.target_world_pos);

        let pole = if params.use_dynamic_knee_pole {
            compute_dynamic_knee_pole(pose, chain.upper_idx, chain.mid_idx, chain.end_idx, Vec3::Z)
        } else {
            Vec3::Z
        };

        solve_soft_leg_ik(
            pose,
            skeleton,
            &SoftLegIkParams {
                upper_bone_idx: chain.upper_idx,
                mid_bone_idx: chain.mid_idx,
                end_bone_idx: chain.end_idx,
                target_comp_pos: target.target_comp_pos,
                pole_comp_dir: pole,
                desired_end_comp_rot: if target.has_target_rotation {
                    Some(target.target_comp_quat)
                } else {
                    None
                },
                end_align_normal_comp: if target.align_normal {
                    Some(target.ground_normal_comp)
                } else {
                    None
                },
                soft_extension_start: params.soft_extension_start,
                max_extension_ratio: params.max_extension_ratio,
                weight: (target.ik_weight * global_w).clamp(0.0, 1.0),
            },
        );
    }
}
