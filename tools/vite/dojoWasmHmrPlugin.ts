import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { Plugin, ViteDevServer } from 'vite';

export interface DojoWasmHmrPluginOptions {
  settleMs?: number;
  retryMs?: number;
  maxWaitMs?: number;
}

const MARKER = 'dojo_web.version';
const SHARED_MOUNT_POLL_MS = 1_000;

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
        if (match[1]) {
          const etag = `"${match[1]}-${match[2]}"`;
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('ETag', etag);
          if (req.headers['if-none-match'] === etag) {
            res.statusCode = 304;
            res.end();
            return;
          }
        }
        res.setHeader('Content-Type', relative.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/wasm');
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
