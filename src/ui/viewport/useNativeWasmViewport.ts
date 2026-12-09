import { useCallback, useEffect, useRef } from 'react';
import type { DojoEngine, PlayState, WorkspaceMode } from '../../engine/DojoEngine';
import type { LFPStyleSettings } from '../../engine/render/LFPStyleSettings';
import { describeConsoleError, dojoConsole } from '../../engine/ConsoleStore';
import type { ScreenMessageProgress } from '../../engine/ScreenMessageManager';
import { InputKeyMask } from '../../engine/runtime/IDojoRuntimeBridge';
import {
  ensureSharedNativeWasmHost,
  extractSceneModelPaths,
  extractScenePrefabPaths,
  extractSceneVfxPaths,
  getSharedNativeWasmHost,
  getSharedWasmBootPromise,
  isNativeWasmBackendEnabled,
  setSharedWasmBootPromise,
  triggerNativeWasmFullReload,
} from '../../engine/runtime/NativeWasmRuntimeBridge';
import type { SceneDocument } from '../../engine/scene/SceneTypes';
import { isDevNativeMenuBypass } from '../primitives/ContextMenu';

export { getSharedNativeWasmHost, isNativeWasmBackendEnabled };

const WASM_BOOT_MESSAGE_KEY = 'native_wasm_boot';
const WASM_ERROR_MESSAGE_KEY = 'native_wasm_error';
const MODEL_PREFETCH_GRACE_MS = 250;

async function prepareInitialViewportAssets(
  base: string,
  engine: DojoEngine,
  onLateModelBytes: (path: string, bytes: Uint8Array) => void,
): Promise<{
  initialScene: SceneDocument | null;
  initialSessionId: string;
  prefabs: Array<{ path: string; doc: SceneDocument }>;
  vfxDocs: Array<{ path: string; docJson: string }>;
  preloadedAssets: Array<{ path: string; bytes: Uint8Array }>;
}> {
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
      // ignore missing fallback scene
    }
  }

  // Dynamically discover and parallel-fetch ALL prefabs referenced by the initial scene (recursively).
  const prefabs: Array<{ path: string; doc: SceneDocument }> = [];
  const visitedPrefabs = new Set<string>();
  const walkPrefabs = async (doc: SceneDocument | null): Promise<void> => {
    if (!doc) return;
    const refs = extractScenePrefabPaths(doc).filter((p) => !visitedPrefabs.has(p));
    if (refs.length === 0) return;
    for (const p of refs) visitedPrefabs.add(p);
    const loadedDocs: SceneDocument[] = [];
    await Promise.all(
      refs.map(async (p) => {
        try {
          const res = await fetch(`${base}/${p}`);
          if (res.ok) {
            const pDoc = (await res.json()) as SceneDocument;
            prefabs.push({ path: p, doc: pDoc });
            loadedDocs.push(pDoc);
          }
        } catch {
          // ignore missing optional prefab
        }
      }),
    );
    if (loadedDocs.length > 0) {
      await Promise.all(loadedDocs.map((child) => walkPrefabs(child)));
    }
  };
  await walkPrefabs(initialScene);

  // Extract all VFX docs and GLB models from the scene + resolved prefabs and fetch in parallel.
  const vfxPathSet = new Set<string>();
  const modelPathSet = new Set<string>();
  for (const p of extractSceneVfxPaths(initialScene)) vfxPathSet.add(p);
  for (const m of extractSceneModelPaths(initialScene)) modelPathSet.add(m);
  for (const prefab of prefabs) {
    for (const p of extractSceneVfxPaths(prefab.doc)) vfxPathSet.add(p);
    for (const m of extractSceneModelPaths(prefab.doc)) modelPathSet.add(m);
  }

  const preloadedAssets: Array<{ path: string; bytes: Uint8Array }> = [];
  let finishedPrepare = false;
  const modelPrefetchPromise = Promise.all(
    Array.from(modelPathSet).map(async (modelPath) => {
      try {
        const res = await fetch(`${base}/${modelPath}`, { priority: 'high' } as RequestInit);
        if (!res.ok) return;
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (finishedPrepare) {
          onLateModelBytes(modelPath, bytes);
        } else {
          preloadedAssets.push({ path: modelPath, bytes });
        }
      } catch {
        // Bevy AssetServer falls back to HttpWasmAssetReader if prefetch fails.
      }
    }),
  );

  const vfxDocs: Array<{ path: string; docJson: string }> = [];
  await Promise.all(
    Array.from(vfxPathSet).map(async (v) => {
      try {
        const res = await fetch(`${base}/${v}`);
        if (res.ok) {
          vfxDocs.push({ path: v, docJson: await res.text() });
        }
      } catch {
        // ignore missing optional VFX doc
      }
    }),
  );

  // Give in-flight GLB prefetches a brief grace window if WASM already finished compiling;
  // on localhost/LAN the GLB fetch completes well before WASM finishes compiling.
  if (modelPathSet.size > 0) {
    await Promise.race([
      modelPrefetchPromise,
      new Promise<void>((resolve) => window.setTimeout(resolve, MODEL_PREFETCH_GRACE_MS)),
    ]);
  }
  finishedPrepare = true;

  return {
    initialScene,
    initialSessionId,
    prefabs,
    vfxDocs,
    preloadedAssets,
  };
}
const WEBGPU_START_WARNING_MS = 30_000;
const EDITOR_FLY_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE']);
const EDITOR_LOOK_SENSITIVITY = 0.0045;
let sharedWasmBootPromise: Promise<void> | null = null;

type EditorKeyboardDrag = {
  target: 'edit' | 'preview';
  id: string;
  levelForward: boolean;
  usedKeys: boolean;
};

function dismissWasmBootMessageOnFirstTick(engine: DojoEngine, hasError: () => boolean): void {
  // The bridge's Ready event is queued before Bevy starts its frame loop.
  const warningTimer = window.setTimeout(() => {
    if (hasError()) return;
    dojoConsole.warn('wasm', 'NativeWasmViewport', 'No first frame was reported within 30 seconds of starting WebGPU.');
    engine.addScreenMessage('Still waiting for WebGPU', {
      diagnostic: 'No first frame was reported within 30 seconds of starting WebGPU.',
      key: WASM_BOOT_MESSAGE_KEY,
      severity: 'warning',
      duration: 0,
    });
  }, WEBGPU_START_WARNING_MS);
  const dismiss = () => {
    if (engine.getSnapshot().frameTimeMs <= 0) return;
    window.clearTimeout(warningTimer);
    unsubscribe();
    engine.removeScreenMessage(WASM_BOOT_MESSAGE_KEY);
    if (!hasError()) {
      dojoConsole.info('wasm', 'NativeWasmViewport', 'First WebGPU frame received; viewport ready.');
    }
  };
  const unsubscribe = engine.subscribe(dismiss);
  dismiss();
}

function isTextInputFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return Boolean(el.closest('.cm-editor'));
}

function isPreviewMode(mode: WorkspaceMode): boolean {
  return mode !== 'scene_editor' && mode !== 'prefab_editor' &&
    mode !== 'playground' && mode !== 'script_editor';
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
): (event: PointerEvent) => boolean {
  const enabled = isNativeWasmBackendEnabled();
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const playStateRef = useRef(playState);
  playStateRef.current = playState;
  const sceneSessionIdRef = useRef(activeSceneSessionId);
  sceneSessionIdRef.current = activeSceneSessionId;

  const dragStateRef = useRef<{
    pointerId: number;
    button: number;
    previewPan: boolean | null;
    keyboardOnly: boolean;
    fly: EditorKeyboardDrag | null;
    lastX: number;
    lastY: number;
  } | null>(null);
  const flightReleaseRef = useRef<PointerEvent | null>(null);
  const didUseCameraFlight = useCallback((event: PointerEvent) => {
    const drag = dragStateRef.current;
    return flightReleaseRef.current === event ||
      (drag?.pointerId === event.pointerId && drag.fly?.usedKeys === true);
  }, []);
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

    const existingBootPromise = getSharedWasmBootPromise() ?? sharedWasmBootPromise;
    if (!existingBootPromise) {
      engine.removeScreenMessage(WASM_ERROR_MESSAGE_KEY);
      let stage = 'Preparing viewport';
      const errors = new Set<string>();
      const reportError = (source: string, message: string) => {
        // Preserve the first cause instead of replacing it with per-frame validation fallout.
        if (errors.size >= 5) return;
        const entry = `[${source}] ${message}`;
        if (errors.has(entry)) return;
        errors.add(entry);
        engine.removeScreenMessage(WASM_BOOT_MESSAGE_KEY);
        engine.addScreenMessage('WASM / WebGPU error', {
          key: WASM_ERROR_MESSAGE_KEY, duration: 0, severity: 'error',
          diagnostic: [...errors].join('\n\n'),
        });
      };
      const showProgress = (
        text: string,
        progress: ScreenMessageProgress = 'indeterminate',
        detail?: string,
      ) => engine.addScreenMessage(text, {
        key: WASM_BOOT_MESSAGE_KEY,
        duration: 0,
        progress,
        detail,
      });
      const bootPromise = (async () => {
        dojoConsole.info('wasm', 'NativeWasmViewport', 'Preparing viewport…');
        showProgress('Preparing viewport…');
        const base = `${import.meta.env.BASE_URL}assets`;
        // Start fetching the scene, recursively referenced prefabs, VFX docs, and GLB models
        // IN PARALLEL with downloading & streaming-compiling dojo_web_bg.wasm.
        const prepareAssets = prepareInitialViewportAssets(base, engine, (modelPath, bytes) => {
          wasmHost.preloadAssetBytes(modelPath, bytes);
        });

        const currentHost =
          hostRef.current && hostRef.current.isConnected
            ? hostRef.current
            : hostEl;
        await wasmHost.mount(currentHost, {
          assetsBaseUrl: base,
          prepareAssets,
          onRendererError: reportError,
          onLoadProgress: (progress) => {
            stage = { download: 'Loading WASM', compile: 'Compiling WASM', renderer: 'Starting WebGPU' }[progress.phase];
            if (progress.phase === 'download') {
              const fraction = progress.fraction;
              showProgress(
                'Loading WASM…',
                fraction,
                fraction === undefined ? undefined : `${Math.round(fraction * 100)}%`,
              );
            } else if (progress.phase === 'compile') {
              showProgress('Compiling WASM…');
            } else {
              showProgress('Starting WebGPU…');
            }
          },
        });
        dismissWasmBootMessageOnFirstTick(engine, () => errors.size > 0);
      })().catch((err) => {
        sharedWasmBootPromise = null;
        setSharedWasmBootPromise(null);
        const { message, stack } = describeConsoleError(err);
        reportError(stage, stack?.includes(message) ? stack : [message, stack].filter(Boolean).join('\n'));
        console.error('[NativeWasmViewport]', err);
      });
      sharedWasmBootPromise = bootPromise;
      setSharedWasmBootPromise(bootPromise);
    } else {
      sharedWasmBootPromise = existingBootPromise;
      void existingBootPromise.then(() => {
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

    const flyKeys = new Set<string>();
    const getPreviewOwner = () => engine.getPreviewOwnerId() ?? modeRef.current;
    const getActiveFly = () => {
      const fly = dragStateRef.current?.fly;
      if (!fly) return null;
      const active = fly.target === 'edit'
        ? isWorldEditActive() && fly.id === (sceneSessionIdRef.current ?? '')
        : isPreviewMode(modeRef.current) && fly.id === getPreviewOwner();
      return active ? fly : null;
    };
    // Some external keyboards on iPadOS expose a key but no physical key code.
    const flyKeyCode = (ev: KeyboardEvent) =>
      ev.code && ev.code !== 'Unidentified' ? ev.code : `Key${ev.key.toUpperCase()}`;
    const emitCameraMovement = ({ target, id, levelForward }: EditorKeyboardDrag) => {
      wasmHost.sendCommand({
        type: 'SetEditorCameraMovement',
        target,
        id,
        levelForward,
        direction: [
          Number(flyKeys.has('KeyD')) - Number(flyKeys.has('KeyA')),
          Number(flyKeys.has('KeyE')) - Number(flyKeys.has('KeyQ')),
          Number(flyKeys.has('KeyW')) - Number(flyKeys.has('KeyS')),
        ],
      });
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
      const preview = isPreviewMode(curMode);
      if (preview || isWorldEditActive()) {
        if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
        const code = flyKeyCode(ev);
        if (EDITOR_FLY_KEYS.has(code)) {
          const fly = getActiveFly();
          if (fly) ev.preventDefault();
          if (!ev.repeat && !flyKeys.has(code)) {
            flyKeys.add(code);
            if (fly) {
              fly.usedKeys = true;
              emitCameraMovement(fly);
            }
          }
          return;
        }
        if (!preview) return;
        if (ev.code === 'KeyF') {
          ev.preventDefault();
          if (!ev.repeat) engine.resetPreviewCamera();
        } else if (curMode === 'anim_editor' || curMode === 'motion_db_editor') {
          if (ev.code === 'Space') {
            // Leave Space activation to focused toolbar/menu controls.
            if (ev.target instanceof Element && ev.target.closest('button, [role="button"], [role="menuitem"]')) return;
            ev.preventDefault();
            if (!ev.repeat) engine.togglePause();
          } else if (ev.code === 'ArrowRight' || ev.code === 'ArrowLeft') {
            ev.preventDefault();
            engine.stepEditorFrames(ev.code === 'ArrowRight' ? 1 : -1);
          }
        }
        return;
      }
      const isLivePie =
        curMode === 'playground' ||
        ((curMode === 'scene_editor' || curMode === 'prefab_editor') &&
          playStateRef.current !== 'edit');
      if (!isLivePie) return;
      const isNewPress = !keysDown.has(ev.code);
      keysDown.add(ev.code);
      wasmHost.setScriptKey(ev.code, true);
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
      if (flyKeys.delete(flyKeyCode(ev))) {
        const fly = getActiveFly();
        if (fly) emitCameraMovement(fly);
      }
      if (!keysDown.has(ev.code)) return;
      keysDown.delete(ev.code);
      wasmHost.setScriptKey(ev.code, false);
      emitKeyboardInput(InputKeyMask.None);
    };

    const stopCameraDrag = (pointerId?: number) => {
      const drag = dragStateRef.current;
      if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return;
      dragStateRef.current = null;
      if (drag.fly?.usedKeys) {
        wasmHost.sendCommand({
          type: 'SetEditorCameraMovement', target: drag.fly.target, id: drag.fly.id, direction: [0, 0, 0],
        });
      }
      engine.setEditorCameraInteracting(false);
    };

    const onFocusIn = () => {
      if (flyKeys.size === 0 || !isTextInputFocused()) return;
      flyKeys.clear();
      const fly = getActiveFly();
      if (fly) emitCameraMovement(fly);
    };

    const onWindowBlur = () => {
      stopCameraDrag();
      flyKeys.clear();
      if (gizmoDragRef.current) {
        gizmoDragRef.current = false;
        wasmHost.gizmoPointerCancel();
        engine.endGizmoDrag();
        hostEl.style.cursor = '';
      }
      wasmHost.clearScriptKeys();
      if (keysDown.size === 0) return;
      keysDown.clear();
      emitKeyboardInput(InputKeyMask.None);
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch') return;
      if (ev.button !== 0 && ev.button !== 1 && ev.button !== 2) return;
      const preview = isPreviewMode(modeRef.current);
      const isWorldEdit = isWorldEditActive();
      const editor = preview || isWorldEdit;
      if (editor && (dragStateRef.current || gizmoDragRef.current || (ev.button === 2 && isDevNativeMenuBypass(ev)))) return;
      // Plain LMB reserves mouse input for the gizmo/picker. Camera translation is keyboard-only.
      const keyboardOnly = isWorldEdit && ev.button === 0 && !ev.altKey;
      if (keyboardOnly) {
        const ndc = getNdc(ev.clientX, ev.clientY);
        if (ndc) {
          const hitAxis = wasmHost.hitTestGizmo(ndc.x, ndc.y);
          if (hitAxis) {
            gizmoDragRef.current = true;
            engine.setGizmoDragging(true);
            wasmHost.gizmoPointerDown(ndc.x, ndc.y);
            hostEl.style.cursor = 'grabbing';
            return;
          }
        }
      }
      const fly: EditorKeyboardDrag | null = editor && (ev.button === 0 || ev.button === 2)
        ? {
            target: preview ? 'preview' : 'edit',
            id: preview ? getPreviewOwner() : sceneSessionIdRef.current ?? '',
            levelForward: ev.button === 0,
            usedKeys: flyKeys.size > 0 && !isTextInputFocused(),
          }
        : null;
      const canvas = engine.getCanvasElement();
      if (fly && canvas && ev.target === canvas) canvas.focus({ preventScroll: true });
      dragStateRef.current = {
        pointerId: ev.pointerId,
        button: ev.button,
        previewPan: preview ? ev.button === 1 || (ev.button === 0 && ev.shiftKey) : null,
        keyboardOnly,
        fly,
        lastX: ev.clientX,
        lastY: ev.clientY,
      };
      if (fly?.usedKeys) emitCameraMovement(fly);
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
      if (st) {
        if (ev.pointerId !== st.pointerId) return;
        const dx = ev.clientX - st.lastX;
        const dy = ev.clientY - st.lastY;
        st.lastX = ev.clientX;
        st.lastY = ev.clientY;
        if (st.fly && (!(ev.buttons & (st.button === 0 ? 1 : 2)) || !getActiveFly())) {
          stopCameraDrag(ev.pointerId);
          return;
        }
        if (st.keyboardOnly || (dx === 0 && dy === 0)) return;
        if (st.fly && st.button === 2) {
          wasmHost.sendCommand({
            type: 'LookEditorCamera',
            target: st.fly.target,
            id: st.fly.id,
            deltaYaw: -dx * EDITOR_LOOK_SENSITIVITY,
            deltaPitch: dy * EDITOR_LOOK_SENSITIVITY,
          });
          return;
        }
        const pan = st.previewPan ?? (st.button === 1 || (st.button === 0 && ev.shiftKey));
        if (pan) {
          wasmHost.pan(dx, dy);
        } else if (st.previewPan !== null) {
          engine.orbitEditorCamera(dx, dy);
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

    const onPointerUp = (ev: PointerEvent) => {
      // Keep the result available for the picker/menu even if this listener runs first.
      flightReleaseRef.current = didUseCameraFlight(ev) ? ev : null;
      if (gizmoDragRef.current) {
        gizmoDragRef.current = false;
        wasmHost.gizmoPointerUp();
        engine.endGizmoDrag();
        hostEl.style.cursor = lastHoverAxisRef.current ? 'grab' : '';
      }
      stopCameraDrag(ev.pointerId);
    };

    const onPointerCancel = (ev: PointerEvent) => stopCameraDrag(ev.pointerId);

    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      wasmHost.zoom(isPreviewMode(modeRef.current) ? ev.deltaY : ev.deltaY * 1.4);
    };

    hostEl.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    hostEl.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('focusin', onFocusIn);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      hostEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      hostEl.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('blur', onWindowBlur);
      if (gizmoDragRef.current) {
        gizmoDragRef.current = false;
        wasmHost.gizmoPointerCancel();
        engine.endGizmoDrag();
      }
      lastHoverAxisRef.current = null;
      hostEl.style.cursor = '';
      flightReleaseRef.current = null;
      stopCameraDrag();
      keysDown.clear();
      wasmHost.clearScriptKeys();
      wasmHost.setInput({
        moveAxisX: 0,
        moveAxisY: 0,
        keysDownMask: 0,
        keysPressedMask: 0,
      });
      wasmHost.detachFromHost(hostEl);
    };
  }, [enabled, effectiveActive, engine, hostRef, didUseCameraFlight]);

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

  return didUseCameraFlight;
}

if (import.meta.hot) {
  import.meta.hot.accept(() => {
    triggerNativeWasmFullReload('Native WASM viewport hook updated via HMR');
  });
  import.meta.hot.dispose(() => {
    if (getSharedWasmBootPromise() ?? sharedWasmBootPromise) {
      triggerNativeWasmFullReload(
        'Native WASM viewport hook disposed during active WebGPU session',
      );
    }
  });
}
