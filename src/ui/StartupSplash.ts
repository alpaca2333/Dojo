import { startupProgress } from '../engine/runtime/StartupProgress';
import { getSharedWasmKernel } from '../engine/runtime/WasmRuntimeKernel';
import { ensureSharedWasmAssetBridge } from '../engine/runtime/WasmAssetBridge';

const TASK_LABELS: Readonly<Record<string, string>> = {
  '正在启动编辑器…': '启动中…',
  '正在扫描资产目录…': '扫描资产…',
  '正在读取初始场景…': '加载场景…',
  'Preparing viewport…': '初始化视口…',
  'Loading WASM…': '下载引擎…',
  'Compiling WASM…': '编译引擎…',
  'Loading initial scene assets…': '加载场景…',
  'Starting WebGPU…': '初始化渲染…',
  '正在加载场景资源…': '加载资源…',
  '正在准备着色器与渲染管线…': '编译着色器…',
  '正在等待场景首帧就绪…': '准备画面…',
  '启动未完成': '启动失败',
};

/** Hydrates the HTML splash without waiting for React/editor/Bevy initialization. */
export function installStartupSplash(): void {
  const splash = document.getElementById('dojo-startup');
  if (!splash) return;
  const root = document.getElementById('root')!;
  const task = document.getElementById('dojo-startup-task')!;
  const detail = document.getElementById('dojo-startup-detail')!;
  const pipelines = document.getElementById('dojo-startup-pipelines')!;
  const progress = document.getElementById('dojo-startup-progress') as HTMLProgressElement;
  const actions = document.getElementById('dojo-startup-actions')!;
  const readout = new Uint32Array(9);
  let stopped = false;
  root.inert = true;
  const onError = (event: ErrorEvent) => {
    if (!event.message.includes('Using exceptions for control flow')) startupProgress.fail(event.error ?? event.message);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    if (!String(event.reason).includes('Using exceptions for control flow')) startupProgress.fail(event.reason);
  };
  const blockEditorKeys = (event: KeyboardEvent) => {
    if (!(event.target instanceof Node) || !splash.contains(event.target)) event.stopImmediatePropagation();
  };
  splash.addEventListener('keydown', event => event.stopPropagation());
  splash.addEventListener('keyup', event => event.stopPropagation());
  const render = () => {
    const state = startupProgress.getSnapshot();
    if (!state.active) { stop(); return; }
    const label = TASK_LABELS[state.task] ?? state.task;
    if (task.textContent !== label) task.textContent = label;
    const message = state.error ? state.error.split('\n')[0] :
      state.fraction === undefined ? '' : `${Math.round(state.fraction * 100)}%`;
    if (detail.textContent !== message) detail.textContent = message;
    detail.classList.toggle('is-error', Boolean(state.error));
    if (state.fraction === undefined) progress.removeAttribute('value');
    else progress.value = Math.max(0, Math.min(1, state.fraction));
    const p = state.pipelines;
    const total = p ? p.ready + p.queued + p.creating + p.failed : 0;
    const counts = p && total && !state.error && state.fraction === undefined ? `管线 ${p.ready} / ${total}` : '';
    if (pipelines.textContent !== counts) pipelines.textContent = counts;
    if (state.error) {
      window.clearInterval(timer);
      getSharedWasmKernel()?.finishStartup();
      actions.hidden = false;
      progress.hidden = true;
    }
  };
  const unsubscribe = startupProgress.subscribe(render);
  const timer = window.setInterval(() => {
    if (document.hidden || startupProgress.getSnapshot().error) return;
    const kernel = getSharedWasmKernel();
    if (!kernel?.readStartup(readout)) return;
    startupProgress.sample({
      queued: readout[0], creating: readout[1], ready: readout[2], failed: readout[3],
      frames: readout[4], gpuCompleted: readout[5], models: readout[6], reads: readout[7], views: readout[8],
    }, ensureSharedWasmAssetBridge(kernel).getPendingLoadCount(), performance.now());
  }, 250);
  const warning = window.setTimeout(() => {
    actions.hidden = false;
  }, 60_000);
  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearInterval(timer);
    window.clearTimeout(warning);
    unsubscribe();
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
    window.removeEventListener('keydown', blockEditorKeys, true);
    window.removeEventListener('keyup', blockEditorKeys, true);
    getSharedWasmKernel()?.finishStartup();
    root.inert = false;
    splash?.remove();
  }
  document.getElementById('dojo-startup-reload')!.onclick = () => window.location.reload();
  document.getElementById('dojo-startup-continue')!.onclick = startupProgress.finish;
  window.addEventListener('keydown', blockEditorKeys, true);
  window.addEventListener('keyup', blockEditorKeys, true);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  render();
}
