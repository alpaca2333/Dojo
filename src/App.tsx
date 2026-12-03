import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  DojoEngine,
  EMPTY_MM_SNAPSHOT,
  EngineSnapshot,
} from './engine/DojoEngine';
import { EMPTY_ANIM_BLUEPRINT_SNAPSHOT } from './engine/anim/pipeline';
import { EMPTY_SCREEN_MESSAGES } from './engine/ScreenMessageManager';
import { DEFAULT_LFP_STYLE_SETTINGS } from './engine/render/LFPStyleSettings';
import {
  AssetCatalog,
  AssetEntry,
  dojoAssetManager,
} from './engine/assets/DojoAssetManager';
import { AssetBrowser } from './ui/browser/AssetBrowser';
import { getAssetEditor } from './ui/editors/AssetEditorRegistry';
import { TabActivityContext } from './ui/editors/useAssetEditorLifecycle';
import { PlaygroundWorkspace } from './ui/workspaces/PlaygroundWorkspace';
import type { DojoDockHandle } from './ui/dock/DojoDockWorkspace';
import {
  IconActivity,
  IconBlueprint,
  IconChevronDown,
  IconClose,
  IconCompass,
  IconCube,
  IconDatabase,
  IconFilm,
  IconFolder,
  IconLayout,
  IconPause,
  IconPlay,
  IconReset,
  IconSchema,
  IconStepForward,
} from './ui/icons/DojoIcons';
import { PopoverMenu, PopoverMenuSection } from './ui/primitives/PopoverMenu';
import { useContextMenu } from './ui/primitives/ContextMenu';
import { RichTooltip } from './ui/primitives/RichTooltip';
import { mouseNavInterceptor } from './ui/navigation/mouseNavInterceptor';
import { useMobileViewport } from './ui/mobile/mobileDetection';
import { MobileViewportShell } from './ui/mobile/MobileViewportShell';

const EMPTY_SNAPSHOT: EngineSnapshot = {
  ready: false,
  workspaceMode: 'playground',
  fps: 0,
  frameTimeMs: 0,
  paused: false,
  timeScale: 1,
  assetName: 'Loading...',
  boneCount: 0,
  bones: [],
  clips: [],
  meshSummaries: [],
  materialNames: [],
  highlightedBoneName: null,
  animMode: 'motion_matching',
  activeStateLabel: '-',
  manualClipName: '',
  currentTime: 0,
  duration: 1,
  normalizedTime: 0,
  activeSampleRate: 60,
  locomotionParam: 0,
  extractRootMotion: true,
  lockInPlaceWhenNoExtract: false,
  enableFootIK: true,
  enableFootLock: true,
  rotationMode: 'orient_to_movement',
  isGrounded: true,
  position: [0, 0, 0],
  speedHorizontal: 0,
  lastRootMotionDelta: [0, 0, 0],
  lastRootMotionSpeed: 0,
  activeClipMatchReport: null,
  activeNotifyStates: [],
  recentNotifyLogs: [],
  curveValues: {},
  debugFlags: {
    showMesh: true,
    showSkeleton: false,
    showJointAxes: false,
    showSockets: true,
    showCapsule: false,
    showRootMotionTrail: true,
    showIKRays: false,
    showFootLockDebug: false,
    showMMTrajectory: true,
    showMMPoseFeatures: true,
    showMMChooserDebug: true,
    showMMSpeedGraph: false,
    showMMBlockTransition: false,
  },
  lfpStyle: { ...DEFAULT_LFP_STYLE_SETTINGS },
  lightningEnabled: true,
  lightningIntensity: 1.0,
  motionMatching: EMPTY_MM_SNAPSHOT,
  animBlueprint: EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
  screenMessages: EMPTY_SCREEN_MESSAGES,
};

const TIME_SCALES = [0.1, 0.25, 0.5, 1.0, 1.5];

interface ToastState {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

interface KeepAlivePlaygroundTabProps {
  isActive: boolean;
  engine: DojoEngine;
  snap: EngineSnapshot;
  catalog: AssetCatalog;
  registerDockRef: (
    tabId: string,
    ref: React.RefObject<DojoDockHandle> | null,
  ) => void;
  onDockStateChange: () => void;
  renderContentBrowser: () => React.ReactNode;
  onOpenAsset: (entry: AssetEntry) => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

const KeepAlivePlaygroundTab = memo(
  function KeepAlivePlaygroundTab({
    isActive,
    engine,
    snap,
    catalog,
    registerDockRef,
    onDockStateChange,
    renderContentBrowser,
    onOpenAsset,
    onToast,
  }: KeepAlivePlaygroundTabProps) {
    const localDockRef = useRef<DojoDockHandle | null>(null);

    useEffect(() => {
      registerDockRef('playground', localDockRef);
      return () => registerDockRef('playground', null);
    }, [registerDockRef]);

    return (
      <TabActivityContext.Provider value={isActive}>
        <div className={`dojo-tab-pane ${isActive ? '' : 'hidden'}`}>
          <PlaygroundWorkspace
            engine={engine}
            snap={snap}
            catalog={catalog}
            dockRef={localDockRef}
            onDockStateChange={onDockStateChange}
            renderContentBrowser={renderContentBrowser}
            onOpenAsset={onOpenAsset}
            onToast={onToast}
          />
        </div>
      </TabActivityContext.Provider>
    );
  },
  (prev, next) => {
    // Inactive kept-alive tab skips all 20Hz/60Hz snap re-renders!
    if (!prev.isActive && !next.isActive) {
      return (
        prev.engine === next.engine &&
        prev.catalog === next.catalog &&
        prev.registerDockRef === next.registerDockRef &&
        prev.onDockStateChange === next.onDockStateChange &&
        prev.onOpenAsset === next.onOpenAsset &&
        prev.onToast === next.onToast
      );
    }
    return false;
  },
);

interface KeepAliveAssetEditorTabProps {
  tab: AssetEntry;
  isActive: boolean;
  engine: DojoEngine;
  snap: EngineSnapshot;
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
  onOpenAsset: (entry: AssetEntry) => void;
}

const KeepAliveAssetEditorTab = memo(
  function KeepAliveAssetEditorTab({
    tab,
    isActive,
    engine,
    snap,
    catalog,
    registerDockRef,
    onDockStateChange,
    renderContentBrowser,
    onDirtyChange,
    onCatalogRefresh,
    onToast,
    onOpenAsset,
  }: KeepAliveAssetEditorTabProps) {
    const localDockRef = useRef<DojoDockHandle | null>(null);
    const editorDef = getAssetEditor(tab.kind);
    const EditorComponent = editorDef?.component;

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
          />
        </div>
      </TabActivityContext.Provider>
    );
  },
  (prev, next) => {
    // Inactive kept-alive editor skips all high-frequency snap re-renders!
    if (!prev.isActive && !next.isActive) {
      return (
        prev.tab === next.tab &&
        prev.engine === next.engine &&
        prev.catalog === next.catalog &&
        prev.registerDockRef === next.registerDockRef &&
        prev.onDockStateChange === next.onDockStateChange &&
        prev.onDirtyChange === next.onDirtyChange &&
        prev.onCatalogRefresh === next.onCatalogRefresh &&
        prev.onToast === next.onToast &&
        prev.onOpenAsset === next.onOpenAsset
      );
    }
    return false;
  },
);

export function App() {
  const [engine, setEngine] = useState<DojoEngine | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const isMobile = useMobileViewport();

  const [catalog, setCatalog] = useState<AssetCatalog>({
    folders: [''],
    entries: [],
  });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerHeight, setDrawerHeight] = useState(260);
  const [openTabs, setOpenTabs] = useState<AssetEntry[]>([]);
  const [activeTabId, setActiveTabId] = useState<'playground' | string>(
    'playground',
  );
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
  const [toast, setToast] = useState<ToastState | null>(null);
  const [dockRevision, setDockRevision] = useState(0);

  const dockRefsMap = useRef<Map<string, React.RefObject<DojoDockHandle>>>(
    new Map(),
  );
  const activeTabIdRef = useRef<'playground' | string>(activeTabId);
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
    stack: ['playground'],
    index: 0,
  });
  const openTabsRef = useRef<AssetEntry[]>(openTabs);
  openTabsRef.current = openTabs;
  const { openContextMenu } = useContextMenu();

  const activateTab = useCallback(
    (tabId: 'playground' | string, recordHistory = true) => {
      setActiveTabId(tabId);
      if (tabId === 'playground') {
        engine?.setWorkspaceMode('playground');
      }
      if (recordHistory) {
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
    },
    [engine],
  );

  // Install global mouse Back/Forward interceptor (fallback navigates open editor tab history)
  useEffect(() => {
    mouseNavInterceptor.install();
    return mouseNavInterceptor.register((ctx) => {
      const hist = tabHistoryRef.current;
      const isValidTab = (id: string) =>
        id === 'playground' || openTabsRef.current.some((t) => t.path === id);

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
        setOpenTabs((prev) =>
          prev
            .map((t) => data.entries.find((e) => e.path === t.path) ?? t)
            .filter((t) => data.entries.some((e) => e.path === t.path)),
        );
        setActiveTabId((cur) => {
          if (cur === 'playground') return cur;
          return data.entries.some((e) => e.path === cur) ? cur : 'playground';
        });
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
  }, [showToast]);

  useEffect(() => {
    const instance = new DojoEngine();
    setEngine(instance);
    void instance.init();
    void refreshCatalog();

    return () => {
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
      if (target.closest('.dojo-popover-menu')) return;
      setDrawerOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    return () => window.removeEventListener('mousedown', onDown, true);
  }, [drawerOpen]);

  const snap = useSyncExternalStore(
    engine ? engine.subscribe : () => () => {},
    engine ? engine.getSnapshot : () => EMPTY_SNAPSHOT,
  );

  const handleDirtyChange = useCallback((assetPath: string, dirty: boolean) => {
    setDirtyMap((prev) => {
      if (Boolean(prev[assetPath]) === dirty) return prev;
      return { ...prev, [assetPath]: dirty };
    });
  }, []);

  const handleOpenAsset = useCallback(
    (entry: AssetEntry) => {
      const editorDef = getAssetEditor(entry.kind);
      if (!editorDef) {
        showToast(`No editor registered for ${entry.kind}`, 'error');
        return;
      }
      setOpenTabs((prev) =>
        prev.some((t) => t.path === entry.path) ? prev : [...prev, entry],
      );
      activateTab(entry.path);
      setDrawerOpen(false);
    },
    [showToast, activateTab],
  );

  const handleSwitchToPlayground = useCallback(() => {
    activateTab('playground');
  }, [activateTab]);

  const handleCloseTab = useCallback(
    (assetPath: string) => {
      if (
        dirtyMap[assetPath] &&
        !window.confirm(`"${assetPath}" has unsaved changes. Close anyway?`)
      ) {
        return;
      }
      setOpenTabs((prev) => {
        const next = prev.filter((t) => t.path !== assetPath);
        if (activeTabId === assetPath) {
          const fallback = next[next.length - 1];
          if (fallback) {
            setActiveTabId(fallback.path);
          } else {
            setActiveTabId('playground');
            engine?.setWorkspaceMode('playground');
          }
        }
        return next;
      });
      setDirtyMap((prev) => {
        const copy = { ...prev };
        delete copy[assetPath];
        return copy;
      });
    },
    [activeTabId, dirtyMap, engine],
  );

  const handleCloseOtherTabs = useCallback(
    (keepPath: string) => {
      const toClose = openTabs.filter((t) => t.path !== keepPath);
      if (toClose.length === 0) return;
      const dirtyOthers = toClose.filter((t) => dirtyMap[t.path]);
      if (
        dirtyOthers.length > 0 &&
        !window.confirm(
          `${dirtyOthers.length} tab(s) have unsaved changes. Close them anyway?`,
        )
      ) {
        return;
      }
      setOpenTabs((prev) => prev.filter((t) => t.path === keepPath));
      setActiveTabId(keepPath);
      setDirtyMap((prev) => {
        const copy: Record<string, boolean> = {};
        if (prev[keepPath]) copy[keepPath] = true;
        return copy;
      });
    },
    [openTabs, dirtyMap],
  );

  const handleCloseAllTabs = useCallback(() => {
    if (openTabs.length === 0) return;
    const dirtyCount = openTabs.filter((t) => dirtyMap[t.path]).length;
    if (
      dirtyCount > 0 &&
      !window.confirm(
        `${dirtyCount} tab(s) have unsaved changes. Close all tabs anyway?`,
      )
    ) {
      return;
    }
    setOpenTabs([]);
    setActiveTabId('playground');
    engine?.setWorkspaceMode('playground');
    setDirtyMap({});
  }, [openTabs, dirtyMap, engine]);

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
    activeTabId === 'playground'
      ? null
      : openTabs.find((t) => t.path === activeTabId) ?? null;

  const renderDockedBrowser = useCallback(
    () => (
      <AssetBrowser
        catalog={catalog}
        loading={catalogLoading}
        openAssetPath={activeEditorAsset?.path ?? null}
        mode="docked"
        onOpenAsset={handleOpenAsset}
        onRefresh={refreshCatalog}
        onToast={showToast}
      />
    ),
    [
      catalog,
      catalogLoading,
      activeEditorAsset?.path,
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

  const speedMenuSections = useMemo<PopoverMenuSection[]>(
    () => [
      {
        title: 'Time Scale',
        items: TIME_SCALES.map((s) => ({
          id: String(s),
          label: `${s}x`,
          active: Math.abs(snap.timeScale - s) < 0.01,
          onSelect: () => engine?.setTimeScale(s),
        })),
      },
    ],
    [engine, snap.timeScale],
  );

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
  // The dock workspace and all editor panels stay unmounted on mobile.
  if (isMobile) {
    return (
      <div className="dojo-shell dojo-shell-mobile">
        {engine ? (
          <MobileViewportShell engine={engine} snap={snap} />
        ) : (
          <div className="dojo-mobile-loading">Loading Dojo…</div>
        )}
        {toast && (
          <div className={`dojo-toast ${toast.tone}`}>{toast.message}</div>
        )}
      </div>
    );
  }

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
            <button
              type="button"
              className={`dojo-editor-tab ${activeTabId === 'playground' ? 'active' : ''}`}
              onClick={handleSwitchToPlayground}
              onContextMenu={(e) => {
                openContextMenu(e, {
                  sections: [
                    {
                      title: 'Playground',
                      items: [
                        {
                          id: 'reset_layout',
                          label: 'Reset Layout',
                          icon: <IconReset size={11} />,
                          onSelect: () => {
                            if (activeTabId !== 'playground') {
                              handleSwitchToPlayground();
                            }
                            dockRefsMap.current.get('playground')?.current?.resetLayout();
                          },
                        },
                        ...(openTabs.length > 0
                          ? [
                              {
                                id: 'close_all_editors',
                                label: 'Close All Asset Tabs',
                                icon: <IconClose size={10} />,
                                onSelect: handleCloseAllTabs,
                              },
                            ]
                          : []),
                      ],
                    },
                  ],
                });
              }}
            >
              <IconCube size={12} />
              <span>Playground</span>
            </button>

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
                                    () => showToast(`Copied ${text}`, 'info'),
                                    () => showToast(text, 'info'),
                                  );
                              },
                            },
                          ],
                        },
                      ],
                    });
                  }}
                  title={`assets/${tab.path}`}
                >
                  {tab.kind === 'model' ? (
                    <IconCube size={12} />
                  ) : tab.kind === 'animation' ? (
                    <IconFilm size={12} />
                  ) : tab.kind === 'pose_schema' ? (
                    <IconSchema size={12} />
                  ) : tab.kind === 'normalization_set' ? (
                    <IconActivity size={12} />
                  ) : tab.kind === 'motion_chooser' ? (
                    <IconCompass size={12} />
                  ) : tab.kind === 'anim_blueprint' ? (
                    <IconBlueprint size={12} />
                  ) : (
                    <IconDatabase size={12} />
                  )}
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
          {activeTabId === 'playground' && (
            <>
              <RichTooltip simpleText={snap.paused ? 'Resume (P)' : 'Pause (P)'}>
                <button
                  type="button"
                  className={`dojo-icon-btn ${snap.paused ? 'active' : ''}`}
                  onClick={() => engine?.togglePause()}
                >
                  {snap.paused ? <IconPlay size={13} /> : <IconPause size={13} />}
                </button>
              </RichTooltip>

              <RichTooltip simpleText="Step Frame (])">
                <button
                  type="button"
                  className="dojo-icon-btn"
                  onClick={() => engine?.stepSingleFrame()}
                >
                  <IconStepForward size={13} />
                </button>
              </RichTooltip>

              <PopoverMenu
                align="right"
                minWidth={110}
                sections={speedMenuSections}
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className={`dojo-btn subtle dojo-mono ${open ? 'active' : ''}`}
                    onClick={toggle}
                  >
                    <span>{snap.timeScale}x</span>
                    <IconChevronDown size={10} />
                  </button>
                )}
              />
            </>
          )}
        </div>
      </div>

      {/* Main Dock Stage (Keep-Alive Tabs: switching tabs never unmounts or reloads editors) */}
      <div className="dojo-main-stage">
        {engine && (
          <KeepAlivePlaygroundTab
            key="playground"
            isActive={activeTabId === 'playground'}
            engine={engine}
            snap={snap}
            catalog={catalog}
            registerDockRef={registerDockRef}
            onDockStateChange={handleDockStateChange}
            renderContentBrowser={renderDockedBrowser}
            onOpenAsset={handleOpenAsset}
            onToast={showToast}
          />
        )}

        {engine &&
          openTabs.map((tab) => (
            <KeepAliveAssetEditorTab
              key={tab.path}
              tab={tab}
              isActive={activeTabId === tab.path}
              engine={engine}
              snap={snap}
              catalog={catalog}
              registerDockRef={registerDockRef}
              onDockStateChange={handleDockStateChange}
              renderContentBrowser={renderDockedBrowser}
              onDirtyChange={handleDirtyChange}
              onCatalogRefresh={refreshCatalog}
              onToast={showToast}
              onOpenAsset={handleOpenAsset}
            />
          ))}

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
          {activeTabId === 'playground' ? (
            <span className="dojo-status-hint">
              WASD Move · Shift Sprint · Space Jump · F Attack · RMB Orbit
            </span>
          ) : (
            <span className="dojo-status-hint">
              LMB Orbit · MMB Pan · Wheel Zoom · F Focus · Cmd+S Save
            </span>
          )}
        </div>
      </div>

      {isDraggingFile && (
        <div className="dojo-drop-overlay">Drop files to import into assets/</div>
      )}

      {toast && (
        <div className={`dojo-toast ${toast.tone}`}>{toast.message}</div>
      )}
    </div>
  );
}
