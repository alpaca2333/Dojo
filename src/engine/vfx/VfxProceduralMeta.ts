/**
 * Pure-data metadata catalog for procedural VFX layer types.
 * Decoupled from Three.js runtime factories so UI editors and schema tools can
 * enumerate available procedural layer types without pulling in WebGL.
 */

export interface VfxProceduralLayerMeta {
  readonly type: string;
  readonly label: string;
  readonly description: string;
  readonly defaultProps: Record<string, unknown>;
}

export const BUILTIN_LIGHTNING_ARC_META: VfxProceduralLayerMeta = {
  type: 'builtin/lightning_arc',
  label: 'Procedural Lightning Arc',
  description:
    'Multi-layered HDR dielectric lightning bolt with braided tendrils, fork branches, endpoint flares, and ionized micro-sparks (wraps LightningEffect.ts).',
  defaultProps: {
    start: [-1.1, 0.4, 0],
    end: [1.1, 1.5, 0],
    preset: 'azure',
    jaggedness: 0.12,
    archHeight: 0.25,
    segments: 44,
    tendrilCount: 2,
    branchCount: 5,
    sparkCount: 16,
    flowSpeed: 1.05,
    crackleRate: 15.0,
    endpointScale: 1.0,
    enablePointLight: false,
    pointLightIntensity: 1.4,
    pointLightDistance: 6.5,
    intensity: 1.0,
  },
};

export const BUILTIN_SHARP_BOLT_META: VfxProceduralLayerMeta = {
  type: 'builtin/sharp_bolt',
  label: 'Sharp Bolt',
  description: 'Two-point lightning with a split return stroke and tapered forks.',
  defaultProps: {
    start: [-1.8, 2.1, 0],
    end: [1.8, 0.45, 0],
    accentColor: '#36cbff',
    intensity: 1,
    width: 1,
    jaggedness: 0.14,
    speed: 1.5,
  },
};

export const CEL_THUNDER_META: VfxProceduralLayerMeta = {
  type: 'builtin/cel_thunder',
  label: 'Cel Thunder · 等密度等离子闪电',
  description: '世界米尺度等密度主电弧 + 双条缠绕汇合副环 + 树枝状细电须与离子微火花，支持单道双色放电（midColor + secondaryColor），长短一致不失真。',
  defaultProps: {
    start: [0.35, 11.5, -0.2],
    end: [0, 0.04, 0],
    width: 0.175,
    jaggedness: 1.0,
    seedOffset: 0,
    midColor: '#1458ff',
    secondaryColor: '#ff2020',
  },
};

export const FULGUR_META: VfxProceduralLayerMeta = {
  type: 'builtin/fulgur',
  label: 'Fulgur · 霜电',
  description: '单通道冷白放电，按图层局部坐标指定起止点。',
  defaultProps: { start: [-1.6, 2.8, 0], end: [1.6, 0.1, 0], width: 0.014 },
};

const proceduralMetaRegistry = new Map<string, VfxProceduralLayerMeta>([
  [CEL_THUNDER_META.type, CEL_THUNDER_META],
  [FULGUR_META.type, FULGUR_META],
  [BUILTIN_SHARP_BOLT_META.type, BUILTIN_SHARP_BOLT_META],
  [BUILTIN_LIGHTNING_ARC_META.type, BUILTIN_LIGHTNING_ARC_META],
]);

export function registerProceduralVfxLayerMeta(
  meta: VfxProceduralLayerMeta,
): VfxProceduralLayerMeta {
  proceduralMetaRegistry.set(meta.type, meta);
  return meta;
}

export function listProceduralVfxLayerMeta(): VfxProceduralLayerMeta[] {
  return Array.from(proceduralMetaRegistry.values());
}

export function getKnownProceduralVfxLayerTypes(): ReadonlySet<string> {
  return new Set(proceduralMetaRegistry.keys());
}
