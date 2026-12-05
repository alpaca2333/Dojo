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
  DEFAULT_SCENE_PATH,
  DojoEngine,
  EMPTY_MM_SNAPSHOT,
  EngineSnapshot,
} from './engine/DojoEngine';
import { describeConsoleError, dojoConsole } from './engine/ConsoleStore';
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
import type { AssetNavRequest, AssetOpenTarget } from './ui/editors/types';
import { TabActivityContext } from './ui/editors/useAssetEditorLifecycle';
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
  IconPause,
  IconPlay,
  IconPrefab,
  IconReset,
  IconScene,
  IconSchema,
  IconStepForward,
  IconStop,
} from './ui/icons/DojoIcons';
import { PopoverMenu, PopoverMenuSection } from './ui/primitives/PopoverMenu';
import { useContextMenu } from './ui/primitives/ContextMenu';
import { RichTooltip } from './ui/primitives/RichTooltip';
import { mouseNavInterceptor } from './ui/navigation/mouseNavInterceptor';
import { useMobileViewport } from './ui/mobile/mobileDetection';
import { MobileViewportShell } from './ui/mobile/MobileViewportShell';
import { attachDojoMcpBridgeClient } from './engine/mcp/DojoMcpBridgeClient';

const EMPTY_SNAPSHOT: EngineSnapshot = {
  ready: false,
  workspaceMode: 'scene_editor',
  playState: 'edit',
  activeSceneSessionId: null,
  activeWorldEntityCount: 0,
  pieElapsedTime: 0,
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
  onOpenAsset: (entry: AssetEntry, target?: AssetOpenTarget) => void;
  navRequest?: AssetNavRequest;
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
    navRequest,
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
            navRequest={navRequest}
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
        prev.onOpenAsset === next.onOpenAsset &&
        prev.navRequest === next.navRequest
      );
    }
    return false;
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
  }
}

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
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
  const [navMap, setNavMap] = useState<Record<string, AssetNavRequest>>({});
  const [toast, setToast] = useState<ToastState | null>(null);
  const [dockRevision, setDockRevision] = useState(0);

  const initialSceneOpenedRef = useRef(false);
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
          setOpenTabs((prev) =>
            prev
              .map((t) => data.entries.find((e) => e.path === t.path) ?? t)
              .filter((t) => data.entries.some((e) => e.path === t.path)),
          );
          setActiveTabId((cur) => {
            if (!cur) return cur;
            if (data.entries.some((e) => e.path === cur)) return cur;
            const remaining = openTabsRef.current.filter(
              (t) => t.path !== cur && data.entries.some((e) => e.path === t.path),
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
    (entry: AssetEntry, target?: AssetOpenTarget) => {
      const editorDef = getAssetEditor(entry.kind);
      if (!editorDef) {
        showToast(`No editor registered for ${entry.kind}`, 'error');
        return;
      }
      setOpenTabs((prev) =>
        prev.some((t) => t.path === entry.path) ? prev : [...prev, entry],
      );
      if (target && (target.line || target.entityId)) {
        setNavMap((prev) => ({
          ...prev,
          [entry.path]: { ...target, seq: Date.now() },
        }));
      }
      activateTab(entry.path);
      setDrawerOpen(false);
    },
    [showToast, activateTab],
  );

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
          setActiveTabId(fallback ? fallback.path : '');
        }
        return next;
      });
      setDirtyMap((prev) => {
        const copy = { ...prev };
        delete copy[assetPath];
        return copy;
      });
    },
    [activeTabId, dirtyMap],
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
    setActiveTabId('');
    setDirtyMap({});
  }, [openTabs, dirtyMap]);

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
    openTabs.find((t) => t.path === activeTabId) ?? null;
  const isWorldTabActive =
    activeEditorAsset?.kind === 'scene' || activeEditorAsset?.kind === 'prefab';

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

  const activeIsPlaying =
    isWorldTabActive &&
    activeEditorAsset &&
    snap.activeSceneSessionId === activeEditorAsset.path &&
    snap.playState !== 'edit';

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
          {isWorldTabActive && activeEditorAsset && engine && (
            <>
              {!activeIsPlaying ? (
                <RichTooltip simpleText="Play In Editor (PIE)">
                  <button
                    type="button"
                    className="dojo-btn compact primary"
                    onClick={() => void engine.enterPlayMode(activeEditorAsset.path)}
                  >
                    <IconPlay size={12} />
                    <span>Play</span>
                  </button>
                </RichTooltip>
              ) : (
                <>
                  <RichTooltip
                    simpleText={
                      snap.playState === 'paused' ? 'Resume PIE' : 'Pause PIE'
                    }
                  >
                    <button
                      type="button"
                      className={`dojo-icon-btn ${snap.playState === 'paused' ? 'active' : ''}`}
                      onClick={() =>
                        snap.playState === 'paused'
                          ? void engine.enterPlayMode(activeEditorAsset.path)
                          : engine.pausePlayMode(activeEditorAsset.path)
                      }
                    >
                      {snap.playState === 'paused' ? (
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
                      onClick={() => engine.stepPlayFrame(activeEditorAsset.path)}
                    >
                      <IconStepForward size={13} />
                    </button>
                  </RichTooltip>

                  <RichTooltip simpleText="Stop PIE">
                    <button
                      type="button"
                      className="dojo-icon-btn"
                      style={{ color: '#f87171' }}
                      onClick={() => engine.exitPlayMode(activeEditorAsset.path)}
                    >
                      <IconStop size={12} />
                    </button>
                  </RichTooltip>
                </>
              )}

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
          {activeIsPlaying ? (
            <span className="dojo-status-hint">
              PIE Active · WASD Move · Shift Sprint · Space Jump · F Attack · RMB Orbit
            </span>
          ) : activeEditorAsset?.kind === 'script' ? (
            <span className="dojo-status-hint">
              Cmd+S Save &amp; HMR · Cmd+F Search · Toggle View/Edit Lock
            </span>
          ) : isWorldTabActive ? (
            <span className="dojo-status-hint">
              Q/W/E/R Gizmo · RMB+WASD Fly · Alt+LMB Orbit · F Focus · Ctrl+Z/Y Undo · Cmd+S Save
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
