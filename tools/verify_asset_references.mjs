import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const tmp = path.resolve('.tmp');
await fs.mkdir(tmp, { recursive: true });
const dir = await fs.mkdtemp(path.join(process.env.DOJO_CACHE_ROOT || tmp, 'reference-test-'));
// Keep only the generated ESM bundle under the project so external packages resolve.
const bundle = path.join(tmp, `${path.basename(dir)}.mjs`);
const root = path.join(dir, 'assets'),
  cache = path.join(dir, 'index.json');
const write = async (p, d) => {
  const f = path.join(root, p);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, typeof d === 'string' || Buffer.isBuffer(d) ? d : JSON.stringify(d));
};
const model = 'models/A.glb',
  prefab = 'prefabs/A.dprefab.json',
  bp = 'motion/Test.dabp.json',
  clip = 'anim/A.danim',
  scene = 'scenes/Main.dscene.json',
  script = 'scripts/Main.ts';
const ent = (id, components, extra = {}) => ({ id, name: id, parentId: null, components, ...extra });
let idx;
try {
  await build({
    entryPoints: ['tools/vite/assetReferenceIndex.ts'],
    bundle: true,
    platform: 'node',
    packages: 'external',
    format: 'esm',
    outfile: bundle,
  });
  const { AssetReferenceIndex } = await import(pathToFileURL(bundle));
  const fresh = () => new AssetReferenceIndex(root, cache);
  const query = (p, opts = {}) => idx.query(new URLSearchParams({ path: p, ...opts }));
  const ts = (asset) =>
    `import {defineScript,prop} from 'dojo/script'; export default defineScript({props:{model:prop.${asset ? 'asset' : 'string'}('model')}});`;
  const pf = (m) => ({
    entities: [
      ent('root', [
        { type: 'modelMesh', props: { asset: m, label: 'models/A.glb' } },
        { type: 'script', id: 's', script, props: { model: m } },
        { type: 'script', script },
      ]),
    ],
  });
  await write(model, '');
  await write(script, ts(true));
  await write(prefab, pf(model));
  await write(scene, {
    entities: [
      ent('instance', [], {
        prefab,
        overrides: { self: { components: { 'script:s': { model: 'models/B.glb' } } } },
      }),
    ],
  });
  await write(bp, {
    previewModelPath: model,
    previewAnimPath: clip,
    nodes: [{ type: 'motion_matching', id: 'mm', params: { sourcePath: 'motion/A.dchooser.json' } }],
  });
  const json = Buffer.from(
    JSON.stringify({
      editor: { previewModelPath: model },
      notifies: [{ type: 'vfx_spawn', payload: { vfxPath: 'vfx/test.dvfx.json' } }],
    }),
  );
  const metadata = Buffer.alloc(16 + Math.ceil(json.length / 4) * 4, 32);
  metadata.write('DANM');
  metadata.writeUInt16LE(1, 4);
  metadata.writeUInt32LE(metadata.length - 16, 8);
  metadata.writeUInt32LE(1024 * 1024, 12);
  json.copy(metadata, 16);
  await write(clip, metadata);
  await fs.truncate(path.join(root, clip), metadata.length + 1024 * 1024);
  await write('motion/A.dchooser.json', {
    tables: [
      {
        rows: [
          { id: 'r', output: { type: 'database', databasePath: 'motion/A.dmm.json' } },
          { output: { type: 'nested', tableId: model } },
        ],
      },
    ],
  });
  await write('motion/A.dmm.json', {
    assets: [{ animPath: clip }],
    schemaPath: 'motion/A.dschema.json',
    normalizationSetPath: 'motion/A.dnorm.json',
  });
  await write('motion/A.dnorm.json', { databases: ['motion/A.dmm.json'] });
  await write('vfx/test.dvfx.json', {
    layers: [
      {
        kind: 'mesh',
        mesh: 'builtin://mesh/ring',
        material: { mainTex: 'tex/a.png', maskTex: 'https://example.invalid/a' },
      },
    ],
  });
  idx = fresh();
  await idx.idle();
  assert.equal(query(model).state, 'ready');
  assert.equal(query(model).files, 3);
  assert.equal(query(model).positions, 4);
  assert.equal(query(model, { peerPath: prefab }).locations.length, 2);
  assert.equal(query('models/B.glb').locations.length, 0);
  assert.equal(query('models/B.glb').files, 1);
  assert.equal(query(script, { usage: 'scriptMount' }).positions, 2);
  assert.equal(query('motion/A.dmm.json').files, 2);
  assert.equal(query(clip).files, 2);
  assert.deepEqual(query('vfx/test.dvfx.json', { direction: 'out' }).peers, [
    { path: 'tex/a.png', count: 1, missing: true },
  ]);
  const cursor = query(model, { limit: 1 }).nextCursor;
  assert.ok(cursor);
  assert.equal(query(model, { cursor, limit: 1 }).peers.length, 1);
  assert.throws(() => query('../escape'));
  assert.throws(() => query(model, { cursor, direction: 'out', limit: 1 }));
  const before = idx.metrics.parsed;
  await write(bp, { nodes: [] });
  idx.change(bp);
  await idx.idle();
  assert.equal(idx.metrics.parsed - before, 1);
  assert.throws(() => query(model, { cursor, limit: 1 }));
  await write(script, ts(false));
  idx.change(script);
  await idx.idle();
  assert.equal(query('models/B.glb').files, 0);
  assert.equal(query(model).positions, 2);
  await write(clip, 'bad');
  idx.change(clip);
  await idx.idle();
  assert.equal(query(model).state, 'partial');
  await fs.rm(path.join(root, clip));
  idx.change(clip);
  await idx.idle();
  assert.equal(query(model).state, 'ready');
  assert.equal(query(clip).files, 1);
  await fs.rename(path.join(root, prefab), path.join(root, 'prefabs/New.dprefab.json'));
  idx.change(prefab);
  idx.change('prefabs/New.dprefab.json');
  await idx.idle();
  assert.equal(query(prefab).files, 1);
  assert.equal(query(prefab, { direction: 'out' }).files, 0);
  await write(scene, { entities: [] });
  idx.change(scene);
  await idx.idle();
  assert.equal(query(prefab).files, 0);
  await write('scripts/Util.ts', 'export const K = 1;\n');
  await write('scripts/Caller.ts', "import { K } from './Util';\nexport const V = K;\n");
  idx.change('scripts/Util.ts');
  idx.change('scripts/Caller.ts');
  await idx.idle();
  assert.deepEqual(query('scripts/Util.ts').peers, [
    { path: 'scripts/Caller.ts', count: 1, missing: false },
  ]);
  assert.deepEqual(query('scripts/Caller.ts', { direction: 'out' }).peers, [
    { path: 'scripts/Util.ts', count: 1, missing: false },
  ]);
  const size = process.argv.includes('--scale') ? 10000 : 120;
  await fs.mkdir(path.join(root, 'many'));
  for (let i = 0; i < size; i += 100)
    await Promise.all(
      Array.from({ length: Math.min(100, size - i) }, async (_, j) => {
        const p = `many/${i + j}.dprefab.json`;
        await write(p, { entities: [ent('item', [{ type: 'modelMesh', props: { asset: model } }])] });
        idx.change(p);
      }),
    );
  await idx.idle();
  const expected = query(model).files;
  assert.equal(expected, size + 1);
  idx.close();
  await fs.writeFile(cache, '{truncated'); // Ignore corrupt derived data; reconstruct solely from assets.
  const t0 = performance.now();
  idx = fresh();
  await idx.idle();
  const cold = performance.now() - t0;
  assert.equal(query(model).files, expected);
  idx.close();
  const t1 = performance.now();
  idx = fresh();
  await idx.idle();
  const warm = performance.now() - t1;
  assert.equal(idx.metrics.parsed, 0);
  const times = [];
  for (let i = 0; i < 80; i++) {
    const t = performance.now();
    assert.equal(query(model, { limit: 5 }).peers.length, 5);
    times.push(performance.now() - t);
  }
  assert.equal(idx.metrics.metadataReads, 0);
  await write('many/1.dprefab.json', {
    entities: [ent('renamed', [{ type: 'modelMesh', props: { asset: model } }])],
  });
  idx.change('many/1.dprefab.json');
  await idx.idle();
  assert.equal(idx.metrics.parsed, 1, 'editing one independent prefab must parse only that prefab');
  // Issue another notification while the initial asynchronous metadata read is running.
  const slow = 'many/0.dprefab.json';
  await write(slow, { entities: Array.from({ length: 500 }, (_, i) => ent(`${i}`, [])) });
  idx.change(slow);
  const work = idx.idle();
  await write(slow, { entities: [] });
  idx.change(slow);
  await work;
  await idx.idle();
  assert.equal(query(model).files, expected - 1);
  console.log(
    `PASS: extraction, dependency invalidation, paging, broken references, move/delete, cache recovery and concurrent writes. ${size} fixtures: cold ${cold.toFixed(0)}ms, cached ${warm.toFixed(0)}ms, hot query p95 ${times.sort((a, b) => a - b)[75].toFixed(2)}ms, heap ${(process.memoryUsage().heapUsed / 1048576).toFixed(0)}MiB.`,
  );
} finally {
  idx?.close();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(bundle, { force: true });
}
