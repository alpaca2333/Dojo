use dojo_schema::{ComponentDoc, ResolvedEntityDoc};
use glam::{Quat, Vec3};
use rapier3d::{
    control::{CharacterCollision, KinematicCharacterController},
    parry::query::ShapeCastOptions,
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
    pub body_type: BodyKind,
    pub position: Vec3,
    pub quaternion: Quat,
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
}

impl Default for EntityPhysicsParams {
    fn default() -> Self {
        Self {
            entity_id: String::new(),
            body_type: BodyKind::Fixed,
            position: Vec3::ZERO,
            quaternion: Quat::IDENTITY,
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
        }
    }
}

#[derive(Debug, Clone)]
pub struct EntityPhysicsHandle {
    pub entity_id: String,
    pub body_handle: RigidBodyHandle,
    pub collider_handle: ColliderHandle,
    pub body_type: BodyKind,
    pub is_trigger: bool,
    pub offset: [f32; 3],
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

    pub fn create_entity_physics(&mut self, params: EntityPhysicsParams) -> EntityPhysicsHandle {
        self.remove_entity_physics(&params.entity_id);

        let mut body_builder = match params.body_type {
            BodyKind::Dynamic => RigidBodyBuilder::dynamic(),
            BodyKind::Kinematic => RigidBodyBuilder::kinematic_position_based(),
            BodyKind::Fixed => RigidBodyBuilder::fixed(),
        };

        let world_offset = params.quaternion * Vec3::from_array(params.offset);
        let world_pos = params.position + world_offset;
        let q = params.quaternion.normalize();
        let iso = Isometry::from_parts(
            Translation::new(world_pos.x, world_pos.y, world_pos.z),
            rapier3d::na::UnitQuaternion::from_quaternion(rapier3d::na::Quaternion::new(q.w, q.x, q.y, q.z)),
        );
        body_builder = body_builder.position(iso);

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
        }

        let body_handle = self.rigid_body_set.insert(body_builder.build());

        let radius = params.radius.max(0.02);
        let height = params.height.max(0.04);
        let mut col_builder = match params.shape {
            ColliderShapeKind::Sphere => ColliderBuilder::ball(radius),
            ColliderShapeKind::Capsule => {
                ColliderBuilder::capsule_y((height * 0.5).max(0.01), radius)
            }
            ColliderShapeKind::Cylinder => {
                ColliderBuilder::cylinder((height * 0.5).max(0.01), radius)
            }
            ColliderShapeKind::Box => ColliderBuilder::cuboid(
                (params.size[0] * 0.5).max(0.01),
                (params.size[1] * 0.5).max(0.01),
                (params.size[2] * 0.5).max(0.01),
            ),
        };

        col_builder = col_builder
            .friction(params.friction)
            .restitution(params.restitution)
            .active_events(ActiveEvents::COLLISION_EVENTS);

        if params.body_type == BodyKind::Dynamic {
            if let Some(m) = params.mass {
                col_builder = col_builder.mass(m.max(0.01));
            }
        }
        if params.is_trigger {
            col_builder = col_builder.sensor(true);
        }

        let collider_handle = self.collider_set.insert_with_parent(
            col_builder.build(),
            body_handle,
            &mut self.rigid_body_set,
        );

        self.register_collider_entity(collider_handle, params.entity_id.clone(), params.is_trigger);

        let handle = EntityPhysicsHandle {
            entity_id: params.entity_id.clone(),
            body_handle,
            collider_handle,
            body_type: params.body_type,
            is_trigger: params.is_trigger,
            offset: params.offset,
        };
        self.entity_handles.insert(params.entity_id, handle.clone());
        handle
    }

    pub fn remove_entity_physics(&mut self, entity_id: &str) {
        if let Some(existing) = self.entity_handles.remove(entity_id) {
            self.collider_to_entity.remove(&existing.collider_handle);
            self.sensor_handles.remove(&existing.collider_handle);
            self.rigid_body_set.remove(
                existing.body_handle,
                &mut self.island_manager,
                &mut self.collider_set,
                &mut self.impulse_joint_set,
                &mut self.multibody_joint_set,
                true,
            );
        }
    }

    pub fn get_entity_physics(&self, entity_id: &str) -> Option<&EntityPhysicsHandle> {
        self.entity_handles.get(entity_id)
    }

    pub fn flush_query_pipeline(&mut self) {
        self.query_pipeline.update(&self.collider_set);
    }

    pub fn set_kinematic_target(&mut self, entity_id: &str, pos: Vec3, rot: Quat) {
        if let Some(h) = self.entity_handles.get(entity_id).cloned() {
            let world_offset = rot * Vec3::from_array(h.offset);
            let p = pos + world_offset;
            let q = rot.normalize();
            if let Some(rb) = self.rigid_body_set.get_mut(h.body_handle) {
                rb.set_next_kinematic_position(Isometry::from_parts(
                    Translation::new(p.x, p.y, p.z),
                    rapier3d::na::UnitQuaternion::from_quaternion(rapier3d::na::Quaternion::new(q.w, q.x, q.y, q.z)),
                ));
            }
        }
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
        let mut filter = QueryFilter::default().exclude_sensors();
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
        let pt = ray.point_at(inter.time_of_impact);
        let n = Vec3::new(inter.normal.x, inter.normal.y, inter.normal.z).normalize_or_zero();
        Some(RaycastHit {
            toi: inter.time_of_impact,
            point: Vec3::new(pt.x, pt.y, pt.z),
            normal: n,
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
        let mut filter = QueryFilter::default().exclude_sensors();
        if let Some(ex) = exclude {
            filter = filter.exclude_collider(ex);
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
        let filter = QueryFilter::default()
            .exclude_sensors()
            .exclude_collider(collider_handle);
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
    /// (computing world transforms across parent-child chains).
    pub fn build_from_resolved_scene(&mut self, resolved: &[ResolvedEntityDoc]) {
        let mut by_id: HashMap<&str, &ResolvedEntityDoc> = HashMap::with_capacity(resolved.len());
        for r in resolved {
            by_id.insert(r.entity.id.as_str(), r);
        }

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

        for r in resolved {
            if !r.entity.enabled {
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

            let body_type = match rb_comp.and_then(|c| c.prop_str("bodyType")) {
                Some("dynamic") => BodyKind::Dynamic,
                Some("kinematic") => BodyKind::Kinematic,
                _ => BodyKind::Fixed,
            };

            let shape = match col_comp.prop_str("shape").unwrap_or("box") {
                "sphere" => ColliderShapeKind::Sphere,
                "capsule" => ColliderShapeKind::Capsule,
                "cylinder" => ColliderShapeKind::Cylinder,
                _ => ColliderShapeKind::Box,
            };

            let (wpos, wrot, wscale) = world_tr(&r.entity.id, &by_id, 0);
            let raw_size = col_comp.prop_vec3("size", [1.0, 1.0, 1.0]);
            let size = [
                raw_size[0] * wscale.x.abs(),
                raw_size[1] * wscale.y.abs(),
                raw_size[2] * wscale.z.abs(),
            ];
            let radius = col_comp.prop_f32("radius", 0.5) * wscale.x.abs().max(wscale.z.abs());
            let height = col_comp.prop_f32("height", 1.0) * wscale.y.abs();

            let params = EntityPhysicsParams {
                entity_id: r.entity.id.clone(),
                body_type,
                position: wpos,
                quaternion: wrot,
                shape,
                size,
                radius,
                height,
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
            };
            self.create_entity_physics(params);
        }

        self.flush_query_pipeline();
    }
}
