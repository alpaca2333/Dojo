import { useEffect, useState } from 'react';

/**
 * Phones/tablets expose a coarse primary pointer and no hover. Desktops with a
 * touchscreen keep a fine primary pointer, so they stay in the full editor shell.
 */
const MOBILE_POINTER_QUERY = '(pointer: coarse) and (hover: none)';
/**
 * Size guard so a desktop-size display can never enter the touch shell just
 * because its input device reports coarse / no-hover (e.g. a touch-only PC).
 * 1024px still covers phones in landscape and portrait tablets.
 */
const MOBILE_VIEWPORT_QUERY = '(max-width: 1024px)';

function isMobileSizedViewport(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(MOBILE_VIEWPORT_QUERY).matches
  );
}

/**
 * Detects the touch-first mobile shell.
 *
 * `?mobile=1` / `?mobile=0` force the mode for device-emulation testing without
 * changing the user agent. The mobile override still respects the viewport size
 * guard so a normal desktop window never shows the joystick by accident.
 */
export function detectMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;

  try {
    const override = new URLSearchParams(window.location.search).get('mobile');
    if (override === '1') return isMobileSizedViewport();
    if (override === '0') return false;
  } catch {
    // Ignore exotic/restricted location environments
  }

  const coarsePrimaryPointer =
    typeof window.matchMedia === 'function'
      ? window.matchMedia(MOBILE_POINTER_QUERY).matches
      : false;
  const hasTouch = (navigator.maxTouchPoints ?? 0) > 0;
  return coarsePrimaryPointer && hasTouch && isMobileSizedViewport();
}

/** Reactive mobile detection (updates when DevTools emulation toggles). */
export function useMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(detectMobileViewport);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const pointerMedia = window.matchMedia(MOBILE_POINTER_QUERY);
    const sizeMedia = window.matchMedia(MOBILE_VIEWPORT_QUERY);
    const sync = () => setIsMobile(detectMobileViewport());
    pointerMedia.addEventListener?.('change', sync);
    sizeMedia.addEventListener?.('change', sync);
    window.addEventListener('orientationchange', sync);
    return () => {
      pointerMedia.removeEventListener?.('change', sync);
      sizeMedia.removeEventListener?.('change', sync);
      window.removeEventListener('orientationchange', sync);
    };
  }, []);

  return isMobile;
}
