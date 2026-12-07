//! Continuous world-space Root Motion velocity smoother & direction steerer
//! (1:1 port of `RootMotionSteerer.ts`).

use glam::{EulerRot, Quat, Vec3};

#[inline]
fn normalize_angle_rad(mut a: f32) -> f32 {
    use std::f32::consts::{PI, TAU};
    while a > PI {
        a -= TAU;
    }
    while a < -PI {
        a += TAU;
    }
    a
}

#[derive(Debug, Clone)]
pub struct RootMotionSteererConfig {
    /// How strongly grounded moving Root Motion direction aligns toward desired input `[0..1]`.
    pub direction_steering_strength: f32,
    /// Maximum horizontal velocity turn rate (rad/s) at run speed for smooth curved arcs.
    pub max_velocity_turn_rate: f32,
    /// Exponential tracking rate (1/s) for animation speed magnitude during normal playback.
    pub speed_track_rate: f32,
    /// Softened speed tracking rate (1/s) during a Pose Jump transition window.
    pub jump_speed_track_rate: f32,
    /// Exponential vector tracking rate (1/s) during 180-deg pivot reversals or low-speed starts.
    pub pivot_track_rate: f32,
    /// Exponential direction convergence rate (1/s) before `max_velocity_turn_rate` clamping.
    pub direction_track_rate: f32,
    /// Lateral velocity damping `[0..1]` during pivots (0 = strip all sideways drift, 1 = keep raw).
    pub pivot_lateral_retention: f32,
    /// Minimum guaranteed braking deceleration (m/s^2) when player releases input.
    pub min_braking_decel: f32,
    /// Maximum braking deceleration cap (m/s^2) so instant jump-to-idle still eases smoothly.
    pub max_braking_decel: f32,
    /// Constant facing turn rate (rad/s) during starts when clip lacks Root Rotation.
    pub start_facing_turn_rate: f32,
    /// Constant facing turn rate (rad/s) during steady cruising turns when clip lacks Root Rotation.
    pub cruise_facing_turn_rate: f32,
    /// Horizontal air acceleration (m/s^2) when airborne.
    pub air_control_accel: f32,
}

impl Default for RootMotionSteererConfig {
    fn default() -> Self {
        Self {
            direction_steering_strength: 0.94,
            max_velocity_turn_rate: 7.2,
            speed_track_rate: 24.0,
            jump_speed_track_rate: 14.0,
            pivot_track_rate: 14.5,
            direction_track_rate: 16.0,
            pivot_lateral_retention: 0.22,
            min_braking_decel: 8.0,
            max_braking_decel: 34.0,
            start_facing_turn_rate: 4.4,
            cruise_facing_turn_rate: 6.8,
            air_control_accel: 4.5,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct RootMotionSteerInput {
    pub dt: f32,
    pub raw_delta_pos: Vec3,
    pub raw_delta_rot: Quat,
    pub char_quat: Quat,
    pub move_input_dir: Vec3,
    pub is_grounded: bool,
    pub is_pivoting: bool,
    pub did_jump: bool,
    pub jump_blend_time: f32,
    pub target_max_speed: f32,
    /// Optional world yaw (rad) to lock character facing to (Target Lock / Strafe mode).
    pub desired_facing_yaw: Option<f32>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct RootMotionSteerOutput {
    pub world_vel: Vec3,
    pub facing_quat: Quat,
}

/// Preserves authentic animation locomotion speed cadence while guaranteeing C1-smooth
/// trajectory direction across Motion Matching pose jumps, keyboard step turns, stops,
/// pivots, and airborne arcs.
#[derive(Debug, Clone)]
pub struct RootMotionSteerer {
    pub config: RootMotionSteererConfig,
    current_vel: Vec3,
    smoothed_yaw_rate: f32,
    jump_blend_remaining: f32,
}

impl Default for RootMotionSteerer {
    fn default() -> Self {
        Self::with_config(RootMotionSteererConfig::default())
    }
}

impl RootMotionSteerer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_config(config: RootMotionSteererConfig) -> Self {
        Self {
            config,
            current_vel: Vec3::ZERO,
            smoothed_yaw_rate: 0.0,
            jump_blend_remaining: 0.0,
        }
    }

    pub fn reset(&mut self, initial_vel: Option<Vec3>) {
        if let Some(v) = initial_vel {
            self.current_vel = Vec3::new(v.x, 0.0, v.z);
        } else {
            self.current_vel = Vec3::ZERO;
        }
        self.smoothed_yaw_rate = 0.0;
        self.jump_blend_remaining = 0.0;
    }

    #[inline]
    pub fn current_velocity(&self) -> Vec3 {
        self.current_vel
    }

    /// Synchronizes internal horizontal velocity with post-collision physics velocity.
    pub fn sync_world_velocity(&mut self, actual_vel: Vec3) {
        if actual_vel.x.is_finite() && actual_vel.z.is_finite() {
            self.current_vel = Vec3::new(actual_vel.x, 0.0, actual_vel.z);
        }
    }

    /// Computes continuous world horizontal velocity and conflict-free capsule facing
    /// for the current simulation step. Zero allocations.
    pub fn step(&mut self, input: &RootMotionSteerInput) -> RootMotionSteerOutput {
        let dt = input.dt;
        if dt <= 1e-5 {
            return RootMotionSteerOutput {
                world_vel: self.current_vel,
                facing_quat: input.char_quat,
            };
        }

        let cfg = &self.config;
        let inv_dt = 1.0 / dt;

        if input.did_jump {
            let window_sec = (input.jump_blend_time * 0.85).clamp(0.08, 0.22);
            if window_sec > self.jump_blend_remaining {
                self.jump_blend_remaining = window_sec;
            }
        } else if self.jump_blend_remaining > 0.0 {
            self.jump_blend_remaining = (self.jump_blend_remaining - dt).max(0.0);
        }

        // 1) Decode raw animation Root Motion velocity & yaw rate in world space
        let mut raw_world_vel = (input.char_quat * input.raw_delta_pos) * inv_dt;
        raw_world_vel.y = 0.0;
        let rm_speed = raw_world_vel.x.hypot(raw_world_vel.z);

        let (raw_yaw_delta, _, _) = input.raw_delta_rot.to_euler(EulerRot::YXZ);
        let raw_yaw_rate = (raw_yaw_delta * inv_dt).clamp(-12.0, 12.0);
        let yaw_rate_alpha = 1.0 - (-14.0 * dt).exp();
        self.smoothed_yaw_rate += (raw_yaw_rate - self.smoothed_yaw_rate) * yaw_rate_alpha;

        let prev_speed = self.current_vel.x.hypot(self.current_vel.z);
        let has_prev_dir = prev_speed > 0.08;
        let prev_dir_x = if has_prev_dir {
            self.current_vel.x / prev_speed
        } else {
            0.0
        };
        let prev_dir_z = if has_prev_dir {
            self.current_vel.z / prev_speed
        } else {
            1.0
        };

        let input_len = input.move_input_dir.x.hypot(input.move_input_dir.z).min(1.0);
        let has_input = input_len > 0.01;
        let in_dir_x = if has_input {
            input.move_input_dir.x / input_len
        } else {
            0.0
        };
        let in_dir_z = if has_input {
            input.move_input_dir.z / input_len
        } else {
            0.0
        };

        let mut reversing = false;

        // 2) Construct steered target horizontal velocity by movement regime
        let target_vel = if !input.is_grounded {
            let mut tv = self.current_vel;
            if has_input {
                let max_air_speed = prev_speed.max(input.target_max_speed);
                tv.x += in_dir_x * cfg.air_control_accel * input_len * dt;
                tv.z += in_dir_z * cfg.air_control_accel * input_len * dt;
                let air_spd = tv.x.hypot(tv.z);
                if air_spd > max_air_speed && air_spd > 1e-4 {
                    let s = max_air_speed / air_spd;
                    tv.x *= s;
                    tv.z *= s;
                }
            }
            tv
        } else if has_input {
            let dot_prev_in = if has_prev_dir {
                prev_dir_x * in_dir_x + prev_dir_z * in_dir_z
            } else {
                1.0
            };
            reversing = input.is_pivoting || (prev_speed > 0.6 && dot_prev_in <= -0.35);

            if reversing {
                let v_along = raw_world_vel.x * in_dir_x + raw_world_vel.z * in_dir_z;
                let lat_x = raw_world_vel.x - v_along * in_dir_x;
                let lat_z = raw_world_vel.z - v_along * in_dir_z;
                Vec3::new(
                    v_along * in_dir_x + lat_x * cfg.pivot_lateral_retention,
                    0.0,
                    v_along * in_dir_z + lat_z * cfg.pivot_lateral_retention,
                )
            } else if rm_speed > 0.025 {
                let rm_dir_x = raw_world_vel.x / rm_speed;
                let rm_dir_z = raw_world_vel.z / rm_speed;
                let dot_rm_in = rm_dir_x * in_dir_x + rm_dir_z * in_dir_z;

                if dot_rm_in <= 0.1 || cfg.direction_steering_strength >= 0.999 {
                    Vec3::new(in_dir_x * rm_speed, 0.0, in_dir_z * rm_speed)
                } else {
                    let rm_angle = rm_dir_x.atan2(rm_dir_z);
                    let in_angle = in_dir_x.atan2(in_dir_z);
                    let steered_angle = rm_angle
                        + normalize_angle_rad(in_angle - rm_angle)
                            * cfg.direction_steering_strength;
                    Vec3::new(
                        steered_angle.sin() * rm_speed,
                        0.0,
                        steered_angle.cos() * rm_speed,
                    )
                }
            } else {
                Vec3::ZERO
            }
        } else if rm_speed <= 0.02 {
            Vec3::ZERO
        } else if prev_speed > 0.14 {
            Vec3::new(prev_dir_x * rm_speed, 0.0, prev_dir_z * rm_speed)
        } else {
            raw_world_vel
        };

        // 3) Advance continuous velocity state
        let target_speed = target_vel.x.hypot(target_vel.z);
        let in_jump_window = self.jump_blend_remaining > 0.0;
        let eff_speed_rate = if in_jump_window {
            cfg.jump_speed_track_rate
        } else {
            cfg.speed_track_rate
        };

        if !input.is_grounded {
            self.current_vel = target_vel;
        } else if !has_input {
            // Crisp, monotonic braking with zero exponential lag
            if prev_speed <= 0.08 && rm_speed <= 0.12 {
                self.current_vel = Vec3::ZERO;
            } else if prev_speed > 0.08 {
                let capped_rm_speed = prev_speed.min(rm_speed);
                let min_allowed_next = (prev_speed - cfg.max_braking_decel * dt).max(0.0);
                let max_allowed_next = (prev_speed - cfg.min_braking_decel * dt).max(0.0);
                let next_speed = capped_rm_speed.clamp(min_allowed_next, max_allowed_next);
                if next_speed < 0.06 && rm_speed < 0.12 {
                    self.current_vel = Vec3::ZERO;
                } else {
                    self.current_vel =
                        Vec3::new(prev_dir_x * next_speed, 0.0, prev_dir_z * next_speed);
                }
            } else {
                let alpha = 1.0 - (-cfg.speed_track_rate * dt).exp();
                self.current_vel = self.current_vel.lerp(target_vel, alpha);
                self.current_vel.y = 0.0;
                if self.current_vel.length_squared() < 0.0004 {
                    self.current_vel = Vec3::ZERO;
                }
            }
        } else if !reversing && prev_speed > 0.18 && target_speed > 0.18 {
            let prev_angle = self.current_vel.x.atan2(self.current_vel.z);
            let target_angle = target_vel.x.atan2(target_vel.z);
            let angle_diff = normalize_angle_rad(target_angle - prev_angle);

            let speed_turn_scale = (1.15 - (prev_speed / 7.5) * 0.35).clamp(0.72, 1.2);
            let max_angle_step = cfg.max_velocity_turn_rate * speed_turn_scale * dt;
            let desired_step = angle_diff * (1.0 - (-cfg.direction_track_rate * dt).exp());
            let angle_step = desired_step.clamp(-max_angle_step, max_angle_step);
            let next_angle = prev_angle + angle_step;

            let speed_alpha = 1.0 - (-eff_speed_rate * dt).exp();
            let next_speed = prev_speed + (target_speed - prev_speed) * speed_alpha;

            self.current_vel = Vec3::new(
                next_angle.sin() * next_speed,
                0.0,
                next_angle.cos() * next_speed,
            );
        } else {
            let vec_rate = if reversing {
                cfg.pivot_track_rate
            } else if in_jump_window {
                cfg.jump_speed_track_rate
            } else {
                cfg.speed_track_rate
            };
            let alpha = 1.0 - (-vec_rate * dt).exp();
            self.current_vel = self.current_vel.lerp(target_vel, alpha);
            self.current_vel.y = 0.0;
            if target_speed < 0.01 && self.current_vel.length_squared() < 0.0004 {
                self.current_vel = Vec3::ZERO;
            }
        }

        // 4) Compute Root-Rotation-first capsule facing
        let fwd = input.char_quat * Vec3::Z;
        let cur_yaw = fwd.x.atan2(fwd.z);
        let applied_speed = self.current_vel.x.hypot(self.current_vel.z);

        let clip_has_root_rotation =
            raw_yaw_rate.abs() > 0.25 || self.smoothed_yaw_rate.abs() > 0.35;
        let active_clip_yaw_rate = if in_jump_window {
            self.smoothed_yaw_rate
        } else {
            raw_yaw_rate
        };

        let next_yaw = if let Some(desired_yaw) = input.desired_facing_yaw.filter(|v| v.is_finite())
        {
            let yaw_diff = normalize_angle_rad(desired_yaw - cur_yaw);
            let alpha = 1.0 - (-16.0 * dt).exp();
            cur_yaw + yaw_diff * alpha
        } else if input.is_grounded && reversing && has_input {
            let input_yaw = in_dir_x.atan2(in_dir_z);
            let after_clip_yaw = cur_yaw + active_clip_yaw_rate * dt;
            let rem_diff = normalize_angle_rad(input_yaw - after_clip_yaw);
            let max_assist = 2.6 * dt;
            after_clip_yaw + rem_diff.clamp(-max_assist, max_assist)
        } else if has_input {
            let target_yaw = if applied_speed > 0.4 {
                self.current_vel.x.atan2(self.current_vel.z)
            } else {
                in_dir_x.atan2(in_dir_z)
            };
            let cur_diff = normalize_angle_rad(target_yaw - cur_yaw);

            if clip_has_root_rotation {
                let after_clip_yaw = cur_yaw + active_clip_yaw_rate * dt;
                let rem_diff = normalize_angle_rad(target_yaw - after_clip_yaw);
                let clip_helps = active_clip_yaw_rate * cur_diff > 0.0;
                let max_residual = if clip_helps { 1.0 } else { 2.5 } * dt;
                after_clip_yaw + rem_diff.clamp(-max_residual, max_residual)
            } else {
                let turn_rate = if applied_speed > 2.2 {
                    cfg.cruise_facing_turn_rate
                } else {
                    cfg.start_facing_turn_rate
                };
                let max_step = turn_rate * dt;
                cur_yaw + cur_diff.clamp(-max_step, max_step)
            }
        } else if applied_speed > 0.15 {
            let travel_yaw = self.current_vel.x.atan2(self.current_vel.z);
            let yaw_diff = normalize_angle_rad(travel_yaw - cur_yaw);
            let max_step = 3.5 * dt;
            cur_yaw + yaw_diff.clamp(-max_step, max_step)
        } else {
            cur_yaw + active_clip_yaw_rate * dt
        };

        RootMotionSteerOutput {
            world_vel: self.current_vel,
            facing_quat: Quat::from_axis_angle(Vec3::Y, next_yaw),
        }
    }
}
