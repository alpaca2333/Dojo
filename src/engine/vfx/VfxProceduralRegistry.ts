import * as THREE from 'three';
import {
  LIGHTNING_PRESETS,
  LightningArc,
  LightningColorPreset,
} from './LightningEffect';
import { VfxParamValues, extractParamRef } from './VfxValueEval';

export interface VfxProceduralContext {
  readonly headless: boolean;
  readonly seed: number;
  readonly params: VfxParamValues;
  readonly props: Record<string, unknown>;
}

export interface VfxProceduralLayerInstance {
  readonly object3d: THREE.Object3D | null;
  update(
    dt: number,
    layerTime: number,
    normalizedAge: number,
    params: VfxParamValues,
    intensityMultiplier: number,
  ): void;
  setVisible?(visible: boolean): void;
  dispose(): void;
}

export interface VfxProceduralLayerDef {
  readonly type: string;
  readonly label: string;
  readonly description: string;
  readonly defaultProps: Record<string, unknown>;
  create(ctx: VfxProceduralContext): VfxProceduralLayerInstance;
}

const proceduralRegistry = new Map<string, VfxProceduralLayerDef>();

export function defineVfxLayer(def: VfxProceduralLayerDef): VfxProceduralLayerDef {
  proceduralRegistry.set(def.type, def);
  return def;
}

export function getProceduralVfxLayerDef(
  type: string,
): VfxProceduralLayerDef | undefined {
  ensureBuiltInProceduralLayersRegistered();
  return proceduralRegistry.get(type);
}

export function listProceduralVfxLayerDefs(): VfxProceduralLayerDef[] {
  ensureBuiltInProceduralLayersRegistered();
  return Array.from(proceduralRegistry.values());
}

export function getKnownProceduralVfxLayerTypes(): ReadonlySet<string> {
  ensureBuiltInProceduralLayersRegistered();
  return new Set(proceduralRegistry.keys());
}

function resolvePropValue<T>(
  raw: unknown,
  params: VfxParamValues,
  fallback: T,
): T {
  const ref = extractParamRef(raw);
  if (ref && params[ref] !== undefined) {
    return params[ref] as T;
  }
  return raw !== undefined ? (raw as T) : fallback;
}

let builtinsRegistered = false;

export function ensureBuiltInProceduralLayersRegistered(): void {
  if (builtinsRegistered) return;
  builtinsRegistered = true;

  defineVfxLayer({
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
    create(ctx) {
      if (ctx.headless) {
        return {
          object3d: null,
          update() {
            // Deterministic no-op in headless mode
          },
          dispose() {},
        };
      }

      const p = ctx.props;
      const start = resolvePropValue<[number, number, number]>(
        p.start,
        ctx.params,
        [-1.1, 0.4, 0],
      );
      const end = resolvePropValue<[number, number, number]>(
        p.end,
        ctx.params,
        [1.1, 1.5, 0],
      );
      const presetRaw = resolvePropValue<string>(p.preset, ctx.params, 'azure');
      const preset: LightningColorPreset =
        presetRaw in LIGHTNING_PRESETS
          ? (presetRaw as LightningColorPreset)
          : 'azure';
      const customMid = resolvePropValue<string | undefined>(
        p.midColor,
        ctx.params,
        undefined,
      );
      const baseIntensity = Number(
        resolvePropValue(p.intensity, ctx.params, 1.0),
      );

      const arc = new LightningArc({
        start,
        end,
        preset,
        midColor: customMid,
        radius: typeof p.radius === 'number' ? p.radius : undefined,
        jaggedness: Number(p.jaggedness ?? 0.12),
        archHeight: typeof p.archHeight === 'number' ? p.archHeight : 0.25,
        segments: Number(p.segments ?? 44),
        tendrilCount: Number(p.tendrilCount ?? 2),
        branchCount: Number(p.branchCount ?? 5),
        sparkCount: Number(p.sparkCount ?? 16),
        intensity: baseIntensity,
        flowSpeed: Number(p.flowSpeed ?? 1.05),
        crackleRate: Number(p.crackleRate ?? 15.0),
        endpointScale: Number(p.endpointScale ?? 1.0),
        enablePointLight: Boolean(p.enablePointLight ?? false),
        pointLightIntensity: Number(p.pointLightIntensity ?? 1.4),
        pointLightDistance: Number(p.pointLightDistance ?? 6.5),
        seed: (ctx.seed % 1000) * 0.137,
      });

      return {
        object3d: arc.group,
        update(dt, layerTime, _normalizedAge, params, intensityMultiplier) {
          const curStart = resolvePropValue<[number, number, number]>(
            p.start,
            params,
            start,
          );
          const curEnd = resolvePropValue<[number, number, number]>(
            p.end,
            params,
            end,
          );
          arc.setEndpoints(curStart, curEnd);

          const liveMid = resolvePropValue<string | undefined>(
            p.midColor,
            params,
            undefined,
          );
          if (liveMid) {
            arc.setColors(liveMid);
          }

          const liveIntensity =
            Number(resolvePropValue(p.intensity, params, baseIntensity)) *
            intensityMultiplier;
          arc.setIntensity(liveIntensity);
          arc.update(dt, layerTime);
        },
        setVisible(visible) {
          arc.setVisible(visible);
        },
        dispose() {
          arc.dispose();
        },
      };
    },
  });
}
