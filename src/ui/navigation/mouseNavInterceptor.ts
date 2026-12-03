/**
 * Global mouse Back/Forward (button 3 & 4) + keyboard BrowserBack/BrowserForward
 * interceptor with History API 3-slot sentinel fallback.
 *
 * Why dual-layer interception?
 * 1. DOM capture listeners (`mousedown` / `mouseup` / `auxclick` / `keydown`) prevent
 *    default Chromium/Edge navigation and deliver immediate target-aware events.
 * 2. Some mouse drivers on Windows dispatch OS-level `WM_APPCOMMAND` directly to
 *    the browser process, triggering `popstate` even when DOM events are prevented.
 *    A 3-slot same-URL History sentinel (`back` <- `center` -> `forward`) catches
 *    those navigations, snaps back to `center`, and routes them cleanly without
 *    ever leaving the Dojo app.
 */

export type MouseNavDirection = 'back' | 'forward';

export interface MouseNavContext {
  direction: MouseNavDirection;
  /** Event target under cursor (or last known hovered element for popstate/keydown). */
  target: Element | null;
  source: 'mouse' | 'keyboard' | 'popstate';
}

/** Return `true` to mark the navigation as consumed and stop propagation to lower-priority handlers. */
export type MouseNavHandler = (ctx: MouseNavContext) => boolean;

interface RegisteredHandler {
  id: number;
  priority: number;
  handler: MouseNavHandler;
}

const DEDUPE_WINDOW_MS = 160;

class MouseNavInterceptor {
  private installed = false;
  private sentinelReady = false;
  private nextId = 1;
  private handlers: RegisteredHandler[] = [];
  private lastDispatchedAt = 0;
  private lastPointerX = -1;
  private lastPointerY = -1;

  public install(): void {
    if (this.installed || typeof window === 'undefined') return;
    this.installed = true;

    this.ensureHistorySentinel();

    window.addEventListener('pointermove', this.onPointerMove, {
      capture: true,
      passive: true,
    });
    window.addEventListener('mousedown', this.onMouseDown, { capture: true });
    window.addEventListener('mouseup', this.onMouseUp, { capture: true });
    window.addEventListener('auxclick', this.onAuxClick, { capture: true });
    window.addEventListener('keydown', this.onKeyDown, { capture: true });
    window.addEventListener('popstate', this.onPopState);
  }

  public register(handler: MouseNavHandler, priority = 0): () => void {
    this.install();
    const entry: RegisteredHandler = {
      id: this.nextId++,
      priority,
      handler,
    };
    this.handlers.push(entry);
    this.handlers.sort((a, b) => b.priority - a.priority || b.id - a.id);

    return () => {
      const idx = this.handlers.findIndex((h) => h.id === entry.id);
      if (idx >= 0) {
        this.handlers.splice(idx, 1);
      }
    };
  }

  private ensureHistorySentinel(): void {
    if (this.sentinelReady) return;
    try {
      const st = window.history.state as { dojoNav?: string } | null;
      if (st?.dojoNav === 'center') {
        this.sentinelReady = true;
        return;
      }
      const url = window.location.href;
      window.history.replaceState({ dojoNav: 'back' }, '', url);
      window.history.pushState({ dojoNav: 'center' }, '', url);
      window.history.pushState({ dojoNav: 'forward' }, '', url);
      window.history.back();
      this.sentinelReady = true;
    } catch {
      // Ignore restricted history environments (e.g. sandboxed iframes)
    }
  }

  private resolveTarget(rawTarget: EventTarget | null): Element | null {
    if (rawTarget instanceof Element) return rawTarget;
    if (
      this.lastPointerX >= 0 &&
      this.lastPointerY >= 0 &&
      typeof document.elementFromPoint === 'function'
    ) {
      return document.elementFromPoint(this.lastPointerX, this.lastPointerY);
    }
    return document.activeElement instanceof Element
      ? document.activeElement
      : null;
  }

  private dispatch(
    direction: MouseNavDirection,
    source: MouseNavContext['source'],
    rawTarget: EventTarget | null,
  ): void {
    const now = performance.now();
    // Deduplicate when OS-level popstate fires right after DOM mouseup
    if (source === 'popstate' && now - this.lastDispatchedAt < DEDUPE_WINDOW_MS) {
      return;
    }
    this.lastDispatchedAt = now;

    const ctx: MouseNavContext = {
      direction,
      target: this.resolveTarget(rawTarget),
      source,
    };

    for (let i = 0; i < this.handlers.length; i++) {
      if (this.handlers[i].handler(ctx)) {
        break;
      }
    }
  }

  private readonly onPointerMove = (e: PointerEvent) => {
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
  };

  private readonly onMouseDown = (e: MouseEvent) => {
    if (e.button === 3 || e.button === 4) {
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  private readonly onMouseUp = (e: MouseEvent) => {
    if (e.button === 3 || e.button === 4) {
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      e.preventDefault();
      e.stopPropagation();
      this.dispatch(e.button === 3 ? 'back' : 'forward', 'mouse', e.target);
    }
  };

  private readonly onAuxClick = (e: MouseEvent) => {
    if (e.button === 3 || e.button === 4) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'BrowserBack' || e.key === 'BrowserForward') {
      e.preventDefault();
      e.stopPropagation();
      this.dispatch(
        e.key === 'BrowserBack' ? 'back' : 'forward',
        'keyboard',
        e.target,
      );
      return;
    }

    if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
    ) {
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          (active as HTMLElement).isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      this.dispatch(
        e.key === 'ArrowLeft' ? 'back' : 'forward',
        'keyboard',
        document.activeElement,
      );
    }
  };

  private readonly onPopState = (e: PopStateEvent) => {
    const state = e.state as { dojoNav?: string } | null;
    if (state?.dojoNav === 'back') {
      window.history.forward();
      this.dispatch('back', 'popstate', null);
    } else if (state?.dojoNav === 'forward') {
      window.history.back();
      this.dispatch('forward', 'popstate', null);
    } else if (state?.dojoNav !== 'center') {
      // Unexpected external history state: restore sentinel so user stays inside Dojo
      this.sentinelReady = false;
      this.ensureHistorySentinel();
    }
  };
}

export const mouseNavInterceptor = new MouseNavInterceptor();
