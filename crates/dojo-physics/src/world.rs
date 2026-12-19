use dojo_schema::{
    resolve_collision_profile, resolve_entity_mobilities, CollisionChannel, CollisionPreset,
    ComponentDoc, EntityMobility, PhysicsQueryFilter, PhysicsQueryHit, PhysicsQueryRequest,
    PhysicsQueryResponse, PhysicsQueryShape, ResolvedEntityDoc, ScriptVec3Doc,
};
use glam::{Quat, Vec3};
use rapier3d::{
    control::{CharacterCollision, CharacterLength, KinematicCharacterController},
    parry::query::{ShapeCastOptions, ShapeCastStatus},
    prelude::*,
};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyKind {
    Fixed,
    Dynamic,
    Kinematic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColliderShapeKind {
    Box,
    Sphere,
    Capsule,
    Cylinder,
}

#[derive(Debug, Clone)]
pub struct EntityPhysicsParams {
    pub entity_id: String,
    pub mobility: EntityMobility,
    pub body_type: BodyKind,
    pub position: Vec3,
    pub quaternion: Quat,
    pub scale: Vec3,
    pub shape: ColliderShapeKind,
    pub size: [f32; 3],
    pub radius: f32,
    pub height: f32,
    pub offset: [f32; 3],
    pub friction: f32,
    pub restitution: f32,
    pub mass: Option<f32>,
    pub linear_damping: Option<f32>,
    pub angular_damping: Option<f32>,
    pub gravity_scale: Option<f32>,
    pub lock_rotations: bool,
    pub is_trigger: bool,
    pub collision_preset: CollisionPreset,
    pub collision_channel: Option<CollisionChannel>,
    pub collision_mask: Option<Vec<CollisionChannel>>,
}

impl Default for EntityPhysicsParams {
    fn default() -> Self {
        Self {
            entity_id: String::new(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::ZERO,
            quaternion: Quat::IDENTITY,
            scale: Vec3::ONE,
            shape: ColliderShapeKind::Box,
            size: [1.0, 1.0, 1.0],
            radius: 0.5,
            height: 1.0,
            offset: [0.0, 0.0, 0.0],
            friction: 0.7,
            restitution: 0.0,
            mass: None,
            linear_damping: None,
            angular_damping: None,
            gravity_scale: None,
            lock_rotations: false,
            is_trigger: false,
            collision_preset: CollisionPreset::Auto,
            collision_channel: None,
            collision_mask: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct EntityPhysicsHandle {
    pub entity_id: String,
    pub mobility: EntityMobility,
    pub body_handle: Option<RigidBodyHandle>,
    pub collider_handle: ColliderHandle,
    pub body_type: BodyKind,
    pub is_trigger: bool,
    pub shape: ColliderShapeKind,
    pub raw_size: [f32; 3],
    pub raw_radius: f32,
    pub raw_height: f32,
    pub offset: [f32; 3],
    pub applied_scale: Vec3,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TriggerEventKind {
    Enter,
    Exit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriggerOverlapEvent {
    pub kind: TriggerEventKind,
    pub trigger_entity_id: String,
    pub other_entity_id: String,
}

#[derive(Debug, Clone)]
pub struct RaycastHit {
    pub toi: f32,
    pub point: Vec3,
    pub normal: Vec3,
    pub entity_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GroundRayHit {
    pub toi: f32,
    pub point_y: f32,
    pub normal: Vec3,
    pub is_dynamic_surface: bool,
    pub entity_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ShapeCastHit {
    pub toi: f32,
    pub normal1: Vec3,
    pub collider: ColliderHandle,
}

/// Native Rapier3D physics world matching `src/engine/physics/PhysicsWorld.ts` 1:1.
pub struct PhysicsWorld {
    pub gravity: Vector<f32>,
    pub integration_parameters: IntegrationParameters,
    pub physics_pipeline: PhysicsPipeline,
    pub island_manager: IslandManager,
    pub broad_phase: DefaultBroadPhase,
    pub narrow_phase: NarrowPhase,
    pub rigid_body_set: RigidBodySet,
    pub collider_set: ColliderSet,
    pub impulse_joint_set: ImpulseJointSet,
    pub multibody_joint_set: MultibodyJointSet,
    pub ccd_solver: CCDSolver,
    pub query_pipeline: QueryPipeline,

    collider_to_entity: HashMap<ColliderHandle, String>,
    sensor_handles: HashSet<ColliderHandle>,
    entity_handles: HashMap<String, EntityPhysicsHandle>,
    entity_tags: HashMap<String, Vec<String>>,
    /// Colliders disabled via `set_entity_enabled` or moved while disabled: Rapier 0.22's
    /// `PhysicsPipeline::step` leaves newly modified/disabled colliders in both `modified`
    /// and `removed`, causing `QueryPipeline::update_incremental` to re-insert them.
    pending_disabled_query_evictions: Vec<ColliderHandle>,
}

impl PhysicsWorld {
    pub fn new(gravity: [f32; 3]) -> Self {
        Self {
            gravity: vector![gravity[0], gravity[1], gravity[2]],
            integration_parameters: IntegrationParameters::default(),
            physics_pipeline: PhysicsPipeline::new(),
            island_manager: IslandManager::new(),
            broad_phase: DefaultBroadPhase::new(),
            narrow_phase: NarrowPhase::new(),
            rigid_body_set: RigidBodySet::new(),
            collider_set: ColliderSet::new(),
            impulse_joint_set: ImpulseJointSet::new(),
            multibody_joint_set: MultibodyJointSet::new(),
            ccd_solver: CCDSolver::new(),
            query_pipeline: QueryPipeline::new(),
            collider_to_entity: HashMap::new(),
            sensor_handles: HashSet::new(),
            entity_handles: HashMap::new(),
            entity_tags: HashMap::new(),
            pending_disabled_query_evictions: Vec::new(),
        }
    }

    pub fn set_gravity(&mut self, gravity: [f32; 3]) {
        self.gravity = vector![gravity[0], gravity[1], gravity[2]];
    }

    pub fn register_collider_entity(
        &mut self,
        handle: ColliderHandle,
        entity_id: String,
        is_trigger: bool,
    ) {
        self.collider_to_entity.insert(handle, entity_id);
        if is_trigger {
            self.sensor_handles.insert(handle);
        }
    }

    pub fn register_entity_tags(&mut self, entity_id: String, tags: Vec<String>) {
        self.entity_tags.insert(entity_id, tags);
    }

    fn sanitize_abs_scale(scale: Vec3) -> Vec3 {
        Vec3::new(
            if scale.x.is_finite() {
                scale.x.abs().max(1e-4)
            } else {
                1.0
            },
            if scale.y.is_finite() {
                scale.y.abs().max(1e-4)
            } else {
                1.0
            },
            if scale.z.is_finite() {
                scale.z.abs().max(1e-4)
            } else {
                1.0
            },
        )
    }

    fn build_shared_shape(
        shape: ColliderShapeKind,
        raw_size: [f32; 3],
        raw_radius: f32,
        raw_height: f32,
        abs_scale: Vec3,
    ) -> SharedShape {
        let radius = (raw_radius * abs_scale.x.max(abs_scale.z)).max(0.02);
        let height = (raw_height * abs_scale.y).max(0.04);
        match shape {
            ColliderShapeKind::Sphere => SharedShape::ball(radius),
            ColliderShapeKind::Capsule => {
                SharedShape::capsule_y((height * 0.5).max(0.01), radius)
            }
            ColliderShapeKind::Cylinder => {
                SharedShape::cylinder((height * 0.5).max(0.01), radius)
            }
            ColliderShapeKind::Box => SharedShape::cuboid(
                (raw_size[0] * abs_scale.x * 0.5).max(0.01),
                (raw_size[1] * abs_scale.y * 0.5).max(0.01),
                (raw_size[2] * abs_scale.z * 0.5).max(0.01),
            ),
        }
    }

    pub fn is_entity_enabled(&self, entity_id: &str) -> bool {
        self.entity_handles
            .get(entity_id)
            .and_then(|h| self.collider_set.get(h.collider_handle))
            .is_some_and(|c| c.is_enabled())
    }

    pub fn collider_bottom_local_y(&self, entity_id: &str) -> Option<f32> {
        let h = self.entity_handles.get(entity_id)?;
        let s = h.applied_scale;
        let half_y = match h.shape {
            ColliderShapeKind::Capsule => {
                (h.raw_height * s.y).max(0.04) * 0.5 + (h.raw_radius * s.x.max(s.z)).max(0.02)
            }
            ColliderShapeKind::Cylinder => (h.raw_height * s.y).max(0.04) * 0.5,
            ColliderShapeKind::Sphere => (h.raw_radius * s.x.max(s.z)).max(0.02),
            ColliderShapeKind::Box => (h.raw_size[1] * s.y).max(0.02) * 0.5,
        };
        Some(h.offset[1] * s.y - half_y)
    }

    pub fn set_entity_enabled(&mut self, entity_id: &str, enabled: bool) {
        if let Some(h) = self.entity_handles.get(entity_id).cloned() {
            if let Some(bh) = h.body_handle {
                if let Some(rb) = self.rigid_body_set.get_mut(bh) {
                    rb.set_enabled(enabled);
                }
            }
            if let Some(col) = self.collider_set.get_mut(h.collider_handle) {
                col.set_enabled(enabled);
            }
            if enabled {
                self.pending_disabled_query_evictions
                    .retain(|&ch| ch != h.collider_handle);
                self.flush_query_pipeline_incremental(&[h.collider_handle], &[]);
            } else {
                if !self
                    .pending_disabled_query_evictions
                    .contains(&h.collider_handle)
                {
                    self.pending_disabled_query_evictions.push(h.collider_handle);
                }
                self.flush_query_pipeline_incremental(&[], &[h.collider_handle]);
            }
        }
    }

    pub fn create_entity_physics(&mut self, params: EntityPhysicsParams) -> EntityPhysicsHandle {
        self.remove_entity_physics(&params.entity_id);

        let effective_mobility = if params.body_type != BodyKind::Fixed {
            EntityMobility::Movable
        } else {
            params.mobility
        };
        let abs_scale = Self::sanitize_abs_scale(params.scale);
        let scaled_offset = Vec3::from_array(params.offset) * abs_scale;
        let q = if params.quaternion.is_finite() && params.quaternion.length_squared() > 1e-8 {
            params.quaternion.normalize()
        } else {
            Quat::IDENTITY
        };

        let shared_shape = Self::build_shared_shape(
            params.shape,
            params.size,
            params.radius,
            params.height,
            abs_scale,
        );
        let mut col_builder = ColliderBuilder::new(shared_shape)
            .friction(params.friction)
            .restitution(params.restitution);

        if params.is_trigger {
            col_builder = col_builder
                .sensor(true)
                .active_events(ActiveEvents::COLLISION_EVENTS)
                .active_collision_types(
                    ActiveCollisionTypes::default()
                        | ActiveCollisionTypes::KINEMATIC_FIXED
                        | ActiveCollisionTypes::KINEMATIC_KINEMATIC,
                );
        }
        let profile = resolve_collision_profile(
            params.collision_preset,
            effective_mobility,
            params.body_type == BodyKind::Dynamic,
            params.is_trigger,
            params.collision_channel,
            params.collision_mask.as_deref(),
        );
        let groups = InteractionGroups::new(
            Group::from_bits_truncate(profile.memberships),
            Group::from_bits_truncate(profile.filter),
        );
        col_builder = col_builder.collision_groups(groups);

        let (body_handle, collider_handle) = if params.body_type == BodyKind::Fixed {
            let world_pos = params.position + q * scaled_offset;
            let col = col_builder
                .position(Self::make_isometry(world_pos, q))
                .build();
            let ch = self.collider_set.insert(col);
            (None, ch)
        } else {
            let mut body_builder = match params.body_type {
                BodyKind::Dynamic => RigidBodyBuilder::dynamic(),
                BodyKind::Kinematic => RigidBodyBuilder::kinematic_position_based(),
                BodyKind::Fixed => unreachable!(),
            };
            body_builder = body_builder.position(Self::make_isometry(params.position, q));

            if params.body_type == BodyKind::Dynamic {
                if let Some(ld) = params.linear_damping {
                    body_builder = body_builder.linear_damping(ld);
                }
                if let Some(ad) = params.angular_damping {
                    body_builder = body_builder.angular_damping(ad);
                }
                if let Some(gs) = params.gravity_scale {
                    body_builder = body_builder.gravity_scale(gs);
                }
                if params.lock_rotations {
                    body_builder = body_builder.lock_rotations();
                }
                if let Some(m) = params.mass {
                    col_builder = col_builder.mass(m.max(0.01));
                }
            }

            let bh = self.rigid_body_set.insert(body_builder.build());
            let col = col_builder
                .translation(vector![scaled_offset.x, scaled_offset.y, scaled_offset.z])
                .build();
            let ch = self
                .collider_set
                .insert_with_parent(col, bh, &mut self.rigid_body_set);
            (Some(bh), ch)
        };

        self.register_collider_entity(collider_handle, params.entity_id.clone(), params.is_trigger);

        let handle = EntityPhysicsHandle {
            entity_id: params.entity_id.clone(),
            mobility: effective_mobility,
            body_handle,
            collider_handle,
            body_type: params.body_type,
            is_trigger: params.is_trigger,
            shape: params.shape,
            raw_size: params.size,
            raw_radius: params.radius,
            raw_height: params.height,
            offset: params.offset,
            applied_scale: abs_scale,
        };
        self.entity_handles.insert(params.entity_id, handle.clone());
        handle
    }

    pub fn remove_entity_physics(&mut self, entity_id: &str) {
        if let Some(existing) = self.entity_handles.remove(entity_id) {
            self.collider_to_entity.remove(&existing.collider_handle);
            self.sensor_handles.remove(&existing.collider_handle);
            self.pending_disabled_query_evictions
                .retain(|&ch| ch != existing.collider_handle);
            if let Some(bh) = existing.body_handle {
                self.rigid_body_set.remove(
                    bh,
                    &mut self.island_manager,
                    &mut self.collider_set,
                    &mut self.impulse_joint_set,
                    &mut self.multibody_joint_set,
                    true,
                );
            } else {
                self.collider_set.remove(
                    existing.collider_handle,
                    &mut self.island_manager,
                    &mut self.rigid_body_set,
                    false,
                );
            }
            self.flush_query_pipeline_incremental(&[], &[existing.collider_handle]);
        }
    }

    pub fn get_entity_physics(&self, entity_id: &str) -> Option<&EntityPhysicsHandle> {
        self.entity_handles.get(entity_id)
    }

    pub fn set_linear_velocity(&mut self, entity_id: &str, vel: Vec3) {
        if let Some(h) = self.entity_handles.get(entity_id) {
            if let Some(bh) = h.body_handle {
                if let Some(rb) = self.rigid_body_set.get_mut(bh) {
                    rb.set_linvel(vector![vel.x, vel.y, vel.z], true);
                }
            }
        }
    }

    pub fn set_angular_velocity(&mut self, entity_id: &str, vel: Vec3) {
        if let Some(h) = self.entity_handles.get(entity_id) {
            if let Some(bh) = h.body_handle {
                if let Some(rb) = self.rigid_body_set.get_mut(bh) {
                    rb.set_angvel(vector![vel.x, vel.y, vel.z], true);
                }
            }
        }
    }

    pub fn apply_dynamic_velocity(
        &mut self,
        entity_id: &str,
        vel: Vec3,
        preserve_y_if_zero: bool,
    ) -> bool {
        let Some(h) = self.entity_handles.get(entity_id) else {
            return false;
        };
        if h.body_type != BodyKind::Dynamic {
            return false;
        }
        let Some(bh) = h.body_handle else {
            return false;
        };
        let Some(rb) = self.rigid_body_set.get_mut(bh) else {
            return false;
        };
        let vy = if preserve_y_if_zero && vel.y.abs() < 1e-5 {
            rb.linvel().y
        } else {
            vel.y
        };
        rb.set_linvel(vector![vel.x, vy, vel.z], true);
        rb.wake_up(true);
        true
    }

    pub fn collect_dynamic_entity_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .entity_handles
            .values()
            .filter(|h| h.body_type == BodyKind::Dynamic)
            .map(|h| h.entity_id.clone())
            .collect();
        ids.sort();
        ids
    }

    pub fn get_entity_transform(&self, entity_id: &str) -> Option<(Vec3, Quat)> {
        let h = self.entity_handles.get(entity_id)?;
        if let Some(bh) = h.body_handle {
            let rb = self.rigid_body_set.get(bh)?;
            let iso = rb.position();
            let t = iso.translation.vector;
            let r = iso.rotation;
            let rot = Quat::from_xyzw(r.i, r.j, r.k, r.w).normalize();
            Some((Vec3::new(t.x, t.y, t.z), rot))
        } else {
            let col = self.collider_set.get(h.collider_handle)?;
            let iso = col.position();
            let t = iso.translation.vector;
            let r = iso.rotation;
            let rot = Quat::from_xyzw(r.i, r.j, r.k, r.w).normalize();
            let scaled_offset = Vec3::from_array(h.offset) * h.applied_scale;
            Some((Vec3::new(t.x, t.y, t.z) - rot * scaled_offset, rot))
        }
    }

    pub fn get_collider_world_transform(&self, entity_id: &str) -> Option<(Vec3, Quat)> {
        let h = self.entity_handles.get(entity_id)?;
        let col = self.collider_set.get(h.collider_handle)?;
        let iso = col.position();
        let t = iso.translation.vector;
        let r = iso.rotation;
        let rot = Quat::from_xyzw(r.i, r.j, r.k, r.w).normalize();
        Some((Vec3::new(t.x, t.y, t.z), rot))
    }

    pub fn flush_query_pipeline(&mut self) {
        self.query_pipeline.update(&self.collider_set);
    }

    pub fn flush_query_pipeline_incremental(
        &mut self,
        modified: &[ColliderHandle],
        removed: &[ColliderHandle],
    ) {
        let all_modified_enabled = modified
            .iter()
            .all(|h| self.collider_set.get(*h).is_some_and(|col| col.is_enabled()));
        if all_modified_enabled {
            self.query_pipeline
                .update_incremental(&self.collider_set, modified, removed, true);
            return;
        }
        let mut enabled_modified = Vec::with_capacity(modified.len());
        let mut all_removed = Vec::with_capacity(removed.len() + modified.len());
        all_removed.extend_from_slice(removed);
        for &h in modified {
            if self.collider_set.get(h).is_some_and(|col| col.is_enabled()) {
                enabled_modified.push(h);
            } else {
                all_removed.push(h);
            }
        }
        self.query_pipeline.update_incremental(
            &self.collider_set,
            &enabled_modified,
            &all_removed,
            true,
        );
    }

    pub fn sync_movable_transform(
        &mut self,
        entity_id: &str,
        world_pos: Vec3,
        world_rot: Quat,
        world_scale: Vec3,
        immediate: bool,
    ) -> bool {
        let Some(h) = self.entity_handles.get(entity_id).cloned() else {
            return false;
        };
        if h.mobility == EntityMobility::Static || h.body_type == BodyKind::Fixed {
            return false;
        }
        let Some(bh) = h.body_handle else {
            return false;
        };

        let abs_scale = Self::sanitize_abs_scale(world_scale);
        let scale_changed = (abs_scale - h.applied_scale).length_squared() > 1e-8;
        let scaled_offset = Vec3::from_array(h.offset) * abs_scale;
        if scale_changed {
            let new_shape = Self::build_shared_shape(
                h.shape,
                h.raw_size,
                h.raw_radius,
                h.raw_height,
                abs_scale,
            );
            if let Some(col) = self.collider_set.get_mut(h.collider_handle) {
                col.set_shape(new_shape);
                col.set_translation_wrt_parent(vector![
                    scaled_offset.x,
                    scaled_offset.y,
                    scaled_offset.z
                ]);
            }
            if let Some(entry) = self.entity_handles.get_mut(entity_id) {
                entry.applied_scale = abs_scale;
            }
        }

        let is_enabled = self
            .collider_set
            .get(h.collider_handle)
            .is_some_and(|col| col.is_enabled());
        let iso = Self::make_isometry(world_pos, world_rot);
        let col_world_pos = world_pos + Self::make_quat(world_rot) * scaled_offset;
        let col_world_iso = Self::make_isometry(col_world_pos, world_rot);
        if !is_enabled {
            if let Some(rb) = self.rigid_body_set.get_mut(bh) {
                rb.set_position(iso, false);
                if h.body_type == BodyKind::Dynamic {
                    rb.set_linvel(vector![0.0, 0.0, 0.0], false);
                }
            }
            if let Some(col) = self.collider_set.get_mut(h.collider_handle) {
                col.set_position(col_world_iso);
            }
            if !self
                .pending_disabled_query_evictions
                .contains(&h.collider_handle)
            {
                self.pending_disabled_query_evictions.push(h.collider_handle);
            }
            return true;
        }
        match h.body_type {
            BodyKind::Kinematic => {
                if immediate {
                    if let Some(rb) = self.rigid_body_set.get_mut(bh) {
                        rb.set_position(iso, true);
                    }
                    if let Some(col) = self.collider_set.get_mut(h.collider_handle) {
                        col.set_position(col_world_iso);
                    }
                    self.flush_query_pipeline_incremental(&[h.collider_handle], &[]);
                } else {
                    if let Some(rb) = self.rigid_body_set.get_mut(bh) {
                        rb.set_next_kinematic_position(iso);
                    }
                    if scale_changed {
                        self.flush_query_pipeline_incremental(&[h.collider_handle], &[]);
                    }
                }
            }
            BodyKind::Dynamic => {
                let pose_differs = self.rigid_body_set.get(bh).is_some_and(|rb| {
                    let cur = rb.position();
                    let ct = Vec3::new(
                        cur.translation.vector.x,
                        cur.translation.vector.y,
                        cur.translation.vector.z,
                    );
                    let cr = Quat::from_xyzw(
                        cur.rotation.i,
                        cur.rotation.j,
                        cur.rotation.k,
                        cur.rotation.w,
                    )
                    .normalize();
                    let target_r = Self::make_quat(world_rot);
                    ct.distance_squared(world_pos) > 1e-8 || cr.dot(target_r).abs() < 1.0 - 1e-5
                });
                if pose_differs {
                    if let Some(rb) = self.rigid_body_set.get_mut(bh) {
                        rb.set_position(iso, true);
                        rb.set_linvel(vector![0.0, 0.0, 0.0], true);
                    }
                    if let Some(col) = self.collider_set.get_mut(h.collider_handle) {
                        col.set_position(col_world_iso);
                    }
                    self.flush_query_pipeline_incremental(&[h.collider_handle], &[]);
                } else if scale_changed {
                    self.flush_query_pipeline_incremental(&[h.collider_handle], &[]);
                }
            }
            BodyKind::Fixed => return false,
        }
        true
    }

    pub fn set_kinematic_target(&mut self, entity_id: &str, pos: Vec3, rot: Quat) {
        let Some(scale) = self
            .entity_handles
            .get(entity_id)
            .map(|h| h.applied_scale)
        else {
            return;
        };
        self.sync_movable_transform(entity_id, pos, rot, scale, false);
    }

    pub fn compute_kinematic_slide_displacement(
        &self,
        entity_id: &str,
        desired_delta: Vec3,
        dt: f32,
    ) -> Vec3 {
        if dt <= 0.0 || !desired_delta.is_finite() || desired_delta.length_squared() < 1e-12 {
            return Vec3::ZERO;
        }
        let Some(h) = self.entity_handles.get(entity_id) else {
            return desired_delta;
        };
        if h.is_trigger || h.body_type != BodyKind::Kinematic {
            return desired_delta;
        }
        let Some(col) = self.collider_set.get(h.collider_handle) else {
            return desired_delta;
        };
        let mut kcc = KinematicCharacterController::default();
        kcc.offset = CharacterLength::Absolute(0.01);
        kcc.up = Vector::y_axis();
        kcc.max_slope_climb_angle = std::f32::consts::FRAC_PI_4;
        kcc.min_slope_slide_angle = 50.0_f32.to_radians();
        kcc.normal_nudge_factor = 1e-4;
        kcc.autostep = None;
        kcc.snap_to_ground = None;
        kcc.slide = true;

        let enabled_only = |_: ColliderHandle, c: &Collider| c.is_enabled();
        let filter = QueryFilter::default()
            .groups(col.collision_groups())
            .exclude_sensors()
            .exclude_collider(h.collider_handle)
            .predicate(&enabled_only);
        let eff = kcc.move_shape(
            dt,
            &self.rigid_body_set,
            &self.collider_set,
            &self.query_pipeline,
            col.shape(),
            col.position(),
            vector![desired_delta.x, desired_delta.y, desired_delta.z],
            filter,
            |_| {},
        );
        Vec3::new(eff.translation.x, eff.translation.y, eff.translation.z)
    }

    pub fn step(&mut self, dt: f32, out_trigger_events: Option<&mut Vec<TriggerOverlapEvent>>) {
        if dt <= 0.0 {
            return;
        }
        self.integration_parameters.dt = dt.min(1.0 / 20.0);

        let (collision_send, collision_recv) = rapier3d::crossbeam::channel::unbounded();
        let (contact_force_send, _contact_force_recv) = rapier3d::crossbeam::channel::unbounded();
        let event_handler = ChannelEventCollector::new(collision_send, contact_force_send);

        self.physics_pipeline.step(
            &self.gravity,
            &self.integration_parameters,
            &mut self.island_manager,
            &mut self.broad_phase,
            &mut self.narrow_phase,
            &mut self.rigid_body_set,
            &mut self.collider_set,
            &mut self.impulse_joint_set,
            &mut self.multibody_joint_set,
            &mut self.ccd_solver,
            Some(&mut self.query_pipeline),
            &(),
            &event_handler,
        );

        if !self.pending_disabled_query_evictions.is_empty() {
            let evict: Vec<ColliderHandle> = self
                .pending_disabled_query_evictions
                .drain(..)
                .filter(|h| !self.collider_set.get(*h).is_some_and(|col| col.is_enabled()))
                .collect();
            if !evict.is_empty() {
                self.query_pipeline
                    .update_incremental(&self.collider_set, &[], &evict, true);
            }
        }

        if let Some(out) = out_trigger_events {
            while let Ok(ev) = collision_recv.try_recv() {
                let (h1, h2, kind) = match ev {
                    CollisionEvent::Started(h1, h2, _) => (h1, h2, TriggerEventKind::Enter),
                    CollisionEvent::Stopped(h1, h2, _) => (h1, h2, TriggerEventKind::Exit),
                };
                let (Some(e1), Some(e2)) = (
                    self.collider_to_entity.get(&h1),
                    self.collider_to_entity.get(&h2),
                ) else {
                    continue;
                };
                if e1 == e2 {
                    continue;
                }
                let s1 = self.sensor_handles.contains(&h1);
                let s2 = self.sensor_handles.contains(&h2);
                if s1 {
                    out.push(TriggerOverlapEvent {
                        kind: kind.clone(),
                        trigger_entity_id: e1.clone(),
                        other_entity_id: e2.clone(),
                    });
                }
                if s2 {
                    out.push(TriggerOverlapEvent {
                        kind,
                        trigger_entity_id: e2.clone(),
                        other_entity_id: e1.clone(),
                    });
                }
            }
        }
    }

    pub fn cast_solid_ray(
        &self,
        origin: Vec3,
        dir: Vec3,
        max_toi: f32,
        exclude: Option<ColliderHandle>,
    ) -> Option<RaycastHit> {
        let ray = Ray::new(point![origin.x, origin.y, origin.z], vector![dir.x, dir.y, dir.z]);
        let enabled_only = |_: ColliderHandle, c: &Collider| c.is_enabled();
        let mut filter = QueryFilter::default()
            .exclude_sensors()
            .predicate(&enabled_only);
        if let Some(ex) = exclude {
            filter = filter.exclude_collider(ex);
            if let Some(ex_col) = self.collider_set.get(ex) {
                filter = filter.groups(ex_col.collision_groups());
            } else {
                filter = filter.groups(InteractionGroups::all());
            }
        } else {
            filter = filter.groups(InteractionGroups::all());
        }
        let (handle, inter) = self.query_pipeline.cast_ray_and_get_normal(
            &self.rigid_body_set,
            &self.collider_set,
            &ray,
            max_toi,
            true,
            filter,
        )?;
        let pt = ray.point_at(inter.time_of_impact);
        let n = Vec3::new(inter.normal.x, inter.normal.y, inter.normal.z).normalize_or_zero();
        Some(RaycastHit {
            toi: inter.time_of_impact,
            point: Vec3::new(pt.x, pt.y, pt.z),
            normal: n,
            entity_id: self.collider_to_entity.get(&handle).cloned(),
        })
    }

    /// Lightweight downward terrain/platform raycast (`WorldStatic | WorldDynamic` solids only).
    /// Excludes `Pawn`, `PhysicsBody`, projectiles, triggers, and disabled colliders.
    pub fn cast_ground_ray(
        &self,
        origin: Vec3,
        max_toi: f32,
        exclude: Option<ColliderHandle>,
    ) -> Option<GroundRayHit> {
        let ray = Ray::new(point![origin.x, origin.y, origin.z], vector![0.0, -1.0, 0.0]);
        let enabled_only = |_: ColliderHandle, c: &Collider| c.is_enabled();
        let ground_mask = CollisionChannel::WorldStatic.bit() | CollisionChannel::WorldDynamic.bit();
        let groups = InteractionGroups::new(Group::ALL, Group::from_bits_truncate(ground_mask));
        let mut filter = QueryFilter::default()
            .groups(groups)
            .exclude_sensors()
            .predicate(&enabled_only);
        if let Some(ex) = exclude {
            filter = filter.exclude_collider(ex);
        }
        let (handle, inter) = self.query_pipeline.cast_ray_and_get_normal(
            &self.rigid_body_set,
            &self.collider_set,
            &ray,
            max_toi,
            true,
            filter,
        )?;
        let n = Vec3::new(inter.normal.x, inter.normal.y, inter.normal.z).normalize_or_zero();
        let dyn_group = Group::from_bits_truncate(CollisionChannel::WorldDynamic.bit());
        let is_dynamic_surface = self.collider_set.get(handle).is_some_and(|c| {
            c.collision_groups().memberships.contains(dyn_group)
                || c.parent()
                    .and_then(|p| self.rigid_body_set.get(p))
                    .is_some_and(|rb| !rb.is_fixed())
        });
        Some(GroundRayHit {
            toi: inter.time_of_impact,
            point_y: origin.y - inter.time_of_impact,
            normal: n,
            is_dynamic_surface,
            entity_id: self.collider_to_entity.get(&handle).cloned(),
        })
    }

    pub fn cast_solid_shape(
        &self,
        pos: Vec3,
        rot: Quat,
        vel: Vec3,
        shape: &dyn Shape,
        max_toi: f32,
        exclude: Option<ColliderHandle>,
    ) -> Option<ShapeCastHit> {
        let q = rot.normalize();
        let iso = Isometry::from_parts(
            Translation::new(pos.x, pos.y, pos.z),
            rapier3d::na::UnitQuaternion::from_quaternion(rapier3d::na::Quaternion::new(q.w, q.x, q.y, q.z)),
        );
        let enabled_only = |_: ColliderHandle, c: &Collider| c.is_enabled();
        let mut filter = QueryFilter::default()
            .exclude_sensors()
            .predicate(&enabled_only);
        if let Some(ex) = exclude {
            filter = filter.exclude_collider(ex);
            if let Some(ex_col) = self.collider_set.get(ex) {
                filter = filter.groups(ex_col.collision_groups());
            } else {
                filter = filter.groups(InteractionGroups::all());
            }
        } else {
            filter = filter.groups(InteractionGroups::all());
        }
        let options = ShapeCastOptions {
            max_time_of_impact: max_toi,
            target_distance: 0.0,
            stop_at_penetration: true,
            compute_impact_geometry_on_penetration: true,
        };
        let (handle, hit) = self.query_pipeline.cast_shape(
            &self.rigid_body_set,
            &self.collider_set,
            &iso,
            &vector![vel.x, vel.y, vel.z],
            shape,
            options,
            filter,
        )?;
        Some(ShapeCastHit {
            toi: hit.time_of_impact,
            normal1: Vec3::new(hit.normal1.x, hit.normal1.y, hit.normal1.z),
            collider: handle,
        })
    }

    pub fn compute_character_movement(
        &self,
        kcc: &KinematicCharacterController,
        dt: f32,
        collider_handle: ColliderHandle,
        desired: Vec3,
        collisions: &mut Vec<CharacterCollision>,
    ) -> Vec3 {
        let Some(collider) = self.collider_set.get(collider_handle) else {
            return Vec3::ZERO;
        };
        let enabled_only = |_: ColliderHandle, c: &Collider| c.is_enabled();
        let filter = QueryFilter::default()
            .groups(collider.collision_groups())
            .exclude_sensors()
            .exclude_collider(collider_handle)
            .predicate(&enabled_only);
        let eff = kcc.move_shape(
            dt,
            &self.rigid_body_set,
            &self.collider_set,
            &self.query_pipeline,
            collider.shape(),
            collider.position(),
            vector![desired.x, desired.y, desired.z],
            filter,
            |c| collisions.push(c),
        );
        Vec3::new(eff.translation.x, eff.translation.y, eff.translation.z)
    }

    /// Populates physics bodies & colliders directly from resolved Dojo scene entities
    /// (computing world transforms across parent-child chains and resolved Static/Movable mobility).
    pub fn build_from_resolved_scene(&mut self, resolved: &[ResolvedEntityDoc]) {
        let mut by_id: HashMap<&str, &ResolvedEntityDoc> = HashMap::with_capacity(resolved.len());
        for r in resolved {
            by_id.insert(r.entity.id.as_str(), r);
        }
        let mobilities = resolve_entity_mobilities(resolved);

        fn world_tr(
            id: &str,
            by_id: &HashMap<&str, &ResolvedEntityDoc>,
            depth: usize,
        ) -> (Vec3, Quat, Vec3) {
            let Some(doc) = by_id.get(id) else {
                return (Vec3::ZERO, Quat::IDENTITY, Vec3::ONE);
            };
            let t = &doc.entity.transform;
            let lp = Vec3::from_array(t.position);
            let lr = Quat::from_euler(
                glam::EulerRot::XYZ,
                t.rotation[0].to_radians(),
                t.rotation[1].to_radians(),
                t.rotation[2].to_radians(),
            );
            let ls = Vec3::from_array(t.scale);
            if depth > 16 {
                return (lp, lr, ls);
            }
            if let Some(ref pid) = doc.entity.parent_id {
                let (pp, pr, ps) = world_tr(pid, by_id, depth + 1);
                (pp + pr * (lp * ps), pr * lr, ps * ls)
            } else {
                (lp, lr, ls)
            }
        }

        fn effective_enabled(
            id: &str,
            by_id: &HashMap<&str, &ResolvedEntityDoc>,
            depth: usize,
        ) -> bool {
            let Some(doc) = by_id.get(id) else {
                return false;
            };
            if !doc.entity.enabled {
                return false;
            }
            if depth < 32 {
                if let Some(ref pid) = doc.entity.parent_id {
                    return effective_enabled(pid, by_id, depth + 1);
                }
            }
            true
        }

        for r in resolved {
            if !r.entity.tags.is_empty() {
                self.entity_tags
                    .insert(r.entity.id.clone(), r.entity.tags.clone());
            }
            if !effective_enabled(&r.entity.id, &by_id, 0) {
                continue;
            }
            // CharacterController manages its own capsule body & collider.
            if r.entity.has_enabled_character_controller() {
                continue;
            }
            let Some(col_comp) = r
                .entity
                .components
                .iter()
                .find(|c| c.kind == "collider" && c.enabled)
            else {
                continue;
            };
            let rb_comp: Option<&ComponentDoc> = r
                .entity
                .components
                .iter()
                .find(|c| c.kind == "rigidBody" && c.enabled);

            let mobility = mobilities
                .get(&r.entity.id)
                .copied()
                .unwrap_or(EntityMobility::Static);

            let body_type = match mobility {
                EntityMobility::Static => BodyKind::Fixed,
                EntityMobility::Movable => match rb_comp.and_then(|c| c.prop_str("bodyType")) {
                    Some("dynamic") => BodyKind::Dynamic,
                    _ => BodyKind::Kinematic,
                },
            };

            let shape = match col_comp.prop_str("shape").unwrap_or("box") {
                "sphere" => ColliderShapeKind::Sphere,
                "capsule" => ColliderShapeKind::Capsule,
                "cylinder" => ColliderShapeKind::Cylinder,
                _ => ColliderShapeKind::Box,
            };

            let (wpos, wrot, wscale) = world_tr(&r.entity.id, &by_id, 0);

            let params = EntityPhysicsParams {
                entity_id: r.entity.id.clone(),
                mobility,
                body_type,
                position: wpos,
                quaternion: wrot,
                scale: wscale,
                shape,
                size: col_comp.prop_vec3("size", [1.0, 1.0, 1.0]),
                radius: col_comp.prop_f32("radius", 0.5),
                height: col_comp.prop_f32("height", 1.0),
                offset: col_comp.prop_vec3("offset", [0.0, 0.0, 0.0]),
                friction: col_comp.prop_f32("friction", 0.8),
                restitution: col_comp.prop_f32("restitution", 0.0),
                mass: rb_comp
                    .and_then(|c| c.props.get("mass"))
                    .and_then(|v| v.as_f64())
                    .map(|v| v as f32),
                linear_damping: rb_comp
                    .and_then(|c| c.props.get("linearDamping"))
                    .and_then(|v| v.as_f64())
                    .map(|v| v as f32),
                angular_damping: rb_comp
                    .and_then(|c| c.props.get("angularDamping"))
                    .and_then(|v| v.as_f64())
                    .map(|v| v as f32),
                gravity_scale: rb_comp
                    .and_then(|c| c.props.get("gravityScale"))
                    .and_then(|v| v.as_f64())
                    .map(|v| v as f32),
                lock_rotations: rb_comp
                    .map(|c| c.prop_bool("lockRotations", false))
                    .unwrap_or(false),
                is_trigger: col_comp.prop_bool("isTrigger", false),
                collision_preset: col_comp
                    .prop_str("collisionPreset")
                    .and_then(CollisionPreset::from_str_name)
                    .unwrap_or(CollisionPreset::Auto),
                collision_channel: col_comp
                    .prop_str("collisionChannel")
                    .and_then(CollisionChannel::from_str_name),
                collision_mask: col_comp
                    .props
                    .get("collisionMask")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().and_then(CollisionChannel::from_str_name))
                            .collect()
                    }),
            };
            self.create_entity_physics(params);
        }

        self.flush_query_pipeline();
    }

    fn build_query_filter_groups(filter: &PhysicsQueryFilter) -> InteractionGroups {
        if filter.channels.is_empty() {
            InteractionGroups::all()
        } else {
            let mask = CollisionChannel::mask_from_slice(&filter.channels);
            InteractionGroups::new(Group::ALL, Group::from_bits_truncate(mask))
        }
    }

    fn build_query_filter_flags(filter: &PhysicsQueryFilter) -> QueryFilterFlags {
        let mut flags = QueryFilterFlags::empty();
        if !filter.include_static {
            flags |= QueryFilterFlags::EXCLUDE_FIXED;
        }
        if !filter.include_movable {
            flags |= QueryFilterFlags::ONLY_FIXED;
        }
        if !filter.include_triggers {
            flags |= QueryFilterFlags::EXCLUDE_SENSORS;
        }
        if !filter.include_solid {
            flags |= QueryFilterFlags::EXCLUDE_SOLIDS;
        }
        flags
    }

    fn query_filter_is_empty(filter: &PhysicsQueryFilter) -> bool {
        (!filter.include_solid && !filter.include_triggers)
            || (!filter.include_static && !filter.include_movable)
    }

    fn matches_query_filter(
        &self,
        handle: ColliderHandle,
        collider: &Collider,
        filter: &PhysicsQueryFilter,
        extra_excluded: Option<&HashSet<ColliderHandle>>,
    ) -> bool {
        if !collider.is_enabled() {
            return false;
        }
        if let Some(ex) = extra_excluded {
            if ex.contains(&handle) {
                return false;
            }
        }
        let is_trigger = self.sensor_handles.contains(&handle);
        if is_trigger && !filter.include_triggers {
            return false;
        }
        if !is_trigger && !filter.include_solid {
            return false;
        }
        let entity_id = self.collider_to_entity.get(&handle);
        if !filter.exclude_entity_ids.is_empty() {
            if let Some(eid) = entity_id {
                if filter.exclude_entity_ids.iter().any(|x| x == eid) {
                    return false;
                }
            }
        }
        if !filter.include_entity_ids.is_empty() {
            let Some(eid) = entity_id else {
                return false;
            };
            if !filter.include_entity_ids.iter().any(|x| x == eid) {
                return false;
            }
        }
        if !filter.required_tags.is_empty()
            || !filter.any_tags.is_empty()
            || !filter.exclude_tags.is_empty()
        {
            let tags: &[String] = entity_id
                .and_then(|eid| self.entity_tags.get(eid))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if !filter.required_tags.is_empty()
                && !filter
                    .required_tags
                    .iter()
                    .all(|req| tags.iter().any(|t| t == req))
            {
                return false;
            }
            if !filter.any_tags.is_empty()
                && !filter
                    .any_tags
                    .iter()
                    .any(|any| tags.iter().any(|t| t == any))
            {
                return false;
            }
            if !filter.exclude_tags.is_empty()
                && filter
                    .exclude_tags
                    .iter()
                    .any(|ex| tags.iter().any(|t| t == ex))
            {
                return false;
            }
        }
        true
    }

    fn build_rapier_shape(shape: &PhysicsQueryShape) -> Option<SharedShape> {
        match shape {
            PhysicsQueryShape::Sphere { radius } => {
                if !radius.is_finite() {
                    return None;
                }
                Some(SharedShape::ball(radius.max(0.001)))
            }
            PhysicsQueryShape::Box { half_extents } => {
                if !half_extents.x.is_finite()
                    || !half_extents.y.is_finite()
                    || !half_extents.z.is_finite()
                {
                    return None;
                }
                Some(SharedShape::cuboid(
                    half_extents.x.abs().max(0.001),
                    half_extents.y.abs().max(0.001),
                    half_extents.z.abs().max(0.001),
                ))
            }
            PhysicsQueryShape::Capsule {
                half_height,
                radius,
            } => {
                if !half_height.is_finite() || !radius.is_finite() {
                    return None;
                }
                Some(SharedShape::capsule_y(
                    half_height.abs().max(0.001),
                    radius.abs().max(0.001),
                ))
            }
        }
    }

    fn make_quat(rot: Quat) -> Quat {
        if rot.is_finite() && rot.length_squared() > 1e-8 {
            rot.normalize()
        } else {
            Quat::IDENTITY
        }
    }

    fn make_isometry(pos: Vec3, rot: Quat) -> Isometry<f32> {
        let q = Self::make_quat(rot);
        Isometry::from_parts(
            Translation::new(pos.x, pos.y, pos.z),
            rapier3d::na::UnitQuaternion::from_quaternion(rapier3d::na::Quaternion::new(
                q.w, q.x, q.y, q.z,
            )),
        )
    }

    fn to_vec3_doc(v: Vec3) -> ScriptVec3Doc {
        ScriptVec3Doc {
            x: v.x,
            y: v.y,
            z: v.z,
        }
    }

    pub fn query_raycast(
        &self,
        origin: Vec3,
        dir: Vec3,
        max_distance: f32,
        filter: &PhysicsQueryFilter,
    ) -> Option<PhysicsQueryHit> {
        if Self::query_filter_is_empty(filter)
            || !origin.is_finite()
            || !dir.is_finite()
            || !max_distance.is_finite()
            || max_distance <= 0.0
        {
            return None;
        }
        let dir_unit = dir.normalize_or_zero();
        if dir_unit.length_squared() < 0.5 {
            return None;
        }
        let ray = Ray::new(
            point![origin.x, origin.y, origin.z],
            vector![dir_unit.x, dir_unit.y, dir_unit.z],
        );
        let flags = Self::build_query_filter_flags(filter);
        let groups = Self::build_query_filter_groups(filter);
        let pred = |h: ColliderHandle, col: &Collider| self.matches_query_filter(h, col, filter, None);
        let qfilter = QueryFilter::from(flags).groups(groups).predicate(&pred);
        let (handle, inter) = self.query_pipeline.cast_ray_and_get_normal(
            &self.rigid_body_set,
            &self.collider_set,
            &ray,
            max_distance,
            true,
            qfilter,
        )?;
        let pt = ray.point_at(inter.time_of_impact);
        let n = Vec3::new(inter.normal.x, inter.normal.y, inter.normal.z).normalize_or_zero();
        Some(PhysicsQueryHit {
            entity_id: self.collider_to_entity.get(&handle).cloned(),
            distance: inter.time_of_impact,
            point: ScriptVec3Doc {
                x: pt.x,
                y: pt.y,
                z: pt.z,
            },
            normal: Self::to_vec3_doc(if n.length_squared() > 0.5 {
                n
            } else {
                -dir_unit
            }),
            is_trigger: self.sensor_handles.contains(&handle),
        })
    }

    pub fn query_raycast_all(
        &self,
        origin: Vec3,
        dir: Vec3,
        max_distance: f32,
        filter: &PhysicsQueryFilter,
    ) -> Vec<PhysicsQueryHit> {
        if Self::query_filter_is_empty(filter)
            || !origin.is_finite()
            || !dir.is_finite()
            || !max_distance.is_finite()
            || max_distance <= 0.0
        {
            return Vec::new();
        }
        let dir_unit = dir.normalize_or_zero();
        if dir_unit.length_squared() < 0.5 {
            return Vec::new();
        }
        let ray = Ray::new(
            point![origin.x, origin.y, origin.z],
            vector![dir_unit.x, dir_unit.y, dir_unit.z],
        );
        let flags = Self::build_query_filter_flags(filter);
        let groups = Self::build_query_filter_groups(filter);
        let pred = |h: ColliderHandle, col: &Collider| self.matches_query_filter(h, col, filter, None);
        let qfilter = QueryFilter::from(flags).groups(groups).predicate(&pred);
        let mut hits = Vec::new();
        self.query_pipeline.intersections_with_ray(
            &self.rigid_body_set,
            &self.collider_set,
            &ray,
            max_distance,
            true,
            qfilter,
            |handle, inter| {
                let pt = ray.point_at(inter.time_of_impact);
                let n = Vec3::new(inter.normal.x, inter.normal.y, inter.normal.z).normalize_or_zero();
                hits.push(PhysicsQueryHit {
                    entity_id: self.collider_to_entity.get(&handle).cloned(),
                    distance: inter.time_of_impact,
                    point: ScriptVec3Doc {
                        x: pt.x,
                        y: pt.y,
                        z: pt.z,
                    },
                    normal: Self::to_vec3_doc(if n.length_squared() > 0.5 {
                        n
                    } else {
                        -dir_unit
                    }),
                    is_trigger: self.sensor_handles.contains(&handle),
                });
                true
            },
        );
        hits.sort_by(|a, b| {
            a.distance
                .total_cmp(&b.distance)
                .then_with(|| a.entity_id.cmp(&b.entity_id))
        });
        let limit = filter.max_hits.clamp(1, 256);
        if hits.len() > limit {
            hits.truncate(limit);
        }
        hits
    }

    fn map_shape_cast_hit(
        &self,
        handle: ColliderHandle,
        origin: Vec3,
        dir_unit: Vec3,
        hit: &rapier3d::parry::query::ShapeCastHit,
    ) -> PhysicsQueryHit {
        // In Rapier's QueryPipeline::cast_shape, shape 1 is the hit world collider
        // (transformed into world space) while shape 2 is the cast shape in local space.
        let mut pt = Vec3::new(hit.witness1.x, hit.witness1.y, hit.witness1.z);
        let mut n = Vec3::new(hit.normal1.x, hit.normal1.y, hit.normal1.z).normalize_or_zero();
        if hit.status == ShapeCastStatus::PenetratingOrWithinTargetDist || !pt.is_finite() {
            if let Some(col) = self.collider_set.get(handle) {
                let proj = col.shape().project_point(
                    col.position(),
                    &point![origin.x, origin.y, origin.z],
                    true,
                );
                pt = Vec3::new(proj.point.x, proj.point.y, proj.point.z);
            } else {
                pt = origin;
            }
        }
        if n.length_squared() < 0.5 || !n.is_finite() {
            n = -dir_unit;
        }
        PhysicsQueryHit {
            entity_id: self.collider_to_entity.get(&handle).cloned(),
            distance: hit.time_of_impact.max(0.0),
            point: Self::to_vec3_doc(pt),
            normal: Self::to_vec3_doc(n),
            is_trigger: self.sensor_handles.contains(&handle),
        }
    }

    pub fn query_shape_cast(
        &self,
        shape: &PhysicsQueryShape,
        origin: Vec3,
        dir: Vec3,
        max_distance: f32,
        rot: Quat,
        filter: &PhysicsQueryFilter,
    ) -> Option<PhysicsQueryHit> {
        if Self::query_filter_is_empty(filter)
            || !origin.is_finite()
            || !dir.is_finite()
            || !max_distance.is_finite()
            || max_distance < 0.0
        {
            return None;
        }
        let dir_unit = dir.normalize_or_zero();
        if dir_unit.length_squared() < 0.5 {
            return None;
        }
        let shared = Self::build_rapier_shape(shape)?;
        let iso = Self::make_isometry(origin, rot);
        let options = ShapeCastOptions {
            max_time_of_impact: max_distance,
            target_distance: 0.0,
            stop_at_penetration: true,
            compute_impact_geometry_on_penetration: true,
        };
        let flags = Self::build_query_filter_flags(filter);
        let groups = Self::build_query_filter_groups(filter);
        let pred = |h: ColliderHandle, col: &Collider| self.matches_query_filter(h, col, filter, None);
        let qfilter = QueryFilter::from(flags).groups(groups).predicate(&pred);
        let (handle, hit) = self.query_pipeline.cast_shape(
            &self.rigid_body_set,
            &self.collider_set,
            &iso,
            &vector![dir_unit.x, dir_unit.y, dir_unit.z],
            shared.as_ref(),
            options,
            qfilter,
        )?;
        Some(self.map_shape_cast_hit(handle, origin, dir_unit, &hit))
    }

    pub fn query_shape_cast_all(
        &self,
        shape: &PhysicsQueryShape,
        origin: Vec3,
        dir: Vec3,
        max_distance: f32,
        rot: Quat,
        filter: &PhysicsQueryFilter,
    ) -> Vec<PhysicsQueryHit> {
        if Self::query_filter_is_empty(filter)
            || !origin.is_finite()
            || !dir.is_finite()
            || !max_distance.is_finite()
            || max_distance < 0.0
        {
            return Vec::new();
        }
        let dir_unit = dir.normalize_or_zero();
        if dir_unit.length_squared() < 0.5 {
            return Vec::new();
        }
        let Some(shared) = Self::build_rapier_shape(shape) else {
            return Vec::new();
        };
        let iso = Self::make_isometry(origin, rot);
        let options = ShapeCastOptions {
            max_time_of_impact: max_distance,
            target_distance: 0.0,
            stop_at_penetration: true,
            compute_impact_geometry_on_penetration: true,
        };
        let limit = filter.max_hits.clamp(1, 256);
        let flags = Self::build_query_filter_flags(filter);
        let groups = Self::build_query_filter_groups(filter);
        let mut excluded = HashSet::new();
        let mut hits = Vec::new();

        for _ in 0..limit {
            let pred = |h: ColliderHandle, col: &Collider| {
                self.matches_query_filter(h, col, filter, Some(&excluded))
            };
            let qfilter = QueryFilter::from(flags).groups(groups).predicate(&pred);
            let Some((handle, hit)) = self.query_pipeline.cast_shape(
                &self.rigid_body_set,
                &self.collider_set,
                &iso,
                &vector![dir_unit.x, dir_unit.y, dir_unit.z],
                shared.as_ref(),
                options,
                qfilter,
            ) else {
                break;
            };
            excluded.insert(handle);
            hits.push(self.map_shape_cast_hit(handle, origin, dir_unit, &hit));
        }

        hits.sort_by(|a, b| {
            a.distance
                .total_cmp(&b.distance)
                .then_with(|| a.entity_id.cmp(&b.entity_id))
        });
        hits
    }

    pub fn query_overlap(
        &self,
        shape: &PhysicsQueryShape,
        pos: Vec3,
        rot: Quat,
        filter: &PhysicsQueryFilter,
    ) -> Vec<PhysicsQueryHit> {
        if Self::query_filter_is_empty(filter) || !pos.is_finite() {
            return Vec::new();
        }
        let Some(shared) = Self::build_rapier_shape(shape) else {
            return Vec::new();
        };
        let iso = Self::make_isometry(pos, rot);
        let flags = Self::build_query_filter_flags(filter);
        let groups = Self::build_query_filter_groups(filter);
        let pred = |h: ColliderHandle, col: &Collider| self.matches_query_filter(h, col, filter, None);
        let qfilter = QueryFilter::from(flags).groups(groups).predicate(&pred);
        let center_pt = point![pos.x, pos.y, pos.z];
        let limit = filter.max_hits.clamp(1, 256);
        let mut hits = Vec::new();

        self.query_pipeline.intersections_with_shape(
            &self.rigid_body_set,
            &self.collider_set,
            &iso,
            shared.as_ref(),
            qfilter,
            |handle| {
                let (point_vec, normal_vec, dist) = if let Some(col) = self.collider_set.get(handle) {
                    let proj = col.shape().project_point(col.position(), &center_pt, true);
                    let pv = Vec3::new(proj.point.x, proj.point.y, proj.point.z);
                    let delta = pos - pv;
                    let d = if proj.is_inside { 0.0 } else { delta.length() };
                    let n = if delta.length_squared() > 1e-8 {
                        delta.normalize()
                    } else {
                        let col_pos = col.translation();
                        let fallback = pos - Vec3::new(col_pos.x, col_pos.y, col_pos.z);
                        if fallback.length_squared() > 1e-8 {
                            fallback.normalize()
                        } else {
                            Vec3::Y
                        }
                    };
                    (pv, n, d)
                } else {
                    (pos, Vec3::Y, 0.0)
                };
                hits.push(PhysicsQueryHit {
                    entity_id: self.collider_to_entity.get(&handle).cloned(),
                    distance: dist,
                    point: Self::to_vec3_doc(point_vec),
                    normal: Self::to_vec3_doc(normal_vec),
                    is_trigger: self.sensor_handles.contains(&handle),
                });
                hits.len() < limit
            },
        );

        hits.sort_by(|a, b| {
            a.distance
                .total_cmp(&b.distance)
                .then_with(|| a.entity_id.cmp(&b.entity_id))
        });
        hits
    }

    pub fn execute_query(&self, req: &PhysicsQueryRequest) -> PhysicsQueryResponse {
        let hits = match req {
            PhysicsQueryRequest::Raycast {
                origin,
                direction,
                max_distance,
                filter,
            } => self
                .query_raycast(
                    Vec3::new(origin.x, origin.y, origin.z),
                    Vec3::new(direction.x, direction.y, direction.z),
                    *max_distance,
                    filter,
                )
                .into_iter()
                .collect(),
            PhysicsQueryRequest::RaycastAll {
                origin,
                direction,
                max_distance,
                filter,
            } => self.query_raycast_all(
                Vec3::new(origin.x, origin.y, origin.z),
                Vec3::new(direction.x, direction.y, direction.z),
                *max_distance,
                filter,
            ),
            PhysicsQueryRequest::ShapeCast {
                shape,
                origin,
                direction,
                max_distance,
                rotation,
                filter,
            } => {
                let rot = rotation
                    .map(|q| Quat::from_xyzw(q.x, q.y, q.z, q.w))
                    .unwrap_or(Quat::IDENTITY);
                self.query_shape_cast(
                    shape,
                    Vec3::new(origin.x, origin.y, origin.z),
                    Vec3::new(direction.x, direction.y, direction.z),
                    *max_distance,
                    rot,
                    filter,
                )
                .into_iter()
                .collect()
            }
            PhysicsQueryRequest::ShapeCastAll {
                shape,
                origin,
                direction,
                max_distance,
                rotation,
                filter,
            } => {
                let rot = rotation
                    .map(|q| Quat::from_xyzw(q.x, q.y, q.z, q.w))
                    .unwrap_or(Quat::IDENTITY);
                self.query_shape_cast_all(
                    shape,
                    Vec3::new(origin.x, origin.y, origin.z),
                    Vec3::new(direction.x, direction.y, direction.z),
                    *max_distance,
                    rot,
                    filter,
                )
            }
            PhysicsQueryRequest::Overlap {
                shape,
                position,
                rotation,
                filter,
            } => {
                let rot = rotation
                    .map(|q| Quat::from_xyzw(q.x, q.y, q.z, q.w))
                    .unwrap_or(Quat::IDENTITY);
                self.query_overlap(
                    shape,
                    Vec3::new(position.x, position.y, position.z),
                    rot,
                    filter,
                )
            }
        };
        PhysicsQueryResponse { hits }
    }
}
