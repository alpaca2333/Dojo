import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

/** Exercise the real browser asset manager against HTTP/SSE, without a browser or save mocks. */
export async function verifyRenameClient({ url, dir, put, json }) {
  const bundle = path.join(dir, 'client.mjs');
  await build({
    entryPoints: ['src/engine/assets/DojoAssetManager.ts'], outfile: bundle,
    bundle: true, platform: 'node', format: 'esm', packages: 'external',
    define: { 'import.meta.env.BASE_URL': '"/test/"', 'import.meta.env.DEV': 'true', 'import.meta.glob': '__testGlobs' },
    banner: { js: 'const __testGlobs = () => ({});' },
  });
  const { DojoAssetManager } = await import(pathToFileURL(bundle));
  const previous = { fetch: globalThis.fetch, EventSource: globalThis.EventSource };
  const connections = [];
  let writes = 0;
  globalThis.fetch = (input, init) => {
    if (init?.method === 'PUT') writes++;
    return previous.fetch(typeof input === 'string' ? new URL(input, url) : input, init);
  };
  globalThis.EventSource = class extends EventTarget {
    static CONNECTING = 0;
    readyState = 0;
    controller = new AbortController();
    constructor(input) {
      super();
      connections.push(this);
      this.ready = new Promise(resolve => this.addEventListener('connected', resolve, { once: true }));
      this.task = (async () => {
        const response = await fetch(input, { signal: this.controller.signal });
        this.readyState = 1;
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of response.body) {
          buffer += decoder.decode(chunk, { stream: true });
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            const event = frame.match(/^event: (.*)$/m)?.[1];
            const data = frame.match(/^data: (.*)$/m)?.[1];
            if (event && data) this.dispatchEvent(new MessageEvent(event, { data }));
          }
        }
      })().catch(error => { if (!this.controller.signal.aborted) throw error; });
    }
    close() { this.readyState = 2; this.controller.abort(); }
  };
  const cleanups = [];
  try {
    put('client.png', 'pixels');
    put('client.dabp.json', '{"previewModelPath":"client.png","nodes":[],"note":"saved"}');
    const a = new DojoAssetManager(), b = new DojoAssetManager();
    const draft = note => [{ id: 'current', path: 'client.dabp.json', role: 'current', text: JSON.stringify({ previewModelPath: 'client.png', nodes: [], note }) }];
    let local, remote, remoteFinished;
    const remoteDone = new Promise(resolve => { remoteFinished = resolve; });
    let changeNotifications = 0;
    cleanups.push(a.registerRenameParticipant({ prepare: () => draft('unsaved-a'), finish: result => { local = result; } }));
    cleanups.push(b.registerRenameParticipant({
      prepare: () => {
        // A watcher notification arriving during prepare must not overwrite an editor's draft.
        b.emitAssetChange({ revision: 1, paths: ['client.dabp.json'], ts: Date.now(), reason: 'fs' });
        assert.equal(changeNotifications, 0);
        return draft('unsaved-b');
      },
      finish: result => { assert.equal(changeNotifications, 0); remote = result; remoteFinished(); },
    }));
    cleanups.push(b.subscribeAssetChanges(() => { changeNotifications++; }));
    await Promise.all(connections.map(connection => connection.ready));
    const result = await a.renamePath('client.png', 'client-alt.png');
    await remoteDone;
    assert.equal(result, local);
    assert.equal(JSON.parse(local.documents[0].text).note, 'unsaved-a');
    assert.equal(JSON.parse(remote.documents[0].text).note, 'unsaved-b');
    assert.equal(JSON.parse(remote.documents[0].text).previewModelPath, 'client-alt.png');
    assert.equal(changeNotifications, 1);
    assert.equal(json('client.dabp.json').note, 'saved');
    assert.equal(json('client.dabp.json').previewModelPath, 'client-alt.png');
    assert.equal(writes, 0, 'renaming must never call the asset-save API');

    // Exercise client movePaths with unsaved TS draft imports across two windows.
    put('moveTarget/keep.txt', 'keep');
    put('clientMod/helper.ts', 'export const H = 1;\n');
    put('clientMod/entry.ts', "import { H } from './helper';\nexport const E = H;\n");
    const tsDraft = note => [
      { id: 'ts', path: 'clientMod/entry.ts', role: 'current', text: `import { H } from './helper';\nexport const E = H; // ${note}\n` },
    ];
    let localMove, remoteMove, remoteMoveFinished;
    const remoteMoveDone = new Promise(resolve => { remoteMoveFinished = resolve; });
    cleanups.push(a.registerRenameParticipant({ prepare: () => tsDraft('draft-a'), finish: r => { localMove = r; } }));
    cleanups.push(b.registerRenameParticipant({ prepare: () => tsDraft('draft-b'), finish: r => { remoteMove = r; remoteMoveFinished(); } }));
    await Promise.all(connections.map(connection => connection.ready));
    const moveRes = await a.movePaths(['clientMod/helper.ts'], 'moveTarget');
    await remoteMoveDone;
    assert.equal(moveRes, localMove);
    assert.match(localMove.documents[0].text, /from '\.\.\/moveTarget\/helper';/);
    assert.match(localMove.documents[0].text, /draft-a/);
    assert.match(remoteMove.documents[0].text, /from '\.\.\/moveTarget\/helper';/);
    assert.match(remoteMove.documents[0].text, /draft-b/);
    assert.equal(writes, 0, 'moving must never call the asset-save API');
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    for (const connection of connections) connection.close();
    await Promise.all(connections.map(connection => connection.task));
    globalThis.fetch = previous.fetch;
    globalThis.EventSource = previous.EventSource;
  }
}
