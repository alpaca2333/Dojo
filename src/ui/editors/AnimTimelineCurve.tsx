import React, { useLayoutEffect, useMemo, useRef } from 'react';
import type { DanimCurveKey, DanimFloatCurve } from '../../engine/anim/DanimFormat';

const KEY_RADIUS = 4;
const SELECTED_RADIUS = KEY_RADIUS * 1.3;
const PAINT_PAD = 6;
const valueY = (value: number, height: number) => (1 - Math.max(0, Math.min(1, value))) * height;
const timeX = (time: number, duration: number, width: number) => Math.max(0, Math.min(1, time / duration)) * width;

/** Match the old key boxes/stacking order, without asking the DOM to hit-test every key. */
export function findTimelineCurveKey(
  keys: readonly DanimCurveKey[], duration: number, width: number, height: number,
  x: number, y: number, selectedKeyId?: string,
): DanimCurveKey | undefined {
  if (width <= 0 || height <= 0 || duration <= 0) return;
  const minTime = x - SELECTED_RADIUS <= 0 ? -Infinity : (x - SELECTED_RADIUS) / width * duration;
  const maxTime = x + SELECTED_RADIUS >= width ? Infinity : (x + SELECTED_RADIUS) / width * duration;
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (keys[mid].time <= maxTime) low = mid + 1;
    else high = mid;
  }
  // Later keys used to be later DOM siblings, so they win when boxes overlap.
  for (let i = low - 1; i >= 0 && keys[i].time >= minTime; i--) {
    const key = keys[i];
    const radius = key.id === selectedKeyId ? SELECTED_RADIUS : KEY_RADIUS;
    if (Math.abs(x - timeX(key.time, duration, width)) <= radius &&
        Math.abs(y - valueY(key.value, height)) <= radius) return key;
  }
}

interface AnimTimelineCurveProps {
  curve: DanimFloatCurve;
  duration: number;
  selectedKeyId?: string;
  onSelectKey: (key: DanimCurveKey) => void;
  onKeyContextMenu: (event: React.MouseEvent<HTMLDivElement>, key: DanimCurveKey) => void;
  onDragKey: (event: React.PointerEvent<HTMLDivElement>, key: DanimCurveKey, lane: HTMLDivElement) => void;
}

/** One retained drawing per lane; playback and pointer movement do not repaint it. */
export const AnimTimelineCurve = React.memo(function AnimTimelineCurve({
  curve, duration, selectedKeyId, onSelectKey, onKeyContextMenu, onDragKey,
}: AnimTimelineCurveProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hoverRef = useRef<DanimCurveKey | undefined>(undefined);
  const sortedKeys = useMemo(() => [...curve.keys].sort((a, b) => a.time - b.time), [curve.keys]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    hoverRef.current = undefined;
    host.removeAttribute('title');
    host.style.cursor = '';
    let paintedWidth = 0;
    let paintedHeight = 0;
    let paintedDpr = 0;
    const paint = () => {
      const { width, height } = host.getBoundingClientRect();
      if (!width || !height) return;
      const dpr = window.devicePixelRatio || 1;
      if (width === paintedWidth && height === paintedHeight && dpr === paintedDpr) return;
      paintedWidth = width;
      paintedHeight = height;
      paintedDpr = dpr;
      const paddedWidth = width + PAINT_PAD * 2;
      const paddedHeight = height + PAINT_PAD * 2;
      canvas.width = Math.ceil(paddedWidth * dpr);
      canvas.height = Math.ceil(paddedHeight * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, PAINT_PAD * dpr, PAINT_PAD * dpr);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, width, height);
      ctx.clip();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.setLineDash([width * 0.004, width * 0.004]);
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = curve.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < sortedKeys.length; i++) {
        const key = sortedKeys[i];
        const x = timeX(key.time, duration, width);
        const y = valueY(key.value, height);
        if (i === 0) ctx.moveTo(x, y);
        else {
          if (sortedKeys[i - 1].interp === 'step') ctx.lineTo(x, valueY(sortedKeys[i - 1].value, height));
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.restore();
      const normalColor = getComputedStyle(host).getPropertyValue('--status-green').trim() || '#40c98a';
      for (const key of sortedKeys) {
        const selected = key.id === selectedKeyId;
        ctx.fillStyle = selected ? '#ffffff' : normalColor;
        ctx.beginPath();
        ctx.arc(timeX(key.time, duration, width), valueY(key.value, height), selected ? SELECTED_RADIUS : KEY_RADIUS, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    paint();
    const observer = new ResizeObserver(paint);
    observer.observe(host);
    // DPR can change without a CSS resize (browser zoom or moving between screens).
    let resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const onResolutionChange = () => {
      resolution.removeEventListener('change', onResolutionChange);
      paint();
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      resolution.addEventListener('change', onResolutionChange);
    };
    resolution.addEventListener('change', onResolutionChange);
    window.addEventListener('resize', paint);
    return () => {
      observer.disconnect();
      resolution.removeEventListener('change', onResolutionChange);
      window.removeEventListener('resize', paint);
    };
  }, [curve.color, duration, selectedKeyId, sortedKeys]);

  const hitKey = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return findTimelineCurveKey(sortedKeys, duration, rect.width, rect.height,
      event.clientX - rect.left, event.clientY - rect.top, selectedKeyId);
  };

  return (
    <div
      ref={hostRef}
      className="dojo-tl-curve"
      onPointerMove={(event) => {
        const key = hitKey(event);
        if (key === hoverRef.current) return;
        hoverRef.current = key;
        event.currentTarget.style.cursor = key ? 'move' : '';
        if (key) event.currentTarget.title = `${curve.name}: t=${key.time.toFixed(3)}s, v=${key.value.toFixed(2)}`;
        else event.currentTarget.removeAttribute('title');
      }}
      onPointerLeave={(event) => {
        hoverRef.current = undefined;
        event.currentTarget.style.cursor = '';
        event.currentTarget.removeAttribute('title');
      }}
      onClick={(event) => {
        const key = hitKey(event);
        if (key) { event.stopPropagation(); onSelectKey(key); }
      }}
      onContextMenu={(event) => {
        const key = hitKey(event);
        if (key) onKeyContextMenu(event, key);
      }}
      onPointerDown={(event) => {
        const key = hitKey(event);
        if (key) onDragKey(event, key, event.currentTarget);
      }}
    >
      <canvas ref={canvasRef} className="dojo-tl-curve-canvas" aria-label={curve.name} />
    </div>
  );
});
