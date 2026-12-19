import { useCallback, useEffect, useRef } from 'react';
import type { DojoEngine, PlayState, WorkspaceMode } from '../../engine/DojoEngine';
import type { LFPStyleSettings } from '../../engine/render/LFPStyleSettings';
import { describeConsoleError, dojoConsole } from '../../engine/ConsoleStore';
import type { ScreenMessageProgress } from '../../engine/ScreenMessageManager';
import { ensureSharedWasmAssetBridge } from '../../engine/runtime/WasmAssetBridge';
import {
  ensureSharedWasmKernel,
  getSharedWasmBootPromise,
  getSharedWasmKernel,
  setSharedWasmBootPromise,
} from '../../engine/runtime/WasmRuntimeKernel';
import { ViewportInputController } from './ViewportInputController';
import { startupGpuDiagnostics } from '../../engine/runtime/StartupGpuDiagnostics';
import { startupProgress } from '../../engine/runtime/StartupProgress';
import { projectSettings } from '../../engine/settings/ProjectSettingsStore';

const WASM_BOOT_MESSAGE_KEY = 'native_wasm_boot';
const WASM_ERROR_MESSAGE_KEY = 'native_wasm_error';
const WEBGPU_START_WARNING_MS = 30_000;
let sharedWasmBootPromise: Promise<void> | null = null;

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
 * Mounts the shared Rust/Bevy WebGPU WASM canvas inside `ViewportPanel` across all workspace modes.
 * Safe under React 18 StrictMode double-invocation and Keep-Alive tab switching.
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
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const playStateRef = useRef(playState);
  playStateRef.current = playState;
  const sceneSessionIdRef = useRef(activeSceneSessionId);
  sceneSessionIdRef.current = activeSceneSessionId;
  const inputControllerRef = useRef<ViewportInputController | null>(null);

  const didUseCameraFlight = useCallback(
    (event: PointerEvent) => inputControllerRef.current?.didUseCameraFlight(event) ?? false,
    [],
  );

  useEffect(() => {
    if (!effectiveActive) return;
    const hostEl = hostRef.current;
    if (!hostEl) return;

    const kernel = ensureSharedWasmKernel();
    const assetBridge = ensureSharedWasmAssetBridge(kernel);

    // Synchronously attach canvas + ResizeObserver to this active viewport host
    kernel.attachToHost(hostEl);

    const existingBootPromise = getSharedWasmBootPromise() ?? sharedWasmBootPromise;
    if (!existingBootPromise) {
      engine.removeScreenMessage(WASM_ERROR_MESSAGE_KEY);
      let stage = 'Preparing viewport';
      const errors = new Set<string>();
      let deviceLoss: string | undefined;
      const reportError = (source: string, message: string, deviceLost?: true) => {
        const entry = `[${source}] ${message}`;
        startupGpuDiagnostics.record(entry);
        if (deviceLost) {
          deviceLoss = entry;
        } else {
          if (errors.size >= 5 || errors.has(entry)) return;
          errors.add(entry);
        }
        engine.removeScreenMessage(WASM_BOOT_MESSAGE_KEY);
        engine.addScreenMessage(deviceLoss ? 'WebGPU 设备已丢失' : 'WASM / WebGPU error', {
          key: WASM_ERROR_MESSAGE_KEY,
          duration: 0,
          severity: 'error',
          diagnostic: (deviceLoss ? [deviceLoss, ...errors] : [...errors]).join('\n\n'),
          canReload: deviceLoss !== undefined,
        });
      };
      const showProgress = (
        text: string,
        progress: ScreenMessageProgress = 'indeterminate',
        detail?: string,
      ) => {
        startupProgress.stage(text, detail, typeof progress === 'number' ? progress : undefined);
        engine.addScreenMessage(text, {
          key: WASM_BOOT_MESSAGE_KEY, duration: 0, progress, detail,
        });
      };

      const bootPromise = (async () => {
        dojoConsole.info('wasm', 'NativeWasmViewport', 'Preparing viewport…');
        showProgress('Preparing viewport…');
        const base = `${import.meta.env.BASE_URL}assets`;
        const activeSession = engine.getActiveSceneSession();
        const preparePromise = assetBridge.prepareInitialAssets(
          base,
          activeSession ? { id: activeSession.id, doc: activeSession.doc } : null,
          projectSettings.get().defaultScenePath,
        );
        let prepared: Awaited<typeof preparePromise> | undefined;

        const currentHost =
          hostRef.current && hostRef.current.isConnected
            ? hostRef.current
            : hostEl;

        await kernel.mount(currentHost, {
          assetsBaseUrl: base,
          onBeforeStart: async () => {
            showProgress('Loading initial scene assets…');
            prepared = await preparePromise;
            assetBridge.flushPreparedAndPending(prepared);
          },
          onAfterStart: (hasQueuedScene) => {
            if (prepared?.initialScene && !hasQueuedScene) {
              assetBridge.loadScene(prepared.initialSessionId, prepared.initialScene);
            }
          },
          onRendererError: reportError,
          onLoadProgress: (progress) => {
            stage = {
              download: 'Loading WASM',
              compile: 'Compiling WASM',
              renderer: 'Starting WebGPU',
            }[progress.phase];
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
        dismissWasmBootMessageOnFirstTick(engine, () => deviceLoss !== undefined || errors.size > 0);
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
          kernel.attachToHost(hostRef.current);
        }
      });
    }

    const inputController = new ViewportInputController(hostEl, engine, kernel, {
      getMode: () => modeRef.current,
      getPlayState: () => playStateRef.current,
      getSceneSessionId: () => sceneSessionIdRef.current,
    });
    inputControllerRef.current = inputController;
    inputController.attach();

    return () => {
      inputController.detach();
      if (inputControllerRef.current === inputController) {
        inputControllerRef.current = null;
      }
      kernel.detachFromHost(hostEl);
    };
  }, [effectiveActive, engine, hostRef]);

  useEffect(() => {
    if (!effectiveActive) return;
    const kernel = ensureSharedWasmKernel();
    const { target, id } = resolveViewportTarget(
      mode,
      playState,
      activeSceneSessionId,
      engine.getPreviewOwnerId(),
    );
    kernel.sendCommand({ type: 'SetActiveViewport', target, id });
  }, [effectiveActive, engine, mode, playState, activeSceneSessionId]);

  useEffect(() => {
    if (!effectiveActive) return;
    getSharedWasmKernel()?.sendCommand({ type: 'SetLfpStyle', settings: lfpStyle });
  }, [effectiveActive, lfpStyle]);

  return didUseCameraFlight;
}
