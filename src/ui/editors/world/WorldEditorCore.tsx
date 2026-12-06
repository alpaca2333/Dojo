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
  getComponentDef,
  listComponentDefs,
} from '../../../engine/scene/ComponentRegistry';
import {
  cloneSceneDoc,
  createDefaultTransform,
  EntityDoc,
  EntityTransformDoc,
  SceneDocument,
  SceneKind,
  WorldSettingsDoc,
} from '../../../engine/scene/SceneTypes';
import { scriptRegistry } from '../../../engine/scripting/ScriptRegistry';
import type { GizmoMode, GizmoSpace } from '../../../engine/world/ViewportTools';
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
  ObjectPicker,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SchemaPropertyRenderer,
  SegmentedControl,
  SelectField,
  SpinBox,
  TelemetryValue,
  TextField,
  Vec3Input,
} from '../../inspector';
import { ConsolePanel, ConsoleTabIcon } from '../../panels/ConsolePanel';
import { useContextMenu } from '../../primitives/ContextMenu';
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

const PIE_TIME_SCALES = [0.1, 0.25, 0.5, 1.0, 1.5];

export interface WorldEditorCoreProps extends AssetEditorProps {
  kind: SceneKind;
}

interface OutlinerRow {
  entity: EntityDoc;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

const MAX_VIEWPORT_PICK_ITEMS = 20;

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
  const [outlinerQuery, setOutlinerQuery] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>(() => engine.getGizmoMode());
  const [gizmoSpace, setGizmoSpace] = useState<GizmoSpace>(() => engine.getGizmoSpace());
  const [gizmoSnap, setGizmoSnap] = useState<boolean>(() => engine.isGizmoSnapEnabled());
  const [historyVersion, setHistoryVersion] = useState(0);
  const [scriptRev, setScriptRev] = useState(() => scriptRegistry.getRevision());

  const historyRef = useRef<SceneCommandHistory>(new SceneCommandHistory());
  const docRef = useRef<SceneDocument | null>(null);
  docRef.current = doc;
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedEntityId;
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const { openContextMenu } = useContextMenu();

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

  // Honor external entity selection navigation (e.g. from ScriptEditorView Used By)
  useEffect(() => {
    if (navRequest?.entityId) {
      setSelectedEntityId(navRequest.entityId);
      engine.setSelectedSceneEntity(asset.path, navRequest.entityId);
      engine.focusSceneEntity(asset.path, navRequest.entityId);
    }
  }, [navRequest, asset.path, engine]);

  const selectEntity = useCallback(
    (entityId: string | null) => {
      setSelectedEntityId(entityId);
      engine.setSelectedSceneEntity(asset.path, entityId);
    },
    [asset.path, engine],
  );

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
      );
      if (!res.ok) {
        if (res.error) onToast(res.error, 'error');
        return res;
      }

      const txId =
        'transactionId' in cmd ? cmd.transactionId : undefined;
      historyRef.current.record(current, res.doc, cmd.type, txId);
      setHistoryVersion((v) => v + 1);
      docRef.current = res.doc;
      setDoc(res.doc);

      if (res.selectedEntityId !== undefined) {
        selectEntity(res.selectedEntityId);
      }

      const session = engine.getSceneSession(asset.path);
      if (session) {
        if (res.transformOnly) {
          session.editWorld.applyEntityTransform(
            res.transformOnly.entityId,
            res.transformOnly.transform,
          );
        } else if (res.worldSettingsOnly) {
          session.editWorld.setWorldSettings(res.worldSettingsOnly);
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
          engine
            .getSceneSession(asset.path)
            ?.editWorld.applyEntityTransform(entityId, after);
        },
      });
      if (signal.cancelled) return;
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

  // Reload script metadata & prefab edits from external FS/AI changes automatically
  useEffect(() => {
    return dojoAssetManager.subscribeAssetChanges((ev) => {
      void scriptRegistry.reloadChanged(ev.paths);
      const changedSelf = ev.paths.some((p) => p === asset.path);
      const changedPrefab = ev.paths.some((p) => p.endsWith('.dprefab.json'));
      if (changedPrefab) {
        void dojoAssetManager.preloadAllPrefabs().then(() => {
          if (docRef.current) {
            void engine.reloadSceneSession(asset.path, docRef.current);
          }
        });
      }
      if (changedSelf && !dirty) {
        void dojoAssetManager.loadSceneDoc(asset.path).then((fresh) => {
          docRef.current = fresh;
          setDoc(fresh);
          setSavedJson(JSON.stringify(fresh));
          void engine.reloadSceneSession(asset.path, fresh);
        });
      }
    });
  }, [asset.path, dirty, engine]);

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

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') {
        if (selectedIdRef.current) {
          e.preventDefault();
          executeCommand({
            type: 'scene.duplicateEntity',
            entityId: selectedIdRef.current,
          });
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const session = engine.getSceneSession(asset.path);
      if (session?.editWorld.editorCamera.isInteracting) return;

      if (e.code === 'KeyQ') changeGizmoMode('select');
      else if (e.code === 'KeyW') changeGizmoMode('translate');
      else if (e.code === 'KeyE') changeGizmoMode('rotate');
      else if (e.code === 'KeyR') changeGizmoMode('scale');
      else if (
        (e.code === 'Delete' || e.code === 'Backspace') &&
        selectedIdRef.current
      ) {
        e.preventDefault();
        executeCommand({
          type: 'scene.deleteEntity',
          entityId: selectedIdRef.current,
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

  const entityById = useMemo(() => {
    const map = new Map<string, EntityDoc>();
    for (const e of doc?.entities ?? []) {
      map.set(e.id, e);
    }
    return map;
  }, [doc]);

  const entityPickerItems = useMemo<EntityPickerItem[]>(
    () => (doc?.entities ?? []).map((e) => ({ id: e.id, name: e.name })),
    [doc],
  );

  const selectedEntity = useMemo(
    () => (selectedEntityId ? entityById.get(selectedEntityId) ?? null : null),
    [selectedEntityId, entityById],
  );

  // Build virtualized flattened hierarchy rows for Outliner
  const outlinerRows = useMemo<OutlinerRow[]>(() => {
    const entities = doc?.entities ?? [];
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

    const childrenByParent = new Map<string | null, EntityDoc[]>();
    for (const e of entities) {
      const parentKey =
        e.parentId && entityById.has(e.parentId) ? e.parentId : null;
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
  }, [doc, entityById, outlinerQuery, collapsedIds]);

  // Reveal the selected entity (viewport pick, nav request, ...) in the Outliner:
  // expand collapsed ancestors here; scrolling is delegated to VirtualList via
  // `revealKey` so it runs once the row list has actually been updated.
  useEffect(() => {
    if (!selectedEntityId) return;
    const collapsedAncestors: string[] = [];
    let cursor = entityById.get(selectedEntityId);
    while (cursor?.parentId) {
      const parentId = cursor.parentId;
      if (collapsedIds.has(parentId)) collapsedAncestors.push(parentId);
      cursor = entityById.get(parentId);
    }
    if (collapsedAncestors.length === 0) return;
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      for (const id of collapsedAncestors) next.delete(id);
      return next;
    });
  }, [selectedEntityId, entityById, collapsedIds]);

  const handleSaveAsPrefab = useCallback(
    async (entityId: string) => {
      const current = docRef.current;
      if (!current) return;
      const root = current.entities.find((e) => e.id === entityId);
      if (!root) return;
      const name = window.prompt('Save Entity as Prefab Name:', root.name);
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
    [executeCommand, onCatalogRefresh, onToast],
  );

  const handleCreateAndAttachScript = useCallback(
    async (entityId: string) => {
      const entity = entityById.get(entityId);
      const suggested = entity
        ? entity.name.replace(/[^a-zA-Z0-9]+/g, '') + 'Behavior'
        : 'NewBehavior';
      const raw = window.prompt('New Script Name (.ts):', suggested);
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
    [entityById, executeCommand, onCatalogRefresh, onOpenAsset, onToast],
  );

  // Prefab children are editable at the scene-level instance root, not individually.
  const getViewportSelectionId = useCallback(
    (hit: { id: string; prefabInstanceRootId?: string }) =>
      hit.prefabInstanceRootId && entityById.has(hit.prefabInstanceRootId)
        ? hit.prefabInstanceRootId
        : hit.id,
    [entityById],
  );

  // Viewport Picking & Drag-and-Drop Asset Placement
  const handleViewportPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (isPlaying || e.button !== 0 || e.altKey) return;
      pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    },
    [isPlaying],
  );

  const handleViewportPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, hostEl: HTMLDivElement) => {
      if (isPlaying || e.button !== 0 || e.altKey) return;
      const start = pointerDownPosRef.current;
      pointerDownPosRef.current = null;
      if (!start) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;

      const session = engine.getSceneSession(asset.path);
      if (!session || session.viewportTools.isDragging()) return;

      const ndc = getViewportNdc(e, hostEl);
      if (!ndc) return;
      const hit = session.editWorld.pickEntityAtNdc(ndc.x, ndc.y);
      selectEntity(hit ? getViewportSelectionId(hit) : null);
    },
    [isPlaying, asset.path, engine, getViewportSelectionId, selectEntity],
  );

  const getViewportSelectionMenu = useCallback(
    (e: PointerEvent, hostEl: HTMLDivElement): PopoverMenuSection | null => {
      if (isPlaying) return null;
      const session = engine.getSceneSession(asset.path);
      if (!session || session.viewportTools.isDragging()) return null;
      const ndc = getViewportNdc(e, hostEl);
      if (!ndc) return null;

      const seen = new Set<string>();
      const items: PopoverMenuSection['items'] = [];
      for (const hit of session.editWorld.pickEntitiesAtNdc(ndc.x, ndc.y)) {
        const id = getViewportSelectionId(hit);
        if (seen.has(id)) continue;
        seen.add(id);
        if (items.length >= MAX_VIEWPORT_PICK_ITEMS) continue;
        items.push({
          id,
          label: entityById.get(id)?.name ?? hit.name,
          checked: id === selectedIdRef.current,
          onSelect: () => selectEntity(id),
        });
      }
      const remaining = seen.size - items.length;
      if (remaining > 0) {
        items.push({
          id: 'more-results', label: `${remaining} more · use Outliner`, disabled: true,
          onSelect: () => {},
        });
      }
      return items.length ? { title: 'Select at Cursor', items } : null;
    },
    [isPlaying, engine, asset.path, entityById, getViewportSelectionId, selectEntity],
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

      if (payload.kind === 'model') {
        const pt = session.editWorld.raycastWorldDropPoint(ndc.x, ndc.y);
        executeCommand({
          type: 'scene.createEntity',
          name: payload.name,
          modelAsset: payload.path,
          position: [
            Number(pt.x.toFixed(2)),
            Number(pt.y.toFixed(2)),
            Number(pt.z.toFixed(2)),
          ],
        });
        onToast(`Placed model ${payload.name}`, 'success');
      } else if (payload.kind === 'prefab') {
        if (kind === 'prefab' && payload.path === asset.path) {
          onToast('Cannot drop a prefab inside itself', 'error');
          return;
        }
        const pt = session.editWorld.raycastWorldDropPoint(ndc.x, ndc.y);
        executeCommand({
          type: 'scene.createEntity',
          name: payload.name,
          prefab: payload.path,
          position: [
            Number(pt.x.toFixed(2)),
            Number(pt.y.toFixed(2)),
            Number(pt.z.toFixed(2)),
          ],
        });
        onToast(`Instantiated prefab ${payload.name}`, 'success');
      } else if (payload.kind === 'vfx') {
        const pt = session.editWorld.raycastWorldDropPoint(ndc.x, ndc.y);
        executeCommand({
          type: 'scene.createEntity',
          name: payload.name,
          vfxAsset: payload.path,
          position: [
            Number(pt.x.toFixed(2)),
            Number(pt.y.toFixed(2)),
            Number(pt.z.toFixed(2)),
          ],
        });
        onToast(`Placed VFX ${payload.name}`, 'success');
      } else if (payload.kind === 'script') {
        const hit = session.editWorld.pickEntityAtNdc(ndc.x, ndc.y);
        const targetId = hit ? getViewportSelectionId(hit) : selectedIdRef.current;
        if (!targetId) {
          onToast('Drop a script onto an entity in the viewport or select an entity first', 'info');
          return;
        }
        void scriptRegistry.load(payload.path, false).then(() => {
          executeCommand({
            type: 'entity.attachScript',
            entityId: targetId,
            scriptPath: payload.path!,
          });
          onToast(`Attached ${payload.name} to #${targetId}`, 'success');
        });
      }
    },
    [isPlaying, asset.path, kind, engine, getViewportSelectionId, executeCommand, onToast],
  );

  // Add Component menu sections
  const addComponentSections = useMemo<PopoverMenuSection[]>(() => {
    if (!selectedEntity) return [];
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
  }, [selectedEntity, scriptEntries, executeCommand, handleCreateAndAttachScript]);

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
                      parentId: selectedIdRef.current,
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
              const prefabPath = entity.prefab;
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
                  draggable={!isPlaying}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(
                      DOJO_ENTITY_DRAG_MIME,
                      JSON.stringify({ id: entity.id, name: entity.name }),
                    );
                    e.dataTransfer.effectAllowed = 'copyMove';
                  }}
                  onDragOver={(e) => {
                    if (
                      !isPlaying &&
                      (e.dataTransfer.types.includes(DOJO_ENTITY_DRAG_MIME) ||
                        e.dataTransfer.types.includes(DOJO_ASSET_DRAG_MIME))
                    ) {
                      e.preventDefault();
                      e.stopPropagation();
                    }
                  }}
                  onDrop={(e) => {
                    if (isPlaying) return;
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
                                const next = window.prompt('Rename Entity:', entity.name);
                                if (next && next.trim()) {
                                  executeCommand({
                                    type: 'scene.renameEntity',
                                    entityId: entity.id,
                                    name: next.trim(),
                                  });
                                }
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
                        onOpenAsset(sourceAsset, isPrefabInst ? undefined : { entityId: entity.id });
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
                    disabled={isPlaying}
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
      </div>
    );
  }, [
    outlinerQuery,
    outlinerRows,
    loading,
    selectedEntityId,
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
    void scriptRev;
    if (!selectedEntity) {
      return (
        <PropertyInspector emptyText="Select an entity in Outliner or Viewport to inspect its components and scripts." />
      );
    }

    const prefabEntry = selectedEntity.prefab
      ? catalogByPath.get(selectedEntity.prefab)
      : undefined;

    return (
      <PropertyInspector
        header={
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

            {selectedEntity.prefab && (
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
                  Prefab: {selectedEntity.prefab}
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
        }
      >
        <PropertyCategory title="Transform" defaultOpen>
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
        </PropertyCategory>

        {selectedEntity.components.map((comp, compIdx) => {
          if (comp.type === 'script') {
            const scriptPath = comp.script ?? '';
            const rec = scriptPath ? scriptRegistry.getRecord(scriptPath) : undefined;
            const def = rec?.definition ?? null;
            const scriptEntry = scriptPath
              ? catalogByPath.get(scriptPath)
              : undefined;
            const title =
              def?.displayName ||
              scriptPath.split('/').pop()?.replace(/\.ts$/i, '') ||
              'Script';

            return (
              <PropertyCategory
                key={comp.id ?? `script_${compIdx}`}
                title={`Script · ${title}`}
                defaultOpen
                actions={
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <BoolToggle
                      checked={comp.enabled !== false}
                      disabled={isPlaying}
                      onChange={(enabled) =>
                        executeCommand({
                          type: 'entity.setComponentEnabled',
                          entityId: selectedEntity.id,
                          componentIndex: compIdx,
                          enabled,
                        })
                      }
                    />
                    {scriptEntry && (
                      <RichTooltip simpleText="View / Edit Script Source in Dojo">
                        <button
                          type="button"
                          className="dojo-icon-btn sm"
                          onClick={() => onOpenAsset(scriptEntry)}
                        >
                          <IconCode size={11} />
                        </button>
                      </RichTooltip>
                    )}
                    <RichTooltip simpleText="Remove Script">
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        disabled={isPlaying}
                        onClick={() =>
                          executeCommand({
                            type: 'entity.removeComponent',
                            entityId: selectedEntity.id,
                            componentIndex: compIdx,
                          })
                        }
                      >
                        <IconTrash size={10} />
                      </button>
                    </RichTooltip>
                  </div>
                }
              >
                <PropertyRow label="Script File">
                  <ObjectPicker
                    value={scriptPath}
                    options={scriptEntries.map((s) => ({
                      value: s.path,
                      label: s.name,
                      sublabel: s.dir || 'scripts',
                    }))}
                    kind="script"
                    placeholder="Select .ts Script"
                    onChange={(nextPath) => {
                      void scriptRegistry.load(nextPath, false);
                      executeCommand({
                        type: 'entity.setComponentProp',
                        entityId: selectedEntity.id,
                        componentIndex: compIdx,
                        propKey: 'script',
                        value: nextPath,
                      });
                    }}
                    onLocate={
                      scriptEntry ? () => onOpenAsset(scriptEntry) : undefined
                    }
                  />
                </PropertyRow>

                {rec?.error && (
                  <div
                    style={{
                      padding: '6px 10px',
                      fontSize: 11,
                      color: '#f87171',
                      background: 'rgba(239, 68, 68, 0.1)',
                    }}
                  >
                    Load error: {rec.error}
                  </div>
                )}

                {def && Object.keys(def.props).length > 0 && (
                  <SchemaPropertyRenderer
                    schema={def.props}
                    values={comp.props ?? {}}
                    catalog={catalog}
                    entities={entityPickerItems}
                    fieldPrefix={`${selectedEntity.id}.${scriptPath}`}
                    onChange={(propKey, value, txId) =>
                      executeCommand({
                        type: 'entity.setComponentProp',
                        entityId: selectedEntity.id,
                        componentIndex: compIdx,
                        propKey,
                        value,
                        transactionId: txId,
                      })
                    }
                    onOpenAsset={onOpenAsset}
                    onSelectEntity={selectEntity}
                  />
                )}
              </PropertyCategory>
            );
          }

          const compDef = getComponentDef(comp.type);
          if (!compDef) return null;

          return (
            <PropertyCategory
              key={comp.id ?? `${comp.type}_${compIdx}`}
              title={compDef.label}
              defaultOpen
              actions={
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <BoolToggle
                    checked={comp.enabled !== false}
                    disabled={isPlaying}
                    onChange={(enabled) =>
                      executeCommand({
                        type: 'entity.setComponentEnabled',
                        entityId: selectedEntity.id,
                        componentIndex: compIdx,
                        enabled,
                      })
                    }
                  />
                  <RichTooltip simpleText={`Remove ${compDef.label}`}>
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      disabled={isPlaying}
                      onClick={() =>
                        executeCommand({
                          type: 'entity.removeComponent',
                          entityId: selectedEntity.id,
                          componentIndex: compIdx,
                        })
                      }
                    >
                      <IconTrash size={10} />
                    </button>
                  </RichTooltip>
                </div>
              }
            >
              <SchemaPropertyRenderer
                schema={compDef.props}
                values={comp.props ?? {}}
                catalog={catalog}
                entities={entityPickerItems}
                fieldPrefix={`${selectedEntity.id}.${comp.type}`}
                onChange={(propKey, value, txId) =>
                  executeCommand({
                    type: 'entity.setComponentProp',
                    entityId: selectedEntity.id,
                    componentIndex: compIdx,
                    propKey,
                    value,
                    transactionId: txId,
                  })
                }
                onOpenAsset={onOpenAsset}
                onSelectEntity={selectEntity}
              />
            </PropertyCategory>
          );
        })}
      </PropertyInspector>
    );
  }, [
    selectedEntity,
    scriptRev,
    catalogByPath,
    isPlaying,
    addComponentSections,
    scriptEntries,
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
