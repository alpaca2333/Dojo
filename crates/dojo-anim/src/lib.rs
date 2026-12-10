//! Pure-Rust skeletal animation, `.danim` v1 decoder, `DojoSkeleton`, `Pose`,
//! `AnimNotifyRunner`, two-bone Soft-IK + Pivot-Around-Ball FootLock + GroundFootIK,
//! and full UE5/GASP-parity Motion Matching (Chooser Tables, NormalizationSet L2 MAD,
//! Jacobi PCA, KD-Tree, TrajectoryPredictor, PoseHistory, PoseInertializer,
//! MotionMatchingController, RootMotionSteerer, and `Arc`-enforced readonly
//! `MotionMatchingAssetCache`). Zero Bevy dependencies.

pub mod bone_dynamics;
pub mod chooser;
pub mod controller;
pub mod danim;
pub mod ik;
pub mod motion_matching;
pub mod pose;
pub mod skeleton;
pub mod state_machine;
pub mod steerer;
pub mod trajectory;

pub use bone_dynamics::{
    BoneDynamicsCollider, BoneDynamicsEvalContext, BoneDynamicsParams, BoneDynamicsState,
    BoneDynamicsWind,
};
pub use chooser::{
    build_chooser_table_map, collect_chooser_database_paths, evaluate_chooser_cell,
    evaluate_chooser_row, evaluate_motion_chooser, evaluate_motion_chooser_with_scratch,
    ChooserCellCondition, ChooserColumnDef, ChooserColumnKind, ChooserEnumOp,
    ChooserEvaluationMode, ChooserRowDef, ChooserRowOutput, ChooserTableNode, MotionContextField,
    MotionGait, MotionMatchingInterruptMode, MotionMatchingQueryContext,
    MotionMatchingSourceKind, MotionMovementMode, MotionMovementState, MotionStance,
    PoseSearchChooserDoc,
};
pub use controller::{
    ChannelCostEntry, MotionMatchingController, MotionMatchingDebugSnapshot,
    MotionMatchingDriveMode, MotionMatchingRuntimeOverrides, MotionMatchingTransitionLog,
    PoseHistory, PoseInertializer, PoseSearchCost, PoseSearchResult,
};
pub use danim::{DanimClip, DanimDocument, DanimError, DanimSyncMarker, MarkerSyncPosition};
pub use ik::{
    apply_leg_ik_pass, compute_dynamic_knee_pole, solve_soft_leg_ik, solve_two_bone_ik,
    FootIkTarget, FootLockChannel, FootLockEvalContext, FootLockLegState, FootLockMode,
    FootLockParams, FootLockRuntimeState, FootLockSignalSource, FootLockState,
    GroundFootIkEvalContext, GroundFootIkParams, GroundFootIkState, GroundProbeHit,
    LegIkSolverParams, SoftLegIkParams, TwoBoneIkChain,
};
pub use motion_matching::{
    assemble_pose_search_index_from_raw, build_normalized_pose_search_indices, build_override_devs,
    compile_pose_search_schema, compute_common_channel_normalization_key,
    compute_shared_normalization_deviations, decode_feature_vec3, encode_feature_vec3, estimate_trajectory_speed_ratio, extract_clip_feature_vector_at_time,
    extract_database_raw_features, is_motion_related_asset_path, CompiledFeatureChannel,
    CompiledSchema, DatabaseFeatureExtractor, ExtractedDatabaseRawFeatures, FeatureKind, FeatureNormalizeMode,
    FeatureSource, HeadingAxis, IndexedPoseMeta, KdTree, LoopingOverride,
    MotionMatchingAssetCache, NormalizationChannelDeviationSummary, NormalizationSetBuildResult,
    NormalizationSource, PcaModel, PoseBoneSampleDef, PoseSearchDataPreprocessor,
    PoseSearchDatabaseAssetEntry, PoseSearchDatabaseDoc, PoseSearchIndex,
    PoseSearchInputQueryPose, PoseSearchMode, PoseSearchNormalizationSetDoc, PoseSearchSchemaDoc,
    ReadonlyMotionMatchingBundle, SchemaChannelDef, SearchIndexAsset, SearchIndexStats,
    TrajectorySampleDef,
};
pub use pose::{
    sample_clip_root_transform_extended, sample_clip_root_transform_extended_with_loop,
    AnimNotifyRunner, AnimRootMotionDelta, FiredNotifyEvent, FiredNotifyStateEvent, Pose,
};
pub use skeleton::{CompiledBinding, DojoBone, DojoSkeleton, SkeletonMatchReport};
pub use state_machine::{
    collect_blueprint_clip_paths, extract_blueprint_bone_dynamics, extract_blueprint_state_machine,
    normalize_anim_rel_path,
    AnimBlueprintConnectionDef, AnimBlueprintDoc, AnimBlueprintNodeDef, AnimStateBlendMode,
    AnimStateConditionDef, AnimStateConditionOp, AnimStateConditionVar, AnimStateDef,
    AnimStateEvalContext, AnimStateMachineController, AnimStateStepInfo, AnimStateTransitionDef,
    ResolvedBlueprintStateMachine, StateMachineNodeParams,
};
pub use steerer::{
    RootMotionSteerInput, RootMotionSteerOutput, RootMotionSteerer, RootMotionSteererConfig,
};
pub use trajectory::{
    TrajectoryPredictor, TrajectoryPredictorConfig, TransformTrajectory, TransformTrajectorySample,
};

#[cfg(test)]
mod tests {
    use super::*;
    use glam::{Mat4, Quat, Vec3};
    use std::{
        collections::{HashMap, HashSet},
        path::PathBuf,
        sync::Arc,
        time::Instant,
    };

    #[test]
    fn decodes_real_danim_and_builds_motion_matching_index() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let assets_dir = manifest_dir.join("../../assets");

        // 1. Load real PoseSearchSchema JSON
        let schema_raw = std::fs::read_to_string(
            assets_dir.join("motion/gasp_dense/schemas/PSS_GASP_Default.dschema.json"),
        )
        .expect("PSS_GASP_Default.dschema.json");
        let schema_doc: PoseSearchSchemaDoc =
            serde_json::from_str(&schema_raw).expect("parse schema");
        let compiled = compile_pose_search_schema(&schema_doc);
        assert!(compiled.feature_dim >= 12, "compiled schema must have features");
        assert!(
            !compiled.trajectory_velocity_channel_indices.is_empty(),
            "PSS_GASP_Default must track non-normalized trajectory velocity channels"
        );
        // Verify velocityDirXZ & pelvis rotation dual-axis Heading channels compiled
        assert!(
            compiled
                .channels
                .iter()
                .any(|c| c.source == FeatureSource::Trajectory
                    && c.kind == FeatureKind::Velocity
                    && c.strip_y
                    && c.normalize),
            "Expected velocityDirXZ normalized channel"
        );
        assert!(
            compiled
                .channels
                .iter()
                .any(|c| c.source == FeatureSource::Bone
                    && c.bone_name == "pelvis"
                    && c.kind == FeatureKind::Heading
                    && c.heading_axis == HeadingAxis::X),
            "Expected pelvis RotX Heading channel"
        );
        assert!(
            compiled
                .channels
                .iter()
                .any(|c| c.source == FeatureSource::Bone
                    && c.bone_name == "pelvis"
                    && c.kind == FeatureKind::Heading
                    && c.heading_axis == HeadingAxis::Z),
            "Expected pelvis RotZ Heading channel"
        );

        // 2. Decode real .danim files from assets/animations/GASP/Run/
        let mut clips = Vec::new();
        for entry in
            std::fs::read_dir(assets_dir.join("animations/GASP/Run")).expect("read GASP/Run dir")
        {
            let p = entry.unwrap().path();
            if p.extension().and_then(|s| s.to_str()) == Some("danim") {
                let bytes = std::fs::read(&p).expect("read danim");
                let clip = DanimClip::decode(&bytes).expect("decode danim v1");
                clips.push(Arc::new(clip));
                if clips.len() >= 10 {
                    break;
                }
            }
        }
        assert!(
            !clips.is_empty(),
            "Expected real .danim files in assets/animations/GASP/Run/"
        );

        let skeleton = DojoSkeleton::from_danim(&clips[0]);
        let index = PoseSearchIndex::build(compiled, &clips, &skeleton, 4, 16);
        assert!(index.pose_count > 30, "Expected indexed poses");

        // Yield inside a clip, then resume repeatedly. Order, values and pose addresses
        // must match the synchronous index builder exactly.
        let mut sliced = DatabaseFeatureExtractor::new(
            index.db_doc.clone(), index.schema.clone(), &skeleton,
            index.db_path.clone(), index.schema_path.clone(),
        );
        assert!(!sliced.advance(&skeleton, &index.clips_by_anim_path, 1));
        assert_eq!(sliced.assets_finished(), 0);
        while !sliced.advance(&skeleton, &index.clips_by_anim_path, 7) {}
        let sliced = sliced.finish();
        assert_eq!(sliced.raw_features, index.raw_features);
        assert_eq!(sliced.pose_meta.len(), index.pose_count);
        for (a, b) in sliced.pose_meta.iter().zip(&index.pose_meta) {
            assert_eq!((a.source_asset_idx, a.index_asset_idx, a.sample_time),
                       (b.source_asset_idx, b.index_asset_idx, b.sample_time));
            assert_eq!((a.block_transition, a.cost_bias, a.speed),
                       (b.block_transition, b.cost_bias, b.speed));
        }

        // 3. Verify PCA eigenvectors are orthonormal
        let k = index.pca.num_components;
        let d = index.pca.input_dim;
        for i in 0..k {
            for j in 0..k {
                let mut dot = 0.0_f32;
                for c in 0..d {
                    dot += index.pca.basis[i * d + c] * index.pca.basis[j * d + c];
                }
                let expected = if i == j { 1.0 } else { 0.0 };
                assert!(
                    (dot - expected).abs() < 1e-3,
                    "PCA basis not orthonormal at ({i},{j}): {dot}"
                );
            }
        }

        // 4. Verify KD-Tree exact kNN matches brute force on selectable poses
        let selectable: Vec<usize> = (0..index.pose_count)
            .filter(|&p| !index.pose_meta[p].block_transition)
            .collect();
        for &trial in selectable.iter().take(10) {
            let q = &index.pca_features[trial * k..(trial + 1) * k];
            let kd_res = index.kd_tree.knn_search(&index.pca_features, q, 8, None);
            let mut brute: Vec<(usize, f32)> = selectable
                .iter()
                .map(|&p| {
                    let row = &index.pca_features[p * k..(p + 1) * k];
                    let sq: f32 = (0..k).map(|c| (row[c] - q[c]).powi(2)).sum();
                    (p, sq)
                })
                .collect();
            brute.sort_by(|a, b| a.1.total_cmp(&b.1));
            for rank in 0..8.min(kd_res.len()) {
                assert!(
                    (kd_res[rank].1 - brute[rank].1).abs() < 1e-4,
                    "KD-Tree mismatch at trial {trial} rank {rank}"
                );
            }
        }

        // 5. Verify TrajectoryPredictor acceleration & braking
        let pred = TrajectoryPredictor::default();
        let (pos, _) = pred.predict_point(Vec3::ZERO, Vec3::Z, 4.4, 0.7);
        assert!(pos.z > 1.0, "Sprint trajectory should move forward: z={}", pos.z);
        let (_, brake_vel) = pred.predict_point(Vec3::new(0.0, 0.0, 4.0), Vec3::ZERO, 4.4, 0.9);
        assert!(brake_vel.length() < 0.05, "Braking should converge to 0");

        // 6. Verify C2 PoseInertializer convergence
        let mut p_from = Pose::new(skeleton.bone_count());
        let p_to = Pose::new(skeleton.bone_count());
        p_from.local_pos[0] = Vec3::new(1.0, 2.0, 3.0);
        let mut inert = PoseInertializer::new(skeleton.bone_count());
        inert.request_transition(&p_from, &p_to, 0.2);
        let mut work = p_to.clone();
        inert.apply(&mut work, 0.0);
        assert!((work.local_pos[0] - p_from.local_pos[0]).length() < 1e-4);
        work.copy_from(&p_to);
        inert.apply(&mut work, 0.25);
        assert!(!inert.is_active());
        assert!((work.local_pos[0] - p_to.local_pos[0]).length() < 1e-5);
    }

    #[test]
    fn full_gasp_dense_35_databases_717_clips_chooser_and_steerer_parity() {
        let t_total = Instant::now();
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let assets_dir = manifest_dir.join("../../assets");

        // 1. Load real Chooser & NormalizationSet documents
        let chooser_rel = "motion/gasp_dense/CHT_GASP_Dense.dchooser.json";
        let chooser_raw =
            std::fs::read_to_string(assets_dir.join(chooser_rel)).expect("read CHT_GASP_Dense");
        let chooser_doc: PoseSearchChooserDoc =
            serde_json::from_str(&chooser_raw).expect("parse CHT_GASP_Dense.dchooser.json");
        assert_eq!(chooser_doc.name, "CHT_GASP_Dense");
        assert_eq!(chooser_doc.mode, ChooserEvaluationMode::AllResults);

        let norm_rel = "motion/gasp_dense/PSN_GASP_Dense_All.dnorm.json";
        let norm_raw =
            std::fs::read_to_string(assets_dir.join(norm_rel)).expect("read PSN_GASP_Dense_All");
        let norm_doc: PoseSearchNormalizationSetDoc =
            serde_json::from_str(&norm_raw).expect("parse PSN_GASP_Dense_All.dnorm.json");
        assert_eq!(norm_doc.databases.len(), 35, "Expected all 35 GASP Dense DBs");

        let chooser_db_paths = collect_chooser_database_paths(&chooser_doc);
        assert_eq!(
            chooser_db_paths.len(),
            35,
            "Chooser must reference all 35 unique databases"
        );

        // 2. Load all 35 .dmm.json database docs & all 4 unique .dschema.json schemas
        let mut db_docs: Vec<(String, PoseSearchDatabaseDoc)> = Vec::with_capacity(35);
        let mut schema_paths = HashSet::new();
        let mut unique_anim_paths_set = HashSet::new();
        let mut unique_anim_paths = Vec::new();

        for db_rel in &norm_doc.databases {
            let raw = std::fs::read_to_string(assets_dir.join(db_rel))
                .unwrap_or_else(|e| panic!("Failed reading {db_rel}: {e}"));
            let doc: PoseSearchDatabaseDoc = serde_json::from_str(&raw)
                .unwrap_or_else(|e| panic!("Failed parsing {db_rel}: {e}"));
            schema_paths.insert(doc.schema_path.clone());
            for a in &doc.assets {
                if a.enabled && unique_anim_paths_set.insert(a.anim_path.clone()) {
                    unique_anim_paths.push(a.anim_path.clone());
                }
            }
            db_docs.push((db_rel.clone(), doc));
        }
        assert_eq!(schema_paths.len(), 4, "Expected all 4 GASP Dense schemas");
        assert_eq!(
            unique_anim_paths.len(),
            717,
            "Expected all 717 unique GASP .danim clips"
        );

        let mut compiled_schemas: HashMap<String, CompiledSchema> = HashMap::new();
        for sp in &schema_paths {
            let raw = std::fs::read_to_string(assets_dir.join(sp))
                .unwrap_or_else(|e| panic!("Failed reading schema {sp}: {e}"));
            let sdoc: PoseSearchSchemaDoc = serde_json::from_str(&raw)
                .unwrap_or_else(|e| panic!("Failed parsing schema {sp}: {e}"));
            let compiled = compile_pose_search_schema(&sdoc);
            assert!(
                compiled.feature_dim >= 24,
                "Schema {sp} unexpectedly small dim={}",
                compiled.feature_dim
            );
            compiled_schemas.insert(sp.clone(), compiled);
        }

        // 3. Parallel decode of all 717 .danim clips via std::thread::scope
        let t_decode = Instant::now();
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let chunk_size = unique_anim_paths.len().div_ceil(num_threads);
        let decoded_pairs: Vec<(String, Arc<DanimClip>)> = std::thread::scope(|s| {
            let handles: Vec<_> = unique_anim_paths
                .chunks(chunk_size)
                .map(|chunk| {
                    let assets_ref = &assets_dir;
                    s.spawn(move || {
                        let mut out = Vec::with_capacity(chunk.len());
                        for rel in chunk {
                            let bytes = std::fs::read(assets_ref.join(rel))
                                .unwrap_or_else(|e| panic!("Failed reading {rel}: {e}"));
                            let clip = DanimClip::decode(&bytes)
                                .unwrap_or_else(|e| panic!("Failed decoding {rel}: {e}"));
                            out.push((rel.clone(), Arc::new(clip)));
                        }
                        out
                    })
                })
                .collect();
            let mut all = Vec::with_capacity(unique_anim_paths.len());
            for h in handles {
                all.extend(h.join().expect("decode thread panicked"));
            }
            all
        });
        let decode_ms = t_decode.elapsed().as_secs_f64() * 1000.0;

        let mut clips_by_path: HashMap<String, Arc<DanimClip>> =
            HashMap::with_capacity(decoded_pairs.len());
        for (p, c) in decoded_pairs {
            clips_by_path.insert(p, c);
        }
        assert_eq!(clips_by_path.len(), 717);

        let sample_clip = clips_by_path
            .get("animations/GASP/Run/M_Neutral_Run_Loop_F.danim")
            .expect("M_Neutral_Run_Loop_F.danim");
        let skeleton = Arc::new(DojoSkeleton::from_danim(sample_clip));

        // 3b. Verify sample_clip_root_transform_extended (looping cycle accumulation)
        let dur = sample_clip.duration();
        let (p_start, _) = sample_clip_root_transform_extended_with_loop(sample_clip, 0.0, true);
        let (p_end, _) = sample_clip_root_transform_extended_with_loop(sample_clip, dur, true);
        let (p_2x, _) = sample_clip_root_transform_extended_with_loop(sample_clip, 2.0 * dur, true);
        let (p_neg, _) = sample_clip_root_transform_extended_with_loop(sample_clip, -dur, true);
        let cycle_disp = p_end - p_start;
        assert!(cycle_disp.length() > 1.0, "Run loop should have real root motion displacement");
        assert!(
            ((p_2x - p_start) - cycle_disp * 2.0).length() < 0.05,
            "2-cycle root accumulation mismatch"
        );
        assert!(
            ((p_neg - p_start) + cycle_disp).length() < 0.05,
            "-1-cycle root accumulation mismatch"
        );

        // 3c. Verify Pose::sample_clip_with_root_motion across loop wrap-around
        let run_binding = skeleton.compile_binding(sample_clip);
        let mut rm_pose = Pose::new(skeleton.bone_count());
        rm_pose.sample_clip_with_root_motion_loop(
            sample_clip,
            &run_binding,
            &skeleton,
            dur - 0.02,
            0.02,
            true,
            true,
        );
        assert!(
            rm_pose.root_motion_delta.delta_pos.z > 0.05,
            "Wrap-around root motion delta should remain positive forward: {:?}",
            rm_pose.root_motion_delta.delta_pos
        );

        // 4. Parallel Stage A feature extraction across all 35 databases
        let t_extract = Instant::now();
        let db_chunk_size = db_docs.len().div_ceil(num_threads);
        let raw_entries: Vec<ExtractedDatabaseRawFeatures> = std::thread::scope(|s| {
            let handles: Vec<_> = db_docs
                .chunks(db_chunk_size)
                .map(|chunk| {
                    let schemas_ref = &compiled_schemas;
                    let skel_ref = skeleton.as_ref();
                    let clips_ref = &clips_by_path;
                    s.spawn(move || {
                        let mut out = Vec::with_capacity(chunk.len());
                        for (db_path, db_doc) in chunk {
                            let schema = schemas_ref[&db_doc.schema_path].clone();
                            let schema_path = db_doc.schema_path.clone();
                            let raw = extract_database_raw_features(
                                db_doc.clone(),
                                schema,
                                skel_ref,
                                clips_ref,
                                db_path.clone(),
                                schema_path,
                            );
                            out.push(raw);
                        }
                        out
                    })
                })
                .collect();
            let mut all = Vec::with_capacity(db_docs.len());
            for h in handles {
                all.extend(h.join().expect("extract thread panicked"));
            }
            all
        });
        let extract_ms = t_extract.elapsed().as_secs_f64() * 1000.0;

        // 5. Stage B: Shared NormalizationSet L2 MAD + per-DB Jacobi PCA + KD-Tree
        let t_norm = Instant::now();
        let norm_result = build_normalized_pose_search_indices(raw_entries);
        let norm_ms = t_norm.elapsed().as_secs_f64() * 1000.0;

        assert_eq!(norm_result.indices_by_path.len(), 35);
        assert!(
            norm_result.total_poses > 15_000,
            "Expected >15k total indexed poses across 35 GASP Dense DBs, got {}",
            norm_result.total_poses
        );
        for (db_path, idx) in &norm_result.indices_by_path {
            assert!(
                idx.pose_count > 0,
                "Database {db_path} unexpectedly produced 0 poses"
            );
            assert_eq!(idx.normalization_source, NormalizationSource::NormalizationSet);
            assert!(
                idx.weights_sqrt.iter().all(|w| w.is_finite() && *w >= 0.0),
                "Non-finite weights_sqrt in {db_path}"
            );
        }

        // 6. Build ReadonlyMotionMatchingBundle & verify MotionMatchingAssetCache
        let mut norm_sets = HashMap::new();
        norm_sets.insert(norm_rel.to_string(), norm_doc);
        let primary_db = chooser_doc
            .fallback_database_path
            .clone()
            .unwrap_or_else(|| "motion/gasp_dense/databases/PSD_Dense_Stand_Idles.dmm.json".to_string());
        let bundle = Arc::new(
            ReadonlyMotionMatchingBundle::from_chooser(
                chooser_rel.to_string(),
                skeleton.signature.clone(),
                chooser_doc.clone(),
                norm_result.indices_by_path.clone(),
                primary_db,
                clips_by_path,
                norm_sets,
            )
            .expect("build chooser bundle"),
        );

        let mut cache = MotionMatchingAssetCache::default();
        cache.insert(bundle.clone());
        assert!(cache.get(chooser_rel, &skeleton.signature).is_some());
        assert_eq!(
            cache.invalidate_by_asset_paths(&["animations/GASP/Run/M_Neutral_Run_Loop_F.danim"]),
            1
        );
        assert!(cache.get(chooser_rel, &skeleton.signature).is_none());

        // 7. Verify Chooser routing & multi-DB MotionMatchingController across all locomotion contexts
        let mut ctrl = MotionMatchingController::new(skeleton.clone());
        ctrl.set_bundle(&bundle);
        let mut pose = Pose::new(skeleton.bone_count());
        let mut char_pos = Vec3::ZERO;
        let char_facing = Quat::IDENTITY;

        type ScenarioSpec<'a> = (
            &'a str,
            MotionMatchingQueryContext,
            Vec3,
            Vec3,
            bool,
            f32,
            bool,
            &'a str,
        );
        let scenarios: Vec<ScenarioSpec<'_>> = vec![
            (
                "Idle",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::OnGround,
                    stance: MotionStance::Stand,
                    movement_state: MotionMovementState::Idle,
                    gait: MotionGait::Walk,
                    speed_2d: 0.0,
                    ..Default::default()
                },
                Vec3::ZERO,
                Vec3::ZERO,
                false,
                0.0,
                true,
                "Stand_Idles",
            ),
            (
                "Walk",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::OnGround,
                    stance: MotionStance::Stand,
                    movement_state: MotionMovementState::Moving,
                    gait: MotionGait::Walk,
                    speed_2d: 1.8,
                    ..Default::default()
                },
                Vec3::new(0.0, 0.0, 1.8),
                Vec3::Z,
                false,
                2.0,
                true,
                "Stand_Walk",
            ),
            (
                "Run",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::OnGround,
                    stance: MotionStance::Stand,
                    movement_state: MotionMovementState::Moving,
                    gait: MotionGait::Run,
                    speed_2d: 4.8,
                    ..Default::default()
                },
                Vec3::new(0.0, 0.0, 4.8),
                Vec3::Z,
                true,
                5.0,
                true,
                "Stand_Run",
            ),
            (
                "Sprint",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::OnGround,
                    stance: MotionStance::Stand,
                    movement_state: MotionMovementState::Moving,
                    gait: MotionGait::Sprint,
                    speed_2d: 6.8,
                    ..Default::default()
                },
                Vec3::new(0.0, 0.0, 6.8),
                Vec3::Z,
                true,
                7.0,
                true,
                "Stand_Sprint",
            ),
            (
                "Pivot",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::OnGround,
                    stance: MotionStance::Stand,
                    movement_state: MotionMovementState::Moving,
                    gait: MotionGait::Run,
                    speed_2d: 4.2,
                    is_pivoting: true,
                    ..Default::default()
                },
                Vec3::new(0.0, 0.0, 4.2),
                -Vec3::Z,
                true,
                5.0,
                true,
                "Stand_Run",
            ),
            (
                "Stop",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::OnGround,
                    stance: MotionStance::Stand,
                    movement_state: MotionMovementState::Idle,
                    gait: MotionGait::Run,
                    speed_2d: 3.5,
                    ..Default::default()
                },
                Vec3::new(0.0, 0.0, 3.5),
                Vec3::ZERO,
                false,
                0.0,
                true,
                "Stops",
            ),
            (
                "Crouch",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::OnGround,
                    stance: MotionStance::Crouch,
                    movement_state: MotionMovementState::Moving,
                    gait: MotionGait::Walk,
                    speed_2d: 1.5,
                    ..Default::default()
                },
                Vec3::new(0.0, 0.0, 1.5),
                Vec3::Z,
                false,
                1.8,
                true,
                "Crouch_Walk",
            ),
            (
                "Jump",
                MotionMatchingQueryContext {
                    movement_mode: MotionMovementMode::InAir,
                    stance: MotionStance::Stand,
                    movement_state: MotionMovementState::Moving,
                    gait: MotionGait::Run,
                    speed_2d: 4.0,
                    time_to_land: 0.6,
                    ..Default::default()
                },
                Vec3::new(0.0, 5.0, 4.0),
                Vec3::Z,
                true,
                5.0,
                false,
                "Jumps",
            ),
        ];

        let mut steerer = RootMotionSteerer::new();
        let mut query_times_ms = Vec::new();
        let dt = 1.0 / 60.0;

        for (label, ctx, vel, input_dir, sprinting, max_spd, grounded, expected_db_substr) in
            &scenarios
        {
            // Verify raw Chooser routing first
            let mut routed = Vec::new();
            evaluate_motion_chooser(&chooser_doc, ctx, None, &mut routed);
            assert!(
                !routed.is_empty(),
                "Chooser returned 0 DBs for scenario {label}"
            );
            assert!(
                routed.iter().any(|p| p.contains(expected_db_substr)),
                "Scenario {label}: expected chooser route containing '{expected_db_substr}', got {routed:?}"
            );

            // Step MotionMatchingController + RootMotionSteerer for 4 frames per scenario
            for _ in 0..4 {
                ctrl.update(
                    dt,
                    char_pos,
                    char_facing,
                    *vel,
                    *input_dir,
                    *sprinting,
                    true,
                    &mut pose,
                    Some(ctx),
                    Some(*max_spd),
                    Some(0.0),
                    *grounded,
                    None,
                );
                let steer_out = steerer.step(&RootMotionSteerInput {
                    dt,
                    raw_delta_pos: pose.root_motion_delta.delta_pos,
                    raw_delta_rot: pose.root_motion_delta.delta_rot,
                    char_quat: char_facing,
                    move_input_dir: *input_dir,
                    is_grounded: *grounded,
                    is_pivoting: ctx.is_pivoting,
                    did_jump: ctrl.did_jump_this_frame,
                    jump_blend_time: ctrl.last_transition_blend_time,
                    target_max_speed: *max_spd,
                    desired_facing_yaw: None,
                });
                assert!(steer_out.world_vel.is_finite());
                assert!(steer_out.facing_quat.is_finite());
                char_pos += steer_out.world_vel * dt;
            }

            let snap = ctrl.get_debug_snapshot(true);
            assert!(snap.active);
            assert_eq!(snap.chooser_name, "CHT_GASP_Dense");
            assert_eq!(snap.total_poses, norm_result.total_poses);
            assert!(
                snap.winning_database_name.contains(expected_db_substr),
                "Scenario {label}: expected winning DB containing '{expected_db_substr}', got '{}' (candidates: {:?})",
                snap.winning_database_name,
                snap.active_candidate_databases
            );
            assert!(snap.total_cost.is_finite());
            query_times_ms.push((label, snap.search_time_ms, snap.winning_database_name.clone(), snap.current_clip_name.clone()));
        }

        // Verify RootMotionSteerer crisp monotonic braking
        steerer.reset(Some(Vec3::new(0.0, 0.0, 4.5)));
        let mut prev_spd = 4.5_f32;
        for _ in 0..45 {
            let out = steerer.step(&RootMotionSteerInput {
                dt,
                raw_delta_pos: Vec3::ZERO,
                raw_delta_rot: Quat::IDENTITY,
                char_quat: Quat::IDENTITY,
                move_input_dir: Vec3::ZERO,
                is_grounded: true,
                is_pivoting: false,
                did_jump: false,
                jump_blend_time: 0.2,
                target_max_speed: 5.0,
                desired_facing_yaw: None,
            });
            let spd = out.world_vel.length();
            assert!(
                spd <= prev_spd + 1e-4,
                "Braking must be monotonic: prev={prev_spd}, next={spd}"
            );
            prev_spd = spd;
        }
        assert!(prev_spd < 0.05, "Steerer should brake cleanly to rest: {prev_spd}");

        let total_ms = t_total.elapsed().as_secs_f64() * 1000.0;
        println!(
            "\n=== GASP Dense Full Parity Benchmark ===\n\
             Databases: 35 | Schemas: 4 | Unique Clips: 717 | Total Indexed Poses: {}\n\
             Decode 717 .danim (parallel): {:.1} ms\n\
             Extract 35 DB features (parallel): {:.1} ms\n\
             Shared L2 MAD + 35x Jacobi PCA + KD-Tree: {:.1} ms\n\
             End-to-end total: {:.1} ms",
            norm_result.total_poses, decode_ms, extract_ms, norm_ms, total_ms
        );
        for (lbl, qms, db_name, clip_name) in &query_times_ms {
            println!("  [{lbl:6}] search={qms:.3} ms | db={db_name} | clip={clip_name}");
        }
    }

    #[test]
    fn abp_gasp_foot_lock_ground_ik_and_soft_leg_ik_work_end_to_end() {
        // Build a real hierarchical bipedal skeleton: root -> pelvis -> thigh/calf/foot/ball (L/R)
        let bones = vec![
            DojoBone {
                index: 0,
                name: "root".into(),
                parent_index: None,
                bind_pos: Vec3::ZERO,
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 1,
                name: "pelvis".into(),
                parent_index: Some(0),
                bind_pos: Vec3::new(0.0, 0.95, 0.0),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            // Left leg
            DojoBone {
                index: 2,
                name: "thigh_l".into(),
                parent_index: Some(1),
                bind_pos: Vec3::new(0.10, -0.05, 0.0),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 3,
                name: "calf_l".into(),
                parent_index: Some(2),
                bind_pos: Vec3::new(0.0, -0.42, 0.03),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 4,
                name: "foot_l".into(),
                parent_index: Some(3),
                bind_pos: Vec3::new(0.0, -0.40, -0.03),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 5,
                name: "ball_l".into(),
                parent_index: Some(4),
                bind_pos: Vec3::new(0.0, -0.06, 0.14),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            // Right leg
            DojoBone {
                index: 6,
                name: "thigh_r".into(),
                parent_index: Some(1),
                bind_pos: Vec3::new(-0.10, -0.05, 0.0),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 7,
                name: "calf_r".into(),
                parent_index: Some(6),
                bind_pos: Vec3::new(0.0, -0.42, 0.03),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 8,
                name: "foot_r".into(),
                parent_index: Some(7),
                bind_pos: Vec3::new(0.0, -0.40, -0.03),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 9,
                name: "ball_r".into(),
                parent_index: Some(8),
                bind_pos: Vec3::new(0.0, -0.06, 0.14),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
        ];
        let skel = DojoSkeleton::new(bones);
        let mut pose = Pose::new(skel.bone_count());
        pose.reset_to_bind_pose(&skel);
        pose.compute_component_space(&skel);

        let mut foot_lock = FootLockState::default();
        let mut ground_ik = GroundFootIkState::default();
        let mut left_target = FootIkTarget::default();
        let mut right_target = FootIkTarget::default();

        // 1. Lock left foot via contact_l = 1.0, then move character forward by 0.15m
        let dt = 1.0 / 60.0;
        foot_lock.evaluate(
            &pose,
            &FootLockEvalContext {
                dt,
                char_world_pos: Vec3::ZERO,
                char_world_quat: Quat::IDENTITY,
                is_grounded: true,
                allow_foot_lock: true,
                did_teleport: false,
                sole_height: 0.08,
                foot_l: 4,
                ball_l: Some(5),
                foot_r: 8,
                ball_r: Some(9),
                left_contact_curve: Some(1.0),
                right_contact_curve: Some(0.0),
                left_disable_curve: None,
                right_disable_curve: None,
            },
            &mut left_target,
            &mut right_target,
        );
        assert_eq!(left_target.lock_state, FootLockRuntimeState::Locked);
        assert_eq!(right_target.lock_state, FootLockRuntimeState::Free);
        let pinned_ball = left_target.lock_anchor_world_pos;

        // Advance character forward; pinned ball anchor must stay planted in world space
        left_target.reset_frame();
        right_target.reset_frame();
        let char_pos = Vec3::new(0.0, 0.0, 0.15);
        foot_lock.evaluate(
            &pose,
            &FootLockEvalContext {
                dt,
                char_world_pos: char_pos,
                char_world_quat: Quat::IDENTITY,
                is_grounded: true,
                allow_foot_lock: true,
                did_teleport: false,
                sole_height: 0.08,
                foot_l: 4,
                ball_l: Some(5),
                foot_r: 8,
                ball_r: Some(9),
                left_contact_curve: Some(1.0),
                right_contact_curve: Some(0.0),
                left_disable_curve: None,
                right_disable_curve: None,
            },
            &mut left_target,
            &mut right_target,
        );
        assert_eq!(left_target.lock_state, FootLockRuntimeState::Locked);
        assert!(
            (left_target.lock_anchor_world_pos - pinned_ball).length() < 1e-4,
            "Pivot-around-ball anchor should stay pinned in world space"
        );

        // 2. GroundFootIkState on sloped terrain (left lower by -0.10m -> pelvis should drop)
        let slope_normal = Vec3::new(0.15, 0.988, 0.0).normalize();
        let mut pelvis_drop = 0.0_f32;
        for _ in 0..20 {
            pelvis_drop = ground_ik.evaluate(
                &pose,
                &GroundFootIkEvalContext {
                    dt,
                    char_world_pos: char_pos,
                    char_world_quat: Quat::IDENTITY,
                    is_grounded: true,
                    allow_foot_ik: true,
                    sole_height: 0.08,
                    foot_l: 4,
                    foot_r: 8,
                    disable_pelvis_curve: None,
                    left_weight_curve: None,
                    right_weight_curve: None,
                    left_disable_curve: None,
                    right_disable_curve: None,
                },
                &mut left_target,
                &mut right_target,
                |origin, _len| {
                    let hit_y = if origin.x > 0.0 { -0.10 } else { 0.0 };
                    Some(GroundProbeHit {
                        hit_point: Vec3::new(origin.x, hit_y, origin.z),
                        hit_normal: slope_normal,
                    })
                },
            );
        }
        assert!(
            pelvis_drop < -0.05,
            "Pelvis should drop to compensate lower left foot: {pelvis_drop}"
        );

        // 3. Apply Leg IK Solver with Soft-IK extension damping
        let inv_char_mat = Mat4::from_translation(char_pos).inverse();
        apply_leg_ik_pass(
            &mut pose,
            &skel,
            Some(1),
            pelvis_drop,
            TwoBoneIkChain {
                upper_idx: 2,
                mid_idx: 3,
                end_idx: 4,
            },
            TwoBoneIkChain {
                upper_idx: 6,
                mid_idx: 7,
                end_idx: 8,
            },
            &mut left_target,
            &mut right_target,
            &inv_char_mat,
            &LegIkSolverParams::default(),
        );

        // Verify left foot reached close to target & did not exceed max_extension_ratio
        let hip_l = pose.component_position(2);
        let foot_l_after = pose.component_position(4);
        assert!(
            (foot_l_after - hip_l).length() < 0.83,
            "Soft-IK must bound limb reach"
        );
        assert!(
            (foot_l_after - left_target.target_comp_pos).length() < 0.08,
            "Left foot should track FootLock+GroundIK target closely"
        );

        // 4. Verify FootLock release spring returns smoothly to Free
        for _ in 0..60 {
            left_target.reset_frame();
            right_target.reset_frame();
            foot_lock.evaluate(
                &pose,
                &FootLockEvalContext {
                    dt,
                    char_world_pos: char_pos,
                    char_world_quat: Quat::IDENTITY,
                    is_grounded: true,
                    allow_foot_lock: true,
                    did_teleport: false,
                    sole_height: 0.08,
                    foot_l: 4,
                    ball_l: Some(5),
                    foot_r: 8,
                    ball_r: Some(9),
                    left_contact_curve: Some(0.0),
                    right_contact_curve: Some(0.0),
                    left_disable_curve: None,
                    right_disable_curve: None,
                },
                &mut left_target,
                &mut right_target,
            );
        }
        assert_eq!(left_target.lock_state, FootLockRuntimeState::Free);
    }

    #[test]
    fn schoolgirl_abp_kinematic_foot_lock_engages_across_cmc_locomotion_cycle() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let assets_dir = manifest_dir.join("../../assets");

        // 1. Parse real SchoolGirl GLB bind skeleton (exact BFS order used at runtime)
        let glb_bytes = std::fs::read(
            assets_dir.join("models/SchoolGirl/SK_BP_LFPCharacter_LianQiShi_Merged.glb"),
        )
        .expect("read SchoolGirl GLB");
        let json_len = u32::from_le_bytes(glb_bytes[12..16].try_into().unwrap()) as usize;
        let gltf: serde_json::Value =
            serde_json::from_slice(&glb_bytes[20..20 + json_len]).expect("parse GLB JSON");
        let nodes = gltf["nodes"].as_array().expect("GLB nodes");
        let root_node_idx = nodes
            .iter()
            .position(|n| {
                n["name"]
                    .as_str()
                    .map(|s| s.eq_ignore_ascii_case("root"))
                    .unwrap_or(false)
            })
            .expect("root node");

        let mut bones = Vec::new();
        let mut queue = std::collections::VecDeque::new();
        queue.push_back((root_node_idx, None::<usize>));
        while let Some((ni, parent_idx)) = queue.pop_front() {
            let n = &nodes[ni];
            let name = n["name"].as_str().unwrap_or("bone").to_string();
            let bp = n["translation"]
                .as_array()
                .map(|a| {
                    Vec3::new(
                        a[0].as_f64().unwrap() as f32,
                        a[1].as_f64().unwrap() as f32,
                        a[2].as_f64().unwrap() as f32,
                    )
                })
                .unwrap_or(Vec3::ZERO);
            let br = n["rotation"]
                .as_array()
                .map(|a| {
                    Quat::from_xyzw(
                        a[0].as_f64().unwrap() as f32,
                        a[1].as_f64().unwrap() as f32,
                        a[2].as_f64().unwrap() as f32,
                        a[3].as_f64().unwrap() as f32,
                    )
                    .normalize()
                })
                .unwrap_or(Quat::IDENTITY);
            let bs = n["scale"]
                .as_array()
                .map(|a| {
                    Vec3::new(
                        a[0].as_f64().unwrap() as f32,
                        a[1].as_f64().unwrap() as f32,
                        a[2].as_f64().unwrap() as f32,
                    )
                })
                .unwrap_or(Vec3::ONE);
            let my_idx = bones.len();
            bones.push(DojoBone {
                index: my_idx,
                name,
                parent_index: parent_idx,
                bind_pos: bp,
                bind_rot: br,
                bind_scale: bs,
            });
            if let Some(children) = n["children"].as_array() {
                for c in children {
                    let ci = c.as_u64().unwrap() as usize;
                    if nodes[ci]["name"].is_string() {
                        queue.push_back((ci, Some(my_idx)));
                    }
                }
            }
        }
        let skel = Arc::new(DojoSkeleton::new(bones));
        let thigh_l = skel.find_bone_index("thigh_l").unwrap();
        let calf_l = skel.find_bone_index("calf_l").unwrap();
        let foot_l = skel.find_bone_index("foot_l").unwrap();
        let ball_l = skel.find_bone_index("ball_l");
        let thigh_r = skel.find_bone_index("thigh_r").unwrap();
        let calf_r = skel.find_bone_index("calf_r").unwrap();
        let foot_r = skel.find_bone_index("foot_r").unwrap();
        let ball_r = skel.find_bone_index("ball_r");
        let pelvis = skel.find_bone_index("pelvis");
        assert!(ball_l.is_some() && ball_r.is_some());

        // 2. Load real ABP_SchoolGirl_EmptyHand.dabp.json & all referenced SchoolGirl .danim clips
        let bp_raw = std::fs::read_to_string(
            assets_dir.join("motion/ABP_SchoolGirl_EmptyHand.dabp.json"),
        )
        .expect("read SchoolGirl ABP");
        let bp_doc: AnimBlueprintDoc = serde_json::from_str(&bp_raw).expect("parse SchoolGirl ABP");
        let resolved = extract_blueprint_state_machine(&bp_doc).expect("extract SM");
        assert!(resolved.foot_lock_enabled);

        let mut clips = HashMap::new();
        for rel in collect_blueprint_clip_paths(&bp_doc) {
            let bytes = std::fs::read(assets_dir.join(&rel))
                .unwrap_or_else(|e| panic!("read {rel}: {e}"));
            let clip = DanimClip::decode(&bytes).unwrap_or_else(|e| panic!("decode {rel}: {e}"));
            clips.insert(rel, Arc::new(clip));
        }

        let mut sm = AnimStateMachineController::new(
            skel.clone(),
            &resolved.state_machine,
            &clips,
            resolved.prefer_inertialization,
        )
        .expect("init SchoolGirl SM");
        let mut foot_lock = FootLockState::with_params(resolved.foot_lock_params.clone());
        let mut pose = Pose::new(skel.bone_count());
        let mut left_target = FootIkTarget::default();
        let mut right_target = FootIkTarget::default();

        let dt = 1.0 / 60.0;
        let mut char_pos = Vec3::ZERO;
        let mut char_speed = 0.0_f32;

        let mut locked_frames_by_state: HashMap<String, (usize, usize)> = HashMap::new();
        let mut free_frames_sprint = (0usize, 0usize);
        let mut max_ik_correction = 0.0_f32;

        // Simulate full locomotion cycle matching Player_SchoolGirl kinematic_cmc physics:
        // 0..20: FightIdle | 20..120: moving (Sprint_Start -> Sprint @ 6.0 m/s, accel=40.96)
        // 120..220: stop (SprintStop -> Idle, decel=20.48)
        for frame in 0..220 {
            let moving = (20..120).contains(&frame);
            if moving {
                char_speed = (char_speed + 40.96 * dt).min(6.0);
            } else {
                char_speed = (char_speed - 20.48 * dt).max(0.0);
            }
            char_pos.z += char_speed * dt;

            let sm_ctx = AnimStateEvalContext {
                is_moving: moving,
                is_grounded: true,
                is_sprinting: moving,
                is_crouching: false,
                speed_2d: char_speed,
                speed_y: 0.0,
            };
            let info = sm.update(dt, &sm_ctx, true, &mut pose);
            left_target.reset_frame();
            right_target.reset_frame();

            foot_lock.evaluate(
                &pose,
                &FootLockEvalContext {
                    dt,
                    char_world_pos: char_pos,
                    char_world_quat: Quat::IDENTITY,
                    is_grounded: true,
                    allow_foot_lock: true,
                    did_teleport: frame == 0,
                    sole_height: 0.08,
                    foot_l,
                    ball_l,
                    foot_r,
                    ball_r,
                    left_contact_curve: None,
                    right_contact_curve: None,
                    left_disable_curve: None,
                    right_disable_curve: None,
                },
                &mut left_target,
                &mut right_target,
            );

            let entry = locked_frames_by_state
                .entry(info.active_state_name.clone())
                .or_insert((0, 0));
            if left_target.lock_state == FootLockRuntimeState::Locked {
                entry.0 += 1;
            }
            if right_target.lock_state == FootLockRuntimeState::Locked {
                entry.1 += 1;
            }
            if info.active_state_name == "Sprint" {
                if left_target.lock_state == FootLockRuntimeState::Free {
                    free_frames_sprint.0 += 1;
                }
                if right_target.lock_state == FootLockRuntimeState::Free {
                    free_frames_sprint.1 += 1;
                }
            }

            if left_target.lock_state == FootLockRuntimeState::Locked {
                max_ik_correction = max_ik_correction.max(left_target.offset_distance);
            }
            if right_target.lock_state == FootLockRuntimeState::Locked {
                max_ik_correction = max_ik_correction.max(right_target.offset_distance);
            }

            let inv_char_mat = Mat4::from_translation(char_pos).inverse();
            apply_leg_ik_pass(
                &mut pose,
                &skel,
                pelvis,
                0.0,
                TwoBoneIkChain {
                    upper_idx: thigh_l,
                    mid_idx: calf_l,
                    end_idx: foot_l,
                },
                TwoBoneIkChain {
                    upper_idx: thigh_r,
                    mid_idx: calf_r,
                    end_idx: foot_r,
                },
                &mut left_target,
                &mut right_target,
                &inv_char_mat,
                &resolved.leg_ik_params,
            );
        }

        // Verify foot locking actively engages in EVERY locomotion state & releases cleanly during swing
        let fight_idle = locked_frames_by_state.get("FightIdle").copied().unwrap_or((0, 0));
        let sprint_start = locked_frames_by_state.get("Sprint_Start").copied().unwrap_or((0, 0));
        let sprint = locked_frames_by_state.get("Sprint").copied().unwrap_or((0, 0));
        let sprint_stop = locked_frames_by_state.get("SprintStop").copied().unwrap_or((0, 0));
        let idle = locked_frames_by_state.get("Idle").copied().unwrap_or((0, 0));

        assert!(
            fight_idle.0 >= 15 && fight_idle.1 >= 15,
            "FightIdle should lock both feet, got {fight_idle:?}"
        );
        assert!(
            sprint_start.0 >= 4 || sprint_start.1 >= 4,
            "Sprint_Start should lock stance foot even under kinematic_cmc speed divergence, got {sprint_start:?}"
        );
        assert!(
            sprint.0 >= 8 && sprint.1 >= 8,
            "Sprint should lock both left and right stance phases, got {sprint:?}"
        );
        assert!(
            free_frames_sprint.0 >= 15 && free_frames_sprint.1 >= 15,
            "Sprint swing phases must release cleanly to Free, got {free_frames_sprint:?}"
        );
        // At UE RateScale 1.4x, SprintStop runs ~40 frames (0.667s) before auto-transitioning to Idle
        assert!(
            sprint_stop.0 >= 18 && sprint_stop.1 >= 18,
            "SprintStop should lock planted feet during braking, got {sprint_stop:?}"
        );
        assert!(
            idle.0 >= 15 && idle.1 >= 15,
            "Idle should lock both feet, got {idle:?}"
        );
        assert!(
            max_ik_correction > 0.015,
            "FootLock should produce measurable anti-slide correction (>1.5cm), got {max_ik_correction:.4}m"
        );
    }
}
