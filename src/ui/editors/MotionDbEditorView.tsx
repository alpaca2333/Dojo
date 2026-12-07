import React, {
  memo,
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
  PreviewActivationContext,
  useAssetEditorLifecycle,
} from './useAssetEditorLifecycle';
import { DojoEngine } from '../../engine/DojoEngine';
import { useEngineSelector } from '../../engine/useEngineSelector';
import {
  MAX_MULTI_PREVIEW_ACTORS,
  MultiPreviewActorSpec,
  QuatLike,
  Vec3Like,
} from '../../engine/preview/PreviewTypes';
import {
  AssetEntry,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import { DojoAnimClip } from '../../engine/anim/AnimClip';
import { DojoSkeleton } from '../../engine/anim/Skeleton';
import {
  IndexedPoseMetadata,
  PoseSearchDatabaseAssetEntry,
  PoseSearchDatabaseDoc,
  PoseSearchIndex,
  PoseSearchMode,
  PoseSearchSchemaDoc,
  SearchIndexAsset,
  buildPoseSearchIndex,
  compilePoseSearchSchema,
  createDefaultPoseSearchSchema,
  drawAssetTrajectoryDebug,
  drawFeatureVectorDebug,
  generateMotionId,
  getMultiPreviewColor,
  sampleClipRootTransformPlain,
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
  IconSearch,
  IconSliders,
  IconTrash,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';
import { VirtualList, VirtualListHandle } from '../primitives/VirtualList';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';

const _tmpStartPos: Vec3Like = { x: 0, y: 0, z: 0 };
const _tmpStartRot: QuatLike = { x: 0, y: 0, z: 0, w: 1 };
const _tmpSamplePos: Vec3Like = { x: 0, y: 0, z: 0 };
const _tmpSampleRot: QuatLike = { x: 0, y: 0, z: 0, w: 1 };

function invertUnitQuat(q: QuatLike): QuatLike {
  const lenSq = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w;
  if (lenSq < 1e-12) return { x: 0, y: 0, z: 0, w: 1 };
  const inv = 1 / lenSq;
  return { x: -q.x * inv, y: -q.y * inv, z: -q.z * inv, w: q.w * inv };
}

function multiplyNormalizeQuat(a: QuatLike, b: QuatLike): QuatLike {
  const x = a.x * b.w + a.w * b.x + a.y * b.z - a.z * b.y;
  const y = a.y * b.w + a.w * b.y + a.z * b.x - a.x * b.z;
  const z = a.z * b.w + a.w * b.z + a.x * b.y - a.y * b.x;
  const w = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z;
  const len = Math.hypot(x, y, z, w);
  if (len < 1e-12) return { x: 0, y: 0, z: 0, w: 1 };
  const inv = 1 / len;
  return { x: x * inv, y: y * inv, z: z * inv, w: w * inv };
}

function rotateSubVec3(a: Vec3Like, b: Vec3Like, q: QuatLike): Vec3Like {
  const vx = a.x - b.x;
  const vy = a.y - b.y;
  const vz = a.z - b.z;
  const tx = 2 * (q.y * vz - q.z * vy);
  const ty = 2 * (q.z * vx - q.x * vz);
  const tz = 2 * (q.x * vy - q.y * vx);
  return {
    x: vx + q.w * tx + (q.y * tz - q.z * ty),
    y: vy + q.w * ty + (q.z * tx - q.x * tz),
    z: vz + q.w * tz + (q.x * ty - q.y * tx),
  };
}

function buildMultiPreviewActorSpec(
  entry: PoseSearchDatabaseAssetEntry,
  indexAsset: SearchIndexAsset,
  index: PoseSearchIndex,
  skeleton: DojoSkeleton,
  colorHex: number,
): MultiPreviewActorSpec | null {
  const clip = index.clipsByAnimPath.get(indexAsset.animPath);
  if (!clip) return null;

  sampleClipRootTransformPlain(
    clip,
    skeleton,
    indexAsset.firstSampleTime,
    _tmpStartPos,
    _tmpStartRot,
  );
  const startRootPos: Vec3Like = {
    x: _tmpStartPos.x,
    y: _tmpStartPos.y,
    z: _tmpStartPos.z,
  };
  const invStartRootRot = invertUnitQuat(_tmpStartRot);

  const count = indexAsset.poseCount;
  const trajectoryTimes = new Float32Array(count);
  const trajectoryPoseIndices = new Int32Array(count);
  const trajectoryPoints: Vec3Like[] = new Array(count);
  const trajectoryFacings: QuatLike[] = new Array(count);
  const trajectorySpeeds = new Float32Array(count);
  const trajectoryBlockTransitions: boolean[] = new Array(count);

  for (let k = 0; k < count; k++) {
    const poseIdx = indexAsset.firstPoseIdx + k;
    const meta = index.poseMetadata[poseIdx];
    trajectoryTimes[k] = meta.time;
    trajectoryPoseIndices[k] = poseIdx;
    trajectorySpeeds[k] = meta.speed;
    trajectoryBlockTransitions[k] = meta.blockTransition;

    sampleClipRootTransformPlain(
      clip,
      skeleton,
      meta.time,
      _tmpSamplePos,
      _tmpSampleRot,
    );
    trajectoryPoints[k] = rotateSubVec3(
      _tmpSamplePos,
      startRootPos,
      invStartRootRot,
    );
    trajectoryFacings[k] = multiplyNormalizeQuat(
      invStartRootRot,
      _tmpSampleRot,
    );
  }

  return {
    id: entry.id,
    clip,
    clipName: indexAsset.clipName,
    firstSampleTime: indexAsset.firstSampleTime,
    lastSampleTime: indexAsset.lastSampleTime,
    looping: indexAsset.looping,
    colorHex,
    indexAssetIdx: indexAsset.indexAssetIdx,
    firstPoseIdx: indexAsset.firstPoseIdx,
    poseCount: count,
    trajectoryTimes,
    trajectoryPoseIndices,
    trajectoryPoints,
    trajectoryFacings,
    trajectorySpeeds,
    trajectoryBlockTransitions,
    startRootPos,
    invStartRootRot,
  };
}

interface PlaybackSlice {
  paused: boolean;
  currentTime: number;
  duration: number;
}

const playbackSliceEqual = (a: PlaybackSlice, b: PlaybackSlice) =>
  a.paused === b.paused &&
  Math.abs(a.currentTime - b.currentTime) < 0.002 &&
  Math.abs(a.duration - b.duration) < 0.002;

/**
 * High-frequency playback scrubber leaf isolated via `useEngineSelector`
 * so 3D multi-actor playback never re-renders the heavy Assets or Poses panels.
 */
const MultiPreviewScrubber = memo(function MultiPreviewScrubber({
  engine,
}: {
  engine: DojoEngine;
}) {
  const playback = useEngineSelector(
    engine,
    (s): PlaybackSlice => ({
      paused: s.paused,
      currentTime: s.currentTime,
      duration: s.duration,
    }),
    playbackSliceEqual,
  ) ?? { paused: true, currentTime: 0, duration: 1 };

  const dur = Math.max(0.001, playback.duration);
  const cur = Math.max(0, Math.min(dur, playback.currentTime));

  return (
    <>
      <RichTooltip simpleText={playback.paused ? 'Play (Space)' : 'Pause (Space)'}>
        <button
          type="button"
          className="dojo-icon-btn sm"
          onClick={() => engine.togglePause()}
        >
          {playback.paused ? <IconPlay size={11} /> : <IconPause size={11} />}
        </button>
      </RichTooltip>
      <div className="dojo-mm-scrubber">
        <input
          type="range"
          min={0}
          max={dur}
          step={0.001}
          value={cur}
          onChange={(e) => {
            const val = Number.parseFloat(e.target.value);
            if (Number.isFinite(val)) {
              engine.seekEditorClip(val, true);
            }
          }}
        />
        <span className="dojo-mm-scrubber-time">
          {cur.toFixed(2)}s / {dur.toFixed(2)}s
        </span>
      </div>
    </>
  );
});

interface SyncIntent {
  resetPlayTime: boolean;
  autoPlay?: boolean;
  seekTime?: number;
}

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
  const [building, setBuilding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const [dbDoc, setDbDoc] = useState<PoseSearchDatabaseDoc | null>(null);
  const [schemaDoc, setSchemaDoc] = useState<PoseSearchSchemaDoc | null>(null);
  const [index, setIndex] = useState<PoseSearchIndex | null>(null);

  // UE-style Multi-Selection state
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [primaryAssetId, setPrimaryAssetId] = useState<string | null>(null);
  const [anchorAssetId, setAnchorAssetId] = useState<string | null>(null);

  const [selectedPoseIdx, setSelectedPoseIdx] = useState<number>(0);
  const [assetFilter, setAssetFilter] = useState<string>('');
  const [poseFilterClip, setPoseFilterClip] = useState<string>('');
  const [filterPosesToSelected, setFilterPosesToSelected] = useState(false);
  const [addClipPath, setAddClipPath] = useState<string>('');

  const posesListRef = useRef<VirtualListHandle | null>(null);
  const dbDocRef = useRef<PoseSearchDatabaseDoc | null>(null);
  dbDocRef.current = dbDoc;
  const indexRef = useRef<PoseSearchIndex | null>(null);
  indexRef.current = index;
  const syncIntentRef = useRef<SyncIntent>({
    resetPlayTime: true,
    autoPlay: false,
  });
  const savedPlayTimeRef = useRef(0);
  const savedPausedRef = useRef(true);
  const lastPushedRef = useRef<{
    index: PoseSearchIndex | null;
    selection: unknown;
  }>({ index: null, selection: null });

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
  const normSetEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'normalization_set'),
    [catalog.entries],
  );
  const normSetByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const e of normSetEntries) map.set(e.path, e);
    return map;
  }, [normSetEntries]);

  const schemaOptions = useMemo<PickerOption[]>(
    () => schemaEntries.map((s) => ({ value: s.path, label: s.name })),
    [schemaEntries],
  );
  const normSetOptions = useMemo<PickerOption[]>(
    () =>
      normSetEntries.map((n) => ({
        value: n.path,
        label: n.name,
        sublabel: n.dir || '/',
      })),
    [normSetEntries],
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
    async (
      nextDb: PoseSearchDatabaseDoc,
      overrideSchema?: PoseSearchSchemaDoc,
    ) => {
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
        return built;
      } finally {
        setBuilding(false);
      }
    },
    [engine],
  );

  const ensurePreviewModelMounted = useCallback(
    async (modelPath: string | undefined, signal: LifecycleSignal) => {
      const targetPath = modelPath ?? '';
      const mountedPath = engine.getPreviewAssetPath() ?? '';
      if (targetPath === mountedPath) return;
      if (targetPath) {
        try {
          const model = await engine.loadModel(targetPath);
          if (!signal.cancelled) {
            engine.mountPreviewCharacter(model, false);
          }
        } catch {
          if (!signal.cancelled) {
            engine.resetPreviewToProceduralMannequin(false);
          }
        }
      } else {
        engine.resetPreviewToProceduralMannequin(false);
      }
    },
    [engine],
  );

  // O(1) lookup maps derived from dbDoc & index
  const sourceIdxByEntryId = useMemo(() => {
    const m = new Map<string, number>();
    if (!dbDoc) return m;
    for (let i = 0; i < dbDoc.assets.length; i++) {
      m.set(dbDoc.assets[i].id, i);
    }
    return m;
  }, [dbDoc]);

  const indexAssetBySourceIdx = useMemo(() => {
    const m = new Map<number, SearchIndexAsset>();
    if (!index) return m;
    for (let i = 0; i < index.assets.length; i++) {
      const a = index.assets[i];
      if (!m.has(a.sourceAssetIdx)) {
        m.set(a.sourceAssetIdx, a);
      }
    }
    return m;
  }, [index]);

  const filteredDbAssets = useMemo(() => {
    if (!dbDoc) return [];
    const q = assetFilter.trim().toLowerCase();
    if (!q) return dbDoc.assets;
    return dbDoc.assets.filter((a) => a.animPath.toLowerCase().includes(q));
  }, [dbDoc, assetFilter]);

  const filteredIndexById = useMemo(() => {
    const m = new Map<string, number>();
    for (let i = 0; i < filteredDbAssets.length; i++) {
      m.set(filteredDbAssets[i].id, i);
    }
    return m;
  }, [filteredDbAssets]);

  const selectedEntries = useMemo(() => {
    if (!dbDoc || selectedAssetIds.size === 0) return [];
    const out: PoseSearchDatabaseAssetEntry[] = [];
    for (let i = 0; i < dbDoc.assets.length; i++) {
      const a = dbDoc.assets[i];
      if (selectedAssetIds.has(a.id)) out.push(a);
    }
    return out;
  }, [dbDoc, selectedAssetIds]);

  const previewSelection = useMemo(() => {
    const colorCssByEntryId = new Map<string, string>();
    const items: Array<{
      entry: PoseSearchDatabaseAssetEntry;
      indexAsset: SearchIndexAsset;
      colorHex: number;
      colorCss: string;
    }> = [];
    let totalIndexedSelected = 0;

    if (dbDoc && index) {
      for (let i = 0; i < selectedEntries.length; i++) {
        const entry = selectedEntries[i];
        const srcIdx = sourceIdxByEntryId.get(entry.id);
        if (srcIdx === undefined) continue;
        const idxAsset = indexAssetBySourceIdx.get(srcIdx);
        if (!idxAsset) continue;
        totalIndexedSelected++;
        if (items.length < MAX_MULTI_PREVIEW_ACTORS) {
          const palette = getMultiPreviewColor(items.length);
          colorCssByEntryId.set(entry.id, palette.css);
          items.push({
            entry,
            indexAsset: idxAsset,
            colorHex: palette.hex,
            colorCss: palette.css,
          });
        }
      }
    }

    return {
      items,
      colorCssByEntryId,
      totalIndexedSelected,
      overflowCount: Math.max(0, totalIndexedSelected - items.length),
    };
  }, [dbDoc, index, selectedEntries, sourceIdxByEntryId, indexAssetBySourceIdx]);

  const previewSelectionRef = useRef(previewSelection);
  previewSelectionRef.current = previewSelection;

  const pushMultiClipsToPreview = useCallback(
    (options: { resetPlayTime: boolean; autoPlay?: boolean; seekTime?: number }) => {
      const idx = indexRef.current;
      const sel = previewSelectionRef.current;
      const skel = engine.getPreviewSkeleton();
      if (!idx || !skel || sel.items.length === 0) {
        engine.clearPreviewMultiClips();
        lastPushedRef.current = { index: idx, selection: sel };
        return;
      }

      const specs: MultiPreviewActorSpec[] = [];
      for (let i = 0; i < sel.items.length; i++) {
        const item = sel.items[i];
        const spec = buildMultiPreviewActorSpec(
          item.entry,
          item.indexAsset,
          idx,
          skel,
          item.colorHex,
        );
        if (spec) specs.push(spec);
      }

      engine.setPreviewMultiClips(specs, options);
      lastPushedRef.current = { index: idx, selection: sel };
    },
    [engine],
  );

  const attachMultiDebugOverlay = useCallback(() => {
    engine.setPreviewMultiDebugOverlay((debugDraw, actors) => {
      const idx = indexRef.current;
      if (!idx || idx.numPoses === 0 || actors.length === 0) return;

      const flags = engine.debugFlags;
      const isMulti = actors.length > 1;
      const sphereSegs = actors.length > 12 ? 5 : isMulti ? 6 : 10;

      for (let i = 0; i < actors.length; i++) {
        const actor = actors[i];
        const spec = actor.spec;

        if (
          flags.showMMTrajectory ||
          flags.showMMSpeedGraph ||
          flags.showMMBlockTransition
        ) {
          drawAssetTrajectoryDebug(debugDraw, {
            points: spec.trajectoryPoints,
            facings: spec.trajectoryFacings,
            speeds: spec.trajectorySpeeds,
            blockTransitions: spec.trajectoryBlockTransitions,
            currentPos: actor.worldPos,
            currentQuat: actor.worldQuat,
            colorHex: spec.colorHex,
            heightOffset: 0.025,
            drawPath: flags.showMMTrajectory,
            drawSpeedGraph: flags.showMMSpeedGraph,
            drawBlockTransition: flags.showMMBlockTransition,
          });
        }

        if (
          flags.showMMPoseFeatures &&
          actor.currentPoseIdx >= 0 &&
          actor.currentPoseIdx < idx.numPoses
        ) {
          const vec = idx.getPoseVectorSlice(actor.currentPoseIdx);
          drawFeatureVectorDebug(
            debugDraw,
            idx.schema,
            vec,
            actor.worldPos,
            actor.worldQuat,
            {
              drawTrajectory: flags.showMMTrajectory,
              drawPoseBones: flags.showMMPoseFeatures,
              overrideColorHex: isMulti ? spec.colorHex : undefined,
              heightOffset: 0.045,
              sphereSegs,
            },
          );
        }
      }
    });
  }, [engine]);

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

  const { loading, loaded } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'motion_db_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      const loadedDb = await dojoAssetManager.loadMotionDatabase(asset.path);
      if (signal.cancelled) return;

      await ensurePreviewModelMounted(loadedDb.previewModelPath, signal);
      if (signal.cancelled) return;

      const firstId = loadedDb.assets[0]?.id ?? null;
      syncIntentRef.current = { resetPlayTime: true, autoPlay: false };
      lastPushedRef.current = { index: null, selection: null };
      setDbDoc(loadedDb);
      setSelectedAssetIds(firstId ? new Set([firstId]) : new Set());
      setPrimaryAssetId(firstId);
      setAnchorAssetId(firstId);
      setDirty(false);
      onDirtyChange(asset.path, false);

      await rebuildIndexFromDoc(loadedDb);
    },
    onActivate: async (ctx: PreviewActivationContext, signal) => {
      // Returned from Playground while still owning AssetPreviewScene: 0ms instant resume!
      if (ctx.resumed) return;

      if (!ctx.isInitialActivation) {
        await ensurePreviewModelMounted(dbDocRef.current?.previewModelPath, signal);
        if (signal.cancelled) return;
        pushMultiClipsToPreview({
          resetPlayTime: false,
          seekTime: savedPlayTimeRef.current,
          autoPlay: !savedPausedRef.current,
        });
      }
      attachMultiDebugOverlay();
      if (!ctx.restoredCamera) {
        engine.resetPreviewCamera(5.2, 0.42);
      }
    },
    onDeactivate: () => {
      savedPlayTimeRef.current = engine.getPreviewCurrentTime();
      savedPausedRef.current = engine.getSnapshot().paused;
    },
    onSave: handleSave,
    onLoadError: (err) => {
      onToast(
        `Load database failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  // Sync selection or index changes -> AssetPreviewScene multi-actor pool (skips redundant tab re-activations)
  useEffect(() => {
    if (!isActive || !loaded) return;
    if (
      lastPushedRef.current.index === index &&
      lastPushedRef.current.selection === previewSelection
    ) {
      return;
    }
    const intent = syncIntentRef.current;
    syncIntentRef.current = { resetPlayTime: false };
    pushMultiClipsToPreview({
      resetPlayTime: intent.resetPlayTime,
      autoPlay: intent.autoPlay,
      seekTime: intent.seekTime,
    });
  }, [isActive, loaded, index, previewSelection, pushMultiClipsToPreview]);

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
    syncIntentRef.current = { resetPlayTime: false };
    const built = await rebuildIndexFromDoc(dbDoc);
    if (built) {
      onToast(
        `Built index: ${built.stats.totalPoses} poses (${built.stats.buildTimeMs.toFixed(1)} ms)`,
        'success',
      );
    }
  }, [dbDoc, rebuildIndexFromDoc, onToast]);

  const handleSelectPose = useCallback(
    (poseIdx: number) => {
      if (!index || !dbDoc || poseIdx < 0 || poseIdx >= index.numPoses) return;
      setSelectedPoseIdx(poseIdx);
      const meta = index.poseMetadata[poseIdx];
      const idxAsset = index.assets[meta.indexAssetIdx];
      if (!idxAsset) return;
      const relTime = Math.max(0, meta.time - idxAsset.firstSampleTime);
      const entry = dbDoc.assets[meta.sourceAssetIdx];

      if (entry && selectedAssetIds.has(entry.id)) {
        // Keep current multi-selection intact and scrub all actors together to this time
        engine.seekEditorClip(relTime, true);
      } else if (entry) {
        syncIntentRef.current = {
          resetPlayTime: false,
          autoPlay: false,
          seekTime: relTime,
        };
        setSelectedAssetIds(new Set([entry.id]));
        setPrimaryAssetId(entry.id);
        setAnchorAssetId(entry.id);
      }
    },
    [index, dbDoc, selectedAssetIds, engine],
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
      syncIntentRef.current = { resetPlayTime: true, autoPlay: true };
      setDbDoc(nextDb);
      setSelectedAssetIds(new Set([id]));
      setPrimaryAssetId(id);
      setAnchorAssetId(id);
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
      const nextAssets = dbDoc.assets.filter((a) => a.id !== entryId);
      const nextDb: PoseSearchDatabaseDoc = {
        ...dbDoc,
        assets: nextAssets,
      };
      syncIntentRef.current = { resetPlayTime: false };
      setDbDoc(nextDb);
      setSelectedAssetIds((prev) => {
        if (!prev.has(entryId)) return prev;
        const next = new Set(prev);
        next.delete(entryId);
        if (next.size === 0 && nextAssets[0]) {
          next.add(nextAssets[0].id);
        }
        return next;
      });
      if (primaryAssetId === entryId) {
        setPrimaryAssetId(nextAssets[0]?.id ?? null);
      }
      if (anchorAssetId === entryId) {
        setAnchorAssetId(nextAssets[0]?.id ?? null);
      }
      setDirty(true);
      onDirtyChange(asset.path, true);
      void rebuildIndexFromDoc(nextDb);
    },
    [
      dbDoc,
      primaryAssetId,
      anchorAssetId,
      asset.path,
      onDirtyChange,
      rebuildIndexFromDoc,
    ],
  );

  const handleChangePreviewModel = useCallback(
    async (modelPath: string) => {
      mutateDb((p) => ({ ...p, previewModelPath: modelPath }));
      if (!modelPath) {
        engine.resetPreviewToProceduralMannequin(true);
      } else {
        try {
          const m = await engine.loadModel(modelPath);
          engine.mountPreviewCharacter(m, true);
        } catch (err) {
          onToast(
            `Model load failed: ${err instanceof Error ? err.message : String(err)}`,
            'error',
          );
        }
      }
      if (dbDoc) {
        syncIntentRef.current = { resetPlayTime: false };
        void rebuildIndexFromDoc({ ...dbDoc, previewModelPath: modelPath });
      }
    },
    [dbDoc, engine, mutateDb, onToast, rebuildIndexFromDoc],
  );

  const handleToggleAssetEnabled = useCallback(
    (entryId: string, enabled: boolean) => {
      if (!dbDoc) return;
      const nextDb: PoseSearchDatabaseDoc = {
        ...dbDoc,
        assets: dbDoc.assets.map((a) =>
          a.id === entryId ? { ...a, enabled } : a,
        ),
      };
      syncIntentRef.current = { resetPlayTime: false };
      setDbDoc(nextDb);
      setDirty(true);
      onDirtyChange(asset.path, true);
      void rebuildIndexFromDoc(nextDb);
    },
    [dbDoc, asset.path, onDirtyChange, rebuildIndexFromDoc],
  );

  const handleSelectAllFiltered = useCallback(() => {
    if (filteredDbAssets.length === 0) return;
    syncIntentRef.current = { resetPlayTime: true, autoPlay: true };
    const next = new Set<string>();
    for (let i = 0; i < filteredDbAssets.length; i++) {
      next.add(filteredDbAssets[i].id);
    }
    setSelectedAssetIds(next);
    setPrimaryAssetId(filteredDbAssets[0].id);
    setAnchorAssetId(filteredDbAssets[0].id);
    if (filteredDbAssets.length > MAX_MULTI_PREVIEW_ACTORS) {
      onToast(
        `Selected ${filteredDbAssets.length} clips (previewing first ${MAX_MULTI_PREVIEW_ACTORS} actors & trajectories)`,
        'info',
      );
    }
  }, [filteredDbAssets, onToast]);

  const handleCollapseToSingle = useCallback(() => {
    const keepId =
      (primaryAssetId && selectedAssetIds.has(primaryAssetId)
        ? primaryAssetId
        : selectedEntries[0]?.id) ?? null;
    if (!keepId) return;
    syncIntentRef.current = { resetPlayTime: true, autoPlay: true };
    setSelectedAssetIds(new Set([keepId]));
    setPrimaryAssetId(keepId);
    setAnchorAssetId(keepId);
  }, [primaryAssetId, selectedAssetIds, selectedEntries]);

  const clipFilterOptions = useMemo<PickerOption[]>(
    () =>
      index
        ? index.assets.map((a) => ({
            value: a.animPath,
            label: `${a.clipName} (${a.poseCount})`,
          }))
        : [],
    [index],
  );

  const visiblePoses = useMemo(() => {
    if (!index) return [];
    if (poseFilterClip) {
      const matched = index.assetsByAnimPath.get(poseFilterClip);
      if (!matched || matched.length === 0) return [];
      if (matched.length === 1) {
        const a = matched[0];
        return index.poseMetadata.slice(
          a.firstPoseIdx,
          a.firstPoseIdx + a.poseCount,
        );
      }
      const out: IndexedPoseMetadata[] = [];
      for (let i = 0; i < matched.length; i++) {
        const a = matched[i];
        for (let p = a.firstPoseIdx; p < a.firstPoseIdx + a.poseCount; p++) {
          out.push(index.poseMetadata[p]);
        }
      }
      return out;
    }

    if (filterPosesToSelected && selectedEntries.length > 0) {
      const out: IndexedPoseMetadata[] = [];
      for (let i = 0; i < selectedEntries.length; i++) {
        const srcIdx = sourceIdxByEntryId.get(selectedEntries[i].id);
        if (srcIdx === undefined) continue;
        const a = indexAssetBySourceIdx.get(srcIdx);
        if (!a) continue;
        for (let p = a.firstPoseIdx; p < a.firstPoseIdx + a.poseCount; p++) {
          out.push(index.poseMetadata[p]);
        }
      }
      return out;
    }

    return index.poseMetadata;
  }, [
    index,
    poseFilterClip,
    filterPosesToSelected,
    selectedEntries,
    sourceIdxByEntryId,
    indexAssetBySourceIdx,
  ]);

  const scrollPoseIntoView = useCallback(
    (poseIdx: number) => {
      if (!posesListRef.current || visiblePoses.length === 0) return;
      if (!poseFilterClip && !filterPosesToSelected) {
        posesListRef.current.scrollToIndex(poseIdx, 'center');
      } else {
        const localIdx = visiblePoses.findIndex((p) => p.poseIdx === poseIdx);
        if (localIdx >= 0) {
          posesListRef.current.scrollToIndex(localIdx, 'center');
        }
      }
    },
    [poseFilterClip, filterPosesToSelected, visiblePoses],
  );

  const handleAssetRowClick = useCallback(
    (entry: PoseSearchDatabaseAssetEntry, e: React.MouseEvent) => {
      const isToggle = e.ctrlKey || e.metaKey;
      const isRange = e.shiftKey;

      syncIntentRef.current = { resetPlayTime: true, autoPlay: true };

      if (isRange && anchorAssetId) {
        const startIdx = filteredIndexById.get(anchorAssetId);
        const endIdx = filteredIndexById.get(entry.id);
        if (startIdx !== undefined && endIdx !== undefined) {
          const lo = Math.min(startIdx, endIdx);
          const hi = Math.max(startIdx, endIdx);
          setSelectedAssetIds((prev) => {
            const next = isToggle ? new Set(prev) : new Set<string>();
            for (let i = lo; i <= hi; i++) {
              next.add(filteredDbAssets[i].id);
            }
            return next;
          });
          setPrimaryAssetId(entry.id);
          return;
        }
      }

      if (isToggle) {
        setSelectedAssetIds((prev) => {
          const next = new Set(prev);
          if (next.has(entry.id)) {
            next.delete(entry.id);
          } else {
            next.add(entry.id);
          }
          return next;
        });
        setPrimaryAssetId(entry.id);
        setAnchorAssetId(entry.id);
        return;
      }

      // Plain click -> single select
      setSelectedAssetIds(new Set([entry.id]));
      setPrimaryAssetId(entry.id);
      setAnchorAssetId(entry.id);

      const srcIdx = sourceIdxByEntryId.get(entry.id);
      const indexedAsset =
        srcIdx !== undefined ? indexAssetBySourceIdx.get(srcIdx) : undefined;
      if (indexedAsset) {
        setSelectedPoseIdx(indexedAsset.firstPoseIdx);
        scrollPoseIntoView(indexedAsset.firstPoseIdx);
      }
    },
    [
      anchorAssetId,
      filteredIndexById,
      filteredDbAssets,
      sourceIdxByEntryId,
      indexAssetBySourceIdx,
      scrollPoseIntoView,
    ],
  );

  const handleAssetsKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        handleSelectAllFiltered();
        return;
      }
      if (e.key === 'Escape' && selectedAssetIds.size > 1) {
        e.preventDefault();
        handleCollapseToSingle();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (filteredDbAssets.length === 0) return;
        e.preventDefault();
        const curIdx = primaryAssetId
          ? (filteredIndexById.get(primaryAssetId) ?? -1)
          : -1;
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = Math.max(
          0,
          Math.min(filteredDbAssets.length - 1, curIdx < 0 ? 0 : curIdx + delta),
        );
        const target = filteredDbAssets[nextIdx];
        if (!target) return;

        syncIntentRef.current = { resetPlayTime: true, autoPlay: true };
        if (e.shiftKey && anchorAssetId) {
          const anchorIdx = filteredIndexById.get(anchorAssetId) ?? nextIdx;
          const lo = Math.min(anchorIdx, nextIdx);
          const hi = Math.max(anchorIdx, nextIdx);
          const next = new Set<string>();
          for (let i = lo; i <= hi; i++) {
            next.add(filteredDbAssets[i].id);
          }
          setSelectedAssetIds(next);
          setPrimaryAssetId(target.id);
        } else {
          setSelectedAssetIds(new Set([target.id]));
          setPrimaryAssetId(target.id);
          setAnchorAssetId(target.id);
        }
      }
    },
    [
      handleSelectAllFiltered,
      handleCollapseToSingle,
      selectedAssetIds.size,
      filteredDbAssets,
      primaryAssetId,
      anchorAssetId,
      filteredIndexById,
    ],
  );

  const getAssetRowKey = useCallback(
    (entry: PoseSearchDatabaseAssetEntry) => entry.id,
    [],
  );

  const renderAssetRow = useCallback(
    (entry: PoseSearchDatabaseAssetEntry) => {
      const isSelected = selectedAssetIds.has(entry.id);
      const isPrimary = entry.id === primaryAssetId;
      const srcIdx = sourceIdxByEntryId.get(entry.id);
      const indexedAsset =
        srcIdx !== undefined ? indexAssetBySourceIdx.get(srcIdx) : undefined;
      const colorCss =
        selectedAssetIds.size > 1
          ? previewSelection.colorCssByEntryId.get(entry.id)
          : undefined;
      const shortName =
        entry.animPath.split('/').pop()?.replace(/\.danim$/i, '') ??
        entry.animPath;

      return (
        <div
          className={`dojo-list-item ${isSelected ? 'selected' : ''} ${isPrimary ? 'primary' : ''}`}
          style={{ opacity: entry.enabled ? 1 : 0.45 }}
          title={entry.animPath}
          onClick={(e) => handleAssetRowClick(entry, e)}
        >
          <span className="dojo-list-item-main">
            <input
              type="checkbox"
              checked={entry.enabled}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) =>
                handleToggleAssetEnabled(entry.id, e.target.checked)
              }
            />
            {colorCss ? (
              <span
                className="dojo-mm-color-dot"
                style={{ backgroundColor: colorCss }}
              />
            ) : (
              <IconFilm size={11} />
            )}
            <span>{shortName}</span>
          </span>
          <span className="dojo-list-item-meta">
            {indexedAsset && (
              <span className="dojo-pill-badge">{indexedAsset.poseCount}p</span>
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
    },
    [
      selectedAssetIds,
      primaryAssetId,
      sourceIdxByEntryId,
      indexAssetBySourceIdx,
      previewSelection.colorCssByEntryId,
      handleAssetRowClick,
      handleToggleAssetEnabled,
      handleRemoveClip,
    ],
  );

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

    const selCount = selectedAssetIds.size;
    const isCapped = previewSelection.overflowCount > 0;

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

        <div
          className="dojo-panel-toolbar"
          style={{ gap: 6, paddingTop: 2, paddingBottom: 4 }}
        >
          <div className="dojo-inspector-search" style={{ flex: 1, margin: 0 }}>
            <IconSearch size={11} />
            <input
              type="text"
              placeholder={`Filter ${dbDoc.assets.length} clips...`}
              value={assetFilter}
              onChange={(e) => setAssetFilter(e.target.value)}
            />
          </div>
        </div>

        <div className="dojo-mm-selection-bar">
          <span className="dojo-mono">
            {isCapped ? (
              <span style={{ color: 'var(--orange-400)' }}>
                {previewSelection.items.length}/{selCount} drawn (cap{' '}
                {MAX_MULTI_PREVIEW_ACTORS})
              </span>
            ) : (
              `${selCount} selected`
            )}
          </span>
          <span className="dojo-mm-selection-bar-actions">
            <RichTooltip simpleText="Select all filtered clips (Ctrl/Cmd+A)">
              <button
                type="button"
                className="dojo-mm-mini-btn"
                disabled={filteredDbAssets.length === 0}
                onClick={handleSelectAllFiltered}
              >
                All ({filteredDbAssets.length})
              </button>
            </RichTooltip>
            {selCount > 1 && (
              <RichTooltip simpleText="Collapse to single active clip (Esc)">
                <button
                  type="button"
                  className="dojo-mm-mini-btn"
                  onClick={handleCollapseToSingle}
                >
                  Single
                </button>
              </RichTooltip>
            )}
          </span>
        </div>

        <div
          className="dojo-mm-list-focus-host"
          tabIndex={0}
          onKeyDown={handleAssetsKeyDown}
        >
          <VirtualList
            items={filteredDbAssets}
            rowHeight={26}
            overscan={8}
            className="dojo-panel-scroll"
            getKey={getAssetRowKey}
            renderRow={renderAssetRow}
            empty={
              <div className="dojo-inspector-empty">
                {dbDoc.assets.length === 0
                  ? 'Add .danim clips above to populate database'
                  : 'No matching clips'}
              </div>
            }
          />
        </div>
      </div>
    );
  }, [
    loading,
    dbDoc,
    selectedAssetIds.size,
    previewSelection.items.length,
    previewSelection.overflowCount,
    addClipPath,
    animOptions,
    assetFilter,
    filteredDbAssets,
    handleAddClip,
    handleSelectAllFiltered,
    handleCollapseToSingle,
    handleAssetsKeyDown,
    getAssetRowKey,
    renderAssetRow,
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

  const getPoseRowKey = useCallback((p: IndexedPoseMetadata) => p.poseIdx, []);

  const renderPoseRow = useCallback(
    (p: IndexedPoseMetadata, rowIndex: number) => {
      const isSel = p.poseIdx === selectedPoseIdx;
      const aInfo = index?.assets[p.indexAssetIdx];
      return (
        <div
          className={`dojo-mm-pose-grid-row ${rowIndex % 2 === 1 ? 'even' : ''} ${isSel ? 'selected' : ''}`}
          onClick={() => handleSelectPose(p.poseIdx)}
        >
          <span className="dojo-mono">#{p.poseIdx}</span>
          <span title={p.clipName}>{p.clipName}</span>
          <span className="dojo-mono">{p.time.toFixed(3)}s</span>
          <span className="dojo-mono">{p.speed.toFixed(2)} m/s</span>
          <span className="dojo-mono">{p.costAddend.toFixed(3)}</span>
          <span className="dojo-mm-pose-grid-flags">
            {aInfo?.looping && (
              <span className="dojo-pill-badge blue">LOOP</span>
            )}
            {p.blockTransition && (
              <span className="dojo-pill-badge orange">BLOCK</span>
            )}
          </span>
        </div>
      );
    },
    [index, selectedPoseIdx, handleSelectPose],
  );

  const poseGridHeader = useMemo(
    () => (
      <div className="dojo-mm-pose-grid-header">
        <span>#Pose</span>
        <span>Clip</span>
        <span>Time</span>
        <span>Speed</span>
        <span>Cost Bias</span>
        <span>Flags</span>
      </div>
    ),
    [],
  );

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

    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar" style={{ gap: 8 }}>
          <MultiPreviewScrubber engine={engine} />

          <div style={{ width: 175 }}>
            <ObjectPicker
              kind="anim"
              value={poseFilterClip}
              options={clipFilterOptions}
              placeholder={`All Clips (${index.numPoses})`}
              onChange={(v) => {
                setPoseFilterClip(v);
                if (v) setFilterPosesToSelected(false);
                posesListRef.current?.scrollToTop();
              }}
            />
          </div>

          <RichTooltip simpleText="Show only poses belonging to currently selected assets">
            <button
              type="button"
              className={`dojo-mm-mini-btn ${filterPosesToSelected && !poseFilterClip ? 'active' : ''}`}
              onClick={() => {
                setPoseFilterClip('');
                setFilterPosesToSelected((v) => !v);
                posesListRef.current?.scrollToTop();
              }}
            >
              Selected ({selectedAssetIds.size})
            </button>
          </RichTooltip>

          <div style={{ width: 132 }}>
            <SpinBox
              value={selectedPoseIdx}
              min={0}
              max={Math.max(0, index.numPoses - 1)}
              step={1}
              precision={0}
              unit={`/${index.numPoses - 1}`}
              onChange={(v) => {
                const target = Math.round(v);
                handleSelectPose(target);
                scrollPoseIntoView(target);
              }}
            />
          </div>

          <span
            className="dojo-mono"
            style={{ fontSize: 10.5, color: 'var(--text-muted)' }}
          >
            {visiblePoses.length.toLocaleString()} poses ·{' '}
            {schemaDoc?.name ?? '-'} ({index.schema.sampleRate} Hz)
          </span>
        </div>

        <VirtualList
          ref={posesListRef}
          items={visiblePoses}
          rowHeight={22}
          overscan={10}
          header={poseGridHeader}
          headerHeight={24}
          className="dojo-mm-pose-grid"
          getKey={getPoseRowKey}
          renderRow={renderPoseRow}
          empty={<div className="dojo-inspector-empty">No matching poses</div>}
        />
      </div>
    );
  }, [
    index,
    building,
    engine,
    poseFilterClip,
    filterPosesToSelected,
    selectedAssetIds.size,
    clipFilterOptions,
    selectedPoseIdx,
    schemaDoc,
    visiblePoses,
    handleSelectPose,
    scrollPoseIntoView,
    poseGridHeader,
    getPoseRowKey,
    renderPoseRow,
  ]);

  const selectedTotalPoses = useMemo(() => {
    let total = 0;
    for (let i = 0; i < previewSelection.items.length; i++) {
      total += previewSelection.items[i].indexAsset.poseCount;
    }
    return total;
  }, [previewSelection.items]);

  const renderDetailsPanel = useCallback(() => {
    if (loading || !dbDoc) {
      return (
        <PropertyInspector emptyText={loading ? 'Loading...' : 'No data'} />
      );
    }

    const singleSelectedEntry =
      selectedEntries.length === 1 ? selectedEntries[0] : null;

    const updateSelectedEntries = (
      patch: Partial<PoseSearchDatabaseAssetEntry>,
      rebuildAfter = false,
    ) => {
      if (selectedAssetIds.size === 0) return;
      const nextDb: PoseSearchDatabaseDoc = {
        ...dbDoc,
        assets: dbDoc.assets.map((a) =>
          selectedAssetIds.has(a.id) ? { ...a, ...patch } : a,
        ),
      };
      setDbDoc(nextDb);
      setDirty(true);
      onDirtyChange(asset.path, true);
      if (rebuildAfter) {
        syncIntentRef.current = { resetPlayTime: false };
        void rebuildIndexFromDoc(nextDb);
      }
    };

    const allEnabled =
      selectedEntries.length > 0 && selectedEntries.every((e) => e.enabled);
    const allDisableReselect =
      selectedEntries.length > 0 &&
      selectedEntries.every((e) => e.disableReselection);
    const firstBias = selectedEntries[0]?.costBias ?? 0;

    return (
      <PropertyInspector>
        {singleSelectedEntry && (
          <PropertyCategory title="Selected Clip">
            <PropertyRow label="Asset" readonly>
              <TelemetryValue
                value={singleSelectedEntry.animPath}
                tone="orange"
              />
            </PropertyRow>
            <PropertyRow label="Enabled" fieldPath="entry.enabled">
              <BoolToggle
                checked={singleSelectedEntry.enabled}
                onChange={(v) => updateSelectedEntries({ enabled: v }, true)}
              />
            </PropertyRow>
            <PropertyRow
              label="Disable Reselect"
              fieldPath="entry.disableReselection"
              description="Prevents jumping to other frames of this same clip while it is playing."
            >
              <BoolToggle
                checked={singleSelectedEntry.disableReselection}
                onChange={(v) =>
                  updateSelectedEntries({ disableReselection: v })
                }
              />
            </PropertyRow>
            <PropertyRow
              label="Cost Bias"
              fieldPath="entry.costBias"
              description="Per-clip cost addend (negative favors clip, positive penalizes)."
            >
              <SpinBox
                value={singleSelectedEntry.costBias}
                min={-1}
                max={1}
                step={0.005}
                precision={3}
                onChange={(v) => updateSelectedEntries({ costBias: v })}
              />
            </PropertyRow>
            <PropertyRow
              label="Range Start"
              fieldPath="entry.samplingRange[0]"
              description="[0, 0] indexes the full clip duration."
            >
              <SpinBox
                value={singleSelectedEntry.samplingRange[0]}
                min={0}
                max={30}
                step={0.05}
                precision={2}
                unit="s"
                onChange={(v) =>
                  updateSelectedEntries({
                    samplingRange: [v, singleSelectedEntry.samplingRange[1]],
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
                value={singleSelectedEntry.samplingRange[1]}
                min={0}
                max={30}
                step={0.05}
                precision={2}
                unit="s"
                onChange={(v) =>
                  updateSelectedEntries({
                    samplingRange: [singleSelectedEntry.samplingRange[0], v],
                  })
                }
              />
            </PropertyRow>
          </PropertyCategory>
        )}

        {selectedEntries.length > 1 && (
          <PropertyCategory
            title={`Selected Clips (${selectedEntries.length})`}
          >
            <PropertyRow label="Preview Actors" readonly>
              <TelemetryValue
                value={
                  previewSelection.overflowCount > 0
                    ? `${previewSelection.items.length} / ${previewSelection.totalIndexedSelected} (cap ${MAX_MULTI_PREVIEW_ACTORS})`
                    : `${previewSelection.items.length} active`
                }
                tone={previewSelection.overflowCount > 0 ? 'yellow' : 'blue'}
              />
            </PropertyRow>
            <PropertyRow label="Preview Poses" readonly>
              <TelemetryValue value={selectedTotalPoses} />
            </PropertyRow>
            <PropertyRow
              label="Enabled (All)"
              fieldPath="entries.enabled"
              description="Batch enable or disable all selected clips."
            >
              <BoolToggle
                checked={allEnabled}
                onChange={(v) => updateSelectedEntries({ enabled: v }, true)}
              />
            </PropertyRow>
            <PropertyRow
              label="Disable Reselect"
              fieldPath="entries.disableReselection"
              description="Batch toggle Disable Reselection for all selected clips."
            >
              <BoolToggle
                checked={allDisableReselect}
                onChange={(v) =>
                  updateSelectedEntries({ disableReselection: v })
                }
              />
            </PropertyRow>
            <PropertyRow
              label="Cost Bias (Batch)"
              fieldPath="entries.costBias"
              description="Sets the same per-clip cost addend on all selected clips."
            >
              <SpinBox
                value={firstBias}
                min={-1}
                max={1}
                step={0.005}
                precision={3}
                onChange={(v) => updateSelectedEntries({ costBias: v })}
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
                syncIntentRef.current = { resetPlayTime: false };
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

          <PropertyRow
            label="Normalization Set"
            fieldPath="db.normalizationSetPath"
            description="Shared MAD Normalization Set (.dnorm.json) so multi-bucket Chooser costs stay comparable."
          >
            <ObjectPicker
              kind="normalization_set"
              value={dbDoc.normalizationSetPath ?? ''}
              options={normSetOptions}
              placeholder="None (Self MAD)"
              onChange={(v) =>
                mutateDb((p) => ({ ...p, normalizationSetPath: v }))
              }
              onLocate={
                dbDoc.normalizationSetPath
                  ? () => {
                      const found = normSetByPath.get(
                        dbDoc.normalizationSetPath!,
                      );
                      if (found) onOpenAsset(found);
                    }
                  : undefined
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Database Tags"
            fieldPath="db.tags"
            description="Comma-separated runtime tags exposed to Chooser / ABP when active (e.g. Pivots)."
          >
            <input
              type="text"
              className="dojo-input compact"
              placeholder="e.g. Pivots"
              value={(dbDoc.tags ?? []).join(', ')}
              onChange={(e) => {
                const parsed = e.target.value
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean);
                mutateDb((p) => ({ ...p, tags: parsed }));
              }}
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

          <PropertyRow label="PlayRate Min" fieldPath="db.playRateRange[0]">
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

          <PropertyRow label="PlayRate Max" fieldPath="db.playRateRange[1]">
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
    selectedEntries,
    selectedAssetIds,
    previewSelection.items.length,
    previewSelection.totalIndexedSelected,
    previewSelection.overflowCount,
    selectedTotalPoses,
    schemaOptions,
    schemaEntries,
    normSetOptions,
    normSetByPath,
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
      engine,
      snap,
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
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            alwaysEnabled: true,
            onSave: handleSave,
            tooltip: 'Save .dmm.json (Cmd/Ctrl + S)',
          }}
          center={
            <RichTooltip simpleText="Rebuild Pose Search Index">
              <button
                type="button"
                className="dojo-btn primary"
                disabled={building}
                onClick={() => void handleRebuild()}
              >
                <IconRefresh size={12} />
                <span>{building ? 'Building...' : 'Rebuild Index'}</span>
              </button>
            </RichTooltip>
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="motion_db_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
