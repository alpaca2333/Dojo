import React, { memo, useCallback, useEffect, useRef } from 'react';
import type { DojoEngine } from '../../engine/DojoEngine';

/** Radial deadzone so a resting thumb never nudges the character. */
const STICK_DEADZONE = 0.12;

export interface MobileJoystickProps {
  engine: DojoEngine;
}

/**
 * Floating left-thumb movement stick.
 *
 * Pointer tracking is kept entirely in refs/DOM writes: no React state updates
 * per pointermove, so the 60Hz+ touch stream never re-renders the editor shell.
 * The stick only supplies a direction (full speed once past the deadzone);
 * Walk / Run / Sprint is selected by the separate gait control.
 */
export const MobileJoystick = memo(function MobileJoystick({
  engine,
}: MobileJoystickProps) {
  const padRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const centerRef = useRef({ x: 0, y: 0 });
  const travelRef = useRef(1);
  const engineRef = useRef(engine);
  engineRef.current = engine;

  const resetStick = useCallback(() => {
    const knob = knobRef.current;
    if (knob) {
      knob.style.transform = 'translate3d(0px, 0px, 0px)';
    }
    padRef.current?.classList.remove('engaged');
    engineRef.current.clearVirtualMoveInput();
  }, []);

  const updateFromPointer = useCallback((clientX: number, clientY: number) => {
    const knob = knobRef.current;
    if (!knob) return;

    const dx = clientX - centerRef.current.x;
    const dy = clientY - centerRef.current.y;
    const dist = Math.hypot(dx, dy);
    const travel = travelRef.current;
    const clampedDist = Math.min(dist, travel);
    const dirX = dist > 1e-4 ? dx / dist : 0;
    const dirY = dist > 1e-4 ? dy / dist : 0;
    knob.style.transform = `translate3d(${dirX * clampedDist}px, ${dirY * clampedDist}px, 0)`;

    const rawMagnitude = dist > 1e-4 ? clampedDist / travel : 0;
    // The stick is directional: once outside the deadzone it always commands
    // full speed, and the gait control owns Walk / Run / Sprint.
    const magnitude = rawMagnitude > STICK_DEADZONE ? 1 : 0;

    engineRef.current.setVirtualMoveInput(dirX * magnitude, -dirY * magnitude);
    padRef.current?.classList.toggle('engaged', magnitude > 0);
  }, []);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (pointerIdRef.current !== null) return;
      const pad = padRef.current;
      const knob = knobRef.current;
      if (!pad || !knob) return;

      e.preventDefault();
      e.stopPropagation();

      const rect = pad.getBoundingClientRect();
      centerRef.current = {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
      // Keep the knob visually inside the pad at full deflection.
      travelRef.current = Math.max(
        24,
        rect.width / 2 - knob.offsetWidth / 2 - 6,
      );
      pointerIdRef.current = e.pointerId;
      updateFromPointer(e.clientX, e.clientY);
    },
    [updateFromPointer],
  );

  // Track the active pointer on window instead of setPointerCapture: pointer
  // capture on a touch pointer can suppress secondary touches (e.g. the other
  // thumb tapping the gait selector while this stick is held).
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (pointerIdRef.current !== e.pointerId) return;
      if (e.cancelable) e.preventDefault();
      updateFromPointer(e.clientX, e.clientY);
    };
    const onEnd = (e: PointerEvent) => {
      if (pointerIdRef.current !== e.pointerId) return;
      pointerIdRef.current = null;
      resetStick();
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, [resetStick, updateFromPointer]);

  // Never leave a stale movement command or offset knob behind (app switch, tab blur).
  useEffect(() => {
    const onBlur = () => {
      pointerIdRef.current = null;
      resetStick();
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onBlur);
      engineRef.current.clearVirtualMoveInput();
    };
  }, [resetStick]);

  return (
    <div className="dojo-touch-stick">
      <div
        ref={padRef}
        className="dojo-touch-stick-pad"
        onPointerDown={handlePointerDown}
        onContextMenu={(e) => e.preventDefault()}
      >
        <span className="dojo-touch-stick-axis dojo-touch-stick-axis-x" />
        <span className="dojo-touch-stick-axis dojo-touch-stick-axis-y" />
        <div ref={knobRef} className="dojo-touch-stick-knob">
          <span className="dojo-touch-stick-knob-dot" />
        </div>
      </div>
      <span className="dojo-touch-stick-label">MOVE</span>
    </div>
  );
});
