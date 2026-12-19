import { getSharedWasmKernel, type WasmRuntimeKernel } from '../runtime/WasmRuntimeKernel';
import { projectSettings } from '../settings/ProjectSettingsStore';
import { DEFAULT_RENDER_FEATURES, validateRenderFeatures, type RenderFeatures } from './RenderFeatures';

export interface TimingSummary { mean: number; p95: number; p99: number; max: number; count: number }
export const EMPTY_TIMING: TimingSummary = Object.freeze({ mean: NaN, p95: NaN, p99: NaN, max: NaN, count: 0 });
export class TimingWindow {
  private values = new Float64Array(240);
  private sorted = new Float64Array(240);
  private cursor = 0;
  private count = 0;
  reset(): void { this.cursor = this.count = 0; }
  push(value: number): void {
    if (!Number.isFinite(value) || value <= 0) return;
    this.values[this.cursor] = value;
    this.cursor = (this.cursor + 1) % this.values.length;
    this.count = Math.min(this.count + 1, this.values.length);
  }
  summary(): TimingSummary {
    if (!this.count) return EMPTY_TIMING;
    const sorted = this.sorted.subarray(0, this.count);
    sorted.set(this.values.subarray(0, this.count));
    sorted.sort();
    let sum = 0;
    for (let i = 0; i < sorted.length; i++) sum += sorted[i];
    return { mean: sum / this.count, p95: sorted[Math.ceil(this.count * .95) - 1],
      p99: sorted[Math.ceil(this.count * .99) - 1], max: sorted[this.count - 1], count: this.count };
  }
}
export interface RenderPerformanceSnapshot {
  frame: TimingSummary;
  game: TimingSummary;
  render: TimingSummary;
  rhi: TimingSummary;
  engine: TimingSummary;
  gpu: TimingSummary;
  engineInterval: TimingSummary;
  gpuStatus: 'waiting' | 'unsupported' | 'unresolved' | 'stale' | 'valid';
  engineFrames: number;
  width: number;
  height: number;
  cssWidth: number;
  cssHeight: number;
  warming: boolean;
  available: boolean;
}
const EMPTY: RenderPerformanceSnapshot = Object.freeze({
  frame: EMPTY_TIMING, game: EMPTY_TIMING, render: EMPTY_TIMING, rhi: EMPTY_TIMING,
  engine: EMPTY_TIMING, gpu: EMPTY_TIMING, engineInterval: EMPTY_TIMING,
  gpuStatus: 'waiting', engineFrames: 0, width: 0, height: 0, cssWidth: 0, cssHeight: 0,
  warming: true, available: false,
});
interface FeatureSnapshot { requested: Readonly<RenderFeatures>; applied: Readonly<RenderFeatures>; pending: boolean }

/** One opt-in sampler shared by the HUD and all performance panels. No App snapshot updates. */
class RenderPerformanceStore {
  private kernel: WasmRuntimeKernel | null = null;
  private featureListeners = new Set<() => void>();
  private listeners = new Set<() => void>();
  private features: FeatureSnapshot = (() => {
    const initial = validateRenderFeatures({
      ...DEFAULT_RENDER_FEATURES,
      ...projectSettings.get().rendering,
    });
    return { requested: initial, applied: DEFAULT_RENDER_FEATURES, pending: false };
  })();
  private snapshot = EMPTY;
  private frame = new TimingWindow();
  private runtime = new Float32Array(34).fill(NaN);
  private raf = 0;
  private previous = 0;
  private publishAt = 0;
  private warmUntil = 0;
  private sampling = false;
  private unbind: (() => void) | null = null;

  getFeatures = (): FeatureSnapshot => this.features;
  getSnapshot = (): RenderPerformanceSnapshot => this.snapshot;
  subscribeFeatures = (listener: () => void): (() => void) => {
    this.featureListeners.add(listener);
    this.bindKernel();
    return () => { this.featureListeners.delete(listener); };
  };
  private emitFeatures(): void { for (const listener of this.featureListeners) listener(); }
  private bindKernel(): void {
    const kernel = getSharedWasmKernel();
    if (!kernel || kernel === this.kernel) return;
    this.unbind?.();
    this.kernel = kernel;
    const offEvent = kernel.onEvent(event => {
      if (event.type !== 'RenderFeaturesChanged') return;
      const pending = Object.keys(this.features.requested).some(key =>
        this.features.requested[key as keyof RenderFeatures] !== event.features[key as keyof RenderFeatures]);
      this.features = { ...this.features, applied: event.features, pending };
      this.emitFeatures();
      this.reset();
    });
    const offMounted = kernel.onMounted(() => {
      kernel.sendCommand({ type: 'SetRenderFeatures', features: { ...this.features.requested } });
      kernel.setStatUnitEnabled(this.sampling);
      this.reset();
    });
    this.unbind = () => { offEvent(); offMounted(); };
  }
  setFeatures = (patch: Partial<RenderFeatures>): void => {
    this.bindKernel();
    const requested = validateRenderFeatures({ ...this.features.requested, ...patch });
    this.features = { ...this.features, requested, pending: true };
    this.emitFeatures();
    this.kernel?.sendCommand({ type: 'SetRenderFeatures', features: requested });
  };
  restoreDefaults = (): void => this.setFeatures({ ...DEFAULT_RENDER_FEATURES });
  reset = (): void => {
    this.frame.reset();
    this.runtime.fill(NaN);
    this.previous = 0;
    this.warmUntil = performance.now() + 1500;
    this.kernel?.resetRenderPerformance();
    this.snapshot = { ...EMPTY, available: this.kernel?.isStarted ?? false };
    for (const listener of this.listeners) listener();
  };
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      document.addEventListener('visibilitychange', this.syncSampling);
      this.syncSampling();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        document.removeEventListener('visibilitychange', this.syncSampling);
        this.stop();
      }
    };
  };
  private stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.sampling = false;
    this.kernel?.setStatUnitEnabled(false);
  }
  private syncSampling = (): void => {
    this.stop();
    if (document.hidden || !this.listeners.size) return;
    this.sampling = true;
    this.bindKernel();
    this.kernel?.setStatUnitEnabled(true);
    this.reset();
    this.raf = requestAnimationFrame(this.sample);
  };
  private sample = (now: number): void => {
    if (!this.sampling) return;
    this.bindKernel();
    if (now < this.warmUntil) {
      this.previous = 0;
    } else {
      if (!this.previous) this.kernel?.resetRenderPerformance();
      else this.frame.push(now - this.previous);
      this.previous = now;
    }
    if (now - this.publishAt >= 250) {
      this.publishAt = now;
      const available = this.kernel?.readRenderPerformance(this.runtime) ?? false;
      const summary = (index: number): TimingSummary => {
        const start = index * 5;
        return available && this.runtime[start + 4] > 0 ? {
          mean: this.runtime[start], p95: this.runtime[start + 1], p99: this.runtime[start + 2],
          max: this.runtime[start + 3], count: this.runtime[start + 4],
        } : EMPTY_TIMING;
      };
      const gpu = summary(4);
      const gpuStatus = this.runtime[30] === 0 ? 'unsupported' : gpu.count
        ? this.runtime[33] > 2000 ? 'stale' : 'valid'
        : this.runtime[32] > 0 ? 'unresolved' : 'waiting';
      const canvas = this.kernel?.getCanvas();
      const warming = now < this.warmUntil;
      this.snapshot = {
        frame: this.frame.summary(), game: warming ? EMPTY_TIMING : summary(0),
        render: warming ? EMPTY_TIMING : summary(1), rhi: warming ? EMPTY_TIMING : summary(2),
        engine: warming ? EMPTY_TIMING : summary(3), gpu: warming ? EMPTY_TIMING : gpu,
        engineInterval: warming ? EMPTY_TIMING : summary(5), gpuStatus,
        engineFrames: Number.isFinite(this.runtime[31]) ? this.runtime[31] : 0,
        width: canvas?.width ?? 0, height: canvas?.height ?? 0,
        cssWidth: canvas?.clientWidth ?? 0, cssHeight: canvas?.clientHeight ?? 0,
        warming, available,
      };
      for (const listener of this.listeners) listener();
    }
    this.raf = requestAnimationFrame(this.sample);
  };
}
export const renderPerformance = new RenderPerformanceStore();
export const RENDER_PERFORMANCE_PANEL = 'render-performance';
export const OPEN_RENDER_PERFORMANCE = 'dojo:open-render-performance';
