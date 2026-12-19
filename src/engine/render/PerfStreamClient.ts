import { getSharedWasmKernel, getWasmBuildInfo, type WasmBuildInfo } from '../runtime/WasmRuntimeKernel';
import {
  drainJsPerfTraceEvents,
  startJsPerfTrace,
  stopJsPerfTrace,
  type JsPerfTraceSummary,
} from './JsPerfTrace';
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
    wasmBuild: WasmBuildInfo;
  };
  features: ReturnType<typeof renderPerformance.getFeatures>;
  timings: ReturnType<typeof renderPerformance.getSnapshot>;
  bevyTraceMeta: Omit<BevyTracePayload, 'summary' | 'traceEvents'> | null;
  summary: BevyTraceSummaryRow[];
  jsTrace: JsPerfTraceSummary | null;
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
  recordingMode: 'idle' | 'timed' | 'manual';
  recordingStartedAt: number | null;
  recordingEventsCount: number;
  recordingChunksUploaded: number;
  recordingStreamingToServer: boolean;
  recordingFinalizing: boolean;
  recordingReason: string;
  lastCapture: PerfCaptureResult | null;
  lastError: string | null;
}

export interface ManualRecordingOptions {
  captureId?: string;
  minSpanUs?: number;
  segmentMs?: number;
  includeGpu?: boolean;
  uploadToServer?: boolean;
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

type TraceEventItem = BevyTracePayload['traceEvents'][number];

interface ManualSummaryAccum {
  cat: string;
  calls: number;
  totalMs: number;
  selfMs: number;
  maxMs: number;
}

interface ManualRecordingSession {
  captureId: string;
  minSpanUs: number;
  segmentMs: number;
  sessionStartPerfMs: number;
  segmentStartPerfMs: number;
  unsubPerf: () => void;
  gpuSession: WebGpuCallSession | null;
  rolloverTimer: number | null;
  rolloverInFlight: Promise<void> | null;
  uploadToServerRequested: boolean | undefined;
  serverSessionId: string | null;
  serverSessionFailed: boolean;
  uploadChain: Promise<void>;
  chunksUploaded: number;
  totalEvents: number;
  totalFrames: number;
  totalDurationMs: number;
  timerResolutionUs: number;
  truncated: boolean;
  droppedEvents: number;
  perfTraceSupported: boolean;
  summaryAcc: Map<string, ManualSummaryAccum>;
  localEvents: TraceEventItem[];
  localEventsCapped: boolean;
  stopping: boolean;
}

const LONG_CAPTURE_MAX_SEGMENT_EVENTS = 500_000;
const LONG_CAPTURE_DEFAULT_SEGMENT_MS = 12_000;
const MAX_LOCAL_RETAINED_EVENTS = 1_500_000;
const MAX_UPLOAD_CHUNK_EVENTS = 60_000;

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
  private manualSession: ManualRecordingSession | null = null;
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
      recordingMode: 'idle',
      recordingStartedAt: null,
      recordingEventsCount: 0,
      recordingChunksUploaded: 0,
      recordingStreamingToServer: false,
      recordingFinalizing: false,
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
    if (this.manualSession) {
      return Promise.reject(new Error('Manual recording is currently active'));
    }
    if (this.activeCapture) return this.activeCapture;
    this.activeCapture = this.runCapture(options).finally(() => {
      this.activeCapture = null;
    });
    return this.activeCapture;
  };

  private buildCaptureMeta(perfTraceSupported: boolean): PerfCaptureResult['meta'] {
    const kernel = getSharedWasmKernel();
    const canvas = kernel?.getCanvas();
    return {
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
      wasmBuild: getWasmBuildInfo(),
    };
  }

  private shouldStreamManualSession(session: ManualRecordingSession): boolean {
    if (!this.devServerAvailable) return false;
    return session.uploadToServerRequested ?? this.snapshot.streaming;
  }

  private async ensureServerSession(session: ManualRecordingSession): Promise<string | null> {
    if (session.serverSessionId) return session.serverSessionId;
    if (session.serverSessionFailed || !this.shouldStreamManualSession(session)) return null;
    try {
      const resp = await fetch(`${perfEndpointBase()}/session/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          captureId: session.captureId,
          device: this.device,
        }),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as { sessionId?: string };
      if (!data.sessionId) {
        throw new Error('Missing sessionId');
      }
      session.serverSessionId = data.sessionId;
      this.emit({ recordingStreamingToServer: true });
      return session.serverSessionId;
    } catch (err) {
      session.serverSessionFailed = true;
      this.emit({
        recordingStreamingToServer: false,
        lastError: `Perf server session start failed: ${String(err)}`,
      });
      return null;
    }
  }

  private async uploadEventsChunk(
    session: ManualRecordingSession,
    events: TraceEventItem[],
  ): Promise<void> {
    if (events.length === 0) return;
    const sid = await this.ensureServerSession(session);
    if (!sid) return;
    for (let i = 0; i < events.length; i += MAX_UPLOAD_CHUNK_EVENTS) {
      const slice = events.slice(i, i + MAX_UPLOAD_CHUNK_EVENTS);
      const resp = await fetch(`${perfEndpointBase()}/session/chunk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, events: slice }),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`Chunk upload failed (HTTP ${resp.status}): ${text}`);
      }
      session.chunksUploaded += 1;
      if (this.manualSession === session) {
        this.emit({ recordingChunksUploaded: session.chunksUploaded });
      }
    }
  }

  private mergeManualSegment(
    session: ManualRecordingSession,
    parsedTrace: BevyTracePayload | null,
    jsEvents: TraceEventItem[],
    segmentOffsetUs: number,
  ): TraceEventItem[] {
    const chunkEvents: TraceEventItem[] = [];
    if (parsedTrace) {
      session.perfTraceSupported = session.perfTraceSupported || parsedTrace.supported;
      session.totalFrames += parsedTrace.frames;
      session.totalDurationMs += parsedTrace.durationMs;
      if (parsedTrace.timerResolutionUs > 0) {
        session.timerResolutionUs = parsedTrace.timerResolutionUs;
      }
      if (parsedTrace.truncated) session.truncated = true;
      session.droppedEvents += parsedTrace.droppedEvents;

      for (const row of parsedTrace.summary) {
        const prev = session.summaryAcc.get(row.name);
        if (prev) {
          prev.calls += row.calls;
          prev.totalMs += row.totalMs;
          prev.selfMs += row.selfMs;
          if (row.maxMs > prev.maxMs) prev.maxMs = row.maxMs;
        } else {
          session.summaryAcc.set(row.name, {
            cat: row.cat,
            calls: row.calls,
            totalMs: row.totalMs,
            selfMs: row.selfMs,
            maxMs: row.maxMs,
          });
        }
      }

      for (const ev of parsedTrace.traceEvents) {
        chunkEvents.push({
          ...ev,
          ts: Math.round(ev.ts + segmentOffsetUs),
        });
      }
    }
    for (const ev of jsEvents) {
      chunkEvents.push(ev);
    }
    session.totalEvents += chunkEvents.length;
    return chunkEvents;
  }

  private queueManualChunk(session: ManualRecordingSession, chunkEvents: TraceEventItem[]): void {
    if (chunkEvents.length === 0) return;
    if (this.shouldStreamManualSession(session) && !session.serverSessionFailed) {
      const backlog = session.localEvents.length > 0 ? session.localEvents.splice(0) : [];
      const toSend = backlog.length > 0 ? backlog.concat(chunkEvents) : chunkEvents;
      session.uploadChain = session.uploadChain
        .then(() => this.uploadEventsChunk(session, toSend))
        .catch((err) => {
          session.serverSessionFailed = true;
          this.emit({
            recordingStreamingToServer: false,
            lastError: `Stream chunk failed: ${String(err)}`,
          });
        });
    } else if (!session.localEventsCapped) {
      const remaining = MAX_LOCAL_RETAINED_EVENTS - session.localEvents.length;
      if (remaining > 0) {
        if (chunkEvents.length <= remaining) {
          for (const ev of chunkEvents) session.localEvents.push(ev);
        } else {
          for (let i = 0; i < remaining; i++) session.localEvents.push(chunkEvents[i]);
          session.localEventsCapped = true;
        }
      } else {
        session.localEventsCapped = true;
      }
    }
    if (this.manualSession === session) {
      this.emit({ recordingEventsCount: session.totalEvents });
    }
  }

  private rolloverManualSegment(session: ManualRecordingSession): Promise<void> {
    if (session.stopping || this.manualSession !== session) return Promise.resolve();
    const run = async () => {
      const kernel = getSharedWasmKernel();
      const prevSegStart = session.segmentStartPerfMs;
      const segmentOffsetUs = Math.max(
        0,
        Math.round((prevSegStart - session.sessionStartPerfMs) * 1000),
      );
      const rawTrace = kernel?.stopPerfTrace() ?? null;
      const nextSegStart = performance.now();
      session.segmentStartPerfMs = nextSegStart;
      kernel?.startPerfTrace(LONG_CAPTURE_MAX_SEGMENT_EVENTS, session.minSpanUs);
      const jsEvents = drainJsPerfTraceEvents();

      let parsedTrace: BevyTracePayload | null = null;
      if (rawTrace) {
        try {
          parsedTrace = JSON.parse(rawTrace) as BevyTracePayload;
        } catch {
          parsedTrace = null;
        }
      }
      const chunkEvents = this.mergeManualSegment(session, parsedTrace, jsEvents, segmentOffsetUs);
      this.queueManualChunk(session, chunkEvents);
    };
    const p = run().finally(() => {
      if (session.rolloverInFlight === p) session.rolloverInFlight = null;
    });
    session.rolloverInFlight = p;
    return p;
  }

  startRecording = (options: ManualRecordingOptions = {}): boolean => {
    if (this.manualSession || this.activeCapture) return false;
    const minSpanUs = Math.max(0, options.minSpanUs ?? 5);
    const includeGpu = options.includeGpu !== false;
    const captureId = options.captureId || `long_${Date.now()}`;
    const kernel = getSharedWasmKernel();
    const traceSupported = kernel?.isPerfTraceSupported() ?? false;
    // Release builds only emit ~7 spans/frame (~1k/sec), so rollover every 60s instead of 12s
    // to avoid mid-capture JSON rollover hiccups.
    const defaultSegmentMs = traceSupported ? LONG_CAPTURE_DEFAULT_SEGMENT_MS : 60_000;
    const segmentMs = Math.max(3000, Math.min(120_000, options.segmentMs ?? defaultSegmentMs));

    const unsubPerf = renderPerformance.subscribe(() => {});
    const gpuSession = includeGpu ? new WebGpuCallSession() : null;
    const nowPerf = performance.now();
    const traceStarted = kernel?.startPerfTrace(LONG_CAPTURE_MAX_SEGMENT_EVENTS, minSpanUs) ?? false;
    startJsPerfTrace();
    gpuSession?.start();

    const session: ManualRecordingSession = {
      captureId,
      minSpanUs,
      segmentMs,
      sessionStartPerfMs: nowPerf,
      segmentStartPerfMs: nowPerf,
      unsubPerf,
      gpuSession,
      rolloverTimer: null,
      rolloverInFlight: null,
      uploadToServerRequested: options.uploadToServer,
      serverSessionId: null,
      serverSessionFailed: false,
      uploadChain: Promise.resolve(),
      chunksUploaded: 0,
      totalEvents: 0,
      totalFrames: 0,
      totalDurationMs: 0,
      timerResolutionUs: 0,
      truncated: false,
      droppedEvents: 0,
      perfTraceSupported: traceStarted,
      summaryAcc: new Map(),
      localEvents: [],
      localEventsCapped: false,
      stopping: false,
    };

    this.manualSession = session;
    const willStream = this.shouldStreamManualSession(session);
    this.emit({
      recording: true,
      recordingMode: 'manual',
      recordingStartedAt: Date.now(),
      recordingEventsCount: 0,
      recordingChunksUploaded: 0,
      recordingStreamingToServer: willStream,
      recordingFinalizing: false,
      recordingReason: 'Recording…',
      lastError: null,
    });

    if (willStream) {
      session.uploadChain = session.uploadChain.then(async () => {
        await this.ensureServerSession(session);
      });
    }

    session.rolloverTimer = window.setInterval(() => {
      if (!session.stopping && !session.rolloverInFlight) {
        void this.rolloverManualSegment(session);
      }
    }, segmentMs);
    return true;
  };

  stopRecording = async (): Promise<PerfCaptureResult | null> => {
    const session = this.manualSession;
    if (!session || session.stopping) return null;
    session.stopping = true;
    if (session.rolloverTimer !== null) {
      window.clearInterval(session.rolloverTimer);
      session.rolloverTimer = null;
    }
    this.emit({ recordingFinalizing: true, recordingReason: 'Finalizing…' });

    try {
      if (session.rolloverInFlight) {
        await session.rolloverInFlight;
      }

      const kernel = getSharedWasmKernel();
      const segmentOffsetUs = Math.max(
        0,
        Math.round((session.segmentStartPerfMs - session.sessionStartPerfMs) * 1000),
      );
      const gpuCalls = session.gpuSession ? session.gpuSession.stop() : null;
      const rawTrace = kernel?.stopPerfTrace() ?? null;
      let parsedTrace: BevyTracePayload | null = null;
      if (rawTrace) {
        try {
          parsedTrace = JSON.parse(rawTrace) as BevyTracePayload;
        } catch {
          parsedTrace = null;
        }
      }

      const provisionalFrames =
        session.totalFrames + (parsedTrace?.frames ?? 0) || gpuCalls?.frames || 1;
      const jsResult = stopJsPerfTrace(provisionalFrames);
      const finalChunkEvents = this.mergeManualSegment(
        session,
        parsedTrace,
        jsResult.traceEvents,
        segmentOffsetUs,
      );

      const totalFrames = Math.max(1, session.totalFrames || gpuCalls?.frames || 1);
      const summary: BevyTraceSummaryRow[] = Array.from(session.summaryAcc.entries())
        .map(([name, acc]) => ({
          name,
          cat: acc.cat,
          calls: acc.calls,
          totalMs: Number(acc.totalMs.toFixed(3)),
          selfMs: Number(acc.selfMs.toFixed(3)),
          meanMs: Number((acc.totalMs / Math.max(1, acc.calls)).toFixed(4)),
          meanPerFrameMs: Number((acc.totalMs / totalFrames).toFixed(4)),
          selfPerFrameMs: Number((acc.selfMs / totalFrames).toFixed(4)),
          maxMs: Number(acc.maxMs.toFixed(3)),
        }))
        .sort((a, b) => b.selfMs - a.selfMs)
        .slice(0, 150);

      const elapsedMs = Math.max(0.001, performance.now() - session.sessionStartPerfMs);
      const bevyTraceMeta =
        session.perfTraceSupported || session.totalFrames > 0 || parsedTrace
          ? {
              supported: session.perfTraceSupported,
              frames: session.totalFrames,
              durationMs: Number((session.totalDurationMs || elapsedMs).toFixed(1)),
              timerResolutionUs: session.timerResolutionUs,
              truncated: session.truncated || session.localEventsCapped,
              recordedEvents: session.totalEvents,
              droppedEvents: session.droppedEvents,
              minSpanUs: session.minSpanUs,
            }
          : null;

      const result: PerfCaptureResult = {
        captureId: session.captureId,
        capturedAt: new Date().toISOString(),
        device: this.device,
        meta: this.buildCaptureMeta(session.perfTraceSupported),
        features: renderPerformance.getFeatures(),
        timings: renderPerformance.getSnapshot(),
        bevyTraceMeta,
        summary,
        jsTrace: jsResult.summary,
        gpuCalls,
        traceEventCount: session.totalEvents,
      };

      const wantServerUpload = this.shouldStreamManualSession(session);
      let serverSaved = false;

      if (wantServerUpload && !session.serverSessionFailed) {
        await session.uploadChain;
        const sid = await this.ensureServerSession(session);
        if (sid) {
          try {
            if (session.localEvents.length > 0) {
              const backlog = session.localEvents.splice(0);
              await this.uploadEventsChunk(session, backlog);
            }
            let trailingEvents: TraceEventItem[] = finalChunkEvents;
            if (finalChunkEvents.length > MAX_UPLOAD_CHUNK_EVENTS) {
              const tailStart = finalChunkEvents.length - MAX_UPLOAD_CHUNK_EVENTS;
              await this.uploadEventsChunk(session, finalChunkEvents.slice(0, tailStart));
              trailingEvents = finalChunkEvents.slice(tailStart);
            }
            const resp = await fetch(`${perfEndpointBase()}/session/finish`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sessionId: sid,
                ...result,
                traceEvents: trailingEvents,
              }),
            });
            if (!resp.ok) {
              const text = await resp.text().catch(() => '');
              throw new Error(`HTTP ${resp.status}: ${text}`);
            }
            const uploaded = (await resp.json()) as {
              files?: { summary: string; trace: string };
              traceEventCount?: number;
            };
            if (uploaded.files) {
              result.savedFiles = uploaded.files;
              serverSaved = true;
            }
            if (typeof uploaded.traceEventCount === 'number') {
              result.traceEventCount = uploaded.traceEventCount;
            }
          } catch (err) {
            this.emit({ lastError: `Server upload failed: ${String(err)}` });
          }
        }
      }

      if (serverSaved) {
        // Server holds the full trace file; only keep local copy if small enough for instant download.
        this.lastTraceEvents =
          session.totalEvents <= 300_000 && session.chunksUploaded === 0
            ? finalChunkEvents
            : null;
      } else {
        const remaining = MAX_LOCAL_RETAINED_EVENTS - session.localEvents.length;
        if (remaining > 0) {
          const take = Math.min(remaining, finalChunkEvents.length);
          for (let i = 0; i < take; i++) session.localEvents.push(finalChunkEvents[i]);
        }
        this.lastTraceEvents = session.localEvents;
      }

      this.manualSession = null;
      this.emit({
        perfTraceSupported: session.perfTraceSupported,
        recording: false,
        recordingMode: 'idle',
        recordingStartedAt: null,
        recordingEventsCount: 0,
        recordingChunksUploaded: 0,
        recordingStreamingToServer: false,
        recordingFinalizing: false,
        recordingReason: '',
        lastCapture: result,
      });
      return result;
    } catch (err) {
      session.gpuSession?.stop();
      stopJsPerfTrace(0);
      getSharedWasmKernel()?.stopPerfTrace();
      if (session.serverSessionId) {
        void fetch(`${perfEndpointBase()}/session/abort`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: session.serverSessionId }),
        }).catch(() => {});
      }
      this.manualSession = null;
      this.emit({
        recording: false,
        recordingMode: 'idle',
        recordingStartedAt: null,
        recordingEventsCount: 0,
        recordingChunksUploaded: 0,
        recordingStreamingToServer: false,
        recordingFinalizing: false,
        recordingReason: '',
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      session.unsubPerf();
    }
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
      recordingMode: 'timed',
      recordingStartedAt: Date.now(),
      recordingEventsCount: 0,
      recordingChunksUploaded: 0,
      recordingStreamingToServer: Boolean(options.uploadToServer ?? this.devServerAvailable),
      recordingFinalizing: false,
      recordingReason: options.reason || `Recording ${(durationMs / 1000).toFixed(1)}s…`,
      lastError: null,
    });

    try {
      const traceStarted = kernel?.startPerfTrace(maxEvents, minSpanUs) ?? false;
      startJsPerfTrace();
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

      const jsResult = stopJsPerfTrace(parsedTrace?.frames ?? gpuCalls?.frames ?? 1);
      const canvas = kernel?.getCanvas();
      const perfTraceSupported = parsedTrace?.supported ?? traceStarted;
      const traceEvents = [
        ...(parsedTrace?.traceEvents ?? []),
        ...jsResult.traceEvents,
      ];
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
        wasmBuild: getWasmBuildInfo(),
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
        jsTrace: jsResult.summary,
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
        recordingMode: 'idle',
        recordingStartedAt: null,
        recordingEventsCount: 0,
        recordingChunksUploaded: 0,
        recordingStreamingToServer: false,
        recordingFinalizing: false,
        recordingReason: '',
        lastCapture: result,
      });
      return result;
    } catch (err) {
      gpuSession?.stop();
      stopJsPerfTrace(0);
      kernel?.stopPerfTrace();
      this.emit({
        recording: false,
        recordingMode: 'idle',
        recordingStartedAt: null,
        recordingEventsCount: 0,
        recordingChunksUploaded: 0,
        recordingStreamingToServer: false,
        recordingFinalizing: false,
        recordingReason: '',
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      unsubPerf();
    }
  }

  downloadLastTrace = (): boolean => {
    const last = this.snapshot.lastCapture;
    if (!last) return false;
    if (this.lastTraceEvents) {
      const payload = {
        traceEvents: this.lastTraceEvents,
        metadata: {
          capturedAt: last.capturedAt,
          device: last.device,
          meta: last.meta,
          timings: last.timings,
        },
      };
      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dojo-bevy-trace-${last.device}-${Date.now()}.trace.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    }
    if (last.savedFiles?.trace && this.devServerAvailable) {
      const fileName = last.savedFiles.trace.split(/[\\/]/).pop() ?? '';
      if (!fileName) return false;
      const a = document.createElement('a');
      a.href = `${perfEndpointBase()}/download?file=${encodeURIComponent(fileName)}`;
      a.download = fileName;
      a.click();
      return true;
    }
    return false;
  };
}

export const perfStream = new PerfStreamClient();

declare global {
  interface Window {
    __dojoPerf?: {
      capture: (durationMs?: number, opts?: CaptureOptions) => Promise<PerfCaptureResult>;
      startRecording: (opts?: ManualRecordingOptions) => boolean;
      stopRecording: () => Promise<PerfCaptureResult | null>;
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
    startRecording: (opts = {}) => perfStream.startRecording(opts),
    stopRecording: () => perfStream.stopRecording(),
    setStreaming: (enabled: boolean) => perfStream.setStreaming(enabled),
    downloadLastTrace: () => perfStream.downloadLastTrace(),
    getStatus: () => perfStream.getSnapshot(),
  };
}
