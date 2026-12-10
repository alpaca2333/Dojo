import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { DEFAULT_SCENE_PATH, DojoEngine, type EngineSnapshot } from './engine/DojoEngine';
import { describeConsoleError, dojoConsole } from './engine/ConsoleStore';
import { useEngineSelector } from './engine/useEngineSelector';
import {
  AssetCatalog,
  AssetEntry,
  dojoAssetManager,
} from './engine/assets/DojoAssetManager';
import { ReferenceWorkspace } from './ui/browser/ReferenceWorkspace';
import { AssetBrowser } from './ui/browser/AssetBrowser';
import { getAssetEditor } from './ui/editors/AssetEditorRegistry';
import type { AssetNavRequest, AssetOpenTarget } from './ui/editors/types';
import { AssetEditorDraftContext, TabActivityContext } from './ui/editors/useAssetEditorLifecycle';
import { AssetEditorDraftStore } from './ui/browser/AssetEditorDraftStore';
import type { DojoDockHandle } from './ui/dock/DojoDockWorkspace';
import {
  IconActivity,
  IconBlueprint,
  IconChevronDown,
  IconClose,
  IconCode,
  IconCompass,
  IconCube,
  IconDatabase,
  IconFilm,
  IconFolder,
  IconLayout,
  IconPrefab,
  IconReset,
  IconScene,
  IconSchema,
  IconSparkles,
} from './ui/icons/DojoIcons';
import { PopoverMenu, PopoverMenuSection } from './ui/primitives/PopoverMenu';
import { FullscreenToggle } from './ui/primitives/FullscreenToggle';
import { ReloadButton } from './ui/primitives/ReloadButton';
import { useContextMenu } from './ui/primitives/ContextMenu';
import { useDialog } from './ui/primitives/Dialog';
import { RichTooltip } from './ui/primitives/RichTooltip';
import { useAnimationImportMesh } from './ui/browser/useAnimationImportMesh';
import { mouseNavInterceptor } from './ui/navigation/mouseNavInterceptor';
import { useMobileViewport } from './ui/mobile/mobileDetection';
import { MobileViewportShell } from './ui/mobile/MobileViewportShell';
import { attachDojoMcpBridgeClient } from './engine/mcp/DojoMcpBridgeClient';

const selectSnapshot = (snap: EngineSnapshot) => snap;
const selectPlayingSession = (snap: EngineSnapshot) =>
  snap.playState === 'edit' ? null : snap.activeSceneSessionId;

interface ToastState {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

export const CODE_WORKSPACE_TAB_PATH = '__dojo_code_workspace__';

const CODE_WORKSPACE_ENTRY: AssetEntry = {
  path: CODE_WORKSPACE_TAB_PATH,
  dir: '',
  name: 'Code',
  fileName: 'Code',
  ext: '.ts',
  kind: 'script',
  size: 0,
  mtimeMs: 0,
};

interface KeepAliveAssetEditorTabProps {
  tab: AssetEntry;
  isActive: boolean;
  engine: DojoEngine;
  catalog: AssetCatalog;
  registerDockRef: (
    tabId: string,
    ref: React.RefObject<DojoDockHandle> | null,
  ) => void;
  onDockStateChange: () => void;
  renderContentBrowser: () => React.ReactNode;
  onDirtyChange: (assetPath: string, dirty: boolean) => void;
  onCatalogRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onOpenAsset: (entry: AssetEntry, target?: AssetOpenTarget) => void;
  navRequest?: AssetNavRequest;
}

const KeepAliveAssetEditorTab = memo(
  function KeepAliveAssetEditorTab({
    tab,
    isActive,
    engine,
    catalog,
    registerDockRef,
    onDockStateChange,
    renderContentBrowser,
    onDirtyChange,
    onCatalogRefresh,
    onToast,
    onOpenAsset,
    navRequest,
  }: KeepAliveAssetEditorTabProps) {
    const localDockRef = useRef<DojoDockHandle | null>(null);
    const editorDef = getAssetEditor(tab.kind);
    const EditorComponent = editorDef?.component;
    // Keep frame telemetry below the app shell, and freeze inactive, mounted tabs.
    const liveSnap = useEngineSelector(isActive ? engine : null, selectSnapshot, editorDef?.snapshotEqual);
    const lastSnap = useRef<EngineSnapshot | null>(null);
    if (liveSnap) lastSnap.current = liveSnap;
    const snap = liveSnap ?? lastSnap.current ?? engine.getSnapshot();

    useEffect(() => {
      registerDockRef(tab.path, localDockRef);
      return () => registerDockRef(tab.path, null);
    }, [tab.path, registerDockRef]);

    if (!EditorComponent) return null;

    return (
      <TabActivityContext.Provider value={isActive}>
        <div className={`dojo-tab-pane ${isActive ? '' : 'hidden'}`}>
          <EditorComponent
            asset={tab}
            catalog={catalog}
            engine={engine}
            snap={snap}
            isActive={isActive}
            dockRef={localDockRef}
            onDockStateChange={onDockStateChange}
            renderContentBrowser={renderContentBrowser}
            onDirtyChange={onDirtyChange}
            onCatalogRefresh={onCatalogRefresh}
            onToast={onToast}
            onOpenAsset={onOpenAsset}
            navRequest={navRequest}
          />
        </div>
      </TabActivityContext.Provider>
    );
  },
);

function renderTabIcon(kind: AssetEntry['kind']) {
  switch (kind) {
    case 'scene':
      return <IconScene size={12} />;
    case 'prefab':
      return <IconPrefab size={12} />;
    case 'script':
      return <IconCode size={12} />;
    case 'model':
      return <IconCube size={12} />;
    case 'animation':
      return <IconFilm size={12} />;
    case 'pose_schema':
      return <IconSchema size={12} />;
    case 'normalization_set':
      return <IconActivity size={12} />;
    case 'motion_chooser':
      return <IconCompass size={12} />;
    case 'anim_blueprint':
      return <IconBlueprint size={12} />;
    case 'motion_db':
      return <IconDatabase size={12} />;
    case 'vfx':
      return <IconSparkles size={12} />;
  }
}

export function App() {
  const { selectSkeletalMesh, meshDialog } = useAnimationImportMesh();
  const dialog = useDialog();
  const [engine, setEngine] = useState<DojoEngine | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const isMobile = useMobileViewport();

  const [catalog, setCatalog] = useState<AssetCatalog>({
    folders: [''],
    entries: [],
  });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [referenceRequest, setReferenceRequest] = useState<{ path: string; seq: number } | null>(null);
  const viewReferences = useCallback((entry: AssetEntry) => {
    setDrawerOpen(false);
    setReferenceRequest(old => ({ path: entry.path, seq: (old?.seq ?? 0) + 1 }));
  }, []);
  const [drawerHeight, setDrawerHeight] = useState(260);
  const [openTabs, setOpenTabs] = useState<AssetEntry[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
  const draftStore = useRef(new AssetEditorDraftStore());
  const [editorRevisions, setEditorRevisions] = useState<Record<string, number>>({});
  const [navMap, setNavMap] = useState<Record<string, AssetNavRequest>>({});
  const [toast, setToast] = useState<ToastState | null>(null);
  const [dockRevision, setDockRevision] = useState(0);

  const initialSceneOpenedRef = useRef(false);
  const navSeqRef = useRef(1);
  const dockRefsMap = useRef<Map<string, React.RefObject<DojoDockHandle>>>(
    new Map(),
  );
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;

  const registerDockRef = useCallback(
    (tabId: string, ref: React.RefObject<DojoDockHandle> | null) => {
      if (ref) {
        dockRefsMap.current.set(tabId, ref);
      } else {
        dockRefsMap.current.delete(tabId);
      }
      setDockRevision((v) => v + 1);
    },
    [],
  );

  const getActiveDock = useCallback((): DojoDockHandle | null => {
    return dockRefsMap.current.get(activeTabIdRef.current)?.current ?? null;
  }, []);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const catalogRefreshInFlightRef = useRef(false);
  const catalogRefreshQueuedRef = useRef(false);
  const tabHistoryRef = useRef<{ stack: string[]; index: number }>({
    stack: [],
    index: -1,
  });
  const openTabsRef = useRef<AssetEntry[]>(openTabs);
  openTabsRef.current = openTabs;
  const { openContextMenu } = useContextMenu();

  const activateTab = useCallback((tabId: string, recordHistory = true) => {
    setActiveTabId(tabId);
    if (recordHistory && tabId) {
      const hist = tabHistoryRef.current;
      const cur = hist.stack[hist.index];
      if (cur !== tabId) {
        const next = hist.stack.slice(0, hist.index + 1);
        next.push(tabId);
        if (next.length > 64) {
          next.splice(0, next.length - 64);
        }
        tabHistoryRef.current = { stack: next, index: next.length - 1 };
      }
    }
  }, []);

  // Install global mouse Back/Forward interceptor (fallback navigates open editor tab history)
  useEffect(() => {
    mouseNavInterceptor.install();
    return mouseNavInterceptor.register((ctx) => {
      const hist = tabHistoryRef.current;
      const isValidTab = (id: string) =>
        openTabsRef.current.some((t) => t.path === id);

      if (ctx.direction === 'back') {
        let idx = hist.index - 1;
        while (idx >= 0 && !isValidTab(hist.stack[idx])) {
          idx--;
        }
        if (idx >= 0) {
          hist.index = idx;
          activateTab(hist.stack[idx], false);
        }
      } else {
        let idx = hist.index + 1;
        while (idx < hist.stack.length && !isValidTab(hist.stack[idx])) {
          idx++;
        }
        if (idx < hist.stack.length) {
          hist.index = idx;
          activateTab(hist.stack[idx], false);
        }
      }
      return true;
    }, 0);
  }, [activateTab]);

  const handleDockStateChange = useCallback(() => {
    setDockRevision((v) => v + 1);
  }, []);

  const showToast = useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info') => {
      const id = Date.now();
      setToast({ id, message, tone });
      window.setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
      }, 3200);
    },
    [],
  );

  const openDefaultScene = useCallback(
    (entries: readonly AssetEntry[]) => {
      const defaultEntry =
        entries.find((e) => e.path === DEFAULT_SCENE_PATH) ??
        entries.find((e) => e.kind === 'scene');
      if (!defaultEntry) return;
      setOpenTabs((prev) =>
        prev.some((t) => t.path === defaultEntry.path)
          ? prev
          : [defaultEntry, ...prev],
      );
      activateTab(defaultEntry.path);
    },
    [activateTab],
  );

  const refreshCatalog = useCallback(async () => {
    if (catalogRefreshInFlightRef.current) {
      catalogRefreshQueuedRef.current = true;
      return;
    }
    catalogRefreshInFlightRef.current = true;
    setCatalogLoading(true);
    try {
      do {
        catalogRefreshQueuedRef.current = false;
        const data = await dojoAssetManager.listAssets();
        setCatalog(data);

        if (!initialSceneOpenedRef.current) {
          initialSceneOpenedRef.current = true;
          openDefaultScene(data.entries);
        } else {
          const isTabStillValid = (path: string) =>
            path === CODE_WORKSPACE_TAB_PATH ||
            data.entries.some((e) => e.path === path);
          setOpenTabs((prev) =>
            prev
              .map((t) =>
                t.path === CODE_WORKSPACE_TAB_PATH
                  ? t
                  : (data.entries.find((e) => e.path === t.path) ?? t),
              )
              .filter((t) => isTabStillValid(t.path)),
          );
          setActiveTabId((cur) => {
            if (!cur) return cur;
            if (isTabStillValid(cur)) return cur;
            const remaining = openTabsRef.current.filter(
              (t) => t.path !== cur && isTabStillValid(t.path),
            );
            return remaining[remaining.length - 1]?.path ?? '';
          });
        }
      } while (catalogRefreshQueuedRef.current);
    } catch (err) {
      showToast(
        `Scan failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      catalogRefreshInFlightRef.current = false;
      setCatalogLoading(false);
    }
  }, [openDefaultScene, showToast]);

  useEffect(() => {
    const instance = new DojoEngine();
    let active = true;
    setEngine(instance);
    void instance.init().catch((err: unknown) => {
      if (!active) return;
      const { message, stack } = describeConsoleError(err);
      dojoConsole.error('engine', 'App', `Engine initialization failed: ${message}`, {
        code: 'ENGINE_INIT_FAILED', stack,
      });
    });
    void refreshCatalog();
    const detachMcp = attachDojoMcpBridgeClient(instance);

    return () => {
      active = false;
      detachMcp();
      instance.dispose();
      setEngine(null);
    };
  }, [refreshCatalog]);

  // Live filesystem sync: subscribe to server-side fs.watch SSE events + window focus fallback
  useEffect(() => {
    const unsubscribe = dojoAssetManager.subscribeAssetChanges(() => {
      void refreshCatalog();
    });

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshCatalog();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      unsubscribe();
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [refreshCatalog]);

  // Global Cmd/Ctrl + Space shortcut for UE5 Content Drawer
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.code === 'Space') {
        e.preventDefault();
        setDrawerOpen((v) => !v);
      } else if (e.key === 'Escape' && drawerOpen) {
        setDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  // Close transient Content Drawer on outside click
  useEffect(() => {
    if (!drawerOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (drawerRef.current?.contains(target)) return;
      if (target.closest('.dojo-status-bar')) return;
      if (target.closest('.dojo-popover-menu, .dojo-modal')) return;
      setDrawerOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    return () => window.removeEventListener('mousedown', onDown, true);
  }, [drawerOpen]);

  const playingSession = useEngineSelector(engine, selectPlayingSession);

  const handleDirtyChange = useCallback((assetPath: string, dirty: boolean) => {
    setDirtyMap((prev) => {
      if (Boolean(prev[assetPath]) === dirty) return prev;
      return { ...prev, [assetPath]: dirty };
    });
  }, []);

  const handleOpenAsset = useCallback(
    (entry: AssetEntry, target?: AssetOpenTarget) => {
      const editorDef = getAssetEditor(entry.kind);
      if (!editorDef) {
        showToast(`No editor registered for ${entry.kind}`, 'error');
        return;
      }

      // Merge all TypeScript scripts & data schemas into a single top-level "Code" workspace tab
      if (entry.kind === 'script' || entry.kind === 'data_schema') {
        setOpenTabs((prev) =>
          prev.some((t) => t.path === CODE_WORKSPACE_TAB_PATH)
            ? prev
            : [...prev, CODE_WORKSPACE_ENTRY],
        );
        setNavMap((prev) => ({
          ...prev,
          [CODE_WORKSPACE_TAB_PATH]: {
            scriptPath: entry.path,
            line: target?.line,
            seq: ++navSeqRef.current,
          },
        }));
        activateTab(CODE_WORKSPACE_TAB_PATH);
        setDrawerOpen(false);
        return;
      }

      setOpenTabs((prev) =>
        prev.some((t) => t.path === entry.path) ? prev : [...prev, entry],
      );
      if (target && (target.line || target.entityId)) {
        setNavMap((prev) => ({
          ...prev,
          [entry.path]: { ...target, seq: ++navSeqRef.current },
        }));
      }
      activateTab(entry.path);
      setDrawerOpen(false);
    },
    [showToast, activateTab],
  );

  const openReferenceLocation = useCallback((path: string, entityId?: string) => {
    const entry = catalog.entries.find(e => e.path === path);
    if (entry) handleOpenAsset(entry, entityId ? { entityId } : undefined);
    else showToast(`Asset no longer available: ${path}`, 'error');
  }, [catalog, handleOpenAsset, showToast]);

  const handleCloseTab = useCallback(
    async (assetPath: string) => {
      const label =
        assetPath === CODE_WORKSPACE_TAB_PATH ? 'Code workspace' : assetPath;
      if (dirtyMap[assetPath]) {
        const confirmed = await dialog.confirm({
          title: 'Unsaved Changes',
          message: `"${label}" has unsaved changes. Close anyway?`,
          confirmLabel: 'Close Anyway',
          danger: true,
        });
        if (!confirmed) return;
      }
      setOpenTabs((prev) => {
        const next = prev.filter((t) => t.path !== assetPath);
        setActiveTabId((cur) => {
          if (cur !== assetPath) return cur;
          const fallback = next[next.length - 1];
          return fallback ? fallback.path : '';
        });
        return next;
      });
      setDirtyMap((prev) => {
        const copy = { ...prev };
        delete copy[assetPath];
        return copy;
      });
    },
    [dirtyMap, dialog],
  );

  const handleCloseOtherTabs = useCallback(
    async (keepPath: string) => {
      const toClose = openTabs.filter((t) => t.path !== keepPath);
      if (toClose.length === 0) return;
      const dirtyOthers = toClose.filter((t) => dirtyMap[t.path]);
      if (dirtyOthers.length > 0) {
        const confirmed = await dialog.confirm({
          title: 'Unsaved Changes',
          message: `${dirtyOthers.length} tab(s) have unsaved changes. Close them anyway?`,
          confirmLabel: 'Close Anyway',
          danger: true,
        });
        if (!confirmed) return;
      }
      setOpenTabs((prev) => prev.filter((t) => t.path === keepPath));
      setActiveTabId(keepPath);
      setDirtyMap((prev) => {
        const copy: Record<string, boolean> = {};
        if (prev[keepPath]) copy[keepPath] = true;
        return copy;
      });
    },
    [openTabs, dirtyMap, dialog],
  );

  const handleCloseAllTabs = useCallback(async () => {
    if (openTabs.length === 0) return;
    const dirtyCount = openTabs.filter((t) => dirtyMap[t.path]).length;
    if (dirtyCount > 0) {
      const confirmed = await dialog.confirm({
        title: 'Unsaved Changes',
        message: `${dirtyCount} tab(s) have unsaved changes. Close all tabs anyway?`,
        confirmLabel: 'Close All',
        danger: true,
      });
      if (!confirmed) return;
    }
    setOpenTabs([]);
    setActiveTabId('');
    setDirtyMap({});
  }, [openTabs, dirtyMap, dialog]);

  const isExternalFileDrag = (e: React.DragEvent): boolean => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types && Array.from(dt.types).includes('Files')) return true;
    return dt.files != null && dt.files.length > 0;
  };

  const handleGlobalDrop = async (e: React.DragEvent) => {
    setIsDraggingFile(false);
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer.files.length === 0) return;
    try {
      const report = await dojoAssetManager.importExternalFiles(
        e.dataTransfer.files,
        '',
        selectSkeletalMesh,
      );
      await refreshCatalog();
      if (report.messages.length > 0) {
        showToast(report.messages.join(' / '), 'success');
      }
      setDrawerOpen(true);
    } catch (err) {
      showToast(
        `Import failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  const handleDockContentBrowser = useCallback(() => {
    setDrawerOpen(false);
    getActiveDock()?.dockPanel('content_browser', {
      referencePanel: 'viewport',
      direction: 'below',
    });
  }, [getActiveDock]);

  const handleCloseDrawer = useCallback(() => {
    setDrawerOpen(false);
  }, []);

  const activeEditorAsset =
    openTabs.find((t) => t.path === activeTabId) ?? null;
  const isWorldTabActive =
    activeEditorAsset?.kind === 'scene' || activeEditorAsset?.kind === 'prefab';

  const renameDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!engine) return;
    return dojoAssetManager.registerRenameParticipant({
      prepare: () => {
        if (engine.getSnapshot().playState !== 'edit') throw Error('Stop the play session before renaming assets.');
        const dialog = renameDialog.current;
        if (!dialog || dialog.open) throw Error('Another rename is running.');
        dialog.showModal();
        try { return draftStore.current.capture(openTabsRef.current.map(tab => tab.path)); }
        catch (error) { dialog.close(); throw error; }
      },
      finish: result => {
        try {
          const affected = draftStore.current.finish(result);
          if (!result) return;
          const moves = new Map(result.moves);
          const remap = (path: string) => moves.get(path) ?? path;
          flushSync(() => {
            setOpenTabs(tabs => tabs.map(tab => {
              const path = remap(tab.path);
              if (path === tab.path) return tab;
              const fileName = path.split('/').pop()!;
              return { ...tab, path, fileName, name: fileName.slice(0, -tab.ext.length) };
            }));
            setEditorRevisions(prev => {
              const next = { ...prev };
              for (const path of affected) next[remap(path)] = (prev[path] ?? 0) + 1;
              return next;
            });
            setActiveTabId(remap(activeTabIdRef.current));
            setDirtyMap(prev => Object.fromEntries(Object.entries(prev).map(([path, dirty]) => [remap(path), dirty])));
            setNavMap(prev => Object.fromEntries(Object.entries(prev).map(([path, request]) => [remap(path),
              request.scriptPath && remap(request.scriptPath) !== request.scriptPath
                ? { ...request, scriptPath: remap(request.scriptPath) } : request,
            ])));
          });
          tabHistoryRef.current.stack = tabHistoryRef.current.stack.map(remap);
        } finally { renameDialog.current?.close(); }
      },
    });
  }, [engine]);

  const renameAsset = useCallback((from: string, to: string) => dojoAssetManager.renamePath(from, to), []);

  const renderDockedBrowser = useCallback(
    () => (
      <AssetBrowser
        catalog={catalog}
        loading={catalogLoading}
        openAssetPath={activeEditorAsset?.path ?? null}
        mode="docked"
        onRename={renameAsset}
        onViewReferences={viewReferences}
        onOpenAsset={handleOpenAsset}
        onRefresh={refreshCatalog}
        onToast={showToast}
      />
    ),
    [
      catalog,
      catalogLoading,
      activeEditorAsset?.path,
      viewReferences,
      renameAsset,
      handleOpenAsset,
      refreshCatalog,
      showToast,
    ],
  );

  const windowMenuSections = useMemo<PopoverMenuSection[]>(() => {
    void dockRevision;
    const dock = dockRefsMap.current.get(activeTabId)?.current ?? null;
    const panels = dock?.listPanels() ?? [];
    return [
      {
        title: 'Panels',
        items: panels.map((p) => ({
          id: p.id,
          label: p.title,
          checked: p.state === 'docked',
          shortcut: p.state === 'sidebar' ? 'Sidebar' : undefined,
          onSelect: () => getActiveDock()?.togglePanel(p.id),
        })),
      },
      {
        title: 'Layout',
        items: [
          {
            id: '__reset_layout__',
            label: 'Reset Layout',
            icon: <IconReset size={11} />,
            onSelect: () => getActiveDock()?.resetLayout(),
          },
        ],
      },
    ];
  }, [dockRevision, activeTabId, getActiveDock]);

  const startContentDrawerResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = drawerHeight;
      const onMove = (ev: PointerEvent) => {
        const dy = startY - ev.clientY;
        setDrawerHeight(
          Math.max(180, Math.min(window.innerHeight * 0.65, startH + dy)),
        );
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [drawerHeight],
  );

  // Touch-first phones/tablets keep only the WebGL viewport + on-screen joystick.
  if (isMobile) {
    return (
      <div className="dojo-shell dojo-shell-mobile">
        {engine ? (
          <MobileViewportShell engine={engine} />
        ) : (
          <div className="dojo-mobile-loading">Loading Dojo…</div>
        )}
        {toast && (
          <div className={`dojo-toast ${toast.tone}`}>{toast.message}</div>
        )}
      </div>
    );
  }

  const activeIsPlaying =
    isWorldTabActive &&
    activeEditorAsset &&
    playingSession === activeEditorAsset.path;

  return (
    <div
      className="dojo-shell"
      onDragOver={(e) => {
        if (!isExternalFileDrag(e)) return;
        e.preventDefault();
        setIsDraggingFile(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDraggingFile(false);
        }
      }}
      onDragEnd={() => setIsDraggingFile(false)}
      onDrop={(e) => void handleGlobalDrop(e)}
    >
      <dialog
        ref={renameDialog}
        className="dojo-modal"
        aria-label="Renaming asset"
        onCancel={e => e.preventDefault()}
      >
        <header className="dojo-modal-header">
          <h2>Renaming Asset</h2>
        </header>
        <div className="dojo-modal-body">
          <p className="dojo-modal-message">
            Renaming asset and updating references. Unsaved edits stay unsaved…
          </p>
        </div>
      </dialog>
      {/* Top Studio Bar */}
      <div className="dojo-studio-bar">
        <div className="dojo-studio-left">
          <span className="dojo-brand">
            <span className="dojo-brand-dot" />
            DOJO
          </span>

          <PopoverMenu
            sections={windowMenuSections}
            closeOnSelect={false}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className={`dojo-btn subtle ${open ? 'active' : ''}`}
                onClick={toggle}
              >
                <IconLayout size={13} />
                <span>Window</span>
                <IconChevronDown size={10} />
              </button>
            )}
          />

          <div className="dojo-tab-strip">
            {openTabs.map((tab) => {
              const isAct = activeTabId === tab.path;
              const isDirty = Boolean(dirtyMap[tab.path]);
              return (
                <div
                  key={tab.path}
                  className={`dojo-editor-tab ${isAct ? 'active' : ''}`}
                  onClick={() => activateTab(tab.path)}
                  onContextMenu={(e) => {
                    openContextMenu(e, {
                      sections: [
                        {
                          title: tab.name,
                          items: [
                            {
                              id: 'close_tab',
                              label: 'Close',
                              icon: <IconClose size={10} />,
                              onSelect: () => handleCloseTab(tab.path),
                            },
                            {
                              id: 'close_others',
                              label: 'Close Others',
                              disabled: openTabs.length <= 1,
                              onSelect: () => handleCloseOtherTabs(tab.path),
                            },
                            {
                              id: 'close_all',
                              label: 'Close All Tabs',
                              onSelect: handleCloseAllTabs,
                            },
                          ],
                        },
                        ...(tab.path !== CODE_WORKSPACE_TAB_PATH
                          ? [
                              {
                                items: [
                                  {
                                    id: 'copy_tab_path',
                                    label: 'Copy Asset Path',
                                    onSelect: () => {
                                      const text = `assets/${tab.path}`;
                                      void navigator.clipboard
                                        ?.writeText(text)
                                        .then(
                                          () =>
                                            showToast(`Copied ${text}`, 'info'),
                                          () => showToast(text, 'info'),
                                        );
                                    },
                                  },
                                ],
                              },
                            ]
                          : []),
                      ],
                    });
                  }}
                  title={
                    tab.path === CODE_WORKSPACE_TAB_PATH
                      ? 'Code Workspace (All Scripts)'
                      : `assets/${tab.path}`
                  }
                >
                  {renderTabIcon(tab.kind)}
                  <span>{tab.name}</span>
                  {isDirty && <span className="dojo-tab-dirty-dot" />}
                  <button
                    type="button"
                    className="dojo-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseTab(tab.path);
                    }}
                  >
                    <IconClose size={10} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="dojo-studio-right">
          <RichTooltip simpleText="Export Standalone Native Build (Vulkan / Metal / DX12)">
            <button
              type="button"
              className="dojo-viewport-pill-btn"
              onClick={() => {
                const activeTab = openTabs.find((t) => t.path === activeTabId);
                const entry =
                  activeTab?.kind === 'scene'
                    ? activeTab.path
                    : DEFAULT_SCENE_PATH;
                const appName =
                  activeTab?.kind === 'scene'
                    ? activeTab.name.replace(/[^a-zA-Z0-9_-]/g, '') || 'DojoGame'
                    : 'DojoGame';
                showToast(`Packaging native build (${appName})...`, 'info');
                void fetch(`${import.meta.env.BASE_URL}__dojo_assets/export-native`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ entry, name: appName }),
                })
                  .then((r) => r.json())
                  .then(
                    (res: {
                      ok?: boolean;
                      outDir?: string;
                      binaryName?: string;
                      error?: string;
                    }) => {
                      if (res.ok) {
                        showToast(
                          `Native build exported to ${res.outDir}/${res.binaryName ?? appName}`,
                          'success',
                        );
                      } else {
                        const detail = (res.error ?? 'Unknown error').trim();
                        // cargo / esbuild 的错误是多行日志，toast 只展示最后一条关键行，完整内容进 console。
                        const lines = detail
                          .split('\n')
                          .map((l) => l.trim())
                          .filter(Boolean);
                        const keyLine = lines[lines.length - 1] ?? detail;
                        console.error('[export-native]', detail);
                        showToast(
                          `Native export failed: ${keyLine.slice(0, 240)}`,
                          'error',
                        );
                      }
                    },
                  )
                  .catch((err) => {
                    showToast(
                      `Native export error: ${err instanceof Error ? err.message : String(err)}`,
                      'error',
                    );
                  });
              }}
            >
              <span>Export Native</span>
            </button>
          </RichTooltip>
          <ReloadButton />
          <FullscreenToggle />
        </div>
      </div>

      {/* Main Dock Stage (Keep-Alive Tabs: switching tabs never unmounts or reloads editors) */}
      <div className="dojo-main-stage">
        <AssetEditorDraftContext.Provider value={draftStore.current}>
        <ReferenceWorkspace request={referenceRequest} catalog={catalog} openLocation={openReferenceLocation}>
        {engine &&
          openTabs.map((tab) => (
            <KeepAliveAssetEditorTab
              key={`${tab.path}:${editorRevisions[tab.path] ?? 0}`}
              tab={tab}
              isActive={activeTabId === tab.path}
              engine={engine}
              catalog={catalog}
              registerDockRef={registerDockRef}
              onDockStateChange={handleDockStateChange}
              renderContentBrowser={renderDockedBrowser}
              onDirtyChange={handleDirtyChange}
              onCatalogRefresh={refreshCatalog}
              onToast={showToast}
              onOpenAsset={handleOpenAsset}
              navRequest={navMap[tab.path]}
            />
          ))}

        {openTabs.length === 0 && (
          <div
            style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              background: 'var(--gray-sunken)',
              color: 'var(--text-secondary)',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 600 }}>
              No open asset tabs
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="dojo-btn primary"
                onClick={() => openDefaultScene(catalog.entries)}
              >
                <IconScene size={12} />
                <span>Open Playground Scene</span>
              </button>
              <button
                type="button"
                className="dojo-btn"
                onClick={() => setDrawerOpen(true)}
              >
                <IconFolder size={12} />
                <span>Content Drawer</span>
              </button>
            </div>
          </div>
        )}

        </ReferenceWorkspace>
        </AssetEditorDraftContext.Provider>
        {/* Transient Bottom Content Drawer (UE5 Ctrl/Cmd + Space) */}
        {drawerOpen && (
          <div
            ref={drawerRef}
            className="dojo-content-drawer"
            style={{ height: drawerHeight }}
          >
            <div
              className="dojo-content-drawer-resizer"
              onPointerDown={startContentDrawerResize}
            />
            <AssetBrowser
              catalog={catalog}
              loading={catalogLoading}
              openAssetPath={activeEditorAsset?.path ?? null}
              mode="drawer"
              onRename={renameAsset}
              onViewReferences={viewReferences}
              onOpenAsset={handleOpenAsset}
              onRefresh={refreshCatalog}
              onToast={showToast}
              onDockInLayout={handleDockContentBrowser}
              onClose={handleCloseDrawer}
            />
          </div>
        )}
      </div>

      {/* Bottom Status Bar */}
      <div className="dojo-status-bar">
        <div className="dojo-status-left">
          <RichTooltip simpleText="Toggle Content Drawer (Cmd/Ctrl + Space)">
            <button
              type="button"
              className={`dojo-btn subtle compact ${drawerOpen ? 'active' : ''}`}
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <IconFolder size={12} />
              <span>Content Drawer</span>
              <span className="dojo-pill-badge">{catalog.entries.length}</span>
            </button>
          </RichTooltip>
        </div>

        <div className="dojo-status-right">
          {activeIsPlaying ? (
            <span className="dojo-status-hint">
              PIE Active · WASD Move · Shift Sprint · Space Jump · F Attack · RMB Orbit
            </span>
          ) : activeEditorAsset?.kind === 'script' ||
            activeEditorAsset?.kind === 'data_schema' ? (
            <span className="dojo-status-hint">
              Cmd+S Save &amp; HMR · Cmd+F Search · Toggle View/Edit Lock
            </span>
          ) : isWorldTabActive ? (
            <span className="dojo-status-hint">
              Q/W/E/R Gizmo · RMB Look · LMB/RMB+WASDQE Move · Alt+LMB Orbit · F Focus · Cmd+S Save
            </span>
          ) : (
            <span className="dojo-status-hint">
              RMB Look · LMB Orbit · LMB/RMB+WASDQE Move · MMB Pan · Wheel Zoom · F Focus · Cmd+S Save
            </span>
          )}
        </div>
      </div>

      {meshDialog}
      {isDraggingFile && (
        <div className="dojo-drop-overlay">Drop files to import into assets/</div>
      )}

      {toast && (
        <div className={`dojo-toast ${toast.tone}`}>{toast.message}</div>
      )}
    </div>
  );
}
