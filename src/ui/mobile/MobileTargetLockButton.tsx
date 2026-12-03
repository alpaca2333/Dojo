import React, { memo, useCallback, useRef } from 'react';
import { IconSocket } from '../icons/DojoIcons';

export interface MobileTargetLockButtonProps {
  active: boolean;
  onToggle: () => void;
}

/**
 * Toggles Target Lock / Free Look without a keyboard.
 *
 * Uses pointerup (not click) so a second thumb can toggle it while the other
 * thumb holds the movement stick; mobile browsers do not reliably synthesize
 * clicks for secondary touches. The pointerup must belong to a pointerdown that
 * started on this button, so sliding a held joystick finger over it never
 * toggles accidentally.
 */
export const MobileTargetLockButton = memo(function MobileTargetLockButton({
  active,
  onToggle,
}: MobileTargetLockButtonProps) {
  const activePointerRef = useRef<number | null>(null);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      activePointerRef.current = e.pointerId;
    },
    [],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      if (activePointerRef.current !== e.pointerId) return;
      activePointerRef.current = null;
      if (e.pointerType !== 'mouse') e.preventDefault();
      onToggle();
    },
    [onToggle],
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (activePointerRef.current === e.pointerId) {
        activePointerRef.current = null;
      }
    },
    [],
  );

  const handlePointerLeave = useCallback(() => {
    activePointerRef.current = null;
  }, []);

  return (
    <button
      type="button"
      className={`dojo-mobile-lock-btn ${active ? 'active' : ''}`}
      aria-pressed={active}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={handlePointerLeave}
      onClick={(e) => {
        // Keyboard / assistive activation only; pointer activation is pointerup.
        if (e.detail === 0) onToggle();
      }}
    >
      <IconSocket size={14} />
      <span>TARGET LOCK</span>
    </button>
  );
});
