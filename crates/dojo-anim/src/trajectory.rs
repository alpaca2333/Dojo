//! Character movement trajectory history + future ground/air prediction
//! (1:1 port of UE 5.8 `FPoseSearchTrajectoryData` / Dojo `TrajectoryPredictor.ts`).

use glam::{Quat, Vec3};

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

#[derive(Debug, Clone, Copy)]
pub struct TransformTrajectorySample {
    pub position: Vec3,
    pub facing: Quat,
    pub accumulated_seconds: f32,
}

impl Default for TransformTrajectorySample {
    fn default() -> Self {
        Self {
            position: Vec3::ZERO,
            facing: Quat::IDENTITY,
            accumulated_seconds: 0.0,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct TransformTrajectory {
    pub samples: Vec<TransformTrajectorySample>,
}

/// Trajectory prediction parameters calibrated directly to GASP `.danim` Root Motion curves.
#[derive(Debug, Clone)]
pub struct TrajectoryPredictorConfig {
    pub history_count: usize,
    pub history_sample_interval: f32,
    pub prediction_count: usize,
    pub prediction_sample_interval: f32,
    pub max_walk_speed: f32,
    pub max_run_speed: f32,
    pub acceleration: f32,
    pub ground_friction: f32,
    pub braking_deceleration: f32,
    pub braking_friction: f32,
    pub rotate_towards_movement_speed: f32,
    pub bend_velocity_towards_acceleration: f32,
    /// Max controller/camera yaw rate (rad/s) projected into future curved arcs.
    pub max_controller_yaw_rate: f32,
}

impl Default for TrajectoryPredictorConfig {
    fn default() -> Self {
        Self {
            history_count: 10,
            history_sample_interval: 0.04,
            prediction_count: 12,
            prediction_sample_interval: 0.10,
            max_walk_speed: 2.0,
            max_run_speed: 5.0,
            acceleration: 6.8,
            ground_friction: 5.0,
            braking_deceleration: 17.5,
            braking_friction: 0.8,
            rotate_towards_movement_speed: 4.4,
            bend_velocity_towards_acceleration: 0.0,
            max_controller_yaw_rate: 110.0_f32.to_radians(),
        }
    }
}

/// Character movement trajectory history + future ground/air prediction.
#[derive(Debug, Clone)]
pub struct TrajectoryPredictor {
    pub config: TrajectoryPredictorConfig,
    pub trajectory: TransformTrajectory,
    // Legacy compatibility fields mirrored from config
    pub acceleration: f32,
    pub braking_decel: f32,
    pub ground_friction: f32,

    history_timer: f32,
    initialized: bool,
    has_last_controller_yaw: bool,
    last_controller_yaw: f32,
    smoothed_controller_yaw_rate: f32,
}

impl Default for TrajectoryPredictor {
    fn default() -> Self {
        Self::with_config(TrajectoryPredictorConfig::default())
    }
}

impl TrajectoryPredictor {
    pub fn with_config(config: TrajectoryPredictorConfig) -> Self {
        let acceleration = config.acceleration;
        let braking_decel = config.braking_deceleration;
        let ground_friction = config.ground_friction;
        Self {
            config,
            trajectory: TransformTrajectory::default(),
            acceleration,
            braking_decel,
            ground_friction,
            history_timer: 0.0,
            initialized: false,
            has_last_controller_yaw: false,
            last_controller_yaw: 0.0,
            smoothed_controller_yaw_rate: 0.0,
        }
    }

    pub fn reset(&mut self, position: Vec3, facing: Quat) {
        let h_count = self.config.history_count;
        let p_count = self.config.prediction_count;
        let total = h_count + 1 + p_count;
        let f_norm = facing.normalize();

        self.trajectory.samples.clear();
        self.trajectory.samples.reserve(total);
        for i in 0..total {
            let t = if i < h_count {
                (i as f32 - h_count as f32) * self.config.history_sample_interval
            } else if i == h_count {
                0.0
            } else {
                (i as f32 - h_count as f32) * self.config.prediction_sample_interval
            };
            self.trajectory.samples.push(TransformTrajectorySample {
                position,
                facing: f_norm,
                accumulated_seconds: t,
            });
        }
        self.history_timer = 0.0;
        self.has_last_controller_yaw = false;
        self.smoothed_controller_yaw_rate = 0.0;
        self.initialized = true;
    }

    #[inline]
    pub fn get_controller_yaw_rate(&self) -> f32 {
        self.smoothed_controller_yaw_rate
    }

    /// Advances history ring and simulates future movement trajectory based on live
    /// character state, player movement intent, controller yaw rate, and airborne gravity.
    #[allow(clippy::too_many_arguments)]
    pub fn update(
        &mut self,
        dt: f32,
        current_pos: Vec3,
        current_facing: Quat,
        current_velocity: Vec3,
        desired_input_dir: Vec3,
        is_sprinting: bool,
        target_max_speed: Option<f32>,
        controller_yaw_rad: Option<f32>,
        is_grounded: bool,
        desired_facing_yaw_rad: Option<f32>,
    ) {
        if !self.initialized {
            self.reset(current_pos, current_facing);
        }

        let h_count = self.config.history_count;
        let p_count = self.config.prediction_count;

        // 0) Update Controller Yaw Rate
        if let Some(ctrl_yaw) = controller_yaw_rad.filter(|v| v.is_finite()) {
            if self.has_last_controller_yaw && dt > 1e-4 {
                let delta_yaw = normalize_angle_rad(ctrl_yaw - self.last_controller_yaw);
                let max_rate = self.config.max_controller_yaw_rate;
                let raw_rate = (delta_yaw / dt).clamp(-max_rate, max_rate);
                let alpha = 1.0 - (-16.0 * dt).exp();
                self.smoothed_controller_yaw_rate +=
                    (raw_rate - self.smoothed_controller_yaw_rate) * alpha;
                if self.smoothed_controller_yaw_rate.abs() < 0.01 {
                    self.smoothed_controller_yaw_rate = 0.0;
                }
            }
            self.last_controller_yaw = ctrl_yaw;
            self.has_last_controller_yaw = true;
        } else if dt > 0.0 {
            self.smoothed_controller_yaw_rate *= (-16.0 * dt).exp();
        }

        // 1) Update History Samples (0 .. h_count - 1)
        if dt > 0.0 && h_count > 0 {
            for s in &mut self.trajectory.samples[..h_count] {
                s.accumulated_seconds -= dt;
            }
            self.history_timer += dt;
            if self.history_timer >= self.config.history_sample_interval {
                for i in 0..(h_count - 1) {
                    self.trajectory.samples[i] = self.trajectory.samples[i + 1];
                }
                let prev_cur = self.trajectory.samples[h_count];
                self.trajectory.samples[h_count - 1] = TransformTrajectorySample {
                    position: prev_cur.position,
                    facing: prev_cur.facing,
                    accumulated_seconds: -dt,
                };
                self.history_timer = 0.0;
            }
        }

        // 2) Update Current Sample (index h_count, t = 0)
        self.trajectory.samples[h_count] = TransformTrajectorySample {
            position: current_pos,
            facing: current_facing.normalize(),
            accumulated_seconds: 0.0,
        };

        // 3) Compute target acceleration from player input
        let input_mag = desired_input_dir.length().min(1.0);
        let max_speed = target_max_speed.unwrap_or(if is_sprinting {
            self.config.max_run_speed
        } else {
            self.config.max_walk_speed
        });
        let mut acc = if input_mag > 0.01 {
            let mut a =
                desired_input_dir * ((self.config.acceleration / input_mag.max(1e-4)) * input_mag);
            a.y = 0.0;
            a
        } else {
            Vec3::ZERO
        };

        // 4) Simulate Future Ground / Air Movement Prediction
        let mut pos = current_pos;
        let mut vel = if is_grounded {
            Vec3::new(current_velocity.x, 0.0, current_velocity.z)
        } else {
            current_velocity
        };
        let mut facing = current_facing.normalize();

        if is_grounded
            && self.config.bend_velocity_towards_acceleration > 0.0
            && acc.length_squared() > 1e-4
        {
            let speed = vel.length();
            if speed > 0.05 {
                let acc_dir = acc.normalize();
                let bend = self.config.bend_velocity_towards_acceleration.clamp(0.0, 1.0);
                vel = vel.normalize().lerp(acc_dir, bend).normalize_or_zero() * speed;
            }
        }

        let sub_steps = 2usize;
        let step_dt = self.config.prediction_sample_interval / sub_steps as f32;
        let base_yaw_rate = self.smoothed_controller_yaw_rate;
        let locked_facing = desired_facing_yaw_rad.filter(|v| v.is_finite());
        let mut pred_target_facing_yaw = locked_facing.unwrap_or(0.0);
        let mut sim_time = 0.0_f32;

        for i in 1..=p_count {
            for _ in 0..sub_steps {
                sim_time += step_dt;

                if is_grounded {
                    // Rotate desired acceleration & facing by controller yaw rate (curved arc)
                    if base_yaw_rate.abs() > 1e-4 {
                        let step_yaw = base_yaw_rate * (-0.35 * sim_time).exp() * step_dt;
                        let step_yaw_quat = Quat::from_axis_angle(Vec3::Y, step_yaw);
                        if acc.length_squared() > 1e-6 {
                            acc = step_yaw_quat * acc;
                        }
                        if locked_facing.is_some() {
                            pred_target_facing_yaw =
                                normalize_angle_rad(pred_target_facing_yaw + step_yaw);
                        } else {
                            facing = (step_yaw_quat * facing).normalize();
                        }
                    }

                    let vel_before = vel;
                    self.step_ground_prediction(step_dt, &mut vel, acc, max_speed);
                    // Trapezoidal integration
                    pos += vel_before * (0.5 * step_dt) + vel * (0.5 * step_dt);

                    if locked_facing.is_some() {
                        let fwd = facing * Vec3::Z;
                        let cur_yaw = fwd.x.atan2(fwd.z);
                        let diff = normalize_angle_rad(pred_target_facing_yaw - cur_yaw);
                        let max_step = 12.0 * step_dt;
                        let next_yaw = cur_yaw + diff.clamp(-max_step, max_step);
                        facing = Quat::from_axis_angle(Vec3::Y, next_yaw);
                    } else {
                        let steer_vec = if acc.length_squared() > 1e-4 { acc } else { vel };
                        let steer_sq = steer_vec.x * steer_vec.x + steer_vec.z * steer_vec.z;
                        if steer_sq > 0.01 {
                            let fwd = facing * Vec3::Z;
                            let cur_yaw = fwd.x.atan2(fwd.z);
                            let target_yaw = steer_vec.x.atan2(steer_vec.z);
                            let diff = normalize_angle_rad(target_yaw - cur_yaw);
                            let max_step = self.config.rotate_towards_movement_speed * step_dt;
                            let next_yaw = cur_yaw + diff.clamp(-max_step, max_step);
                            facing = Quat::from_axis_angle(Vec3::Y, next_yaw);
                        }
                    }
                } else {
                    // Pure ballistic air prediction for 3D Jump schema (-16.0 m/s^2 gravity)
                    vel.y += -16.0 * step_dt;
                    pos += vel * step_dt;
                    if locked_facing.is_some() {
                        if base_yaw_rate.abs() > 1e-4 {
                            let step_yaw = base_yaw_rate * (-0.35 * sim_time).exp() * step_dt;
                            pred_target_facing_yaw =
                                normalize_angle_rad(pred_target_facing_yaw + step_yaw);
                        }
                        let fwd = facing * Vec3::Z;
                        let cur_yaw = fwd.x.atan2(fwd.z);
                        let diff = normalize_angle_rad(pred_target_facing_yaw - cur_yaw);
                        let max_step = 12.0 * step_dt;
                        let next_yaw = cur_yaw + diff.clamp(-max_step, max_step);
                        facing = Quat::from_axis_angle(Vec3::Y, next_yaw);
                    }
                }
            }

            self.trajectory.samples[h_count + i] = TransformTrajectorySample {
                position: pos,
                facing,
                accumulated_seconds: (i as f32) * self.config.prediction_sample_interval,
            };
        }
    }

    /// Direct port of UE 5.8 `FPoseSearchTrajectoryData::StepCharacterMovementGroundPrediction`.
    fn step_ground_prediction(&self, dt: f32, vel: &mut Vec3, acc: Vec3, max_speed: f32) {
        let cfg = &self.config;
        if acc.length_squared() < 1e-6 {
            if vel.length_squared() < 1e-6 {
                *vel = Vec3::ZERO;
                return;
            }
            let prev_vel = *vel;
            let speed = vel.length();
            let rev_accel = *vel * (-cfg.braking_deceleration / speed.max(1e-5));

            let mut remaining = dt;
            let max_sub_step = 1.0 / 30.0;
            while remaining > 1e-5 {
                let sub = if remaining > max_sub_step {
                    max_sub_step.min(remaining * 0.5)
                } else {
                    remaining
                };
                remaining -= sub;
                vel.x += (-cfg.braking_friction * vel.x + rev_accel.x) * sub;
                vel.z += (-cfg.braking_friction * vel.z + rev_accel.z) * sub;
                if vel.dot(prev_vel) <= 0.0 {
                    *vel = Vec3::ZERO;
                    return;
                }
            }
            if vel.length_squared() < 0.0004 {
                *vel = Vec3::ZERO;
            }
        } else {
            let vel_size = vel.length();
            let acc_dir = acc.normalize();
            let friction_factor = (dt * cfg.ground_friction).min(1.0);
            vel.x -= (vel.x - acc_dir.x * vel_size) * friction_factor;
            vel.z -= (vel.z - acc_dir.z * vel_size) * friction_factor;

            vel.x += acc.x * dt;
            vel.z += acc.z * dt;
            let next_len = vel.x.hypot(vel.z);
            if next_len > max_speed {
                let scale = max_speed / next_len;
                vel.x *= scale;
                vel.z *= scale;
            }
        }
    }

    /// Samples interpolated (or extrapolated) world position and facing at `time` seconds.
    pub fn get_sample_at_time(&self, time: f32, extrapolate: bool) -> (Vec3, Quat) {
        let samples = &self.trajectory.samples;
        let n = samples.len();
        if n == 0 {
            return (Vec3::ZERO, Quat::IDENTITY);
        }
        if n == 1 {
            return (samples[0].position, samples[0].facing);
        }

        if time <= samples[0].accumulated_seconds {
            if extrapolate && n >= 2 {
                let s0 = samples[0];
                let s1 = samples[1];
                let span = s1.accumulated_seconds - s0.accumulated_seconds;
                if span > 1e-5 {
                    let dt = time - s0.accumulated_seconds;
                    let pos = s0.position + (s1.position - s0.position) * (dt / span);
                    return (pos, s0.facing);
                }
            }
            return (samples[0].position, samples[0].facing);
        }

        let last = samples[n - 1];
        if time >= last.accumulated_seconds {
            if extrapolate && n >= 2 {
                let s0 = samples[n - 2];
                let s1 = last;
                let span = s1.accumulated_seconds - s0.accumulated_seconds;
                if span > 1e-5 {
                    let dt = time - s1.accumulated_seconds;
                    let pos = s1.position + (s1.position - s0.position) * (dt / span);
                    return (pos, s1.facing);
                }
            }
            return (last.position, last.facing);
        }

        // Binary search for bracketing interval
        let mut lo = 0usize;
        let mut hi = n - 1;
        while lo + 1 < hi {
            let mid = (lo + hi) / 2;
            if samples[mid].accumulated_seconds <= time {
                lo = mid;
            } else {
                hi = mid;
            }
        }

        let s0 = samples[lo];
        let s1 = samples[hi];
        let span = s1.accumulated_seconds - s0.accumulated_seconds;
        let alpha = if span > 1e-5 {
            (time - s0.accumulated_seconds) / span
        } else {
            0.0
        };

        let pos = s0.position.lerp(s1.position, alpha);
        let qa = s0.facing;
        let mut qb = s1.facing;
        if qa.dot(qb) < 0.0 {
            qb = -qb;
        }
        let facing = qa.slerp(qb, alpha).normalize();
        (pos, facing)
    }

    /// Computes finite-difference world linear velocity at `time` seconds.
    pub fn get_velocity_at_time(&self, time: f32, delta: f32) -> Vec3 {
        let d = delta.max(1e-4);
        let t0 = time - d;
        let t1 = time + d;
        let (pa, _) = self.get_sample_at_time(t0, true);
        let (pb, _) = self.get_sample_at_time(t1, true);
        let inv_span = 1.0 / (t1 - t0).max(1e-4);
        (pb - pa) * inv_span
    }

    /// Legacy stateless point forecast: predicts `(position_xz, velocity_xz)` at future `horizon_sec`.
    pub fn predict_point(
        &self,
        mut vel_xz: Vec3,
        desired_dir_xz: Vec3,
        target_speed: f32,
        horizon_sec: f32,
    ) -> (Vec3, Vec3) {
        let steps = ((horizon_sec / (1.0 / 60.0)).ceil() as usize).max(1);
        let dt = horizon_sec / steps as f32;
        let mut pos = Vec3::ZERO;
        let input_len = desired_dir_xz.length().min(1.0);

        for _ in 0..steps {
            if input_len > 0.01 {
                let dir = desired_dir_xz / input_len;
                let cur_spd = vel_xz.length();
                let fric = (dt * self.ground_friction).min(1.0);
                vel_xz -= (vel_xz - dir * cur_spd) * fric;
                vel_xz += dir * (self.acceleration * input_len) * dt;
                let next_spd = vel_xz.length();
                if next_spd > target_speed {
                    vel_xz *= target_speed / next_spd;
                }
            } else {
                let spd = vel_xz.length();
                if spd > 0.01 {
                    let prev = vel_xz;
                    vel_xz += (-self.config.braking_friction * prev
                        - (self.braking_decel * prev / spd))
                        * dt;
                    if vel_xz.dot(prev) <= 0.0 {
                        vel_xz = Vec3::ZERO;
                    }
                } else {
                    vel_xz = Vec3::ZERO;
                }
            }
            pos += vel_xz * dt;
        }

        (pos, vel_xz)
    }
}
