import { useEffect, useRef, type PointerEvent, type RefObject } from 'react';
import type { DojoEngine } from '../../engine/DojoEngine';
import type { TouchGizmoDrag } from '../../engine/world/ViewportToolTypes';

const TAP_SLOP_PX = 4;
type Point = { clientX: number; clientY: number };
type CanvasEvent = PointerEvent<HTMLDivElement>;
type Gesture = {
  points: Map<number, Point>;
  tapStart: Point | null;
  pairX: number;
  pairY: number;
  span: number;
  pairFrame: number | null;
  gizmo: { pointerId: number; drag: TouchGizmoDrag } | null;
};

function rebasePair(gesture: Gesture): void {
  if (gesture.points.size !== 2) return;
  const [a, b] = gesture.points.values();
  gesture.pairX = (a.clientX + b.clientX) * 0.5;
  gesture.pairY = (a.clientY + b.clientY) * 0.5;
  gesture.span = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function cancelPairFrame(gesture: Gesture): void {
  if (gesture.pairFrame === null) return;
  cancelAnimationFrame(gesture.pairFrame);
  gesture.pairFrame = null;
}

/** Route a touch sequence to the gizmo, camera or picker before native canvas handlers. */
export function useEditorViewportTouch(
  engine: DojoEngine,
  enabled: boolean,
  hostRef: RefObject<HTMLDivElement>,
  useGizmo: boolean,
  onTap?: (point: Point, host: HTMLDivElement) => void,
) {
  const gestureRef = useRef<Gesture | null>(null);
  const gesture = (gestureRef.current ??= {
    points: new Map(), tapStart: null, pairX: 0, pairY: 0, span: 0, pairFrame: null, gizmo: null,
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!enabled || !host) return;
    const clear = () => {
      cancelPairFrame(gesture);
      host.removeAttribute('data-orbit-pivot');
      for (const id of gesture.points.keys()) {
        if (host.hasPointerCapture(id)) host.releasePointerCapture(id);
      }
      gesture.points.clear();
      gesture.gizmo?.drag.finish(true);
      gesture.gizmo = null;
      gesture.tapStart = null;
    };
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('blur', clear);
      clear();
    };
  }, [enabled, engine, gesture, hostRef]);

  const flushPair = (host: HTMLDivElement) => {
    if (gesture.pairFrame === null) return;
    cancelPairFrame(gesture);
    if (gesture.points.size !== 2 || engine.getCanvasElement()?.parentElement !== host) return;
    const { pairX, pairY, span } = gesture;
    rebasePair(gesture);
    const factor = span >= 1 && gesture.span >= 1 ? span / gesture.span : 1;
    engine.panDollyEditorCamera(gesture.pairX - pairX, gesture.pairY - pairY, factor, host.clientHeight);
  };

  const finish = (e: CanvasEvent, completed: boolean) => {
    if (!gesture.points.has(e.pointerId)) {
      if (gesture.gizmo) e.stopPropagation();
      return;
    }
    e.stopPropagation();
    if (completed) flushPair(e.currentTarget);
    else cancelPairFrame(gesture);
    gesture.points.delete(e.pointerId);
    if (gesture.gizmo) {
      if (gesture.gizmo.pointerId === e.pointerId) gesture.gizmo.drag.finish(!completed);
      if (gesture.points.size === 0) gesture.gizmo = null;
      return;
    }
    const start = gesture.tapStart;
    const tap = enabled && completed && start &&
      Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) <= TAP_SLOP_PX;
    gesture.tapStart = null;
    rebasePair(gesture);
    if (!completed || gesture.points.size === 0) {
      e.currentTarget.removeAttribute('data-orbit-pivot');
    } else if (gesture.points.size === 2) {
      e.currentTarget.setAttribute('data-orbit-pivot', '');
    }
    if (tap) {
      const bounds = e.currentTarget.getBoundingClientRect();
      if (e.clientX >= bounds.left && e.clientX < bounds.right &&
          e.clientY >= bounds.top && e.clientY < bounds.bottom) {
        onTap?.(e, e.currentTarget);
      }
    }
  };

  return {
    onPointerDownCapture(e: CanvasEvent) {
      const canvas = engine.getCanvasElement();
      if (!enabled || !canvas || e.target !== canvas) return;
      if (e.pointerType !== 'touch') {
        if (gesture.gizmo) e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      flushPair(e.currentTarget);
      const point = { clientX: e.clientX, clientY: e.clientY };
      const first = gesture.points.size === 0;
      gesture.points.set(e.pointerId, point);
      if (first && useGizmo) {
        const session = engine.getActiveSceneSession();
        if (session?.playState === 'edit') {
          const drag = engine.beginTouchGizmoTransform(e.clientX, e.clientY);
          if (drag) gesture.gizmo = { pointerId: e.pointerId, drag };
        }
      }
      gesture.tapStart = first && !gesture.gizmo ? { ...point } : null;
      if (!gesture.gizmo && !first) {
        rebasePair(gesture);
        e.currentTarget.toggleAttribute('data-orbit-pivot', gesture.points.size === 2);
      }
    },
    onPointerMoveCapture(e: CanvasEvent) {
      if (!enabled) return;
      if (gesture.gizmo) {
        e.stopPropagation();
        if (gesture.gizmo.pointerId === e.pointerId) {
          gesture.gizmo.drag.move(e.clientX, e.clientY);
        }
        return;
      }
      const point = gesture.points.get(e.pointerId);
      if (!point) return;
      e.stopPropagation();
      const origin = gesture.tapStart ?? point;
      const dx = e.clientX - origin.clientX;
      const dy = e.clientY - origin.clientY;
      point.clientX = e.clientX;
      point.clientY = e.clientY;
      if (gesture.tapStart && Math.hypot(dx, dy) <= TAP_SLOP_PX) return;
      gesture.tapStart = null;
      const host = e.currentTarget;
      if (gesture.points.size === 1) {
        host.toggleAttribute('data-orbit-pivot', true);
        engine.orbitEditorCamera(dx, dy);
      } else if (gesture.points.size === 2) {
        host.toggleAttribute('data-orbit-pivot', true);
        if (gesture.pairFrame === null) {
          // A parallel drag delivers two pointer events; combine them before computing the span.
          gesture.pairFrame = requestAnimationFrame(() => flushPair(host));
        }
      }
    },
    onPointerUpCapture: (e: CanvasEvent) => finish(e, true),
    onPointerCancelCapture: (e: CanvasEvent) => finish(e, false),
    onLostPointerCapture: (e: CanvasEvent) => {
      if (e.target === e.currentTarget) finish(e, false);
    },
  };
}
