import assert from 'node:assert/strict';
import { createServer } from 'vite';
const vite = await createServer({ configFile: false, cacheDir: '.tmp/startup-splash/vite',
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false } });
try {
  const { StartupProgress } = await vite.ssrLoadModule('/src/engine/runtime/StartupProgress.ts');
  const status = { queued: 0, creating: 0, ready: 20, failed: 0, frames: 10, gpuCompleted: 10, models: 0, reads: 0, views: 1 };
  const scene = progress => {
    progress.beginScene('scene');
    progress.scenePrepared('scene');
    progress.viewport('scene');
    progress.event({ type: 'SceneLoaded', sessionId: 'scene', entityCount: 0 });
  };
  const p = new StartupProgress();
  p.sample(status, 0, 0);
  p.sample({ ...status, frames: 40, gpuCompleted: 40 }, 0, 2000);
  assert.equal(p.getSnapshot().active, true, 'an empty queue/first frame is not scene readiness');
  scene(p);
  p.sample(status, 0, 3000);
  p.sample({ ...status, frames: 13, gpuCompleted: 10 }, 0, 4000);
  assert.equal(p.getSnapshot().active, true, 'must wait for GPU completion after scene readiness');
  p.sample({ ...status, frames: 14, gpuCompleted: 13 }, 0, 4250);
  assert.equal(p.getSnapshot().active, false);
  const done = p.getSnapshot();
  p.beginScene('another');p.stage('later');p.fail('later error');p.sample(status, 0, 5000);
  assert.equal(p.getSnapshot(), done, 'switching tabs/PIE must not reopen startup');

  const q = new StartupProgress();scene(q);
  q.sample(status, 0, 0);
  q.sample({ ...status, queued: 2, frames: 20 }, 0, 1000);
  assert.equal(q.getSnapshot().active, true);
  q.sample({ ...status, ready: 22, frames: 21 }, 0, 1500);
  q.sample({ ...status, ready: 22, frames: 30, gpuCompleted: 30, models: 1 }, 0, 3000);
  assert.equal(q.getSnapshot().active, true, 'pending models must hold splash');
  q.sample({ ...status, ready: 22, frames: 40, gpuCompleted: 40, reads: 1 }, 0, 4000);
  q.sample({ ...status, ready: 22, frames: 50, gpuCompleted: 50 }, 1, 5000);
  assert.equal(q.getSnapshot().active, true, 'pending asset reader/prefetch must hold splash');
  q.sample({ ...status, ready: 22, frames: 60, gpuCompleted: 60 }, 0, 6000);
  q.sample({ ...status, ready: 22, frames: 63, gpuCompleted: 63 }, 0, 7000);
  assert.equal(q.getSnapshot().active, false);

  const gated = new StartupProgress();scene(gated);
  gated.sample(status, 0, 0);
  gated.sample({ ...status, frames: 20, gpuCompleted: 20 }, 0, 2000, true);
  assert.equal(gated.getSnapshot().active, true, 'last async probe must hold splash');

  const motion = new StartupProgress();scene(motion);
  motion.event({ type: 'MotionMatchingProgress', phase: 'loading', label: 'Loading motion', progress: .5, completed: 1, total: 2 });
  motion.sample(status, 0, 0);motion.sample({ ...status, frames: 30, gpuCompleted: 30 }, 0, 2000);
  assert.equal(motion.getSnapshot().active, true, 'reported motion loading holds mobile startup');
  motion.event({ type: 'MotionMatchingProgress', phase: 'ready', label: 'Ready', progress: 1, completed: 2, total: 2 });
  motion.viewport('another');
  motion.sample({ ...status, frames: 40, gpuCompleted: 40 }, 0, 3000);
  motion.sample({ ...status, frames: 50, gpuCompleted: 50 }, 0, 4000);
  assert.equal(motion.getSnapshot().active, true, 'a different viewport cannot complete the initial scene');

  const e = new StartupProgress();scene(e);
  e.sample({ ...status, failed: 1 }, 0, 0);
  assert.ok(e.getSnapshot().error);
  e.sample({ ...status, frames: 100, gpuCompleted: 100 }, 0, 5000);
  assert.equal(e.getSnapshot().active, true, 'errors never silently dismiss the splash');
  e.finish();assert.equal(e.getSnapshot().active, false, 'explicit diagnostic bypass works');
  const cancelled = new StartupProgress();
  cancelled.beginScene('scene');cancelled.beginScene('scene');
  cancelled.scenePrepared('other');cancelled.viewport('other');
  cancelled.event({ type: 'SceneLoaded', sessionId: 'other', entityCount: 1 });
  cancelled.sample(status, 0, 0);cancelled.sample({ ...status, frames: 20, gpuCompleted: 20 }, 0, 3000);
  assert.equal(cancelled.getSnapshot().active, true, 'fallback/other scene events cannot complete initial scene');
  const { startupGpuDiagnostics: diagnostics } = await vite.ssrLoadModule('/src/engine/runtime/StartupGpuDiagnostics.ts');
  let lose;
  const device = Object.assign(new EventTarget(), {
    lost: new Promise(resolve => { lose = resolve; }), features: new Set(['test-feature']),
    limits: Object.create({ maxBindGroups: 4 }),
    createRenderPipeline() { assert.equal(this, device); return 42; }, createComputePipeline() {},
  });
  class Adapter {
    info = { vendor: 'Test GPU' }; features = []; limits = {};
    async requestDevice() { return device; }
  }
  const original = Adapter.prototype.requestDevice;
  const render = device.createRenderPipeline;
  const previous = globalThis.GPUAdapter;
  globalThis.GPUAdapter = Adapter;
  try {
    diagnostics.start(() => {});
    await new Adapter().requestDevice();
    assert.equal(Adapter.prototype.requestDevice, original);
    const module = { async getCompilationInfo() {
      return { messages: [{ type: 'error', lineNum: 8, linePos: 3, message: 'bad shader' }] };
    } };
    for (let i = 1; i <= 9; i++) assert.equal(device.createRenderPipeline({ label: `pass${i}`, vertex: { module, entryPoint: 'vs' } }), 42);
    device.dispatchEvent(Object.assign(new Event('uncapturederror'), { error: new Error('validation failed') }));
    const report = diagnostics.report();
    assert.match(report, /validation failed/);
    assert.match(report, /#7 createRenderPipeline pass7 .*shader#1 .*:vs/);
    assert.doesNotMatch(report, /pass1/);
    assert.match(report, /Test GPU/);
    assert.match(report, /maxBindGroups/);
    lose({ reason: 'unknown', message: 'driver reset' });
    await new Promise(resolve => setImmediate(resolve));
    assert.match(diagnostics.report(), /WGSL 8:3 bad shader/);
    assert.match(diagnostics.report(), /driver reset/);
  } finally {
    diagnostics.stop();
    globalThis.GPUAdapter = previous;
  }
  assert.equal(device.createRenderPipeline, render);
  const { testFragment } = await vite.ssrLoadModule('/src/engine/runtime/PipelineShaderTest.ts');
  for (const lighting of ['fn eval_lfp_direct_light() {}\nfn lfp_lighting() {}', 'fn bevy_apply_pbr_lighting() {}']) {
    const source = `${lighting}
@fragment
fn fragment() {
    for (var i: u32 = point_start; i < point_end; i = i + 1u) {
        if (i > 1u) {
            break;
        }
    }
}
fn bevy_shadows__2fetch_directional_shadow() -> f32 {
    return bevy_shadows__2sample_directional_cascade();
}
fn bevy_shadows__2sample_directional_cascade() -> f32 {
    return bevy_shadow_sampling__3sample_shadow_map_pcss();
}
fn bevy_shadow_sampling__3sample_shadow_map_pcss() -> f32 {
    return 0.5;
}
fn bevy_shadow_sampling__3sample_shadow_map_hardware() -> f32 {
    return textureSampleCompareLevel();
}`;
    const off = testFragment(source, 'noShadow', false);
    assert.ok(off.includes(lighting) && off.includes('return 1.0;') && off.includes('point_start'));
    assert.doesNotMatch(off, /textureSampleCompare|sample_shadow_map_pcss/);
    const hard = testFragment(source, 'hardShadow', false);
    assert.match(hard, /return bevy_shadow_sampling__3sample_shadow_map_hardware\(light_local, depth, array_index\)/);
    assert.ok(hard.includes('textureSampleCompareLevel'));
    assert.doesNotMatch(testFragment(source, 'noCluster', false), /point_start|break;/);
    assert.ok(testFragment(source, 'solid', false).includes('return vec4'));
    assert.equal(testFragment(source, null, false), source);
    assert.equal(testFragment('@vertex\n' + source, 'noShadow', false), '@vertex\n' + source);
  }
  const { PipelineProbe, savedPipelineReport } = await vite.ssrLoadModule('/src/engine/runtime/PipelineProbe.ts');
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const records = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem(key, value) { records.set(key, value); }, getItem(key) { return records.get(key); },
  } });
  const pauses = [];
  const probe = new PipelineProbe(() => {}, message => probe.error(message));
  const saved = () => JSON.parse(savedPipelineReport());
  let confirm, drain;
  const gpu = {
    queue: { onSubmittedWorkDone() { return new Promise(resolve => { drain = resolve; }); } },
    createShaderModule: () => ({}), createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
    createRenderPipelineAsync() { return new Promise(resolve => { confirm = resolve; }); },
    async createComputePipelineAsync() { throw new Error('bad pipeline'); },
  };
  const shader = gpu.createShaderModule;
  try {
    assert.throws(() => probe.bind(undefined), /WASM/);
    probe.bind(value => pauses.push(value));
    probe.attach(gpu);
    const module = gpu.createShaderModule({ code: 'test-wgsl' });
    const group = gpu.createBindGroupLayout({ entries: [{ binding: 2 }] });
    const layout = gpu.createPipelineLayout({ bindGroupLayouts: [group] });
    const desc = { vertex: { module }, layout, multisample: { count: 4 } };
    assert.equal(probe.run(gpu, 'createRenderPipeline', desc, '#1', () => {
      const { current } = saved();
      assert.equal(current.state, 'pending', 'persist before calling driver');
      assert.equal(current.descriptor.vertex.module.code, 'test-wgsl');
      assert.equal(current.descriptor.layout.bindGroupLayouts[0].entries[0].binding, 2);
      return 42;
    }), 42);
    assert.throws(() => probe.run(gpu, 'createRenderPipeline', desc, '#2', assert.fail), /未确认/);
    assert.deepEqual(pauses, [true]);
    confirm();await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pauses, [true], 'also wait for submitted work');
    drain();await new Promise(resolve => setImmediate(resolve));
    assert.equal(saved().current.state, 'confirmed');
    probe.run(gpu, 'createComputePipeline', { compute: { module } }, '#2', () => 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pauses, [true, false, true], 'failed confirmation must not release the next pipeline');
    assert.match(saved().current.error, /bad pipeline/);
    assert.equal(saved().confirmed.length, 1);
    assert.equal(records.size, 1, 'only retain the latest full descriptor');
    probe.stop();
    const retry = new PipelineProbe(() => {}, assert.fail);
    retry.bind(value => pauses.push(value));
    retry.attach(gpu);
    try {
      retry.run(gpu, 'createRenderPipeline', { vertex: { module: gpu.createShaderModule({ code: 'retry' }) } }, '#3', () => 3);
      retry.error('device lost');
      confirm();await new Promise(resolve => setImmediate(resolve));
      drain();await new Promise(resolve => setImmediate(resolve));
      assert.equal(saved().current.error, 'device lost', 'late completion must not overwrite device loss');
      assert.equal(pauses.at(-1), true);
    } finally { retry.stop(); }
    const solid = new PipelineProbe(() => {}, assert.fail, '0');
    const inputs = [];
    const testDevice = { ...gpu, createShaderModule(d) { inputs.push(d.code); return {}; } };
    solid.bind(() => {});
    solid.attach(testDevice);
    try {
      const vertex = testDevice.createShaderModule({ code: '@vertex fn vertex() {}' });
      testDevice.createShaderModule({ code: '@fragment fn fragment() {}' });
      const fragment = testDevice.createShaderModule({ code: 'fn eval_lfp_direct_light() {} fn lfp_lighting() {} @fragment fn fragment() {}' });
      solid.run(testDevice, 'createRenderPipeline', { vertex: { module: vertex }, fragment: { module: fragment } }, '#9', () => 42);
      assert.equal(saved().replacedModules, 1);
      assert.equal(saved().current.descriptor.fragment.module.lfpStage, 0);
      assert.equal(saved().current.descriptor.fragment.module.code, inputs[2]);
      assert.match(inputs[2], /return vec4/);
      assert.doesNotMatch(inputs[2], /lfp_lighting/);
      assert.equal(inputs[0], '@vertex fn vertex() {}');
      assert.equal(inputs[1], '@fragment fn fragment() {}');
    } finally { solid.stop(); }
  } finally {
    probe.stop();
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  }
  assert.equal(pauses.at(-1), false);
  assert.equal(gpu.createShaderModule, shader);
  console.log('PASS: startup readiness, GPU diagnostics, serial pipeline gate, crash record and cleanup.');
} finally { await vite.close(); }
