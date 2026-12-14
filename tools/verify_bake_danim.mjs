import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';

const execFileAsync = promisify(execFile);
const tmpRoot = path.resolve('.tmp/verify_bake_danim');

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/** Pack a glTF JSON object + binary Uint8Array into a valid GLB v2 buffer. */
function buildGlb(gltf, binBytes) {
  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);

  const binPad = (4 - (binBytes.length % 4)) % 4;
  const binChunk = Buffer.concat([Buffer.from(binBytes), Buffer.alloc(binPad, 0x00)]);

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(totalLength);
  let o = 0;
  out.writeUInt32LE(0x46546c67, o); o += 4; // "glTF"
  out.writeUInt32LE(2, o); o += 4;          // version 2
  out.writeUInt32LE(totalLength, o); o += 4;

  out.writeUInt32LE(jsonChunk.length, o); o += 4;
  out.writeUInt32LE(0x4e4f534a, o); o += 4; // "JSON"
  jsonChunk.copy(out, o); o += jsonChunk.length;

  out.writeUInt32LE(binChunk.length, o); o += 4;
  out.writeUInt32LE(0x004e4942, o); o += 4; // "BIN\0"
  binChunk.copy(out, o);
  return out;
}

/** Build a synthetic animation-only GLB with one or more clips targeting given bone names. */
function buildAnimGlb(boneNames, clips) {
  const binParts = [];
  let byteOffset = 0;
  const bufferViews = [];
  const accessors = [];

  const pushFloatArray = (values, type) => {
    const f32 = new Float32Array(values);
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    const offset = byteOffset;
    binParts.push(bytes);
    byteOffset += bytes.byteLength;

    const bvIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength });

    const comps = type === 'SCALAR' ? 1 : type === 'VEC3' ? 3 : 4;
    const accIdx = accessors.length;
    accessors.push({
      bufferView: bvIdx,
      componentType: 5126, // FLOAT
      count: values.length / comps,
      type,
    });
    return accIdx;
  };

  const nodes = boneNames.map((name, i) => ({
    name,
    ...(i < boneNames.length - 1 ? { children: [i + 1] } : {}),
  }));

  const animations = clips.map((clip) => {
    const samplers = [];
    const channels = [];
    const tAcc = pushFloatArray(clip.times, 'SCALAR');

    for (let b = 0; b < boneNames.length; b++) {
      if (b === 0) {
        const pos = [];
        for (let k = 0; k < clip.times.length; k++) {
          const frac = clip.times.length > 1 ? k / (clip.times.length - 1) : 0;
          pos.push(0, 0, (clip.rootTravel ?? 0) * frac);
        }
        const posAcc = pushFloatArray(pos, 'VEC3');
        const sIdx = samplers.length;
        samplers.push({ input: tAcc, output: posAcc, interpolation: 'LINEAR' });
        channels.push({ sampler: sIdx, target: { node: b, path: 'translation' } });
      }

      const rot = [];
      for (let k = 0; k < clip.times.length; k++) {
        const angle = (clip.rotOffset ?? 0) + (k / Math.max(1, clip.times.length - 1)) * 0.4 * (b + 1);
        rot.push(0, Math.sin(angle * 0.5), 0, Math.cos(angle * 0.5));
      }
      const rotAcc = pushFloatArray(rot, 'VEC4');
      const rIdx = samplers.length;
      samplers.push({ input: tAcc, output: rotAcc, interpolation: 'LINEAR' });
      channels.push({ sampler: rIdx, target: { node: b, path: 'rotation' } });

      const scale = [];
      for (let k = 0; k < clip.times.length; k++) scale.push(1, 1, 1);
      const scaleAcc = pushFloatArray(scale, 'VEC3');
      const scIdx = samplers.length;
      samplers.push({ input: tAcc, output: scaleAcc, interpolation: 'LINEAR' });
      channels.push({ sampler: scIdx, target: { node: b, path: 'scale' } });
    }

    return { name: clip.name, samplers, channels };
  });

  const bin = Buffer.concat(binParts.map((u) => Buffer.from(u)));
  const gltf = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews,
    accessors,
    nodes,
    animations,
  };
  return buildGlb(gltf, bin);
}

async function runBake(args) {
  return execFileAsync(process.execPath, [path.resolve('tools/bake_danim.mjs'), ...args], {
    cwd: process.cwd(),
  });
}

await fs.rm(tmpRoot, { recursive: true, force: true });
await fs.mkdir(tmpRoot, { recursive: true });

const vite = await createServer({
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  appType: 'custom',
});

try {
  const { decodeDanim, encodeDanim } = await vite.ssrLoadModule('/src/engine/anim/DanimFormat.ts');

  // 1) Single-clip GLB using real Mannequin bone names: auto-matches SKM_UEFN_Mannequin.glb
  const mannequinBones = ['root', 'pelvis', 'spine_01', 'thigh_l', 'thigh_r'];
  const singleGlb = path.join(tmpRoot, 'Test_Jog_Fwd.glb');
  await fs.writeFile(
    singleGlb,
    buildAnimGlb(mannequinBones, [{ name: 'Jog', times: [0, 0.25, 0.5], rootTravel: 1.5 }]),
  );

  const outDir = path.join(tmpRoot, 'out');
  const { stdout: dryStdout } = await runBake([
    singleGlb,
    '--out', outDir,
    '--fps', '30',
    '--dry-run',
    '--json',
  ]);
  const dryReport = JSON.parse(dryStdout);
  assert.equal(dryReport.mode, 'dry-run');
  assert.equal(dryReport.bakedCount, 1);
  assert.equal(dryReport.clips[0].sampleRate, 30);
  assert.equal(dryReport.clips[0].frameCount, 16);
  assert.equal(dryReport.clips[0].rootMotion, true);
  assert.equal(dryReport.clips[0].skeletonMatch.matchedBones, 5);
  assert.equal(dryReport.clips[0].skeletonMatch.coverage, 1);
  assert.ok(dryReport.clips[0].previewModelPath, 'Auto-matched a real skeletal mesh in assets/');
  await assert.rejects(fs.access(path.join(outDir, 'Test_Jog_Fwd.danim')), 'Dry run must not write');

  // Actual write
  const { stdout: writeStdout } = await runBake([
    singleGlb,
    '--out', outDir,
    '--mesh', 'models/SKM_UEFN_Mannequin.glb',
    '--fps', '60',
    '--json',
  ]);
  const writeReport = JSON.parse(writeStdout);
  assert.equal(writeReport.mode, 'write');
  assert.equal(writeReport.clips[0].previewModelPath, 'models/SKM_UEFN_Mannequin.glb');
  const bakedFile = path.join(outDir, 'Test_Jog_Fwd.danim');
  const decoded = decodeDanim(toArrayBuffer(await fs.readFile(bakedFile)));
  assert.equal(decoded.doc.name, 'Test_Jog_Fwd');
  assert.equal(decoded.doc.sampleRate, 60);
  assert.equal(decoded.doc.frameCount, 31);
  assert.equal(decoded.doc.loop, true);
  assert.equal(decoded.doc.rootMotion.enabled, true);
  assert.equal(decoded.doc.editor.previewModelPath, 'models/SKM_UEFN_Mannequin.glb');
  assert.ok(decoded.doc.tracks.every((t) => t.scale.mode === 'omit'), 'Identity scale channels should be pruned');

  // 2) Re-bake preserves authored notifies / notifyStates / curves / sections
  decoded.doc.notifies.push({
    id: 'n1',
    trackId: 'track_events',
    time: 0.2,
    type: 'Footstep',
    triggerMode: 'queued',
    minWeight: 0.25,
    payload: { foot: 'L' },
  });
  decoded.doc.sections.push({ id: 's1', name: 'Active', time: 0.1 });
  const patchedTmp = `${bakedFile}.tmp`;
  await fs.writeFile(patchedTmp, encodeDanim(decoded.doc, decoded.binary));
  await fs.rename(patchedTmp, bakedFile);

  await runBake([
    singleGlb,
    '--out', outDir,
    '--mesh', 'models/SKM_UEFN_Mannequin.glb',
    '--no-loop',
  ]);
  const rebaked = decodeDanim(toArrayBuffer(await fs.readFile(bakedFile)));
  assert.equal(rebaked.doc.notifies.length, 1, 'Existing notifies preserved on re-bake');
  assert.equal(rebaked.doc.notifies[0].type, 'Footstep');
  assert.equal(rebaked.doc.sections.length, 1, 'Existing sections preserved on re-bake');
  assert.equal(rebaked.doc.loop, false, '--no-loop overrides loop flag');

  // --no-merge drops previous metadata cleanly
  await runBake([
    singleGlb,
    '--out', outDir,
    '--mesh', 'models/SKM_UEFN_Mannequin.glb',
    '--no-merge',
  ]);
  const fresh = decodeDanim(toArrayBuffer(await fs.readFile(bakedFile)));
  assert.equal(fresh.doc.notifies.length, 0, '--no-merge clears old notifies');

  // 3) Multi-clip GLB with --prefix and --clip filtering, plus rejection of single-file --out
  const multiGlb = path.join(tmpRoot, 'Pack.glb');
  await fs.writeFile(
    multiGlb,
    buildAnimGlb(mannequinBones, [
      { name: 'Idle', times: [0, 0.5], rootTravel: 0 },
      { name: 'Attack_01', times: [0, 0.2, 0.4], rootTravel: 0.5, rotOffset: 0.2 },
      { name: 'Roll', times: [0, 0.3, 0.6], rootTravel: 1.2, rotOffset: 0.4 },
    ]),
  );

  await assert.rejects(
    runBake([multiGlb, '--out', path.join(tmpRoot, 'single.danim'), '--mesh', 'models/SKM_UEFN_Mannequin.glb']),
    /single \.danim file/,
  );

  const multiOut = path.join(tmpRoot, 'multi');
  const { stdout: multiStdout } = await runBake([
    multiGlb,
    '--out', multiOut,
    '--mesh', 'models/SKM_UEFN_Mannequin.glb',
    '--clip', 'Idle',
    '--clip', 'Attack_01',
    '--prefix',
    '--json',
  ]);
  const multiReport = JSON.parse(multiStdout);
  assert.equal(multiReport.bakedCount, 2);
  const idlePath = path.join(multiOut, 'Pack_Idle.danim');
  const atkPath = path.join(multiOut, 'Pack_Attack_01.danim');
  await fs.access(idlePath);
  await fs.access(atkPath);
  const atkDecoded = decodeDanim(toArrayBuffer(await fs.readFile(atkPath)));
  assert.equal(atkDecoded.doc.loop, false, 'Attack clip auto-defaults to loop=false');

  // 4) Unmatched skeleton fails loudly by default, succeeds with --allow-unmatched-mesh
  const alienGlb = path.join(tmpRoot, 'Alien.glb');
  await fs.writeFile(
    alienGlb,
    buildAnimGlb(['alien_root', 'tentacle_01'], [{ name: 'Wiggle', times: [0, 0.5], rootTravel: 0 }]),
  );

  await assert.rejects(
    runBake([alienGlb, '--out', path.join(tmpRoot, 'alien_fail')]),
    /No matching Skeletal Mesh/,
  );

  const alienOutFile = path.join(tmpRoot, 'alien_ok', 'WiggleCustom.danim');
  const { stdout: alienStdout } = await runBake([
    alienGlb,
    '--out', alienOutFile,
    '--allow-unmatched-mesh',
    '--name', 'AlienWiggle',
    '--json',
  ]);
  const alienReport = JSON.parse(alienStdout);
  assert.equal(alienReport.clips[0].previewModelPath, null);
  await fs.access(alienOutFile);

  // 5) Directory batch input skips non-animated GLB and prints readable summary
  const batchDir = path.join(tmpRoot, 'batch');
  await fs.mkdir(batchDir, { recursive: true });
  await fs.writeFile(
    path.join(batchDir, 'StaticProp.glb'),
    buildGlb({ asset: { version: '2.0' }, nodes: [{ name: 'Cube' }] }, Buffer.alloc(0)),
  );
  await fs.writeFile(
    path.join(batchDir, 'Walk.glb'),
    buildAnimGlb(mannequinBones, [{ name: 'Walk', times: [0, 0.5], rootTravel: 0.8 }]),
  );
  const batchOut = path.join(tmpRoot, 'batch_out');
  const { stdout: batchStdout } = await runBake([batchDir, '--out', batchOut]);
  assert.match(batchStdout, /Walk\.danim/);
  assert.match(batchStdout, /skipped: .*StaticProp\.glb \(no_animations\)/);
  assert.match(batchStdout, /Baked 1 \.danim clip\(s\)/);
  await fs.access(path.join(batchOut, 'Walk.danim'));

  console.log('verify_bake_danim passed (single-clip, auto-mesh, re-bake merge, --no-merge, multi-clip, batch dir, unmatched-mesh guard).');
} finally {
  await vite.close();
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
