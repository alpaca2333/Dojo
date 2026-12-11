import { memo, useId, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { DojoEngine } from '../../engine/DojoEngine';
import { OPEN_RENDER_PERFORMANCE, renderPerformance } from '../../engine/render/RenderPerformance';
import { formatTiming, GPU_STATUS, RenderPerformancePanel } from '../panels/RenderPerformancePanel';

function StatUnitReadout({ id }: { id: string }) {
  const stats = useSyncExternalStore(renderPerformance.subscribe, renderPerformance.getSnapshot);
  const ms = (v: number) => `${formatTiming(v)}${Number.isFinite(v) && v !== 0 ? ' ms' : ''}`;
  return <div id={id} className="dojo-stat-unit-readout" role="region" aria-label="Stat Unit timings">
    <strong>Stat Unit {stats.warming ? '· Warming up' : ''}</strong>
    <dl>
      <dt title="页面 rAF 平均间隔，不是 CPU 执行时间">Frame</dt><dd>{ms(stats.frame.mean)}</dd>
      <dt>Frame p95 / p99</dt><dd>{ms(stats.frame.p95)} / {ms(stats.frame.p99)}</dd>
      <dt title="完整 Bevy 主世界与渲染调度 CPU 墙钟耗时，含提交与收尾">Bevy CPU</dt><dd>{ms(stats.engine.mean)}</dd>
      <dt>Game CPU</dt><dd>{ms(stats.game.mean)}</dd>
      <dt>Render CPU</dt><dd>{ms(stats.render.mean)}</dd>
      <dt>RHI CPU</dt><dd>{ms(stats.rhi.mean)}</dd>
      <dt title="GPU 渲染图时间戳，不含浏览器合成；零时间戳无法可靠解析">GPU</dt>
      <dd>{stats.gpuStatus === 'valid' ? ms(stats.gpu.mean) : GPU_STATUS[stats.gpuStatus]}</dd>
    </dl>
    <button className="dojo-btn" onClick={() => window.dispatchEvent(new Event(OPEN_RENDER_PERFORMANCE))}>Rendering Performance…</button>
  </div>;
}

export const ViewportStatUnit = memo(function ViewportStatUnit({ engine, active, floating = false }: {
  engine: DojoEngine; active: boolean; floating?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const fps = useSyncExternalStore(engine.subscribeFps, engine.getFps);
  return <div className={`dojo-stat-unit${floating ? ' dojo-stat-unit-floating' : ''}`}>
    <button type="button" className="dojo-viewport-fps dojo-stat-unit-toggle"
      title="Stat Unit / Rendering Performance" aria-label="Stat Unit" aria-expanded={open && active}
      aria-controls={open && active ? id : undefined} onClick={() => setOpen(value => !value)}>{fps} FPS</button>
    {open && active && (floating ? createPortal(<div id={id} className="dojo-mobile-performance" role="region" aria-label="Rendering Performance">
      <header><strong>Rendering Performance</strong><button className="dojo-btn" onClick={() => setOpen(false)}>Close</button></header>
      <RenderPerformancePanel />
    </div>, document.body) : <StatUnitReadout id={id} />)}
  </div>;
});
