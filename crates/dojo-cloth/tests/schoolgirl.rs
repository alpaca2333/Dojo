//! Runs the real SchoolGirl GLB skin and shipped DANIM poses through the same solver/binding.
use dojo_anim::{DanimClip, DojoBone, DojoSkeleton, Pose};
use dojo_cloth::*;
use glam::{Mat4, Quat, Vec3};
use serde_json::Value;
use std::{collections::HashMap, path::PathBuf, time::Instant};
#[path = "support/quality.rs"]
mod quality;

fn assets() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../assets")
}
struct Fixture {
    cloth: ClothDocument,
    surface_index: usize,
    physics: PhysicsAsset,
    skeleton: DojoSkeleton,
    inverse: Vec<Mat4>,
    positions: Vec<Vec3>,
    indices: Vec<[usize; 4]>,
    weights: Vec<[f32; 4]>,
    bindings: Vec<SurfaceBinding>,
    body_joints: Vec<usize>,
    triangles: Vec<[usize; 3]>,
    rest_normals: Vec<Vec3>,
}
impl Fixture {
    fn load() -> Self {
        Self::load_surface(0)
    }
    fn load_surface(surface_index: usize) -> Self {
        let cloth: ClothDocument = serde_json::from_slice(
            &std::fs::read(assets().join("cloth/SchoolGirl_Skirt.dcloth.json")).unwrap(),
        )
        .unwrap();
        cloth.validate().unwrap();
        let physics: PhysicsAsset =
            serde_json::from_slice(&std::fs::read(assets().join(&cloth.physics_asset)).unwrap())
                .unwrap();
        physics.validate().unwrap();
        let glb = std::fs::read(assets().join(&cloth.model_path)).unwrap();
        let json_len = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
        let doc: Value = serde_json::from_slice(&glb[20..20 + json_len]).unwrap();
        let bin = &glb[28 + json_len..];
        let read =
            |index: usize| -> Vec<Vec<f32>> {
                let a = &doc["accessors"][index];
                let view = &doc["bufferViews"][a["bufferView"].as_u64().unwrap() as usize];
                let components = match a["type"].as_str().unwrap() {
                    "SCALAR" => 1,
                    "VEC3" => 3,
                    "VEC4" => 4,
                    "MAT4" => 16,
                    _ => panic!(),
                };
                let typ = a["componentType"].as_u64().unwrap();
                let size = if typ == 5123 {
                    2
                } else if typ == 5121 {
                    1
                } else {
                    4
                };
                let stride = view["byteStride"]
                    .as_u64()
                    .unwrap_or((components * size) as u64) as usize;
                let start = view["byteOffset"].as_u64().unwrap_or(0) as usize
                    + a["byteOffset"].as_u64().unwrap_or(0) as usize;
                (0..a["count"].as_u64().unwrap() as usize)
                    .map(|i| {
                        (0..components)
                            .map(|c| {
                                let at = start + i * stride + c * size;
                                match typ {
                                    5126 => f32::from_le_bytes(bin[at..at + 4].try_into().unwrap()),
                                    5123 => u16::from_le_bytes(bin[at..at + 2].try_into().unwrap())
                                        as f32,
                                    5121 => bin[at] as f32,
                                    5125 => u32::from_le_bytes(bin[at..at + 4].try_into().unwrap())
                                        as f32,
                                    _ => panic!(),
                                }
                            })
                            .collect()
                    })
                    .collect()
            };
        let skin = &doc["skins"][0];
        let joints: Vec<_> = skin["joints"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_u64().unwrap() as usize)
            .collect();
        let joint_map: HashMap<_, _> = joints.iter().enumerate().map(|(i, &n)| (n, i)).collect();
        let nodes = doc["nodes"].as_array().unwrap();
        let mut parents = HashMap::new();
        for (i, node) in nodes.iter().enumerate() {
            if let Some(children) = node["children"].as_array() {
                for c in children {
                    parents.insert(c.as_u64().unwrap() as usize, i);
                }
            }
        }
        let vec3 = |v: &Value, default: Vec3| {
            v.as_array().map_or(default, |v| {
                Vec3::new(
                    v[0].as_f64().unwrap() as f32,
                    v[1].as_f64().unwrap() as f32,
                    v[2].as_f64().unwrap() as f32,
                )
            })
        };
        let skeleton = DojoSkeleton::new(
            joints
                .iter()
                .enumerate()
                .map(|(index, &n)| {
                    let node = &nodes[n];
                    let r = node["rotation"].as_array().map_or(Quat::IDENTITY, |r| {
                        Quat::from_array(std::array::from_fn(|i| r[i].as_f64().unwrap() as f32))
                    });
                    DojoBone {
                        index,
                        name: node["name"].as_str().unwrap().into(),
                        parent_index: parents.get(&n).and_then(|p| joint_map.get(p)).copied(),
                        bind_pos: vec3(&node["translation"], Vec3::ZERO),
                        bind_rot: r,
                        bind_scale: vec3(&node["scale"], Vec3::ONE),
                    }
                })
                .collect(),
        );
        let inverse = read(skin["inverseBindMatrices"].as_u64().unwrap() as usize)
            .into_iter()
            .map(|m| Mat4::from_cols_array(m.as_slice().try_into().unwrap()))
            .collect();
        let surface = &cloth.surfaces[surface_index];
        let (mesh_idx, prim_idx) = surface
            .mesh
            .strip_prefix("Mesh")
            .and_then(|s| s.split_once("/Primitive"))
            .map(|(m, p)| (m.parse::<usize>().unwrap(), p.parse::<usize>().unwrap()))
            .unwrap();
        let primitive = &doc["meshes"][mesh_idx]["primitives"][prim_idx];
        let triangles: Vec<[usize; 3]> = read(primitive["indices"].as_u64().unwrap() as usize)
            .chunks_exact(3)
            .map(|t| [t[0][0] as usize, t[1][0] as usize, t[2][0] as usize])
            .collect();
        let attrs = &primitive["attributes"];
        let positions: Vec<_> = read(attrs["POSITION"].as_u64().unwrap() as usize)
            .into_iter()
            .map(|p| Vec3::new(p[0], p[1], p[2]))
            .collect();
        let indices = read(attrs["JOINTS_0"].as_u64().unwrap() as usize)
            .into_iter()
            .map(|v| std::array::from_fn(|i| v[i] as usize))
            .collect();
        let weights = read(attrs["WEIGHTS_0"].as_u64().unwrap() as usize)
            .into_iter()
            .map(|v| {
                let sum: f32 = v.iter().sum();
                std::array::from_fn(|i| v[i] / sum)
            })
            .collect();
        let rest: Vec<_> = surface
            .vertices
            .iter()
            .map(|v| Vec3::from_array(v.position))
            .collect();
        let mut normals = vec![Vec3::ZERO; rest.len()];
        surface_normals(&rest, &surface.triangles, &mut normals);
        let render_triangles_u32: Vec<[u32; 3]> = triangles
            .iter()
            .map(|&[a, b, c]| [a as u32, b as u32, c as u32])
            .collect();
        let proxy_sources: Vec<u32> = surface.vertices.iter().map(|v| v.source_vertex).collect();
        let bindings = SurfaceBinding::bind_mesh(
            &positions,
            &render_triangles_u32,
            &rest,
            &proxy_sources,
            &surface.triangles,
            &normals,
        )
        .unwrap();
        for (binding, point) in bindings.iter().zip(&positions) {
            assert!(
                binding.deform(&rest, &normals, 1.).distance(*point) < 1e-5,
                "rest binding must preserve pleats"
            );
        }
        let body_joints = physics
            .colliders
            .iter()
            .map(|c| skeleton.find_bone_index(&c.bone).unwrap())
            .collect();
        Self {
            cloth,
            surface_index,
            physics,
            skeleton,
            inverse,
            positions,
            indices,
            weights,
            bindings,
            body_joints,
            triangles,
            rest_normals: normals,
        }
    }
    fn skinned(&self, p: Vec3, source: usize, matrices: &[Mat4]) -> Vec3 {
        (0..4)
            .map(|lane| {
                matrices[self.indices[source][lane]].transform_point3(p)
                    * self.weights[source][lane]
            })
            .sum()
    }
    fn run(&self, clip_name: &str, turn: bool) -> Vec<Vec3> {
        let clip = DanimClip::decode(
            &std::fs::read(assets().join(format!("animations/SchoolGirl/{clip_name}.danim")))
                .unwrap(),
        )
        .unwrap();
        let binding = self.skeleton.compile_binding(&clip);
        let mut pose = Pose::new(self.skeleton.bone_count());
        let surface = &self.cloth.surfaces[self.surface_index];
        let weights: Vec<_> = surface.vertices.iter().map(|v| v.weight).collect();
        let reference_joint = surface
            .reference_bone
            .as_ref()
            .map(|name| self.skeleton.find_bone_index(name).unwrap());
        let mut sim = ClothSolver::new(surface, self.physics.colliders.len()).unwrap();
        let mut refs = vec![Vec3::ZERO; surface.vertices.len()];
        let mut normals = refs.clone();
        let mut matrices = vec![Mat4::IDENTITY; self.inverse.len()];
        let mut bodies = vec![CollisionCapsule::default(); self.physics.colliders.len()];
        let mut times = Vec::new();
        let frames = (clip.duration() * 60.).ceil() as usize;
        let mut min_gap = f32::INFINITY;
        let mut max_offset = 0f32;
        let mut mapped = self.positions.clone();
        let mut rendered = self.positions.clone();
        let mut binding_quality = quality::Quality::default();
        let mut final_quality = quality::Quality::default();
        for frame in 0..=frames {
            let t = (frame as f32 / 60.).min(clip.duration());
            pose.sample_clip(&clip, &binding, &self.skeleton, t, false);
            pose.compute_component_space(&self.skeleton);
            let placement = Mat4::from_rotation_y(if turn { t * 1.8 } else { 0. });
            for i in 0..matrices.len() {
                matrices[i] = placement * pose.component_matrices[i] * self.inverse[i];
            }
            for (i, v) in surface.vertices.iter().enumerate() {
                refs[i] = if let Some(joint) = reference_joint {
                    let reference = matrices[joint].transform_point3(Vec3::from_array(v.position));
                    if surface.blend_reference_by_weight && v.weight < 1.0 {
                        self.skinned(
                            Vec3::from_array(v.position),
                            v.source_vertex as usize,
                            &matrices,
                        )
                        .lerp(reference, v.weight)
                    } else {
                        reference
                    }
                } else {
                    self.skinned(
                        Vec3::from_array(v.position),
                        v.source_vertex as usize,
                        &matrices,
                    )
                };
            }
            for (i, c) in self.physics.colliders.iter().enumerate() {
                let m = placement * pose.component_matrices[self.body_joints[i]];
                bodies[i] = CollisionCapsule {
                    start: m.transform_point3(Vec3::from_array(c.start)),
                    end: m.transform_point3(Vec3::from_array(if c.shape == BodyShape::Sphere {
                        c.start
                    } else {
                        c.end
                    })),
                    radius: c.radius,
                };
            }
            if frame == 0 {
                sim.reset(&refs, &bodies);
            }
            let start = Instant::now();
            sim.advance(1. / 60., &refs, &bodies);
            for (i, p) in sim.positions.iter().enumerate() {
                assert!(p.is_finite());
                max_offset = max_offset.max(p.distance(refs[i]));
                if weights[i] == 0. {
                    assert_eq!(*p, refs[i]);
                }
            }
            surface_normals(&sim.positions, &surface.triangles, &mut normals);
            for i in 0..self.positions.len() {
                let out = self.bindings[i].deform_with_body(
                    &sim.positions,
                    &normals,
                    &weights,
                    &bodies,
                    surface.settings.thickness,
                    1.,
                );
                mapped[i] = self.bindings[i].deform(&sim.positions, &normals, 1.);
                rendered[i] = out;
                assert!(out.is_finite());
                if self.bindings[i].weight(&weights) > 1e-6 {
                    for body in &bodies {
                        min_gap = min_gap.min(body.signed_distance(out));
                    }
                }
            }
            times.push(start.elapsed().as_secs_f64() * 1000.);
            binding_quality.include(quality::measure(
                &self.positions,
                &mapped,
                &self.triangles,
                &self.bindings,
                &self.rest_normals,
                &normals,
            ));
            final_quality.include(quality::measure(
                &self.positions,
                &rendered,
                &self.triangles,
                &self.bindings,
                &self.rest_normals,
                &normals,
            ));
        }
        times.sort_by(f64::total_cmp);
        println!(
            "{clip_name} turn={turn}: frames={} p50={:.3}ms p99={:.3}ms min_vertex_gap={:.5}m max_proxy_offset={:.3}m",
            frames + 1,
            times[times.len() / 2],
            times[(times.len() * 99 / 100).min(times.len() - 1)],
            min_gap,
            max_offset
        );
        println!("{clip_name}: binding={binding_quality:?}, final={final_quality:?}");
        // Reject the prior 14x P99 amplification, rather than treating finite positions and
        // positive collision gaps as sufficient. Local contact distortions remain measured above.
        assert!(
            binding_quality.edge_p99 < 3.,
            "binding amplification: {binding_quality:?}"
        );
        assert!(
            final_quality.edge_p99 < 3.,
            "render amplification: {final_quality:?}"
        );
        assert!(
            final_quality.area_p99 < 5.,
            "area amplification: {final_quality:?}"
        );
        // Coarse proxy-relative reversal alarm, not a claim of zero flips/self intersections.
        assert!(
            final_quality.reversed_fraction < 0.05,
            "local orientation regression: {final_quality:?}"
        );
        assert!(min_gap >= -0.001, "body penetration: {min_gap}");
        assert!(max_offset < 0.8, "unbounded cloth motion: {max_offset}");
        sim.positions
    }
}
/// A bone axis crossing a skirt triangle is a definite surface penetration even when all
/// sampled vertices are outside the capsules. This is not a full triangle/capsule clearance test.
fn leg_axis_crossings(
    points: &[Vec3],
    triangles: &[[u32; 3]],
    bodies: &[CollisionCapsule],
) -> usize {
    let mut count = 0;
    for tri in triangles {
        let [a, b, c] = tri.map(|i| points[i as usize]);
        let normal = (b - a).cross(c - a);
        for body in bodies {
            let axis = body.end - body.start;
            let denominator = normal.dot(axis);
            if denominator.abs() < 1e-10 {
                continue;
            }
            let t = normal.dot(a - body.start) / denominator;
            if !(0.0..=1.0).contains(&t) {
                continue;
            }
            let point = body.start + axis * t;
            let w = closest_triangle_barycentric(point, a, b, c);
            if point.distance(a * w.x + b * w.y + c * w.z) < 1e-5 {
                count += 1;
            }
        }
    }
    count
}

#[test]
fn schoolgirl_in_place_running_loops_keep_history_and_do_not_repeat_cold_start_penetration() {
    let f = Fixture::load();
    let clip = DanimClip::decode(
        &std::fs::read(assets().join("animations/SchoolGirl/SchoolGirl_Sprint_1_Root.danim"))
            .unwrap(),
    )
    .unwrap();
    let binding = f.skeleton.compile_binding(&clip);
    let root = f.skeleton.find_bone_index(&clip.doc.root_bone).unwrap();
    let s = &f.cloth.surfaces[0];
    let reference = f
        .skeleton
        .find_bone_index(s.reference_bone.as_ref().unwrap())
        .unwrap();
    let mut pose = Pose::new(f.skeleton.bone_count());
    let mut sim = ClothSolver::new(s, f.physics.colliders.len()).unwrap();
    let mut clock = ClothPlaybackClock::default();
    let mut refs = vec![Vec3::ZERO; s.vertices.len()];
    let mut bodies = vec![CollisionCapsule::default(); f.physics.colliders.len()];
    let mut legs = Vec::new();
    let mut first_cycle_crossings = 0;
    let cycle_frames = (clip.duration() * 60.).round() as usize;
    for frame in 0..cycle_frames * 6 {
        let t = (frame % cycle_frames) as f32 / 60.;
        pose.sample_clip(&clip, &binding, &f.skeleton, t, false);
        pose.local_pos[root].x = 0.;
        pose.local_pos[root].z = 0.;
        pose.compute_component_space(&f.skeleton);
        let matrix = pose.component_matrices[reference] * f.inverse[reference];
        let matrices: Vec<_> = pose
            .component_matrices
            .iter()
            .zip(&f.inverse)
            .map(|(p, i)| *p * *i)
            .collect();
        for (i, v) in s.vertices.iter().enumerate() {
            let reference = matrix.transform_point3(Vec3::from_array(v.position));
            refs[i] = if s.blend_reference_by_weight && v.weight < 1.0 {
                f.skinned(
                    Vec3::from_array(v.position),
                    v.source_vertex as usize,
                    &matrices,
                )
                .lerp(reference, v.weight)
            } else {
                reference
            };
        }
        legs.clear();
        for (i, c) in f.physics.colliders.iter().enumerate() {
            let m = pose.component_matrices[f.body_joints[i]];
            bodies[i] = CollisionCapsule {
                start: m.transform_point3(Vec3::from_array(c.start)),
                end: m.transform_point3(Vec3::from_array(if c.shape == BodyShape::Sphere {
                    c.start
                } else {
                    c.end
                })),
                radius: c.radius,
            };
            if c.bone.starts_with("thigh_") || c.bone.starts_with("calf_") {
                legs.push(bodies[i]);
            }
        }
        if clock.observe(t, 1. / 60., Some(0)) {
            sim.reset(&refs, &bodies);
        }
        sim.advance(1. / 60., &refs, &bodies);
        assert_eq!(
            sim.steps,
            ((1. / 60.) / CLOTH_STEP).round() as u64 * (frame + 1) as u64,
            "loop reset at frame {frame}"
        );
        for (i, p) in sim.positions.iter().enumerate() {
            assert!(p.is_finite());
            if s.vertices[i].weight == 0. {
                assert_eq!(*p, refs[i]);
            }
        }
        let crossings = leg_axis_crossings(&sim.positions, &s.triangles, &legs);
        if frame < cycle_frames {
            first_cycle_crossings += usize::from(crossings > 0);
        } else {
            assert_eq!(
                crossings, 0,
                "leg crosses proxy after first cycle: frame {frame}"
            );
        }
    }
    println!(
        "Running loop: 6 cycles, {} continuous substeps; cold-start crossing frames={first_cycle_crossings}, subsequent crossing frames=0",
        sim.steps
    );
}

#[test]
fn schoolgirl_hem_has_inertial_lag_and_decaying_stop_response() {
    let f = Fixture::load();
    let s = &f.cloth.surfaces[0];
    // The generated proxy must preserve a manifold surface, not weld nearby pleat layers.
    let mut edges = std::collections::BTreeMap::new();
    for &[a, b, c] in &s.triangles {
        for (a, b) in [(a, b), (b, c), (c, a)] {
            *edges.entry((a.min(b), a.max(b))).or_insert(0) += 1;
        }
    }
    assert!(edges.values().all(|&count| count <= 2));
    let clip = DanimClip::decode(
        &std::fs::read(assets().join("animations/SchoolGirl/SchoolGirl_Fight_Idle_Root.danim"))
            .unwrap(),
    )
    .unwrap();
    let binding = f.skeleton.compile_binding(&clip);
    let mut pose = Pose::new(f.skeleton.bone_count());
    pose.sample_clip(&clip, &binding, &f.skeleton, 0., false);
    pose.compute_component_space(&f.skeleton);
    let joint = f
        .skeleton
        .find_bone_index(s.reference_bone.as_ref().unwrap())
        .unwrap();
    let matrix = pose.component_matrices[joint] * f.inverse[joint];
    let matrices: Vec<_> = pose
        .component_matrices
        .iter()
        .zip(&f.inverse)
        .map(|(p, i)| *p * *i)
        .collect();
    let base: Vec<_> = s
        .vertices
        .iter()
        .map(|v| {
            let reference = matrix.transform_point3(Vec3::from_array(v.position));
            if s.blend_reference_by_weight && v.weight < 1.0 {
                f.skinned(
                    Vec3::from_array(v.position),
                    v.source_vertex as usize,
                    &matrices,
                )
                .lerp(reference, v.weight)
            } else {
                reference
            }
        })
        .collect();
    if s.blend_reference_by_weight {
        let mut pin_difference = 0_f32;
        for (i, v) in s
            .vertices
            .iter()
            .enumerate()
            .filter(|(_, v)| v.weight == 0.)
        {
            assert_eq!(
                base[i],
                f.skinned(
                    Vec3::from_array(v.position),
                    v.source_vertex as usize,
                    &matrices
                )
            );
            pin_difference = pin_difference
                .max(base[i].distance(matrix.transform_point3(Vec3::from_array(v.position))));
        }
        assert!(
            pin_difference > 1e-4,
            "fixture must exercise different skin and rigid pin references"
        );
    }
    let bodies: Vec<_> = f
        .physics
        .colliders
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let m = pose.component_matrices[f.body_joints[i]];
            CollisionCapsule {
                start: m.transform_point3(Vec3::from_array(c.start)),
                end: m.transform_point3(Vec3::from_array(if c.shape == BodyShape::Sphere {
                    c.start
                } else {
                    c.end
                })),
                radius: c.radius,
            }
        })
        .collect();
    let mut sim = ClothSolver::new(s, bodies.len()).unwrap();
    sim.reset(&base, &bodies);
    for _ in 0..120 {
        sim.advance(1. / 60., &base, &bodies);
    }
    let mut normals = vec![Vec3::ZERO; s.vertices.len()];
    surface_normals(&sim.positions, &s.triangles, &mut normals);
    let weights: Vec<_> = s.vertices.iter().map(|v| v.weight).collect();
    // Measure the same render vertices, not a density-dependent subset of proxy particles.
    let hem: Vec<_> = f
        .positions
        .iter()
        .enumerate()
        .filter(|(_, p)| p.y < 0.85)
        .map(|(i, _)| i)
        .collect();
    let settled: Vec<_> = hem
        .iter()
        .map(|&i| {
            f.bindings[i].deform_with_body(
                &sim.positions,
                &normals,
                &weights,
                &bodies,
                s.settings.thickness,
                1.,
            )
        })
        .collect();
    let mut refs = base.clone();
    let mut moved = bodies.clone();
    let mut samples = Vec::new();
    for frame in 1..=129 {
        // Fixed pose; only a 0.35m smooth translation over 0.15s, then a two-second stop.
        let t = (frame as f32 / 9.).min(1.);
        let shift = Vec3::Z * (0.35 * t * t * (3. - 2. * t));
        for (i, p) in refs.iter_mut().enumerate() {
            *p = base[i] + shift;
        }
        for (i, b) in moved.iter_mut().enumerate() {
            *b = CollisionCapsule {
                start: bodies[i].start + shift,
                end: bodies[i].end + shift,
                radius: bodies[i].radius,
            };
        }
        sim.advance(1. / 60., &refs, &moved);
        for (i, p) in sim.positions.iter().enumerate() {
            assert!(p.is_finite());
            if weights[i] == 0. {
                assert_eq!(*p, refs[i]);
            }
        }
        surface_normals(&sim.positions, &s.triangles, &mut normals);
        let mut square = 0.;
        let mut mean_z = 0.;
        for (j, &i) in hem.iter().enumerate() {
            let point = f.bindings[i].deform_with_body(
                &sim.positions,
                &normals,
                &weights,
                &moved,
                s.settings.thickness,
                1.,
            );
            let delta = point - settled[j] - shift;
            square += delta.length_squared();
            mean_z += delta.z;
        }
        samples.push((
            (square / hem.len() as f32).sqrt(),
            mean_z / hem.len() as f32,
        ));
    }
    assert!(
        samples[8].1 < -0.02,
        "missing inertial lag: {:?}",
        samples[8]
    );
    assert!(
        samples[14].1 > 0.02,
        "missing stop overshoot: {:?}",
        samples[14]
    );
    assert!(
        samples[38].1 < -0.005,
        "missing return swing: {:?}",
        samples[38]
    );
    assert!(
        samples[26].0 > 0.025,
        "response dies immediately after stop"
    );
    assert!(
        samples[128].0 < samples[14].0 * 0.25,
        "response does not decay"
    );
    println!(
        "Render hem response (RMS, mean Z): stop={:?}, +0.1s={:?}, +0.3s={:?}, +0.5s={:?}, +2s={:?}",
        samples[8], samples[14], samples[26], samples[38], samples[128]
    );
}

#[test]
fn schoolgirl_real_actions_and_fresh_instance_determinism() {
    let fixture = Fixture::load();
    let first = fixture.run("SchoolGirl_Fight_Idle_Root", false);
    assert_eq!(first, fixture.run("SchoolGirl_Fight_Idle_Root", false));
    for (name, turn) in [
        ("SchoolGirl_Run_F_Start_Root", false),
        ("SchoolGirl_Sprint_1_Root", true),
        ("SchoolGirl_Run_F_Stop_Root", false),
        ("SchoolGirl_Skill_DragonKick", false),
    ] {
        fixture.run(name, turn);
    }
}

#[test]
fn schoolgirl_hair_real_actions_and_fresh_instance_determinism() {
    let fixture = Fixture::load_surface(1);
    assert_eq!(fixture.cloth.surfaces[1].id, "hair");
    let first = fixture.run("SchoolGirl_Fight_Idle_Root", false);
    assert_eq!(first, fixture.run("SchoolGirl_Fight_Idle_Root", false));
    for (name, turn) in [
        ("SchoolGirl_Run_F_Start_Root", false),
        ("SchoolGirl_Sprint_1_Root", true),
        ("SchoolGirl_Run_F_Stop_Root", false),
        ("SchoolGirl_Skill_DragonKick", false),
    ] {
        fixture.run(name, turn);
    }
}
