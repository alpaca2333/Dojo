/**
 * Declarative Anime-Stylized VFX Asset Format (`*.dvfx.json`).
 * Aligned with UE Niagara Stack semantics while remaining flat, strongly typed,
 * and AI-friendly. See `docs/engine/design/vfx-system.md`.
 */

export type VfxCurveInterp = 'linear' | 'step' | 'smooth';

export type VfxScalarCurveKey = [number, number];
export type VfxVec3CurveKey = [number, [number, number, number]];

export type VfxScalarExpr =
  | number
  | string // "$param.<name>"
  | { range: [number, number] }
  | { curve: VfxScalarCurveKey[]; interp?: VfxCurveInterp };

export type VfxVec3Expr =
  | [number, number, number]
  | string // "$param.<name>"
  | { range: [[number, number, number], [number, number, number]] }
  | { curve: VfxVec3CurveKey[]; interp?: VfxCurveInterp };

/** [t, hexColor, optionalAlpha (default 1), optionalHdrMultiplier (default 1)] */
export type VfxGradientStop =
  | [number, string]
  | [number, string, number]
  | [number, string, number, number];

export type VfxColorExpr =
  | string // "#rrggbb" or "$param.<name>"
  | { gradient: VfxGradientStop[] };

export type VfxParamDef =
  | {
      type: 'number';
      default: number;
      min?: number;
      max?: number;
      step?: number;
      label?: string;
    }
  | {
      type: 'color';
      default: string;
      label?: string;
    }
  | {
      type: 'boolean';
      default: boolean;
      label?: string;
    }
  | {
      type: 'vec3';
      default: [number, number, number];
      label?: string;
    }
  | {
      type: 'string';
      default: string;
      label?: string;
    };

export type VfxMaterialBlendMode =
  | 'premultiplied'
  | 'additive'
  | 'alpha'
  | 'multiply';

export interface VfxFlipbookDoc {
  cols: number;
  rows: number;
  fps?: number;
  blendFrames?: boolean;
  loop?: boolean;
}

export interface VfxDissolveDoc {
  progress?: VfxScalarExpr;
  sharpness?: number;
  edgeWidth?: number;
  edgeColor?: string;
  edgeHdr?: number;
  /** When true, particle/mesh customData1.x overrides/adds to dissolve progress. */
  useCustomData1X?: boolean;
}

export interface VfxColorRampDoc {
  outer?: string;
  mid?: string;
  core?: string;
  hdrBoost?: VfxScalarExpr;
  posterizeSteps?: number;
}

export interface VfxFresnelDoc {
  power?: number;
  intensity?: number;
  color?: string;
  invert?: boolean;
}

export interface VfxVertexNoiseDoc {
  amplitude?: VfxScalarExpr;
  frequency?: number;
  speed?: number;
  toonLit?: boolean;
  toonShadowColor?: string;
}

export interface VfxIntersectionDoc {
  width?: number;
  color?: string;
  hdr?: number;
  sharpness?: number;
}

export interface VfxRefractionDoc {
  enabled?: boolean;
  strength?: number;
  chromaticAberration?: number;
  mode?: 'shockwave' | 'gravity';
  distortionTex?: string;
}

export interface VfxCenterErodeDoc {
  /** Radial UV scale of the subtracted center cutout (maps to UE ScaleUVsByCenter). */
  scale?: VfxScalarExpr;
  /** When true, particle/mesh customData1.x adds to erode scale. */
  useCustomData1X?: boolean;
}

export interface VfxStylizedOpacityDoc {
  /** Quantization step count (maps to UE MF_StylizedOpacity AlphaSteps). */
  steps?: number;
  /** Pre-quantization contrast multiplier (default 1.0). */
  contrast?: number;
  /** Blend between quantized (0) and smooth (1) opacity (default 0.0). */
  softness?: number;
}

/**
 * Subtract a constant (or custom1.x) from mainTex.r and use the result as both
 * RGB and alpha. Maps to UE flame graphs of the form `ParticleColor * (tex.R * gain - DynamicParameter.dissolve)`.
 */
export interface VfxSubtractMaskDoc {
  /** Multiplier on mainTex.r before the subtract. UE `T_VFX_FireMagic_Flame` uses 2. */
  gain?: number;
  /** When true (default), subtract particle/mesh customData1.x. */
  useCustomData1X?: boolean;
}

export interface VfxMaterialDoc {
  preset?: 'anime_uber';
  blend?: VfxMaterialBlendMode;
  doubleSided?: boolean;
  depthWrite?: boolean;
  depthTest?: boolean;

  mainTex?: string;
  maskTex?: string;
  dissolveTex?: string;
  distortionTex?: string;

  uvTiling?: [number, number];
  uvOffset?: [number, number];
  uvScroll?: [number, number];
  polarUv?: boolean;

  maskTiling?: [number, number];
  maskScroll?: [number, number];

  dissolveTiling?: [number, number];
  dissolveScroll?: [number, number];

  distortionTiling?: [number, number];
  distortionScroll?: [number, number];
  distortionStrength?: VfxScalarExpr;

  refraction?: boolean | number | VfxRefractionDoc;
  refractionStrength?: number;
  chromaticAberration?: number;
  refractionMode?: 'shockwave' | 'gravity';

  flipbook?: VfxFlipbookDoc;
  dissolve?: VfxDissolveDoc;
  centerErode?: VfxCenterErodeDoc;
  stylizedOpacity?: VfxStylizedOpacityDoc;
  subtractMask?: VfxSubtractMaskDoc;
  colorRamp?: VfxColorRampDoc;
  tintColor?: string;
  opacity?: VfxScalarExpr;
  fresnel?: VfxFresnelDoc;
  vertexNoise?: VfxVertexNoiseDoc;

  cameraOffset?: number;
  depthFade?: number;
  intersection?: VfxIntersectionDoc;
  fogDensity?: number;
}

export interface VfxTimingDoc {
  delay?: number;
  duration?: number;
  loop?: boolean;
}

export interface VfxTransformDoc {
  position?: VfxVec3Expr;
  rotationDeg?: VfxVec3Expr;
  scale?: VfxScalarExpr | VfxVec3Expr;
}

export interface VfxModuleCall {
  type: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface VfxBurstDoc {
  time: number;
  count: VfxScalarExpr;
  cycles?: number;
  interval?: number;
}

export interface VfxSpawnDoc {
  rate?: VfxScalarExpr;
  bursts?: VfxBurstDoc[];
  /**
   * Niagara SpawnPerUnit spacing in meters. Emits one particle each time the
   * owner moves this far, spread along that step, in addition to `rate`. 0 disables.
   */
  spacing?: number;
}

export type VfxParticleRenderMode =
  | 'billboard'
  | 'stretchedBillboard'
  | 'horizontalBillboard'
  | 'mesh';

export interface VfxLayerBaseDoc {
  id: string;
  name?: string;
  enabled?: boolean;
  timing?: VfxTimingDoc;
  transform?: VfxTransformDoc;
  steppedFps?: number;
}

export interface VfxMeshLayerDoc extends VfxLayerBaseDoc {
  kind: 'mesh';
  mesh: string;
  material: VfxMaterialDoc;
  customData1?: [VfxScalarExpr, VfxScalarExpr, VfxScalarExpr, VfxScalarExpr];
  customData2?: [VfxScalarExpr, VfxScalarExpr, VfxScalarExpr, VfxScalarExpr];
}

export interface VfxParticleLayerDoc extends VfxLayerBaseDoc {
  kind: 'particles';
  maxParticles?: number;
  space?: 'local' | 'world';
  spawn?: VfxSpawnDoc;
  init?: VfxModuleCall[];
  update?: VfxModuleCall[];
  render: {
    mode?: VfxParticleRenderMode;
    mesh?: string;
    velocityScale?: number;
    lengthScale?: number;
    material: VfxMaterialDoc;
  };
}

export interface VfxRibbonLayerDoc extends VfxLayerBaseDoc {
  kind: 'ribbon';
  mode?: 'trail' | 'weaponArc';
  maxSegments?: number;
  lifetime?: number;
  minVertexDistance?: number;
  width?: VfxScalarExpr;
  bladeStartOffset?: number;
  bladeLength?: number;
  bladeAxis?: [number, number, number];
  subdivisions?: number;
  uvMode?: 'stretch' | 'tile';
  uvTileLength?: number;
  facing?: 'camera' | 'customUp';
  customUp?: [number, number, number];
  colorOverTrail?: VfxColorExpr;
  material: VfxMaterialDoc;
}

export interface VfxLightLayerDoc extends VfxLayerBaseDoc {
  kind: 'light';
  color?: VfxColorExpr;
  intensity?: VfxScalarExpr;
  distance?: number;
  decay?: number;
}

export interface VfxProceduralLayerDoc extends VfxLayerBaseDoc {
  kind: 'procedural';
  proceduralType: string;
  props?: Record<string, unknown>;
}

export type VfxLayerDoc =
  | VfxMeshLayerDoc
  | VfxParticleLayerDoc
  | VfxRibbonLayerDoc
  | VfxLightLayerDoc
  | VfxProceduralLayerDoc;

export type VfxLayerKind = VfxLayerDoc['kind'];

export interface VfxDocument {
  version: 1;
  name: string;
  description?: string;
  duration: number;
  loop: boolean;
  playbackSpeed?: number;
  steppedFps?: number;
  params: Record<string, VfxParamDef>;
  layers: VfxLayerDoc[];
}

export interface VfxValidationIssue {
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

export function createDefaultVfxDoc(name = 'VFX_NewEffect'): VfxDocument {
  return {
    version: 1,
    name,
    description: 'Stylized anime VFX asset',
    duration: 1.2,
    loop: true,
    playbackSpeed: 1.0,
    steppedFps: 0,
    params: {
      accentColor: {
        type: 'color',
        default: '#ff5a1f',
        label: 'Accent Color',
      },
      scale: {
        type: 'number',
        default: 1.0,
        min: 0.1,
        max: 10,
        step: 0.05,
        label: 'Scale',
      },
      intensity: {
        type: 'number',
        default: 1.0,
        min: 0,
        max: 5,
        step: 0.05,
        label: 'Intensity',
      },
    },
    layers: [
      {
        id: 'ring_wave',
        name: 'Energy Ring',
        kind: 'mesh',
        enabled: true,
        timing: { delay: 0.0, duration: 0.9 },
        mesh: 'builtin://mesh/ringFlat',
        transform: {
          position: [0, 0.05, 0],
          scale: { curve: [[0, 0.2], [0.25, 1.35], [1, 2.0]], interp: 'smooth' },
        },
        material: {
          preset: 'anime_uber',
          blend: 'premultiplied',
          doubleSided: true,
          mainTex: 'builtin://mask/ring',
          dissolveTex: 'builtin://noise/fbm',
          polarUv: false,
          dissolve: {
            progress: { curve: [[0, 0.0], [0.35, 0.1], [1, 1.0]], interp: 'smooth' },
            sharpness: 0.9,
            edgeWidth: 0.12,
            edgeColor: '#fff2cc',
            edgeHdr: 3.2,
          },
          colorRamp: {
            outer: '#1a0612',
            mid: '$param.accentColor',
            core: '#fff8e6',
            hdrBoost: 2.2,
          },
          cameraOffset: 0.04,
        },
      },
      {
        id: 'sparks',
        name: 'Sparks',
        kind: 'particles',
        enabled: true,
        maxParticles: 64,
        space: 'local',
        timing: { delay: 0.0, duration: 1.0 },
        spawn: {
          bursts: [{ time: 0.0, count: { range: [18, 28] } }],
        },
        init: [
          { type: 'shapeRing', radius: 0.35 },
          { type: 'velocityRadial', speed: { range: [2.0, 5.5] }, upwardBias: 0.65 },
          { type: 'lifetime', value: { range: [0.3, 0.7] } },
          { type: 'size', value: { range: [0.06, 0.14] } },
        ],
        update: [
          { type: 'gravity', value: [0, -7.5, 0] },
          { type: 'drag', coefficient: 2.2 },
          { type: 'sizeOverLife', curve: [[0, 1.0], [0.7, 0.85], [1, 0.0]] },
        ],
        render: {
          mode: 'stretchedBillboard',
          velocityScale: 0.06,
          material: {
            preset: 'anime_uber',
            blend: 'additive',
            mainTex: 'builtin://mask/sparkDiamond',
            colorRamp: {
              outer: '#ff3814',
              mid: '$param.accentColor',
              core: '#ffffff',
              hdrBoost: 2.8,
            },
          },
        },
      },
    ],
  };
}

export function normalizeVfxDoc(
  raw: Partial<VfxDocument> | null | undefined,
  fallbackName = 'VFX_Untitled',
): VfxDocument {
  const src = raw && typeof raw === 'object' ? raw : {};
  const duration =
    typeof src.duration === 'number' && Number.isFinite(src.duration) && src.duration > 0.01
      ? src.duration
      : 1.5;
  const playbackSpeed =
    typeof src.playbackSpeed === 'number' &&
    Number.isFinite(src.playbackSpeed) &&
    src.playbackSpeed > 0
      ? src.playbackSpeed
      : 1.0;
  const steppedFps =
    typeof src.steppedFps === 'number' && Number.isFinite(src.steppedFps) && src.steppedFps >= 0
      ? src.steppedFps
      : 0;

  const params: Record<string, VfxParamDef> = {};
  if (src.params && typeof src.params === 'object') {
    for (const [k, v] of Object.entries(src.params)) {
      if (v && typeof v === 'object' && 'type' in v) {
        params[k] = structuredClone(v) as VfxParamDef;
      }
    }
  }

  const layers: VfxLayerDoc[] = [];
  const usedIds = new Set<string>();
  const rawLayers = Array.isArray(src.layers) ? src.layers : [];

  for (let i = 0; i < rawLayers.length; i++) {
    const item = rawLayers[i];
    if (!item || typeof item !== 'object' || typeof item.kind !== 'string') {
      continue;
    }
    const clone = structuredClone(item) as VfxLayerDoc;
    let id = typeof clone.id === 'string' && clone.id.trim() ? clone.id.trim() : `layer_${i + 1}`;
    while (usedIds.has(id)) {
      id = `${id}_${i + 1}`;
    }
    usedIds.add(id);
    clone.id = id;
    if (clone.enabled === undefined) {
      clone.enabled = true;
    }
    if (clone.kind === 'particles') {
      clone.maxParticles = Math.max(1, Math.min(2048, Math.round(clone.maxParticles ?? 128)));
      clone.space = clone.space === 'world' ? 'world' : 'local';
      clone.init = Array.isArray(clone.init) ? clone.init : [];
      clone.update = Array.isArray(clone.update) ? clone.update : [];
      if (!clone.render || typeof clone.render !== 'object') {
        clone.render = { mode: 'billboard', material: { preset: 'anime_uber', blend: 'additive' } };
      }
      if (!clone.render.material) {
        clone.render.material = { preset: 'anime_uber', blend: 'additive' };
      }
    } else if (clone.kind === 'mesh') {
      clone.mesh = typeof clone.mesh === 'string' && clone.mesh ? clone.mesh : 'builtin://mesh/ringFlat';
      if (!clone.material) {
        clone.material = { preset: 'anime_uber', blend: 'additive' };
      }
    } else if (clone.kind === 'ribbon') {
      clone.mode = clone.mode === 'weaponArc' ? 'weaponArc' : 'trail';
      clone.maxSegments = Math.max(4, Math.min(256, Math.round(clone.maxSegments ?? 48)));
      clone.lifetime =
        typeof clone.lifetime === 'number' && clone.lifetime > 0.01 ? clone.lifetime : 0.35;
      if (!clone.material) {
        clone.material = { preset: 'anime_uber', blend: 'premultiplied' };
      }
    } else if (clone.kind === 'procedural') {
      clone.proceduralType =
        typeof clone.proceduralType === 'string' && clone.proceduralType
          ? clone.proceduralType
          : 'builtin/lightning_arc';
      clone.props = clone.props && typeof clone.props === 'object' ? clone.props : {};
    }
    layers.push(clone);
  }

  return {
    version: 1,
    name: typeof src.name === 'string' && src.name.trim() ? src.name.trim() : fallbackName,
    description: typeof src.description === 'string' ? src.description : undefined,
    duration,
    loop: Boolean(src.loop),
    playbackSpeed,
    steppedFps,
    params,
    layers,
  };
}

export function cloneVfxDoc(doc: VfxDocument): VfxDocument {
  return structuredClone(doc);
}

const VALID_KINDS = new Set<VfxLayerKind>([
  'mesh',
  'particles',
  'ribbon',
  'light',
  'procedural',
]);

const VALID_BLENDS = new Set<VfxMaterialBlendMode>([
  'premultiplied',
  'additive',
  'alpha',
  'multiply',
]);

export function validateVfxDoc(
  doc: unknown,
  knownModules?: {
    initTypes?: ReadonlySet<string>;
    updateTypes?: ReadonlySet<string>;
    proceduralTypes?: ReadonlySet<string>;
    builtinUris?: ReadonlySet<string>;
  },
): VfxValidationIssue[] {
  const issues: VfxValidationIssue[] = [];
  if (!doc || typeof doc !== 'object') {
    issues.push({ severity: 'error', path: '$', message: 'VFX document must be an object' });
    return issues;
  }
  const d = doc as Partial<VfxDocument>;
  if (d.version !== 1) {
    issues.push({ severity: 'error', path: '$.version', message: `Unsupported version: ${String(d.version)}` });
  }
  if (typeof d.duration !== 'number' || !Number.isFinite(d.duration) || d.duration <= 0) {
    issues.push({ severity: 'error', path: '$.duration', message: 'duration must be a positive number' });
  }
  if (!Array.isArray(d.layers)) {
    issues.push({ severity: 'error', path: '$.layers', message: 'layers must be an array' });
    return issues;
  }

  const checkUri = (uri: string | undefined, loc: string) => {
    if (!uri) return;
    if (uri.startsWith('builtin://') && knownModules?.builtinUris && !knownModules.builtinUris.has(uri)) {
      issues.push({ severity: 'error', path: loc, message: `Unknown builtin VFX URI "${uri}"` });
    }
  };

  const checkMaterial = (mat: VfxMaterialDoc | undefined, loc: string) => {
    if (!mat || typeof mat !== 'object') {
      issues.push({ severity: 'error', path: loc, message: 'Missing material configuration' });
      return;
    }
    if (mat.blend && !VALID_BLENDS.has(mat.blend)) {
      issues.push({ severity: 'error', path: `${loc}.blend`, message: `Unknown blend mode "${mat.blend}"` });
    }
    checkUri(mat.mainTex, `${loc}.mainTex`);
    checkUri(mat.maskTex, `${loc}.maskTex`);
    checkUri(mat.dissolveTex, `${loc}.dissolveTex`);
    checkUri(mat.distortionTex, `${loc}.distortionTex`);
  };

  const seenIds = new Set<string>();
  for (let i = 0; i < d.layers.length; i++) {
    const layer = d.layers[i];
    const lp = `$.layers[${i}]`;
    if (!layer || typeof layer !== 'object') {
      issues.push({ severity: 'error', path: lp, message: 'Layer must be an object' });
      continue;
    }
    if (!layer.id || typeof layer.id !== 'string') {
      issues.push({ severity: 'error', path: `${lp}.id`, message: 'Layer missing string id' });
    } else if (seenIds.has(layer.id)) {
      issues.push({ severity: 'error', path: `${lp}.id`, message: `Duplicate layer id "${layer.id}"` });
    } else {
      seenIds.add(layer.id);
    }

    if (!VALID_KINDS.has(layer.kind)) {
      issues.push({ severity: 'error', path: `${lp}.kind`, message: `Invalid layer kind "${String(layer.kind)}"` });
      continue;
    }

    if (layer.kind === 'mesh') {
      checkUri(layer.mesh, `${lp}.mesh`);
      checkMaterial(layer.material, `${lp}.material`);
    } else if (layer.kind === 'particles') {
      if (layer.maxParticles !== undefined && (layer.maxParticles < 1 || layer.maxParticles > 2048)) {
        issues.push({
          severity: 'warning',
          path: `${lp}.maxParticles`,
          message: `maxParticles (${layer.maxParticles}) should be between 1 and 2048`,
        });
      }
      if (layer.render?.mode === 'mesh') {
        checkUri(layer.render.mesh, `${lp}.render.mesh`);
      }
      checkMaterial(layer.render?.material, `${lp}.render.material`);
      if (Array.isArray(layer.init) && knownModules?.initTypes) {
        for (let m = 0; m < layer.init.length; m++) {
          const mod = layer.init[m];
          if (mod && typeof mod.type === 'string' && !knownModules.initTypes.has(mod.type)) {
            issues.push({
              severity: 'error',
              path: `${lp}.init[${m}].type`,
              message: `Unknown particle init module "${mod.type}"`,
            });
          }
        }
      }
      if (Array.isArray(layer.update) && knownModules?.updateTypes) {
        for (let m = 0; m < layer.update.length; m++) {
          const mod = layer.update[m];
          if (mod && typeof mod.type === 'string' && !knownModules.updateTypes.has(mod.type)) {
            issues.push({
              severity: 'error',
              path: `${lp}.update[${m}].type`,
              message: `Unknown particle update module "${mod.type}"`,
            });
          }
        }
      }
    } else if (layer.kind === 'ribbon') {
      checkMaterial(layer.material, `${lp}.material`);
    } else if (layer.kind === 'procedural') {
      if (
        knownModules?.proceduralTypes &&
        !knownModules.proceduralTypes.has(layer.proceduralType)
      ) {
        issues.push({
          severity: 'error',
          path: `${lp}.proceduralType`,
          message: `Unknown procedural layer type "${layer.proceduralType}"`,
        });
      }
    }
  }

  return issues;
}
