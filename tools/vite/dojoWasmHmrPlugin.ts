import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';
import type { Plugin, ViteDevServer } from 'vite';

export interface DojoWasmHmrPluginOptions {
  settleMs?: number;
  retryMs?: number;
  maxWaitMs?: number;
}

const MARKER = 'dojo_web.version';
const SHARED_MOUNT_POLL_MS = 1_000;
const COMPRESSED_WASM_CACHE_LIMIT = 4;

type Compression = 'br' | 'gzip';

const compressedWasmCache = new Map<string, Buffer>();

/** Negotiate an accepted encoding; q=0 means "not acceptable". Prefer brotli. */
export function pickCompression(acceptEncoding: string | string[] | undefined): Compression | null {
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : (acceptEncoding ?? '');
  const accepted = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const qParam = params.find((param) => param.trim().startsWith('q='));
    const q = qParam ? Number(qParam.trim().slice(2)) : 1;
    accepted.set(name.trim(), Number.isFinite(q) ? q : 0);
  }
  if ((accepted.get('br') ?? 0) > 0) return 'br';
  if ((accepted.get('gzip') ?? 0) > 0) return 'gzip';
  return null;
}

function readCompressedWasm(file: string, stat: fs.Stats, compression: Compression): Buffer {
  const key = `${file}:${stat.mtimeMs}:${stat.size}:${compression}`;
  const cached = compressedWasmCache.get(key);
  if (cached) {
    // Refresh LRU order.
    compressedWasmCache.delete(key);
    compressedWasmCache.set(key, cached);
    return cached;
  }
  const raw = fs.readFileSync(file);
  const body = compression === 'br'
    ? zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    : zlib.gzipSync(raw, { level: 6 });
  compressedWasmCache.set(key, body);
  while (compressedWasmCache.size > COMPRESSED_WASM_CACHE_LIMIT) {
    const oldest = compressedWasmCache.keys().next().value;
    if (oldest === undefined) break;
    compressedWasmCache.delete(oldest);
  }
  return body;
}

function normalizePathKey(filePath: string): string {
  const posix = path.resolve(filePath).split(path.sep).join('/');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function sendFullReload(server: ViteDevServer): void {
  const channel = server.hot ?? server.ws;
  channel.send({ type: 'full-reload', path: '*' });
}

export function readWasmBundleSignature(pkgDir: string): string | null {
  try {
    const version = fs.readFileSync(path.join(pkgDir, MARKER), 'utf8');
    return /^[a-f0-9]{64}$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

/** Only the atomic version commit may trigger a reload, never a partial wasm-pack write. */
export function dojoWasmHmrPlugin(options: DojoWasmHmrPluginOptions = {}): Plugin {
  const settleMs = options.settleMs ?? 350;
  const retryMs = options.retryMs ?? 400;
  const maxWaitMs = options.maxWaitMs ?? 90_000;
  let pkgDir = '';
  let pkgPrefix = '';
  let kernel = '';
  let detachWatcher: (() => void) | null = null;

  return {
    name: 'dojo-wasm-hmr-guard',
    apply: 'serve',
    configResolved(config) {
      pkgDir = path.resolve(config.root, 'src/engine/wasm/pkg');
      pkgPrefix = `${normalizePathKey(pkgDir)}/`;
      kernel = normalizePathKey(path.resolve(config.root, 'src/engine/runtime/WasmRuntimeKernel.ts'));
    },
    configureServer(server) {
      const prefix = `${server.config.base.replace(/\/+$/, '')}/src/engine/wasm/pkg/`;
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?', 1)[0];
        if (!pathname.startsWith(prefix)) return next();
        const relative = pathname.slice(prefix.length);
        res.setHeader('Cache-Control', 'no-store');
        if (relative === MARKER) {
          const version = readWasmBundleSignature(pkgDir);
          res.setHeader('Content-Type', 'text/plain');
          if (!version) res.statusCode = 404;
          res.end(version ?? '');
          return;
        }
        // wasm-pack --target web glue is standalone ESM. Bypass Vite transforms
        // for both snapshots and pre-versioning installations on shared mounts.
        const match = /^(?:versions\/([a-f0-9]{64})\/)?(dojo_web\.js|dojo_web_bg\.wasm)$/.exec(relative);
        if (!match) return next();
        const file = path.join(pkgDir, relative);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const isWasm = relative.endsWith('.wasm');
        const compression = isWasm ? pickCompression(req.headers['accept-encoding']) : null;
        const encodingTag = compression ?? 'identity';
        if (match[1]) {
          const etag = `"${match[1]}-${match[2]}-${encodingTag}"`;
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('ETag', etag);
          if (req.headers['if-none-match'] === etag) {
            res.statusCode = 304;
            res.end();
            return;
          }
        }
        if (isWasm) res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Type', isWasm ? 'application/wasm' : 'text/javascript; charset=utf-8');
        if (isWasm && compression) {
          // The dev wasm is huge; compress on demand once per build and keep it in
          // memory so the browser downloads ~10MB instead of the raw bundle.
          let body: Buffer;
          try {
            body = readCompressedWasm(file, stat, compression);
          } catch (error) {
            next(error);
            return;
          }
          res.setHeader('Content-Encoding', compression);
          res.setHeader('Content-Length', body.length);
          // Lets the fetch progress bar keep counting decoded bytes.
          res.setHeader('X-Dojo-Wasm-Raw-Length', String(stat.size));
          if (req.method === 'HEAD') res.end();
          else res.end(body);
          return;
        }
        res.setHeader('Content-Length', stat.size);
        if (req.method === 'HEAD') res.end();
        else pipeline(fs.createReadStream(file), res, () => { /* pipeline closes both ends on disconnect */ });
      });

      const marker = path.join(pkgDir, MARKER);
      const markerKey = normalizePathKey(marker);
      let lastVersion = readWasmBundleSignature(pkgDir);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const schedule = () => {
        clearTimeout(timer);
        const deadline = Date.now() + maxWaitMs;
        const check = () => {
          const version = readWasmBundleSignature(pkgDir);
          if (!version && Date.now() < deadline) timer = setTimeout(check, retryMs);
          if (!version || version === lastVersion) return;
          lastVersion = version;
          sendFullReload(server);
        };
        timer = setTimeout(check, settleMs);
      };
      const onFsEvent = (file: string) => {
        if (normalizePathKey(file) === markerKey) schedule();
      };
      const events = ['add', 'change', 'unlink'] as const;
      for (const event of events) server.watcher.on(event, onFsEvent);
      fs.watchFile(marker, { interval: SHARED_MOUNT_POLL_MS, persistent: false }, schedule);
      const cleanup = () => {
        clearTimeout(timer);
        fs.unwatchFile(marker, schedule);
        for (const event of events) server.watcher.off(event, onFsEvent);
      };
      detachWatcher = cleanup;
      server.httpServer?.once('close', cleanup);
    },
    closeWatcher() {
      detachWatcher?.();
      detachWatcher = null;
    },
    handleHotUpdate(ctx) {
      const key = normalizePathKey(ctx.file);
      if (!key.startsWith(pkgPrefix) && key !== kernel) return;
      for (const mod of ctx.modules) ctx.server.moduleGraph.invalidateModule(mod);
      if (key === kernel) sendFullReload(ctx.server);
      // Never start a second Bevy/WebGPU device via partial HMR.
      return [];
    },
  };
}
