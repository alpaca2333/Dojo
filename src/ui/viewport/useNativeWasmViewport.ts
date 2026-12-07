import { useEffect, useRef } from 'react';
import type { DojoEngine, PlayState, WorkspaceMode } from '../../engine/DojoEngine';
import type { LFPStyleSettings } from '../../engine/render/LFPStyleSettings';
import { InputKeyMask } from '../../engine/runtime/IDojoRuntimeBridge';
import {
  ensureSharedNativeWasmHost,
  extractSceneVfxPaths,
  getSharedNativeWasmHost,
  isNativeWasmBackendEnabled,
} from '../../engine/runtime/NativeWasmRuntimeBridge';
import type { SceneDocument } from '../../engine/scene/SceneTypes';

export { getSharedNativeWasmHost, isNativeWasmBackendEnabled };

const PREFAB_PATHS = [
  'prefabs/Player_Mannequin.dprefab.json',
  'prefabs/SlidingGate.dprefab.json',
  'prefabs/LightningShowcase.dprefab.json',
];

const VFX_PATHS = [
  'vfx/VFX_Qi_AAAAA.dvfx.json',
];

let sharedWasmBootPromise: Promise<void> | null = null;

function isTextInputFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return Boolean(el.closest('.cm-editor'));
}

function resolveViewportTarget(
  mode: WorkspaceMode,
  playState: PlayState,
  activeSceneSessionId: string | null,
  previewOwnerId: string | null,
): { target: 'edit' | 'pie' | 'preview'; id: string } {
  if (mode === 'scene_editor' || mode === 'prefab_editor') {
    if (playState !== 'edit') {
      return { target: 'pie', id: activeSceneSessionId ?? '' };
    }
    return { target: 'edit', id: activeSceneSessionId ?? '' };
  }
  if (mode === 'playground') {
    return { target: 'pie', id: activeSceneSessionId ?? 'playground' };
  }
  return { target: 'preview', id: previewOwnerId ?? mode };
}

/**
 * Mounts the shared Rust/Bevy WebGPU WASM canvas inside `ViewportPanel` across
 * ALL workspace modes (`scene_editor`, `prefab_editor`, `playground`, `model_editor`,
 * `anim_editor`, `motion_db_editor`, `chooser_editor`, `schema_editor`,
 * `normalization_set_editor`, `anim_blueprint_editor`, `vfx_editor`).
 *
 * Safe under React 18 StrictMode double-invocation and Keep-Alive tab switching.
 * Keeps pointer/wheel/keyboard event capture in React so Bevy never steals keyboard
 * focus from CodeMirror / Dockview.
 */
export function useNativeWasmViewport(
  hostRef: React.RefObject<HTMLDivElement | null>,
  engine: DojoEngine,
  mode: WorkspaceMode,
  effectiveActive: boolean,
  lfpStyle: LFPStyleSettings,
  playState: PlayState,
  activeSceneSessionId: string | null,
): boolean {
  const enabled = isNativeWasmBackendEnabled();
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const playStateRef = useRef(playState);
  playStateRef.current = playState;

  const dragStateRef = useRef<{
    active: boolean;
    button: number;
    lastX: number;
    lastY: number;
  }>({ active: false, button: -1, lastX: 0, lastY: 0 });
  const gizmoDragRef = useRef(false);
  const lastHoverAxisRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !effectiveActive) return;
    const hostEl = hostRef.current;
    if (!hostEl) return;

    const wasmHost = ensureSharedNativeWasmHost();
    if (!wasmHost) return;

    // Synchronously attach canvas + ResizeObserver to this active viewport host
    wasmHost.attachToHost(hostEl);

    if (!sharedWasmBootPromise) {
      sharedWasmBootPromise = (async () => {
        const base = `${import.meta.env.BASE_URL}assets`;
        const prefabs: Array<{ path: string; doc: SceneDocument }> = [];
        for (const p of PREFAB_PATHS) {
          try {
            const res = await fetch(`${base}/${p}`);
            if (res.ok) {
              prefabs.push({ path: p, doc: (await res.json()) as SceneDocument });
            }
          } catch {
            // ignore missing optional prefab
          }
        }
        const activeSession = engine.getActiveSceneSession();
        let initialScene: SceneDocument | null = activeSession?.doc ?? null;
        let initialSessionId = activeSession?.id ?? 'scenes/Playground.dscene.json';
        if (!initialScene) {
          try {
            const res = await fetch(`${base}/scenes/Playground.dscene.json`);
            if (res.ok) {
              initialScene = (await res.json()) as SceneDocument;
              initialSessionId = 'scenes/Playground.dscene.json';
            }
          } catch {
            // ignore
          }
        }

        const vfxPathSet = new Set<string>(VFX_PATHS);
        for (const p of extractSceneVfxPaths(initialScene)) {
          vfxPathSet.add(p);
        }
        for (const prefab of prefabs) {
          for (const p of extractSceneVfxPaths(prefab.doc)) {
            vfxPathSet.add(p);
          }
        }

        const vfxDocs: Array<{ path: string; docJson: string }> = [];
        for (const v of vfxPathSet) {
          try {
            const res = await fetch(`${base}/${v}`);
            if (res.ok) {
              vfxDocs.push({ path: v, docJson: await res.text() });
            }
          } catch {
            // ignore missing optional VFX doc
          }
        }

        const currentHost =
          hostRef.current && hostRef.current.isConnected
            ? hostRef.current
            : hostEl;
        await wasmHost.mount(currentHost, {
          assetsBaseUrl: base,
          initialScene,
          initialSessionId,
          prefabs,
          vfxDocs,
        });
      })().catch((err) => {
        sharedWasmBootPromise = null;
        console.error('[NativeWasmViewport]', err);
      });
    } else {
      void sharedWasmBootPromise.then(() => {
        if (hostRef.current && hostRef.current.isConnected) {
          wasmHost.attachToHost(hostRef.current);
        }
      });
    }

    const keysDown = new Set<string>();
    const emitKeyboardInput = (pressedMask: number) => {
      const axisX =
        (keysDown.has('KeyD') || keysDown.has('ArrowRight') ? 1 : 0) -
        (keysDown.has('KeyA') || keysDown.has('ArrowLeft') ? 1 : 0);
      const axisY =
        (keysDown.has('KeyW') || keysDown.has('ArrowUp') ? 1 : 0) -
        (keysDown.has('KeyS') || keysDown.has('ArrowDown') ? 1 : 0);
      let downMask = InputKeyMask.None;
      if (keysDown.has('ShiftLeft') || keysDown.has('ShiftRight')) {
        downMask |= InputKeyMask.Sprint;
      }
      if (
        keysDown.has('AltLeft') ||
        keysDown.has('AltRight') ||
        keysDown.has('ControlLeft') ||
        keysDown.has('ControlRight')
      ) {
        downMask |= InputKeyMask.Walk;
      }
      if (keysDown.has('Space')) {
        downMask |= InputKeyMask.Jump;
      }
      wasmHost.setInput({
        moveAxisX: axisX,
        moveAxisY: axisY,
        keysDownMask: downMask,
        keysPressedMask: pressedMask,
      });
    };

    const getNdc = (clientX: number, clientY: number) => {
      const rect = hostEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        x: ((clientX - rect.left) / rect.width) * 2 - 1,
        y: 1 - ((clientY - rect.top) / rect.height) * 2,
      };
    };

    const isWorldEditActive = () => {
      const curMode = modeRef.current;
      return (
        (curMode === 'scene_editor' || curMode === 'prefab_editor') &&
        playStateRef.current === 'edit'
      );
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.code === 'Escape' && gizmoDragRef.current) {
        ev.preventDefault();
        gizmoDragRef.current = false;
        wasmHost.gizmoPointerCancel();
        engine.endGizmoDrag();
        hostEl.style.cursor = '';
        return;
      }
      if (isTextInputFocused()) return;
      const curMode = modeRef.current;
      const isLivePie =
        curMode === 'playground' ||
        ((curMode === 'scene_editor' || curMode === 'prefab_editor') &&
          playStateRef.current !== 'edit');
      if (!isLivePie) return;
      const isNewPress = !keysDown.has(ev.code);
      keysDown.add(ev.code);
      let pressedMask = InputKeyMask.None;
      if (isNewPress && ev.code === 'Space') {
        pressedMask |= InputKeyMask.Jump;
      }
      if (isNewPress && ev.code === 'KeyC') {
        pressedMask |= InputKeyMask.Crouch;
      }
      if (isNewPress && (ev.code === 'Tab' || ev.code === 'KeyT')) {
        if (ev.code === 'Tab') ev.preventDefault();
        pressedMask |= InputKeyMask.StrafeToggle;
      }
      emitKeyboardInput(pressedMask);
    };

    const onKeyUp = (ev: KeyboardEvent) => {
      if (!keysDown.has(ev.code)) return;
      keysDown.delete(ev.code);
      emitKeyboardInput(InputKeyMask.None);
    };

    const onWindowBlur = () => {
      if (gizmoDragRef.current) {
        gizmoDragRef.current = false;
        wasmHost.gizmoPointerCancel();
        engine.endGizmoDrag();
        hostEl.style.cursor = '';
      }
      if (keysDown.size === 0) return;
      keysDown.clear();
      emitKeyboardInput(InputKeyMask.None);
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch') return;
      if (ev.button !== 0 && ev.button !== 1 && ev.button !== 2) return;
      const isWorldEdit = isWorldEditActive();
      // In world edit mode, plain LMB first checks for an active 3D Transform Gizmo hit;
      // otherwise falls through to WorldEditorCore scene entity picking.
      if (isWorldEdit && ev.button === 0 && !ev.altKey) {
        const ndc = getNdc(ev.clientX, ev.clientY);
        if (ndc) {
          const hitAxis = wasmHost.hitTestGizmo(ndc.x, ndc.y);
          if (hitAxis) {
            gizmoDragRef.current = true;
            engine.setGizmoDragging(true);
            wasmHost.gizmoPointerDown(ndc.x, ndc.y);
            hostEl.style.cursor = 'grabbing';
          }
        }
        return;
      }
      dragStateRef.current = {
        active: true,
        button: ev.button,
        lastX: ev.clientX,
        lastY: ev.clientY,
      };
      engine.setEditorCameraInteracting(true);
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (gizmoDragRef.current) {
        const ndc = getNdc(ev.clientX, ev.clientY);
        if (ndc) {
          wasmHost.gizmoPointerMove(ndc.x, ndc.y);
        }
        return;
      }
      const st = dragStateRef.current;
      if (st.active) {
        const dx = ev.clientX - st.lastX;
        const dy = ev.clientY - st.lastY;
        st.lastX = ev.clientX;
        st.lastY = ev.clientY;
        if (st.button === 1 || (st.button === 0 && ev.shiftKey)) {
          wasmHost.pan(dx, dy);
        } else {
          wasmHost.orbit(-dx * 0.006, dy * 0.006);
        }
        return;
      }
      if (isWorldEditActive() && ev.pointerType !== 'touch') {
        const ndc = getNdc(ev.clientX, ev.clientY);
        if (ndc && Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1) {
          const hitAxis = wasmHost.hitTestGizmo(ndc.x, ndc.y);
          if (hitAxis !== lastHoverAxisRef.current) {
            lastHoverAxisRef.current = hitAxis;
            hostEl.style.cursor = hitAxis ? 'grab' : '';
            wasmHost.gizmoPointerHover(ndc.x, ndc.y);
          }
        } else if (lastHoverAxisRef.current !== null) {
          lastHoverAxisRef.current = null;
          hostEl.style.cursor = '';
          wasmHost.gizmoPointerHover(2, 2);
        }
      }
    };

    const onPointerUp = () => {
      if (gizmoDragRef.current) {
        gizmoDragRef.current = false;
        wasmHost.gizmoPointerUp();
        engine.endGizmoDrag();
        hostEl.style.cursor = lastHoverAxisRef.current ? 'grab' : '';
      }
      if (dragStateRef.current.active) {
        dragStateRef.current.active = false;
        engine.setEditorCameraInteracting(false);
      }
    };

    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      wasmHost.zoom(ev.deltaY * 1.4);
    };

    hostEl.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    hostEl.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      hostEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      hostEl.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);
      if (gizmoDragRef.current) {
        gizmoDragRef.current = false;
        wasmHost.gizmoPointerCancel();
        engine.endGizmoDrag();
      }
      lastHoverAxisRef.current = null;
      hostEl.style.cursor = '';
      if (dragStateRef.current.active) {
        dragStateRef.current.active = false;
        engine.setEditorCameraInteracting(false);
      }
      keysDown.clear();
      wasmHost.setInput({
        moveAxisX: 0,
        moveAxisY: 0,
        keysDownMask: 0,
        keysPressedMask: 0,
      });
      wasmHost.detachFromHost(hostEl);
    };
  }, [enabled, effectiveActive, engine, hostRef]);

  // Synchronize active viewport target (edit / pie / preview) cleanly on tab or mode switches
  useEffect(() => {
    if (!enabled || !effectiveActive) return;
    const wasmHost = ensureSharedNativeWasmHost();
    if (!wasmHost) return;
    const { target, id } = resolveViewportTarget(
      mode,
      playState,
      activeSceneSessionId,
      engine.getPreviewOwnerId(),
    );
    wasmHost.setActiveViewport(target, id);
  }, [enabled, effectiveActive, engine, mode, playState, activeSceneSessionId]);

  useEffect(() => {
    if (!enabled || !effectiveActive) return;
    getSharedNativeWasmHost()?.setLfpStyle(lfpStyle);
  }, [enabled, effectiveActive, lfpStyle]);

  return enabled;
}
