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

const proceduralMetaRegistry = new Map<string, VfxProceduralLayerMeta>([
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
