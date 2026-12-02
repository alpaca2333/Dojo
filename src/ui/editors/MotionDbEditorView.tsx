import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import { AssetEditorProps } from './types';
import { dojoAssetManager } from '../../engine/assets/DojoAssetManager';
import { DojoAnimClip } from '../../engine/anim/AnimClip';
import {
  PoseSearchDatabaseAssetEntry,
  PoseSearchDatabaseDoc,
  PoseSearchIndex,
  PoseSearchMode,
  PoseSearchSchemaDoc,
  buildPoseSearchIndex,
  compilePoseSearchSchema,
  createDefaultPoseSearchSchema,
  drawFeatureVectorDebug,
  generateMotionId,
} from '../../engine/motionmatching';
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
  SpinBox,
  TelemetryValue,
  TextField,
} from '../inspector';
import {
  IconActivity,
  IconCube,
  IconDatabase,
  IconFilm,
  IconFolder,
  IconPause,
  IconPlay,
  IconRefresh,
  IconSave,
  IconSliders,
  IconTrash,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';

export function MotionDbEditorView({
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
  const [loading, setLoading] = useState(true);
  const [building, setBuilding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const [dbDoc, setDbDoc] = useState<PoseSearchDatabaseDoc | null>(null);
  const [schemaDoc, setSchemaDoc] = useState<PoseSearchSchemaDoc | null>(null);
  const [index, setIndex] = useState<PoseSearchIndex | null>(null);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [selectedPoseIdx, setSelectedPoseIdx] = useState<number>(0);
  const [poseFilterClip, setPoseFilterClip] = useState<string>('');
  const [addClipPath, setAddClipPath] = useState<string>('');

  const indexRef = useRef<PoseSearchIndex | null>(null);
  indexRef.current = index;
  const selectedPoseRef = useRef(selectedPoseIdx);
  selectedPoseRef.current = selectedPoseIdx;

  const schemaEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'pose_schema'),
    [catalog.entries],
  );
  const modelEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'model'),
    [catalog.entries],
  );
  const animEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'animation'),
    [catalog.entries],
  );

  const schemaOptions = useMemo<PickerOption[]>(
    () => schemaEntries.map((s) => ({ value: s.path, label: s.name })),
    [schemaEntries],
  );
  const modelOptions = useMemo<PickerOption[]>(
    () => modelEntries.map((m) => ({ value: m.path, label: m.name })),
    [modelEntries],
  );
  const animOptions = useMemo<PickerOption[]>(
    () => animEntries.map((a) => ({ value: a.path, label: a.name })),
    [animEntries],
  );

  const rebuildIndexFromDoc = useCallback(
    async (nextDb: PoseSearchDatabaseDoc, overrideSchema?: PoseSearchSchemaDoc) => {
      const skel = engine.getPreviewSkeleton();
      if (!skel) return null;
      setBuilding(true);
      try {
        let sDoc = overrideSchema;
        if (!sDoc) {
          try {
            sDoc = nextDb.schemaPath
              ? await dojoAssetManager.loadPoseSchema(nextDb.schemaPath)
              : createDefaultPoseSearchSchema();
          } catch {
            sDoc = createDefaultPoseSearchSchema();
          }
        }
        setSchemaDoc(sDoc);
        const compiled = compilePoseSearchSchema(sDoc);

        const uniquePaths = Array.from(
          new Set(
            nextDb.assets
              .filter((a) => a.enabled && a.animPath)
              .map((a) => a.animPath),
          ),
        );
        const clipsByPath = new Map<string, DojoAnimClip>();
        await Promise.all(
          uniquePaths.map(async (p) => {
            try {
              const clip = await dojoAssetManager.loadAnimation(p);
              clipsByPath.set(p, clip);
            } catch {
              // ignore missing clips
            }
          }),
        );

        const built = buildPoseSearchIndex(nextDb, compiled, skel, clipsByPath);
        setIndex(built);

        // Preview first pose if available
        if (built.numPoses > 0) {
          const clampPose = Math.min(selectedPoseRef.current, built.numPoses - 1);
          const meta = built.poseMetadata[clampPose];
          const clip = built.clipsByAnimPath.get(meta.animPath) ?? null;
          setSelectedPoseIdx(clampPose);
          if (clip) {
            engine.setEditorClip(clip, false);
            engine.seekManualClip(meta.time);
          }
        } else {
          engine.setEditorClip(null);
        }
        return built;
      } finally {
        setBuilding(false);
      }
    },
    [engine],
  );

  // Initial load of .dmm.json
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;

    const load = async () => {
      setLoading(true);
      try {
        engine.setWorkspaceMode('motion_db_editor');
        const loadedDb = await dojoAssetManager.loadMotionDatabase(asset.path);
        if (cancelled) return;

        if (loadedDb.previewModelPath) {
          try {
            const model = await dojoAssetManager.loadModel(
              loadedDb.previewModelPath,
            );
            if (!cancelled) engine.mountPreviewCharacter(model, false);
          } catch {
            engine.resetPreviewToProceduralMannequin(false);
          }
        } else {
          engine.resetPreviewToProceduralMannequin(false);
        }
        engine.resetPreviewCamera(4.6, 0.38);

        setDbDoc(loadedDb);
        setSelectedAssetId(loadedDb.assets[0]?.id ?? null);
        setDirty(false);
        onDirtyChange(asset.path, false);

        await rebuildIndexFromDoc(loadedDb);
      } catch (err) {
        if (!cancelled) {
          onToast(
            `Load database failed: ${err instanceof Error ? err.message : String(err)}`,
            'error',
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
      engine.setPreviewCustomDebugOverlay(null);
    };
  }, [asset.path, isActive, engine, onDirtyChange, onToast, rebuildIndexFromDoc]);

  // Attach 3D Indexed Pose Feature Overlay to AssetPreviewScene
  useEffect(() => {
    if (!isActive) return;
    engine.setPreviewCustomDebugOverlay(
      (debugDraw, rootPos, rootQuat, activeClip, currentTime) => {
        const idx = indexRef.current;
        if (!idx || idx.numPoses === 0) return;

        let poseIdx = selectedPoseRef.current;
        if (activeClip?.assetPath) {
          const found = idx.findPoseIndexForClipTime(
            activeClip.assetPath,
            currentTime,
          );
          if (found >= 0) poseIdx = found;
        }
        if (poseIdx < 0 || poseIdx >= idx.numPoses) return;

        const vec = idx.getPoseVectorSlice(poseIdx);
        drawFeatureVectorDebug(debugDraw, idx.schema, vec, rootPos, rootQuat, {
          drawTrajectory: true,
          drawPoseBones: true,
          heightOffset: 0.04,
        });
      },
    );
    return () => {
      engine.setPreviewCustomDebugOverlay(null);
    };
  }, [isActive, engine]);

  const mutateDb = useCallback(
    (updater: (prev: PoseSearchDatabaseDoc) => PoseSearchDatabaseDoc) => {
      setDbDoc((prev) => (prev ? updater(prev) : prev));
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange],
  );

  const handleRebuild = useCallback(async () => {
    if (!dbDoc) return;
    const built = await rebuildIndexFromDoc(dbDoc);
    if (built) {
      onToast(
        `Built index: ${built.stats.totalPoses} poses (${built.stats.buildTimeMs.toFixed(1)} ms)`,
        'success',
      );
    }
  }, [dbDoc, rebuildIndexFromDoc, onToast]);

  const handleSave = useCallback(async () => {
    if (!dbDoc || saving) return;
    setSaving(true);
    try {
      await dojoAssetManager.saveMotionDatabase(asset.path, dbDoc);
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
  }, [asset.path, dbDoc, saving, onDirtyChange, onCatalogRefresh, onToast]);

  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, handleSave]);

  const handleSelectPose = useCallback(
    (poseIdx: number) => {
      if (!index || poseIdx < 0 || poseIdx >= index.numPoses) return;
      setSelectedPoseIdx(poseIdx);
      const meta = index.poseMetadata[poseIdx];
      const clip = index.clipsByAnimPath.get(meta.animPath);
      if (clip) {
        engine.setEditorClip(clip, false);
        engine.seekManualClip(meta.time);
      }
    },
    [index, engine],
  );

  const handleAddClip = useCallback(
    (animPath: string) => {
      if (!animPath || !dbDoc) return;
      if (dbDoc.assets.some((a) => a.animPath === animPath)) {
        onToast('Clip already in database', 'info');
        return;
      }
      const id = generateMotionId('dba');
      const entry: PoseSearchDatabaseAssetEntry = {
        id,
        animPath,
        enabled: true,
        disableReselection: false,
        samplingRange: [0, 0],
        costBias: 0,
      };
      const nextDb: PoseSearchDatabaseDoc = {
        ...dbDoc,
        assets: [...dbDoc.assets, entry],
      };
      setDbDoc(nextDb);
      setSelectedAssetId(id);
      setAddClipPath('');
      setDirty(true);
      onDirtyChange(asset.path, true);
      void rebuildIndexFromDoc(nextDb);
    },
    [dbDoc, asset.path, onDirtyChange, onToast, rebuildIndexFromDoc],
  );

  const handleRemoveClip = useCallback(
    (entryId: string) => {
      if (!dbDoc) return;
      const nextDb: PoseSearchDatabaseDoc = {
        ...dbDoc,
        assets: dbDoc.assets.filter((a) => a.id !== entryId),
      };
      setDbDoc(nextDb);
      if (selectedAssetId === entryId) {
        setSelectedAssetId(nextDb.assets[0]?.id ?? null);
      }
      setDirty(true);
      onDirtyChange(asset.path, true);
      void rebuildIndexFromDoc(nextDb);
    },
    [dbDoc, selectedAssetId, asset.path, onDirtyChange, rebuildIndexFromDoc],
  );

  const handleChangePreviewModel = useCallback(
    async (modelPath: string) => {
      mutateDb((p) => ({ ...p, previewModelPath: modelPath }));
      if (!modelPath) {
        engine.resetPreviewToProceduralMannequin(true);
      } else {
        try {
          const m = await dojoAssetManager.loadModel(modelPath);
          engine.mountPreviewCharacter(m, true);
        } catch (err) {
          onToast(
            `Model load failed: ${err instanceof Error ? err.message : String(err)}`,
            'error',
          );
        }
      }
      if (dbDoc) {
        void rebuildIndexFromDoc({ ...dbDoc, previewModelPath: modelPath });
      }
    },
    [dbDoc, engine, mutateDb, onToast, rebuildIndexFromDoc],
  );

  const selectedAssetEntry = useMemo(
    () => dbDoc?.assets.find((a) => a.id === selectedAssetId) ?? null,
    [dbDoc, selectedAssetId],
  );

  const visiblePoses = useMemo(() => {
    if (!index) return [];
    if (!poseFilterClip) return index.poseMetadata;
    return index.poseMetadata.filter((p) => p.animPath === poseFilterClip);
  }, [index, poseFilterClip]);

  const renderAssetsPanel = useCallback(() => {
    if (loading || !dbDoc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">
            {loading ? 'Loading...' : 'No database'}
          </div>
        </div>
      );
    }

    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar" style={{ gap: 4 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <ObjectPicker
              kind="anim"
              value={addClipPath}
              options={animOptions}
              placeholder="Add Animation..."
              onChange={(v) => {
                setAddClipPath(v);
                if (v) handleAddClip(v);
              }}
            />
          </div>
        </div>

        <div className="dojo-panel-scroll">
          {dbDoc.assets.map((entry) => {
            const active = entry.id === selectedAssetId;
            const indexedAsset = index?.assets.find(
              (a) => a.animPath === entry.animPath,
            );
            const shortName =
              entry.animPath.split('/').pop()?.replace(/\.danim$/i, '') ??
              entry.animPath;
            return (
              <div
                key={entry.id}
                className={`dojo-list-item ${active ? 'selected' : ''}`}
                style={{ opacity: entry.enabled ? 1 : 0.45 }}
                onClick={() => {
                  setSelectedAssetId(entry.id);
                  if (indexedAsset) {
                    handleSelectPose(indexedAsset.firstPoseIdx);
                  }
                }}
              >
                <span className="dojo-list-item-main">
                  <input
                    type="checkbox"
                    checked={entry.enabled}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const nextDb: PoseSearchDatabaseDoc = {
                        ...dbDoc,
                        assets: dbDoc.assets.map((a) =>
                          a.id === entry.id
                            ? { ...a, enabled: e.target.checked }
                            : a,
                        ),
                      };
                      setDbDoc(nextDb);
                      setDirty(true);
                      onDirtyChange(asset.path, true);
                      void rebuildIndexFromDoc(nextDb);
                    }}
                  />
                  <IconFilm size={11} />
                  <span>{shortName}</span>
                </span>
                <span className="dojo-list-item-meta">
                  {indexedAsset && (
                    <span className="dojo-pill-badge">
                      {indexedAsset.poseCount}p
                    </span>
                  )}
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemoveClip(entry.id);
                    }}
                  >
                    <IconTrash size={10} />
                  </button>
                </span>
              </div>
            );
          })}
          {dbDoc.assets.length === 0 && (
            <div className="dojo-inspector-empty">
              Add .danim clips above to populate database
            </div>
          )}
        </div>
      </div>
    );
  }, [
    loading,
    dbDoc,
    addClipPath,
    animOptions,
    selectedAssetId,
    index,
    asset.path,
    onDirtyChange,
    handleAddClip,
    handleRemoveClip,
    handleSelectPose,
    rebuildIndexFromDoc,
  ]);

  const renderStatsPanel = useCallback(() => {
    const st = index?.stats;
    return (
      <PropertyInspector searchable={false}>
        <PropertyCategory
          title="Index Statistics"
          actions={
            <RichTooltip simpleText="Rebuild Pose Search Index">
              <button
                type="button"
                className="dojo-icon-btn sm"
                disabled={building}
                onClick={() => void handleRebuild()}
              >
                <IconRefresh size={11} />
              </button>
            </RichTooltip>
          }
        >
          <PropertyRow label="Total Poses" readonly>
            <TelemetryValue value={st?.totalPoses ?? 0} tone="blue" />
          </PropertyRow>
          <PropertyRow label="Active Clips" readonly>
            <TelemetryValue
              value={`${st?.activeAssets ?? 0} / ${st?.totalAssets ?? 0}`}
            />
          </PropertyRow>
          <PropertyRow label="Cardinality" readonly>
            <TelemetryValue value={`${st?.cardinality ?? 0}D`} />
          </PropertyRow>
          <PropertyRow label="PCA Variance" readonly>
            <TelemetryValue
              value={
                st
                  ? `${(st.pcaExplainedVariance * 100).toFixed(1)}% (${st.pcaComponents} PC)`
                  : '-'
              }
              tone={
                (st?.pcaExplainedVariance ?? 0) >= 0.8 ? 'green' : 'yellow'
              }
            />
          </PropertyRow>
          <PropertyRow label="Avg / Max Speed" readonly>
            <TelemetryValue
              value={
                st
                  ? `${st.averageSpeed.toFixed(2)} / ${st.maxSpeed.toFixed(2)} m/s`
                  : '-'
              }
            />
          </PropertyRow>
          <PropertyRow label="Memory / Build" readonly>
            <TelemetryValue
              value={
                st
                  ? `${(st.memoryBytes / 1024).toFixed(1)} KB · ${st.buildTimeMs.toFixed(1)} ms`
                  : '-'
              }
              tone="muted"
            />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [index, building, handleRebuild]);

  const renderPosesPanel = useCallback(() => {
    if (!index || index.numPoses === 0) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">
            {building ? 'Building index...' : 'No indexed poses'}
          </div>
        </div>
      );
    }

    const clipFilterOptions: PickerOption[] = index.assets.map((a) => ({
      value: a.animPath,
      label: `${a.clipName} (${a.poseCount})`,
    }));

    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar" style={{ gap: 8 }}>
          <button
            type="button"
            className="dojo-icon-btn sm"
            onClick={() => engine.togglePause()}
          >
            {snap.paused ? <IconPlay size={11} /> : <IconPause size={11} />}
          </button>

          <div style={{ width: 190 }}>
            <ObjectPicker
              kind="anim"
              value={poseFilterClip}
              options={clipFilterOptions}
              placeholder={`All Clips (${index.numPoses})`}
              onChange={setPoseFilterClip}
            />
          </div>

          <div style={{ width: 140 }}>
            <SpinBox
              value={selectedPoseIdx}
              min={0}
              max={Math.max(0, index.numPoses - 1)}
              step={1}
              precision={0}
              unit={`/${index.numPoses - 1}`}
              onChange={(v) => handleSelectPose(Math.round(v))}
            />
          </div>

          <span className="dojo-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
            Schema: {schemaDoc?.name ?? '-'} ({index.schema.sampleRate} Hz)
          </span>
        </div>

        <div className="dojo-panel-scroll">
          <table className="dojo-mm-pose-table">
            <thead>
              <tr>
                <th>#Pose</th>
                <th>Clip</th>
                <th>Time</th>
                <th>Speed</th>
                <th>Cost Bias</th>
                <th>Flags</th>
              </tr>
            </thead>
            <tbody>
              {visiblePoses.slice(0, 600).map((p) => {
                const isSel = p.poseIdx === selectedPoseIdx;
                const aInfo = index.assets[p.indexAssetIdx];
                return (
                  <tr
                    key={p.poseIdx}
                    className={isSel ? 'selected' : ''}
                    onClick={() => handleSelectPose(p.poseIdx)}
                  >
                    <td className="dojo-mono">#{p.poseIdx}</td>
                    <td>{p.clipName}</td>
                    <td className="dojo-mono">{p.time.toFixed(3)}s</td>
                    <td className="dojo-mono">{p.speed.toFixed(2)} m/s</td>
                    <td className="dojo-mono">{p.costAddend.toFixed(3)}</td>
                    <td>
                      {aInfo?.looping && (
                        <span className="dojo-pill-badge blue">LOOP</span>
                      )}{' '}
                      {p.blockTransition && (
                        <span className="dojo-pill-badge orange">BLOCK</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  }, [
    index,
    building,
    snap.paused,
    poseFilterClip,
    selectedPoseIdx,
    schemaDoc,
    visiblePoses,
    engine,
    handleSelectPose,
  ]);

  const renderDetailsPanel = useCallback(() => {
    if (loading || !dbDoc) {
      return <PropertyInspector emptyText={loading ? 'Loading...' : 'No data'} />;
    }

    const updateSelectedEntry = (
      patch: Partial<PoseSearchDatabaseAssetEntry>,
    ) => {
      if (!selectedAssetEntry) return;
      mutateDb((p) => ({
        ...p,
        assets: p.assets.map((a) =>
          a.id === selectedAssetEntry.id ? { ...a, ...patch } : a,
        ),
      }));
    };

    return (
      <PropertyInspector>
        {selectedAssetEntry && (
          <PropertyCategory title="Selected Clip">
            <PropertyRow label="Asset" readonly>
              <TelemetryValue value={selectedAssetEntry.animPath} tone="orange" />
            </PropertyRow>
            <PropertyRow label="Enabled" fieldPath="entry.enabled">
              <BoolToggle
                checked={selectedAssetEntry.enabled}
                onChange={(v) => updateSelectedEntry({ enabled: v })}
              />
            </PropertyRow>
            <PropertyRow
              label="Disable Reselect"
              fieldPath="entry.disableReselection"
              description="Prevents jumping to other frames of this same clip while it is playing."
            >
              <BoolToggle
                checked={selectedAssetEntry.disableReselection}
                onChange={(v) => updateSelectedEntry({ disableReselection: v })}
              />
            </PropertyRow>
            <PropertyRow
              label="Cost Bias"
              fieldPath="entry.costBias"
              description="Per-clip cost addend (negative favors clip, positive penalizes)."
            >
              <SpinBox
                value={selectedAssetEntry.costBias}
                min={-1}
                max={1}
                step={0.005}
                precision={3}
                onChange={(v) => updateSelectedEntry({ costBias: v })}
              />
            </PropertyRow>
            <PropertyRow
              label="Range Start"
              fieldPath="entry.samplingRange[0]"
              description="[0, 0] indexes the full clip duration."
            >
              <SpinBox
                value={selectedAssetEntry.samplingRange[0]}
                min={0}
                max={30}
                step={0.05}
                precision={2}
                unit="s"
                onChange={(v) =>
                  updateSelectedEntry({
                    samplingRange: [v, selectedAssetEntry.samplingRange[1]],
                  })
                }
              />
            </PropertyRow>
            <PropertyRow
              label="Range End"
              fieldPath="entry.samplingRange[1]"
              description="End time in seconds (0 = clip duration)."
            >
              <SpinBox
                value={selectedAssetEntry.samplingRange[1]}
                min={0}
                max={30}
                step={0.05}
                precision={2}
                unit="s"
                onChange={(v) =>
                  updateSelectedEntry({
                    samplingRange: [selectedAssetEntry.samplingRange[0], v],
                  })
                }
              />
            </PropertyRow>
          </PropertyCategory>
        )}

        <PropertyCategory title="Database">
          <PropertyRow label="Name" fieldPath="db.name">
            <TextField
              value={dbDoc.name}
              onChange={(v) => mutateDb((p) => ({ ...p, name: v }))}
            />
          </PropertyRow>

          <PropertyRow
            label="Schema"
            fieldPath="db.schemaPath"
            description="Pose Search Schema defining feature channels and sample rate."
          >
            <ObjectPicker
              kind="schema"
              value={dbDoc.schemaPath}
              options={schemaOptions}
              allowClear={false}
              onChange={(v) => {
                const next = { ...dbDoc, schemaPath: v };
                setDbDoc(next);
                setDirty(true);
                onDirtyChange(asset.path, true);
                void rebuildIndexFromDoc(next);
              }}
              onLocate={
                dbDoc.schemaPath
                  ? () => {
                      const found = schemaEntries.find(
                        (s) => s.path === dbDoc.schemaPath,
                      );
                      if (found) onOpenAsset(found);
                    }
                  : undefined
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Preview Model"
            fieldPath="db.previewModelPath"
            description="Skeletal mesh used for offline indexing and 3D pose preview."
          >
            <ObjectPicker
              kind="model"
              value={dbDoc.previewModelPath ?? ''}
              options={modelOptions}
              placeholder="Mannequin (Default)"
              onChange={(v) => void handleChangePreviewModel(v)}
            />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Cost Biases & Trimming">
          <PropertyRow
            label="Continuing Bias"
            fieldPath="db.continuingPoseCostBias"
            description="Cost bias applied to the continuing pose (negative stabilizes playback)."
            defaultValueText="-0.010"
          >
            <SpinBox
              value={dbDoc.continuingPoseCostBias}
              min={-0.5}
              max={0.5}
              step={0.005}
              precision={3}
              onChange={(v) =>
                mutateDb((p) => ({ ...p, continuingPoseCostBias: v }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Base Cost Bias"
            fieldPath="db.baseCostBias"
            defaultValueText="0.000"
          >
            <SpinBox
              value={dbDoc.baseCostBias}
              min={-1}
              max={1}
              step={0.005}
              precision={3}
              onChange={(v) => mutateDb((p) => ({ ...p, baseCostBias: v }))}
            />
          </PropertyRow>

          <PropertyRow
            label="Looping Bias"
            fieldPath="db.loopingCostBias"
            defaultValueText="-0.005"
          >
            <SpinBox
              value={dbDoc.loopingCostBias}
              min={-0.5}
              max={0.5}
              step={0.005}
              precision={3}
              onChange={(v) => mutateDb((p) => ({ ...p, loopingCostBias: v }))}
            />
          </PropertyRow>

          <PropertyRow
            label="Exclude End"
            fieldPath="db.excludeFromDatabaseEnd"
            description="Trims the tail of non-looping clips to leave blend headroom (typically negative)."
            defaultValueText="-0.30 s"
          >
            <SpinBox
              value={dbDoc.excludeFromDatabaseEnd}
              min={-1.5}
              max={0}
              step={0.05}
              precision={2}
              unit="s"
              onChange={(v) =>
                mutateDb((p) => ({ ...p, excludeFromDatabaseEnd: v }))
              }
            />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Search & PCA KD-Tree">
          <PropertyRow label="Search Mode" fieldPath="db.searchMode">
            <SegmentedControl
              value={dbDoc.searchMode}
              options={[
                { value: 'pca_kdtree', label: 'PCA KD-Tree' },
                { value: 'brute_force', label: 'Brute Force' },
              ]}
              onChange={(v: PoseSearchMode) =>
                mutateDb((p) => ({ ...p, searchMode: v }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="PCA Components"
            fieldPath="db.numberOfPrincipalComponents"
            description="Number of principal components for KD-Tree subspace projection."
            defaultValueText="4"
          >
            <SpinBox
              value={dbDoc.numberOfPrincipalComponents}
              min={1}
              max={32}
              step={1}
              precision={0}
              onChange={(v) =>
                mutateDb((p) => ({
                  ...p,
                  numberOfPrincipalComponents: Math.round(v),
                }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="KD-Tree Leaf"
            fieldPath="db.kdTreeMaxLeafSize"
            defaultValueText="16"
          >
            <SpinBox
              value={dbDoc.kdTreeMaxLeafSize}
              min={1}
              max={128}
              step={1}
              precision={0}
              onChange={(v) =>
                mutateDb((p) => ({ ...p, kdTreeMaxLeafSize: Math.round(v) }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="KNN Neighbors"
            fieldPath="db.kdTreeQueryNumNeighbors"
            description="Number of PCA KD-Tree candidates re-evaluated with exact full-dimensional cost."
            defaultValueText="200"
          >
            <SpinBox
              value={dbDoc.kdTreeQueryNumNeighbors}
              min={1}
              max={600}
              step={10}
              precision={0}
              onChange={(v) =>
                mutateDb((p) => ({
                  ...p,
                  kdTreeQueryNumNeighbors: Math.round(v),
                }))
              }
            />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Runtime & Blending">
          <PropertyRow label="Blend Time" fieldPath="db.blendTime">
            <SpinBox
              value={dbDoc.blendTime}
              min={0.02}
              max={0.6}
              step={0.01}
              precision={2}
              unit="s"
              onChange={(v) => mutateDb((p) => ({ ...p, blendTime: v }))}
            />
          </PropertyRow>

          <PropertyRow
            label="Inertialization"
            fieldPath="db.useInertialization"
            description="Use C2 quintic inertialization instead of snapshot crossfade."
          >
            <BoolToggle
              checked={dbDoc.useInertialization}
              onChange={(v) =>
                mutateDb((p) => ({ ...p, useInertialization: v }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Reselect History"
            fieldPath="db.poseReselectHistory"
            description="Cooldown seconds before previously chosen poses may be reselected."
          >
            <SpinBox
              value={dbDoc.poseReselectHistory}
              min={0}
              max={2}
              step={0.05}
              precision={2}
              unit="s"
              onChange={(v) =>
                mutateDb((p) => ({ ...p, poseReselectHistory: v }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="PlayRate Min"
            fieldPath="db.playRateRange[0]"
          >
            <SpinBox
              value={dbDoc.playRateRange[0]}
              min={0.5}
              max={1.0}
              step={0.05}
              precision={2}
              unit="x"
              onChange={(v) =>
                mutateDb((p) => ({
                  ...p,
                  playRateRange: [v, Math.max(v, p.playRateRange[1])],
                }))
              }
            />
          </PropertyRow>

          <PropertyRow
            label="PlayRate Max"
            fieldPath="db.playRateRange[1]"
          >
            <SpinBox
              value={dbDoc.playRateRange[1]}
              min={1.0}
              max={2.0}
              step={0.05}
              precision={2}
              unit="x"
              onChange={(v) =>
                mutateDb((p) => ({
                  ...p,
                  playRateRange: [Math.min(v, p.playRateRange[0]), v],
                }))
              }
            />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [
    loading,
    dbDoc,
    selectedAssetEntry,
    schemaOptions,
    schemaEntries,
    modelOptions,
    asset.path,
    mutateDb,
    onDirtyChange,
    onOpenAsset,
    handleChangePreviewModel,
    rebuildIndexFromDoc,
  ]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'db_assets',
        title: 'Assets',
        icon: <IconDatabase size={12} />,
        defaultSidebarSide: 'left',
        render: renderAssetsPanel,
      },
      {
        id: 'db_stats',
        title: 'Index Stats',
        icon: <IconActivity size={12} />,
        defaultSidebarSide: 'left',
        render: renderStatsPanel,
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
            mode="motion_db_editor"
            extraRightControls={
              <div style={{ display: 'flex', gap: 4 }}>
                <RichTooltip simpleText="Rebuild Pose Search Index">
                  <button
                    type="button"
                    className="dojo-btn compact"
                    disabled={building}
                    onClick={() => void handleRebuild()}
                  >
                    <IconRefresh size={11} />
                    <span>{building ? 'Building' : 'Rebuild'}</span>
                  </button>
                </RichTooltip>
                <RichTooltip simpleText="Save .dmm.json (Cmd/Ctrl + S)">
                  <button
                    type="button"
                    className={`dojo-btn compact ${dirty ? 'primary' : 'subtle'}`}
                    disabled={saving}
                    onClick={() => void handleSave()}
                  >
                    <IconSave size={11} />
                    <span>{saving ? 'Saving' : dirty ? 'Save *' : 'Saved'}</span>
                  </button>
                </RichTooltip>
              </div>
            }
          />
        ),
      },
      {
        id: 'db_poses',
        title: 'Poses',
        icon: <IconFilm size={12} />,
        defaultSidebarSide: 'left',
        render: renderPosesPanel,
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
      building,
      saving,
      engine,
      snap,
      handleRebuild,
      handleSave,
      renderAssetsPanel,
      renderStatsPanel,
      renderPosesPanel,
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
    const assetsPanel = api.addPanel({
      id: 'db_assets',
      component: 'slot',
      title: 'Assets',
      position: { referencePanel: vp, direction: 'left' },
      initialWidth: 250,
    });
    api.addPanel({
      id: 'db_stats',
      component: 'slot',
      title: 'Index Stats',
      position: { referencePanel: assetsPanel, direction: 'below' },
      initialHeight: 200,
    });
    api.addPanel({
      id: 'db_poses',
      component: 'slot',
      title: 'Poses',
      position: { referencePanel: vp, direction: 'below' },
      initialHeight: 210,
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
    <DojoDockWorkspace
      ref={dockRef}
      workspaceKey="motion_db_editor"
      panels={panels}
      buildDefaultLayout={buildDefaultLayout}
      onLayoutStateChange={onDockStateChange}
    />
  );
}
