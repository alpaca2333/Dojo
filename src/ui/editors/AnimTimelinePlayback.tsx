import type { HTMLAttributes, PointerEventHandler } from 'react';
import type { DojoEngine, EngineSnapshot } from '../../engine/DojoEngine';
import { useEngineSelector } from '../../engine/useEngineSelector';
import { IconChevronDown, IconPause, IconPlay } from '../icons/DojoIcons';
import { PopoverMenu } from '../primitives/PopoverMenu';
import { RichTooltip } from '../primitives/RichTooltip';
import { useTabActivity } from './useAssetEditorLifecycle';

const TIME_SCALES = [0.1, 0.25, 0.5, 1.0];
const activeIdsBySnapshot = new WeakMap<EngineSnapshot['activeNotifyStates'], ReadonlySet<string>>();

function usePlaybackValue<T>(engine: DojoEngine, select: (snap: EngineSnapshot) => T) {
  const active = useTabActivity();
  return useEngineSelector(active ? engine : null, select);
}

export function TimelinePlayPause({ engine }: { engine: DojoEngine }) {
  const paused = usePlaybackValue(engine, (s) => s.paused) ?? true;
  return (
    <RichTooltip simpleText="Play / Pause (Space)">
      <button
        type="button"
        className={`dojo-icon-btn sm ${paused ? '' : 'active'}`}
        onClick={() => engine.togglePause()}
      >
        {paused ? <IconPlay size={13} /> : <IconPause size={13} />}
      </button>
    </RichTooltip>
  );
}

export function TimelineSpeed({ engine }: { engine: DojoEngine }) {
  const timeScale = usePlaybackValue(engine, (s) => s.timeScale) ?? 1;
  return (
    <PopoverMenu
      minWidth={96}
      sections={[
        {
          title: 'Speed',
          items: TIME_SCALES.map((s) => ({
            id: String(s),
            label: `${s}x`,
            active: Math.abs(timeScale - s) < 0.01,
            onSelect: () => engine.setTimeScale(s),
          })),
        },
      ]}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={`dojo-btn subtle compact dojo-mono ${open ? 'active' : ''}`}
          onClick={toggle}
        >
          <span>{timeScale}x</span>
          <IconChevronDown size={10} />
        </button>
      )}
    />
  );
}

export function TimelineTime({ engine, duration, sampleRate, totalFrames }: {
  engine: DojoEngine;
  duration: number;
  sampleRate: number;
  totalFrames: number;
}) {
  const time = usePlaybackValue(engine, (s) => s.currentTime) ?? 0;
  const frame = Math.min(totalFrames, Math.round(time * sampleRate));
  return (
    <span
      className="dojo-mono"
      style={{
        padding: '2px 7px',
        borderRadius: 3,
        background: 'var(--gray-sunken)',
        color: 'var(--text-secondary)',
        fontSize: 10.5,
      }}
    >
      {time.toFixed(3)}s / {duration.toFixed(3)}s · F{frame}/{totalFrames}
    </span>
  );
}

export function TimelinePlayhead({ engine, duration, onScrub }: {
  engine: DojoEngine;
  duration: number;
  onScrub: PointerEventHandler<HTMLDivElement>;
}) {
  const time = usePlaybackValue(engine, (s) => s.currentTime) ?? 0;
  const pct = Math.max(0, Math.min(100, (time / duration) * 100));
  return (
    <div className="dojo-tl-playhead" style={{ left: `${pct}%` }}>
      <div className="dojo-tl-playhead-head" title="Drag to scrub" onPointerDown={onScrub} />
      <div className="dojo-tl-playhead-hit" onPointerDown={onScrub} />
    </div>
  );
}

export function TimelineCurveValue({ engine, name }: { engine: DojoEngine; name: string }) {
  const value = usePlaybackValue(engine, (s) => (s.curveValues[name] ?? 0).toFixed(2)) ?? '0.00';
  return <span className="dojo-mono" style={{ fontSize: 10.5, color: 'var(--blue-400)' }}>{value}</span>;
}

export function TimelineNotifyState({ engine, notifyId, className = '', ...props }:
  HTMLAttributes<HTMLDivElement> & { engine: DojoEngine; notifyId: string },
) {
  const active = usePlaybackValue(engine, (s) => {
    const states = s.activeNotifyStates;
    if (states.length === 0) return false;
    let ids = activeIdsBySnapshot.get(states);
    if (!ids) {
      ids = new Set(states.map((state) => state.id));
      activeIdsBySnapshot.set(states, ids);
    }
    return ids.has(notifyId);
  });
  return <div {...props} className={`dojo-tl-state ${className}${active ? ' active' : ''}`} />;
}
