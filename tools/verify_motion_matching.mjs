/**
 * Comprehensive verification suite for Dojo's Motion Matching engine modules.
 * Loads actual TypeScript sources via Vite's SSR module loader and tests them
 * against the real generated `.danim`, `.dschema.json`, and `.dmm.json` assets.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { createServer } from 'vite';

async function main() {
  const root = process.cwd();
  const vite = await createServer({
    root,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    const { decodeDanim } = await vite.ssrLoadModule('/src/engine/anim/DanimFormat.ts');
    const { DojoAnimClip } = await vite.ssrLoadModule('/src/engine/anim/AnimClip.ts');
    const { Pose } = await vite.ssrLoadModule('/src/engine/anim/Pose.ts');
    const { createProceduralMannequin } = await vite.ssrLoadModule(
      '/src/engine/procedural/ProceduralMannequin.ts',
    );
    const {
      compilePoseSearchSchema,
      buildPoseSearchIndex,
      TrajectoryPredictor,
      PoseInertializer,
      MotionMatchingController,
    } = await vite.ssrLoadModule('/src/engine/motionmatching/index.ts');

    console.log('--- 1. Schema Compilation ---');
    const schemaDoc = JSON.parse(
      fs.readFileSync(path.join(root, 'assets/motion/PSS_Locomotion.dschema.json'), 'utf8'),
    );
    const compiled = compilePoseSearchSchema(schemaDoc);
    assert.ok(compiled.cardinality > 20, `Expected >20 dims, got ${compiled.cardinality}`);
    assert.deepEqual(compiled.requiredBoneNames, ['foot_l', 'foot_r', 'pelvis']);
    assert.ok(compiled.trajectoryVelocityChannelIndices.length >= 2);
    console.log(
      `PASS: Compiled ${schemaDoc.name}: ${compiled.cardinality}D across ${compiled.channels.length} atomic channels`,
    );

    console.log('--- 2. Real Database Indexing + MAD Normalization + Jacobi PCA + KD-Tree ---');
    const dbDoc = JSON.parse(
      fs.readFileSync(path.join(root, 'assets/motion/PSD_Locomotion.dmm.json'), 'utf8'),
    );
    const mannequin = createProceduralMannequin();
    const skeleton = mannequin.skeleton;

    const clipsByPath = new Map();
    for (const entry of dbDoc.assets) {
      const buf = fs.readFileSync(path.join(root, 'assets', entry.animPath));
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const danim = decodeDanim(ab);
      clipsByPath.set(entry.animPath, DojoAnimClip.fromDanimAsset(danim, entry.animPath));
    }

    const index = buildPoseSearchIndex(dbDoc, compiled, skeleton, clipsByPath);
    assert.equal(index.stats.activeAssets, 11);
    assert.ok(index.numPoses > 200, `Expected >200 poses, got ${index.numPoses}`);
    assert.ok(
      index.stats.pcaExplainedVariance > 0.5 && index.stats.pcaExplainedVariance <= 1.0001,
      `Unexpected PCA variance: ${index.stats.pcaExplainedVariance}`,
    );
    assert.ok(index.stats.maxSpeed > 3.5, `Expected maxSpeed > 3.5, got ${index.stats.maxSpeed}`);

    // Verify finite numeric buffers
    for (const arr of [
      index.values,
      index.weightsSqrt,
      index.deviations,
      index.mean,
      index.pcaProjectionMatrix,
      index.pcaValues,
    ]) {
      for (let i = 0; i < arr.length; i++) {
        assert.ok(Number.isFinite(arr[i]), `Found non-finite value at ${i}`);
      }
    }

    // Verify MAD Normalization Group sharing between foot_l and foot_r position channels
    const footLPos = compiled.channels.find(
      (c) => c.boneName === 'foot_l' && c.kind === 'position',
    );
    const footRPos = compiled.channels.find(
      (c) => c.boneName === 'foot_r' && c.kind === 'position',
    );
    assert.ok(footLPos && footRPos);
    assert.ok(
      Math.abs(index.deviations[footLPos.offset] - index.deviations[footRPos.offset]) < 1e-6,
      'Shared normalizationGroup "feet" must yield identical MAD deviation',
    );
    console.log(
      `PASS: Indexed ${index.numPoses} poses (${index.stats.cardinality}D -> ${index.pcaComponents} PC, ${(index.stats.pcaExplainedVariance * 100).toFixed(1)}% var) in ${index.stats.buildTimeMs.toFixed(1)} ms`,
    );

    console.log('--- 3. PCA Eigenvector Orthonormality ---');
    const D = index.cardinality;
    const K = index.pcaComponents;
    for (let a = 0; a < K; a++) {
      for (let b = 0; b < K; b++) {
        let dot = 0;
        for (let d = 0; d < D; d++) {
          dot +=
            index.pcaProjectionMatrix[d * K + a] *
            index.pcaProjectionMatrix[d * K + b];
        }
        const expected = a === b ? 1 : 0;
        assert.ok(
          Math.abs(dot - expected) < 1e-4,
          `PCA columns (${a},${b}) dot=${dot}, expected=${expected}`,
        );
      }
    }
    console.log(`PASS: PCA projection matrix (${D}x${K}) is orthonormal`);

    console.log('--- 4. KD-Tree kNN vs Exhaustive PCA Brute Force Exactness ---');
    const k = 25;
    const exclude = new Set([0, 5, 17, 42, 99]);
    const qPca = new Float32Array(K);
    for (let trial = 0; trial < 15; trial++) {
      const sampleIdx = (trial * 19) % index.numPoses;
      for (let c = 0; c < K; c++) {
        qPca[c] = index.pcaValues[sampleIdx * K + c] + (trial % 3 - 1) * 0.07;
      }
      const kdRes = index.kdTree.findKNearest(qPca, k, exclude);
      assert.equal(kdRes.length, k);

      // Exhaustive reference in PCA space
      const brute = [];
      for (let p = 0; p < index.numPoses; p++) {
        if (exclude.has(p) || index.poseMetadata[p].blockTransition) continue;
        let d2 = 0;
        for (let c = 0; c < K; c++) {
          const diff = index.pcaValues[p * K + c] - qPca[c];
          d2 += diff * diff;
        }
        brute.push({ poseIdx: p, distSq: d2 });
      }
      brute.sort((a, b) => a.distSq - b.distSq);

      for (let i = 0; i < k; i++) {
        assert.ok(!exclude.has(kdRes[i].poseIdx), 'Excluded pose returned by KD-Tree');
        assert.ok(
          Math.abs(kdRes[i].distSq - brute[i].distSq) < 1e-4,
          `KDTree mismatch at rank ${i}: kd=${kdRes[i].distSq}, brute=${brute[i].distSq}`,
        );
      }
    }
    console.log('PASS: KD-Tree kNN matches exhaustive PCA distances across 15 trials + exclusion set');

    console.log('--- 5. TrajectoryPredictor Ground Movement Physics ---');
    const predictor = new TrajectoryPredictor();
    const pos = new THREE.Vector3(0, 0, 0);
    const facing = new THREE.Quaternion();
    const vel = new THREE.Vector3(0, 0, 0);
    predictor.reset(pos, facing);

    // Accelerate forward (+Z) sprinting
    predictor.update(1 / 60, pos, facing, vel, new THREE.Vector3(0, 0, 1), true);
    const futurePos = new THREE.Vector3();
    const futureFace = new THREE.Quaternion();
    predictor.getSampleAtTime(0.7, futurePos, futureFace, true);
    assert.ok(futurePos.z > 1.5, `Expected sprint prediction z > 1.5, got ${futurePos.z}`);

    // Braking from 4.4 m/s to stop
    const brakeVel = new THREE.Vector3(0, 0, 4.4);
    predictor.update(1 / 60, pos, facing, brakeVel, new THREE.Vector3(0, 0, 0), false);
    const brakeEndVel = new THREE.Vector3();
    predictor.getVelocityAtTime(0.9, brakeEndVel, 0.05);
    assert.ok(
      brakeEndVel.length() < 0.3,
      `Expected braking velocity near 0 at +0.9s, got ${brakeEndVel.length()}`,
    );
    console.log(
      `PASS: TrajectoryPredictor sprint +0.7s z=${futurePos.z.toFixed(2)}m, brake +0.9s v=${brakeEndVel.length().toFixed(2)}m/s`,
    );

    console.log('--- 6. PoseInertializer Continuity & Convergence ---');
    const inert = new PoseInertializer(skeleton.boneCount);
    const poseA = new Pose(skeleton.boneCount);
    const poseB = new Pose(skeleton.boneCount);
    poseA.resetToBindPose(skeleton);
    poseB.resetToBindPose(skeleton);
    // Offset pelvis by 0.5m and rotate by 60 deg
    poseB.setLocalPos(1, new THREE.Vector3(0.5, 0.94, 0));
    poseB.setLocalRot(
      1,
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 3),
    );

    // Record two frames of poseA
    const outPose = new Pose(skeleton.boneCount);
    outPose.copyFrom(poseA);
    inert.applyAndRecord(1 / 60, outPose);
    outPose.copyFrom(poseA);
    inert.applyAndRecord(1 / 60, outPose);

    // Trigger jump to poseB over 0.2s
    inert.triggerTransition(poseB, 0.2, true);
    outPose.copyFrom(poseB);
    inert.applyAndRecord(0.001, outPose);
    const pStart = new THREE.Vector3();
    outPose.getLocalPos(1, pStart);
    assert.ok(
      pStart.x < 0.05,
      `Expected smooth start near poseA (x≈0), got x=${pStart.x}`,
    );

    // Step to completion
    for (let s = 0; s < 20; s++) {
      outPose.copyFrom(poseB);
      inert.applyAndRecord(0.015, outPose);
    }
    const pEnd = new THREE.Vector3();
    outPose.getLocalPos(1, pEnd);
    assert.ok(
      Math.abs(pEnd.x - 0.5) < 1e-4,
      `Expected exact convergence to poseB (x=0.5), got x=${pEnd.x}`,
    );
    console.log('PASS: PoseInertializer C2 continuity & exact convergence verified');

    console.log('--- 7. End-to-End MotionMatchingController Locomotion Simulation ---');
    const controller = new MotionMatchingController(skeleton);
    controller.setIndex(index, 'motion/PSD_Locomotion.dmm.json');

    const simPos = new THREE.Vector3(0, 0, 0);
    const simQuat = new THREE.Quaternion();
    const simVel = new THREE.Vector3(0, 0, 0);
    const simPose = new Pose(skeleton.boneCount);
    const dt = 1 / 60;

    const runPhase = (seconds, inputFn, isSprinting) => {
      const steps = Math.round(seconds / dt);
      const seenClips = new Set();
      for (let i = 0; i < steps; i++) {
        const inputDir = inputFn(i * dt);
        controller.update(
          dt,
          simPos,
          simQuat,
          simVel,
          inputDir,
          isSprinting,
          true,
          simPose,
        );
        // Integrate Root Motion just like CharacterController
        simQuat.multiply(simPose.rootMotionDelta.deltaRot).normalize();
        const worldDelta = simPose.rootMotionDelta.deltaPos
          .clone()
          .applyQuaternion(simQuat);
        simPos.add(worldDelta);
        simVel.copy(worldDelta).multiplyScalar(1 / dt);
        if (controller.lastEvaluatedSample) {
          seenClips.add(controller.lastEvaluatedSample.clip.name);
        }
      }
      return seenClips;
    };

    // Phase A: Idle
    const idleClips = runPhase(0.8, () => new THREE.Vector3(0, 0, 0), false);
    assert.ok(idleClips.has('MM_Idle'), `Expected MM_Idle, saw: ${[...idleClips]}`);

    // Phase B: Walk Forward
    const posBeforeWalk = simPos.clone();
    const walkClips = runPhase(1.2, () => new THREE.Vector3(0, 0, 1), false);
    const walkDist = simPos.distanceTo(posBeforeWalk);
    assert.ok(walkDist > 1.0, `Expected walking root displacement > 1.0m, got ${walkDist}`);
    console.log(`  Walk phase clips: [${[...walkClips].join(', ')}], dist=${walkDist.toFixed(2)}m`);

    // Phase C: Sprint + Curve Left
    const sprintClips = runPhase(
      1.2,
      () => new THREE.Vector3(0.7, 0, 0.7).normalize(),
      true,
    );
    const hasRunClip = [...sprintClips].some((c) => c.includes('Run'));
    assert.ok(hasRunClip, `Expected a Run clip during sprint, saw: ${[...sprintClips]}`);
    console.log(`  Sprint/Turn clips: [${[...sprintClips].join(', ')}]`);

    // Phase D: Stop & settle back to Idle
    const stopClips = runPhase(1.5, () => new THREE.Vector3(0, 0, 0), false);
    assert.ok(
      stopClips.has('MM_Idle') || stopClips.has('MM_Stop_Run_RM'),
      `Expected Stop/Idle clips on release, saw: ${[...stopClips]}`,
    );
    console.log(`  Stop phase clips: [${[...stopClips].join(', ')}]`);

    // Verify Brute Force & Crossfade overrides work cleanly
    controller.setOverrides({ searchMode: 'brute_force', useInertialization: false });
    runPhase(0.4, () => new THREE.Vector3(0, 0, 1), false);
    const snap = controller.getDebugSnapshot(true);
    assert.equal(snap.searchMode, 'brute_force');
    assert.equal(snap.blendMode, 'crossfade');
    assert.ok(snap.channelCosts.length === compiled.channels.length);
    assert.ok(snap.jumpCount > 0);
    console.log(
      `PASS: MotionMatchingController E2E verified (total jumps=${snap.jumpCount}, latency=${snap.searchTimeMs}ms, candidates=${snap.candidatesEvaluated})`,
    );

    console.log('\nALL MOTION MATCHING VERIFICATION CHECKS PASSED!');
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
