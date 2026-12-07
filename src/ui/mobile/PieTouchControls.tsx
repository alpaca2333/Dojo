import { memo, useEffect, useState, type RefObject } from 'react';
import type { DojoEngine } from '../../engine/DojoEngine';
import { MobilePlayerControls } from './MobilePlayerControls';

interface PieTouchControlsProps {
  engine: DojoEngine;
  hostRef: RefObject<HTMLDivElement>;
  targetLock: boolean;
}

/** Mounted only for the active PIE viewport; each session starts in mouse mode. */
export const PieTouchControls = memo(function PieTouchControls({
  engine,
  hostRef,
  targetLock,
}: PieTouchControlsProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let usingTouch = false;
    const hide = () => {
      if (!usingTouch) return;
      usingTouch = false;
      engine.clearVirtualMoveInput();
      setVisible(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch') {
        if (usingTouch || !(e.target instanceof Node) || !host.contains(e.target)) return;
        usingTouch = true;
        const canvas = engine.getCanvasElement();
        if (canvas && document.pointerLockElement === canvas) {
          document.exitPointerLock();
        }
        setVisible(true);
      } else if (e.pointerType === 'mouse' && usingTouch) {
        // A stationary mouse click over the HUD should dismiss it, not jump or move the player.
        if (e.target instanceof Element && host.contains(e.target) &&
          e.target.closest('.dojo-mobile-player-controls')) {
          e.preventDefault();
          e.stopPropagation();
        }
        hide();
      }
    };
    const onPointerMove = (e: PointerEvent) => {
      // Do not listen for legacy mousemove/mousedown, which a touch tap can synthesize.
      if (e.pointerType === 'mouse') hide();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('wheel', hide, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('wheel', hide, true);
      if (usingTouch) engine.clearVirtualMoveInput();
    };
  }, [engine, hostRef]);

  return <MobilePlayerControls engine={engine} targetLock={targetLock} visible={visible} />;
});
