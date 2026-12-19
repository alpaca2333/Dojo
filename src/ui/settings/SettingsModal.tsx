import React, { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import type { AssetEntry } from '../../engine/assets/DojoAssetManager';
import {
  DEFAULT_DEBUG_FLAGS,
  type DebugFlags,
  type DojoEngine,
  type EngineSnapshot,
} from '../../engine/DojoEngine';
import { useEngineSelector } from '../../engine/useEngineSelector';
import { effectiveRenderFeatures } from '../../engine/render/RenderFeatures';
import { OPEN_RENDER_PERFORMANCE, renderPerformance } from '../../engine/render/RenderPerformance';
import {
  DEFAULT_DAMAGE_TEXT_STYLE,
  type DamageTextStylePatch,
} from '../../engine/runtime/RuntimeProtocol';
import { wgslShaderCache } from '../../engine/runtime/WgslShaderCache';
import {
  DEFAULT_EDITOR_PREFERENCES,
  editorPreferences,
} from '../../engine/settings/EditorPreferencesStore';
import {
  DEFAULT_PROJECT_RENDER_SETTINGS,
  DEFAULT_PROJECT_SETTINGS,
  type ProjectRenderSettings,
  projectSettings,
} from '../../engine/settings/ProjectSettingsStore';
import {
  IconActivity,
  IconCode,
  IconEye,
  IconFolder,
  IconReset,
  IconScene,
  IconSliders,
  IconSparkles,
  IconSun,
  IconWorld,
} from '../icons/DojoIcons';
import {
  BoolToggle,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SegmentedControl,
  SelectField,
  SpinBox,
  TelemetryValue,
} from '../inspector';
import { Modal } from '../primitives/Modal';

export type SettingsMode = 'editor' | 'project';

type EditorSectionId = 'all' | 'viewport' | 'code' | 'browser' | 'workspace';
type ProjectSectionId = 'all' | 'startup' | 'combat_hud' | 'rendering';

export interface SettingsModalProps {
  mode: SettingsMode | null;
  engine: DojoEngine | null;
  scenes: readonly AssetEntry[];
  isPieActive: boolean;
  onModeChange: (mode: SettingsMode) => void;
  onClose: () => void;
  onResetActiveLayout: () => void;
  onResetAllLayouts: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

const selectDebugFlags = (snap: EngineSnapshot): DebugFlags => snap.debugFlags;

function rgbaToHex(rgba: number): string {
  const r = (rgba >>> 24) & 0xff;
  const g = (rgba >>> 16) & 0xff;
  const b = (rgba >>> 8) & 0xff;
  const h = (n: number) => n.toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function rgbaAlpha(rgba: number): number {
  return rgba & 0xff;
}

function hexAndAlphaToRgba(hex: string, alpha: number): number {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) || 0;
  const g = parseInt(clean.slice(2, 4), 16) || 0;
  const b = parseInt(clean.slice(4, 6), 16) || 0;
  const a = Math.max(0, Math.min(255, Math.round(alpha)));
  return (((r & 0xff) << 24) | ((g & 0xff) << 16) | ((b & 0xff) << 8) | (a & 0xff)) >>> 0;
}

const DEBUG_FLAG_ITEMS: ReadonlyArray<{
  key: keyof DebugFlags;
  label: string;
  description: string;
  group: 'viewport' | 'motion';
}> = [
  { key: 'showMesh', label: 'Show Mesh', description: 'Render character and scene meshes in preview and debug viewports.', group: 'viewport' },
  { key: 'showSkeleton', label: 'Show Skeleton', description: 'Draw skeletal bone hierarchy overlay.', group: 'viewport' },
  { key: 'showJointAxes', label: 'Show Joint Axes', description: 'Draw local RGB axes at skeleton joints.', group: 'viewport' },
  { key: 'showSockets', label: 'Show Sockets', description: 'Draw attached bone socket markers.', group: 'viewport' },
  { key: 'showCapsule', label: 'Show Physics Capsule', description: 'Draw character controller capsule collider.', group: 'viewport' },
  { key: 'showRootMotionTrail', label: 'Root Motion Trail', description: 'Visualize recent character root motion history.', group: 'viewport' },
  { key: 'showRootTrajectory', label: 'Root Trajectory', description: 'Draw root motion trajectory preview in Animation Editor.', group: 'viewport' },
  { key: 'showIKRays', label: 'IK Foot Rays', description: 'Draw ground raycast probes used by foot IK.', group: 'viewport' },
  { key: 'showFootLockDebug', label: 'Foot Lock Debug', description: 'Highlight foot-locking constraints during locomotion.', group: 'viewport' },
  { key: 'showMMTrajectory', label: 'Predicted Trajectory', description: 'Draw Motion Matching predicted root trajectory.', group: 'motion' },
  { key: 'showMMPoseFeatures', label: 'Pose Feature Points', description: 'Draw matched bone feature points and velocities.', group: 'motion' },
  { key: 'showMMChooserDebug', label: 'Chooser Debug Overlay', description: 'Show Motion Matching chooser overlay in Play mode.', group: 'motion' },
  { key: 'showMMSpeedGraph', label: 'Speed Graph', description: 'Show horizontal speed diagnostic graph.', group: 'motion' },
  { key: 'showMMBlockTransition', label: 'Block Transition Debug', description: 'Visualize Motion Matching transition block states.', group: 'motion' },
];

const EDITOR_NAV_ITEMS: ReadonlyArray<{
  id: EditorSectionId;
  label: string;
  icon: React.ReactNode;
}> = [
  { id: 'all', label: 'All Settings', icon: <IconSliders size={12} /> },
  { id: 'viewport', label: 'Viewport & Camera', icon: <IconEye size={12} /> },
  { id: 'code', label: 'Code Editor', icon: <IconCode size={12} /> },
  { id: 'browser', label: 'Content Browser', icon: <IconFolder size={12} /> },
  { id: 'workspace', label: 'Workspace & Cache', icon: <IconActivity size={12} /> },
];

const PROJECT_NAV_ITEMS: ReadonlyArray<{
  id: ProjectSectionId;
  label: string;
  icon: React.ReactNode;
}> = [
  { id: 'all', label: 'All Settings', icon: <IconWorld size={12} /> },
  { id: 'startup', label: 'Maps & Startup', icon: <IconScene size={12} /> },
  { id: 'combat_hud', label: 'Combat & HUD', icon: <IconSparkles size={12} /> },
  { id: 'rendering', label: 'Rendering', icon: <IconSun size={12} /> },
];

const EditorPreferencesContent = memo(function EditorPreferencesContent({
  section,
  engine,
  onClose,
  onResetActiveLayout,
  onResetAllLayouts,
  onToast,
}: {
  section: EditorSectionId;
  engine: DojoEngine | null;
  onClose: () => void;
  onResetActiveLayout: () => void;
  onResetAllLayouts: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const prefs = useSyncExternalStore(editorPreferences.subscribe, editorPreferences.get);
  const debugFlags = useEngineSelector(engine, selectDebugFlags) ?? DEFAULT_DEBUG_FLAGS;
  const [cacheClearing, setCacheClearing] = useState(false);
  const [cacheRev, setCacheRev] = useState(0);

  const cacheStats = useMemo(() => {
    void cacheRev;
    return wgslShaderCache.getStatsSummary();
  }, [cacheRev]);

  const show = (id: EditorSectionId) => section === 'all' || section === id;

  const handleGizmoSpace = useCallback(
    (space: 'world' | 'local') => {
      editorPreferences.update({ defaultGizmoSpace: space });
      engine?.setGizmoSpace(space);
    },
    [engine],
  );

  const handleGizmoSnap = useCallback(
    (enabled: boolean) => {
      editorPreferences.update({ defaultGizmoSnap: enabled });
      engine?.setGizmoSnap(enabled);
    },
    [engine],
  );

  const handleClearShaderCache = useCallback(async () => {
    setCacheClearing(true);
    try {
      const ok = await wgslShaderCache.clearLocalCache();
      setCacheRev((v) => v + 1);
      onToast(
        ok
          ? 'Cleared local IndexedDB WGSL shader cache.'
          : 'IndexedDB shader cache is unavailable in this browser.',
        ok ? 'success' : 'info',
      );
    } finally {
      setCacheClearing(false);
    }
  }, [onToast]);

  const handleOpenRenderPerf = useCallback(() => {
    onClose();
    window.dispatchEvent(new Event(OPEN_RENDER_PERFORMANCE));
  }, [onClose]);

  const totalShaderLookups = cacheStats.hits + cacheStats.misses;
  const hitRateText =
    totalShaderLookups > 0
      ? `${cacheStats.hits}/${totalShaderLookups} (${Math.round((cacheStats.hits / totalShaderLookups) * 100)}%)`
      : `${cacheStats.knownCount} cached`;

  return (
    <PropertyInspector
      searchable
      defaultKeyWidthPct={44}
      header={
        <div className="dojo-settings-pane-header">
          <div>
            <div className="dojo-settings-pane-title">Editor Preferences</div>
            <div className="dojo-settings-pane-sub">
              Workstation-local settings saved in this browser. Never modifies project assets.
            </div>
          </div>
          <button
            type="button"
            className="dojo-btn subtle"
            onClick={() => {
              editorPreferences.reset();
              engine?.setGizmoSpace(DEFAULT_EDITOR_PREFERENCES.defaultGizmoSpace);
              engine?.setGizmoSnap(DEFAULT_EDITOR_PREFERENCES.defaultGizmoSnap);
              onToast('Restored default Editor Preferences.', 'info');
            }}
          >
            <IconReset size={11} />
            <span>Reset All</span>
          </button>
        </div>
      }
    >
      {show('viewport') && (
        <>
          <PropertyCategory title="Viewport Camera" defaultOpen>
            <PropertyRow
              label="Look & Orbit Sensitivity"
              fieldPath="editor.viewport.lookSensitivity"
              description="Multiplier applied to right-drag look and orbit camera rotation."
              defaultValueText="1.00×"
              isModified={prefs.lookSensitivity !== DEFAULT_EDITOR_PREFERENCES.lookSensitivity}
              onReset={() =>
                editorPreferences.update({
                  lookSensitivity: DEFAULT_EDITOR_PREFERENCES.lookSensitivity,
                })
              }
            >
              <SpinBox
                value={prefs.lookSensitivity}
                min={0.25}
                max={3.0}
                step={0.05}
                precision={2}
                unit="×"
                onChange={(lookSensitivity) => editorPreferences.update({ lookSensitivity })}
              />
            </PropertyRow>

            <PropertyRow
              label="Invert Vertical Look (Y)"
              fieldPath="editor.viewport.invertLookY"
              description="Invert vertical pitch axis during viewport camera look and orbit."
              defaultValueText="Off"
              isModified={prefs.invertLookY !== DEFAULT_EDITOR_PREFERENCES.invertLookY}
              onReset={() =>
                editorPreferences.update({
                  invertLookY: DEFAULT_EDITOR_PREFERENCES.invertLookY,
                })
              }
            >
              <BoolToggle
                checked={prefs.invertLookY}
                onChange={(invertLookY) => editorPreferences.update({ invertLookY })}
              />
            </PropertyRow>

            <PropertyRow
              label="Wheel Zoom Speed"
              fieldPath="editor.viewport.zoomSpeed"
              description="Multiplier applied to mouse wheel and trackpad zoom in 3D viewports."
              defaultValueText="1.00×"
              isModified={prefs.zoomSpeed !== DEFAULT_EDITOR_PREFERENCES.zoomSpeed}
              onReset={() =>
                editorPreferences.update({
                  zoomSpeed: DEFAULT_EDITOR_PREFERENCES.zoomSpeed,
                })
              }
            >
              <SpinBox
                value={prefs.zoomSpeed}
                min={0.25}
                max={3.0}
                step={0.05}
                precision={2}
                unit="×"
                onChange={(zoomSpeed) => editorPreferences.update({ zoomSpeed })}
              />
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory title="Transform Gizmo Defaults" defaultOpen>
            <PropertyRow
              label="Coordinate Space"
              fieldPath="editor.gizmo.defaultSpace"
              description="Default transform gizmo coordinate space applied when opening scenes."
              defaultValueText="World"
              isModified={
                prefs.defaultGizmoSpace !== DEFAULT_EDITOR_PREFERENCES.defaultGizmoSpace
              }
              onReset={() => handleGizmoSpace(DEFAULT_EDITOR_PREFERENCES.defaultGizmoSpace)}
            >
              <SegmentedControl
                value={prefs.defaultGizmoSpace}
                options={[
                  { value: 'world', label: 'World' },
                  { value: 'local', label: 'Local' },
                ]}
                onChange={handleGizmoSpace}
              />
            </PropertyRow>

            <PropertyRow
              label="Enable Snap by Default"
              fieldPath="editor.gizmo.defaultSnap"
              description="Enable grid and angle snapping for transform gizmos on startup."
              defaultValueText="Off"
              isModified={
                prefs.defaultGizmoSnap !== DEFAULT_EDITOR_PREFERENCES.defaultGizmoSnap
              }
              onReset={() => handleGizmoSnap(DEFAULT_EDITOR_PREFERENCES.defaultGizmoSnap)}
            >
              <BoolToggle
                checked={prefs.defaultGizmoSnap}
                onChange={handleGizmoSnap}
              />
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory
            title="Viewport Debug Overlays"
            defaultOpen={section === 'viewport'}
            actions={
              engine ? (
                <button
                  type="button"
                  className="dojo-btn subtle compact"
                  onClick={() => engine.resetDebugFlags()}
                >
                  Reset Flags
                </button>
              ) : undefined
            }
          >
            {DEBUG_FLAG_ITEMS.map((item) => {
              const value = debugFlags[item.key];
              const def = DEFAULT_DEBUG_FLAGS[item.key];
              return (
                <PropertyRow
                  key={item.key}
                  label={item.label}
                  fieldPath={`editor.debug.${item.key}`}
                  description={item.description}
                  defaultValueText={def ? 'On' : 'Off'}
                  isModified={value !== def}
                  onReset={() => engine?.setDebugFlags({ [item.key]: def })}
                >
                  <BoolToggle
                    checked={value}
                    disabled={!engine}
                    onChange={(checked) => engine?.setDebugFlags({ [item.key]: checked })}
                  />
                </PropertyRow>
              );
            })}
          </PropertyCategory>
        </>
      )}

      {show('code') && (
        <PropertyCategory title="Code Editor" defaultOpen>
          <PropertyRow
            label="Font Size"
            fieldPath="editor.code.fontSizePx"
            description="Monospace font size used in TypeScript, WESL, and JSON editors."
            defaultValueText="11 px"
            isModified={prefs.codeFontSizePx !== DEFAULT_EDITOR_PREFERENCES.codeFontSizePx}
            onReset={() =>
              editorPreferences.update({
                codeFontSizePx: DEFAULT_EDITOR_PREFERENCES.codeFontSizePx,
              })
            }
          >
            <SpinBox
              value={prefs.codeFontSizePx}
              min={10}
              max={20}
              step={1}
              precision={0}
              unit="px"
              onChange={(codeFontSizePx) => editorPreferences.update({ codeFontSizePx })}
            />
          </PropertyRow>

          <PropertyRow
            label="Word Wrap"
            fieldPath="editor.code.wordWrap"
            description="Wrap long lines inside the TypeScript script editor instead of horizontal scrolling."
            defaultValueText="Off"
            isModified={prefs.codeWordWrap !== DEFAULT_EDITOR_PREFERENCES.codeWordWrap}
            onReset={() =>
              editorPreferences.update({
                codeWordWrap: DEFAULT_EDITOR_PREFERENCES.codeWordWrap,
              })
            }
          >
            <BoolToggle
              checked={prefs.codeWordWrap}
              onChange={(codeWordWrap) => editorPreferences.update({ codeWordWrap })}
            />
          </PropertyRow>

          <PropertyRow
            label="Tab Size"
            fieldPath="editor.code.tabSize"
            description="Visual width of tab characters in spaces."
            defaultValueText="2 Spaces"
            isModified={prefs.codeTabSize !== DEFAULT_EDITOR_PREFERENCES.codeTabSize}
            onReset={() =>
              editorPreferences.update({
                codeTabSize: DEFAULT_EDITOR_PREFERENCES.codeTabSize,
              })
            }
          >
            <SegmentedControl
              value={String(prefs.codeTabSize)}
              options={[
                { value: '2', label: '2 Spaces' },
                { value: '4', label: '4 Spaces' },
              ]}
              onChange={(v) => editorPreferences.update({ codeTabSize: v === '4' ? 4 : 2 })}
            />
          </PropertyRow>
        </PropertyCategory>
      )}

      {show('browser') && (
        <PropertyCategory title="Content Browser" defaultOpen>
          <PropertyRow
            label="Thumbnail Zoom"
            fieldPath="editor.contentBrowser.zoom"
            description="Tile density from compact list (0) to large preview tiles (100). Synced live with the Content Browser slider."
            defaultValueText="50%"
            isModified={
              prefs.assetBrowserZoom !== DEFAULT_EDITOR_PREFERENCES.assetBrowserZoom
            }
            onReset={() =>
              editorPreferences.update({
                assetBrowserZoom: DEFAULT_EDITOR_PREFERENCES.assetBrowserZoom,
              })
            }
          >
            <SpinBox
              value={prefs.assetBrowserZoom}
              min={0}
              max={100}
              step={2}
              precision={0}
              unit="%"
              onChange={(assetBrowserZoom) => editorPreferences.update({ assetBrowserZoom })}
            />
          </PropertyRow>
        </PropertyCategory>
      )}

      {show('workspace') && (
        <>
          <PropertyCategory title="Shader Cache (WESL → WGSL)" defaultOpen>
            <PropertyRow
              label="Session Hit Rate"
              fieldPath="editor.cache.wgslStats"
              description="Compiled WGSL modules reused from IndexedDB and dev disk cache during startup."
              readonly
            >
              <TelemetryValue
                value={hitRateText}
                tone={cacheStats.hits > 0 ? 'green' : 'muted'}
              />
            </PropertyRow>

            <PropertyRow
              label="Local Browser Cache"
              fieldPath="editor.cache.clearWgsl"
              description="Clear cached WGSL modules stored in browser IndexedDB. Shaders will recompile on next reload."
            >
              <div className="dojo-settings-inline-actions">
                <button
                  type="button"
                  className="dojo-btn subtle compact"
                  disabled={cacheClearing}
                  onClick={() => void handleClearShaderCache()}
                >
                  {cacheClearing ? 'Clearing…' : 'Clear Local Shader Cache'}
                </button>
              </div>
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory title="Workspace Layouts & Diagnostics" defaultOpen>
            <PropertyRow
              label="Dock Layouts"
              fieldPath="editor.workspace.layouts"
              description="Reset panel splits and visibility for the current tab or across all saved editor workspaces."
            >
              <div className="dojo-settings-inline-actions">
                <button
                  type="button"
                  className="dojo-btn subtle compact"
                  onClick={() => {
                    onResetActiveLayout();
                    onToast('Reset layout for active tab.', 'info');
                  }}
                >
                  Reset Active Tab
                </button>
                <button
                  type="button"
                  className="dojo-btn subtle compact"
                  onClick={onResetAllLayouts}
                >
                  Reset All Layouts
                </button>
              </div>
            </PropertyRow>

            <PropertyRow
              label="Performance Profiler"
              fieldPath="editor.workspace.renderPerformance"
              description="Open the Rendering Performance dock panel for live frame timings, Bevy flamegraphs, and temporary diagnostics."
            >
              <div className="dojo-settings-inline-actions">
                <button
                  type="button"
                  className="dojo-btn subtle compact"
                  onClick={handleOpenRenderPerf}
                >
                  Open Rendering Performance
                </button>
              </div>
            </PropertyRow>
          </PropertyCategory>
        </>
      )}
    </PropertyInspector>
  );
});

const ProjectSettingsContent = memo(function ProjectSettingsContent({
  section,
  engine,
  scenes,
  isPieActive,
  onToast,
}: {
  section: ProjectSectionId;
  engine: DojoEngine | null;
  scenes: readonly AssetEntry[];
  isPieActive: boolean;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const settings = useSyncExternalStore(projectSettings.subscribe, projectSettings.get);
  const liveDamageStyle = useSyncExternalStore(
    engine ? engine.subscribeDamageTextStyle : projectSettings.subscribe,
    engine ? engine.getDamageTextStyle : () => projectSettings.get().damageText,
  );
  const renderFeatState = useSyncExternalStore(
    renderPerformance.subscribeFeatures,
    renderPerformance.getFeatures,
  );

  const show = (id: ProjectSectionId) => section === 'all' || section === id;

  const sceneOptions = useMemo(() => {
    const opts = scenes.map((s) => ({ value: s.path, label: s.path }));
    if (!opts.some((o) => o.value === settings.defaultScenePath)) {
      opts.unshift({ value: settings.defaultScenePath, label: settings.defaultScenePath });
    }
    return opts;
  }, [scenes, settings.defaultScenePath]);

  const updateDamageStyle = useCallback(
    (patch: DamageTextStylePatch) => {
      const next = projectSettings.setDamageText(patch);
      engine?.setDamageTextStyle(next);
    },
    [engine],
  );

  const resetDamageStyle = useCallback(() => {
    const next = projectSettings.resetDamageText();
    engine?.setDamageTextStyle(next);
    onToast('Restored default Floating Damage Numbers style.', 'info');
  }, [engine, onToast]);

  const handleTestBurst = useCallback(() => {
    if (!engine || !isPieActive) return;
    const snap = engine.getSnapshot();
    const [px, py, pz] = snap.position;
    const samples: Array<{ val: number; rgba: number; scale: number; flags: number }> = [
      { val: 248, rgba: 0xffffffff, scale: 1.0, flags: 0 },
      { val: 312, rgba: 0xffd25aff, scale: 1.05, flags: 0 },
      { val: 685, rgba: 0x62e3ffff, scale: 1.1, flags: 0 },
      { val: 1420, rgba: 0xff5a66ff, scale: 1.32, flags: 4 },
      { val: 185, rgba: 0xffffffff, scale: 0.96, flags: 0 },
      { val: 940, rgba: 0xff9848ff, scale: 1.18, flags: 0 },
      { val: 1998, rgba: 0xff5a66ff, scale: 1.38, flags: 4 },
      { val: 420, rgba: 0x52f28eff, scale: 1.04, flags: 1 },
    ];
    for (const sample of samples) {
      engine.spawnDamageNumber(
        sample.val,
        px,
        py + 1.55,
        pz,
        sample.rgba,
        0,
        sample.scale,
        sample.flags,
        0.95,
      );
    }
    engine.flushDamageNumbers();
  }, [engine, isPieActive]);

  const updateRendering = useCallback((patch: Partial<ProjectRenderSettings>) => {
    const next = projectSettings.setRendering(patch);
    renderPerformance.setFeatures(next);
  }, []);

  const resetRendering = useCallback(() => {
    const next = projectSettings.resetRendering();
    renderPerformance.setFeatures(next);
    onToast('Restored default Project Rendering settings.', 'info');
  }, [onToast]);

  const renderReq = renderFeatState.requested;
  const renderEffective = effectiveRenderFeatures(renderReq);
  const aaMode = renderReq.msaa ? 'msaa' : renderReq.fxaa ? 'fxaa' : 'off';
  const outlineHex = rgbaToHex(liveDamageStyle.defaultOutlineRgba);
  const outlineAlphaPct = Math.round((rgbaAlpha(liveDamageStyle.defaultOutlineRgba) / 255) * 100);

  return (
    <PropertyInspector
      searchable
      defaultKeyWidthPct={44}
      header={
        <div className="dojo-settings-pane-header">
          <div>
            <div className="dojo-settings-pane-title">Project Settings</div>
            <div className="dojo-settings-pane-sub">
              Game, HUD, startup scene, and default rendering pipeline configuration.
            </div>
          </div>
          <button
            type="button"
            className="dojo-btn subtle"
            onClick={() => {
              projectSettings.resetAll();
              engine?.setDamageTextStyle({ ...DEFAULT_DAMAGE_TEXT_STYLE });
              renderPerformance.setFeatures({ ...DEFAULT_PROJECT_RENDER_SETTINGS });
              onToast('Restored all Project Settings to defaults.', 'info');
            }}
          >
            <IconReset size={11} />
            <span>Reset All</span>
          </button>
        </div>
      }
    >
      {show('startup') && (
        <PropertyCategory title="Maps & Startup" defaultOpen>
          <PropertyRow
            label="Default Startup Scene"
            fieldPath="project.maps.defaultStartupScene"
            description="Scene automatically opened when launching Dojo Studio."
            defaultValueText={DEFAULT_PROJECT_SETTINGS.defaultScenePath}
            isModified={
              settings.defaultScenePath !== DEFAULT_PROJECT_SETTINGS.defaultScenePath
            }
            onReset={() =>
              projectSettings.setDefaultScenePath(DEFAULT_PROJECT_SETTINGS.defaultScenePath)
            }
          >
            <SelectField
              value={settings.defaultScenePath}
              options={sceneOptions}
              onChange={(v) => projectSettings.setDefaultScenePath(v)}
            />
          </PropertyRow>
        </PropertyCategory>
      )}

      {show('combat_hud') && (
        <PropertyCategory
          title="Floating Damage Numbers"
          defaultOpen
          actions={
            <div className="dojo-settings-cat-actions">
              <button
                type="button"
                className="dojo-btn subtle compact"
                onClick={resetDamageStyle}
              >
                Reset
              </button>
              <button
                type="button"
                className="dojo-btn primary compact"
                disabled={!isPieActive}
                title={
                  isPieActive
                    ? 'Spawn 8 sample floating damage/heal numbers in the active Play session'
                    : 'Enter Play mode (PIE) to preview a test burst in the viewport'
                }
                onClick={handleTestBurst}
              >
                Spawn Test Burst
              </button>
            </div>
          }
        >
          <PropertyRow
            label="Font Size"
            fieldPath="project.combatHud.damageText.fontSizePx"
            description="Base glyph height in logical pixels at 1.0× scale."
            defaultValueText={`${DEFAULT_DAMAGE_TEXT_STYLE.fontSizePx} px`}
            searchKeywords="damage numbers floating combat text size"
            isModified={liveDamageStyle.fontSizePx !== DEFAULT_DAMAGE_TEXT_STYLE.fontSizePx}
            onReset={() =>
              updateDamageStyle({ fontSizePx: DEFAULT_DAMAGE_TEXT_STYLE.fontSizePx })
            }
          >
            <SpinBox
              value={liveDamageStyle.fontSizePx}
              min={12}
              max={128}
              step={1}
              precision={0}
              unit="px"
              onChange={(fontSizePx) => updateDamageStyle({ fontSizePx })}
            />
          </PropertyRow>

          <PropertyRow
            label="Font Weight"
            fieldPath="project.combatHud.damageText.fontWeight"
            description="SDF contour weight offset (negative = thinner strokes, positive = bolder)."
            defaultValueText="0.000"
            searchKeywords="damage numbers bold stroke thickness sdf"
            isModified={
              Math.abs(liveDamageStyle.fontWeight - DEFAULT_DAMAGE_TEXT_STYLE.fontWeight) > 1e-4
            }
            onReset={() =>
              updateDamageStyle({ fontWeight: DEFAULT_DAMAGE_TEXT_STYLE.fontWeight })
            }
          >
            <SpinBox
              value={liveDamageStyle.fontWeight}
              min={-0.09}
              max={0.09}
              step={0.005}
              precision={3}
              onChange={(fontWeight) => updateDamageStyle({ fontWeight })}
            />
          </PropertyRow>

          <PropertyRow
            label="Italic Shear"
            fieldPath="project.combatHud.damageText.italicShear"
            description="Additional horizontal slant applied on top of the baked bold-italic SDF atlas."
            defaultValueText="0.00"
            searchKeywords="damage numbers slant skew italic"
            isModified={
              Math.abs(liveDamageStyle.italicShear - DEFAULT_DAMAGE_TEXT_STYLE.italicShear) > 1e-4
            }
            onReset={() =>
              updateDamageStyle({ italicShear: DEFAULT_DAMAGE_TEXT_STYLE.italicShear })
            }
          >
            <SpinBox
              value={liveDamageStyle.italicShear}
              min={-0.35}
              max={0.45}
              step={0.02}
              precision={2}
              onChange={(italicShear) => updateDamageStyle({ italicShear })}
            />
          </PropertyRow>

          <PropertyRow
            label="Outline Width"
            fieldPath="project.combatHud.damageText.outlineWidth"
            description="Uniform SDF stroke width around each digit (0 disables outline)."
            defaultValueText={DEFAULT_DAMAGE_TEXT_STYLE.outlineWidth.toFixed(3)}
            searchKeywords="damage numbers stroke border outline"
            isModified={
              Math.abs(liveDamageStyle.outlineWidth - DEFAULT_DAMAGE_TEXT_STYLE.outlineWidth) >
              1e-4
            }
            onReset={() =>
              updateDamageStyle({ outlineWidth: DEFAULT_DAMAGE_TEXT_STYLE.outlineWidth })
            }
          >
            <SpinBox
              value={liveDamageStyle.outlineWidth}
              min={0}
              max={0.28}
              step={0.005}
              precision={3}
              onChange={(outlineWidth) => updateDamageStyle({ outlineWidth })}
            />
          </PropertyRow>

          <PropertyRow
            label="Default Outline Color"
            fieldPath="project.combatHud.damageText.defaultOutlineRgba"
            description="Default stroke color and opacity used when a hit event does not pass a custom outline color."
            defaultValueText="#0A0A0F (95%)"
            searchKeywords="damage numbers outline color alpha stroke"
            isModified={
              liveDamageStyle.defaultOutlineRgba !== DEFAULT_DAMAGE_TEXT_STYLE.defaultOutlineRgba
            }
            onReset={() =>
              updateDamageStyle({
                defaultOutlineRgba: DEFAULT_DAMAGE_TEXT_STYLE.defaultOutlineRgba,
              })
            }
          >
            <div className="dojo-settings-color-row">
              <input
                type="color"
                aria-label="Default Outline Color"
                className="dojo-settings-color-swatch"
                value={outlineHex}
                onChange={(e) =>
                  updateDamageStyle({
                    defaultOutlineRgba: hexAndAlphaToRgba(
                      e.target.value,
                      rgbaAlpha(liveDamageStyle.defaultOutlineRgba),
                    ),
                  })
                }
              />
              <span className="dojo-settings-color-hex">{outlineHex.toUpperCase()}</span>
              <SpinBox
                value={outlineAlphaPct}
                min={0}
                max={100}
                step={1}
                precision={0}
                unit="%"
                onChange={(pct) =>
                  updateDamageStyle({
                    defaultOutlineRgba: hexAndAlphaToRgba(outlineHex, (pct / 100) * 255),
                  })
                }
              />
            </div>
          </PropertyRow>

          <PropertyRow
            label="Letter Spacing"
            fieldPath="project.combatHud.damageText.letterSpacing"
            description="Horizontal advance multiplier between consecutive glyphs."
            defaultValueText="1.00×"
            searchKeywords="damage numbers kerning tracking spacing"
            isModified={
              Math.abs(liveDamageStyle.letterSpacing - DEFAULT_DAMAGE_TEXT_STYLE.letterSpacing) >
              1e-4
            }
            onReset={() =>
              updateDamageStyle({ letterSpacing: DEFAULT_DAMAGE_TEXT_STYLE.letterSpacing })
            }
          >
            <SpinBox
              value={liveDamageStyle.letterSpacing}
              min={0.6}
              max={1.5}
              step={0.02}
              precision={2}
              unit="×"
              onChange={(letterSpacing) => updateDamageStyle({ letterSpacing })}
            />
          </PropertyRow>

          <PropertyRow
            label="Float Rise Distance"
            fieldPath="project.combatHud.damageText.risePx"
            description="Upward screen-space drift distance over a floating number's lifetime."
            defaultValueText={`${DEFAULT_DAMAGE_TEXT_STYLE.risePx} px`}
            searchKeywords="damage numbers float animation rise height"
            isModified={liveDamageStyle.risePx !== DEFAULT_DAMAGE_TEXT_STYLE.risePx}
            onReset={() => updateDamageStyle({ risePx: DEFAULT_DAMAGE_TEXT_STYLE.risePx })}
          >
            <SpinBox
              value={liveDamageStyle.risePx}
              min={10}
              max={240}
              step={2}
              precision={0}
              unit="px"
              onChange={(risePx) => updateDamageStyle({ risePx })}
            />
          </PropertyRow>

          <PropertyRow
            label="Horizontal Spread (X)"
            fieldPath="project.combatHud.damageText.spreadXPx"
            description="Screen-space horizontal R2 jitter radius to separate simultaneous hits."
            defaultValueText={`${DEFAULT_DAMAGE_TEXT_STYLE.spreadXPx} px`}
            searchKeywords="damage numbers jitter scatter spread overlap"
            isModified={liveDamageStyle.spreadXPx !== DEFAULT_DAMAGE_TEXT_STYLE.spreadXPx}
            onReset={() =>
              updateDamageStyle({ spreadXPx: DEFAULT_DAMAGE_TEXT_STYLE.spreadXPx })
            }
          >
            <SpinBox
              value={liveDamageStyle.spreadXPx}
              min={0}
              max={200}
              step={2}
              precision={0}
              unit="px"
              onChange={(spreadXPx) => updateDamageStyle({ spreadXPx })}
            />
          </PropertyRow>

          <PropertyRow
            label="Vertical Spread (Y)"
            fieldPath="project.combatHud.damageText.spreadYPx"
            description="Screen-space vertical R2 jitter radius to separate simultaneous hits."
            defaultValueText={`${DEFAULT_DAMAGE_TEXT_STYLE.spreadYPx} px`}
            searchKeywords="damage numbers jitter scatter spread overlap"
            isModified={liveDamageStyle.spreadYPx !== DEFAULT_DAMAGE_TEXT_STYLE.spreadYPx}
            onReset={() =>
              updateDamageStyle({ spreadYPx: DEFAULT_DAMAGE_TEXT_STYLE.spreadYPx })
            }
          >
            <SpinBox
              value={liveDamageStyle.spreadYPx}
              min={0}
              max={160}
              step={2}
              precision={0}
              unit="px"
              onChange={(spreadYPx) => updateDamageStyle({ spreadYPx })}
            />
          </PropertyRow>
        </PropertyCategory>
      )}

      {show('rendering') && (
        <>
          <PropertyCategory
            title="Quality & Anti-Aliasing"
            defaultOpen
            actions={
              <div className="dojo-settings-cat-actions">
                {renderFeatState.pending && (
                  <span className="dojo-settings-status-pill">Applying…</span>
                )}
                <button
                  type="button"
                  className="dojo-btn subtle compact"
                  onClick={resetRendering}
                >
                  Reset
                </button>
              </div>
            }
          >
            <PropertyRow
              label="Render Resolution Scale"
              fieldPath="project.rendering.renderScale"
              description="Internal WebGPU canvas resolution scale relative to viewport CSS size. 75% scales pixel count to ~56%."
              defaultValueText="100%"
              isModified={renderReq.renderScale !== DEFAULT_PROJECT_RENDER_SETTINGS.renderScale}
              onReset={() =>
                updateRendering({ renderScale: DEFAULT_PROJECT_RENDER_SETTINGS.renderScale })
              }
            >
              <SegmentedControl
                value={String(renderReq.renderScale)}
                options={[
                  { value: '1', label: '100%' },
                  { value: '0.75', label: '75%' },
                  { value: '0.5', label: '50%' },
                  { value: '0.25', label: '25%' },
                ]}
                onChange={(v) => updateRendering({ renderScale: Number(v) })}
              />
            </PropertyRow>

            <PropertyRow
              label="Anti-Aliasing Method"
              fieldPath="project.rendering.antiAliasing"
              description="FXAA is single-sample screen-space AA (fast default); MSAA 4× uses hardware multisampling."
              defaultValueText="FXAA"
              isModified={
                renderReq.fxaa !== DEFAULT_PROJECT_RENDER_SETTINGS.fxaa ||
                renderReq.msaa !== DEFAULT_PROJECT_RENDER_SETTINGS.msaa
              }
              onReset={() =>
                updateRendering({
                  fxaa: DEFAULT_PROJECT_RENDER_SETTINGS.fxaa,
                  msaa: DEFAULT_PROJECT_RENDER_SETTINGS.msaa,
                })
              }
            >
              <SegmentedControl
                value={aaMode}
                options={[
                  { value: 'off', label: 'Off' },
                  { value: 'fxaa', label: 'FXAA' },
                  { value: 'msaa', label: 'MSAA 4×' },
                ]}
                onChange={(v) =>
                  updateRendering({
                    msaa: v === 'msaa',
                    fxaa: v === 'fxaa',
                  })
                }
              />
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory title="Post-Processing & Pipeline" defaultOpen>
            <PropertyRow
              label="HDR Rendering"
              fieldPath="project.rendering.hdr"
              description="Enable floating-point HDR render target. Disabling also pauses Bloom and ACES Tonemapping."
              defaultValueText="On"
              isModified={renderReq.hdr !== DEFAULT_PROJECT_RENDER_SETTINGS.hdr}
              onReset={() => updateRendering({ hdr: DEFAULT_PROJECT_RENDER_SETTINGS.hdr })}
            >
              <BoolToggle
                checked={renderEffective.hdr}
                onChange={(hdr) => updateRendering({ hdr })}
              />
            </PropertyRow>

            <PropertyRow
              label="Bloom"
              fieldPath="project.rendering.bloom"
              description="HDR highlight bloom post-process. Requires HDR Rendering."
              defaultValueText="On"
              isModified={renderReq.bloom !== DEFAULT_PROJECT_RENDER_SETTINGS.bloom}
              onReset={() => updateRendering({ bloom: DEFAULT_PROJECT_RENDER_SETTINGS.bloom })}
            >
              <BoolToggle
                checked={renderEffective.bloom}
                disabled={!renderReq.hdr}
                onChange={(bloom) => updateRendering({ bloom })}
              />
            </PropertyRow>

            <PropertyRow
              label="ACES Tonemapping"
              fieldPath="project.rendering.tonemapping"
              description="Map HDR luminance to display gamut with ACES Filmic curve. Requires HDR Rendering."
              defaultValueText="On"
              isModified={renderReq.tonemapping !== DEFAULT_PROJECT_RENDER_SETTINGS.tonemapping}
              onReset={() =>
                updateRendering({ tonemapping: DEFAULT_PROJECT_RENDER_SETTINGS.tonemapping })
              }
            >
              <BoolToggle
                checked={renderEffective.tonemapping}
                disabled={!renderReq.hdr}
                onChange={(tonemapping) => updateRendering({ tonemapping })}
              />
            </PropertyRow>

            <PropertyRow
              label="Depth Prepass"
              fieldPath="project.rendering.depthPrepass"
              description="Scene depth prepass required for soft particles and depth-fade VFX."
              defaultValueText="On"
              isModified={
                renderReq.depthPrepass !== DEFAULT_PROJECT_RENDER_SETTINGS.depthPrepass
              }
              onReset={() =>
                updateRendering({ depthPrepass: DEFAULT_PROJECT_RENDER_SETTINGS.depthPrepass })
              }
            >
              <BoolToggle
                checked={renderEffective.depthPrepass}
                onChange={(depthPrepass) => updateRendering({ depthPrepass })}
              />
            </PropertyRow>

            <PropertyRow
              label="Screen-Space Transmission"
              fieldPath="project.rendering.transmission"
              description="Enable screen-space refraction and transmissive VFX sampling."
              defaultValueText="On"
              isModified={
                renderReq.transmission !== DEFAULT_PROJECT_RENDER_SETTINGS.transmission
              }
              onReset={() =>
                updateRendering({ transmission: DEFAULT_PROJECT_RENDER_SETTINGS.transmission })
              }
            >
              <BoolToggle
                checked={renderEffective.transmission}
                onChange={(transmission) => updateRendering({ transmission })}
              />
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory title="Lighting & Environment" defaultOpen>
            <PropertyRow
              label="Shadow Maps"
              fieldPath="project.rendering.shadows"
              description="Enable directional, point, and spot light shadow maps."
              defaultValueText="On"
              isModified={renderReq.shadows !== DEFAULT_PROJECT_RENDER_SETTINGS.shadows}
              onReset={() => updateRendering({ shadows: DEFAULT_PROJECT_RENDER_SETTINGS.shadows })}
            >
              <BoolToggle
                checked={renderEffective.shadows}
                onChange={(shadows) => updateRendering({ shadows })}
              />
            </PropertyRow>

            <PropertyRow
              label="Stylized Shading (LFPStyle)"
              fieldPath="project.rendering.stylized"
              description="Allow Dojo LFPStyle cel/stylized shading pipeline."
              defaultValueText="On"
              isModified={renderReq.stylized !== DEFAULT_PROJECT_RENDER_SETTINGS.stylized}
              onReset={() =>
                updateRendering({ stylized: DEFAULT_PROJECT_RENDER_SETTINGS.stylized })
              }
            >
              <BoolToggle
                checked={renderEffective.stylized}
                onChange={(stylized) => updateRendering({ stylized })}
              />
            </PropertyRow>

            <PropertyRow
              label="Environment Lighting"
              fieldPath="project.rendering.environmentLighting"
              description="Enable hemisphere ambient and sky environment lighting for LFP materials."
              defaultValueText="On"
              isModified={
                renderReq.environmentLighting !==
                DEFAULT_PROJECT_RENDER_SETTINGS.environmentLighting
              }
              onReset={() =>
                updateRendering({
                  environmentLighting: DEFAULT_PROJECT_RENDER_SETTINGS.environmentLighting,
                })
              }
            >
              <BoolToggle
                checked={renderEffective.environmentLighting}
                onChange={(environmentLighting) => updateRendering({ environmentLighting })}
              />
            </PropertyRow>

            <PropertyRow
              label="Procedural Sky"
              fieldPath="project.rendering.sky"
              description="Render procedural atmospheric sky dome."
              defaultValueText="On"
              isModified={renderReq.sky !== DEFAULT_PROJECT_RENDER_SETTINGS.sky}
              onReset={() => updateRendering({ sky: DEFAULT_PROJECT_RENDER_SETTINGS.sky })}
            >
              <BoolToggle
                checked={renderEffective.sky}
                onChange={(sky) => updateRendering({ sky })}
              />
            </PropertyRow>

            <PropertyRow
              label="Distance Fog"
              fieldPath="project.rendering.fog"
              description="Enable scene atmospheric distance fog."
              defaultValueText="On"
              isModified={renderReq.fog !== DEFAULT_PROJECT_RENDER_SETTINGS.fog}
              onReset={() => updateRendering({ fog: DEFAULT_PROJECT_RENDER_SETTINGS.fog })}
            >
              <BoolToggle
                checked={renderEffective.fog}
                onChange={(fog) => updateRendering({ fog })}
              />
            </PropertyRow>
          </PropertyCategory>
        </>
      )}
    </PropertyInspector>
  );
});

export const SettingsModal = memo(function SettingsModal({
  mode,
  engine,
  scenes,
  isPieActive,
  onModeChange,
  onClose,
  onResetActiveLayout,
  onResetAllLayouts,
  onToast,
}: SettingsModalProps) {
  const [editorSection, setEditorSection] = useState<EditorSectionId>('all');
  const [projectSection, setProjectSection] = useState<ProjectSectionId>('all');

  const isOpen = mode !== null;
  const activeMode: SettingsMode = mode ?? 'editor';

  return (
    <Modal
      open={isOpen}
      title={activeMode === 'editor' ? 'Editor Preferences' : 'Project Settings'}
      className="dojo-settings-modal"
      bodyClassName="dojo-settings-modal-body"
      headerExtra={
        <div className="dojo-settings-mode-switch" role="tablist" aria-label="Settings Scope">
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'editor'}
            className={`dojo-settings-mode-tab ${activeMode === 'editor' ? 'active' : ''}`}
            onClick={() => onModeChange('editor')}
          >
            <IconSliders size={11} />
            <span>Editor Preferences</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'project'}
            className={`dojo-settings-mode-tab ${activeMode === 'project' ? 'active' : ''}`}
            onClick={() => onModeChange('project')}
          >
            <IconWorld size={11} />
            <span>Project Settings</span>
          </button>
        </div>
      }
      onDismiss={onClose}
    >
      {isOpen && (
        <div className="dojo-settings-layout">
          <nav className="dojo-settings-nav" aria-label="Settings Categories">
            <div className="dojo-settings-nav-heading">
              {activeMode === 'editor' ? 'Editor' : 'Project'}
            </div>
            {activeMode === 'editor'
              ? EDITOR_NAV_ITEMS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`dojo-settings-nav-item ${editorSection === item.id ? 'active' : ''}`}
                    onClick={() => setEditorSection(item.id)}
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                ))
              : PROJECT_NAV_ITEMS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`dojo-settings-nav-item ${projectSection === item.id ? 'active' : ''}`}
                    onClick={() => setProjectSection(item.id)}
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                ))}
          </nav>

          <div className="dojo-settings-content">
            {activeMode === 'editor' ? (
              <EditorPreferencesContent
                section={editorSection}
                engine={engine}
                onClose={onClose}
                onResetActiveLayout={onResetActiveLayout}
                onResetAllLayouts={onResetAllLayouts}
                onToast={onToast}
              />
            ) : (
              <ProjectSettingsContent
                section={projectSection}
                engine={engine}
                scenes={scenes}
                isPieActive={isPieActive}
                onToast={onToast}
              />
            )}
          </div>
        </div>
      )}
    </Modal>
  );
});
