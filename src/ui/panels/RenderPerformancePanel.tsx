import { memo, useEffect, useState, useSyncExternalStore } from 'react';
import { renderPerformance, type RenderPerformanceSnapshot, type TimingSummary } from '../../engine/render/RenderPerformance';
import { perfStream } from '../../engine/render/PerfStreamClient';
import { DEFAULT_RENDER_FEATURES, effectiveRenderFeatures, type RenderFeatureToggle, type RenderFeatures } from '../../engine/render/RenderFeatures';
import { getWasmBuildInfo } from '../../engine/runtime/WasmRuntimeKernel';
import { useTabActivity } from '../editors/useAssetEditorLifecycle';
import { useDockPanelVisible } from '../dock/DojoDockWorkspace';
import { WasmBuildBadge } from '../primitives/WasmBuildBadge';

type Toggle = { key: RenderFeatureToggle; label: string; tip: string; hdr?: boolean };
const GROUPS: { title: string; toggles: Toggle[] }[] = [
  { title: 'Pipeline', toggles: [
    { key: 'hdr', label: 'HDR', tip: '高动态范围颜色附件；关闭时 Bloom 与色调映射暂停，重新开启会恢复原选择。' },
    { key: 'bloom', label: 'Bloom', tip: '高亮扩散后处理；需要 HDR。', hdr: true },
    { key: 'tonemapping', label: 'ACES Tonemapping', tip: 'HDR 到显示范围的 ACES 映射；需要 HDR。', hdr: true },
    { key: 'depthPrepass', label: 'Depth Prepass', tip: '场景深度预通道；关闭也会停用依赖深度的软粒子与相交辉光。' },
    { key: 'transmission', label: 'Screen-space Transmission', tip: '屏幕空间透射与 VFX 折射采样；关闭不删除特效本身。' },
  ] },
  { title: 'Lighting & Environment', toggles: [
    { key: 'shadows', label: 'Shadow Maps', tip: '方向光、点光和聚光灯的阴影贴图；重新开启尊重各光源原始投影设置。' },
    { key: 'directionalLights', label: 'Directional Lights', tip: '方向光照明；不修改场景保存的光照强度。' },
    { key: 'pointLights', label: 'Point / Spot Lights', tip: '场景和特效的点光、聚光照明；不暂停模拟。' },
    { key: 'environmentLighting', label: 'Environment Lighting', tip: 'Dojo LFP 材质的半球光与环境光。' },
    { key: 'stylized', label: 'Stylized Shading', tip: '允许 Dojo 风格化着色；开启仍尊重 View Mode 中的原有设置。' },
    { key: 'sky', label: 'Procedural Sky', tip: '程序化天空网格绘制；背景清除色保持不变。' },
    { key: 'fog', label: 'Distance Fog', tip: '距离雾；开启时仍尊重场景原始雾设置。' },
  ] },
  { title: 'Visibility', toggles: [
    { key: 'geometry', label: 'Scene Geometry', tip: 'Standard / LFP 材质网格绘制；不暂停动画、物理或脚本。' },
    { key: 'vfx', label: 'VFX Geometry', tip: 'VFX Uber、闪电弧和闪光网格绘制；模拟与上传仍运行，特效灯光由 Point / Spot Lights 控制。' },
    { key: 'overlays', label: 'Editor Overlays', tip: '编辑与预览的独立叠层相机，包括 Gizmo 与图标；关闭时这些工具不可见。' },
    { key: 'selectionOutline', label: 'Selection Outline', tip: '选中物体深度蒙版与轮廓合成；不改变选择。' },
    { key: 'debugDraw', label: 'Debug Lines', tip: '调试线绘制；不改变 Show 菜单中保存的各项选择。' },
  ] },
];

export function formatTiming(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return value === 0 ? '< timer resolution' : value.toFixed(2);
}

const FeatureControls = memo(function FeatureControls() {
  const state = useSyncExternalStore(renderPerformance.subscribeFeatures, renderPerformance.getFeatures);
  const f = state.requested;
  const effective = effectiveRenderFeatures(f);
  return <section className="dojo-render-features" aria-label="Rendering features">
    <div className="dojo-perf-toolbar">
      <span>{state.pending ? 'Applying…' : 'Session overrides'}</span>
      <button className="dojo-btn subtle" onClick={renderPerformance.restoreDefaults}>Restore Defaults</button>
    </div>
    <label className="dojo-perf-feature" title="保持视口 CSS 尺寸不变，只改变画布渲染像素量。75% 宽高约为 56% 像素。">
      <span>Render Resolution</span>
      <select aria-label="Render Resolution" className="dojo-field-select" value={f.renderScale}
        onChange={e => renderPerformance.setFeatures({ renderScale: Number(e.target.value) })}>
        <option value={1}>100%</option><option value={0.75}>75%</option><option value={0.5}>50%</option><option value={0.25}>25%</option>
      </select>
    </label>
    <label className="dojo-perf-feature" title="默认 FXAA：单采样场景的屏幕空间抗锯齿，略微软化细节；不处理后续编辑工具叠层。MSAA 4× 为原多重采样方案，两者不会叠加。">
      <span>Anti-aliasing</span>
      <select aria-label="Anti-aliasing" className="dojo-field-select" value={f.msaa ? 'msaa' : f.fxaa ? 'fxaa' : 'off'}
        onChange={e => renderPerformance.setFeatures({ msaa: e.target.value === 'msaa', fxaa: e.target.value === 'fxaa' })}>
        <option value="off">Off</option><option value="fxaa">FXAA (Default)</option><option value="msaa">MSAA 4×</option>
      </select>
    </label>
    {GROUPS.map(group => <fieldset key={group.title}>
      <legend>{group.title}</legend>
      {group.toggles.map(toggle => <label className="dojo-perf-feature" key={toggle.key} title={toggle.tip}>
        <span>{toggle.label}{toggle.hdr && !f.hdr && <small>Requires HDR</small>}</span>
        <input type="checkbox" checked={effective[toggle.key]} disabled={toggle.hdr && !f.hdr}
          onChange={e => renderPerformance.setFeatures({ [toggle.key]: e.target.checked })} />
      </label>)}
    </fieldset>)}
  </section>;
});

type TimingKey = 'frame' | 'engineInterval' | 'engine' | 'game' | 'render' | 'rhi' | 'gpu';
const METRICS: { key: TimingKey; name: string; tip: string }[] = [
  { key: 'frame', name: 'Page Frame', tip: '页面 rAF 间隔，不是 CPU 工作耗时或实屏呈现时间；最近最多 240 帧。' },
  { key: 'engineInterval', name: 'Bevy Frame', tip: 'Bevy 主循环入口间隔；与页面 rAF 对照调度节奏，最近最多 240 帧。' },
  { key: 'engine', name: 'Bevy CPU', tip: '主世界开始到 Render 调度收尾结束的墙钟耗时，包含提交、present 调用和 cleanup；不含浏览器其他 JS、布局、合成和实际 GPU 执行。' },
  { key: 'game', name: 'Game CPU', tip: 'Bevy 主世界调度，不含浏览器侧脚本、React 和布局；最近最多 240 帧。' },
  { key: 'render', name: 'Render CPU', tip: '场景提取与渲染准备；最近最多 240 帧。' },
  { key: 'rhi', name: 'RHI CPU', tip: '渲染图命令录制与提交的 CPU 时间，不是 GPU 执行时间；最近最多 240 帧。' },
  { key: 'gpu', name: 'GPU Graph', tip: '渲染图时间戳区间，不包含浏览器合成与呈现；每 8 帧至多取样一次，最近最多 240 个有效样本，不与 CPU 同帧相加。' },
];
export const GPU_STATUS = { waiting: 'Waiting', unsupported: 'N/A', unresolved: 'Unresolved', stale: 'Stale', valid: '' };
interface Baseline { timings: RenderPerformanceSnapshot; features: Readonly<RenderFeatures> }

function Timings() {
  const stats = useSyncExternalStore(renderPerformance.subscribe, renderPerformance.getSnapshot);
  const [baseline, setBaseline] = useState<Baseline | null>(null);
  const [copyStatus, setCopyStatus] = useState('Copy Report');
  const canCapture = stats.available && !stats.warming && stats.engine.count >= 30 && !renderPerformance.getFeatures().pending;
  const copy = async () => {
    const report = { capturedAt: new Date().toISOString(), wasmBuild: getWasmBuildInfo(), features: renderPerformance.getFeatures(), timings: stats, baseline };
    try { await navigator.clipboard.writeText(JSON.stringify(report, null, 2)); setCopyStatus('Copied'); }
    catch { setCopyStatus('Clipboard unavailable'); }
  };
  return <section className="dojo-perf-timings" aria-label="Rendering timings">
    <div className="dojo-perf-toolbar">
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <strong>{!stats.available ? 'Waiting for runtime' : stats.warming ? 'Warming up…' : stats.frame.count ? `${(1000 / stats.frame.mean).toFixed(0)} FPS` : 'Collecting…'}</strong>
        <WasmBuildBadge />
      </span>
      <button className="dojo-btn subtle" onClick={renderPerformance.reset}>Reset Samples</button>
    </div>
    <div className="dojo-perf-resolution">
      {stats.width} × {stats.height} px · CSS {stats.cssWidth} × {stats.cssHeight}
    </div>
    <div className="dojo-perf-table-scroll"><table className="dojo-perf-table">
      <thead><tr><th>Timing (ms)</th><th>Mean</th><th>p95</th><th>p99</th><th>Max</th><th>Samples</th>{baseline && <th>Δ Mean</th>}</tr></thead>
      <tbody>{METRICS.map(metric => {
        const s: TimingSummary = stats[metric.key];
        const invalidGpu = metric.key === 'gpu' && stats.gpuStatus !== 'valid';
        const delta = baseline && !invalidGpu && (metric.key !== 'gpu' || baseline.timings.gpuStatus === 'valid')
          ? s.mean - baseline.timings[metric.key].mean : NaN;
        return <tr key={metric.key} title={metric.tip}><th scope="row">{metric.name}</th>
          {invalidGpu ? <td colSpan={4}>{GPU_STATUS[stats.gpuStatus]}</td> :
            <><td>{formatTiming(s.mean)}</td><td>{formatTiming(s.p95)}</td><td>{formatTiming(s.p99)}</td><td>{formatTiming(s.max)}</td></>}
          <td>{s.count}</td>{baseline && <td>{Number.isFinite(delta) ? `${delta > 0 ? '+' : ''}${delta.toFixed(2)}` : '—'}</td>}
        </tr>;
      })}</tbody>
    </table></div>
    <div className="dojo-perf-toolbar">
      <button className="dojo-btn" disabled={!canCapture} onClick={() => setBaseline({ timings: stats, features: { ...renderPerformance.getFeatures().applied } })}>Capture Baseline</button>
      {baseline && <button className="dojo-btn subtle" onClick={() => setBaseline(null)}>Clear Baseline</button>}
      <button className="dojo-btn subtle" onClick={() => void copy()}>{copyStatus}</button>
    </div>
    {baseline && <div className="dojo-perf-resolution">Baseline: {baseline.timings.width} × {baseline.timings.height} px · Frame {formatTiming(baseline.timings.frame.mean)} ms</div>}
    <p className="dojo-perf-note">120 Hz: 8.33 ms · 60 Hz: 16.67 ms. CPU / GPU / frame intervals are not additive. GPU zero intervals are unresolved, not zero work.</p>
  </section>;
}

function formatElapsedDuration(ms: number): string {
  const sec = Math.max(0, ms / 1000);
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

const BevyFlamegraphSection = memo(function BevyFlamegraphSection() {
  const ps = useSyncExternalStore(perfStream.subscribe, perfStream.getSnapshot);
  const [durationMs, setDurationMs] = useState(3000);
  const [copyStatus, setCopyStatus] = useState('Copy Summary');
  const [elapsedMs, setElapsedMs] = useState(0);
  const last = ps.lastCapture;

  useEffect(() => {
    if (!ps.recording || ps.recordingStartedAt === null) {
      setElapsedMs(0);
      return;
    }
    const startedAt = ps.recordingStartedAt;
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAt));
    update();
    const id = window.setInterval(update, 250);
    return () => window.clearInterval(id);
  }, [ps.recording, ps.recordingStartedAt]);

  const copySummary = async () => {
    if (!last) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(last, null, 2));
      setCopyStatus('Copied');
      window.setTimeout(() => setCopyStatus('Copy Summary'), 1500);
    } catch {
      setCopyStatus('Clipboard unavailable');
    }
  };

  const isManualRecording = ps.recording && ps.recordingMode === 'manual';
  const isTimedRecording = ps.recording && ps.recordingMode === 'timed';

  return <section className="dojo-perf-trace" aria-label="Bevy flamegraph and live stream">
    <div className="dojo-perf-toolbar">
      <strong>Bevy Flamegraph</strong>
      <span className="dojo-perf-badge" title={`Client ID: ${ps.clientId}`}>
        {ps.device} · {ps.devServerAvailable ? (ps.connected ? 'Server Connected' : 'Connecting…') : 'Standalone'}
      </span>
    </div>
    {ps.devServerAvailable && (
      <label className="dojo-perf-feature" title="实时把当前设备的帧耗时流式回传到服务器 .tmp/perf/latest.json；勾选后手动长录制也会分片流送并在停止时保存完整 .trace.json 到服务器 .tmp/perf/。">
        <span>Stream to Server (Live + Recording)</span>
        <input type="checkbox" checked={ps.streaming} onChange={e => perfStream.setStreaming(e.target.checked)} />
      </label>
    )}
    <div className="dojo-perf-toolbar">
      {!isManualRecording ? (
        <button
          className="dojo-btn"
          disabled={ps.recording}
          title="开始持续录制（无时长上限，每 12 秒自动切片避免溢出；勾选 Stream to Server 时边录边发到服务器）"
          onClick={() => perfStream.startRecording()}
        >
          ● Start Recording
        </button>
      ) : (
        <button
          className="dojo-btn"
          disabled={ps.recordingFinalizing}
          style={{ background: '#b42318', borderColor: '#f04438', color: '#fff' }}
          onClick={() => void perfStream.stopRecording()}
        >
          {ps.recordingFinalizing
            ? 'Finalizing…'
            : `■ Stop Recording (${formatElapsedDuration(elapsedMs)})`}
        </button>
      )}
      <select aria-label="Capture Duration" className="dojo-field-select" style={{ width: 78 }} value={durationMs}
        disabled={ps.recording} onChange={e => setDurationMs(Number(e.target.value))}>
        <option value={1000}>1.0 s</option>
        <option value={3000}>3.0 s</option>
        <option value={5000}>5.0 s</option>
      </select>
      <button className="dojo-btn subtle" disabled={ps.recording}
        onClick={() => void perfStream.capture({ durationMs, reason: `Recording ${(durationMs / 1000).toFixed(1)}s…` })}>
        {isTimedRecording ? (ps.recordingReason || 'Recording…') : 'Quick Capture'}
      </button>
    </div>
    {isManualRecording && (
      <div className="dojo-perf-resolution">
        Recording {formatElapsedDuration(elapsedMs)}
        {ps.recordingEventsCount > 0 ? ` · ${ps.recordingEventsCount.toLocaleString()} spans flushed` : ''}
        {ps.streaming || ps.recordingStreamingToServer
          ? ` · Streaming to server${ps.recordingChunksUploaded > 0 ? ` (${ps.recordingChunksUploaded} chunks)` : ''}`
          : ' · Local only'}
      </div>
    )}
    {last && (
      <div className="dojo-perf-toolbar">
        {last.traceEventCount > 0 && (
          <button className="dojo-btn subtle" onClick={perfStream.downloadLastTrace}>Download .trace.json</button>
        )}
        <button className="dojo-btn subtle" onClick={() => void copySummary()}>{copyStatus}</button>
      </div>
    )}
    {!ps.perfTraceSupported && (
      <p className="dojo-perf-note">
        当前 WASM 未开启 Bevy span 追踪（仅统计帧外框、JS 与 WebGPU 调用）；运行 <code>npm run build:wasm:trace</code> 可启用完整 Bevy 内部逐帧火焰图。
      </p>
    )}
    {ps.lastError && <p className="dojo-perf-note" style={{ color: '#ff7b72' }}>{ps.lastError}</p>}
    {last && (
      <div className="dojo-perf-capture-meta">
        <div className="dojo-perf-resolution">
          {last.bevyTraceMeta ? `${last.bevyTraceMeta.frames}f · ${last.traceEventCount} spans · timer ${last.bevyTraceMeta.timerResolutionUs.toFixed(1)} µs` : 'No Bevy spans'}
          {last.gpuCalls?.supported ? ` · BG ${last.gpuCalls.countsPerFrame.createBindGroup ?? 0}/f · Buf ${last.gpuCalls.countsPerFrame.createBuffer ?? 0}/f · RP ${last.gpuCalls.countsPerFrame.beginRenderPass ?? 0}/f` : ''}
        </div>
        {last.savedFiles && (
          <div className="dojo-perf-note">Saved to server: <code>{last.savedFiles.trace}</code></div>
        )}
        {last.summary.length > 0 && (
          <div className="dojo-perf-table-scroll">
            <table className="dojo-perf-table">
              <thead><tr><th>Top Bevy Span (ms/frame)</th><th>Self/f</th><th>Total/f</th><th>Max</th><th>Calls</th></tr></thead>
              <tbody>
                {last.summary.slice(0, 15).map(row => (
                  <tr key={row.name} title={`${row.name} (${row.cat})`}>
                    <th scope="row" className="dojo-perf-span-name">{row.name}</th>
                    <td>{row.selfPerFrameMs.toFixed(3)}</td>
                    <td>{row.meanPerFrameMs.toFixed(3)}</td>
                    <td>{row.maxMs.toFixed(2)}</td>
                    <td>{row.calls}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )}
  </section>;
});

export const RenderPerformancePanel = memo(function RenderPerformancePanel() {
  const active = useTabActivity();
  const visible = useDockPanelVisible();
  return <div className="dojo-render-performance">
    {active && visible && <Timings />}
    {active && visible && <BevyFlamegraphSection />}
    <FeatureControls />
  </div>;
});

export { DEFAULT_RENDER_FEATURES };
