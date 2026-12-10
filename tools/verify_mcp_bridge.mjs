import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'vite';

const vite = await createServer({ configFile: false, cacheDir: '.tmp/mcp-bridge-vite', optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: 'custom' });
try {
  const { dojoMcpBridgePlugin } = await vite.ssrLoadModule('/tools/vite/dojoMcpBridgePlugin.ts');
  for (const base of ['/', '/a/dojo-dev/']) {
    let handler;
    const httpServer = new EventEmitter();
    dojoMcpBridgePlugin().configureServer({
      config: { base, server: { middlewareMode: false } }, httpServer,
      middlewares: { use(fn) { handler = fn; } },
    });
    try {
      async function request(url, { body, address = '127.0.0.1', userAgent = '', onFrame } = {}) {
        const req = Object.assign(new PassThrough(), {
          url, method: body === undefined ? 'GET' : 'POST',
          socket: { remoteAddress: address }, headers: { 'user-agent': userAgent },
        });
        const result = { next: false, req, frames: [] };
        const done = handler(req, {
          set statusCode(value) { result.status = value; }, setHeader() {},
          end(value) { if (value !== undefined) result.body = JSON.parse(value); },
          write(frame) { result.frames.push(frame); onFrame?.(frame); },
        }, () => { result.next = true; });
        if (body !== undefined) req.end(JSON.stringify(body));
        await done;
        return result;
      }
      for (const path of new Set(['/__dojo_mcp/status', `${base}__dojo_mcp/status`])) {
        const result = await request(path);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { ok: true, connectedClients: 0, clients: [] });
        assert.equal((await request(path, { address: '203.0.113.1' })).status, 403);
      }
      assert.equal((await request('/other/__dojo_mcp/status')).next, true);
      assert.equal((await request('/a/dojo-dev-other/__dojo_mcp/status')).next, true);

      const replies = [];
      async function connect(userAgent) {
        return request(`${base}__dojo_mcp/client-stream`, { userAgent, onFrame(frame) {
          if (!frame.startsWith('event: rpc')) return;
          const rpc = JSON.parse(frame.split('data: ')[1]);
          replies.push(request(`${base}__dojo_mcp/client-result`, {
            body: { id: rpc.id, ok: true, result: { device: userAgent } },
          }));
        } });
      }
      const ipad = await connect('test-iPad');
      const rpc = (clientId) => request(`${base}__dojo_mcp/rpc`, { body: { method: 'get_runtime_diagnostics', clientId } });
      assert.equal((await rpc()).body.result.device, 'test-iPad'); // Single client remains compatible.
      const windows = await connect('test-Windows');
      const clients = (await request(`${base}__dojo_mcp/status`)).body.clients;
      assert.deepEqual(clients.map(c => c.userAgent), ['test-iPad', 'test-Windows']);
      assert.notEqual(clients[0].id, clients[1].id);
      assert.equal((await rpc()).status, 409); // Never silently inspect the last-connected device.
      assert.equal((await rpc(clients[0].id)).body.result.device, 'test-iPad');
      assert.equal((await rpc(clients[1].id)).body.result.device, 'test-Windows');
      const before = windows.frames.length;
      ipad.req.emit('close');
      assert.equal((await rpc(clients[0].id)).status, 404); // No fallback to another device.
      assert.equal(windows.frames.length, before);
      const reconnected = await connect('test-iPad');
      const newId = (await request(`${base}__dojo_mcp/status`)).body.clients.at(-1).id;
      assert.notEqual(newId, clients[0].id);
      assert.equal((await rpc(clients[0].id)).status, 404);
      windows.req.emit('close');
      reconnected.req.emit('close');
      assert.equal((await rpc()).status, 503);
      await Promise.all(replies);
    } finally { httpServer.emit('close'); }
  }
  console.log('PASS: MCP base paths, loopback restriction, explicit device routing, ambiguous/disconnected/reconnected clients');
} finally { await vite.close(); }
