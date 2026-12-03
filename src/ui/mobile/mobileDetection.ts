import { useEffect, useState } from 'react';

/**
 * Phones/tablets expose a coarse primary pointer and no hover. Desktops with a
 * touchscreen keep a fine primary pointer, so they stay in the full editor shell.
 */
const MOBILE_POINTER_QUERY = '(pointer: coarse) and (hover: none)';

/**
 * Detects the touch-first mobile shell.
 *
 * `?mobile=1` / `?mobile=0` force the mode for desktop device-emulation
 * testing without changing the user agent.
 */
export function detectMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;

  try {
    const override = new URLSearchParams(window.location.search).get('mobile');
    if (override === '1') return true;
    if (override === '0') return false;
  } catch {
    // Ignore exotic/restricted location environments
  }

  const coarsePrimaryPointer =
    typeof window.matchMedia === 'function'
      ? window.matchMedia(MOBILE_POINTER_QUERY).matches
      : false;
  const hasTouch = (navigator.maxTouchPoints ?? 0) > 0;
  return coarsePrimaryPointer && hasTouch;
}

/** Reactive mobile detection (updates when DevTools emulation toggles). */
export function useMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(detectMobileViewport);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(MOBILE_POINTER_QUERY);
    const sync = () => setIsMobile(detectMobileViewport());
    media.addEventListener?.('change', sync);
    window.addEventListener('orientationchange', sync);
    return () => {
      media.removeEventListener?.('change', sync);
      window.removeEventListener('orientationchange', sync);
    };
  }, []);

  return isMobile;
}
