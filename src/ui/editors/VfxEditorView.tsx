import { jsonRenameDraft, renamedJson } from './assetRenameDraft';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DockviewApi } from 'dockview-react';
import { dojoAssetManager } from '../../engine/assets/DojoAssetManager';
import type { DojoEngine } from '../../engine/DojoEngine';
import {
  BUILTIN_MESH_URIS,
  BUILTIN_TEXTURE_URIS,
  VfxDocument,
  VfxLayerDoc,
  VfxLayerKind,
  VfxMaterialBlendMode,
  VfxMaterialDoc,
  VfxModuleCall,
  VfxParticleLayerDoc,
  VfxParticleRenderMode,
  cloneVfxDoc,
  createDefaultVfxDoc,
  dojoVfxDocCache,
  getVfxModuleDef,
  listProceduralVfxLayerMeta,
  listVfxModules,
  normalizeVfxDoc,
} from '../../engine/vfx/schema';
import {
  DockPanelDef,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import {
  IconCharacter,
  IconCube,
  IconEye,
  IconFolder,
  IconLoop,
  IconPause,
  IconPlay,
  IconPlus,
  IconReset,
  IconSliders,
  IconSparkles,
  IconStepForward,
  IconTrash,
} from '../icons/DojoIcons';
import {
  BoolToggle,
  JsonPayloadField,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SegmentedControl,
  SelectField,
  SpinBox,
  TextField,
  Vec3Input,
} from '../inspector';
import { VirtualList } from '../primitives/VirtualList';
import { ViewportPanel } from '../viewport/ViewportPanel';
import {
  VfxModulePayloadInspector,
  VfxProceduralPropsInspector,
} from './VfxModulePayloadInspector';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';
import { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';

type VfxSelection =
  | { kind: 'system' }
  | { kind: 'layer'; layerId: string }
  | { kind: 'module'; layerId: string; stage: 'init' | 'update'; index: number };

const BLEND_OPTIONS: Array<{ value: VfxMaterialBlendMode; label: string }> = [
  { value: 'premultiplied', label: 'Premultiplied (Anime)' },
  { value: 'additive', label: 'Additive (HDR Glow)' },
  { value: 'alpha', label: 'Alpha Blend' },
  { value: 'multiply', label: 'Multiply (Shadow)' },
];

const PARTICLE_RENDER_OPTIONS: Array<{ value: VfxParticleRenderMode; label: string }> = [
  { value: 'billboard', label: 'Billboard' },
  { value: 'stretchedBillboard', label: 'Stretched Billboard' },
  { value: 'horizontalBillboard', label: 'Horizontal Billboard' },
  { value: 'mesh', label: '3D Mesh' },
];

const SPEED_OPTIONS = [
  { value: '0.25', label: '0.25x' },
  { value: '0.5', label: '0.5x' },
  { value: '1', label: '1.0x' },
  { value: '2', label: '2.0x' },
];

function createDefaultLayer(kind: VfxLayerKind, index: number): VfxLayerDoc {
  const id = `${kind}_${index}`;
  if (kind === 'mesh') {
    return {
      id,
      name: `Mesh Layer ${index}`,
      kind: 'mesh',
      enabled: true,
      timing: { delay: 0, duration: 0.6 },
      mesh: 'builtin://mesh/slashArc',
      transform: { position: [0, 1.0, 0], scale: 1.0 },
      material: {
        preset: 'anime_uber',
        blend: 'premultiplied',
        mainTex: 'builtin://mask/slashStreak',
        dissolveTex: 'builtin://noise/fbm',
        dissolve: {
          progress: { curve: [[0, 0], [0.4, 0.1], [1, 1]] },
          sharpness: 0.92,
          edgeWidth: 0.12,
          edgeColor: '#fff2cc',
          edgeHdr: 3.4,
        },
        colorRamp: {
          outer: '#1a040c',
          mid: '#ff5a1f',
          core: '#fff8e6',
          hdrBoost: 2.3,
        },
      },
    };
  }
  if (kind === 'particles') {
    return {
      id,
      name: `Particles ${index}`,
      kind: 'particles',
      enabled: true,
      maxParticles: 96,
      space: 'local',
      timing: { delay: 0, duration: 1.0 },
      spawn: { bursts: [{ time: 0, count: { range: [18, 28] } }] },
      init: [
        { type: 'shapeSphere', radius: 0.25 },
        { type: 'velocityRadial', speed: { range: [2, 5] }, upwardBias: 0.4 },
        { type: 'lifetime', value: { range: [0.3, 0.7] } },
        { type: 'size', value: { range: [0.06, 0.14] } },
      ],
      update: [
        { type: 'gravity', value: [0, -8.5, 0] },
        { type: 'drag', coefficient: 2.0 },
        { type: 'sizeOverLife', curve: [[0, 1], [1, 0]] },
      ],
      render: {
        mode: 'stretchedBillboard',
        velocityScale: 0.06,
        material: {
          preset: 'anime_uber',
          blend: 'additive',
          mainTex: 'builtin://mask/sparkDiamond',
          colorRamp: {
            outer: '#ff3010',
            mid: '#ff7a29',
            core: '#ffffff',
            hdrBoost: 2.8,
          },
        },
      },
    };
  }
  if (kind === 'ribbon') {
    return {
      id,
      name: `Ribbon Trail ${index}`,
      kind: 'ribbon',
      enabled: true,
      timing: { delay: 0, duration: 0.75 },
      mode: 'weaponArc',
      maxSegments: 48,
      lifetime: 0.28,
      bladeLength: 1.15,
      bladeAxis: [0, 0, 1],
      subdivisions: 2,
      transform: {
        position: [0, 1.05, 0],
        rotationDeg: { curve: [[0, [0, -90, 0]], [0.5, [0, 80, 0]], [1, [0, 120, 0]]] },
      },
      material: {
        preset: 'anime_uber',
        blend: 'premultiplied',
        mainTex: 'builtin://mask/slashStreak',
        colorRamp: {
          outer: '#0d0626',
          mid: '#3ce8ff',
          core: '#ffffff',
          hdrBoost: 2.4,
        },
      },
    };
  }
  if (kind === 'light') {
    return {
      id,
      name: `Point Light ${index}`,
      kind: 'light',
      enabled: true,
      timing: { delay: 0, duration: 0.5 },
      transform: { position: [0, 1.0, 0] },
      color: '#ff9044',
      intensity: { curve: [[0, 4.0], [1, 0.0]] },
      distance: 8.0,
      decay: 1.6,
    };
  }
  return {
    id,
    name: `Procedural ${index}`,
    kind: 'procedural',
    enabled: true,
    timing: { delay: 0, duration: 1.5, loop: true },
    proceduralType: 'builtin/lightning_arc',
    props: {
      start: [-1.1, 0.6, 0],
      end: [1.1, 1.4, 0],
      preset: 'azure',
    },
  };
}

/**
 * Isolated high-frequency timeline scrub strip so playback cursor polling only re-renders
 * this thin footer bar instead of the entire VFX editor tree & inspector.
 */
const VfxTimelineStrip = memo(function VfxTimelineStrip({
  engine,
  doc,
  isActive,
  selectedLayerId,
  onSelectLayer,
  showGround,
  showSilhouette,
  onToggleGround,
  onToggleSilhouette,
}: {
  engine: DojoEngine;
  doc: VfxDocument;
  isActive: boolean;
  selectedLayerId: string | null;
  onSelectLayer: (id: string) => void;
  showGround: boolean;
  showSilhouette: boolean;
  onToggleGround: () => void;
  onToggleSilhouette: () => void;
}) {
  const [playState, setPlayState] = useState(() => engine.getVfxPreviewState());

  useEffect(() => {
    if (!isActive) return;
    let raf = 0;
    const poll = () => {
      setPlayState(engine.getVfxPreviewState());
      raf = requestAnimationFrame(poll);
    };
    raf = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(raf);
  }, [engine, isActive]);

  const duration = Math.max(0.05, doc.duration);
  const displayTime = playState.loop
    ? playState.elapsed % duration
    : Math.min(duration, playState.elapsed);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: '8px 10px',
        background: 'var(--bg-panel)',
        borderTop: '1px solid var(--border-subtle)',
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="dojo-btn compact"
          onClick={() => {
            engine.setVfxPreviewOptions({ paused: !playState.paused });
            setPlayState(engine.getVfxPreviewState());
          }}
          title={playState.paused ? 'Play' : 'Pause'}
        >
          {playState.paused ? <IconPlay size={12} /> : <IconPause size={12} />}
          <span>{playState.paused ? 'Play' : 'Pause'}</span>
        </button>

        <button
          type="button"
          className="dojo-btn compact subtle"
          onClick={() => {
            engine.stepVfxPreview(1 / 60);
            setPlayState(engine.getVfxPreviewState());
          }}
          title="Step +1 Frame (1/60s)"
        >
          <IconStepForward size={12} />
        </button>

        <button
          type="button"
          className="dojo-btn compact subtle"
          onClick={() => {
            engine.restartVfxPreview();
            engine.setVfxPreviewOptions({ paused: false });
            setPlayState(engine.getVfxPreviewState());
          }}
          title="Restart Playback"
        >
          <IconReset size={12} />
        </button>

        <button
          type="button"
          className={`dojo-btn compact ${playState.loop ? 'active' : 'subtle'}`}
          onClick={() => {
            engine.setVfxPreviewOptions({ loop: !playState.loop });
            setPlayState(engine.getVfxPreviewState());
          }}
          title="Toggle Loop"
        >
          <IconLoop size={12} />
        </button>

        <div style={{ width: 170 }}>
          <SegmentedControl
            value={String(playState.speed)}
            options={SPEED_OPTIONS}
            onChange={(v) => {
              engine.setVfxPreviewOptions({ speed: Number(v) });
              setPlayState(engine.getVfxPreviewState());
            }}
          />
        </div>

        <button
          type="button"
          className={`dojo-btn compact ${showGround ? 'active' : 'subtle'}`}
          onClick={onToggleGround}
          title="Toggle Ground Stage (Depth Intersection Test)"
        >
          <IconEye size={11} />
          <span>Ground</span>
        </button>

        <button
          type="button"
          className={`dojo-btn compact ${showSilhouette ? 'active' : 'subtle'}`}
          onClick={onToggleSilhouette}
          title="Toggle Reference Character Silhouette"
        >
          <IconCharacter size={11} />
          <span>Ref Char</span>
        </button>

        <div
          style={{
            marginLeft: 'auto',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-secondary)',
          }}
        >
          <span>
            t = {displayTime.toFixed(3)}s / {duration.toFixed(2)}s
          </span>
          <span>Particles: {playState.activeParticles}</span>
        </div>
      </div>

      {/* Scrub Slider */}
      <input
        type="range"
        min={0}
        max={duration}
        step={0.005}
        value={displayTime}
        onChange={(e) => {
          engine.seekVfxPreview(Number(e.target.value), true);
          setPlayState(engine.getVfxPreviewState());
        }}
        style={{ width: '100%', accentColor: '#f43f5e' }}
      />

      {/* Compact Per-Layer Timing Bars */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
          maxHeight: 84,
          overflowY: 'auto',
        }}
      >
        {doc.layers.map((layer) => {
          const delay = Math.max(0, layer.timing?.delay ?? 0);
          const dur = Math.max(0.02, layer.timing?.duration ?? duration - delay);
          const leftPct = Math.min(100, (delay / duration) * 100);
          const widthPct = Math.min(100 - leftPct, (dur / duration) * 100);
          const isSel = selectedLayerId === layer.id;
          return (
            <div
              key={layer.id}
              onClick={() => onSelectLayer(layer.id)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                cursor: 'pointer',
                opacity: layer.enabled === false ? 0.45 : 1,
                fontSize: 10,
              }}
            >
              <span
                style={{
                  width: 110,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: isSel ? '#fda4af' : 'var(--text-muted)',
                  fontWeight: isSel ? 600 : 400,
                }}
              >
                {layer.name || layer.id}
              </span>
              <div
                style={{
                  flex: 1,
                  height: 10,
                  background: 'rgba(255,255,255,0.05)',
                  borderRadius: 3,
                  position: 'relative',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    left: `${leftPct}%`,
                    width: `${Math.max(2, widthPct)}%`,
                    top: 1,
                    bottom: 1,
                    borderRadius: 2,
                    background: isSel
                      ? 'rgba(244, 63, 94, 0.72)'
                      : 'rgba(148, 163, 184, 0.42)',
                  }}
                />
                <div
                  style={{
                    position: 'absolute',
                    left: `${Math.min(100, (displayTime / duration) * 100)}%`,
                    top: 0,
                    bottom: 0,
                    width: 1.5,
                    background: '#f43f5e',
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});

const JsonObjectEditor = memo(function JsonObjectEditor({
  value,
  onCommit,
}: {
  value: Record<string, unknown>;
  onCommit: (next: Record<string, unknown>) => void;
}) {
  const serialized = useMemo(() => JSON.stringify(value, null, 2), [value]);
  const [text, setText] = useState(serialized);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setText(serialized);
    setError(null);
  }, [serialized]);

  return (
    <JsonPayloadField
      value={text}
      error={error}
      onChange={(nextText) => {
        setText(nextText);
        try {
          const parsed = JSON.parse(nextText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            setError('Expected a JSON object');
            return;
          }
          setError(null);
          onCommit(parsed as Record<string, unknown>);
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Invalid JSON');
        }
      }}
    />
  );
});

export function VfxEditorView({
  asset,
  engine,
  snap,
  isActive = true,
  dockRef,
  onDockStateChange,
  renderContentBrowser,
  onDirtyChange,
  onToast,
}: AssetEditorProps) {
  const [doc, setDoc] = useState<VfxDocument>(() => createDefaultVfxDoc(asset.name));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selection, setSelection] = useState<VfxSelection>({ kind: 'system' });
  const [showGround, setShowGround] = useState(true);
  const [showSilhouette, setShowSilhouette] = useState(false);
  const [seed, setSeed] = useState(1337);

  const docRef = useRef<VfxDocument>(doc);
  docRef.current = doc;
  const loadedRef = useRef(false);

  const textureOptions = useMemo(
    () => [
      { value: '', label: '(None)' },
      ...BUILTIN_TEXTURE_URIS.map((u) => ({
        value: u,
        label: u.replace('builtin://', ''),
      })),
    ],
    [],
  );

  const meshOptions = useMemo(
    () =>
      BUILTIN_MESH_URIS.map((u) => ({
        value: u,
        label: u.replace('builtin://mesh/', ''),
      })),
    [],
  );

  const proceduralOptions = useMemo(
    () =>
      listProceduralVfxLayerMeta().map((d) => ({
        value: d.type,
        label: d.label,
      })),
    [],
  );

  const proceduralMetaByType = useMemo(
    () => new Map(listProceduralVfxLayerMeta().map((d) => [d.type, d])),
    [],
  );

  const initModuleOptions = useMemo(() => listVfxModules('init'), []);
  const updateModuleOptions = useMemo(() => listVfxModules('update'), []);

  const syncPreview = useCallback(
    (nextDoc: VfxDocument, preserveTime = true) => {
      engine.setPreviewVfxDoc(nextDoc, {
        seed,
        loop: nextDoc.loop,
        showGround,
        showSilhouette,
        preserveTime,
      });
    },
    [engine, seed, showGround, showSilhouette],
  );

  const mutateDoc = useCallback(
    (updater: (prev: VfxDocument) => VfxDocument) => {
      setDoc((prev) => {
        const next = updater(cloneVfxDoc(prev));
        docRef.current = next;
        syncPreview(next, true);
        return next;
      });
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange, syncPreview],
  );

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const normalized = normalizeVfxDoc(docRef.current, asset.name);
      await dojoAssetManager.saveVfxDoc(asset.path, normalized);
      dojoVfxDocCache.prime(asset.path, normalized);
      setDoc(normalized);
      setDirty(false);
      onDirtyChange(asset.path, false);
      onToast(`Saved assets/${asset.path}`, 'success');
    } catch (err) {
      onToast(
        `Save VFX failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.name, asset.path, onDirtyChange, onToast]);

  useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'vfx_editor',
    isActive,
    engine,
    loadAsset: async (signal) => {
      const loaded = await dojoAssetManager.loadVfxDoc(asset.path);
      if (signal.cancelled) return;
      loadedRef.current = true;
      docRef.current = loaded;
      setDoc(loaded);
      setDirty(false);
      onDirtyChange(asset.path, false);
      if (loaded.layers.length > 0) {
        setSelection({ kind: 'layer', layerId: loaded.layers[0].id });
      }
      engine.setPreviewVfxDoc(loaded, {
        seed,
        loop: loaded.loop,
        showGround,
        showSilhouette,
        preserveTime: false,
      });
      engine.resetPreviewCamera(3.6, 0.34);
    },
    onActivate: (ctx) => {
      if (!ctx.resumed && loadedRef.current) {
        engine.setPreviewVfxDoc(docRef.current, {
          seed,
          loop: docRef.current.loop,
          showGround,
          showSilhouette,
          preserveTime: false,
        });
      }
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => jsonRenameDraft(asset.path, docRef.current, { dirty, seed, showGround, showSilhouette }),
      restore: draft => {
        const restored = renamedJson(draft);
        docRef.current = restored;
        setDoc(restored);
        setDirty(draft.state.dirty);
        setSeed(draft.state.seed);
        setShowGround(draft.state.showGround);
        setShowSilhouette(draft.state.showSilhouette);
        onDirtyChange(asset.path, draft.state.dirty);
      },
    },
  });

  const handleToggleGround = useCallback(() => {
    setShowGround((prev) => {
      const next = !prev;
      engine.setVfxPreviewOptions({ showGround: next });
      return next;
    });
  }, [engine]);

  const handleToggleSilhouette = useCallback(() => {
    setShowSilhouette((prev) => {
      const next = !prev;
      engine.setVfxPreviewOptions({ showSilhouette: next });
      return next;
    });
  }, [engine]);

  const handleAddLayer = useCallback(
    (kind: VfxLayerKind) => {
      let createdId = '';
      mutateDoc((prev) => {
        const layer = createDefaultLayer(kind, prev.layers.length + 1);
        createdId = layer.id;
        prev.layers.push(layer);
        return prev;
      });
      if (createdId) setSelection({ kind: 'layer', layerId: createdId });
    },
    [mutateDoc],
  );

  const handleDeleteLayer = useCallback(
    (layerId: string) => {
      mutateDoc((prev) => {
        prev.layers = prev.layers.filter((l) => l.id !== layerId);
        return prev;
      });
      setSelection({ kind: 'system' });
    },
    [mutateDoc],
  );

  const handleSelectLayerById = useCallback((layerId: string) => {
    setSelection({ kind: 'layer', layerId });
  }, []);

  const selectedLayerId =
    selection.kind === 'layer' || selection.kind === 'module'
      ? selection.layerId
      : null;

  const selectedLayer = useMemo(
    () =>
      selectedLayerId
        ? doc.layers.find((l) => l.id === selectedLayerId) ?? null
        : null,
    [doc.layers, selectedLayerId],
  );

  // ==================== Left Panel: Layer & Module Tree ====================

  const renderLayerRow = useCallback(
    (layer: VfxLayerDoc) => {
      const isSelected =
        selection.kind === 'layer' && selection.layerId === layer.id;
      return (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 8px',
            borderRadius: 4,
            cursor: 'pointer',
            background: isSelected ? 'rgba(244, 63, 94, 0.18)' : 'transparent',
            border: isSelected
              ? '1px solid rgba(244, 63, 94, 0.45)'
              : '1px solid transparent',
            fontSize: 11,
          }}
          onClick={() => setSelection({ kind: 'layer', layerId: layer.id })}
        >
          <input
            type="checkbox"
            checked={layer.enabled !== false}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const checked = e.target.checked;
              mutateDoc((prev) => {
                const target = prev.layers.find((l) => l.id === layer.id);
                if (target) target.enabled = checked;
                return prev;
              });
            }}
          />
          <span
            style={{
              fontSize: 9,
              textTransform: 'uppercase',
              padding: '1px 4px',
              borderRadius: 3,
              background: 'rgba(255,255,255,0.08)',
              color: '#fda4af',
              fontFamily: 'var(--font-mono)',
            }}
          >
            {layer.kind.slice(0, 4)}
          </span>
          <span
            style={{
              flex: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {layer.name || layer.id}
          </span>
          <button
            type="button"
            className="dojo-icon-btn sm"
            title="Delete Layer"
            onClick={(e) => {
              e.stopPropagation();
              handleDeleteLayer(layer.id);
            }}
          >
            <IconTrash size={11} />
          </button>
        </div>
      );
    },
    [selection, mutateDoc, handleDeleteLayer],
  );

  const getLayerKey = useCallback((l: VfxLayerDoc) => l.id, []);

  const renderLayersPanel = useCallback(() => {
    const particleLayer =
      selectedLayer?.kind === 'particles' ? selectedLayer : null;

    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          overflow: 'hidden',
          padding: 8,
          gap: 8,
        }}
      >
        <button
          type="button"
          className={`dojo-btn compact ${selection.kind === 'system' ? 'active' : 'subtle'}`}
          onClick={() => setSelection({ kind: 'system' })}
          style={{ justifyContent: 'flex-start' }}
        >
          <IconSparkles size={12} />
          <span>System: {doc.name}</span>
        </button>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {(['mesh', 'particles', 'ribbon', 'light', 'procedural'] as VfxLayerKind[]).map(
            (k) => (
              <button
                key={k}
                type="button"
                className="dojo-btn compact subtle"
                onClick={() => handleAddLayer(k)}
              >
                <IconPlus size={10} />
                <span>{k}</span>
              </button>
            ),
          )}
        </div>

        <div style={{ flex: 1, minHeight: 120, overflow: 'hidden' }}>
          <VirtualList<VfxLayerDoc>
            items={doc.layers}
            rowHeight={30}
            getKey={getLayerKey}
            renderRow={renderLayerRow}
            style={{ height: '100%' }}
          />
        </div>

        {particleLayer && (
          <div
            style={{
              borderTop: '1px solid var(--border-subtle)',
              paddingTop: 8,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              maxHeight: '45%',
              overflowY: 'auto',
            }}
          >
            <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text-muted)' }}>
              PARTICLE INIT MODULES ({particleLayer.init?.length ?? 0})
            </div>
            {(particleLayer.init ?? []).map((mod, idx) => {
              const isSel =
                selection.kind === 'module' &&
                selection.layerId === particleLayer.id &&
                selection.stage === 'init' &&
                selection.index === idx;
              return (
                <div
                  key={`init_${idx}_${mod.type}`}
                  onClick={() =>
                    setSelection({
                      kind: 'module',
                      layerId: particleLayer.id,
                      stage: 'init',
                      index: idx,
                    })
                  }
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '3px 6px',
                    borderRadius: 3,
                    fontSize: 11,
                    cursor: 'pointer',
                    background: isSel ? 'rgba(244, 63, 94, 0.2)' : 'rgba(255,255,255,0.03)',
                  }}
                >
                  <span>{mod.type}</span>
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      mutateDoc((prev) => {
                        const t = prev.layers.find(
                          (l): l is VfxParticleLayerDoc =>
                            l.id === particleLayer.id && l.kind === 'particles',
                        );
                        if (t?.init) t.init.splice(idx, 1);
                        return prev;
                      });
                      setSelection({ kind: 'layer', layerId: particleLayer.id });
                    }}
                  >
                    <IconTrash size={10} />
                  </button>
                </div>
              );
            })}
            <SelectField
              value=""
              options={[
                { value: '', label: '+ Add Init Module...' },
                ...initModuleOptions.map((m) => ({ value: m.type, label: m.label })),
              ]}
              onChange={(modType) => {
                if (!modType) return;
                const def = getVfxModuleDef('init', modType);
                const nextMod: VfxModuleCall = { type: modType };
                if (def) {
                  for (const [k, ps] of Object.entries(def.params)) {
                    nextMod[k] = structuredClone(ps.default);
                  }
                }
                mutateDoc((prev) => {
                  const t = prev.layers.find(
                    (l): l is VfxParticleLayerDoc =>
                      l.id === particleLayer.id && l.kind === 'particles',
                  );
                  if (t) {
                    t.init = [...(t.init ?? []), nextMod];
                  }
                  return prev;
                });
              }}
            />

            <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text-muted)', marginTop: 4 }}>
              PARTICLE UPDATE MODULES ({particleLayer.update?.length ?? 0})
            </div>
            {(particleLayer.update ?? []).map((mod, idx) => {
              const isSel =
                selection.kind === 'module' &&
                selection.layerId === particleLayer.id &&
                selection.stage === 'update' &&
                selection.index === idx;
              return (
                <div
                  key={`upd_${idx}_${mod.type}`}
                  onClick={() =>
                    setSelection({
                      kind: 'module',
                      layerId: particleLayer.id,
                      stage: 'update',
                      index: idx,
                    })
                  }
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '3px 6px',
                    borderRadius: 3,
                    fontSize: 11,
                    cursor: 'pointer',
                    background: isSel ? 'rgba(244, 63, 94, 0.2)' : 'rgba(255,255,255,0.03)',
                  }}
                >
                  <span>{mod.type}</span>
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      mutateDoc((prev) => {
                        const t = prev.layers.find(
                          (l): l is VfxParticleLayerDoc =>
                            l.id === particleLayer.id && l.kind === 'particles',
                        );
                        if (t?.update) t.update.splice(idx, 1);
                        return prev;
                      });
                      setSelection({ kind: 'layer', layerId: particleLayer.id });
                    }}
                  >
                    <IconTrash size={10} />
                  </button>
                </div>
              );
            })}
            <SelectField
              value=""
              options={[
                { value: '', label: '+ Add Update Module...' },
                ...updateModuleOptions.map((m) => ({ value: m.type, label: m.label })),
              ]}
              onChange={(modType) => {
                if (!modType) return;
                const def = getVfxModuleDef('update', modType);
                const nextMod: VfxModuleCall = { type: modType };
                if (def) {
                  for (const [k, ps] of Object.entries(def.params)) {
                    nextMod[k] = structuredClone(ps.default);
                  }
                }
                mutateDoc((prev) => {
                  const t = prev.layers.find(
                    (l): l is VfxParticleLayerDoc =>
                      l.id === particleLayer.id && l.kind === 'particles',
                  );
                  if (t) {
                    t.update = [...(t.update ?? []), nextMod];
                  }
                  return prev;
                });
              }}
            />
          </div>
        )}
      </div>
    );
  }, [
    doc.name,
    doc.layers,
    selection,
    selectedLayer,
    getLayerKey,
    renderLayerRow,
    handleAddLayer,
    initModuleOptions,
    updateModuleOptions,
    mutateDoc,
  ]);

  // ==================== Center Panel: 3D Viewport + Timeline ====================

  const renderViewportPanel = useCallback(() => {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
          <ViewportPanel
            engine={engine}
            snap={snap}
            mode="vfx_editor"
            isActive={isActive}
          />
        </div>
        <VfxTimelineStrip
          engine={engine}
          doc={doc}
          isActive={isActive}
          selectedLayerId={selectedLayerId}
          onSelectLayer={handleSelectLayerById}
          showGround={showGround}
          showSilhouette={showSilhouette}
          onToggleGround={handleToggleGround}
          onToggleSilhouette={handleToggleSilhouette}
        />
      </div>
    );
  }, [
    engine,
    snap,
    isActive,
    doc,
    selectedLayerId,
    handleSelectLayerById,
    showGround,
    showSilhouette,
    handleToggleGround,
    handleToggleSilhouette,
  ]);

  // ==================== Material Inspector Helper ====================

  const renderUberMaterialSection = useCallback(
    (
      mat: VfxMaterialDoc,
      updateMat: (fn: (m: VfxMaterialDoc) => void) => void,
    ) => {
      return (
        <>
          <PropertyCategory title="Anime Uber Material" defaultOpen>
            <PropertyRow label="Blend Mode">
              <SelectField
                value={mat.blend ?? 'additive'}
                options={BLEND_OPTIONS}
                onChange={(v) =>
                  updateMat((m) => {
                    m.blend = v as VfxMaterialBlendMode;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Main Texture">
              <SelectField
                value={mat.mainTex ?? ''}
                options={textureOptions}
                onChange={(v) =>
                  updateMat((m) => {
                    m.mainTex = v || undefined;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Mask Texture">
              <SelectField
                value={mat.maskTex ?? ''}
                options={textureOptions}
                onChange={(v) =>
                  updateMat((m) => {
                    m.maskTex = v || undefined;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Polar UV">
              <BoolToggle
                checked={Boolean(mat.polarUv)}
                onChange={(v) =>
                  updateMat((m) => {
                    m.polarUv = v;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="UV Scroll U">
              <SpinBox
                value={mat.uvScroll?.[0] ?? 0}
                step={0.1}
                onChange={(v) =>
                  updateMat((m) => {
                    m.uvScroll = [v, m.uvScroll?.[1] ?? 0];
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="UV Scroll V">
              <SpinBox
                value={mat.uvScroll?.[1] ?? 0}
                step={0.1}
                onChange={(v) =>
                  updateMat((m) => {
                    m.uvScroll = [m.uvScroll?.[0] ?? 0, v];
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Camera Offset">
              <SpinBox
                value={mat.cameraOffset ?? 0}
                min={-1}
                max={2}
                step={0.02}
                unit="m"
                onChange={(v) =>
                  updateMat((m) => {
                    m.cameraOffset = v;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Soft Depth Fade">
              <SpinBox
                value={mat.depthFade ?? 0}
                min={0}
                max={5}
                step={0.05}
                unit="m"
                onChange={(v) =>
                  updateMat((m) => {
                    m.depthFade = v;
                  })
                }
              />
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory title="3-Stop HDR Color Ramp" defaultOpen>
            <PropertyRow label="Enable Ramp">
              <BoolToggle
                checked={Boolean(mat.colorRamp)}
                onChange={(v) =>
                  updateMat((m) => {
                    m.colorRamp = v
                      ? { outer: '#1a040c', mid: '#ff5a1f', core: '#fff8e6', hdrBoost: 2.2 }
                      : undefined;
                  })
                }
              />
            </PropertyRow>
            {mat.colorRamp && (
              <>
                <PropertyRow label="Outer Color">
                  <TextField
                    value={mat.colorRamp.outer ?? '#1a040c'}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.colorRamp) m.colorRamp.outer = v;
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="Mid Color">
                  <TextField
                    value={mat.colorRamp.mid ?? '#ff5a1f'}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.colorRamp) m.colorRamp.mid = v;
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="Core Color">
                  <TextField
                    value={mat.colorRamp.core ?? '#fff8e6'}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.colorRamp) m.colorRamp.core = v;
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="HDR Boost">
                  <SpinBox
                    value={
                      typeof mat.colorRamp.hdrBoost === 'number'
                        ? mat.colorRamp.hdrBoost
                        : 2.0
                    }
                    min={0}
                    max={8}
                    step={0.1}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.colorRamp) m.colorRamp.hdrBoost = v;
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="Posterize Steps">
                  <SpinBox
                    value={mat.colorRamp.posterizeSteps ?? 0}
                    min={0}
                    max={12}
                    step={1}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.colorRamp) m.colorRamp.posterizeSteps = Math.round(v);
                      })
                    }
                  />
                </PropertyRow>
              </>
            )}
          </PropertyCategory>

          <PropertyCategory title="Hard-Cut Dissolve & Depth Intersection" defaultOpen={false}>
            <PropertyRow label="Enable Dissolve">
              <BoolToggle
                checked={Boolean(mat.dissolve)}
                onChange={(v) =>
                  updateMat((m) => {
                    m.dissolve = v
                      ? {
                          progress: { curve: [[0, 0], [0.4, 0.1], [1, 1]] },
                          sharpness: 0.92,
                          edgeWidth: 0.12,
                          edgeColor: '#fff0b8',
                          edgeHdr: 3.4,
                        }
                      : undefined;
                  })
                }
              />
            </PropertyRow>
            {mat.dissolve && (
              <>
                <PropertyRow label="Dissolve Noise">
                  <SelectField
                    value={mat.dissolveTex ?? 'builtin://noise/fbm'}
                    options={textureOptions}
                    onChange={(v) =>
                      updateMat((m) => {
                        m.dissolveTex = v || 'builtin://noise/fbm';
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="Sharpness">
                  <SpinBox
                    value={mat.dissolve.sharpness ?? 0.9}
                    min={0}
                    max={1}
                    step={0.02}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.dissolve) m.dissolve.sharpness = v;
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="Edge Width">
                  <SpinBox
                    value={mat.dissolve.edgeWidth ?? 0.12}
                    min={0}
                    max={0.5}
                    step={0.01}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.dissolve) m.dissolve.edgeWidth = v;
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="Edge HDR">
                  <SpinBox
                    value={mat.dissolve.edgeHdr ?? 3.2}
                    min={0}
                    max={10}
                    step={0.1}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.dissolve) m.dissolve.edgeHdr = v;
                      })
                    }
                  />
                </PropertyRow>
              </>
            )}

            <PropertyRow label="Intersection Width">
              <SpinBox
                value={mat.intersection?.width ?? 0}
                min={0}
                max={2}
                step={0.02}
                unit="m"
                onChange={(v) =>
                  updateMat((m) => {
                    if (v <= 0.001) {
                      m.intersection = undefined;
                    } else {
                      m.intersection = {
                        width: v,
                        color: m.intersection?.color ?? '#8cf5ff',
                        hdr: m.intersection?.hdr ?? 3.4,
                        sharpness: m.intersection?.sharpness ?? 0.88,
                      };
                    }
                  })
                }
              />
            </PropertyRow>
            {mat.intersection && (
              <>
                <PropertyRow label="Intersection Color">
                  <TextField
                    value={mat.intersection.color ?? '#8cf5ff'}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.intersection) m.intersection.color = v;
                      })
                    }
                  />
                </PropertyRow>
                <PropertyRow label="Intersection HDR">
                  <SpinBox
                    value={mat.intersection.hdr ?? 3.4}
                    min={0}
                    max={10}
                    step={0.1}
                    onChange={(v) =>
                      updateMat((m) => {
                        if (m.intersection) m.intersection.hdr = v;
                      })
                    }
                  />
                </PropertyRow>
              </>
            )}
          </PropertyCategory>
        </>
      );
    },
    [textureOptions],
  );

  // ==================== Right Panel: Details Inspector ====================

  const renderDetailsPanel = useCallback(() => {
    if (selection.kind === 'system') {
      return (
        <PropertyInspector header={<span>VFX System Details</span>}>
          <PropertyCategory title="System Timing & Playback" defaultOpen>
            <PropertyRow label="Name">
              <TextField
                value={doc.name}
                onChange={(v) =>
                  mutateDoc((prev) => {
                    prev.name = v;
                    return prev;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Duration">
              <SpinBox
                value={doc.duration}
                min={0.05}
                max={30}
                step={0.05}
                unit="s"
                onChange={(v) =>
                  mutateDoc((prev) => {
                    prev.duration = Math.max(0.05, v);
                    return prev;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Loop">
              <BoolToggle
                checked={doc.loop}
                onChange={(v) =>
                  mutateDoc((prev) => {
                    prev.loop = v;
                    return prev;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Stepped FPS">
              <SpinBox
                value={doc.steppedFps ?? 0}
                min={0}
                max={60}
                step={1}
                onChange={(v) =>
                  mutateDoc((prev) => {
                    prev.steppedFps = Math.max(0, Math.round(v));
                    return prev;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Preview Seed">
              <SpinBox
                value={seed}
                min={0}
                max={999999}
                step={1}
                onChange={(v) => {
                  const s = Math.max(0, Math.round(v));
                  setSeed(s);
                  engine.setVfxPreviewOptions({ seed: s });
                }}
              />
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory title="Exposed User Parameters" defaultOpen>
            {Object.entries(doc.params).map(([key, def]) => (
              <PropertyRow key={key} label={def.label || key}>
                {def.type === 'number' ? (
                  <SpinBox
                    value={def.default}
                    min={def.min}
                    max={def.max}
                    step={def.step ?? 0.05}
                    onChange={(v) => {
                      mutateDoc((prev) => {
                        const p = prev.params[key];
                        if (p && p.type === 'number') p.default = v;
                        return prev;
                      });
                    }}
                  />
                ) : def.type === 'boolean' ? (
                  <BoolToggle
                    checked={def.default}
                    onChange={(v) => {
                      mutateDoc((prev) => {
                        const p = prev.params[key];
                        if (p && p.type === 'boolean') p.default = v;
                        return prev;
                      });
                    }}
                  />
                ) : def.type === 'vec3' ? (
                  <Vec3Input
                    value={def.default}
                    onChange={(v) => {
                      mutateDoc((prev) => {
                        const p = prev.params[key];
                        if (p && p.type === 'vec3') p.default = v;
                        return prev;
                      });
                    }}
                  />
                ) : (
                  <TextField
                    value={String(def.default)}
                    onChange={(v) => {
                      mutateDoc((prev) => {
                        const p = prev.params[key];
                        if (p && (p.type === 'color' || p.type === 'string')) {
                          p.default = v;
                        }
                        return prev;
                      });
                    }}
                  />
                )}
              </PropertyRow>
            ))}
          </PropertyCategory>

          <PropertyCategory title="Raw JSON Document" defaultOpen={false}>
            <JsonObjectEditor
              value={doc as unknown as Record<string, unknown>}
              onCommit={(nextObj) => {
                const normalized = normalizeVfxDoc(
                  nextObj as Partial<VfxDocument>,
                  asset.name,
                );
                docRef.current = normalized;
                setDoc(normalized);
                syncPreview(normalized, true);
                setDirty(true);
                onDirtyChange(asset.path, true);
              }}
            />
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    if (!selectedLayer) {
      return (
        <PropertyInspector header={<span>Details</span>}>
          <div style={{ padding: 12, fontSize: 12, color: 'var(--text-muted)' }}>
            Select the VFX system or a layer to edit its properties.
          </div>
        </PropertyInspector>
      );
    }

    if (selection.kind === 'module' && selectedLayer.kind === 'particles') {
      const list =
        selection.stage === 'init'
          ? selectedLayer.init ?? []
          : selectedLayer.update ?? [];
      const mod = list[selection.index];
      const def = mod ? getVfxModuleDef(selection.stage, mod.type) : undefined;
      if (!mod) {
        return <PropertyInspector header={<span>Module Details</span>} />;
      }
      const commitModule = (nextMod: Record<string, unknown>) => {
        mutateDoc((prev) => {
          const target = prev.layers.find(
            (l): l is VfxParticleLayerDoc =>
              l.id === selectedLayer.id && l.kind === 'particles',
          );
          if (!target) return prev;
          const arr = selection.stage === 'init' ? target.init : target.update;
          if (arr && arr[selection.index]) {
            arr[selection.index] = {
              ...(nextMod as VfxModuleCall),
              type: mod.type,
            };
          }
          return prev;
        });
      };
      return (
        <PropertyInspector
          header={
            <span>
              {selection.stage.toUpperCase()}: {def?.label ?? mod.type}
            </span>
          }
        >
          <VfxModulePayloadInspector
            mod={mod}
            def={def}
            systemParams={doc.params}
            onCommit={commitModule}
            renderRawJson={() => (
              <JsonObjectEditor value={mod} onCommit={commitModule} />
            )}
          />
        </PropertyInspector>
      );
    }

    const updateLayer = (fn: (l: VfxLayerDoc) => void) => {
      mutateDoc((prev) => {
        const target = prev.layers.find((l) => l.id === selectedLayer.id);
        if (target) fn(target);
        return prev;
      });
    };

    return (
      <PropertyInspector
        header={<span>Layer: {selectedLayer.name || selectedLayer.id}</span>}
      >
        <PropertyCategory title="Layer General & Timing" defaultOpen>
          <PropertyRow label="Name">
            <TextField
              value={selectedLayer.name ?? selectedLayer.id}
              onChange={(v) => updateLayer((l) => { l.name = v; })}
            />
          </PropertyRow>
          <PropertyRow label="Enabled">
            <BoolToggle
              checked={selectedLayer.enabled !== false}
              onChange={(v) => updateLayer((l) => { l.enabled = v; })}
            />
          </PropertyRow>
          <PropertyRow label="Delay">
            <SpinBox
              value={selectedLayer.timing?.delay ?? 0}
              min={0}
              max={30}
              step={0.02}
              unit="s"
              onChange={(v) =>
                updateLayer((l) => {
                  l.timing = { ...(l.timing ?? {}), delay: Math.max(0, v) };
                })
              }
            />
          </PropertyRow>
          <PropertyRow label="Duration">
            <SpinBox
              value={selectedLayer.timing?.duration ?? doc.duration}
              min={0.02}
              max={30}
              step={0.02}
              unit="s"
              onChange={(v) =>
                updateLayer((l) => {
                  l.timing = { ...(l.timing ?? {}), duration: Math.max(0.02, v) };
                })
              }
            />
          </PropertyRow>
          <PropertyRow label="Stepped FPS">
            <SpinBox
              value={selectedLayer.steppedFps ?? 0}
              min={0}
              max={60}
              step={1}
              onChange={(v) =>
                updateLayer((l) => {
                  l.steppedFps = Math.max(0, Math.round(v));
                })
              }
            />
          </PropertyRow>
        </PropertyCategory>

        {selectedLayer.kind === 'mesh' && (
          <>
            <PropertyCategory title="Hero Mesh" defaultOpen>
              <PropertyRow label="Mesh Asset">
                <SelectField
                  value={selectedLayer.mesh}
                  options={meshOptions}
                  onChange={(v) =>
                    updateLayer((l) => {
                      if (l.kind === 'mesh') l.mesh = v;
                    })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
            {renderUberMaterialSection(selectedLayer.material, (fn) =>
              updateLayer((l) => {
                if (l.kind === 'mesh') fn(l.material);
              }),
            )}
          </>
        )}

        {selectedLayer.kind === 'particles' && (
          <>
            <PropertyCategory title="Particle Emitter" defaultOpen>
              <PropertyRow label="Max Particles">
                <SpinBox
                  value={selectedLayer.maxParticles ?? 128}
                  min={1}
                  max={2048}
                  step={16}
                  onChange={(v) =>
                    updateLayer((l) => {
                      if (l.kind === 'particles') {
                        l.maxParticles = Math.max(1, Math.min(2048, Math.round(v)));
                      }
                    })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Render Mode">
                <SelectField
                  value={selectedLayer.render.mode ?? 'billboard'}
                  options={PARTICLE_RENDER_OPTIONS}
                  onChange={(v) =>
                    updateLayer((l) => {
                      if (l.kind === 'particles') {
                        l.render.mode = v as VfxParticleRenderMode;
                      }
                    })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Spawn Rate">
                <SpinBox
                  value={
                    typeof selectedLayer.spawn?.rate === 'number'
                      ? selectedLayer.spawn.rate
                      : 0
                  }
                  min={0}
                  max={500}
                  step={2}
                  onChange={(v) =>
                    updateLayer((l) => {
                      if (l.kind === 'particles') {
                        l.spawn = { ...(l.spawn ?? {}), rate: Math.max(0, v) };
                      }
                    })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
            {renderUberMaterialSection(selectedLayer.render.material, (fn) =>
              updateLayer((l) => {
                if (l.kind === 'particles') fn(l.render.material);
              }),
            )}
          </>
        )}

        {selectedLayer.kind === 'ribbon' && (
          <>
            <PropertyCategory title="Ribbon Trail" defaultOpen>
              <PropertyRow label="Mode">
                <SelectField
                  value={selectedLayer.mode ?? 'trail'}
                  options={[
                    { value: 'trail', label: 'Single Trail' },
                    { value: 'weaponArc', label: 'Weapon Arc (Dual Anchor)' },
                  ]}
                  onChange={(v) =>
                    updateLayer((l) => {
                      if (l.kind === 'ribbon') {
                        l.mode = v === 'weaponArc' ? 'weaponArc' : 'trail';
                      }
                    })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Trail Lifetime">
                <SpinBox
                  value={selectedLayer.lifetime ?? 0.3}
                  min={0.03}
                  max={5}
                  step={0.02}
                  unit="s"
                  onChange={(v) =>
                    updateLayer((l) => {
                      if (l.kind === 'ribbon') l.lifetime = Math.max(0.03, v);
                    })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Blade Length">
                <SpinBox
                  value={selectedLayer.bladeLength ?? 1.15}
                  min={0.05}
                  max={8}
                  step={0.05}
                  unit="m"
                  onChange={(v) =>
                    updateLayer((l) => {
                      if (l.kind === 'ribbon') l.bladeLength = Math.max(0.05, v);
                    })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
            {renderUberMaterialSection(selectedLayer.material, (fn) =>
              updateLayer((l) => {
                if (l.kind === 'ribbon') fn(l.material);
              }),
            )}
          </>
        )}

        {selectedLayer.kind === 'light' && (
          <PropertyCategory title="Dynamic PointLight" defaultOpen>
            <PropertyRow label="Range">
              <SpinBox
                value={selectedLayer.distance ?? 8}
                min={0.5}
                max={40}
                step={0.5}
                unit="m"
                onChange={(v) =>
                  updateLayer((l) => {
                    if (l.kind === 'light') l.distance = v;
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Decay">
              <SpinBox
                value={selectedLayer.decay ?? 1.6}
                min={0.1}
                max={4}
                step={0.1}
                onChange={(v) =>
                  updateLayer((l) => {
                    if (l.kind === 'light') l.decay = v;
                  })
                }
              />
            </PropertyRow>
          </PropertyCategory>
        )}

        {selectedLayer.kind === 'procedural' && (
          <PropertyCategory
            title="Procedural Layer"
            defaultOpen
            advanced={
              <PropertyRow label="Raw JSON" fieldPath="procedural.props" multiline>
                <JsonObjectEditor
                  value={selectedLayer.props ?? {}}
                  onCommit={(nextProps) =>
                    updateLayer((l) => {
                      if (l.kind === 'procedural') l.props = nextProps;
                    })
                  }
                />
              </PropertyRow>
            }
          >
            <PropertyRow label="Layer Type">
              <SelectField
                value={selectedLayer.proceduralType}
                options={proceduralOptions}
                onChange={(v) =>
                  updateLayer((l) => {
                    if (l.kind === 'procedural') l.proceduralType = v;
                  })
                }
              />
            </PropertyRow>
            <VfxProceduralPropsInspector
              proceduralType={selectedLayer.proceduralType}
              props={selectedLayer.props ?? {}}
              defaultProps={
                proceduralMetaByType.get(selectedLayer.proceduralType)?.defaultProps
              }
              onUpdateProps={(nextProps) =>
                updateLayer((l) => {
                  if (l.kind === 'procedural') l.props = nextProps;
                })
              }
            />
          </PropertyCategory>
        )}

        <PropertyCategory title="Layer JSON (Curves / Advanced)" defaultOpen={false}>
          <JsonObjectEditor
            value={selectedLayer as unknown as Record<string, unknown>}
            onCommit={(nextObj) => {
              mutateDoc((prev) => {
                const idx = prev.layers.findIndex((l) => l.id === selectedLayer.id);
                if (idx >= 0) {
                  prev.layers[idx] = nextObj as unknown as VfxLayerDoc;
                }
                return prev;
              });
            }}
          />
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [
    selection,
    selectedLayer,
    doc,
    seed,
    engine,
    asset.name,
    asset.path,
    meshOptions,
    proceduralOptions,
    proceduralMetaByType,
    mutateDoc,
    onDirtyChange,
    syncPreview,
    renderUberMaterialSection,
  ]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'layers',
        title: 'Layers & Modules',
        icon: <IconSparkles size={12} />,
        defaultSidebarSide: 'left',
        render: renderLayersPanel,
      },
      {
        id: 'viewport',
        title: 'VFX Preview',
        icon: <IconCube size={12} />,
        defaultSidebarSide: 'left',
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
        id: 'content_browser',
        title: 'Content Browser',
        icon: <IconFolder size={12} />,
        defaultSidebarSide: 'left',
        render: renderContentBrowser,
      },
    ],
    [
      renderLayersPanel,
      renderViewportPanel,
      renderDetailsPanel,
      renderContentBrowser,
    ],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const vp = api.addPanel({
      id: 'viewport',
      component: 'slot',
      title: 'VFX Preview',
    });
    api.addPanel({
      id: 'layers',
      component: 'slot',
      title: 'Layers & Modules',
      position: { referencePanel: vp, direction: 'left' },
      initialWidth: 260,
    });
    api.addPanel({
      id: 'details',
      component: 'slot',
      title: 'Details',
      position: { referencePanel: vp, direction: 'right' },
      initialWidth: 330,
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
            tooltip: 'Save .dvfx.json (Cmd/Ctrl + S)',
          }}
          left={
            <button
              type="button"
              className="dojo-btn compact subtle"
              onClick={() => {
                engine.restartVfxPreview();
                engine.setVfxPreviewOptions({ paused: false });
              }}
            >
              <IconReset size={11} />
              <span>Replay</span>
            </button>
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="vfx_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
