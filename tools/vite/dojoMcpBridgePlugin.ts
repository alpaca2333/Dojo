import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer | string) => {
      chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function isLoopbackRequest(req: IncomingMessage): boolean {
  const addr = req.socket?.remoteAddress ?? '';
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr === ''
  );
}

/**
 * Localhost-only dev bridge connecting `tools/dojo-mcp-server.mjs` (stdio MCP)
 * to the live Dojo browser runtime (`DojoMcpBridgeClient`).
 */
export function dojoMcpBridgePlugin(): Plugin {
  return {
    name: 'dojo-mcp-bridge-plugin',

    configureServer(server) {
      if (server.config.server.middlewareMode) return;

      const clients = new Set<ServerResponse>();
      const pending = new Map<string, PendingRpc>();
      let seq = 1;

      const heartbeat = setInterval(() => {
        for (const c of Array.from(clients)) {
          try {
            c.write(': ping\n\n');
          } catch {
            clients.delete(c);
          }
        }
      }, 20000);
      heartbeat.unref?.();

      const cleanup = () => {
        clearInterval(heartbeat);
        for (const p of pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('Bridge server shutting down'));
        }
        pending.clear();
        for (const c of Array.from(clients)) {
          try {
            c.end();
          } catch {
            // ignore
          }
        }
        clients.clear();
      };

      server.httpServer?.once('close', cleanup);

      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? '';
        const parsed = new URL(rawUrl, 'http://127.0.0.1');
        const pathname = parsed.pathname;

        if (!pathname.startsWith('/__dojo_mcp/')) {
          next();
          return;
        }

        if (!isLoopbackRequest(req)) {
          sendJson(res, 403, { error: 'MCP bridge only accepts loopback connections' });
          return;
        }

        try {
          if (pathname === '/__dojo_mcp/status' && req.method === 'GET') {
            sendJson(res, 200, {
              ok: true,
              connectedClients: clients.size,
            });
            return;
          }

          if (pathname === '/__dojo_mcp/client-stream' && req.method === 'GET') {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            res.flushHeaders?.();
            clients.add(res);
            res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
            req.on('close', () => {
              clients.delete(res);
            });
            return;
          }

          if (pathname === '/__dojo_mcp/client-result' && req.method === 'POST') {
            const body = (await readJsonBody(req)) as {
              id?: string;
              ok?: boolean;
              result?: unknown;
              error?: string;
            };
            const id = String(body.id ?? '');
            const entry = pending.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              pending.delete(id);
              if (body.ok) {
                entry.resolve(body.result);
              } else {
                entry.reject(new Error(body.error || 'Runtime RPC failed'));
              }
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          if (pathname === '/__dojo_mcp/rpc' && req.method === 'POST') {
            const body = (await readJsonBody(req)) as {
              method?: string;
              params?: Record<string, unknown>;
              timeoutMs?: number;
            };
            const client = Array.from(clients)[clients.size - 1];
            if (!client) {
              sendJson(res, 503, {
                ok: false,
                error:
                  'No active Dojo editor browser tab connected to MCP bridge. Open Dojo in your browser first.',
              });
              return;
            }

            const id = `rpc_${Date.now()}_${seq++}`;
            const timeoutMs = Math.min(30000, Math.max(1000, body.timeoutMs ?? 10000));

            const resultPromise = new Promise<unknown>((resolve, reject) => {
              const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`RPC "${body.method}" timed out after ${timeoutMs}ms`));
              }, timeoutMs);
              pending.set(id, { resolve, reject, timer });
            });

            const frame = `event: rpc\ndata: ${JSON.stringify({
              id,
              method: body.method,
              params: body.params ?? {},
            })}\n\n`;
            client.write(frame);

            const result = await resultPromise;
            sendJson(res, 200, { ok: true, result });
            return;
          }

          sendJson(res, 404, { error: 'Unknown MCP bridge endpoint' });
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },
  };
}
