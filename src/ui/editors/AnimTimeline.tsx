import React, { useMemo, useRef, useState } from 'react';
import {
  DanimDocument,
  DanimFloatCurve,
  DanimNotify,
  DanimNotifyState,
  generateDanimId,
} from '../../engine/anim/DanimFormat';
import {
  IconChevronDown,
  IconLoop,
  IconMagnet,
  IconPause,
  IconPlay,
  IconPlus,
  IconStepBack,
  IconStepForward,
  IconTrash,
} from '../icons/DojoIcons';
import { SpinBox } from '../inspector';
import { useContextMenu } from '../primitives/ContextMenu';
import { PopoverMenu } from '../primitives/PopoverMenu';
import { RichTooltip } from '../primitives/RichTooltip';

export type TimelineSelection =
  | { kind: 'notify'; id: string }
  | { kind: 'notifyState'; id: string }
  | { kind: 'curveKey'; curveId: string; keyId: string }
  | { kind: 'syncMarker'; id: string }
  | { kind: 'section'; id: string }
  | null;

export interface AnimTimelineProps {
  doc: DanimDocument;
  currentTime: number;
  paused: boolean;
  timeScale: number;
  selection: TimelineSelection;
  activeNotifyStateIds: Set<string>;
  curveValues: Record<string, number>;
  onSelect: (sel: TimelineSelection) => void;
  onSeek: (time: number) => void;
  onTogglePause: () => void;
  onStepFrames: (delta: number) => void;
  onSetTimeScale: (scale: number) => void;
  onMutateDoc: (updater: (prev: DanimDocument) => DanimDocument) => void;
}

const TIME_SCALES = [0.1, 0.25, 0.5, 1.0];
const LABEL_COL_W = 168;
const CURVE_ROW_H = 54;

export function AnimTimeline({
  doc,
  currentTime,
  paused,
  timeScale,
  selection,
  activeNotifyStateIds,
  curveValues,
  onSelect,
  onSeek,
  onTogglePause,
  onStepFrames,
  onSetTimeScale,
  onMutateDoc,
}: AnimTimelineProps) {
  const [zoom, setZoom] = useState(1.0);
  const [snapToFrame, setSnapToFrame] = useState(true);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const laneRef = useRef<HTMLDivElement | null>(null);
  const { openContextMenu } = useContextMenu();

  const duration = Math.max(doc.duration, 1e-4);
  const sampleRate = Math.max(1, doc.sampleRate);
  const totalFrames = Math.max(1, doc.frameCount - 1);
  const currentFrame = Math.min(totalFrames, Math.round(currentTime * sampleRate));

  const clampAndSnap = (rawTime: number): number => {
    let t = Math.max(0, Math.min(duration, rawTime));
    if (snapToFrame) {
      const frame = Math.round(t * sampleRate);
      t = Math.max(0, Math.min(duration, frame / sampleRate));
    }
    return Number(t.toFixed(4));
  };

  const clientXToTime = (clientX: number, rect: DOMRect): number => {
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * duration;
  };

  const timeToPercent = (t: number): number =>
    Math.max(0, Math.min(100, (t / duration) * 100));

  // Ruler tick marks
  const rulerTicks = useMemo(() => {
    const stepCandidates = [0.02, 0.05, 0.1, 0.2, 0.5, 1.0];
    const targetMajorCount = Math.max(5, Math.round(8 * zoom));
    const idealStep = duration / targetMajorCount;
    const majorStep =
      stepCandidates.find((s) => s >= idealStep) ??
      stepCandidates[stepCandidates.length - 1];

    const ticks: Array<{ t: number; major: boolean; label: string }> = [];
    const minorStep = majorStep / 2;
    const count = Math.ceil(duration / minorStep) + 1;
    for (let i = 0; i <= count; i++) {
      const t = i * minorStep;
      if (t > duration + 1e-5) break;
      const major = i % 2 === 0;
      const frame = Math.round(t * sampleRate);
      ticks.push({
        t: Math.min(duration, t),
        major,
        label: `${t.toFixed(2)}s (F${frame})`,
      });
    }
    return ticks;
  }, [duration, sampleRate, zoom]);

  const sortedSections = useMemo(
    () => [...doc.sections].sort((a, b) => a.time - b.time),
    [doc.sections],
  );

  // Pointer scrubbing on ruler or playhead (always pauses playback immediately)
  const startScrub = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture is unavailable
    }
    const updateFromClientX = (cx: number) => {
      const targetEl = laneRef.current ?? el;
      const rect = targetEl.getBoundingClientRect();
      onSeek(clampAndSnap(clientXToTime(cx, rect)));
    };
    updateFromClientX(e.clientX);

    const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Drag horizontal item (Notify / SyncMarker / Section)
  const startDragTimePoint = (
    e: React.PointerEvent,
    onUpdateTime: (newTime: number) => void,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const laneEl = laneRef.current;
    if (!laneEl) return;
    const rect = laneEl.getBoundingClientRect();

    const onMove = (ev: PointerEvent) => {
      const t = clampAndSnap(clientXToTime(ev.clientX, rect));
      onUpdateTime(t);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Drag NotifyState body or left/right resize handles
  const startDragNotifyState = (
    e: React.PointerEvent,
    ns: DanimNotifyState,
    mode: 'move' | 'left' | 'right',
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    onSelect({ kind: 'notifyState', id: ns.id });
    const laneEl = laneRef.current;
    if (!laneEl) return;
    const rect = laneEl.getBoundingClientRect();
    const startMouseX = e.clientX;
    const origStart = ns.startTime;
    const origEnd = ns.startTime + ns.duration;
    const minDur = Math.max(0.02, 1 / sampleRate);

    const onMove = (ev: PointerEvent) => {
      const dxRatio = (ev.clientX - startMouseX) / Math.max(1, rect.width);
      const dt = dxRatio * duration;

      let nextStart = origStart;
      let nextDur = ns.duration;

      if (mode === 'move') {
        nextStart = clampAndSnap(origStart + dt);
        if (nextStart + ns.duration > duration) {
          nextStart = Math.max(0, Number((duration - ns.duration).toFixed(4)));
        }
      } else if (mode === 'left') {
        nextStart = clampAndSnap(Math.min(origEnd - minDur, origStart + dt));
        nextDur = Number(Math.max(minDur, origEnd - nextStart).toFixed(4));
      } else {
        const nextEnd = clampAndSnap(Math.max(origStart + minDur, origEnd + dt));
        nextDur = Number(Math.max(minDur, nextEnd - origStart).toFixed(4));
      }

      onMutateDoc((prev) => ({
        ...prev,
        notifyStates: prev.notifyStates.map((item) =>
          item.id === ns.id
            ? { ...item, startTime: nextStart, duration: nextDur }
            : item,
        ),
      }));
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Drag FloatCurve keyframe (2D: time + value [0..1])
  const startDragCurveKey = (
    e: React.PointerEvent,
    curve: DanimFloatCurve,
    keyId: string,
    svgEl: SVGSVGElement,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    onSelect({ kind: 'curveKey', curveId: curve.id, keyId });

    const onMove = (ev: PointerEvent) => {
      const rect = svgEl.getBoundingClientRect();
      const nextTime = clampAndSnap(clientXToTime(ev.clientX, rect));
      const yRatio = Math.max(
        0,
        Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height)),
      );
      const nextVal = Number((1 - yRatio).toFixed(3));

      onMutateDoc((prev) => ({
        ...prev,
        curves: prev.curves.map((c) => {
          if (c.id !== curve.id) return c;
          const updated = c.keys
            .map((k) =>
              k.id === keyId ? { ...k, time: nextTime, value: nextVal } : k,
            )
            .sort((a, b) => a.time - b.time);
          return { ...c, keys: updated };
        }),
      }));
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Creation & edit helpers
  const addNotifyAtTime = (
    rawTime: number,
    trackId?: string,
    preset: 'PlaySound' | 'vfx_spawn' = 'PlaySound',
  ) => {
    const targetTrack =
      trackId ??
      doc.editor.tracks.find((t) => t.kind === 'notify')?.id ??
      doc.editor.tracks[0]?.id ??
      'trk_vfx';
    const id = generateDanimId('ntf');
    const item: DanimNotify =
      preset === 'vfx_spawn'
        ? {
            id,
            trackId: targetTrack,
            time: clampAndSnap(rawTime),
            type: 'vfx_spawn',
            label: 'VFX Spawn',
            triggerMode: 'queued',
            minWeight: 0.1,
            payload: {
              vfxPath: 'vfx/VFX_FireSlash.dvfx.json',
              boneOrSocket: 'hand_r',
              offset: [0, 0, 0],
              scale: 1.0,
              attach: false,
            },
          }
        : {
            id,
            trackId: targetTrack,
            time: clampAndSnap(rawTime),
            type: 'PlaySound',
            label: 'NewNotify',
            triggerMode: 'queued',
            minWeight: 0.1,
            payload: { sound: 'sfx_event' },
          };
    onMutateDoc((prev) => ({ ...prev, notifies: [...prev.notifies, item] }));
    onSelect({ kind: 'notify', id });
  };

  const addNotifyAtCurrentTime = (trackId?: string) => {
    addNotifyAtTime(currentTime, trackId);
  };

  const addNotifyStateAtTime = (
    rawTime: number,
    trackId?: string,
    preset: 'HitboxWindow' | 'vfx_state' = 'HitboxWindow',
  ) => {
    const targetTrack =
      trackId ??
      doc.editor.tracks.find((t) => t.kind === 'notifyState')?.id ??
      doc.editor.tracks[0]?.id ??
      'trk_combat';
    const id = generateDanimId('ns');
    const startTime = clampAndSnap(rawTime);
    const dur = Number(
      Math.min(
        Math.max(0.12, duration * 0.2),
        Math.max(0.04, duration - startTime),
      ).toFixed(4),
    );
    const item: DanimNotifyState =
      preset === 'vfx_state'
        ? {
            id,
            trackId: targetTrack,
            startTime,
            duration: dur,
            type: 'vfx_state',
            label: 'VFX Trail',
            minWeight: 0.1,
            payload: {
              vfxPath: 'vfx/VFX_SwordTrail.dvfx.json',
              boneOrSocket: 'hand_r',
              secondaryBoneOrSocket: '',
              offset: [0, 0, 0],
              scale: 1.0,
            },
          }
        : {
            id,
            trackId: targetTrack,
            startTime,
            duration: dur,
            type: 'HitboxWindow',
            label: 'Hitbox',
            minWeight: 0.1,
            payload: { socket: 'weapon_r', radius: 0.24 },
          };
    onMutateDoc((prev) => ({
      ...prev,
      notifyStates: [...prev.notifyStates, item],
    }));
    onSelect({ kind: 'notifyState', id });
  };

  const addNotifyStateAtCurrentTime = (trackId?: string) => {
    addNotifyStateAtTime(currentTime, trackId);
  };

  const duplicateNotify = (source: DanimNotify) => {
    const id = generateDanimId('ntf');
    const nextTime = clampAndSnap(
      Math.min(duration, source.time + Math.max(0.05, 2 / sampleRate)),
    );
    const copy: DanimNotify = {
      ...source,
      id,
      time: nextTime,
      payload: { ...source.payload },
    };
    onMutateDoc((prev) => ({ ...prev, notifies: [...prev.notifies, copy] }));
    onSelect({ kind: 'notify', id });
  };

  const deleteNotify = (id: string) => {
    onMutateDoc((prev) => ({
      ...prev,
      notifies: prev.notifies.filter((n) => n.id !== id),
    }));
    if (selection?.kind === 'notify' && selection.id === id) onSelect(null);
  };

  const duplicateNotifyState = (source: DanimNotifyState) => {
    const id = generateDanimId('ns');
    const nextStart = clampAndSnap(
      Math.min(
        Math.max(0, duration - source.duration),
        source.startTime + Math.max(0.05, 2 / sampleRate),
      ),
    );
    const copy: DanimNotifyState = {
      ...source,
      id,
      startTime: nextStart,
      payload: { ...source.payload },
    };
    onMutateDoc((prev) => ({
      ...prev,
      notifyStates: [...prev.notifyStates, copy],
    }));
    onSelect({ kind: 'notifyState', id });
  };

  const deleteNotifyState = (id: string) => {
    onMutateDoc((prev) => ({
      ...prev,
      notifyStates: prev.notifyStates.filter((ns) => ns.id !== id),
    }));
    if (selection?.kind === 'notifyState' && selection.id === id) {
      onSelect(null);
    }
  };

  const addFloatCurve = () => {
    const name = window.prompt('输入新 Float Curve 名称 (如 FootIK_R / TurnRate):', `Curve_${doc.curves.length + 1}`);
    if (!name || !name.trim()) return;
    const palette = ['#22c55e', '#4da3ff', '#ff7a1a', '#eab308', '#c084fc'];
    const id = generateDanimId('crv');
    const k0 = generateDanimId('k');
    const k1 = generateDanimId('k');
    const newCurve: DanimFloatCurve = {
      id,
      name: name.trim(),
      color: palette[doc.curves.length % palette.length],
      keys: [
        { id: k0, time: 0, value: 0, interp: 'linear' },
        { id: k1, time: Number(duration.toFixed(4)), value: 1, interp: 'linear' },
      ],
    };
    onMutateDoc((prev) => ({ ...prev, curves: [...prev.curves, newCurve] }));
    onSelect({ kind: 'curveKey', curveId: id, keyId: k0 });
  };

  const addSyncMarkerAtTime = (rawTime: number) => {
    const id = generateDanimId('sm');
    onMutateDoc((prev) => ({
      ...prev,
      syncMarkers: [
        ...prev.syncMarkers,
        {
          id,
          name: prev.syncMarkers.length % 2 === 0 ? 'FootPlant_L' : 'FootPlant_R',
          time: clampAndSnap(rawTime),
        },
      ],
    }));
    onSelect({ kind: 'syncMarker', id });
  };

  const addSyncMarker = () => addSyncMarkerAtTime(currentTime);

  const deleteSyncMarker = (id: string) => {
    onMutateDoc((prev) => ({
      ...prev,
      syncMarkers: prev.syncMarkers.filter((m) => m.id !== id),
    }));
    if (selection?.kind === 'syncMarker' && selection.id === id) {
      onSelect(null);
    }
  };

  const addSectionAtTime = (rawTime: number) => {
    const id = generateDanimId('sec');
    const colors = ['#2f81f7', '#ff7a1a', '#22c55e', '#a855f7'];
    onMutateDoc((prev) => ({
      ...prev,
      sections: [
        ...prev.sections,
        {
          id,
          name: `Section_${prev.sections.length + 1}`,
          time: clampAndSnap(rawTime),
          color: colors[prev.sections.length % colors.length],
        },
      ],
    }));
    onSelect({ kind: 'section', id });
  };

  const addSection = () => addSectionAtTime(currentTime);

  const deleteSection = (id: string) => {
    onMutateDoc((prev) => ({
      ...prev,
      sections: prev.sections.filter((s) => s.id !== id),
    }));
    if (selection?.kind === 'section' && selection.id === id) onSelect(null);
  };

  const addCurveKeyAt = (curveId: string, time: number, value: number) => {
    const newKeyId = generateDanimId('k');
    onMutateDoc((prev) => ({
      ...prev,
      curves: prev.curves.map((c) => {
        if (c.id !== curveId) return c;
        return {
          ...c,
          keys: [
            ...c.keys,
            { id: newKeyId, time, value, interp: 'linear' as const },
          ].sort((a, b) => a.time - b.time),
        };
      }),
    }));
    onSelect({ kind: 'curveKey', curveId, keyId: newKeyId });
  };

  const deleteCurveKey = (curveId: string, keyId: string) => {
    onMutateDoc((prev) => ({
      ...prev,
      curves: prev.curves.map((c) => {
        if (c.id !== curveId || c.keys.length <= 1) return c;
        return { ...c, keys: c.keys.filter((k) => k.id !== keyId) };
      }),
    }));
    if (
      selection?.kind === 'curveKey' &&
      selection.curveId === curveId &&
      selection.keyId === keyId
    ) {
      onSelect(null);
    }
  };

  const setCurveKeyInterp = (
    curveId: string,
    keyId: string,
    interp: 'linear' | 'step',
  ) => {
    onMutateDoc((prev) => ({
      ...prev,
      curves: prev.curves.map((c) => {
        if (c.id !== curveId) return c;
        return {
          ...c,
          keys: c.keys.map((k) => (k.id === keyId ? { ...k, interp } : k)),
        };
      }),
    }));
  };

  const addEditorTrack = (kind: 'notify' | 'notifyState') => {
    const label = window.prompt(
      `输入新 ${kind === 'notify' ? 'Notify' : 'NotifyState'} 轨道名称:`,
      kind === 'notify' ? 'SFX Track' : 'State Track',
    );
    if (!label || !label.trim()) return;
    const id = generateDanimId('trk');
    onMutateDoc((prev) => ({
      ...prev,
      editor: {
        tracks: [
          ...prev.editor.tracks,
          {
            id,
            label: label.trim(),
            kind,
            color: kind === 'notifyState' ? '#ff7a1a' : '#4da3ff',
          },
        ],
      },
    }));
  };

  const deleteEditorTrack = (trackId: string) => {
    if (doc.editor.tracks.length <= 1) return;
    onMutateDoc((prev) => ({
      ...prev,
      editor: { ...prev.editor, tracks: prev.editor.tracks.filter((t) => t.id !== trackId) },
      notifies: prev.notifies.filter((n) => n.trackId !== trackId),
      notifyStates: prev.notifyStates.filter((ns) => ns.trackId !== trackId),
    }));
    onSelect(null);
  };

  const deleteCurve = (curveId: string) => {
    onMutateDoc((prev) => ({
      ...prev,
      curves: prev.curves.filter((c) => c.id !== curveId),
    }));
    if (selection?.kind === 'curveKey' && selection.curveId === curveId) {
      onSelect(null);
    }
  };

  const playheadPct = timeToPercent(currentTime);
  const laneWidthPercent = `${Math.round(zoom * 100)}%`;

  return (
    <div className="dojo-timeline">
      {/* Transport & Creation Toolbar */}
      <div className="dojo-tl-toolbar">
        <div className="dojo-tl-group">
          <RichTooltip simpleText="Start (0.0s)">
            <button
              type="button"
              className="dojo-icon-btn sm"
              onClick={() => onSeek(0)}
            >
              <IconStepBack size={12} />
            </button>
          </RichTooltip>

          <RichTooltip simpleText="Previous Frame (Left)">
            <button
              type="button"
              className="dojo-icon-btn sm"
              onClick={() => onStepFrames(-1)}
            >
              <IconStepBack size={11} />
            </button>
          </RichTooltip>

          <RichTooltip simpleText="Play / Pause (Space)">
            <button
              type="button"
              className={`dojo-icon-btn sm ${paused ? '' : 'active'}`}
              onClick={onTogglePause}
            >
              {paused ? <IconPlay size={13} /> : <IconPause size={13} />}
            </button>
          </RichTooltip>

          <RichTooltip simpleText="Next Frame (Right)">
            <button
              type="button"
              className="dojo-icon-btn sm"
              onClick={() => onStepFrames(1)}
            >
              <IconStepForward size={11} />
            </button>
          </RichTooltip>

          <PopoverMenu
            minWidth={96}
            sections={[
              {
                title: 'Speed',
                items: TIME_SCALES.map((s) => ({
                  id: String(s),
                  label: `${s}x`,
                  active: Math.abs(timeScale - s) < 0.01,
                  onSelect: () => onSetTimeScale(s),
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

          <RichTooltip simpleText="Loop">
            <button
              type="button"
              className={`dojo-icon-btn sm ${doc.loop ? 'active' : ''}`}
              onClick={() =>
                onMutateDoc((prev) => ({ ...prev, loop: !prev.loop }))
              }
            >
              <IconLoop size={12} />
            </button>
          </RichTooltip>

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
            {currentTime.toFixed(3)}s / {duration.toFixed(3)}s · F{currentFrame}/
            {totalFrames}
          </span>
        </div>

        <div className="dojo-tl-group">
          <PopoverMenu
            align="right"
            minWidth={144}
            sections={[
              {
                title: 'Add at Playhead',
                items: [
                  {
                    id: 'notify',
                    label: 'Notify',
                    onSelect: () => addNotifyAtCurrentTime(),
                  },
                  {
                    id: 'notifyState',
                    label: 'Notify State',
                    onSelect: () => addNotifyStateAtCurrentTime(),
                  },
                  {
                    id: 'curve',
                    label: 'Float Curve',
                    onSelect: addFloatCurve,
                  },
                  {
                    id: 'sync',
                    label: 'Sync Marker',
                    onSelect: addSyncMarker,
                  },
                  {
                    id: 'section',
                    label: 'Section',
                    onSelect: addSection,
                  },
                ],
              },
            ]}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className={`dojo-btn compact ${open ? 'active' : ''}`}
                onClick={toggle}
              >
                <IconPlus size={11} />
                <span>Add</span>
                <IconChevronDown size={10} />
              </button>
            )}
          />

          <RichTooltip simpleText="Snap to Frame">
            <button
              type="button"
              className={`dojo-icon-btn sm ${snapToFrame ? 'active' : ''}`}
              onClick={() => setSnapToFrame((v) => !v)}
            >
              <IconMagnet size={12} />
            </button>
          </RichTooltip>

          <div style={{ width: 64 }}>
            <SpinBox
              value={zoom}
              min={1}
              max={4}
              step={0.25}
              precision={2}
              unit="x"
              onChange={setZoom}
            />
          </div>
        </div>
      </div>

      {/* Scrollable Tracks Area */}
      <div className="dojo-tl-body" ref={scrollAreaRef}>
        <div
          className="dojo-tl-grid"
          style={{
            gridTemplateColumns: `${LABEL_COL_W}px minmax(0, 1fr)`,
          }}
        >
          {/* Left Sticky Header Column */}
          <div className="dojo-tl-labels">
            <div className="dojo-tl-label-cell ruler">
              <span>Timeline</span>
              <span className="dojo-mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                {sampleRate}fps
              </span>
            </div>
            <div className="dojo-tl-label-cell meta-row">
              <span>Sections / Sync</span>
            </div>

            {doc.editor.tracks.map((trk) => (
              <div
                key={trk.id}
                className="dojo-tl-label-cell track-row"
                onContextMenu={(e) => {
                  openContextMenu(e, {
                    sections: [
                      {
                        title: trk.label,
                        items: [
                          {
                            id: 'add_at_playhead',
                            label:
                              trk.kind === 'notifyState'
                                ? 'Add Notify State at Playhead'
                                : 'Add Notify at Playhead',
                            icon: <IconPlus size={11} />,
                            onSelect: () =>
                              trk.kind === 'notifyState'
                                ? addNotifyStateAtCurrentTime(trk.id)
                                : addNotifyAtCurrentTime(trk.id),
                          },
                          {
                            id: 'remove_track',
                            label: 'Remove Track',
                            icon: <IconTrash size={11} />,
                            danger: true,
                            disabled: doc.editor.tracks.length <= 1,
                            onSelect: () => deleteEditorTrack(trk.id),
                          },
                        ],
                      },
                    ],
                  });
                }}
              >
                <div className="dojo-tl-track-title">
                  <span
                    className="dojo-tl-dot"
                    style={{ background: trk.color }}
                  />
                  <span title={trk.label}>{trk.label}</span>
                </div>
                <div className="dojo-tl-track-ops">
                  <RichTooltip
                    simpleText={
                      trk.kind === 'notifyState'
                        ? 'Add Notify State'
                        : 'Add Notify'
                    }
                  >
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      onClick={() =>
                        trk.kind === 'notifyState'
                          ? addNotifyStateAtCurrentTime(trk.id)
                          : addNotifyAtCurrentTime(trk.id)
                      }
                    >
                      <IconPlus size={11} />
                    </button>
                  </RichTooltip>
                  {doc.editor.tracks.length > 1 && (
                    <RichTooltip simpleText="Remove Track">
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        onClick={() => deleteEditorTrack(trk.id)}
                      >
                        <IconTrash size={10} />
                      </button>
                    </RichTooltip>
                  )}
                </div>
              </div>
            ))}

            {doc.curves.map((crv) => (
              <div
                key={crv.id}
                className="dojo-tl-label-cell curve-row"
                style={{ height: CURVE_ROW_H }}
                onContextMenu={(e) => {
                  openContextMenu(e, {
                    sections: [
                      {
                        title: crv.name,
                        items: [
                          {
                            id: 'add_key_playhead',
                            label: 'Add Keyframe at Playhead',
                            icon: <IconPlus size={11} />,
                            onSelect: () =>
                              addCurveKeyAt(
                                crv.id,
                                clampAndSnap(currentTime),
                                Number((curveValues[crv.name] ?? 0.5).toFixed(3)),
                              ),
                          },
                          {
                            id: 'remove_curve',
                            label: 'Remove Curve',
                            icon: <IconTrash size={11} />,
                            danger: true,
                            onSelect: () => deleteCurve(crv.id),
                          },
                        ],
                      },
                    ],
                  });
                }}
              >
                <div className="dojo-tl-track-title">
                  <span
                    className="dojo-tl-dot"
                    style={{ background: crv.color }}
                  />
                  <span title={crv.name}>{crv.name}</span>
                </div>
                <div className="dojo-tl-track-ops">
                  <span className="dojo-mono" style={{ fontSize: 10.5, color: 'var(--blue-400)' }}>
                    {(curveValues[crv.name] ?? 0).toFixed(2)}
                  </span>
                  <RichTooltip simpleText="Remove Curve">
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      onClick={() => deleteCurve(crv.id)}
                    >
                      <IconTrash size={10} />
                    </button>
                  </RichTooltip>
                </div>
              </div>
            ))}

            <div className="dojo-tl-label-cell add-track-row">
              <button
                type="button"
                className="dojo-btn subtle compact"
                onClick={() => addEditorTrack('notify')}
              >
                <IconPlus size={10} />
                <span>Notify</span>
              </button>
              <button
                type="button"
                className="dojo-btn subtle compact"
                onClick={() => addEditorTrack('notifyState')}
              >
                <IconPlus size={10} />
                <span>State</span>
              </button>
            </div>
          </div>

          {/* Right Scrollable Lanes */}
          <div className="dojo-tl-lanes-scroll">
            <div
              className="dojo-tl-lanes"
              ref={laneRef}
              style={{ width: laneWidthPercent }}
              onClick={() => onSelect(null)}
            >
              {/* Ruler */}
              <div className="dojo-tl-ruler" onPointerDown={startScrub}>
                {rulerTicks.map((tick, idx) => (
                  <div
                    key={idx}
                    className={`dojo-tl-tick ${tick.major ? 'major' : ''}`}
                    style={{ left: `${timeToPercent(tick.t)}%` }}
                  >
                    {tick.major && <span>{tick.label}</span>}
                  </div>
                ))}
              </div>

              {/* Sections & SyncMarkers Row */}
              <div
                className="dojo-tl-lane meta-row"
                onContextMenu={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const clickedTime = clampAndSnap(
                    clientXToTime(e.clientX, rect),
                  );
                  openContextMenu(e, {
                    sections: [
                      {
                        title: `Sections / Sync @ ${clickedTime.toFixed(2)}s`,
                        items: [
                          {
                            id: 'add_section_here',
                            label: 'Add Section Here',
                            icon: <IconPlus size={11} />,
                            onSelect: () => addSectionAtTime(clickedTime),
                          },
                          {
                            id: 'add_sync_here',
                            label: 'Add Sync Marker Here',
                            icon: <IconPlus size={11} />,
                            onSelect: () => addSyncMarkerAtTime(clickedTime),
                          },
                          {
                            id: 'seek_here',
                            label: 'Seek Playhead Here',
                            onSelect: () => onSeek(clickedTime),
                          },
                        ],
                      },
                    ],
                  });
                }}
              >
                {sortedSections.map((sec, idx) => {
                  const nextT = sortedSections[idx + 1]?.time ?? duration;
                  const leftPct = timeToPercent(sec.time);
                  const widthPct = Math.max(
                    1.5,
                    timeToPercent(nextT) - leftPct,
                  );
                  const selected =
                    selection?.kind === 'section' && selection.id === sec.id;
                  return (
                    <div
                      key={sec.id}
                      className={`dojo-tl-section ${selected ? 'selected' : ''}`}
                      style={{
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                        borderLeftColor: sec.color || '#2f81f7',
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect({ kind: 'section', id: sec.id });
                      }}
                      onContextMenu={(e) => {
                        onSelect({ kind: 'section', id: sec.id });
                        openContextMenu(e, {
                          sections: [
                            {
                              title: `Section: ${sec.name}`,
                              items: [
                                {
                                  id: 'seek_sec',
                                  label: `Seek to ${sec.time.toFixed(2)}s`,
                                  onSelect: () => onSeek(sec.time),
                                },
                                {
                                  id: 'delete_sec',
                                  label: 'Delete Section',
                                  icon: <IconTrash size={11} />,
                                  danger: true,
                                  onSelect: () => deleteSection(sec.id),
                                },
                              ],
                            },
                          ],
                        });
                      }}
                      onPointerDown={(e) => {
                        onSelect({ kind: 'section', id: sec.id });
                        startDragTimePoint(e, (t) =>
                          onMutateDoc((prev) => ({
                            ...prev,
                            sections: prev.sections.map((s) =>
                              s.id === sec.id ? { ...s, time: t } : s,
                            ),
                          })),
                        );
                      }}
                    >
                      <span>{sec.name}</span>
                    </div>
                  );
                })}

                {doc.syncMarkers.map((sm) => {
                  const selected =
                    selection?.kind === 'syncMarker' && selection.id === sm.id;
                  return (
                    <div
                      key={sm.id}
                      className={`dojo-tl-sync ${selected ? 'selected' : ''}`}
                      style={{ left: `${timeToPercent(sm.time)}%` }}
                      title={`SyncMarker: ${sm.name} @ ${sm.time.toFixed(3)}s`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect({ kind: 'syncMarker', id: sm.id });
                      }}
                      onContextMenu={(e) => {
                        onSelect({ kind: 'syncMarker', id: sm.id });
                        openContextMenu(e, {
                          sections: [
                            {
                              title: `SyncMarker: ${sm.name}`,
                              items: [
                                {
                                  id: 'seek_sm',
                                  label: `Seek to ${sm.time.toFixed(2)}s`,
                                  onSelect: () => onSeek(sm.time),
                                },
                                {
                                  id: 'delete_sm',
                                  label: 'Delete Sync Marker',
                                  icon: <IconTrash size={11} />,
                                  danger: true,
                                  onSelect: () => deleteSyncMarker(sm.id),
                                },
                              ],
                            },
                          ],
                        });
                      }}
                      onPointerDown={(e) => {
                        onSelect({ kind: 'syncMarker', id: sm.id });
                        startDragTimePoint(e, (t) =>
                          onMutateDoc((prev) => ({
                            ...prev,
                            syncMarkers: prev.syncMarkers.map((m) =>
                              m.id === sm.id ? { ...m, time: t } : m,
                            ),
                          })),
                        );
                      }}
                    >
                      <span className="dojo-tl-diamond" />
                      <span className="dojo-tl-sync-label">{sm.name}</span>
                    </div>
                  );
                })}
              </div>

              {/* Notify & NotifyState Lanes */}
              {doc.editor.tracks.map((trk) => {
                const trackNotifies = doc.notifies.filter(
                  (n) => n.trackId === trk.id,
                );
                const trackStates = doc.notifyStates.filter(
                  (ns) => ns.trackId === trk.id,
                );
                return (
                  <div
                    key={trk.id}
                    className="dojo-tl-lane track-row"
                    onContextMenu={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const clickedTime = clampAndSnap(
                        clientXToTime(e.clientX, rect),
                      );
                      openContextMenu(e, {
                        sections: [
                          {
                            title: `${trk.label} @ ${clickedTime.toFixed(2)}s`,
                            items: [
                              {
                                id: 'add_notify_here',
                                label: 'Add Notify Here',
                                icon: <IconPlus size={11} />,
                                onSelect: () =>
                                  addNotifyAtTime(clickedTime, trk.id),
                              },
                              {
                                id: 'add_vfx_spawn_here',
                                label: 'Add VFX Spawn (vfx_spawn)',
                                icon: <IconPlus size={11} />,
                                onSelect: () =>
                                  addNotifyAtTime(
                                    clickedTime,
                                    trk.id,
                                    'vfx_spawn',
                                  ),
                              },
                              {
                                id: 'add_state_here',
                                label: 'Add Notify State Here',
                                icon: <IconPlus size={11} />,
                                onSelect: () =>
                                  addNotifyStateAtTime(clickedTime, trk.id),
                              },
                              {
                                id: 'add_vfx_state_here',
                                label: 'Add VFX State Trail (vfx_state)',
                                icon: <IconPlus size={11} />,
                                onSelect: () =>
                                  addNotifyStateAtTime(
                                    clickedTime,
                                    trk.id,
                                    'vfx_state',
                                  ),
                              },
                              {
                                id: 'seek_track_here',
                                label: 'Seek Playhead Here',
                                onSelect: () => onSeek(clickedTime),
                              },
                            ],
                          },
                          {
                            title: 'Tracks',
                            items: [
                              {
                                id: 'new_notify_track',
                                label: 'New Notify Track...',
                                onSelect: () => addEditorTrack('notify'),
                              },
                              {
                                id: 'new_state_track',
                                label: 'New State Track...',
                                onSelect: () => addEditorTrack('notifyState'),
                              },
                              {
                                id: 'new_curve',
                                label: 'New Float Curve...',
                                onSelect: addFloatCurve,
                              },
                            ],
                          },
                        ],
                      });
                    }}
                  >
                    {trackStates.map((ns) => {
                      const leftPct = timeToPercent(ns.startTime);
                      const widthPct = Math.max(
                        1.2,
                        (ns.duration / duration) * 100,
                      );
                      const selected =
                        selection?.kind === 'notifyState' &&
                        selection.id === ns.id;
                      const active = activeNotifyStateIds.has(ns.id);
                      return (
                        <div
                          key={ns.id}
                          className={`dojo-tl-state ${selected ? 'selected' : ''} ${active ? 'active' : ''}`}
                          style={{
                            left: `${leftPct}%`,
                            width: `${widthPct}%`,
                          }}
                          title={`${ns.label || ns.type} [${ns.startTime.toFixed(2)}s - ${(ns.startTime + ns.duration).toFixed(2)}s]`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect({ kind: 'notifyState', id: ns.id });
                          }}
                          onContextMenu={(e) => {
                            onSelect({ kind: 'notifyState', id: ns.id });
                            openContextMenu(e, {
                              sections: [
                                {
                                  title: ns.label || ns.type,
                                  items: [
                                    {
                                      id: 'seek_ns',
                                      label: `Seek to Start (${ns.startTime.toFixed(2)}s)`,
                                      onSelect: () => onSeek(ns.startTime),
                                    },
                                    {
                                      id: 'dup_ns',
                                      label: 'Duplicate',
                                      onSelect: () => duplicateNotifyState(ns),
                                    },
                                  ],
                                },
                                {
                                  items: [
                                    {
                                      id: 'del_ns',
                                      label: 'Delete Notify State',
                                      icon: <IconTrash size={11} />,
                                      danger: true,
                                      onSelect: () => deleteNotifyState(ns.id),
                                    },
                                  ],
                                },
                              ],
                            });
                          }}
                          onPointerDown={(e) =>
                            startDragNotifyState(e, ns, 'move')
                          }
                        >
                          <div
                            className="dojo-tl-state-handle left"
                            onPointerDown={(e) =>
                              startDragNotifyState(e, ns, 'left')
                            }
                          />
                          <span className="dojo-tl-state-label">
                            {ns.label || ns.type}
                          </span>
                          <div
                            className="dojo-tl-state-handle right"
                            onPointerDown={(e) =>
                              startDragNotifyState(e, ns, 'right')
                            }
                          />
                        </div>
                      );
                    })}

                    {trackNotifies.map((n) => {
                      const selected =
                        selection?.kind === 'notify' && selection.id === n.id;
                      return (
                        <div
                          key={n.id}
                          className={`dojo-tl-notify ${selected ? 'selected' : ''}`}
                          style={{ left: `${timeToPercent(n.time)}%` }}
                          title={`${n.label || n.type} @ ${n.time.toFixed(3)}s`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect({ kind: 'notify', id: n.id });
                          }}
                          onContextMenu={(e) => {
                            onSelect({ kind: 'notify', id: n.id });
                            openContextMenu(e, {
                              sections: [
                                {
                                  title: n.label || n.type,
                                  items: [
                                    {
                                      id: 'seek_n',
                                      label: `Seek to ${n.time.toFixed(2)}s`,
                                      onSelect: () => onSeek(n.time),
                                    },
                                    {
                                      id: 'dup_n',
                                      label: 'Duplicate',
                                      onSelect: () => duplicateNotify(n),
                                    },
                                  ],
                                },
                                {
                                  items: [
                                    {
                                      id: 'del_n',
                                      label: 'Delete Notify',
                                      icon: <IconTrash size={11} />,
                                      danger: true,
                                      onSelect: () => deleteNotify(n.id),
                                    },
                                  ],
                                },
                              ],
                            });
                          }}
                          onPointerDown={(e) => {
                            onSelect({ kind: 'notify', id: n.id });
                            startDragTimePoint(e, (t) =>
                              onMutateDoc((prev) => ({
                                ...prev,
                                notifies: prev.notifies.map((item) =>
                                  item.id === n.id ? { ...item, time: t } : item,
                                ),
                              })),
                            );
                          }}
                        >
                          <span className="dojo-tl-notify-pin" />
                          <span className="dojo-tl-notify-label">
                            {n.label || n.type}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {/* Float Curve Lanes */}
              {doc.curves.map((crv) => {
                const sortedKeys = [...crv.keys].sort((a, b) => a.time - b.time);
                const pointsPath = (() => {
                  if (sortedKeys.length === 0) return '';
                  const segs: string[] = [];
                  for (let i = 0; i < sortedKeys.length; i++) {
                    const k = sortedKeys[i];
                    const x = (k.time / duration) * 1000;
                    const y = (1 - Math.max(0, Math.min(1, k.value))) * 100;
                    if (i === 0) {
                      segs.push(`M ${x} ${y}`);
                    } else {
                      const prev = sortedKeys[i - 1];
                      if (prev.interp === 'step') {
                        const prevY =
                          (1 - Math.max(0, Math.min(1, prev.value))) * 100;
                        segs.push(`L ${x} ${prevY} L ${x} ${y}`);
                      } else {
                        segs.push(`L ${x} ${y}`);
                      }
                    }
                  }
                  return segs.join(' ');
                })();

                return (
                  <div
                    key={crv.id}
                    className="dojo-tl-lane curve-row"
                    style={{ height: CURVE_ROW_H }}
                    title="双击或右键曲线新增关键帧；拖拽圆点调整 (time, value)"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      const t = clampAndSnap(clientXToTime(e.clientX, rect));
                      const val = Number(
                        (
                          1 -
                          Math.max(
                            0,
                            Math.min(1, (e.clientY - rect.top) / rect.height),
                          )
                        ).toFixed(3),
                      );
                      addCurveKeyAt(crv.id, t, val);
                    }}
                    onContextMenu={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const t = clampAndSnap(clientXToTime(e.clientX, rect));
                      const val = Number(
                        (
                          1 -
                          Math.max(
                            0,
                            Math.min(1, (e.clientY - rect.top) / rect.height),
                          )
                        ).toFixed(3),
                      );
                      openContextMenu(e, {
                        sections: [
                          {
                            title: `${crv.name} @ ${t.toFixed(2)}s`,
                            items: [
                              {
                                id: 'add_key_here',
                                label: `Add Keyframe (v=${val.toFixed(2)})`,
                                icon: <IconPlus size={11} />,
                                onSelect: () => addCurveKeyAt(crv.id, t, val),
                              },
                              {
                                id: 'seek_curve_here',
                                label: 'Seek Playhead Here',
                                onSelect: () => onSeek(t),
                              },
                            ],
                          },
                          {
                            items: [
                              {
                                id: 'del_curve',
                                label: 'Remove Curve',
                                icon: <IconTrash size={11} />,
                                danger: true,
                                onSelect: () => deleteCurve(crv.id),
                              },
                            ],
                          },
                        ],
                      });
                    }}
                  >
                    <svg
                      className="dojo-tl-curve-svg"
                      viewBox="0 0 1000 100"
                      preserveAspectRatio="none"
                    >
                      <line
                        x1="0"
                        y1="50"
                        x2="1000"
                        y2="50"
                        stroke="rgba(255,255,255,0.08)"
                        strokeDasharray="4 4"
                      />
                      {pointsPath && (
                        <path
                          d={pointsPath}
                          fill="none"
                          stroke={crv.color}
                          strokeWidth="2"
                          vectorEffect="non-scaling-stroke"
                        />
                      )}
                    </svg>

                    {sortedKeys.map((k) => {
                      const selected =
                        selection?.kind === 'curveKey' &&
                        selection.curveId === crv.id &&
                        selection.keyId === k.id;
                      const topPct =
                        (1 - Math.max(0, Math.min(1, k.value))) * 100;
                      return (
                        <div
                          key={k.id}
                          className={`dojo-tl-curve-key ${selected ? 'selected' : ''}`}
                          style={{
                            left: `${timeToPercent(k.time)}%`,
                            top: `${topPct}%`,
                            borderColor: crv.color,
                          }}
                          title={`${crv.name}: t=${k.time.toFixed(3)}s, v=${k.value.toFixed(2)}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect({
                              kind: 'curveKey',
                              curveId: crv.id,
                              keyId: k.id,
                            });
                          }}
                          onContextMenu={(e) => {
                            onSelect({
                              kind: 'curveKey',
                              curveId: crv.id,
                              keyId: k.id,
                            });
                            openContextMenu(e, {
                              sections: [
                                {
                                  title: `Key @ ${k.time.toFixed(2)}s (v=${k.value.toFixed(2)})`,
                                  items: [
                                    {
                                      id: 'interp_linear',
                                      label: 'Interpolation: Linear',
                                      active: k.interp !== 'step',
                                      onSelect: () =>
                                        setCurveKeyInterp(crv.id, k.id, 'linear'),
                                    },
                                    {
                                      id: 'interp_step',
                                      label: 'Interpolation: Step',
                                      active: k.interp === 'step',
                                      onSelect: () =>
                                        setCurveKeyInterp(crv.id, k.id, 'step'),
                                    },
                                    {
                                      id: 'seek_key',
                                      label: 'Seek to Keyframe',
                                      onSelect: () => onSeek(k.time),
                                    },
                                  ],
                                },
                                {
                                  items: [
                                    {
                                      id: 'del_key',
                                      label: 'Delete Keyframe',
                                      icon: <IconTrash size={11} />,
                                      danger: true,
                                      disabled: crv.keys.length <= 1,
                                      onSelect: () => deleteCurveKey(crv.id, k.id),
                                    },
                                  ],
                                },
                              ],
                            });
                          }}
                          onPointerDown={(e) => {
                            const svg = e.currentTarget.parentElement?.querySelector(
                              'svg',
                            ) as SVGSVGElement | null;
                            if (svg) startDragCurveKey(e, crv, k.id, svg);
                          }}
                        />
                      );
                    })}
                  </div>
                );
              })}

              <div className="dojo-tl-lane add-track-row" />

              {/* Playhead Cursor Line */}
              <div
                className="dojo-tl-playhead"
                style={{ left: `${playheadPct}%` }}
              >
                <div
                  className="dojo-tl-playhead-head"
                  title="Drag to scrub"
                  onPointerDown={startScrub}
                />
                <div
                  className="dojo-tl-playhead-hit"
                  onPointerDown={startScrub}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
