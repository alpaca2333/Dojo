import fs from 'node:fs';
import path from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';

export interface DojoWasmHmrPluginOptions {
  /** Time (ms) both dojo_web.js and dojo_web_bg.wasm must remain unchanged before triggering full-reload. */
  settleMs?: number;
  /** Retry interval (ms) while waiting for mid-build WASM outputs to become valid. */
  retryMs?: number;
  /** Maximum time (ms) to keep waiting for an incomplete build before giving up. */
  maxWaitMs?: number;
}

const RUNTIME_PKG_FILES = new Set(['dojo_web.js', 'dojo_web_bg.wasm']);
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

function normalizePathKey(filePath: string): string {
  const posix = path.resolve(filePath).split(path.sep).join('/');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function sendFullReload(server: ViteDevServer): void {
  const channel = server.hot ?? server.ws;
  channel.send({ type: 'full-reload', path: '*' });
}

/**
 * Verifies that `dojo_web.js` and `dojo_web_bg.wasm` both exist, are non-empty, and contain
 * valid headers/exports, returning a stable signature string or `null` if incomplete.
 */
export function readWasmBundleSignature(pkgDir: string): string | null {
  const jsPath = path.join(pkgDir, 'dojo_web.js');
  const wasmPath = path.join(pkgDir, 'dojo_web_bg.wasm');

  const jsStat = fs.statSync(jsPath, { throwIfNoEntry: false });
  const wasmStat = fs.statSync(wasmPath, { throwIfNoEntry: false });
  if (!jsStat?.isFile() || jsStat.size === 0 || !wasmStat?.isFile() || wasmStat.size < 8) {
    return null;
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(wasmPath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead < 4 || !header.equals(WASM_MAGIC)) {
      return null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }

  try {
    const jsText = fs.readFileSync(jsPath, 'utf8');
    if (!jsText.includes('dojo_wasm_start')) {
      return null;
    }
  } catch {
    return null;
  }

  return `${jsStat.size}:${Math.trunc(jsStat.mtimeMs)}:${wasmStat.size}:${Math.trunc(wasmStat.mtimeMs)}`;
}

/**
 * Prevents Vite partial HMR / React Fast Refresh from ever spinning up a second Bevy/WebGPU
 * `GPUDevice` on the active `<canvas>` when `src/engine/wasm/pkg/**` or the WASM runtime bridge
 * modules change in dev mode.
 *
 * - Blocks HMR propagation for `src/engine/wasm/pkg/**`, invalidates cached module transforms,
 *   waits for both `dojo_web.js` and `dojo_web_bg.wasm` to be valid and settled, then triggers
 *   a single clean `full-reload`.
 * - Forces `full-reload` when `NativeWasmRuntimeBridge.ts` or `useNativeWasmViewport.ts` changes.
 * - Serves `src/engine/wasm/pkg/**` with `Cache-Control: no-store` in dev so reloads never mix
 *   a newly rebuilt JS glue module with a browser-cached WASM binary.
 */
export function dojoWasmHmrPlugin(options: DojoWasmHmrPluginOptions = {}): Plugin {
  const settleMs = options.settleMs ?? 350;
  const retryMs = options.retryMs ?? 400;
  const maxWaitMs = options.maxWaitMs ?? 90_000;

  let wasmPkgDir = '';
  let wasmPkgPrefix = '';
  let fullReloadFiles = new Set<string>();

  let lastReloadedSignature: string | null = null;
  let observedSignature: string | null = null;
  let pendingSince: number | null = null;
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  let detachWatcher: (() => void) | null = null;

  const clearPendingTimer = () => {
    if (reloadTimer !== null) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
  };

  const isInsideWasmPkg = (filePath: string): boolean => {
    if (!wasmPkgPrefix) return false;
    return normalizePathKey(filePath).startsWith(wasmPkgPrefix);
  };

  const isRuntimePkgFile = (filePath: string): boolean => {
    if (!isInsideWasmPkg(filePath)) return false;
    const name = path.basename(filePath);
    if (name.startsWith('.') || name.endsWith('.tmp')) return false;
    return RUNTIME_PKG_FILES.has(name);
  };

  const invalidateWasmPkgModules = (server: ViteDevServer): void => {
    for (const [fileKey, mods] of server.moduleGraph.fileToModulesMap.entries()) {
      if (isInsideWasmPkg(fileKey)) {
        for (const mod of mods) {
          server.moduleGraph.invalidateModule(mod);
        }
      }
    }
  };

  const scheduleWasmFullReload = (server: ViteDevServer): void => {
    if (pendingSince === null) {
      pendingSince = Date.now();
    }
    observedSignature = null;
    clearPendingTimer();

    const pollAndReload = () => {
      reloadTimer = null;
      const sig = readWasmBundleSignature(wasmPkgDir);
      if (!sig) {
        if (pendingSince !== null && Date.now() - pendingSince < maxWaitMs) {
          reloadTimer = setTimeout(pollAndReload, retryMs);
        } else {
          pendingSince = null;
          observedSignature = null;
        }
        return;
      }

      if (sig !== observedSignature) {
        observedSignature = sig;
        reloadTimer = setTimeout(pollAndReload, settleMs);
        return;
      }

      pendingSince = null;
      observedSignature = null;
      if (sig === lastReloadedSignature) {
        return;
      }

      lastReloadedSignature = sig;
      invalidateWasmPkgModules(server);
      sendFullReload(server);
    };

    reloadTimer = setTimeout(pollAndReload, settleMs);
  };

  return {
    name: 'dojo-wasm-hmr-guard',
    apply: 'serve',

    configResolved(config) {
      wasmPkgDir = path.resolve(config.root, 'src/engine/wasm/pkg');
      wasmPkgPrefix = `${normalizePathKey(wasmPkgDir).replace(/\/+$/, '')}/`;
      fullReloadFiles = new Set([
        normalizePathKey(path.resolve(config.root, 'src/engine/runtime/NativeWasmRuntimeBridge.ts')),
        normalizePathKey(path.resolve(config.root, 'src/ui/viewport/useNativeWasmViewport.ts')),
      ]);
    },

    configureServer(server) {
      lastReloadedSignature = readWasmBundleSignature(wasmPkgDir);

      // Never let browser HTTP cache mix stale dojo_web_bg.wasm with freshly rebuilt dojo_web.js.
      const basePrefix = server.config.base.replace(/\/+$/, '');
      const wasmUrlPrefix = `${basePrefix}/src/engine/wasm/pkg/`;
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? '';
        const pathname = rawUrl.split('?', 1)[0];
        if (pathname.startsWith(wasmUrlPrefix)) {
          res.setHeader('Cache-Control', 'no-store');
          const origSetHeader = res.setHeader.bind(res);
          res.setHeader = ((name: string, value: number | string | readonly string[]) => {
            if (name.toLowerCase() === 'cache-control') {
              return origSetHeader(name, 'no-store');
            }
            return origSetHeader(name, value);
          }) as typeof res.setHeader;
        }
        next();
      });

      const onFsEvent = (filePath: string) => {
        if (!isRuntimePkgFile(filePath)) return;
        invalidateWasmPkgModules(server);
        scheduleWasmFullReload(server);
      };

      server.watcher.on('add', onFsEvent);
      server.watcher.on('change', onFsEvent);
      server.watcher.on('unlink', onFsEvent);

      const cleanup = () => {
        clearPendingTimer();
        server.watcher.off('add', onFsEvent);
        server.watcher.off('change', onFsEvent);
        server.watcher.off('unlink', onFsEvent);
      };
      detachWatcher = cleanup;
      server.httpServer?.once('close', cleanup);
    },

    closeWatcher() {
      detachWatcher?.();
      detachWatcher = null;
    },

    handleHotUpdate(ctx) {
      if (isInsideWasmPkg(ctx.file)) {
        for (const mod of ctx.modules) {
          ctx.server.moduleGraph.invalidateModule(mod);
        }
        invalidateWasmPkgModules(ctx.server);
        if (isRuntimePkgFile(ctx.file)) {
          scheduleWasmFullReload(ctx.server);
        }
        // Never allow partial HMR / React Fast Refresh for WASM build artifacts.
        return [];
      }

      if (fullReloadFiles.has(normalizePathKey(ctx.file))) {
        for (const mod of ctx.modules) {
          ctx.server.moduleGraph.invalidateModule(mod);
        }
        sendFullReload(ctx.server);
        // Never re-evaluate the WASM host bridge or viewport boot hook in-place.
        return [];
      }

      return undefined;
    },
  };
}
