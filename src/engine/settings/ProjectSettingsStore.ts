import {
  DEFAULT_RENDER_FEATURES,
  type RenderFeatures,
  validateRenderFeatures,
} from '../render/RenderFeatures';
import {
  DEFAULT_DAMAGE_TEXT_STYLE,
  type DamageTextStyle,
  type DamageTextStylePatch,
  sanitizeDamageTextStyle,
} from '../runtime/RuntimeProtocol';
import { DEFAULT_SCENE_PATH } from '../runtime/WasmAssetBridge';

export type ProjectRenderSettings = Pick<
  RenderFeatures,
  | 'renderScale'
  | 'fxaa'
  | 'msaa'
  | 'hdr'
  | 'bloom'
  | 'tonemapping'
  | 'depthPrepass'
  | 'transmission'
  | 'shadows'
  | 'stylized'
  | 'environmentLighting'
  | 'sky'
  | 'fog'
>;

export interface ProjectSettings {
  defaultScenePath: string;
  damageText: DamageTextStyle;
  rendering: ProjectRenderSettings;
}

export const PROJECT_SETTINGS_STORAGE_KEY = 'dojo.projectSettings.v1';

export const DEFAULT_PROJECT_RENDER_SETTINGS: Readonly<ProjectRenderSettings> = Object.freeze({
  renderScale: DEFAULT_RENDER_FEATURES.renderScale,
  fxaa: DEFAULT_RENDER_FEATURES.fxaa,
  msaa: DEFAULT_RENDER_FEATURES.msaa,
  hdr: DEFAULT_RENDER_FEATURES.hdr,
  bloom: DEFAULT_RENDER_FEATURES.bloom,
  tonemapping: DEFAULT_RENDER_FEATURES.tonemapping,
  depthPrepass: DEFAULT_RENDER_FEATURES.depthPrepass,
  transmission: DEFAULT_RENDER_FEATURES.transmission,
  shadows: DEFAULT_RENDER_FEATURES.shadows,
  stylized: DEFAULT_RENDER_FEATURES.stylized,
  environmentLighting: DEFAULT_RENDER_FEATURES.environmentLighting,
  sky: DEFAULT_RENDER_FEATURES.sky,
  fog: DEFAULT_RENDER_FEATURES.fog,
});

export const DEFAULT_PROJECT_SETTINGS: Readonly<ProjectSettings> = Object.freeze({
  defaultScenePath: DEFAULT_SCENE_PATH,
  damageText: DEFAULT_DAMAGE_TEXT_STYLE,
  rendering: DEFAULT_PROJECT_RENDER_SETTINGS,
});

function sanitizeRenderSettings(
  base: Readonly<ProjectRenderSettings>,
  patch: Partial<ProjectRenderSettings>,
): ProjectRenderSettings {
  const merged = validateRenderFeatures({
    ...DEFAULT_RENDER_FEATURES,
    ...base,
    ...patch,
  });
  return {
    renderScale: merged.renderScale,
    fxaa: Boolean(merged.fxaa),
    msaa: Boolean(merged.msaa),
    hdr: Boolean(merged.hdr),
    bloom: Boolean(merged.bloom),
    tonemapping: Boolean(merged.tonemapping),
    depthPrepass: Boolean(merged.depthPrepass),
    transmission: Boolean(merged.transmission),
    shadows: Boolean(merged.shadows),
    stylized: Boolean(merged.stylized),
    environmentLighting: Boolean(merged.environmentLighting),
    sky: Boolean(merged.sky),
    fog: Boolean(merged.fog),
  };
}

function areDamageStylesEqual(
  a: Readonly<DamageTextStyle>,
  b: Readonly<DamageTextStyle>,
): boolean {
  return (
    a.fontSizePx === b.fontSizePx &&
    a.fontWeight === b.fontWeight &&
    a.italicShear === b.italicShear &&
    a.outlineWidth === b.outlineWidth &&
    a.defaultOutlineRgba === b.defaultOutlineRgba &&
    a.letterSpacing === b.letterSpacing &&
    a.risePx === b.risePx &&
    a.spreadXPx === b.spreadXPx &&
    a.spreadYPx === b.spreadYPx
  );
}

function areRenderSettingsEqual(
  a: Readonly<ProjectRenderSettings>,
  b: Readonly<ProjectRenderSettings>,
): boolean {
  return (
    a.renderScale === b.renderScale &&
    a.fxaa === b.fxaa &&
    a.msaa === b.msaa &&
    a.hdr === b.hdr &&
    a.bloom === b.bloom &&
    a.tonemapping === b.tonemapping &&
    a.depthPrepass === b.depthPrepass &&
    a.transmission === b.transmission &&
    a.shadows === b.shadows &&
    a.stylized === b.stylized &&
    a.environmentLighting === b.environmentLighting &&
    a.sky === b.sky &&
    a.fog === b.fog
  );
}

function loadInitialProjectSettings(): ProjectSettings {
  const base: ProjectSettings = {
    defaultScenePath: DEFAULT_SCENE_PATH,
    damageText: { ...DEFAULT_DAMAGE_TEXT_STYLE },
    rendering: { ...DEFAULT_PROJECT_RENDER_SETTINGS },
  };
  if (typeof window === 'undefined') return base;
  try {
    const raw = window.localStorage.getItem(PROJECT_SETTINGS_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return base;
    const defaultScenePath =
      typeof parsed.defaultScenePath === 'string' && parsed.defaultScenePath.trim()
        ? parsed.defaultScenePath.trim()
        : base.defaultScenePath;
    const damageText =
      parsed.damageText && typeof parsed.damageText === 'object'
        ? sanitizeDamageTextStyle(base.damageText, parsed.damageText as DamageTextStylePatch)
        : base.damageText;
    const rendering =
      parsed.rendering && typeof parsed.rendering === 'object'
        ? sanitizeRenderSettings(base.rendering, parsed.rendering as Partial<ProjectRenderSettings>)
        : base.rendering;
    return { defaultScenePath, damageText, rendering };
  } catch {
    return base;
  }
}

export function isDamageTextStyleCustomized(style: Readonly<DamageTextStyle>): boolean {
  return !areDamageStylesEqual(style, DEFAULT_DAMAGE_TEXT_STYLE);
}

/**
 * Project-scoped gameplay & rendering settings persisted across sessions.
 * Keeps PIE runtime isolated: PIE script overrides do not mutate saved project settings.
 */
class ProjectSettingsStore {
  private state: ProjectSettings = loadInitialProjectSettings();
  private readonly listeners = new Set<() => void>();

  public get = (): Readonly<ProjectSettings> => this.state;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public setDefaultScenePath(scenePath: string): void {
    const nextPath = scenePath.trim() || DEFAULT_SCENE_PATH;
    if (nextPath === this.state.defaultScenePath) return;
    this.state = { ...this.state, defaultScenePath: nextPath };
    this.persistAndEmit();
  }

  public setDamageText(patch: DamageTextStylePatch): DamageTextStyle {
    const next = sanitizeDamageTextStyle(this.state.damageText, patch);
    if (areDamageStylesEqual(next, this.state.damageText)) return this.state.damageText;
    this.state = { ...this.state, damageText: next };
    this.persistAndEmit();
    return next;
  }

  public resetDamageText(): DamageTextStyle {
    return this.setDamageText({ ...DEFAULT_DAMAGE_TEXT_STYLE });
  }

  public setRendering(patch: Partial<ProjectRenderSettings>): ProjectRenderSettings {
    const next = sanitizeRenderSettings(this.state.rendering, patch);
    if (areRenderSettingsEqual(next, this.state.rendering)) return this.state.rendering;
    this.state = { ...this.state, rendering: next };
    this.persistAndEmit();
    return next;
  }

  public resetRendering(): ProjectRenderSettings {
    return this.setRendering({ ...DEFAULT_PROJECT_RENDER_SETTINGS });
  }

  public resetAll(): void {
    this.state = {
      defaultScenePath: DEFAULT_SCENE_PATH,
      damageText: { ...DEFAULT_DAMAGE_TEXT_STYLE },
      rendering: { ...DEFAULT_PROJECT_RENDER_SETTINGS },
    };
    this.persistAndEmit();
  }

  private persistAndEmit(): void {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(
          PROJECT_SETTINGS_STORAGE_KEY,
          JSON.stringify(this.state),
        );
      } catch {
        // Ignore storage quota errors.
      }
    }
    for (const listener of this.listeners) listener();
  }
}

export const projectSettings = new ProjectSettingsStore();
