import { jsonRenameDraft, renamedJson } from './assetRenameDraft';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import type { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';
import { dojoAssetManager } from '../../engine/assets/DojoAssetManager';
import { DojoAnimClip } from '../../engine/anim/AnimClip';
import {
  ANIM_NODE_TYPE_CATALOG,
  AnimBlueprintConnectionDef,
  AnimBlueprintDoc,
  AnimBlueprintNodeDef,
  AnimBlueprintNodeType,
  BoneDynamicsNodeParams,
  ClipPlayerNodeParams,
  FootLockNodeParams,
  GroundFootIKNodeParams,
  InertializationNodeParams,
  LegIKSolverNodeParams,
  LocomotionBlendSpaceNodeParams,
  MotionMatchingNodeParams,
  PoseBlendNodeParams,
  StateMachineNodeParams,
  compileAnimBlueprint,
  generateBlueprintId,
} from '../../engine/anim/pipeline/schema';
import { StateMachineInspector } from './StateMachineInspector';
import { StateMachineGraphCanvas } from './StateMachineGraphCanvas';
import { DockPanelDef, DojoDockWorkspace } from '../dock/DojoDockWorkspace';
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
  IconArrowLeft,
  IconBlueprint,
  IconBolt,
  IconChevronDown,
  IconChevronRight,
  IconCube,
  IconFolder,
  IconPause,
  IconPlay,
  IconPlus,
  IconReset,
  IconSliders,
  IconTrash,
} from '../icons/DojoIcons';
import { PopoverMenu } from '../primitives/PopoverMenu';
import { useContextMenu } from '../primitives/ContextMenu';
import { RichTooltip } from '../primitives/RichTooltip';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';

const NODE_WIDTH = 206;
const NODE_HEADER_H = 26;
const PIN_ROW_H = 24;
const PIN_START_Y = NODE_HEADER_H + 16;

const SPAWNABLE_NODE_TYPES: AnimBlueprintNodeType[] = [
  'motion_matching',
  'state_machine',
  'locomotion_blendspace',
  'clip_player',
  'inertialization',
  'pose_blend',
  'foot_lock',
  'ground_foot_ik',
  'leg_ik_solver',
  'bone_dynamics',
];

function getPinAnchor(
  node: AnimBlueprintNodeDef,
  side: 'in' | 'out',
  pinName: string,
): { x: number; y: number } {
  const meta = ANIM_NODE_TYPE_CATALOG[node.type];
  const pins = side === 'in' ? meta.inputs : meta.outputs;
  const idx = Math.max(
    0,
    pins.findIndex((p) => p.name === pinName),
  );
  return {
    x: node.position[0] + (side === 'in' ? 0 : NODE_WIDTH),
    y: node.position[1] + PIN_START_Y + idx * PIN_ROW_H,
  };
}

function buildCubicBezierPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): string {
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.5);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

interface PendingWireState {
  fromNodeId: string;
  fromPin: string;
  startX: number;
  startY: number;
  cursorX: number;
  cursorY: number;
}

interface DragNodeState {
  nodeId: string;
  startClientX: number;
  startClientY: number;
  origX: number;
  origY: number;
}

interface PanState {
  startClientX: number;
  startClientY: number;
  origPanX: number;
  origPanY: number;
}

export function AnimBlueprintEditorView({
  asset,
  catalog,
  engine,
  snap,
  isActive,
  dockRef,
  onDockStateChange,
  renderContentBrowser,
  onDirtyChange,
  onToast,
  onOpenAsset,
}: AssetEditorProps) {
  const [doc, setDoc] = useState<AnimBlueprintDoc | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    'node_foot_lock',
  );
  const [selectedConnId, setSelectedConnId] = useState<string | null>(null);
  const [activeSmNodeId, setActiveSmNodeId] = useState<string | null>(null);
  const [selectedSmStateId, setSelectedSmStateId] = useState<string | null>(
    null,
  );
  const [selectedSmTransId, setSelectedSmTransId] = useState<string | null>(
    null,
  );
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 24, y: 24 });
  const [zoom, setZoom] = useState<number>(0.88);
  const [pendingWire, setPendingWire] = useState<PendingWireState | null>(null);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const dragNodeRef = useRef<DragNodeState | null>(null);
  const panRef = useRef<PanState | null>(null);
  const pendingWireRef = useRef<PendingWireState | null>(null);
  pendingWireRef.current = pendingWire;

  const docRef = useRef<AnimBlueprintDoc | null>(doc);
  docRef.current = doc;
  const previewClipRef = useRef<DojoAnimClip | null>(null);
  const savedPlayTimeRef = useRef(0);
  const savedPausedRef = useRef(false);

  const { openContextMenu } = useContextMenu();

  const compiled = useMemo(
    () => (doc ? compileAnimBlueprint(doc) : null),
    [doc],
  );

  const nodeById = useMemo(() => {
    const map = new Map<string, AnimBlueprintNodeDef>();
    if (doc) {
      for (const n of doc.nodes) map.set(n.id, n);
    }
    return map;
  }, [doc]);

  const execOrderIndexById = useMemo(() => {
    const map = new Map<string, number>();
    if (compiled) {
      compiled.executionOrder.forEach((n, idx) => map.set(n.id, idx + 1));
    }
    return map;
  }, [compiled]);

  const modelEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'model'),
    [catalog.entries],
  );
  const animEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'animation'),
    [catalog.entries],
  );
  const animEntryByPath = useMemo(() => {
    const map = new Map<string, (typeof animEntries)[number]>();
    for (const e of animEntries) map.set(e.path, e);
    return map;
  }, [animEntries]);
  const motionSourceEntries = useMemo(
    () =>
      catalog.entries.filter(
        (e) => e.kind === 'motion_chooser' || e.kind === 'motion_db',
      ),
    [catalog.entries],
  );
  const motionSourceByPath = useMemo(() => {
    const map = new Map<string, (typeof motionSourceEntries)[number]>();
    for (const e of motionSourceEntries) map.set(e.path, e);
    return map;
  }, [motionSourceEntries]);

  const modelOptions = useMemo<PickerOption[]>(
    () => modelEntries.map((m) => ({ value: m.path, label: m.name })),
    [modelEntries],
  );
  const animOptions = useMemo<PickerOption[]>(
    () =>
      animEntries.map((a) => ({
        value: a.path,
        label: a.name,
        sublabel: a.dir || undefined,
      })),
    [animEntries],
  );
  const motionSourceOptions = useMemo<PickerOption[]>(
    () =>
      motionSourceEntries.map((m) => ({
        value: m.path,
        label: m.name,
        sublabel: m.kind === 'motion_chooser' ? 'CHOOSER' : 'DB',
      })),
    [motionSourceEntries],
  );

  const mutateDoc = useCallback(
    (updater: (prev: AnimBlueprintDoc) => AnimBlueprintDoc) => {
      setDoc((prev) => {
        if (!prev) return prev;
        return updater(prev);
      });
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange],
  );

  const loadPreviewModelAndClip = useCallback(
    async (
      modelPath: string | undefined,
      animPath: string | undefined,
      signal: { cancelled: boolean },
      restoreTime = 0,
      restorePaused = false,
    ) => {
      if (modelPath) {
        try {
          const loaded = await engine.loadModel(modelPath);
          if (signal.cancelled) return;
          engine.mountPreviewCharacter(loaded, false);
        } catch {
          if (signal.cancelled) return;
          engine.resetPreviewToProceduralMannequin(false);
        }
      } else {
        engine.resetPreviewToProceduralMannequin(false);
      }

      if (animPath) {
        try {
          const clip = await dojoAssetManager.loadAnimation(animPath);
          if (signal.cancelled) return;
          previewClipRef.current = clip;
          engine.setEditorClip(clip, !restorePaused);
          if (restoreTime > 0) {
            engine.seekEditorClip(restoreTime, restorePaused);
          }
        } catch {
          previewClipRef.current = null;
          engine.setEditorClip(null, false);
        }
      } else {
        previewClipRef.current = null;
        engine.setEditorClip(null, false);
      }
    },
    [engine],
  );

  const handleSave = useCallback(async () => {
    const current = docRef.current;
    if (!current || saving) return;
    setSaving(true);
    try {
      await dojoAssetManager.saveAnimBlueprint(asset.path, current);
      setDirty(false);
      onDirtyChange(asset.path, false);
      // Hot-apply to Playground if this blueprint is currently mounted there
      if (engine.getActiveAnimBlueprintPath() === asset.path) {
        engine.applyAnimBlueprintDoc(current, asset.path, false);
      }
      onToast(`Saved ${asset.path}`, 'success');
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.path, engine, onDirtyChange, onToast, saving]);

  const handleApplyToPlayground = useCallback(() => {
    const current = docRef.current;
    if (!current) return;
    engine.applyAnimBlueprintDoc(current, asset.path, true);
    onToast(`Applied "${current.name}" to Playground`, 'success');
  }, [asset.path, engine, onToast]);

  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'anim_blueprint_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      const loadedDoc = await dojoAssetManager.loadAnimBlueprint(asset.path);
      if (signal.cancelled) return;
      setDoc(loadedDoc);
      setDirty(false);
      onDirtyChange(asset.path, false);
      setActiveSmNodeId(null);
      setSelectedSmStateId(null);
      setSelectedSmTransId(null);
      const initialNode =
        loadedDoc.nodes.find((n) => n.type === 'state_machine') ??
        loadedDoc.nodes.find((n) => n.type === 'foot_lock') ??
        loadedDoc.nodes[0];
      setSelectedNodeId(initialNode?.id ?? null);
    },
    onActivate: async (ctx, signal) => {
      const current = docRef.current;
      if (!current) return;
      if (!ctx.resumed) {
        await loadPreviewModelAndClip(
          current.previewModelPath,
          current.previewAnimPath,
          signal,
          savedPlayTimeRef.current,
          savedPausedRef.current,
        );
        if (!signal.cancelled && !ctx.restoredCamera) {
          engine.resetPreviewCamera(3.2, 0.22);
        }
      }
      if (!signal.cancelled) {
        engine.setPreviewAnimBlueprint(current);
      }
    },
    onDeactivate: () => {
      savedPlayTimeRef.current = engine.getPreviewCurrentTime();
      savedPausedRef.current = snap.paused;
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => jsonRenameDraft(asset.path, docRef.current, { dirty }),
      restore: draft => {
        const restored = renamedJson(draft);
        docRef.current = restored;
        setDoc(restored);
        setDirty(draft.state.dirty);
        onDirtyChange(asset.path, draft.state.dirty);
      },
    },
    onLoadError: (err) => {
      onToast(
        `Failed to load blueprint: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  // Live-sync edited blueprint doc to preview scene while active
  useEffect(() => {
    if (!isActive || !doc) return;
    engine.setPreviewAnimBlueprint(doc);
  }, [isActive, doc, engine]);

  // Delete selected node or connection on Delete/Backspace when canvas focused
  useEffect(() => {
    if (!isActive || activeSmNodeId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedConnId) {
          e.preventDefault();
          mutateDoc((prev) => ({
            ...prev,
            connections: prev.connections.filter((c) => c.id !== selectedConnId),
          }));
          setSelectedConnId(null);
        } else if (selectedNodeId) {
          const target = nodeById.get(selectedNodeId);
          if (target && target.type !== 'output_pose') {
            e.preventDefault();
            mutateDoc((prev) => ({
              ...prev,
              nodes: prev.nodes.filter((n) => n.id !== selectedNodeId),
              connections: prev.connections.filter(
                (c) =>
                  c.fromNodeId !== selectedNodeId &&
                  c.toNodeId !== selectedNodeId,
              ),
            }));
            setSelectedNodeId(null);
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, activeSmNodeId, selectedConnId, selectedNodeId, nodeById, mutateDoc]);

  const screenToGraph = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return { x: 0, y: 0 };
      return {
        x: (clientX - rect.left - pan.x) / zoom,
        y: (clientY - rect.top - pan.y) / zoom,
      };
    },
    [pan, zoom],
  );

  const spawnNodeAt = useCallback(
    (type: AnimBlueprintNodeType, gx: number, gy: number) => {
      const meta = ANIM_NODE_TYPE_CATALOG[type];
      const newId = generateBlueprintId(`node_${type}`);
      const newNode: AnimBlueprintNodeDef = {
        id: newId,
        type,
        label: meta.title,
        enabled: true,
        position: [Math.round(gx), Math.round(gy)],
        params: meta.createDefaultParams(),
      };
      mutateDoc((prev) => ({
        ...prev,
        nodes: [...prev.nodes, newNode],
      }));
      setSelectedNodeId(newId);
      setSelectedConnId(null);
    },
    [mutateDoc],
  );

  const handleAutoLayout = useCallback(() => {
    mutateDoc((prev) => {
      const comp = compileAnimBlueprint(prev);
      const orderIds = new Set(comp.executionOrder.map((n) => n.id));
      const posMap = new Map<string, [number, number]>();
      let xCursor = 60;
      let prevPhase: string | null = null;
      for (const n of comp.executionOrder) {
        const phase = ANIM_NODE_TYPE_CATALOG[n.type].phase;
        if (prevPhase === 'pre_physics' && phase === 'post_physics') {
          xCursor += 44; // Visual gap at Physics Sync boundary
        }
        posMap.set(n.id, [xCursor, 140]);
        xCursor += 256;
        prevPhase = phase;
      }
      let unreachX = 60;
      for (const n of prev.nodes) {
        if (!orderIds.has(n.id)) {
          posMap.set(n.id, [unreachX, 340]);
          unreachX += 250;
        }
      }
      return {
        ...prev,
        nodes: prev.nodes.map((n) => ({
          ...n,
          position: posMap.get(n.id) ?? n.position,
        })),
      };
    });
    setPan({ x: 24, y: 24 });
    setZoom(0.88);
  }, [mutateDoc]);

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      const target = nodeById.get(nodeId);
      if (!target || target.type === 'output_pose') return;
      mutateDoc((prev) => ({
        ...prev,
        nodes: prev.nodes.filter((n) => n.id !== nodeId),
        connections: prev.connections.filter(
          (c) => c.fromNodeId !== nodeId && c.toNodeId !== nodeId,
        ),
      }));
      if (selectedNodeId === nodeId) setSelectedNodeId(null);
      if (activeSmNodeId === nodeId) {
        setActiveSmNodeId(null);
        setSelectedSmStateId(null);
        setSelectedSmTransId(null);
      }
    },
    [nodeById, mutateDoc, selectedNodeId, activeSmNodeId],
  );

  const handleDeleteConnection = useCallback(
    (connId: string) => {
      mutateDoc((prev) => ({
        ...prev,
        connections: prev.connections.filter((c) => c.id !== connId),
      }));
      if (selectedConnId === connId) setSelectedConnId(null);
    },
    [mutateDoc, selectedConnId],
  );

  const handleCompleteWire = useCallback(
    (toNodeId: string, toPin: string) => {
      const wire = pendingWireRef.current;
      setPendingWire(null);
      if (!wire || wire.fromNodeId === toNodeId) return;
      mutateDoc((prev) => {
        const filtered = prev.connections.filter(
          (c) => !(c.toNodeId === toNodeId && c.toPin === toPin),
        );
        const nextConn: AnimBlueprintConnectionDef = {
          id: generateBlueprintId('conn'),
          fromNodeId: wire.fromNodeId,
          fromPin: wire.fromPin,
          toNodeId,
          toPin,
        };
        return {
          ...prev,
          connections: [...filtered, nextConn],
        };
      });
    },
    [mutateDoc],
  );

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (dragNodeRef.current) {
        const d = dragNodeRef.current;
        const dx = (e.clientX - d.startClientX) / zoom;
        const dy = (e.clientY - d.startClientY) / zoom;
        const nx = Math.round(d.origX + dx);
        const ny = Math.round(d.origY + dy);
        mutateDoc((prev) => ({
          ...prev,
          nodes: prev.nodes.map((n) =>
            n.id === d.nodeId ? { ...n, position: [nx, ny] } : n,
          ),
        }));
        return;
      }
      if (panRef.current) {
        const p = panRef.current;
        setPan({
          x: p.origPanX + (e.clientX - p.startClientX),
          y: p.origPanY + (e.clientY - p.startClientY),
        });
        return;
      }
      if (pendingWireRef.current) {
        const pt = screenToGraph(e.clientX, e.clientY);
        setPendingWire((prev) =>
          prev ? { ...prev, cursorX: pt.x, cursorY: pt.y } : null,
        );
      }
    },
    [zoom, mutateDoc, screenToGraph],
  );

  const handleCanvasPointerUp = useCallback(() => {
    dragNodeRef.current = null;
    panRef.current = null;
    if (pendingWireRef.current) {
      setPendingWire(null);
    }
  }, []);

  const handleCanvasWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault();
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.1 : 0.91;
      setZoom((prevZoom) => {
        const nextZoom = Math.max(0.45, Math.min(1.65, prevZoom * factor));
        const ratio = nextZoom / prevZoom;
        setPan((prevPan) => ({
          x: mouseX - (mouseX - prevPan.x) * ratio,
          y: mouseY - (mouseY - prevPan.y) * ratio,
        }));
        return nextZoom;
      });
    },
    [],
  );

  const handlePreviewModelChange = useCallback(
    async (modelPath: string) => {
      mutateDoc((prev) => ({ ...prev, previewModelPath: modelPath }));
      await loadPreviewModelAndClip(
        modelPath || undefined,
        docRef.current?.previewAnimPath,
        { cancelled: false },
        0,
        false,
      );
      if (docRef.current) engine.setPreviewAnimBlueprint(docRef.current);
    },
    [mutateDoc, loadPreviewModelAndClip, engine],
  );

  const handlePreviewAnimChange = useCallback(
    async (animPath: string) => {
      mutateDoc((prev) => ({ ...prev, previewAnimPath: animPath }));
      if (!animPath) {
        previewClipRef.current = null;
        engine.setEditorClip(null, false);
        return;
      }
      try {
        const clip = await dojoAssetManager.loadAnimation(animPath);
        previewClipRef.current = clip;
        engine.setEditorClip(clip, true);
        if (docRef.current) engine.setPreviewAnimBlueprint(docRef.current);
      } catch (err) {
        onToast(
          `Preview clip load failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [mutateDoc, engine, onToast],
  );

  const updateSelectedNode = useCallback(
    (patch: Partial<AnimBlueprintNodeDef>) => {
      if (!selectedNodeId) return;
      mutateDoc((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === selectedNodeId ? { ...n, ...patch } : n,
        ),
      }));
    },
    [selectedNodeId, mutateDoc],
  );

  const patchSelectedNodeParams = useCallback(
    (paramPatch: Record<string, unknown>) => {
      if (!selectedNodeId) return;
      mutateDoc((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === selectedNodeId
            ? {
                ...n,
                params: {
                  ...(n.params as Record<string, unknown>),
                  ...paramPatch,
                } as AnimBlueprintNodeDef['params'],
              }
            : n,
        ),
      }));
    },
    [selectedNodeId, mutateDoc],
  );

  const activeSmNode = useMemo(() => {
    if (!activeSmNodeId) return null;
    const node = nodeById.get(activeSmNodeId);
    return node && node.type === 'state_machine' ? node : null;
  }, [activeSmNodeId, nodeById]);

  const openStateMachineGraph = useCallback(
    (
      nodeId: string,
      focus?: { stateId?: string; transitionId?: string },
    ) => {
      setSelectedNodeId(nodeId);
      setSelectedConnId(null);
      setActiveSmNodeId(nodeId);
      setSelectedSmStateId(focus?.stateId ?? null);
      setSelectedSmTransId(focus?.transitionId ?? null);
    },
    [],
  );

  const closeStateMachineGraph = useCallback(() => {
    setActiveSmNodeId(null);
    setSelectedSmStateId(null);
    setSelectedSmTransId(null);
  }, []);

  const patchStateMachineParams = useCallback(
    (nodeId: string, patch: Partial<StateMachineNodeParams>) => {
      mutateDoc((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === nodeId && n.type === 'state_machine'
            ? {
                ...n,
                params: {
                  ...(n.params as StateMachineNodeParams),
                  ...patch,
                },
              }
            : n,
        ),
      }));
    },
    [mutateDoc],
  );

  const handlePatchActiveSmParams = useCallback(
    (patch: Partial<StateMachineNodeParams>) => {
      if (!activeSmNodeId) return;
      patchStateMachineParams(activeSmNodeId, patch);
    },
    [activeSmNodeId, patchStateMachineParams],
  );

  const handleOpenActiveSmGraph = useCallback(
    (focus?: { stateId?: string; transitionId?: string }) => {
      if (!activeSmNodeId) return;
      openStateMachineGraph(activeSmNodeId, focus);
    },
    [activeSmNodeId, openStateMachineGraph],
  );

  const handlePreviewClip = useCallback(
    (clipPath: string) => {
      void handlePreviewAnimChange(clipPath);
    },
    [handlePreviewAnimChange],
  );

  const handleOpenClipAsset = useCallback(
    (clipPath: string) => {
      const norm = clipPath.replace(/^\/+/, '').replace(/^assets\//, '');
      const entry = animEntryByPath.get(norm) ?? animEntryByPath.get(clipPath);
      if (entry) {
        onOpenAsset(entry);
      } else {
        onToast(`Clip asset not found in catalog: ${clipPath}`, 'error');
      }
    },
    [animEntryByPath, onOpenAsset, onToast],
  );

  const activeRuntimeStateName = useMemo(() => {
    const mm = snap.motionMatching;
    if (!mm?.active || mm.schemaName !== 'StateMachine') return null;
    const normSrc = (mm.sourcePath ?? '').replace(/^assets\//, '');
    const normAsset = asset.path.replace(/^assets\//, '');
    if (normSrc && normSrc !== normAsset) return null;
    return mm.winningDatabaseName || null;
  }, [snap.motionMatching, asset.path]);

  const addNodeMenuSections = useMemo(
    () => [
      {
        title: 'Phase 1 · Pose Sources (Pre-Physics)',
        items: SPAWNABLE_NODE_TYPES.filter(
          (t) => ANIM_NODE_TYPE_CATALOG[t].category === 'source',
        ).map((t) => ({
          id: `add_${t}`,
          label: ANIM_NODE_TYPE_CATALOG[t].title,
          onSelect: () => spawnNodeAt(t, (-pan.x + 180) / zoom, (-pan.y + 180) / zoom),
        })),
      },
      {
        title: 'Phase 1 · Blending (Pre-Physics)',
        items: SPAWNABLE_NODE_TYPES.filter(
          (t) => ANIM_NODE_TYPE_CATALOG[t].category === 'blend',
        ).map((t) => ({
          id: `add_${t}`,
          label: ANIM_NODE_TYPE_CATALOG[t].title,
          onSelect: () => spawnNodeAt(t, (-pan.x + 360) / zoom, (-pan.y + 180) / zoom),
        })),
      },
      {
        title: 'Phase 2 · Spatial Modifiers & IK (Post-Physics)',
        items: SPAWNABLE_NODE_TYPES.filter(
          (t) => ANIM_NODE_TYPE_CATALOG[t].category === 'ik',
        ).map((t) => ({
          id: `add_${t}`,
          label: ANIM_NODE_TYPE_CATALOG[t].title,
          onSelect: () => spawnNodeAt(t, (-pan.x + 620) / zoom, (-pan.y + 180) / zoom),
        })),
      },
    ],
    [pan, zoom, spawnNodeAt],
  );

  const renderGraphPanel = useCallback(() => {
    if (loading || !doc || !compiled) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading Anim Blueprint...</div>
        </div>
      );
    }

    if (activeSmNode) {
      return (
        <StateMachineGraphCanvas
          smNodeId={activeSmNode.id}
          smNodeLabel={activeSmNode.label || 'State Machine'}
          params={activeSmNode.params as StateMachineNodeParams}
          isActive={isActive}
          selectedStateId={selectedSmStateId}
          selectedTransitionId={selectedSmTransId}
          activeRuntimeStateName={activeRuntimeStateName}
          onBackToAnimGraph={closeStateMachineGraph}
          onSelectState={setSelectedSmStateId}
          onSelectTransition={setSelectedSmTransId}
          onPatchParams={handlePatchActiveSmParams}
          onOpenClipAsset={handleOpenClipAsset}
        />
      );
    }

    return (
      <div className="dojo-abp-root">
        <div className="dojo-abp-toolbar">
          <div className="dojo-abp-toolbar-left">
            <span className="dojo-abp-breadcrumb-current">
              <span>AnimGraph</span>
            </span>
            <span className="dojo-sm-toolbar-divider" />
            <PopoverMenu
              sections={addNodeMenuSections}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className={`dojo-btn compact ${open ? 'active' : ''}`}
                  onClick={toggle}
                >
                  <IconPlus size={11} />
                  <span>Add Node</span>
                  <IconChevronDown size={9} />
                </button>
              )}
            />

            <button
              type="button"
              className="dojo-btn compact"
              onClick={handleAutoLayout}
            >
              <span>Auto Layout</span>
            </button>

            <RichTooltip simpleText="Reset Graph Pan & Zoom">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => {
                  setPan({ x: 24, y: 24 });
                  setZoom(0.88);
                }}
              >
                <IconReset size={11} />
              </button>
            </RichTooltip>
          </div>

          <div className="dojo-abp-toolbar-right">
            <span className="dojo-abp-zoom-label">
              {Math.round(zoom * 100)}%
            </span>
          </div>
        </div>

        <div
          ref={canvasRef}
          className="dojo-abp-canvas"
          onPointerDown={(e) => {
            if (e.button === 0 || e.button === 1) {
              setSelectedNodeId(null);
              setSelectedConnId(null);
              panRef.current = {
                startClientX: e.clientX,
                startClientY: e.clientY,
                origPanX: pan.x,
                origPanY: pan.y,
              };
            }
          }}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerLeave={handleCanvasPointerUp}
          onWheel={handleCanvasWheel}
          onContextMenu={(e) => {
            const pt = screenToGraph(e.clientX, e.clientY);
            openContextMenu(e, {
              sections: [
                {
                  title: 'Add Pre-Physics Node',
                  items: SPAWNABLE_NODE_TYPES.filter(
                    (t) => ANIM_NODE_TYPE_CATALOG[t].phase === 'pre_physics',
                  ).map((t) => ({
                    id: `ctx_add_${t}`,
                    label: ANIM_NODE_TYPE_CATALOG[t].title,
                    onSelect: () => spawnNodeAt(t, pt.x, pt.y),
                  })),
                },
                {
                  title: 'Add Post-Physics Node',
                  items: SPAWNABLE_NODE_TYPES.filter(
                    (t) => ANIM_NODE_TYPE_CATALOG[t].phase === 'post_physics',
                  ).map((t) => ({
                    id: `ctx_add_${t}`,
                    label: ANIM_NODE_TYPE_CATALOG[t].title,
                    onSelect: () => spawnNodeAt(t, pt.x, pt.y),
                  })),
                },
                {
                  items: [
                    {
                      id: 'ctx_auto_layout',
                      label: 'Auto Layout Graph',
                      onSelect: handleAutoLayout,
                    },
                  ],
                },
              ],
            });
          }}
        >
          <div
            className="dojo-abp-grid-layer"
            style={{
              backgroundPosition: `${pan.x}px ${pan.y}px`,
              backgroundSize: `${24 * zoom}px ${24 * zoom}px`,
            }}
          />

          <div
            className="dojo-abp-world"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            }}
          >
            {/* SVG Connections Layer */}
            <svg className="dojo-abp-wires-svg">
              {doc.connections.map((conn) => {
                const fromNode = nodeById.get(conn.fromNodeId);
                const toNode = nodeById.get(conn.toNodeId);
                if (!fromNode || !toNode) return null;
                const p0 = getPinAnchor(fromNode, 'out', conn.fromPin);
                const p1 = getPinAnchor(toNode, 'in', conn.toPin);
                const d = buildCubicBezierPath(p0.x, p0.y, p1.x, p1.y);
                const fromMeta = ANIM_NODE_TYPE_CATALOG[fromNode.type];
                const toMeta = ANIM_NODE_TYPE_CATALOG[toNode.type];
                const crossesPhysics =
                  fromMeta.phase === 'pre_physics' &&
                  toMeta.phase === 'post_physics';
                const isCompSpace = fromMeta.space === 'component';
                const isSelected = selectedConnId === conn.id;
                const midX = (p0.x + p1.x) * 0.5;
                const midY = (p0.y + p1.y) * 0.5;

                return (
                  <g key={conn.id} className="dojo-abp-wire-group">
                    <path
                      d={d}
                      className="dojo-abp-wire-hit"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        setSelectedConnId(conn.id);
                        setSelectedNodeId(null);
                      }}
                      onContextMenu={(e) => {
                        e.stopPropagation();
                        openContextMenu(e, {
                          sections: [
                            {
                              items: [
                                {
                                  id: 'del_wire',
                                  label: 'Disconnect Link',
                                  danger: true,
                                  onSelect: () => handleDeleteConnection(conn.id),
                                },
                              ],
                            },
                          ],
                        });
                      }}
                    />
                    <path
                      d={d}
                      className={`dojo-abp-wire ${
                        crossesPhysics
                          ? 'physics-sync'
                          : isCompSpace
                            ? 'component'
                            : 'local'
                      } ${isSelected ? 'selected' : ''}`}
                    />
                    {crossesPhysics && (
                      <g transform={`translate(${midX}, ${midY})`}>
                        <rect
                          x={-44}
                          y={-10}
                          width={88}
                          height={20}
                          rx={4}
                          className="dojo-abp-sync-pill-bg"
                        />
                        <text
                          x={0}
                          y={3.5}
                          textAnchor="middle"
                          className="dojo-abp-sync-pill-text"
                        >
                          PHYSICS SYNC
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {pendingWire && (
                <path
                  d={buildCubicBezierPath(
                    pendingWire.startX,
                    pendingWire.startY,
                    pendingWire.cursorX,
                    pendingWire.cursorY,
                  )}
                  className="dojo-abp-wire pending"
                />
              )}
            </svg>

            {/* Nodes Layer */}
            {doc.nodes.map((node) => {
              const meta = ANIM_NODE_TYPE_CATALOG[node.type];
              const isSelected = selectedNodeId === node.id;
              const execRank = execOrderIndexById.get(node.id);
              const isReachable = execRank !== undefined;
              const rowCount = Math.max(meta.inputs.length, meta.outputs.length, 1);

              // Compact inline summary line for quick readability on the graph
              let summaryLine = meta.space === 'local' ? 'Local Space' : 'Component Space';
              if (node.type === 'foot_lock') {
                const p = node.params as FootLockNodeParams;
                summaryLine = `${p.mode} · ${p.signalSource}`;
              } else if (node.type === 'motion_matching') {
                const p = node.params as MotionMatchingNodeParams;
                summaryLine = p.driveMode.replace('_root_motion', ' RM');
              } else if (node.type === 'state_machine') {
                const p = node.params as StateMachineNodeParams;
                const sc = (p.states ?? []).filter((s) => !s.isConduit).length;
                const tc = (p.transitions ?? []).length;
                summaryLine = `${sc} states · ${tc} transitions`;
              } else if (node.type === 'inertialization') {
                const p = node.params as InertializationNodeParams;
                summaryLine = `${p.mode} · ${p.blendTime.toFixed(2)}s`;
              } else if (node.type === 'leg_ik_solver') {
                const p = node.params as LegIKSolverNodeParams;
                summaryLine = `SoftIK ${Math.round(p.softExtensionStart * 100)}%`;
              } else if (node.type === 'bone_dynamics') {
                const p = node.params as BoneDynamicsNodeParams;
                const count = (p.rootBones ?? []).length;
                summaryLine = `${count} chain${count === 1 ? '' : 's'} · damp ${p.damping.toFixed(2)}`;
              }

              return (
                <div
                  key={node.id}
                  className={`dojo-abp-node cat-${meta.category} ${
                    node.type === 'state_machine' ? 'expandable' : ''
                  } ${isSelected ? 'selected' : ''} ${
                    !node.enabled ? 'bypassed' : ''
                  } ${!isReachable ? 'unreachable' : ''}`}
                  style={{
                    left: node.position[0],
                    top: node.position[1],
                    width: NODE_WIDTH,
                  }}
                  title={
                    node.type === 'state_machine'
                      ? 'Double-click to open State Machine graph'
                      : undefined
                  }
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setSelectedNodeId(node.id);
                    setSelectedConnId(null);
                    if (e.button === 0) {
                      dragNodeRef.current = {
                        nodeId: node.id,
                        startClientX: e.clientX,
                        startClientY: e.clientY,
                        origX: node.position[0],
                        origY: node.position[1],
                      };
                    }
                  }}
                  onDoubleClick={(e) => {
                    if (node.type === 'state_machine') {
                      e.stopPropagation();
                      openStateMachineGraph(node.id);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.stopPropagation();
                    setSelectedNodeId(node.id);
                    openContextMenu(e, {
                      sections: [
                        {
                          title: node.label || meta.title,
                          items: [
                            ...(node.type === 'state_machine'
                              ? [
                                  {
                                    id: 'open_sm_graph',
                                    label: 'Open State Machine Graph',
                                    onSelect: () =>
                                      openStateMachineGraph(node.id),
                                  },
                                ]
                              : []),
                            ...(node.type !== 'output_pose'
                              ? [
                                  {
                                    id: 'toggle_bypass',
                                    label: node.enabled
                                      ? 'Bypass Node'
                                      : 'Enable Node',
                                    onSelect: () =>
                                      mutateDoc((prev) => ({
                                        ...prev,
                                        nodes: prev.nodes.map((n) =>
                                          n.id === node.id
                                            ? { ...n, enabled: !n.enabled }
                                            : n,
                                        ),
                                      })),
                                  },
                                  {
                                    id: 'del_node',
                                    label: 'Delete Node',
                                    danger: true,
                                    onSelect: () => handleDeleteNode(node.id),
                                  },
                                ]
                              : []),
                          ],
                        },
                      ],
                    });
                  }}
                >
                  <div className="dojo-abp-node-header">
                    <span className="dojo-abp-node-tag">{meta.shortTag}</span>
                    <span className="dojo-abp-node-title">
                      {node.label || meta.title}
                    </span>
                    {execRank !== undefined && (
                      <span className="dojo-abp-node-rank">#{execRank}</span>
                    )}
                    {node.type !== 'output_pose' && (
                      <button
                        type="button"
                        className={`dojo-abp-node-power ${node.enabled ? 'on' : 'off'}`}
                        title={node.enabled ? 'Enabled (click to bypass)' : 'Bypassed'}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          mutateDoc((prev) => ({
                            ...prev,
                            nodes: prev.nodes.map((n) =>
                              n.id === node.id
                                ? { ...n, enabled: !n.enabled }
                                : n,
                            ),
                          }));
                        }}
                      />
                    )}
                  </div>

                  <div
                    className="dojo-abp-node-body"
                    style={{ minHeight: rowCount * PIN_ROW_H + 10 }}
                  >
                    <div className="dojo-abp-pins-col in">
                      {meta.inputs.map((pin) => (
                        <div key={pin.name} className="dojo-abp-pin-row in">
                          <span
                            className={`dojo-abp-pin-dot ${pin.space}`}
                            title={`Input: ${pin.label} (${pin.space})`}
                            onPointerDown={(e) => e.stopPropagation()}
                            onPointerUp={(e) => {
                              e.stopPropagation();
                              handleCompleteWire(node.id, pin.name);
                            }}
                          />
                          <span className="dojo-abp-pin-label">{pin.label}</span>
                        </div>
                      ))}
                    </div>

                    <div className="dojo-abp-pins-col out">
                      {meta.outputs.map((pin) => (
                        <div key={pin.name} className="dojo-abp-pin-row out">
                          <span className="dojo-abp-pin-label">{pin.label}</span>
                          <span
                            className={`dojo-abp-pin-dot ${pin.space}`}
                            title={`Drag to connect ${pin.label}`}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              const anchor = getPinAnchor(node, 'out', pin.name);
                              setPendingWire({
                                fromNodeId: node.id,
                                fromPin: pin.name,
                                startX: anchor.x,
                                startY: anchor.y,
                                cursorX: anchor.x,
                                cursorY: anchor.y,
                              });
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="dojo-abp-node-footer">
                    <span className="dojo-abp-node-footer-text">
                      {summaryLine}
                    </span>
                    {node.type === 'state_machine' && (
                      <button
                        type="button"
                        className="dojo-abp-node-open-btn"
                        title="Open State Machine Sub-Graph"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          openStateMachineGraph(node.id);
                        }}
                      >
                        <span>Edit</span>
                        <IconChevronRight size={9} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }, [
    loading,
    doc,
    compiled,
    isActive,
    activeSmNode,
    selectedSmStateId,
    selectedSmTransId,
    activeRuntimeStateName,
    closeStateMachineGraph,
    handlePatchActiveSmParams,
    handleOpenClipAsset,
    openStateMachineGraph,
    addNodeMenuSections,
    handleAutoLayout,
    zoom,
    pan,
    handleCanvasPointerMove,
    handleCanvasPointerUp,
    handleCanvasWheel,
    screenToGraph,
    openContextMenu,
    spawnNodeAt,
    nodeById,
    selectedConnId,
    handleDeleteConnection,
    pendingWire,
    selectedNodeId,
    execOrderIndexById,
    mutateDoc,
    handleDeleteNode,
    handleCompleteWire,
  ]);

  const renderDetailsPanel = useCallback(() => {
    if (!doc || !compiled) {
      return (
        <PropertyInspector searchable={false}>
          <div className="dojo-inspector-empty">No blueprint loaded</div>
        </PropertyInspector>
      );
    }

    if (activeSmNode) {
      const hasSubSelection =
        selectedSmStateId !== null || selectedSmTransId !== null;
      return (
        <PropertyInspector searchable={false}>
          {hasSubSelection ? (
            <div className="dojo-sm-inspector-nav">
              <button
                type="button"
                className="dojo-sm-inspector-back"
                onClick={() => {
                  setSelectedSmStateId(null);
                  setSelectedSmTransId(null);
                }}
              >
                <IconArrowLeft size={10} />
                <span>{activeSmNode.label || 'State Machine'}</span>
              </button>
            </div>
          ) : (
            <PropertyCategory title="Node · State Machine">
              <PropertyRow label="Label">
                <TextField
                  value={activeSmNode.label ?? 'State Machine'}
                  onChange={(label) =>
                    mutateDoc((prev) => ({
                      ...prev,
                      nodes: prev.nodes.map((n) =>
                        n.id === activeSmNode.id ? { ...n, label } : n,
                      ),
                    }))
                  }
                />
              </PropertyRow>
              <PropertyRow label="Enabled">
                <BoolToggle
                  checked={activeSmNode.enabled}
                  onChange={(enabled) =>
                    mutateDoc((prev) => ({
                      ...prev,
                      nodes: prev.nodes.map((n) =>
                        n.id === activeSmNode.id ? { ...n, enabled } : n,
                      ),
                    }))
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          )}
          <StateMachineInspector
            params={activeSmNode.params as StateMachineNodeParams}
            animOptions={animOptions}
            inSubGraph={true}
            selectedStateId={selectedSmStateId}
            selectedTransitionId={selectedSmTransId}
            onSelectState={setSelectedSmStateId}
            onSelectTransition={setSelectedSmTransId}
            onOpenGraph={handleOpenActiveSmGraph}
            onPatchParams={handlePatchActiveSmParams}
            onOpenClipAsset={handleOpenClipAsset}
            onPreviewClip={handlePreviewClip}
          />
        </PropertyInspector>
      );
    }

    const selNode = selectedNodeId ? nodeById.get(selectedNodeId) : undefined;
    if (!selNode) {
      return (
        <PropertyInspector searchable={false}>
          <PropertyCategory title="Animation Blueprint">
            <PropertyRow label="Name" fieldPath="blueprint.name">
              <TextField
                value={doc.name}
                onChange={(name) => mutateDoc((prev) => ({ ...prev, name }))}
              />
            </PropertyRow>
            <PropertyRow label="Description" fieldPath="blueprint.description">
              <TextField
                value={doc.description ?? ''}
                onChange={(description) =>
                  mutateDoc((prev) => ({ ...prev, description }))
                }
              />
            </PropertyRow>
            <PropertyRow label="Preview Model" fieldPath="previewModelPath">
              <ObjectPicker
                kind="model"
                value={doc.previewModelPath ?? ''}
                options={modelOptions}
                placeholder="Procedural Mannequin"
                onChange={(v) => void handlePreviewModelChange(v)}
              />
            </PropertyRow>
            <PropertyRow label="Preview Clip" fieldPath="previewAnimPath">
              <ObjectPicker
                kind="anim"
                value={doc.previewAnimPath ?? ''}
                options={animOptions}
                placeholder="Select Preview Clip"
                onChange={(v) => void handlePreviewAnimChange(v)}
              />
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory
            title={`Compiled Pipeline (${compiled.executionOrder.length})`}
          >
            {compiled.issues.length > 0 && (
              <div className="dojo-abp-issues-box">
                {compiled.issues.map((iss, i) => (
                  <div
                    key={i}
                    className={`dojo-abp-issue-row ${iss.severity}`}
                  >
                    <span className="dojo-pill-badge orange">
                      {iss.severity.toUpperCase()}
                    </span>
                    <span>{iss.message}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="dojo-abp-exec-list">
              {compiled.prePhysicsDefs.map((n, i) => (
                <button
                  key={n.id}
                  type="button"
                  className="dojo-list-item"
                  onClick={() => setSelectedNodeId(n.id)}
                >
                  <span className="dojo-list-item-main">
                    <span className="dojo-pill-badge blue">P1</span>
                    <span>
                      {i + 1}. {n.label || ANIM_NODE_TYPE_CATALOG[n.type].title}
                    </span>
                  </span>
                  <span className="dojo-list-item-meta">
                    {n.enabled ? 'ON' : 'BYPASS'}
                  </span>
                </button>
              ))}
              <div className="dojo-abp-exec-divider">
                Physics Sync (CharacterController + Rapier)
              </div>
              {compiled.postPhysicsDefs.map((n, i) => (
                <button
                  key={n.id}
                  type="button"
                  className="dojo-list-item"
                  onClick={() => setSelectedNodeId(n.id)}
                >
                  <span className="dojo-list-item-main">
                    <span className="dojo-pill-badge green">P2</span>
                    <span>
                      {compiled.prePhysicsDefs.length + i + 1}.{' '}
                      {n.label || ANIM_NODE_TYPE_CATALOG[n.type].title}
                    </span>
                  </span>
                  <span className="dojo-list-item-meta">
                    {n.enabled ? 'ON' : 'BYPASS'}
                  </span>
                </button>
              ))}
            </div>
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    const meta = ANIM_NODE_TYPE_CATALOG[selNode.type];

    return (
      <PropertyInspector searchable={false}>
        <PropertyCategory
          title={`Node · ${meta.title}`}
          actions={
            selNode.type !== 'output_pose' ? (
              <RichTooltip simpleText="Delete Node">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={() => handleDeleteNode(selNode.id)}
                >
                  <IconTrash size={11} />
                </button>
              </RichTooltip>
            ) : undefined
          }
        >
          <PropertyRow label="Label">
            <TextField
              value={selNode.label ?? meta.title}
              onChange={(label) => updateSelectedNode({ label })}
            />
          </PropertyRow>
          <PropertyRow label="Phase" readonly>
            <TelemetryValue
              value={
                meta.phase === 'pre_physics'
                  ? 'Phase 1 · Pre-Physics (Local)'
                  : 'Phase 2 · Post-Physics (Component)'
              }
              tone={meta.phase === 'pre_physics' ? 'blue' : 'green'}
            />
          </PropertyRow>
          {selNode.type !== 'output_pose' && (
            <PropertyRow label="Enabled">
              <BoolToggle
                checked={selNode.enabled}
                onChange={(enabled) => updateSelectedNode({ enabled })}
              />
            </PropertyRow>
          )}
        </PropertyCategory>

        {selNode.type === 'motion_matching' && (() => {
          const p = selNode.params as MotionMatchingNodeParams;
          return (
            <PropertyCategory title="Motion Matching Settings">
              <PropertyRow label="Source">
                <ObjectPicker
                  kind="motion_source"
                  value={p.sourcePath}
                  options={motionSourceOptions}
                  placeholder="Select Chooser / DB"
                  onChange={(sourcePath) =>
                    patchSelectedNodeParams({ sourcePath })
                  }
                  onLocate={
                    p.sourcePath
                      ? () => {
                          const found = motionSourceByPath.get(p.sourcePath);
                          if (found) onOpenAsset(found);
                        }
                      : undefined
                  }
                />
              </PropertyRow>
              <PropertyRow label="Drive Mode">
                <SegmentedControl
                  value={p.driveMode}
                  options={[
                    { value: 'steered_root_motion', label: 'Steered RM' },
                    { value: 'raw_root_motion', label: 'Pure RM' },
                    { value: 'kinematic_cmc', label: 'CMC' },
                  ]}
                  onChange={(driveMode) =>
                    patchSelectedNodeParams({ driveMode })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Search Mode">
                <SegmentedControl
                  value={p.searchMode}
                  options={[
                    { value: 'pca_kdtree', label: 'PCA KD-Tree' },
                    { value: 'brute_force', label: 'Brute Force' },
                  ]}
                  onChange={(searchMode) =>
                    patchSelectedNodeParams({ searchMode })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Rate Warping">
                <BoolToggle
                  checked={p.enablePlayRateWarping}
                  onChange={(enablePlayRateWarping) =>
                    patchSelectedNodeParams({ enablePlayRateWarping })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'state_machine' && (
          <StateMachineInspector
            params={selNode.params as StateMachineNodeParams}
            animOptions={animOptions}
            inSubGraph={false}
            selectedStateId={null}
            selectedTransitionId={null}
            onSelectState={setSelectedSmStateId}
            onSelectTransition={setSelectedSmTransId}
            onOpenGraph={(focus) => openStateMachineGraph(selNode.id, focus)}
            onPatchParams={(patch) => patchStateMachineParams(selNode.id, patch)}
            onOpenClipAsset={handleOpenClipAsset}
            onPreviewClip={handlePreviewClip}
          />
        )}

        {selNode.type === 'locomotion_blendspace' && (() => {
          const p = selNode.params as LocomotionBlendSpaceNodeParams;
          return (
            <PropertyCategory title="BlendSpace Settings">
              <PropertyRow label="Enable Montage">
                <BoolToggle
                  checked={p.enableMontage}
                  onChange={(enableMontage) =>
                    patchSelectedNodeParams({ enableMontage })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'clip_player' && (() => {
          const p = selNode.params as ClipPlayerNodeParams;
          return (
            <PropertyCategory title="Clip Player Settings">
              <PropertyRow label="Clip Name">
                <TextField
                  value={p.clipName}
                  placeholder="(Active Manual Clip)"
                  onChange={(clipName) => patchSelectedNodeParams({ clipName })}
                />
              </PropertyRow>
              <PropertyRow label="Loop">
                <BoolToggle
                  checked={p.loop}
                  onChange={(loop) => patchSelectedNodeParams({ loop })}
                />
              </PropertyRow>
              <PropertyRow label="Play Rate">
                <SpinBox
                  value={p.playRate}
                  min={0.1}
                  max={3.0}
                  step={0.05}
                  precision={2}
                  unit="x"
                  onChange={(playRate) => patchSelectedNodeParams({ playRate })}
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'inertialization' && (() => {
          const p = selNode.params as InertializationNodeParams;
          return (
            <PropertyCategory title="Transition Smoothing">
              <PropertyRow label="Mode">
                <SegmentedControl
                  value={p.mode}
                  options={[
                    { value: 'inertialization', label: 'Inertial' },
                    { value: 'crossfade', label: 'Crossfade' },
                  ]}
                  onChange={(mode) => patchSelectedNodeParams({ mode })}
                />
              </PropertyRow>
              <PropertyRow label="Blend Time">
                <SpinBox
                  value={p.blendTime}
                  min={0.02}
                  max={0.6}
                  step={0.01}
                  precision={2}
                  unit="s"
                  onChange={(blendTime) =>
                    patchSelectedNodeParams({ blendTime })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'pose_blend' && (() => {
          const p = selNode.params as PoseBlendNodeParams;
          return (
            <PropertyCategory title="Pose Blend Settings">
              <PropertyRow label="Alpha">
                <SpinBox
                  value={p.alpha}
                  min={0}
                  max={1}
                  step={0.02}
                  precision={2}
                  onChange={(alpha) => patchSelectedNodeParams({ alpha })}
                />
              </PropertyRow>
              <PropertyRow label="Alpha Curve">
                <TextField
                  value={p.alphaCurveName}
                  placeholder="(Optional curve name)"
                  onChange={(alphaCurveName) =>
                    patchSelectedNodeParams({ alphaCurveName })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'foot_lock' && (() => {
          const p = selNode.params as FootLockNodeParams;
          return (
            <PropertyCategory title="Foot Locking Settings">
              <PropertyRow
                label="Lock Mode"
                description="Pivot Ball pins ball_l/r so toe-off naturally lifts the heel; Pos+Rot pins world orientation."
              >
                <SegmentedControl
                  value={p.mode}
                  options={[
                    { value: 'pivot_ball', label: 'Pivot Ball' },
                    { value: 'lock_pos_rot', label: 'Pos+Rot' },
                    { value: 'lock_pos_only', label: 'Pos Only' },
                  ]}
                  onChange={(mode) => patchSelectedNodeParams({ mode })}
                />
              </PropertyRow>
              <PropertyRow
                label="Signal Source"
                description="Auto uses contact_l/r curves when available and falls back to height + speed kinematics."
              >
                <SegmentedControl
                  value={p.signalSource}
                  options={[
                    { value: 'auto', label: 'Auto' },
                    { value: 'curve', label: 'Curve' },
                    { value: 'kinematic', label: 'Kinematic' },
                  ]}
                  onChange={(signalSource) =>
                    patchSelectedNodeParams({ signalSource })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Lock Weight">
                <SpinBox
                  value={p.lockWeight}
                  min={0}
                  max={1}
                  step={0.05}
                  precision={2}
                  onChange={(lockWeight) =>
                    patchSelectedNodeParams({ lockWeight })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Lock Threshold">
                <SpinBox
                  value={p.lockThreshold}
                  min={0.1}
                  max={0.99}
                  step={0.05}
                  precision={2}
                  onChange={(lockThreshold) =>
                    patchSelectedNodeParams({ lockThreshold })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Unlock Threshold">
                <SpinBox
                  value={p.unlockThreshold}
                  min={0.05}
                  max={0.9}
                  step={0.05}
                  precision={2}
                  onChange={(unlockThreshold) =>
                    patchSelectedNodeParams({ unlockThreshold })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Unplant Radius">
                <SpinBox
                  value={p.unplantRadius}
                  min={0.1}
                  max={0.85}
                  step={0.02}
                  precision={2}
                  unit="m"
                  onChange={(unplantRadius) =>
                    patchSelectedNodeParams({ unplantRadius })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Unplant Angle">
                <SpinBox
                  value={p.unplantAngleDeg}
                  min={10}
                  max={120}
                  step={5}
                  precision={0}
                  unit="°"
                  onChange={(unplantAngleDeg) =>
                    patchSelectedNodeParams({ unplantAngleDeg })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Release Time">
                <SpinBox
                  value={p.releaseDuration}
                  min={0.02}
                  max={0.3}
                  step={0.01}
                  precision={2}
                  unit="s"
                  onChange={(releaseDuration) =>
                    patchSelectedNodeParams({ releaseDuration })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Speed Fallback">
                <SpinBox
                  value={p.kinematicSpeedThreshold}
                  min={0.05}
                  max={1.5}
                  step={0.02}
                  precision={2}
                  unit="m/s"
                  onChange={(kinematicSpeedThreshold) =>
                    patchSelectedNodeParams({ kinematicSpeedThreshold })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Height Fallback">
                <SpinBox
                  value={p.kinematicHeightThreshold}
                  min={0.02}
                  max={0.35}
                  step={0.01}
                  precision={2}
                  unit="m"
                  onChange={(kinematicHeightThreshold) =>
                    patchSelectedNodeParams({ kinematicHeightThreshold })
                  }
                />
              </PropertyRow>
              <PropertyRow label="L Contact Curve">
                <TextField
                  value={p.leftContactCurve}
                  onChange={(leftContactCurve) =>
                    patchSelectedNodeParams({ leftContactCurve })
                  }
                />
              </PropertyRow>
              <PropertyRow label="R Contact Curve">
                <TextField
                  value={p.rightContactCurve}
                  onChange={(rightContactCurve) =>
                    patchSelectedNodeParams({ rightContactCurve })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'ground_foot_ik' && (() => {
          const p = selNode.params as GroundFootIKNodeParams;
          return (
            <PropertyCategory title="Ground Foot IK Settings">
              <PropertyRow label="Weight">
                <SpinBox
                  value={p.weight}
                  min={0}
                  max={1}
                  step={0.05}
                  precision={2}
                  onChange={(weight) => patchSelectedNodeParams({ weight })}
                />
              </PropertyRow>
              <PropertyRow label="Align To Slope">
                <BoolToggle
                  checked={p.alignFootToSlope}
                  onChange={(alignFootToSlope) =>
                    patchSelectedNodeParams({ alignFootToSlope })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Max Offset">
                <SpinBox
                  value={p.maxFootOffset}
                  min={0.1}
                  max={0.8}
                  step={0.02}
                  precision={2}
                  unit="m"
                  onChange={(maxFootOffset) =>
                    patchSelectedNodeParams({ maxFootOffset })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Foot Smooth">
                <SpinBox
                  value={p.footSmoothSpeed}
                  min={2}
                  max={40}
                  step={1}
                  precision={0}
                  onChange={(footSmoothSpeed) =>
                    patchSelectedNodeParams({ footSmoothSpeed })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Pelvis Smooth">
                <SpinBox
                  value={p.pelvisSmoothSpeed}
                  min={2}
                  max={40}
                  step={1}
                  precision={0}
                  onChange={(pelvisSmoothSpeed) =>
                    patchSelectedNodeParams({ pelvisSmoothSpeed })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Disable Pelvis">
                <TextField
                  value={p.disablePelvisCurve}
                  onChange={(disablePelvisCurve) =>
                    patchSelectedNodeParams({ disablePelvisCurve })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'leg_ik_solver' && (() => {
          const p = selNode.params as LegIKSolverNodeParams;
          return (
            <PropertyCategory title="Leg IK Solver Settings">
              <PropertyRow label="Weight">
                <SpinBox
                  value={p.weight}
                  min={0}
                  max={1}
                  step={0.05}
                  precision={2}
                  onChange={(weight) => patchSelectedNodeParams({ weight })}
                />
              </PropertyRow>
              <PropertyRow
                label="Soft-IK Start"
                description="Ratio of full leg length where asymptotic reach compression begins (prevents knee popping)."
              >
                <SpinBox
                  value={p.softExtensionStart}
                  min={0.8}
                  max={0.99}
                  step={0.01}
                  precision={2}
                  onChange={(softExtensionStart) =>
                    patchSelectedNodeParams({ softExtensionStart })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Max Extension">
                <SpinBox
                  value={p.maxExtensionRatio}
                  min={0.9}
                  max={0.999}
                  step={0.002}
                  precision={3}
                  onChange={(maxExtensionRatio) =>
                    patchSelectedNodeParams({ maxExtensionRatio })
                  }
                />
              </PropertyRow>
              <PropertyRow
                label="Dynamic Pole"
                description="Extracts knee bend plane from FK pose to prevent twisting during strafing/turns."
              >
                <BoolToggle
                  checked={p.useDynamicKneePole}
                  onChange={(useDynamicKneePole) =>
                    patchSelectedNodeParams({ useDynamicKneePole })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}

        {selNode.type === 'bone_dynamics' && (() => {
          const p = selNode.params as BoneDynamicsNodeParams;
          const rootBonesText = (p.rootBones ?? []).join(', ');
          return (
            <PropertyCategory title="Bone Dynamics (KawaiiPhysics)">
              <PropertyRow
                label="Root Bones"
                description="Comma-separated root bone names whose descendant chains are simulated (e.g. loose_l_01, loose_mid_01, loose_r_01)."
              >
                <TextField
                  value={rootBonesText}
                  onChange={(raw) =>
                    patchSelectedNodeParams({
                      rootBones: raw
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Weight">
                <SpinBox
                  value={p.weight}
                  min={0}
                  max={1}
                  step={0.05}
                  precision={2}
                  onChange={(weight) => patchSelectedNodeParams({ weight })}
                />
              </PropertyRow>
              <PropertyRow label="Damping">
                <SpinBox
                  value={p.damping}
                  min={0}
                  max={0.99}
                  step={0.02}
                  precision={2}
                  onChange={(damping) => patchSelectedNodeParams({ damping })}
                />
              </PropertyRow>
              <PropertyRow label="Stiffness">
                <SpinBox
                  value={p.stiffness}
                  min={0}
                  max={1}
                  step={0.02}
                  precision={2}
                  onChange={(stiffness) => patchSelectedNodeParams({ stiffness })}
                />
              </PropertyRow>
              <PropertyRow
                label="World Damping"
                description="Fraction of character root translation absorbed to prevent extreme drag while sprinting."
              >
                <SpinBox
                  value={p.worldDamping}
                  min={0}
                  max={1}
                  step={0.05}
                  precision={2}
                  onChange={(worldDamping) => patchSelectedNodeParams({ worldDamping })}
                />
              </PropertyRow>
              <PropertyRow label="Gravity Y">
                <SpinBox
                  value={p.gravity?.[1] ?? -9.81}
                  min={-30}
                  max={10}
                  step={0.5}
                  precision={2}
                  onChange={(gy) =>
                    patchSelectedNodeParams({
                      gravity: [p.gravity?.[0] ?? 0, gy, p.gravity?.[2] ?? 0],
                    })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Wind Scale">
                <SpinBox
                  value={p.windScale}
                  min={0}
                  max={5}
                  step={0.1}
                  precision={2}
                  onChange={(windScale) => patchSelectedNodeParams({ windScale })}
                />
              </PropertyRow>
              <PropertyRow label="Limit Angle (°)">
                <SpinBox
                  value={p.limitAngleDeg}
                  min={0}
                  max={180}
                  step={5}
                  precision={1}
                  onChange={(limitAngleDeg) => patchSelectedNodeParams({ limitAngleDeg })}
                />
              </PropertyRow>
              <PropertyRow label="Node Radius">
                <SpinBox
                  value={p.radius}
                  min={0}
                  max={0.2}
                  step={0.005}
                  precision={3}
                  onChange={(radius) => patchSelectedNodeParams({ radius })}
                />
              </PropertyRow>
              <PropertyRow label="Dummy Tip Len">
                <SpinBox
                  value={p.dummyBoneLength}
                  min={0}
                  max={0.5}
                  step={0.01}
                  precision={2}
                  onChange={(dummyBoneLength) => patchSelectedNodeParams({ dummyBoneLength })}
                />
              </PropertyRow>
              <PropertyRow label="Body Colliders">
                <BoolToggle
                  checked={p.useBodyColliders}
                  onChange={(useBodyColliders) =>
                    patchSelectedNodeParams({ useBodyColliders })
                  }
                />
              </PropertyRow>
              <PropertyRow
                label="Ring Links"
                description="Links adjacent chains at matching depth into a closed ring (prevents pleated skirts from splitting apart)."
              >
                <BoolToggle
                  checked={Boolean(p.linkAdjacentChains)}
                  onChange={(linkAdjacentChains) =>
                    patchSelectedNodeParams({ linkAdjacentChains })
                  }
                />
              </PropertyRow>
            </PropertyCategory>
          );
        })()}
      </PropertyInspector>
    );
  }, [
    doc,
    compiled,
    activeSmNode,
    selectedSmStateId,
    selectedSmTransId,
    openStateMachineGraph,
    handleOpenActiveSmGraph,
    handlePatchActiveSmParams,
    patchStateMachineParams,
    handleOpenClipAsset,
    handlePreviewClip,
    selectedNodeId,
    nodeById,
    mutateDoc,
    modelOptions,
    animOptions,
    handlePreviewModelChange,
    handlePreviewAnimChange,
    handleDeleteNode,
    updateSelectedNode,
    motionSourceOptions,
    motionSourceByPath,
    patchSelectedNodeParams,
    onOpenAsset,
  ]);

  const renderViewportPanel = useCallback(
    () => (
      <ViewportPanel
        engine={engine}
        snap={snap}
        mode="anim_blueprint_editor"
        isActive={isActive}
        extraLeftControls={
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="dojo-icon-btn sm"
              title={snap.paused ? 'Play Preview' : 'Pause Preview'}
              onClick={() => engine.togglePause()}
            >
              {snap.paused ? <IconPlay size={11} /> : <IconPause size={11} />}
            </button>
            <div style={{ width: 145 }}>
              <ObjectPicker
                kind="anim"
                variant="toolbar"
                value={doc?.previewAnimPath ?? ''}
                options={animOptions}
                placeholder="Preview Clip"
                onChange={(v) => void handlePreviewAnimChange(v)}
              />
            </div>
          </div>
        }
      />
    ),
    [engine, snap, isActive, doc?.previewAnimPath, animOptions, handlePreviewAnimChange],
  );

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'graph',
        title: 'Anim Graph',
        icon: <IconBlueprint size={12} />,
        closable: false,
        minimizable: false,
        render: renderGraphPanel,
      },
      {
        id: 'viewport',
        title: 'Preview',
        icon: <IconCube size={12} />,
        defaultSidebarSide: 'right',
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
        defaultMinimized: true,
        render: renderContentBrowser,
      },
    ],
    [renderGraphPanel, renderViewportPanel, renderDetailsPanel, renderContentBrowser],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const graphPanel = api.addPanel({
      id: 'graph',
      component: 'slot',
      title: 'Anim Graph',
    });
    const detailsPanel = api.addPanel({
      id: 'details',
      component: 'slot',
      title: 'Details',
      position: { referencePanel: graphPanel, direction: 'right' },
      initialWidth: 300,
    });
    api.addPanel({
      id: 'viewport',
      component: 'slot',
      title: 'Preview',
      position: { referencePanel: detailsPanel, direction: 'above' },
      initialHeight: 320,
    });
  }, []);

  const abpErrorCount = compiled
    ? compiled.issues.filter((i) => i.severity === 'error').length
    : 0;
  const abpWarnCount = compiled
    ? compiled.issues.filter((i) => i.severity === 'warning').length
    : 0;

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            alwaysEnabled: true,
            onSave: handleSave,
            tooltip: 'Save Anim Blueprint (Cmd/Ctrl + S)',
          }}
          center={
            <>
              {compiled && (
                <span
                  className={`dojo-pill-badge ${
                    abpErrorCount > 0
                      ? 'orange'
                      : abpWarnCount > 0
                        ? 'yellow'
                        : 'green'
                  }`}
                >
                  {abpErrorCount > 0
                    ? `${abpErrorCount} Error${abpErrorCount > 1 ? 's' : ''}`
                    : abpWarnCount > 0
                      ? `Compiled · ${abpWarnCount} Warn`
                      : `Compiled · ${compiled.executionOrder.length} Nodes`}
                </span>
              )}
              <RichTooltip simpleText="Compile & Apply Blueprint to Playground Character">
                <button
                  type="button"
                  className="dojo-btn primary"
                  disabled={!doc}
                  onClick={handleApplyToPlayground}
                >
                  <IconBolt size={12} />
                  <span>Apply to Playground</span>
                </button>
              </RichTooltip>
            </>
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="anim_blueprint_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
