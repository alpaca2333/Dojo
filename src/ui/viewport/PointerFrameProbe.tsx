import { useEffect, useState, type ReactNode } from 'react';
import type { DojoEngine } from '../../engine/DojoEngine';

const phases = [
  { label: '准备：把指针移到 Details 面板', ms: 2500 },
  { label: '静止：不要移动指针', ms: 3000 },
  { label: '移动：在面板内移动，不按键', ms: 4000 },
  { label: '恢复：停止移动指针', ms: 3000 },
];
const names = ['静止', '移动', '恢复'];

/** Opt-in, page-local comparison. No polling or input listeners outside a recording. */
export function PointerFrameProbe({ engine, children }: { engine: DojoEngine; children: ReactNode }) {
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!running) return;
    const rows: string[] = [];
    const samples: number[] = [];
    let phase = 0;
    let start = performance.now();
    let previous = start;
    let moves = 0;
    let fpsTime = 0;
    let validTime = 0;
    let raf = 0;
    const moved = () => { moves++; };
    const onVisibility = () => {
      if (document.hidden) {
        cancelAnimationFrame(raf);
        setMessage('页面已隐藏，本次采样已取消。');
        setRunning(false);
      }
    };
    const tick = (now: number) => {
      const dt = now - previous;
      previous = now;
      if (phase > 0 && dt > 0) {
        samples.push(dt);
        const fps = engine.getFps(); // Engine's rolling estimate, not display refresh rate.
        if (fps > 0) { fpsTime += fps * dt; validTime += dt; }
      }
      if (now - start >= phases[phase].ms) {
        if (phase > 0) {
          samples.sort((a, b) => a - b);
          const p99 = samples[Math.ceil(samples.length * 0.99) - 1];
          const fps = validTime ? (fpsTime / validTime).toFixed(0) : '—';
          rows.push(`${names[phase - 1]}：${p99?.toFixed(1) ?? '—'} ms ｜ ${fps} FPS ｜ ${moves} 次移动`);
        }
        if (++phase === phases.length) {
          setMessage(`rAF 帧间隔 p99 ｜ 引擎 FPS ｜ 指针事件\n${rows.join('\n')}`);
          setRunning(false);
          return;
        }
        setMessage(phases[phase].label);
        start = now;
        moves = fpsTime = validTime = samples.length = 0;
      }
      raf = requestAnimationFrame(tick);
    };
    window.addEventListener('pointermove', moved, { capture: true, passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', moved, true);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [engine, running]);

  return (
    <div className="dojo-frame-probe">
      <button type="button" className="dojo-btn subtle compact" title="测量指针静止 / 移动时的帧间隔"
        disabled={running} onClick={() => {
          // Reproduce the usual viewport focus without requiring a mouse button during sampling.
          engine.getCanvasElement()?.focus({ preventScroll: true });
          setMessage(phases[0].label);
          setRunning(true);
        }}>{children}</button>
      {message && <div role="status" className="dojo-frame-probe-result">
        {message}
        {!running && <button type="button" className="dojo-btn subtle compact" onClick={() => setMessage('')}>关闭</button>}
      </div>}
    </div>
  );
}
