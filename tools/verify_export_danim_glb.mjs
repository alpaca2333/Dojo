import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';

const execFileAsync = promisify(execFile);
const tmpRoot = path.resolve('.tmp/verify-export-danim');
const blenderTmpDir = path.resolve('.tmp/blender/verify-export-danim');

const STANDARD_DANIM = path.resolve('assets/animations/SchoolGirl_Run_F_Root.danim');
const ROOT_MOTION_DANIM = path.resolve(
  'assets/animations/GASP/Crouch/M_Neutral_Crouch_Reface_Start_B_L_090.danim',
);
const SCHOOLGIRL_RM_DANIM = path.resolve(
  'assets/animations/SchoolGirl/SchoolGirl_Skill_DragonKick.danim',
);

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function runExportCli(args) {
  return execFileAsync(process.execPath, [path.resolve('tools/export_danim_glb.mjs'), ...args], {
    cwd: process.cwd(),
  });
}

/** Read vec3 channel at frame f from a DanimTrackDef + binary chunk, or null if omit. */
function readTrackVec3(channel, binary, frameCount, f, getDanimFloat32Slice) {
  if (channel.mode === 'omit') return null;
  if (channel.mode === 'constant') {
    return [channel.value[0], channel.value[1], channel.value[2]];
  }
  const slice = getDanimFloat32Slice(binary, channel.offset, frameCount * 3);
  const i = f * 3;
  return [slice[i], slice[i + 1], slice[i + 2]];
}

/** Read quat channel at frame f from a DanimTrackDef + binary chunk, or null if omit. */
function readTrackQuat(channel, binary, frameCount, f, getDanimFloat32Slice) {
  if (channel.mode === 'omit') return null;
  if (channel.mode === 'constant') {
    return [channel.value[0], channel.value[1], channel.value[2], channel.value[3]];
  }
  const slice = getDanimFloat32Slice(binary, channel.offset, frameCount * 4);
  const i = f * 4;
  return [slice[i], slice[i + 1], slice[i + 2], slice[i + 3]];
}

function assertVec3Close(a, b, tol, label) {
  assert.ok(
    Math.abs(a[0] - b[0]) <= tol &&
      Math.abs(a[1] - b[1]) <= tol &&
      Math.abs(a[2] - b[2]) <= tol,
    `${label}: expected [${b.map((v) => v.toFixed(5)).join(', ')}], got [${a
      .map((v) => v.toFixed(5))
      .join(', ')}] (tol=${tol})`,
  );
}

function assertQuatClose(a, b, dotTol, label) {
  const lenA = Math.hypot(a[0], a[1], a[2], a[3]) || 1;
  const lenB = Math.hypot(b[0], b[1], b[2], b[3]) || 1;
  const dot = Math.abs(
    (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) / (lenA * lenB),
  );
  assert.ok(
    dot >= 1 - dotTol,
    `${label}: quaternion |dot|=${dot.toFixed(6)} < ${(1 - dotTol).toFixed(6)}`,
  );
}

function assertValidGlbBinary(glbBytes, readGltfContainer, label) {
  assert.ok(glbBytes instanceof Uint8Array, `${label}: glb must be Uint8Array`);
  assert.ok(glbBytes.byteLength >= 28, `${label}: glb too small`);
  assert.equal(glbBytes.byteLength % 4, 0, `${label}: total GLB length must be 4-byte aligned`);

  const view = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x46546c67, `${label}: invalid glTF magic`);
  assert.equal(view.getUint32(4, true), 2, `${label}: expected glTF version 2`);
  assert.equal(view.getUint32(8, true), glbBytes.byteLength, `${label}: header length mismatch`);

  const { gltf, binChunk } = readGltfContainer(toArrayBuffer(glbBytes));
  assert.ok(binChunk && binChunk.byteLength > 0, `${label}: missing BIN chunk`);
  assert.ok(Array.isArray(gltf.animations) && gltf.animations.length >= 1, `${label}: missing animations`);

  // Check every animation sampler input accessor has valid min/max bounds (glTF 2.0 spec requirement)
  for (const anim of gltf.animations) {
    assert.ok(anim.channels.length > 0, `${label}: animation has no channels`);
    assert.ok(anim.samplers.length > 0, `${label}: animation has no samplers`);
    for (const sampler of anim.samplers) {
      const inAcc = gltf.accessors?.[sampler.input];
      assert.ok(inAcc, `${label}: missing input accessor ${sampler.input}`);
      assert.equal(inAcc.type, 'SCALAR', `${label}: timestamp accessor must be SCALAR`);
      assert.equal(inAcc.componentType, 5126, `${label}: timestamp accessor must be FLOAT`);
      assert.ok(
        Array.isArray(inAcc.min) && inAcc.min.length === 1 && Number.isFinite(inAcc.min[0]),
        `${label}: timestamp accessor missing valid min`,
      );
      assert.ok(
        Array.isArray(inAcc.max) && inAcc.max.length === 1 && Number.isFinite(inAcc.max[0]),
        `${label}: timestamp accessor missing valid max`,
      );
      assert.ok(inAcc.max[0] >= inAcc.min[0], `${label}: timestamp accessor max < min`);
    }
  }
  return { gltf, binChunk };
}

function verifyRoundTripTracks({
  origAsset,
  rebakedAsset,
  meshBoneSet,
  getDanimFloat32Slice,
  label,
  posTol = 5e-4,
  quatDotTol = 1e-4,
  scaleTol = 5e-4,
}) {
  const origDoc = origAsset.doc;
  const reDoc = rebakedAsset.doc;

  assert.equal(reDoc.frameCount, origDoc.frameCount, `${label}: frameCount mismatch`);
  assert.ok(
    Math.abs(reDoc.duration - origDoc.duration) <= 1e-3,
    `${label}: duration mismatch (${reDoc.duration} vs ${origDoc.duration})`,
  );

  const reTrackByBone = new Map();
  for (const tr of reDoc.tracks) {
    reTrackByBone.set(reDoc.boneNames[tr.boneIndex], tr);
  }

  let comparedBones = 0;
  for (const origTr of origDoc.tracks) {
    const boneName = origDoc.boneNames[origTr.boneIndex];
    if (!meshBoneSet.has(boneName)) continue;

    const reTr = reTrackByBone.get(boneName);
    assert.ok(reTr, `${label}: missing re-baked track for matched bone "${boneName}"`);
    comparedBones++;

    for (let f = 0; f < origDoc.frameCount; f++) {
      const origPos = readTrackVec3(
        origTr.pos,
        origAsset.binary,
        origDoc.frameCount,
        f,
        getDanimFloat32Slice,
      );
      if (origPos) {
        const rePos = readTrackVec3(
          reTr.pos,
          rebakedAsset.binary,
          reDoc.frameCount,
          f,
          getDanimFloat32Slice,
        );
        assert.ok(rePos, `${label}: missing re-baked pos for "${boneName}"`);
        assertVec3Close(rePos, origPos, posTol, `${label} ${boneName} pos[f=${f}]`);
      }

      const origRot = readTrackQuat(
        origTr.rot,
        origAsset.binary,
        origDoc.frameCount,
        f,
        getDanimFloat32Slice,
      );
      if (origRot) {
        const reRot = readTrackQuat(
          reTr.rot,
          rebakedAsset.binary,
          reDoc.frameCount,
          f,
          getDanimFloat32Slice,
        );
        assert.ok(reRot, `${label}: missing re-baked rot for "${boneName}"`);
        assertQuatClose(reRot, origRot, quatDotTol, `${label} ${boneName} rot[f=${f}]`);
      }

      const origScale = readTrackVec3(
        origTr.scale,
        origAsset.binary,
        origDoc.frameCount,
        f,
        getDanimFloat32Slice,
      );
      if (origScale) {
        const reScale = readTrackVec3(
          reTr.scale,
          rebakedAsset.binary,
          reDoc.frameCount,
          f,
          getDanimFloat32Slice,
        );
        if (reScale) {
          assertVec3Close(reScale, origScale, scaleTol, `${label} ${boneName} scale[f=${f}]`);
        } else {
          // Omitted scale on re-bake means identity [1, 1, 1]
          assertVec3Close([1, 1, 1], origScale, scaleTol, `${label} ${boneName} scale[f=${f}]`);
        }
      }
    }
  }

  assert.ok(comparedBones > 0, `${label}: expected > 0 compared bones`);
  return comparedBones;
}

await fs.rm(tmpRoot, { recursive: true, force: true });
await fs.rm(blenderTmpDir, { recursive: true, force: true });
await fs.mkdir(tmpRoot, { recursive: true });

const vite = await createServer({
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  appType: 'custom',
});

try {
  const { decodeDanim, encodeDanim, getDanimFloat32Slice } = await vite.ssrLoadModule(
    '/src/engine/anim/DanimFormat.ts',
  );
  const { exportDanimToGlb } = await vite.ssrLoadModule('/src/engine/anim/DanimGlbExporter.ts');
  const { bakeDanimFromThreeClip } = await vite.ssrLoadModule('/src/engine/anim/DanimThreeBaker.ts');
  const { readGltfContainer, parseGlbForImport } = await vite.ssrLoadModule(
    '/src/engine/assets/GlbPureParser.ts',
  );

  // Load real .danim fixtures and their associated preview Skeletal Mesh
  const stdRaw = await fs.readFile(STANDARD_DANIM);
  const stdAsset = decodeDanim(toArrayBuffer(stdRaw));
  assert.equal(stdAsset.doc.rootMotion.enabled, false, 'Standard fixture must not have rootMotion');
  assert.ok(stdAsset.doc.editor.previewModelPath, 'Standard fixture must have previewModelPath');

  const rmRaw = await fs.readFile(ROOT_MOTION_DANIM);
  const rmAsset = decodeDanim(toArrayBuffer(rmRaw));
  assert.equal(rmAsset.doc.rootMotion.enabled, true, 'Root Motion fixture must have rootMotion');
  assert.ok(rmAsset.doc.rootMotion.posBuffer, 'Root Motion fixture must have posBuffer');
  assert.ok(rmAsset.doc.rootMotion.rotBuffer, 'Root Motion fixture must have rotBuffer');
  assert.ok(rmAsset.doc.editor.previewModelPath, 'Root Motion fixture must have previewModelPath');

  const stdMeshPath = path.resolve('assets', stdAsset.doc.editor.previewModelPath);
  const stdMeshBytes = new Uint8Array(await fs.readFile(stdMeshPath));
  const stdMeshParsed = parseGlbForImport(toArrayBuffer(stdMeshBytes));
  const stdMeshBoneSet = new Set(stdMeshParsed.skeleton.bones.map((b) => b.name));

  const rmMeshPath = path.resolve('assets', rmAsset.doc.editor.previewModelPath);
  const rmMeshBytes =
    rmMeshPath === stdMeshPath ? stdMeshBytes : new Uint8Array(await fs.readFile(rmMeshPath));
  const rmMeshParsed =
    rmMeshPath === stdMeshPath ? stdMeshParsed : parseGlbForImport(toArrayBuffer(rmMeshBytes));
  const rmMeshBoneSet = new Set(rmMeshParsed.skeleton.bones.map((b) => b.name));

  // ---------------------------------------------------------------------------
  // 1) Standard clip: export -> parseGlbForImport -> re-bake round-trip
  // ---------------------------------------------------------------------------
  const stdExport = exportDanimToGlb(stdAsset, stdMeshBytes);
  const { gltf: stdGltf } = assertValidGlbBinary(stdExport.glb, readGltfContainer, 'standard');
  assert.equal(stdGltf.animations.length, 1, 'standard: expected 1 animation');
  assert.equal(stdGltf.animations[0].name, stdAsset.doc.name, 'standard: clip name mismatch');

  const stdParsed = parseGlbForImport(toArrayBuffer(stdExport.glb));
  assert.equal(stdParsed.hasSkinnedMesh, true, 'standard: exported GLB must preserve skinned mesh');
  assert.equal(stdParsed.animations.length, 1, 'standard: parsed 1 animation');

  const stdRebaked = bakeDanimFromThreeClip(stdParsed.animations[0], {
    name: stdAsset.doc.name,
    sampleRate: stdAsset.doc.sampleRate,
    rootBoneName: stdAsset.doc.rootBone,
  });
  const stdCompared = verifyRoundTripTracks({
    origAsset: stdAsset,
    rebakedAsset: stdRebaked,
    meshBoneSet: stdMeshBoneSet,
    getDanimFloat32Slice,
    label: 'standard-roundtrip',
  });

  // ---------------------------------------------------------------------------
  // 2) Root Motion clip (pos + rot): export -> parse -> re-bake round-trip
  // ---------------------------------------------------------------------------
  const rmExport = exportDanimToGlb(rmAsset, rmMeshBytes);
  const { gltf: rmGltf } = assertValidGlbBinary(rmExport.glb, readGltfContainer, 'root-motion');
  assert.equal(rmGltf.animations.length, 1, 'root-motion: expected 1 animation');

  const rmParsed = parseGlbForImport(toArrayBuffer(rmExport.glb));
  assert.equal(rmParsed.hasSkinnedMesh, true, 'root-motion: exported GLB must preserve skinned mesh');
  assert.equal(rmParsed.animations.length, 1, 'root-motion: parsed 1 animation');

  const rmRebaked = bakeDanimFromThreeClip(rmParsed.animations[0], {
    name: rmAsset.doc.name,
    sampleRate: rmAsset.doc.sampleRate,
    rootBoneName: rmAsset.doc.rootBone,
  });
  const rmCompared = verifyRoundTripTracks({
    origAsset: rmAsset,
    rebakedAsset: rmRebaked,
    meshBoneSet: rmMeshBoneSet,
    getDanimFloat32Slice,
    label: 'root-motion-roundtrip',
  });

  assert.equal(rmRebaked.doc.rootMotion.enabled, true, 'root-motion: re-baked must detect rootMotion');
  assertVec3Close(
    rmRebaked.doc.rootMotion.totalDisplacement,
    rmAsset.doc.rootMotion.totalDisplacement,
    2e-3,
    'root-motion totalDisplacement',
  );
  assert.ok(rmRebaked.doc.rootMotion.posBuffer, 'root-motion: re-baked must retain posBuffer');
  assert.ok(rmRebaked.doc.rootMotion.rotBuffer, 'root-motion: re-baked must retain rotBuffer');

  // Verify rootMotion posBuffer and rotBuffer frame-by-frame
  const origRmPos = getDanimFloat32Slice(
    rmAsset.binary,
    rmAsset.doc.rootMotion.posBuffer.offset,
    rmAsset.doc.frameCount * 3,
  );
  const reRmPos = getDanimFloat32Slice(
    rmRebaked.binary,
    rmRebaked.doc.rootMotion.posBuffer.offset,
    rmRebaked.doc.frameCount * 3,
  );
  for (let f = 0; f < rmAsset.doc.frameCount; f++) {
    assertVec3Close(
      [reRmPos[f * 3], reRmPos[f * 3 + 1], reRmPos[f * 3 + 2]],
      [origRmPos[f * 3], origRmPos[f * 3 + 1], origRmPos[f * 3 + 2]],
      5e-4,
      `root-motion posBuffer[f=${f}]`,
    );
  }
  const origRmRot = getDanimFloat32Slice(
    rmAsset.binary,
    rmAsset.doc.rootMotion.rotBuffer.offset,
    rmAsset.doc.frameCount * 4,
  );
  const reRmRot = getDanimFloat32Slice(
    rmRebaked.binary,
    rmRebaked.doc.rootMotion.rotBuffer.offset,
    rmRebaked.doc.frameCount * 4,
  );
  for (let f = 0; f < rmAsset.doc.frameCount; f++) {
    assertQuatClose(
      [reRmRot[f * 4], reRmRot[f * 4 + 1], reRmRot[f * 4 + 2], reRmRot[f * 4 + 3]],
      [origRmRot[f * 4], origRmRot[f * 4 + 1], origRmRot[f * 4 + 2], origRmRot[f * 4 + 3]],
      1e-4,
      `root-motion rotBuffer[f=${f}]`,
    );
  }

  // ---------------------------------------------------------------------------
  // 3) --no-root-motion behavior check
  // ---------------------------------------------------------------------------
  const noRmExport = exportDanimToGlb(rmAsset, rmMeshBytes, {
    includeRootMotion: false,
  });
  assertValidGlbBinary(noRmExport.glb, readGltfContainer, 'no-root-motion');
  const noRmParsed = parseGlbForImport(toArrayBuffer(noRmExport.glb));
  const noRmRebaked = bakeDanimFromThreeClip(noRmParsed.animations[0], {
    name: rmAsset.doc.name,
    sampleRate: rmAsset.doc.sampleRate,
    rootBoneName: rmAsset.doc.rootBone,
  });

  // Root motion displacement on locked axes must be suppressed compared to original (~5.27m)
  const origDispMag = Math.hypot(
    rmAsset.doc.rootMotion.totalDisplacement[0],
    rmAsset.doc.rootMotion.totalDisplacement[2],
  );
  const noRmDispMag = Math.hypot(
    noRmRebaked.doc.rootMotion.totalDisplacement[0],
    noRmRebaked.doc.rootMotion.totalDisplacement[2],
  );
  assert.ok(origDispMag > 1.0, `Expected significant original root XZ displacement, got ${origDispMag}`);
  assert.ok(
    noRmDispMag < 1e-3,
    `--no-root-motion must eliminate XZ root displacement, got ${noRmDispMag}`,
  );
  assert.equal(
    noRmRebaked.doc.rootMotion.enabled,
    false,
    '--no-root-motion re-baked clip should not have rootMotion enabled',
  );

  // Non-root bone tracks (e.g. pelvis, thigh_l) must remain intact when root motion is disabled
  const origPelvisTr = rmAsset.doc.tracks.find(
    (t) => rmAsset.doc.boneNames[t.boneIndex] === 'pelvis',
  );
  const noRmPelvisTr = noRmRebaked.doc.tracks.find(
    (t) => noRmRebaked.doc.boneNames[t.boneIndex] === 'pelvis',
  );
  assert.ok(origPelvisTr && noRmPelvisTr, 'pelvis track must exist in --no-root-motion export');
  const midFrame = Math.floor(rmAsset.doc.frameCount / 2);
  assertQuatClose(
    readTrackQuat(noRmPelvisTr.rot, noRmRebaked.binary, noRmRebaked.doc.frameCount, midFrame, getDanimFloat32Slice),
    readTrackQuat(origPelvisTr.rot, rmAsset.binary, rmAsset.doc.frameCount, midFrame, getDanimFloat32Slice),
    1e-4,
    'no-root-motion pelvis rot preserved',
  );

  // ---------------------------------------------------------------------------
  // 3b) --anim-only (includeMesh: false) check on large 6.6 MB character + RM
  // ---------------------------------------------------------------------------
  const sgRaw = await fs.readFile(SCHOOLGIRL_RM_DANIM);
  const sgAsset = decodeDanim(toArrayBuffer(sgRaw));
  assert.ok(sgAsset.doc.editor.previewModelPath, 'SchoolGirl fixture must have previewModelPath');
  const sgMeshPath = path.resolve('assets', sgAsset.doc.editor.previewModelPath);
  const sgMeshBytes = new Uint8Array(await fs.readFile(sgMeshPath));
  const sgMeshParsed = parseGlbForImport(toArrayBuffer(sgMeshBytes));
  const sgMeshBoneSet = new Set(sgMeshParsed.skeleton.bones.map((b) => b.name));

  const sgFullExport = exportDanimToGlb(sgAsset, sgMeshBytes, { includeMesh: true });
  const sgAnimOnlyExport = exportDanimToGlb(sgAsset, sgMeshBytes, { includeMesh: false });

  assert.equal(sgFullExport.report.includeMesh, true, 'full export report.includeMesh must be true');
  assert.equal(
    sgAnimOnlyExport.report.includeMesh,
    false,
    'anim-only export report.includeMesh must be false',
  );
  assert.ok(
    sgFullExport.glb.byteLength > 6 * 1024 * 1024,
    `Expected full SchoolGirl GLB > 6 MB, got ${sgFullExport.glb.byteLength}`,
  );
  assert.ok(
    sgAnimOnlyExport.glb.byteLength < 1024 * 1024,
    `Expected anim-only SchoolGirl GLB < 1 MB, got ${sgAnimOnlyExport.glb.byteLength}`,
  );

  const { gltf: sgAnimGltf } = assertValidGlbBinary(
    sgAnimOnlyExport.glb,
    readGltfContainer,
    'anim-only',
  );
  assert.equal(sgAnimGltf.textures?.length ?? 0, 0, 'anim-only GLB must have no textures');
  assert.equal(sgAnimGltf.images?.length ?? 0, 0, 'anim-only GLB must have no images');
  assert.equal(sgAnimGltf.materials?.length ?? 0, 0, 'anim-only GLB must have no materials');
  assert.ok((sgAnimGltf.skins?.length ?? 0) >= 1, 'anim-only GLB must preserve skin for Armature import');

  const sgAnimParsed = parseGlbForImport(toArrayBuffer(sgAnimOnlyExport.glb));
  assert.equal(sgAnimParsed.hasSkinnedMesh, true, 'anim-only GLB must report hasSkinnedMesh=true');
  assert.equal(sgAnimParsed.animations.length, 1, 'anim-only GLB must parse 1 animation');

  const sgAnimRebaked = bakeDanimFromThreeClip(sgAnimParsed.animations[0], {
    name: sgAsset.doc.name,
    sampleRate: sgAsset.doc.sampleRate,
    rootBoneName: sgAsset.doc.rootBone,
  });
  const animOnlyCompared = verifyRoundTripTracks({
    origAsset: sgAsset,
    rebakedAsset: sgAnimRebaked,
    meshBoneSet: sgMeshBoneSet,
    getDanimFloat32Slice,
    label: 'anim-only-roundtrip',
  });
  assert.equal(
    sgAnimRebaked.doc.rootMotion.enabled,
    true,
    'anim-only re-baked clip must preserve rootMotion',
  );
  assertVec3Close(
    sgAnimRebaked.doc.rootMotion.totalDisplacement,
    sgAsset.doc.rootMotion.totalDisplacement,
    2e-3,
    'anim-only root-motion totalDisplacement',
  );

  // Also test --anim-only on CLI (plus aliases --skeleton-only and --no-mesh)
  const cliAnimOnlyGlb = path.join(tmpRoot, 'cli_anim_only.glb');
  const { stdout: animOnlyCliOut } = await runExportCli([
    SCHOOLGIRL_RM_DANIM,
    '--anim-only',
    '--out', cliAnimOnlyGlb,
    '--json',
  ]);
  const animOnlyCliReport = JSON.parse(animOnlyCliOut);
  assert.equal(animOnlyCliReport.clips[0].includeMesh, false);
  const cliAnimOnlyBytes = new Uint8Array(await fs.readFile(cliAnimOnlyGlb));
  assert.equal(
    Buffer.compare(Buffer.from(cliAnimOnlyBytes), Buffer.from(sgAnimOnlyExport.glb)),
    0,
    'CLI --anim-only output must be byte-identical to direct exportDanimToGlb({ includeMesh: false })',
  );
  for (const alias of ['--skeleton-only', '--no-mesh']) {
    const { stdout: aliasOut } = await runExportCli([
      SCHOOLGIRL_RM_DANIM,
      alias,
      '--dry-run',
      '--json',
    ]);
    const aliasReport = JSON.parse(aliasOut);
    assert.equal(aliasReport.clips[0].includeMesh, false, `CLI ${alias} must set includeMesh=false`);
    assert.equal(
      aliasReport.clips[0].outputBytes,
      sgAnimOnlyExport.glb.byteLength,
      `CLI ${alias} outputBytes must match --anim-only`,
    );
  }

  // ---------------------------------------------------------------------------
  // 4) CLI invocation checks (dry-run, single-file, --clip-name, --no-root-motion, batch dir, error guards)
  // ---------------------------------------------------------------------------
  const cliSingleGlb = path.join(tmpRoot, 'cli_rm_custom.glb');
  const { stdout: dryOut } = await runExportCli([
    ROOT_MOTION_DANIM,
    '--out', cliSingleGlb,
    '--dry-run',
    '--json',
  ]);
  const dryReport = JSON.parse(dryOut);
  assert.equal(dryReport.mode, 'dry-run');
  assert.equal(dryReport.exportedCount, 1);
  assert.equal(await exists(cliSingleGlb), false, 'CLI --dry-run must not write output');

  const { stdout: singleOut } = await runExportCli([
    ROOT_MOTION_DANIM,
    '--out', cliSingleGlb,
    '--clip-name', 'CustomTurnClip',
    '--json',
  ]);
  const singleReport = JSON.parse(singleOut);
  assert.equal(singleReport.mode, 'write');
  assert.equal(singleReport.exportedCount, 1);
  assert.equal(singleReport.clips[0].clipName, 'CustomTurnClip');
  assert.equal(singleReport.clips[0].includeRootMotion, true);
  assert.ok(await exists(cliSingleGlb), 'CLI must write output .glb');

  const cliSingleBytes = new Uint8Array(await fs.readFile(cliSingleGlb));
  const { gltf: cliSingleGltf } = assertValidGlbBinary(cliSingleBytes, readGltfContainer, 'cli-single');
  assert.equal(cliSingleGltf.animations[0].name, 'CustomTurnClip');

  // CLI --no-root-motion
  const cliNoRmGlb = path.join(tmpRoot, 'cli_no_rm.glb');
  const { stdout: noRmCliOut } = await runExportCli([
    ROOT_MOTION_DANIM,
    '--out', cliNoRmGlb,
    '--no-root-motion',
    '--json',
  ]);
  const noRmCliReport = JSON.parse(noRmCliOut);
  assert.equal(noRmCliReport.clips[0].includeRootMotion, false);
  const noRmCliBytes = new Uint8Array(await fs.readFile(cliNoRmGlb));
  assert.equal(
    Buffer.compare(Buffer.from(noRmCliBytes), Buffer.from(noRmExport.glb)),
    0,
    'CLI output must be byte-identical to direct exportDanimToGlb call',
  );

  // CLI --keep-existing-animations preserves prior animation(s) on the base GLB
  const cliKeepGlb = path.join(tmpRoot, 'cli_keep_existing.glb');
  const { stdout: keepOut } = await runExportCli([
    STANDARD_DANIM,
    '--mesh', cliSingleGlb,
    '--out', cliKeepGlb,
    '--keep-existing-animations',
    '--json',
  ]);
  const keepReport = JSON.parse(keepOut);
  assert.equal(keepReport.clips[0].stripExistingAnimations, false);
  const { gltf: keepGltf } = assertValidGlbBinary(
    new Uint8Array(await fs.readFile(cliKeepGlb)),
    readGltfContainer,
    'cli-keep-existing',
  );
  assert.equal(
    keepGltf.animations.length,
    2,
    '--keep-existing-animations should preserve existing animations and append exported clip',
  );

  // Directory batch export (including nested subdir)
  const batchInDir = path.join(tmpRoot, 'batch_in');
  await fs.mkdir(path.join(batchInDir, 'sub'), { recursive: true });
  await fs.copyFile(STANDARD_DANIM, path.join(batchInDir, 'RunStd.danim'));
  await fs.copyFile(ROOT_MOTION_DANIM, path.join(batchInDir, 'sub', 'TurnRM.danim'));

  // Reject single-file --out and --clip-name for multi-file batch
  await assert.rejects(
    runExportCli([batchInDir, '--out', path.join(tmpRoot, 'bad.glb')]),
    /single \.glb file/,
  );
  await assert.rejects(
    runExportCli([batchInDir, '--out', path.join(tmpRoot, 'batch_out'), '--clip-name', 'Nope']),
    /--clip-name can only be used/,
  );

  const batchOutDir = path.join(tmpRoot, 'batch_out');
  const { stdout: batchOut } = await runExportCli([
    batchInDir,
    '--out', batchOutDir,
    '--json',
  ]);
  const batchReport = JSON.parse(batchOut);
  assert.equal(batchReport.exportedCount, 2);
  const batchRunGlb = path.join(batchOutDir, 'RunStd.glb');
  const batchTurnGlb = path.join(batchOutDir, 'sub', 'TurnRM.glb');
  assertValidGlbBinary(new Uint8Array(await fs.readFile(batchRunGlb)), readGltfContainer, 'batch-std');
  assertValidGlbBinary(new Uint8Array(await fs.readFile(batchTurnGlb)), readGltfContainer, 'batch-rm');

  // Missing previewModelPath fails loudly without --mesh, succeeds with --mesh
  const noMeshDanim = path.join(tmpRoot, 'NoMesh.danim');
  const clonedDoc = JSON.parse(JSON.stringify(stdAsset.doc));
  delete clonedDoc.editor.previewModelPath;
  await fs.writeFile(noMeshDanim, encodeDanim(clonedDoc, stdAsset.binary));

  await assert.rejects(
    runExportCli([noMeshDanim, '--out', path.join(tmpRoot, 'should_fail.glb')]),
    /previewModelPath is missing/,
  );

  const overrideMeshGlb = path.join(tmpRoot, 'override_mesh.glb');
  await runExportCli([
    noMeshDanim,
    '--mesh', stdAsset.doc.editor.previewModelPath,
    '--out', overrideMeshGlb,
    '--json',
  ]);
  assertValidGlbBinary(new Uint8Array(await fs.readFile(overrideMeshGlb)), readGltfContainer, 'override-mesh');

  // ---------------------------------------------------------------------------
  // 5) Headless Blender 4.5 import check (when local Blender environment exists)
  // ---------------------------------------------------------------------------
  let blenderChecked = false;
  const hasBlenderRunner = await exists(path.resolve('tools/blender/run.sh'));
  const hasBlenderEnv = await exists(path.resolve('.dojo/blender/venv/bin/python'));

  if (hasBlenderRunner && hasBlenderEnv) {
    await fs.mkdir(blenderTmpDir, { recursive: true });
    const blenderGlbPath = path.join(blenderTmpDir, 'exported_rm.glb');
    await fs.writeFile(blenderGlbPath, rmExport.glb);

    const blenderAnimOnlyGlbPath = path.join(blenderTmpDir, 'exported_anim_only_rm.glb');
    await fs.writeFile(blenderAnimOnlyGlbPath, sgAnimOnlyExport.glb);

    const expectedDispMag = Math.hypot(
      rmAsset.doc.rootMotion.totalDisplacement[0],
      rmAsset.doc.rootMotion.totalDisplacement[1],
      rmAsset.doc.rootMotion.totalDisplacement[2],
    );
    const expectedSgDispMag = Math.hypot(
      sgAsset.doc.rootMotion.totalDisplacement[0],
      sgAsset.doc.rootMotion.totalDisplacement[1],
      sgAsset.doc.rootMotion.totalDisplacement[2],
    );

    const pyScriptPath = path.join(blenderTmpDir, 'check_import.py');
    const pyScript = `"""Headless Blender check for exported .danim -> .glb animations (full + anim-only)."""
from pathlib import Path
import math
import bpy

def verify_glb(glb_path, expected_disp, label):
    assert glb_path.is_file(), f'{label}: Missing GLB: {glb_path}'

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(glb_path))

    armatures = [obj for obj in bpy.data.objects if obj.type == 'ARMATURE']
    assert len(armatures) >= 1, f'{label}: Expected at least 1 ARMATURE object, got {len(armatures)} (types={[o.type for o in bpy.data.objects]})'
    arm = armatures[0]
    assert len(arm.pose.bones) > 0, f'{label}: Armature has no pose bones'

    assert len(bpy.data.actions) >= 1, f'{label}: No Actions imported from GLB'
    action = arm.animation_data.action if (arm.animation_data and arm.animation_data.action) else bpy.data.actions[0]
    assert action is not None, f'{label}: Action is None'

    start_f, end_f = action.frame_range
    assert end_f > start_f, f'{label}: Expected frame_range > 0, got {start_f}..{end_f}'

    # Collect F-curves across Blender 4.4+ slotted actions and legacy action.fcurves
    fcurves = []
    if hasattr(action, 'layers') and len(action.layers) > 0:
        for layer in action.layers:
            for strip in layer.strips:
                for cb in getattr(strip, 'channelbags', []):
                    fcurves.extend(list(cb.fcurves))
    if not fcurves and hasattr(action, 'fcurves'):
        fcurves = list(action.fcurves)
    assert len(fcurves) > 0, f'{label}: Expected animation F-curves on action {action.name}, found 0'

    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()

    def sample_armature_pose(frame_val):
        whole = int(math.floor(frame_val))
        sub = float(frame_val - whole)
        scene.frame_set(whole, subframe=sub)
        depsgraph.update()
        eval_arm = arm.evaluated_get(depsgraph)
        poses = {}
        for pb in eval_arm.pose.bones:
            m = pb.matrix
            poses[pb.name] = (m.to_translation().copy(), m.to_quaternion().copy())
        return poses

    p0 = sample_armature_pose(start_f)
    p_mid = sample_armature_pose((start_f + end_f) * 0.5)
    p1 = sample_armature_pose(end_f)

    animated_bones = 0
    for name in p0:
        t0, q0 = p0[name]
        tm, qm = p_mid[name]
        t1, q1 = p1[name]
        if (
            (t1 - t0).length > 1e-4
            or (tm - t0).length > 1e-4
            or abs(q0.dot(q1)) < 0.9999
            or abs(q0.dot(qm)) < 0.9999
        ):
            animated_bones += 1

    assert animated_bones > 0, f'{label}: No pose bones changed transform across frame range'

    # Check root bone world displacement magnitude matches expected Root Motion
    root_name = next((n for n in p0 if n.lower() == 'root'), None)
    assert root_name is not None, f'{label}: Expected root bone in imported armature'
    root_disp = (p1[root_name][0] - p0[root_name][0]).length
    assert abs(root_disp - expected_disp) < 0.02, (
        f'{label}: Root displacement mismatch in Blender: got {root_disp:.4f}m, expected ~{expected_disp:.4f}m'
    )

    return f'{label}(action={action.name}, range={start_f:.1f}..{end_f:.1f}, fcurves={len(fcurves)}, animated={animated_bones}/{len(p0)}, root_disp={root_disp:.4f}m)'

base = Path(__file__).resolve().parent
r1 = verify_glb(base / 'exported_rm.glb', ${expectedDispMag.toFixed(4)}, 'full')
r2 = verify_glb(base / 'exported_anim_only_rm.glb', ${expectedSgDispMag.toFixed(4)}, 'anim-only')
print(f'BLENDER_EXPORT_DANIM_OK {r1} | {r2}')
`;
    await fs.writeFile(pyScriptPath, pyScript, 'utf8');

    const relScript = path.relative(process.cwd(), pyScriptPath);
    const { stdout: blenderOut } = await execFileAsync(
      'bash',
      ['tools/blender/run.sh', 'run', relScript],
      { cwd: process.cwd() },
    );
    assert.match(
      blenderOut,
      /BLENDER_EXPORT_DANIM_OK/,
      `Unexpected Blender output:\n${blenderOut}`,
    );
    blenderChecked = true;
    const summaryLine = blenderOut
      .split('\n')
      .find((line) => line.includes('BLENDER_EXPORT_DANIM_OK'));
    if (summaryLine) {
      console.log(`  [blender] ${summaryLine.trim()}`);
    }
  } else {
    console.log('  [blender] skipped (.dojo/blender not installed)');
  }

  console.log(
    `verify_export_danim_glb passed (standard=${stdCompared} bones, rootMotion=${rmCompared} bones, animOnly=${animOnlyCompared} bones ${(
      sgAnimOnlyExport.glb.byteLength / 1024
    ).toFixed(1)}KB, --no-root-motion, CLI dry-run/single/batch/guards${
      blenderChecked ? ', blender4.5' : ''
    }).`,
  );
} finally {
  await vite.close();
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await fs.rm(blenderTmpDir, { recursive: true, force: true });
}
