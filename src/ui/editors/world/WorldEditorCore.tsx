import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DockviewApi } from 'dockview-react';
import {
  dojoAssetManager,
  AssetEntry,
} from '../../../engine/assets/DojoAssetManager';
import {
  applySceneCommand,
  CommandExecutionResult,
  dojoCommandHub,
  SceneCommand,
  SceneCommandHistory,
} from '../../../engine/commands/CommandBus';
import {
  ComponentCategory,
  listComponentDefs,
} from '../../../engine/scene/ComponentRegistry';
import type { SceneSessionEntitySummary } from '../../../engine/DojoEngine';
import {
  cloneSceneDoc,
  createDefaultTransform,
  EntityDoc,
  EntityMobility,
  EntityTransformDoc,
  resolveEntityMobilities,
  SceneDocument,
  SceneKind,
  WorldSettingsDoc,
} from '../../../engine/scene/SceneTypes';
import { scriptRegistry } from '../../../engine/scripting/ScriptRegistry';
import type { GizmoMode, GizmoSpace } from '../../../engine/world/ViewportToolTypes';
import { DEFAULT_LFP_STYLE_SETTINGS } from '../../../engine/render/LFPStyleSettings';
import { DOJO_ASSET_DRAG_MIME } from '../../browser/AssetBrowser';
import { DockPanelDef, DojoDockWorkspace } from '../../dock/DojoDockWorkspace';
import {
  IconActivity,
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconCube,
  IconCursor,
  IconExternal,
  IconEye,
  IconFolder,
  IconMagnet,
  IconMove,
  IconOutliner,
  IconPause,
  IconPlay,
  IconPlus,
  IconPrefab,
  IconRedo,
  IconRotate,
  IconScale,
  IconScene,
  IconSearch,
  IconSliders,
  IconStepForward,
  IconStop,
  IconTrash,
  IconUndo,
  IconWorld,
} from '../../icons/DojoIcons';
import {
  BoolToggle,
  DOJO_ENTITY_DRAG_MIME,
  EntityPickerItem,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SegmentedControl,
  SelectField,
  SpinBox,
  TelemetryValue,
  TextField,
  Vec3Input,
} from '../../inspector';
import { ConsolePanel, ConsoleTabIcon } from '../../panels/ConsolePanel';
import { useContextMenu } from '../../primitives/ContextMenu';
import { useDialog } from '../../primitives/Dialog';
import { PopoverMenu, PopoverMenuSection } from '../../primitives/PopoverMenu';
import { RichTooltip } from '../../primitives/RichTooltip';
import { VirtualList } from '../../primitives/VirtualList';
import { ViewportPanel } from '../../viewport/ViewportPanel';
import {
  EditorToolbar,
  EditorToolbarGroup,
  EditorWorkspaceLayout,
} from '../EditorToolbar';
import type { AssetEditorProps } from '../types';
import { useAssetEditorLifecycle } from '../useAssetEditorLifecycle';
import { OutlinerComponents } from './OutlinerComponents';
import { WorldComponentDetails } from './WorldComponentDetails';
import { buildWorldComponentItems, NO_WORLD_COMPONENTS } from './worldComponentItems';

const PIE_TIME_SCALES = [0.1, 0.25, 0.5, 1.0, 1.5];

export interface WorldEditorCoreProps extends AssetEditorProps {
  kind: SceneKind;
}

type WorldEditorEntity = EntityDoc | (SceneSessionEntitySummary & { prefab?: undefined });
type OutlinerEntity = WorldEditorEntity & Pick<SceneSessionEntitySummary, 'isPrefabChild' | 'sourcePrefabPath' | 'sourcePrefabEntityId'>;

interface OutlinerRow {
  entity: OutlinerEntity;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

function getViewportNdc(point: { clientX: number; clientY: number }, host: HTMLElement) {
  const rect = host.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const x = ((point.clientX - rect.left) / rect.width) * 2 - 1;
  const y = 1 - ((point.clientY - rect.top) / rect.height) * 2;
  if (Math.abs(x) > 1 || Math.abs(y) > 1) return null;
  return { x, y };
}

const ENTITY_TEMPLATES: Array<{
  id: NonNullable<Extract<SceneCommand, { type: 'scene.createEntity' }>['template']>;
  label: string;
}> = [
  { id: 'empty', label: 'Empty Entity' },
  { id: 'box', label: 'Box (Mesh + Collider)' },
  { id: 'sphere', label: 'Sphere (Dynamic)' },
  { id: 'cylinder', label: 'Cylinder' },
  { id: 'plane', label: 'Plane' },
  { id: 'triggerZone', label: 'Trigger Zone (Sensor)' },
  { id: 'pointLight', label: 'Point Light' },
  { id: 'directionalLight', label: 'Directional Light' },
  { id: 'camera', label: 'Camera' },
];

export function WorldEditorCore({
  kind,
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
  navRequest,
}: WorldEditorCoreProps) {
  const workspaceMode = kind === 'prefab' ? 'prefab_editor' : 'scene_editor';

  const [doc, setDoc] = useState<SceneDocument | null>(null);
  const [savedJson, setSavedJson] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [focusedComponentKey, setFocusedComponentKey] = useState<string | null>(null);
  const [outlinerQuery, setOutlinerQuery] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>(() => engine.getGizmoMode());
  const [gizmoSpace, setGizmoSpace] = useState<GizmoSpace>(() => engine.getGizmoSpace());
  const [gizmoSnap, setGizmoSnap] = useState<boolean>(() => engine.isGizmoSnapEnabled());
  const [historyVersion, setHistoryVersion] = useState(0);
  const [scriptRev, setScriptRev] = useState(() => scriptRegistry.getRevision());
  const [prefabRev, setPrefabRev] = useState(0);

  const historyRef = useRef<SceneCommandHistory>(new SceneCommandHistory());
  const docRef = useRef<SceneDocument | null>(null);
  docRef.current = doc;
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedEntityId;
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const { openContextMenu } = useContextMenu();
  const dialog = useDialog();

  const dirty = useMemo(() => {
    if (!doc) return false;
    return JSON.stringify(doc) !== savedJson;
  }, [doc, savedJson]);

  useEffect(() => {
    onDirtyChange(asset.path, dirty);
  }, [asset.path, dirty, onDirtyChange]);

  // Subscribe to ScriptRegistry hot-reload events
  useEffect(() => {
    return scriptRegistry.subscribe(() => {
      setScriptRev(scriptRegistry.getRevision());
    });
  }, []);

  const selectEntity = useCallback(
    (entityId: string | null) => {
      setFocusedComponentKey(null);
      setSelectedEntityId(entityId);
      // A generated child is selectable in Details but has no transform gizmo.
      const authoredId = docRef.current?.entities.some((entity) => entity.id === entityId) ? entityId : null;
      engine.setSelectedSceneEntity(asset.path, authoredId);
    },
    [asset.path, engine],
  );

  // Honor external entity selection navigation (e.g. from ScriptEditorView Used By)
  useEffect(() => {
    if (navRequest?.entityId) {
      selectEntity(navRequest.entityId);
      engine.focusSceneEntity(asset.path, navRequest.entityId);
    }
  }, [navRequest, asset.path, engine, selectEntity]);

  const focusComponent = useCallback((key: string | null) => {
    setFocusedComponentKey(key);
    dockRef.current?.dockPanel('details');
  }, [dockRef]);

  const executeCommand = useCallback(
    (cmd: SceneCommand): CommandExecutionResult => {
      const current = docRef.current;
      if (!current) {
        return {
          ok: false,
          doc: current as unknown as SceneDocument,
          error: 'Scene document not loaded',
        };
      }
      const res = applySceneCommand(
        current,
        cmd,
        dojoAssetManager.getCachedPrefabDoc,
        (path) => scriptRegistry.getCached(path)?.props,
      );
      if (!res.ok) {
        if (res.error) onToast(res.error, 'error');
        return res;
      }

      const txId =
        'transactionId' in cmd ? cmd.transactionId : undefined;
      if (res.doc === current) {
        if (!txId && cmd.type === 'prefab.setComponentProp') historyRef.current.finishTransaction();
        return res;
      }
      historyRef.current.record(current, res.doc, cmd.type, txId);
      setHistoryVersion((v) => v + 1);
      docRef.current = res.doc;
      setDoc(res.doc);

      if (res.selectedEntityId !== undefined && res.selectedEntityId !== selectedIdRef.current) {
        selectEntity(res.selectedEntityId);
      }

      const session = engine.getSceneSession(asset.path);
      if (session) {
        if (res.transformOnly) {
          engine.applySceneEntityTransform(
            asset.path,
            res.transformOnly.entityId,
            res.transformOnly.transform,
          );
        } else if (res.worldSettingsOnly) {
          engine.applySceneWorldSettings(asset.path, res.worldSettingsOnly);
          if (res.worldSettingsOnly.lfpStyle) {
            engine.setLFPStyleSettings(res.worldSettingsOnly.lfpStyle);
          }
        } else {
          void engine.reloadSceneSession(asset.path, res.doc);
        }
      }
      return res;
    },
    [asset.path, engine, onToast, selectEntity],
  );

  const handleUndo = useCallback((): boolean => {
    const prev = historyRef.current.undo();
    if (!prev) return false;
    setHistoryVersion((v) => v + 1);
    docRef.current = prev;
    setDoc(prev);
    void engine.reloadSceneSession(asset.path, prev);
    return true;
  }, [asset.path, engine]);

  const handleRedo = useCallback((): boolean => {
    const next = historyRef.current.redo();
    if (!next) return false;
    setHistoryVersion((v) => v + 1);
    docRef.current = next;
    setDoc(next);
    void engine.reloadSceneSession(asset.path, next);
    return true;
  }, [asset.path, engine]);

  const handleSave = useCallback(async () => {
    const current = docRef.current;
    if (!current || saving) return;
    setSaving(true);
    try {
      await dojoAssetManager.saveSceneDoc(asset.path, current);
      setSavedJson(JSON.stringify(current));
      onToast(`Saved ${asset.path}`, 'success');
      if (kind === 'prefab') {
        await dojoAssetManager.preloadAllPrefabs();
      }
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.path, kind, saving, onToast]);

  // Register this session with the global CommandHub (for Dojo MCP Bridge)
  useEffect(() => {
    return dojoCommandHub.registerTarget({
      sessionId: asset.path,
      getDoc: () => docRef.current,
      executeCommand,
      undo: handleUndo,
      redo: handleRedo,
      save: handleSave,
    });
  }, [asset.path, executeCommand, handleUndo, handleRedo, handleSave]);

  useEffect(() => {
    if (isActive) {
      dojoCommandHub.setActiveSession(asset.path);
    }
  }, [isActive, asset.path]);

  // One-time load & keep-alive session lifecycle
  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode,
    engine,
    isActive,
    loadAsset: async (signal) => {
      const loaded = await dojoAssetManager.loadSceneDoc(asset.path);
      if (signal.cancelled) return;
      historyRef.current.clear();
      setHistoryVersion((v) => v + 1);
      docRef.current = loaded;
      setDoc(loaded);
      setSavedJson(JSON.stringify(loaded));
      await engine.openSceneSession(asset.path, kind, loaded, {
        onTransformPreview: (entityId, transform) => {
          setDoc((prev) => {
            if (!prev) return prev;
            const idx = prev.entities.findIndex((e) => e.id === entityId);
            if (idx < 0) return prev;
            const copy = cloneSceneDoc(prev);
            copy.entities[idx].transform = structuredClone(transform);
            docRef.current = copy;
            return copy;
          });
        },
        onTransformCommit: (entityId, before, after) => {
          const cur = docRef.current;
          if (!cur) return;
          const beforeDoc = cloneSceneDoc(cur);
          const idx = beforeDoc.entities.findIndex((e) => e.id === entityId);
          if (idx >= 0) {
            beforeDoc.entities[idx].transform = structuredClone(before);
          }
          const afterDoc = cloneSceneDoc(cur);
          if (idx >= 0) {
            afterDoc.entities[idx].transform = structuredClone(after);
          }
          historyRef.current.record(beforeDoc, afterDoc, 'scene.setTransform');
          setHistoryVersion((v) => v + 1);
          docRef.current = afterDoc;
          setDoc(afterDoc);
          engine.applySceneEntityTransform(asset.path, entityId, after);
        },
      }, signal);
      if (signal.cancelled) return;
      setPrefabRev((revision) => revision + 1);
      const firstId = loaded.entities[0]?.id ?? null;
      if (navRequest?.entityId) {
        selectEntity(navRequest.entityId);
      } else if (firstId) {
        selectEntity(firstId);
      }
    },
    onActivate: () => {
      engine.activateSceneSession(asset.path, workspaceMode);
    },
    onDeactivate: () => {
      engine.deactivateSceneSession(asset.path);
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => ({
        documents: [
          { id: 'current', path: asset.path, text: JSON.stringify(docRef.current), role: 'current' },
          { id: 'baseline', path: asset.path, text: savedJson, role: 'baseline' },
          ...historyRef.current.getDocuments().map((document, i) => ({
            id: `history:${i}`, path: asset.path, text: JSON.stringify(document), role: 'history' as const,
          })),
        ],
        state: { history: historyRef.current, selectedEntityId, collapsedIds, outlinerQuery, focusedComponentKey },
      }),
      restore: async draft => {
        const restored = JSON.parse(draft.documents.find(document => document.id === 'current')!.text);
        const baseline = draft.documents.find(document => document.id === 'baseline')!.text;
        docRef.current = restored;
        setDoc(restored);
        setSavedJson(baseline);
        historyRef.current = draft.state.history;
        historyRef.current.replaceDocuments(draft.documents.filter(document => document.role === 'history').map(document => JSON.parse(document.text)));
        setHistoryVersion(version => version + 1);
        setSelectedEntityId(draft.state.selectedEntityId);
        setCollapsedIds(draft.state.collapsedIds);
        setOutlinerQuery(draft.state.outlinerQuery);
        setFocusedComponentKey(draft.state.focusedComponentKey);
        await engine.reloadSceneSession(asset.path, restored);
        engine.setSelectedSceneEntity(asset.path, draft.state.selectedEntityId);
        onDirtyChange(asset.path, JSON.stringify(restored) !== baseline);
      },
    },
    onLoadError: (err) => {
      onToast(
        `Failed to load ${asset.path}: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  // Release scene session on actual tab close/unmount
  useEffect(() => {
    return () => {
      engine.releaseSceneSession(asset.path);
    };
  }, [asset.path, engine]);

  // Self reloads are handled by the tab host. Refresh referenced prefabs without
  // replacing this editor's draft or scanning and loading every prefab.
  useEffect(() => {
    let cancelled = false;
    const unsubscribe = dojoAssetManager.subscribeAssetChanges((ev) => {
      if (!ev.paths.some(path => path !== asset.path && path.endsWith('.dprefab.json'))) return;
      const snap = engine.getSnapshot();
      if (!docRef.current || (snap.activeSceneSessionId === asset.path && snap.playState !== 'edit')) return;
      void engine.reloadSceneSession(asset.path, docRef.current).then(() => {
        if (!cancelled) setPrefabRev(revision => revision + 1);
      }).catch(err => {
        if (!cancelled) onToast(`Prefab refresh failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      });
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [asset.path, engine, onToast]);

  const isPlaying =
    snap.activeSceneSessionId === asset.path && snap.playState !== 'edit';
  const isPausedPie =
    snap.activeSceneSessionId === asset.path && snap.playState === 'paused';

  const changeGizmoMode = useCallback(
    (mode: GizmoMode) => {
      setGizmoMode(mode);
      engine.setGizmoMode(mode);
    },
    [engine],
  );

  const toggleGizmoSpace = useCallback(() => {
    const next: GizmoSpace = gizmoSpace === 'world' ? 'local' : 'world';
    setGizmoSpace(next);
    engine.setGizmoSpace(next);
  }, [engine, gizmoSpace]);

  const toggleGizmoSnap = useCallback(() => {
    const next = !gizmoSnap;
    setGizmoSnap(next);
    engine.setGizmoSnap(next);
  }, [engine, gizmoSnap]);

  // Editor keyboard shortcuts (Undo/Redo, Q/W/E/R Gizmos, Delete, Duplicate)
  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)
      ) {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }

      if (isPlaying) return;

      const selectedId = selectedIdRef.current;
      const canEditStructure = selectedId !== null && docRef.current?.entities.some((entity) => entity.id === selectedId);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') {
        if (canEditStructure) {
          e.preventDefault();
          executeCommand({
            type: 'scene.duplicateEntity',
            entityId: selectedId,
          });
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (engine.isEditorCameraInteracting()) return;

      if (e.code === 'KeyQ') changeGizmoMode('select');
      else if (e.code === 'KeyW') changeGizmoMode('translate');
      else if (e.code === 'KeyE') changeGizmoMode('rotate');
      else if (e.code === 'KeyR') changeGizmoMode('scale');
      else if (
        (e.code === 'Delete' || e.code === 'Backspace') &&
        canEditStructure
      ) {
        e.preventDefault();
        executeCommand({
          type: 'scene.deleteEntity',
          entityId: selectedId,
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    isActive,
    isPlaying,
    asset.path,
    engine,
    handleUndo,
    handleRedo,
    executeCommand,
    changeGizmoMode,
  ]);

  // Memoized lookups (performance.mdc: zero O(N^2) in render)
  const catalogByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const e of catalog.entries) {
      map.set(e.path, e);
    }
    return map;
  }, [catalog.entries]);

  const scriptEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'script'),
    [catalog.entries],
  );

  const scriptOptions = useMemo(
    () => scriptEntries.map((s) => ({ value: s.path, label: s.name, sublabel: s.dir || 'scripts' })),
    [scriptEntries],
  );

  const authoredById = useMemo(() => {
    const map = new Map<string, EntityDoc>();
    for (const entity of doc?.entities ?? []) map.set(entity.id, entity);
    return map;
  }, [doc]);
  // Reuse the session's expansion across gizmo preview updates to the authored document.
  const sessionEntities = engine.getSceneSession(asset.path)?.entities;
  const resolvedById = useMemo(
    () => new Map(sessionEntities?.map((entity) => [entity.id, entity])),
    [sessionEntities, prefabRev],
  );
  const outlinerEntities = useMemo<OutlinerEntity[]>(() => {
    const entities: OutlinerEntity[] = [...authoredById.values()];
    for (const resolved of resolvedById.values()) {
      if (resolved.isPrefabChild && !authoredById.has(resolved.id)) entities.push(resolved);
    }
    return entities;
  }, [authoredById, resolvedById]);
  const mobilityInputEntities = useMemo(
    () =>
      outlinerEntities.map((e) => {
        const resolved = resolvedById.get(e.id);
        const authored = authoredById.get(e.id);
        return {
          id: e.id,
          parentId: e.parentId,
          mobility: authored?.mobility ?? resolved?.mobility,
          components: resolved?.components ?? e.components,
        };
      }),
    [outlinerEntities, authoredById, resolvedById],
  );
  const resolvedMobilities = useMemo(
    () => resolveEntityMobilities(mobilityInputEntities),
    [mobilityInputEntities],
  );
  const entityPickerItems = useMemo<EntityPickerItem[]>(
    () => outlinerEntities.map((e) => ({ id: e.id, name: e.name })),
    [outlinerEntities],
  );

  const selectedResolved = selectedEntityId ? resolvedById.get(selectedEntityId) : undefined;
  const selectedAuthored = selectedEntityId ? authoredById.get(selectedEntityId) : undefined;
  const selectedEntity = selectedAuthored ?? selectedResolved ?? null;
  const instanceRootId = selectedResolved?.prefabInstanceRootId;
  const selectedInstance = instanceRootId ? authoredById.get(instanceRootId) : undefined;
  const selectedPrefabChild = Boolean(selectedResolved?.isPrefabChild);

  const componentItems = useMemo(
    () => selectedEntity ? buildWorldComponentItems(selectedEntity, selectedResolved, selectedInstance) : NO_WORLD_COMPONENTS,
    [selectedEntity, selectedResolved, selectedInstance, scriptRev],
  );
  const focusedComponent = useMemo(
    () => focusedComponentKey === null
      ? null
      : componentItems.find((item) => item.key === focusedComponentKey) ?? null,
    [componentItems, focusedComponentKey],
  );
  useEffect(() => {
    if (focusedComponentKey !== null && focusedComponent === null) setFocusedComponentKey(null);
  }, [focusedComponentKey, focusedComponent]);

  // Build virtualized flattened hierarchy rows for Outliner
  const outlinerRows = useMemo<OutlinerRow[]>(() => {
    const entities = outlinerEntities;
    const q = outlinerQuery.trim().toLowerCase();
    if (q) {
      return entities
        .filter(
          (e) =>
            e.name.toLowerCase().includes(q) ||
            e.id.toLowerCase().includes(q) ||
            (e.tags?.some((t) => t.toLowerCase().includes(q)) ?? false),
        )
        .map((entity) => ({
          entity,
          depth: 0,
          hasChildren: false,
          expanded: false,
        }));
    }

    const childrenByParent = new Map<string | null, OutlinerEntity[]>();
    for (const e of entities) {
      const parentKey =
        e.parentId && (authoredById.has(e.parentId) || resolvedById.has(e.parentId)) ? e.parentId : null;
      let list = childrenByParent.get(parentKey);
      if (!list) {
        list = [];
        childrenByParent.set(parentKey, list);
      }
      list.push(e);
    }

    const rows: OutlinerRow[] = [];
    const visited = new Set<string>();
    const walk = (parentId: string | null, depth: number) => {
      const list = childrenByParent.get(parentId);
      if (!list) return;
      for (const e of list) {
        if (visited.has(e.id)) continue;
        visited.add(e.id);
        const kids = childrenByParent.get(e.id);
        const hasChildren = Boolean(kids && kids.length > 0);
        const expanded = !collapsedIds.has(e.id);
        rows.push({ entity: e, depth, hasChildren, expanded });
        if (hasChildren && expanded) {
          walk(e.id, depth + 1);
        }
      }
    };
    walk(null, 0);
    return rows;
  }, [outlinerEntities, authoredById, resolvedById, outlinerQuery, collapsedIds]);

  // Reveal the selected entity (viewport pick, nav request, ...) in the Outliner:
  // expand collapsed ancestors here; scrolling is delegated to VirtualList via
  // `revealKey` so it runs once the row list has actually been updated.
  useEffect(() => {
    if (!selectedEntityId) return;
    const collapsedAncestors: string[] = [];
    let cursor = resolvedById.get(selectedEntityId);
    const visited = new Set([selectedEntityId]);
    while (cursor?.parentId && !visited.has(cursor.parentId)) {
      const parentId = cursor.parentId;
      visited.add(parentId);
      if (collapsedIds.has(parentId)) collapsedAncestors.push(parentId);
      cursor = resolvedById.get(parentId);
    }
    if (collapsedAncestors.length === 0) return;
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      for (const id of collapsedAncestors) next.delete(id);
      return next;
    });
  }, [selectedEntityId, resolvedById, collapsedIds]);

  const handleSaveAsPrefab = useCallback(
    async (entityId: string) => {
      const current = docRef.current;
      if (!current) return;
      const root = current.entities.find((e) => e.id === entityId);
      if (!root) return;
      const name = await dialog.prompt({
        title: 'Save Entity as Prefab',
        label: 'Prefab Name',
        defaultValue: root.name,
        confirmLabel: 'Save',
        validate: (value) => (value.trim() ? null : 'Prefab name cannot be empty.'),
      });
      if (!name || !name.trim()) return;

      // Collect entity + descendants
      const ids = new Set<string>([entityId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const e of current.entities) {
          if (e.parentId && ids.has(e.parentId) && !ids.has(e.id)) {
            ids.add(e.id);
            changed = true;
          }
        }
      }

      const prefabEntities = current.entities
        .filter((e) => ids.has(e.id))
        .map((e) => {
          const clone = structuredClone(e);
          if (clone.id === entityId) {
            clone.parentId = null;
            clone.transform = createDefaultTransform();
          }
          return clone;
        });

      const prefabDoc: SceneDocument = {
        version: 1,
        kind: 'prefab',
        name: name.trim(),
        entities: prefabEntities,
      };

      try {
        const prefabPath = await dojoAssetManager.createPrefabAsset(
          'prefabs',
          name.trim(),
          prefabDoc,
        );
        await dojoAssetManager.preloadAllPrefabs();
        executeCommand({
          type: 'prefab.convertEntityToInstance',
          entityId,
          prefabPath,
        });
        await onCatalogRefresh();
        onToast(`Created Prefab assets/${prefabPath}`, 'success');
      } catch (err) {
        onToast(
          `Create prefab failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [dialog, executeCommand, onCatalogRefresh, onToast],
  );

  const handleCreateAndAttachScript = useCallback(
    async (entityId: string) => {
      const entity = authoredById.get(entityId);
      const suggested = entity
        ? entity.name.replace(/[^a-zA-Z0-9]+/g, '') + 'Behavior'
        : 'NewBehavior';
      const raw = await dialog.prompt({
        title: 'New Script',
        label: 'Script Name',
        defaultValue: suggested,
        suffix: '.ts',
        confirmLabel: 'Create',
        validate: (value) => (value.trim() ? null : 'Script name cannot be empty.'),
      });
      if (!raw || !raw.trim()) return;
      try {
        const createdPath = await dojoAssetManager.createScriptAsset(
          'scripts',
          raw.trim(),
        );
        await scriptRegistry.load(createdPath, true);
        executeCommand({
          type: 'entity.attachScript',
          entityId,
          scriptPath: createdPath,
        });
        await onCatalogRefresh();
        const refreshed = await dojoAssetManager.listAssets();
        const entry = refreshed.entries.find((e) => e.path === createdPath);
        onToast(`Created & attached ${createdPath}`, 'success');
        if (entry) {
          onOpenAsset(entry);
        }
      } catch (err) {
        onToast(
          `Create script failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [authoredById, dialog, executeCommand, onCatalogRefresh, onOpenAsset, onToast],
  );

  // Viewport picking and drops still target the instance root; Outliner can inspect its children.
  const getViewportSelectionId = useCallback(
    (hit: { id: string; prefabInstanceRootId?: string }) =>
      hit.prefabInstanceRootId && authoredById.has(hit.prefabInstanceRootId)
        ? hit.prefabInstanceRootId
        : hit.id,
    [authoredById],
  );

  // Viewport Picking & Drag-and-Drop Asset Placement
  const pickViewportEntity = useCallback(
    (point: { clientX: number; clientY: number }, hostEl: HTMLDivElement) => {
      if (isPlaying) return;
      const session = engine.getSceneSession(asset.path);
      if (!session) return;

      const ndc = getViewportNdc(point, hostEl);
      if (!ndc) return;
      void engine.pickSceneEntity(asset.path, ndc.x, ndc.y).then((hitId) => {
        if (!hitId) {
          selectEntity(null);
          return;
        }
        const ent = session.entities.find((e) => e.id === hitId);
        selectEntity(
          ent
            ? getViewportSelectionId(ent)
            : getViewportSelectionId({ id: hitId }),
        );
      });
    },
    [isPlaying, asset.path, engine, getViewportSelectionId, selectEntity],
  );

  const handleViewportPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (
        isPlaying ||
        e.pointerType === 'touch' ||
        e.button !== 0 ||
        e.altKey ||
        engine.isGizmoDragging()
      ) {
        pointerDownPosRef.current = null;
        return;
      }
      pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    },
    [isPlaying, engine],
  );

  const handleViewportPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, hostEl: HTMLDivElement) => {
      if (
        isPlaying ||
        e.pointerType === 'touch' ||
        e.button !== 0 ||
        e.altKey ||
        engine.isGizmoDragging()
      ) {
        pointerDownPosRef.current = null;
        return;
      }
      const start = pointerDownPosRef.current;
      pointerDownPosRef.current = null;
      if (!start) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;
      pickViewportEntity(e, hostEl);
    },
    [isPlaying, engine, pickViewportEntity],
  );

  const getViewportSelectionMenu = useCallback(
    (_e: PointerEvent, _hostEl: HTMLDivElement): PopoverMenuSection | null => {
      return null;
    },
    [],
  );

  const handleViewportDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (isPlaying) return;
      if (e.dataTransfer.types.includes(DOJO_ASSET_DRAG_MIME)) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    },
    [isPlaying],
  );

  const handleViewportDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>, hostEl: HTMLDivElement) => {
      if (isPlaying) return;
      const raw = e.dataTransfer.getData(DOJO_ASSET_DRAG_MIME);
      if (!raw) return;
      e.preventDefault();
      let payload: { path?: string; kind?: string; name?: string };
      try {
        payload = JSON.parse(raw) as {
          path?: string;
          kind?: string;
          name?: string;
        };
      } catch {
        return;
      }
      if (!payload.path || !payload.kind) return;

      const session = engine.getSceneSession(asset.path);
      if (!session) return;
      const ndc = getViewportNdc(e, hostEl);
      if (!ndc) return;

      if (payload.kind === 'model' || payload.kind === 'prefab' || payload.kind === 'vfx') {
        const { kind: assetKind, path, name } = payload;
        if (assetKind === 'prefab' && kind === 'prefab' && path === asset.path) {
          onToast('Cannot drop a prefab inside itself', 'error');
          return;
        }
        const fields = assetKind === 'model'
          ? { modelAsset: path }
          : assetKind === 'prefab'
            ? { prefab: path }
            : { vfxAsset: path };
        void engine.raycastSceneDropPoint(asset.path, ndc.x, ndc.y).then((position) => {
          if (engine.getActiveSceneSession() !== session || session.playState !== 'edit') return;
          if (!position) {
            onToast('Could not resolve a drop point in the viewport', 'info');
            return;
          }
          const result = executeCommand({ type: 'scene.createEntity', name, position, ...fields });
          if (result.ok) {
            onToast(`Placed ${assetKind === 'vfx' ? 'VFX' : assetKind} ${name ?? path}`, 'success');
          }
        });
      } else if (payload.kind === 'script') {
        void engine.pickSceneEntity(asset.path, ndc.x, ndc.y).then((hitId) => {
          const ent = hitId
            ? session.entities.find((item) => item.id === hitId)
            : undefined;
          const targetId = ent
            ? getViewportSelectionId(ent)
            : hitId
              ? getViewportSelectionId({ id: hitId })
              : instanceRootId ?? selectedIdRef.current;
          if (!targetId) {
            onToast('Drop a script onto an entity in the viewport or select an entity first', 'info');
            return;
          }
          void scriptRegistry.load(payload.path!, false).then(() => {
            executeCommand({
              type: 'entity.attachScript',
              entityId: targetId,
              scriptPath: payload.path!,
            });
            onToast(`Attached ${payload.name} to #${targetId}`, 'success');
          });
        });
      }
    },
    [isPlaying, asset.path, kind, engine, getViewportSelectionId, executeCommand, onToast, instanceRootId],
  );

  // Add Component menu sections
  const addComponentSections = useMemo<PopoverMenuSection[]>(() => {
    if (!selectedEntity || selectedPrefabChild) return [];
    const byCategory = new Map<ComponentCategory, PopoverMenuSection['items']>();
    for (const def of listComponentDefs()) {
      if (def.type === 'script') continue;
      let items = byCategory.get(def.category);
      if (!items) {
        items = [];
        byCategory.set(def.category, items);
      }
      const alreadyHas =
        !def.allowMultiple &&
        selectedEntity.components.some((c) => c.type === def.type);
      items.push({
        id: `comp:${def.type}`,
        label: def.label,
        disabled: alreadyHas,
        onSelect: () => {
          executeCommand({
            type: 'entity.addComponent',
            entityId: selectedEntity.id,
            componentType: def.type,
          });
        },
      });
    }

    const sections: PopoverMenuSection[] = [];
    for (const [cat, items] of byCategory.entries()) {
      sections.push({ title: cat, items });
    }

    const scriptItems = scriptEntries.map((s) => ({
      id: `script:${s.path}`,
      label: s.name,
      icon: <IconCode size={11} />,
      onSelect: () => {
        void scriptRegistry.load(s.path, false).then(() => {
          executeCommand({
            type: 'entity.attachScript',
            entityId: selectedEntity.id,
            scriptPath: s.path,
          });
        });
      },
    }));
    sections.unshift({
      title: 'Scripts (.ts)',
      items: [
        {
          id: '__new_script__',
          label: '+ New TypeScript Script...',
          icon: <IconPlus size={11} />,
          onSelect: () => void handleCreateAndAttachScript(selectedEntity.id),
        },
        ...scriptItems,
      ],
    });
    return sections;
  }, [selectedEntity, selectedPrefabChild, scriptEntries, executeCommand, handleCreateAndAttachScript]);

  // ==================== Dock Panel Renderers ====================

  const renderOutlinerPanel = useCallback(() => {
    return (
      <div
        style={{
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--gray-panel)',
        }}
        onDragOver={(e) => {
          if (
            e.dataTransfer.types.includes(DOJO_ENTITY_DRAG_MIME) ||
            e.dataTransfer.types.includes(DOJO_ASSET_DRAG_MIME)
          ) {
            e.preventDefault();
          }
        }}
        onDrop={(e) => {
          const entityRaw = e.dataTransfer.getData(DOJO_ENTITY_DRAG_MIME);
          if (entityRaw) {
            e.preventDefault();
            try {
              const parsed = JSON.parse(entityRaw) as { id?: string };
              if (parsed.id) {
                executeCommand({
                  type: 'scene.reparentEntity',
                  entityId: parsed.id,
                  newParentId: null,
                });
              }
            } catch {
              // ignore
            }
          }
        }}
      >
        <div
          style={{
            padding: '6px 8px',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            background: 'var(--gray-tabwell)',
            flexShrink: 0,
          }}
        >
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              background: 'var(--gray-sunken)',
              padding: '3px 6px',
              borderRadius: 3,
            }}
          >
            <IconSearch size={11} />
            <input
              type="text"
              value={outlinerQuery}
              placeholder="Search entities..."
              onChange={(e) => setOutlinerQuery(e.target.value)}
              style={{
                border: 'none',
                outline: 'none',
                background: 'transparent',
                color: 'var(--text-primary)',
                fontSize: 11,
                width: '100%',
              }}
            />
          </div>

          <PopoverMenu
            sections={[
              {
                title: 'Add Entity',
                items: ENTITY_TEMPLATES.map((t) => ({
                  id: t.id,
                  label: t.label,
                  icon: <IconPlus size={11} />,
                  onSelect: () => {
                    executeCommand({
                      type: 'scene.createEntity',
                      template: t.id,
                      parentId: instanceRootId ?? selectedIdRef.current,
                    });
                  },
                })),
              },
            ]}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className={`dojo-btn compact primary ${open ? 'active' : ''}`}
                disabled={isPlaying}
                onClick={toggle}
              >
                <IconPlus size={11} />
              </button>
            )}
          />
        </div>

        <div style={{ flex: 1, minHeight: 0, padding: '4px 4px' }}>
          <VirtualList
            items={outlinerRows}
            rowHeight={26}
            revealKey={selectedEntityId}
            style={{ height: '100%', overflowY: 'auto' }}
            getKey={(r) => r.entity.id}
            empty={
              <div className="dojo-browser-empty" style={{ padding: 14 }}>
                {loading ? 'Loading scene...' : 'No entities'}
              </div>
            }
            renderRow={({ entity, depth, hasChildren, expanded }) => {
              const isSel = selectedEntityId === entity.id;
              const prefabChild = entity.isPrefabChild === true;
              const prefabPath = prefabChild ? entity.sourcePrefabPath : entity.prefab;
              const isPrefabInst = Boolean(prefabPath);
              const sourceKind = isPrefabInst ? 'prefab' : kind;
              const sourceEntry = prefabPath ? catalogByPath.get(prefabPath) : asset;
              const sourceAsset = sourceEntry?.kind === sourceKind ? sourceEntry : undefined;
              const sourceLabel = sourceKind === 'prefab' ? 'Prefab' : 'Scene';
              const enabled = entity.enabled !== false;
              const scriptCount = entity.components.filter(
                (c) => c.type === 'script',
              ).length;

              return (
                <div
                  draggable={!isPlaying && !prefabChild}
                  onDragStart={(e) => {
                    if (prefabChild) return;
                    e.dataTransfer.setData(
                      DOJO_ENTITY_DRAG_MIME,
                      JSON.stringify({ id: entity.id, name: entity.name }),
                    );
                    e.dataTransfer.effectAllowed = 'copyMove';
                  }}
                  onDragOver={(e) => {
                    if (
                      !isPlaying && !prefabChild &&
                      (e.dataTransfer.types.includes(DOJO_ENTITY_DRAG_MIME) ||
                        e.dataTransfer.types.includes(DOJO_ASSET_DRAG_MIME))
                    ) {
                      e.preventDefault();
                      e.stopPropagation();
                    }
                  }}
                  onDrop={(e) => {
                    if (isPlaying || prefabChild) return;
                    const entRaw = e.dataTransfer.getData(DOJO_ENTITY_DRAG_MIME);
                    if (entRaw) {
                      e.preventDefault();
                      e.stopPropagation();
                      try {
                        const parsed = JSON.parse(entRaw) as { id?: string };
                        if (parsed.id && parsed.id !== entity.id) {
                          executeCommand({
                            type: 'scene.reparentEntity',
                            entityId: parsed.id,
                            newParentId: entity.id,
                          });
                        }
                      } catch {
                        // ignore
                      }
                      return;
                    }
                    const assetRaw = e.dataTransfer.getData(DOJO_ASSET_DRAG_MIME);
                    if (assetRaw) {
                      e.preventDefault();
                      e.stopPropagation();
                      try {
                        const parsed = JSON.parse(assetRaw) as {
                          path?: string;
                          kind?: string;
                        };
                        if (parsed.kind === 'script' && parsed.path) {
                          void scriptRegistry.load(parsed.path, false).then(() => {
                            executeCommand({
                              type: 'entity.attachScript',
                              entityId: entity.id,
                              scriptPath: parsed.path!,
                            });
                            onToast(`Attached ${parsed.path}`, 'success');
                          });
                        } else if (parsed.kind === 'vfx' && parsed.path) {
                          executeCommand({
                            type: 'entity.addComponent',
                            entityId: entity.id,
                            componentType: 'vfxPlayer',
                            props: { vfx: parsed.path },
                          });
                          onToast(`Added VFX ${parsed.path} to ${entity.name}`, 'success');
                        }
                      } catch {
                        // ignore
                      }
                    }
                  }}
                  onClick={() => selectEntity(entity.id)}
                  onDoubleClick={() => engine.focusSceneEntity(asset.path, entity.id)}
                  onContextMenu={(e) => {
                    e.stopPropagation();
                    selectEntity(entity.id);
                    if (prefabChild) {
                      openContextMenu(e, { sections: [{ title: entity.name, items: [
                        { id: 'focus', label: 'Focus Camera', onSelect: () => engine.focusSceneEntity(asset.path, entity.id) },
                        { id: 'open_prefab', label: 'Open Source Prefab', disabled: !sourceAsset,
                          onSelect: () => {
                            if (sourceAsset) onOpenAsset(sourceAsset, { entityId: entity.sourcePrefabEntityId });
                          } },
                      ] }] });
                      return;
                    }
                    openContextMenu(e, {
                      sections: [
                        {
                          title: entity.name,
                          items: [
                            {
                              id: 'focus',
                              label: 'Focus Camera',
                              shortcut: 'F',
                              onSelect: () =>
                                engine.focusSceneEntity(asset.path, entity.id),
                            },
                            {
                              id: 'rename',
                              label: 'Rename...',
                              disabled: isPlaying,
                              onSelect: () => {
                                void dialog
                                  .prompt({
                                    title: 'Rename Entity',
                                    label: 'Entity Name',
                                    defaultValue: entity.name,
                                    confirmLabel: 'Rename',
                                    validate: (value) =>
                                      value.trim() ? null : 'Entity name cannot be empty.',
                                  })
                                  .then((next) => {
                                    if (next && next.trim()) {
                                      executeCommand({
                                        type: 'scene.renameEntity',
                                        entityId: entity.id,
                                        name: next.trim(),
                                      });
                                    }
                                  });
                              },
                            },
                            {
                              id: 'duplicate',
                              label: 'Duplicate',
                              shortcut: 'Ctrl+D',
                              disabled: isPlaying,
                              onSelect: () =>
                                executeCommand({
                                  type: 'scene.duplicateEntity',
                                  entityId: entity.id,
                                }),
                            },
                            {
                              id: 'add_child',
                              label: 'Create Empty Child',
                              disabled: isPlaying,
                              onSelect: () =>
                                executeCommand({
                                  type: 'scene.createEntity',
                                  template: 'empty',
                                  parentId: entity.id,
                                }),
                            },
                            {
                              id: 'new_script_ctx',
                              label: 'Attach New Script...',
                              icon: <IconCode size={11} />,
                              disabled: isPlaying,
                              onSelect: () =>
                                void handleCreateAndAttachScript(entity.id),
                            },
                          ],
                        },
                        {
                          title: 'Prefab',
                          items: isPrefabInst
                            ? [
                                {
                                  id: 'open_prefab',
                                  label: 'Open Source Prefab',
                                  icon: <IconExternal size={11} />,
                                  disabled: !sourceAsset,
                                  onSelect: () => {
                                    if (sourceAsset) onOpenAsset(sourceAsset);
                                  },
                                },
                                {
                                  id: 'unpack_prefab',
                                  label: 'Unpack Prefab Instance',
                                  disabled: isPlaying,
                                  onSelect: () =>
                                    executeCommand({
                                      type: 'prefab.unpack',
                                      entityId: entity.id,
                                    }),
                                },
                              ]
                            : [
                                {
                                  id: 'save_as_prefab',
                                  label: 'Save as Prefab...',
                                  icon: <IconPrefab size={11} />,
                                  disabled: isPlaying || kind === 'prefab',
                                  onSelect: () => void handleSaveAsPrefab(entity.id),
                                },
                              ],
                        },
                        {
                          items: [
                            {
                              id: 'delete',
                              label: 'Delete Entity',
                              icon: <IconTrash size={11} />,
                              danger: true,
                              disabled: isPlaying,
                              onSelect: () =>
                                executeCommand({
                                  type: 'scene.deleteEntity',
                                  entityId: entity.id,
                                }),
                            },
                          ],
                        },
                      ],
                    });
                  }}
                  style={{
                    height: 24,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    paddingLeft: 4 + depth * 14,
                    paddingRight: 6,
                    borderRadius: 3,
                    cursor: 'pointer',
                    userSelect: 'none',
                    background: isSel
                      ? 'rgba(47, 129, 247, 0.24)'
                      : 'transparent',
                    opacity: enabled ? 1 : 0.45,
                    color: isPrefabInst ? '#38bdf8' : 'var(--text-primary)',
                    fontSize: 11.5,
                  }}
                >
                  <span
                    style={{
                      width: 14,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--text-muted)',
                    }}
                    onClick={(e) => {
                      if (!hasChildren) return;
                      e.stopPropagation();
                      setCollapsedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(entity.id)) next.delete(entity.id);
                        else next.add(entity.id);
                        return next;
                      });
                    }}
                  >
                    {hasChildren ? (
                      expanded ? (
                        <IconChevronDown size={10} />
                      ) : (
                        <IconChevronRight size={10} />
                      )
                    ) : null}
                  </span>

                  {isPrefabInst ? (
                    <IconPrefab size={11} />
                  ) : (
                    <IconCube size={11} />
                  )}

                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {entity.name}
                  </span>

                  {scriptCount > 0 && (
                    <span
                      style={{
                        fontSize: 9.5,
                        padding: '1px 4px',
                        borderRadius: 3,
                        background: 'rgba(16, 185, 129, 0.18)',
                        color: '#34d399',
                        fontFamily: 'var(--font-mono)',
                      }}
                    >
                      TS×{scriptCount}
                    </span>
                  )}

                  <button
                    type="button"
                    className="dojo-outliner-source-link"
                    title={sourceAsset ? `Open ${sourceAsset.path}` : `Missing prefab: ${prefabPath}`}
                    aria-label={`Open ${sourceLabel} editor for ${entity.name}`}
                    disabled={!sourceAsset}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (sourceAsset) {
                        const sourceId = prefabChild ? entity.sourcePrefabEntityId : isPrefabInst ? undefined : entity.id;
                        onOpenAsset(sourceAsset, sourceId ? { entityId: sourceId } : undefined);
                      }
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    {sourceLabel}
                  </button>

                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    style={{ width: 18, height: 18, flexShrink: 0, opacity: enabled ? 0.6 : 1 }}
                    title={enabled ? 'Hide / Disable Entity' : 'Show / Enable Entity'}
                    disabled={isPlaying || prefabChild}
                    onClick={(e) => {
                      e.stopPropagation();
                      executeCommand({
                        type: 'scene.setEntityEnabled',
                        entityId: entity.id,
                        enabled: !enabled,
                      });
                    }}
                  >
                    <IconEye size={10} />
                  </button>
                </div>
              );
            }}
          />
        </div>
        <OutlinerComponents
          entity={selectedEntity}
          items={componentItems}
          focusedKey={focusedComponent?.key ?? null}
          onFocus={focusComponent}
        />
      </div>
    );
  }, [
    outlinerQuery,
    outlinerRows,
    loading,
    selectedEntityId,
    selectedEntity,
    instanceRootId,
    componentItems,
    focusedComponent,
    focusComponent,
    isPlaying,
    asset,
    kind,
    engine,
    catalogByPath,
    executeCommand,
    selectEntity,
    openContextMenu,
    handleCreateAndAttachScript,
    handleSaveAsPrefab,
    onOpenAsset,
    onToast,
  ]);

  const renderViewportPanel = useCallback(() => {
    return (
      <ViewportPanel
        engine={engine}
        snap={snap}
        mode={workspaceMode}
        isActive={isActive}
        onCanvasPointerDown={handleViewportPointerDown}
        onCanvasPointerUp={handleViewportPointerUp}
        onCanvasTap={pickViewportEntity}
        getCanvasContextMenuSection={getViewportSelectionMenu}
        onCanvasDragOver={handleViewportDragOver}
        onCanvasDrop={handleViewportDrop}
        extraLeftControls={
          <>
            {!isPlaying && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 2, marginLeft: 4 }}>
                <RichTooltip simpleText="Select (Q)">
                  <button
                    type="button"
                    className={`dojo-icon-btn sm ${gizmoMode === 'select' ? 'active' : ''}`}
                    onClick={() => changeGizmoMode('select')}
                  >
                    <IconCursor size={12} />
                  </button>
                </RichTooltip>
                <RichTooltip simpleText="Translate (W)">
                  <button
                    type="button"
                    className={`dojo-icon-btn sm ${gizmoMode === 'translate' ? 'active' : ''}`}
                    onClick={() => changeGizmoMode('translate')}
                  >
                    <IconMove size={12} />
                  </button>
                </RichTooltip>
                <RichTooltip simpleText="Rotate (E)">
                  <button
                    type="button"
                    className={`dojo-icon-btn sm ${gizmoMode === 'rotate' ? 'active' : ''}`}
                    onClick={() => changeGizmoMode('rotate')}
                  >
                    <IconRotate size={12} />
                  </button>
                </RichTooltip>
                <RichTooltip simpleText="Scale (R)">
                  <button
                    type="button"
                    className={`dojo-icon-btn sm ${gizmoMode === 'scale' ? 'active' : ''}`}
                    onClick={() => changeGizmoMode('scale')}
                  >
                    <IconScale size={12} />
                  </button>
                </RichTooltip>
                <RichTooltip simpleText="Toggle World / Local Space">
                  <button
                    type="button"
                    className="dojo-viewport-pill-btn"
                    style={{ marginLeft: 2, fontSize: 10 }}
                    onClick={toggleGizmoSpace}
                  >
                    {gizmoSpace === 'world' ? 'World' : 'Local'}
                  </button>
                </RichTooltip>
                <RichTooltip simpleText="Toggle Grid / Angle Snap">
                  <button
                    type="button"
                    className={`dojo-icon-btn sm ${gizmoSnap ? 'active' : ''}`}
                    onClick={toggleGizmoSnap}
                  >
                    <IconMagnet size={12} />
                  </button>
                </RichTooltip>
              </div>
            )}
          </>
        }
      />
    );
  }, [
    engine,
    snap,
    workspaceMode,
    isActive,
    isPlaying,
    gizmoMode,
    gizmoSpace,
    gizmoSnap,
    changeGizmoMode,
    toggleGizmoSpace,
    toggleGizmoSnap,
    handleViewportPointerDown,
    handleViewportPointerUp,
    getViewportSelectionMenu,
    handleViewportDragOver,
    handleViewportDrop,
  ]);

  const renderDetailsPanel = useCallback(() => {
    if (!selectedEntity) {
      return (
        <PropertyInspector emptyText="Select an entity in Outliner or Viewport to inspect its components and scripts." />
      );
    }

    const prefabPath = selectedInstance?.prefab ?? selectedAuthored?.prefab;
    const prefabEntry = prefabPath ? catalogByPath.get(prefabPath) : undefined;

    return (
      <PropertyInspector
        key={JSON.stringify([selectedEntity.id, focusedComponent?.key ?? null])}
        header={focusedComponent ? (
          <div className="dojo-world-component-context">
            <span title={selectedEntity.name}>{selectedEntity.name}</span>
            <button type="button" className="dojo-btn compact" onClick={() => focusComponent(null)}>
              Show All
            </button>
          </div>
        ) : selectedPrefabChild ? (
          <div className="dojo-world-component-context">
            <span title={selectedEntity.id}>{selectedEntity.name} · Prefab Child</span>
            {prefabEntry && (
              <button type="button" className="dojo-btn compact" onClick={() =>
                onOpenAsset(prefabEntry, { entityId: selectedResolved?.sourcePrefabEntityId })}>
                Open Prefab
              </button>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <BoolToggle
                checked={selectedEntity.enabled !== false}
                disabled={isPlaying}
                onChange={(v) =>
                  executeCommand({
                    type: 'scene.setEntityEnabled',
                    entityId: selectedEntity.id,
                    enabled: v,
                  })
                }
              />
              <div style={{ flex: 1 }}>
                <TextField
                  value={selectedEntity.name}
                  onChange={(next) =>
                    executeCommand({
                      type: 'scene.renameEntity',
                      entityId: selectedEntity.id,
                      name: next,
                    })
                  }
                />
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 10,
                fontFamily: 'var(--font-mono)',
                color: 'var(--text-muted)',
              }}
            >
              <span>id: {selectedEntity.id}</span>
              <div style={{ display: 'flex', gap: 4 }}>
                <PopoverMenu
                  sections={addComponentSections}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className={`dojo-btn compact primary ${open ? 'active' : ''}`}
                      disabled={isPlaying}
                      onClick={toggle}
                    >
                      <IconPlus size={10} />
                      <span>Add Component</span>
                    </button>
                  )}
                />
                <button
                  type="button"
                  className="dojo-btn compact"
                  disabled={isPlaying}
                  onClick={() =>
                    void handleCreateAndAttachScript(selectedEntity.id)
                  }
                >
                  <IconCode size={10} />
                  <span>New Script</span>
                </button>
              </div>
            </div>

            {prefabPath && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  padding: '4px 6px',
                  borderRadius: 3,
                  background: 'rgba(56, 189, 248, 0.12)',
                  color: '#38bdf8',
                  fontSize: 10.5,
                }}
              >
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  Prefab: {prefabPath}
                </span>
                <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                  {prefabEntry && (
                    <button
                      type="button"
                      className="dojo-btn compact"
                      onClick={() => onOpenAsset(prefabEntry)}
                    >
                      Open
                    </button>
                  )}
                  <button
                    type="button"
                    className="dojo-btn compact"
                    disabled={isPlaying}
                    onClick={() =>
                      executeCommand({
                        type: 'prefab.revertOverrides',
                        entityId: selectedEntity.id,
                      })
                    }
                  >
                    Revert
                  </button>
                  <button
                    type="button"
                    className="dojo-btn compact"
                    disabled={isPlaying}
                    onClick={() =>
                      executeCommand({
                        type: 'prefab.unpack',
                        entityId: selectedEntity.id,
                      })
                    }
                  >
                    Unpack
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      >
        {!focusedComponent && !selectedPrefabChild && <PropertyCategory title="Transform" defaultOpen>
          <PropertyRow label="Position">
            <Vec3Input
              value={selectedEntity.transform.position}
              step={0.05}
              precision={2}
              unit="m"
              onChange={(pos) => {
                const nextT: EntityTransformDoc = {
                  ...selectedEntity.transform,
                  position: pos,
                };
                executeCommand({
                  type: 'scene.setTransform',
                  entityId: selectedEntity.id,
                  transform: nextT,
                  transactionId: `transform:${selectedEntity.id}:pos`,
                });
              }}
            />
          </PropertyRow>
          <PropertyRow label="Rotation">
            <Vec3Input
              value={selectedEntity.transform.rotation}
              step={1}
              precision={1}
              unit="deg"
              onChange={(rot) => {
                const nextT: EntityTransformDoc = {
                  ...selectedEntity.transform,
                  rotation: rot,
                };
                executeCommand({
                  type: 'scene.setTransform',
                  entityId: selectedEntity.id,
                  transform: nextT,
                  transactionId: `transform:${selectedEntity.id}:rot`,
                });
              }}
            />
          </PropertyRow>
          <PropertyRow label="Scale">
            <Vec3Input
              value={selectedEntity.transform.scale}
              step={0.05}
              precision={2}
              onChange={(scale) => {
                const nextT: EntityTransformDoc = {
                  ...selectedEntity.transform,
                  scale,
                };
                executeCommand({
                  type: 'scene.setTransform',
                  entityId: selectedEntity.id,
                  transform: nextT,
                  transactionId: `transform:${selectedEntity.id}:scale`,
                });
              }}
            />
          </PropertyRow>
          {(() => {
            const effectiveMobility: EntityMobility =
              resolvedMobilities.get(selectedEntity.id) ?? 'static';
            const effectiveComponents =
              selectedResolved?.components ?? selectedEntity.components;
            const hasCc = effectiveComponents.some(
              (c) => c.enabled !== false && c.type === 'characterController',
            );
            const hasMovableParent =
              selectedEntity.parentId !== null &&
              resolvedMobilities.get(selectedEntity.parentId) === 'movable';
            const lockedReason = hasCc
              ? 'Forced to Movable by CharacterController'
              : hasMovableParent
                ? 'Forced to Movable by movable parent entity'
                : undefined;
            return (
              <PropertyRow
                label="Mobility"
                description={
                  lockedReason ??
                  'Static optimizes physics/rendering and cannot move in Play Mode; Movable allows script/physics movement'
                }
              >
                <SegmentedControl<EntityMobility>
                  value={effectiveMobility}
                  disabled={Boolean(lockedReason)}
                  title={lockedReason}
                  options={[
                    { value: 'static', label: 'Static' },
                    { value: 'movable', label: 'Movable' },
                  ]}
                  onChange={(mobility) => {
                    if (mobility === effectiveMobility) return;
                    executeCommand({
                      type: 'scene.setEntityMobility',
                      entityId: selectedEntity.id,
                      mobility,
                    });
                  }}
                />
              </PropertyRow>
            );
          })()}
          <PropertyRow label="Tags" description="Comma-separated entity tags">
            <TextField
              value={(selectedEntity.tags ?? []).join(', ')}
              placeholder="player, ground..."
              onChange={(raw) =>
                executeCommand({
                  type: 'scene.setEntityTags',
                  entityId: selectedEntity.id,
                  tags: raw.split(',').map((t) => t.trim()).filter(Boolean),
                })
              }
            />
          </PropertyRow>
        </PropertyCategory>}

        {!focusedComponent && componentItems.length > 50 ? (
          <PropertyCategory title={`Components (${componentItems.length})`} defaultOpen>
            <VirtualList
              items={componentItems}
              getKey={(item) => item.key}
              rowHeight={26}
              className="dojo-world-component-overview-list"
              renderRow={(item) => (
                <button type="button" className="dojo-outliner-component-row" onClick={() => focusComponent(item.key)}>
                  <span className="dojo-outliner-component-label">{item.label}</span>
                </button>
              )}
            />
          </PropertyCategory>
        ) : (focusedComponent ? [focusedComponent] : componentItems).map((item) => (
          <WorldComponentDetails
            key={item.key}
            item={item}
            entityId={selectedEntity.id}
            localComponent={item.localIndex === null ? undefined : selectedEntity.components[item.localIndex]}
            prefabEntry={prefabEntry}
            isPlaying={isPlaying}
            catalog={catalog}
            catalogByPath={catalogByPath}
            scriptOptions={scriptOptions}
            entityPickerItems={entityPickerItems}
            executeCommand={executeCommand}
            onOpenAsset={onOpenAsset}
            onSelectEntity={selectEntity}
          />
        ))}
      </PropertyInspector>
    );
  }, [
    selectedEntity,
    selectedResolved,
    selectedAuthored,
    selectedInstance,
    selectedPrefabChild,
    focusedComponent,
    focusComponent,
    componentItems,
    catalogByPath,
    isPlaying,
    addComponentSections,
    scriptOptions,
    catalog,
    entityPickerItems,
    executeCommand,
    handleCreateAndAttachScript,
    onOpenAsset,
    selectEntity,
  ]);

  const renderWorldSettingsPanel = useCallback(() => {
    const ws: WorldSettingsDoc | undefined = doc?.worldSettings;
    if (!ws) {
      return (
        <PropertyInspector emptyText="Prefabs do not store World Settings; they inherit from the host Scene." />
      );
    }
    const lfp = { ...DEFAULT_LFP_STYLE_SETTINGS, ...(ws.lfpStyle ?? {}) };
    const patchWs = (patch: Partial<WorldSettingsDoc>, txId?: string) => {
      executeCommand({
        type: 'scene.setWorldSettings',
        patch,
        transactionId: txId,
      });
    };

    return (
      <PropertyInspector>
        <PropertyCategory title="Physics & Atmosphere" defaultOpen>
          <PropertyRow label="Gravity">
            <Vec3Input
              value={ws.gravity}
              step={0.5}
              precision={2}
              unit="m/s²"
              onChange={(gravity) => patchWs({ gravity }, 'ws:gravity')}
            />
          </PropertyRow>
          <PropertyRow label="Sky Preset">
            <SelectField
              value={ws.skyPreset}
              options={[
                { value: 'daylight', label: 'Daylight' },
                { value: 'studio', label: 'Studio' },
                { value: 'dusk', label: 'Dusk' },
                { value: 'night', label: 'Night' },
              ]}
              onChange={(skyPreset) => patchWs({ skyPreset })}
            />
          </PropertyRow>
          <PropertyRow label="Fog Enabled">
            <BoolToggle
              checked={ws.fogEnabled}
              onChange={(fogEnabled) => patchWs({ fogEnabled })}
            />
          </PropertyRow>
          <PropertyRow label="Fog Near / Far">
            <div style={{ display: 'flex', gap: 4, width: '100%' }}>
              <SpinBox
                value={ws.fogNear}
                min={1}
                max={200}
                step={1}
                onChange={(fogNear) => patchWs({ fogNear }, 'ws:fogNear')}
              />
              <SpinBox
                value={ws.fogFar}
                min={10}
                max={400}
                step={2}
                onChange={(fogFar) => patchWs({ fogFar }, 'ws:fogFar')}
              />
            </div>
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="LFP Stylized Shading" defaultOpen>
          <PropertyRow label="Enable LFPStyle">
            <BoolToggle
              checked={lfp.enabled}
              onChange={(enabled) =>
                patchWs({ lfpStyle: { ...lfp, enabled } })
              }
            />
          </PropertyRow>
          <PropertyRow label="Terminator Offset">
            <SpinBox
              value={lfp.customData0}
              min={0}
              max={1}
              step={0.02}
              onChange={(customData0) =>
                patchWs({ lfpStyle: { ...lfp, customData0 } }, 'ws:customData0')
              }
            />
          </PropertyRow>
          <PropertyRow label="Shadow Feather">
            <SpinBox
              value={lfp.shadowFeather}
              min={0}
              max={0.45}
              step={0.01}
              precision={3}
              onChange={(shadowFeather) =>
                patchWs({ lfpStyle: { ...lfp, shadowFeather } }, 'ws:shadowFeather')
              }
            />
          </PropertyRow>
          <PropertyRow label="Specular">
            <SpinBox
              value={lfp.specular}
              min={0}
              max={1}
              step={0.05}
              onChange={(specular) =>
                patchWs({ lfpStyle: { ...lfp, specular } }, 'ws:specular')
              }
            />
          </PropertyRow>
          <PropertyRow label="Subsurface Tint">
            <SpinBox
              value={lfp.subsurfaceTintStrength}
              min={0}
              max={1}
              step={0.02}
              onChange={(subsurfaceTintStrength) =>
                patchWs(
                  { lfpStyle: { ...lfp, subsurfaceTintStrength } },
                  'ws:subsurface',
                )
              }
            />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [doc?.worldSettings, executeCommand]);

  const renderSimulationPanel = useCallback(() => {
    return (
      <PropertyInspector>
        <PropertyCategory title="PIE Character & Motion Matching" defaultOpen>
          <PropertyRow label="Play State">
            <TelemetryValue
              value={snap.playState.toUpperCase()}
              tone={snap.playState === 'playing' ? 'green' : 'muted'}
            />
          </PropertyRow>
          <PropertyRow label="Active State">
            <TelemetryValue value={snap.activeStateLabel} tone="blue" />
          </PropertyRow>
          {snap.motionMatching.active && (
            <>
              <PropertyRow label="Chooser">
                <TelemetryValue
                  value={`${snap.motionMatching.chooserName || snap.motionMatching.databaseName} (${snap.motionMatching.totalPoses.toLocaleString()} poses)`}
                  tone="green"
                />
              </PropertyRow>
              <PropertyRow label="Active Clip">
                <TelemetryValue value={snap.motionMatching.currentClipName} />
              </PropertyRow>
            </>
          )}
          <PropertyRow label="Speed (2D)">
            <TelemetryValue value={`${snap.speedHorizontal.toFixed(2)} m/s`} />
          </PropertyRow>
          <PropertyRow label="Grounded">
            <TelemetryValue
              value={snap.isGrounded ? 'YES' : 'AIR'}
              tone={snap.isGrounded ? 'green' : 'yellow'}
            />
          </PropertyRow>
          <PropertyRow label="Graph Mode">
            <SegmentedControl
              value={snap.animMode}
              options={[
                { value: 'motion_matching', label: 'MM' },
                { value: 'locomotion', label: 'Blend' },
                { value: 'manual_clip', label: 'Clip' },
              ]}
              onChange={(mode) => engine.setAnimMode(mode)}
            />
          </PropertyRow>
          <PropertyRow label="Rotation Mode">
            <SegmentedControl
              value={snap.rotationMode}
              options={[
                { value: 'orient_to_movement', label: 'Orient' },
                { value: 'strafe', label: 'Strafe' },
              ]}
              onChange={(mode) => engine.setRotationMode(mode)}
            />
          </PropertyRow>
          <PropertyRow label="Foot IK">
            <BoolToggle
              checked={snap.enableFootIK}
              onChange={(v) => engine.setEnableFootIK(v)}
            />
          </PropertyRow>
          <PropertyRow label="Foot Lock">
            <BoolToggle
              checked={snap.enableFootLock}
              onChange={(v) => engine.setEnableFootLock(v)}
            />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [engine, snap]);

  const renderConsolePanel = useCallback(
    () => <ConsolePanel catalog={catalog} onOpenAsset={onOpenAsset} />,
    [catalog, onOpenAsset],
  );

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'outliner',
        title: 'Outliner',
        icon: <IconOutliner size={12} />,
        render: renderOutlinerPanel,
      },
      {
        id: 'viewport',
        title: kind === 'prefab' ? 'Prefab Viewport' : 'Scene Viewport',
        icon: kind === 'prefab' ? <IconPrefab size={12} /> : <IconScene size={12} />,
        closable: false,
        render: renderViewportPanel,
      },
      {
        id: 'details',
        title: 'Details',
        icon: <IconSliders size={12} />,
        render: renderDetailsPanel,
      },
      {
        id: 'world_settings',
        title: 'World Settings',
        icon: <IconWorld size={12} />,
        defaultSidebarSide: 'right',
        defaultMinimized: true,
        render: renderWorldSettingsPanel,
      },
      {
        id: 'simulation',
        title: 'PIE & Motion',
        icon: <IconActivity size={12} />,
        defaultSidebarSide: 'right',
        defaultMinimized: true,
        render: renderSimulationPanel,
      },
      {
        id: 'console',
        title: 'Console',
        icon: <ConsoleTabIcon />,
        render: renderConsolePanel,
      },
      {
        id: 'content_browser',
        title: 'Content Browser',
        icon: <IconFolder size={12} />,
        render: renderContentBrowser,
      },
    ],
    [
      kind,
      renderOutlinerPanel,
      renderViewportPanel,
      renderDetailsPanel,
      renderWorldSettingsPanel,
      renderSimulationPanel,
      renderConsolePanel,
      renderContentBrowser,
    ],
  );

  const buildDefaultLayout = useCallback(
    (api: DockviewApi) => {
      const viewport = api.addPanel({
        id: 'viewport',
        component: 'slot',
        title: kind === 'prefab' ? 'Prefab Viewport' : 'Scene Viewport',
      });
      const contentBrowser = api.addPanel({
        id: 'content_browser',
        component: 'slot',
        title: 'Content Browser',
        position: { referencePanel: viewport, direction: 'below' },
        initialHeight: 276,
      });
      api.addPanel({
        id: 'console',
        component: 'slot',
        title: 'Console',
        position: { referencePanel: contentBrowser, direction: 'within' },
        inactive: true,
      });
      const outliner = api.addPanel({
        id: 'outliner',
        component: 'slot',
        title: 'Outliner',
        position: { direction: 'right' },
        initialWidth: 408,
      });
      api.addPanel({
        id: 'details',
        component: 'slot',
        title: 'Details',
        position: { referencePanel: outliner, direction: 'below' },
      });
    },
    [kind],
  );

  const speedMenuSections = useMemo<PopoverMenuSection[]>(
    () => [
      {
        title: 'Time Scale',
        items: PIE_TIME_SCALES.map((s) => ({
          id: String(s),
          label: `${s}x`,
          active: Math.abs(snap.timeScale - s) < 0.01,
          onSelect: () => engine.setTimeScale(s),
        })),
      },
    ],
    [engine, snap.timeScale],
  );

  void historyVersion;
  const canUndo = !isPlaying && historyRef.current.canUndo();
  const canRedo = !isPlaying && historyRef.current.canRedo();

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            onSave: handleSave,
            tooltip:
              kind === 'prefab'
                ? 'Save Prefab (Cmd/Ctrl + S)'
                : 'Save Scene (Cmd/Ctrl + S)',
          }}
          left={
            <EditorToolbarGroup>
              <RichTooltip simpleText="Undo (Ctrl+Z)">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  disabled={!canUndo}
                  onClick={() => handleUndo()}
                >
                  <IconUndo size={13} />
                </button>
              </RichTooltip>
              <RichTooltip simpleText="Redo (Ctrl+Shift+Z)">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  disabled={!canRedo}
                  onClick={() => handleRedo()}
                >
                  <IconRedo size={13} />
                </button>
              </RichTooltip>
            </EditorToolbarGroup>
          }
          center={
            <>
              <EditorToolbarGroup>
                {!isPlaying ? (
                  <RichTooltip
                    simpleText={
                      kind === 'prefab'
                        ? 'Preview Test Prefab (PIE)'
                        : 'Play In Editor (PIE)'
                    }
                  >
                    <button
                      type="button"
                      className="dojo-btn primary"
                      onClick={() => void engine.enterPlayMode(asset.path)}
                    >
                      <IconPlay size={12} />
                      <span>{kind === 'prefab' ? 'Test' : 'Play'}</span>
                    </button>
                  </RichTooltip>
                ) : (
                  <>
                    <RichTooltip
                      simpleText={isPausedPie ? 'Resume PIE' : 'Pause PIE'}
                    >
                      <button
                        type="button"
                        className={`dojo-icon-btn ${isPausedPie ? 'active' : ''}`}
                        onClick={() =>
                          isPausedPie
                            ? void engine.enterPlayMode(asset.path)
                            : engine.pausePlayMode(asset.path)
                        }
                      >
                        {isPausedPie ? (
                          <IconPlay size={13} />
                        ) : (
                          <IconPause size={13} />
                        )}
                      </button>
                    </RichTooltip>

                    <RichTooltip simpleText="Step 1 Frame">
                      <button
                        type="button"
                        className="dojo-icon-btn"
                        onClick={() => engine.stepPlayFrame(asset.path)}
                      >
                        <IconStepForward size={13} />
                      </button>
                    </RichTooltip>

                    <RichTooltip simpleText="Stop PIE and Restore Edit World">
                      <button
                        type="button"
                        className="dojo-btn"
                        style={{
                          background: 'rgba(239, 68, 68, 0.22)',
                          color: '#f87171',
                        }}
                        onClick={() => engine.exitPlayMode(asset.path)}
                      >
                        <IconStop size={11} />
                        <span>Stop</span>
                      </button>
                    </RichTooltip>
                  </>
                )}
              </EditorToolbarGroup>

              <PopoverMenu
                align="right"
                minWidth={110}
                sections={speedMenuSections}
                trigger={({ open, toggle }) => (
                  <RichTooltip simpleText="Simulation Time Scale">
                    <button
                      type="button"
                      className={`dojo-btn subtle dojo-mono ${open ? 'active' : ''}`}
                      onClick={toggle}
                    >
                      <span>{snap.timeScale}x</span>
                      <IconChevronDown size={10} />
                    </button>
                  </RichTooltip>
                )}
              />

              {isPlaying && (
                <span
                  className={`dojo-toolbar-pie-badge ${isPausedPie ? 'paused' : ''}`}
                >
                  <span className="dojo-toolbar-pie-dot" />
                  <span>
                    {isPausedPie ? 'PAUSED' : 'PIE'}{' '}
                    {snap.pieElapsedTime.toFixed(1)}s
                  </span>
                </span>
              )}
            </>
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey={
          kind === 'prefab'
            ? 'dojo.dock.prefabEditor.v2'
            : 'dojo.dock.sceneEditor.v2'
        }
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
