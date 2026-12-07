import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DockviewApi } from 'dockview-react';
import { AssetEditorProps } from './types';
import {
  LifecycleSignal,
  useAssetEditorLifecycle,
  useTabActivity,
} from './useAssetEditorLifecycle';
import {
  createProceduralMannequinAsset,
  DEFAULT_PLAYGROUND_MODEL_PATH,
  type DojoCharacterAsset,
  type DojoEngine,
} from '../../engine/DojoEngine';
import {
  AssetEntry,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import {
  DanimAdditiveMode,
  DanimAdditiveRefPose,
  DanimBlendCurve,
  DanimCurveInterp,
  DanimDocument,
  DanimNotifyTriggerMode,
} from '../../engine/anim/DanimFormat';
import { DojoAnimClip } from '../../engine/anim/AnimClip';
import { useEngineSelector } from '../../engine/useEngineSelector';
import { AnimTimeline, TimelineSelection } from './AnimTimeline';
import {
  DockPanelDef,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import { ViewportPanel } from '../viewport/ViewportPanel';
import {
  BoolToggle,
  JsonPayloadField,
  ObjectPicker,
  PickerOption,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SegmentedControl,
  SelectField,
  SpinBox,
  TelemetryValue,
  TextField,
} from '../inspector';
import {
  IconActivity,
  IconCube,
  IconFilm,
  IconFolder,
  IconSliders,
  IconTrash,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';

const NOTIFY_PRESETS = [
  'PlaySound',
  'SpawnVFX',
  'TriggerLightning',
  'CameraShake',
  'GameplayEvent',
];

const NOTIFY_STATE_PRESETS = [
  'HitboxWindow',
  'ComboCancelWindow',
  'HyperArmor',
  'MotionWarpWindow',
  'TrailVFX',
];

function AnimationViewport({ engine }: { engine: DojoEngine }) {
  const active = useTabActivity();
  const current = useEngineSelector(active ? engine : null, (s) => s, (a, b) =>
    a.debugFlags === b.debugFlags && a.lfpStyle === b.lfpStyle && a.fps === b.fps &&
    a.playState === b.playState && a.activeSceneSessionId === b.activeSceneSessionId,
  );
  return <ViewportPanel engine={engine} snap={current ?? engine.getSnapshot()} mode="anim_editor" />;
}

function AnimationTimelinePanel({ engine, doc, selection, setSelection, mutateDoc }: {
  engine: DojoEngine;
  doc: DanimDocument;
  selection: TimelineSelection;
  setSelection: (selection: TimelineSelection) => void;
  mutateDoc: (updater: (doc: DanimDocument) => DanimDocument) => void;
}) {
  const active = useTabActivity();
  const playback = useEngineSelector(active ? engine : null, (s) => s, (a, b) =>
    a.currentTime === b.currentTime && a.paused === b.paused && a.timeScale === b.timeScale &&
    a.activeNotifyStates === b.activeNotifyStates && a.curveValues === b.curveValues,
  ) ?? engine.getSnapshot();
  const activeNotifyStateIds = useMemo(
    () => new Set(playback.activeNotifyStates.map((s) => s.id)),
    [playback.activeNotifyStates],
  );
  return (
    <AnimTimeline
      doc={doc}
      currentTime={playback.currentTime}
      paused={playback.paused}
      timeScale={playback.timeScale}
      selection={selection}
      activeNotifyStateIds={activeNotifyStateIds}
      curveValues={playback.curveValues}
      onSelect={setSelection}
      onSeek={(time) => engine.seekEditorClip(time)}
      onTogglePause={() => engine.togglePause()}
      onStepFrames={(frames) => engine.stepEditorFrames(frames)}
      onSetTimeScale={(scale) => engine.setTimeScale(scale)}
      onMutateDoc={mutateDoc}
    />
  );
}

export function AnimEditorView({
  asset,
  catalog,
  engine,
  snap,
  isActive,
  dockRef,
  onDockStateChange,
  renderContentBrowser,
  onDirtyChange,
  onCatalogRefresh,
  onToast,
  onOpenAsset,
}: AssetEditorProps) {
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [doc, setDoc] = useState<DanimDocument | null>(null);
  const [selection, setSelection] = useState<TimelineSelection>(null);
  const [previewModelPath, setPreviewModelPath] = useState<string>('');
  const [switchingModel, setSwitchingModel] = useState(false);
  const [payloadText, setPayloadText] = useState('{}');
  const [payloadError, setPayloadError] = useState<string | null>(null);

  const clipRef = useRef<DojoAnimClip | null>(null);
  const binarySizeRef = useRef<number>(0);
  const previewModelRef = useRef<DojoCharacterAsset | null>(null);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const modelLoadSeqRef = useRef(0);
  const savedPlayTimeRef = useRef(0);
  const savedPausedRef = useRef(false);

  useEffect(() => () => { ++modelLoadSeqRef.current; }, [asset.path]);

  const modelEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'model'),
    [catalog.entries],
  );
  const modelEntriesRef = useRef(modelEntries);
  modelEntriesRef.current = modelEntries;

  const modelEntryByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (let i = 0; i < modelEntries.length; i++) {
      map.set(modelEntries[i].path, modelEntries[i]);
    }
    return map;
  }, [modelEntries]);

  const modelOptions = useMemo<PickerOption[]>(
    () =>
      modelEntries.map((m) => ({
        value: m.path,
        label: m.name,
        sublabel: m.dir || undefined,
      })),
    [modelEntries],
  );

  const socketAndBoneOptions = useMemo<PickerOption[]>(() => {
    const out: PickerOption[] = [];
    for (const s of snap.modelMeta?.sockets ?? []) {
      out.push({ value: s.name, label: `${s.name} (Socket)` });
    }
    for (const b of snap.bones) {
      out.push({ value: b.name, label: b.name });
    }
    return out;
  }, [snap.modelMeta?.sockets, snap.bones]);

  const mutateDoc = useCallback(
    (updater: (prev: DanimDocument) => DanimDocument) => {
      setDoc((prev) => (prev ? updater(prev) : prev));
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange],
  );

  const handleSave = useCallback(async () => {
    const clip = clipRef.current;
    if (!doc || !clip?.danim || saving) return;
    setSaving(true);
    try {
      clip.danim.doc = doc;
      await dojoAssetManager.saveAnimation(asset.path, clip.danim);
      setDirty(false);
      onDirtyChange(asset.path, false);
      await onCatalogRefresh();
      onToast(`Saved ${asset.path}`, 'success');
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.path, doc, saving, onDirtyChange, onCatalogRefresh, onToast]);

  const resolveFallbackModelPath = useCallback((): string => {
    const models = modelEntriesRef.current;
    const preferred = models.find((m) => m.path === DEFAULT_PLAYGROUND_MODEL_PATH);
    return (preferred ?? models[0])?.path ?? DEFAULT_PLAYGROUND_MODEL_PATH;
  }, []);

  const loadPreviewModelByPath = useCallback(
    async (modelPath: string, signal?: LifecycleSignal, allowFallback = false) => {
      const seq = ++modelLoadSeqRef.current;
      const cached = previewModelRef.current;
      if (cached && (cached.assetPath ?? '') === modelPath) {
        setSwitchingModel(false);
        return cached;
      }
      setSwitchingModel(Boolean(modelPath));
      const isStale = () => signal?.cancelled || seq !== modelLoadSeqRef.current;
      try {
        let model: DojoCharacterAsset;
        try {
          model = modelPath ? await engine.loadModel(modelPath) : createProceduralMannequinAsset();
        } catch (err) {
          if (isStale()) return null;
          if (!allowFallback) throw err;
          model = createProceduralMannequinAsset();
          onToast(`Preview model "${modelPath}" unavailable; using procedural mannequin`, 'info');
        }
        if (isStale()) return null;
        previewModelRef.current = model;
        setPreviewModelPath(model.assetPath ?? '');
        return model;
      } finally {
        if (!isStale()) setSwitchingModel(false);
      }
    },
    [engine, onToast],
  );

  const applyPreviewModel = useCallback((model: DojoCharacterAsset) => {
    if (!isActiveRef.current || engine.getPreviewOwnerId() !== asset.path) return;
    const time = engine.getPreviewCurrentTime();
    const { paused } = engine.getSnapshot();
    engine.mountPreviewCharacter(model, true);
    engine.setEditorClip(clipRef.current, !paused, time);
  }, [asset.path, engine]);

  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'anim_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      const clip = await dojoAssetManager.loadAnimation(asset.path);
      if (signal.cancelled) return;
      clipRef.current = clip;
      binarySizeRef.current = clip.danim?.binary.byteLength ?? 0;

      const wantedModel = clip.danim?.doc.editor.previewModelPath ?? resolveFallbackModelPath();
      await loadPreviewModelByPath(wantedModel, signal, true);
      if (signal.cancelled) return;

      if (clip.danim) {
        setDoc({ ...clip.danim.doc });
      }
      setSelection(null);
      setDirty(false);
      onDirtyChange(asset.path, false);
    },
    onActivate: (ctx) => {
      const model = previewModelRef.current;
      if (model) engine.mountPreviewCharacter(model, true);
      engine.setEditorClip(clipRef.current, !savedPausedRef.current, savedPlayTimeRef.current);
      if (!ctx.restoredCamera) {
        engine.resetPreviewCamera();
      }
    },
    onDeactivate: () => {
      savedPlayTimeRef.current = engine.getPreviewCurrentTime();
      savedPausedRef.current = engine.getSnapshot().paused;
    },
    onSave: handleSave,
    onLoadError: (err) => {
      onToast(
        `Load failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  useEffect(() => {
    const clip = clipRef.current;
    if (!doc || !clip?.danim) return;
    clip.danim.doc = doc;
    if (isActive && engine.getPreviewOwnerId() === asset.path) {
      engine.syncActiveEditorClipMeta();
    } else {
      clip.syncMetadataFromDanim();
    }
  }, [asset.path, doc, engine, isActive]);

  const handleDeleteSelection = useCallback(() => {
    if (!selection) return;
    if (selection.kind === 'notify') {
      mutateDoc((p) => ({
        ...p,
        notifies: p.notifies.filter((n) => n.id !== selection.id),
      }));
    } else if (selection.kind === 'notifyState') {
      mutateDoc((p) => ({
        ...p,
        notifyStates: p.notifyStates.filter((ns) => ns.id !== selection.id),
      }));
    } else if (selection.kind === 'syncMarker') {
      mutateDoc((p) => ({
        ...p,
        syncMarkers: p.syncMarkers.filter((m) => m.id !== selection.id),
      }));
    } else if (selection.kind === 'section') {
      mutateDoc((p) => ({
        ...p,
        sections: p.sections.filter((s) => s.id !== selection.id),
      }));
    } else if (selection.kind === 'curveKey') {
      mutateDoc((p) => ({
        ...p,
        curves: p.curves.map((c) =>
          c.id === selection.curveId
            ? { ...c, keys: c.keys.filter((k) => k.id !== selection.keyId) }
            : c,
        ),
      }));
    }
    setSelection(null);
  }, [selection, mutateDoc]);

  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selection) {
          e.preventDefault();
          handleDeleteSelection();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, selection, handleDeleteSelection]);

  const selectedNotify =
    selection?.kind === 'notify'
      ? doc?.notifies.find((n) => n.id === selection.id) ?? null
      : null;
  const selectedNotifyState =
    selection?.kind === 'notifyState'
      ? doc?.notifyStates.find((ns) => ns.id === selection.id) ?? null
      : null;
  const selectedSyncMarker =
    selection?.kind === 'syncMarker'
      ? doc?.syncMarkers.find((m) => m.id === selection.id) ?? null
      : null;
  const selectedSection =
    selection?.kind === 'section'
      ? doc?.sections.find((s) => s.id === selection.id) ?? null
      : null;
  const selectedCurve =
    selection?.kind === 'curveKey'
      ? doc?.curves.find((c) => c.id === selection.curveId) ?? null
      : null;
  const selectedCurveKey =
    selection?.kind === 'curveKey' && selectedCurve
      ? selectedCurve.keys.find((k) => k.id === selection.keyId) ?? null
      : null;

  useEffect(() => {
    setPayloadError(null);
    if (selectedNotify) {
      setPayloadText(JSON.stringify(selectedNotify.payload ?? {}, null, 2));
    } else if (selectedNotifyState) {
      setPayloadText(JSON.stringify(selectedNotifyState.payload ?? {}, null, 2));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection?.kind, selection && 'id' in selection ? selection.id : '']);

  const handleSwitchPreviewModel = useCallback(
    async (modelPath: string) => {
      const alreadySaved = doc?.editor.previewModelPath === modelPath;
      const alreadyMounted = (previewModelRef.current?.assetPath ?? '') === modelPath;
      if (alreadySaved && alreadyMounted) return;

      try {
        const model = await loadPreviewModelByPath(modelPath);
        if (!model) return;
        applyPreviewModel(model);
        if (!alreadySaved) {
          mutateDoc((p) => ({
            ...p,
            editor: {
              ...p.editor,
              previewModelPath: modelPath,
            },
          }));
        }
      } catch (err) {
        onToast(
          `Switch preview failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [
      doc?.editor.previewModelPath,
      applyPreviewModel,
      loadPreviewModelByPath,
      mutateDoc,
      onToast,
    ],
  );

  const handleResetPreviewModel = useCallback(async () => {
    const model = await loadPreviewModelByPath(resolveFallbackModelPath(), undefined, true);
    if (!model) return;
    applyPreviewModel(model);
    mutateDoc((p) => {
      const nextEditor = { ...p.editor };
      delete nextEditor.previewModelPath;
      return {
        ...p,
        editor: nextEditor,
      };
    });
  }, [applyPreviewModel, loadPreviewModelByPath, mutateDoc, resolveFallbackModelPath]);

  const handleLocatePreviewModel = useCallback(() => {
    if (!previewModelPath) return;
    const found = modelEntryByPath.get(previewModelPath);
    if (found) onOpenAsset(found);
  }, [previewModelPath, modelEntryByPath, onOpenAsset]);

  const applyPayloadJson = useCallback(
    (text: string, target: 'notify' | 'notifyState', id: string) => {
      setPayloadText(text);
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        setPayloadError(null);
        if (target === 'notify') {
          mutateDoc((p) => ({
            ...p,
            notifies: p.notifies.map((n) =>
              n.id === id ? { ...n, payload: parsed } : n,
            ),
          }));
        } else {
          mutateDoc((p) => ({
            ...p,
            notifyStates: p.notifyStates.map((ns) =>
              ns.id === id ? { ...ns, payload: parsed } : ns,
            ),
          }));
        }
      } catch (err) {
        setPayloadError(err instanceof Error ? err.message : 'Invalid JSON');
      }
    },
    [mutateDoc],
  );

  const renderBoneMatchRow = useCallback(() => {
    const report = snap.activeClipMatchReport;
    if (!report) return null;
    const ratio =
      report.totalTrackCount > 0
        ? report.matchedCount / report.totalTrackCount
        : 1;
    const unmatched = report.unmatchedTracks;
    const unmatchedSummary =
      unmatched.length > 0
        ? unmatched.slice(0, 12).join(', ') +
          (unmatched.length > 12 ? ` (+${unmatched.length - 12} more)` : '')
        : '';

    return (
      <PropertyRow
        label="Bone Match"
        description={
          unmatched.length > 0
            ? `Unmatched tracks (${unmatched.length}): ${unmatchedSummary}`
            : 'Animation tracks matched to preview skeleton bones.'
        }
        readonly
      >
        <div
          style={{
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          <TelemetryValue
            value={`${report.matchedCount} / ${report.totalTrackCount}`}
            tone={ratio >= 0.99 ? 'green' : 'yellow'}
            dot={ratio >= 0.99 ? 'green' : 'yellow'}
          />
          <div className="dojo-match-bar">
            <div
              className={`dojo-match-bar-fill ${ratio < 0.99 ? 'warn' : ''}`}
              style={{ width: `${Math.round(ratio * 100)}%` }}
            />
          </div>
          {unmatched.length > 0 && (
            <RichTooltip
              meta={{
                title: 'Unmatched Tracks',
                description: unmatchedSummary,
              }}
            >
              <div className="dojo-match-unmatched">
                {unmatched.length} unmatched: {unmatched.slice(0, 3).join(', ')}
                {unmatched.length > 3 ? ` +${unmatched.length - 3}` : ''}
              </div>
            </RichTooltip>
          )}
        </div>
      </PropertyRow>
    );
  }, [snap.activeClipMatchReport]);

  const renderPreviewNotifiesPanel = useCallback(() => {
    return (
      <PropertyInspector searchable={false}>
        <PropertyCategory title="Preview Mesh">
          <PropertyRow
            label="Model"
            fieldPath="doc.editor.previewModelPath"
            description="Skeletal mesh used to preview this animation. Saved with the .danim asset."
            defaultValueText="Auto"
            isModified={doc?.editor.previewModelPath !== undefined}
            onReset={() => void handleResetPreviewModel()}
          >
            <ObjectPicker
              kind="model"
              value={previewModelPath}
              options={modelOptions}
              placeholder="Mannequin (Procedural)"
              loading={switchingModel}
              locateLabel="Open Model Asset"
              onChange={(v) => void handleSwitchPreviewModel(v)}
              onLocate={previewModelPath ? handleLocatePreviewModel : undefined}
            />
          </PropertyRow>

          {renderBoneMatchRow()}
        </PropertyCategory>

        <PropertyCategory title="Live Notifies">
          <div className="dojo-notify-stream">
            {snap.activeNotifyStates.map((st) => (
              <div key={st.id} className="dojo-active-state-pill">
                <span>{st.label || st.type}</span>
                <span className="dojo-mono">
                  {Math.round(st.progress * 100)}%
                </span>
              </div>
            ))}

            <div className="dojo-notify-log">
              {snap.recentNotifyLogs.length === 0 ? (
                <div className="dojo-inspector-empty">No events fired</div>
              ) : (
                snap.recentNotifyLogs.map((log) => (
                  <div key={log.seq} className="dojo-notify-log-row">
                    <span
                      style={{
                        color: 'var(--blue-300)',
                        fontWeight: 600,
                      }}
                    >
                      {log.label || log.type}
                    </span>
                    <span className="dojo-mono" style={{ color: 'var(--text-muted)' }}>
                      {(log.time ?? 0).toFixed(2)}s
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [
    doc?.editor.previewModelPath,
    snap.activeNotifyStates,
    snap.recentNotifyLogs,
    previewModelPath,
    switchingModel,
    modelOptions,
    handleSwitchPreviewModel,
    handleResetPreviewModel,
    handleLocatePreviewModel,
    renderBoneMatchRow,
  ]);

  const renderDetailsPanel = useCallback(() => {
    if (loading || !doc) {
      return (
        <PropertyInspector emptyText={loading ? 'Loading...' : 'No document'} />
      );
    }

    const deleteBtn = (
      <RichTooltip simpleText="Delete (Del)">
        <button
          type="button"
          className="dojo-icon-btn sm"
          onClick={handleDeleteSelection}
        >
          <IconTrash size={11} />
        </button>
      </RichTooltip>
    );

    if (selectedNotify) {
      return (
        <PropertyInspector>
          <PropertyCategory title="Notify" actions={deleteBtn}>
            <PropertyRow
              label="Type"
              fieldPath="notify.type"
              description="Event identifier dispatched at trigger time."
            >
              <SelectField
                value={selectedNotify.type}
                options={Array.from(
                  new Set([...NOTIFY_PRESETS, selectedNotify.type]),
                ).map((t) => ({ value: t, label: t }))}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifies: p.notifies.map((n) =>
                      n.id === selectedNotify.id ? { ...n, type: v } : n,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Label"
              fieldPath="notify.label"
              description="Optional display label on timeline."
            >
              <TextField
                value={selectedNotify.label ?? ''}
                placeholder={selectedNotify.type}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifies: p.notifies.map((n) =>
                      n.id === selectedNotify.id ? { ...n, label: v } : n,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Time"
              fieldPath="notify.time"
              description="Trigger timestamp in seconds."
            >
              <SpinBox
                value={selectedNotify.time}
                min={0}
                max={doc.duration}
                step={0.005}
                precision={3}
                unit="s"
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifies: p.notifies.map((n) =>
                      n.id === selectedNotify.id ? { ...n, time: v } : n,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Track"
              fieldPath="notify.trackId"
              description="Assigned editor track."
            >
              <SelectField
                value={selectedNotify.trackId}
                options={doc.editor.tracks.map((t) => ({
                  value: t.id,
                  label: t.label,
                }))}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifies: p.notifies.map((n) =>
                      n.id === selectedNotify.id ? { ...n, trackId: v } : n,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Trigger Mode"
              fieldPath="notify.triggerMode"
              description="Queued fires at frame end; Branching Point fires immediately for precise gameplay timing."
            >
              <SegmentedControl<DanimNotifyTriggerMode>
                value={selectedNotify.triggerMode}
                options={[
                  { value: 'queued', label: 'Queued' },
                  { value: 'branchingPoint', label: 'Branching' },
                ]}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifies: p.notifies.map((n) =>
                      n.id === selectedNotify.id
                        ? { ...n, triggerMode: v }
                        : n,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Min Weight"
              fieldPath="notify.minWeight"
              description="Minimum blend weight required to trigger this notify."
              defaultValueText="0.00"
              isModified={selectedNotify.minWeight > 0.001}
              onReset={() =>
                mutateDoc((p) => ({
                  ...p,
                  notifies: p.notifies.map((n) =>
                    n.id === selectedNotify.id ? { ...n, minWeight: 0 } : n,
                  ),
                }))
              }
            >
              <SpinBox
                value={selectedNotify.minWeight}
                min={0}
                max={1}
                step={0.05}
                precision={2}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifies: p.notifies.map((n) =>
                      n.id === selectedNotify.id ? { ...n, minWeight: v } : n,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Payload"
              fieldPath="notify.payload"
              description="Custom JSON metadata passed to gameplay listeners."
              multiline
            >
              <JsonPayloadField
                value={payloadText}
                error={payloadError}
                onChange={(txt) =>
                  applyPayloadJson(txt, 'notify', selectedNotify.id)
                }
              />
            </PropertyRow>
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    if (selectedNotifyState) {
      const isHitbox = selectedNotifyState.type === 'HitboxWindow';
      const hitboxSocket =
        typeof selectedNotifyState.payload?.socket === 'string'
          ? selectedNotifyState.payload.socket
          : typeof selectedNotifyState.payload?.bone === 'string'
            ? selectedNotifyState.payload.bone
            : '';
      const hitboxRadius =
        typeof selectedNotifyState.payload?.radius === 'number'
          ? selectedNotifyState.payload.radius
          : 0.22;

      return (
        <PropertyInspector>
          <PropertyCategory title="Notify State" actions={deleteBtn}>
            <PropertyRow
              label="Type"
              fieldPath="notifyState.type"
              description="State window identifier."
            >
              <SelectField
                value={selectedNotifyState.type}
                options={Array.from(
                  new Set([...NOTIFY_STATE_PRESETS, selectedNotifyState.type]),
                ).map((t) => ({ value: t, label: t }))}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifyStates: p.notifyStates.map((ns) =>
                      ns.id === selectedNotifyState.id ? { ...ns, type: v } : ns,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow label="Label" fieldPath="notifyState.label">
              <TextField
                value={selectedNotifyState.label ?? ''}
                placeholder={selectedNotifyState.type}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifyStates: p.notifyStates.map((ns) =>
                      ns.id === selectedNotifyState.id
                        ? { ...ns, label: v }
                        : ns,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Start"
              fieldPath="notifyState.startTime"
              description="Window start timestamp in seconds."
            >
              <SpinBox
                value={selectedNotifyState.startTime}
                min={0}
                max={doc.duration}
                step={0.005}
                precision={3}
                unit="s"
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifyStates: p.notifyStates.map((ns) =>
                      ns.id === selectedNotifyState.id
                        ? { ...ns, startTime: v }
                        : ns,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Duration"
              fieldPath="notifyState.duration"
              description="Window duration in seconds."
            >
              <SpinBox
                value={selectedNotifyState.duration}
                min={0.01}
                max={Math.max(0.01, doc.duration - selectedNotifyState.startTime)}
                step={0.005}
                precision={3}
                unit="s"
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifyStates: p.notifyStates.map((ns) =>
                      ns.id === selectedNotifyState.id
                        ? { ...ns, duration: v }
                        : ns,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow label="Track" fieldPath="notifyState.trackId">
              <SelectField
                value={selectedNotifyState.trackId}
                options={doc.editor.tracks.map((t) => ({
                  value: t.id,
                  label: t.label,
                }))}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifyStates: p.notifyStates.map((ns) =>
                      ns.id === selectedNotifyState.id
                        ? { ...ns, trackId: v }
                        : ns,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Min Weight"
              fieldPath="notifyState.minWeight"
              defaultValueText="0.00"
              isModified={selectedNotifyState.minWeight > 0.001}
              onReset={() =>
                mutateDoc((p) => ({
                  ...p,
                  notifyStates: p.notifyStates.map((ns) =>
                    ns.id === selectedNotifyState.id
                      ? { ...ns, minWeight: 0 }
                      : ns,
                  ),
                }))
              }
            >
              <SpinBox
                value={selectedNotifyState.minWeight}
                min={0}
                max={1}
                step={0.05}
                precision={2}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    notifyStates: p.notifyStates.map((ns) =>
                      ns.id === selectedNotifyState.id
                        ? { ...ns, minWeight: v }
                        : ns,
                    ),
                  }))
                }
              />
            </PropertyRow>

            {isHitbox && (
              <>
                <PropertyRow
                  label="Attach To"
                  fieldPath="payload.socket"
                  description="Socket or bone hosting the hitbox volume."
                >
                  <ObjectPicker
                    kind="socket"
                    value={hitboxSocket}
                    options={socketAndBoneOptions}
                    onChange={(v) => {
                      const nextPayload = {
                        ...selectedNotifyState.payload,
                        socket: v,
                      };
                      setPayloadText(JSON.stringify(nextPayload, null, 2));
                      mutateDoc((p) => ({
                        ...p,
                        notifyStates: p.notifyStates.map((ns) =>
                          ns.id === selectedNotifyState.id
                            ? { ...ns, payload: nextPayload }
                            : ns,
                        ),
                      }));
                    }}
                  />
                </PropertyRow>

                <PropertyRow
                  label="Radius"
                  fieldPath="payload.radius"
                  description="Hitbox sphere radius in meters."
                  defaultValueText="0.22 m"
                >
                  <SpinBox
                    value={hitboxRadius}
                    min={0.04}
                    max={1.2}
                    step={0.01}
                    precision={2}
                    unit="m"
                    onChange={(v) => {
                      const nextPayload = {
                        ...selectedNotifyState.payload,
                        radius: v,
                      };
                      setPayloadText(JSON.stringify(nextPayload, null, 2));
                      mutateDoc((p) => ({
                        ...p,
                        notifyStates: p.notifyStates.map((ns) =>
                          ns.id === selectedNotifyState.id
                            ? { ...ns, payload: nextPayload }
                            : ns,
                        ),
                      }));
                    }}
                  />
                </PropertyRow>
              </>
            )}

            <PropertyRow
              label="Payload"
              fieldPath="notifyState.payload"
              multiline
            >
              <JsonPayloadField
                value={payloadText}
                error={payloadError}
                onChange={(txt) =>
                  applyPayloadJson(txt, 'notifyState', selectedNotifyState.id)
                }
              />
            </PropertyRow>
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    if (selectedCurve && selectedCurveKey) {
      return (
        <PropertyInspector>
          <PropertyCategory title="Curve Key" actions={deleteBtn}>
            <PropertyRow label="Curve" readonly>
              <TelemetryValue value={selectedCurve.name} tone="green" />
            </PropertyRow>

            <PropertyRow label="Time" fieldPath="key.time">
              <SpinBox
                value={selectedCurveKey.time}
                min={0}
                max={doc.duration}
                step={0.005}
                precision={3}
                unit="s"
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    curves: p.curves.map((c) =>
                      c.id === selectedCurve.id
                        ? {
                            ...c,
                            keys: c.keys
                              .map((k) =>
                                k.id === selectedCurveKey.id
                                  ? { ...k, time: v }
                                  : k,
                              )
                              .sort((a, b) => a.time - b.time),
                          }
                        : c,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow label="Value" fieldPath="key.value">
              <SpinBox
                value={selectedCurveKey.value}
                min={0}
                max={1}
                step={0.01}
                precision={3}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    curves: p.curves.map((c) =>
                      c.id === selectedCurve.id
                        ? {
                            ...c,
                            keys: c.keys.map((k) =>
                              k.id === selectedCurveKey.id
                                ? { ...k, value: v }
                                : k,
                            ),
                          }
                        : c,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow label="Interpolation" fieldPath="key.interp">
              <SegmentedControl<DanimCurveInterp>
                value={selectedCurveKey.interp}
                options={[
                  { value: 'linear', label: 'Linear' },
                  { value: 'step', label: 'Step' },
                ]}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    curves: p.curves.map((c) =>
                      c.id === selectedCurve.id
                        ? {
                            ...c,
                            keys: c.keys.map((k) =>
                              k.id === selectedCurveKey.id
                                ? { ...k, interp: v }
                                : k,
                            ),
                          }
                        : c,
                    ),
                  }))
                }
              />
            </PropertyRow>
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    if (selectedSyncMarker) {
      return (
        <PropertyInspector>
          <PropertyCategory title="Sync Marker" actions={deleteBtn}>
            <PropertyRow label="Name" fieldPath="syncMarker.name">
              <TextField
                value={selectedSyncMarker.name}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    syncMarkers: p.syncMarkers.map((m) =>
                      m.id === selectedSyncMarker.id ? { ...m, name: v } : m,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow label="Time" fieldPath="syncMarker.time">
              <SpinBox
                value={selectedSyncMarker.time}
                min={0}
                max={doc.duration}
                step={0.005}
                precision={3}
                unit="s"
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    syncMarkers: p.syncMarkers.map((m) =>
                      m.id === selectedSyncMarker.id ? { ...m, time: v } : m,
                    ),
                  }))
                }
              />
            </PropertyRow>
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    if (selectedSection) {
      return (
        <PropertyInspector>
          <PropertyCategory title="Section" actions={deleteBtn}>
            <PropertyRow label="Name" fieldPath="section.name">
              <TextField
                value={selectedSection.name}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    sections: p.sections.map((s) =>
                      s.id === selectedSection.id ? { ...s, name: v } : s,
                    ),
                  }))
                }
              />
            </PropertyRow>

            <PropertyRow label="Start" fieldPath="section.time">
              <SpinBox
                value={selectedSection.time}
                min={0}
                max={doc.duration}
                step={0.005}
                precision={3}
                unit="s"
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    sections: p.sections.map((s) =>
                      s.id === selectedSection.id ? { ...s, time: v } : s,
                    ),
                  }))
                }
              />
            </PropertyRow>
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    // Default: Global Animation Asset Details
    return (
      <PropertyInspector>
        <PropertyCategory title="Animation">
          <PropertyRow label="Name" fieldPath="doc.name">
            <TextField
              value={doc.name}
              onChange={(v) => mutateDoc((p) => ({ ...p, name: v }))}
            />
          </PropertyRow>

          <PropertyRow label="Loop" fieldPath="doc.loop">
            <BoolToggle
              checked={doc.loop}
              onChange={(v) => mutateDoc((p) => ({ ...p, loop: v }))}
            />
          </PropertyRow>

          <PropertyRow label="Duration" readonly>
            <TelemetryValue
              value={`${doc.duration.toFixed(3)}s (${doc.frameCount}F @ ${doc.sampleRate}fps)`}
            />
          </PropertyRow>

          <PropertyRow label="Binary Size" readonly>
            <TelemetryValue
              value={`${(binarySizeRef.current / 1024).toFixed(1)} KB`}
              tone="muted"
            />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Preview Mesh">
          <PropertyRow
            label="Preview Model"
            fieldPath="doc.editor.previewModelPath"
            description="Skeletal mesh used to preview this animation. Saved with the .danim asset."
            defaultValueText="Auto"
            isModified={doc.editor.previewModelPath !== undefined}
            onReset={() => void handleResetPreviewModel()}
          >
            <ObjectPicker
              kind="model"
              value={previewModelPath}
              options={modelOptions}
              placeholder="Mannequin (Procedural)"
              loading={switchingModel}
              locateLabel="Open Model Asset"
              onChange={(v) => void handleSwitchPreviewModel(v)}
              onLocate={previewModelPath ? handleLocatePreviewModel : undefined}
            />
          </PropertyRow>

          {renderBoneMatchRow()}
        </PropertyCategory>

        <PropertyCategory title="Root Motion">
          <PropertyRow
            label="Enabled"
            fieldPath="doc.rootMotion.enabled"
            description="Enable root motion extraction for this clip."
          >
            <BoolToggle
              checked={doc.rootMotion.enabled}
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  rootMotion: { ...p.rootMotion, enabled: v },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow label="XZ Plane" fieldPath="doc.rootMotion.axes.xz" indent={1}>
            <BoolToggle
              checked={doc.rootMotion.axes.xz}
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  rootMotion: {
                    ...p.rootMotion,
                    axes: { ...p.rootMotion.axes, xz: v },
                  },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow label="Vertical Y" fieldPath="doc.rootMotion.axes.y" indent={1}>
            <BoolToggle
              checked={doc.rootMotion.axes.y}
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  rootMotion: {
                    ...p.rootMotion,
                    axes: { ...p.rootMotion.axes, y: v },
                  },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow label="Yaw" fieldPath="doc.rootMotion.axes.yaw" indent={1}>
            <BoolToggle
              checked={doc.rootMotion.axes.yaw}
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  rootMotion: {
                    ...p.rootMotion,
                    axes: { ...p.rootMotion.axes, yaw: v },
                  },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow label="Avg Speed" readonly>
            <TelemetryValue
              value={`${doc.rootMotion.averageSpeed.toFixed(2)} m/s`}
              tone="orange"
            />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Blend & Additive" defaultOpen={false}>
          <PropertyRow label="Blend In" fieldPath="doc.blend.defaultIn">
            <SpinBox
              value={doc.blend.defaultIn}
              min={0}
              max={1}
              step={0.01}
              precision={2}
              unit="s"
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  blend: { ...p.blend, defaultIn: v },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow label="Blend Out" fieldPath="doc.blend.defaultOut">
            <SpinBox
              value={doc.blend.defaultOut}
              min={0}
              max={1}
              step={0.01}
              precision={2}
              unit="s"
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  blend: { ...p.blend, defaultOut: v },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow label="Curve" fieldPath="doc.blend.curve">
            <SegmentedControl<DanimBlendCurve>
              value={doc.blend.curve}
              options={[
                { value: 'linear', label: 'Linear' },
                { value: 'smoothstep', label: 'Smooth' },
                { value: 'cubic', label: 'Cubic' },
              ]}
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  blend: { ...p.blend, curve: v },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow label="Additive" fieldPath="doc.additive.mode">
            <SegmentedControl<DanimAdditiveMode>
              value={doc.additive.mode}
              options={[
                { value: 'none', label: 'None' },
                { value: 'local', label: 'Local' },
                { value: 'mesh', label: 'Mesh' },
              ]}
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  additive: { ...p.additive, mode: v },
                }))
              }
            />
          </PropertyRow>

          {doc.additive.mode !== 'none' && (
            <PropertyRow label="Ref Pose" fieldPath="doc.additive.refPose">
              <SegmentedControl<DanimAdditiveRefPose>
                value={doc.additive.refPose}
                options={[
                  { value: 'bindPose', label: 'Bind Pose' },
                  { value: 'firstFrame', label: 'First Frame' },
                ]}
                onChange={(v) =>
                  mutateDoc((p) => ({
                    ...p,
                    additive: { ...p.additive, refPose: v },
                  }))
                }
              />
            </PropertyRow>
          )}
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [
    loading,
    doc,
    selectedNotify,
    selectedNotifyState,
    selectedCurve,
    selectedCurveKey,
    selectedSyncMarker,
    selectedSection,
    payloadText,
    payloadError,
    socketAndBoneOptions,
    previewModelPath,
    switchingModel,
    modelOptions,
    handleDeleteSelection,
    handleSwitchPreviewModel,
    handleResetPreviewModel,
    handleLocatePreviewModel,
    renderBoneMatchRow,
    mutateDoc,
    applyPayloadJson,
  ]);

  const renderTimelinePanel = useCallback(() => {
    if (!doc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading timeline...</div>
        </div>
      );
    }
    return (
      <AnimationTimelinePanel
        engine={engine}
        doc={doc}
        selection={selection}
        setSelection={setSelection}
        mutateDoc={mutateDoc}
      />
    );
  }, [doc, selection, engine, mutateDoc]);

  const renderViewportPanel = useCallback(
    () => <AnimationViewport engine={engine} />,
    [engine],
  );

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'preview_notifies',
        title: 'Preview & Notifies',
        icon: <IconActivity size={12} />,
        defaultSidebarSide: 'left',
        defaultMinimized: true,
        render: renderPreviewNotifiesPanel,
      },
      {
        id: 'viewport',
        title: 'Viewport',
        icon: <IconCube size={12} />,
        closable: false,
        minimizable: false,
        dirty,
        render: renderViewportPanel,
      },
      {
        id: 'details',
        title: 'Details',
        icon: <IconSliders size={12} />,
        defaultSidebarSide: 'right',
        render: renderDetailsPanel,
      },
      {
        id: 'timeline',
        title: 'Timeline',
        icon: <IconFilm size={12} />,
        defaultSidebarSide: 'right',
        render: renderTimelinePanel,
      },
      {
        id: 'content_browser',
        title: 'Content Browser',
        icon: <IconFolder size={12} />,
        defaultSidebarSide: 'left',
        render: renderContentBrowser,
      },
    ],
    [
      dirty,
      renderViewportPanel,
      renderPreviewNotifiesPanel,
      renderDetailsPanel,
      renderTimelinePanel,
      renderContentBrowser,
    ],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const vp = api.addPanel({
      id: 'viewport',
      component: 'slot',
      title: 'Viewport',
    });
    api.addPanel({
      id: 'timeline',
      component: 'slot',
      title: 'Timeline',
      position: { referencePanel: vp, direction: 'below' },
      initialHeight: 260,
    });
    api.addPanel({
      id: 'details',
      component: 'slot',
      title: 'Details',
      position: { referencePanel: vp, direction: 'right' },
      initialWidth: 320,
    });
  }, []);

  const matchReport = snap.activeClipMatchReport;
  const previewMatchRatio =
    matchReport && matchReport.totalTrackCount > 0
      ? matchReport.matchedCount / matchReport.totalTrackCount
      : 1;
  const currentPreviewLabel =
    (previewModelPath && modelEntryByPath.get(previewModelPath)?.name) ||
    previewModelPath ||
    'Mannequin (Procedural)';
  const previewModelTooltip = matchReport
    ? `Preview Mesh: ${currentPreviewLabel} (${matchReport.matchedCount}/${matchReport.totalTrackCount} bones)`
    : `Preview Mesh: ${currentPreviewLabel}`;

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            alwaysEnabled: true,
            onSave: handleSave,
            tooltip: 'Save .danim (Cmd/Ctrl + S)',
          }}
          left={
            <ObjectPicker
              variant="toolbar"
              kind="model"
              value={previewModelPath}
              options={modelOptions}
              placeholder="Mannequin"
              loading={switchingModel}
              statusTone={previewMatchRatio < 0.99 ? 'warn' : 'ok'}
              tooltip={previewModelTooltip}
              locateLabel="Open Model Asset"
              onChange={(v) => void handleSwitchPreviewModel(v)}
              onLocate={previewModelPath ? handleLocatePreviewModel : undefined}
            />
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="anim_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
