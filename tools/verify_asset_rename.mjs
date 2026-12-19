import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createServer } from 'vite';
import { verifyRenameClient } from './verify_rename_client.mjs';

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
const streams = [];
const streamErrors = [];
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
  const storeBundle = path.join(dir, 'draft-store.mjs');
  await build({ entryPoints: ['src/ui/browser/AssetEditorDraftStore.ts'], outfile: storeBundle, bundle: true, platform: 'node', format: 'esm' });
  const { AssetEditorDraftStore } = await import(pathToFileURL(storeBundle));
  const store = new AssetEditorDraftStore();
  const unsaved = { documents: [{ id: 'current', path: bp, text: '{"previewModelPath":"old","note":"draft"}' }], state: { dirty: true, selection: 'node-1' } };
  const unchanged = { documents: [{ id: 'current', path: 'other.dabp.json', text: '{}' }], state: { dirty: true } };
  store.register(bp, () => unsaved);
  store.register('other.dabp.json', () => unchanged);
  let captured = store.capture([bp, 'other.dabp.json']);
  const newBp = 'motion/New.dabp.json';
  let affectedEditors = store.finish({ files: 0, positions: 0, moves: [[bp, newBp]], documents: captured.map(doc => doc.path === bp ? { ...doc, path: newBp, text: doc.text.replace('old', 'new') } : doc) });
  assert.deepEqual([...affectedEditors], [bp]);
  assert.equal(store.has(newBp), true);
  const restored = store.take(newBp);
  assert.equal(restored.state, unsaved.state);
  assert.equal(restored.state.dirty, true);
  assert.equal(restored.documents[0].path, newBp);
  assert.match(restored.documents[0].text, /new/);
  assert.match(restored.documents[0].text, /draft/);
  assert.equal(store.take('other.dabp.json'), undefined); // unrelated dirty tab stays mounted
  assert.equal(unsaved.documents[0].path, bp); // capture was never mutated
  store.capture([bp]);
  assert.deepEqual([...store.finish(null)], []);
  assert.equal(store.has(bp), false);
  assert.throws(() => store.capture(['still-loading']), /still loading/);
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
  const move = async (items, targetDir, guard = {}) => {
    const res = await fetch(url + 'move', {
      method: 'POST',
      body: JSON.stringify({ items, targetDir, ...guard }),
    });
    const data = await res.json();
    if (!res.ok) throw Error(`${res.status}: ${data.error}`);
    return data;
  };
  const connectEvents = async (clientId, onEvent = async () => {}) => {
    const controller = new AbortController();
    const res = await fetch(url + 'events' + (clientId ? `?clientId=${clientId}&drafts=1` : ''), { signal: controller.signal });
    let connected;
    const ready = new Promise(resolve => { connected = resolve; });
    const events = [];
    const task = (async () => {
      let buffer = '';
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const event = frame.match(/^event: (.*)$/m)?.[1];
          const data = frame.match(/^data: (.*)$/m)?.[1];
          if (!event || !data) continue;
          const payload = JSON.parse(data);
          events.push({ event, payload });
          if (event === 'connected') connected();
          await onEvent(event, payload);
        }
      }
    })().catch(error => { if (!controller.signal.aborted) streamErrors.push(error); });
    streams.push({ controller, task });
    await ready;
    return events;
  };
  // Multiple read-only SSE observers are not multiple editing sessions and must never veto renames.
  await connectEvents();
  await connectEvents();
  put(next, 'existing');
  await assert.rejects(rename(model, next), /Destination/);
  assert.equal(get(next).toString(), 'existing');
  fs.unlinkSync(path.join(root, next));
  put('models/Longer.dmesh.json', 'existing');
  await assert.rejects(rename(model, next), /metadata exists/);
  fs.unlinkSync(path.join(root, 'models/Longer.dmesh.json'));
  const planned = await rename(model, next, { preview: true, openPaths: [prefab], scriptWorkspaceOpen: true });
  assert.deepEqual(new Set(planned.affected), new Set([model, meta, script, prefab, scene, bp, anim]));
  assert.equal(planned.files, 5);
  assert.equal(planned.positions, 6);
  assert.ok(has(model) && has(meta) && !has(next));
  assert.equal(get(bp).toString(), bpText);
  // A preview is not a write permit: a newly added open referencer is guarded at commit.
  put('late.dabp.json', JSON.stringify({ previewModelPath: model, nodes: [] }));
  await assert.rejects(rename(model, next, { openPaths: ['late.dabp.json'] }), /close.*late/i);
  assert.ok(has(model) && !has(next));
  fs.unlinkSync(path.join(root, 'late.dabp.json'));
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
  // Draft parsing fails before any filesystem mutation.
  await assert.rejects(rename(model, next, { documents: [{ id: 'bad', path: prefab, text: '{', role: 'current' }] }), /editor draft/);
  assert.ok(has(model) && !has(next));
  const draftOnly = 'motion/UnsavedOnly.dabp.json';
  put(draftOnly, '{"previewModelPath":"","nodes":[]}');
  put('scripts/Unrelated.ts', "import {defineScript} from 'dojo/script'; export default defineScript({props:{}});");
  const draftEnt = structuredClone(ent); draftEnt.name = 'unsaved entity name';
  const historyEnt = structuredClone(ent);
  historyEnt.components[0].props = { script, 'fresh/pick': model };
  const localDocuments = [
    { id: 'current', path: prefab, text: JSON.stringify({ entities: [draftEnt] }), role: 'current' },
    { id: 'baseline', path: prefab, text: get(prefab).toString(), role: 'baseline' },
    { id: 'script', path: script, text: code.replace('props:{', "props:{'fresh/pick':prop.asset('model',{default:''}),") + '// unsaved window-a edit\n', role: 'current' },
    { id: 'script-baseline', path: script, text: code, role: 'baseline' },
    { id: 'history', path: prefab, text: JSON.stringify({ entities: [historyEnt] }), role: 'history' },
    { id: 'metadata', path: meta, text: '{"bones":[],"note":"unsaved socket"}', role: 'current' },
    { id: 'draft-only', path: draftOnly, text: JSON.stringify({ previewModelPath: model, nodes: [], note: 'not on disk' }), role: 'current' },
    { id: 'unrelated', path: 'scripts/Unrelated.ts', text: 'const unfinished =', role: 'current' },
  ];
  let remoteError = true;
  const remoteEnt = structuredClone(ent);
  remoteEnt.components[0].props = { script, 'remote/pick': model };
  const remoteDocuments = [
    { id: 'current', path: draftOnly, text: JSON.stringify({ previewModelPath: model, nodes: [], note: 'other window draft' }), role: 'current' },
    { id: 'script', path: script, text: code.replace("'mesh/pick'", "'remote/pick'"), role: 'current' },
    { id: 'script-baseline', path: script, text: code, role: 'baseline' },
    { id: 'world', path: prefab, text: JSON.stringify({ entities: [remoteEnt] }), role: 'current' },
    { id: 'world-baseline', path: prefab, text: get(prefab).toString(), role: 'baseline' },
  ];
  const remoteFinishes = [];
  const waitForRemoteFinish = () => new Promise(resolve => remoteFinishes.push(resolve));
  const remoteEvents = await connectEvents('window-b', async (event, payload) => {
    if (event === 'rename-finished') { remoteFinishes.shift()?.(payload); return; }
    if (event !== 'rename-prepare') return;
    const saving = await fetch(url + 'file?path=' + encodeURIComponent(prefab), { method: 'PUT', body: 'must not overwrite' });
    assert.equal(saving.status, 409); // a concurrent save cannot race the transaction
    const reply = await fetch(url + 'rename/participate', { method: 'POST', body: JSON.stringify({
      clientId: 'window-b', id: payload.id, documents: remoteDocuments, error: remoteError ? 'window-b is busy' : undefined,
    }) });
    assert.equal(reply.status, 200);
  });
  await connectEvents('window-a');
  const abortedRemote = waitForRemoteFinish();
  await assert.rejects(rename(model, next, { clientId: 'window-a', documents: localDocuments }), /window-b is busy/);
  await abortedRemote;
  assert.ok(has(model) && !has(next));
  assert.equal(remoteEvents.find(item => item.event === 'rename-finished').payload.result, null);
  remoteError = false;
  const committedRemote = waitForRemoteFinish();
  const result = await rename(model, next, { clientId: 'window-a', documents: localDocuments });
  await committedRemote;
  assert.equal(result.documents.length, localDocuments.length);
  const patched = id => result.documents.find(document => document.id === id);
  assert.equal(JSON.parse(patched('current').text).entities[0].name, 'unsaved entity name');
  for (const id of ['current', 'baseline', 'history']) assert.equal(JSON.parse(patched(id).text).entities[0].components[1].props.asset, next);
  assert.equal(JSON.parse(patched('history').text).entities[0].components[0].props['fresh/pick'], next);
  assert.equal(patched('metadata').path, 'models/Longer.dmesh.json');
  assert.match(patched('metadata').text, /unsaved socket/);
  assert.equal(JSON.parse(patched('draft-only').text).previewModelPath, next);
  assert.equal(patched('unrelated').text, 'const unfinished =');
  assert.equal(json(prefab).entities[0].name, 'Root'); // no draft changes were saved
  assert.equal(json(draftOnly).previewModelPath, ''); // draft-only references were migrated in memory only
  assert.equal(json(draftOnly).note, undefined);
  const remoteResult = remoteEvents.filter(item => item.event === 'rename-finished' && item.payload.result).at(-1)?.payload.result;
  assert.ok(remoteResult);
  assert.equal(remoteResult.documents.length, remoteDocuments.length);
  assert.equal(JSON.parse(remoteResult.documents.find(doc => doc.id === 'world').text).entities[0].components[0].props['remote/pick'], next);
  assert.equal(remoteResult.documents[0].id, 'current'); // IDs are scoped per editor window
  assert.equal(JSON.parse(remoteResult.documents[0].text).previewModelPath, next);
  assert.equal(JSON.parse(remoteResult.documents[0].text).note, 'other window draft');
  // Leave only read-only observers for the rest of the disk-format regression cases.
  for (const stream of streams.splice(2)) { stream.controller.abort(); await stream.task; }
  // Let HTTP close notifications deregister those participants before starting another transaction.
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(streamErrors, []);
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

  // --- TS import rewriting (same-dir rename, cross-dir move, pure helper module) ---
  fs.mkdirSync(path.join(root, 'scripts/gameplay/deep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'archive'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dest'), { recursive: true });
  put(
    'scripts/Health.ts',
    "import { defineScript } from 'dojo/script';\nexport function applyDamage() {}\nexport type HealthApi = number;\nexport default defineScript({ props: {} });\n",
  );
  // Pure TS helper without defineScript must not break the reference index.
  put('scripts/utils/MathHelper.ts', 'export function clamp(v: number) { return v; }\nexport type Num = number;\n');
  const skillSrc = [
    "import { defineScript, prop } from 'dojo/script';",
    "import { applyDamage } from '../Health';",
    "export { applyDamage as dealDamage } from '../Health';",
    "import { clamp } from '../utils/MathHelper';",
    'import type { Num } from "../utils/MathHelper.ts";',
    "type H = import('../Health').HealthApi;",
    "const commentNote = '../Health'; // '../Health'",
    "async function lazy() { return import('../utils/MathHelper'); }",
    "export default defineScript({ props: { icon: prop.asset('texture', { default: 'alt.png' }) } });",
    '',
  ].join('\n');
  put('scripts/combat/Skill.ts', skillSrc);
  await rename('scripts/Health.ts', 'scripts/HealthCore.ts');
  const afterHealthRename = get('scripts/combat/Skill.ts').toString();
  assert.match(afterHealthRename, /from '\.\.\/HealthCore';/);
  assert.match(afterHealthRename, /export \{ applyDamage as dealDamage \} from '\.\.\/HealthCore';/);
  assert.match(afterHealthRename, /import\('\.\.\/HealthCore'\)\.HealthApi/);
  assert.match(afterHealthRename, /const commentNote = '\.\.\/Health'; \/\/ '\.\.\/Health'/);

  // Move Skill.ts across directories: its own outgoing relative imports must update even though targets didn't move.
  await move(['scripts/combat/Skill.ts'], 'scripts/gameplay/deep');
  assert.ok(!has('scripts/combat/Skill.ts') && has('scripts/gameplay/deep/Skill.ts'));
  const afterSkillMove = get('scripts/gameplay/deep/Skill.ts').toString();
  assert.match(afterSkillMove, /from '\.\.\/\.\.\/HealthCore';/);
  assert.match(afterSkillMove, /export \{ applyDamage as dealDamage \} from '\.\.\/\.\.\/HealthCore';/);
  assert.match(afterSkillMove, /from '\.\.\/\.\.\/utils\/MathHelper';/);
  assert.match(afterSkillMove, /from "\.\.\/\.\.\/utils\/MathHelper\.ts";/);
  assert.match(afterSkillMove, /import\('\.\.\/\.\.\/HealthCore'\)\.HealthApi/);
  assert.match(afterSkillMove, /import\('\.\.\/\.\.\/utils\/MathHelper'\)/);
  assert.match(afterSkillMove, /const commentNote = '\.\.\/Health'; \/\/ '\.\.\/Health'/);

  // --- Folder move (nested subfolder, empty subfolder, sibling TS import preservation, model sidecar, external callers) ---
  put('pack/Hero.glb', 'hero-mesh');
  put('pack/Hero.dmesh.json', '{"bones":["root"]}');
  put('pack/sub/B.ts', 'export const VALUE = 42;\n');
  put(
    'pack/sub/A.ts',
    [
      "import { defineScript, prop } from 'dojo/script';",
      "import { VALUE } from './B';",
      "import { clamp } from '../../scripts/utils/MathHelper';",
      "export default defineScript({ props: { mesh: prop.asset('model', { default: 'pack/Hero.glb' }) } });",
      'void VALUE; void clamp;',
      '',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(root, 'pack/empty_sub'), { recursive: true });
  put(
    'scenes/Outside.dscene.json',
    JSON.stringify({
      entities: [
        {
          id: 'hero',
          name: 'Hero',
          components: [
            { type: 'script', script: 'pack/sub/A.ts', props: { script: 'pack/sub/A.ts', mesh: 'pack/Hero.glb' } },
          ],
        },
      ],
    }),
  );
  put('scripts/ExternalCaller.ts', "import '../pack/sub/A';\nexport const ok = true;\n");

  // Guard: cannot move folder into itself or subfolder.
  await assert.rejects(move(['pack'], 'pack/empty_sub'), /into itself or its subfolder/);

  // Rollback test for folder move: inject failure when removing source folder.
  const realRmdir = fs.rmdirSync;
  let folderFail = false;
  fs.rmdirSync = (p) => {
    if (!folderFail && p === path.join(root, 'pack/sub')) {
      folderFail = true;
      throw Error('injected rmdir failure');
    }
    return realRmdir(p);
  };
  try {
    await assert.rejects(move(['pack'], 'archive'), /injected rmdir failure/);
  } finally {
    fs.rmdirSync = realRmdir;
  }
  assert.ok(folderFail);
  assert.ok(has('pack/Hero.glb') && has('pack/sub/A.ts') && has('pack/empty_sub'));
  assert.ok(!has('archive/pack'));
  assert.equal(json('scenes/Outside.dscene.json').entities[0].components[0].script, 'pack/sub/A.ts');

  // Execute folder move with redundant child selected (deduplication check).
  const folderMoveResult = await move(['pack', 'pack/sub/A.ts'], 'archive');
  assert.ok(!has('pack') && has('archive/pack/Hero.glb') && has('archive/pack/Hero.dmesh.json'));
  assert.ok(has('archive/pack/empty_sub') && fs.statSync(path.join(root, 'archive/pack/empty_sub')).isDirectory());
  assert.ok(folderMoveResult.folderMoves.some(([fromDir, toDir]) => fromDir === 'pack' && toDir === 'archive/pack'));
  const movedA = get('archive/pack/sub/A.ts').toString();
  assert.match(movedA, /from '\.\/B';/); // sibling import inside moved folder stays untouched
  assert.match(movedA, /from '\.\.\/\.\.\/\.\.\/scripts\/utils\/MathHelper';/);
  assert.match(movedA, /default: "archive\/pack\/Hero\.glb"/);
  assert.equal(json('scenes/Outside.dscene.json').entities[0].components[0].script, 'archive/pack/sub/A.ts');
  assert.equal(json('scenes/Outside.dscene.json').entities[0].components[0].props.mesh, 'archive/pack/Hero.glb');
  assert.match(get('scripts/ExternalCaller.ts').toString(), /import '\.\.\/archive\/pack\/sub\/A';/);

  // --- Batch collision & batch multi-item move ---
  put('batchA/dup.png', 'a');
  put('batchB/dup.png', 'b');
  await assert.rejects(move(['batchA/dup.png', 'batchB/dup.png'], 'dest'), /same destination/);
  put('batchA/one.png', '1');
  put('batchB/two.png', '2');
  put('batchRef.dvfx.json', '{"layers":[{"kind":"mesh","material":{"mainTex":"batchA/one.png","maskTex":"batchB/two.png"}}]}');
  await move(['batchA/one.png', 'batchB/two.png'], 'dest');
  assert.ok(has('dest/one.png') && has('dest/two.png') && !has('batchA/one.png') && !has('batchB/two.png'));
  assert.deepEqual(json('batchRef.dvfx.json').layers[0].material, {
    mainTex: 'dest/one.png',
    maskTex: 'dest/two.png',
  });

  // Moving into root directory ('') also works.
  await move(['dest/one.png'], '');
  assert.ok(has('one.png') && !has('dest/one.png'));
  assert.equal(json('batchRef.dvfx.json').layers[0].material.mainTex, 'one.png');

  const query = async (p) => (await fetch(url + 'references?path=' + encodeURIComponent(p))).json();
  for (let i = 0; i < 100 && (await query(next)).state !== 'ready'; i++)
    await new Promise((r) => setTimeout(r, 30));
  assert.equal((await query(model)).positions, 0);
  assert.equal((await query(next)).positions, 6);
  assert.equal((await query('scripts/HealthCore.ts')).files, 1);
  await verifyRenameClient({ url, dir, put, json });
  console.log(
    'PASS: unsaved draft/path/baseline/history migration without saving, unrelated dirty/incomplete scripts, multi-window draft coordination and abort, concurrent-save guard, read-only SSE observers, transactional HTTP rename/batch-move/folder-move, TS import rewriting, collisions, version conflicts, rollback, JSON/TS/DANIM precision and index convergence.',
  );
} finally {
  for (const stream of streams) stream.controller.abort();
  await Promise.all(streams.map(stream => stream.task));
  await server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
