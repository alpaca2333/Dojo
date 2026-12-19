import { PipelineProbe, savedPipelineReport } from '../engine/runtime/PipelineProbe';
import { startupGpuDiagnostics } from '../engine/runtime/StartupGpuDiagnostics';
import { startupProgress } from '../engine/runtime/StartupProgress';
import {
  getSharedWasmKernel,
  getWasmBuildInfo,
  subscribeWasmBuildInfo,
  type WasmBuildMode,
} from '../engine/runtime/WasmRuntimeKernel';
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

const WASM_MODE_LABELS: Readonly<Record<WasmBuildMode, string>> = {
  release: 'WASM RELEASE',
  dev: 'WASM DEV',
  trace: 'WASM TRACE',
  profile: 'WASM PROFILE',
  'dev-trace': 'WASM DEV·TRACE',
  loading: '',
  unknown: 'WASM',
};

/** Hydrates the HTML splash without waiting for React/editor/Bevy initialization. */
export function installStartupSplash(): boolean {
  const splash = document.getElementById('dojo-startup');
  if (!splash) return true;
  const root = document.getElementById('root')!;
  const wasmBadgeHost = document.getElementById('dojo-startup-wasm');
  const task = document.getElementById('dojo-startup-task')!;
  const detail = document.getElementById('dojo-startup-detail')!;
  const pipelines = document.getElementById('dojo-startup-pipelines')!;
  const progress = document.getElementById('dojo-startup-progress') as HTMLProgressElement;
  const actions = document.getElementById('dojo-startup-actions')!;
  const report = document.getElementById('dojo-startup-report') as HTMLTextAreaElement;
  const copy = document.getElementById('dojo-startup-copy')!;
  const params = new URLSearchParams(location.search);
  const mode = params.get('debugPipeline');
  const offline = mode === 'report';
  const status = document.createElement('div');
  const probe = mode === '1' ? new PipelineProbe(summary => { status.textContent = summary; },
    message => startupGpuDiagnostics.record(message), params.get('lfpStage'), params.get('shaderTest')) : undefined;
  if (probe || offline) {
    status.textContent = probe?.summary() ?? '上次逐条编译记录';
    status.style.cssText = 'font-size:12px;overflow-wrap:anywhere;white-space:pre-wrap;margin-top:12px';
    report.before(status);
    const download = document.createElement('button');
    download.textContent = '导出管线 JSON';
    download.onclick = () => {
      const url = URL.createObjectURL(new Blob([probe?.json() ?? report.value], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'dojo-pipeline.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    };
    actions.prepend(download);
  }
  const showReport = () => {
    report.hidden = copy.hidden = false;
    report.value = offline ? savedPipelineReport() : startupGpuDiagnostics.report();
    copy.textContent = '复制诊断';
  };
  copy.onclick = async () => {
    showReport();
    try {
      await navigator.clipboard.writeText(report.value);
      copy.textContent = '已复制';
    } catch {
      report.focus();
      report.select();
      copy.textContent = '请手动复制';
    }
  };
  if (offline) {
    task.textContent = '管线诊断（不启动引擎）';
    progress.hidden = true;
    actions.hidden = false;
    document.getElementById('dojo-startup-continue')!.hidden = true;
    showReport();
    return false;
  }
  startupGpuDiagnostics.start(showReport, probe);
  const readout = new Uint32Array(9);
  let stopped = false;
  root.inert = true;
  const onError = (event: ErrorEvent) => {
    if (!event.message.includes('Using exceptions for control flow')) {
      startupGpuDiagnostics.record(event.error?.stack || event.message);
    }
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    if (!String(event.reason).includes('Using exceptions for control flow')) {
      startupGpuDiagnostics.record(event.reason?.stack || String(event.reason));
    }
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
      probe?.error(state.error);
      showReport();
    }
  };
  const renderWasmBadge = () => {
    if (!wasmBadgeHost) return;
    const info = getWasmBuildInfo();
    const label = WASM_MODE_LABELS[info.mode];
    if (!label) {
      if (wasmBadgeHost.childElementCount > 0) wasmBadgeHost.textContent = '';
      return;
    }
    const sizeText =
      info.sizeBytes !== null ? ` · ${(info.sizeBytes / 1048576).toFixed(1)} MB` : '';
    const text = `${label}${sizeText}`;
    let pill = wasmBadgeHost.firstElementChild as HTMLSpanElement | null;
    if (!pill) {
      pill = document.createElement('span');
      pill.className = 'startup-wasm-pill';
      wasmBadgeHost.appendChild(pill);
    }
    if (pill.dataset.wasmMode !== info.mode) pill.dataset.wasmMode = info.mode;
    if (pill.textContent !== text) pill.textContent = text;
  };
  const unsubscribeWasm = subscribeWasmBuildInfo(renderWasmBadge);
  const unsubscribe = startupProgress.subscribe(render);
  const timer = window.setInterval(() => {
    if (document.hidden || startupProgress.getSnapshot().error) return;
    const kernel = getSharedWasmKernel();
    if (!kernel?.readStartup(readout)) return;
    startupProgress.sample({
      queued: readout[0], creating: readout[1], ready: readout[2], failed: readout[3],
      frames: readout[4], gpuCompleted: readout[5], models: readout[6], reads: readout[7], views: readout[8],
    }, ensureSharedWasmAssetBridge(kernel).getPendingLoadCount(), performance.now(), probe?.pending);
  }, 250);
  const warning = window.setTimeout(() => {
    actions.hidden = false;
    copy.hidden = false;
  }, 60_000);
  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearInterval(timer);
    window.clearTimeout(warning);
    unsubscribeWasm();
    unsubscribe();
    startupGpuDiagnostics.stop();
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
  renderWasmBadge();
  render();
  return true;
}
