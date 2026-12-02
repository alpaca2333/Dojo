import React, {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DockviewApi,
  DockviewReact,
  DockviewReadyEvent,
  DockviewTheme,
  IDockviewHeaderActionsProps,
  IDockviewPanelHeaderProps,
  IDockviewPanelProps,
  SerializedDockview,
} from 'dockview-react';
import {
  IconClose,
  IconDockInLayout,
  IconFloatWindow,
  IconMaximize,
  IconPinLeft,
  IconPinRight,
  IconReset,
  IconRestore,
} from '../icons/DojoIcons';
import {
  PopoverMenuItem,
  PopoverMenuSection,
  useContextMenu,
} from '../primitives/ContextMenu';
import { RichTooltip } from '../primitives/RichTooltip';

export type SidebarSide = 'left' | 'right';

export interface DockPanelDef {
  id: string;
  title: string;
  icon?: React.ReactNode;
  closable?: boolean;
  minimizable?: boolean;
  defaultSidebarSide?: SidebarSide;
  /** Panels that start minimized in sidebar when building default layout */
  defaultMinimized?: boolean;
  /** Optional dirty dot on tab */
  dirty?: boolean;
  render: () => React.ReactNode;
}

export interface WindowPanelStatus {
  id: string;
  title: string;
  icon?: React.ReactNode;
  state: 'docked' | 'sidebar' | 'closed';
}

export interface DojoDockHandle {
  listPanels: () => WindowPanelStatus[];
  togglePanel: (panelId: string) => void;
  dockPanel: (
    panelId: string,
    position?: { referencePanel?: string; direction?: 'left' | 'right' | 'above' | 'below' | 'within' },
  ) => void;
  minimizePanel: (panelId: string, side?: SidebarSide) => void;
  closePanel: (panelId: string) => void;
  resetLayout: () => void;
}

export interface DojoDockWorkspaceProps {
  workspaceKey: string;
  panels: DockPanelDef[];
  buildDefaultLayout: (api: DockviewApi) => void;
  onLayoutStateChange?: () => void;
}

interface PersistedWorkspaceState {
  version: number;
  dockview: SerializedDockview;
  sidebar: {
    left: string[];
    right: string[];
  };
}

const STORAGE_VERSION = 1;

const DOJO_DOCK_THEME: DockviewTheme = {
  name: 'dojo',
  className: 'dockview-theme-dojo',
  colorScheme: 'dark',
  gap: 3,
  dndPanelOverlay: 'group',
  dndTabIndicator: 'fill',
  tabGroupIndicator: 'none',
};

interface DockRuntimeContextValue {
  panelMap: Map<string, DockPanelDef>;
  minimizePanel: (panelId: string, side?: SidebarSide) => void;
  closePanel: (panelId: string) => void;
  toggleFloatGroup: (groupId: string) => void;
  isGroupFloating: (groupId: string) => boolean;
  resetLayout: () => void;
}

const DockRuntimeContext = createContext<DockRuntimeContextValue | null>(null);

function DockPanelSlot({ api }: IDockviewPanelProps) {
  const ctx = useContext(DockRuntimeContext);
  const def = ctx?.panelMap.get(api.id);
  if (!def) return null;
  return <>{def.render()}</>;
}

function DojoDockTab({ api }: IDockviewPanelHeaderProps) {
  const ctx = useContext(DockRuntimeContext);
  const { openContextMenu } = useContextMenu();
  const def = ctx?.panelMap.get(api.id);
  const closable = def?.closable ?? true;
  const minimizable = def?.minimizable ?? true;

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!ctx) return;
    const group = api.group;
    const isFloating = ctx.isGroupFloating(group.id);
    const isMaximized = group.api.isMaximized();

    const panelItems: PopoverMenuItem[] = [];
    if (minimizable && !isFloating) {
      panelItems.push(
        {
          id: 'min_left',
          label: 'Minimize to Left Sidebar',
          icon: <IconPinLeft size={11} />,
          onSelect: () => ctx.minimizePanel(api.id, 'left'),
        },
        {
          id: 'min_right',
          label: 'Minimize to Right Sidebar',
          icon: <IconPinRight size={11} />,
          onSelect: () => ctx.minimizePanel(api.id, 'right'),
        },
      );
    }

    panelItems.push({
      id: 'toggle_float',
      label: isFloating ? 'Dock in Layout' : 'Float Window',
      icon: isFloating ? (
        <IconDockInLayout size={11} />
      ) : (
        <IconFloatWindow size={11} />
      ),
      onSelect: () => ctx.toggleFloatGroup(group.id),
    });

    if (!isFloating) {
      panelItems.push({
        id: 'toggle_max',
        label: isMaximized ? 'Restore Group' : 'Maximize Group',
        icon: isMaximized ? <IconRestore size={11} /> : <IconMaximize size={11} />,
        onSelect: () => {
          if (group.api.isMaximized()) {
            group.api.exitMaximized();
          } else {
            group.api.maximize();
          }
        },
      });
    }

    if (closable) {
      panelItems.push({
        id: 'close_panel',
        label: 'Close Panel',
        icon: <IconClose size={10} />,
        onSelect: () => ctx.closePanel(api.id),
      });
    }

    const sections: PopoverMenuSection[] = [
      {
        title: def?.title ?? api.title ?? api.id,
        items: panelItems,
      },
      {
        title: 'Layout',
        items: [
          {
            id: 'reset_layout',
            label: 'Reset Layout',
            icon: <IconReset size={11} />,
            onSelect: () => ctx.resetLayout(),
          },
        ],
      },
    ];

    openContextMenu(e, { sections });
  };

  return (
    <div className="dojo-dock-tab" onContextMenu={handleContextMenu}>
      {def?.icon && <span className="dojo-dock-tab-icon">{def.icon}</span>}
      <span>{def?.title ?? api.title}</span>
      {def?.dirty && <span className="dojo-tab-dirty-dot" />}
      {closable && (
        <button
          type="button"
          className="dojo-dock-tab-close"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            api.close();
          }}
        >
          <IconClose size={10} />
        </button>
      )}
    </div>
  );
}

function DojoHeaderActions({
  group,
  containerApi,
}: IDockviewHeaderActionsProps) {
  const ctx = useContext(DockRuntimeContext);
  const [maximized, setMaximized] = useState(() => group.api.isMaximized());
  const [activeId, setActiveId] = useState<string | undefined>(
    () => group.activePanel?.id,
  );
  const [locationType, setLocationType] = useState(
    () => group.api.location.type,
  );

  useEffect(() => {
    const d1 = group.api.onDidActivePanelChange(() => {
      setActiveId(group.activePanel?.id);
    });
    const d2 = group.api.onDidLocationChange(() => {
      setLocationType(group.api.location.type);
    });
    const d3 = containerApi.onDidMaximizedGroupChange(() => {
      setMaximized(group.api.isMaximized());
    });
    return () => {
      d1.dispose();
      d2.dispose();
      d3.dispose();
    };
  }, [group, containerApi]);

  const activeDef = activeId ? ctx?.panelMap.get(activeId) : undefined;
  const minimizable = activeDef?.minimizable ?? true;
  const preferredSide = activeDef?.defaultSidebarSide ?? 'right';
  const isFloating = locationType === 'floating';

  const handleMaximizeToggle = () => {
    if (group.api.isMaximized()) {
      group.api.exitMaximized();
    } else {
      group.api.maximize();
    }
  };

  return (
    <div className="dojo-dock-header-actions">
      {activeId && minimizable && !isFloating && (
        <RichTooltip
          simpleText={
            preferredSide === 'left'
              ? 'Minimize to Left Sidebar'
              : 'Minimize to Right Sidebar'
          }
        >
          <button
            type="button"
            className="dojo-icon-btn sm"
            onClick={() => ctx?.minimizePanel(activeId, preferredSide)}
          >
            {preferredSide === 'left' ? (
              <IconPinLeft size={12} />
            ) : (
              <IconPinRight size={12} />
            )}
          </button>
        </RichTooltip>
      )}

      <RichTooltip simpleText={isFloating ? 'Dock in Layout' : 'Float Window'}>
        <button
          type="button"
          className="dojo-icon-btn sm"
          onClick={() => ctx?.toggleFloatGroup(group.id)}
        >
          {isFloating ? (
            <IconDockInLayout size={12} />
          ) : (
            <IconFloatWindow size={12} />
          )}
        </button>
      </RichTooltip>

      {!isFloating && (
        <RichTooltip simpleText={maximized ? 'Restore' : 'Maximize'}>
          <button
            type="button"
            className="dojo-icon-btn sm"
            onClick={handleMaximizeToggle}
          >
            {maximized ? (
              <IconRestore size={11} />
            ) : (
              <IconMaximize size={11} />
            )}
          </button>
        </RichTooltip>
      )}
    </div>
  );
}

export const DojoDockWorkspace = forwardRef<
  DojoDockHandle,
  DojoDockWorkspaceProps
>(function DojoDockWorkspace(
  { workspaceKey, panels, buildDefaultLayout, onLayoutStateChange },
  ref,
) {
  const apiRef = useRef<DockviewApi | null>(null);
  const buildDefaultRef = useRef(buildDefaultLayout);
  buildDefaultRef.current = buildDefaultLayout;
  const onLayoutStateChangeRef = useRef(onLayoutStateChange);
  onLayoutStateChangeRef.current = onLayoutStateChange;

  const storageKey = `dojo.layout.v${STORAGE_VERSION}.${workspaceKey}`;

  const panelMap = useMemo(() => {
    const m = new Map<string, DockPanelDef>();
    for (const p of panels) m.set(p.id, p);
    return m;
  }, [panels]);

  const panelMapRef = useRef(panelMap);
  panelMapRef.current = panelMap;

  const defaultSidebarKey = panels
    .filter((p) => p.defaultMinimized)
    .map((p) => `${p.defaultSidebarSide ?? 'right'}:${p.id}`)
    .join(',');

  const defaultSidebar = useMemo(() => {
    const left: string[] = [];
    const right: string[] = [];
    for (const p of panelMapRef.current.values()) {
      if (p.defaultMinimized) {
        if ((p.defaultSidebarSide ?? 'right') === 'left') {
          left.push(p.id);
        } else {
          right.push(p.id);
        }
      }
    }
    return { left, right };
  }, [defaultSidebarKey]);

  const [sidebar, setSidebar] = useState<{ left: string[]; right: string[] }>(
    defaultSidebar,
  );
  const sidebarRef = useRef(sidebar);
  sidebarRef.current = sidebar;

  const [activeDrawer, setActiveDrawer] = useState<{
    panelId: string;
    side: SidebarSide;
  } | null>(null);
  const [drawerWidth, setDrawerWidth] = useState(320);
  const drawerRef = useRef<HTMLDivElement | null>(null);

  const persistState = useCallback(
    (nextSidebar?: { left: string[]; right: string[] }) => {
      const api = apiRef.current;
      if (!api) return;
      try {
        const payload: PersistedWorkspaceState = {
          version: STORAGE_VERSION,
          dockview: api.toJSON(),
          sidebar: nextSidebar ?? sidebarRef.current,
        };
        window.localStorage.setItem(storageKey, JSON.stringify(payload));
      } catch {
        // Ignore quota/serialization errors
      }
    },
    [storageKey],
  );

  // Close transient sidebar drawer on outside click or Escape
  useEffect(() => {
    if (!activeDrawer) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (drawerRef.current?.contains(target)) return;
      if (target.closest('.dojo-sidebar-strip')) return;
      if (target.closest('.dojo-popover-menu')) return;
      if (target.closest('.dojo-picker-popup')) return;
      setActiveDrawer(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setActiveDrawer(null);
      }
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [activeDrawer]);

  const dockPanel = useCallback(
    (
      panelId: string,
      position?: {
        referencePanel?: string;
        direction?: 'left' | 'right' | 'above' | 'below' | 'within';
      },
    ) => {
      const api = apiRef.current;
      const def = panelMapRef.current.get(panelId);
      if (!api || !def) return;

      // Remove from sidebar if minimized
      const nextSidebar = {
        left: sidebarRef.current.left.filter((id) => id !== panelId),
        right: sidebarRef.current.right.filter((id) => id !== panelId),
      };
      setSidebar(nextSidebar);
      setActiveDrawer((cur) => (cur?.panelId === panelId ? null : cur));

      const existing = api.getPanel(panelId);
      if (existing) {
        existing.api.setActive();
        persistState(nextSidebar);
        onLayoutStateChangeRef.current?.();
        return;
      }

      const refPanel =
        position?.referencePanel && api.getPanel(position.referencePanel)
          ? position.referencePanel
          : api.getPanel('viewport')
            ? 'viewport'
            : api.panels[0]?.id;

      const fallbackDir =
        position?.direction ??
        ((def.defaultSidebarSide ?? 'right') === 'left' ? 'left' : 'right');

      api.addPanel({
        id: def.id,
        component: 'slot',
        title: def.title,
        position: refPanel
          ? { referencePanel: refPanel, direction: fallbackDir }
          : undefined,
      });

      persistState(nextSidebar);
      onLayoutStateChangeRef.current?.();
    },
    [persistState],
  );

  const minimizePanel = useCallback(
    (panelId: string, side?: SidebarSide) => {
      const api = apiRef.current;
      const def = panelMapRef.current.get(panelId);
      if (!api || !def) return;
      if (def.minimizable === false) return;

      const targetSide = side ?? def.defaultSidebarSide ?? 'right';
      const existing = api.getPanel(panelId);
      if (existing) {
        api.removePanel(existing);
      }

      const nextSidebar = {
        left: sidebarRef.current.left.filter((id) => id !== panelId),
        right: sidebarRef.current.right.filter((id) => id !== panelId),
      };
      nextSidebar[targetSide] = [...nextSidebar[targetSide], panelId];
      setSidebar(nextSidebar);
      persistState(nextSidebar);
      onLayoutStateChangeRef.current?.();
    },
    [persistState],
  );

  const closePanel = useCallback(
    (panelId: string) => {
      const api = apiRef.current;
      const nextSidebar = {
        left: sidebarRef.current.left.filter((id) => id !== panelId),
        right: sidebarRef.current.right.filter((id) => id !== panelId),
      };
      setSidebar(nextSidebar);
      setActiveDrawer((cur) => (cur?.panelId === panelId ? null : cur));
      const existing = api?.getPanel(panelId);
      if (api && existing) {
        api.removePanel(existing);
      }
      persistState(nextSidebar);
      onLayoutStateChangeRef.current?.();
    },
    [persistState],
  );

  const toggleFloatGroup = useCallback(
    (groupId: string) => {
      const api = apiRef.current;
      if (!api) return;
      const group = api.getGroup(groupId);
      if (!group) return;

      if (group.api.location.type === 'floating') {
        // Dock panels back into the first grid group
        const targetGroup = api.groups.find(
          (g) => g.id !== group.id && g.api.location.type === 'grid',
        );
        const groupPanels = [...group.panels];
        if (targetGroup) {
          for (const p of groupPanels) {
            p.api.moveTo({ group: targetGroup });
          }
        }
      } else {
        // Only float if there is at least one other group or let dockview handle it cleanly
        api.addFloatingGroup(group, {
          width: Math.min(560, Math.max(320, window.innerWidth * 0.4)),
          height: Math.min(420, Math.max(260, window.innerHeight * 0.48)),
          x: 64,
          y: 48,
        });
      }
      persistState();
    },
    [persistState],
  );

  const isGroupFloating = useCallback((groupId: string) => {
    const group = apiRef.current?.getGroup(groupId);
    return group?.api.location.type === 'floating';
  }, []);

  const resetLayout = useCallback(() => {
    const api = apiRef.current;
    if (!api) return;
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      // ignore
    }
    setActiveDrawer(null);
    api.clear();
    setSidebar(defaultSidebar);
    sidebarRef.current = defaultSidebar;
    buildDefaultRef.current(api);
    persistState(defaultSidebar);
    onLayoutStateChangeRef.current?.();
  }, [storageKey, defaultSidebar, persistState]);

  const listPanels = useCallback((): WindowPanelStatus[] => {
    const api = apiRef.current;
    const sb = sidebarRef.current;
    return panels.map((p) => {
      const inDock = Boolean(api?.getPanel(p.id));
      const inSidebar = sb.left.includes(p.id) || sb.right.includes(p.id);
      return {
        id: p.id,
        title: p.title,
        icon: p.icon,
        state: inDock ? 'docked' : inSidebar ? 'sidebar' : 'closed',
      };
    });
  }, [panels]);

  const togglePanel = useCallback(
    (panelId: string) => {
      const api = apiRef.current;
      const inDock = Boolean(api?.getPanel(panelId));
      if (inDock) {
        const def = panelMapRef.current.get(panelId);
        if (def?.closable === false) {
          api?.getPanel(panelId)?.api.setActive();
        } else {
          closePanel(panelId);
        }
      } else {
        dockPanel(panelId);
      }
    },
    [closePanel, dockPanel],
  );

  useImperativeHandle(
    ref,
    () => ({
      listPanels,
      togglePanel,
      dockPanel,
      minimizePanel,
      closePanel,
      resetLayout,
    }),
    [listPanels, togglePanel, dockPanel, minimizePanel, closePanel, resetLayout],
  );

  // Keep dockview component registry referentially stable so panels never remount
  const dockComponents = useMemo<
    Record<string, React.FunctionComponent<IDockviewPanelProps>>
  >(() => ({ slot: DockPanelSlot }), []);

  const handleReady = useCallback(
    (event: DockviewReadyEvent) => {
      const api = event.api;
      apiRef.current = api;

      let restored = false;
      try {
        const raw = window.localStorage.getItem(storageKey);
        if (raw) {
          const parsed = JSON.parse(raw) as PersistedWorkspaceState;
          if (parsed && parsed.version === STORAGE_VERSION && parsed.dockview) {
            api.fromJSON(parsed.dockview);
            // Verify all panel IDs still exist in panelMap and viewport is present
            const validIds = new Set(panelMapRef.current.keys());
            for (const p of [...api.panels]) {
              if (!validIds.has(p.id)) {
                api.removePanel(p);
              }
            }
            const cleanSidebar = {
              left: (parsed.sidebar?.left ?? []).filter(
                (id) => validIds.has(id) && !api.getPanel(id),
              ),
              right: (parsed.sidebar?.right ?? []).filter(
                (id) => validIds.has(id) && !api.getPanel(id),
              ),
            };
            if (api.getPanel('viewport')) {
              setSidebar(cleanSidebar);
              sidebarRef.current = cleanSidebar;
              restored = true;
            }
          }
        }
      } catch {
        restored = false;
      }

      if (!restored) {
        api.clear();
        setSidebar(defaultSidebar);
        sidebarRef.current = defaultSidebar;
        buildDefaultRef.current(api);
      }

      api.onDidLayoutChange(() => {
        persistState();
        onLayoutStateChangeRef.current?.();
      });

      onLayoutStateChangeRef.current?.();
    },
    [storageKey, defaultSidebar, persistState],
  );

  const startDrawerResize = useCallback(
    (side: SidebarSide, e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = drawerWidth;
      const onMove = (ev: PointerEvent) => {
        const dx = side === 'left' ? ev.clientX - startX : startX - ev.clientX;
        setDrawerWidth(Math.max(240, Math.min(620, startW + dx)));
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [drawerWidth],
  );

  const { openContextMenu } = useContextMenu();

  const runtimeCtx = useMemo<DockRuntimeContextValue>(
    () => ({
      panelMap,
      minimizePanel,
      closePanel,
      toggleFloatGroup,
      isGroupFloating,
      resetLayout,
    }),
    [
      panelMap,
      minimizePanel,
      closePanel,
      toggleFloatGroup,
      isGroupFloating,
      resetLayout,
    ],
  );

  const openSidebarTabMenu = useCallback(
    (
      e: React.MouseEvent,
      id: string,
      def: DockPanelDef,
      side: SidebarSide,
    ) => {
      const otherSide: SidebarSide = side === 'left' ? 'right' : 'left';
      const items: PopoverMenuItem[] = [
        {
          id: 'dock_panel',
          label: 'Dock in Layout',
          icon: <IconDockInLayout size={11} />,
          onSelect: () => dockPanel(id),
        },
        {
          id: 'move_sidebar',
          label:
            otherSide === 'left'
              ? 'Move to Left Sidebar'
              : 'Move to Right Sidebar',
          icon:
            otherSide === 'left' ? (
              <IconPinLeft size={11} />
            ) : (
              <IconPinRight size={11} />
            ),
          onSelect: () => minimizePanel(id, otherSide),
        },
      ];
      if (def.closable !== false) {
        items.push({
          id: 'close_sidebar_panel',
          label: 'Close Panel',
          icon: <IconClose size={10} />,
          onSelect: () => closePanel(id),
        });
      }
      openContextMenu(e, {
        sections: [
          { title: def.title, items },
          {
            title: 'Layout',
            items: [
              {
                id: 'reset_layout',
                label: 'Reset Layout',
                icon: <IconReset size={11} />,
                onSelect: resetLayout,
              },
            ],
          },
        ],
      });
    },
    [closePanel, dockPanel, minimizePanel, openContextMenu, resetLayout],
  );

  const activeDrawerDef = activeDrawer
    ? panelMap.get(activeDrawer.panelId)
    : undefined;

  return (
    <DockRuntimeContext.Provider value={runtimeCtx}>
      <div className="dojo-dock-workspace">
        {sidebar.left.length > 0 && (
          <div className="dojo-sidebar-strip left">
            {sidebar.left.map((id) => {
              const def = panelMap.get(id);
              if (!def) return null;
              const isOpen =
                activeDrawer?.side === 'left' && activeDrawer.panelId === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`dojo-sidebar-tab ${isOpen ? 'active' : ''}`}
                  onClick={() =>
                    setActiveDrawer((cur) =>
                      cur?.panelId === id ? null : { panelId: id, side: 'left' },
                    )
                  }
                  onContextMenu={(e) => openSidebarTabMenu(e, id, def, 'left')}
                >
                  {def.icon}
                  <span className="dojo-sidebar-tab-label">{def.title}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="dojo-dock-host">
          <DockviewReact
            theme={DOJO_DOCK_THEME}
            components={dockComponents}
            defaultTabComponent={DojoDockTab}
            rightHeaderActionsComponent={DojoHeaderActions}
            floatingGroupBounds="boundedWithinViewport"
            onReady={handleReady}
          />
        </div>

        {sidebar.right.length > 0 && (
          <div className="dojo-sidebar-strip right">
            {sidebar.right.map((id) => {
              const def = panelMap.get(id);
              if (!def) return null;
              const isOpen =
                activeDrawer?.side === 'right' && activeDrawer.panelId === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`dojo-sidebar-tab ${isOpen ? 'active' : ''}`}
                  onClick={() =>
                    setActiveDrawer((cur) =>
                      cur?.panelId === id
                        ? null
                        : { panelId: id, side: 'right' },
                    )
                  }
                  onContextMenu={(e) => openSidebarTabMenu(e, id, def, 'right')}
                >
                  {def.icon}
                  <span className="dojo-sidebar-tab-label">{def.title}</span>
                </button>
              );
            })}
          </div>
        )}

        {activeDrawer && activeDrawerDef && (
          <div
            ref={drawerRef}
            className={`dojo-transient-drawer ${activeDrawer.side}`}
            style={{ width: drawerWidth }}
          >
            <div className="dojo-drawer-header">
              <span className="dojo-drawer-title">
                {activeDrawerDef.icon}
                <span>{activeDrawerDef.title}</span>
              </span>
              <div className="dojo-drawer-actions">
                <RichTooltip simpleText="Dock in Layout">
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={() => dockPanel(activeDrawerDef.id)}
                  >
                    <IconDockInLayout size={12} />
                  </button>
                </RichTooltip>
                <RichTooltip simpleText="Hide Drawer">
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={() => setActiveDrawer(null)}
                  >
                    <IconClose size={11} />
                  </button>
                </RichTooltip>
              </div>
            </div>
            <div className="dojo-drawer-body">{activeDrawerDef.render()}</div>
            <div
              className="dojo-drawer-resizer"
              onPointerDown={(e) => startDrawerResize(activeDrawer.side, e)}
            />
          </div>
        )}
      </div>
    </DockRuntimeContext.Provider>
  );
});
