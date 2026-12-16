import { getSharedWasmKernel } from '../runtime/WasmRuntimeKernel';
import { renderPerformance } from './RenderPerformance';

export interface BevyTraceSummaryRow {
  name: string;
  cat: string;
  calls: number;
  totalMs: number;
  selfMs: number;
  meanMs: number;
  meanPerFrameMs: number;
  selfPerFrameMs: number;
  maxMs: number;
}

export interface BevyTracePayload {
  supported: boolean;
  frames: number;
  durationMs: number;
  timerResolutionUs: number;
  truncated: boolean;
  recordedEvents: number;
  droppedEvents: number;
  minSpanUs: number;
  summary: BevyTraceSummaryRow[];
  traceEvents: Array<{
    name: string;
    cat: string;
    ph: string;
    ts: number;
    dur: number;
    pid: number;
    tid: number;
  }>;
}

export interface WebGpuCallSummary {
  supported: boolean;
  frames: number;
  elapsedMs: number;
  countsPerFrame: Record<string, number>;
  writeBufferKbPerFrame: number;
  createBufferKbPerFrame: number;
  buffersByLabelPerFrame: Record<string, number>;
  bindGroupsByLabelPerFrame: Record<string, number>;
  renderPassesByLabelPerFrame: Record<string, number>;
  computePassesByLabelPerFrame: Record<string, number>;
}

export interface PerfCaptureResult {
  captureId: string;
  capturedAt: string;
  device: string;
  meta: {
    clientId: string;
    device: string;
    userAgent: string;
    dpr: number;
    screen: { width: number; height: number };
    viewport: { width: number; height: number };
    canvas: { width: number; height: number; cssWidth: number; cssHeight: number };
    perfTraceSupported: boolean;
  };
  features: ReturnType<typeof renderPerformance.getFeatures>;
  timings: ReturnType<typeof renderPerformance.getSnapshot>;
  bevyTraceMeta: Omit<BevyTracePayload, 'summary' | 'traceEvents'> | null;
  summary: BevyTraceSummaryRow[];
  gpuCalls: WebGpuCallSummary | null;
  traceEventCount: number;
  savedFiles?: { summary: string; trace: string };
}

export interface PerfStreamSnapshot {
  devServerAvailable: boolean;
  connected: boolean;
  clientId: string;
  device: string;
  perfTraceSupported: boolean;
  streaming: boolean;
  recording: boolean;
  recordingReason: string;
  lastCapture: PerfCaptureResult | null;
  lastError: string | null;
}

export interface CaptureOptions {
  captureId?: string;
  durationMs?: number;
  minSpanUs?: number;
  maxEvents?: number;
  includeGpu?: boolean;
  uploadToServer?: boolean;
  reason?: string;
}

function detectDeviceTag(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  const isIpad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && (navigator.maxTouchPoints ?? 0) > 1);
  const os = isIpad
    ? 'ipad'
    : /iPhone/i.test(ua)
      ? 'iphone'
      : /Windows/i.test(ua)
        ? 'windows'
        : /Android/i.test(ua)
          ? 'android'
          : /Mac OS X|Macintosh/i.test(ua)
            ? 'macos'
            : /Linux/i.test(ua)
              ? 'linux'
              : 'unknown';
  const browser = /Edg\//i.test(ua)
    ? 'edge'
    : /Chrome\//i.test(ua)
      ? 'chrome'
      : /Safari\//i.test(ua)
        ? 'safari'
        : /Firefox\//i.test(ua)
          ? 'firefox'
          : 'browser';
  return `${os}-${browser}`;
}

function makeClientId(device: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${device}-${rand}`;
}

function perfEndpointBase(): string {
  const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
  return `${base}/__dojo_perf`;
}

/**
 * Temporarily wraps WebGPU prototypes ONLY during an active capture window, then restores them
 * cleanly so steady-state frames pay zero instrumentation overhead.
 */
class WebGpuCallSession {
  private restorers: Array<() => void> = [];
  private startedAt = 0;
  private frames = 0;
  private counts: Record<string, number> = Object.create(null);
  private buffersByLabel: Record<string, number> = Object.create(null);
  private bindGroupsByLabel: Record<string, number> = Object.create(null);
  private renderPassesByLabel: Record<string, number> = Object.create(null);
  private computePassesByLabel: Record<string, number> = Object.create(null);
  private writeBufferBytes = 0;
  private createBufferBytes = 0;
  private installed = false;

  start(): boolean {
    this.startedAt = performance.now();
    const g = globalThis as unknown as Record<string, { prototype?: Record<string, unknown> } | undefined>;
    const inc = (map: Record<string, number>, key: string, n = 1) => {
      map[key] = (map[key] || 0) + n;
    };
    const wrap = (
      ctorName: string,
      method: string,
      onCall: (args: unknown[]) => void,
    ) => {
      const proto = g[ctorName]?.prototype;
      if (!proto || typeof proto[method] !== 'function') return;
      const orig = proto[method] as (...args: unknown[]) => unknown;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        try {
          onCall(args);
        } catch {
          // Never interfere with WebGPU execution
        }
        return orig.apply(this, args);
      };
      try {
        proto[method] = wrapped;
        this.restorers.push(() => {
          if (proto[method] === wrapped) proto[method] = orig;
        });
        this.installed = true;
      } catch {
        // Ignore read-only prototype properties on restrictive browsers
      }
    };

    wrap('GPUCanvasContext', 'getCurrentTexture', () => {
      this.frames++;
      inc(this.counts, 'getCurrentTexture');
    });
    wrap('GPUDevice', 'createBuffer', ([desc]) => {
      inc(this.counts, 'createBuffer');
      const d = desc as { label?: string; size?: number; usage?: number } | undefined;
      const label = d?.label || '<unlabeled>';
      this.createBufferBytes += Number(d?.size || 0);
      inc(this.buffersByLabel, `${label} (usage=${d?.usage ?? 0})`);
    });
    wrap('GPUDevice', 'createBindGroup', ([desc]) => {
      inc(this.counts, 'createBindGroup');
      const d = desc as { label?: string } | undefined;
      inc(this.bindGroupsByLabel, d?.label || '<unlabeled>');
    });
    for (const method of [
      'createTexture',
      'createCommandEncoder',
      'createRenderPipeline',
      'createComputePipeline',
      'createShaderModule',
    ]) {
      wrap('GPUDevice', method, () => inc(this.counts, method));
    }
    wrap('GPUQueue', 'writeBuffer', ([, , data, , size]) => {
      inc(this.counts, 'writeBuffer');
      const byteLength =
        typeof size === 'number'
          ? size
          : data && typeof (data as ArrayBufferView).byteLength === 'number'
            ? (data as ArrayBufferView).byteLength
            : 0;
      this.writeBufferBytes += byteLength;
    });
    wrap('GPUQueue', 'submit', ([cmds]) => {
      inc(this.counts, 'queue.submit');
      inc(this.counts, 'submittedCmdBuffers', Array.isArray(cmds) ? cmds.length : 0);
    });
    wrap('GPUCommandEncoder', 'beginRenderPass', ([desc]) => {
      inc(this.counts, 'beginRenderPass');
      const d = desc as { label?: string } | undefined;
      inc(this.renderPassesByLabel, d?.label || '<unlabeled>');
    });
    wrap('GPUCommandEncoder', 'beginComputePass', ([desc]) => {
      inc(this.counts, 'beginComputePass');
      const d = desc as { label?: string } | undefined;
      inc(this.computePassesByLabel, d?.label || '<unlabeled>');
    });
    for (const method of ['copyBufferToBuffer', 'copyTextureToTexture', 'finish']) {
      wrap('GPUCommandEncoder', method, () =>
        inc(this.counts, method === 'finish' ? 'encoder.finish' : method),
      );
    }
    for (const method of [
      'setPipeline',
      'setBindGroup',
      'setVertexBuffer',
      'setIndexBuffer',
      'draw',
      'drawIndexed',
      'drawIndirect',
      'drawIndexedIndirect',
      'end',
    ]) {
      wrap('GPURenderPassEncoder', method, () => inc(this.counts, `rp.${method}`));
    }
    for (const method of ['setPipeline', 'setBindGroup', 'dispatchWorkgroups', 'end']) {
      wrap('GPUComputePassEncoder', method, () => inc(this.counts, `cp.${method}`));
    }
    return this.installed;
  }

  stop(): WebGpuCallSummary {
    for (let i = this.restorers.length - 1; i >= 0; i--) {
      try {
        this.restorers[i]();
      } catch {
        // ignore
      }
    }
    this.restorers = [];
    const elapsedMs = performance.now() - this.startedAt;
    const denom = Math.max(1, this.frames);
    const perFrame = (map: Record<string, number>, limit = 25): Record<string, number> => {
      const out: Record<string, number> = {};
      const entries = Object.entries(map)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit);
      for (const [k, v] of entries) {
        out[k] = Number((v / denom).toFixed(2));
      }
      return out;
    };
    return {
      supported: this.installed,
      frames: this.frames,
      elapsedMs: Number(elapsedMs.toFixed(1)),
      countsPerFrame: perFrame(this.counts, 40),
      writeBufferKbPerFrame: Number((this.writeBufferBytes / denom / 1024).toFixed(1)),
      createBufferKbPerFrame: Number((this.createBufferBytes / denom / 1024).toFixed(1)),
      buffersByLabelPerFrame: perFrame(this.buffersByLabel, 20),
      bindGroupsByLabelPerFrame: perFrame(this.bindGroupsByLabel, 25),
      renderPassesByLabelPerFrame: perFrame(this.renderPassesByLabel, 25),
      computePassesByLabelPerFrame: perFrame(this.computePassesByLabel, 20),
    };
  }
}

class PerfStreamClient {
  private readonly device = detectDeviceTag();
  private readonly clientId = makeClientId(this.device);
  private readonly devServerAvailable = Boolean(import.meta.env.DEV && !import.meta.env.SSR);
  private listeners = new Set<() => void>();
  private eventSource: EventSource | null = null;
  private reconnectTimer: number | null = null;
  private unsubTelemetry: (() => void) | null = null;
  private telemetryInFlight = false;
  private mountBound = false;
  private activeCapture: Promise<PerfCaptureResult> | null = null;
  private lastTraceEvents: BevyTracePayload['traceEvents'] | null = null;
  private snapshot: PerfStreamSnapshot;

  constructor() {
    this.snapshot = {
      devServerAvailable: this.devServerAvailable,
      connected: false,
      clientId: this.clientId,
      device: this.device,
      perfTraceSupported: false,
      streaming: false,
      recording: false,
      recordingReason: '',
      lastCapture: null,
      lastError: null,
    };
  }

  getSnapshot = (): PerfStreamSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.refreshTraceSupport();
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(patch: Partial<PerfStreamSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  refreshTraceSupport(): boolean {
    const supported = getSharedWasmKernel()?.isPerfTraceSupported() ?? false;
    if (supported !== this.snapshot.perfTraceSupported) {
      this.emit({ perfTraceSupported: supported });
    }
    return supported;
  }

  connect(): void {
    if (!this.devServerAvailable || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }
    if (this.eventSource) return;
    const supported = this.refreshTraceSupport();
    const url = `${perfEndpointBase()}/client-stream?clientId=${encodeURIComponent(this.clientId)}&device=${encodeURIComponent(this.device)}&perfTrace=${supported ? '1' : '0'}`;
    const es = new EventSource(url);
    this.eventSource = es;

    es.addEventListener('connected', () => {
      this.emit({ connected: true, lastError: null });
    });

    if (!this.mountBound) {
      const kernel = getSharedWasmKernel();
      if (kernel) {
        this.mountBound = true;
        kernel.onMounted(() => {
          const prev = this.snapshot.perfTraceSupported;
          const nowSupported = this.refreshTraceSupport();
          if (!prev && nowSupported && this.eventSource) {
            this.eventSource.close();
            this.eventSource = null;
            this.connect();
          }
        });
      }
    }

    es.addEventListener('capture', (ev: MessageEvent) => {
      try {
        const cmd = JSON.parse(String(ev.data || '{}')) as CaptureOptions;
        void this.capture({
          ...cmd,
          uploadToServer: true,
          reason: 'Remote server capture',
        });
      } catch (err) {
        this.emit({ lastError: `Invalid capture command: ${String(err)}` });
      }
    });

    es.onerror = () => {
      this.emit({ connected: false });
      es.close();
      if (this.eventSource === es) this.eventSource = null;
      if (this.reconnectTimer === null) {
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, 4000);
      }
    };
  }

  setStreaming = (enabled: boolean): void => {
    if (!this.devServerAvailable) return;
    if (enabled === this.snapshot.streaming) return;
    if (enabled) {
      this.connect();
      this.emit({ streaming: true, lastError: null });
      this.unsubTelemetry = renderPerformance.subscribe(() => {
        void this.pushTelemetry();
      });
      void this.pushTelemetry();
    } else {
      this.unsubTelemetry?.();
      this.unsubTelemetry = null;
      this.emit({ streaming: false });
    }
  };

  private async pushTelemetry(): Promise<void> {
    if (!this.snapshot.streaming || this.telemetryInFlight) return;
    this.telemetryInFlight = true;
    try {
      const supported = this.refreshTraceSupport();
      const body = {
        clientId: this.clientId,
        device: this.device,
        perfTraceSupported: supported,
        capturedAt: new Date().toISOString(),
        features: renderPerformance.getFeatures(),
        timings: renderPerformance.getSnapshot(),
      };
      await fetch(`${perfEndpointBase()}/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      // Transient dev-server restarts should stay silent
    } finally {
      this.telemetryInFlight = false;
    }
  }

  capture = (options: CaptureOptions = {}): Promise<PerfCaptureResult> => {
    if (this.activeCapture) return this.activeCapture;
    this.activeCapture = this.runCapture(options).finally(() => {
      this.activeCapture = null;
    });
    return this.activeCapture;
  };

  private async runCapture(options: CaptureOptions): Promise<PerfCaptureResult> {
    const durationMs = Math.max(250, Math.min(15000, options.durationMs ?? 3000));
    const minSpanUs = Math.max(0, options.minSpanUs ?? 5);
    const maxEvents = Math.max(1000, options.maxEvents ?? 200_000);
    const includeGpu = options.includeGpu !== false;
    const captureId = options.captureId || `ui_${Date.now()}`;
    const kernel = getSharedWasmKernel();

    // Ensure Stat Unit timing sampler is active during capture even if the panel isn't open.
    const unsubPerf = renderPerformance.subscribe(() => {});
    const gpuSession = includeGpu ? new WebGpuCallSession() : null;

    this.emit({
      recording: true,
      recordingReason: options.reason || `Recording ${(durationMs / 1000).toFixed(1)}s…`,
      lastError: null,
    });

    try {
      const traceStarted = kernel?.startPerfTrace(maxEvents, minSpanUs) ?? false;
      gpuSession?.start();

      await new Promise<void>((resolve) => window.setTimeout(resolve, durationMs));

      const gpuCalls = gpuSession ? gpuSession.stop() : null;
      const rawTrace = kernel?.stopPerfTrace();
      let parsedTrace: BevyTracePayload | null = null;
      if (rawTrace) {
        try {
          parsedTrace = JSON.parse(rawTrace) as BevyTracePayload;
        } catch {
          parsedTrace = null;
        }
      }

      const canvas = kernel?.getCanvas();
      const perfTraceSupported = parsedTrace?.supported ?? traceStarted;
      const traceEvents = parsedTrace?.traceEvents ?? [];
      this.lastTraceEvents = traceEvents;

      const meta = {
        clientId: this.clientId,
        device: this.device,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
        screen:
          typeof screen !== 'undefined'
            ? { width: screen.width, height: screen.height }
            : { width: 0, height: 0 },
        viewport:
          typeof window !== 'undefined'
            ? { width: window.innerWidth, height: window.innerHeight }
            : { width: 0, height: 0 },
        canvas: {
          width: canvas?.width ?? 0,
          height: canvas?.height ?? 0,
          cssWidth: canvas?.clientWidth ?? 0,
          cssHeight: canvas?.clientHeight ?? 0,
        },
        perfTraceSupported,
      };

      const bevyTraceMeta = parsedTrace
        ? {
            supported: parsedTrace.supported,
            frames: parsedTrace.frames,
            durationMs: parsedTrace.durationMs,
            timerResolutionUs: parsedTrace.timerResolutionUs,
            truncated: parsedTrace.truncated,
            recordedEvents: parsedTrace.recordedEvents,
            droppedEvents: parsedTrace.droppedEvents,
            minSpanUs: parsedTrace.minSpanUs,
          }
        : null;

      const result: PerfCaptureResult = {
        captureId,
        capturedAt: new Date().toISOString(),
        device: this.device,
        meta,
        features: renderPerformance.getFeatures(),
        timings: renderPerformance.getSnapshot(),
        bevyTraceMeta,
        summary: parsedTrace?.summary ?? [],
        gpuCalls,
        traceEventCount: traceEvents.length,
      };

      const shouldUpload = options.uploadToServer ?? this.devServerAvailable;
      if (shouldUpload && this.devServerAvailable) {
        try {
          const resp = await fetch(`${perfEndpointBase()}/upload`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...result,
              traceEvents,
            }),
          });
          if (resp.ok) {
            const uploaded = (await resp.json()) as {
              files?: { summary: string; trace: string };
            };
            if (uploaded.files) {
              result.savedFiles = uploaded.files;
            }
          }
        } catch (err) {
          this.emit({ lastError: `Upload failed: ${String(err)}` });
        }
      }

      this.emit({
        perfTraceSupported,
        recording: false,
        recordingReason: '',
        lastCapture: result,
      });
      return result;
    } catch (err) {
      gpuSession?.stop();
      kernel?.stopPerfTrace();
      this.emit({
        recording: false,
        recordingReason: '',
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      unsubPerf();
    }
  }

  downloadLastTrace = (): boolean => {
    if (!this.snapshot.lastCapture || !this.lastTraceEvents) return false;
    const payload = {
      traceEvents: this.lastTraceEvents,
      metadata: {
        capturedAt: this.snapshot.lastCapture.capturedAt,
        device: this.snapshot.lastCapture.device,
        meta: this.snapshot.lastCapture.meta,
        timings: this.snapshot.lastCapture.timings,
      },
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dojo-bevy-trace-${this.snapshot.lastCapture.device}-${Date.now()}.trace.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  };
}

export const perfStream = new PerfStreamClient();

declare global {
  interface Window {
    __dojoPerf?: {
      capture: (durationMs?: number, opts?: CaptureOptions) => Promise<PerfCaptureResult>;
      setStreaming: (enabled: boolean) => void;
      downloadLastTrace: () => boolean;
      getStatus: () => PerfStreamSnapshot;
    };
  }
}

export function initPerfStreamBridge(): void {
  if (typeof window === 'undefined') return;
  perfStream.connect();
  window.__dojoPerf = {
    capture: (durationMs = 3000, opts = {}) => perfStream.capture({ ...opts, durationMs }),
    setStreaming: (enabled: boolean) => perfStream.setStreaming(enabled),
    downloadLastTrace: () => perfStream.downloadLastTrace(),
    getStatus: () => perfStream.getSnapshot(),
  };
}
