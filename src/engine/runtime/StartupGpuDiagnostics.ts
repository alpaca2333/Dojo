import type { PipelineProbe, ProbeDevice } from './PipelineProbe';
import { startupProgress } from './StartupProgress';

// Minimal WebGPU surface: the renderer itself lives in wasm-bindgen, not TS.
type Shader = {
  label?: string;
  getCompilationInfo?(): Promise<{ messages: { type: string; lineNum: number; linePos: number; message: string }[] }>;
};
type Stage = { module: Shader; entryPoint?: string };
type Pipeline = { label?: string; vertex?: Stage; fragment?: Stage; compute?: Stage };
type Device = EventTarget & ProbeDevice & {
  createRenderPipeline(descriptor: Pipeline): unknown;
  createComputePipeline(descriptor: Pipeline): unknown;
  lost: Promise<{ reason: string; message: string }>;
  limits: Record<string, number>;
  features: Iterable<string>;
  adapterInfo?: Record<string, string>;
};
type Adapter = {
  requestDevice(options?: unknown): Promise<Device>;
  info?: Record<string, string>;
  limits: Record<string, number>;
  features: Iterable<string>;
};

function capabilities(source: Adapter | Device) {
  const limits: Record<string, number> = {};
  // WebIDL exposes these values as enumerable prototype getters.
  for (const key in source.limits) {
    if (typeof source.limits[key] === 'number') limits[key] = source.limits[key];
  }
  return `features: ${Array.from(source.features).join(', ')}\nlimits: ${JSON.stringify(limits)}`;
}

class StartupGpuDiagnostics {
  private active = false;
  private hardware = '';
  private count = 0;
  private recent: { description: string; shaders: Shader[] }[] = [];
  private shaderIds = new WeakMap<Shader, number>();
  private shaderCount = 0;
  private inspected = new WeakSet<Shader>();
  private errors = new Set<string>();
  private cleanup: (() => void)[] = [];
  private refresh?: () => void;

  probe?: PipelineProbe;

  start(refresh: () => void, probe?: PipelineProbe) {
    this.probe = probe;
    this.active = true;
    this.refresh = refresh;
    // Observe the actual Bevy device, without requesting a second adapter/device.
    const proto = (globalThis as { GPUAdapter?: { prototype: Adapter } }).GPUAdapter?.prototype;
    if (!proto?.requestDevice) {
      if (probe) queueMicrotask(() => this.record('浏览器未提供 WebGPU 诊断接口。'));
      return;
    }
    const original = proto.requestDevice;
    const diagnostics = this;
    function requestDevice(this: Adapter, ...args: Parameters<Adapter['requestDevice']>) {
      const pending = original.apply(this, args);
      void pending.then(device => {
        if (!diagnostics.active) return;
        restore();
        try { diagnostics.observe(this, device); }
        catch (error) {
          if (probe) diagnostics.record(`无法安装管线诊断：${error}`);
          else console.warn('WebGPU diagnostics', error);
        }
      }, error => diagnostics.record(`requestDevice: ${error}`)).catch(error => console.warn('WebGPU diagnostics', error));
      return pending;
    }
    function restore() {
      if (proto?.requestDevice === requestDevice) proto.requestDevice = original;
    }
    try {
      proto.requestDevice = requestDevice;
      this.cleanup.push(restore);
    } catch {
      if (probe) queueMicrotask(() => this.record('浏览器不允许挂接 WebGPU 诊断。'));
    }
  }

  private observe(adapter: Adapter, device: Device) {
    const onError = (event: Event) => {
      const { error } = event as Event & { error: Error };
      this.record(`${error.constructor.name}: ${error.message}`);
    };
    device.addEventListener('uncapturederror', onError);
    this.cleanup.push(() => device.removeEventListener('uncapturederror', onError));
    void device.lost.then(({ reason, message }) => {
      if (this.active && reason !== 'destroyed') this.record(`WebGPU device lost (${reason}): ${message}`);
    });
    this.probe?.attach(device);
    for (const method of ['createRenderPipeline', 'createComputePipeline'] as const) {
      const original = device[method];
      const trace = (descriptor: Pipeline) => {
        const stages = [descriptor.vertex, descriptor.fragment, descriptor.compute].filter((s): s is Stage => !!s);
        const names = stages.map(({ module, entryPoint }) => {
          if (!this.shaderIds.has(module)) this.shaderIds.set(module, ++this.shaderCount);
          return `shader#${this.shaderIds.get(module)} ${module.label || ''}:${entryPoint || 'auto'}`;
        });
        this.recent.push({
          description: `#${++this.count} ${method} ${descriptor.label || '(unlabeled)'} | ${names.join(' → ')}`,
          shaders: stages.map(stage => stage.module),
        });
        if (this.recent.length > 8) this.recent.shift();
        try {
          if (!this.probe) return original.call(device, descriptor);
          return this.probe.run(device, method, descriptor, this.recent.at(-1)!.description,
            () => original.call(device, descriptor));
        } catch (error) { this.record(String(error)); throw error; }
      };
      const previous = Object.getOwnPropertyDescriptor(device, method);
      device[method] = trace;
      this.cleanup.push(() => {
        if (device[method] !== trace) return;
        if (previous) Object.defineProperty(device, method, previous);
        else Reflect.deleteProperty(device, method);
      });
    }
    const info = adapter.info ?? device.adapterInfo;
    this.hardware = [info?.vendor, info?.architecture, info?.device, info?.description].filter(Boolean).join(' ') || 'GPU 型号不可用';
    this.hardware += `\nAdapter ${capabilities(adapter)}\nDevice ${capabilities(device)}`;
  }

  record(message: string) {
    if (!this.active || this.errors.has(message)) return;
    if (this.errors.size >= 8) this.errors.delete(this.errors.values().next().value!);
    this.errors.add(message);
    this.probe?.error(message);
    startupProgress.fail(message);
    this.refresh?.();
  }

  private async inspect(shader: Shader) {
    if (this.inspected.has(shader)) return;
    this.inspected.add(shader);
    try {
      const info = await shader.getCompilationInfo?.();
      for (const m of info?.messages ?? []) {
        if (m.type === 'error') this.record(`shader#${this.shaderIds.get(shader)} WGSL ${m.lineNum}:${m.linePos} ${m.message}`);
      }
    } catch { /* Compilation info is optional on some browsers. */ }
  }

  report() {
    const { error, pipelines } = startupProgress.getSnapshot();
    const errors = new Set(this.errors);
    if (error) errors.add(error);
    for (const entry of this.recent) for (const shader of entry.shaders) void this.inspect(shader);
    return [...errors, this.probe?.summary(), `进度: ${JSON.stringify(pipelines)}`, '最近提交的管线（序号不是 Bevy ID，异步错误可能延迟）',
      ...this.recent.map(entry => entry.description), this.hardware, navigator.userAgent].filter(Boolean).join('\n\n');
  }

  stop() {
    this.active = false;
    this.probe?.stop();
    this.probe = undefined;
    this.refresh = undefined;
    for (const restore of this.cleanup.splice(0)) restore();
    this.errors.clear();
    this.recent.length = 0;
    this.hardware = '';
    this.count = this.shaderCount = 0;
  }
}

export const startupGpuDiagnostics = new StartupGpuDiagnostics();
