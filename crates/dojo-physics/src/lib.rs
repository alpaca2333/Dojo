//! Pure-Rust Rapier3D physics wrapper, CharacterController, and TriggerOverlap system.
//! Zero Bevy dependencies for deterministic headless testing and parity with `verify:cc`.

pub mod character_controller;
pub mod world;

pub use character_controller::{
    CharacterController, CharacterControllerConfig, CharacterControllerWorldMotionOverride,
    RootMotionDelta,
};
pub use world::{
    BodyKind, ColliderShapeKind, EntityPhysicsHandle, EntityPhysicsParams, GroundRayHit,
    PhysicsWorld, RaycastHit, ShapeCastHit, TriggerEventKind, TriggerOverlapEvent,
};

#[cfg(test)]
mod tests {
    use super::*;
    use dojo_schema::{resolve_scene_prefabs, SceneDocument};
    use glam::Vec3;
    use std::path::PathBuf;

    fn load_playground_physics() -> PhysicsWorld {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let assets_dir = manifest_dir.join("../../assets");
        let raw = std::fs::read_to_string(assets_dir.join("scenes/Playground.dscene.json"))
            .expect("Playground.dscene.json");
        let doc: SceneDocument = serde_json::from_str(&raw).expect("parse Playground");
        let resolved = resolve_scene_prefabs(&doc, &|rel| {
            let s = std::fs::read_to_string(assets_dir.join(rel)).ok()?;
            serde_json::from_str(&s).ok()
        });
        let gravity = doc
            .world_settings
            .as_ref()
            .map(|w| w.gravity)
            .unwrap_or([0.0, -16.0, 0.0]);
        let mut physics = PhysicsWorld::new(gravity);
        physics.build_from_resolved_scene(&resolved.entities);
        physics
    }

    struct SimMetrics {
        pos: Vec3,
        grounded_ratio: f32,
        max_horiz_speed: f32,
    }

    fn simulate(
        hz: u32,
        start: [f32; 3],
        dir: Vec3,
        seconds: f32,
        sprint: bool,
        speed_override: Option<f32>,
    ) -> SimMetrics {
        let mut physics = load_playground_physics();
        let mut cc = CharacterController::new(
            &mut physics,
            Some("player_spawn".to_string()),
            CharacterControllerConfig::default(),
        );
        cc.teleport(&mut physics, start[0], start[1], start[2]);

        let dt = 1.0 / hz as f32;
        let frames = (seconds * hz as f32).round() as u32;
        let mut grounded_frames = 0u32;
        let mut max_tick_speed = 0.0_f32;
        let mut prev = cc.position;

        for _ in 0..frames {
            cc.update(
                &mut physics,
                dt,
                dir,
                sprint,
                false,
                false,
                RootMotionDelta::default(),
                false,
                speed_override,
                None,
                None,
                None,
            );
            physics.step(dt, None);
            let tick_spd = (cc.position.x - prev.x).hypot(cc.position.z - prev.z) / dt;
            if tick_spd > max_tick_speed {
                max_tick_speed = tick_spd;
            }
            prev = cc.position;
            if cc.is_grounded {
                grounded_frames += 1;
            }
        }

        SimMetrics {
            pos: cc.position,
            grounded_ratio: grounded_frames as f32 / frames as f32,
            max_horiz_speed: max_tick_speed,
        }
    }

    #[test]
    fn verify_cc_parity_all_five_suites() {
        const DECK_TOP: f32 = 8.0 * 0.18; // 1.44m

        // 1. Staircase climb frame-rate independence (60/90/120/144/240Hz)
        for hz in [60, 90, 120, 144, 240] {
            let r = simulate(hz, [4.5, 0.0, 0.2], Vec3::Z, 3.0, false, None);
            assert!(
                r.pos.y > DECK_TOP - 0.05,
                "stairs not climbable at {hz}Hz (y={:.3})",
                r.pos.y
            );
            assert!(
                r.grounded_ratio > 0.99,
                "lost ground on stairs at {hz}Hz (grounded={:.1}%)",
                r.grounded_ratio * 100.0
            );
            assert!(
                r.max_horiz_speed < 1.75 * 1.15,
                "step-up amplified speed at {hz}Hz ({:.2} m/s)",
                r.max_horiz_speed
            );
        }

        // 2. Sprint stairs
        for hz in [60, 144] {
            let r = simulate(hz, [4.5, 0.0, 0.2], Vec3::Z, 2.0, true, None);
            assert!(
                r.pos.y > DECK_TOP - 0.05,
                "sprint stairs failed at {hz}Hz (y={:.3})",
                r.pos.y
            );
        }

        // 3. Slow walk (0.3 m/s)
        for hz in [60, 144] {
            let r = simulate(hz, [4.5, 0.0, 0.2], Vec3::Z, 9.0, false, Some(0.3));
            assert!(r.pos.y > 0.5, "slow walk failed at {hz}Hz (y={:.3})", r.pos.y);
            assert!(
                r.max_horiz_speed < 0.3 * 1.6,
                "slow walk speed spike at {hz}Hz ({:.2} m/s)",
                r.max_horiz_speed
            );
        }

        // 4. Rises above MAX_STEP_HEIGHT stay blocked
        for hz in [60, 144] {
            let stone = simulate(hz, [2.7, 0.0, -3.6], Vec3::Z, 2.0, false, None);
            assert!(
                stone.pos.y < 0.05,
                "{hz}Hz climbed 0.38m stone (y={:.3})",
                stone.pos.y
            );
            let wall = simulate(hz, [1.4, 0.0, 3.0], Vec3::Z, 2.0, false, None);
            assert!(
                wall.pos.y < 0.05,
                "{hz}Hz climbed 1.44m deck wall (y={:.3})",
                wall.pos.y
            );
        }

        // 5. Flat floor & ledge drop
        for hz in [60, 144] {
            let flat = simulate(hz, [0.0, 0.0, -10.0], Vec3::Z, 3.0, true, None);
            assert!(
                (flat.grounded_ratio - 1.0).abs() < 1e-6 && flat.pos.y.abs() < 0.02,
                "flat floor unstable at {hz}Hz"
            );
            let drop = simulate(hz, [1.4, DECK_TOP, 5.0], Vec3::NEG_Z, 3.0, false, None);
            assert!(
                drop.pos.y < 0.05 && drop.grounded_ratio < 0.99,
                "ledge drop failed at {hz}Hz (y={:.3}, grounded={:.3})",
                drop.pos.y,
                drop.grounded_ratio
            );
        }
    }

    #[test]
    fn verify_trigger_sensor_overlap_without_blocking() {
        let mut physics = load_playground_physics();
        let mut cc = CharacterController::new(
            &mut physics,
            Some("player_spawn".to_string()),
            CharacterControllerConfig::default(),
        );
        // SlidingGate trigger zone is centered around [7.5, 1.0, -4.0]
        cc.teleport(&mut physics, 7.5, 0.0, -7.0);
        let mut entered = false;
        let mut exited = false;
        let mut events = Vec::new();
        let dt = 1.0 / 60.0;
        for _ in 0..240 {
            cc.update(
                &mut physics,
                dt,
                Vec3::Z,
                true,
                false,
                false,
                RootMotionDelta::default(),
                false,
                None,
                None,
                None,
                None,
            );
            if entered {
                // Simulate SlidingDoor.ts lifting the kinematic door panel out of the way
                physics.set_kinematic_target(
                    "demo_sliding_gate/door_panel",
                    Vec3::new(7.5, 4.3, -4.0),
                    glam::Quat::IDENTITY,
                );
            }
            events.clear();
            physics.step(dt, Some(&mut events));
            for ev in &events {
                if ev.trigger_entity_id == "demo_sliding_gate/trigger_zone"
                    && ev.other_entity_id == "player_spawn"
                {
                    match ev.kind {
                        TriggerEventKind::Enter => entered = true,
                        TriggerEventKind::Exit => exited = true,
                    }
                }
            }
        }
        assert!(entered, "player must trigger onTriggerEnter on SlidingGate sensor");
        assert!(exited, "player must trigger onTriggerExit after walking through sensor");
        assert!(
            cc.position.z > -1.0,
            "sensor must not block player movement (z={:.2})",
            cc.position.z
        );
    }

    #[test]
    fn verify_fixed_accel_decel_and_turn_rate() {
        let mut physics = load_playground_physics();
        // Exact BP_LFPCharacter_LianQiShi CharMoveComp + C02_LianQiShi_BasicAttr values
        let cfg = CharacterControllerConfig {
            run_speed: 6.0,
            acceleration: 40.96,
            deceleration: 20.48,
            ground_friction: 8.0,
            braking_friction: 2.0,
            turn_rate_deg: 640.0,
            ..CharacterControllerConfig::default()
        };
        let mut cc = CharacterController::new(&mut physics, Some("player".to_string()), cfg);
        cc.teleport(&mut physics, -10.0, 0.0, -10.0);

        let dt = 1.0 / 60.0;
        // 1) Accelerate forward (+Z): 0 -> 6.0 m/s at 40.96 m/s^2 takes ~0.146s (~9 frames)
        for _ in 0..6 {
            cc.update(&mut physics, dt, Vec3::Z, true, false, false, RootMotionDelta::default(), false, Some(6.0), None, None, None);
            physics.step(dt, None);
        }
        let spd_6 = cc.velocity.x.hypot(cc.velocity.z);
        assert!((spd_6 - 40.96 * 6.0 * dt).abs() < 0.25, "expected accel ~4.10 m/s, got {spd_6:.3}");

        for _ in 0..6 {
            cc.update(&mut physics, dt, Vec3::Z, true, false, false, RootMotionDelta::default(), false, Some(6.0), None, None, None);
            physics.step(dt, None);
        }
        let spd_top = cc.velocity.x.hypot(cc.velocity.z);
        assert!((spd_top - 6.0).abs() < 0.1, "expected clamped run speed 6.0 m/s, got {spd_top:.3}");

        // 2) Turn 90 deg right (+X) at constant 640 deg/s + GroundFriction=8.0
        cc.update(&mut physics, dt, Vec3::X, true, false, false, RootMotionDelta::default(), false, Some(6.0), None, None, None);
        let fwd1 = cc.quaternion * Vec3::Z;
        let yaw1_deg = fwd1.x.atan2(fwd1.z).to_degrees();
        assert!((yaw1_deg - (640.0 * dt)).abs() < 0.2, "expected 1-frame yaw {:.2} deg, got {:.2}", 640.0 * dt, yaw1_deg);

        for _ in 0..9 {
            cc.update(&mut physics, dt, Vec3::X, true, false, false, RootMotionDelta::default(), false, Some(6.0), None, None, None);
            physics.step(dt, None);
        }
        let fwd_done = cc.quaternion * Vec3::Z;
        assert!((fwd_done.x.atan2(fwd_done.z).to_degrees() - 90.0).abs() < 0.5);
        let spd_after_turn = cc.velocity.x.hypot(cc.velocity.z);
        assert!((spd_after_turn - 6.0).abs() < 0.1, "GroundFriction=8 should keep speed ~6.0 m/s after turn, got {spd_after_turn:.3}");

        // 3) UE ApplyVelocityBraking (BrakingDeceleration=20.48, BrakingFriction=2.0):
        //    6.0 -> 0 in ~0.23s (~14 frames)
        let mut expected_spd = spd_after_turn;
        for _ in 0..7 {
            cc.update(&mut physics, dt, Vec3::ZERO, false, false, false, RootMotionDelta::default(), false, Some(6.0), None, None, None);
            physics.step(dt, None);
            expected_spd = (expected_spd - (2.0 * expected_spd + 20.48) * dt).max(0.0);
        }
        let spd_mid = cc.velocity.x.hypot(cc.velocity.z);
        assert!(
            (spd_mid - expected_spd).abs() < 0.15,
            "expected UE braking curve ~{expected_spd:.3} m/s, got {spd_mid:.3}"
        );

        for _ in 0..10 {
            cc.update(&mut physics, dt, Vec3::ZERO, false, false, false, RootMotionDelta::default(), false, Some(6.0), None, None, None);
            physics.step(dt, None);
        }
        assert!(cc.velocity.x.hypot(cc.velocity.z) < 0.01, "expected full stop");
    }

    #[test]
    fn verify_general_hit_detection_queries_and_filters() {
        use dojo_schema::{PhysicsQueryFilter, PhysicsQueryRequest, PhysicsQueryShape, ScriptVec3Doc};

        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "attacker".into(),
            body_type: BodyKind::Kinematic,
            position: Vec3::new(0.0, 1.0, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.35,
            height: 1.0,
            ..Default::default()
        });
        physics.register_entity_tags("attacker".into(), vec!["player".into()]);

        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "trigger_aura".into(),
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, 1.0, 2.0),
            shape: ColliderShapeKind::Box,
            size: [2.0, 2.0, 1.0],
            is_trigger: true,
            ..Default::default()
        });
        physics.register_entity_tags("trigger_aura".into(), vec!["hazard".into()]);

        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "enemy_front".into(),
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, 1.0, 4.0),
            shape: ColliderShapeKind::Box,
            size: [1.0, 2.0, 1.0],
            ..Default::default()
        });
        physics.register_entity_tags("enemy_front".into(), vec!["enemy".into(), "armored".into()]);

        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "enemy_back".into(),
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, 1.0, 7.0),
            shape: ColliderShapeKind::Sphere,
            radius: 0.6,
            ..Default::default()
        });
        physics.register_entity_tags("enemy_back".into(), vec!["enemy".into()]);
        physics.flush_query_pipeline();

        // 1. Raycast excludes sensors by default, hits self unless excluded
        let hit_self = physics.query_raycast(
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::Z,
            20.0,
            &PhysicsQueryFilter::default(),
        );
        assert_eq!(hit_self.as_ref().and_then(|h| h.entity_id.as_deref()), Some("attacker"));

        let hit_enemy = physics.query_raycast(
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::Z,
            20.0,
            &PhysicsQueryFilter {
                exclude_entity_ids: vec!["attacker".into()],
                ..Default::default()
            },
        );
        let hit_enemy = hit_enemy.expect("must hit enemy_front and skip trigger_aura");
        assert_eq!(hit_enemy.entity_id.as_deref(), Some("enemy_front"));
        assert!((hit_enemy.distance - 3.5).abs() < 0.02);

        // 2. Raycast with include_triggers = true hits trigger_aura first
        let hit_trig = physics.query_raycast(
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::Z,
            20.0,
            &PhysicsQueryFilter {
                exclude_entity_ids: vec!["attacker".into()],
                include_triggers: true,
                ..Default::default()
            },
        ).expect("must hit trigger");
        assert_eq!(hit_trig.entity_id.as_deref(), Some("trigger_aura"));
        assert!(hit_trig.is_trigger);

        // 3. RaycastAll sorted by distance + tag filtering
        let all_hits = physics.query_raycast_all(
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::Z,
            20.0,
            &PhysicsQueryFilter {
                exclude_entity_ids: vec!["attacker".into()],
                required_tags: vec!["enemy".into()],
                ..Default::default()
            },
        );
        let ids: Vec<_> = all_hits.iter().filter_map(|h| h.entity_id.as_deref()).collect();
        assert_eq!(ids, vec!["enemy_front", "enemy_back"]);

        // 4. ShapeCastAll (melee sweep along +Z)
        let sweep_hits = physics.query_shape_cast_all(
            &PhysicsQueryShape::Sphere { radius: 0.45 },
            Vec3::new(0.0, 1.0, 0.5),
            Vec3::Z,
            8.0,
            glam::Quat::IDENTITY,
            &PhysicsQueryFilter {
                exclude_entity_ids: vec!["attacker".into()],
                ..Default::default()
            },
        );
        let sweep_ids: Vec<_> = sweep_hits.iter().filter_map(|h| h.entity_id.as_deref()).collect();
        assert_eq!(sweep_ids, vec!["enemy_front", "enemy_back"]);
        // Contact points and outward normals must be in world space on the hit colliders,
        // not in the cast shape's local space around the world origin.
        let front = &sweep_hits[0];
        assert!((front.point.x - 0.0).abs() < 0.02);
        assert!((front.point.y - 1.0).abs() < 0.02);
        assert!((front.point.z - 3.5).abs() < 0.02);
        assert!(front.normal.z < -0.95, "expected outward -Z normal, got {:?}", front.normal);
        let back = &sweep_hits[1];
        assert!((back.point.x - 0.0).abs() < 0.02);
        assert!((back.point.y - 1.0).abs() < 0.02);
        assert!((back.point.z - 6.4).abs() < 0.02);
        assert!(back.normal.z < -0.95, "expected outward -Z normal, got {:?}", back.normal);

        // 5. Overlap sphere around (0, 1, 4.5) radius 2.5 hits both enemy_front and enemy_back
        let overlap_res = physics.execute_query(&PhysicsQueryRequest::Overlap {
            shape: PhysicsQueryShape::Sphere { radius: 2.5 },
            position: ScriptVec3Doc { x: 0.0, y: 1.0, z: 4.5 },
            rotation: None,
            filter: PhysicsQueryFilter {
                exclude_tags: vec!["armored".into()],
                ..Default::default()
            },
        });
        let overlap_ids: Vec<_> = overlap_res
            .hits
            .iter()
            .filter_map(|h| h.entity_id.as_deref())
            .collect();
        assert_eq!(overlap_ids, vec!["enemy_back"]);

        // 6. Disabling entity removes it from hit detection immediately
        physics.set_entity_enabled("enemy_front", false);
        let after_disable = physics.query_raycast(
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::Z,
            20.0,
            &PhysicsQueryFilter {
                exclude_entity_ids: vec!["attacker".into()],
                ..Default::default()
            },
        ).expect("must fall through to enemy_back");
        assert_eq!(after_disable.entity_id.as_deref(), Some("enemy_back"));

        physics.set_entity_enabled("enemy_front", true);
        let after_enable = physics.query_raycast(
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::Z,
            20.0,
            &PhysicsQueryFilter {
                exclude_entity_ids: vec!["attacker".into()],
                ..Default::default()
            },
        ).expect("must hit enemy_front again");
        assert_eq!(after_enable.entity_id.as_deref(), Some("enemy_front"));
    }

    #[test]
    fn verify_static_movable_isolation_and_collider_sync() {
        use dojo_schema::{EntityMobility, PhysicsQueryFilter, PhysicsQueryShape};
        use glam::Quat;

        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        let floor_h = physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "gym_floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.25, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 0.5, 40.0],
            ..Default::default()
        });
        let wall_h = physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "wall".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(2.0, 2.0, 0.0),
            shape: ColliderShapeKind::Box,
            size: [1.0, 4.0, 6.0],
            ..Default::default()
        });
        let trig_h = physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "trig".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(-2.0, 1.0, 0.0),
            shape: ColliderShapeKind::Box,
            size: [2.0, 2.0, 2.0],
            is_trigger: true,
            ..Default::default()
        });
        let dummy_h = physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "dummy".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(0.0, 0.9, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.35,
            height: 1.1,
            ..Default::default()
        });
        let proj_h = physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "proj".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Dynamic,
            position: Vec3::new(0.9, 0.5, 0.0),
            shape: ColliderShapeKind::Sphere,
            radius: 0.25,
            collision_preset: dojo_schema::CollisionPreset::WorldOnlyPhysics,
            ..Default::default()
        });
        physics.flush_query_pipeline();

        // 1. Static colliders have no RigidBody; movable colliders do.
        assert!(floor_h.body_handle.is_none());
        assert!(wall_h.body_handle.is_none());
        assert!(trig_h.body_handle.is_none());
        assert!(dummy_h.body_handle.is_some());
        assert!(proj_h.body_handle.is_some());

        // 2. QueryFilter include_static / include_movable isolation.
        let movable_hits = physics.query_overlap(
            &PhysicsQueryShape::Sphere { radius: 5.0 },
            Vec3::new(0.0, 1.0, 0.0),
            Quat::IDENTITY,
            &PhysicsQueryFilter {
                include_static: false,
                ..Default::default()
            },
        );
        let movable_ids: Vec<_> = movable_hits
            .iter()
            .filter_map(|h| h.entity_id.as_deref())
            .collect();
        assert!(movable_ids.contains(&"dummy"));
        assert!(movable_ids.contains(&"proj"));
        assert!(!movable_ids.contains(&"gym_floor"));
        assert!(!movable_ids.contains(&"wall"));

        let static_hits = physics.query_overlap(
            &PhysicsQueryShape::Sphere { radius: 5.0 },
            Vec3::new(0.0, 1.0, 0.0),
            Quat::IDENTITY,
            &PhysicsQueryFilter {
                include_movable: false,
                ..Default::default()
            },
        );
        let static_ids: Vec<_> = static_hits
            .iter()
            .filter_map(|h| h.entity_id.as_deref())
            .collect();
        assert!(static_ids.contains(&"gym_floor"));
        assert!(static_ids.contains(&"wall"));
        assert!(!static_ids.contains(&"dummy"));
        assert!(!static_ids.contains(&"proj"));

        // 3. Kinematic slide displacement: flush with floor (clearance 0) + ignores GROUP_3 proj, stops at static wall.
        let slide = physics.compute_kinematic_slide_displacement(
            "dummy",
            Vec3::new(1.0, 0.0, 0.0),
            1.0 / 60.0,
        );
        assert!(
            slide.x > 0.9,
            "capsule resting flush on floor must slide past GROUP_3 sphere, got {:?}",
            slide
        );
        let wall_slide = physics.compute_kinematic_slide_displacement(
            "dummy",
            Vec3::new(3.0, 0.0, 0.0),
            1.0 / 60.0,
        );
        // Wall front face is at x = 1.5; dummy radius is 0.35 -> max x before wall is <= 1.16
        assert!(
            wall_slide.x < 1.25 && wall_slide.x > 0.5,
            "capsule must stop cleanly in front of static wall, got {:?}",
            wall_slide
        );

        // 4. sync_movable_transform updates collider world pose & scaled shape immediately.
        assert!(physics.sync_movable_transform(
            "dummy",
            Vec3::new(0.0, 0.9, 3.0),
            Quat::IDENTITY,
            Vec3::splat(2.0),
            true,
        ));
        let (col_pos, _) = physics
            .get_collider_world_transform("dummy")
            .expect("dummy collider world transform");
        assert!((col_pos - Vec3::new(0.0, 0.9, 3.0)).length() < 1e-4);
        let scaled_hit = physics
            .query_raycast(
                Vec3::new(0.0, 0.9, 5.0),
                Vec3::NEG_Z,
                5.0,
                &PhysicsQueryFilter::default(),
            )
            .expect("raycast hits moved & scaled dummy");
        assert_eq!(scaled_hit.entity_id.as_deref(), Some("dummy"));
        // Scaled radius = 0.35 * 2 = 0.7 -> front hit around z = 3.7 (distance ~ 1.3 from z = 5.0)
        assert!(
            (scaled_hit.distance - 1.3).abs() < 0.05,
            "scaled collider radius must shrink raycast distance to ~1.3, got {}",
            scaled_hit.distance
        );

        // 5. Parentless static trigger still emits Enter/Exit overlap events when kinematic enters & exits.
        let mut events = Vec::new();
        physics.sync_movable_transform(
            "dummy",
            Vec3::new(-2.0, 1.0, 0.0),
            Quat::IDENTITY,
            Vec3::ONE,
            false,
        );
        physics.step(1.0 / 60.0, Some(&mut events));
        assert!(
            events.iter().any(|ev| {
                ev.kind == TriggerEventKind::Enter
                    && ev.trigger_entity_id == "trig"
                    && ev.other_entity_id == "dummy"
            }),
            "expected trigger Enter from static parentless trigger, got {:?}",
            events
        );

        events.clear();
        physics.sync_movable_transform(
            "dummy",
            Vec3::new(0.0, 1.0, 0.0),
            Quat::IDENTITY,
            Vec3::ONE,
            false,
        );
        physics.step(1.0 / 60.0, Some(&mut events));
        assert!(
            events.iter().any(|ev| {
                ev.kind == TriggerEventKind::Exit
                    && ev.trigger_entity_id == "trig"
                    && ev.other_entity_id == "dummy"
            }),
            "expected trigger Exit from static parentless trigger, got {:?}",
            events
        );
    }

    #[test]
    fn verify_shape_cast_returns_world_space_contact_point_and_normal() {
        use dojo_schema::{PhysicsQueryFilter, PhysicsQueryShape};
        use glam::Quat;

        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "far_dummy".into(),
            body_type: BodyKind::Fixed,
            position: Vec3::new(12.0, 1.5, -8.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.4,
            height: 1.0,
            ..Default::default()
        });
        physics.flush_query_pipeline();

        let origin = Vec3::new(9.0, 1.5, -8.0);
        let dir = Vec3::X;
        let shape = PhysicsQueryShape::Sphere { radius: 0.32 };
        let filter = PhysicsQueryFilter::default();

        let single = physics
            .query_shape_cast(&shape, origin, dir, 5.0, Quat::IDENTITY, &filter)
            .expect("shape cast must hit far_dummy");
        assert_eq!(single.entity_id.as_deref(), Some("far_dummy"));
        assert!((single.point.x - 11.6).abs() < 0.02, "got {:?}", single.point);
        assert!((single.point.y - 1.5).abs() < 0.02, "got {:?}", single.point);
        assert!((single.point.z - (-8.0)).abs() < 0.02, "got {:?}", single.point);
        assert!(single.normal.x < -0.95, "expected outward -X normal, got {:?}", single.normal);

        let all = physics.query_shape_cast_all(&shape, origin, dir, 5.0, Quat::IDENTITY, &filter);
        assert_eq!(all.len(), 1);
        assert!((all[0].point.x - 11.6).abs() < 0.02, "got {:?}", all[0].point);
        assert!((all[0].point.y - 1.5).abs() < 0.02, "got {:?}", all[0].point);
        assert!((all[0].point.z - (-8.0)).abs() < 0.02, "got {:?}", all[0].point);
        assert!(all[0].normal.x < -0.95, "expected outward -X normal, got {:?}", all[0].normal);

        // Initial penetration fallback also returns a world-space point on the collider.
        let pen_origin = Vec3::new(11.4, 1.5, -8.0);
        let pen = physics
            .query_shape_cast(&shape, pen_origin, dir, 2.0, Quat::IDENTITY, &filter)
            .expect("penetrating shape cast must hit far_dummy");
        assert!((pen.point.x - 11.6).abs() < 0.02, "got {:?}", pen.point);
        assert!((pen.point.y - 1.5).abs() < 0.02, "got {:?}", pen.point);
        assert!((pen.point.z - (-8.0)).abs() < 0.02, "got {:?}", pen.point);
    }

    #[test]
    fn verify_collision_channels_presets_and_query_filtering() {
        use dojo_schema::{
            CollisionChannel, CollisionPreset, EntityMobility, PhysicsQueryFilter,
            PhysicsQueryShape,
        };
        use glam::Quat;

        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        // Floor (WorldStatic)
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.25, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 0.5, 40.0],
            collision_preset: CollisionPreset::WorldStatic,
            ..Default::default()
        });
        // Door panel (WorldDynamic) overlapping pawn-only trigger zone
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "door_panel".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(0.0, 1.4, 4.0),
            shape: ColliderShapeKind::Box,
            size: [2.8, 2.8, 0.28],
            collision_preset: CollisionPreset::WorldDynamic,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "pawn_trigger".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, 1.0, 4.0),
            shape: ColliderShapeKind::Box,
            size: [3.2, 2.0, 3.6],
            is_trigger: true,
            collision_preset: CollisionPreset::TriggerPawnOnly,
            ..Default::default()
        });
        // WorldOnlyPhysics orb placed right in front of player (should NOT block KCC or floor probe)
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "blackhole_orb".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Dynamic,
            position: Vec3::new(0.0, 0.5, 1.2),
            shape: ColliderShapeKind::Sphere,
            radius: 0.45,
            collision_preset: CollisionPreset::WorldOnlyPhysics,
            ..Default::default()
        });
        // NPC on Pawn channel
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "npc".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(3.0, 0.9, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.32,
            height: 1.16,
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });
        // NoCollision ghost box
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "ghost".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(-3.0, 1.0, 0.0),
            shape: ColliderShapeKind::Box,
            size: [1.5, 2.0, 1.5],
            collision_preset: CollisionPreset::NoCollision,
            ..Default::default()
        });
        // Custom projectile collider
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "bolt".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(0.0, 1.0, -3.0),
            shape: ColliderShapeKind::Sphere,
            radius: 0.3,
            collision_preset: CollisionPreset::Custom,
            collision_channel: Some(CollisionChannel::Projectile),
            collision_mask: Some(vec![CollisionChannel::WorldStatic, CollisionChannel::Pawn]),
            ..Default::default()
        });
        physics.flush_query_pipeline();

        let mut cc = CharacterController::new(
            &mut physics,
            Some("player".into()),
            CharacterControllerConfig::default(),
        );
        cc.teleport(&mut physics, 0.0, 0.0, 0.0);

        let mut events = Vec::new();
        let mut saw_door_trigger = false;
        let mut saw_player_enter = false;
        let dt = 1.0 / 60.0;
        for f in 0..90 {
            if f == 10 {
                // Lift door panel out of trigger_zone; must STILL emit zero trigger events for door_panel.
                physics.set_kinematic_target("door_panel", Vec3::new(0.0, 4.3, 4.0), Quat::IDENTITY);
            }
            cc.update(
                &mut physics,
                dt,
                Vec3::Z,
                true,
                false,
                false,
                RootMotionDelta::default(),
                false,
                None,
                None,
                None,
                None,
            );
            events.clear();
            physics.step(dt, Some(&mut events));
            for ev in &events {
                if ev.trigger_entity_id == "pawn_trigger" && ev.other_entity_id == "door_panel" {
                    saw_door_trigger = true;
                }
                if ev.trigger_entity_id == "pawn_trigger"
                    && ev.other_entity_id == "player"
                    && ev.kind == TriggerEventKind::Enter
                {
                    saw_player_enter = true;
                }
            }
        }
        assert!(
            !saw_door_trigger,
            "TriggerPawnOnly must never emit Enter/Exit for WorldDynamic door_panel"
        );
        assert!(
            saw_player_enter,
            "TriggerPawnOnly must detect Pawn player entering"
        );
        assert!(
            cc.position.z > 2.2,
            "Player KCC must pass cleanly through WorldOnlyPhysics orb at z=1.2 (z={:.2})",
            cc.position.z
        );

        // Channel query filtering: Pawn-only overlap excludes floor, door_panel, orb, bolt, ghost.
        let pawn_hits = physics.query_overlap(
            &PhysicsQueryShape::Sphere { radius: 10.0 },
            Vec3::new(0.0, 1.0, 0.0),
            Quat::IDENTITY,
            &PhysicsQueryFilter {
                channels: vec![CollisionChannel::Pawn],
                ..Default::default()
            },
        );
        let pawn_ids: Vec<_> = pawn_hits
            .iter()
            .filter_map(|h| h.entity_id.as_deref())
            .collect();
        assert!(pawn_ids.contains(&"npc"));
        assert!(pawn_ids.contains(&"player"));
        assert!(!pawn_ids.contains(&"floor"));
        assert!(!pawn_ids.contains(&"door_panel"));
        assert!(!pawn_ids.contains(&"blackhole_orb"));
        assert!(!pawn_ids.contains(&"bolt"));
        assert!(!pawn_ids.contains(&"ghost"));

        // Projectile channel filter returns only the custom bolt.
        let proj_hits = physics.query_overlap(
            &PhysicsQueryShape::Sphere { radius: 10.0 },
            Vec3::new(0.0, 1.0, 0.0),
            Quat::IDENTITY,
            &PhysicsQueryFilter {
                channels: vec![CollisionChannel::Projectile],
                ..Default::default()
            },
        );
        let proj_ids: Vec<_> = proj_hits
            .iter()
            .filter_map(|h| h.entity_id.as_deref())
            .collect();
        assert_eq!(proj_ids, vec!["bolt"]);

        // NoCollision entity is excluded even from default all-channel queries.
        let ghost_hit = physics.query_raycast(
            Vec3::new(-6.0, 1.0, 0.0),
            Vec3::X,
            6.0,
            &PhysicsQueryFilter::default(),
        );
        assert_ne!(
            ghost_hit.as_ref().and_then(|h| h.entity_id.as_deref()),
            Some("ghost"),
            "NoCollision collider must never be hit by queries"
        );
    }

    #[test]
    fn dynamic_model_box_angular_velocity_and_world_only_physics() {
        use dojo_schema::{CollisionPreset, EntityMobility};
        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.5, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 1.0, 40.0],
            collision_preset: CollisionPreset::WorldStatic,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "debris_head".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Dynamic,
            position: Vec3::new(0.0, 1.8, 0.0),
            quaternion: glam::Quat::from_rotation_y(0.35),
            shape: ColliderShapeKind::Box,
            size: [0.36, 0.34, 0.42],
            offset: [0.0, 0.04, 0.02],
            friction: 0.7,
            restitution: 0.32,
            mass: Some(4.0),
            linear_damping: Some(0.15),
            angular_damping: Some(0.55),
            gravity_scale: Some(1.0),
            collision_preset: CollisionPreset::WorldOnlyPhysics,
            ..Default::default()
        });
        physics.set_linear_velocity("debris_head", Vec3::new(2.0, 3.2, -1.0));
        physics.set_angular_velocity("debris_head", Vec3::new(4.5, 2.0, -3.5));

        let mut cc = CharacterController::new(
            &mut physics,
            Some("player".into()),
            CharacterControllerConfig::default(),
        );
        cc.teleport(&mut physics, 0.0, 0.0, 0.0);

        let dt = 1.0 / 60.0;
        for _ in 0..90 {
            cc.update(
                &mut physics,
                dt,
                Vec3::new(1.0, 0.0, 0.0),
                false,
                false,
                false,
                RootMotionDelta::default(),
                false,
                None,
                None,
                None,
                None,
            );
            physics.step(dt, None);
        }

        let (pos, rot) = physics.get_entity_transform("debris_head").unwrap();
        assert!(pos.y > -0.1 && pos.y < 1.2, "debris must bounce and rest on floor, got y={:.3}", pos.y);
        assert!(pos.x > 0.5, "debris linear velocity must move it horizontally, got x={:.3}", pos.x);
        assert!(rot.angle_between(glam::Quat::from_rotation_y(0.35)) > 0.2, "angular velocity must rotate debris");
        assert!(cc.position.x > 1.5, "player KCC must not be blocked by WorldOnlyPhysics debris");
    }

    #[test]
    fn verify_disabled_entity_excluded_from_character_movement_and_solid_queries_across_steps() {
        use dojo_schema::{CollisionPreset, EntityMobility};
        use rapier3d::{control::KinematicCharacterController, prelude::Ball};

        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.5, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 1.0, 40.0],
            collision_preset: CollisionPreset::WorldStatic,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "enemy_front".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(0.0, 0.0, 2.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.34,
            height: 1.12,
            offset: [0.0, 0.9, 0.0],
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "ally_mover".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(-2.0, 0.0, 2.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.34,
            height: 1.12,
            offset: [0.0, 0.9, 0.0],
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });

        let mut cc = CharacterController::new(
            &mut physics,
            Some("player".into()),
            CharacterControllerConfig::default(),
        );
        cc.teleport(&mut physics, 0.0, 0.0, 0.0);
        physics.flush_query_pipeline();

        let probe_shape = Ball::new(0.3);
        let kcc = KinematicCharacterController::default();

        // 1. Before disable: all 4 solid paths are blocked by enemy_front at z = 2.0.
        let mut collisions = Vec::new();
        let pre_kcc = physics.compute_character_movement(
            &kcc,
            1.0 / 60.0,
            cc.collider,
            Vec3::new(0.0, 0.0, 3.0),
            &mut collisions,
        );
        assert!(
            pre_kcc.z < 1.8 && !collisions.is_empty(),
            "alive enemy must block compute_character_movement (got z={:.3})",
            pre_kcc.z
        );
        let pre_ray = physics.cast_solid_ray(
            Vec3::new(0.0, 0.9, 0.0),
            Vec3::Z,
            4.0,
            Some(cc.collider),
        );
        assert_eq!(
            pre_ray.as_ref().and_then(|h| h.entity_id.as_deref()),
            Some("enemy_front")
        );
        assert!(
            physics
                .cast_solid_shape(
                    Vec3::new(0.0, 0.9, 0.0),
                    glam::Quat::IDENTITY,
                    Vec3::Z,
                    &probe_shape,
                    4.0,
                    Some(cc.collider),
                )
                .is_some(),
            "alive enemy must block cast_solid_shape"
        );
        let pre_slide = physics.compute_kinematic_slide_displacement(
            "ally_mover",
            Vec3::new(3.0, 0.0, 0.0),
            1.0 / 60.0,
        );
        assert!(
            pre_slide.x < 1.8,
            "alive enemy must block compute_kinematic_slide_displacement (got x={:.3})",
            pre_slide.x
        );

        // 2. Disable enemy_front (as SetPieEntityPresentation physics_enabled=false does).
        // Verify BOTH immediately AND after multiple physics steps (guards against Rapier 0.22 QBVH re-insert).
        physics.set_entity_enabled("enemy_front", false);
        let assert_unobstructed = |physics: &PhysicsWorld, label: &str| {
            let mut cols = Vec::new();
            let move_eff = physics.compute_character_movement(
                &kcc,
                1.0 / 60.0,
                cc.collider,
                Vec3::new(0.0, 0.0, 3.0),
                &mut cols,
            );
            assert!(
                move_eff.z > 2.9 && cols.is_empty(),
                "{label}: disabled enemy must not block compute_character_movement (got z={:.3}, cols={})",
                move_eff.z,
                cols.len()
            );
            let ray = physics.cast_solid_ray(
                Vec3::new(0.0, 0.9, 0.0),
                Vec3::Z,
                4.0,
                Some(cc.collider),
            );
            assert!(ray.is_none(), "{label}: cast_solid_ray hit disabled enemy: {ray:?}");
            let shape = physics.cast_solid_shape(
                Vec3::new(0.0, 0.9, 0.0),
                glam::Quat::IDENTITY,
                Vec3::Z,
                &probe_shape,
                4.0,
                Some(cc.collider),
            );
            assert!(shape.is_none(), "{label}: cast_solid_shape hit disabled enemy");
            let slide = physics.compute_kinematic_slide_displacement(
                "ally_mover",
                Vec3::new(3.0, 0.0, 0.0),
                1.0 / 60.0,
            );
            assert!(
                slide.x > 2.9,
                "{label}: compute_kinematic_slide_displacement blocked (got x={:.3})",
                slide.x
            );
        };

        assert_unobstructed(&physics, "immediate");
        for step_idx in 0..5 {
            physics.step(1.0 / 60.0, None);
            assert_unobstructed(&physics, &format!("after step {}", step_idx + 1));
        }

        // 3. Move disabled enemy to respawn location (0, 0, 6) and step: neither old nor new spot may block.
        assert!(physics.sync_movable_transform(
            "enemy_front",
            Vec3::new(0.0, 0.0, 6.0),
            glam::Quat::IDENTITY,
            Vec3::ONE,
            false,
        ));
        for step_idx in 0..3 {
            physics.step(1.0 / 60.0, None);
            assert_unobstructed(&physics, &format!("moved-while-disabled step {}", step_idx + 1));
            assert!(
                physics
                    .cast_solid_ray(
                        Vec3::new(0.0, 0.9, 0.0),
                        Vec3::Z,
                        8.0,
                        Some(cc.collider),
                    )
                    .is_none(),
                "moved-while-disabled enemy must remain un-hittable at respawn target"
            );
        }

        // 4. Real CharacterController walks straight across death spot (z = 2.0) to z > 3.2 without lift/block.
        for _ in 0..90 {
            cc.update(
                &mut physics,
                1.0 / 60.0,
                Vec3::Z,
                true,
                false,
                false,
                RootMotionDelta::default(),
                false,
                None,
                None,
                None,
                None,
            );
            physics.step(1.0 / 60.0, None);
            assert!(
                cc.position.y < 0.15,
                "player must not step up onto ghost capsule (y={:.3})",
                cc.position.y
            );
        }
        assert!(
            cc.position.z > 3.2 && cc.position.x.abs() < 0.05,
            "player CharacterController must pass straight through death spot, got {:?}",
            cc.position
        );

        // 5. Re-enable at respawn spot z = 6.0: old death spot z = 2.0 stays clear, new spot z = 6.0 collides.
        physics.set_entity_enabled("enemy_front", true);
        physics.step(1.0 / 60.0, None);
        assert!(
            physics
                .cast_solid_ray(
                    Vec3::new(0.0, 0.9, 0.0),
                    Vec3::Z,
                    3.5,
                    Some(cc.collider),
                )
                .is_none(),
            "old death spot must stay clear after respawn re-enable"
        );
        let respawn_hit = physics.cast_solid_ray(
            Vec3::new(0.0, 0.9, 0.0),
            Vec3::Z,
            8.0,
            Some(cc.collider),
        );
        assert_eq!(
            respawn_hit.as_ref().and_then(|h| h.entity_id.as_deref()),
            Some("enemy_front"),
            "re-enabled enemy must collide at new respawn location z=6.0"
        );
    }

    #[test]
    fn verify_ground_ray_and_collider_bottom_local_y() {
        use dojo_schema::{CollisionPreset, EntityMobility};

        let mut physics = PhysicsWorld::new([0.0, -16.0, 0.0]);
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "floor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, -0.5, 0.0),
            shape: ColliderShapeKind::Box,
            size: [40.0, 1.0, 40.0],
            collision_preset: CollisionPreset::WorldStatic,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "platform".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(4.0, 1.75, 0.0),
            shape: ColliderShapeKind::Box,
            size: [2.0, 0.5, 2.0],
            collision_preset: CollisionPreset::WorldDynamic,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "npc_foot".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(0.0, 2.5, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.32,
            height: 1.16,
            offset: [0.0, 0.9, 0.0],
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "dummy_center".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Kinematic,
            position: Vec3::new(8.0, 0.9, 0.0),
            shape: ColliderShapeKind::Capsule,
            radius: 0.35,
            height: 1.1,
            offset: [0.0, 0.0, 0.0],
            collision_preset: CollisionPreset::Pawn,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "debris".into(),
            mobility: EntityMobility::Movable,
            body_type: BodyKind::Dynamic,
            position: Vec3::new(0.0, 1.2, 0.0),
            shape: ColliderShapeKind::Box,
            size: [0.4, 0.4, 0.4],
            collision_preset: CollisionPreset::WorldOnlyPhysics,
            ..Default::default()
        });
        physics.create_entity_physics(EntityPhysicsParams {
            entity_id: "sensor".into(),
            mobility: EntityMobility::Static,
            body_type: BodyKind::Fixed,
            position: Vec3::new(0.0, 0.8, 0.0),
            shape: ColliderShapeKind::Box,
            size: [2.0, 0.4, 2.0],
            is_trigger: true,
            ..Default::default()
        });
        physics.flush_query_pipeline();

        let foot_bottom = physics.collider_bottom_local_y("npc_foot").unwrap();
        assert!(foot_bottom.abs() < 1e-4, "expected ~0.0, got {foot_bottom}");
        let center_bottom = physics.collider_bottom_local_y("dummy_center").unwrap();
        assert!((center_bottom + 0.9).abs() < 1e-4, "expected ~-0.9, got {center_bottom}");

        // Must ignore pawn below origin, PhysicsBody debris, and trigger sensors — hitting static floor at y=0.
        let hit_floor = physics
            .cast_ground_ray(Vec3::new(0.0, 3.0, 0.0), 5.0, None)
            .expect("must hit static floor");
        assert_eq!(hit_floor.entity_id.as_deref(), Some("floor"));
        assert!((hit_floor.point_y - 0.0).abs() < 1e-3);
        assert!(!hit_floor.is_dynamic_surface);

        // Must hit kinematic platform (WorldDynamic) and mark is_dynamic_surface = true.
        let hit_plat = physics
            .cast_ground_ray(Vec3::new(4.0, 3.0, 0.0), 5.0, None)
            .expect("must hit kinematic platform");
        assert_eq!(hit_plat.entity_id.as_deref(), Some("platform"));
        assert!((hit_plat.point_y - 2.0).abs() < 1e-3);
        assert!(hit_plat.is_dynamic_surface);

        // Disabled platform must be ignored and fall through to static floor.
        physics.set_entity_enabled("platform", false);
        let hit_after = physics
            .cast_ground_ray(Vec3::new(4.0, 3.0, 0.0), 5.0, None)
            .expect("must hit floor beneath disabled platform");
        assert_eq!(hit_after.entity_id.as_deref(), Some("floor"));
        assert!(!hit_after.is_dynamic_surface);
    }
}
