import { shaderTests, testFragment } from './PipelineShaderTest';

// Opt-in startup diagnostics only. The synchronous wgpu binding must still receive
// a real pipeline; the asynchronous check uses the same device and descriptor.
const KEY = 'dojo.debugPipeline.v1';
type Method = 'createRenderPipeline' | 'createComputePipeline';
type Descriptor = { label?: string };
export type ProbeDevice = {
  queue: { onSubmittedWorkDone(): Promise<void> };
  createShaderModule(d: { code: string }): object;
  createBindGroupLayout(d: object): object;
  createPipelineLayout(d: object): object;
  createRenderPipelineAsync(d: Descriptor): Promise<unknown>;
  createComputePipelineAsync(d: Descriptor): Promise<unknown>;
};

// Synchronous so the fingerprint and source are durable before entering WebGPU.
function fingerprint(text: string) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function savedPipelineReport() {
  try { return localStorage.getItem(KEY) || '没有已保存的管线诊断。'; }
  catch (error) { return `无法读取本地诊断：${error}`; }
}

export class PipelineProbe {
  private resources = new WeakMap<object, object>();
  private pause?: (paused: boolean) => void;
  private restore: (() => void)[] = [];
  private stopped = false;
  private history: string[] = [];
  private storageError = '';
  private current?: {
    name: string; started: string; ended?: string; state: 'pending' | 'confirmed' | 'failed';
    error?: string; descriptor: object;
  };

  private replacements = 0;

  constructor(private update: (summary: string) => void, private fail: (message: string) => void,
    private lfpStage: string | null = null, private shaderTest: string | null = null) {}

  bind(pause?: (paused: boolean) => void) {
    if (this.shaderTest !== null && (!shaderTests.includes(this.shaderTest) || this.lfpStage !== null)) {
      throw new Error(`请单独指定 shaderTest=${shaderTests.join(' / ')}，不要同时使用 lfpStage。`);
    }
    if (this.lfpStage !== null && this.lfpStage !== '0') throw new Error('当前仅支持 lfpStage=0（纯色）。');
    if (!pause) throw new Error('逐条编译需要新版 WASM，请重新构建并刷新。');
    this.pause = pause;
  }

  attach(device: ProbeDevice) {
    if (!this.pause || !device.createRenderPipelineAsync || !device.createComputePipelineAsync) {
      throw new Error('当前环境不支持逐条异步确认管线。');
    }
    // Layouts and modules are opaque WebGPU objects. Save the inputs, not handles.
    for (const key of ['createShaderModule', 'createBindGroupLayout', 'createPipelineLayout'] as const) {
      const previous = Object.getOwnPropertyDescriptor(device, key);
      const original = device[key];
      const capture = (descriptor: object) => {
        if (key === 'createShaderModule') {
          const { code } = descriptor as { code: string };
          const submitted = testFragment(code, this.shaderTest, this.lfpStage === '0');
          const changed = submitted !== code;
          const input = changed ? { ...descriptor, code: submitted } : descriptor;
          const module = Reflect.apply(original, device, [input]);
          if (changed) this.replacements++;
          const mode = this.shaderTest ? { shaderTest: this.shaderTest } : { lfpStage: 0 };
          this.resources.set(module, { ...input, wgslHash: fingerprint(submitted),
            ...(changed ? { ...mode, originalWgslHash: fingerprint(code) } : {}) });
          return module;
        }
        const resource = Reflect.apply(original, device, [descriptor]);
        this.resources.set(resource, descriptor);
        return resource;
      };
      device[key] = capture;
      this.restore.push(() => {
        if (device[key] !== capture) return;
        if (previous) Object.defineProperty(device, key, previous);
        else Reflect.deleteProperty(device, key);
      });
    }
  }

  get pending() { return this.current?.state === 'pending'; }

  run(device: ProbeDevice, method: Method, descriptor: Descriptor, name: string, create: () => unknown) {
    if (this.current && this.current.state !== 'confirmed') throw new Error(`管线未确认，停止创建：${name}`);
    if (!this.pause) throw new Error('WASM 管线诊断未连接。');
    this.pause(true);
    const json = JSON.stringify(descriptor, (_, value) => this.resources.get(value) ?? value);
    this.current = { name: `${name} [${fingerprint(json)}]`, started: new Date().toISOString(),
      state: 'pending', descriptor: JSON.parse(json) };
    this.save();
    const pipeline = create();
    const check = method === 'createRenderPipeline'
      ? device.createRenderPipelineAsync(descriptor) : device.createComputePipelineAsync(descriptor);
    // A lost device can resolve an async creation with an invalid pipeline.
    // Drain the submitted work as well before allowing another descriptor.
    void check.then(() => device.queue.onSubmittedWorkDone()).then(() => {
      const entry = this.current;
      if (this.stopped || entry?.state !== 'pending') return;
      entry.state = 'confirmed';
      entry.ended = new Date().toISOString();
      this.history.push(entry.name);
      this.save();
      this.pause?.(false);
    }, error => {
      if (!this.stopped && this.pending) this.fail(`管线异步确认失败：${error}`);
    });
    return pipeline;
  }

  error(message: string) {
    if (!this.current || !this.pending) return;
    this.current.state = 'failed';
    this.current.error = message;
    this.current.ended = new Date().toISOString();
    this.save();
  }

  private save() {
    try {
      localStorage.setItem(KEY, this.json());
      this.storageError = '';
    } catch (error) { this.storageError = `未能持久化，请直接导出：${error}`; }
    this.update(this.summary());
  }

  summary() {
    const status = this.current ? { pending: '确认中', confirmed: '已确认', failed: '确认中断' }[this.current.state] : '等待首条管线';
    const mode = this.shaderTest ?? (this.lfpStage === '0' ? 'LFP 0 · 纯色' : '');
    const stage = mode ? `${mode} · 已替换 ${this.replacements} 个模块` : '';
    return [stage, `逐条编译 · ${status} ${this.current?.name ?? ''}`, this.storageError].filter(Boolean).join('\n');
  }

  json() {
    const test = this.shaderTest ? { shaderTest: this.shaderTest, replacedModules: this.replacements }
      : this.lfpStage === '0' ? { lfpStage: 0, replacedModules: this.replacements } : {};
    return JSON.stringify({ ...test, confirmed: this.history, current: this.current }, null, 2);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.pause?.(false);
    for (const restore of this.restore.splice(0)) restore();
  }
}
