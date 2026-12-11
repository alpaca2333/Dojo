/** Session-local renderer overrides; never written into scene/asset documents. */
export interface RenderFeatures {
  msaa: boolean;
  fxaa: boolean;
  hdr: boolean;
  bloom: boolean;
  tonemapping: boolean;
  depthPrepass: boolean;
  transmission: boolean;
  shadows: boolean;
  directionalLights: boolean;
  pointLights: boolean;
  sky: boolean;
  fog: boolean;
  geometry: boolean;
  vfx: boolean;
  overlays: boolean;
  selectionOutline: boolean;
  debugDraw: boolean;
  stylized: boolean;
  environmentLighting: boolean;
  renderScale: number;
}
export const DEFAULT_RENDER_FEATURES: Readonly<RenderFeatures> = Object.freeze({
  msaa: false, fxaa: true, hdr: true, bloom: true, tonemapping: true, depthPrepass: true,
  transmission: true, shadows: true, directionalLights: true, pointLights: true,
  sky: true, fog: true, geometry: true, vfx: true, overlays: true,
  selectionOutline: true, debugDraw: true, stylized: true, environmentLighting: true,
  renderScale: 1,
});
export type RenderFeatureToggle = Exclude<keyof RenderFeatures, 'renderScale'>;
export function effectiveRenderFeatures(requested: Readonly<RenderFeatures>): RenderFeatures {
  return { ...requested, fxaa: requested.fxaa && !requested.msaa,
    bloom: requested.hdr && requested.bloom, tonemapping: requested.hdr && requested.tonemapping };
}
export function validateRenderFeatures(features: RenderFeatures): RenderFeatures {
  return { ...features, renderScale: Number.isFinite(features.renderScale) ? Math.max(0.25, Math.min(1, features.renderScale)) : 1 };
}
