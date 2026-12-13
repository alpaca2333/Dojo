import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { DojoEngine } from '../../engine/DojoEngine';
import { EMPTY_SCREEN_MESSAGES } from '../../engine/ScreenMessageManager';
import { useEngineSelector } from '../../engine/useEngineSelector';
import { IconMouseRMB } from '../icons/DojoIcons';

export interface ScreenMessageOverlayProps {
  engine: DojoEngine;
}

const selectScreenMessages = (snap: {
  screenMessages: typeof EMPTY_SCREEN_MESSAGES;
}) => snap.screenMessages;

const SCREEN_MESSAGE_TOKEN_RE = /\b(Shift\+F1|RMB)\b/g;

function renderScreenMessageRichText(raw: string): ReactNode {
  if (!raw.includes('Shift+F1') && !raw.includes('RMB')) {
    return raw;
  }

  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  SCREEN_MESSAGE_TOKEN_RE.lastIndex = 0;

  while ((match = SCREEN_MESSAGE_TOKEN_RE.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      parts.push(raw.slice(lastIndex, match.index));
    }
    const token = match[1];
    if (token === 'Shift+F1') {
      parts.push(
        <kbd key={match.index} className="dojo-sm-kbd">
          Shift + F1
        </kbd>,
      );
    } else if (token === 'RMB') {
      parts.push(
        <span
          key={match.index}
          className="dojo-sm-mouse-icon"
          title="Right Mouse Button"
          aria-label="Right Mouse Button"
        >
          <IconMouseRMB size={14} />
        </span>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < raw.length) {
    parts.push(raw.slice(lastIndex));
  }
  return parts;
}

/** Collapsed height of the diagnostic log; content beyond it scrolls. */
const DIAGNOSTIC_COLLAPSED_MAX_PX = 128;
/** Hard cap for the expanded log, relative to the window so it never covers the scene. */
const DIAGNOSTIC_EXPANDED_VIEWPORT_RATIO = 0.62;

function DiagnosticLog({ text, canReload }: { text: string; canReload?: boolean }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle');
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  // Rust panics and wgpu validation dumps run far longer than a fixed 3-row box.
  // Size the read-only log to its content (clamped, rest scrolls) so the full cause
  // is readable instead of a small truncated block.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    const natural = el.scrollHeight;
    const max = expanded
      ? Math.max(
        DIAGNOSTIC_COLLAPSED_MAX_PX,
        Math.round(window.innerHeight * DIAGNOSTIC_EXPANDED_VIEWPORT_RATIO),
      )
      : DIAGNOSTIC_COLLAPSED_MAX_PX;
    el.style.height = `${Math.min(natural, max)}px`;
    setOverflowing(natural > DIAGNOSTIC_COLLAPSED_MAX_PX);
  }, [text, expanded]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('copied');
    } catch {
      // Clipboard access can be denied in an embedded editor. Leave all text selected.
      field.current?.focus();
      field.current?.select();
      setStatus('manual');
    }
  };
  return <div className="dojo-screen-diagnostic">
    <textarea
      ref={field}
      aria-label="错误日志"
      readOnly
      rows={3}
      spellCheck={false}
      value={text}
    />
    <div className="dojo-screen-diagnostic-actions">
      <button type="button" className="dojo-btn compact" onClick={copy}>复制错误信息</button>
      {canReload && (
        <button type="button" className="dojo-btn compact" onClick={() => {
          if (window.confirm('重新加载 Dojo 以恢复 WebGPU？未保存的更改可能丢失。')) {
            window.location.reload();
          }
        }}>重新加载 Dojo</button>
      )}
      {overflowing && (
        <button
          type="button"
          className="dojo-btn compact"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起日志' : '展开全部'}
        </button>
      )}
      <span role="status">
        {status === 'copied' ? '已复制' : status === 'manual' ? '请手动复制选中的日志' : ''}
      </span>
    </div>
  </div>;
}

/**
 * UE-style On-Screen Message overlay anchored to the top-left of the Viewport.
 * Subscribes via `useEngineSelector` so it only re-renders when messages change.
 */
export const ScreenMessageOverlay = memo(function ScreenMessageOverlay({
  engine,
}: ScreenMessageOverlayProps) {
  const messages =
    useEngineSelector(engine, selectScreenMessages) ?? EMPTY_SCREEN_MESSAGES;

  if (messages.length === 0) return null;

  return (
    <div className="dojo-screen-messages" aria-live="polite">
      {messages.map((msg) => {
        const hasProgress = msg.progress !== undefined;
        const pct = typeof msg.progress === 'number'
          ? Math.round(msg.progress * 1000) / 10
          : undefined;
        return (
          <div
            key={msg.id}
            className={`dojo-screen-message severity-${msg.severity}${hasProgress ? ' has-progress' : ''}`}
            style={msg.color ? { color: msg.color } : undefined}
          >
            <div className="dojo-screen-message-row">
              <span className="dojo-screen-message-dot" />
              <span className="dojo-screen-message-text">
                {renderScreenMessageRichText(msg.text)}
              </span>
              {msg.detail && (
                <span className="dojo-screen-message-detail">
                  {renderScreenMessageRichText(msg.detail)}
                </span>
              )}
            </div>
            {msg.diagnostic && <DiagnosticLog key={msg.diagnostic} text={msg.diagnostic} canReload={msg.canReload} />}
            {hasProgress && (
              <div
                className="dojo-screen-message-progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={msg.text}
                aria-valuenow={pct === undefined ? undefined : Math.round(pct)}
              >
                <div
                  className={`dojo-screen-message-progress-fill${pct === undefined ? ' is-indeterminate' : ''}`}
                  style={pct === undefined ? undefined : { width: `${pct}%` }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});
