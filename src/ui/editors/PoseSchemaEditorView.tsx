import { jsonRenameDraft, renamedJson } from './assetRenameDraft';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';
import { dojoAssetManager } from '../../engine/assets/DojoAssetManager';
import { DojoAnimClip } from '../../engine/anim/AnimClip';
import {
  PoseBoneFlag,
  PoseChannelDef,
  PoseSampledBoneDef,
  PoseSearchDataPreprocessor,
  PoseSearchInputQueryPose,
  PoseSearchSchemaDoc,
  TrajectoryChannelDef,
  TrajectorySampleDef,
  TrajectorySampleFlag,
  compilePoseSearchSchema,
  drawFeatureVectorDebug,
  extractClipFeatureVectorAtTime,
  generateMotionId,
} from '../../engine/motionmatching/schema';
import {
  DockPanelDef,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import { ViewportPanel } from '../viewport/ViewportPanel';
import {
  BoolToggle,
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
  IconBone,
  IconCompass,
  IconCube,
  IconFilm,
  IconFolder,
  IconPause,
  IconPlay,
  IconPlus,
  IconSchema,
  IconSliders,
  IconTrash,
} from '../icons/DojoIcons';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';

type SchemaSelection =
  | { kind: 'schema' }
  | { kind: 'channel'; channelId: string }
  | { kind: 'traj_sample'; channelId: string; sampleId: string }
  | { kind: 'pose_bone'; channelId: string; boneId: string };

const TRAJ_FLAG_OPTIONS: Array<{ flag: TrajectorySampleFlag; label: string }> = [
  { flag: 'positionXZ', label: 'Pos XZ' },
  { flag: 'position', label: 'Pos 3D' },
  { flag: 'velocityXZ', label: 'Vel XZ' },
  { flag: 'velocity', label: 'Vel 3D' },
  { flag: 'velocityDirXZ', label: 'VelDir XZ' },
  { flag: 'facingXZ', label: 'Face XZ' },
  { flag: 'facing', label: 'Face 3D' },
];

const BONE_FLAG_OPTIONS: Array<{ flag: PoseBoneFlag; label: string }> = [
  { flag: 'position', label: 'Position' },
  { flag: 'velocity', label: 'Velocity' },
  { flag: 'rotation', label: 'Rotation' },
];

export function PoseSchemaEditorView({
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
  const [doc, setDoc] = useState<PoseSearchSchemaDoc | null>(null);
  const [selection, setSelection] = useState<SchemaSelection>({
    kind: 'schema',
  });
  const [previewModelPath, setPreviewModelPath] = useState('');
  const [previewAnimPath, setPreviewAnimPath] = useState('');

  const previewModelPathRef = useRef(previewModelPath);
  previewModelPathRef.current = previewModelPath;
  const previewClipRef = useRef<DojoAnimClip | null>(null);
  const savedPlayTimeRef = useRef(0);
  const savedPausedRef = useRef(false);

  const compiled = useMemo(
    () => (doc ? compilePoseSearchSchema(doc) : null),
    [doc],
  );
  const compiledRef = useRef(compiled);
  compiledRef.current = compiled;

  const scratchVecRef = useRef(new Float32Array(0));

  const modelEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'model'),
    [catalog.entries],
  );
  const animEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'animation'),
    [catalog.entries],
  );

  const modelOptions = useMemo<PickerOption[]>(
    () => modelEntries.map((m) => ({ value: m.path, label: m.name })),
    [modelEntries],
  );
  const animOptions = useMemo<PickerOption[]>(
    () => animEntries.map((a) => ({ value: a.path, label: a.name })),
    [animEntries],
  );
  const boneOptions = useMemo<PickerOption[]>(
    () => snap.bones.map((b) => ({ value: b.name, label: b.name })),
    [snap.bones],
  );

  const attachSchemaDebugOverlay = useCallback(() => {
    engine.setPreviewCustomDebugOverlay(
      (debugDraw, rootPos, rootQuat, activeClip: DojoAnimClip | null, currentTime) => {
        const comp = compiledRef.current;
        const skel = engine.getPreviewSkeleton();
        if (!comp || !skel || !activeClip || comp.cardinality === 0) return;

        if (scratchVecRef.current.length !== comp.cardinality) {
          scratchVecRef.current = new Float32Array(comp.cardinality);
        }
        extractClipFeatureVectorAtTime(
          activeClip,
          skel,
          comp,
          currentTime,
          scratchVecRef.current,
        );
        drawFeatureVectorDebug(
          debugDraw,
          comp,
          scratchVecRef.current,
          rootPos,
          rootQuat,
          { drawTrajectory: true, drawPoseBones: true, heightOffset: 0.04 },
        );
      },
    );
  }, [engine]);

  const mutateDoc = useCallback(
    (updater: (prev: PoseSearchSchemaDoc) => PoseSearchSchemaDoc) => {
      setDoc((prev) => (prev ? updater(prev) : prev));
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange],
  );

  const handleSave = useCallback(async () => {
    if (!doc || saving) return;
    setSaving(true);
    try {
      await dojoAssetManager.savePoseSchema(asset.path, doc);
      setDirty(false);
      onDirtyChange(asset.path, false);
      await onCatalogRefresh();
      onToast(`Saved assets/${asset.path}`, 'success');
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.path, doc, saving, onDirtyChange, onCatalogRefresh, onToast]);

  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'schema_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      const currentPreviewPath = engine.getPreviewAssetPath() ?? '';
      if (currentPreviewPath !== previewModelPathRef.current) {
        if (previewModelPathRef.current) {
          const m = await engine.loadModel(previewModelPathRef.current);
          if (signal.cancelled) return;
          engine.mountPreviewCharacter(m, false);
        } else {
          engine.resetPreviewToProceduralMannequin(false);
        }
      }

      const loaded = await dojoAssetManager.loadPoseSchema(asset.path);
      if (signal.cancelled) return;
      setDoc(loaded);
      setSelection({ kind: 'schema' });
      setDirty(false);
      onDirtyChange(asset.path, false);

      // Pick an arc run clip by default so trajectory & bone vectors are immediately clear
      const preferredClip =
        animEntries.find((a) => a.name === 'MM_Run_ArcL_RM') ??
        animEntries.find((a) => a.name.startsWith('MM_Run')) ??
        animEntries[0];
      if (preferredClip) {
        setPreviewAnimPath(preferredClip.path);
        const clip = await dojoAssetManager.loadAnimation(preferredClip.path);
        if (!signal.cancelled) {
          previewClipRef.current = clip;
          engine.setEditorClip(clip, true);
        }
      }
    },
    onActivate: async (ctx, signal) => {
      if (ctx.resumed) return;
      if (!ctx.isInitialActivation) {
        const wantedModel = previewModelPathRef.current;
        const mountedModel = engine.getPreviewAssetPath() ?? '';
        if (wantedModel !== mountedModel) {
          if (wantedModel) {
            try {
              const m = await engine.loadModel(wantedModel);
              if (signal.cancelled) return;
              engine.mountPreviewCharacter(m, false);
            } catch {
              engine.resetPreviewToProceduralMannequin(false);
            }
          } else {
            engine.resetPreviewToProceduralMannequin(false);
          }
        }
        if (previewClipRef.current) {
          engine.setEditorClip(previewClipRef.current, !savedPausedRef.current);
          engine.seekEditorClip(savedPlayTimeRef.current, savedPausedRef.current);
        } else {
          engine.setEditorClip(null);
        }
      }
      attachSchemaDebugOverlay();
      if (!ctx.restoredCamera) {
        engine.resetPreviewCamera(4.6, 0.38);
      }
    },
    onDeactivate: () => {
      savedPlayTimeRef.current = engine.getPreviewCurrentTime();
      savedPausedRef.current = engine.getSnapshot().paused;
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => jsonRenameDraft(asset.path, doc, { dirty, previewModelPath, previewAnimPath }),
      restore: draft => {
        setDoc(renamedJson(draft));
        setDirty(draft.state.dirty);
        setPreviewModelPath(draft.state.previewModelPath);
        setPreviewAnimPath(draft.state.previewAnimPath);
        onDirtyChange(asset.path, draft.state.dirty);
      },
    },
    onLoadError: (err) => {
      onToast(
        `Load schema failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  const handleSelectPreviewModel = useCallback(
    async (path: string) => {
      setPreviewModelPath(path);
      if (!path) {
        engine.resetPreviewToProceduralMannequin(true);
        return;
      }
      try {
        const model = await engine.loadModel(path);
        engine.mountPreviewCharacter(model, true);
      } catch (err) {
        onToast(
          `Load model failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [engine, onToast],
  );

  const handleSelectPreviewAnim = useCallback(
    async (path: string) => {
      setPreviewAnimPath(path);
      if (!path) {
        previewClipRef.current = null;
        engine.setEditorClip(null);
        return;
      }
      try {
        const clip = await dojoAssetManager.loadAnimation(path);
        previewClipRef.current = clip;
        engine.setEditorClip(clip, true);
      } catch (err) {
        onToast(
          `Load clip failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [engine, onToast],
  );

  const handleAddTrajectoryChannel = useCallback(() => {
    const id = generateMotionId('ch');
    const newCh: TrajectoryChannelDef = {
      id,
      type: 'trajectory',
      label: 'Trajectory',
      weight: 5.0,
      samples: [
        {
          id: generateMotionId('ts'),
          offset: 0.35,
          flags: ['positionXZ', 'facingXZ'],
          weight: 1.0,
          color: '#4da3ff',
        },
      ],
    };
    mutateDoc((prev) => ({ ...prev, channels: [...prev.channels, newCh] }));
    setSelection({ kind: 'channel', channelId: id });
  }, [mutateDoc]);

  const handleAddPoseChannel = useCallback(() => {
    const id = generateMotionId('ch');
    const newCh: PoseChannelDef = {
      id,
      type: 'pose',
      label: 'Pose',
      weight: 1.0,
      inputQueryPose: 'useContinuingPose',
      useCharacterSpaceVelocities: true,
      sampledBones: [
        {
          id: generateMotionId('pb'),
          boneName: 'foot_l',
          flags: ['position', 'velocity'],
          weight: 1.0,
          normalizationGroup: 'feet',
          color: '#22c55e',
        },
      ],
    };
    mutateDoc((prev) => ({ ...prev, channels: [...prev.channels, newCh] }));
    setSelection({ kind: 'channel', channelId: id });
  }, [mutateDoc]);

  const handleAddTrajectorySample = useCallback(
    (channelId: string) => {
      const sampleId = generateMotionId('ts');
      const sample: TrajectorySampleDef = {
        id: sampleId,
        offset: 0.5,
        flags: ['positionXZ', 'facingXZ'],
        weight: 0.6,
        color: '#4da3ff',
      };
      mutateDoc((prev) => ({
        ...prev,
        channels: prev.channels.map((ch) =>
          ch.id === channelId && ch.type === 'trajectory'
            ? { ...ch, samples: [...ch.samples, sample] }
            : ch,
        ),
      }));
      setSelection({ kind: 'traj_sample', channelId, sampleId });
    },
    [mutateDoc],
  );

  const handleAddPoseBone = useCallback(
    (channelId: string) => {
      const boneId = generateMotionId('pb');
      const boneDef: PoseSampledBoneDef = {
        id: boneId,
        boneName: snap.bones.find((b) => b.name === 'hand_r')?.name ?? 'pelvis',
        flags: ['position', 'velocity'],
        weight: 1.0,
        normalizationGroup: '',
        color: '#22c55e',
      };
      mutateDoc((prev) => ({
        ...prev,
        channels: prev.channels.map((ch) =>
          ch.id === channelId && ch.type === 'pose'
            ? { ...ch, sampledBones: [...ch.sampledBones, boneDef] }
            : ch,
        ),
      }));
      setSelection({ kind: 'pose_bone', channelId, boneId });
    },
    [mutateDoc, snap.bones],
  );

  const handleDeleteChannel = useCallback(
    (channelId: string) => {
      mutateDoc((prev) => ({
        ...prev,
        channels: prev.channels.filter((c) => c.id !== channelId),
      }));
      setSelection({ kind: 'schema' });
    },
    [mutateDoc],
  );

  const handleDeleteSample = useCallback(
    (channelId: string, sampleId: string) => {
      mutateDoc((prev) => ({
        ...prev,
        channels: prev.channels.map((ch) =>
          ch.id === channelId && ch.type === 'trajectory'
            ? { ...ch, samples: ch.samples.filter((s) => s.id !== sampleId) }
            : ch,
        ),
      }));
      setSelection({ kind: 'channel', channelId });
    },
    [mutateDoc],
  );

  const handleDeleteBone = useCallback(
    (channelId: string, boneId: string) => {
      mutateDoc((prev) => ({
        ...prev,
        channels: prev.channels.map((ch) =>
          ch.id === channelId && ch.type === 'pose'
            ? {
                ...ch,
                sampledBones: ch.sampledBones.filter((b) => b.id !== boneId),
              }
            : ch,
        ),
      }));
      setSelection({ kind: 'channel', channelId });
    },
    [mutateDoc],
  );

  const renderChannelsPanel = useCallback(() => {
    if (loading || !doc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">
            {loading ? 'Loading...' : 'No schema'}
          </div>
        </div>
      );
    }

    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar" style={{ gap: 4 }}>
          <button
            type="button"
            className="dojo-btn compact"
            style={{ flex: 1 }}
            onClick={handleAddTrajectoryChannel}
          >
            <IconPlus size={10} />
            <span>Trajectory</span>
          </button>
          <button
            type="button"
            className="dojo-btn compact"
            style={{ flex: 1 }}
            onClick={handleAddPoseChannel}
          >
            <IconPlus size={10} />
            <span>Pose</span>
          </button>
        </div>

        <div className="dojo-panel-scroll">
          <button
            type="button"
            className={`dojo-list-item ${selection.kind === 'schema' ? 'selected' : ''}`}
            onClick={() => setSelection({ kind: 'schema' })}
          >
            <span className="dojo-list-item-main">
              <IconSchema size={12} />
              <span>{doc.name}</span>
            </span>
            <span className="dojo-list-item-meta">
              <span className="dojo-pill-badge purple">
                {compiled?.cardinality ?? 0}D
              </span>
            </span>
          </button>

          {doc.channels.map((ch) => {
            const chSelected =
              selection.kind === 'channel' && selection.channelId === ch.id;
            const subDims =
              compiled?.channels
                .filter((c) => c.parentChannelId === ch.id)
                .reduce((a, b) => a + b.cardinality, 0) ?? 0;

            return (
              <React.Fragment key={ch.id}>
                <div
                  className={`dojo-list-item ${chSelected ? 'selected' : ''}`}
                  style={{ paddingLeft: 14 }}
                  onClick={() =>
                    setSelection({ kind: 'channel', channelId: ch.id })
                  }
                >
                  <span className="dojo-list-item-main">
                    {ch.type === 'trajectory' ? (
                      <IconCompass size={11} />
                    ) : (
                      <IconBone size={11} />
                    )}
                    <span>{ch.label}</span>
                  </span>
                  <span className="dojo-list-item-meta">
                    <span>{subDims}D</span>
                    <span>w{ch.weight.toFixed(1)}</span>
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (ch.type === 'trajectory') {
                          handleAddTrajectorySample(ch.id);
                        } else {
                          handleAddPoseBone(ch.id);
                        }
                      }}
                    >
                      <IconPlus size={10} />
                    </button>
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteChannel(ch.id);
                      }}
                    >
                      <IconTrash size={10} />
                    </button>
                  </span>
                </div>

                {ch.type === 'trajectory' &&
                  ch.samples.map((s) => {
                    const sel =
                      selection.kind === 'traj_sample' &&
                      selection.channelId === ch.id &&
                      selection.sampleId === s.id;
                    return (
                      <div
                        key={s.id}
                        className={`dojo-list-item ${sel ? 'selected' : ''}`}
                        style={{ paddingLeft: 28, height: 22 }}
                        onClick={() =>
                          setSelection({
                            kind: 'traj_sample',
                            channelId: ch.id,
                            sampleId: s.id,
                          })
                        }
                      >
                        <span className="dojo-list-item-main">
                          <span
                            className="dojo-mm-color-dot"
                            style={{ background: s.color }}
                          />
                          <span className="dojo-mono" style={{ fontSize: 10.5 }}>
                            {s.offset >= 0 ? '+' : ''}
                            {s.offset.toFixed(2)}s
                          </span>
                        </span>
                        <span className="dojo-list-item-meta">
                          <span>{s.flags.length}f</span>
                          <button
                            type="button"
                            className="dojo-icon-btn sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteSample(ch.id, s.id);
                            }}
                          >
                            <IconTrash size={10} />
                          </button>
                        </span>
                      </div>
                    );
                  })}

                {ch.type === 'pose' &&
                  ch.sampledBones.map((b) => {
                    const sel =
                      selection.kind === 'pose_bone' &&
                      selection.channelId === ch.id &&
                      selection.boneId === b.id;
                    return (
                      <div
                        key={b.id}
                        className={`dojo-list-item ${sel ? 'selected' : ''}`}
                        style={{ paddingLeft: 28, height: 22 }}
                        onClick={() =>
                          setSelection({
                            kind: 'pose_bone',
                            channelId: ch.id,
                            boneId: b.id,
                          })
                        }
                      >
                        <span className="dojo-list-item-main">
                          <span
                            className="dojo-mm-color-dot"
                            style={{ background: b.color }}
                          />
                          <span className="dojo-mono" style={{ fontSize: 10.5 }}>
                            {b.boneName}
                          </span>
                        </span>
                        <span className="dojo-list-item-meta">
                          <span>{b.flags.join(',')}</span>
                          <button
                            type="button"
                            className="dojo-icon-btn sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteBone(ch.id, b.id);
                            }}
                          >
                            <IconTrash size={10} />
                          </button>
                        </span>
                      </div>
                    );
                  })}
              </React.Fragment>
            );
          })}
        </div>
      </div>
    );
  }, [
    loading,
    doc,
    compiled,
    selection,
    handleAddTrajectoryChannel,
    handleAddPoseChannel,
    handleAddTrajectorySample,
    handleAddPoseBone,
    handleDeleteChannel,
    handleDeleteSample,
    handleDeleteBone,
  ]);

  const renderPreviewPanel = useCallback(
    () => (
      <PropertyInspector searchable={false}>
        <PropertyCategory title="Feature Preview">
          <PropertyRow label="Model" description="Preview skeletal mesh.">
            <ObjectPicker
              kind="model"
              value={previewModelPath}
              options={modelOptions}
              placeholder="Mannequin (Default)"
              onChange={(v) => void handleSelectPreviewModel(v)}
            />
          </PropertyRow>

          <PropertyRow
            label="Clip"
            description="Animation clip used to preview extracted schema feature vectors in 3D."
          >
            <ObjectPicker
              kind="anim"
              value={previewAnimPath}
              options={animOptions}
              placeholder="Select Clip"
              onChange={(v) => void handleSelectPreviewAnim(v)}
              onLocate={
                previewAnimPath
                  ? () => {
                      const found = animEntries.find(
                        (a) => a.path === previewAnimPath,
                      );
                      if (found) onOpenAsset(found);
                    }
                  : undefined
              }
            />
          </PropertyRow>

          <PropertyRow label="Playback">
            <div style={{ display: 'flex', gap: 4, width: '100%', alignItems: 'center' }}>
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => engine.togglePause()}
              >
                {snap.paused ? <IconPlay size={11} /> : <IconPause size={11} />}
              </button>
              <div style={{ flex: 1 }}>
                <SpinBox
                  value={snap.currentTime}
                  min={0}
                  max={Math.max(0.01, snap.duration)}
                  step={0.01}
                  precision={2}
                  unit="s"
                  onChange={(v) => engine.seekManualClip(v)}
                />
              </div>
            </div>
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    ),
    [
      previewModelPath,
      previewAnimPath,
      modelOptions,
      animOptions,
      animEntries,
      snap.paused,
      snap.currentTime,
      snap.duration,
      engine,
      handleSelectPreviewModel,
      handleSelectPreviewAnim,
      onOpenAsset,
    ],
  );

  const renderDetailsPanel = useCallback(() => {
    if (loading || !doc || !compiled) {
      return <PropertyInspector emptyText={loading ? 'Loading...' : 'No data'} />;
    }

    if (selection.kind === 'traj_sample') {
      const ch = doc.channels.find(
        (c): c is TrajectoryChannelDef =>
          c.id === selection.channelId && c.type === 'trajectory',
      );
      const sample = ch?.samples.find((s) => s.id === selection.sampleId);
      if (ch && sample) {
        const updateSample = (patch: Partial<TrajectorySampleDef>) => {
          mutateDoc((prev) => ({
            ...prev,
            channels: prev.channels.map((c) =>
              c.id === ch.id && c.type === 'trajectory'
                ? {
                    ...c,
                    samples: c.samples.map((s) =>
                      s.id === sample.id ? { ...s, ...patch } : s,
                    ),
                  }
                : c,
            ),
          }));
        };
        const toggleFlag = (flag: TrajectorySampleFlag) => {
          const has = sample.flags.includes(flag);
          const next = has
            ? sample.flags.filter((f) => f !== flag)
            : [...sample.flags, flag];
          if (next.length > 0) updateSample({ flags: next });
        };

        return (
          <PropertyInspector>
            <PropertyCategory title="Trajectory Sample">
              <PropertyRow
                label="Time Offset"
                fieldPath="sample.offset"
                description="Seconds relative to sample frame (negative = past history, positive = future prediction)."
              >
                <SpinBox
                  value={sample.offset}
                  min={-2.0}
                  max={2.0}
                  step={0.05}
                  precision={2}
                  unit="s"
                  onChange={(v) => updateSample({ offset: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Weight"
                fieldPath="sample.weight"
                description="Sample weight multiplied by parent Trajectory channel weight."
              >
                <SpinBox
                  value={sample.weight}
                  min={0}
                  max={20}
                  step={0.1}
                  precision={2}
                  onChange={(v) => updateSample({ weight: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Features"
                fieldPath="sample.flags"
                description="Feature quantities encoded at this trajectory time offset."
              >
                <div className="dojo-mm-flag-grid">
                  {TRAJ_FLAG_OPTIONS.map((opt) => {
                    const active = sample.flags.includes(opt.flag);
                    return (
                      <button
                        key={opt.flag}
                        type="button"
                        className={`dojo-mm-flag-chip ${active ? 'active' : ''}`}
                        onClick={() => toggleFlag(opt.flag)}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </PropertyRow>

              <PropertyRow
                label="Norm Group"
                fieldPath="sample.normalizationGroup"
                description="Channels sharing a normalization group compute a unified MAD deviation."
              >
                <TextField
                  value={sample.normalizationGroup ?? ''}
                  placeholder="(Auto)"
                  onChange={(v) => updateSample({ normalizationGroup: v })}
                />
              </PropertyRow>

              <PropertyRow label="Debug Color" fieldPath="sample.color">
                <input
                  type="color"
                  value={sample.color}
                  onChange={(e) => updateSample({ color: e.target.value })}
                  style={{
                    width: '100%',
                    height: 20,
                    background: 'var(--gray-sunken)',
                    border: 'none',
                    borderRadius: 3,
                    cursor: 'pointer',
                  }}
                />
              </PropertyRow>
            </PropertyCategory>
          </PropertyInspector>
        );
      }
    }

    if (selection.kind === 'pose_bone') {
      const ch = doc.channels.find(
        (c): c is PoseChannelDef =>
          c.id === selection.channelId && c.type === 'pose',
      );
      const boneDef = ch?.sampledBones.find((b) => b.id === selection.boneId);
      if (ch && boneDef) {
        const updateBone = (patch: Partial<PoseSampledBoneDef>) => {
          mutateDoc((prev) => ({
            ...prev,
            channels: prev.channels.map((c) =>
              c.id === ch.id && c.type === 'pose'
                ? {
                    ...c,
                    sampledBones: c.sampledBones.map((b) =>
                      b.id === boneDef.id ? { ...b, ...patch } : b,
                    ),
                  }
                : c,
            ),
          }));
        };
        const toggleFlag = (flag: PoseBoneFlag) => {
          const has = boneDef.flags.includes(flag);
          const next = has
            ? boneDef.flags.filter((f) => f !== flag)
            : [...boneDef.flags, flag];
          if (next.length > 0) updateBone({ flags: next });
        };

        return (
          <PropertyInspector>
            <PropertyCategory title="Sampled Bone">
              <PropertyRow
                label="Bone"
                fieldPath="bone.boneName"
                description="Target bone name matched loosely against skeleton at index/runtime."
              >
                <ObjectPicker
                  kind="bone"
                  value={boneDef.boneName}
                  options={boneOptions}
                  allowClear={false}
                  onChange={(v) => updateBone({ boneName: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Weight"
                fieldPath="bone.weight"
                description="Bone weight multiplied by parent Pose channel weight."
              >
                <SpinBox
                  value={boneDef.weight}
                  min={0}
                  max={20}
                  step={0.1}
                  precision={2}
                  onChange={(v) => updateBone({ weight: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Features"
                fieldPath="bone.flags"
                description="Bone quantities encoded into the pose feature vector."
              >
                <div className="dojo-mm-flag-grid">
                  {BONE_FLAG_OPTIONS.map((opt) => {
                    const active = boneDef.flags.includes(opt.flag);
                    return (
                      <button
                        key={opt.flag}
                        type="button"
                        className={`dojo-mm-flag-chip ${active ? 'active' : ''}`}
                        onClick={() => toggleFlag(opt.flag)}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </PropertyRow>

              <PropertyRow
                label="Norm Group"
                fieldPath="bone.normalizationGroup"
                description="Shared MAD normalization group (e.g. 'feet' for foot_l and foot_r)."
              >
                <TextField
                  value={boneDef.normalizationGroup ?? ''}
                  placeholder="(Auto)"
                  onChange={(v) => updateBone({ normalizationGroup: v })}
                />
              </PropertyRow>

              <PropertyRow label="Debug Color" fieldPath="bone.color">
                <input
                  type="color"
                  value={boneDef.color}
                  onChange={(e) => updateBone({ color: e.target.value })}
                  style={{
                    width: '100%',
                    height: 20,
                    background: 'var(--gray-sunken)',
                    border: 'none',
                    borderRadius: 3,
                    cursor: 'pointer',
                  }}
                />
              </PropertyRow>
            </PropertyCategory>
          </PropertyInspector>
        );
      }
    }

    if (selection.kind === 'channel') {
      const ch = doc.channels.find((c) => c.id === selection.channelId);
      if (ch) {
        const updateChannel = (patch: Partial<typeof ch>) => {
          mutateDoc((prev) => ({
            ...prev,
            channels: prev.channels.map((c) =>
              c.id === ch.id ? ({ ...c, ...patch } as typeof ch) : c,
            ),
          }));
        };

        return (
          <PropertyInspector>
            <PropertyCategory
              title={
                ch.type === 'trajectory'
                  ? 'Trajectory Channel'
                  : 'Pose Channel'
              }
            >
              <PropertyRow label="Label" fieldPath="channel.label">
                <TextField
                  value={ch.label}
                  onChange={(v) => updateChannel({ label: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Weight"
                fieldPath="channel.weight"
                description="Group weight multiplier applied to all child samples."
              >
                <SpinBox
                  value={ch.weight}
                  min={0}
                  max={50}
                  step={0.25}
                  precision={2}
                  onChange={(v) => updateChannel({ weight: v })}
                />
              </PropertyRow>

              {ch.type === 'pose' && (
                <>
                  <PropertyRow
                    label="Input Query"
                    fieldPath="channel.inputQueryPose"
                    description="UseContinuingPose copies pose features from continuing animation; UseCharacterPose samples live PoseHistory."
                  >
                    <SegmentedControl
                      value={ch.inputQueryPose}
                      options={[
                        { value: 'useContinuingPose', label: 'Continuing' },
                        { value: 'useCharacterPose', label: 'Character' },
                      ]}
                      onChange={(v: PoseSearchInputQueryPose) =>
                        updateChannel({ inputQueryPose: v } as Partial<PoseChannelDef>)
                      }
                    />
                  </PropertyRow>

                  <PropertyRow
                    label="Char Space Vel"
                    fieldPath="channel.useCharacterSpaceVelocities"
                    description="Compute bone velocities in character space (excluding root motion)."
                  >
                    <BoolToggle
                      checked={ch.useCharacterSpaceVelocities}
                      onChange={(v) =>
                        updateChannel({
                          useCharacterSpaceVelocities: v,
                        } as Partial<PoseChannelDef>)
                      }
                    />
                  </PropertyRow>
                </>
              )}
            </PropertyCategory>
          </PropertyInspector>
        );
      }
    }

    // Schema root properties
    return (
      <PropertyInspector>
        <PropertyCategory title="Pose Search Schema">
          <PropertyRow label="Name" fieldPath="schema.name">
            <TextField
              value={doc.name}
              onChange={(v) => mutateDoc((p) => ({ ...p, name: v }))}
            />
          </PropertyRow>

          <PropertyRow
            label="Sample Rate"
            fieldPath="schema.sampleRate"
            description="Offline database sampling rate in Hz (UE default: 30 Hz)."
            defaultValueText="30 Hz"
          >
            <SpinBox
              value={doc.sampleRate}
              min={10}
              max={120}
              step={1}
              precision={0}
              unit="Hz"
              onChange={(v) =>
                mutateDoc((p) => ({ ...p, sampleRate: Math.round(v) }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Preprocessor"
            fieldPath="schema.dataPreprocessor"
            description="Normalize scales features by MAD deviation and normalizes user weights to unit sum."
            defaultValueText="Normalize"
          >
            <SelectField
              value={doc.dataPreprocessor}
              options={[
                { value: 'normalize', label: 'Normalize (MAD + Weights)' },
                {
                  value: 'normalize_with_common_schema',
                  label: 'Normalize With Common Schema (NormSet)',
                },
                {
                  value: 'normalize_only_by_deviation',
                  label: 'Deviation Only',
                },
                { value: 'none', label: 'None (Raw)' },
              ]}
              onChange={(v) =>
                mutateDoc((p) => ({
                  ...p,
                  dataPreprocessor: v as PoseSearchDataPreprocessor,
                }))
              }
            />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Compiled Feature Layout">
          <PropertyRow label="Cardinality" readonly>
            <TelemetryValue value={`${compiled.cardinality} floats`} tone="blue" />
          </PropertyRow>
          <PropertyRow label="Atomic Channels" readonly>
            <TelemetryValue value={compiled.channels.length} />
          </PropertyRow>
          <PropertyRow label="Required Bones" readonly>
            <TelemetryValue
              value={
                compiled.requiredBoneNames.length > 0
                  ? compiled.requiredBoneNames.join(', ')
                  : 'None'
              }
              tone="muted"
            />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [loading, doc, compiled, selection, boneOptions, mutateDoc]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'channels',
        title: 'Channels',
        icon: <IconSchema size={12} />,
        defaultSidebarSide: 'left',
        render: renderChannelsPanel,
      },
      {
        id: 'preview',
        title: 'Preview',
        icon: <IconFilm size={12} />,
        defaultSidebarSide: 'left',
        render: renderPreviewPanel,
      },
      {
        id: 'viewport',
        title: 'Viewport',
        icon: <IconCube size={12} />,
        closable: false,
        minimizable: false,
        dirty,
        render: () => (
          <ViewportPanel
            engine={engine}
            snap={snap}
            mode="schema_editor"
          />
        ),
      },
      {
        id: 'details',
        title: 'Details',
        icon: <IconSliders size={12} />,
        defaultSidebarSide: 'right',
        render: renderDetailsPanel,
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
      engine,
      snap,
      renderChannelsPanel,
      renderPreviewPanel,
      renderDetailsPanel,
      renderContentBrowser,
    ],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const vp = api.addPanel({
      id: 'viewport',
      component: 'slot',
      title: 'Viewport',
    });
    const ch = api.addPanel({
      id: 'channels',
      component: 'slot',
      title: 'Channels',
      position: { referencePanel: vp, direction: 'left' },
      initialWidth: 250,
    });
    api.addPanel({
      id: 'preview',
      component: 'slot',
      title: 'Preview',
      position: { referencePanel: ch, direction: 'below' },
      initialHeight: 160,
    });
    api.addPanel({
      id: 'details',
      component: 'slot',
      title: 'Details',
      position: { referencePanel: vp, direction: 'right' },
      initialWidth: 320,
    });
  }, []);

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            alwaysEnabled: true,
            onSave: handleSave,
            tooltip: 'Save .dschema.json (Cmd/Ctrl + S)',
          }}
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="schema_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
