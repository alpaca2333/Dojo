import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'vite';

await fs.mkdir('.tmp/animation-mesh', { recursive: true });
const fixture = await fs.mkdtemp(path.resolve('.tmp/animation-mesh/verify-'));
const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom' });
try {
  const { findBestSkeletalMesh: best } = await vite.ssrLoadModule('/src/engine/assets/SkeletalMeshBinding.ts');
  const { encodeDanim, decodeDanim } = await vite.ssrLoadModule('/src/engine/anim/DanimFormat.ts');
  const { DojoAssetManager } = await vite.ssrLoadModule('/src/engine/assets/DojoAssetManager.ts');
  const { parseGlbForImport } = await vite.ssrLoadModule('/src/engine/assets/GlbPureParser.ts');
  const mesh = (name, boneNames) => ({ path: `${name}.gltf`, name, dir: '', boneNames });
  const a = mesh('a', ['root', 'pelvis']);
  const b = mesh('b', ['root', 'pelvis', 'hand']);
  assert.equal(best(['root', 'pelvis', 'hand'], [a, b]), b);
  assert.equal(best(['root', 'pelvis', 'root'], [b, a]), a, 'Tie: fewer unused model bones');
  assert.equal(best(['root'], [mesh('z', ['root']), mesh('a', ['root'])]).path, 'a.gltf', 'Stable path tie-break');
  assert.equal(best(['ROOT'], [a]), null, 'Case-sensitive, exactly like runtime binding');
  assert.equal(best([], [a]), null);
  assert.equal(best(['other'], [a]), null);
  assert.equal(best(['root'], []), null);

  const binary = new Uint8Array([0, 1, 2, 3, 128, 255, 42, 17]);
  const doc = decodeDanim(encodeDanim({ name: 'Walk', boneNames: ['root', 'pelvis'], editor: { tracks: [] } }, binary)).doc;
  doc.notifies = [{ id: 'event', trackId: 'trk_events', time: 0, type: 'GameplayEvent', triggerMode: 'queued', minWeight: 0, payload: { keep: true } }];
  doc.editor.previewModelPath = 'old-model.glb';
  const importedDoc = { ...doc, customField: 'preserve', editor: { ...doc.editor, customEditorField: 7 } };
  const anim = new File([encodeDanim(importedDoc, binary)], 'Walk.danim');
  const gltf = (names, animated = false, skinned = true) => {
    const floats = new Float32Array([0, 1, 0, 0, 0, 1, 0, 0]);
    return JSON.stringify({ asset: { version: '2.0' },
      nodes: [...names.map((name) => ({ name })), ...(skinned ? [{ name: 'mesh', mesh: 0, skin: 0 }] : [])],
      meshes: [{ primitives: [] }],
      ...(skinned ? { skins: [{ joints: names.map((_, i) => i) }] } : {}),
      ...(animated ? {
        buffers: [{ byteLength: floats.byteLength, uri: `data:application/octet-stream;base64,${Buffer.from(floats.buffer).toString('base64')}` }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 8 }, { buffer: 0, byteOffset: 8, byteLength: 24 }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 2, type: 'SCALAR' }, { bufferView: 1, componentType: 5126, count: 2, type: 'VEC3' }],
        animations: [{ name: 'Walk', samplers: [{ input: 0, output: 1 }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }],
      } : {}),
    });
  };
  const skeletonOnly = JSON.parse(gltf(['root', 'pelvis']));
  skeletonOnly.nodes.pop();
  const skeletonOnlyParsed = parseGlbForImport(new TextEncoder().encode(JSON.stringify(skeletonOnly)).buffer);
  assert.equal(skeletonOnlyParsed.hasSkinnedMesh, false, 'A skin without a mesh is not a Skeletal Mesh asset');
  assert.equal(skeletonOnlyParsed.skeleton.boneCount, 2, 'Animation-only exports still expose skeleton metadata');
  const modelBytes = new TextEncoder().encode(gltf(['root', 'pelvis']));
  const staticBytes = new TextEncoder().encode(gltf(['root'], false, false));
  const entry = (path, bytes) => ({ path, dir: '', name: path, fileName: path, kind: 'model', size: bytes.length, mtimeMs: 1 });
  const manager = new DojoAssetManager();
  const writes = new Map();
  manager.listAssets = async () => ({ folders: [''], entries: [entry('model.gltf', modelBytes), entry('static.gltf', staticBytes)] });
  let reads = 0;
  manager.readFileArrayBuffer = async (p) => {
    reads++;
    if (p === 'model.gltf') return modelBytes.slice().buffer;
    if (p === 'static.gltf') return staticBytes.slice().buffer;
    if (p === 'animations/Walk.danim') return encodeDanim(doc, binary).buffer;
    throw Error(`Missing ${p}`);
  };
  manager.readFileText = async () => null;
  manager.writeFileBytes = async (p, bytes) => { writes.set(p, new Uint8Array(bytes)); };
  const meshes = await manager.listSkeletalMeshes();
  assert.deepEqual(meshes.map((m) => m.path), ['model.gltf'], 'Exclude static models');
  await manager.listSkeletalMeshes();
  assert.equal(reads, 2, 'Unchanged mesh inspections are cached');
  await assert.rejects(manager.importExternalFiles([anim]), /requires selecting/);
  await assert.rejects(manager.importExternalFiles([anim], '', async () => ''), /valid Skeletal Mesh/);
  await assert.rejects(manager.importExternalFiles([anim], '', async () => 'static.gltf'), /valid Skeletal Mesh/);
  assert.equal(writes.size, 0, 'No writes without an explicit valid selection');
  const cancelled = await manager.importExternalFiles([anim], '', async () => null);
  assert.deepEqual(cancelled.importedPaths, []);
  assert.equal(writes.size, 0);
  await manager.importExternalFiles([anim], '', async (request) => {
    assert.equal(request.sourceFileName, 'Walk.danim');
    assert.deepEqual(request.meshes.map((m) => m.path), ['model.gltf']);
    assert.equal(writes.size, 0);
    return 'model.gltf';
  });
  let saved = decodeDanim(writes.get('animations/Walk.danim'));
  assert.equal(saved.doc.editor.previewModelPath, 'model.gltf');
  assert.deepEqual(saved.binary, binary);
  assert.deepEqual(saved.doc.notifies, doc.notifies);
  const savedBytes = Buffer.from(writes.get('animations/Walk.danim'));
  const savedRaw = JSON.parse(savedBytes.subarray(16, 16 + savedBytes.readUInt32LE(8)).toString());
  assert.equal(savedRaw.customField, 'preserve');
  assert.equal(savedRaw.editor.customEditorField, 7);
  writes.clear();
  const animated = new File([gltf(['root', 'pelvis'], true)], 'Walk.gltf');
  await manager.importExternalFiles([animated], '', async (request) => {
    assert.ok(request.meshes.some((m) => m.path === 'models/Walk.gltf'), 'New same-file mesh is selectable');
    return 'models/Walk.gltf';
  });
  saved = decodeDanim(writes.get('animations/Walk.danim'));
  assert.equal(saved.doc.editor.previewModelPath, 'models/Walk.gltf', 'Explicit choice overrides old association on reimport');
  assert.deepEqual(saved.doc.notifies, doc.notifies, 'Reimport retains authored metadata');
  writes.clear();
  let prompts = 0;
  await manager.importExternalFiles([animated, anim], '', async () => ++prompts === 1 ? 'model.gltf' : null);
  assert.equal(prompts, 2);
  assert.equal(writes.size, 0, 'Cancelling later in a batch must not write earlier files');
  const empty = new DojoAssetManager();
  empty.listAssets = async () => ({ folders: [], entries: [] });
  empty.readFileText = async () => null;
  empty.readFileArrayBuffer = async () => { throw Error('Missing'); };
  empty.writeFileBytes = manager.writeFileBytes;
  await assert.rejects(empty.importExternalFiles([anim], '', async () => 'model.gltf'), /No Skeletal Mesh/);
  await empty.importExternalFiles([anim, new File([modelBytes], 'Hero.gltf')], '', async (request) => {
    assert.deepEqual(request.meshes.map((m) => m.path), ['models/Hero.gltf']);
    return 'models/Hero.gltf';
  });
  assert.equal(decodeDanim(writes.get('animations/Walk.danim')).doc.editor.previewModelPath, 'models/Hero.gltf');

  // Migration preserves unknown metadata and track bytes, is deterministic and idempotent.
  await fs.writeFile(path.join(fixture, 'Hero.gltf'), modelBytes);
  const legacy = { ...doc, customField: { retain: 'unknown' }, editor: { ...doc.editor, previewModelPath: '', customEditorField: 7 } };
  const legacyBytes = encodeDanim(legacy, binary);
  await fs.writeFile(path.join(fixture, 'legacy.danim'), legacyBytes);
  await fs.writeFile(path.join(fixture, 'explicit.danim'), encodeDanim(doc, binary));
  const migrate = (...args) => JSON.parse(execFileSync(process.execPath,
    ['tools/migrate_animation_preview_meshes.mjs', '--assets', fixture, ...args],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: path.resolve('.tmp/animation-mesh') } }));
  assert.equal(migrate().changed, 1);
  assert.deepEqual(new Uint8Array(await fs.readFile(path.join(fixture, 'legacy.danim'))), legacyBytes, 'Dry run does not write');
  assert.equal(migrate('--write').changed, 1);
  const migrated = await fs.readFile(path.join(fixture, 'legacy.danim'));
  const raw = JSON.parse(migrated.subarray(16, 16 + migrated.readUInt32LE(8)).toString());
  assert.equal(raw.editor.previewModelPath, 'Hero.gltf');
  assert.deepEqual(raw.customField, legacy.customField);
  assert.equal(raw.editor.customEditorField, 7);
  assert.deepEqual(decodeDanim(migrated).binary, binary);
  assert.equal(migrate('--write').changed, 0);
  assert.equal(decodeDanim(await fs.readFile(path.join(fixture, 'explicit.danim'))).doc.editor.previewModelPath, 'old-model.glb');
  console.log('PASS: Skeletal Mesh matching, static filtering/cache, mandatory import choice, cancellation, batch meshes, reimport, and lossless/idempotent migration.');
} finally {
  await vite.close();
  await fs.rm(fixture, { recursive: true, force: true });
}
