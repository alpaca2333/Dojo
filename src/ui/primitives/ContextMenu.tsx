import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { IconCheck } from '../icons/DojoIcons';
import type { PopoverMenuItem, PopoverMenuSection } from './PopoverMenu';

export type { PopoverMenuItem, PopoverMenuSection };

export interface ContextMenuOptions {
  sections: PopoverMenuSection[];
  minWidth?: number;
  closeOnSelect?: boolean;
}

export interface ContextMenuApi {
  openContextMenu: (
    e: React.MouseEvent | MouseEvent,
    options: ContextMenuOptions,
  ) => void;
  openContextMenuAt: (
    x: number,
    y: number,
    options: ContextMenuOptions,
  ) => void;
  closeContextMenu: () => void;
  isOpen: boolean;
}

interface ActiveContextMenu {
  revision: number;
  anchorX: number;
  anchorY: number;
  left: number;
  top: number;
  sections: PopoverMenuSection[];
  minWidth: number;
  closeOnSelect: boolean;
}

const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'number',
  'url',
  'email',
  'password',
  'tel',
]);

/**
 * In development builds, holding Shift + Right Click bypasses Dojo's custom
 * context menu so DevTools Inspect remains readily accessible.
 */
export function isDevNativeMenuBypass(e: { shiftKey?: boolean }): boolean {
  return Boolean(import.meta.env.DEV && e.shiftKey);
}

/**
 * Editable text controls (inputs, textareas, contenteditable) and elements
 * explicitly marked with `data-native-context-menu="true"` keep native browser
 * right-click menus for copy/paste/select-all ergonomics.
 */
export function isNativeEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('[data-native-context-menu="true"]')) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) {
    return TEXT_INPUT_TYPES.has((target.type || '').toLowerCase());
  }
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}

const ContextMenuContext = createContext<ContextMenuApi | null>(null);

export function useContextMenu(): ContextMenuApi {
  const ctx = useContext(ContextMenuContext);
  if (!ctx) {
    throw new Error('useContextMenu must be used inside ContextMenuProvider');
  }
  return ctx;
}

export function ContextMenuProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [menu, setMenu] = useState<ActiveContextMenu | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const revRef = useRef(0);
  const handledEventRef = useRef<Event | null>(null);

  const closeContextMenu = useCallback(() => {
    setMenu(null);
  }, []);

  const openContextMenuAt = useCallback(
    (x: number, y: number, options: ContextMenuOptions) => {
      const sections = options.sections.filter((s) => s.items.length > 0);
      if (sections.length === 0) {
        setMenu(null);
        return;
      }
      revRef.current += 1;
      setMenu({
        revision: revRef.current,
        anchorX: x,
        anchorY: y,
        left: x,
        top: y,
        sections,
        minWidth: options.minWidth ?? 176,
        closeOnSelect: options.closeOnSelect ?? true,
      });
    },
    [],
  );

  const openContextMenu = useCallback(
    (e: React.MouseEvent | MouseEvent, options: ContextMenuOptions) => {
      if (isDevNativeMenuBypass(e)) {
        setMenu(null);
        return;
      }
      handledEventRef.current = 'nativeEvent' in e ? e.nativeEvent : e;
      e.preventDefault();
      e.stopPropagation();
      openContextMenuAt(e.clientX, e.clientY, options);
    },
    [openContextMenuAt],
  );

  // Global fallback contextmenu interception across the entire Dojo workspace.
  // Components with custom menus handle the event first at the React root and
  // mark the native event in handledEventRef; unhandled targets close any open
  // menu and silently suppress the browser menu unless exempt.
  useEffect(() => {
    const onGlobalContextMenu = (e: MouseEvent) => {
      if (handledEventRef.current === e) {
        handledEventRef.current = null;
        return;
      }
      setMenu(null);
      if (e.defaultPrevented) return;
      if (isDevNativeMenuBypass(e) || isNativeEditableTarget(e.target)) {
        return;
      }
      e.preventDefault();
    };

    window.addEventListener('contextmenu', onGlobalContextMenu);
    return () => {
      window.removeEventListener('contextmenu', onGlobalContextMenu);
    };
  }, []);

  // Clamp menu within viewport bounds right after mount / reposition
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const el = menuRef.current;
    const pad = 8;
    const w = el.offsetWidth;
    const h = el.offsetHeight;

    let left = menu.anchorX;
    if (left + w > window.innerWidth - pad) {
      left = menu.anchorX - w;
    }
    if (left + w > window.innerWidth - pad) {
      left = window.innerWidth - w - pad;
    }
    left = Math.max(pad, left);

    let top = menu.anchorY;
    if (top + h > window.innerHeight - pad) {
      top = menu.anchorY - h;
    }
    if (top + h > window.innerHeight - pad) {
      top = window.innerHeight - h - pad;
    }
    top = Math.max(pad, top);

    if (left !== menu.left || top !== menu.top) {
      setMenu((prev) =>
        prev && prev.revision === menu.revision ? { ...prev, left, top } : prev,
      );
    }
  }, [menu?.revision, menu?.anchorX, menu?.anchorY]);

  // Outside click / keyboard / scroll / blur dismissal
  useEffect(() => {
    if (!menu) return;

    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      setMenu(null);
    };

    const onWheel = (e: WheelEvent) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      setMenu(null);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
        return;
      }

      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'Home' ||
        e.key === 'End'
      ) {
        const container = menuRef.current;
        if (!container) return;
        const buttons = Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            '.dojo-popover-item:not(:disabled)',
          ),
        );
        if (buttons.length === 0) return;

        e.preventDefault();
        e.stopPropagation();
        const activeIdx = buttons.indexOf(
          document.activeElement as HTMLButtonElement,
        );

        let nextIdx = 0;
        if (e.key === 'ArrowDown') {
          nextIdx = activeIdx < 0 ? 0 : (activeIdx + 1) % buttons.length;
        } else if (e.key === 'ArrowUp') {
          nextIdx =
            activeIdx < 0
              ? buttons.length - 1
              : (activeIdx - 1 + buttons.length) % buttons.length;
        } else if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = buttons.length - 1;
        }
        buttons[nextIdx]?.focus();
      }
    };

    const onClose = () => setMenu(null);

    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [menu]);

  const api = useMemo<ContextMenuApi>(
    () => ({
      openContextMenu,
      openContextMenuAt,
      closeContextMenu,
      isOpen: menu !== null,
    }),
    [openContextMenu, openContextMenuAt, closeContextMenu, menu],
  );

  return (
    <ContextMenuContext.Provider value={api}>
      {children}
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            className="dojo-popover-menu dojo-context-menu"
            style={{
              left: menu.left,
              top: menu.top,
              minWidth: menu.minWidth,
            }}
            onContextMenu={(e) => {
              if (isDevNativeMenuBypass(e)) return;
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            {menu.sections.map((section, sIdx) => (
              <div key={sIdx} className="dojo-popover-section">
                {section.title && (
                  <div className="dojo-popover-section-title">
                    {section.title}
                  </div>
                )}
                {section.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    disabled={item.disabled}
                    className={`dojo-popover-item ${item.active ? 'active' : ''} ${item.danger ? 'danger' : ''}`}
                    onClick={() => {
                      if (item.disabled) return;
                      if (menu.closeOnSelect) setMenu(null);
                      item.onSelect();
                    }}
                  >
                    <span className="dojo-popover-check">
                      {item.checked !== undefined ? (
                        item.checked ? (
                          <IconCheck size={11} />
                        ) : null
                      ) : item.icon ? (
                        item.icon
                      ) : item.active ? (
                        <span className="dojo-popover-dot" />
                      ) : null}
                    </span>
                    <span className="dojo-popover-label">{item.label}</span>
                    {item.shortcut && (
                      <span className="dojo-popover-shortcut">
                        {item.shortcut}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </ContextMenuContext.Provider>
  );
}
