import type { GizmoSpace } from '../world/ViewportToolTypes';

export interface EditorPreferences {
  // Viewport & Camera
  lookSensitivity: number;
  invertLookY: boolean;
  zoomSpeed: number;
  defaultGizmoSpace: GizmoSpace;
  defaultGizmoSnap: boolean;

  // Code Editor
  codeFontSizePx: number;
  codeWordWrap: boolean;
  codeTabSize: 2 | 4;

  // Content Browser
  assetBrowserZoom: number;
}

export type EditorPreferencesPatch = Partial<EditorPreferences>;

export const EDITOR_PREFERENCES_STORAGE_KEY = 'dojo.editorPreferences.v1';
export const ASSET_BROWSER_ZOOM_STORAGE_KEY = 'dojo.assetBrowser.zoom';

export const DEFAULT_EDITOR_PREFERENCES: Readonly<EditorPreferences> = Object.freeze({
  lookSensitivity: 1.0,
  invertLookY: false,
  zoomSpeed: 1.0,
  defaultGizmoSpace: 'world',
  defaultGizmoSnap: false,
  codeFontSizePx: 11,
  codeWordWrap: false,
  codeTabSize: 2,
  assetBrowserZoom: 50,
});

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value < min ? min : value > max ? max : value;
}

function sanitizePreferences(
  base: Readonly<EditorPreferences>,
  patch: Record<string, unknown>,
): EditorPreferences {
  const rawTab = patch.codeTabSize;
  const codeTabSize: 2 | 4 =
    rawTab === 2 || rawTab === 4 ? rawTab : base.codeTabSize;
  const rawSpace = patch.defaultGizmoSpace;
  const defaultGizmoSpace: GizmoSpace =
    rawSpace === 'world' || rawSpace === 'local' ? rawSpace : base.defaultGizmoSpace;

  return {
    lookSensitivity: Number(
      clampNumber(patch.lookSensitivity, base.lookSensitivity, 0.25, 3.0).toFixed(2),
    ),
    invertLookY:
      typeof patch.invertLookY === 'boolean' ? patch.invertLookY : base.invertLookY,
    zoomSpeed: Number(
      clampNumber(patch.zoomSpeed, base.zoomSpeed, 0.25, 3.0).toFixed(2),
    ),
    defaultGizmoSpace,
    defaultGizmoSnap:
      typeof patch.defaultGizmoSnap === 'boolean'
        ? patch.defaultGizmoSnap
        : base.defaultGizmoSnap,
    codeFontSizePx: Math.round(
      clampNumber(patch.codeFontSizePx, base.codeFontSizePx, 10, 20),
    ),
    codeWordWrap:
      typeof patch.codeWordWrap === 'boolean' ? patch.codeWordWrap : base.codeWordWrap,
    codeTabSize,
    assetBrowserZoom: Math.round(
      clampNumber(patch.assetBrowserZoom, base.assetBrowserZoom, 0, 100),
    ),
  };
}

function applyDocumentCssVars(prefs: Readonly<EditorPreferences>): void {
  if (typeof document === 'undefined') return;
  document.documentElement.style.setProperty(
    '--dojo-code-font-size',
    `${prefs.codeFontSizePx}px`,
  );
}

function loadInitialPreferences(): EditorPreferences {
  let state: EditorPreferences = { ...DEFAULT_EDITOR_PREFERENCES };
  if (typeof window === 'undefined') return state;
  try {
    const legacyZoom = window.localStorage.getItem(ASSET_BROWSER_ZOOM_STORAGE_KEY);
    if (legacyZoom !== null) {
      const parsedZoom = Number(legacyZoom);
      if (Number.isFinite(parsedZoom)) {
        state = sanitizePreferences(state, { assetBrowserZoom: parsedZoom });
      }
    }
    const raw = window.localStorage.getItem(EDITOR_PREFERENCES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') {
        state = sanitizePreferences(state, parsed as Record<string, unknown>);
      }
    }
  } catch {
    // Ignore storage / malformed JSON errors.
  }
  applyDocumentCssVars(state);
  return state;
}

/**
 * Workstation-local editor preferences persisted in localStorage.
 * Uses leaf subscriptions (`useSyncExternalStore`) so preference edits never
 * trigger full-shell or `DojoEngine` snapshot broadcasts.
 */
class EditorPreferencesStore {
  private state: EditorPreferences = loadInitialPreferences();
  private readonly listeners = new Set<() => void>();

  public get = (): Readonly<EditorPreferences> => this.state;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public update(patch: EditorPreferencesPatch): void {
    const prev = this.state;
    const next = sanitizePreferences(prev, patch as Record<string, unknown>);
    if (
      next.lookSensitivity === prev.lookSensitivity &&
      next.invertLookY === prev.invertLookY &&
      next.zoomSpeed === prev.zoomSpeed &&
      next.defaultGizmoSpace === prev.defaultGizmoSpace &&
      next.defaultGizmoSnap === prev.defaultGizmoSnap &&
      next.codeFontSizePx === prev.codeFontSizePx &&
      next.codeWordWrap === prev.codeWordWrap &&
      next.codeTabSize === prev.codeTabSize &&
      next.assetBrowserZoom === prev.assetBrowserZoom
    ) {
      return;
    }
    this.state = next;
    applyDocumentCssVars(next);
    this.persist(next);
    for (const listener of this.listeners) listener();
  }

  public reset(): void {
    this.update({ ...DEFAULT_EDITOR_PREFERENCES });
  }

  private persist(next: Readonly<EditorPreferences>): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(EDITOR_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
      window.localStorage.setItem(
        ASSET_BROWSER_ZOOM_STORAGE_KEY,
        String(next.assetBrowserZoom),
      );
    } catch {
      // Ignore storage quota errors.
    }
  }
}

export const editorPreferences = new EditorPreferencesStore();
