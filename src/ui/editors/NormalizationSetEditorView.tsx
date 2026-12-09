import { useCallback, useMemo, useRef, useState } from 'react';
import { jsonRenameDraft, renamedJson } from './assetRenameDraft';
import type { DockviewApi } from 'dockview-react';
import {
  AssetEntry,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import {
  DEFAULT_PLAYGROUND_MODEL_PATH,
} from '../../engine/DojoEngine';
import {
  NormalizationSetBuildResult,
  PoseSearchNormalizationSetDoc,
  createDefaultPoseSearchNormalizationSet,
} from '../../engine/motionmatching/schema';
import {
  DockPanelDef,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import {
  ObjectPicker,
  PickerOption,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  TelemetryValue,
} from '../inspector';
import { VirtualList } from '../primitives/VirtualList';
import { RichTooltip } from '../primitives/RichTooltip';
import {
  IconActivity,
  IconExternal,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconTrash,
} from '../icons/DojoIcons';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';
import type { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';

export function NormalizationSetEditorView({
  asset,
  catalog,
  engine,
  isActive,
  dockRef,
  onDockStateChange,
  onDirtyChange,
  onCatalogRefresh,
  onToast,
  onOpenAsset,
}: AssetEditorProps) {
  const [normDoc, setNormDoc] = useState<PoseSearchNormalizationSetDoc | null>(
    null,
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [building, setBuilding] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [dbFilter, setDbFilter] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [pickerDbPath, setPickerDbPath] = useState('');
  const [buildResult, setBuildResult] =
    useState<NormalizationSetBuildResult | null>(null);

  const normDocRef = useRef<PoseSearchNormalizationSetDoc | null>(null);
  normDocRef.current = normDoc;

  const dbEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'motion_db'),
    [catalog.entries],
  );

  const dbEntryByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const e of dbEntries) {
      map.set(e.path, e);
    }
    return map;
  }, [dbEntries]);

  const dbPickerOptions = useMemo<PickerOption[]>(
    () =>
      dbEntries.map((d) => ({
        value: d.path,
        label: d.name,
        sublabel: d.dir || '/',
      })),
    [dbEntries],
  );

  const mutateDoc = useCallback(
    (
      updater: (
        prev: PoseSearchNormalizationSetDoc,
      ) => PoseSearchNormalizationSetDoc,
    ) => {
      setNormDoc((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        normDocRef.current = next;
        return next;
      });
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange],
  );

  const handleSave = useCallback(async () => {
    const doc = normDocRef.current;
    if (!doc) return;
    setSaving(true);
    try {
      await dojoAssetManager.saveNormalizationSet(asset.path, doc);
      setDirty(false);
      onDirtyChange(asset.path, false);
      onToast(`Saved ${asset.name}`, 'success');
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.path, asset.name, onDirtyChange, onToast]);

  const handleRebuild = useCallback(
    async (docOverride?: PoseSearchNormalizationSetDoc) => {
      const targetDoc = docOverride ?? normDocRef.current;
      if (!targetDoc) return;
      setBuilding(true);
      try {
        // Use Playground's active skeleton if available, else load default mannequin skeleton
        let skel = engine.getCurrentSkeleton?.() ?? null;
        if (!skel) {
          const charAsset = await engine.loadModel(
            DEFAULT_PLAYGROUND_MODEL_PATH,
          );
          skel = charAsset.skeleton;
        }
        const res = await dojoAssetManager.buildNormalizationSetDoc(
          targetDoc,
          skel,
        );
        setBuildResult(res);
        onToast(
          `Built shared MAD for ${res.indicesByPath.size} DBs (${res.totalPoses} poses, ${res.totalBuildTimeMs.toFixed(0)} ms)`,
          'success',
        );
      } catch (err) {
        onToast(
          `Build failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      } finally {
        setBuilding(false);
      }
    },
    [engine, onToast],
  );

  const handleSyncToMembers = useCallback(async () => {
    const doc = normDocRef.current;
    if (!doc || doc.databases.length === 0) return;
    setSyncing(true);
    let updated = 0;
    try {
      for (const dbPath of doc.databases) {
        try {
          const dbDoc = await dojoAssetManager.loadMotionDatabase(dbPath);
          if (dbDoc.normalizationSetPath !== asset.path) {
            dbDoc.normalizationSetPath = asset.path;
            await dojoAssetManager.saveMotionDatabase(dbPath, dbDoc);
            updated++;
          }
        } catch {
          // Skip missing
        }
      }
      await onCatalogRefresh();
      onToast(
        `Linked normalizationSetPath on ${updated} database(s)`,
        'success',
      );
    } finally {
      setSyncing(false);
    }
  }, [asset.path, onCatalogRefresh, onToast]);

  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'normalization_set_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      let loaded: PoseSearchNormalizationSetDoc;
      try {
        loaded = await dojoAssetManager.loadNormalizationSet(asset.path);
      } catch {
        loaded = createDefaultPoseSearchNormalizationSet(asset.name);
      }
      if (signal.cancelled) return;
      normDocRef.current = loaded;
      setNormDoc(loaded);
      setDirty(false);
      onDirtyChange(asset.path, false);
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => jsonRenameDraft(asset.path, normDocRef.current, { dirty }),
      restore: draft => {
        const restored = renamedJson(draft);
        normDocRef.current = restored;
        setNormDoc(restored);
        setDirty(draft.state.dirty);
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

  const handleAddDatabase = useCallback(
    (dbPath: string) => {
      const clean = dbPath.trim();
      if (!clean) return;
      mutateDoc((prev) => {
        if (prev.databases.includes(clean)) return prev;
        return { ...prev, databases: [...prev.databases, clean] };
      });
      setPickerDbPath('');
    },
    [mutateDoc],
  );

  const handleAddAllFromSameFolder = useCallback(() => {
    const baseDir = asset.dir;
    const prefix = baseDir ? `${baseDir}/` : '';
    const candidates = dbEntries
      .filter((e) => !prefix || e.path.startsWith(prefix))
      .map((e) => e.path);
    if (candidates.length === 0) {
      onToast('No .dmm.json databases found in folder', 'info');
      return;
    }
    mutateDoc((prev) => {
      const existing = new Set(prev.databases);
      const next = [...prev.databases];
      for (const p of candidates) {
        if (!existing.has(p)) {
          existing.add(p);
          next.push(p);
        }
      }
      return { ...prev, databases: next };
    });
    onToast(`Added databases under "${baseDir || 'assets'}"`, 'info');
  }, [asset.dir, dbEntries, mutateDoc, onToast]);

  const handleRemoveDatabase = useCallback(
    (dbPath: string) => {
      mutateDoc((prev) => ({
        ...prev,
        databases: prev.databases.filter((p) => p !== dbPath),
      }));
    },
    [mutateDoc],
  );

  const filteredMemberPaths = useMemo(() => {
    const list = normDoc?.databases ?? [];
    const q = dbFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter((p) => p.toLowerCase().includes(q));
  }, [normDoc?.databases, dbFilter]);

  const filteredChannelSummaries = useMemo(() => {
    const list = buildResult?.channelSummaries ?? [];
    const q = channelFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.label.toLowerCase().includes(q) ||
        c.groupKey.toLowerCase().includes(q) ||
        c.schemaNames.some((s) => s.toLowerCase().includes(q)),
    );
  }, [buildResult?.channelSummaries, channelFilter]);

  const maxDeviation = useMemo(() => {
    let m = 0.001;
    for (const c of filteredChannelSummaries) {
      if (c.deviation > m) m = c.deviation;
    }
    return m;
  }, [filteredChannelSummaries]);

  const memberStatsRows = useMemo(() => {
    if (!buildResult || !normDoc) return [];
    const total = Math.max(1, buildResult.totalPoses);
    return normDoc.databases.map((dbPath) => {
      const idx = buildResult.indicesByPath.get(dbPath);
      const name = dbEntryByPath.get(dbPath)?.name ?? dbPath.split('/').pop() ?? dbPath;
      return {
        dbPath,
        name,
        schemaName: idx?.schema.doc.name ?? '-',
        activeAssets: idx?.stats.activeAssets ?? 0,
        poses: idx?.stats.totalPoses ?? 0,
        sharePct: idx ? (idx.stats.totalPoses / total) * 100 : 0,
        avgSpeed: idx?.stats.averageSpeed ?? 0,
        pcaVar: idx ? idx.stats.pcaExplainedVariance * 100 : 0,
        buildMs: idx?.stats.buildTimeMs ?? 0,
      };
    });
  }, [buildResult, normDoc, dbEntryByPath]);

  const renderMemberDatabasesPanel = useCallback(() => {
    if (loading || !normDoc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading Normalization Set...</div>
        </div>
      );
    }

    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar" style={{ gap: 4 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <ObjectPicker
              kind="motion_db"
              value={pickerDbPath}
              options={dbPickerOptions}
              placeholder="Add Database..."
              onChange={(v) => handleAddDatabase(v)}
            />
          </div>
          <RichTooltip simpleText="Add all .dmm.json under this folder">
            <button
              type="button"
              className="dojo-icon-btn sm"
              onClick={handleAddAllFromSameFolder}
            >
              <IconPlus size={12} />
            </button>
          </RichTooltip>
        </div>

        <div className="dojo-panel-toolbar">
          <div className="dojo-inspector-search">
            <IconSearch size={12} />
            <input
              type="text"
              placeholder={`Filter ${normDoc.databases.length} databases...`}
              value={dbFilter}
              onChange={(e) => setDbFilter(e.target.value)}
            />
          </div>
        </div>

        <VirtualList
          items={filteredMemberPaths}
          rowHeight={32}
          getKey={(p) => p}
          empty={
            <div className="dojo-inspector-empty">
              No databases in this Normalization Set yet.
            </div>
          }
          renderRow={(dbPath) => {
            const entry = dbEntryByPath.get(dbPath);
            const idx = buildResult?.indicesByPath.get(dbPath);
            const label = entry?.name ?? dbPath.split('/').pop() ?? dbPath;
            return (
              <div className="dojo-norm-db-row">
                <div className="dojo-norm-db-main" title={dbPath}>
                  <span className="dojo-norm-db-name">{label}</span>
                  <span className="dojo-norm-db-meta dojo-mono">
                    {idx
                      ? `${idx.stats.totalPoses}p · ${idx.schema.doc.name}`
                      : dbPath}
                  </span>
                </div>
                <div className="dojo-norm-db-actions">
                  {entry && (
                    <RichTooltip simpleText="Open Database Editor">
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        onClick={() => onOpenAsset(entry)}
                      >
                        <IconExternal size={11} />
                      </button>
                    </RichTooltip>
                  )}
                  <RichTooltip simpleText="Remove from Set">
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      onClick={() => handleRemoveDatabase(dbPath)}
                    >
                      <IconTrash size={11} />
                    </button>
                  </RichTooltip>
                </div>
              </div>
            );
          }}
        />
      </div>
    );
  }, [
    loading,
    normDoc,
    pickerDbPath,
    dbPickerOptions,
    handleAddDatabase,
    handleAddAllFromSameFolder,
    dbFilter,
    filteredMemberPaths,
    dbEntryByPath,
    buildResult,
    onOpenAsset,
    handleRemoveDatabase,
  ]);

  const renderAnalysisPanel = useCallback(() => {
    if (loading || !normDoc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading...</div>
        </div>
      );
    }

    return (
      <div className="dojo-panel-surface">
        <div className="dojo-norm-kpi-strip">
          <div className="dojo-norm-kpi">
            <span className="dojo-norm-kpi-label">Member DBs</span>
            <span className="dojo-norm-kpi-value dojo-mono">
              {normDoc.databases.length}
            </span>
          </div>
          <div className="dojo-norm-kpi">
            <span className="dojo-norm-kpi-label">Total Poses</span>
            <span className="dojo-norm-kpi-value dojo-mono">
              {buildResult ? buildResult.totalPoses.toLocaleString() : '-'}
            </span>
          </div>
          <div className="dojo-norm-kpi">
            <span className="dojo-norm-kpi-label">Shared Feature Groups</span>
            <span className="dojo-norm-kpi-value dojo-mono">
              {buildResult ? buildResult.channelSummaries.length : '-'}
            </span>
          </div>
          <div className="dojo-norm-kpi">
            <span className="dojo-norm-kpi-label">Build Time</span>
            <span className="dojo-norm-kpi-value dojo-mono">
              {buildResult ? `${buildResult.totalBuildTimeMs.toFixed(0)} ms` : '-'}
            </span>
          </div>
        </div>

        <div className="dojo-norm-split">
          <div className="dojo-norm-pane">
            <div className="dojo-panel-toolbar" style={{ justifyContent: 'space-between' }}>
              <span className="dojo-section-title">
                Shared MAD Deviations ({filteredChannelSummaries.length})
              </span>
              <div className="dojo-inspector-search" style={{ maxWidth: 220 }}>
                <IconSearch size={12} />
                <input
                  type="text"
                  placeholder="Filter channel / schema..."
                  value={channelFilter}
                  onChange={(e) => setChannelFilter(e.target.value)}
                />
              </div>
            </div>

            <VirtualList
              items={filteredChannelSummaries}
              rowHeight={30}
              getKey={(c) => c.groupKey}
              header={
                <div className="dojo-norm-grid-header dojo-norm-mad-grid">
                  <span>Channel / Group</span>
                  <span>Src</span>
                  <span>Dim</span>
                  <span>Shared MAD</span>
                  <span>Samples</span>
                  <span>Schemas</span>
                </div>
              }
              empty={
                <div className="dojo-inspector-empty">
                  Click &ldquo;Rebuild &amp; Compare MAD&rdquo; to compute cross-database
                  shared deviations.
                </div>
              }
              renderRow={(c) => {
                const pct = Math.min(100, (c.deviation / maxDeviation) * 100);
                const isClamped = c.deviation === 1.0 && c.sampleCount > 0;
                return (
                  <div className="dojo-norm-grid-row dojo-norm-mad-grid">
                    <span className="dojo-ellipsis" title={c.groupKey}>
                      {c.label}
                    </span>
                    <span>
                      <span
                        className={`dojo-pill-badge ${c.source === 'trajectory' ? 'blue' : 'green'}`}
                      >
                        {c.source === 'trajectory' ? 'TRAJ' : 'BONE'}
                      </span>
                    </span>
                    <span className="dojo-mono">{c.cardinality}D</span>
                    <span className="dojo-norm-bar-cell">
                      <span className="dojo-norm-bar-track">
                        <span
                          className="dojo-norm-bar-fill"
                          style={{ width: `${pct}%` }}
                        />
                      </span>
                      <span
                        className={`dojo-mono ${isClamped ? 'dojo-text-warn' : ''}`}
                      >
                        {c.deviation.toFixed(4)}
                      </span>
                    </span>
                    <span className="dojo-mono">
                      {c.sampleCount.toLocaleString()}
                    </span>
                    <span
                      className="dojo-ellipsis dojo-muted"
                      title={c.schemaNames.join(', ')}
                    >
                      {c.schemaNames.join(', ')}
                    </span>
                  </div>
                );
              }}
            />
          </div>

          <div className="dojo-norm-pane" style={{ maxHeight: '40%' }}>
            <div className="dojo-panel-toolbar">
              <span className="dojo-section-title">
                Member Pose Distribution ({memberStatsRows.length})
              </span>
            </div>
            <VirtualList
              items={memberStatsRows}
              rowHeight={26}
              getKey={(r) => r.dbPath}
              header={
                <div className="dojo-norm-grid-header dojo-norm-member-grid">
                  <span>Database</span>
                  <span>Schema</span>
                  <span>Clips</span>
                  <span>Poses</span>
                  <span>Share</span>
                  <span>Avg Spd</span>
                  <span>PCA Var</span>
                </div>
              }
              empty={
                <div className="dojo-inspector-empty">
                  Build the Normalization Set to inspect pose share per bucket.
                </div>
              }
              renderRow={(r) => (
                <div className="dojo-norm-grid-row dojo-norm-member-grid">
                  <span className="dojo-ellipsis" title={r.dbPath}>
                    {r.name}
                  </span>
                  <span className="dojo-ellipsis dojo-muted">{r.schemaName}</span>
                  <span className="dojo-mono">{r.activeAssets}</span>
                  <span className="dojo-mono">{r.poses.toLocaleString()}</span>
                  <span className="dojo-mono">{r.sharePct.toFixed(1)}%</span>
                  <span className="dojo-mono">{r.avgSpeed.toFixed(2)} m/s</span>
                  <span className="dojo-mono">{r.pcaVar.toFixed(1)}%</span>
                </div>
              )}
            />
          </div>
        </div>
      </div>
    );
  }, [
    loading,
    normDoc,
    buildResult,
    filteredChannelSummaries,
    channelFilter,
    maxDeviation,
    memberStatsRows,
  ]);

  const renderDetailsPanel = useCallback(() => {
    if (!normDoc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading...</div>
        </div>
      );
    }
    return (
      <PropertyInspector searchable={false}>
        <PropertyCategory title="Normalization Set">
          <PropertyRow label="Name" fieldPath="normSet.name">
            <input
              type="text"
              className="dojo-input compact"
              value={normDoc.name}
              onChange={(e) =>
                mutateDoc((prev) => ({ ...prev, name: e.target.value }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Asset Path" readonly>
            <TelemetryValue value={asset.path} tone="muted" />
          </PropertyRow>
          <PropertyRow label="Databases" readonly>
            <TelemetryValue value={`${normDoc.databases.length} buckets`} tone="blue" />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Batch Operations">
          <PropertyRow
            label="Link Members"
            description="Write this Normalization Set path into normalizationSetPath of every member .dmm.json."
          >
            <button
              type="button"
              className="dojo-btn compact"
              style={{ width: '100%' }}
              disabled={syncing || normDoc.databases.length === 0}
              onClick={() => void handleSyncToMembers()}
            >
              {syncing ? 'Linking...' : 'Assign Set to All Members'}
            </button>
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [normDoc, asset.path, mutateDoc, syncing, handleSyncToMembers]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'databases',
        title: 'Member Databases',
        icon: <IconFolder size={12} />,
        defaultSidebarSide: 'left',
        render: renderMemberDatabasesPanel,
      },
      {
        id: 'analysis',
        title: 'Shared MAD & Comparison',
        icon: <IconActivity size={12} />,
        closable: false,
        minimizable: false,
        render: renderAnalysisPanel,
      },
      {
        id: 'details',
        title: 'Details',
        icon: <IconSliders size={12} />,
        defaultSidebarSide: 'right',
        render: renderDetailsPanel,
      },
    ],
    [renderMemberDatabasesPanel, renderAnalysisPanel, renderDetailsPanel],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const main = api.addPanel({
      id: 'analysis',
      component: 'slot',
      title: 'Shared MAD & Comparison',
    });
    api.addPanel({
      id: 'databases',
      component: 'slot',
      title: 'Member Databases',
      position: { referencePanel: main, direction: 'left' },
      initialWidth: 270,
    });
    api.addPanel({
      id: 'details',
      component: 'slot',
      title: 'Details',
      position: { referencePanel: main, direction: 'right' },
      initialWidth: 270,
    });
  }, []);

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            onSave: handleSave,
            tooltip: 'Save Normalization Set (Cmd/Ctrl + S)',
          }}
          center={
            <RichTooltip simpleText="Rebuild Shared MAD Deviations Across Member Databases">
              <button
                type="button"
                className="dojo-btn accent"
                disabled={building || !normDoc || normDoc.databases.length === 0}
                onClick={() => void handleRebuild()}
              >
                <IconRefresh size={12} />
                <span>{building ? 'Building MAD...' : 'Rebuild & Compare MAD'}</span>
              </button>
            </RichTooltip>
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="normalization_set_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
