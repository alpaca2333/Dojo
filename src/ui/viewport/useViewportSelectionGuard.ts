import { useEffect, type RefObject } from 'react';

/**
 * Suppresses the native selection that iPadOS / iOS Safari starts when a finger
 * drags across the WebGPU canvas.
 *
 * Why CSS alone is not enough:
 * - `touch-action` only governs browser panning / zooming, never text selection;
 * - WebKit may still treat `<canvas>` as an atomic selectable element and paint the
 *   blue selection box over the whole viewport even with `user-select: none`
 *   inherited from `<body>` (the unprefixed property is ignored on older versions,
 *   and inheritance has known gaps for replaced elements).
 *
 * So the element also refuses the selection-starting events, and any range created
 * while a touch gesture is in progress (async selectionchange on iOS) is dropped.
 * Only touch gestures that start on the viewport host are affected, so editing text
 * in inputs / code editors outside the viewport keeps working normally.
 */
export function useViewportSelectionGuard(hostRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const clearRanges = () => {
      const selection = document.getSelection();
      if (selection && selection.rangeCount > 0) selection.removeAllRanges();
    };
    const block = (e: Event) => e.preventDefault();
    let touchGesture = false;

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') return;
      touchGesture = true;
      clearRanges();
    };
    const endTouch = () => {
      if (!touchGesture) return;
      touchGesture = false;
      clearRanges();
    };
    const onSelectionChange = () => {
      if (touchGesture) clearRanges();
    };

    host.addEventListener('selectstart', block, true);
    host.addEventListener('dragstart', block, true);
    // iOS Safari pinch/double-tap zoom fires gesture* events that touch-action
    // does not always suppress on older iPadOS.
    host.addEventListener('gesturestart', block, true);
    host.addEventListener('gesturechange', block, true);
    host.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', endTouch, true);
    window.addEventListener('pointercancel', endTouch, true);
    window.addEventListener('blur', endTouch);
    document.addEventListener('selectionchange', onSelectionChange);

    return () => {
      host.removeEventListener('selectstart', block, true);
      host.removeEventListener('dragstart', block, true);
      host.removeEventListener('gesturestart', block, true);
      host.removeEventListener('gesturechange', block, true);
      host.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', endTouch, true);
      window.removeEventListener('pointercancel', endTouch, true);
      window.removeEventListener('blur', endTouch);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [hostRef]);
}
