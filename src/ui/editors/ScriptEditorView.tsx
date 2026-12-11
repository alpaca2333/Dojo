import {
  Suspense,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DockviewApi } from 'dockview-react';
import {
  AssetEntry,
  dojoAssetManager,
  ScriptDiagnostic,
  ScriptUsageRef,
} from '../../engine/assets/DojoAssetManager';
import { scriptRegistry } from '../../engine/scripting/ScriptRegistry';
import {
  dataSchemaRegistry,
  isDataSchemaPath,
} from '../../engine/data/DataSchemaRegistry';
import { serializeScriptDefinition } from '../../engine/scripting/sdk';
import {
  DockPanelDef,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import {
  IconChevronDown,
  IconClose,
  IconCode,
  IconExternal,
  IconFolder,
  IconLock,
  IconPlus,
  IconPrefab,
  IconRefresh,
  IconSave,
  IconScene,
  IconSearch,
  IconSliders,
  IconTerminal,
  IconUnlock,
} from '../icons/DojoIcons';
import { useContextMenu } from '../primitives/ContextMenu';
import { useDialog } from '../primitives/Dialog';
import { PopoverMenu, PopoverMenuSection } from '../primitives/PopoverMenu';
import { RichTooltip } from '../primitives/RichTooltip';
import { VirtualList } from '../primitives/VirtualList';
import {
  EditorToolbar,
  EditorToolbarGroup,
  EditorToolbarSeparator,
  EditorWorkspaceLayout,
} from './EditorToolbar';
import type { AssetEditorProps } from './types';
import { AssetEditorDraftContext, useAssetEditorLifecycle } from './useAssetEditorLifecycle';

const LazyCodeMirrorCanvas = lazy(() => import('./script/CodeMirrorCanvas'));

interface ScriptBuffer {
  source: string;
  savedSource: string;
  loading: boolean;
  saving: boolean;
  diagnostics: ScriptDiagnostic[];
  checkingDiags: boolean;
  usages: ScriptUsageRef[];
  usageStatus?: string;
  externalChangedBanner: boolean;
}

const EMPTY_BUFFER: ScriptBuffer = {
  source: '',
  savedSource: '',
  loading: true,
  saving: false,
  diagnostics: [],
  checkingDiags: false,
  usages: [],
  externalChangedBanner: false,
};

function getFileNameFromPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export function ScriptEditorView({
  asset,
  catalog,
  engine,
  isActive,
  dockRef,
  onDockStateChange,
  renderContentBrowser,
  onDirtyChange,
  onCatalogRefresh,
  onToast,
  onOpenAsset,
  navRequest,
}: AssetEditorProps) {
  const draftStore = useContext(AssetEditorDraftContext);
  const restoringRename = useRef(Boolean(draftStore?.has(asset.path)));
  const [openPaths, setOpenPaths] = useState<string[]>([]);
  const [activePath, setActivePath] = useState<string>('');
  const [buffers, setBuffers] = useState<Record<string, ScriptBuffer>>({});
  const [readOnly, setReadOnly] = useState(false);
  const [scriptFilter, setScriptFilter] = useState('');
  const [scriptRev, setScriptRev] = useState(() => scriptRegistry.getRevision());
  const [dataSchemaRev, setDataSchemaRev] = useState(() => dataSchemaRegistry.getRevision());
  const [jumpRequest, setJumpRequest] = useState<{
    path: string;
    line: number;
    seq: number;
  } | null>(null);

  const buffersRef = useRef(buffers);
  buffersRef.current = buffers;
  const openPathsRef = useRef(openPaths);
  openPathsRef.current = openPaths;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const diagTimersRef = useRef<Map<string, number>>(new Map());
  const inFlightLoadsRef = useRef<Set<string>>(new Set());
  const lastHandledNavSeqRef = useRef<number>(0);

  const { openContextMenu } = useContextMenu();
  const dialog = useDialog();

  const catalogByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const entry of catalog.entries) {
      map.set(entry.path, entry);
    }
    return map;
  }, [catalog.entries]);

  const allScripts = useMemo(
    () =>
      catalog.entries
        .filter((e) => e.kind === 'script' || e.kind === 'data_schema')
        .sort((a, b) => a.path.localeCompare(b.path)),
    [catalog.entries],
  );

  const filteredScripts = useMemo(() => {
    const q = scriptFilter.trim().toLowerCase();
    if (!q) return allScripts;
    return allScripts.filter(
      (s) =>
        s.name.toLowerCase().includes(q) || s.path.toLowerCase().includes(q),
    );
  }, [allScripts, scriptFilter]);

  const openPathSet = useMemo(() => new Set(openPaths), [openPaths]);

  const patchBuffer = useCallback(
    (path: string, patch: Partial<ScriptBuffer>) => {
      setBuffers((prev) => ({
        ...prev,
        [path]: { ...(prev[path] ?? EMPTY_BUFFER), ...patch },
      }));
    },
    [],
  );

  const runDiagnostics = useCallback(
    async (path: string, text: string) => {
      patchBuffer(path, { checkingDiags: true });
      try {
        const res = await dojoAssetManager.getScriptDiagnostics(path, text);
        patchBuffer(path, { diagnostics: res, checkingDiags: false });
      } catch {
        patchBuffer(path, { checkingDiags: false });
      }
    },
    [patchBuffer],
  );

  const usageRequests = useRef(new Map<string, AbortController>());
  useEffect(() => () => {
    for (const request of usageRequests.current.values()) request.abort();
    usageRequests.current.clear();
  }, []);
  const refreshUsages = useCallback(
    async (path: string) => {
      if (!path || !import.meta.env.DEV) return;
      usageRequests.current.get(path)?.abort();
      const request = new AbortController();
      usageRequests.current.set(path, request);
      try {
        let usageStatus = '';
        const found = await dojoAssetManager.findScriptUsages(path, request.signal, state => {
          usageStatus = state === 'ready' ? '' : `Reference index: ${state}`;
        });
        if (!request.signal.aborted) patchBuffer(path, { usages: found, usageStatus });
      } catch {
        if (!request.signal.aborted) patchBuffer(path, { usageStatus: 'Reference index unavailable' });
      } finally {
        if (usageRequests.current.get(path) === request) usageRequests.current.delete(path);
      }
    },
    [patchBuffer],
  );

  const loadScriptBuffer = useCallback(
    async (path: string, force = false) => {
      if (!path) return;
      const existing = buffersRef.current[path];
      if (!force && existing && !existing.loading) {
        void refreshUsages(path);
        return;
      }
      if (inFlightLoadsRef.current.has(path)) return;
      inFlightLoadsRef.current.add(path);
      patchBuffer(path, { loading: true });
      try {
        const text = await dojoAssetManager.loadScriptSource(path);
        patchBuffer(path, {
          source: text,
          savedSource: text,
          loading: false,
          externalChangedBanner: false,
        });
        if (isDataSchemaPath(path)) {
          void dataSchemaRegistry.loadModule(path, false);
        } else {
          void scriptRegistry.load(path, false);
        }
        void runDiagnostics(path, text);
        void refreshUsages(path);
      } catch (err) {
        patchBuffer(path, { loading: false });
        onToast(
          `Load script failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      } finally {
        inFlightLoadsRef.current.delete(path);
      }
    },
    [patchBuffer, runDiagnostics, refreshUsages, onToast],
  );

  const openScriptFile = useCallback(
    (path: string, line?: number, navSeq?: number) => {
      if (!path) return;
      setOpenPaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
      setActivePath(path);
      void loadScriptBuffer(path, false);
      if (line && line > 0) {
        setJumpRequest({ path, line, seq: navSeq ?? Date.now() });
      }
    },
    [loadScriptBuffer],
  );

  // Route incoming script open / line-jump requests from App.tsx
  useEffect(() => {
    if (!navRequest || restoringRename.current) return;
    if (navRequest.seq === lastHandledNavSeqRef.current) return;
    lastHandledNavSeqRef.current = navRequest.seq;

    const targetPath =
      navRequest.scriptPath ||
      activePathRef.current ||
      (asset.path !== '__dojo_code_workspace__' ? asset.path : '');
    if (targetPath) {
      openScriptFile(targetPath, navRequest.line, navRequest.seq);
    }
  }, [navRequest, asset.path, openScriptFile]);

  // Fallback: if mounted directly with a concrete script path (non-workspace) or empty workspace
  useEffect(() => {
    if (restoringRename.current || openPathsRef.current.length > 0) return;
    if (asset.path && asset.path !== '__dojo_code_workspace__') {
      openScriptFile(asset.path);
    }
  }, [asset.path, openScriptFile]);

  // Remove tabs for scripts deleted on disk
  useEffect(() => {
    if (catalog.entries.length === 0) return;
    const validScriptPaths = new Set(
      catalog.entries
        .filter((e) => e.kind === 'script' || e.kind === 'data_schema')
        .map((e) => e.path),
    );
    setOpenPaths((prev) => {
      const next = prev.filter((p) => {
        const buffer = buffersRef.current[p];
        return validScriptPaths.has(p) || Boolean(buffer && buffer.source !== buffer.savedSource);
      });
      if (next.length === prev.length) return prev;
      if (!next.includes(activePathRef.current)) {
        setActivePath(next[next.length - 1] ?? '');
      }
      return next;
    });
  }, [catalog.entries]);

  // Subscribe to ScriptRegistry & DataSchemaRegistry hot-reload updates so Inspector schema stays fresh
  useEffect(() => {
    const unsubScript = scriptRegistry.subscribe(() => {
      setScriptRev(scriptRegistry.getRevision());
    });
    const unsubSchema = dataSchemaRegistry.subscribe(() => {
      setDataSchemaRev(dataSchemaRegistry.getRevision());
    });
    return () => {
      unsubScript();
      unsubSchema();
    };
  }, []);

  // Aggregate dirty state across all open scripts for top-level "Code" tab indicator
  const dirtyPaths = useMemo(
    () =>
      openPaths.filter((p) => {
        const b = buffers[p];
        return Boolean(b && !b.loading && b.source !== b.savedSource);
      }),
    [openPaths, buffers],
  );

  const anyDirty = dirtyPaths.length > 0;

  const reportedDirtyPaths = useRef(new Set<string>());
  useEffect(() => {
    onDirtyChange(asset.path, anyDirty);
    const next = new Set(dirtyPaths);
    for (const path of reportedDirtyPaths.current) if (!next.has(path)) onDirtyChange(path, false);
    for (const path of next) if (!reportedDirtyPaths.current.has(path)) onDirtyChange(path, true);
    reportedDirtyPaths.current = next;
  }, [asset.path, anyDirty, dirtyPaths, onDirtyChange]);
  useEffect(() => () => {
    for (const path of reportedDirtyPaths.current) onDirtyChange(path, false);
    reportedDirtyPaths.current.clear();
  }, [onDirtyChange]);

  const saveScriptByPath = useCallback(
    async (path: string, silentToast = false) => {
      const buf = buffersRef.current[path];
      if (!buf || buf.saving || buf.loading) return;
      patchBuffer(path, { saving: true });
      try {
        const current = buf.source;
        await dojoAssetManager.saveScriptSource(path, current);
        patchBuffer(path, {
          savedSource: current,
          externalChangedBanner: false,
          saving: false,
        });
        if (isDataSchemaPath(path)) {
          await dataSchemaRegistry.loadModule(path, true);
        } else {
          await scriptRegistry.load(path, true);
        }
        void runDiagnostics(path, current);
        void refreshUsages(path);
        if (!silentToast) {
          onToast(`Saved ${path}`, 'success');
        }
      } catch (err) {
        patchBuffer(path, { saving: false });
        onToast(
          `Save failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [patchBuffer, runDiagnostics, refreshUsages, onToast],
  );

  const handleSaveActive = useCallback(async () => {
    const path = activePathRef.current;
    if (!path) return;
    await saveScriptByPath(path);
  }, [saveScriptByPath]);

  const handleSaveAll = useCallback(async () => {
    const targets = openPathsRef.current.filter((p) => {
      const b = buffersRef.current[p];
      return Boolean(b && !b.loading && b.source !== b.savedSource);
    });
    if (targets.length === 0) return;
    for (const p of targets) {
      await saveScriptByPath(p, true);
    }
    onToast(`Saved ${targets.length} script(s)`, 'success');
  }, [saveScriptByPath, onToast]);

  useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'script_editor',
    engine,
    isActive,
    loadAsset: async () => {
      // Buffers are loaded lazily per opened script file.
    },
    onActivate: () => {
      engine.setWorkspaceMode('script_editor');
      if (activePathRef.current) {
        void refreshUsages(activePathRef.current);
      }
    },
    onSave: handleSaveActive,
    renameDraft: {
      capture: () => {
        const paths = openPathsRef.current;
        if (paths.some(path => buffersRef.current[path]?.loading || buffersRef.current[path]?.saving)) {
          throw Error('Wait for script loading/saving to finish before renaming.');
        }
        return {
          documents: paths.flatMap((path, i) => {
            const buffer = buffersRef.current[path];
            return buffer ? [
              { id: `source:${i}`, path, text: buffer.source, role: 'current' as const },
              { id: `saved:${i}`, path, text: buffer.savedSource, role: 'baseline' as const },
            ] : [];
          }),
          state: { paths, activePath: activePathRef.current, buffers: buffersRef.current, readOnly, scriptFilter },
        };
      },
      restore: draft => {
        const restored: Record<string, ScriptBuffer> = {};
        const paths: string[] = [];
        let active = '';
        draft.state.paths.forEach((oldPath: string, i: number) => {
          const source = draft.documents.find(document => document.id === `source:${i}`);
          const baseline = draft.documents.find(document => document.id === `saved:${i}`);
          if (!source || !baseline) return;
          paths.push(source.path);
          restored[source.path] = { ...draft.state.buffers[oldPath], source: source.text, savedSource: baseline.text, saving: false, loading: false };
          if (oldPath === draft.state.activePath) active = source.path;
        });
        buffersRef.current = restored;
        openPathsRef.current = paths;
        activePathRef.current = active;
        setBuffers(restored);
        setOpenPaths(paths);
        setActivePath(active);
        setReadOnly(draft.state.readOnly);
        setScriptFilter(draft.state.scriptFilter);
        lastHandledNavSeqRef.current = navRequest?.seq ?? 0;
        restoringRename.current = false;
        onDirtyChange(asset.path, paths.some(path => restored[path].source !== restored[path].savedSource));
      },
    },
  });

  useEffect(() => {
    if (!isActive || !import.meta.env.DEV) return;
    return dojoAssetManager.subscribeReferences(() => { if (activePathRef.current) void refreshUsages(activePathRef.current); });
  }, [isActive, refreshUsages]);

  // Live filesystem sync for all opened scripts when AI or external IDE modifies them on disk
  useEffect(() => {
    const pending = new Map<string, AbortController>();
    const unsubscribe = dojoAssetManager.subscribeAssetChanges((ev) => {
      const paths = new Set(ev.editorPaths ?? ev.paths);
      for (const path of openPathsRef.current) {
        if (!paths.has(path)) continue;
        pending.get(path)?.abort();
        const request = new AbortController();
        pending.set(path, request);
        void (async () => {
          try {
            const diskText = ev.scriptSource ?? await dojoAssetManager.loadScriptSource(path, request.signal);
            const cur = buffersRef.current[path];
            if (request.signal.aborted || !cur || cur.loading || cur.saving || !openPathsRef.current.includes(path)) return;
            if (ev.reason !== 'manual' && cur.source !== cur.savedSource && diskText !== cur.source) {
              if (diskText !== cur.savedSource) patchBuffer(path, { externalChangedBanner: true });
              return;
            }
            patchBuffer(path, { source: diskText, savedSource: diskText, externalChangedBanner: false });
            if (diskText !== cur.source) void runDiagnostics(path, diskText);
          } catch {
            // A transient read failure or deletion must not replace a local buffer.
          } finally {
            if (pending.get(path) === request) pending.delete(path);
          }
        })();
      }
    });
    return () => {
      unsubscribe();
      for (const request of pending.values()) request.abort();
    };
  }, [patchBuffer, runDiagnostics]);

  useEffect(() => {
    const timers = diagTimersRef.current;
    return () => {
      for (const id of timers.values()) {
        window.clearTimeout(id);
      }
      timers.clear();
    };
  }, []);

  const handleSourceChange = useCallback(
    (next: string) => {
      const path = activePathRef.current;
      if (!path) return;
      patchBuffer(path, { source: next });
      const prevTimer = diagTimersRef.current.get(path);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      const nextTimer = window.setTimeout(() => {
        diagTimersRef.current.delete(path);
        void runDiagnostics(path, next);
      }, 600);
      diagTimersRef.current.set(path, nextTimer);
    },
    [patchBuffer, runDiagnostics],
  );

  const handleReloadFromDisk = useCallback(async () => {
    const path = activePathRef.current;
    if (!path) return;
    try {
      const text = await dojoAssetManager.loadScriptSource(path);
      patchBuffer(path, {
        source: text,
        savedSource: text,
        externalChangedBanner: false,
      });
      if (isDataSchemaPath(path)) {
        await dataSchemaRegistry.loadModule(path, true);
      } else {
        await scriptRegistry.load(path, true);
      }
      void runDiagnostics(path, text);
      onToast(`Reloaded ${path} from disk`, 'info');
    } catch (err) {
      onToast(
        `Reload failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  }, [patchBuffer, runDiagnostics, onToast]);

  const handleOpenExternal = useCallback(async () => {
    const path = activePathRef.current;
    if (!path) return;
    const line = jumpRequest?.path === path ? jumpRequest.line : undefined;
    const ok = await dojoAssetManager.openInExternalIde(path, line);
    if (!ok) {
      onToast(
        'Could not launch Cursor/VSCode CLI. File is at assets/' + path,
        'info',
      );
    }
  }, [jumpRequest, onToast]);

  const handleCreateNewScript = useCallback(async () => {
    const raw = await dialog.prompt({
      title: 'New Script',
      label: 'Script Name (e.g. DoorController)',
      defaultValue: 'NewScript',
      suffix: '.ts',
      confirmLabel: 'Create',
      validate: (value) => (value.trim() ? null : 'Script name cannot be empty.'),
    });
    if (!raw || !raw.trim()) return;
    try {
      const relPath = await dojoAssetManager.createScriptAsset('scripts', raw.trim());
      await onCatalogRefresh();
      openScriptFile(relPath);
      onToast(`Created assets/${relPath}`, 'success');
    } catch (err) {
      onToast(
        `Create script failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  }, [dialog, onCatalogRefresh, openScriptFile, onToast]);

  const handleCloseScriptFile = useCallback(async (path: string) => {
    const buf = buffersRef.current[path];
    const isBufDirty = Boolean(buf && !buf.loading && buf.source !== buf.savedSource);
    if (isBufDirty) {
      const confirmed = await dialog.confirm({
        title: 'Unsaved Changes',
        message: `"${getFileNameFromPath(path)}" has unsaved changes. Close anyway?`,
        confirmLabel: 'Close Anyway',
        danger: true,
      });
      if (!confirmed) return;
    }
    setOpenPaths((prev) => {
      const idx = prev.indexOf(path);
      const next = prev.filter((p) => p !== path);
      if (activePathRef.current === path) {
        const fallback = next[Math.min(idx, next.length - 1)] ?? '';
        setActivePath(fallback);
      }
      return next;
    });
    setBuffers((prev) => {
      const copy = { ...prev };
      delete copy[path];
      return copy;
    });
  }, [dialog]);

  const handleCloseOtherScriptFiles = useCallback(async (keepPath: string) => {
    const others = openPathsRef.current.filter((p) => p !== keepPath);
    if (others.length === 0) return;
    const dirtyOthers = others.filter((p) => {
      const b = buffersRef.current[p];
      return Boolean(b && !b.loading && b.source !== b.savedSource);
    });
    if (dirtyOthers.length > 0) {
      const confirmed = await dialog.confirm({
        title: 'Unsaved Changes',
        message: `${dirtyOthers.length} script(s) have unsaved changes. Close them anyway?`,
        confirmLabel: 'Close Anyway',
        danger: true,
      });
      if (!confirmed) return;
    }
    setOpenPaths([keepPath]);
    setActivePath(keepPath);
    setBuffers((prev) => {
      const kept = prev[keepPath];
      return kept ? { [keepPath]: kept } : {};
    });
  }, [dialog]);

  const handleCloseAllScriptFiles = useCallback(async () => {
    const opened = openPathsRef.current;
    if (opened.length === 0) return;
    const dirtyCount = opened.filter((p) => {
      const b = buffersRef.current[p];
      return Boolean(b && !b.loading && b.source !== b.savedSource);
    }).length;
    if (dirtyCount > 0) {
      const confirmed = await dialog.confirm({
        title: 'Unsaved Changes',
        message: `${dirtyCount} script(s) have unsaved changes. Close all scripts anyway?`,
        confirmLabel: 'Close All',
        danger: true,
      });
      if (!confirmed) return;
    }
    setOpenPaths([]);
    setActivePath('');
    setBuffers({});
  }, [dialog]);

  const activeBuffer = activePath ? (buffers[activePath] ?? EMPTY_BUFFER) : null;
  const activeDirty = Boolean(
    activeBuffer && !activeBuffer.loading && activeBuffer.source !== activeBuffer.savedSource,
  );
  const activeDiagnostics = activeBuffer?.diagnostics ?? [];
  const activeUsages = activeBuffer?.usages ?? [];
  const usageStatus = activeBuffer?.usageStatus;

  // Refresh usages whenever the user switches to a different open script tab
  useEffect(() => {
    if (!activePath || !isActive) return;
    void refreshUsages(activePath);
  }, [activePath, isActive, refreshUsages]);

  const jumpToUsage = useCallback(
    (u: ScriptUsageRef) => {
      const entry = catalogByPath.get(u.assetPath);
      if (entry) {
        onOpenAsset(entry, { entityId: u.entityId });
      }
    },
    [catalogByPath, onOpenAsset],
  );

  const sortedUsages = useMemo(() => {
    if (activeUsages.length <= 1) return activeUsages;
    return [...activeUsages].sort((a, b) => {
      if (a.assetKind !== b.assetKind) {
        return a.assetKind === 'prefab' ? -1 : 1;
      }
      return `${a.assetName}:${a.entityName}`.localeCompare(
        `${b.assetName}:${b.entityName}`,
      );
    });
  }, [activeUsages]);

  const usageJumpMenuSections = useMemo<PopoverMenuSection[]>(() => {
    const prefabs = sortedUsages.filter((u) => u.assetKind === 'prefab');
    const scenes = sortedUsages.filter((u) => u.assetKind === 'scene');
    const sections: PopoverMenuSection[] = [];
    if (prefabs.length > 0) {
      sections.push({
        title: `Prefabs (${prefabs.length})`,
        items: prefabs.map((u) => ({
          id: `${u.assetPath}:${u.entityId}`,
          label: `${u.assetName} → ${u.entityName}`,
          icon: <IconPrefab size={11} />,
          shortcut: `#${u.entityId}`,
          onSelect: () => jumpToUsage(u),
        })),
      });
    }
    if (scenes.length > 0) {
      sections.push({
        title: `Scenes (${scenes.length})`,
        items: scenes.map((u) => ({
          id: `${u.assetPath}:${u.entityId}`,
          label: `${u.assetName} → ${u.entityName}`,
          icon: <IconScene size={11} />,
          shortcut: `#${u.entityId}`,
          onSelect: () => jumpToUsage(u),
        })),
      });
    }
    return sections;
  }, [sortedUsages, jumpToUsage]);

  const activeIsDataSchema = useMemo(
    () => (activePath ? isDataSchemaPath(activePath) : false),
    [activePath],
  );

  const scriptRecord = useMemo(() => {
    void scriptRev;
    if (!activePath || activeIsDataSchema) return undefined;
    return scriptRegistry.getRecord(activePath);
  }, [activePath, activeIsDataSchema, scriptRev]);

  const dataSchemaRecord = useMemo(() => {
    void dataSchemaRev;
    if (!activePath || !activeIsDataSchema) return undefined;
    return dataSchemaRegistry.getModuleRecord(activePath);
  }, [activePath, activeIsDataSchema, dataSchemaRev]);

  const serializedSchema = useMemo(() => {
    if (!activePath || !scriptRecord?.definition) return null;
    return serializeScriptDefinition(activePath, scriptRecord.definition);
  }, [activePath, scriptRecord]);

  const errorCount = useMemo(
    () => activeDiagnostics.filter((d) => d.severity === 'error').length,
    [activeDiagnostics],
  );
  const warningCount = activeDiagnostics.length - errorCount;

  const activeJumpToLine = useMemo(() => {
    if (!jumpRequest || jumpRequest.path !== activePath) return null;
    return { line: jumpRequest.line, seq: jumpRequest.seq };
  }, [jumpRequest, activePath]);

  const renderScriptsListPanel = useCallback(() => {
    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar" style={{ gap: 4 }}>
          <div className="dojo-inspector-search" style={{ flex: 1 }}>
            <IconSearch size={12} />
            <input
              type="text"
              placeholder="Filter scripts..."
              value={scriptFilter}
              onChange={(e) => setScriptFilter(e.target.value)}
            />
          </div>
          <RichTooltip simpleText="New TypeScript Script">
            <button
              type="button"
              className="dojo-icon-btn sm"
              onClick={() => void handleCreateNewScript()}
            >
              <IconPlus size={12} />
            </button>
          </RichTooltip>
        </div>

        <div style={{ flex: 1, minHeight: 0, padding: '4px 4px' }}>
          {filteredScripts.length === 0 ? (
            <div className="dojo-browser-empty" style={{ padding: 14 }}>
              No scripts found.
            </div>
          ) : (
            <VirtualList
              items={filteredScripts}
              rowHeight={26}
              gap={2}
              style={{ height: '100%', overflowY: 'auto' }}
              getKey={(s) => s.path}
              renderRow={(s) => {
                const isSel = s.path === activePath;
                const isOpened = openPathSet.has(s.path);
                const buf = buffers[s.path];
                const isFileDirty = Boolean(
                  buf && !buf.loading && buf.source !== buf.savedSource,
                );
                return (
                  <div
                    className={`dojo-list-item ${isSel ? 'selected' : ''}`}
                    onClick={() => openScriptFile(s.path)}
                    title={`assets/${s.path}`}
                  >
                    <span className="dojo-list-item-main">
                      <IconCode size={11} />
                      <span className="dojo-ellipsis">{s.fileName}</span>
                    </span>
                    <span className="dojo-list-item-meta">
                      {isFileDirty ? (
                        <span className="dojo-status-dot yellow" title="Unsaved changes" />
                      ) : isOpened ? (
                        <span className="dojo-status-dot blue" title="Open in editor" />
                      ) : null}
                    </span>
                  </div>
                );
              }}
            />
          )}
        </div>
      </div>
    );
  }, [
    scriptFilter,
    filteredScripts,
    activePath,
    openPathSet,
    buffers,
    handleCreateNewScript,
    openScriptFile,
  ]);

  const renderCodePanel = useCallback(() => {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          background: 'var(--gray-sunken)',
        }}
      >
        {/* Multi-file script tab bar inside the unified Code workspace */}
        {openPaths.length > 0 && (
          <div className="dojo-code-file-tabs" role="tablist">
            {openPaths.map((path) => {
              const isFileAct = path === activePath;
              const buf = buffers[path];
              const isFileDirty = Boolean(
                buf && !buf.loading && buf.source !== buf.savedSource,
              );
              const fileName = getFileNameFromPath(path);
              return (
                <div
                  key={path}
                  role="tab"
                  aria-selected={isFileAct}
                  className={`dojo-code-file-tab ${isFileAct ? 'active' : ''}`}
                  title={`assets/${path}`}
                  onClick={() => setActivePath(path)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      handleCloseScriptFile(path);
                    }
                  }}
                  onContextMenu={(e) => {
                    openContextMenu(e, {
                      sections: [
                        {
                          title: fileName,
                          items: [
                            {
                              id: 'close_file',
                              label: 'Close',
                              icon: <IconClose size={10} />,
                              onSelect: () => handleCloseScriptFile(path),
                            },
                            {
                              id: 'close_other_files',
                              label: 'Close Others',
                              disabled: openPaths.length <= 1,
                              onSelect: () => handleCloseOtherScriptFiles(path),
                            },
                            {
                              id: 'close_all_files',
                              label: 'Close All Scripts',
                              onSelect: handleCloseAllScriptFiles,
                            },
                          ],
                        },
                        {
                          items: [
                            {
                              id: 'copy_script_path',
                              label: 'Copy Asset Path',
                              onSelect: () => {
                                const text = `assets/${path}`;
                                void navigator.clipboard
                                  ?.writeText(text)
                                  .then(
                                    () => onToast(`Copied ${text}`, 'info'),
                                    () => onToast(text, 'info'),
                                  );
                              },
                            },
                          ],
                        },
                      ],
                    });
                  }}
                >
                  <IconCode size={11} />
                  <span>{fileName}</span>
                  {isFileDirty && <span className="dojo-tab-dirty-dot" />}
                  <button
                    type="button"
                    className="dojo-code-file-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseScriptFile(path);
                    }}
                  >
                    <IconClose size={10} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {activeBuffer?.externalChangedBanner && (
          <div
            style={{
              padding: '5px 10px',
              background: 'rgba(234, 179, 8, 0.16)',
              color: '#facc15',
              fontSize: 11,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>File changed on disk (external editor or AI agent).</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="dojo-btn compact primary"
                onClick={() => void handleReloadFromDisk()}
              >
                Reload Disk
              </button>
              <button
                type="button"
                className="dojo-btn compact"
                onClick={() =>
                  activePath &&
                  patchBuffer(activePath, { externalChangedBanner: false })
                }
              >
                Keep Mine
              </button>
            </div>
          </div>
        )}

        <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
          {!activePath || !activeBuffer ? (
            <div
              className="dojo-browser-empty"
              style={{
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
              }}
            >
              <span>Select a script from the left panel or Content Browser</span>
              <button
                type="button"
                className="dojo-btn primary"
                onClick={() => void handleCreateNewScript()}
              >
                <IconPlus size={12} />
                <span>New Script</span>
              </button>
            </div>
          ) : activeBuffer.loading ? (
            <div className="dojo-browser-empty">Loading script source...</div>
          ) : (
            <Suspense
              fallback={
                <div className="dojo-browser-empty">
                  Loading CodeMirror 6 editor...
                </div>
              }
            >
              <LazyCodeMirrorCanvas
                fileKey={activePath}
                value={activeBuffer.source}
                readOnly={readOnly}
                diagnostics={activeDiagnostics}
                jumpToLine={activeJumpToLine}
                onChange={handleSourceChange}
                onSave={() => void handleSaveActive()}
              />
            </Suspense>
          )}
        </div>
      </div>
    );
  }, [
    openPaths,
    activePath,
    buffers,
    activeBuffer,
    readOnly,
    activeDiagnostics,
    activeJumpToLine,
    openContextMenu,
    handleCloseScriptFile,
    handleCloseOtherScriptFiles,
    handleCloseAllScriptFiles,
    handleReloadFromDisk,
    handleCreateNewScript,
    handleSourceChange,
    handleSaveActive,
    patchBuffer,
    onToast,
  ]);

  const renderInspectorPanel = useCallback(() => {
    if (!activePath) {
      return (
        <div className="dojo-browser-empty" style={{ padding: 14 }}>
          No active script selected.
        </div>
      );
    }

    const propEntries = serializedSchema
      ? Object.entries(serializedSchema.props)
      : [];
    const signalEntries = serializedSchema
      ? Object.entries(serializedSchema.signals)
      : [];

    return (
      <div
        style={{
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--gray-panel)',
        }}
      >
        <div
          style={{
            padding: '8px 10px',
            background: 'var(--gray-elevated-1)',
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--text-primary)',
          }}
        >
          Exported Schema
        </div>

        <div style={{ padding: '8px 10px', fontSize: 11 }}>
          {activeIsDataSchema ? (
            dataSchemaRecord?.error ? (
              <div style={{ color: '#f87171', fontFamily: 'var(--font-mono)' }}>
                {dataSchemaRecord.error}
              </div>
            ) : dataSchemaRecord && dataSchemaRecord.schemas.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {dataSchemaRecord.schemas.map((s) => {
                  const fieldEntries = Object.entries(s.definition.fields);
                  return (
                    <div
                      key={s.id}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                        padding: '6px 8px',
                        borderRadius: 4,
                        background: 'var(--gray-sunken)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                        <strong style={{ color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>
                          {s.id}
                        </strong>
                        <span style={{ fontSize: 10, color: '#2dd4bf' }}>
                          {s.definition.usage ?? 'both'}
                        </span>
                      </div>
                      {fieldEntries.map(([fk, fDef]) => (
                        <div
                          key={fk}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            fontFamily: 'var(--font-mono)',
                            fontSize: 10.5,
                          }}
                        >
                          <span style={{ color: 'var(--text-secondary)' }}>{fk}</span>
                          <span style={{ color: 'var(--blue-300)' }}>{fDef.kind}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div style={{ color: 'var(--text-muted)' }}>
                Save schema to evaluate exported definitions.
              </div>
            )
          ) : scriptRecord?.error ? (
            <div style={{ color: '#f87171', fontFamily: 'var(--font-mono)' }}>
              {scriptRecord.error}
            </div>
          ) : serializedSchema ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ color: 'var(--text-secondary)' }}>
                Class:{' '}
                <strong style={{ color: 'var(--text-primary)' }}>
                  {serializedSchema.displayName}
                </strong>
              </div>

              <div>
                <div
                  style={{
                    fontSize: 10,
                    color: 'var(--text-muted)',
                    textTransform: 'uppercase',
                    marginBottom: 4,
                  }}
                >
                  Props ({propEntries.length})
                </div>
                {propEntries.length === 0 ? (
                  <div style={{ color: 'var(--text-muted)' }}>None</div>
                ) : (
                  propEntries.map(([key, meta]) => (
                    <div
                      key={key}
                      style={{
                        padding: '4px 6px',
                        marginBottom: 3,
                        borderRadius: 3,
                        background: 'var(--gray-sunken)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontFamily: 'var(--font-mono)',
                          fontSize: 10.5,
                        }}
                      >
                        <span style={{ color: 'var(--text-primary)' }}>{key}</span>
                        <span style={{ color: 'var(--blue-300)' }}>{meta.kind}</span>
                      </div>
                      {meta.description && (
                        <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {meta.description}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              {signalEntries.length > 0 && (
                <div>
                  <div
                    style={{
                      fontSize: 10,
                      color: 'var(--text-muted)',
                      textTransform: 'uppercase',
                      marginBottom: 4,
                    }}
                  >
                    Signals ({signalEntries.length})
                  </div>
                  {signalEntries.map(([key, meta]) => (
                    <div
                      key={key}
                      style={{
                        padding: '4px 6px',
                        marginBottom: 3,
                        borderRadius: 3,
                        background: 'var(--gray-sunken)',
                      }}
                    >
                      <div
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: 10.5,
                          color: 'var(--orange-300)',
                        }}
                      >
                        {key}
                      </div>
                      {meta.description && (
                        <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {meta.description}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div style={{ color: 'var(--text-muted)' }}>
              Save script to evaluate exported schema.
            </div>
          )}
        </div>

        <div
          style={{
            padding: '8px 10px',
            background: 'var(--gray-elevated-1)',
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--text-primary)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>Used By ({activeUsages.length}){usageStatus && ` · ${usageStatus}`}</span>
          <button
            type="button"
            className="dojo-icon-btn sm"
            title="Refresh References"
            onClick={() => void refreshUsages(activePath)}
          >
            <IconRefresh size={10} />
          </button>
        </div>

        <div style={{ flex: 1, minHeight: 0, padding: '4px 6px' }}>
          {activeUsages.length === 0 ? (
            <div className="dojo-browser-empty" style={{ padding: 14 }}>
              {usageStatus || 'No saved scene or prefab mounts found.'}
            </div>
          ) : (
            <VirtualList
              items={activeUsages}
              rowHeight={34}
              gap={3}
              style={{ height: '100%', overflowY: 'auto' }}
              getKey={(u) => `${u.assetPath}:${u.entityId}`}
              renderRow={(u) => {
                const entry = catalogByPath.get(u.assetPath);
                return (
                  <button
                    type="button"
                    className="dojo-btn compact"
                    style={{
                      width: '100%',
                      height: 32,
                      justifyContent: 'flex-start',
                      gap: 6,
                      padding: '0 8px',
                      background: 'var(--gray-elevated-1)',
                    }}
                    onClick={() => {
                      if (entry) {
                        onOpenAsset(entry, { entityId: u.entityId });
                      }
                    }}
                  >
                    {u.assetKind === 'prefab' ? (
                      <IconPrefab size={11} />
                    ) : (
                      <IconScene size={11} />
                    )}
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 11,
                          color: 'var(--text-primary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: '100%',
                        }}
                      >
                        {u.assetName} → {u.entityName}
                      </span>
                      <span
                        style={{
                          fontSize: 9.5,
                          color: 'var(--text-muted)',
                          fontFamily: 'var(--font-mono)',
                        }}
                      >
                        #{u.entityId}
                      </span>
                    </div>
                  </button>
                );
              }}
            />
          )}
        </div>
      </div>
    );
  }, [
    activePath,
    activeIsDataSchema,
    dataSchemaRecord,
    serializedSchema,
    scriptRecord,
    activeUsages,
    usageStatus,
    catalogByPath,
    onOpenAsset,
    refreshUsages,
  ]);

  const renderDiagnosticsPanel = useCallback(() => {
    if (!activePath || activeDiagnostics.length === 0) {
      return (
        <div className="dojo-browser-empty" style={{ padding: 12 }}>
          No TypeScript diagnostics.
        </div>
      );
    }
    return (
      <div style={{ height: '100%', background: 'var(--gray-sunken)', padding: 4 }}>
        <VirtualList
          items={activeDiagnostics}
          rowHeight={26}
          style={{ height: '100%', overflowY: 'auto' }}
          getKey={(d, idx) => `${d.line}:${d.column}:${d.code}:${idx}`}
          renderRow={(d) => (
            <button
              type="button"
              style={{
                width: '100%',
                height: 26,
                border: 'none',
                background: 'transparent',
                color: d.severity === 'error' ? '#f87171' : '#facc15',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '0 8px',
                cursor: 'pointer',
                textAlign: 'left',
                fontSize: 11,
                fontFamily: 'var(--font-mono)',
              }}
              onClick={() =>
                setJumpRequest({
                  path: activePath,
                  line: d.line,
                  seq: Date.now(),
                })
              }
            >
              <span style={{ opacity: 0.75, minWidth: 52 }}>
                Ln {d.line}:{d.column}
              </span>
              <span style={{ opacity: 0.65 }}>TS{d.code}</span>
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  flex: 1,
                }}
              >
                {d.message}
              </span>
            </button>
          )}
        />
      </div>
    );
  }, [activePath, activeDiagnostics]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'scripts_explorer',
        title: 'Scripts',
        icon: <IconFolder size={12} />,
        defaultSidebarSide: 'left',
        render: renderScriptsListPanel,
      },
      {
        id: 'code_viewport',
        title: 'Editor',
        icon: <IconCode size={12} />,
        closable: false,
        minimizable: false,
        render: renderCodePanel,
      },
      {
        id: 'script_inspector',
        title: 'Script Inspector',
        icon: <IconSliders size={12} />,
        defaultSidebarSide: 'right',
        render: renderInspectorPanel,
      },
      {
        id: 'diagnostics',
        title: `Diagnostics (${activeDiagnostics.length})`,
        icon: <IconTerminal size={12} />,
        render: renderDiagnosticsPanel,
      },
      {
        id: 'content_browser',
        title: 'Content Browser',
        icon: <IconFolder size={12} />,
        defaultMinimized: true,
        render: renderContentBrowser,
      },
    ],
    [
      activeDiagnostics.length,
      renderScriptsListPanel,
      renderCodePanel,
      renderInspectorPanel,
      renderDiagnosticsPanel,
      renderContentBrowser,
    ],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const codePanel = api.addPanel({
      id: 'code_viewport',
      component: 'slot',
      title: 'Editor',
    });
    api.addPanel({
      id: 'scripts_explorer',
      component: 'slot',
      title: 'Scripts',
      position: { referencePanel: codePanel, direction: 'left' },
      initialWidth: 210,
    });
    api.addPanel({
      id: 'script_inspector',
      component: 'slot',
      title: 'Script Inspector',
      position: { referencePanel: codePanel, direction: 'right' },
      initialWidth: 290,
    });
    api.addPanel({
      id: 'diagnostics',
      component: 'slot',
      title: 'Diagnostics',
      position: { referencePanel: codePanel, direction: 'below' },
      initialHeight: 130,
    });
  }, []);

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty: activeDirty,
            saving: Boolean(activeBuffer?.saving),
            onSave: handleSaveActive,
            tooltip: activePath
              ? `Save ${getFileNameFromPath(activePath)} & Trigger HMR (Cmd/Ctrl + S)`
              : 'No active script',
          }}
          left={
            <>
              {dirtyPaths.length > 1 && (
                <RichTooltip simpleText="Save All Modified Scripts">
                  <button
                    type="button"
                    className="dojo-btn compact"
                    onClick={() => void handleSaveAll()}
                  >
                    <IconSave size={11} />
                    <span>Save All ({dirtyPaths.length})</span>
                  </button>
                </RichTooltip>
              )}

              <EditorToolbarGroup>
                <RichTooltip
                  simpleText={
                    readOnly
                      ? 'Read-Only View Mode (Click to unlock editing)'
                      : 'Edit Mode (Click to lock read-only)'
                  }
                >
                  <button
                    type="button"
                    className={`dojo-btn compact ${readOnly ? 'active' : 'subtle'}`}
                    onClick={() => setReadOnly((v) => !v)}
                  >
                    {readOnly ? <IconLock size={11} /> : <IconUnlock size={11} />}
                    <span>{readOnly ? 'View' : 'Edit'}</span>
                  </button>
                </RichTooltip>

                <RichTooltip simpleText="Reload Current Script from Disk">
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    disabled={!activePath}
                    onClick={() => void handleReloadFromDisk()}
                  >
                    <IconRefresh size={12} />
                  </button>
                </RichTooltip>

                <RichTooltip simpleText="Open in External IDE (Cursor / VSCode)">
                  <button
                    type="button"
                    className="dojo-btn compact subtle"
                    disabled={!activePath}
                    onClick={() => void handleOpenExternal()}
                  >
                    <IconExternal size={11} />
                    <span>IDE</span>
                  </button>
                </RichTooltip>
              </EditorToolbarGroup>

              {activePath && (
                <>
                  <EditorToolbarSeparator />
                  {sortedUsages.length === 0 ? (
                    <RichTooltip simpleText="Not attached to any Prefab or Scene">
                      <button
                        type="button"
                        className="dojo-btn compact subtle"
                        disabled
                      >
                        <IconPrefab size={11} />
                        <span>Unmounted</span>
                      </button>
                    </RichTooltip>
                  ) : sortedUsages.length === 1 ? (
                    <RichTooltip
                      simpleText={`Jump to ${
                        sortedUsages[0].assetKind === 'prefab'
                          ? 'Prefab'
                          : 'Scene'
                      }: ${sortedUsages[0].assetName} → ${sortedUsages[0].entityName}`}
                    >
                      <button
                        type="button"
                        className="dojo-btn compact"
                        onClick={() => jumpToUsage(sortedUsages[0])}
                      >
                        {sortedUsages[0].assetKind === 'prefab' ? (
                          <IconPrefab size={11} />
                        ) : (
                          <IconScene size={11} />
                        )}
                        <span>{sortedUsages[0].assetName}</span>
                      </button>
                    </RichTooltip>
                  ) : (
                    <PopoverMenu
                      minWidth={230}
                      sections={usageJumpMenuSections}
                      trigger={({ open, toggle }) => (
                        <RichTooltip
                          simpleText={`Jump to mounted Prefab / Scene (${sortedUsages.length})`}
                        >
                          <button
                            type="button"
                            className={`dojo-btn compact ${open ? 'active' : ''}`}
                            onClick={toggle}
                          >
                            {sortedUsages.some((u) => u.assetKind === 'prefab') ? (
                              <IconPrefab size={11} />
                            ) : (
                              <IconScene size={11} />
                            )}
                            <span>Mounted ({sortedUsages.length})</span>
                            <IconChevronDown size={10} />
                          </button>
                        </RichTooltip>
                      )}
                    />
                  )}
                </>
              )}
            </>
          }
          center={
            activePath ? (
              <span
                className={`dojo-pill-badge ${
                  errorCount > 0 ? 'orange' : warningCount > 0 ? 'yellow' : 'green'
                }`}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {activeBuffer?.checkingDiags
                  ? 'Checking...'
                  : errorCount > 0
                    ? `${errorCount} Error${errorCount > 1 ? 's' : ''}`
                    : warningCount > 0
                      ? `TS OK · ${warningCount} Warn`
                      : 'TS OK'}
              </span>
            ) : null
          }
          right={
            activePath ? (
              <span className="dojo-toolbar-path">assets/{activePath}</span>
            ) : null
          }
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="dojo.dock.scriptEditor.v2"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
