import { dojoConsole } from '../ConsoleStore';
import type { DebugFlags } from '../DojoEngine';
import type { LFPStyleSettings } from '../render/LFPStyleSettings';
import type { EntityTransformDoc, SceneDocument } from '../scene/SceneTypes';
import {
  PickCandidate,
  PreviewActorTransformDoc,
  resolveRuntimeBackendFromUrl,
  RuntimeCommand,
  RuntimeEvent,
  TelemetrySlot,
  ViewportInputFrame,
} from './IDojoRuntimeBridge';

interface DojoWasmExports {
  default: (moduleOrPath?: unknown) => Promise<unknown>;
  dojo_wasm_version: () => string;
  dojo_wasm_gizmo_hit_test?: (ndcX: number, ndcY: number) => string;
  dojo_wasm_register_prefab: (relPath: string, docJson: string) => void;
  dojo_wasm_register_vfx?: (relPath: string, docJson: string) => void;
  dojo_wasm_register_danim?: (relPath: string, bytes: Uint8Array) => void;
  dojo_wasm_register_mm_chooser?: (relPath: string, json: string) => void;
  dojo_wasm_register_mm_database?: (relPath: string, json: string) => void;
  dojo_wasm_register_mm_norm_set?: (relPath: string, json: string) => void;
  dojo_wasm_register_mm_schema?: (relPath: string, json: string) => void;
  dojo_wasm_commit_mm_source?: (sourcePath: string) => void;
  dojo_wasm_send_command: (cmdJson: string) => void;
  dojo_wasm_set_input?: (inputJson: string) => void;
  dojo_wasm_resize: (width: number, height: number) => void;
  dojo_wasm_drain_events: () => string;
  dojo_wasm_read_telemetry: (out: Float32Array) => void;
  dojo_wasm_start: (canvasSelector: string, assetsBaseUrl: string) => void;
}

const DEFAULT_MOTION_CHOOSER_PATH =
  'motion/gasp_dense/CHT_GASP_Dense.dchooser.json';
const MOTION_FETCH_CONCURRENCY = 16;

interface ChooserJsonLike {
  fallbackDatabasePath?: string;
  tables?: Array<{
    rows?: Array<{
      output?: { type?: string; databasePath?: string };
    }>;
  }>;
}

interface DatabaseJsonLike {
  schemaPath?: string;
  normalizationSetPath?: string;
  assets?: Array<{
    animPath?: string;
    enabled?: boolean;
  }>;
}

interface NormSetJsonLike {
  databases?: string[];
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

interface PendingPickEntry {
  resolve: (candidates: PickCandidate[]) => void;
  timer: ReturnType<typeof setTimeout>;
}

const NATIVE_WGPU_CANVAS_ID = 'dojo-native-wgpu-canvas';
const MAX_PENDING_COMMANDS = 256;

function normalizeAssetRelPath(relPath: string): string {
  return relPath.trim().replace(/^\/+/, '').replace(/^assets\//, '');
}

/**
 * Collects unique normalized `.dvfx.json` paths referenced by `vfxPlayer` components in a scene/prefab document.
 */
export function extractSceneVfxPaths(doc: SceneDocument | null | undefined): string[] {
  if (!doc || !Array.isArray(doc.entities)) return [];
  const seen = new Set<string>();
  for (const entity of doc.entities) {
    if (!entity || !Array.isArray(entity.components)) continue;
    for (const comp of entity.components) {
      if (!comp || comp.type !== 'vfxPlayer') continue;
      const raw = typeof comp.props?.vfx === 'string' ? comp.props.vfx : '';
      const norm = normalizeAssetRelPath(raw);
      if (norm) seen.add(norm);
    }
  }
  return Array.from(seen);
}

let sharedNativeWasmHost: NativeWasmViewportHost | null = null;

export function isNativeWasmBackendEnabled(): boolean {
  return resolveRuntimeBackendFromUrl() === 'wgpu-native';
}

export function getSharedNativeWasmHost(): NativeWasmViewportHost | null {
  return sharedNativeWasmHost;
}

export function ensureSharedNativeWasmHost(): NativeWasmViewportHost | null {
  if (!isNativeWasmBackendEnabled()) return null;
  if (!sharedNativeWasmHost) {
    sharedNativeWasmHost = new NativeWasmViewportHost();
  }
  return sharedNativeWasmHost;
}

/**
 * Thin TypeScript bridge hosting the Rust/Bevy WebGPU WASM runtime (`crates/dojo-web`)
 * inside Dojo's existing React `ViewportPanel` without letting Bevy hijack DOM focus.
 */
export class NativeWasmViewportHost {
  private wasm: DojoWasmExports | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private activeHostEl: HTMLElement | null = null;
  private parkingContainer: HTMLDivElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private pollRafId = 0;
  private started = false;
  private disposed = false;
  private lastW = 0;
  private lastH = 0;
  private nextPickRequestId = 1;
  private readonly pendingCommands: RuntimeCommand[] = [];
  private readonly pendingPicks = new Map<number, PendingPickEntry>();
  private readonly pendingPrefabs = new Map<string, SceneDocument>();
  private readonly pendingVfxDocs = new Map<string, string>();
  private readonly registeredVfxPaths = new Set<string>();
  private readonly fetchingVfxPaths = new Set<string>();
  private locomotionPreloadStarted = false;
  private assetsBaseUrl = `${import.meta.env.BASE_URL}assets`;
  private readonly telemetryView = new Float32Array(TelemetrySlot.SlotCount);
  private readonly eventListeners = new Set<(ev: RuntimeEvent) => void>();

  private ensureParkingContainer(): HTMLDivElement {
    if (!this.parkingContainer) {
      const div = document.createElement('div');
      div.setAttribute('data-dojo-native-wgpu-parking', 'true');
      div.style.position = 'fixed';
      div.style.left = '-99999px';
      div.style.top = '-99999px';
      div.style.width = '960px';
      div.style.height = '540px';
      div.style.visibility = 'hidden';
      div.style.pointerEvents = 'none';
      div.style.overflow = 'hidden';
      document.body.appendChild(div);
      this.parkingContainer = div;
    } else if (!this.parkingContainer.isConnected && document.body) {
      document.body.appendChild(this.parkingContainer);
    }
    return this.parkingContainer;
  }

  private ensureCanvas(): HTMLCanvasElement {
    if (this.canvas) return this.canvas;
    const existing = document.getElementById(NATIVE_WGPU_CANVAS_ID);
    if (existing instanceof HTMLCanvasElement) {
      this.canvas = existing;
      return existing;
    }
    const canvas = document.createElement('canvas');
    canvas.id = NATIVE_WGPU_CANVAS_ID;
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.zIndex = '2';
    this.canvas = canvas;
    return canvas;
  }

  private resizeFromElement(el: HTMLElement | null): void {
    if (!el || !this.wasm || this.disposed) return;
    const rect = el.getBoundingClientRect();
    const w = Math.floor(rect.width);
    const h = Math.floor(rect.height);
    if (w < 2 || h < 2) return;
    if (w === this.lastW && h === this.lastH) return;
    this.lastW = w;
    this.lastH = h;
    this.wasm.dojo_wasm_resize(w, h);
  }

  public getCanvas(): HTMLCanvasElement | null {
    return this.canvas;
  }

  public attachToHost(hostEl: HTMLElement): void {
    if (this.disposed) return;
    this.activeHostEl = hostEl;
    const canvas = this.ensureCanvas();
    if (canvas.parentElement !== hostEl) {
      hostEl.appendChild(canvas);
    }
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.display = 'block';
    canvas.style.zIndex = '2';

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target !== this.activeHostEl) continue;
          const w = Math.floor(entry.contentRect.width);
          const h = Math.floor(entry.contentRect.height);
          if (w > 1 && h > 1 && this.wasm && !this.disposed) {
            if (w !== this.lastW || h !== this.lastH) {
              this.lastW = w;
              this.lastH = h;
              this.wasm.dojo_wasm_resize(w, h);
            }
          }
        }
      });
      this.resizeObserver.observe(hostEl);
    }

    this.lastW = 0;
    this.lastH = 0;
    this.resizeFromElement(hostEl);
  }

  public detachFromHost(hostEl: HTMLElement): void {
    if (this.activeHostEl === hostEl) {
      this.activeHostEl = null;
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
    }
    if (this.canvas && this.canvas.parentElement === hostEl) {
      this.ensureParkingContainer().appendChild(this.canvas);
    }
  }

  public async mount(
    hostEl: HTMLElement,
    options: {
      assetsBaseUrl?: string;
      initialScene?: SceneDocument | null;
      initialSessionId?: string;
      prefabs?: ReadonlyArray<{ path: string; doc: SceneDocument }>;
      vfxDocs?: ReadonlyArray<{ path: string; docJson: string }>;
    } = {},
  ): Promise<void> {
    if (this.disposed) return;

    this.attachToHost(hostEl);

    try {
      const mod = (await import('../wasm/pkg/dojo_web.js')) as unknown as DojoWasmExports;
      await mod.default();
      if (this.disposed) return;
      this.wasm = mod;
      const baseUrl = (options.assetsBaseUrl ?? this.assetsBaseUrl).replace(/\/+$/, '');
      this.assetsBaseUrl = baseUrl;

      if (options.prefabs) {
        for (const p of options.prefabs) {
          mod.dojo_wasm_register_prefab(p.path, JSON.stringify(p.doc));
        }
      }
      if (this.pendingPrefabs.size > 0) {
        for (const [pPath, pDoc] of this.pendingPrefabs) {
          mod.dojo_wasm_register_prefab(pPath, JSON.stringify(pDoc));
        }
        this.pendingPrefabs.clear();
      }
      if (options.vfxDocs && mod.dojo_wasm_register_vfx) {
        for (const v of options.vfxDocs) {
          const norm = normalizeAssetRelPath(v.path);
          mod.dojo_wasm_register_vfx(norm, v.docJson);
          this.registeredVfxPaths.add(norm);
        }
      }
      if (this.pendingVfxDocs.size > 0 && mod.dojo_wasm_register_vfx) {
        for (const [vPath, vJson] of this.pendingVfxDocs) {
          mod.dojo_wasm_register_vfx(vPath, vJson);
          this.registeredVfxPaths.add(vPath);
        }
        this.pendingVfxDocs.clear();
      }

      // Guarantee the canvas is connected in `document` before winit queries `#dojo-native-wgpu-canvas`
      const canvas = this.ensureCanvas();
      if (this.activeHostEl && this.activeHostEl.isConnected) {
        if (canvas.parentElement !== this.activeHostEl) {
          this.activeHostEl.appendChild(canvas);
        }
      } else if (!canvas.isConnected) {
        this.ensureParkingContainer().appendChild(canvas);
      }

      const sizeTarget =
        this.activeHostEl && this.activeHostEl.isConnected
          ? this.activeHostEl
          : hostEl;
      const rect = sizeTarget.getBoundingClientRect();
      if (rect.width > 1 && rect.height > 1) {
        this.lastW = Math.floor(rect.width);
        this.lastH = Math.floor(rect.height);
        mod.dojo_wasm_resize(this.lastW, this.lastH);
      }

      if (!this.started) {
        this.started = true;
        try {
          mod.dojo_wasm_start(`#${NATIVE_WGPU_CANVAS_ID}`, baseUrl);
        } catch (err) {
          // winit on web throws an intentional control-flow exception to hand off to requestAnimationFrame
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('Using exceptions for control flow')) {
            this.started = false;
            throw err;
          }
        }
      }

      // If a newer LoadScene command was already queued before boot finished, prefer it;
      // otherwise load the initial fallback scene before flushing queued commands.
      const hasQueuedScene = this.pendingCommands.some((c) => c.type === 'LoadScene');
      if (options.initialScene && !hasQueuedScene) {
        this.preloadSceneVfx(options.initialScene);
        this.sendCommandNow({
          type: 'LoadScene',
          sessionId: options.initialSessionId ?? 'default',
          doc: options.initialScene,
        });
      }

      if (this.pendingCommands.length > 0) {
        const queued = this.pendingCommands.splice(0, this.pendingCommands.length);
        for (const cmd of queued) {
          this.sendCommandNow(cmd);
        }
      }

      if (this.activeHostEl && this.activeHostEl.isConnected) {
        this.attachToHost(this.activeHostEl);
      }

      this.startPolling();
      this.preloadLocomotionAssets();
      dojoConsole.info(
        'engine',
        'NativeWasmViewportHost',
        `Mounted Rust/Bevy WebGPU WASM kernel v${mod.dojo_wasm_version()}`,
      );
    } catch (err) {
      dojoConsole.error(
        'engine',
        'NativeWasmViewportHost',
        `Failed to mount dojo-web WASM backend (run "npm run build:wasm"): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw err;
    }
  }

  private sendCommandNow(cmd: RuntimeCommand): void {
    if (!this.wasm || this.disposed) return;
    try {
      this.wasm.dojo_wasm_send_command(JSON.stringify(cmd));
    } catch (err) {
      dojoConsole.warn(
        'engine',
        'NativeWasmViewportHost',
        `RuntimeCommand failed (${cmd.type}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  public sendCommand(cmd: RuntimeCommand): void {
    if (this.disposed) return;
    if (cmd.type === 'LoadScene') {
      this.preloadSceneVfx(cmd.doc);
    } else if (cmd.type === 'EnterPlayMode') {
      this.preloadLocomotionAssets();
    }
    if (!this.wasm || !this.started) {
      if (this.pendingCommands.length >= MAX_PENDING_COMMANDS) {
        this.pendingCommands.shift();
      }
      this.pendingCommands.push(cmd);
      return;
    }
    this.sendCommandNow(cmd);
  }

  private emitLocalEvent(ev: RuntimeEvent): void {
    for (const fn of this.eventListeners) fn(ev);
  }

  private preloadLocomotionAssets(): void {
    if (this.locomotionPreloadStarted || typeof fetch !== 'function' || this.disposed) {
      return;
    }
    const wasm = this.wasm;
    if (
      !wasm?.dojo_wasm_register_danim ||
      !wasm?.dojo_wasm_register_mm_chooser ||
      !wasm?.dojo_wasm_register_mm_database ||
      !wasm?.dojo_wasm_register_mm_norm_set ||
      !wasm?.dojo_wasm_register_mm_schema ||
      !wasm?.dojo_wasm_commit_mm_source
    ) {
      return;
    }
    this.locomotionPreloadStarted = true;
    const base = this.assetsBaseUrl.replace(/\/+$/, '');

    void (async () => {
      try {
        this.emitLocalEvent({
          type: 'MotionMatchingProgress',
          phase: 'config',
          progress: 0.02,
          completed: 0,
          total: 35,
          loadedBytes: 0,
          label: '[1/4] Loading Config (CHT_GASP_Dense)',
        });

        // [1/4] Fetch Chooser -> 35 .dmm.json -> .dnorm.json -> 4 .dschema.json
        const chooserRes = await fetch(`${base}/${DEFAULT_MOTION_CHOOSER_PATH}`);
        if (!chooserRes.ok || this.disposed) return;
        const chooserJson = await chooserRes.text();
        if (this.disposed) return;
        wasm.dojo_wasm_register_mm_chooser?.(DEFAULT_MOTION_CHOOSER_PATH, chooserJson);

        const chooserDoc = JSON.parse(chooserJson) as ChooserJsonLike;
        const dbPathSet = new Set<string>();
        for (const table of chooserDoc.tables ?? []) {
          for (const row of table.rows ?? []) {
            if (row.output?.type === 'database' && row.output.databasePath) {
              dbPathSet.add(normalizeAssetRelPath(row.output.databasePath));
            }
          }
        }
        if (chooserDoc.fallbackDatabasePath) {
          dbPathSet.add(normalizeAssetRelPath(chooserDoc.fallbackDatabasePath));
        }

        const initialDbPaths = Array.from(dbPathSet);
        const normSetPaths = new Set<string>();
        const schemaPaths = new Set<string>();
        const animPathSet = new Set<string>();
        let loadedDbs = 0;

        await runWithConcurrency(initialDbPaths, MOTION_FETCH_CONCURRENCY, async (dbPath) => {
          if (this.disposed) return;
          const res = await fetch(`${base}/${dbPath}`);
          if (!res.ok || this.disposed) return;
          const text = await res.text();
          if (this.disposed) return;
          wasm.dojo_wasm_register_mm_database?.(dbPath, text);
          const dbDoc = JSON.parse(text) as DatabaseJsonLike;
          if (dbDoc.schemaPath) schemaPaths.add(normalizeAssetRelPath(dbDoc.schemaPath));
          if (dbDoc.normalizationSetPath) {
            normSetPaths.add(normalizeAssetRelPath(dbDoc.normalizationSetPath));
          }
          for (const a of dbDoc.assets ?? []) {
            if (a.enabled !== false && a.animPath) {
              animPathSet.add(normalizeAssetRelPath(a.animPath));
            }
          }
          loadedDbs++;
        });

        // Fetch NormalizationSet(s) and any additional referenced DBs
        const extraDbPaths: string[] = [];
        for (const normPath of normSetPaths) {
          if (this.disposed) return;
          const res = await fetch(`${base}/${normPath}`);
          if (!res.ok || this.disposed) return;
          const text = await res.text();
          if (this.disposed) return;
          wasm.dojo_wasm_register_mm_norm_set?.(normPath, text);
          const normDoc = JSON.parse(text) as NormSetJsonLike;
          for (const p of normDoc.databases ?? []) {
            const np = normalizeAssetRelPath(p);
            if (np && !dbPathSet.has(np)) {
              dbPathSet.add(np);
              extraDbPaths.push(np);
            }
          }
        }
        if (extraDbPaths.length > 0) {
          await runWithConcurrency(extraDbPaths, MOTION_FETCH_CONCURRENCY, async (dbPath) => {
            if (this.disposed) return;
            const res = await fetch(`${base}/${dbPath}`);
            if (!res.ok || this.disposed) return;
            const text = await res.text();
            if (this.disposed) return;
            wasm.dojo_wasm_register_mm_database?.(dbPath, text);
            const dbDoc = JSON.parse(text) as DatabaseJsonLike;
            if (dbDoc.schemaPath) schemaPaths.add(normalizeAssetRelPath(dbDoc.schemaPath));
            for (const a of dbDoc.assets ?? []) {
              if (a.enabled !== false && a.animPath) {
                animPathSet.add(normalizeAssetRelPath(a.animPath));
              }
            }
            loadedDbs++;
          });
        }

        // Fetch all 4 unique PoseSearchSchemas
        await runWithConcurrency(Array.from(schemaPaths), MOTION_FETCH_CONCURRENCY, async (sp) => {
          if (this.disposed) return;
          const res = await fetch(`${base}/${sp}`);
          if (!res.ok || this.disposed) return;
          const text = await res.text();
          if (this.disposed) return;
          wasm.dojo_wasm_register_mm_schema?.(sp, text);
        });

        if (this.disposed) return;
        const uniqueClips = Array.from(animPathSet);
        const totalClips = uniqueClips.length;

        this.emitLocalEvent({
          type: 'MotionMatchingProgress',
          phase: 'downloading',
          progress: 0.08,
          completed: 0,
          total: totalClips,
          loadedBytes: 0,
          label: `[2/4] Downloading Clips 0/${totalClips}`,
        });

        // [2/4] Stream-fetch all 717 unique .danim clips with bounded concurrency (16)
        let completedClips = 0;
        let loadedBytes = 0;
        let lastProgressAt = 0;

        await runWithConcurrency(uniqueClips, MOTION_FETCH_CONCURRENCY, async (clipPath) => {
          if (this.disposed) return;
          const res = await fetch(`${base}/${clipPath}`);
          if (!res.ok || this.disposed) return;
          const buf = await res.arrayBuffer();
          if (this.disposed) return;
          const bytes = new Uint8Array(buf);
          wasm.dojo_wasm_register_danim?.(clipPath, bytes);
          completedClips++;
          loadedBytes += bytes.byteLength;
          const now = performance.now();
          if (completedClips === totalClips || now - lastProgressAt >= 80) {
            lastProgressAt = now;
            const mb = (loadedBytes / (1024 * 1024)).toFixed(1);
            const frac = completedClips / Math.max(1, totalClips);
            this.emitLocalEvent({
              type: 'MotionMatchingProgress',
              phase: 'downloading',
              progress: 0.08 + frac * 0.47,
              completed: completedClips,
              total: totalClips,
              loadedBytes,
              label: `[2/4] Downloading Clips ${completedClips}/${totalClips} (${mb} MB)`,
            });
          }
        });

        if (this.disposed) return;

        // [3/4] & [4/4] Commit Chooser bundle to Rust for frame-sliced PCA + KD-Tree build
        this.emitLocalEvent({
          type: 'MotionMatchingProgress',
          phase: 'extracting',
          progress: 0.55,
          completed: 0,
          total: loadedDbs,
          loadedBytes,
          label: `[3/4] Extracting Features 0/${loadedDbs} DBs`,
        });
        wasm.dojo_wasm_commit_mm_source?.(DEFAULT_MOTION_CHOOSER_PATH);
      } catch (err) {
        if (!this.disposed) {
          this.emitLocalEvent({
            type: 'MotionMatchingProgress',
            phase: 'error',
            progress: 0,
            completed: 0,
            total: 0,
            loadedBytes: 0,
            label: `Motion Matching load failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    })();
  }

  private preloadSceneVfx(doc: SceneDocument): void {
    if (typeof fetch !== 'function') return;
    const paths = extractSceneVfxPaths(doc);
    const base = this.assetsBaseUrl.replace(/\/+$/, '');
    for (const vfxPath of paths) {
      if (this.registeredVfxPaths.has(vfxPath) || this.fetchingVfxPaths.has(vfxPath)) {
        continue;
      }
      this.fetchingVfxPaths.add(vfxPath);
      void fetch(`${base}/${vfxPath}`)
        .then((res) => (res.ok ? res.text() : null))
        .then((docJson) => {
          if (docJson && !this.disposed) {
            this.registerVfx(vfxPath, docJson);
          }
        })
        .catch(() => {
          // ignore missing optional VFX asset
        })
        .finally(() => {
          this.fetchingVfxPaths.delete(vfxPath);
        });
    }
  }

  public setInput(frame: Partial<ViewportInputFrame>): void {
    if (!this.wasm?.dojo_wasm_set_input || this.disposed) return;
    try {
      this.wasm.dojo_wasm_set_input(JSON.stringify(frame));
    } catch {
      // ignore transient malformed frame
    }
  }

  public registerPrefab(relPath: string, doc: SceneDocument): void {
    if (this.disposed) return;
    if (!this.wasm) {
      this.pendingPrefabs.set(relPath, doc);
      return;
    }
    this.wasm.dojo_wasm_register_prefab(relPath, JSON.stringify(doc));
  }

  public registerVfx(relPath: string, docJson: string): void {
    if (this.disposed) return;
    const norm = normalizeAssetRelPath(relPath);
    if (!norm) return;
    if (!this.wasm?.dojo_wasm_register_vfx) {
      this.pendingVfxDocs.set(norm, docJson);
      return;
    }
    this.wasm.dojo_wasm_register_vfx(norm, docJson);
    this.registeredVfxPaths.add(norm);
  }

  public loadScene(sessionId: string, doc: SceneDocument): void {
    this.sendCommand({ type: 'LoadScene', sessionId, doc });
  }

  public setActiveViewport(target: 'edit' | 'pie' | 'preview', id: string): void {
    this.sendCommand({ type: 'SetActiveViewport', target, id });
  }

  public enterPlayMode(sessionId: string): void {
    this.sendCommand({ type: 'EnterPlayMode', sessionId });
  }

  public exitPlayMode(sessionId: string): void {
    this.sendCommand({ type: 'ExitPlayMode', sessionId });
  }

  public setPaused(paused: boolean): void {
    this.sendCommand({ type: 'SetPaused', paused });
  }

  public setTimeScale(scale: number): void {
    this.sendCommand({ type: 'SetTimeScale', scale });
  }

  public selectEntity(sessionId: string, entityId: string | null): void {
    this.sendCommand({ type: 'SelectEntity', sessionId, entityId });
  }

  public focusEntity(entityId: string): void {
    this.sendCommand({ type: 'FocusEntity', entityId });
  }

  public setGizmoMode(mode: 'select' | 'translate' | 'rotate' | 'scale'): void {
    this.sendCommand({ type: 'SetGizmoMode', mode });
  }

  public setGizmoSpace(space: 'world' | 'local'): void {
    this.sendCommand({ type: 'SetGizmoSpace', space });
  }

  public setGizmoSnap(enabled: boolean): void {
    this.sendCommand({ type: 'SetGizmoSnap', enabled });
  }

  public hitTestGizmo(ndcX: number, ndcY: number): string | null {
    if (this.disposed || !this.wasm?.dojo_wasm_gizmo_hit_test || !this.started) {
      return null;
    }
    const axis = this.wasm.dojo_wasm_gizmo_hit_test(ndcX, ndcY);
    return axis && axis.length > 0 ? axis : null;
  }

  public gizmoPointerHover(ndcX: number, ndcY: number): void {
    this.sendCommand({ type: 'GizmoPointerHover', ndcX, ndcY });
  }

  public gizmoPointerDown(ndcX: number, ndcY: number): void {
    this.sendCommand({ type: 'GizmoPointerDown', ndcX, ndcY });
  }

  public gizmoPointerMove(ndcX: number, ndcY: number): void {
    this.sendCommand({ type: 'GizmoPointerMove', ndcX, ndcY });
  }

  public gizmoPointerUp(): void {
    this.sendCommand({ type: 'GizmoPointerUp' });
  }

  public gizmoPointerCancel(): void {
    this.sendCommand({ type: 'GizmoPointerCancel' });
  }

  public setLfpStyle(settings: LFPStyleSettings): void {
    this.sendCommand({ type: 'SetLfpStyle', settings });
  }

  public setDebugFlags(flags: Partial<DebugFlags>): void {
    this.sendCommand({ type: 'SetDebugFlags', flags });
  }

  public applyEntityTransform(
    sessionId: string,
    entityId: string,
    transform: EntityTransformDoc,
  ): void {
    this.sendCommand({
      type: 'ApplyEntityTransform',
      sessionId,
      entityId,
      transform,
    });
  }

  public spawnPreview(ownerId: string, assetKind: string, assetPath: string): void {
    this.sendCommand({ type: 'SpawnPreview', ownerId, assetKind, assetPath });
  }

  public releasePreview(ownerId: string): void {
    this.sendCommand({ type: 'ReleasePreview', ownerId });
  }

  public seekPreview(ownerId: string, timeSec: number): void {
    this.sendCommand({ type: 'SeekPreview', ownerId, timeSec });
  }

  public setPreviewActors(ownerId: string, actors: PreviewActorTransformDoc[]): void {
    this.sendCommand({ type: 'SetPreviewActors', ownerId, actors });
  }

  public pickEntity(ndcX: number, ndcY: number, timeoutMs = 1500): Promise<PickCandidate[]> {
    if (this.disposed || !this.wasm || !this.started) {
      return Promise.resolve([]);
    }
    const requestId = this.nextPickRequestId++;
    return new Promise<PickCandidate[]>((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pendingPicks.get(requestId);
        if (entry) {
          this.pendingPicks.delete(requestId);
          entry.resolve([]);
        }
      }, timeoutMs);
      this.pendingPicks.set(requestId, { resolve, timer });
      this.sendCommandNow({ type: 'PickEntityAt', ndcX, ndcY, requestId });
    });
  }

  public orbit(deltaYaw: number, deltaPitch: number): void {
    this.sendCommand({ type: 'OrbitCamera', deltaYaw, deltaPitch });
  }

  public pan(deltaX: number, deltaY: number): void {
    this.sendCommand({ type: 'PanCamera', deltaX, deltaY });
  }

  public zoom(delta: number): void {
    this.sendCommand({ type: 'ZoomCamera', delta });
  }

  public resetCamera(): void {
    this.sendCommand({ type: 'ResetCamera' });
  }

  public readTelemetry(): Float32Array {
    if (this.wasm && !this.disposed) {
      this.wasm.dojo_wasm_read_telemetry(this.telemetryView);
    }
    return this.telemetryView;
  }

  public onEvent(listener: (ev: RuntimeEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private startPolling(): void {
    if (this.pollRafId) return;
    const tick = () => {
      if (this.disposed) return;
      if (this.wasm) {
        const raw = this.wasm.dojo_wasm_drain_events();
        if (raw && raw !== '[]') {
          try {
            const events = JSON.parse(raw) as RuntimeEvent[];
            for (const ev of events) {
              if (ev.type === 'PickResult') {
                const pending = this.pendingPicks.get(ev.requestId);
                if (pending) {
                  clearTimeout(pending.timer);
                  this.pendingPicks.delete(ev.requestId);
                  pending.resolve(ev.candidates);
                }
              } else if (ev.type === 'ConsoleLog') {
                const msg = ev.message;
                if (ev.level === 'error') {
                  dojoConsole.error('engine', ev.source, msg);
                } else if (ev.level === 'warn') {
                  dojoConsole.warn('engine', ev.source, msg);
                } else {
                  dojoConsole.info('engine', ev.source, msg);
                }
              }
              for (const fn of this.eventListeners) fn(ev);
            }
          } catch {
            // ignore malformed event batch
          }
        }
      }
      this.pollRafId = requestAnimationFrame(tick);
    };
    this.pollRafId = requestAnimationFrame(tick);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.pollRafId) {
      cancelAnimationFrame(this.pollRafId);
      this.pollRafId = 0;
    }
    for (const pending of this.pendingPicks.values()) {
      clearTimeout(pending.timer);
      pending.resolve([]);
    }
    this.pendingPicks.clear();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.activeHostEl = null;
    this.canvas?.remove();
    this.canvas = null;
    this.parkingContainer?.remove();
    this.parkingContainer = null;
    this.pendingCommands.length = 0;
    this.pendingPrefabs.clear();
    this.pendingVfxDocs.clear();
    this.registeredVfxPaths.clear();
    this.fetchingVfxPaths.clear();
    this.locomotionPreloadStarted = false;
    this.eventListeners.clear();
  }
}

export { NativeWasmViewportHost as NativeWasmRuntimeBridge };
