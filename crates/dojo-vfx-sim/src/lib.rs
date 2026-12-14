//! Pure-Rust deterministic VFX simulation kernel:
//! Mulberry32 PRNG, SoA particle pools, Ribbon/Mesh/Light layers, procedural Lightning arcs,
//! and bit-for-bit deterministic `seek(t)`. Zero Bevy dependencies.

pub mod document;
pub mod expr;
pub mod prng;
pub mod sim;

pub use document::{
    VfxBurstDoc, VfxDocument, VfxLayerDoc, VfxLayerRenderDoc, VfxLayerTransformDoc, VfxSpawnDoc,
    VfxTimingDoc,
};
pub use expr::{eval_color_expr, eval_scalar_expr, eval_vec3_expr, srgb_to_linear, VfxParamMap};
pub use prng::VfxPrng;
pub use sim::{
    generate_lightning_arc, LayerSimState, ParticlePoolSoA, RibbonNode, RibbonTrailState,
    VfxInstanceSim,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn parses_all_six_real_vfx_assets_and_verifies_seek_determinism() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let vfx_dir = manifest_dir.join("../../assets/vfx");

        let mut count = 0usize;
        let mut qi_particles_at_peak = 0usize;
        for entry in std::fs::read_dir(&vfx_dir).expect("read assets/vfx") {
            let p = entry.unwrap().path();
            if p.file_name()
                .and_then(|s| s.to_str())
                .map(|n| n.ends_with(".dvfx.json"))
                .unwrap_or(false)
            {
                let raw = std::fs::read_to_string(&p).expect("read dvfx");
                let doc: VfxDocument =
                    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("parse {:?}: {e}", p));

                let mut sim_a = VfxInstanceSim::new(doc.clone(), 1337);
                let mut sim_b = VfxInstanceSim::new(doc.clone(), 1337);

                sim_a.seek(0.18);
                // Scrub forward, backward, then back to 0.18 -> must match bit-for-bit
                sim_b.seek(0.90);
                sim_b.seek(0.05);
                sim_b.seek(0.18);

                if p.file_name().and_then(|s| s.to_str()) == Some("VFX_Qi_Explosion.dvfx.json") {
                    qi_particles_at_peak = sim_a.total_alive_particles();
                }

                assert_eq!(
                    sim_a.total_alive_particles(),
                    sim_b.total_alive_particles(),
                    "particle count mismatch on {:?}",
                    p
                );
                assert_eq!(
                    sim_a.compute_digest().to_bits(),
                    sim_b.compute_digest().to_bits(),
                    "seek(0.18) digest must be bit-for-bit identical on {:?}",
                    p
                );
                count += 1;
            }
        }
        assert!(count >= 6, "Expected all 6 .dvfx.json assets, found {count}");
        // VFX_Qi_Explosion bursts active particles at t=0.18s
        assert!(
            qi_particles_at_peak >= 20,
            "Expected VFX_Qi_Explosion to spawn >= 20 alive particles at t=0.18s, got {qi_particles_at_peak}"
        );

        // Verify procedural lightning arc determinism
        let arc_a =
            generate_lightning_arc(glam::Vec3::ZERO, glam::Vec3::new(0.0, 3.0, 2.0), 4, 0.35, 42);
        let arc_b =
            generate_lightning_arc(glam::Vec3::ZERO, glam::Vec3::new(0.0, 3.0, 2.0), 4, 0.35, 42);
        assert_eq!(arc_a.len(), 17);
        assert_eq!(arc_a, arc_b);
    }

    #[test]
    fn dragon_kick_trail_shape_sphere_velocity_box_scale_velocity_and_kick_arc() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let raw = std::fs::read_to_string(
            manifest_dir.join("../../assets/vfx/VFX_DragonKick_Trail.dvfx.json"),
        )
        .expect("read VFX_DragonKick_Trail.dvfx.json");
        let doc: VfxDocument = serde_json::from_str(&raw).expect("parse dragon kick");
        assert!(
            doc.should_preview_kick_arc(),
            "VFX_DragonKick_Trail has spawn.spacing and must enable preview kick arc"
        );

        let mut sim = VfxInstanceSim::new(doc, 1337);
        sim.enable_preview_kick_arc = true;
        sim.seek(0.35);

        // Flames layer (index 1) has rate=80 + spacing=0.05 -> lots of trail particles
        let flames = sim.layers[1].pool.as_ref().expect("flames pool");
        assert!(
            flames.alive >= 40,
            "Expected >= 40 flames along kick arc at t=0.35s, got {}",
            flames.alive
        );
        // Verify uvFlip wrote ±1 into custom2.zw and rotation populated non-zero angles
        let mut saw_neg_u = false;
        let mut saw_pos_u = false;
        let mut saw_nonzero_rot = false;
        let mut min_x = f32::MAX;
        let mut max_x = f32::MIN;
        let mut max_abs_y = 0.0_f32;
        for i in 0..flames.alive {
            if flames.custom2[i][2] < -0.5 {
                saw_neg_u = true;
            }
            if flames.custom2[i][2] > 0.5 {
                saw_pos_u = true;
            }
            if flames.rot[i].abs() > 0.01 {
                saw_nonzero_rot = true;
            }
            min_x = min_x.min(flames.pos_x[i]);
            max_x = max_x.max(flames.pos_x[i]);
            max_abs_y = max_abs_y.max((flames.pos_y[i] - 0.55).abs());
        }
        assert!(saw_neg_u && saw_pos_u, "uvFlip should produce both -1 and +1 U flips");
        assert!(saw_nonzero_rot, "rotation module should assign non-zero billboard roll");
        assert!(
            max_x - min_x > 0.5,
            "Flames should spread along curved arc X, got span {}",
            max_x - min_x
        );
        assert!(
            max_abs_y < 1.5,
            "Flames must stay near kick plane y=0.55, got max delta {max_abs_y}"
        );

        // Sparkles layer (index 2): velocityBox + scaleVelocity + curlNoise(strength=30) must stay bounded (no +Y rocket)
        let sparkles = sim.layers[2].pool.as_ref().expect("sparkles pool");
        assert!(sparkles.alive >= 5, "Expected sparkles alive at t=0.35s");
        for i in 0..sparkles.alive {
            let speed = glam::Vec3::new(sparkles.vel_x[i], sparkles.vel_y[i], sparkles.vel_z[i]).length();
            assert!(
                speed < 18.0,
                "Sparkle velocity must remain bounded by scaleVelocity (got {speed})"
            );
            assert!(
                sparkles.pos_y[i] < 4.0 && sparkles.pos_y[i] > -3.0,
                "Sparkle Y must stay bounded (got {})",
                sparkles.pos_y[i]
            );
        }
    }

    #[test]
    fn eval_vec3_expr_supports_param_and_smooth_step_interp() {
        let mut params = VfxParamMap::new();
        params.insert("scale".to_string(), serde_json::json!(2.5));
        let mut rng = VfxPrng::new(7);

        let v_param = eval_vec3_expr(
            Some(&serde_json::json!("$param.scale")),
            0.0,
            &params,
            &mut rng,
            glam::Vec3::ONE,
        );
        assert!((v_param - glam::Vec3::splat(2.5)).length() < 1e-5);

        let smooth_expr = serde_json::json!({
            "curve": [[0.0, 0.0], [1.0, 1.0]],
            "interp": "smooth"
        });
        let v_q = eval_vec3_expr(Some(&smooth_expr), 0.25, &params, &mut rng, glam::Vec3::ZERO);
        // smoothstep(0.25) = 0.25^2 * (3 - 0.5) = 0.15625 != 0.25 linear
        assert!((v_q.x - 0.15625).abs() < 1e-4);

        let step_expr = serde_json::json!({
            "curve": [[0.0, [1.0, 2.0, 3.0]], [1.0, [5.0, 6.0, 7.0]]],
            "interp": "step"
        });
        let v_s = eval_vec3_expr(Some(&step_expr), 0.75, &params, &mut rng, glam::Vec3::ZERO);
        assert!((v_s - glam::Vec3::new(1.0, 2.0, 3.0)).length() < 1e-5);
    }

    #[test]
    fn schoolgirl_attack_slash_vfx_local_space_burst_and_expire() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        for (file, exp_dur) in [
            ("VFX_SchoolGirl_EmptyHand_01.dvfx.json", 0.45_f32),
            ("VFX_SchoolGirl_EmptyHand_03.dvfx.json", 0.36_f32),
            ("VFX_SchoolGirl_EmptyHand_04.dvfx.json", 0.36_f32),
            ("VFX_SchoolGirl_EmptyHand_Defend.dvfx.json", 0.36_f32),
        ] {
            let raw = std::fs::read_to_string(manifest_dir.join("../../assets/vfx").join(file))
                .unwrap_or_else(|e| panic!("read {file}: {e}"));
            let doc: VfxDocument = serde_json::from_str(&raw).expect("parse attack vfx");
            assert!(!doc.looping, "{file} must be non-looping one-shot");
            assert_eq!(doc.layers.len(), 2, "{file} must have only Main_Swipe + BG_Swipe");

            let mut sim = VfxInstanceSim::new(doc, 1337);
            sim.origin = glam::Vec3::new(10.0, 2.0, -5.0);
            sim.rotation = glam::Quat::from_rotation_y(1.2);
            sim.seek(0.05);
            assert_eq!(sim.total_alive_particles(), 2, "{file} must spawn 1 Main + 1 BG at t=0.05");
            // Local space particles stay near emitter local origin (not world (10,2,-5))
            let main_pool = sim.layers[0].pool.as_ref().unwrap();
            assert!(
                main_pool.pos_x[0].abs() < 1.0 && main_pool.pos_z[0].abs() < 1.0,
                "{file} local-space particle must be in emitter local frame, got ({}, {})",
                main_pool.pos_x[0],
                main_pool.pos_z[0]
            );
            // custom1.y sweeps Main_Swipe UV and custom1.x sweeps dissolve
            assert!(main_pool.custom1[0][1] < 1.1 && main_pool.custom1[0][0] > 0.0);

            sim.seek(exp_dur + 0.05);
            assert_eq!(sim.total_alive_particles(), 0, "{file} particles must expire after {exp_dur}s");
        }
    }

    #[test]
    fn vortex_3d_pull_falloff_kill_radius_and_euler_orientation() {
        let doc: VfxDocument = serde_json::from_value(serde_json::json!({
            "version": 1,
            "name": "TestVortex3D",
            "duration": 2.0,
            "loop": false,
            "params": {},
            "layers": [{
                "id": "pull_test",
                "kind": "particles",
                "maxParticles": 16,
                "space": "local",
                "timing": { "delay": 0.0, "duration": 2.0 },
                "spawn": { "bursts": [{ "time": 0.0, "count": 4 }] },
                "init": [
                    { "type": "shapePoint", "offset": [0.0, 2.0, 0.0] },
                    { "type": "lifetime", "value": 3.0 },
                    { "type": "size", "value": 0.1 },
                    { "type": "orientation3D", "mode": "euler", "eulerDeg": [25.0, -40.0, 15.0] }
                ],
                "update": [
                    {
                        "type": "vortex",
                        "strength": 4.0,
                        "pull": 8.0,
                        "pull3d": true,
                        "radiusFalloff": 2.0,
                        "killRadius": 0.4
                    }
                ],
                "render": {
                    "mode": "billboard",
                    "material": { "preset": "anime_uber", "blend": "additive" }
                }
            }]
        }))
        .expect("parse test vortex doc");

        let mut sim = VfxInstanceSim::new(doc, 42);
        sim.seek(0.05);
        let pool = sim.layers[0].pool.as_ref().unwrap();
        assert_eq!(pool.alive, 4);
        // Verify orientation3D euler produced non-identity orientation
        assert!(
            pool.orientation[0].w < 0.99,
            "euler orientation3D must rotate particle away from identity"
        );
        // After short pull in 3D, particles spawned at (0, 2, 0) must move downward toward origin
        sim.seek(0.25);
        let pool_mid = sim.layers[0].pool.as_ref().unwrap();
        assert!(
            pool_mid.alive == 4 && pool_mid.pos_y[0] < 1.9,
            "3D vortex pull must draw elevated particles along Y toward origin (got y={})",
            pool_mid.pos_y[0]
        );
        // Once they reach killRadius (0.4m), particles should be absorbed cleanly without overshooting
        sim.seek(1.5);
        assert_eq!(
            sim.total_alive_particles(),
            0,
            "particles entering killRadius must be consumed"
        );
    }

    #[test]
    fn black_hole_and_explosion_assets_parse_and_simulate() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        for (file, peak_t, min_particles) in [
            ("VFX_BlackHole.dvfx.json", 0.75_f32, 20_usize),
            ("VFX_Qi_Explosion.dvfx.json", 0.12_f32, 20_usize),
        ] {
            let raw = std::fs::read_to_string(manifest_dir.join("../../assets/vfx").join(file))
                .unwrap_or_else(|e| panic!("read {file}: {e}"));
            let doc: VfxDocument = serde_json::from_str(&raw).expect("parse vfx doc");
            let mut sim_a = VfxInstanceSim::new(doc.clone(), 1337);
            let mut sim_b = VfxInstanceSim::new(doc, 1337);
            sim_a.seek(peak_t);
            sim_b.seek(peak_t * 1.5);
            sim_b.seek(peak_t);
            assert_eq!(sim_a.compute_digest().to_bits(), sim_b.compute_digest().to_bits());
            assert!(
                sim_a.total_alive_particles() >= min_particles,
                "{file} should have >= {min_particles} alive particles at t={peak_t}, got {}",
                sim_a.total_alive_particles()
            );
        }
    }
}
