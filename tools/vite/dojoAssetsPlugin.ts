import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

export interface ScannedAssetEntry {
  path: string;
  dir: string;
  name: string;
  fileName: string;
  ext: string;
  kind:
    | 'model'
    | 'animation'
    | 'pose_schema'
    | 'motion_db'
    | 'normalization_set'
    | 'motion_chooser'
    | 'anim_blueprint';
  size: number;
  mtimeMs: number;
  metaPath?: string;
  thumbnailPath?: string;
}

export interface AssetListResponse {
  folders: string[];
  entries: ScannedAssetEntry[];
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function sanitizeRelPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  return cleaned;
}

function resolveInsideRoot(rootDir: string, relPath: string): string | null {
  const clean = sanitizeRelPath(relPath);
  const resolved = path.resolve(rootDir, clean);
  if (resolved === rootDir || resolved.startsWith(rootDir + path.sep)) {
    return resolved;
  }
  return null;
}

function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function getMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.glb')) return 'model/gltf-binary';
  if (lower.endsWith('.gltf')) return 'model/gltf+json';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

function streamFileResponse(
  req: IncomingMessage,
  res: ServerResponse,
  abs: string,
): void {
  const stat = fs.statSync(abs, { bigint: true });
  const etag = `W/"${stat.size}-${stat.mtimeNs}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');

  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304;
    res.end();
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', getMimeType(abs));
  res.setHeader('Content-Length', String(stat.size));

  const stream = fs.createReadStream(abs);
  const cleanup = () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  };
  res.once('close', cleanup);
  stream.once('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end('Failed to read file');
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  stream.pipe(res);
}

function scanAssetsDirectory(rootDir: string): AssetListResponse {
  if (!fs.existsSync(rootDir)) {
    fs.mkdirSync(rootDir, { recursive: true });
  }

  const folders: string[] = [''];
  const entries: ScannedAssetEntry[] = [];
  const allFiles = new Set<string>();

  const walk = (absDir: string, relDir: string) => {
    const dirents = fs.readdirSync(absDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      const childAbs = path.join(absDir, d.name);
      const childRel = relDir ? `${relDir}/${d.name}` : d.name;

      if (d.isDirectory()) {
        folders.push(childRel);
        walk(childAbs, childRel);
      } else if (d.isFile()) {
        allFiles.add(childRel);
        const lower = d.name.toLowerCase();
        let kind: ScannedAssetEntry['kind'] | null = null;
        let ext = '';
        if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
          kind = 'model';
          ext = lower.endsWith('.glb') ? '.glb' : '.gltf';
        } else if (lower.endsWith('.danim')) {
          kind = 'animation';
          ext = '.danim';
        } else if (lower.endsWith('.dschema.json')) {
          kind = 'pose_schema';
          ext = '.dschema.json';
        } else if (lower.endsWith('.dmm.json')) {
          kind = 'motion_db';
          ext = '.dmm.json';
        } else if (lower.endsWith('.dnorm.json')) {
          kind = 'normalization_set';
          ext = '.dnorm.json';
        } else if (lower.endsWith('.dchooser.json')) {
          kind = 'motion_chooser';
          ext = '.dchooser.json';
        } else if (lower.endsWith('.dabp.json')) {
          kind = 'anim_blueprint';
          ext = '.dabp.json';
        }

        if (kind) {
          const stat = fs.statSync(childAbs);
          const name = d.name.slice(0, d.name.length - ext.length);
          entries.push({
            path: childRel,
            dir: relDir,
            name,
            fileName: d.name,
            ext,
            kind,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        }
      }
    }
  };

  walk(rootDir, '');

  const THUMB_EXTS = ['.thumb.png', '.thumb.webp', '.thumb.jpg', '.png', '.webp', '.jpg', '.jpeg'];
  for (const entry of entries) {
    const basePrefix = entry.dir ? `${entry.dir}/${entry.name}` : entry.name;
    if (entry.kind === 'model') {
      const candidate = `${basePrefix}.dmesh.json`;
      if (allFiles.has(candidate)) {
        entry.metaPath = candidate;
      }
    }
    for (const thumbExt of THUMB_EXTS) {
      const thumbCandidate = `${basePrefix}${thumbExt}`;
      if (allFiles.has(thumbCandidate)) {
        entry.thumbnailPath = thumbCandidate;
        break;
      }
    }
  }

  return { folders, entries };
}

function getSiblingMetaRelPath(relPath: string): string | null {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.glb')) {
    return relPath.slice(0, -4) + '.dmesh.json';
  }
  if (lower.endsWith('.gltf')) {
    return relPath.slice(0, -5) + '.dmesh.json';
  }
  return null;
}

export function dojoAssetsPlugin(assetsDirName = 'assets'): Plugin {
  let rootDir = '';
  let outDir = 'dist';

  return {
    name: 'dojo-assets-plugin',

    configResolved(config) {
      rootDir = path.resolve(config.root, assetsDirName);
      outDir = path.resolve(config.root, config.build.outDir);
      if (!fs.existsSync(rootDir)) {
        fs.mkdirSync(rootDir, { recursive: true });
      }
    },

    configureServer(server) {
      const sseClients = new Set<ServerResponse>();
      const pendingPaths = new Set<string>();
      let revision = 0;
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      let watcher: fs.FSWatcher | null = null;

      const broadcastChange = () => {
        debounceTimer = null;
        revision += 1;
        const paths = Array.from(pendingPaths);
        pendingPaths.clear();
        if (sseClients.size === 0) return;

        const payload = JSON.stringify({
          revision,
          paths,
          ts: Date.now(),
        });
        const frame = `event: assets-changed\ndata: ${payload}\n\n`;
        for (const client of Array.from(sseClients)) {
          try {
            client.write(frame);
          } catch {
            sseClients.delete(client);
          }
        }
      };

      const scheduleBroadcast = (rawRelPath?: string) => {
        if (rawRelPath) {
          const normalized = toPosix(rawRelPath).replace(/^\/+/, '');
          const segments = normalized.split('/');
          if (segments.some((s) => s.startsWith('.'))) {
            return;
          }
          if (pendingPaths.size < 64) {
            pendingPaths.add(normalized);
          }
        }
        if (debounceTimer) {
          clearTimeout(debounceTimer);
        }
        debounceTimer = setTimeout(broadcastChange, 200);
      };

      try {
        watcher = fs.watch(rootDir, { recursive: true }, (_eventType, filename) => {
          scheduleBroadcast(typeof filename === 'string' ? filename : undefined);
        });
        watcher.on('error', () => {
          // Keep dev server alive if watcher encounters transient OS errors
        });
      } catch {
        try {
          watcher = fs.watch(rootDir, (_eventType, filename) => {
            scheduleBroadcast(typeof filename === 'string' ? filename : undefined);
          });
          watcher.on('error', () => {});
        } catch {
          watcher = null;
        }
      }

      const heartbeatTimer = setInterval(() => {
        for (const client of Array.from(sseClients)) {
          try {
            client.write(': ping\n\n');
          } catch {
            sseClients.delete(client);
          }
        }
      }, 25000);

      server.httpServer?.once('close', () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        clearInterval(heartbeatTimer);
        watcher?.close();
        watcher = null;
        for (const client of Array.from(sseClients)) {
          try {
            client.end();
          } catch {
            // ignore
          }
        }
        sseClients.clear();
      });

      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? '';
        const parsed = new URL(rawUrl, 'http://localhost');
        const pathname = parsed.pathname;

        // Serve /assets/* directly in dev mode
        if (pathname.startsWith('/assets/') && req.method === 'GET') {
          const rel = decodeURIComponent(pathname.slice('/assets/'.length));
          const abs = resolveInsideRoot(rootDir, rel);
          if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            streamFileResponse(req, res, abs);
            return;
          }
          res.statusCode = 404;
          res.end('Asset not found');
          return;
        }

        if (!pathname.startsWith('/__dojo_assets/')) {
          next();
          return;
        }

        try {
          if (pathname === '/__dojo_assets/events' && req.method === 'GET') {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            res.flushHeaders?.();
            sseClients.add(res);
            res.write(
              `event: connected\ndata: ${JSON.stringify({ revision })}\n\n`,
            );
            req.on('close', () => {
              sseClients.delete(res);
            });
            return;
          }

          if (pathname === '/__dojo_assets/list' && req.method === 'GET') {
            const payload = scanAssetsDirectory(rootDir);
            sendJson(res, 200, payload);
            return;
          }

          if (pathname === '/__dojo_assets/file') {
            const rel = parsed.searchParams.get('path') ?? '';
            const abs = resolveInsideRoot(rootDir, rel);
            if (!abs || abs === rootDir) {
              sendJson(res, 400, { error: 'Invalid asset path' });
              return;
            }

            if (req.method === 'GET') {
              if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
                sendJson(res, 404, { error: 'File not found' });
                return;
              }
              streamFileResponse(req, res, abs);
              return;
            }

            if (req.method === 'PUT') {
              const body = await readBodyBuffer(req);
              fs.mkdirSync(path.dirname(abs), { recursive: true });
              fs.writeFileSync(abs, body);
              sendJson(res, 200, {
                ok: true,
                path: toPosix(path.relative(rootDir, abs)),
                size: body.length,
              });
              return;
            }

            if (req.method === 'DELETE') {
              if (!fs.existsSync(abs)) {
                sendJson(res, 404, { error: 'Path not found' });
                return;
              }
              const stat = fs.statSync(abs);
              if (stat.isDirectory()) {
                fs.rmSync(abs, { recursive: true, force: true });
              } else {
                fs.unlinkSync(abs);
                const siblingMeta = getSiblingMetaRelPath(
                  toPosix(path.relative(rootDir, abs)),
                );
                if (siblingMeta) {
                  const metaAbs = resolveInsideRoot(rootDir, siblingMeta);
                  if (metaAbs && fs.existsSync(metaAbs)) {
                    fs.unlinkSync(metaAbs);
                  }
                }
              }
              sendJson(res, 200, { ok: true });
              return;
            }
          }

          if (pathname === '/__dojo_assets/mkdir' && req.method === 'POST') {
            const body = JSON.parse(
              (await readBodyBuffer(req)).toString('utf8'),
            ) as { path?: string };
            const abs = resolveInsideRoot(rootDir, body.path ?? '');
            if (!abs || abs === rootDir) {
              sendJson(res, 400, { error: 'Invalid directory path' });
              return;
            }
            fs.mkdirSync(abs, { recursive: true });
            sendJson(res, 200, {
              ok: true,
              path: toPosix(path.relative(rootDir, abs)),
            });
            return;
          }

          if (pathname === '/__dojo_assets/rename' && req.method === 'POST') {
            const body = JSON.parse(
              (await readBodyBuffer(req)).toString('utf8'),
            ) as { from?: string; to?: string };
            const fromAbs = resolveInsideRoot(rootDir, body.from ?? '');
            const toAbs = resolveInsideRoot(rootDir, body.to ?? '');
            if (
              !fromAbs ||
              !toAbs ||
              fromAbs === rootDir ||
              toAbs === rootDir
            ) {
              sendJson(res, 400, { error: 'Invalid rename path' });
              return;
            }
            if (!fs.existsSync(fromAbs)) {
              sendJson(res, 404, { error: 'Source not found' });
              return;
            }
            fs.mkdirSync(path.dirname(toAbs), { recursive: true });
            fs.renameSync(fromAbs, toAbs);

            const fromMetaRel = getSiblingMetaRelPath(
              toPosix(path.relative(rootDir, fromAbs)),
            );
            const toMetaRel = getSiblingMetaRelPath(
              toPosix(path.relative(rootDir, toAbs)),
            );
            if (fromMetaRel && toMetaRel) {
              const fromMetaAbs = resolveInsideRoot(rootDir, fromMetaRel);
              const toMetaAbs = resolveInsideRoot(rootDir, toMetaRel);
              if (fromMetaAbs && toMetaAbs && fs.existsSync(fromMetaAbs)) {
                fs.renameSync(fromMetaAbs, toMetaAbs);
              }
            }

            sendJson(res, 200, {
              ok: true,
              path: toPosix(path.relative(rootDir, toAbs)),
            });
            return;
          }

          sendJson(res, 404, { error: 'Unknown asset endpoint' });
        } catch (err) {
          sendJson(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },

    closeBundle() {
      if (fs.existsSync(rootDir) && fs.existsSync(outDir)) {
        const dest = path.join(outDir, assetsDirName);
        fs.cpSync(rootDir, dest, { recursive: true });
      }
    },
  };
}
