import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  DockviewReact,
  DockviewDefaultTab,
  type IDockviewPanelHeaderProps,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
} from 'dockview-react';
import { IconDockInLayout, IconFloatWindow } from '../icons/DojoIcons';
import { ReferenceViewer } from './ReferenceViewer';
import type { AssetCatalog } from '../../engine/assets/DojoAssetManager';
import { DOJO_DOCK_THEME } from '../dock/DojoDockWorkspace';

const Stage = createContext<React.ReactNode>(null);
interface ViewerProps {
  request: { path: string; seq: number } | null;
  catalog: AssetCatalog;
  openLocation: (path: string, entityId?: string) => void;
}
const ViewerContext = createContext<ViewerProps | null>(null);
const stageId = 'editor-stage',
  viewerId = 'reference-viewer';
function floating(api: DockviewApi) {
  const width = Math.min(900, Math.round(api.width * 0.9)),
    height = Math.min(600, Math.round(api.height * 0.88));
  return {
    width,
    height,
    x: Math.max(0, (api.width - width) / 2),
    y: Math.max(0, (api.height - height) / 2),
  };
}
function EditorStage() {
  return <div className="dojo-main-stage ref-editor-stage">{useContext(Stage)}</div>;
}
function ViewerPanel({ api, containerApi }: IDockviewPanelProps) {
  const context = useContext(ViewerContext)!;
  const [visible, setVisible] = useState(api.isVisible);
  const [isFloating, setFloat] = useState(api.location.type === 'floating');
  useEffect(() => {
    const v = api.onDidVisibilityChange((e) => setVisible(e.isVisible));
    const l = api.onDidLocationChange(() => setFloat(api.location.type === 'floating'));
    return () => {
      v.dispose();
      l.dispose();
    };
  }, [api]);
  const dock = () => {
    const stage = containerApi.getPanel(stageId);
    if (!stage) return;
    if (isFloating) api.moveTo({ group: stage.group, position: 'right' });
    else containerApi.addFloatingGroup(containerApi.getPanel(viewerId)!, floating(containerApi));
  };
  return (
    <ReferenceViewer
      {...context}
      visible={visible}
      dockButton={
        <button
          type="button"
          className="dojo-icon-btn"
          onClick={dock}
          title={isFloating ? 'Dock viewer' : 'Float viewer'}
        >
          {isFloating ? <IconDockInLayout /> : <IconFloatWindow />}
        </button>
      }
    />
  );
}
const components = { stage: EditorStage, viewer: ViewerPanel };
function ToolTab(props: IDockviewPanelHeaderProps) {
  return (
    <DockviewDefaultTab {...props} data-reference-viewer-tab={props.api.id === viewerId || undefined}
      hideClose={props.api.id === stageId} />
  );
}
/** One application-wide tool, outside all kept-alive asset editor layouts and the Content Drawer. */
export function ReferenceWorkspace({
  children,
  ...viewer
}: ViewerProps & { children: React.ReactNode }) {
  const ref = useRef<DockviewApi>();
  const ready = useCallback(({ api }: DockviewReadyEvent) => {
    ref.current = api;
    const panel = api.addPanel({
      id: stageId,
      component: 'stage',
      title: 'Editors',
      renderer: 'always',
    });
    panel.group.header.hidden = true;
    // If the viewer is dropped as a tab, reveal the header so both panels remain reachable.
    const sync = () => {
      panel.group.header.hidden = panel.group.panels.length === 1;
    };
    api.onDidLayoutChange(sync);
  }, []);
  useEffect(() => {
    const api = ref.current;
    if (!api || !viewer.request) return;
    const panel =
      api.getPanel(viewerId) ??
      api.addPanel({
        id: viewerId,
        component: 'viewer',
        title: 'Reference Viewer',
        floating: floating(api),
      });
    panel.api.setActive();
    api.focus();
  }, [viewer.request]);
  if (!import.meta.env.DEV) return <>{children}</>;
  return (
    <ViewerContext.Provider value={viewer}>
      <Stage.Provider value={children}>
        <DockviewReact
          theme={DOJO_DOCK_THEME}
          className="ref-workspace"
          components={components}
          defaultTabComponent={ToolTab}
          onReady={ready}
          floatingGroupBounds="boundedWithinViewport"
        />
      </Stage.Provider>
    </ViewerContext.Provider>
  );
}
