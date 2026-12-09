import React, { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type {
  DebugFlags,
  DojoEngine,
  EngineSnapshot,
  WorkspaceMode,
} from '../../engine/DojoEngine';
import {
  IconCameraReset,
  IconChevronDown,
  IconEye,
  IconSun,
} from '../icons/DojoIcons';
import {
  isDevNativeMenuBypass,
  useContextMenu,
} from '../primitives/ContextMenu';
import { PopoverMenu, PopoverMenuSection } from '../primitives/PopoverMenu';
import { RichTooltip } from '../primitives/RichTooltip';
import { useTabActivity } from '../editors/useAssetEditorLifecycle';
import { PieTouchControls } from '../mobile/PieTouchControls';
import { CharacterChooserDebugOverlay } from './CharacterChooserDebugOverlay';
import { ScreenMessageOverlay } from './ScreenMessageOverlay';
import { PointerFrameProbe } from './PointerFrameProbe';
import { useEditorViewportTouch } from './useEditorViewportTouch';
import { useNativeWasmViewport } from './useNativeWasmViewport';
import { useViewportSelectionGuard } from './useViewportSelectionGuard';

const ViewportFpsBadge = React.memo(function ViewportFpsBadge({
  engine,
}: {
  engine: DojoEngine;
}) {
  const fps = useSyncExternalStore(engine.subscribeFps, engine.getFps);
  return <span className="dojo-viewport-fps">{fps} FPS</span>;
});

export interface ViewportPanelProps {
  engine: DojoEngine;
  snap: EngineSnapshot;
  mode: WorkspaceMode;
  isActive?: boolean;
  extraLeftControls?: React.ReactNode;
  extraRightControls?: React.ReactNode;
  /** Standalone view: the shell owns the controls; keep only the canvas and screen messages. */
  chromeless?: boolean;
  onCanvasPointerDown?: (
    e: React.PointerEvent<HTMLDivElement>,
    hostEl: HTMLDivElement,
  ) => void;
  onCanvasPointerUp?: (
    e: React.PointerEvent<HTMLDivElement>,
    hostEl: HTMLDivElement,
  ) => void;
  onCanvasTap?: (
    point: { clientX: number; clientY: number },
    hostEl: HTMLDivElement,
  ) => void;
  getCanvasContextMenuSection?: (
    e: PointerEvent,
    hostEl: HTMLDivElement,
  ) => PopoverMenuSection | null;
  onCanvasDragOver?: (e: React.DragEvent<HTMLDivElement>) => void;
  onCanvasDrop?: (
    e: React.DragEvent<HTMLDivElement>,
    hostEl: HTMLDivElement,
  ) => void;
}

export function ViewportPanel({
  engine,
  snap,
  mode,
  isActive,
  extraLeftControls,
  extraRightControls,
  chromeless,
  onCanvasPointerDown,
  onCanvasPointerUp,
  onCanvasTap,
  getCanvasContextMenuSection,
  onCanvasDragOver,
  onCanvasDrop,
}: ViewportPanelProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const cleanupRmbRef = useRef<(() => void) | null>(null);
  const { openContextMenuAt } = useContextMenu();
  const tabIsActive = useTabActivity();
  const effectiveActive = (isActive ?? true) && tabIsActive;
  const isWorldEditor = mode === 'scene_editor' || mode === 'prefab_editor';
  const isPieViewport = effectiveActive && isWorldEditor && snap.playState !== 'edit';
  const touchEnabled =
    effectiveActive && !chromeless && mode !== 'playground' && !isPieViewport;
  const touchHandlers = useEditorViewportTouch(engine, touchEnabled, hostRef, isWorldEditor, onCanvasTap);
  useViewportSelectionGuard(hostRef);
  const didUseCameraFlight = useNativeWasmViewport(
    hostRef,
    engine,
    mode,
    effectiveActive,
    snap.lfpStyle,
    snap.playState,
    snap.activeSceneSessionId,
  );

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !effectiveActive) return;
    engine.attachViewport(el);
    return () => {
      cleanupRmbRef.current?.();
      cleanupRmbRef.current = null;
      engine.detachViewport(el);
    };
  }, [engine, effectiveActive]);

  const viewModeSections = useMemo<PopoverMenuSection[]>(
    () => [
      {
        title: 'View Mode',
        items: [
          {
            id: 'lfp',
            label: 'Stylized (LFPStyle)',
            active: snap.lfpStyle.enabled,
            onSelect: () => engine.setLFPStyleSettings({ enabled: true }),
          },
          {
            id: 'pbr',
            label: 'Standard PBR',
            active: !snap.lfpStyle.enabled,
            onSelect: () => engine.setLFPStyleSettings({ enabled: false }),
          },
        ],
      },
    ],
    [engine, snap.lfpStyle.enabled],
  );

  const showFlagSections = useMemo<PopoverMenuSection[]>(() => {
    const toggle = (key: keyof DebugFlags) => {
      engine.setDebugFlags({ [key]: !snap.debugFlags[key] });
    };

    const common: PopoverMenuSection = {
      title: 'Character',
      items: [
        {
          id: 'mesh',
          label: 'Skinned Mesh',
          checked: snap.debugFlags.showMesh,
          onSelect: () => toggle('showMesh'),
        },
        {
          id: 'skeleton',
          label: 'Skeleton',
          checked: snap.debugFlags.showSkeleton,
          onSelect: () => toggle('showSkeleton'),
        },
        {
          id: 'axes',
          label: 'Joint Axes',
          checked: snap.debugFlags.showJointAxes,
          onSelect: () => toggle('showJointAxes'),
        },
        {
          id: 'sockets',
          label: 'Sockets',
          checked: snap.debugFlags.showSockets,
          onSelect: () => toggle('showSockets'),
        },
      ],
    };

    if (mode === 'playground' || mode === 'scene_editor' || mode === 'prefab_editor') {
      return [
        common,
        {
          title: 'Simulation',
          items: [
            {
              id: 'capsule',
              label: 'Collision Capsule',
              checked: snap.debugFlags.showCapsule,
              onSelect: () => toggle('showCapsule'),
            },
            {
              id: 'trail',
              label: 'Motion Trail',
              checked: snap.debugFlags.showRootMotionTrail,
              onSelect: () => toggle('showRootMotionTrail'),
            },
            {
              id: 'ikRays',
              label: 'Foot IK Traces',
              checked: snap.debugFlags.showIKRays,
              onSelect: () => toggle('showIKRays'),
            },
            {
              id: 'footLockDebug',
              label: 'Foot Lock Anchors',
              checked: snap.debugFlags.showFootLockDebug,
              onSelect: () => toggle('showFootLockDebug'),
            },
          ],
        },
        {
          title: 'Motion Matching',
          items: [
            {
              id: 'mmTrajectory',
              label: 'MM Trajectory',
              checked: snap.debugFlags.showMMTrajectory,
              onSelect: () => toggle('showMMTrajectory'),
            },
            {
              id: 'mmPoseFeatures',
              label: 'MM Pose Features',
              checked: snap.debugFlags.showMMPoseFeatures,
              onSelect: () => toggle('showMMPoseFeatures'),
            },
            {
              id: 'mmChooserDebug',
              label: 'MM Chooser HUD',
              checked: snap.debugFlags.showMMChooserDebug,
              onSelect: () => toggle('showMMChooserDebug'),
            },
          ],
        },
      ];
    }

    if (mode === 'motion_db_editor') {
      return [
        common,
        {
          title: 'Pose Search Preview',
          items: [
            {
              id: 'mmTrajectory',
              label: 'Asset Trajectories',
              checked: snap.debugFlags.showMMTrajectory,
              onSelect: () => toggle('showMMTrajectory'),
            },
            {
              id: 'mmPoseFeatures',
              label: 'Schema Features',
              checked: snap.debugFlags.showMMPoseFeatures,
              onSelect: () => toggle('showMMPoseFeatures'),
            },
            {
              id: 'mmSpeedGraph',
              label: 'Speed Ribbon',
              checked: snap.debugFlags.showMMSpeedGraph,
              onSelect: () => toggle('showMMSpeedGraph'),
            },
            {
              id: 'mmBlockTransition',
              label: 'Block Transition',
              checked: snap.debugFlags.showMMBlockTransition,
              onSelect: () => toggle('showMMBlockTransition'),
            },
          ],
        },
      ];
    }

    if (mode === 'anim_editor') {
      return [
        common,
        {
          title: 'Animation',
          items: [
            {
              id: 'rootTrajectory',
              label: 'Root Trajectory',
              checked: snap.debugFlags.showRootTrajectory,
              onSelect: () => toggle('showRootTrajectory'),
            },
          ],
        },
      ];
    }

    return [common];
  }, [engine, snap.debugFlags, mode]);

  const handleResetCamera = useCallback(() => {
    if (mode === 'playground') {
      engine.resetCharacterPosition();
    } else if (mode === 'scene_editor' || mode === 'prefab_editor') {
      engine.resetSceneCamera();
    } else {
      engine.resetPreviewCamera();
    }
  }, [engine, mode]);

  // Open the menu only for a right-click, not a camera drag or keyboard flight.
  // Decide on pointerup because macOS fires contextmenu on mousedown.
  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (hostRef.current) {
        onCanvasPointerDown?.(e, hostRef.current);
      }
      if (chromeless || mode === 'playground') return;
      if (
        (mode === 'scene_editor' || mode === 'prefab_editor') &&
        snap.playState !== 'edit'
      ) {
        return;
      }
      if (e.button !== 2 || isDevNativeMenuBypass(e)) return;

      cleanupRmbRef.current?.();
      const startX = e.clientX;
      const startY = e.clientY;
      const pointerId = e.pointerId;
      let dragged = false;

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onCancel, true);
        window.removeEventListener('blur', cleanup);
        if (cleanupRmbRef.current === cleanup) {
          cleanupRmbRef.current = null;
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!(ev.buttons & 2)) {
          cleanup(); // Pointerup can wait for another pressed mouse button to be released.
          return;
        }
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4) {
          dragged = true;
        }
      };

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
        if (
          dragged || didUseCameraFlight(ev) ||
          Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4
        ) return;
        const sceneSection = hostRef.current && getCanvasContextMenuSection?.(ev, hostRef.current);
        openContextMenuAt(ev.clientX, ev.clientY, {
          sections: [
            ...(sceneSection ? [sceneSection] : []),
            {
              title: 'Viewport',
              items: [
                {
                  id: 'focus_camera',
                  label: 'Focus Camera',
                  icon: <IconCameraReset size={11} />,
                  shortcut: 'F',
                  onSelect: handleResetCamera,
                },
              ],
            },
            ...viewModeSections,
            ...showFlagSections,
          ],
        });
      };

      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
      };

      cleanupRmbRef.current = cleanup;
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onCancel, true);
      window.addEventListener('blur', cleanup);
    },
    [
      chromeless,
      mode,
      snap.playState,
      onCanvasPointerDown,
      getCanvasContextMenuSection,
      didUseCameraFlight,
      openContextMenuAt,
      handleResetCamera,
      viewModeSections,
      showFlagSections,
    ],
  );

  return (
    <div className="dojo-viewport-panel">
      {!chromeless && (
        <div className="dojo-viewport-toolbar">
          <div className="dojo-viewport-toolbar-group">
            <PopoverMenu
              sections={viewModeSections}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className={`dojo-viewport-pill-btn ${open ? 'open' : ''}`}
                  onClick={toggle}
                >
                  <IconSun size={13} />
                  <span>{snap.lfpStyle.enabled ? 'Stylized' : 'PBR'}</span>
                  <IconChevronDown size={10} />
                </button>
              )}
            />

            <PopoverMenu
              sections={showFlagSections}
              closeOnSelect={false}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className={`dojo-viewport-pill-btn ${open ? 'open' : ''}`}
                  onClick={toggle}
                >
                  <IconEye size={13} />
                  <span>Show</span>
                  <IconChevronDown size={10} />
                </button>
              )}
            />
            {extraLeftControls}
          </div>

          <div className="dojo-viewport-toolbar-group">
            {extraRightControls}
            <RichTooltip
              simpleText={
                mode === 'playground' ? 'Reset Origin' : 'Focus Camera (F)'
              }
            >
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={handleResetCamera}
              >
                <IconCameraReset size={13} />
              </button>
            </RichTooltip>
            {effectiveActive && (mode === 'anim_editor' || mode === 'vfx_editor') ? (
              <PointerFrameProbe key={mode} engine={engine}>
                <ViewportFpsBadge engine={engine} />
              </PointerFrameProbe>
            ) : <ViewportFpsBadge engine={engine} />}
          </div>
        </div>
      )}

      <div className="dojo-viewport-stage">
        <div
          ref={hostRef}
          className={`dojo-viewport-canvas-host${touchEnabled ? ' editor-touch' : isPieViewport ? ' pie-touch' : ''}`}
          {...touchHandlers}
          onPointerDown={handleCanvasPointerDown}
          onPointerUp={(e) => {
            if (hostRef.current && !didUseCameraFlight(e.nativeEvent)) {
              onCanvasPointerUp?.(e, hostRef.current);
            }
          }}
          onDragOver={onCanvasDragOver}
          onDrop={(e) => {
            if (hostRef.current) {
              onCanvasDrop?.(e, hostRef.current);
            }
          }}
        >
          {!chromeless && isPieViewport && (
            <PieTouchControls
              key={snap.activeSceneSessionId}
              engine={engine}
              hostRef={hostRef}
              targetLock={snap.rotationMode === 'strafe'}
            />
          )}
          {!chromeless &&
            (isPieViewport || (mode === 'playground' && effectiveActive)) &&
            snap.debugFlags.showMMChooserDebug &&
            snap.animMode === 'motion_matching' && (
              <CharacterChooserDebugOverlay
                engine={engine}
                mm={snap.motionMatching}
                active={effectiveActive}
                rotationMode={snap.rotationMode}
              />
            )}
        </div>
        <ScreenMessageOverlay engine={engine} />
      </div>
    </div>
  );
}
