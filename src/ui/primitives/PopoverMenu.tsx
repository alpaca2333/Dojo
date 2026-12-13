import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconCheck } from '../icons/DojoIcons';

export interface PopoverMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  checked?: boolean;
  active?: boolean;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface PopoverMenuSection {
  title?: string;
  items: PopoverMenuItem[];
}

export interface PopoverMenuProps {
  trigger: (opts: { open: boolean; toggle: (event?: React.MouseEvent) => void }) => React.ReactElement;
  sections: PopoverMenuSection[];
  align?: 'left' | 'right';
  closeOnSelect?: boolean;
  minWidth?: number;
}

export function PopoverMenu({
  trigger,
  sections,
  align = 'left',
  closeOnSelect = true,
  minWidth = 168,
}: PopoverMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0,
  });
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const keyboardOpenRef = useRef(false);
  const triggerRef = useRef<HTMLElement | null>(null);

  const computePos = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const pad = 8;
    const menuW = menuRef.current?.offsetWidth ?? minWidth;
    const menuH = menuRef.current?.offsetHeight ?? 200;

    let left = align === 'right' ? rect.right - menuW : rect.left;
    if (left + menuW > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - menuW - pad);
    }
    if (left < pad) left = pad;

    let top = rect.bottom + 4;
    if (top + menuH > window.innerHeight - pad) {
      top = Math.max(pad, rect.top - menuH - 4);
    }
    setPos({ left, top });
  }, [align, minWidth]);

  const toggle = useCallback((event?: React.MouseEvent) => {
    keyboardOpenRef.current = event?.detail === 0;
    triggerRef.current = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    setOpen((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!open) return;
    computePos();
    if (keyboardOpenRef.current) {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    }
    const raf = requestAnimationFrame(computePos);

    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        menuRef.current?.contains(target) ||
        anchorRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (menuRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', computePos);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', computePos);
    };
  }, [open, computePos]);

  return (
    <div ref={anchorRef} className="dojo-popover-anchor">
      {trigger({ open, toggle })}
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="dojo-popover-menu"
            style={{ left: pos.left, top: pos.top, minWidth }}
          >
            {sections.map((section, sIdx) => (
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
                    disabled={item.disabled}
                    aria-pressed={item.checked}
                    className={`dojo-popover-item ${item.active ? 'active' : ''} ${item.danger ? 'danger' : ''}`}
                    onClick={() => {
                      if (item.disabled) return;
                      item.onSelect();
                      if (closeOnSelect) {
                        if (menuRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
                        setOpen(false);
                      }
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
    </div>
  );
}
