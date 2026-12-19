import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

interface PerfClient {
  id: string;
  device: string;
  userAgent: string;
  remoteAddress: string;
  connectedAt: string;
  lastTelemetryAt: string | null;
  perfTraceSupported: boolean;
  latestTelemetry: unknown;
  res: ServerResponse;
}

interface PendingCapture {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface StreamingCaptureSession {
  sessionId: string;
  captureId: string;
  device: string;
  tracePartFile: string;
  traceFile: string;
  summaryFile: string;
  traceRel: string;
  summaryRel: string;
  fd: number;
  eventCount: number;
  bytesWritten: number;
  lastActivityAt: number;
}

const MAX_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB per request/chunk
const MAX_SESSION_BYTES = 512 * 1024 * 1024; // 512 MiB cap for long multi-minute recordings
const STALE_SESSION_MS = 10 * 60 * 1000;
const MAX_LIVE_LOG_BYTES = 2 * 1024 * 1024; // 2 MiB rolling cap for live.jsonl
const MAX_RETAINED_CAPTURES = 24;

function readJsonBody(req: IncomingMessage, maxBytes = MAX_UPLOAD_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    req.on('data', (chunk: Buffer | string) => {
      if (failed) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        failed = true;
        reject(new Error(`Payload exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (failed) return;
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
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === '';
}

function sanitizeTag(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 32) || 'browser';
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function appendLiveLog(filePath: string, record: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  try {
    const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
    if (stat && stat.size > MAX_LIVE_LOG_BYTES) {
      const content = fs.readFileSync(filePath, 'utf8');
      const half = content.slice(Math.floor(content.length / 2));
      const nl = half.indexOf('\n');
      fs.writeFileSync(filePath, (nl >= 0 ? half.slice(nl + 1) : half) + line, 'utf8');
      return;
    }
  } catch {
    // Fall through to append
  }
  fs.appendFileSync(filePath, line, 'utf8');
}

function pruneOldCaptures(perfDir: string): void {
  try {
    const summaries = fs
      .readdirSync(perfDir)
      .filter((name) => name.startsWith('capture-') && name.endsWith('.summary.json'))
      .sort()
      .reverse();
    for (const stale of summaries.slice(MAX_RETAINED_CAPTURES)) {
      const base = stale.slice(0, -'.summary.json'.length);
      fs.rmSync(path.join(perfDir, stale), { force: true });
      fs.rmSync(path.join(perfDir, `${base}.trace.json`), { force: true });
    }
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Dev-only bidirectional performance stream & remote Bevy flamegraph capture bridge.
 *
 * - Browser clients (Windows desktop, iPad Safari, macOS) connect over SSE at `/__dojo_perf/client-stream`
 *   and stream live telemetry / uploaded captures back to `.tmp/perf/` on the dev host.
 * - Host-local tooling (loopback only) can query `/__dojo_perf/status` or trigger an on-demand
 *   capture via `POST /__dojo_perf/capture`, receiving the saved `.summary.json` and `.trace.json` paths.
 */
export function dojoPerfStreamPlugin(): Plugin {
  return {
    name: 'dojo-perf-stream-plugin',

    configureServer(server) {
      if (server.config.server.middlewareMode) return;

      const perfDir = path.join(server.config.root, '.tmp', 'perf');
      const latestFile = path.join(perfDir, 'latest.json');
      const liveLogFile = path.join(perfDir, 'live.jsonl');
      const latestCaptureFile = path.join(perfDir, 'latest-capture.json');

      const clients = new Map<string, PerfClient>();
      const pendingCaptures = new Map<string, PendingCapture>();
      const streamingSessions = new Map<string, StreamingCaptureSession>();
      let captureSeq = 1;

      const abortStreamingSession = (sessionId: string) => {
        const s = streamingSessions.get(sessionId);
        if (!s) return;
        streamingSessions.delete(sessionId);
        try {
          fs.closeSync(s.fd);
        } catch {
          // ignore
        }
        try {
          fs.rmSync(s.tracePartFile, { force: true });
        } catch {
          // ignore
        }
      };

      const heartbeat = setInterval(() => {
        for (const [id, client] of Array.from(clients.entries())) {
          try {
            client.res.write(': ping\n\n');
          } catch {
            clients.delete(id);
          }
        }
        const now = Date.now();
        for (const [sid, session] of Array.from(streamingSessions.entries())) {
          if (now - session.lastActivityAt > STALE_SESSION_MS) {
            abortStreamingSession(sid);
          }
        }
      }, 20000);
      heartbeat.unref?.();

      const cleanup = () => {
        clearInterval(heartbeat);
        for (const sid of Array.from(streamingSessions.keys())) {
          abortStreamingSession(sid);
        }
        for (const pending of pendingCaptures.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error('Perf stream server shutting down'));
        }
        pendingCaptures.clear();
        for (const client of clients.values()) {
          try {
            client.res.end();
          } catch {
            // ignore
          }
        }
        clients.clear();
      };
      server.httpServer?.once('close', cleanup);

      const persistLatestClients = () => {
        try {
          const snapshot = {
            updatedAt: new Date().toISOString(),
            clients: Array.from(clients.values()).map((c) => ({
              id: c.id,
              device: c.device,
              userAgent: c.userAgent,
              remoteAddress: c.remoteAddress,
              connectedAt: c.connectedAt,
              lastTelemetryAt: c.lastTelemetryAt,
              perfTraceSupported: c.perfTraceSupported,
              latestTelemetry: c.latestTelemetry,
            })),
          };
          writeJsonAtomic(latestFile, snapshot);
        } catch {
          // Ignore transient disk write failures
        }
      };

      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? '';
        const parsed = new URL(rawUrl, 'http://127.0.0.1');
        const base = server.config.base.replace(/\/$/, '');
        const pathname =
          base && parsed.pathname.startsWith(`${base}/`)
            ? parsed.pathname.slice(base.length)
            : parsed.pathname;

        if (!pathname.startsWith('/__dojo_perf/')) {
          next();
          return;
        }

        try {
          if (pathname === '/__dojo_perf/client-stream' && req.method === 'GET') {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            res.flushHeaders?.();

            const clientId =
              sanitizeTag(parsed.searchParams.get('clientId') || '') || `perf_${randomUUID().slice(0, 8)}`;
            const device = sanitizeTag(parsed.searchParams.get('device') || 'browser');
            const perfTraceSupported = parsed.searchParams.get('perfTrace') === '1';
            const existing = clients.get(clientId);
            if (existing) {
              try {
                existing.res.end();
              } catch {
                // ignore
              }
            }
            const client: PerfClient = {
              id: clientId,
              device,
              userAgent: String(req.headers['user-agent'] ?? ''),
              remoteAddress: String(req.socket?.remoteAddress ?? ''),
              connectedAt: new Date().toISOString(),
              lastTelemetryAt: null,
              perfTraceSupported,
              latestTelemetry: null,
              res,
            };
            clients.set(clientId, client);
            res.write(
              `event: connected\ndata: ${JSON.stringify({ ok: true, clientId, device })}\n\n`,
            );
            persistLatestClients();
            req.on('close', () => {
              if (clients.get(clientId)?.res === res) {
                clients.delete(clientId);
                persistLatestClients();
              }
            });
            return;
          }

          if (pathname === '/__dojo_perf/telemetry' && req.method === 'POST') {
            const body = (await readJsonBody(req, 512 * 1024)) as Record<string, unknown>;
            const clientId = typeof body.clientId === 'string' ? body.clientId : 'unknown';
            const nowIso = new Date().toISOString();
            const client = clients.get(clientId);
            if (client) {
              client.lastTelemetryAt = nowIso;
              client.latestTelemetry = body;
              if (typeof body.perfTraceSupported === 'boolean') {
                client.perfTraceSupported = body.perfTraceSupported;
              }
              if (typeof body.device === 'string' && body.device) {
                client.device = sanitizeTag(body.device);
              }
            }
            const record = { receivedAt: nowIso, ...body };
            appendLiveLog(liveLogFile, record);
            persistLatestClients();
            sendJson(res, 200, { ok: true });
            return;
          }

          if (pathname === '/__dojo_perf/upload' && req.method === 'POST') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const captureId = typeof body.captureId === 'string' && body.captureId
              ? body.captureId
              : `manual_${Date.now()}_${captureSeq++}`;
            const device = sanitizeTag(
              typeof body.device === 'string'
                ? body.device
                : (body.meta as { device?: string } | undefined)?.device ?? 'browser',
            );
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const stem = `capture-${stamp}-${device}`;
            const traceEvents = Array.isArray(body.traceEvents) ? body.traceEvents : [];

            const traceFile = path.join(perfDir, `${stem}.trace.json`);
            const summaryFile = path.join(perfDir, `${stem}.summary.json`);
            const traceRel = path.relative(server.config.root, traceFile);
            const summaryRel = path.relative(server.config.root, summaryFile);

            const { traceEvents: _omitted, ...rest } = body;
            const summaryPayload = {
              savedAt: new Date().toISOString(),
              captureId,
              device,
              files: { summary: summaryRel, trace: traceRel },
              traceEventCount: traceEvents.length,
              ...rest,
            };

            writeJsonAtomic(traceFile, {
              traceEvents,
              metadata: {
                capturedAt: summaryPayload.savedAt,
                captureId,
                device,
                meta: body.meta ?? null,
                features: body.features ?? null,
                timings: body.timings ?? null,
              },
            });
            writeJsonAtomic(summaryFile, summaryPayload);
            writeJsonAtomic(latestCaptureFile, {
              savedAt: summaryPayload.savedAt,
              captureId,
              device,
              files: summaryPayload.files,
              traceEventCount: traceEvents.length,
              meta: body.meta ?? null,
              timings: body.timings ?? null,
              gpuCalls: body.gpuCalls ?? null,
              bevyTraceMeta: body.bevyTraceMeta ?? null,
              topSystems: Array.isArray(body.summary) ? body.summary.slice(0, 30) : [],
            });
            pruneOldCaptures(perfDir);

            const waiter = pendingCaptures.get(captureId);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingCaptures.delete(captureId);
              waiter.resolve(summaryPayload);
            }
            sendJson(res, 200, { ok: true, captureId, files: summaryPayload.files });
            return;
          }

          if (pathname === '/__dojo_perf/session/start' && req.method === 'POST') {
            const body = (await readJsonBody(req, 64 * 1024)) as Record<string, unknown>;
            const captureId =
              typeof body.captureId === 'string' && body.captureId
                ? body.captureId
                : `long_${Date.now()}_${captureSeq++}`;
            const device = sanitizeTag(
              typeof body.device === 'string' ? body.device : 'browser',
            );
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const stem = `capture-${stamp}-${device}`;
            const sessionId = `sess_${randomUUID().slice(0, 12)}`;
            fs.mkdirSync(perfDir, { recursive: true });
            const traceFile = path.join(perfDir, `${stem}.trace.json`);
            const tracePartFile = `${traceFile}.${process.pid}.${sessionId}.part`;
            const summaryFile = path.join(perfDir, `${stem}.summary.json`);
            const traceRel = path.relative(server.config.root, traceFile);
            const summaryRel = path.relative(server.config.root, summaryFile);

            const fd = fs.openSync(tracePartFile, 'w');
            const header = '{"traceEvents":[';
            fs.writeSync(fd, header, undefined, 'utf8');
            streamingSessions.set(sessionId, {
              sessionId,
              captureId,
              device,
              tracePartFile,
              traceFile,
              summaryFile,
              traceRel,
              summaryRel,
              fd,
              eventCount: 0,
              bytesWritten: Buffer.byteLength(header, 'utf8'),
              lastActivityAt: Date.now(),
            });
            sendJson(res, 200, {
              ok: true,
              sessionId,
              captureId,
              files: { summary: summaryRel, trace: traceRel },
            });
            return;
          }

          if (pathname === '/__dojo_perf/session/chunk' && req.method === 'POST') {
            const body = (await readJsonBody(req, MAX_UPLOAD_BYTES)) as {
              sessionId?: string;
              events?: unknown[];
            };
            const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
            const session = streamingSessions.get(sessionId);
            if (!session) {
              sendJson(res, 404, { ok: false, error: 'Perf streaming session not found' });
              return;
            }
            const events = Array.isArray(body.events) ? body.events : [];
            if (events.length > 0) {
              const serialized = events.map((ev) => JSON.stringify(ev)).join(',');
              const prefix = session.eventCount > 0 ? ',' : '';
              const chunkStr = prefix + serialized;
              const chunkBytes = Buffer.byteLength(chunkStr, 'utf8');
              if (session.bytesWritten + chunkBytes > MAX_SESSION_BYTES) {
                sendJson(res, 413, {
                  ok: false,
                  error: `Recording exceeded ${Math.round(MAX_SESSION_BYTES / (1024 * 1024))} MiB cap`,
                });
                return;
              }
              fs.writeSync(session.fd, chunkStr, undefined, 'utf8');
              session.eventCount += events.length;
              session.bytesWritten += chunkBytes;
            }
            session.lastActivityAt = Date.now();
            sendJson(res, 200, {
              ok: true,
              eventCount: session.eventCount,
              bytesWritten: session.bytesWritten,
            });
            return;
          }

          if (pathname === '/__dojo_perf/session/finish' && req.method === 'POST') {
            const body = (await readJsonBody(req, MAX_UPLOAD_BYTES)) as Record<string, unknown>;
            const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
            const session = streamingSessions.get(sessionId);
            if (!session) {
              sendJson(res, 404, { ok: false, error: 'Perf streaming session not found' });
              return;
            }
            streamingSessions.delete(sessionId);

            const trailingEvents = Array.isArray(body.traceEvents) ? body.traceEvents : [];
            if (trailingEvents.length > 0) {
              const serialized = trailingEvents.map((ev) => JSON.stringify(ev)).join(',');
              const prefix = session.eventCount > 0 ? ',' : '';
              const chunkStr = prefix + serialized;
              const chunkBytes = Buffer.byteLength(chunkStr, 'utf8');
              if (session.bytesWritten + chunkBytes <= MAX_SESSION_BYTES) {
                fs.writeSync(session.fd, chunkStr, undefined, 'utf8');
                session.eventCount += trailingEvents.length;
                session.bytesWritten += chunkBytes;
              }
            }

            const savedAt = new Date().toISOString();
            const metadata = {
              capturedAt: savedAt,
              captureId: session.captureId,
              device: session.device,
              meta: body.meta ?? null,
              features: body.features ?? null,
              timings: body.timings ?? null,
            };
            const footer = `],"metadata":${JSON.stringify(metadata)}}`;
            try {
              fs.writeSync(session.fd, footer, undefined, 'utf8');
              fs.closeSync(session.fd);
              fs.renameSync(session.tracePartFile, session.traceFile);
            } catch (err) {
              try {
                fs.closeSync(session.fd);
              } catch {
                // ignore
              }
              try {
                fs.rmSync(session.tracePartFile, { force: true });
              } catch {
                // ignore
              }
              throw err;
            }

            const {
              sessionId: _sid,
              traceEvents: _omitted,
              ...rest
            } = body;
            const summaryPayload = {
              savedAt,
              captureId: session.captureId,
              device: session.device,
              files: { summary: session.summaryRel, trace: session.traceRel },
              traceEventCount: session.eventCount,
              ...rest,
            };
            writeJsonAtomic(session.summaryFile, summaryPayload);
            writeJsonAtomic(latestCaptureFile, {
              savedAt,
              captureId: session.captureId,
              device: session.device,
              files: summaryPayload.files,
              traceEventCount: session.eventCount,
              meta: body.meta ?? null,
              timings: body.timings ?? null,
              gpuCalls: body.gpuCalls ?? null,
              bevyTraceMeta: body.bevyTraceMeta ?? null,
              topSystems: Array.isArray(body.summary) ? body.summary.slice(0, 30) : [],
            });
            pruneOldCaptures(perfDir);

            sendJson(res, 200, {
              ok: true,
              captureId: session.captureId,
              files: summaryPayload.files,
              traceEventCount: session.eventCount,
            });
            return;
          }

          if (pathname === '/__dojo_perf/session/abort' && req.method === 'POST') {
            const body = (await readJsonBody(req, 16 * 1024)) as { sessionId?: string };
            if (typeof body.sessionId === 'string') {
              abortStreamingSession(body.sessionId);
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          if (pathname === '/__dojo_perf/download' && req.method === 'GET') {
            const rawFile = parsed.searchParams.get('file') ?? '';
            const baseName = path.basename(rawFile);
            if (!baseName.startsWith('capture-') || !baseName.endsWith('.trace.json')) {
              sendJson(res, 400, { ok: false, error: 'Invalid trace filename' });
              return;
            }
            const resolved = path.resolve(perfDir, baseName);
            const rootDir = path.resolve(perfDir) + path.sep;
            if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved)) {
              sendJson(res, 404, { ok: false, error: 'Trace file not found' });
              return;
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${baseName}"`);
            res.setHeader('Cache-Control', 'no-store');
            fs.createReadStream(resolved).pipe(res);
            return;
          }

          // Host-local control endpoints (loopback only)
          if (!isLoopbackRequest(req)) {
            sendJson(res, 403, { error: 'Perf control endpoints only accept loopback connections' });
            return;
          }

          if (pathname === '/__dojo_perf/status' && req.method === 'GET') {
            const captures = fs.existsSync(perfDir)
              ? fs
                  .readdirSync(perfDir)
                  .filter((name) => name.startsWith('capture-') && name.endsWith('.summary.json'))
                  .sort()
                  .reverse()
                  .slice(0, 10)
                  .map((name) => path.join('.tmp', 'perf', name))
              : [];
            sendJson(res, 200, {
              ok: true,
              connectedClients: clients.size,
              clients: Array.from(clients.values()).map((c) => ({
                id: c.id,
                device: c.device,
                userAgent: c.userAgent,
                remoteAddress: c.remoteAddress,
                connectedAt: c.connectedAt,
                lastTelemetryAt: c.lastTelemetryAt,
                perfTraceSupported: c.perfTraceSupported,
              })),
              recentCaptures: captures,
              latestFile: '.tmp/perf/latest.json',
              latestCaptureFile: '.tmp/perf/latest-capture.json',
            });
            return;
          }

          if (pathname === '/__dojo_perf/capture' && req.method === 'POST') {
            const body = (await readJsonBody(req, 64 * 1024)) as {
              clientId?: string;
              device?: string;
              durationMs?: number;
              minSpanUs?: number;
              maxEvents?: number;
              includeGpu?: boolean;
              timeoutMs?: number;
            };

            const clientList = Array.from(clients.values());
            let target: PerfClient | undefined;
            if (body.clientId) {
              target = clients.get(body.clientId);
            } else if (body.device) {
              const needle = body.device.toLowerCase();
              target = clientList.find((c) => c.device.toLowerCase().includes(needle));
            } else {
              // Prefer most recently active client
              target = clientList[clientList.length - 1];
            }

            if (!target) {
              sendJson(res, 503, {
                ok: false,
                error: 'No connected Dojo browser perf client found.',
                connectedClients: clientList.map((c) => ({ id: c.id, device: c.device })),
              });
              return;
            }

            const durationMs = Math.max(250, Math.min(15000, Number(body.durationMs ?? 3000) || 3000));
            const minSpanUs = Math.max(0, Math.min(10000, Number(body.minSpanUs ?? 5) || 0));
            const maxEvents = Math.max(1000, Math.min(500000, Number(body.maxEvents ?? 200000) || 200000));
            const includeGpu = body.includeGpu !== false;
            const timeoutMs = Math.max(durationMs + 10000, Number(body.timeoutMs ?? 25000) || 25000);
            const captureId = `cap_${Date.now()}_${captureSeq++}`;

            const resultPromise = new Promise<unknown>((resolve, reject) => {
              const timer = setTimeout(() => {
                pendingCaptures.delete(captureId);
                reject(new Error(`Timed out waiting for capture ${captureId} from ${target.id}`));
              }, timeoutMs);
              pendingCaptures.set(captureId, { resolve, reject, timer });
            });

            const command = {
              captureId,
              durationMs,
              minSpanUs,
              maxEvents,
              includeGpu,
            };
            target.res.write(`event: capture\ndata: ${JSON.stringify(command)}\n\n`);

            const summary = await resultPromise;
            sendJson(res, 200, { ok: true, target: { id: target.id, device: target.device }, capture: summary });
            return;
          }

          sendJson(res, 404, { error: `Unknown perf endpoint: ${pathname}` });
        } catch (err) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      });
    },
  };
}
