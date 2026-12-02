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
  kind: 'model' | 'animation' | 'pose_schema' | 'motion_db';
  size: number;
  mtimeMs: number;
  metaPath?: string;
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
  return 'application/octet-stream';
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
        let kind: 'model' | 'animation' | 'pose_schema' | 'motion_db' | null = null;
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

  for (const entry of entries) {
    if (entry.kind === 'model') {
      const candidate = entry.dir
        ? `${entry.dir}/${entry.name}.dmesh.json`
        : `${entry.name}.dmesh.json`;
      if (allFiles.has(candidate)) {
        entry.metaPath = candidate;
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
      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? '';
        const parsed = new URL(rawUrl, 'http://localhost');
        const pathname = parsed.pathname;

        // Serve /assets/* directly in dev mode
        if (pathname.startsWith('/assets/') && req.method === 'GET') {
          const rel = decodeURIComponent(pathname.slice('/assets/'.length));
          const abs = resolveInsideRoot(rootDir, rel);
          if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            res.statusCode = 200;
            res.setHeader('Content-Type', getMimeType(abs));
            res.setHeader('Cache-Control', 'no-store');
            fs.createReadStream(abs).pipe(res);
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
              res.statusCode = 200;
              res.setHeader('Content-Type', getMimeType(abs));
              res.setHeader('Cache-Control', 'no-store');
              fs.createReadStream(abs).pipe(res);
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
