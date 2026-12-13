/** WASM Console regression checks without requiring a GPU or rebuilding Rust.
 * Run: node tools/verify_wasm_console.mjs
 */
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const originalFetch = globalThis.fetch;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
const originalMatchMedia = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
const originalDpr = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { gpu: { requestAdapter: async () => ({}) } } });
Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
const state = { reporter: undefined, startError: undefined };
globalThis.__dojoWasmConsoleTest = state;
const vite = await createServer({
  configFile: false,
  cacheDir: '.tmp/wasm-console/vite',
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true },
  plugins: [{
    name: 'mock-wasm-console-test',
    enforce: 'pre',
    resolveId(id) {
      if (id.endsWith('/wasm/pkg/dojo_web.js')) return '\0mock-dojo-wasm';
    },
    load(id) {
      if (id !== '\0mock-dojo-wasm') return;
      return `
        const state = globalThis.__dojoWasmConsoleTest;
        export default async function init(options) {
          if (options) await options.module_or_path.arrayBuffer();
        }
        export function dojo_wasm_version() { return 'test'; }
        export function dojo_wasm_set_error_reporter(cb) { state.reporter = cb; }
        export function dojo_wasm_resize() {}
        export function dojo_wasm_start(_selector, _base, maxDeviceScale) {
          state.maxDeviceScale = maxDeviceScale;
          if (state.startError) throw state.startError;
        }
      `;
    },
  }],
});

try {
  const { WasmRuntimeKernel } = await vite.ssrLoadModule('/src/engine/runtime/WasmRuntimeKernel.ts');
  const { dojoConsole, CONSOLE_CATEGORY_LABELS } = await vite.ssrLoadModule('/src/engine/ConsoleStore.ts');
  assert.equal(CONSOLE_CATEGORY_LABELS.wasm, 'WASM');

  // Replace only DOM attachment / frame scheduling; exercise the real mount path.
  const element = { isConnected: true, getBoundingClientRect: () => ({ width: 640, height: 360 }) };
  function makeHost() {
    const host = new WasmRuntimeKernel();
    host.attachToHost = () => { host.activeHostEl = element; };
    host.ensureCanvas = () => ({ parentElement: element });
    host.startPolling = () => {};
    return host;
  }
  const mockDownload = () => new Response(new Uint8Array(32), {
    headers: { 'Content-Type': 'application/wasm' },
  });
  globalThis.fetch = async () => mockDownload();
  const progress = [];
  const rendererErrors = [];
  const host = makeHost();
  await host.mount(element, {
    onLoadProgress: (event) => progress.push(event.phase),
    onRendererError: (...args) => rendererErrors.push(args),
  });
  assert.deepEqual(progress, ['download', 'compile', 'renderer']);
  assert.deepEqual(dojoConsole.getEntries().map((entry) => entry.message), [
    'Checking WebGPU support…', 'Loading WASM…', 'Compiling WASM…', 'Starting WebGPU…',
    'Mounted Rust/Bevy WebGPU WASM kernel vtest; waiting for first frame',
  ]);
  assert.ok(dojoConsole.getEntries().every((entry) => entry.category === 'wasm' && entry.level === 'info'));

  // Async errors are available even before an ECS frame, deduplicated and bounded.
  state.reporter('bevy_render', 'shader failed');
  state.reporter('bevy_render', 'shader failed');
  for (let i = 0; i < 10; i++) state.reporter('wgpu', `validation ${i}`);
  assert.equal(rendererErrors.length, 5);
  const errors = dojoConsole.getEntries().filter((entry) => entry.level === 'error');
  assert.equal(errors.length, 5);
  assert.ok(errors.every((entry) => entry.category === 'wasm'));
  assert.equal(errors[0].source, 'bevy_render');
  const loss = 'Caught DeviceLost error: Unknown A valid external Instance reference no longer exists.';
  state.reporter('bevy_render::error_handler', loss);
  state.reporter('bevy_render::error_handler', loss);
  assert.equal(rendererErrors.length, 6);
  assert.deepEqual(rendererErrors.at(-1), ['bevy_render::error_handler', loss, true]);
  assert.equal(dojoConsole.getEntries().at(-1).message, loss);

  // Touch-first devices cap pixel allocation at startup; desktops keep native DPR.
  assert.equal(state.maxDeviceScale, undefined);
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: (query) => {
    assert.equal(query, '(pointer: coarse)');
    return { matches: true };
  } });
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 3 });
  await makeHost().mount(element);
  assert.equal(state.maxDeviceScale, 1.5);

  // Callers without a progress UI still get all loading phases in Console.
  dojoConsole.clear();
  await makeHost().mount(element);
  assert.equal(dojoConsole.getEntries().length, 5);

  // A failed fetch produces an Error entry with the original stack and no success.
  dojoConsole.clear();
  globalThis.fetch = async () => new Response('', { status: 503 });
  await assert.rejects(makeHost().mount(element), /HTTP 503/);
  const failed = dojoConsole.getEntries().at(-1);
  assert.equal(failed.category, 'wasm');
  assert.equal(failed.level, 'error');
  assert.match(failed.message, /HTTP 503/);
  assert.match(failed.stack, /WASM download failed/);
  assert.equal(dojoConsole.getEntries().length, 3);

  // winit's intentional exception remains a successful mount, real failures don't.
  globalThis.fetch = async () => mockDownload();
  dojoConsole.clear();
  state.startError = new Error('Using exceptions for control flow');
  await makeHost().mount(element);
  assert.equal(dojoConsole.getErrorCount(), 0);
  dojoConsole.clear();
  state.startError = new Error('WebGPU unavailable');
  await assert.rejects(makeHost().mount(element), /WebGPU unavailable/);
  assert.equal(dojoConsole.getErrorCount(), 1);
  assert.match(dojoConsole.getEntries().at(-1).stack, /WebGPU unavailable/);

  // Unsupported iPad/browser configurations must fail visibly before downloading WASM.
  dojoConsole.clear();
  navigator.gpu = undefined;
  globalThis.fetch = async () => { assert.fail('Unsupported browser must not download WASM'); };
  await assert.rejects(makeHost().mount(element), /WebGPU is not available/);
  assert.equal(dojoConsole.getErrorCount(), 1);
  assert.match(dojoConsole.getEntries().at(-1).message, /WebGPU is not available/);

  const { checkWebGpuSupport } = await vite.ssrLoadModule('/src/engine/runtime/WebGpuSupport.ts');
  await assert.rejects(checkWebGpuSupport(false, undefined), /secure context/);
  await assert.rejects(checkWebGpuSupport(true, { requestAdapter: async () => null }), /no usable GPU adapter/);
  await assert.rejects(checkWebGpuSupport(true, { requestAdapter() { throw new Error('adapter denied'); } }), /adapter denied/);
  await assert.rejects(checkWebGpuSupport(true, { requestAdapter: () => new Promise(() => {}) }, 10), /timed out/);
  let adapterRequests = 0;
  await checkWebGpuSupport(true, { requestAdapter: async (options) => {
    assert.deepEqual(options, { powerPreference: 'high-performance' });
    adapterRequests++;
    return { requestDevice() { assert.fail('Preflight must not create a GPUDevice'); } };
  } });
  assert.equal(adapterRequests, 1);

  console.log('PASS: WASM loading phases, bounded errors; WebGPU unavailable/null/rejected/timed-out/successful adapter preflight.');
} finally {
  await vite.close();
  globalThis.fetch = originalFetch;
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
  if (originalSecureContext) Object.defineProperty(globalThis, 'isSecureContext', originalSecureContext);
  else delete globalThis.isSecureContext;
  if (originalMatchMedia) Object.defineProperty(globalThis, 'matchMedia', originalMatchMedia);
  else delete globalThis.matchMedia;
  if (originalDpr) Object.defineProperty(globalThis, 'devicePixelRatio', originalDpr);
  else delete globalThis.devicePixelRatio;
  delete globalThis.__dojoWasmConsoleTest;
}
