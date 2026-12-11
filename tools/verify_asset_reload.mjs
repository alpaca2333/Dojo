import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { createServer } from 'vite';

await fs.mkdir('.tmp', { recursive: true });
const dir = await fs.mkdtemp(path.resolve('.tmp/verify-reload-'));
const root = path.join(dir, 'assets');
const asset = 'data/example.dasset.json';
const other = 'data/other.dasset.json';
const put = (rel, text) => fs.writeFile(path.join(root, rel), text);
const controller = new AbortController();
let server, stream;
try {
  await fs.mkdir(path.join(root, 'data'), { recursive: true });
  await put(asset, '{"value":"before"}');
  await put(other, '{}');
  const bundle = path.join(dir, 'plugin.mjs');
  await build({ entryPoints: ['tools/vite/dojoAssetsPlugin.ts'], outfile: bundle,
    bundle: true, platform: 'node', format: 'esm', packages: 'external' });
  const { dojoAssetsPlugin } = await import(pathToFileURL(bundle));
  server = await createServer({ root: dir, base: '/test/', configFile: false,
    logLevel: 'silent', plugins: [dojoAssetsPlugin()],
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  await server.listen();
  const base = `http://127.0.0.1:${server.httpServer.address().port}/test/__dojo_assets/`;
  const get = (rel, init) => fetch(`${base}file?path=${encodeURIComponent(rel)}`, init);
  const notify = (...paths) => fetch(base + 'reload', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths }) });
  const save = (text) => fetch(`${base}file?path=${encodeURIComponent(asset)}&clientId=editor-a`, { method: 'PUT', body: text });

  const response = await fetch(base + 'events', { signal: controller.signal });
  const changes = [];
  const decoder = new TextDecoder();
  stream = (async () => {
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith('event: assets-changed\n')) changes.push(JSON.parse(frame.split('\ndata: ')[1]));
      }
    }
  })().catch(err => { if (!controller.signal.aborted) throw err; });
  const wait = async (predicate) => {
    for (let i = 0; i < 150; i++) {
      const change = changes.find(predicate);
      if (change) return change;
      await delay(20);
    }
    assert.fail(`Missing SSE change. Received: ${JSON.stringify(changes)}`);
  };

  const before = await get(asset);
  const etag = before.headers.get('etag');
  await before.text();
  const conditional = { headers: { 'If-None-Match': etag } };
  assert.equal((await get(asset, conditional)).status, 304);
  await put(asset, '{"value":"agent!"}');
  const external = await wait(event => event.reason === 'fs' && event.paths.includes(asset));
  assert.deepEqual(external.writes, []);
  const after = await get(asset, conditional);
  assert.equal(after.status, 200);
  assert.deepEqual(await after.json(), { value: 'agent!' });

  assert.equal((await save('{"value":"editor"}')).status, 200);
  const saved = await wait(event => event.revision > external.revision && event.paths.includes(asset));
  assert.deepEqual(saved.writes, [[asset, 'editor-a']]);
  assert.equal((await save('{"value":"editor2"}')).status, 200);
  await put(asset, '{"value":"agent2"}');
  // On a slow mount the PUT notification may arrive before the next write has finished.
  const overwritten = await wait(event => event.revision > saved.revision && event.paths.includes(asset) && !event.writes.length);
  assert.equal(overwritten.reason, 'fs', 'A newer external version must not be hidden by its preceding browser save');

  assert.equal((await notify(other, other)).status, 202);
  const requested = await wait(event => event.reason === 'reload');
  assert.deepEqual(requested.paths, [other]);
  assert.deepEqual(await (await get(other)).json(), {}, 'Notifying must not rewrite the asset');
  assert.equal((await notify(asset, '../outside.json')).status, 400);
  assert.equal((await notify('data')).status, 404);
  assert.equal((await notify('data/missing.dasset.json')).status, 404);
  assert.equal(changes.filter(event => event.reason === 'reload').length, 1);
  console.log('PASS: scoped reload SSE, external writes, save origin, HTTP revalidation and invalid paths under a non-root base');
} finally {
  controller.abort();
  await stream;
  await server?.close();
  await fs.rm(dir, { recursive: true, force: true });
}
