import { describeConsoleError, dojoConsole } from '../ConsoleStore';
import { isJsPerfTraceRecording, recordJsPerfSpan } from '../render/JsPerfTrace';
import { checkWebGpuSupport, type WebGpuAdapterProvider } from './WebGpuSupport';
import { startupGpuDiagnostics } from './StartupGpuDiagnostics';
import { startupProgress } from './StartupProgress';
import { wgslShaderCache } from './WgslShaderCache';
import {
  type JsonAssetKind,
  type PhysicsQueryRequest,
  type PhysicsQueryResponse,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeRequestMap,
  type RuntimeRequestType,
  type RuntimeResponseEvent,
  type RuntimeResponseMap,
  TelemetrySlot,
  type ViewportInputFrame,
  type WasmLoadProgress,
} from './RuntimeProtocol';

interface DojoWasmExports {
  default: (options?: { module_or_path: Response }) => Promise<{ memory?: WebAssembly.Memory } | void>;
  dojo_wasm_version: () => string;
  dojo_wasm_validate_wesl?: (source: string) => string;
  dojo_wasm_seed_wgsl_cache?: (entriesJson: string) => number;
  dojo_wasm_drain_wgsl_cache?: () => string;
  dojo_wasm_wgsl_cache_stats?: () => string;
  dojo_wasm_set_error_reporter?: (report?: (source: string, message: string) => void) => void;
  dojo_wasm_gizmo_hit_test?: (ndcX: number, ndcY: number) => string;
  dojo_wasm_physics_query?: (queryJson: string) => string;
  dojo_wasm_query_bone_pose?: (
    entityId: string,
    boneName: string,
    ox: number,
    oy: number,
    oz: number,
  ) => string;
  dojo_wasm_query_bone_transform?: (
    entityId: string,
    boneName: string,
    ox: number,
    oy: number,
    oz: number,
  ) => string;
  dojo_wasm_preload_asset_bytes?: (relPath: string, bytes: Uint8Array) => void;
  dojo_wasm_evict_preloaded_asset?: (relPath: string) => void;
  dojo_wasm_register_json_asset?: (kind: string, relPath: string, json: string) => void;
  dojo_wasm_register_danim?: (relPath: string, bytes: Uint8Array) => void;
  dojo_wasm_commit_mm_source?: (sourcePath: string) => void;
  dojo_wasm_damage_staging_ptr?: () => number;
  dojo_wasm_damage_staging_cap?: () => number;
  dojo_wasm_damage_commit?: (runId: number, count: number) => void;
  dojo_wasm_surface_configure?: (cellSize: number) => void;
  dojo_wasm_surface_clear?: () => void;
  dojo_wasm_surface_delta_ptr?: () => number;
  dojo_wasm_surface_delta_cap?: () => number;
  dojo_wasm_surface_delta_commit?: (runId: bigint, count: number) => void;
  dojo_wasm_surface_burst_ptr?: () => number;
  dojo_wasm_surface_burst_cap?: () => number;
  dojo_wasm_surface_burst_commit?: (runId: bigint, count: number) => void;
  dojo_wasm_surface_ground_ptr?: () => number;
  dojo_wasm_surface_ground_cap?: () => number;
  dojo_wasm_surface_ground_sample?: (count: number) => number;
  dojo_wasm_send_command: (cmdJson: string) => void;
  dojo_wasm_set_input?: (inputJson: string) => void;
  dojo_wasm_resize: (width: number, height: number) => void;
  dojo_wasm_drain_events: () => string;
  dojo_wasm_hit_test_hud?: (x: number, y: number) => boolean;
  dojo_wasm_read_telemetry: (out: Float32Array) => void;
  dojo_wasm_set_stat_unit_enabled?: (enabled: boolean) => void;
  dojo_wasm_read_stat_unit?: (out: Float32Array) => void;
  dojo_wasm_read_render_performance?: (out: Float32Array) => void;
  dojo_wasm_reset_render_performance?: () => void;
  dojo_wasm_build_info?: () => string;
  __dojo_wasm_build_meta?: Partial<WasmBuildInfo>;
  dojo_wasm_perf_trace_supported?: () => boolean;
  dojo_wasm_perf_trace_is_recording?: () => boolean;
  dojo_wasm_perf_trace_start?: (maxEvents: number, minSpanUs: number) => boolean;
  dojo_wasm_perf_trace_stop?: () => string;
  dojo_wasm_read_startup?: (out: Uint32Array) => void;
  dojo_wasm_startup_error?: () => string;
  dojo_wasm_set_pipeline_paused?: (paused: boolean) => void;
  dojo_wasm_finish_startup?: () => void;
  dojo_wasm_start: (canvasSelector: string, assetsBaseUrl: string, maxDeviceScale?: number) => void;
}

interface PendingRequestEntry {
  resolve: (response: RuntimeResponseEvent | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const NATIVE_WGPU_CANVAS_ID = 'dojo-native-wgpu-canvas';
const MAX_PENDING_COMMANDS = 256;
const TOUCH_VIEWPORT_DPR_LIMIT = 1.5;
const DAMAGE_RECORD_WORDS = 8;
const SURFACE_DELTA_WORDS = 4;
const SURFACE_BURST_WORDS = 8;
const SURFACE_GROUND_WORDS = 4;
const NATIVE_WASM_GLOBAL_STATE_KEY = Symbol.for('dojo.nativeWasmRuntimeState');

interface BrowserNativeWasmState {
  kernel: WasmRuntimeKernel | null;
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
      kernel: null,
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
  dojoConsole.info('wasm', 'WasmRuntimeKernel', `${reason}; reloading page cleanly.`);
  window.location.reload();
}

export function getSharedWasmBootPromise(): Promise<void> | null {
  return getBrowserWasmState()?.bootPromise ?? null;
}

export function setSharedWasmBootPromise(promise: Promise<void> | null): void {
  const state = getBrowserWasmState();
  if (state) state.bootPromise = promise;
}

let sharedWasmKernel: WasmRuntimeKernel | null = null;

export function getSharedWasmKernel(): WasmRuntimeKernel | null {
  return sharedWasmKernel ?? getBrowserWasmState()?.kernel ?? null;
}

export function ensureSharedWasmKernel(): WasmRuntimeKernel {
  const browserState = getBrowserWasmState();
  if (!sharedWasmKernel) {
    if (browserState?.kernel) {
      sharedWasmKernel = browserState.kernel;
    } else {
      sharedWasmKernel = new WasmRuntimeKernel();
      if (browserState) {
        browserState.kernel = sharedWasmKernel;
      }
    }
  }
  return sharedWasmKernel;
}

async function loadWasmBundle() {
  if (import.meta.env.DEV && !import.meta.env.SSR) {
    const pkg = new URL(`${import.meta.env.BASE_URL}src/engine/wasm/pkg/`, location.origin);
    const marker = await fetch(new URL('dojo_web.version', pkg), { cache: 'no-store' });
    if (!marker.ok) throw new Error('WASM version unavailable. Run npm run build:wasm.');
    const version = await marker.text();
    if (!/^[a-f0-9]{64}$/.test(version)) throw new Error('Invalid WASM version.');
    const dir = new URL(`versions/${version}/`, pkg);
    const glue = new URL('dojo_web.js', dir).href;
    const mod = (await import(/* @vite-ignore */ glue)) as DojoWasmExports;
    return { mod, url: new URL('dojo_web_bg.wasm', dir) };
  }
  const mod = (await import('../wasm/pkg/dojo_web.js')) as unknown as DojoWasmExports;
  return { mod, url: new URL('../wasm/pkg/dojo_web_bg.wasm', import.meta.url) };
}

// Large dev binaries may exceed the browser's per-entry HTTP disk cache limit.
// Only snapshot URLs are immutable; never key a cached response by the mutable marker.
async function fetchWasmBinary(url: URL): Promise<Response> {
  if (!import.meta.env.DEV || import.meta.env.SSR || !('caches' in globalThis)) return fetch(url);
  let cache: Cache;
  try {
    cache = await caches.open(`dojo-dev-wasm:${import.meta.env.BASE_URL}`);
    const hit = await cache.match(url);
    if (hit) return hit;
  } catch {
    return fetch(url);
  }
  const response = await fetch(url);
  if (response.status === 200 && response.headers.get('Content-Type') === 'application/wasm') {
    // Don't delay streaming compilation for a disk write. Storage quota is best-effort.
    void cache.put(url, response.clone()).then(async () => {
      for (const request of await cache.keys()) {
        if (request.url !== url.href) await cache.delete(request);
      }
    }).catch(() => {});
  }
  return response;
}

export type WasmBuildMode =
  | 'loading'
  | 'dev'
  | 'release'
  | 'trace'
  | 'profile'
  | 'dev-trace'
  | 'unknown';

export interface WasmBuildInfo {
  readonly mode: WasmBuildMode;
  readonly profile: string;
  readonly perfTrace: boolean;
  readonly simd128: boolean;
  readonly version: string;
  readonly sizeBytes: number | null;
}

const INITIAL_WASM_BUILD_INFO: WasmBuildInfo = Object.freeze({
  mode: 'loading',
  profile: 'loading',
  perfTrace: false,
  simd128: false,
  version: '',
  sizeBytes: null,
});

let currentWasmBuildInfo: WasmBuildInfo = INITIAL_WASM_BUILD_INFO;
const wasmBuildInfoListeners = new Set<() => void>();

export function getWasmBuildInfo(): WasmBuildInfo {
  return currentWasmBuildInfo;
}

export function subscribeWasmBuildInfo(listener: () => void): () => void {
  wasmBuildInfoListeners.add(listener);
  return () => {
    wasmBuildInfoListeners.delete(listener);
  };
}

function publishWasmBuildInfo(next: WasmBuildInfo): void {
  currentWasmBuildInfo = Object.freeze(next);
  for (const listener of wasmBuildInfoListeners) {
    listener();
  }
}

function publishPreloadWasmBuildInfo(mod: DojoWasmExports): void {
  const meta = mod.__dojo_wasm_build_meta;
  if (!meta) return;
  const mode = meta.mode;
  if (
    mode !== 'dev' &&
    mode !== 'release' &&
    mode !== 'trace' &&
    mode !== 'profile' &&
    mode !== 'dev-trace'
  ) {
    return;
  }
  publishWasmBuildInfo({
    mode,
    profile: typeof meta.profile === 'string' ? meta.profile : mode,
    perfTrace: Boolean(meta.perfTrace),
    simd128: Boolean(meta.simd128),
    version: typeof meta.version === 'string' ? meta.version : '',
    sizeBytes: typeof meta.sizeBytes === 'number' && meta.sizeBytes > 0 ? meta.sizeBytes : null,
  });
}

function readWasmBuildInfo(mod: DojoWasmExports, sizeBytes: number | null): WasmBuildInfo {
  const perfTraceFallback = Boolean(mod.dojo_wasm_perf_trace_supported?.());
  const versionFallback = mod.dojo_wasm_version?.() ?? '';
  if (typeof mod.dojo_wasm_build_info === 'function') {
    try {
      const parsed = JSON.parse(mod.dojo_wasm_build_info()) as Partial<{
        mode: WasmBuildMode;
        profile: string;
        perfTrace: boolean;
        simd128: boolean;
        version: string;
      }>;
      const mode = parsed.mode;
      const validMode: WasmBuildMode =
        mode === 'dev' ||
        mode === 'release' ||
        mode === 'trace' ||
        mode === 'profile' ||
        mode === 'dev-trace'
          ? mode
          : perfTraceFallback
            ? 'trace'
            : 'unknown';
      return {
        mode: validMode,
        profile: typeof parsed.profile === 'string' ? parsed.profile : validMode,
        perfTrace: typeof parsed.perfTrace === 'boolean' ? parsed.perfTrace : perfTraceFallback,
        simd128: Boolean(parsed.simd128),
        version: typeof parsed.version === 'string' ? parsed.version : versionFallback,
        sizeBytes,
      };
    } catch {
      // fall through to fallback below
    }
  }
  return {
    mode: perfTraceFallback ? 'trace' : 'unknown',
    profile: 'unknown',
    perfTrace: perfTraceFallback,
    simd128: false,
    version: versionFallback,
    sizeBytes,
  };
}

async function fetchWasmWithProgress(
  url: URL,
  report: (progress: WasmLoadProgress) => void,
  onSize?: (bytes: number) => void,
): Promise<Response> {
  const response = await fetchWasmBinary(url);
  if (!response.ok) throw new Error(`WASM download failed (HTTP ${response.status})`);
  if (!response.body) return response;

  // Fetch yields decoded chunks; a compressed response's Content-Length is not comparable.
  // The dev server reports the decoded size separately so progress stays meaningful.
  const encoding = response.headers.get('Content-Encoding');
  const decodedLength = Number(response.headers.get('X-Dojo-Wasm-Raw-Length'));
  const length = Number(response.headers.get('Content-Length'));
  const total = response.type !== 'basic'
    ? undefined
    : decodedLength > 0
      ? decodedLength
      : (!encoding || encoding === 'identity') && length > 0
        ? length
        : undefined;
  let loaded = 0;
  let lastPercent = 0;
  let lastUpdate = performance.now();
  if (total !== undefined) {
    onSize?.(total);
    report({ phase: 'download', fraction: 0 });
  }

  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength;
      if (total !== undefined) {
        const percent = Math.min(100, Math.floor((loaded * 100) / total));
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
      if (loaded > 0) onSize?.(loaded);
      report({ phase: 'compile' });
    },
  }));
  // Forward the stream and MIME type so wasm-bindgen can keep compiling during download.
  const contentType = response.headers.get('Content-Type');
  return new Response(body, { headers: contentType ? { 'Content-Type': contentType } : undefined });
}

export interface WasmMountOptions {
  assetsBaseUrl?: string;
  /** Runs after WASM module init and before `dojo_wasm_start` (e.g. flushing preloaded assets). */
  onBeforeStart?: () => Promise<void> | void;
  /** Runs right after `dojo_wasm_start` and queued commands are flushed. */
  onAfterStart?: (hasQueuedScene: boolean) => void;
  onLoadProgress?: (progress: WasmLoadProgress) => void;
  onRendererError?: (source: string, message: string, deviceLost?: true) => void;
}

/**
 * Thin browser host and transport layer for Dojo's Rust/Bevy WebGPU WASM kernel (`crates/dojo-web`).
 * Owns only: single-device WASM boot, `<canvas>` parking/resizing, command/request/input/event/telemetry transport,
 * and low-level raw asset injection primitives.
 */
export class WasmRuntimeKernel {
  private wasm: DojoWasmExports | null = null;
  private wasmMemory: WebAssembly.Memory | null = null;
  private damageStagingPtr = 0;
  private damageStagingCap = 0;
  private damageStagingBuffer: ArrayBufferLike | null = null;
  private damageStagingF32: Float32Array | null = null;
  private damageStagingI32: Int32Array | null = null;
  private damageStagingU32: Uint32Array | null = null;
  private damageStagedRunId = 0;
  private damageStagedCount = 0;
  private surfaceDeltaPtr = 0;
  private surfaceDeltaCap = 0;
  private surfaceDeltaBuffer: ArrayBufferLike | null = null;
  private surfaceDeltaU32: Uint32Array | null = null;
  private surfaceBurstPtr = 0;
  private surfaceBurstCap = 0;
  private surfaceBurstBuffer: ArrayBufferLike | null = null;
  private surfaceBurstU32: Uint32Array | null = null;
  private surfaceGroundPtr = 0;
  private surfaceGroundCap = 0;
  private surfaceGroundBuffer: ArrayBufferLike | null = null;
  private surfaceGroundU32: Uint32Array | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private activeHostEl: HTMLElement | null = null;
  private parkingContainer: HTMLDivElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private pollRafId = 0;
  private wgslCacheSeededCount = 0;
  private wgslBootStartedAt = 0;
  private wgslStatsLogged = false;
  private wgslFlushTimer: ReturnType<typeof setInterval> | null = null;
  private removePageHideListener: (() => void) | null = null;
  private mountPromise: Promise<void> | null = null;
  private started = false;
  private disposed = false;
  private lastW = 0;
  private lastH = 0;
  private nextRequestId = 1;
  private assetsBaseUrl = `${import.meta.env.BASE_URL}assets`;
  private readonly pendingCommands: RuntimeCommand[] = [];
  private readonly pendingRequests = new Map<number, PendingRequestEntry>();
  private readonly telemetryView = new Float32Array(TelemetrySlot.SlotCount);
  private readonly eventListeners = new Set<(ev: RuntimeEvent) => void>();
  private readonly mountedListeners = new Set<() => void>();
  private lastInputState: ViewportInputFrame = {
    viewportWidth: 0,
    viewportHeight: 0,
    dpr: 1,
    pointerX: 0,
    pointerY: 0,
    pointerDeltaX: 0,
    pointerDeltaY: 0,
    wheelDeltaY: 0,
    buttonsMask: 0,
    modifiersMask: 0,
    orbitDeltaYaw: 0,
    orbitDeltaPitch: 0,
    panDeltaX: 0,
    panDeltaY: 0,
    zoomDelta: 0,
    moveAxisX: 0,
    moveAxisY: 0,
    keysDownMask: 0,
    keysPressedMask: 0,
  };

  public get isStarted(): boolean {
    return this.started && !this.disposed;
  }

  public get isReadyForInjection(): boolean {
    return !!this.wasm && !this.disposed;
  }

  public getAssetsBaseUrl(): string {
    return this.assetsBaseUrl;
  }

  public getCanvas(): HTMLCanvasElement | null {
    return this.canvas;
  }

  public onMounted(listener: () => void): () => void {
    this.mountedListeners.add(listener);
    if (this.started && !this.disposed) {
      listener();
    }
    return () => {
      this.mountedListeners.delete(listener);
    };
  }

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

  public async mount(hostEl: HTMLElement, options: WasmMountOptions = {}): Promise<void> {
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
      if ((browserState.booting || browserState.started) && browserState.kernel && browserState.kernel !== this) {
        triggerNativeWasmFullReload(
          'Detected a duplicate WebGPU WASM mount while a Bevy runtime is already active on this page',
        );
        return new Promise<void>(() => {});
      }
      browserState.kernel = this;
      browserState.booting = true;
    }

    const run = (async () => {
      try {
        let lastPhase: WasmLoadProgress['phase'] | undefined;
        const report = (progress: WasmLoadProgress) => {
          if (progress.phase !== lastPhase) {
            lastPhase = progress.phase;
            const message = {
              download: 'Loading WASM…',
              compile: 'Compiling WASM…',
              renderer: 'Starting WebGPU…',
            }[progress.phase];
            dojoConsole.info('wasm', 'WasmRuntimeKernel', message);
          }
          options.onLoadProgress?.(progress);
        };

        dojoConsole.info('wasm', 'WasmRuntimeKernel', 'Checking WebGPU support…');
        await checkWebGpuSupport(
          globalThis.isSecureContext,
          (navigator as Navigator & { gpu?: WebGpuAdapterProvider }).gpu,
        );
        if (this.disposed || browserState?.reloading) return;

        report({ phase: 'download' });
        this.wgslBootStartedAt = performance.now();
        const wgslCachePromise = wgslShaderCache.loadInitial();
        let mod = this.wasm;
        let initOut: { memory?: WebAssembly.Memory } | void;
        let wasmSizeBytes: number | null = currentWasmBuildInfo.sizeBytes;
        if (!mod) {
          const bundle = await loadWasmBundle();
          mod = bundle.mod;
          publishPreloadWasmBuildInfo(mod);
          initOut = await mod.default({
            module_or_path: await fetchWasmWithProgress(bundle.url, report, (bytes) => {
              wasmSizeBytes = bytes;
            }),
          });
        } else {
          publishPreloadWasmBuildInfo(mod);
          initOut = await mod.default();
        }
        if (this.disposed || browserState?.reloading) return;

        this.wasm = mod;
        this.wasmMemory = initOut?.memory ?? null;
        publishWasmBuildInfo(readWasmBuildInfo(mod, wasmSizeBytes));
        this.resetDamageStagingViews();
        this.resetSurfaceStagingViews();
        const baseUrl = (options.assetsBaseUrl ?? this.assetsBaseUrl).replace(/\/+$/, '');
        this.assetsBaseUrl = baseUrl;

        await options.onBeforeStart?.();
        if (this.disposed || browserState?.reloading) return;

        // Seed persisted WGSL cache right before Bevy initializes PipelineCache/ShaderCache.
        try {
          const cachedEntries = await wgslCachePromise;
          if (cachedEntries.length > 0 && mod.dojo_wasm_seed_wgsl_cache) {
            this.wgslCacheSeededCount = mod.dojo_wasm_seed_wgsl_cache(
              JSON.stringify(cachedEntries),
            );
          }
        } catch {
          // Persistent WGSL cache is best-effort; never block startup.
        }
        if (this.disposed || browserState?.reloading) return;

        startupGpuDiagnostics.probe?.bind(mod.dojo_wasm_set_pipeline_paused);
        report({ phase: 'renderer' });
        const rendererErrors = new Set<string>();
        let reportedDeviceLoss = false;
        mod.dojo_wasm_set_error_reporter?.((source, message) => {
          // Bevy 0.20's terminal device-loss event must get through even when shader or
          // validation diagnostics have already used the normal error budget.
          if (source === 'bevy_render::error_handler' && message.startsWith('Caught DeviceLost error:')) {
            if (reportedDeviceLoss) return;
            reportedDeviceLoss = true;
            dojoConsole.error('wasm', source, message);
            options.onRendererError?.(source, message, true);
            return;
          }
          const key = `[${source}] ${message}`;
          if (rendererErrors.size >= 5 || rendererErrors.has(key)) return;
          rendererErrors.add(key);
          dojoConsole.error('wasm', source, message);
          options.onRendererError?.(source, message);
        });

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
            const maxDeviceScale = globalThis.matchMedia?.('(pointer: coarse)').matches
              ? Math.min(globalThis.devicePixelRatio || 1, TOUCH_VIEWPORT_DPR_LIMIT)
              : undefined;
            mod.dojo_wasm_start(`#${NATIVE_WGPU_CANVAS_ID}`, baseUrl, maxDeviceScale);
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

        const hasQueuedScene = this.pendingCommands.some((c) => c.type === 'LoadScene');
        options.onAfterStart?.(hasQueuedScene);

        if (this.pendingCommands.length > 0) {
          const queued = this.pendingCommands.splice(0, this.pendingCommands.length);
          for (const cmd of queued) {
            this.sendCommandNow(cmd);
          }
        }

        if (this.activeHostEl && this.activeHostEl.isConnected) {
          this.attachToHost(this.activeHostEl);
        }

        const startup = startupProgress.getSnapshot();
        if (!startup.active || startup.error) this.finishStartup();
        this.startWgslCachePersistence();
        this.startPolling();
        for (const fn of this.mountedListeners) fn();
        dojoConsole.info(
          'wasm',
          'WasmRuntimeKernel',
          `Mounted Rust/Bevy WebGPU WASM kernel v${mod.dojo_wasm_version()}; waiting for first frame`,
        );
      } catch (err) {
        this.mountPromise = null;
        if (browserState && browserState.kernel === this && !this.started) {
          browserState.booting = false;
        }
        const { message, stack } = describeConsoleError(err);
        dojoConsole.error(
          'wasm',
          'WasmRuntimeKernel',
          `Failed to start dojo-web WASM backend: ${message}`,
          { stack },
        );
        throw err;
      }
    })();

    this.mountPromise = run;
    return run;
  }

  public readStartup(out: Uint32Array): boolean {
    if (!this.isStarted) return false;
    if (!this.wasm?.dojo_wasm_read_startup) {
      startupProgress.fail('WASM 版本与编辑器不匹配，请刷新页面加载最新运行时。');
      return false;
    }
    this.wasm.dojo_wasm_read_startup(out);
    const error = this.wasm.dojo_wasm_startup_error?.();
    if (error) startupProgress.fail(error);
    return true;
  }

  public validateWesl(source: string): string {
    return this.wasm?.dojo_wasm_validate_wesl?.(source) ?? 'WESL validator is not ready.';
  }

  private flushWgslCache(logStats = false): void {
    const mod = this.wasm;
    if (!mod) return;
    if (logStats && !this.wgslStatsLogged) {
      this.wgslStatsLogged = true;
      const elapsed = this.wgslBootStartedAt > 0 ? performance.now() - this.wgslBootStartedAt : undefined;
      wgslShaderCache.logStats(mod.dojo_wasm_wgsl_cache_stats?.(), this.wgslCacheSeededCount, elapsed);
    }
    const drained = mod.dojo_wasm_drain_wgsl_cache?.();
    if (drained) {
      void wgslShaderCache.persistCompiledJson(drained);
    }
  }

  private startWgslCachePersistence(): void {
    if (this.wgslFlushTimer !== null) return;
    this.wgslFlushTimer = setInterval(() => {
      if (!this.disposed) this.flushWgslCache(false);
    }, 5000);
    if (typeof window !== 'undefined' && !this.removePageHideListener) {
      const onHide = () => this.flushWgslCache(false);
      window.addEventListener('pagehide', onHide);
      this.removePageHideListener = () => window.removeEventListener('pagehide', onHide);
    }
  }

  public finishStartup(): void {
    this.wasm?.dojo_wasm_finish_startup?.();
    this.flushWgslCache(true);
  }

  private sendCommandNow(cmd: RuntimeCommand): void {
    if (!this.wasm || this.disposed) return;
    if (cmd.type === 'ExitPlayMode' || cmd.type === 'EnterPlayMode') {
      this.clearStagedDamageNumbers();
    }
    try {
      this.wasm.dojo_wasm_send_command(JSON.stringify(cmd));
      if (cmd.type === 'SetActiveViewport') startupProgress.viewport(cmd.id);
    } catch (err) {
      dojoConsole.warn(
        'engine',
        'WasmRuntimeKernel',
        `RuntimeCommand failed (${cmd.type}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  public sendCommand(cmd: RuntimeCommand): void {
    if (this.disposed) return;
    if (!this.wasm || !this.started) {
      if (cmd.type === 'LoadScene') {
        for (let i = this.pendingCommands.length - 1; i >= 0; i--) {
          if (this.pendingCommands[i].type === 'LoadScene') {
            this.pendingCommands.splice(i, 1);
          }
        }
      }
      if (this.pendingCommands.length >= MAX_PENDING_COMMANDS) {
        this.pendingCommands.shift();
      }
      this.pendingCommands.push(cmd);
      return;
    }
    this.sendCommandNow(cmd);
  }

  public request<K extends RuntimeRequestType>(
    payload: RuntimeRequestMap[K] & { type: K },
    timeoutMs = 1500,
  ): Promise<RuntimeResponseMap[K] | null> {
    if (this.disposed || !this.wasm || !this.started) {
      return Promise.resolve(null);
    }
    const requestId = this.nextRequestId++;
    const cmd = { ...payload, requestId } as RuntimeCommand;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingRequests.set(requestId, {
        resolve: resolve as (res: RuntimeResponseEvent | null) => void,
        timer,
      });
      this.sendCommandNow(cmd);
    });
  }

  public setInput(frame: Partial<ViewportInputFrame>): void {
    if (!this.wasm?.dojo_wasm_set_input || this.disposed) return;
    if (frame.viewportWidth !== undefined) this.lastInputState.viewportWidth = frame.viewportWidth;
    if (frame.viewportHeight !== undefined) this.lastInputState.viewportHeight = frame.viewportHeight;
    if (frame.dpr !== undefined) this.lastInputState.dpr = frame.dpr;
    if (frame.pointerX !== undefined) this.lastInputState.pointerX = frame.pointerX;
    if (frame.pointerY !== undefined) this.lastInputState.pointerY = frame.pointerY;
    if (frame.buttonsMask !== undefined) this.lastInputState.buttonsMask = frame.buttonsMask;
    if (frame.modifiersMask !== undefined) this.lastInputState.modifiersMask = frame.modifiersMask;
    if (frame.moveAxisX !== undefined) this.lastInputState.moveAxisX = frame.moveAxisX;
    if (frame.moveAxisY !== undefined) this.lastInputState.moveAxisY = frame.moveAxisY;
    if (frame.keysDownMask !== undefined) this.lastInputState.keysDownMask = frame.keysDownMask;

    const payload: ViewportInputFrame = {
      ...this.lastInputState,
      pointerDeltaX: frame.pointerDeltaX ?? 0,
      pointerDeltaY: frame.pointerDeltaY ?? 0,
      wheelDeltaY: frame.wheelDeltaY ?? 0,
      orbitDeltaYaw: frame.orbitDeltaYaw ?? 0,
      orbitDeltaPitch: frame.orbitDeltaPitch ?? 0,
      panDeltaX: frame.panDeltaX ?? 0,
      panDeltaY: frame.panDeltaY ?? 0,
      zoomDelta: frame.zoomDelta ?? 0,
      keysPressedMask: frame.keysPressedMask ?? 0,
    };
    try {
      this.wasm.dojo_wasm_set_input(JSON.stringify(payload));
    } catch {
      // ignore transient malformed frame
    }
  }

  public hitTestGizmo(ndcX: number, ndcY: number): string | null {
    if (this.disposed || !this.wasm?.dojo_wasm_gizmo_hit_test || !this.started) {
      return null;
    }
    const axis = this.wasm.dojo_wasm_gizmo_hit_test(ndcX, ndcY);
    return axis && axis.length > 0 ? axis : null;
  }

  public hitTestHud(x: number, y: number): boolean {
    if (this.disposed || !this.wasm?.dojo_wasm_hit_test_hud || !this.started) {
      return false;
    }
    return Boolean(this.wasm.dojo_wasm_hit_test_hud(x, y));
  }

  public queryPhysics(req: PhysicsQueryRequest): PhysicsQueryResponse {
    if (this.disposed || !this.wasm?.dojo_wasm_physics_query || !this.started) {
      return { hits: [] };
    }
    try {
      const raw = this.wasm.dojo_wasm_physics_query(JSON.stringify(req));
      if (!raw) return { hits: [] };
      const parsed = JSON.parse(raw) as PhysicsQueryResponse;
      return Array.isArray(parsed?.hits) ? parsed : { hits: [] };
    } catch {
      return { hits: [] };
    }
  }

  public queryBoneWorldPosition(
    entityId: string,
    boneName: string,
    offset?: { x: number; y: number; z: number },
  ): { x: number; y: number; z: number } | null {
    if (this.disposed || !this.wasm?.dojo_wasm_query_bone_pose || !this.started) {
      return null;
    }
    try {
      const raw = this.wasm.dojo_wasm_query_bone_pose(
        entityId,
        boneName,
        offset?.x ?? 0,
        offset?.y ?? 0,
        offset?.z ?? 0,
      );
      if (!raw || raw === 'null') return null;
      const arr = JSON.parse(raw) as number[];
      if (Array.isArray(arr) && arr.length >= 3) {
        return { x: Number(arr[0]) || 0, y: Number(arr[1]) || 0, z: Number(arr[2]) || 0 };
      }
      return null;
    } catch {
      return null;
    }
  }

  public readTelemetry(): Float32Array {
    if (this.wasm && !this.disposed) {
      this.wasm.dojo_wasm_read_telemetry(this.telemetryView);
    }
    return this.telemetryView;
  }

  public queryBoneWorldPose(
    entityId: string,
    boneName: string,
    offset?: { x: number; y: number; z: number },
  ): { position: [number, number, number]; rotation: [number, number, number, number] } | null {
    if (this.disposed || !this.wasm?.dojo_wasm_query_bone_transform || !this.started) {
      return null;
    }
    try {
      const raw = this.wasm.dojo_wasm_query_bone_transform(
        entityId,
        boneName,
        offset?.x ?? 0,
        offset?.y ?? 0,
        offset?.z ?? 0,
      );
      const parsed = JSON.parse(raw) as {
        position?: unknown;
        rotation?: unknown;
      } | null;
      if (
        !parsed ||
        !Array.isArray(parsed.position) ||
        parsed.position.length < 3 ||
        !Array.isArray(parsed.rotation) ||
        parsed.rotation.length < 4
      ) {
        return null;
      }
      const p = parsed.position;
      const r = parsed.rotation;
      if (
        typeof p[0] !== 'number' ||
        typeof p[1] !== 'number' ||
        typeof p[2] !== 'number' ||
        typeof r[0] !== 'number' ||
        typeof r[1] !== 'number' ||
        typeof r[2] !== 'number' ||
        typeof r[3] !== 'number'
      ) {
        return null;
      }
      return {
        position: [p[0], p[1], p[2]],
        rotation: [r[0], r[1], r[2], r[3]],
      };
    } catch {
      return null;
    }
  }

  public setStatUnitEnabled(enabled: boolean): void {
    if (this.isStarted) this.wasm?.dojo_wasm_set_stat_unit_enabled?.(enabled);
  }

  public readStatUnit(out: Float32Array): void {
    if (this.isStarted) this.wasm?.dojo_wasm_read_stat_unit?.(out);
  }

  public readRenderPerformance(out: Float32Array): boolean {
    if (!this.isStarted || !this.wasm?.dojo_wasm_read_render_performance) return false;
    this.wasm.dojo_wasm_read_render_performance(out);
    return true;
  }

  public resetRenderPerformance(): void {
    if (this.isStarted) this.wasm?.dojo_wasm_reset_render_performance?.();
  }

  public isPerfTraceSupported(): boolean {
    if (!this.isStarted || !this.wasm?.dojo_wasm_perf_trace_supported) return false;
    return this.wasm.dojo_wasm_perf_trace_supported();
  }

  public isPerfTraceRecording(): boolean {
    if (!this.isStarted || !this.wasm?.dojo_wasm_perf_trace_is_recording) return false;
    return this.wasm.dojo_wasm_perf_trace_is_recording();
  }

  public startPerfTrace(maxEvents = 200_000, minSpanUs = 5): boolean {
    if (!this.isStarted || !this.wasm?.dojo_wasm_perf_trace_start) return false;
    return this.wasm.dojo_wasm_perf_trace_start(maxEvents, minSpanUs);
  }

  public stopPerfTrace(): string | null {
    if (!this.isStarted || !this.wasm?.dojo_wasm_perf_trace_stop) return null;
    return this.wasm.dojo_wasm_perf_trace_stop();
  }

  public registerJsonAsset(kind: JsonAssetKind, relPath: string, json: string): boolean {
    if (!this.wasm?.dojo_wasm_register_json_asset || this.disposed) return false;
    this.wasm.dojo_wasm_register_json_asset(kind, relPath, json);
    return true;
  }

  public registerDanim(relPath: string, bytes: Uint8Array): boolean {
    if (!this.wasm?.dojo_wasm_register_danim || this.disposed) return false;
    this.wasm.dojo_wasm_register_danim(relPath, bytes);
    return true;
  }

  public commitMotionSource(sourcePath: string): boolean {
    if (!this.wasm?.dojo_wasm_commit_mm_source || this.disposed) return false;
    this.wasm.dojo_wasm_commit_mm_source(sourcePath);
    return true;
  }

  public preloadAssetBytes(relPath: string, bytes: Uint8Array): boolean {
    if (!this.wasm?.dojo_wasm_preload_asset_bytes || this.disposed) return false;
    this.wasm.dojo_wasm_preload_asset_bytes(relPath, bytes);
    return true;
  }

  public evictPreloadedAsset(relPath: string): void {
    if (this.disposed) return;
    this.wasm?.dojo_wasm_evict_preloaded_asset?.(relPath);
  }

  private resetDamageStagingViews(): void {
    this.damageStagingPtr = 0;
    this.damageStagingCap = 0;
    this.damageStagingBuffer = null;
    this.damageStagingF32 = null;
    this.damageStagingI32 = null;
    this.damageStagingU32 = null;
    this.damageStagedRunId = 0;
    this.damageStagedCount = 0;
  }

  private ensureDamageStagingViews(): boolean {
    const wasm = this.wasm;
    const mem = this.wasmMemory;
    if (!wasm || !mem || this.disposed) return false;
    if (this.damageStagingCap === 0) {
      const getPtr = wasm.dojo_wasm_damage_staging_ptr;
      const getCap = wasm.dojo_wasm_damage_staging_cap;
      if (!getPtr || !getCap || !wasm.dojo_wasm_damage_commit) return false;
      const ptr = getPtr() >>> 0;
      const cap = getCap() >>> 0;
      if (cap === 0 || (ptr & 3) !== 0) return false;
      this.damageStagingPtr = ptr;
      this.damageStagingCap = cap;
    }
    const buf = mem.buffer;
    if (
      this.damageStagingBuffer !== buf ||
      !this.damageStagingF32 ||
      !this.damageStagingI32 ||
      !this.damageStagingU32
    ) {
      const words = this.damageStagingCap * DAMAGE_RECORD_WORDS;
      if (this.damageStagingPtr + words * 4 > buf.byteLength) return false;
      this.damageStagingF32 = new Float32Array(buf, this.damageStagingPtr, words);
      this.damageStagingI32 = new Int32Array(buf, this.damageStagingPtr, words);
      this.damageStagingU32 = new Uint32Array(buf, this.damageStagingPtr, words);
      this.damageStagingBuffer = buf;
    }
    return true;
  }

  /**
   * Stage one floating damage number directly into WASM linear memory (zero JS heap allocation).
   * Auto-commits if the staging buffer fills to capacity; otherwise call `flushDamageNumbers(runId)`
   * once at the end of the step/burst.
   */
  public stageDamageNumber(
    runId: number,
    value: number,
    x: number,
    y: number,
    z: number,
    fillRgba = 0,
    outlineRgba = 0,
    scale = 1,
    flags = 0,
    durationSec = 0,
  ): void {
    if (!this.started || !this.ensureDamageStagingViews()) return;
    if (this.damageStagedCount === 0) {
      this.damageStagedRunId = runId;
    } else if (this.damageStagedRunId !== runId) {
      this.damageStagedCount = 0;
      this.damageStagedRunId = runId;
    }
    const base = this.damageStagedCount * DAMAGE_RECORD_WORDS;
    let durationMs = 0;
    if (durationSec > 0 && Number.isFinite(durationSec)) {
      const ms = Math.round(durationSec * 1000);
      durationMs = ms < 1 ? 1 : ms > 0xffff ? 0xffff : ms;
    }
    this.damageStagingF32![base] = x;
    this.damageStagingF32![base + 1] = y;
    this.damageStagingF32![base + 2] = z;
    this.damageStagingI32![base + 3] = value | 0;
    this.damageStagingU32![base + 4] = fillRgba >>> 0;
    this.damageStagingU32![base + 5] = outlineRgba >>> 0;
    this.damageStagingF32![base + 6] = scale;
    this.damageStagingU32![base + 7] = (((flags & 0xffff) << 16) | (durationMs & 0xffff)) >>> 0;
    this.damageStagedCount += 1;
    if (this.damageStagedCount >= this.damageStagingCap) {
      this.flushDamageNumbers(runId);
    }
  }

  public flushDamageNumbers(runId?: number): void {
    const count = this.damageStagedCount;
    if (count === 0) return;
    const stagedRunId = this.damageStagedRunId;
    this.damageStagedCount = 0;
    if (this.disposed || !this.started) return;
    const targetRunId = runId ?? stagedRunId;
    if (targetRunId !== stagedRunId) return;
    this.wasm?.dojo_wasm_damage_commit?.(targetRunId >>> 0, count >>> 0);
  }

  public clearStagedDamageNumbers(): void {
    this.damageStagedCount = 0;
    this.damageStagedRunId = 0;
  }

  private resetSurfaceStagingViews(): void {
    this.surfaceDeltaPtr = 0;
    this.surfaceDeltaCap = 0;
    this.surfaceDeltaBuffer = null;
    this.surfaceDeltaU32 = null;
    this.surfaceBurstPtr = 0;
    this.surfaceBurstCap = 0;
    this.surfaceBurstBuffer = null;
    this.surfaceBurstU32 = null;
    this.surfaceGroundPtr = 0;
    this.surfaceGroundCap = 0;
    this.surfaceGroundBuffer = null;
    this.surfaceGroundU32 = null;
  }

  private ensureSurfaceDeltaView(): Uint32Array | null {
    const wasm = this.wasm;
    const mem = this.wasmMemory;
    if (!wasm || !mem || this.disposed) return null;
    if (this.surfaceDeltaCap === 0) {
      const getPtr = wasm.dojo_wasm_surface_delta_ptr;
      const getCap = wasm.dojo_wasm_surface_delta_cap;
      if (!getPtr || !getCap || !wasm.dojo_wasm_surface_delta_commit) return null;
      const ptr = getPtr() >>> 0;
      const cap = getCap() >>> 0;
      if (cap === 0 || (ptr & 3) !== 0) return null;
      this.surfaceDeltaPtr = ptr;
      this.surfaceDeltaCap = cap;
    }
    const buf = mem.buffer;
    if (this.surfaceDeltaBuffer !== buf || !this.surfaceDeltaU32) {
      const words = this.surfaceDeltaCap * SURFACE_DELTA_WORDS;
      if (this.surfaceDeltaPtr + words * 4 > buf.byteLength) return null;
      this.surfaceDeltaU32 = new Uint32Array(buf, this.surfaceDeltaPtr, words);
      this.surfaceDeltaBuffer = buf;
    }
    return this.surfaceDeltaU32;
  }

  private ensureSurfaceBurstView(): Uint32Array | null {
    const wasm = this.wasm;
    const mem = this.wasmMemory;
    if (!wasm || !mem || this.disposed) return null;
    if (this.surfaceBurstCap === 0) {
      const getPtr = wasm.dojo_wasm_surface_burst_ptr;
      const getCap = wasm.dojo_wasm_surface_burst_cap;
      if (!getPtr || !getCap || !wasm.dojo_wasm_surface_burst_commit) return null;
      const ptr = getPtr() >>> 0;
      const cap = getCap() >>> 0;
      if (cap === 0 || (ptr & 3) !== 0) return null;
      this.surfaceBurstPtr = ptr;
      this.surfaceBurstCap = cap;
    }
    const buf = mem.buffer;
    if (this.surfaceBurstBuffer !== buf || !this.surfaceBurstU32) {
      const words = this.surfaceBurstCap * SURFACE_BURST_WORDS;
      if (this.surfaceBurstPtr + words * 4 > buf.byteLength) return null;
      this.surfaceBurstU32 = new Uint32Array(buf, this.surfaceBurstPtr, words);
      this.surfaceBurstBuffer = buf;
    }
    return this.surfaceBurstU32;
  }

  private ensureSurfaceGroundView(): Uint32Array | null {
    const wasm = this.wasm;
    const mem = this.wasmMemory;
    if (!wasm || !mem || this.disposed) return null;
    if (this.surfaceGroundCap === 0) {
      const getPtr = wasm.dojo_wasm_surface_ground_ptr;
      const getCap = wasm.dojo_wasm_surface_ground_cap;
      if (!getPtr || !getCap || !wasm.dojo_wasm_surface_ground_sample) return null;
      const ptr = getPtr() >>> 0;
      const cap = getCap() >>> 0;
      if (cap === 0 || (ptr & 3) !== 0) return null;
      this.surfaceGroundPtr = ptr;
      this.surfaceGroundCap = cap;
    }
    const buf = mem.buffer;
    if (this.surfaceGroundBuffer !== buf || !this.surfaceGroundU32) {
      const words = this.surfaceGroundCap * SURFACE_GROUND_WORDS;
      if (this.surfaceGroundPtr + words * 4 > buf.byteLength) return null;
      this.surfaceGroundU32 = new Uint32Array(buf, this.surfaceGroundPtr, words);
      this.surfaceGroundBuffer = buf;
    }
    return this.surfaceGroundU32;
  }

  public configureSurfaceField(cellSize: number): void {
    if (this.disposed || !this.started) return;
    if (!Number.isFinite(cellSize) || cellSize <= 0) return;
    this.wasm?.dojo_wasm_surface_configure?.(cellSize);
  }

  public clearSurfaceField(): void {
    if (this.disposed || !this.started) return;
    this.wasm?.dojo_wasm_surface_clear?.();
  }

  public commitSurfaceDeltas(runId: number, words: Uint32Array, count: number): void {
    if (count <= 0) return;
    if (this.disposed || !this.started) return;
    const view = this.ensureSurfaceDeltaView();
    const commit = this.wasm?.dojo_wasm_surface_delta_commit;
    if (!view || !commit) return;
    const maxRecords = Math.min(count | 0, Math.floor(words.length / SURFACE_DELTA_WORDS));
    if (maxRecords <= 0) return;
    const cap = this.surfaceDeltaCap;
    const runIdBig = BigInt(runId >>> 0);
    let offset = 0;
    while (offset < maxRecords) {
      const chunk = Math.min(cap, maxRecords - offset);
      const srcBase = offset * SURFACE_DELTA_WORDS;
      const wordCount = chunk * SURFACE_DELTA_WORDS;
      const dst = offset === 0 ? view : this.ensureSurfaceDeltaView();
      if (!dst) return;
      for (let i = 0; i < wordCount; i++) {
        dst[i] = words[srcBase + i];
      }
      commit(runIdBig, chunk >>> 0);
      offset += chunk;
    }
  }

  public commitSurfaceBursts(runId: number, words: Uint32Array, count: number): void {
    if (count <= 0) return;
    if (this.disposed || !this.started) return;
    const view = this.ensureSurfaceBurstView();
    const commit = this.wasm?.dojo_wasm_surface_burst_commit;
    if (!view || !commit) return;
    const maxRecords = Math.min(count | 0, Math.floor(words.length / SURFACE_BURST_WORDS));
    if (maxRecords <= 0) return;
    const cap = this.surfaceBurstCap;
    const runIdBig = BigInt(runId >>> 0);
    let offset = 0;
    while (offset < maxRecords) {
      const chunk = Math.min(cap, maxRecords - offset);
      const srcBase = offset * SURFACE_BURST_WORDS;
      const wordCount = chunk * SURFACE_BURST_WORDS;
      const dst = offset === 0 ? view : this.ensureSurfaceBurstView();
      if (!dst) return;
      for (let i = 0; i < wordCount; i++) {
        dst[i] = words[srcBase + i];
      }
      commit(runIdBig, chunk >>> 0);
      offset += chunk;
    }
  }

  public sampleSurfaceGroundBatch(inOutWords: Uint32Array, count: number): number {
    if (count <= 0) return 0;
    const maxRecords = Math.min(count | 0, Math.floor(inOutWords.length / SURFACE_GROUND_WORDS));
    if (maxRecords <= 0) return 0;
    if (this.disposed || !this.started) {
      for (let i = 0; i < maxRecords; i++) {
        inOutWords[i * SURFACE_GROUND_WORDS + 3] = 0;
      }
      return 0;
    }
    const sample = this.wasm?.dojo_wasm_surface_ground_sample;
    if (!sample || !this.ensureSurfaceGroundView()) {
      for (let i = 0; i < maxRecords; i++) {
        inOutWords[i * SURFACE_GROUND_WORDS + 3] = 0;
      }
      return 0;
    }
    const cap = this.surfaceGroundCap;
    let totalProcessed = 0;
    let offset = 0;
    while (offset < maxRecords) {
      const inView = this.ensureSurfaceGroundView();
      if (!inView) break;
      const chunk = Math.min(cap, maxRecords - offset);
      const baseWord = offset * SURFACE_GROUND_WORDS;
      const wordCount = chunk * SURFACE_GROUND_WORDS;
      for (let i = 0; i < wordCount; i++) {
        inView[i] = inOutWords[baseWord + i];
      }
      const processed = sample(chunk >>> 0) >>> 0;
      // Re-fetch view in case Rapier query allocations grew WASM linear memory.
      const outView = this.ensureSurfaceGroundView();
      if (!outView) break;
      for (let i = 0; i < wordCount; i++) {
        inOutWords[baseWord + i] = outView[i];
      }
      totalProcessed += processed;
      offset += chunk;
    }
    return totalProcessed;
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
        const tracing = isJsPerfTraceRecording();
        const t0 = tracing ? performance.now() : 0;
        const raw = this.wasm.dojo_wasm_drain_events();
        if (raw && raw !== '[]') {
          try {
            const events = JSON.parse(raw) as RuntimeEvent[];
            const tParseEnd = tracing ? performance.now() : 0;
            if (tracing && tParseEnd - t0 >= 0.05) {
              recordJsPerfSpan('js:drain_parse', 'js', t0, tParseEnd - t0);
            }
            for (const ev of events) {
              const tEv = tracing ? performance.now() : 0;
              startupProgress.event(ev);
              if (
                ev.type === 'PickResult' ||
                ev.type === 'SceneDropPointResult' ||
                ev.type === 'ClothDiagnostics'
              ) {
                const pending = this.pendingRequests.get(ev.requestId);
                if (pending) {
                  clearTimeout(pending.timer);
                  this.pendingRequests.delete(ev.requestId);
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
              if (tracing) {
                const evDur = performance.now() - tEv;
                if (evDur >= 0.08) {
                  recordJsPerfSpan(`js:ev:${ev.type}`, 'js', tEv, evDur);
                }
              }
            }
          } catch {
            // ignore malformed event batch
          }
          if (tracing) {
            recordJsPerfSpan('js:drain_events', 'js', t0, performance.now() - t0);
          }
        }
      }
      this.pollRafId = requestAnimationFrame(tick);
    };
    this.pollRafId = requestAnimationFrame(tick);
  }

  public dispose(): void {
    this.flushWgslCache(false);
    if (this.wgslFlushTimer !== null) {
      clearInterval(this.wgslFlushTimer);
      this.wgslFlushTimer = null;
    }
    this.removePageHideListener?.();
    this.removePageHideListener = null;
    this.disposed = true;
    this.wasm?.dojo_wasm_set_error_reporter?.();
    if (this.pollRafId) {
      cancelAnimationFrame(this.pollRafId);
      this.pollRafId = 0;
    }
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pendingRequests.clear();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.activeHostEl = null;
    this.canvas?.remove();
    this.canvas = null;
    this.parkingContainer?.remove();
    this.parkingContainer = null;
    this.pendingCommands.length = 0;
    this.eventListeners.clear();
    this.mountedListeners.clear();
    this.wasmMemory = null;
    this.resetDamageStagingViews();
    this.resetSurfaceStagingViews();
  }
}

if (import.meta.hot) {
  import.meta.hot.accept(() => {
    triggerNativeWasmFullReload('WASM runtime kernel updated via HMR');
  });
  import.meta.hot.dispose(() => {
    const state = getBrowserWasmState();
    if (state && (state.booting || state.started)) {
      triggerNativeWasmFullReload(
        'WASM runtime kernel disposed during active WebGPU session',
      );
    }
  });
}
