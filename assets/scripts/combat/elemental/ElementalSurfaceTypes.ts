import { defineScript, type ScriptVec3 } from 'dojo/script';

// ---------------------------------------------------------------------------
// Element indices, bitmasks & visual reaction flags (1:1 mirror with Rust)
// ---------------------------------------------------------------------------

export const ELEM_FIRE = 0 as const;
export const ELEM_ICE = 1 as const;
export const ELEM_ELECTRIC = 2 as const;
export const ELEM_POISON = 3 as const;

export type ElementIndex =
  | typeof ELEM_FIRE
  | typeof ELEM_ICE
  | typeof ELEM_ELECTRIC
  | typeof ELEM_POISON;

export type ElementName = 'fire' | 'ice' | 'electric' | 'poison';

export const MASK_FIRE = 1 << ELEM_FIRE;
export const MASK_ICE = 1 << ELEM_ICE;
export const MASK_ELECTRIC = 1 << ELEM_ELECTRIC;
export const MASK_POISON = 1 << ELEM_POISON;
export const MASK_ALL_ELEMENTS = MASK_FIRE | MASK_ICE | MASK_ELECTRIC | MASK_POISON;

/** Packed into w2 bits [24..31] of SurfaceCellDelta (matches Rust surface_field.rs). */
export const SURFACE_FLAG_THERMO_ELECTRIC = 1 << 0;
export const SURFACE_FLAG_CRYO_POISON = 1 << 1;
export const SURFACE_FLAG_SUPERCONDUCT = 1 << 2;
export const SURFACE_FLAG_SPREAD_FRONT = 1 << 3;

/** Transient visual burst event kinds (matches Rust surface_field.rs). */
export const BURST_STEAM = 1;
export const BURST_IGNITE_BLAST = 2;
export const BURST_THUNDER_WARN = 3;
export const BURST_THUNDER_STRIKE = 4;
export const BURST_SUPERCONDUCT_ARC = 5;

export const SURFACE_DELTA_WORDS = 4;
export const SURFACE_BURST_WORDS = 8;
export const SURFACE_GROUND_WORDS = 4;

export const DEFAULT_SURFACE_CELL_SIZE = 0.4;
export const SURFACE_CHUNK_SHIFT = 4;
export const SURFACE_CHUNK_SIZE = 1 << SURFACE_CHUNK_SHIFT; // 16x16 cells = 6.4m x 6.4m
export const SURFACE_CHUNK_MASK = SURFACE_CHUNK_SIZE - 1;
export const SURFACE_CHUNK_CELLS = SURFACE_CHUNK_SIZE * SURFACE_CHUNK_SIZE; // 256

export function elementNameToIndex(name: ElementName): ElementIndex {
  switch (name) {
    case 'fire':
      return ELEM_FIRE;
    case 'ice':
      return ELEM_ICE;
    case 'electric':
      return ELEM_ELECTRIC;
    case 'poison':
      return ELEM_POISON;
  }
}

export function elementIndexToName(index: ElementIndex): ElementName {
  switch (index) {
    case ELEM_FIRE:
      return 'fire';
    case ELEM_ICE:
      return 'ice';
    case ELEM_ELECTRIC:
      return 'electric';
    case ELEM_POISON:
      return 'poison';
  }
}

/** Pack signed 16-bit cell coordinates `(gx, gz)` into one 32-bit integer key (zero strings). */
export function packCellKey(gx: number, gz: number): number {
  return ((gx & 0xffff) | ((gz & 0xffff) << 16)) | 0;
}

export function unpackCellGx(key: number): number {
  return (key << 16) >> 16;
}

export function unpackCellGz(key: number): number {
  return key >> 16;
}

/** Pack signed 16-bit chunk coordinates `(cx, cz)` into one 32-bit integer key. */
export function packChunkKey(cx: number, cz: number): number {
  return ((cx & 0xffff) | ((cz & 0xffff) << 16)) | 0;
}

// ---------------------------------------------------------------------------
// Configuration & Gameplay API Types
// ---------------------------------------------------------------------------

export interface ElementChannelConfig {
  durationSec: number;
  tickIntervalSec: number;
  tickDamage: number;
  slowFactor: number;
  damageType: string;
}

export interface ElementalReactionConfig {
  thermoBaseIntervalSec: number;
  thermoMinIntervalSec: number;
  thermoWarnSec: number;
  thermoStrikeRadius: number;
  thermoStrikeDamage: number;
  igniteWaveDelaySec: number;
  igniteBlastRadius: number;
  igniteBlastDamage: number;
  igniteHitDebounceSec: number;
  superconductRatio: number;
  superconductMinDamage: number;
  superconductCooldownSec: number;
  superconductVulnBonus: number;
  superconductVulnDurationSec: number;
  cryoPoisonBonusSec: number;
  electricPoisonSpreadSpeedMps: number;
}

export interface ElementalSurfaceRuntimeConfig {
  cellSize: number;
  elements: [
    ElementChannelConfig,
    ElementChannelConfig,
    ElementChannelConfig,
    ElementChannelConfig,
  ];
  reactions: ElementalReactionConfig;
}

export const DEFAULT_ELEMENTAL_SURFACE_CONFIG: ElementalSurfaceRuntimeConfig = {
  cellSize: DEFAULT_SURFACE_CELL_SIZE,
  elements: [
    { durationSec: 6.0, tickIntervalSec: 0.4, tickDamage: 8, slowFactor: 0.0, damageType: 'fire' },
    { durationSec: 7.0, tickIntervalSec: 0.6, tickDamage: 3, slowFactor: 0.3, damageType: 'ice' },
    { durationSec: 6.0, tickIntervalSec: 0.35, tickDamage: 7, slowFactor: 0.0, damageType: 'electric' },
    { durationSec: 7.5, tickIntervalSec: 0.5, tickDamage: 6, slowFactor: 0.0, damageType: 'poison' },
  ],
  reactions: {
    thermoBaseIntervalSec: 2.1,
    thermoMinIntervalSec: 0.45,
    thermoWarnSec: 0.35,
    thermoStrikeRadius: 1.8,
    thermoStrikeDamage: 24,
    igniteWaveDelaySec: 0.045,
    igniteBlastRadius: 1.0,
    igniteBlastDamage: 18,
    igniteHitDebounceSec: 0.15,
    superconductRatio: 0.65,
    superconductMinDamage: 12,
    superconductCooldownSec: 0.25,
    superconductVulnBonus: 0.15,
    superconductVulnDurationSec: 2.0,
    cryoPoisonBonusSec: 3.0,
    electricPoisonSpreadSpeedMps: 2.4,
  },
};

export interface SurfacePaintOptions {
  /** Override element duration (seconds). Defaults to DataTable value. */
  durationSec?: number;
  /** Optional custom tick damage override for this paint source (stored per-cell if > 0). */
  sourceEntityId?: string;
  team?: string;
  /** Max terrain vertical step tolerance from reference Y (default 1.8m). */
  maxStepHeight?: number;
}

export type SurfacePaintCommand =
  | {
      readonly shape: 'circle';
      readonly element: ElementName;
      readonly center: ScriptVec3;
      readonly radius: number;
      readonly options?: SurfacePaintOptions;
    }
  | {
      readonly shape: 'ring';
      readonly element: ElementName;
      readonly center: ScriptVec3;
      readonly innerRadius: number;
      readonly outerRadius: number;
      readonly options?: SurfacePaintOptions;
    }
  | {
      readonly shape: 'capsule';
      readonly element: ElementName;
      readonly start: ScriptVec3;
      readonly end: ScriptVec3;
      readonly radius: number;
      readonly options?: SurfacePaintOptions;
    }
  | {
      readonly shape: 'cone';
      readonly element: ElementName;
      readonly origin: ScriptVec3;
      readonly direction: ScriptVec3;
      readonly length: number;
      readonly angleDeg: number;
      readonly options?: SurfacePaintOptions;
    }
  | {
      readonly shape: 'polygon';
      readonly element: ElementName;
      readonly points: readonly ScriptVec3[];
      readonly refY?: number;
      readonly options?: SurfacePaintOptions;
    };

export interface SurfaceClearCommand {
  readonly center: ScriptVec3;
  readonly radius: number;
  readonly mask?: number;
}

export interface SurfaceQueryPointResult {
  readonly mask: number;
  readonly flags: number;
  readonly groundY: number;
  readonly superconductGroup: number;
  readonly fireTtl: number;
  readonly iceTtl: number;
  readonly electricTtl: number;
  readonly poisonTtl: number;
}

/** World-level signal names for zero-global PIE-isolated gameplay communication. */
export const SIGNAL_SURFACE_PAINT = 'elementalSurface:paint';
export const SIGNAL_SURFACE_CLEAR = 'elementalSurface:clear';
export const SIGNAL_SURFACE_QUERY = 'elementalSurface:query';
export const SIGNAL_COMBAT_ENTITY_DAMAGED = 'combat:entityDamaged';
export const SIGNAL_COMBAT_APPLY_VULNERABILITY = 'combat:applyVulnerability';

export interface VulnerabilityPayload {
  /** Additive damage taken bonus, e.g. 0.15 => +15% damage taken. */
  bonusRatio: number;
  durationSec: number;
  sourceTag?: string;
}

/** Shared AoE reaction event emitted by ElementalReactionSolver and settled by ElementalSurfaceManager. */
export interface ReactionAoeEvent {
  readonly kind: 'ignite_blast' | 'thermo_strike';
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly damage: number;
  readonly damageType: string;
  readonly sourceIdx: number;
  readonly teamIdx: number;
}

export default defineScript({
  displayName: 'Elemental Surface Types',
  description: 'Shared elemental surface constants, schemas, and protocol types.',
});
