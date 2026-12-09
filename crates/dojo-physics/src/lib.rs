//! Pure-Rust Rapier3D physics wrapper, CharacterController, and TriggerOverlap system.
//! Zero Bevy dependencies for deterministic headless testing and parity with `verify:cc`.

pub mod character_controller;
pub mod world;

pub use character_controller::{
    CharacterController, CharacterControllerConfig, CharacterControllerWorldMotionOverride,
    RootMotionDelta,
};
pub use world::{
    BodyKind, ColliderShapeKind, EntityPhysicsHandle, EntityPhysicsParams, PhysicsWorld,
    RaycastHit, ShapeCastHit, TriggerEventKind, TriggerOverlapEvent,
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
}
