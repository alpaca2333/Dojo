import { memo } from 'react';
import type { DojoEngine } from '../../engine/DojoEngine';
import { EMPTY_SCREEN_MESSAGES } from '../../engine/ScreenMessageManager';
import { useEngineSelector } from '../../engine/useEngineSelector';

export interface ScreenMessageOverlayProps {
  engine: DojoEngine;
}

const selectScreenMessages = (snap: {
  screenMessages: typeof EMPTY_SCREEN_MESSAGES;
}) => snap.screenMessages;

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
        const hasProgress = typeof msg.progress === 'number';
        const pct = hasProgress
          ? Math.round(Math.max(0, Math.min(1, msg.progress!)) * 1000) / 10
          : 0;
        return (
          <div
            key={msg.id}
            className={`dojo-screen-message severity-${msg.severity}${hasProgress ? ' has-progress' : ''}`}
            style={msg.color ? { color: msg.color } : undefined}
          >
            <div className="dojo-screen-message-row">
              <span className="dojo-screen-message-dot" />
              <span className="dojo-screen-message-text">{msg.text}</span>
              {msg.detail && (
                <span className="dojo-screen-message-detail">{msg.detail}</span>
              )}
            </div>
            {hasProgress && (
              <div
                className="dojo-screen-message-progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(pct)}
              >
                <div
                  className="dojo-screen-message-progress-fill"
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});
