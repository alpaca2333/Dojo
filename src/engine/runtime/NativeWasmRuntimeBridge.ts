import { describeConsoleError, dojoConsole } from '../ConsoleStore';
import type { DebugFlags } from '../DojoEngine';
import type { LFPStyleSettings } from '../render/LFPStyleSettings';
import type { EntityTransformDoc, SceneDocument, Vec3Tuple } from '../scene/SceneTypes';
import { BrowserPieScripts } from './BrowserPieScripts';
import { checkWebGpuSupport, type WebGpuAdapterProvider } from './WebGpuSupport';
import {
  PickCandidate,
  AnimationPreviewClipDoc,
  PreviewActorClipDoc,
  resolveRuntimeBackendFromUrl,
  RuntimeCommand,
  RuntimeEvent,
  TelemetrySlot,
  ViewportInputFrame,
} from './IDojoRuntimeBridge';

interface DojoWasmExports {
  default: (options?: { module_or_path: Response }) => Promise<unknown>;
  dojo_wasm_version: () => string;
  dojo_wasm_set_error_reporter?: (report?: (source: string, message: string) => void) => void;
  dojo_wasm_gizmo_hit_test?: (ndcX: number, ndcY: number) => string;
  dojo_wasm_preload_asset_bytes?: (relPath: string, bytes: Uint8Array) => void;
  dojo_wasm_evict_preloaded_asset?: (relPath: string) => void;
  dojo_wasm_register_prefab: (relPath: string, docJson: string) => void;
  dojo_wasm_register_vfx?: (relPath: string, docJson: string) => void;
  dojo_wasm_register_danim?: (relPath: string, bytes: Uint8Array) => void;
  dojo_wasm_register_mm_chooser?: (relPath: string, json: string) => void;
  dojo_wasm_register_mm_database?: (relPath: string, json: string) => void;
  dojo_wasm_register_mm_norm_set?: (relPath: string, json: string) => void;
  dojo_wasm_register_mm_schema?: (relPath: string, json: string) => void;
  dojo_wasm_register_anim_blueprint?: (relPath: string, json: string) => void;
  dojo_wasm_commit_mm_source?: (sourcePath: string) => void;
  dojo_wasm_send_command: (cmdJson: string) => void;
  dojo_wasm_set_input?: (inputJson: string) => void;
  dojo_wasm_resize: (width: number, height: number) => void;
  dojo_wasm_drain_events: () => string;
  dojo_wasm_read_telemetry: (out: Float32Array) => void;
  dojo_wasm_start: (canvasSelector: string, assetsBaseUrl: string) => void;
}

const MOTION_FETCH_CONCURRENCY = 6;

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

type PickCommand = Extract<RuntimeCommand, { type: 'PickEntityAt' | 'PickSceneDropPoint' }>;
type PickResponse = Extract<RuntimeEvent, { type: 'PickResult' | 'SceneDropPointResult' }>;

interface PendingPickEntry {
  resolve: (response: PickResponse | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const NATIVE_WGPU_CANVAS_ID = 'dojo-native-wgpu-canvas';
const MAX_PENDING_COMMANDS = 256;

type WasmLoadProgress =
  | { phase: 'download'; fraction?: number }
  | { phase: 'compile' }
  | { phase: 'renderer' };

async function fetchWasmWithProgress(
  report: (progress: WasmLoadProgress) => void,
): Promise<Response> {
  const url = new URL('../wasm/pkg/dojo_web_bg.wasm', import.meta.url);
  const response = await fetch(url, import.meta.env?.DEV ? { cache: 'no-store' } : undefined);
  if (!response.ok) throw new Error(`WASM download failed (HTTP ${response.status})`);
  if (!response.body) return response;

  // Fetch yields decoded chunks; a compressed response's Content-Length is not comparable.
  const encoding = response.headers.get('Content-Encoding');
  const length = Number(response.headers.get('Content-Length'));
  const total = response.type === 'basic' && (!encoding || encoding === 'identity') && length > 0
    ? length
    : undefined;
  let loaded = 0;
  let lastPercent = 0;
  let lastUpdate = performance.now();
  if (total !== undefined) report({ phase: 'download', fraction: 0 });

  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (total !== undefined) {
        loaded += chunk.byteLength;
        const percent = Math.min(100, Math.floor(loaded * 100 / total));
        const now = performance.now();
        if (percent !== lastPercent && now - lastUpdate >= 80) {
          lastPercent = percent;
          lastUpdate = now;
          report({ phase: 'download', fraction: percent / 100 });
        }
      }
      controller.enqueue(chunk);
    },
    flush() {
      report({ phase: 'compile' });
    },
  }));
  // Forward the stream and MIME type so wasm-bindgen can keep compiling during download.
  const contentType = response.headers.get('Content-Type');
  return new Response(body, { headers: contentType ? { 'Content-Type': contentType } : undefined });
}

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

/**
 * Collects unique normalized `.dprefab.json` paths referenced directly by entities in a scene/prefab document.
 */
export function extractScenePrefabPaths(doc: SceneDocument | null | undefined): string[] {
  if (!doc || !Array.isArray(doc.entities)) return [];
  const seen = new Set<string>();
  for (const entity of doc.entities) {
    if (!entity || typeof entity.prefab !== 'string') continue;
    const norm = normalizeAssetRelPath(entity.prefab);
    if (norm) seen.add(norm);
  }
  return Array.from(seen);
}

/**
 * Collects unique normalized `.glb`/`.gltf` model paths referenced by `modelMesh` components in a scene/prefab document.
 */
export function extractSceneModelPaths(doc: SceneDocument | null | undefined): string[] {
  if (!doc || !Array.isArray(doc.entities)) return [];
  const seen = new Set<string>();
  for (const entity of doc.entities) {
    if (!entity || !Array.isArray(entity.components)) continue;
    for (const comp of entity.components) {
      if (!comp || comp.type !== 'modelMesh') continue;
      const props = comp.props;
      if (!props) continue;
      const raw =
        (typeof props.asset === 'string' && props.asset) ||
        (typeof props.modelPath === 'string' && props.modelPath) ||
        (typeof props.path === 'string' && props.path) ||
        (typeof props.model === 'string' && props.model) ||
        '';
      const norm = normalizeAssetRelPath(raw);
      if (norm) seen.add(norm);
    }
  }
  return Array.from(seen);
}

const NATIVE_WASM_GLOBAL_STATE_KEY = Symbol.for('dojo.nativeWasmRuntimeState');

interface BrowserNativeWasmState {
  host: NativeWasmViewportHost | null;
  bootPromise: Promise<void> | null;
  booting: boolean;
  started: boolean;
  reloading: boolean;
}

function isBrowserRuntime(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function getBrowserWasmState(): BrowserNativeWasmState | null {
  if (!isBrowserRuntime()) return null;
  const store = globalThis as Record<PropertyKey, unknown>;
  let state = store[NATIVE_WASM_GLOBAL_STATE_KEY] as BrowserNativeWasmState | undefined;
  if (!state) {
    state = {
      host: null,
      bootPromise: null,
      booting: false,
      started: false,
      reloading: false,
    };
    store[NATIVE_WASM_GLOBAL_STATE_KEY] = state;
  }
  return state;
}

export function triggerNativeWasmFullReload(reason: string): void {
  const state = getBrowserWasmState();
  if (!state || state.reloading) return;
  state.reloading = true;
  dojoConsole.info('wasm', 'NativeWasmViewportHost', `${reason}; reloading page cleanly.`);
  window.location.reload();
}

export function getSharedWasmBootPromise(): Promise<void> | null {
  return getBrowserWasmState()?.bootPromise ?? null;
}

export function setSharedWasmBootPromise(promise: Promise<void> | null): void {
  const state = getBrowserWasmState();
  if (state) state.bootPromise = promise;
}

let sharedNativeWasmHost: NativeWasmViewportHost | null = null;

export function isNativeWasmBackendEnabled(): boolean {
  return resolveRuntimeBackendFromUrl() === 'wgpu-native';
}

export function getSharedNativeWasmHost(): NativeWasmViewportHost | null {
  return sharedNativeWasmHost ?? getBrowserWasmState()?.host ?? null;
}

export function ensureSharedNativeWasmHost(): NativeWasmViewportHost | null {
  if (!isNativeWasmBackendEnabled()) return null;
  const browserState = getBrowserWasmState();
  if (!sharedNativeWasmHost) {
    if (browserState?.host) {
      sharedNativeWasmHost = browserState.host;
    } else {
      sharedNativeWasmHost = new NativeWasmViewportHost();
      if (browserState) {
        browserState.host = sharedNativeWasmHost;
      }
    }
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
  private mountPromise: Promise<void> | null = null;
  private started = false;
  private disposed = false;
  private lastW = 0;
  private lastH = 0;
  private nextPickRequestId = 1;
  private nextScriptRunId = 1;
  private pieScriptRun: { id: number; sessionId: string; host?: BrowserPieScripts } | null = null;
  private readonly pendingCommands: RuntimeCommand[] = [];
  private readonly pendingPicks = new Map<number, PendingPickEntry>();
  private readonly pendingPrefabs = new Map<string, SceneDocument>();
  private readonly registeredPrefabJsons = new Map<string, string>();
  private readonly pendingVfxDocs = new Map<string, string>();
  private readonly registeredVfxPaths = new Set<string>();
  private readonly fetchingVfxPaths = new Set<string>();
  private readonly pendingAssetBytes = new Map<string, Uint8Array>();
  private readonly preloadedAssetPaths = new Set<string>();
  private readonly fetchingModelPaths = new Set<string>();
  private lastLoadedSceneKey: string | null = null;
  private motionLoadGeneration = 0;
  private loadingMotionSource: string | null = null;
  private pendingMotionSource: string | null = null;
  private motionLoadAbort: AbortController | null = null;
  private readonly loadedMotionSources = new Set<string>();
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
      preloadedAssets?: ReadonlyArray<{ path: string; bytes: Uint8Array }>;
      /**
       * Optional promise resolving initial scene, prefabs, VFX docs, and prefetched model bytes
       * IN PARALLEL with WASM download and streaming compilation.
       */
      prepareAssets?: Promise<{
        initialScene?: SceneDocument | null;
        initialSessionId?: string;
        prefabs?: ReadonlyArray<{ path: string; doc: SceneDocument }>;
        vfxDocs?: ReadonlyArray<{ path: string; docJson: string }>;
        preloadedAssets?: ReadonlyArray<{ path: string; bytes: Uint8Array }>;
      }>;
      onLoadProgress?: (progress: WasmLoadProgress) => void;
      onRendererError?: (source: string, message: string) => void;
    } = {},
  ): Promise<void> {
    if (this.disposed) return;

    this.attachToHost(hostEl);
    if (this.started) return;
    if (this.mountPromise) return this.mountPromise;

    const browserState = getBrowserWasmState();
    if (browserState) {
      if (browserState.reloading) {
        return new Promise<void>(() => {});
      }
      // Bevy/winit WASM owns a process-lifetime WebGPU GPUDevice bound to #dojo-native-wgpu-canvas.
      // Never allow a second instance to configure a new Device onto the same canvas.
      if ((browserState.booting || browserState.started) && browserState.host && browserState.host !== this) {
        triggerNativeWasmFullReload(
          'Detected a duplicate WebGPU WASM mount while a Bevy runtime is already active on this page',
        );
        return new Promise<void>(() => {});
      }
      browserState.host = this;
      browserState.booting = true;
    }

    const run = (async () => {
    try {
      let lastPhase: WasmLoadProgress['phase'] | undefined;
      const report = (progress: WasmLoadProgress) => {
        // Keep the Console useful without logging every streamed download chunk.
        if (progress.phase !== lastPhase) {
          lastPhase = progress.phase;
          const message = {
            download: 'Loading WASM…',
            compile: 'Compiling WASM…',
            renderer: 'Starting WebGPU…',
          }[progress.phase];
          dojoConsole.info('wasm', 'NativeWasmViewportHost', message);
        }
        options.onLoadProgress?.(progress);
      };
      dojoConsole.info('wasm', 'NativeWasmViewportHost', 'Checking WebGPU support…');
      await checkWebGpuSupport(globalThis.isSecureContext,
        (navigator as Navigator & { gpu?: WebGpuAdapterProvider }).gpu);
      if (this.disposed || browserState?.reloading) return;
      report({ phase: 'download' });
      const mod = (await import('../wasm/pkg/dojo_web.js')) as unknown as DojoWasmExports;
      if (!this.wasm) {
        await mod.default({ module_or_path: await fetchWasmWithProgress(report) });
      } else {
        await mod.default();
      }
      if (this.disposed || browserState?.reloading) return;

      const prepared = options.prepareAssets ? await options.prepareAssets : undefined;
      if (this.disposed || browserState?.reloading) return;

      report({ phase: 'renderer' });
      this.wasm = mod;
      const rendererErrors = new Set<string>();
      mod.dojo_wasm_set_error_reporter?.((source, message) => {
        const key = `[${source}] ${message}`;
        if (rendererErrors.size >= 5 || rendererErrors.has(key)) return;
        rendererErrors.add(key);
        dojoConsole.error('wasm', source, message);
        options.onRendererError?.(source, message);
      });
      const baseUrl = (options.assetsBaseUrl ?? this.assetsBaseUrl).replace(/\/+$/, '');
      this.assetsBaseUrl = baseUrl;

      const initialPrefabs = [...(options.prefabs ?? []), ...(prepared?.prefabs ?? [])];
      for (const p of initialPrefabs) {
        const norm = normalizeAssetRelPath(p.path);
        const json = JSON.stringify(p.doc);
        if (norm && this.registeredPrefabJsons.get(norm) !== json) {
          mod.dojo_wasm_register_prefab(norm, json);
          this.registeredPrefabJsons.set(norm, json);
        }
      }
      if (this.pendingPrefabs.size > 0) {
        for (const [pPath, pDoc] of this.pendingPrefabs) {
          const norm = normalizeAssetRelPath(pPath);
          const json = JSON.stringify(pDoc);
          if (norm && this.registeredPrefabJsons.get(norm) !== json) {
            mod.dojo_wasm_register_prefab(norm, json);
            this.registeredPrefabJsons.set(norm, json);
          }
        }
        this.pendingPrefabs.clear();
      }
      const initialVfxDocs = [...(options.vfxDocs ?? []), ...(prepared?.vfxDocs ?? [])];
      if (initialVfxDocs.length > 0 && mod.dojo_wasm_register_vfx) {
        for (const v of initialVfxDocs) {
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
      const initialPreloadedAssets = [
        ...(options.preloadedAssets ?? []),
        ...(prepared?.preloadedAssets ?? []),
      ];
      if (mod.dojo_wasm_preload_asset_bytes) {
        for (const asset of initialPreloadedAssets) {
          const norm = normalizeAssetRelPath(asset.path);
          if (!norm || asset.bytes.byteLength === 0) continue;
          mod.dojo_wasm_preload_asset_bytes(norm, asset.bytes);
          this.preloadedAssetPaths.add(norm);
        }
        if (this.pendingAssetBytes.size > 0) {
          for (const [aPath, aBytes] of this.pendingAssetBytes) {
            mod.dojo_wasm_preload_asset_bytes(aPath, aBytes);
            this.preloadedAssetPaths.add(aPath);
          }
          this.pendingAssetBytes.clear();
        }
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
        if (browserState?.reloading) return;
        if (browserState?.started) {
          triggerNativeWasmFullReload(
            'WebGPU WASM runtime already started on this page before dojo_wasm_start',
          );
          return;
        }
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
        if (browserState) {
          browserState.started = true;
        }
      }

      // If a newer LoadScene command was already queued before boot finished, prefer it;
      // otherwise load the initial fallback scene before flushing queued commands.
      const resolvedInitialScene = prepared?.initialScene ?? options.initialScene ?? null;
      const resolvedInitialSessionId =
        prepared?.initialSessionId ?? options.initialSessionId ?? 'default';
      const hasQueuedScene = this.pendingCommands.some((c) => c.type === 'LoadScene');
      if (resolvedInitialScene && !hasQueuedScene) {
        this.preloadSceneVfx(resolvedInitialScene);
        this.preloadSceneModels(resolvedInitialScene);
        const sceneKey = `${resolvedInitialSessionId}\0${JSON.stringify(resolvedInitialScene)}`;
        this.lastLoadedSceneKey = sceneKey;
        this.sendCommandNow({
          type: 'LoadScene',
          sessionId: resolvedInitialSessionId,
          doc: resolvedInitialScene,
        });
      }

      if (this.pendingCommands.length > 0) {
        const queued = this.pendingCommands.splice(0, this.pendingCommands.length);
        for (const cmd of queued) {
          if (cmd.type === 'LoadScene') {
            const sceneKey = `${cmd.sessionId}\0${JSON.stringify(cmd.doc)}`;
            if (sceneKey === this.lastLoadedSceneKey) {
              continue;
            }
            this.lastLoadedSceneKey = sceneKey;
          }
          this.sendCommandNow(cmd);
        }
      }

      if (this.activeHostEl && this.activeHostEl.isConnected) {
        this.attachToHost(this.activeHostEl);
      }

      this.startPolling();
      this.flushPendingMotionSource();
      dojoConsole.info(
        'wasm',
        'NativeWasmViewportHost',
        `Mounted Rust/Bevy WebGPU WASM kernel v${mod.dojo_wasm_version()}; waiting for first frame`,
      );
    } catch (err) {
      this.mountPromise = null;
      if (browserState && browserState.host === this && !this.started) {
        browserState.booting = false;
      }
      const { message, stack } = describeConsoleError(err);
      dojoConsole.error(
        'wasm',
        'NativeWasmViewportHost',
        `Failed to start dojo-web WASM backend: ${message}`,
        { stack },
      );
      throw err;
    }
    })();

    this.mountPromise = run;
    return run;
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
      this.preloadSceneModels(cmd.doc);
      const sceneKey = `${cmd.sessionId}\0${JSON.stringify(cmd.doc)}`;
      if (this.wasm && this.started && sceneKey === this.lastLoadedSceneKey) {
        return;
      }
      if (!this.wasm || !this.started) {
        // Coalesce superseded LoadScene commands queued while WASM is still booting.
        for (let i = this.pendingCommands.length - 1; i >= 0; i--) {
          if (this.pendingCommands[i].type === 'LoadScene') {
            this.pendingCommands.splice(i, 1);
          }
        }
      } else {
        this.lastLoadedSceneKey = sceneKey;
      }
    } else if (cmd.type === 'InvalidateAsset') {
      this.invalidateMotionSourceCache(cmd.assetPath);
      this.evictPreloadedAsset(cmd.assetPath);
      const lower = normalizeAssetRelPath(cmd.assetPath).toLowerCase();
      if (
        !lower ||
        lower.endsWith('.dprefab.json') ||
        lower.endsWith('.glb') ||
        lower.endsWith('.gltf')
      ) {
        this.lastLoadedSceneKey = null;
      }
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

  /**
   * Starts fetching one Motion Matching source for PIE. Edit-mode viewport mount does not call this.
   * A source that already finished, or is still downloading, is not fetched again.
   */
  public ensurePieMotionSource(sourcePath: string | null | undefined): void {
    const norm = sourcePath ? normalizeAssetRelPath(sourcePath) : '';
    if (!norm) return;
    if (this.loadedMotionSources.has(norm) || this.loadingMotionSource === norm) return;
    if (!this.canLoadMotionSource()) {
      this.pendingMotionSource = norm;
      return;
    }
    this.pendingMotionSource = null;
    this.beginMotionSourceLoad(norm);
  }

  private canLoadMotionSource(): boolean {
    const wasm = this.wasm;
    return (
      !!wasm &&
      this.started &&
      !this.disposed &&
      typeof fetch === 'function' &&
      !!wasm.dojo_wasm_register_danim &&
      !!wasm.dojo_wasm_register_mm_chooser &&
      !!wasm.dojo_wasm_register_mm_database &&
      !!wasm.dojo_wasm_register_mm_norm_set &&
      !!wasm.dojo_wasm_register_mm_schema &&
      !!wasm.dojo_wasm_commit_mm_source
    );
  }

  private flushPendingMotionSource(): void {
    const pending = this.pendingMotionSource;
    if (!pending) return;
    this.pendingMotionSource = null;
    this.ensurePieMotionSource(pending);
  }

  private invalidateMotionSourceCache(assetPath: string): void {
    const norm = normalizeAssetRelPath(assetPath).toLowerCase();
    if (
      !norm.endsWith('.danim') &&
      !norm.endsWith('.dmm.json') &&
      !norm.endsWith('.dchooser.json') &&
      !norm.endsWith('.dnorm.json') &&
      !norm.endsWith('.dschema.json') &&
      !norm.endsWith('.dabp.json')
    ) {
      return;
    }
    this.loadedMotionSources.clear();
    this.motionLoadGeneration += 1;
    this.motionLoadAbort?.abort();
    this.motionLoadAbort = null;
    this.loadingMotionSource = null;
  }

  private beginMotionSourceLoad(sourcePath: string): void {
    const wasm = this.wasm;
    if (!wasm || this.disposed) return;
    this.motionLoadAbort?.abort();
    const abort = new AbortController();
    this.motionLoadAbort = abort;
    this.loadingMotionSource = sourcePath;
    const generation = (this.motionLoadGeneration += 1);
    const base = this.assetsBaseUrl.replace(/\/+$/, '');
        const sourceName =
          sourcePath.split('/').pop()?.replace(/\.(dchooser|dmm|dabp)\.json$/, '') ?? sourcePath;
    const signal = abort.signal;
    const stillCurrent = () =>
      generation === this.motionLoadGeneration && !this.disposed && !signal.aborted;

    void (async () => {
      try {
        this.emitLocalEvent({
          type: 'MotionMatchingProgress',
          phase: 'config',
          progress: 0.02,
          completed: 0,
          total: 1,
          loadedBytes: 0,
          label: `[1/4] Loading Config (${sourceName})`,
        });

        const fetchRequired = async (path: string) => {
          const response = await fetch(`${base}/${path}`, { signal });
          if (!response.ok) throw new Error(`${path} (HTTP ${response.status})`);
          return response;
        };
        const sourceRes = await fetchRequired(sourcePath);
        if (!stillCurrent()) return;
        const sourceJson = await sourceRes.text();
        if (!stillCurrent()) return;

        const dbPathSet = new Set<string>();
        const blueprintClipPaths = new Set<string>();
        if (sourcePath.endsWith('.dabp.json')) {
          wasm.dojo_wasm_register_anim_blueprint?.(sourcePath, sourceJson);
          const bpDoc = JSON.parse(sourceJson) as {
            nodes?: Array<{
              type?: string;
              params?: { states?: Array<{ isConduit?: boolean; clipPath?: string }> };
            }>;
          };
          for (const node of bpDoc.nodes ?? []) {
            if (node.type === 'state_machine') {
              for (const st of node.params?.states ?? []) {
                if (!st.isConduit && st.clipPath) {
                  blueprintClipPaths.add(normalizeAssetRelPath(st.clipPath));
                }
              }
            }
          }
        } else if (sourcePath.endsWith('.dchooser.json')) {
          wasm.dojo_wasm_register_mm_chooser?.(sourcePath, sourceJson);
          const chooserDoc = JSON.parse(sourceJson) as ChooserJsonLike;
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
        } else if (sourcePath.endsWith('.dmm.json')) {
          dbPathSet.add(sourcePath);
        } else {
          throw new Error(`Unsupported motion source "${sourcePath}"`);
        }

        const initialDbPaths = Array.from(dbPathSet);
        const normSetPaths = new Set<string>();
        const schemaPaths = new Set<string>();
        const animPathSet = new Set<string>(blueprintClipPaths);
        let loadedDbs = 0;

        await runWithConcurrency(initialDbPaths, MOTION_FETCH_CONCURRENCY, async (dbPath) => {
          if (this.disposed) return;
          const res = await fetchRequired(dbPath);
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
          const res = await fetchRequired(normPath);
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
            const res = await fetchRequired(dbPath);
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
          const res = await fetchRequired(sp);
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

        // Keep fewer raw .danim buffers in flight on touch devices, without changing the library.
        const clipConcurrency = globalThis.matchMedia?.('(pointer: coarse)').matches
          ? 4
          : MOTION_FETCH_CONCURRENCY;
        let completedClips = 0;
        let loadedBytes = 0;
        let lastProgressAt = 0;

        await runWithConcurrency(uniqueClips, clipConcurrency, async (clipPath) => {
          if (this.disposed) return;
          const res = await fetchRequired(clipPath);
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

        if (!stillCurrent()) return;

        if (sourcePath.endsWith('.dabp.json')) {
          wasm.dojo_wasm_commit_mm_source?.(sourcePath);
          this.loadedMotionSources.add(sourcePath);
          if (this.loadingMotionSource === sourcePath) {
            this.loadingMotionSource = null;
            this.motionLoadAbort = null;
          }
          this.emitLocalEvent({
            type: 'MotionMatchingProgress',
            phase: 'ready',
            progress: 1.0,
            completed: totalClips,
            total: totalClips,
            loadedBytes,
            label: `State Machine Ready (${sourceName}, ${totalClips} clips)`,
          });
          return;
        }

        // [3/4] & [4/4] Commit the PIE source to Rust for frame-sliced PCA + KD-Tree build
        this.emitLocalEvent({
          type: 'MotionMatchingProgress',
          phase: 'extracting',
          progress: 0.55,
          completed: loadedDbs,
          total: loadedDbs,
          loadedBytes,
          label: '[3/4] Preparing feature extraction…',
        });
        wasm.dojo_wasm_commit_mm_source?.(sourcePath);
        this.loadedMotionSources.add(sourcePath);
        if (this.loadingMotionSource === sourcePath) {
          this.loadingMotionSource = null;
          this.motionLoadAbort = null;
        }
      } catch (err) {
        if (this.loadingMotionSource === sourcePath) {
          this.loadingMotionSource = null;
          this.motionLoadAbort = null;
        }
        if (!stillCurrent()) return;
        const aborted = err instanceof Error && err.name === 'AbortError';
        if (aborted) return;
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

  public preloadAssetBytes(relPath: string, bytes: Uint8Array): void {
    if (this.disposed) return;
    const norm = normalizeAssetRelPath(relPath);
    if (!norm || bytes.byteLength === 0) return;
    this.preloadedAssetPaths.add(norm);
    if (!this.wasm?.dojo_wasm_preload_asset_bytes) {
      this.pendingAssetBytes.set(norm, bytes);
      return;
    }
    this.wasm.dojo_wasm_preload_asset_bytes(norm, bytes);
  }

  public evictPreloadedAsset(relPath: string): void {
    const norm = normalizeAssetRelPath(relPath);
    if (!norm) {
      this.preloadedAssetPaths.clear();
      this.pendingAssetBytes.clear();
      this.registeredPrefabJsons.clear();
    } else {
      this.preloadedAssetPaths.delete(norm);
      this.pendingAssetBytes.delete(norm);
      this.registeredPrefabJsons.delete(norm);
    }
    this.wasm?.dojo_wasm_evict_preloaded_asset?.(norm);
  }

  private preloadSceneModels(doc: SceneDocument): void {
    if (typeof fetch !== 'function') return;
    const paths = extractSceneModelPaths(doc);
    const base = this.assetsBaseUrl.replace(/\/+$/, '');
    for (const modelPath of paths) {
      if (this.preloadedAssetPaths.has(modelPath) || this.fetchingModelPaths.has(modelPath)) {
        continue;
      }
      this.fetchingModelPaths.add(modelPath);
      void fetch(`${base}/${modelPath}`, { priority: 'high' } as RequestInit)
        .then((res) => (res.ok ? res.arrayBuffer() : null))
        .then((buf) => {
          if (buf && !this.disposed) {
            this.preloadAssetBytes(modelPath, new Uint8Array(buf));
          }
        })
        .catch(() => {
          // Bevy AssetServer will still fall back to HttpWasmAssetReader if prefetch fails.
        })
        .finally(() => {
          this.fetchingModelPaths.delete(modelPath);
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
    const norm = normalizeAssetRelPath(relPath);
    if (!norm) return;
    const json = JSON.stringify(doc);
    if (this.registeredPrefabJsons.get(norm) === json) {
      return;
    }
    this.lastLoadedSceneKey = null;
    if (!this.wasm) {
      this.pendingPrefabs.set(norm, doc);
      return;
    }
    this.wasm.dojo_wasm_register_prefab(norm, json);
    this.registeredPrefabJsons.set(norm, json);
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
    if (this.disposed) return;
    this.pieScriptRun?.host?.dispose();
    const id = this.nextScriptRunId++;
    this.pieScriptRun = { id, sessionId };
    this.sendCommand({ type: 'EnterPlayMode', sessionId, scriptRunId: id });
  }

  public exitPlayMode(sessionId: string): void {
    if (this.pieScriptRun?.sessionId === sessionId) {
      this.pieScriptRun.host?.dispose();
      this.pieScriptRun = null;
    }
    this.sendCommand({ type: 'ExitPlayMode', sessionId });
  }

  public setScriptKey(code: string, down: boolean): void {
    this.pieScriptRun?.host?.setKey(code, down);
  }

  public clearScriptKeys(): void {
    this.pieScriptRun?.host?.clearKeys();
  }

  private handlePieScriptEvent(ev: Extract<RuntimeEvent, { type: 'PieScriptMount' | 'PieScriptStep' }>): void {
    const run = this.pieScriptRun;
    if (!run || run.id !== ev.runId) return;
    if (ev.type === 'PieScriptStep') {
      run.host?.step(ev);
      return;
    }
    if (run.host) return;
    const host = new BrowserPieScripts(ev.entities, (transforms) => {
      if (this.pieScriptRun === run) {
        this.sendCommandNow({ type: 'ApplyPieScriptTransforms', runId: run.id, transforms });
      }
    });
    run.host = host;
    void host.start().catch((error) => {
      if (this.pieScriptRun !== run) return;
      dojoConsole.error('script-runtime', 'BrowserPieScripts', `Failed to start browser scripts: ${String(error)}`);
    }).finally(() => {
      if (this.pieScriptRun === run) this.sendCommandNow({ type: 'PieScriptsReady', runId: run.id });
    });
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

  public setPreviewModel(ownerId: string, modelPath: string | null, rootBone: string): void {
    this.sendCommand({ type: 'SetPreviewModel', ownerId, modelPath, rootBone });
  }

  public setAnimationPreview(ownerId: string, clip: AnimationPreviewClipDoc | null): void {
    this.sendCommand({ type: 'SetAnimationPreview', ownerId, clip });
  }

  public setPreviewActors(ownerId: string, actors: PreviewActorClipDoc[], timeSec: number): void {
    this.sendCommand({ type: 'SetPreviewActors', ownerId, actors, timeSec });
  }

  public async pickEntity(ndcX: number, ndcY: number, timeoutMs = 1500): Promise<PickCandidate[]> {
    const response = await this.requestPick(
      { type: 'PickEntityAt', ndcX, ndcY, requestId: this.nextPickRequestId++ }, timeoutMs,
    );
    return response?.type === 'PickResult' ? response.candidates : [];
  }

  public async pickSceneDropPoint(sessionId: string, ndcX: number, ndcY: number): Promise<Vec3Tuple | null> {
    const response = await this.requestPick({
      type: 'PickSceneDropPoint', sessionId, ndcX, ndcY, requestId: this.nextPickRequestId++,
    });
    return response?.type === 'SceneDropPointResult' ? response.position : null;
  }

  private requestPick(command: PickCommand, timeoutMs = 1500): Promise<PickResponse | null> {
    if (this.disposed || !this.wasm || !this.started) {
      return Promise.resolve(null);
    }
    const { requestId } = command;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPicks.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingPicks.set(requestId, { resolve, timer });
      this.sendCommandNow(command);
    });
  }

  public orbit(deltaYaw: number, deltaPitch: number): void {
    this.sendCommand({ type: 'OrbitCamera', deltaYaw, deltaPitch });
  }

  public pan(deltaX: number, deltaY: number, viewportHeight?: number): void {
    this.sendCommand({ type: 'PanCamera', deltaX, deltaY, viewportHeight });
  }

  public zoom(delta: number): void {
    this.sendCommand({ type: 'ZoomCamera', delta });
  }

  public resetCamera(): void {
    this.sendCommand({ type: 'ResetCamera' });
  }

  public resetPreviewCamera(ownerId: string, distance?: number, pitch?: number): void {
    this.sendCommand({ type: 'ResetPreviewCamera', ownerId, distance, pitch });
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
              if (ev.type === 'PieScriptMount' || ev.type === 'PieScriptStep') {
                this.handlePieScriptEvent(ev);
              } else if (ev.type === 'PickResult' || ev.type === 'SceneDropPointResult') {
                const pending = this.pendingPicks.get(ev.requestId);
                if (pending) {
                  clearTimeout(pending.timer);
                  this.pendingPicks.delete(ev.requestId);
                  pending.resolve(ev);
                }
              } else if (ev.type === 'ConsoleLog') {
                const msg = ev.message;
                if (ev.level === 'error') {
                  dojoConsole.error('engine', ev.source, msg);
                } else if (ev.level === 'warn') {
                  dojoConsole.warn('engine', ev.source, msg);
                } else if (ev.level === 'verbose') {
                  dojoConsole.verbose('engine', ev.source, msg);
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
    this.wasm?.dojo_wasm_set_error_reporter?.();
    this.pieScriptRun?.host?.dispose();
    this.pieScriptRun = null;
    if (this.pollRafId) {
      cancelAnimationFrame(this.pollRafId);
      this.pollRafId = 0;
    }
    for (const pending of this.pendingPicks.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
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
    this.registeredPrefabJsons.clear();
    this.pendingVfxDocs.clear();
    this.registeredVfxPaths.clear();
    this.fetchingVfxPaths.clear();
    this.pendingAssetBytes.clear();
    this.preloadedAssetPaths.clear();
    this.fetchingModelPaths.clear();
    this.lastLoadedSceneKey = null;
    this.motionLoadGeneration += 1;
    this.motionLoadAbort?.abort();
    this.motionLoadAbort = null;
    this.loadingMotionSource = null;
    this.pendingMotionSource = null;
    this.loadedMotionSources.clear();
    this.eventListeners.clear();
  }
}

export { NativeWasmViewportHost as NativeWasmRuntimeBridge };

if (import.meta.hot) {
  import.meta.hot.accept(() => {
    triggerNativeWasmFullReload('Native WASM runtime bridge updated via HMR');
  });
  import.meta.hot.dispose(() => {
    const state = getBrowserWasmState();
    if (state && (state.booting || state.started)) {
      triggerNativeWasmFullReload(
        'Native WASM runtime bridge disposed during active WebGPU session',
      );
    }
  });
}
