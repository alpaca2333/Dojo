// Verify a WASM rebuild is visible over Vite even if its file watcher misses the publication.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { createServer } from 'vite';
import { publishDevBundle } from './build_wasm.mjs';

await fs.mkdir('.tmp', { recursive: true });
const root = await fs.mkdtemp(path.resolve('.tmp/verify-wasm-dev-'));
const pkg = 'src/engine/wasm/pkg';
const glue = `${pkg}/dojo_web.js`;
const wasm = `${pkg}/dojo_web_bg.wasm`;
const namespace = './dojo_web_bg.js';
let server;
try {
  await fs.mkdir(path.join(root, pkg), { recursive: true });
  const publish = async (rel, bytes) => {
    const file = path.join(root, rel);
    await fs.writeFile(`${file}.tmp`, bytes);
    await fs.rename(`${file}.tmp`, file);
  };
  const commit = async () => publishDevBundle(new Map([
    ['dojo_web.js', await fs.readFile(path.join(root, glue))],
    ['dojo_web_bg.wasm', await fs.readFile(path.join(root, wasm))],
  ]), path.join(root, pkg));
  const publishPair = async (importName, beforeCommit) => {
    // A valid module with one void imported function, using single-byte section lengths.
    const field = Buffer.from(importName);
    const module = Buffer.from(namespace);
    const entry = [1, module.length, ...module, field.length, ...field, 0, 0];
    await publish(wasm, Buffer.from([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, entry.length, ...entry,
    ]));
    await publish(glue, `export async function dojo_wasm_start({ module_or_path }) {
      return WebAssembly.instantiate(await module_or_path.arrayBuffer(), {
        ${JSON.stringify(namespace)}: { ${importName}() {} },
      });
    }
    export default dojo_wasm_start;\n`);
    await beforeCommit?.();
    return commit();
  };
  const old = await publishPair('oldImport');
  const { outputFiles } = await build({
    entryPoints: ['tools/vite/dojoWasmHmrPlugin.ts'], bundle: true,
    write: false, platform: 'node', format: 'esm', packages: 'external',
  });
  const { dojoWasmHmrPlugin } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  server = await createServer({
    root, base: '/test/', configFile: false, logLevel: 'silent',
    plugins: [dojoWasmHmrPlugin()], optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: '127.0.0.1', port: 0, hmr: false, ws: false, watch: null },
  });
  await server.listen();
  const base = `http://127.0.0.1:${server.httpServer.address().port}/test/`;
  // Reproduce a long-lived Vite transform cache that receives no filesystem event.
  assert.match((await server.transformRequest(`/${glue}`)).code, /oldImport/);
  const current = async () => {
    const marker = await fetch(`${base}${pkg}/dojo_web.version`);
    assert.equal(marker.headers.get('cache-control'), 'no-store');
    return marker.text();
  };
  const instantiate = async (version) => {
    const dir = `${base}${pkg}/versions/${version ?? await current()}/`;
    const js = await fetch(`${dir}dojo_web.js`);
    const binary = await fetch(`${dir}dojo_web_bg.wasm`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.equal(binary.headers.get('content-type'), 'application/wasm');
    for (const response of [js, binary]) {
      assert.match(response.headers.get('cache-control'), /max-age=31536000, immutable/);
      const validation = await fetch(response.url, { headers: { 'If-None-Match': response.headers.get('etag') } });
      assert.equal(validation.status, 304);
    }
    const url = `data:text/javascript;base64,${Buffer.from(await js.text()).toString('base64')}`;
    const { default: init } = await import(url);
    const { module } = await init({ module_or_path: binary });
    return WebAssembly.Module.imports(module)[0].name;
  };
  assert.equal(await instantiate(), 'oldImport');
  const reloads = [];
  (server.hot ?? server.ws).send = (event) => reloads.push(event);
  assert.equal(await commit(), old);
  const updated = await publishPair('newImport', async () => {
    assert.equal(await current(), old);
    assert.equal(await instantiate(), 'oldImport');
  });
  assert.notEqual(updated, old);
  assert.equal(await current(), updated);
  assert.equal(await instantiate(old), 'oldImport');
  assert.equal(await instantiate(), 'newImport');
  for (let i = 0; i < 100 && reloads.length === 0; i++) await delay(50);
  assert.deepEqual(reloads, [{ type: 'full-reload', path: '*' }]);
  await fs.appendFile(path.join(root, glue), '// JS only\n');
  assert.notEqual(await commit(), updated);
  assert.equal(await instantiate(), 'newImport');
  const expired = await fetch(`${base}${pkg}/versions/${old}/dojo_web_bg.wasm`);
  assert.equal(expired.status, 404);
  assert.equal(expired.headers.get('cache-control'), 'no-store');
  const jsOnly = await current();
  // Add a valid custom section without changing the glue or the imports.
  await fs.appendFile(path.join(root, wasm), Buffer.from([0, 2, 1, 97]));
  const wasmOnly = await commit();
  assert.notEqual(wasmOnly, jsOnly);
  assert.equal(await instantiate(), 'newImport');
  assert.throws(() => publishDevBundle(new Map(), path.join(root, pkg)));
  assert.equal(await current(), wasmOnly);
  console.log('PASS: immutable WASM pairs, 304, atomic version switch, pruning and watcher fallback.');
} finally {
  await server?.close();
  await fs.rm(root, { force: true, recursive: true });
}
