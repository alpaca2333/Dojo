use crate::world::PhysicsWorld;
use glam::{Quat, Vec3};
use rapier3d::{
    control::{CharacterCollision, CharacterLength, KinematicCharacterController},
    prelude::*,
};

// UE CharacterMovementComponent-aligned floor hover & step constants (meters)
const KCC_OFFSET: f32 = 0.01;
const MIN_FLOOR_DIST: f32 = 0.015;
const MAX_FLOOR_DIST: f32 = 0.025;
const TARGET_FLOOR_DIST: f32 = 0.02;
const FLOOR_SWEEP_SHRINK: f32 = 0.015;
const MAX_STEP_HEIGHT: f32 = 0.32;
const MAX_SLOPE_ANGLE_RAD: f32 = std::f32::consts::FRAC_PI_4; // 45 deg
const MIN_WALKABLE_NORMAL_Y: f32 = 0.70710677; // cos(45 deg)
const GRAVITY: f32 = -16.0;

const KCC_BLOCKED_PROGRESS_RATIO: f32 = 0.9;
const MIN_STEP_UP_RISE: f32 = 0.01;
const STEP_TREAD_PROBE_HALF_HEIGHT: f32 = 0.01;
const OVERHANG_TREAD_TOLERANCE: f32 = 0.03;

#[derive(Debug, Clone, Copy, Default)]
pub struct RootMotionDelta {
    pub delta_pos: Vec3,
    pub delta_rot: Quat,
}

#[derive(Debug, Clone, Copy)]
pub struct CharacterControllerWorldMotionOverride {
    pub velocity_xz: Vec3,
    pub facing_quat: Quat,
}

#[derive(Debug, Clone, Copy)]
pub struct CharacterControllerConfig {
    pub capsule_radius: f32,
    pub capsule_half_height: f32,
    pub walk_speed: f32,
    pub run_speed: f32,
    pub jump_speed: f32,
    pub turn_speed: f32,
    /// Horizontal acceleration (m/s^2) in kinematic CMC mode (UE `MaxAcceleration * 0.01`).
    pub acceleration: f32,
    /// Horizontal braking deceleration (m/s^2) in kinematic CMC mode (UE `BrakingDecelerationWalking * 0.01`).
    pub deceleration: f32,
    /// Ground friction redirecting velocity toward input direction (UE `GroundFriction`).
    pub ground_friction: f32,
    /// Separate braking friction applied during deceleration (UE `BrakingFriction * BrakingFrictionFactor`).
    pub braking_friction: f32,
    /// Fixed constant yaw turn rate (deg/s, UE `RotationRate.Yaw`). When `<= 0.0`, uses exponential `turn_speed` slerp.
    pub turn_rate_deg: f32,
}

impl Default for CharacterControllerConfig {
    fn default() -> Self {
        Self {
            capsule_radius: 0.32,
            capsule_half_height: 0.56,
            walk_speed: 1.75,
            run_speed: 4.4,
            jump_speed: 6.6,
            turn_speed: 12.0,
            acceleration: 6.8,
            deceleration: 17.5,
            ground_friction: 5.0,
            braking_friction: 0.8,
            turn_rate_deg: 0.0,
        }
    }
}

/// Faithful native Rust port of `src/engine/physics/CharacterController.ts`:
/// frame-rate independent step-up, dual-mode grounded/falling, flat-base overhang support,
/// and zero speed amplification across 60/90/120/144/240Hz.
pub struct CharacterController {
    pub capsule_radius: f32,
    pub capsule_half_height: f32,
    pub rigid_body: RigidBodyHandle,
    pub collider: ColliderHandle,
    pub kcc: KinematicCharacterController,

    pub position: Vec3,
    pub quaternion: Quat,
    pub velocity: Vec3,
    pub floor_normal: Vec3,

    pub is_grounded: bool,
    pub walk_speed: f32,
    pub run_speed: f32,
    pub jump_speed: f32,
    pub turn_speed: f32,
    pub acceleration: f32,
    pub deceleration: f32,
    pub ground_friction: f32,
    pub braking_friction: f32,
    pub turn_rate_deg: f32,

    vertical_velocity: f32,
    capsule_bottom_y: f32,
    kinematic_horiz_vel: Vec3,
    overhang_tread_y: f32,

    step_up_assist_x: f32,
    step_up_assist_y: f32,
    step_up_assist_z: f32,

    floor_sweep_shape: Capsule,
    step_tread_shape: Cylinder,
    collisions_scratch: Vec<CharacterCollision>,
}

impl CharacterController {
    pub fn new(
        physics: &mut PhysicsWorld,
        entity_id: Option<String>,
        config: CharacterControllerConfig,
    ) -> Self {
        let shrink = FLOOR_SWEEP_SHRINK.min(config.capsule_radius * 0.25);
        let floor_sweep_shape = Capsule::new_y(
            config.capsule_half_height + shrink,
            config.capsule_radius - shrink,
        );
        let step_tread_shape =
            Cylinder::new(STEP_TREAD_PROBE_HALF_HEIGHT, config.capsule_radius - shrink);

        let center_offset_y = config.capsule_half_height + config.capsule_radius;
        let rb = RigidBodyBuilder::kinematic_position_based()
            .translation(vector![0.0, TARGET_FLOOR_DIST + center_offset_y, 0.0])
            .build();
        let rigid_body = physics.rigid_body_set.insert(rb);

        let pawn_profile = dojo_schema::resolve_collision_profile(
            dojo_schema::CollisionPreset::Pawn,
            dojo_schema::EntityMobility::Movable,
            false,
            false,
            None,
            None,
        );
        let col = ColliderBuilder::capsule_y(config.capsule_half_height, config.capsule_radius)
            .friction(0.0)
            .collision_groups(InteractionGroups::new(
                Group::from_bits_truncate(pawn_profile.memberships),
                Group::from_bits_truncate(pawn_profile.filter),
            ))
            .active_collision_types(
                ActiveCollisionTypes::default()
                    | ActiveCollisionTypes::KINEMATIC_FIXED
                    | ActiveCollisionTypes::KINEMATIC_KINEMATIC,
            )
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .build();
        let collider =
            physics
                .collider_set
                .insert_with_parent(col, rigid_body, &mut physics.rigid_body_set);

        if let Some(id) = entity_id {
            physics.register_collider_entity(collider, id, false);
        }

        let mut kcc = KinematicCharacterController::default();
        kcc.offset = CharacterLength::Absolute(KCC_OFFSET);
        kcc.up = Vector::y_axis();
        kcc.max_slope_climb_angle = MAX_SLOPE_ANGLE_RAD;
        kcc.min_slope_slide_angle = 50.0_f32.to_radians();
        kcc.normal_nudge_factor = 1e-4;
        kcc.autostep = None;
        kcc.snap_to_ground = None;
        kcc.slide = true;

        let mut cc = Self {
            capsule_radius: config.capsule_radius,
            capsule_half_height: config.capsule_half_height,
            rigid_body,
            collider,
            kcc,
            position: Vec3::ZERO,
            quaternion: Quat::IDENTITY,
            velocity: Vec3::ZERO,
            floor_normal: Vec3::Y,
            is_grounded: true,
            walk_speed: config.walk_speed,
            run_speed: config.run_speed,
            jump_speed: config.jump_speed,
            turn_speed: config.turn_speed,
            acceleration: if config.acceleration > 0.0 { config.acceleration } else { 6.8 },
            deceleration: if config.deceleration > 0.0 { config.deceleration } else { 17.5 },
            ground_friction: config.ground_friction.max(0.0),
            braking_friction: config.braking_friction.max(0.0),
            turn_rate_deg: config.turn_rate_deg,
            vertical_velocity: 0.0,
            capsule_bottom_y: TARGET_FLOOR_DIST,
            kinematic_horiz_vel: Vec3::ZERO,
            overhang_tread_y: f32::NAN,
            step_up_assist_x: 0.0,
            step_up_assist_y: 0.0,
            step_up_assist_z: 0.0,
            floor_sweep_shape,
            step_tread_shape,
            collisions_scratch: Vec::with_capacity(8),
        };

        cc.sync_physics_body(physics, true);
        cc.snap_initial_floor(physics);
        cc
    }

    pub fn capsule_center_offset_y(&self) -> f32 {
        self.capsule_half_height + self.capsule_radius
    }

    pub fn vertical_speed(&self) -> f32 {
        self.vertical_velocity
    }

    pub fn clear_horizontal_velocity(&mut self) {
        self.kinematic_horiz_vel = Vec3::ZERO;
        self.velocity.x = 0.0;
        self.velocity.z = 0.0;
    }

    pub fn teleport(&mut self, physics: &mut PhysicsWorld, x: f32, y: f32, z: f32) {
        self.position = Vec3::new(x, y, z);
        self.capsule_bottom_y = y + TARGET_FLOOR_DIST;
        self.overhang_tread_y = f32::NAN;
        self.vertical_velocity = 0.0;
        self.kinematic_horiz_vel = Vec3::ZERO;
        self.velocity = Vec3::ZERO;
        self.sync_physics_body(physics, true);
        self.snap_initial_floor(physics);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update(
        &mut self,
        physics: &mut PhysicsWorld,
        dt: f32,
        move_input_dir: Vec3,
        is_sprinting: bool,
        jump_requested: bool,
        use_root_motion: bool,
        root_motion_delta: RootMotionDelta,
        lock_steering: bool,
        target_speed_override: Option<f32>,
        turn_speed_override: Option<f32>,
        world_motion_override: Option<CharacterControllerWorldMotionOverride>,
        desired_facing_yaw_override: Option<f32>,
    ) {
        if dt <= 0.0 {
            return;
        }

        let prev = self.position;
        self.step_up_assist_x = 0.0;
        self.step_up_assist_y = 0.0;
        self.step_up_assist_z = 0.0;

        let desired_x: f32;
        let desired_z: f32;

        if let Some(ov) = world_motion_override {
            self.quaternion = ov.facing_quat.normalize();
            desired_x = ov.velocity_xz.x * dt;
            desired_z = ov.velocity_xz.z * dt;
            self.kinematic_horiz_vel = Vec3::new(ov.velocity_xz.x, 0.0, ov.velocity_xz.z);
        } else {
            let has_locked_facing = desired_facing_yaw_override
                .map(|y| y.is_finite())
                .unwrap_or(false);

            if use_root_motion && !has_locked_facing {
                self.quaternion = (self.quaternion * root_motion_delta.delta_rot).normalize();
            }

            let input_len = move_input_dir.length().min(1.0);
            if has_locked_facing && !lock_steering {
                let target = Quat::from_axis_angle(Vec3::Y, desired_facing_yaw_override.unwrap());
                let slerp_factor = 1.0 - (-16.0 * dt).exp();
                let mut tq = target;
                if self.quaternion.dot(tq) < 0.0 {
                    tq = -tq;
                }
                self.quaternion = self.quaternion.slerp(tq, slerp_factor).normalize();
            } else {
                if input_len > 0.01 && !lock_steering {
                    let target_yaw = move_input_dir.x.atan2(move_input_dir.z);
                    if self.turn_rate_deg > 0.0 && turn_speed_override.is_none() {
                        let fwd = self.quaternion * Vec3::Z;
                        let cur_yaw = fwd.x.atan2(fwd.z);
                        let mut diff = target_yaw - cur_yaw;
                        while diff > std::f32::consts::PI {
                            diff -= std::f32::consts::TAU;
                        }
                        while diff < -std::f32::consts::PI {
                            diff += std::f32::consts::TAU;
                        }
                        let max_step = self.turn_rate_deg.to_radians() * dt;
                        let next_yaw = cur_yaw + diff.clamp(-max_step, max_step);
                        self.quaternion = Quat::from_axis_angle(Vec3::Y, next_yaw);
                    } else {
                        let eff_turn = turn_speed_override.unwrap_or(self.turn_speed);
                        if eff_turn > 0.0 {
                            let mut tq = Quat::from_axis_angle(Vec3::Y, target_yaw);
                            let slerp_factor = 1.0 - (-eff_turn * dt).exp();
                            if self.quaternion.dot(tq) < 0.0 {
                                tq = -tq;
                            }
                            self.quaternion = self.quaternion.slerp(tq, slerp_factor).normalize();
                        }
                    }
                }
            }

            if use_root_motion {
                let world_rm = self.quaternion * root_motion_delta.delta_pos;
                desired_x = world_rm.x;
                desired_z = world_rm.z;
                self.kinematic_horiz_vel = Vec3::new(desired_x / dt, 0.0, desired_z / dt);
            } else {
                let target_speed = target_speed_override.unwrap_or(if is_sprinting {
                    self.run_speed
                } else {
                    self.walk_speed
                });
                self.integrate_kinematic_horizontal(dt, move_input_dir, input_len, target_speed);
                desired_x = self.kinematic_horiz_vel.x * dt;
                desired_z = self.kinematic_horiz_vel.z * dt;
            }
        }

        if self.is_grounded && jump_requested {
            self.is_grounded = false;
            self.overhang_tread_y = f32::NAN;
            self.vertical_velocity = self.jump_speed;
            self.floor_normal = Vec3::Y;
        }

        if self.is_grounded {
            self.step_grounded(physics, dt, desired_x, desired_z);
        } else {
            self.step_falling(physics, dt, desired_x, desired_z);
        }

        self.velocity = Vec3::new(
            (self.position.x - prev.x - self.step_up_assist_x) / dt,
            (self.position.y - prev.y - self.step_up_assist_y) / dt,
            (self.position.z - prev.z - self.step_up_assist_z) / dt,
        );

        if self.position.y < -12.0 {
            self.teleport(physics, 0.0, 0.5, 0.0);
            return;
        }

        self.sync_physics_body(physics, false);
    }

    fn integrate_kinematic_horizontal(
        &mut self,
        dt: f32,
        move_input_dir: Vec3,
        input_len: f32,
        target_speed: f32,
    ) {
        // 1:1 UE UCharacterMovementComponent::CalcVelocity + ApplyVelocityBraking
        if input_len > 0.01 {
            let cur_spd = self.kinematic_horiz_vel.x.hypot(self.kinematic_horiz_vel.z);
            let dir_x = move_input_dir.x / input_len;
            let dir_z = move_input_dir.z / input_len;
            let fric = (dt * self.ground_friction).min(1.0);
            self.kinematic_horiz_vel.x -= (self.kinematic_horiz_vel.x - dir_x * cur_spd) * fric;
            self.kinematic_horiz_vel.z -= (self.kinematic_horiz_vel.z - dir_z * cur_spd) * fric;
            let accel = self.acceleration * input_len;
            self.kinematic_horiz_vel.x += dir_x * accel * dt;
            self.kinematic_horiz_vel.z += dir_z * accel * dt;
            let next_len = self.kinematic_horiz_vel.x.hypot(self.kinematic_horiz_vel.z);
            let max_spd = target_speed * input_len;
            if next_len > max_spd && next_len > 1e-5 {
                let s = max_spd / next_len;
                self.kinematic_horiz_vel.x *= s;
                self.kinematic_horiz_vel.z *= s;
            }
            self.kinematic_horiz_vel.y = 0.0;
            return;
        }

        const MAX_BRAKING_SUBSTEP: f32 = 1.0 / 33.0;
        let mut remaining = dt;
        while remaining > 1e-6 {
            let step = remaining.min(MAX_BRAKING_SUBSTEP);
            remaining -= step;
            let cur_spd = self.kinematic_horiz_vel.x.hypot(self.kinematic_horiz_vel.z);
            if cur_spd <= 0.01 {
                self.kinematic_horiz_vel = Vec3::ZERO;
                break;
            }
            let prev_x = self.kinematic_horiz_vel.x;
            let prev_z = self.kinematic_horiz_vel.z;
            let rev_x = (-self.deceleration * prev_x) / cur_spd;
            let rev_z = (-self.deceleration * prev_z) / cur_spd;
            self.kinematic_horiz_vel.x += (-self.braking_friction * prev_x + rev_x) * step;
            self.kinematic_horiz_vel.z += (-self.braking_friction * prev_z + rev_z) * step;
            if self.kinematic_horiz_vel.x * prev_x + self.kinematic_horiz_vel.z * prev_z <= 0.0 {
                self.kinematic_horiz_vel = Vec3::ZERO;
                break;
            }
        }
    }

    fn step_grounded(&mut self, physics: &PhysicsWorld, dt: f32, dx: f32, dz: f32) {
        self.vertical_velocity = 0.0;

        let mut ramp_y = 0.0;
        let ny = self.floor_normal.y;
        if ny < 0.9999 && ny >= MIN_WALKABLE_NORMAL_Y {
            ramp_y = -(self.floor_normal.x * dx + self.floor_normal.z * dz) / ny;
        }

        let desired_len = dx.hypot(dz);
        if desired_len > 1e-6 {
            self.collisions_scratch.clear();
            let resolved = physics.compute_character_movement(
                &self.kcc,
                dt,
                self.collider,
                Vec3::new(dx, ramp_y, dz),
                &mut self.collisions_scratch,
            );
            self.position.x += resolved.x;
            self.capsule_bottom_y += resolved.y;
            self.position.z += resolved.z;

            if ramp_y == 0.0 {
                let progress = resolved.x.hypot(resolved.z);
                if progress < desired_len * KCC_BLOCKED_PROGRESS_RATIO {
                    self.step_up(physics);
                }
            }
        }

        let mut probe_normal = Vec3::Y;
        let mut dist = self.find_floor(
            physics,
            self.position.x,
            self.capsule_bottom_y,
            self.position.z,
            MAX_STEP_HEIGHT + MAX_FLOOR_DIST,
            &mut probe_normal,
        );

        if dist >= 0.0 && dist <= MAX_FLOOR_DIST {
            self.overhang_tread_y = f32::NAN;
        } else {
            let tread_dist = self.resolve_overhang_tread_support(physics);
            if tread_dist >= 0.0 {
                dist = tread_dist;
                probe_normal = Vec3::Y;
            }
        }

        if dist >= 0.0 {
            self.is_grounded = true;
            self.floor_normal = probe_normal;
            if !(MIN_FLOOR_DIST..=MAX_FLOOR_DIST).contains(&dist) {
                self.capsule_bottom_y += TARGET_FLOOR_DIST - dist;
            }
            self.position.y = self.capsule_bottom_y - TARGET_FLOOR_DIST;
        } else {
            self.is_grounded = false;
            self.floor_normal = Vec3::Y;
            self.position.y = self.capsule_bottom_y - TARGET_FLOOR_DIST;
        }
    }

    fn step_up(&mut self, physics: &PhysicsWorld) -> bool {
        if self.is_step_up_head_blocked(physics) {
            return false;
        }
        let floor_y = self.capsule_bottom_y - TARGET_FLOOR_DIST;
        let tread_y = self.probe_step_tread_height(physics);
        if !tread_y.is_finite() {
            return false;
        }
        let rise = tread_y - floor_y;
        if !(MIN_STEP_UP_RISE..=MAX_STEP_HEIGHT).contains(&rise) {
            return false;
        }
        let prev_bottom_y = self.capsule_bottom_y;
        self.capsule_bottom_y = tread_y + TARGET_FLOOR_DIST;
        self.floor_normal = Vec3::Y;
        self.overhang_tread_y = tread_y;
        self.step_up_assist_y = self.capsule_bottom_y - prev_bottom_y;
        true
    }

    fn resolve_overhang_tread_support(&mut self, physics: &PhysicsWorld) -> f32 {
        if self.overhang_tread_y.is_nan() {
            return -1.0;
        }
        let tread_y = self.probe_step_tread_height(physics);
        if !tread_y.is_finite() || (tread_y - self.overhang_tread_y).abs() > OVERHANG_TREAD_TOLERANCE
        {
            self.overhang_tread_y = f32::NAN;
            return -1.0;
        }
        (self.capsule_bottom_y - tread_y).max(0.0)
    }

    fn probe_step_tread_height(&self, physics: &PhysicsWorld) -> f32 {
        let origin_y = self.capsule_bottom_y + MAX_STEP_HEIGHT + STEP_TREAD_PROBE_HALF_HEIGHT;
        let hit = physics.cast_solid_shape(
            Vec3::new(self.position.x, origin_y, self.position.z),
            Quat::IDENTITY,
            Vec3::NEG_Y,
            &self.step_tread_shape,
            MAX_STEP_HEIGHT + MAX_FLOOR_DIST + TARGET_FLOOR_DIST,
            Some(self.collider),
        );
        let Some(hit) = hit else {
            return f32::NAN;
        };
        if hit.normal1.y < MIN_WALKABLE_NORMAL_Y {
            return f32::NAN;
        }
        origin_y - STEP_TREAD_PROBE_HALF_HEIGHT - hit.toi
    }

    fn is_step_up_head_blocked(&self, physics: &PhysicsWorld) -> bool {
        let hit = physics.cast_solid_shape(
            Vec3::new(
                self.position.x,
                self.capsule_bottom_y + self.capsule_center_offset_y(),
                self.position.z,
            ),
            Quat::IDENTITY,
            Vec3::Y,
            &self.floor_sweep_shape,
            MAX_STEP_HEIGHT,
            Some(self.collider),
        );
        matches!(hit, Some(h) if h.toi < MAX_STEP_HEIGHT)
    }

    fn step_falling(&mut self, physics: &PhysicsWorld, dt: f32, dx: f32, dz: f32) {
        self.overhang_tread_y = f32::NAN;
        self.vertical_velocity += GRAVITY * dt;
        let desired_y = self.vertical_velocity * dt;

        self.collisions_scratch.clear();
        let resolved = physics.compute_character_movement(
            &self.kcc,
            dt,
            self.collider,
            Vec3::new(dx, desired_y, dz),
            &mut self.collisions_scratch,
        );
        self.position.x += resolved.x;
        self.capsule_bottom_y += resolved.y;
        self.position.z += resolved.z;

        if self.vertical_velocity > 0.0 && resolved.y < desired_y * 0.5 {
            for col in &self.collisions_scratch {
                if col.hit.normal1.y < -0.5 {
                    self.vertical_velocity = 0.0;
                    break;
                }
            }
        }

        if self.vertical_velocity <= 0.0 {
            let mut probe_normal = Vec3::Y;
            let dist = self.find_floor(
                physics,
                self.position.x,
                self.capsule_bottom_y,
                self.position.z,
                MAX_FLOOR_DIST + 0.01,
                &mut probe_normal,
            );
            if (0.0..=MAX_FLOOR_DIST).contains(&dist) {
                self.is_grounded = true;
                self.vertical_velocity = 0.0;
                self.floor_normal = probe_normal;
                self.capsule_bottom_y += TARGET_FLOOR_DIST - dist;
                self.position.y = self.capsule_bottom_y - TARGET_FLOOR_DIST;
                return;
            }
        }

        self.is_grounded = false;
        self.position.y = self.capsule_bottom_y - TARGET_FLOOR_DIST;
    }

    fn find_floor(
        &self,
        physics: &PhysicsWorld,
        x: f32,
        capsule_bottom_y: f32,
        z: f32,
        max_dist: f32,
        out_normal: &mut Vec3,
    ) -> f32 {
        let center_y = capsule_bottom_y + self.capsule_center_offset_y();
        let hit = physics.cast_solid_shape(
            Vec3::new(x, center_y, z),
            Quat::IDENTITY,
            Vec3::NEG_Y,
            &self.floor_sweep_shape,
            max_dist,
            Some(self.collider),
        );
        if let Some(hit) = hit {
            if hit.toi > 0.0 && hit.normal1.y >= MIN_WALKABLE_NORMAL_Y {
                *out_normal = hit.normal1.normalize_or_zero();
                return hit.toi;
            }
        }

        if let Some(ray_hit) = physics.cast_solid_ray(
            Vec3::new(x, center_y, z),
            Vec3::NEG_Y,
            self.capsule_center_offset_y() + max_dist,
            Some(self.collider),
        ) {
            if ray_hit.normal.y >= MIN_WALKABLE_NORMAL_Y {
                let dist = ray_hit.toi - self.capsule_center_offset_y();
                if (-0.05..=max_dist).contains(&dist) {
                    *out_normal = ray_hit.normal;
                    return dist.max(0.0);
                }
            }
        }

        -1.0
    }

    fn snap_initial_floor(&mut self, physics: &mut PhysicsWorld) {
        let mut probe_normal = Vec3::Y;
        let dist = self.find_floor(
            physics,
            self.position.x,
            self.capsule_bottom_y,
            self.position.z,
            MAX_STEP_HEIGHT + MAX_FLOOR_DIST,
            &mut probe_normal,
        );
        if dist >= 0.0 {
            self.is_grounded = true;
            self.floor_normal = probe_normal;
            self.capsule_bottom_y += TARGET_FLOOR_DIST - dist;
            self.position.y = self.capsule_bottom_y - TARGET_FLOOR_DIST;
            self.sync_physics_body(physics, true);
        } else {
            self.is_grounded = false;
            self.floor_normal = Vec3::Y;
        }
    }

    fn sync_physics_body(&self, physics: &mut PhysicsWorld, immediate: bool) {
        let body_y = self.capsule_bottom_y + self.capsule_center_offset_y();
        if let Some(rb) = physics.rigid_body_set.get_mut(self.rigid_body) {
            if immediate {
                rb.set_translation(vector![self.position.x, body_y, self.position.z], true);
            } else {
                rb.set_next_kinematic_translation(vector![self.position.x, body_y, self.position.z]);
            }
        }
        if immediate {
            // Propagate kinematic body translation to collider & query pipeline immediately
            if let Some(rb) = physics.rigid_body_set.get(self.rigid_body) {
                let pos = *rb.position();
                if let Some(col) = physics.collider_set.get_mut(self.collider) {
                    col.set_position(pos);
                }
            }
            physics.flush_query_pipeline();
        }
    }
}
