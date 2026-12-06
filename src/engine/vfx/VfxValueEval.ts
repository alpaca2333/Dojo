import * as THREE from 'three';
import {
  VfxColorExpr,
  VfxCurveInterp,
  VfxGradientStop,
  VfxParamDef,
  VfxScalarCurveKey,
  VfxScalarExpr,
  VfxVec3CurveKey,
  VfxVec3Expr,
} from './VfxTypes';

/**
 * Deterministic 32-bit PRNG (Mulberry32) for reproducible VFX simulation,
 * timeline scrubbing, headless verification, and MCP contact sheets.
 */
export class VfxPrng {
  private state: number;

  constructor(seed = 1337) {
    this.state = (Math.imul(Math.floor(seed) | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
    if (this.state === 0) this.state = 0x6d2b79f5;
  }

  public reset(seed: number): void {
    this.state = (Math.imul(Math.floor(seed) | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
    if (this.state === 0) this.state = 0x6d2b79f5;
  }

  /** Returns a float in [0, 1). */
  public next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Returns a float in [min, max]. */
  public range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  /** Returns a float in [-1, 1]. */
  public signed(): number {
    return this.next() * 2.0 - 1.0;
  }
}

export type VfxParamValues = Record<string, unknown>;

export function buildDefaultParamValues(
  defs: Record<string, VfxParamDef>,
  overrides?: VfxParamValues,
): VfxParamValues {
  const out: VfxParamValues = {};
  for (const [k, def] of Object.entries(defs)) {
    if (overrides && overrides[k] !== undefined) {
      out[k] = Array.isArray(overrides[k]) ? [...(overrides[k] as number[])] : overrides[k];
    } else if (Array.isArray(def.default)) {
      out[k] = [...def.default];
    } else {
      out[k] = def.default;
    }
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (out[k] === undefined && v !== undefined) {
        out[k] = v;
      }
    }
  }
  return out;
}

export function extractParamRef(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.startsWith('$param.')) {
    return raw.slice(7);
  }
  return null;
}

export function parseHexColorInto(
  raw: string | undefined,
  fallbackHex: number,
  out: THREE.Color,
): THREE.Color {
  if (!raw || typeof raw !== 'string') {
    return out.setHex(fallbackHex);
  }
  const s = raw.trim();
  if (s.startsWith('#')) {
    const hex = Number.parseInt(s.slice(1), 16);
    if (Number.isFinite(hex)) {
      return out.setHex(hex);
    }
  }
  try {
    return out.set(s);
  } catch {
    return out.setHex(fallbackHex);
  }
}

const LUT_SIZE = 65;

export interface CompiledScalarExpr {
  kind: 'const' | 'range' | 'curve' | 'param';
  constVal: number;
  minVal: number;
  maxVal: number;
  lut: Float32Array | null;
  paramKey: string | null;
}

export interface CompiledVec3Expr {
  kind: 'const' | 'range' | 'curve' | 'param';
  constVal: [number, number, number];
  minVal: [number, number, number];
  maxVal: [number, number, number];
  lutX: Float32Array | null;
  lutY: Float32Array | null;
  lutZ: Float32Array | null;
  paramKey: string | null;
}

export interface CompiledColorExpr {
  kind: 'const' | 'param' | 'gradient';
  r: number;
  g: number;
  b: number;
  a: number;
  hdr: number;
  paramKey: string | null;
  /** Interleaved [r, g, b, a] * LUT_SIZE (rgb pre-multiplied by hdr) */
  lut: Float32Array | null;
}

function sampleScalarKeys(
  keys: readonly VfxScalarCurveKey[],
  t: number,
  interp: VfxCurveInterp,
): number {
  if (keys.length === 0) return 0;
  if (keys.length === 1 || t <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return last[1];

  for (let i = 0; i < keys.length - 1; i++) {
    const k0 = keys[i];
    const k1 = keys[i + 1];
    if (t >= k0[0] && t <= k1[0]) {
      const span = Math.max(1e-6, k1[0] - k0[0]);
      let u = (t - k0[0]) / span;
      if (interp === 'step') return k0[1];
      if (interp === 'smooth') u = u * u * (3 - 2 * u);
      return k0[1] + (k1[1] - k0[1]) * u;
    }
  }
  return last[1];
}

export function compileScalarExpr(
  expr: VfxScalarExpr | undefined,
  fallback = 0,
): CompiledScalarExpr {
  if (typeof expr === 'number' && Number.isFinite(expr)) {
    return {
      kind: 'const',
      constVal: expr,
      minVal: expr,
      maxVal: expr,
      lut: null,
      paramKey: null,
    };
  }
  const paramKey = extractParamRef(expr);
  if (paramKey) {
    return {
      kind: 'param',
      constVal: fallback,
      minVal: fallback,
      maxVal: fallback,
      lut: null,
      paramKey,
    };
  }
  if (expr && typeof expr === 'object') {
    if ('range' in expr && Array.isArray(expr.range)) {
      const a = Number(expr.range[0] ?? fallback);
      const b = Number(expr.range[1] ?? a);
      return {
        kind: 'range',
        constVal: (a + b) * 0.5,
        minVal: a,
        maxVal: b,
        lut: null,
        paramKey: null,
      };
    }
    if ('curve' in expr && Array.isArray(expr.curve) && expr.curve.length > 0) {
      const sorted = expr.curve
        .map((k): VfxScalarCurveKey => [Number(k[0] ?? 0), Number(k[1] ?? fallback)])
        .sort((a, b) => a[0] - b[0]);
      const interp: VfxCurveInterp = expr.interp ?? 'linear';
      const lut = new Float32Array(LUT_SIZE);
      for (let i = 0; i < LUT_SIZE; i++) {
        lut[i] = sampleScalarKeys(sorted, i / (LUT_SIZE - 1), interp);
      }
      return {
        kind: 'curve',
        constVal: lut[0],
        minVal: lut[0],
        maxVal: lut[LUT_SIZE - 1],
        lut,
        paramKey: null,
      };
    }
  }
  return {
    kind: 'const',
    constVal: fallback,
    minVal: fallback,
    maxVal: fallback,
    lut: null,
    paramKey: null,
  };
}

export function evalScalarExpr(
  compiled: CompiledScalarExpr,
  t: number,
  params?: VfxParamValues,
  prng?: VfxPrng,
): number {
  switch (compiled.kind) {
    case 'const':
      return compiled.constVal;
    case 'param': {
      const v = compiled.paramKey && params ? params[compiled.paramKey] : undefined;
      return typeof v === 'number' && Number.isFinite(v) ? v : compiled.constVal;
    }
    case 'range':
      return prng
        ? prng.range(compiled.minVal, compiled.maxVal)
        : compiled.constVal;
    case 'curve': {
      const lut = compiled.lut!;
      const clamped = t <= 0 ? 0 : t >= 1 ? 1 : t;
      const f = clamped * (LUT_SIZE - 1);
      const i0 = Math.floor(f);
      const i1 = i0 < LUT_SIZE - 1 ? i0 + 1 : LUT_SIZE - 1;
      const frac = f - i0;
      return lut[i0] + (lut[i1] - lut[i0]) * frac;
    }
  }
}

export function compileVec3Expr(
  expr: VfxVec3Expr | VfxScalarExpr | undefined,
  fallback: [number, number, number] = [0, 0, 0],
): CompiledVec3Expr {
  if (typeof expr === 'number' && Number.isFinite(expr)) {
    return {
      kind: 'const',
      constVal: [expr, expr, expr],
      minVal: [expr, expr, expr],
      maxVal: [expr, expr, expr],
      lutX: null,
      lutY: null,
      lutZ: null,
      paramKey: null,
    };
  }
  if (Array.isArray(expr)) {
    const v: [number, number, number] = [
      Number(expr[0] ?? fallback[0]),
      Number(expr[1] ?? fallback[1]),
      Number(expr[2] ?? fallback[2]),
    ];
    return {
      kind: 'const',
      constVal: v,
      minVal: v,
      maxVal: v,
      lutX: null,
      lutY: null,
      lutZ: null,
      paramKey: null,
    };
  }
  const paramKey = extractParamRef(expr);
  if (paramKey) {
    return {
      kind: 'param',
      constVal: [...fallback],
      minVal: [...fallback],
      maxVal: [...fallback],
      lutX: null,
      lutY: null,
      lutZ: null,
      paramKey,
    };
  }
  if (expr && typeof expr === 'object') {
    if ('range' in expr && Array.isArray(expr.range)) {
      const r0 = expr.range[0];
      const r1 = expr.range[1];
      const minV: [number, number, number] = Array.isArray(r0)
        ? [Number(r0[0] ?? 0), Number(r0[1] ?? 0), Number(r0[2] ?? 0)]
        : [Number(r0 ?? 0), Number(r0 ?? 0), Number(r0 ?? 0)];
      const maxV: [number, number, number] = Array.isArray(r1)
        ? [Number(r1[0] ?? 0), Number(r1[1] ?? 0), Number(r1[2] ?? 0)]
        : [Number(r1 ?? 0), Number(r1 ?? 0), Number(r1 ?? 0)];
      return {
        kind: 'range',
        constVal: [
          (minV[0] + maxV[0]) * 0.5,
          (minV[1] + maxV[1]) * 0.5,
          (minV[2] + maxV[2]) * 0.5,
        ],
        minVal: minV,
        maxVal: maxV,
        lutX: null,
        lutY: null,
        lutZ: null,
        paramKey: null,
      };
    }
    if ('curve' in expr && Array.isArray(expr.curve) && expr.curve.length > 0) {
      const firstVal = expr.curve[0][1];
      const interp: VfxCurveInterp = expr.interp ?? 'linear';
      const lutX = new Float32Array(LUT_SIZE);
      const lutY = new Float32Array(LUT_SIZE);
      const lutZ = new Float32Array(LUT_SIZE);

      if (Array.isArray(firstVal)) {
        const sorted = (expr.curve as VfxVec3CurveKey[])
          .map((k): VfxVec3CurveKey => [
            Number(k[0] ?? 0),
            [
              Number(k[1]?.[0] ?? fallback[0]),
              Number(k[1]?.[1] ?? fallback[1]),
              Number(k[1]?.[2] ?? fallback[2]),
            ],
          ])
          .sort((a, b) => a[0] - b[0]);
        const kx: VfxScalarCurveKey[] = sorted.map((k) => [k[0], k[1][0]]);
        const ky: VfxScalarCurveKey[] = sorted.map((k) => [k[0], k[1][1]]);
        const kz: VfxScalarCurveKey[] = sorted.map((k) => [k[0], k[1][2]]);
        for (let i = 0; i < LUT_SIZE; i++) {
          const t = i / (LUT_SIZE - 1);
          lutX[i] = sampleScalarKeys(kx, t, interp);
          lutY[i] = sampleScalarKeys(ky, t, interp);
          lutZ[i] = sampleScalarKeys(kz, t, interp);
        }
      } else {
        const sorted = (expr.curve as VfxScalarCurveKey[])
          .map((k): VfxScalarCurveKey => [Number(k[0] ?? 0), Number(k[1] ?? 1)])
          .sort((a, b) => a[0] - b[0]);
        for (let i = 0; i < LUT_SIZE; i++) {
          const v = sampleScalarKeys(sorted, i / (LUT_SIZE - 1), interp);
          lutX[i] = v;
          lutY[i] = v;
          lutZ[i] = v;
        }
      }

      return {
        kind: 'curve',
        constVal: [lutX[0], lutY[0], lutZ[0]],
        minVal: [lutX[0], lutY[0], lutZ[0]],
        maxVal: [lutX[LUT_SIZE - 1], lutY[LUT_SIZE - 1], lutZ[LUT_SIZE - 1]],
        lutX,
        lutY,
        lutZ,
        paramKey: null,
      };
    }
  }
  return {
    kind: 'const',
    constVal: [...fallback],
    minVal: [...fallback],
    maxVal: [...fallback],
    lutX: null,
    lutY: null,
    lutZ: null,
    paramKey: null,
  };
}

export function evalVec3Expr(
  compiled: CompiledVec3Expr,
  t: number,
  out: THREE.Vector3,
  params?: VfxParamValues,
  prng?: VfxPrng,
): THREE.Vector3 {
  switch (compiled.kind) {
    case 'const':
      return out.set(compiled.constVal[0], compiled.constVal[1], compiled.constVal[2]);
    case 'param': {
      const v = compiled.paramKey && params ? params[compiled.paramKey] : undefined;
      if (typeof v === 'number' && Number.isFinite(v)) {
        return out.set(v, v, v);
      }
      if (Array.isArray(v) && v.length >= 3) {
        return out.set(Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 0));
      }
      return out.set(compiled.constVal[0], compiled.constVal[1], compiled.constVal[2]);
    }
    case 'range':
      if (prng) {
        return out.set(
          prng.range(compiled.minVal[0], compiled.maxVal[0]),
          prng.range(compiled.minVal[1], compiled.maxVal[1]),
          prng.range(compiled.minVal[2], compiled.maxVal[2]),
        );
      }
      return out.set(compiled.constVal[0], compiled.constVal[1], compiled.constVal[2]);
    case 'curve': {
      const clamped = t <= 0 ? 0 : t >= 1 ? 1 : t;
      const f = clamped * (LUT_SIZE - 1);
      const i0 = Math.floor(f);
      const i1 = i0 < LUT_SIZE - 1 ? i0 + 1 : LUT_SIZE - 1;
      const frac = f - i0;
      const lx = compiled.lutX!;
      const ly = compiled.lutY!;
      const lz = compiled.lutZ!;
      return out.set(
        lx[i0] + (lx[i1] - lx[i0]) * frac,
        ly[i0] + (ly[i1] - ly[i0]) * frac,
        lz[i0] + (lz[i1] - lz[i0]) * frac,
      );
    }
  }
}

const _tmpColor = new THREE.Color();

export function compileColorExpr(
  expr: VfxColorExpr | undefined,
  fallbackHex = 0xffffff,
): CompiledColorExpr {
  const paramKey = extractParamRef(expr);
  if (paramKey) {
    _tmpColor.setHex(fallbackHex);
    return {
      kind: 'param',
      r: _tmpColor.r,
      g: _tmpColor.g,
      b: _tmpColor.b,
      a: 1,
      hdr: 1,
      paramKey,
      lut: null,
    };
  }
  if (typeof expr === 'string') {
    parseHexColorInto(expr, fallbackHex, _tmpColor);
    return {
      kind: 'const',
      r: _tmpColor.r,
      g: _tmpColor.g,
      b: _tmpColor.b,
      a: 1,
      hdr: 1,
      paramKey: null,
      lut: null,
    };
  }
  if (expr && typeof expr === 'object' && Array.isArray(expr.gradient) && expr.gradient.length > 0) {
    const stops = expr.gradient
      .map((s: VfxGradientStop) => {
        parseHexColorInto(s[1], fallbackHex, _tmpColor);
        const alpha = s.length >= 3 && typeof s[2] === 'number' ? s[2] : 1.0;
        const hdr = s.length >= 4 && typeof s[3] === 'number' ? s[3] : 1.0;
        return {
          t: Number(s[0] ?? 0),
          r: _tmpColor.r * hdr,
          g: _tmpColor.g * hdr,
          b: _tmpColor.b * hdr,
          a: alpha,
        };
      })
      .sort((a, b) => a.t - b.t);

    const lut = new Float32Array(LUT_SIZE * 4);
    for (let i = 0; i < LUT_SIZE; i++) {
      const t = i / (LUT_SIZE - 1);
      let s0 = stops[0];
      let s1 = stops[stops.length - 1];
      if (t <= s0.t) {
        s1 = s0;
      } else if (t >= s1.t) {
        s0 = s1;
      } else {
        for (let j = 0; j < stops.length - 1; j++) {
          if (t >= stops[j].t && t <= stops[j + 1].t) {
            s0 = stops[j];
            s1 = stops[j + 1];
            break;
          }
        }
      }
      const span = Math.max(1e-6, s1.t - s0.t);
      const u = s0 === s1 ? 0 : (t - s0.t) / span;
      const o = i * 4;
      lut[o] = s0.r + (s1.r - s0.r) * u;
      lut[o + 1] = s0.g + (s1.g - s0.g) * u;
      lut[o + 2] = s0.b + (s1.b - s0.b) * u;
      lut[o + 3] = s0.a + (s1.a - s0.a) * u;
    }

    return {
      kind: 'gradient',
      r: lut[0],
      g: lut[1],
      b: lut[2],
      a: lut[3],
      hdr: 1,
      paramKey: null,
      lut,
    };
  }

  _tmpColor.setHex(fallbackHex);
  return {
    kind: 'const',
    r: _tmpColor.r,
    g: _tmpColor.g,
    b: _tmpColor.b,
    a: 1,
    hdr: 1,
    paramKey: null,
    lut: null,
  };
}

export interface ColorEvalOut {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function evalColorExpr(
  compiled: CompiledColorExpr,
  t: number,
  out: ColorEvalOut,
  params?: VfxParamValues,
): ColorEvalOut {
  switch (compiled.kind) {
    case 'const':
      out.r = compiled.r;
      out.g = compiled.g;
      out.b = compiled.b;
      out.a = compiled.a;
      return out;
    case 'param': {
      const raw = compiled.paramKey && params ? params[compiled.paramKey] : undefined;
      if (typeof raw === 'string') {
        parseHexColorInto(raw, 0xffffff, _tmpColor);
        out.r = _tmpColor.r;
        out.g = _tmpColor.g;
        out.b = _tmpColor.b;
        out.a = 1;
        return out;
      }
      out.r = compiled.r;
      out.g = compiled.g;
      out.b = compiled.b;
      out.a = compiled.a;
      return out;
    }
    case 'gradient': {
      const lut = compiled.lut!;
      const clamped = t <= 0 ? 0 : t >= 1 ? 1 : t;
      const f = clamped * (LUT_SIZE - 1);
      const i0 = Math.floor(f);
      const i1 = i0 < LUT_SIZE - 1 ? i0 + 1 : LUT_SIZE - 1;
      const frac = f - i0;
      const o0 = i0 * 4;
      const o1 = i1 * 4;
      out.r = lut[o0] + (lut[o1] - lut[o0]) * frac;
      out.g = lut[o0 + 1] + (lut[o1 + 1] - lut[o0 + 1]) * frac;
      out.b = lut[o0 + 2] + (lut[o1 + 2] - lut[o0 + 2]) * frac;
      out.a = lut[o0 + 3] + (lut[o1 + 3] - lut[o0 + 3]) * frac;
      return out;
    }
  }
}

export function resolveColorParamString(
  raw: string | undefined,
  fallbackHex: number,
  params: VfxParamValues | undefined,
  out: THREE.Color,
): THREE.Color {
  const ref = extractParamRef(raw);
  if (ref && params && typeof params[ref] === 'string') {
    return parseHexColorInto(params[ref] as string, fallbackHex, out);
  }
  return parseHexColorInto(raw, fallbackHex, out);
}
