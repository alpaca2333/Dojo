import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface TooltipMeta {
  title: string;
  fieldPath?: string;
  description?: string;
  defaultValue?: string;
  shortcut?: string;
}

export interface RichTooltipProps {
  meta?: TooltipMeta;
  simpleText?: string;
  delayMs?: number;
  children: React.ReactElement;
}

interface AnchorPos {
  x: number;
  y: number;
}

export function RichTooltip({
  meta,
  simpleText,
  delayMs = 300,
  children,
}: RichTooltipProps) {
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState<AnchorPos>({ x: 0, y: 0 });
  const timerRef = useRef<number | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const triggerRectRef = useRef<DOMRect | null>(null);

  const hasContent = Boolean(meta || simpleText);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setVisible(false);
  }, [clearTimer]);

  const handleMouseEnter = useCallback(
    (e: React.MouseEvent) => {
      if (!hasContent) return;
      triggerRectRef.current = (
        e.currentTarget as HTMLElement
      ).getBoundingClientRect();
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        const rect = triggerRectRef.current;
        if (!rect) return;
        setPos({ x: rect.left, y: rect.bottom + 6 });
        setVisible(true);
      }, delayMs);
    },
    [clearTimer, delayMs, hasContent],
  );

  useEffect(() => {
    if (!visible) return;
    const tip = tipRef.current;
    const rect = triggerRectRef.current;
    if (!tip || !rect) return;
    const tipRect = tip.getBoundingClientRect();
    const pad = 8;
    let x = rect.left;
    let y = rect.bottom + 6;
    if (x + tipRect.width > window.innerWidth - pad) {
      x = Math.max(pad, window.innerWidth - tipRect.width - pad);
    }
    if (y + tipRect.height > window.innerHeight - pad) {
      y = Math.max(pad, rect.top - tipRect.height - 6);
    }
    setPos({ x, y });
  }, [visible]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  if (!hasContent) return children;

  const origEnter = children.props.onMouseEnter as
    | ((e: React.MouseEvent) => void)
    | undefined;
  const origLeave = children.props.onMouseLeave as
    | ((e: React.MouseEvent) => void)
    | undefined;
  const origDown = children.props.onMouseDown as
    | ((e: React.MouseEvent) => void)
    | undefined;

  const cloned = React.cloneElement(children, {
    onMouseEnter: (e: React.MouseEvent) => {
      origEnter?.(e);
      handleMouseEnter(e);
    },
    onMouseLeave: (e: React.MouseEvent) => {
      origLeave?.(e);
      hide();
    },
    onMouseDown: (e: React.MouseEvent) => {
      origDown?.(e);
      hide();
    },
  });

  return (
    <>
      {cloned}
      {visible &&
        createPortal(
          <div
            ref={tipRef}
            className="dojo-rich-tooltip"
            style={{ left: pos.x, top: pos.y }}
            role="tooltip"
          >
            {meta ? (
              <>
                <div className="dojo-tip-head">
                  <span className="dojo-tip-title">{meta.title}</span>
                  {meta.fieldPath && (
                    <span className="dojo-tip-path">{meta.fieldPath}</span>
                  )}
                </div>
                {meta.description && (
                  <div className="dojo-tip-desc">{meta.description}</div>
                )}
                {(meta.defaultValue !== undefined || meta.shortcut) && (
                  <div className="dojo-tip-meta">
                    {meta.defaultValue !== undefined && (
                      <span>Default: {meta.defaultValue}</span>
                    )}
                    {meta.shortcut && (
                      <span className="dojo-tip-kbd">{meta.shortcut}</span>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="dojo-tip-simple">{simpleText}</div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
