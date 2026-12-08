import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createServer } from 'vite';

// Use the real non-root HTTP route in an isolated project, never the user's assets.
const tmp = path.resolve('.tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmp, 'verify-rename-'));
const root = path.join(dir, 'assets');
const put = (p, data) => {
  fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
  fs.writeFileSync(path.join(root, p), data);
};
const get = (p) => fs.readFileSync(path.join(root, p));
const has = (p) => fs.existsSync(path.join(root, p));
const json = (p) => JSON.parse(get(p));
const model = 'models/A.glb',
  next = 'models/Longer.glb',
  meta = 'models/A.dmesh.json';
const prefab = 'prefabs/P.dprefab.json',
  script = 'scripts/F.ts',
  scene = 'scenes/S.dscene.json';
const bp = 'motion/B.dabp.json',
  anim = 'animations/A.danim';
let server;
try {
  const bundle = path.join(dir, 'plugin.mjs');
  await build({
    entryPoints: ['tools/vite/dojoAssetsPlugin.ts'],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  });
  const { dojoAssetsPlugin } = await import(pathToFileURL(bundle));
  put(model, 'mesh');
  put(meta, '{"bones":[]}');
  const code = `import {defineScript,prop} from 'dojo/script';\n// ${model}\nexport default defineScript({props:{'mesh/pick':prop.asset('model',{default:'${model}'})}});\n`;
  put(script, code);
  const ent = {
    id: 'root',
    name: 'Root',
    components: [
      { type: 'script', script, props: { script, 'mesh/pick': model } },
      { type: 'modelMesh', props: { asset: model, label: model } },
    ],
  };
  put(prefab, JSON.stringify({ entities: [ent] }));
  put(
    scene,
    JSON.stringify({
      entities: [
        { id: 'p', prefab, overrides: { self: { components: { [script]: { 'mesh/pick': model } } } } },
      ],
    }),
  );
  const bpText = `{ "number":90071992547409931234, "previewModelPath":"${model}", "nodes":[] }\r\n`;
  put(bp, bpText);
  const metadata = Buffer.from(JSON.stringify({ editor: { previewModelPath: model } }));
  const header = Buffer.alloc(16),
    padded = Buffer.alloc(Math.ceil(metadata.length / 4) * 4, 32),
    tail = Buffer.from([255, 1, 7, 91, 12, 0, 0, 0]);
  metadata.copy(padded);
  header.write('DANM');
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(9, 6);
  header.writeUInt32LE(padded.length, 8);
  header.writeUInt32LE(5, 12);
  put(anim, Buffer.concat([header, padded, tail]));
  server = await createServer({
    root: dir,
    base: '/test/',
    configFile: false,
    logLevel: 'silent',
    plugins: [dojoAssetsPlugin()],
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  await server.listen();
  const url = `http://127.0.0.1:${server.httpServer.address().port}/test/__dojo_assets/`;
  const rename = async (from, to, guard = {}) => {
    const res = await fetch(url + 'rename', {
      method: 'POST',
      body: JSON.stringify({ from, to, ...guard }),
    });
    const data = await res.json();
    if (!res.ok) throw Error(`${res.status}: ${data.error}`);
    return data;
  };
  put(next, 'existing');
  await assert.rejects(rename(model, next), /Destination/);
  assert.equal(get(next).toString(), 'existing');
  fs.unlinkSync(path.join(root, next));
  put('models/Longer.dmesh.json', 'existing');
  await assert.rejects(rename(model, next), /metadata exists/);
  fs.unlinkSync(path.join(root, 'models/Longer.dmesh.json'));
  await assert.rejects(rename(model, next, { openPaths: [prefab] }), /close.*prefabs/i);
  await assert.rejects(rename(model, next, { scriptWorkspaceOpen: true }), /close.*scripts/i);
  await assert.rejects(rename(model, '../escape.glb'), /400/);
  put('bad.dscene.json', '{');
  await assert.rejects(rename(model, next), /incomplete.*bad.dscene/);
  fs.unlinkSync(path.join(root, 'bad.dscene.json'));
  put('dangling.dabp.json', JSON.stringify({ previewModelPath: next, nodes: [] }));
  await assert.rejects(rename(model, next), /new path already has references/);
  fs.unlinkSync(path.join(root, 'dangling.dabp.json'));
  put('ambiguous.ts', code.replace(`default:'${model}'`, `default:'${model}', ...otherOptions`));
  await assert.rejects(rename(model, next), /incomplete.*ambiguous.ts/);
  fs.unlinkSync(path.join(root, 'ambiguous.ts'));
  // Fail late, after both destination links exist and some originals have been removed.
  const originals = [model, meta, script, prefab, scene, bp, anim].map((p) => [p, get(p)]);
  const realRename = fs.renameSync;
  let injected = false;
  fs.renameSync = (a, b) => {
    if (!injected && b === path.join(root, bp)) {
      injected = true;
      throw Error('injected failure');
    }
    return realRename(a, b);
  };
  try {
    await assert.rejects(rename(model, next), /injected failure/);
  } finally {
    fs.renameSync = realRename;
  }
  assert.ok(injected);
  for (const [p, bytes] of originals) assert.deepEqual(get(p), bytes);
  assert.ok(!has(next) && !has('models/Longer.dmesh.json'));
  // Simulate an external editor saving another source during staging. Do not overwrite its edit.
  const realChmod = fs.chmodSync;
  let drift = false;
  fs.chmodSync = (file, mode) => {
    realChmod(file, mode);
    if (!drift && String(file).includes('asset-rename-')) {
      drift = true;
      put(bp, bpText + ' ');
    }
  };
  try {
    await assert.rejects(rename(model, next), /changed during rename/);
  } finally {
    fs.chmodSync = realChmod;
  }
  assert.ok(drift && has(model) && !has(next));
  assert.equal(get(bp).toString(), bpText + ' ');
  const result = await rename(model, next);
  assert.equal(result.files, 5);
  assert.equal(result.positions, 6);
  assert.ok(!has(model) && !has(meta));
  assert.equal(get(next).toString(), 'mesh');
  assert.equal(get('models/Longer.dmesh.json').toString(), '{"bones":[]}');
  assert.equal(get(script).toString(), code.replace(`default:'${model}'`, `default:"${next}"`));
  assert.equal(get(bp).toString(), bpText.replace(model, next) + ' ');
  assert.equal(json(prefab).entities[0].components[1].props.label, model);
  assert.equal(json(scene).entities[0].overrides.self.components[script]['mesh/pick'], next);
  const out = get(anim),
    n = out.readUInt32LE(8);
  assert.equal(n % 4, 0);
  assert.equal(out.readUInt16LE(6), 9);
  assert.equal(out.readUInt32LE(12), 5);
  assert.equal(JSON.parse(out.subarray(16, 16 + n)).editor.previewModelPath, next);
  assert.deepEqual(out.subarray(16 + n), tail);
  const script2 = 'scripts/New.ts';
  await rename(script, script2);
  const comp = json(prefab).entities[0].components[0];
  assert.equal(comp.script, script2);
  assert.equal(comp.props.script, script2);
  assert.deepEqual(Object.keys(json(scene).entities[0].overrides.self.components), [script2]);
  await rename(prefab, 'prefabs/P2.dprefab.json');
  assert.equal(json(scene).entities[0].prefab, 'prefabs/P2.dprefab.json');
  const db = 'motion/A.dmm.json',
    db2 = 'motion/Renamed.dmm.json',
    chooser = 'motion/C.dchooser.json';
  put(db, JSON.stringify({ assets: [{ animPath: anim }] }));
  put(
    chooser,
    JSON.stringify({
      fallbackDatabasePath: db,
      tables: [
        {
          rows: [
            { output: { type: 'database', databasePath: db } },
            { output: { type: 'nested', tableId: db } },
          ],
        },
      ],
    }),
  );
  await rename(db, db2);
  assert.equal(json(chooser).fallbackDatabasePath, db2);
  assert.equal(json(chooser).tables[0].rows[0].output.databasePath, db2);
  assert.equal(json(chooser).tables[0].rows[1].output.tableId, db);
  const renamedAnim = 'animations/Run.danim';
  await rename(anim, renamedAnim);
  assert.equal(json(db2).assets[0].animPath, renamedAnim);
  put('tex.png', 'pixels');
  put(
    'effect.dvfx.json',
    '{"layers":[{"kind":"mesh","material":{"mainTex":"tex.png","label":"tex.png"}},{"kind":"procedural","material":{"mainTex":"tex.png"}}]}',
  );
  await rename('tex.png', 'alt.png');
  assert.deepEqual(json('effect.dvfx.json').layers[0].material, {
    mainTex: 'alt.png',
    label: 'tex.png',
  });
  assert.equal(json('effect.dvfx.json').layers[1].material.mainTex, 'tex.png');
  // A reference inside the renamed file itself belongs in the new file.
  put('self.dnorm.json', '{"databases":["self.dnorm.json","self.dnorm.json"]}');
  await rename('self.dnorm.json', 'again.dnorm.json');
  assert.deepEqual(json('again.dnorm.json').databases, ['again.dnorm.json', 'again.dnorm.json']);
  const query = async (p) => (await fetch(url + 'references?path=' + encodeURIComponent(p))).json();
  for (let i = 0; i < 100 && (await query(next)).state !== 'ready'; i++)
    await new Promise((r) => setTimeout(r, 30));
  assert.equal((await query(model)).positions, 0);
  assert.equal((await query(next)).positions, 6);
  console.log(
    'PASS: transactional HTTP rename, source/sidecar collisions, editor guards, version conflicts, rollback, JSON/TS/DANIM precision, override keys, self references and refreshed index.',
  );
} finally {
  await server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
