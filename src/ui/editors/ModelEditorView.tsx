import { ModelMaterialSlots } from './ModelMaterialSlots';
import { jsonRenameDraft, renamedJson } from './assetRenameDraft';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';
import { dojoAssetManager } from '../../engine/assets/DojoAssetManager';
import { DojoAnimClip } from '../../engine/anim/AnimClip';
import { DojoModelMeta, ModelSocketDef } from '../../engine/assets/ModelMeta';
import { DEFAULT_LFP_STYLE_SETTINGS } from '../../engine/render/LFPStyleSettings';
import { generateDanimId } from '../../engine/anim/DanimFormat';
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
  SpinBox,
  TelemetryValue,
  TextField,
  Vec3Input,
} from '../inspector';
import {
  IconBone,
  IconCube,
  IconFilm,
  IconFolder,
  IconPlus,
  IconReset,
  IconSearch,
  IconSliders,
  IconSocket,
  IconTrash,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';

export function ModelEditorView({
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
  const [meta, setMeta] = useState<DojoModelMeta | null>(null);
  const [boneFilter, setBoneFilter] = useState('');
  const [selectedSocketId, setSelectedSocketId] = useState<string | null>(null);
  const [previewAnimPath, setPreviewAnimPath] = useState<string>('');

  const metaRef = useRef<DojoModelMeta | null>(null);
  metaRef.current = meta;
  const previewClipRef = useRef<DojoAnimClip | null>(null);
  const savedPlayTimeRef = useRef(0);
  const savedPausedRef = useRef(false);

  const animEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'animation'),
    [catalog.entries],
  );

  const boneOptions = useMemo<PickerOption[]>(
    () => snap.bones.map((b) => ({ value: b.name, label: b.name })),
    [snap.bones],
  );

  const animOptions = useMemo<PickerOption[]>(
    () => animEntries.map((a) => ({ value: a.path, label: a.name })),
    [animEntries],
  );

  const clothOptions = useMemo<PickerOption[]>(
    () => catalog.entries.filter(e => e.kind === 'cloth').map(e => ({ value: e.path, label: e.name })),
    [catalog.entries],
  );
  const assetsByPath = useMemo(() => new Map(catalog.entries.map(e => [e.path, e])), [catalog.entries]);

  const boneTreeItems = useMemo(() => {
    const depthMap = new Map<number, number>();
    const q = boneFilter.trim().toLowerCase();
    const list: Array<{ index: number; name: string; depth: number }> = [];
    for (const b of snap.bones) {
      const depth =
        b.parentIndex >= 0 ? (depthMap.get(b.parentIndex) ?? 0) + 1 : 0;
      depthMap.set(b.index, depth);
      if (!q || b.name.toLowerCase().includes(q)) {
        list.push({ index: b.index, name: b.name, depth });
      }
    }
    return list;
  }, [snap.bones, boneFilter]);

  const updateMeta = useCallback(
    (updater: (prev: DojoModelMeta) => DojoModelMeta) => {
      setMeta((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        engine.applyPreviewModelMeta(next);
        return next;
      });
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, engine, onDirtyChange],
  );

  const createClothSetup = useCallback(async () => {
    const base = asset.path.replace(/\.(glb|gltf)$/i, '');
    const clothPath = `${base}.dcloth.json`, physicsPath = `${base}.dphysics.json`;
    try {
      for (const [path, document] of [
        [physicsPath, { version: 1, name: `${asset.name} Body`, modelPath: asset.path, colliders: [] }],
        [clothPath, { version: 1, name: `${asset.name} Cloth`, modelPath: asset.path, physicsAsset: physicsPath, surfaces: [] }],
      ] as const) {
        const existing = await dojoAssetManager.readFileText(path);
        if (existing) {
          if (JSON.parse(existing).modelPath !== asset.path) throw Error(`Asset already belongs to another model: ${path}`);
        } else await dojoAssetManager.writeFileJson(path, document);
      }
      updateMeta(prev => ({ ...prev, clothAsset: clothPath }));
      await onCatalogRefresh();
      onToast('Cloth setup created. Save this model to persist its attachment.', 'success');
    } catch (error) { onToast(error instanceof Error ? error.message : String(error), 'error'); }
  }, [asset.path, asset.name, updateMeta, onCatalogRefresh, onToast]);

  const handleSave = useCallback(async () => {
    if (!meta || saving) return;
    setSaving(true);
    try {
      const metaPath = await dojoAssetManager.saveModelMeta(asset.path, meta);
      if (metaRef.current === meta) {
        setDirty(false);
        onDirtyChange(asset.path, false);
      }
      onToast(`Saved ${metaPath}`, 'success');
      await onCatalogRefresh();
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.path, meta, saving, onDirtyChange, onCatalogRefresh, onToast]);

  const loadedModelRef = useRef<Awaited<ReturnType<typeof engine.loadModel>> | null>(null);
  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'model_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      previewClipRef.current = null;
      setPreviewAnimPath('');
      const loaded = await engine.loadModel(asset.path);
      if (signal.cancelled) return;
      loadedModelRef.current = loaded;
      if (loaded.meta) {
        setMeta(loaded.meta);
        setSelectedSocketId(loaded.meta.sockets[0]?.id ?? null);
      }
      setDirty(false);
      onDirtyChange(asset.path, false);
    },
    onActivate: async (ctx, signal) => {
      if (ctx.resumed) return;
      if (ctx.isInitialActivation) {
        if (loadedModelRef.current) engine.mountPreviewCharacter(loadedModelRef.current, false);
        engine.setEditorClip(null);
        engine.setDebugFlags({ showSockets: true });
      } else {
        if (engine.getPreviewAssetPath() !== asset.path) {
          const loaded = await engine.loadModel(asset.path);
          if (signal.cancelled) return;
          engine.mountPreviewCharacter(loaded, false);
        }
        if (metaRef.current) {
          engine.applyPreviewModelMeta(metaRef.current);
        }
        if (previewClipRef.current) {
          engine.setEditorClip(previewClipRef.current, !savedPausedRef.current);
          engine.seekEditorClip(savedPlayTimeRef.current, savedPausedRef.current);
        } else {
          engine.setEditorClip(null);
        }
      }
      if (!ctx.restoredCamera) {
        engine.resetPreviewCamera();
      }
    },
    onDeactivate: () => {
      savedPlayTimeRef.current = engine.getPreviewCurrentTime();
      savedPausedRef.current = engine.getSnapshot().paused;
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => jsonRenameDraft(asset.path.replace(/\.(glb|gltf)$/i, '.dmesh.json'), meta, { dirty, selectedSocketId, boneFilter }),
      restore: draft => {
        const restored = renamedJson(draft);
        setMeta(restored);
        metaRef.current = restored;
        if (restored) engine.applyPreviewModelMeta(restored);
        setDirty(draft.state.dirty);
        setSelectedSocketId(draft.state.selectedSocketId);
        setBoneFilter(draft.state.boneFilter);
        onDirtyChange(asset.path, draft.state.dirty);
      },
    },
    onLoadError: (err) => {
      onToast(
        `Load failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  const handleSelectPreviewAnim = useCallback(
    async (animPath: string) => {
      setPreviewAnimPath(animPath);
      if (!animPath) {
        previewClipRef.current = null;
        engine.setEditorClip(null);
        return;
      }
      try {
        const clip = await dojoAssetManager.loadAnimation(animPath);
        previewClipRef.current = clip;
        engine.setEditorClip(clip, true);
      } catch (err) {
        onToast(
          `Load animation failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [engine, onToast],
  );

  const handleAddSocket = useCallback(() => {
    if (!meta) return;
    const defaultBone =
      snap.highlightedBoneName ||
      snap.bones.find((b) => b.name.toLowerCase() === 'hand_r')?.name ||
      meta.pelvisBone ||
      snap.bones[0]?.name ||
      'root';
    const id = generateDanimId('sock');
    const newSock: ModelSocketDef = {
      id,
      name: `socket_${meta.sockets.length + 1}`,
      boneName: defaultBone,
      position: [0, 0, 0.1],
      rotationEulerDeg: [0, 0, 0],
      scale: [1, 1, 1],
    };
    updateMeta((prev) => ({ ...prev, sockets: [...prev.sockets, newSock] }));
    setSelectedSocketId(id);
  }, [meta, snap.highlightedBoneName, snap.bones, updateMeta]);

  const handleDeleteSocket = useCallback(
    (id: string) => {
      updateMeta((prev) => ({
        ...prev,
        sockets: prev.sockets.filter((s) => s.id !== id),
      }));
      setSelectedSocketId((cur) => (cur === id ? null : cur));
    },
    [updateMeta],
  );

  const selectedSocket =
    meta?.sockets.find((s) => s.id === selectedSocketId) ?? null;

  const updateSelectedSocket = useCallback(
    (patch: Partial<ModelSocketDef>) => {
      if (!selectedSocketId) return;
      updateMeta((prev) => ({
        ...prev,
        sockets: prev.sockets.map((s) =>
          s.id === selectedSocketId ? { ...s, ...patch } : s,
        ),
      }));
    },
    [selectedSocketId, updateMeta],
  );

  const totalVerts = snap.meshSummaries.reduce((a, m) => a + m.vertices, 0);
  const totalTris = snap.meshSummaries.reduce((a, m) => a + m.triangles, 0);

  const renderSkeletonPanel = useCallback(
    () => (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar">
          <div className="dojo-inspector-search">
            <IconSearch size={12} />
            <input
              type="text"
              placeholder={`Search ${snap.boneCount} bones...`}
              value={boneFilter}
              onChange={(e) => setBoneFilter(e.target.value)}
            />
          </div>
          {snap.highlightedBoneName && (
            <RichTooltip simpleText="Clear Selection">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => engine.setHighlightedBone(null)}
              >
                <IconReset size={11} />
              </button>
            </RichTooltip>
          )}
        </div>

        <div className="dojo-panel-scroll">
          {boneTreeItems.map((b) => {
            const selected = snap.highlightedBoneName === b.name;
            return (
              <button
                key={b.index}
                type="button"
                className={`dojo-list-item ${selected ? 'selected' : ''}`}
                style={{
                  paddingLeft: 8 + Math.min(b.depth, 10) * 10,
                  height: 22,
                }}
                onClick={() =>
                  engine.setHighlightedBone(selected ? null : b.name)
                }
              >
                <span className="dojo-list-item-main">
                  <IconBone size={11} />
                  <span className="dojo-mono" style={{ fontSize: 10.5 }}>
                    {b.name}
                  </span>
                </span>
                <span className="dojo-list-item-meta">#{b.index}</span>
              </button>
            );
          })}
        </div>
      </div>
    ),
    [boneTreeItems, boneFilter, snap.boneCount, snap.highlightedBoneName, engine],
  );

  const renderPreviewPanel = useCallback(() => {
    const report = snap.activeClipMatchReport;
    const ratio =
      report && report.totalTrackCount > 0
        ? report.matchedCount / report.totalTrackCount
        : 1;

    return (
      <PropertyInspector searchable={false}>
        <PropertyCategory title="Animation Preview">
          <PropertyRow
            label="Clip"
            description="Preview an animation asset on this skeletal mesh."
          >
            <ObjectPicker
              kind="anim"
              value={previewAnimPath}
              options={animOptions}
              placeholder="Bind Pose"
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

          {report && (
            <PropertyRow
              label="Bone Match"
              description="Tracks matched to skeleton bones by name."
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
              </div>
            </PropertyRow>
          )}
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [
    snap.activeClipMatchReport,
    previewAnimPath,
    animOptions,
    animEntries,
    handleSelectPreviewAnim,
    onOpenAsset,
  ]);

  const renderDetailsPanel = useCallback(() => {
    if (loading || !meta) {
      return (
        <PropertyInspector emptyText={loading ? 'Loading...' : 'No metadata'} />
      );
    }

    const override = meta.lfpStyleOverride ?? {};
    const d = DEFAULT_LFP_STYLE_SETTINGS;
    const effectiveLfp = { ...d, ...override };

    return (
      <PropertyInspector>
        <PropertyCategory title="Asset" defaultOpen={false}>
          <PropertyRow label="Path" readonly>
            <TelemetryValue value={`assets/${asset.path}`} tone="muted" />
          </PropertyRow>
          <PropertyRow label="Bones" readonly>
            <TelemetryValue value={snap.boneCount} tone="blue" />
          </PropertyRow>
          <PropertyRow label="Vertices / Tris" readonly>
            <TelemetryValue
              value={`${totalVerts.toLocaleString()} / ${totalTris.toLocaleString()}`}
            />
          </PropertyRow>
          <PropertyRow label="Materials" readonly>
            <TelemetryValue value={snap.materialNames.length} />
          </PropertyRow>
        </PropertyCategory>

        {asset.ext === '.glb' && <ModelMaterialSlots asset={asset} catalog={catalog} names={snap.materialNames} slots={meta.materialSlots}
          onOpenAsset={onOpenAsset} onCatalogRefresh={onCatalogRefresh} onToast={onToast}
          bind={(name, path) => updateMeta(prev => {
            const materialSlots = { ...prev.materialSlots };
            if (path) materialSlots[name] = path; else delete materialSlots[name];
            return { ...prev, materialSlots };
          })} />}
        <PropertyCategory title="Cloth & Body Collision">
          <PropertyRow label="Cloth Asset" description="Shared proxy simulation for cloth and hair; save the model to attach it in PIE and native builds.">
            <ObjectPicker value={meta.clothAsset ?? ''} options={clothOptions}
              onChange={clothAsset => updateMeta(prev => ({ ...prev, clothAsset: clothAsset || undefined }))}
              onLocate={() => { const entry = assetsByPath.get(meta.clothAsset ?? ''); if (entry) onOpenAsset(entry); }} />
          </PropertyRow>
          <button className="dojo-btn compact" onClick={() => void createClothSetup()}>Create Cloth Setup</button>
        </PropertyCategory>

        <PropertyCategory title="Rig & Foot IK">
          <PropertyRow
            label="Root Bone"
            fieldPath="meta.rootBone"
            description="Root bone used for root motion extraction."
          >
            <ObjectPicker
              kind="bone"
              value={meta.rootBone}
              options={boneOptions}
              allowClear={false}
              onChange={(v) => updateMeta((p) => ({ ...p, rootBone: v }))}
            />
          </PropertyRow>

          <PropertyRow
            label="Pelvis Bone"
            fieldPath="meta.pelvisBone"
            description="Pelvis/hips bone driven by vertical root and IK offset."
          >
            <ObjectPicker
              kind="bone"
              value={meta.pelvisBone}
              options={boneOptions}
              allowClear={false}
              onChange={(v) => updateMeta((p) => ({ ...p, pelvisBone: v }))}
            />
          </PropertyRow>

          <PropertyRow
            label="Foot IK"
            fieldPath="meta.ik.enabled"
            description="Enable two-bone foot ground adaptation for this rig."
            defaultValueText="True"
          >
            <BoolToggle
              checked={meta.ik.enabled}
              onChange={(v) =>
                updateMeta((p) => ({ ...p, ik: { ...p.ik, enabled: v } }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Sole Height"
            fieldPath="meta.ik.soleHeight"
            description="Vertical distance from ankle joint to foot sole contact plane."
            defaultValueText="0.075 m"
            isModified={Math.abs(meta.ik.soleHeight - 0.075) > 0.0005}
            onReset={() =>
              updateMeta((p) => ({ ...p, ik: { ...p.ik, soleHeight: 0.075 } }))
            }
          >
            <SpinBox
              value={meta.ik.soleHeight}
              min={0}
              max={0.3}
              step={0.002}
              precision={3}
              unit="m"
              onChange={(v) =>
                updateMeta((p) => ({ ...p, ik: { ...p.ik, soleHeight: v } }))
              }
            />
          </PropertyRow>

          {(['leftLeg', 'rightLeg'] as const).map((legKey) => {
            const labelPrefix = legKey === 'leftLeg' ? 'L' : 'R';
            const leg = meta.ik[legKey];
            return (
              <React.Fragment key={legKey}>
                {(['upper', 'mid', 'end'] as const).map((slot) => (
                  <PropertyRow
                    key={`${legKey}.${slot}`}
                    label={`${labelPrefix} ${slot[0].toUpperCase()}${slot.slice(1)}`}
                    fieldPath={`meta.ik.${legKey}.${slot}`}
                    description={`${legKey === 'leftLeg' ? 'Left' : 'Right'} leg ${slot} IK bone.`}
                    indent={1}
                  >
                    <ObjectPicker
                      kind="bone"
                      value={leg[slot]}
                      options={boneOptions}
                      placeholder="Unassigned"
                      onChange={(v) =>
                        updateMeta((p) => ({
                          ...p,
                          ik: {
                            ...p.ik,
                            [legKey]: { ...p.ik[legKey], [slot]: v },
                          },
                        }))
                      }
                    />
                  </PropertyRow>
                ))}
              </React.Fragment>
            );
          })}
        </PropertyCategory>

        <PropertyCategory
          title={`Sockets (${meta.sockets.length})`}
          actions={
            <RichTooltip simpleText="Add Socket">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={handleAddSocket}
              >
                <IconPlus size={12} />
              </button>
            </RichTooltip>
          }
        >
          {meta.sockets.length > 0 && (
            <div style={{ padding: '4px 6px', display: 'flex', flexDirection: 'column', gap: 2 }}>
              {meta.sockets.map((sock) => {
                const active = sock.id === selectedSocketId;
                return (
                  <div
                    key={sock.id}
                    className={`dojo-list-item ${active ? 'selected' : ''}`}
                    style={{ height: 24 }}
                    onClick={() => setSelectedSocketId(sock.id)}
                  >
                    <span className="dojo-list-item-main">
                      <IconSocket size={11} />
                      <span>{sock.name}</span>
                    </span>
                    <span className="dojo-list-item-meta">
                      <span>{sock.boneName}</span>
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteSocket(sock.id);
                        }}
                      >
                        <IconTrash size={10} />
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {selectedSocket && (
            <>
              <PropertyRow
                label="Name"
                fieldPath="socket.name"
                description="Unique socket identifier referenced by VFX and Hitbox notifies."
              >
                <TextField
                  value={selectedSocket.name}
                  onChange={(v) => updateSelectedSocket({ name: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Parent Bone"
                fieldPath="socket.boneName"
                description="Bone to which this socket is attached."
              >
                <ObjectPicker
                  kind="bone"
                  value={selectedSocket.boneName}
                  options={boneOptions}
                  allowClear={false}
                  onChange={(v) => updateSelectedSocket({ boneName: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Location"
                fieldPath="socket.position"
                description="Local offset relative to parent bone (meters)."
                defaultValueText="0, 0, 0"
                isModified={selectedSocket.position.some((v) => Math.abs(v) > 1e-4)}
                onReset={() => updateSelectedSocket({ position: [0, 0, 0] })}
              >
                <Vec3Input
                  value={selectedSocket.position}
                  step={0.005}
                  precision={3}
                  onChange={(v) => updateSelectedSocket({ position: v })}
                />
              </PropertyRow>

              <PropertyRow
                label="Rotation"
                fieldPath="socket.rotationEulerDeg"
                description="Local Euler rotation in degrees."
                defaultValueText="0, 0, 0"
                isModified={selectedSocket.rotationEulerDeg.some(
                  (v) => Math.abs(v) > 1e-3,
                )}
                onReset={() =>
                  updateSelectedSocket({ rotationEulerDeg: [0, 0, 0] })
                }
              >
                <Vec3Input
                  value={selectedSocket.rotationEulerDeg}
                  step={1}
                  precision={1}
                  onChange={(v) =>
                    updateSelectedSocket({ rotationEulerDeg: v })
                  }
                />
              </PropertyRow>

              <PropertyRow
                label="Scale"
                fieldPath="socket.scale"
                description="Local scale multiplier."
                defaultValueText="1, 1, 1"
                isModified={selectedSocket.scale.some(
                  (v) => Math.abs(v - 1) > 1e-3,
                )}
                onReset={() => updateSelectedSocket({ scale: [1, 1, 1] })}
              >
                <Vec3Input
                  value={selectedSocket.scale}
                  step={0.05}
                  precision={2}
                  onChange={(v) => updateSelectedSocket({ scale: v })}
                />
              </PropertyRow>
            </>
          )}
        </PropertyCategory>

        <PropertyCategory
          title="Shading Override"
          defaultOpen={false}
          actions={
            meta.lfpStyleOverride ? (
              <RichTooltip simpleText="Clear Shading Override">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={() =>
                    updateMeta((p) => ({ ...p, lfpStyleOverride: undefined }))
                  }
                >
                  <IconReset size={11} />
                </button>
              </RichTooltip>
            ) : undefined
          }
        >
          <PropertyRow
            label="Shadow Offset"
            fieldPath="lfpStyleOverride.customData0"
            description="Per-model override for stylized terminator offset."
            defaultValueText={d.customData0.toFixed(2)}
            isModified={override.customData0 !== undefined}
            onReset={() =>
              updateMeta((p) => {
                const next = { ...(p.lfpStyleOverride ?? {}) };
                delete next.customData0;
                return { ...p, lfpStyleOverride: next };
              })
            }
          >
            <SpinBox
              value={effectiveLfp.customData0}
              min={0}
              max={1}
              step={0.01}
              precision={2}
              onChange={(v) =>
                updateMeta((p) => ({
                  ...p,
                  lfpStyleOverride: {
                    ...(p.lfpStyleOverride ?? {}),
                    customData0: v,
                  },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Roughness"
            fieldPath="lfpStyleOverride.roughnessOverride"
            description="Per-model roughness override for terminator transition width."
            defaultValueText="Material"
            isModified={
              override.roughnessOverride !== undefined &&
              override.roughnessOverride >= 0
            }
            onReset={() =>
              updateMeta((p) => {
                const next = { ...(p.lfpStyleOverride ?? {}) };
                delete next.roughnessOverride;
                return { ...p, lfpStyleOverride: next };
              })
            }
          >
            <SpinBox
              value={
                effectiveLfp.roughnessOverride < 0
                  ? 0.6
                  : effectiveLfp.roughnessOverride
              }
              min={0.48}
              max={1.0}
              step={0.01}
              precision={2}
              onChange={(v) =>
                updateMeta((p) => ({
                  ...p,
                  lfpStyleOverride: {
                    ...(p.lfpStyleOverride ?? {}),
                    roughnessOverride: v,
                  },
                }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Shadow Feather"
            fieldPath="lfpStyleOverride.shadowFeather"
            description="Per-model cast shadow edge softness."
            defaultValueText={d.shadowFeather.toFixed(3)}
            isModified={override.shadowFeather !== undefined}
            onReset={() =>
              updateMeta((p) => {
                const next = { ...(p.lfpStyleOverride ?? {}) };
                delete next.shadowFeather;
                return { ...p, lfpStyleOverride: next };
              })
            }
          >
            <SpinBox
              value={effectiveLfp.shadowFeather}
              min={0}
              max={0.45}
              step={0.005}
              precision={3}
              onChange={(v) =>
                updateMeta((p) => ({
                  ...p,
                  lfpStyleOverride: {
                    ...(p.lfpStyleOverride ?? {}),
                    shadowFeather: v,
                  },
                }))
              }
            />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [
    loading,
    meta,
    asset.path,
    snap.boneCount,
    snap.materialNames.length,
    totalVerts,
    totalTris,
    boneOptions,
    selectedSocketId,
    selectedSocket,
    handleAddSocket,
    handleDeleteSocket,
    updateMeta,
    updateSelectedSocket,
    clothOptions, assetsByPath, onOpenAsset, createClothSetup, asset, catalog, snap.materialNames, onCatalogRefresh, onToast,
  ]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'skeleton',
        title: 'Skeleton',
        icon: <IconBone size={12} />,
        defaultSidebarSide: 'left',
        render: renderSkeletonPanel,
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
            mode="model_editor"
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
      renderSkeletonPanel,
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
    const skel = api.addPanel({
      id: 'skeleton',
      component: 'slot',
      title: 'Skeleton',
      position: { referencePanel: vp, direction: 'left' },
      initialWidth: 230,
    });
    api.addPanel({
      id: 'preview',
      component: 'slot',
      title: 'Preview',
      position: { referencePanel: skel, direction: 'below' },
      initialHeight: 150,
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
            tooltip: 'Save model defaults (Cmd/Ctrl + S)',
          }}
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="model_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
