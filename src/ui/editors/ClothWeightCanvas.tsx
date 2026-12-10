import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClothSurface } from '../../engine/assets/ClothAsset';
import {
  gradientProxyWeights,
  smoothProxyWeights,
} from '../../engine/assets/ClothAsset';

/** Retained canvas, not one DOM node per proxy point. Brush commits once per stroke. */
export function ClothWeightCanvas({
  surface,
  onChange,
}: {
  surface: ClothSurface;
  onChange: (s: ClothSurface) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const draft = useRef<ClothSurface | null>(null);
  const [view, setView] = useState<'front' | 'side' | 'top'>('front');
  const [weight, setWeight] = useState(100);
  const [radius, setRadius] = useState(28);
  const [fixedHeight, setFixedHeight] = useState(() => {
    const ys = surface.vertices.map((v) => v.position[1]),
      lo = Math.min(...ys),
      hi = Math.max(...ys);
    return Number((hi - (hi - lo) * 0.2).toFixed(3));
  });
  const [freeHeight, setFreeHeight] = useState(() => {
    const ys = surface.vertices.map((v) => v.position[1]),
      lo = Math.min(...ys),
      hi = Math.max(...ys);
    return Number((lo + (hi - lo) * 0.15).toFixed(3));
  });
  const projection = useMemo(() => {
    const axes = view === 'front' ? [0, 1] : view === 'side' ? [2, 1] : [0, 2];
    const points = surface.vertices.map((v) => [
      v.position[axes[0]],
      v.position[axes[1]],
    ]);
    const minX = Math.min(...points.map((p) => p[0])),
      maxX = Math.max(...points.map((p) => p[0]));
    const minY = Math.min(...points.map((p) => p[1])),
      maxY = Math.max(...points.map((p) => p[1]));
    return { points, minX, maxX, minY, maxY };
  }, [surface, view]);
  const coords = useCallback(
    (width: number, height: number) => {
      const p = projection;
      const scale = Math.min(
        (width - 32) / Math.max(0.001, p.maxX - p.minX),
        (height - 32) / Math.max(0.001, p.maxY - p.minY),
      );
      return p.points.map(([x, y]) => [
        width / 2 + (x - (p.minX + p.maxX) / 2) * scale,
        height / 2 - (y - (p.minY + p.maxY) / 2) * scale,
      ]);
    },
    [projection],
  );
  const draw = useCallback(() => {
    const el = canvas.current,
      ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    const width = el.clientWidth,
      height = el.clientHeight,
      dpr = window.devicePixelRatio || 1;
    if (
      el.width !== Math.round(width * dpr) ||
      el.height !== Math.round(height * dpr)
    ) {
      el.width = Math.round(width * dpr);
      el.height = Math.round(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#171a20';
    ctx.fillRect(0, 0, width, height);
    const points = coords(width, height),
      current = draft.current ?? surface;
    ctx.strokeStyle = '#414650';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const tri of current.triangles) {
      const [a, b, c] = tri.map((i) => points[i]);
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.lineTo(c[0], c[1]);
      ctx.closePath();
    }
    ctx.stroke();
    current.vertices.forEach((v, i) => {
      ctx.fillStyle = `rgb(${Math.round(v.weight * 255)},45,${Math.round((1 - v.weight) * 255)})`;
      ctx.beginPath();
      ctx.arc(points[i][0], points[i][1], 3.3, 0, Math.PI * 2);
      ctx.fill();
    });
  }, [coords, surface]);
  useEffect(() => {
    draw();
    const ro = new ResizeObserver(draw);
    if (canvas.current) ro.observe(canvas.current);
    return () => ro.disconnect();
  }, [draw]);
  const paint = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const el = canvas.current,
        current = draft.current;
      if (!el || !current) return;
      const rect = el.getBoundingClientRect(),
        x = e.clientX - rect.left,
        y = e.clientY - rect.top;
      const points = coords(el.clientWidth, el.clientHeight);
      current.vertices.forEach((v, i) => {
        const d = Math.hypot(points[i][0] - x, points[i][1] - y);
        if (d <= radius) v.weight = weight / 100;
      });
      draw();
    },
    [coords, draw, radius, weight],
  );
  const commit = useCallback(() => {
    const next = draft.current;
    draft.current = null;
    draw();
    if (next) onChange(next);
  }, [draw, onChange]);
  return (
    <div
      className="dojo-cloth-paint"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 220,
        padding: 8,
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <select
          aria-label="Paint view"
          value={view}
          onChange={(e) => setView(e.target.value as typeof view)}
        >
          <option value="front">Front XY</option>
          <option value="side">Side ZY</option>
          <option value="top">Top XZ</option>
        </select>
        <label>
          Weight %{' '}
          <input
            aria-label="Brush weight"
            type="number"
            min={0}
            max={100}
            value={weight}
            style={{ width: 56 }}
            onChange={(e) =>
              setWeight(Math.max(0, Math.min(100, Number(e.target.value))))
            }
          />
        </label>
        <label>
          Radius{' '}
          <input
            aria-label="Brush radius"
            type="number"
            min={2}
            max={120}
            value={radius}
            style={{ width: 52 }}
            onChange={(e) =>
              setRadius(Math.max(2, Math.min(120, Number(e.target.value))))
            }
          />
        </label>
        <button onClick={() => onChange(smoothProxyWeights(surface))}>
          Smooth (keep pins)
        </button>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <label>
          Fixed Y{' '}
          <input
            aria-label="Gradient fixed height"
            type="number"
            step={0.01}
            value={fixedHeight}
            style={{ width: 65 }}
            onChange={(e) => setFixedHeight(Number(e.target.value))}
          />
        </label>
        <label>
          Free Y{' '}
          <input
            aria-label="Gradient free height"
            type="number"
            step={0.01}
            value={freeHeight}
            style={{ width: 65 }}
            onChange={(e) => setFreeHeight(Number(e.target.value))}
          />
        </label>
        <button
          disabled={Math.abs(fixedHeight - freeHeight) < 1e-6}
          onClick={() =>
            onChange(gradientProxyWeights(surface, fixedHeight, freeHeight))
          }
        >
          Apply gradient
        </button>
      </div>
      <div style={{ fontSize: 11, opacity: 0.7 }}>
        Blue = fixed · Red = free. Brush paints through both sides. Keep a 0%
        attachment region. Changes preview on release.
      </div>
      <canvas
        ref={canvas}
        aria-label="Cloth weight painting"
        style={{
          width: '100%',
          flex: 1,
          minHeight: 140,
          touchAction: 'none',
          cursor: 'crosshair',
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          draft.current = {
            ...surface,
            vertices: surface.vertices.map((v) => ({ ...v })),
          };
          paint(e);
        }}
        onPointerMove={paint}
        onPointerUp={commit}
        onPointerCancel={() => {
          draft.current = null;
          draw();
        }}
        onLostPointerCapture={commit}
      />
    </div>
  );
}
