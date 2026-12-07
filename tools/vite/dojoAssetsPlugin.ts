import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { transformWithEsbuild, type Plugin } from 'vite';
import ts from 'typescript';

export interface ScannedAssetEntry {
  path: string;
  dir: string;
  name: string;
  fileName: string;
  ext: string;
  kind:
    | 'scene'
    | 'prefab'
    | 'script'
    | 'model'
    | 'animation'
    | 'pose_schema'
    | 'motion_db'
    | 'normalization_set'
    | 'motion_chooser'
    | 'anim_blueprint'
    | 'vfx';
  size: number;
  mtimeMs: number;
  metaPath?: string;
  thumbnailPath?: string;
}

export interface TsDiagnosticItem {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 'error' | 'warning';
  code: number;
  message: string;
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
  if (lower.endsWith('.ts')) return 'text/typescript; charset=utf-8';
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
        if (lower.endsWith('.dscene.json')) {
          kind = 'scene';
          ext = '.dscene.json';
        } else if (lower.endsWith('.dprefab.json')) {
          kind = 'prefab';
          ext = '.dprefab.json';
        } else if (lower.endsWith('.ts') && !lower.endsWith('.d.ts')) {
          kind = 'script';
          ext = '.ts';
        } else if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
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
        } else if (lower.endsWith('.dvfx.json')) {
          kind = 'vfx';
          ext = '.dvfx.json';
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

function patchSceneAssetReferences(
  rootDir: string,
  oldRelPath: string,
  newRelPath: string,
): number {
  const lower = oldRelPath.toLowerCase();
  const isScript = lower.endsWith('.ts');
  const isPrefab = lower.endsWith('.dprefab.json');
  if (!isScript && !isPrefab) return 0;

  let patchedCount = 0;
  const walkAndPatch = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name.startsWith('.')) continue;
      const abs = path.join(dir, d.name);
      if (d.isDirectory()) {
        walkAndPatch(abs);
      } else if (
        d.isFile() &&
        (d.name.endsWith('.dscene.json') || d.name.endsWith('.dprefab.json'))
      ) {
        try {
          const rawText = fs.readFileSync(abs, 'utf8');
          if (!rawText.includes(oldRelPath)) continue;
          const doc = JSON.parse(rawText) as {
            entities?: Array<{
              prefab?: string;
              overrides?: {
                self?: { components?: Record<string, unknown> };
                children?: Record<string, { components?: Record<string, unknown> }>;
              };
              components?: Array<{
                type?: string;
                script?: string;
                props?: Record<string, unknown>;
              }>;
            }>;
          };
          let dirty = false;
          for (const e of doc.entities ?? []) {
            if (isPrefab && e.prefab === oldRelPath) {
              e.prefab = newRelPath;
              dirty = true;
            }
            for (const c of e.components ?? []) {
              if (isScript && c.script === oldRelPath) {
                c.script = newRelPath;
                dirty = true;
              }
              if (c.props) {
                for (const [k, v] of Object.entries(c.props)) {
                  if (v === oldRelPath) {
                    c.props[k] = newRelPath;
                    dirty = true;
                  }
                }
              }
            }
            if (isScript && e.overrides?.self?.components && oldRelPath in e.overrides.self.components) {
              e.overrides.self.components[newRelPath] = e.overrides.self.components[oldRelPath];
              delete e.overrides.self.components[oldRelPath];
              dirty = true;
            }
            if (isScript && e.overrides?.children) {
              for (const childPatch of Object.values(e.overrides.children)) {
                if (childPatch.components && oldRelPath in childPatch.components) {
                  childPatch.components[newRelPath] = childPatch.components[oldRelPath];
                  delete childPatch.components[oldRelPath];
                  dirty = true;
                }
              }
            }
          }
          if (dirty) {
            fs.writeFileSync(abs, JSON.stringify(doc, null, 2) + '\n', 'utf8');
            patchedCount++;
          }
        } catch {
          // Ignore malformed JSON files during rename patch
        }
      }
    }
  };
  walkAndPatch(rootDir);
  return patchedCount;
}

function runTsDiagnosticsForScript(
  projectRoot: string,
  targetAbsPath: string,
  content: string,
): TsDiagnosticItem[] {
  const normTarget = path.resolve(targetAbsPath);
  const tsconfigPath = path.join(projectRoot, 'tsconfig.json');
  let compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    baseUrl: projectRoot,
    paths: {
      'dojo/script': ['src/engine/scripting/sdk.ts'],
    },
  };

  if (fs.existsSync(tsconfigPath)) {
    const readRes = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (!readRes.error && readRes.config) {
      const parsed = ts.parseJsonConfigFileContent(
        readRes.config,
        ts.sys,
        projectRoot,
      );
      compilerOptions = {
        ...parsed.options,
        noEmit: true,
        skipLibCheck: true,
      };
    }
  }

  const host = ts.createCompilerHost(compilerOptions);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);

  const isTarget = (fileName: string) =>
    path.resolve(fileName).toLowerCase() === normTarget.toLowerCase();

  host.fileExists = (fileName) =>
    isTarget(fileName) ? true : origFileExists(fileName);
  host.readFile = (fileName) =>
    isTarget(fileName) ? content : origReadFile(fileName);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    if (isTarget(fileName)) {
      return ts.createSourceFile(fileName, content, languageVersion, true);
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };

  const program = ts.createProgram([normTarget], compilerOptions, host);
  const sf = program.getSourceFile(normTarget);
  if (!sf) return [];

  const rawDiags = [
    ...program.getSyntacticDiagnostics(sf),
    ...program.getSemanticDiagnostics(sf),
  ];

  const items: TsDiagnosticItem[] = [];
  for (const d of rawDiags) {
    const start = d.start ?? 0;
    const len = d.length ?? 1;
    const startPos = sf.getLineAndCharacterOfPosition(start);
    const endPos = sf.getLineAndCharacterOfPosition(start + len);
    items.push({
      line: startPos.line + 1,
      column: startPos.character + 1,
      endLine: endPos.line + 1,
      endColumn: endPos.character + 1,
      severity:
        d.category === ts.DiagnosticCategory.Warning ? 'warning' : 'error',
      code: d.code,
      message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
    });
  }
  return items;
}

interface ExternalIdeLaunch {
  ok: boolean;
  editor?: string;
  error?: string;
}

let externalIdeMissingLogged = false;

/** 在 PATH 中查找可执行命令；找不到返回 null（不 spawn，避免 ENOENT 异步 error 事件）。 */
function resolveExternalIdeCommand(cmd: string): string | null {
  // Windows 交给 shell 解析，且 spawn 的 error 事件已有监听兜底。
  if (process.platform === 'win32') return cmd;
  const hasSeparator = cmd.includes('/');
  const dirs = hasSeparator ? [''] : (process.env.PATH ?? '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir && !hasSeparator) continue;
    const candidate = dir ? path.join(dir, cmd) : cmd;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // 继续尝试下一个目录
    }
  }
  return null;
}

/**
 * 用外部 IDE 打开资产文件。
 *
 * 注意：`spawn` 对不存在的命令**不会同步抛错**，而是异步 emit `error`（ENOENT）。
 * 早期实现只包了 try/catch，导致未监听的 `error` 事件抛成未捕获异常，
 * 直接杀掉整个 Vite dev server。因此这里两层兜底：
 *   1. spawn 前在 PATH 中预检命令是否存在；
 *   2. spawn 后立刻挂 `error` 监听，仅告警，绝不让进程崩溃。
 * 可用 `DOJO_EXTERNAL_EDITOR` 覆盖默认候选（cursor / code）。
 */
function launchExternalIde(absPath: string, line?: number): ExternalIdeLaunch {
  const target = line && line > 0 ? `${absPath}:${line}` : absPath;
  const override = (process.env.DOJO_EXTERNAL_EDITOR ?? '').trim();
  const candidates: Array<{ cmd: string; args: string[] }> = override
    ? [{ cmd: override, args: ['-g', target] }]
    : [
        { cmd: 'cursor', args: ['-g', target] },
        { cmd: 'code', args: ['-g', target] },
      ];
  const tried: string[] = [];
  for (const c of candidates) {
    const resolved = resolveExternalIdeCommand(c.cmd);
    if (!resolved) {
      tried.push(`${c.cmd} (not found)`);
      continue;
    }
    tried.push(c.cmd);
    try {
      const child = spawn(resolved, c.args, {
        detached: true,
        stdio: 'ignore',
        shell: process.platform === 'win32',
      });
      child.on('error', (err) => {
        console.warn(
          `[dojo-assets] external IDE "${c.cmd}" failed to launch: ${err.message}`,
        );
      });
      child.unref();
      return { ok: true, editor: c.cmd };
    } catch (err) {
      console.warn(
        `[dojo-assets] external IDE "${c.cmd}" could not be spawned: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  if (!externalIdeMissingLogged) {
    externalIdeMissingLogged = true;
    console.warn(
      `[dojo-assets] no external IDE CLI available (tried: ${tried.join(
        ', ',
      )}). Set DOJO_EXTERNAL_EDITOR to override; external open will be disabled.`,
    );
  }
  return {
    ok: false,
    error: `No external IDE CLI available (tried: ${tried.join(', ')})`,
  };
}

function formatGameplaySyntaxError(err: unknown, relPath: string): string {
  const e = err as {
    errors?: Array<{
      text?: string;
      location?: { line?: number; column?: number; lineText?: string };
    }>;
    message?: string;
  };
  const first = e?.errors?.[0];
  if (first?.text) {
    const loc = first.location;
    if (loc && typeof loc.line === 'number') {
      const col = typeof loc.column === 'number' ? loc.column + 1 : 1;
      return `${relPath}:${loc.line}:${col}: ${first.text}`;
    }
    return `${relPath}: ${first.text}`;
  }
  return `${relPath}: ${e?.message ?? String(err)}`;
}

export function dojoAssetsPlugin(assetsDirName = 'assets'): Plugin {
  let projectRoot = '';
  let rootDir = '';
  let rootDirPrefixLower = '';
  let outDir = 'dist';
  let isServe = false;

  const isGameplayScriptFile = (rawId: string): boolean => {
    if (!rootDirPrefixLower) return false;
    const clean = rawId.split('?', 1)[0];
    if (!clean.toLowerCase().endsWith('.ts') || clean.toLowerCase().endsWith('.d.ts')) {
      return false;
    }
    const normalized = toPosix(path.resolve(clean)).toLowerCase();
    return normalized.startsWith(rootDirPrefixLower);
  };

  const isGameplayErrorPayload = (payload: unknown): boolean => {
    if (!payload || typeof payload !== 'object') return false;
    const p = payload as {
      type?: string;
      err?: { id?: string; loc?: { file?: string }; message?: string };
    };
    if (p.type !== 'error' || !p.err) return false;
    const candidates = [p.err.id, p.err.loc?.file];
    for (const c of candidates) {
      if (typeof c === 'string' && isGameplayScriptFile(c)) {
        return true;
      }
    }
    if (typeof p.err.message === 'string' && rootDirPrefixLower) {
      const msgLower = toPosix(p.err.message).toLowerCase();
      if (msgLower.includes(rootDirPrefixLower) || msgLower.includes('/assets/scripts/')) {
        return true;
      }
    }
    return false;
  };

  return {
    name: 'dojo-assets-plugin',
    enforce: 'pre',

    configResolved(config) {
      isServe = config.command === 'serve';
      projectRoot = config.root;
      rootDir = path.resolve(config.root, assetsDirName);
      rootDirPrefixLower = `${toPosix(rootDir).toLowerCase().replace(/\/+$/, '')}/`;
      outDir = path.resolve(config.root, config.build.outDir);
      if (!fs.existsSync(rootDir)) {
        fs.mkdirSync(rootDir, { recursive: true });
      }
    },

    handleHotUpdate(ctx) {
      if (!isGameplayScriptFile(ctx.file)) return;
      for (const mod of ctx.modules) {
        ctx.server.moduleGraph.invalidateModule(mod);
      }
      // Gameplay scripts hot-reload through Dojo's ScriptRegistry + SSE pipeline,
      // not Vite's full-page HMR / error overlay.
      return [];
    },

    async transform(code, id) {
      if (!isServe || !isGameplayScriptFile(id)) return null;
      const cleanId = id.split('?', 1)[0];
      try {
        await transformWithEsbuild(code, cleanId, { loader: 'ts' });
        return null;
      } catch (err) {
        const relPath = toPosix(path.relative(rootDir, cleanId));
        const msg = formatGameplaySyntaxError(err, relPath);
        // Return a valid ESM module that throws SyntaxError when ScriptRegistry imports it,
        // so Vite never pops its full-screen vite-error-overlay for user gameplay scripts.
        return {
          code: `throw new SyntaxError(${JSON.stringify(msg)});\n`,
          map: null,
        };
      }
    },

    configureServer(server) {
      // Suppress Vite's full-screen error overlay for user gameplay script errors
      // (e.g. broken imports / transform errors under assets/) while preserving
      // normal Vite error overlays for engine source code under src/.
      const patchChannel = (channel: { send?: (...args: unknown[]) => void } | undefined) => {
        if (!channel || typeof channel.send !== 'function') return;
        const origSend = channel.send.bind(channel);
        channel.send = (...args: unknown[]) => {
          if (args.length > 0 && isGameplayErrorPayload(args[0])) {
            return;
          }
          return origSend(...args);
        };
      };
      patchChannel(server.ws as unknown as { send?: (...args: unknown[]) => void });
      const hotChannel = (server as unknown as { hot?: { send?: (...args: unknown[]) => void } }).hot;
      if (hotChannel && hotChannel !== (server.ws as unknown)) {
        patchChannel(hotChannel);
      }

      const base = server.config.base;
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

      const isMiddlewareOnly = Boolean(server.config.server.middlewareMode);
      if (!isMiddlewareOnly) {
        try {
          watcher = fs.watch(rootDir, { recursive: true }, (_eventType, filename) => {
            scheduleBroadcast(typeof filename === 'string' ? filename : undefined);
          });
          watcher.on('error', () => {
            // Keep dev server alive if watcher encounters transient OS errors
          });
          watcher.unref?.();
        } catch {
          try {
            watcher = fs.watch(rootDir, (_eventType, filename) => {
              scheduleBroadcast(typeof filename === 'string' ? filename : undefined);
            });
            watcher.on('error', () => {});
            watcher.unref?.();
          } catch {
            watcher = null;
          }
        }
      }

      const heartbeatTimer = isMiddlewareOnly
        ? null
        : setInterval(() => {
            for (const client of Array.from(sseClients)) {
              try {
                client.write(': ping\n\n');
              } catch {
                sseClients.delete(client);
              }
            }
          }, 25000);
      heartbeatTimer?.unref?.();

      const cleanupResources = () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
        }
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
      };

      server.httpServer?.once('close', cleanupResources);
      const origClose = server.close.bind(server);
      server.close = async () => {
        cleanupResources();
        return origClose();
      };

      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? '';
        const parsed = new URL(rawUrl, 'http://localhost');
        // Strip base only for our route matching. Vite must see the original
        // URL when we pass through script modules and any other Vite requests.
        const pathname = base !== '/' && parsed.pathname.startsWith(base)
          ? `/${parsed.pathname.slice(base.length)}`
          : parsed.pathname;

        // Serve /assets/* directly in dev mode, EXCEPT TypeScript modules (.ts)
        // which must fall through to Vite's transform pipeline for ESM/HMR execution.
        if (pathname.startsWith('/assets/') && req.method === 'GET') {
          const rel = decodeURIComponent(pathname.slice('/assets/'.length));
          if (rel.toLowerCase().endsWith('.ts')) {
            next();
            return;
          }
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

            const fromRel = toPosix(path.relative(rootDir, fromAbs));
            const toRel = toPosix(path.relative(rootDir, toAbs));
            const fromMetaRel = getSiblingMetaRelPath(fromRel);
            const toMetaRel = getSiblingMetaRelPath(toRel);
            if (fromMetaRel && toMetaRel) {
              const fromMetaAbs = resolveInsideRoot(rootDir, fromMetaRel);
              const toMetaAbs = resolveInsideRoot(rootDir, toMetaRel);
              if (fromMetaAbs && toMetaAbs && fs.existsSync(fromMetaAbs)) {
                fs.renameSync(fromMetaAbs, toMetaAbs);
              }
            }

            const patchedScenes = patchSceneAssetReferences(
              rootDir,
              fromRel,
              toRel,
            );

            sendJson(res, 200, {
              ok: true,
              path: toRel,
              patchedScenes,
            });
            return;
          }

          if (
            pathname === '/__dojo_assets/ts-diagnostics' &&
            req.method === 'POST'
          ) {
            const body = JSON.parse(
              (await readBodyBuffer(req)).toString('utf8'),
            ) as { path?: string; content?: string };
            const abs = resolveInsideRoot(rootDir, body.path ?? '');
            if (!abs || abs === rootDir || !abs.toLowerCase().endsWith('.ts')) {
              sendJson(res, 400, { error: 'Invalid TypeScript asset path' });
              return;
            }
            const sourceText =
              typeof body.content === 'string'
                ? body.content
                : fs.existsSync(abs)
                  ? fs.readFileSync(abs, 'utf8')
                  : '';
            const diagnostics = runTsDiagnosticsForScript(
              projectRoot,
              abs,
              sourceText,
            );
            sendJson(res, 200, { diagnostics });
            return;
          }

          if (
            pathname === '/__dojo_assets/open-external' &&
            req.method === 'POST'
          ) {
            const body = JSON.parse(
              (await readBodyBuffer(req)).toString('utf8'),
            ) as { path?: string; line?: number };
            const abs = resolveInsideRoot(rootDir, body.path ?? '');
            if (!abs || abs === rootDir || !fs.existsSync(abs)) {
              sendJson(res, 400, { error: 'Asset not found' });
              return;
            }
            const result = launchExternalIde(abs, body.line);
            sendJson(res, 200, {
              ok: result.ok,
              editor: result.editor,
              error: result.error,
              path: abs,
            });
            return;
          }

          if (
            pathname === '/__dojo_assets/export-native' &&
            req.method === 'POST'
          ) {
            const body = JSON.parse(
              (await readBodyBuffer(req)).toString('utf8') || '{}',
            ) as { entry?: string; name?: string; outDir?: string };
            const entry = (body.entry || 'scenes/Playground.dscene.json')
              .replace(/\\/g, '/')
              .replace(/^\/+/, '');
            const appName = (body.name || 'DojoGame').replace(/[^a-zA-Z0-9_-]/g, '');
            const outRel = body.outDir || 'dist-native';

            const exeSuffix = process.platform === 'win32' ? '.exe' : '';
            const relCli = path.join(projectRoot, `target/release/dojo-cli${exeSuffix}`);
            const dbgCli = path.join(projectRoot, `target/debug/dojo-cli${exeSuffix}`);
            const usePrebuilt = fs.existsSync(relCli)
              ? relCli
              : fs.existsSync(dbgCli)
                ? dbgCli
                : null;

            const cmd = usePrebuilt ?? 'cargo';
            const args = usePrebuilt
              ? ['pack', '--entry', entry, '--out', outRel, '--name', appName]
              : [
                  'run',
                  '-p',
                  'dojo-cli',
                  '--',
                  'pack',
                  '--entry',
                  entry,
                  '--out',
                  outRel,
                  '--name',
                  appName,
                ];

            // Windows 使用 `;` 分隔 PATH，且 home 目录来自 USERPROFILE，不能直接拼 unix 风格前缀。
            const cargoHome =
              process.env.CARGO_HOME ??
              path.join(
                process.env.HOME ?? process.env.USERPROFILE ?? '',
                '.cargo',
              );
            const cargoBin = path.join(cargoHome, 'bin');
            const envPath = [
              ...(fs.existsSync(cargoBin) ? [cargoBin] : []),
              process.env.PATH ?? process.env.Path ?? '',
            ]
              .filter(Boolean)
              .join(path.delimiter);

            const proc = spawnSync(cmd, args, {
              cwd: projectRoot,
              encoding: 'utf8',
              // cargo 首次编译输出可达数百 KB，默认 1MB 上限会触发 ENOBUFS 让导出假失败。
              maxBuffer: 64 * 1024 * 1024,
              env: {
                ...process.env,
                PATH: envPath,
                Path: envPath,
              },
            });

            if (proc.error) {
              sendJson(res, 500, {
                ok: false,
                error: `${cmd} 启动失败：${proc.error.message}`,
              });
              return;
            }

            if (proc.status !== 0) {
              sendJson(res, 500, {
                ok: false,
                error: (proc.stderr || proc.stdout || 'Native export failed').trim(),
              });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              outDir: outRel,
              appName,
              binaryName:
                process.platform === 'win32' && !outRel.endsWith('.app')
                  ? `${appName}.exe`
                  : appName,
              output: (proc.stdout || '').trim(),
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
