import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { DojoEngine, WorkspaceMode } from '../../engine/DojoEngine';
import type { AssetEditorDraft } from '../../engine/assets/AssetRename';
import { startupProgress } from '../../engine/runtime/StartupProgress';
import type { AssetEditorDraftStore } from '../browser/AssetEditorDraftStore';

/**
 * Context provided by the Keep-Alive tab host (`App.tsx`) indicating whether
 * the enclosing workspace / asset editor tab is currently the visible active tab.
 *
 * Consumed automatically by `ViewportPanel` (for shared WebGL canvas attachment)
 * and `DojoDockWorkspace` (to prevent hidden 0x0 layout persistence).
 */
export const TabActivityContext = createContext<boolean>(true);

export const AssetEditorDraftContext = createContext<AssetEditorDraftStore | null>(null);

export function useTabActivity(): boolean {
  return useContext(TabActivityContext);
}

export interface PreviewActivationContext {
  /**
   * True when returning to this tab and `AssetPreviewScene` is still owned by
   * this tab (e.g. switched to Playground and back). All preview actors,
   * animations, overlays, and camera state are already intact — 0ms resume.
   */
  resumed: boolean;
  /** True when a previously saved camera state for this tab was restored. */
  restoredCamera: boolean;
  /** True on the first activation right after `loadAsset` finishes. */
  isInitialActivation: boolean;
}

export interface LifecycleSignal {
  readonly cancelled: boolean;
}

export interface UseAssetEditorLifecycleOptions {
  assetPath: string;
  workspaceMode: WorkspaceMode;
  engine: DojoEngine;
  isActive: boolean;
  /**
   * Runs strictly ONCE per mounted tab (when `assetPath` mounts/changes),
   * NEVER on tab switch. Loads the asset from disk and initializes editor state.
   */
  loadAsset: (signal: LifecycleSignal) => Promise<void>;
  /**
   * Runs whenever the tab becomes active after `loadAsset` has completed.
   * Restores preview scene state when `ctx.resumed === false`.
   */
  onActivate?: (
    ctx: PreviewActivationContext,
    signal: LifecycleSignal,
  ) => void | Promise<void>;
  /**
   * Optional hook invoked when switching away from this tab (tab remains mounted).
   */
  onDeactivate?: () => void;
  /**
   * Optional Cmd/Ctrl+S save handler (automatically active only when `isActive === true`).
   */
  onSave?: () => void | Promise<void>;
  /** Rename migrates memory drafts, baselines and undo documents, never calls onSave. */
  renameDraft: {
    capture: () => AssetEditorDraft;
    restore: (draft: AssetEditorDraft) => void | Promise<void>;
  };
  onLoadError?: (err: unknown) => void;
}

/**
 * Canonical lifecycle hook for all Dojo Asset Editors.
 *
 * Structurally decouples:
 * 1. One-time asset loading & state hydration (bound to `assetPath` mount)
 * 2. Preview scene activation / resume (bound to `isActive` tab switches)
 * 3. Resource cleanup (bound to actual tab close / unmount)
 *
 * Ensures switching between Playground and any Asset Editor tab never reloads
 * assets from disk or drops unsaved edits.
 */
export function useAssetEditorLifecycle({
  assetPath,
  workspaceMode,
  engine,
  isActive,
  loadAsset,
  onActivate,
  onDeactivate,
  onSave,
  renameDraft,
  onLoadError,
}: UseAssetEditorLifecycleOptions): { loading: boolean; loaded: boolean } {
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);

  const loadAssetRef = useRef(loadAsset);
  loadAssetRef.current = loadAsset;
  const onActivateRef = useRef(onActivate);
  onActivateRef.current = onActivate;
  const onDeactivateRef = useRef(onDeactivate);
  onDeactivateRef.current = onDeactivate;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const draftStore = useContext(AssetEditorDraftContext);
  const renameDraftRef = useRef(renameDraft);
  renameDraftRef.current = renameDraft;

  useEffect(() => draftStore?.register(assetPath, () => {
    if (!loaded) throw Error(`Editor is still loading: ${assetPath}`);
    return renameDraftRef.current.capture();
  }), [assetPath, draftStore, loaded]);
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  const hasActivatedOnceRef = useRef(false);
  const initialRestoredCameraRef = useRef(false);

  // 1) One-time asset load per tab mount (NEVER re-runs on tab switch!)
  useEffect(() => {
    const signal = { cancelled: false };
    hasActivatedOnceRef.current = false;
    initialRestoredCameraRef.current = false;
    setLoading(true);
    setLoaded(false);

    if (isActiveRef.current) {
      if (workspaceMode === 'scene_editor' || workspaceMode === 'prefab_editor') startupProgress.beginScene(assetPath);
      const session = engine.activatePreviewSession(assetPath, workspaceMode);
      initialRestoredCameraRef.current = session.restoredCamera;
    }

    const run = async () => {
      try {
        await loadAssetRef.current(signal);
        if (!signal.cancelled) {
          // StrictMode's cancelled first load must not consume the draft transfer.
          const draft = draftStore?.peek(assetPath);
          if (draft) {
            await renameDraftRef.current.restore(draft);
            draftStore?.restored(assetPath, draft);
          }
          startupProgress.scenePrepared(assetPath);
          setLoaded(true);
        }
      } catch (err) {
        if (!signal.cancelled) {
          if (isActiveRef.current && (workspaceMode === 'scene_editor' || workspaceMode === 'prefab_editor')) startupProgress.fail(err);
          onLoadErrorRef.current?.(err);
        }
      } finally {
        if (!signal.cancelled) {
          setLoading(false);
        }
      }
    };

    void run();

    return () => {
      signal.cancelled = true;
      engine.releasePreviewSession(assetPath);
    };
  }, [assetPath, workspaceMode, engine]);

  // 2) Tab activation / deactivation (runs on tab switch, zero disk reload!)
  useEffect(() => {
    if (!loaded || !isActive) return;
    const signal = { cancelled: false };

    let ctx: PreviewActivationContext;
    if (!hasActivatedOnceRef.current) {
      hasActivatedOnceRef.current = true;
      const session =
        engine.getPreviewOwnerId() === assetPath
          ? {
              resumed: false,
              restoredCamera: initialRestoredCameraRef.current,
            }
          : engine.activatePreviewSession(assetPath, workspaceMode);
      ctx = {
        resumed: false,
        restoredCamera: session.restoredCamera,
        isInitialActivation: true,
      };
    } else {
      const session = engine.activatePreviewSession(assetPath, workspaceMode);
      ctx = {
        resumed: session.resumed,
        restoredCamera: session.restoredCamera,
        isInitialActivation: false,
      };
    }

    void onActivateRef.current?.(ctx, signal);

    return () => {
      signal.cancelled = true;
      onDeactivateRef.current?.();
    };
  }, [isActive, loaded, assetPath, workspaceMode, engine]);

  // 3) Tab-scoped Cmd/Ctrl + S shortcut
  useEffect(() => {
    if (!isActive || !onSaveRef.current) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void onSaveRef.current?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive]);

  return { loading, loaded };
}
