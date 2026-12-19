import { defineScript, type ScriptSurfaceFieldApi, type ScriptVec3 } from 'dojo/script';
import {
  DEFAULT_ELEMENTAL_SURFACE_CONFIG,
  DEFAULT_SURFACE_CELL_SIZE,
  ELEM_ELECTRIC,
  ELEM_FIRE,
  ELEM_ICE,
  ELEM_POISON,
  MASK_ALL_ELEMENTS,
  MASK_ELECTRIC,
  MASK_FIRE,
  MASK_ICE,
  MASK_POISON,
  packCellKey,
  packChunkKey,
  SURFACE_BURST_WORDS,
  SURFACE_CHUNK_CELLS,
  SURFACE_CHUNK_MASK,
  SURFACE_CHUNK_SHIFT,
  SURFACE_DELTA_WORDS,
  SURFACE_FLAG_CRYO_POISON,
  SURFACE_FLAG_SPREAD_FRONT,
  SURFACE_FLAG_SUPERCONDUCT,
  SURFACE_FLAG_THERMO_ELECTRIC,
  SURFACE_GROUND_WORDS,
  unpackCellGx,
  unpackCellGz,
  type ElementalSurfaceRuntimeConfig,
  type SurfacePaintCommand,
  type SurfaceQueryPointResult,
} from './ElementalSurfaceTypes';

// ---------------------------------------------------------------------------
// Aux flags & constants
// ---------------------------------------------------------------------------

/** Bit 0: Cryo-poison duration bonus has been granted for the current poison lifetime. */
export const AUX_CRYO_BONUS_APPLIED = 1 << 0;
/** Bit 1: Cell is currently enqueued in the electric+poison spread queue. */
export const AUX_IN_SPREAD_QUEUE = 1 << 1;
/** Bit 2: Cell is currently enqueued in the fire+poison ignite wave queue. */
export const AUX_IN_IGNITE_QUEUE = 1 << 2;
/** Bit 3: Cell is currently enqueued in the renderer dirty list. */
export const AUX_IN_DIRTY_QUEUE = 1 << 3;
/** Bit 4: Cell is currently tracked in the solver thermo-electric dense list. */
export const AUX_IN_THERMO_LIST = 1 << 4;

/**
 * Fade-out quantization threshold (seconds).
 * While `ttl > SURFACE_FADE_THRESHOLD_SEC`, visual target byte is constant `255` (0 deltas emitted).
 * When `0 < ttl <= SURFACE_FADE_THRESHOLD_SEC`, target drops once to `128`; at `<= 0` it emits `0`.
 * Rust smoothly interpolates the visual envelope at 2.4/s.
 */
export const SURFACE_FADE_THRESHOLD_SEC = 0.65;

const DEFAULT_MAX_STEP_HEIGHT = 1.8;
const GROUND_STAGING_CAPACITY = 1024;
const DELTA_STAGING_CAPACITY = 4096;
const BURST_STAGING_CAPACITY = 512;

// ---------------------------------------------------------------------------
// Public readout types
// ---------------------------------------------------------------------------

export interface CellReadout {
  mask: number;
  flags: number;
  groundY: number;
  superconductGroup: number;
  fireTtl: number;
  iceTtl: number;
  electricTtl: number;
  poisonTtl: number;
  sourceFire: number;
  sourceIce: number;
  sourceElectric: number;
  sourcePoison: number;
  teamFire: number;
  teamIce: number;
  teamElectric: number;
  teamPoison: number;
}

export function createCellReadout(): CellReadout {
  return {
    mask: 0,
    flags: 0,
    groundY: 0,
    superconductGroup: 0,
    fireTtl: 0,
    iceTtl: 0,
    electricTtl: 0,
    poisonTtl: 0,
    sourceFire: 0,
    sourceIce: 0,
    sourceElectric: 0,
    sourcePoison: 0,
    teamFire: 0,
    teamIce: 0,
    teamElectric: 0,
    teamPoison: 0,
  };
}

export interface ShapeCollectionResult {
  keys: Int32Array;
  count: number;
  groundYs: Float32Array;
  normalsX: Int8Array;
  normalsZ: Int8Array;
}

// ---------------------------------------------------------------------------
// 16x16 SoA Chunk (256 cells, 100% TypedArrays)
// ---------------------------------------------------------------------------

export class SurfaceChunk {
  readonly cx: number;
  readonly cz: number;
  readonly key: number;
  activeCount = 0;

  readonly mask = new Uint8Array(SURFACE_CHUNK_CELLS);
  readonly flags = new Uint8Array(SURFACE_CHUNK_CELLS);
  readonly auxFlags = new Uint8Array(SURFACE_CHUNK_CELLS);
  readonly ttl = new Float32Array(SURFACE_CHUNK_CELLS * 4);
  readonly maxTtl = new Float32Array(SURFACE_CHUNK_CELLS * 4);
  readonly groundY = new Float32Array(SURFACE_CHUNK_CELLS);
  readonly normalXZ = new Int8Array(SURFACE_CHUNK_CELLS * 2);
  readonly sourceIdx = new Uint16Array(SURFACE_CHUNK_CELLS * 4);
  readonly teamIdx = new Uint16Array(SURFACE_CHUNK_CELLS * 4);
  readonly superconductGroup = new Uint32Array(SURFACE_CHUNK_CELLS);
  readonly lastSyncedW2 = new Uint32Array(SURFACE_CHUNK_CELLS);
  readonly lastSyncedW3 = new Uint32Array(SURFACE_CHUNK_CELLS);

  constructor(cx: number, cz: number, key: number) {
    this.cx = cx;
    this.cz = cz;
    this.key = key;
  }
}

// ---------------------------------------------------------------------------
// ElementalSurfaceGrid
// ---------------------------------------------------------------------------

function clampCellSize(size: number): number {
  if (!Number.isFinite(size) || size <= 0) {
    return DEFAULT_SURFACE_CELL_SIZE;
  }
  return size < 0.15 ? 0.15 : size > 2.0 ? 2.0 : size;
}

function quantizeNormalComponent(n: number): number {
  const scaled = Math.round(n * 127);
  return scaled < -127 ? -127 : scaled > 127 ? 127 : scaled;
}

function channelIntensityByte(mask: number, elemBit: number, ttl: number): number {
  if ((mask & elemBit) === 0 || ttl <= 0) {
    return 0;
  }
  return ttl > SURFACE_FADE_THRESHOLD_SEC ? 255 : 128;
}

export class ElementalSurfaceGrid {
  private _cellSize: number;
  private _invCellSize: number;

  /** Sparse 16x16 chunks keyed by 32-bit `packChunkKey(cx, cz)` (ZERO string keys). */
  private readonly _chunks = new Map<number, SurfaceChunk>();

  /** Pre-allocated dense active cell storage (O(1) swap-remove, zero GC). */
  private _activeKeys = new Int32Array(2048);
  private _activeChunks: Array<SurfaceChunk | undefined> = new Array(2048);
  private _activeLocalIdx = new Uint8Array(2048);
  private _activeCount = 0;
  private readonly _activeIndexByKey = new Map<number, number>();

  /** Pre-allocated dirty cell list for exact incremental renderer sync. */
  private _dirtyKeys = new Int32Array(2048);
  private _dirtyChunks: Array<SurfaceChunk | undefined> = new Array(2048);
  private _dirtyLocalIdx = new Uint8Array(2048);
  private _dirtyCount = 0;

  /** Whole-PIE static ground height & normal cache keyed by `packCellKey(gx, gz)`. */
  private readonly _groundCacheIndex = new Map<number, number>();
  private _groundCacheY = new Float32Array(4096);
  private _groundCacheNormalXZ = new Int8Array(4096 * 2);
  private _groundCacheValid = new Uint8Array(4096);
  private _groundCacheCount = 0;

  /** String-to-u16 interning tables for source entity IDs and team names (`0` = none). */
  private readonly _sourceToIdx = new Map<string, number>();
  private readonly _idxToSource: string[] = [''];
  private readonly _teamToIdx = new Map<string, number>();
  private readonly _idxToTeam: string[] = [''];

  /** Pre-allocated geometric rasterization scratch & output buffers. */
  private _candKeys = new Int32Array(2048);
  private _candRefY = new Float32Array(2048);
  private _uncachedCandIdx = new Int32Array(2048);
  private _shapeKeys = new Int32Array(2048);
  private _shapeGroundYs = new Float32Array(2048);
  private _shapeNormalsX = new Int8Array(2048);
  private _shapeNormalsZ = new Int8Array(2048);
  private readonly _shapeResult: ShapeCollectionResult;

  /** Pre-allocated zero-GC staging buffers (paired u32/f32 views over identical memory). */
  private readonly _groundBatchU32 = new Uint32Array(
    GROUND_STAGING_CAPACITY * SURFACE_GROUND_WORDS,
  );
  private readonly _groundBatchF32 = new Float32Array(this._groundBatchU32.buffer);

  private readonly _deltaU32 = new Uint32Array(DELTA_STAGING_CAPACITY * SURFACE_DELTA_WORDS);
  private readonly _deltaF32 = new Float32Array(this._deltaU32.buffer);

  private _burstU32 = new Uint32Array(BURST_STAGING_CAPACITY * SURFACE_BURST_WORDS);
  private _burstF32 = new Float32Array(this._burstU32.buffer);
  private _burstCapacity = BURST_STAGING_CAPACITY;
  private _burstCount = 0;
  private readonly _burstChunkU32 = new Uint32Array(
    BURST_STAGING_CAPACITY * SURFACE_BURST_WORDS,
  );

  /** Flag set whenever any superconduct cell is added/removed (read by ElementalReactionSolver). */
  private _superconductDirty = false;

  constructor(config?: ElementalSurfaceRuntimeConfig) {
    const cs = clampCellSize(config?.cellSize ?? DEFAULT_ELEMENTAL_SURFACE_CONFIG.cellSize);
    this._cellSize = cs;
    this._invCellSize = 1 / cs;
    this._shapeResult = {
      keys: this._shapeKeys,
      count: 0,
      groundYs: this._shapeGroundYs,
      normalsX: this._shapeNormalsX,
      normalsZ: this._shapeNormalsZ,
    };
  }

  configure(config: ElementalSurfaceRuntimeConfig): void {
    const nextSize = clampCellSize(config.cellSize);
    if (Math.abs(nextSize - this._cellSize) > 1e-5) {
      this._cellSize = nextSize;
      this._invCellSize = 1 / nextSize;
      this.clearAll();
    }
  }

  get cellSize(): number {
    return this._cellSize;
  }

  get activeCount(): number {
    return this._activeCount;
  }

  /** Direct read-only view of dense active cell keys `[0 .. activeCount - 1]` for solver hot loops. */
  get activeKeys(): Int32Array {
    return this._activeKeys;
  }

  /** Parallel chunk array aligned with `activeKeys` for zero-Map-lookup solver iteration. */
  get activeChunks(): readonly (SurfaceChunk | undefined)[] {
    return this._activeChunks;
  }

  /** Parallel local cell index `[0..255]` aligned with `activeKeys`. */
  get activeLocalIndices(): Uint8Array {
    return this._activeLocalIdx;
  }

  get superconductDirty(): boolean {
    return this._superconductDirty;
  }

  markSuperconductDirty(): void {
    this._superconductDirty = true;
  }

  clearSuperconductDirty(): void {
    this._superconductDirty = false;
  }

  worldToGrid(coord: number): number {
    return Math.floor(coord * this._invCellSize);
  }

  gridToWorldCenter(g: number): number {
    return (g + 0.5) * this._cellSize;
  }

  // -------------------------------------------------------------------------
  // Source & Team Interning
  // -------------------------------------------------------------------------

  internSource(entityId?: string): number {
    if (!entityId) {
      return 0;
    }
    const existing = this._sourceToIdx.get(entityId);
    if (existing !== undefined) {
      return existing;
    }
    if (this._idxToSource.length >= 65535) {
      return 0;
    }
    const idx = this._idxToSource.length;
    this._idxToSource.push(entityId);
    this._sourceToIdx.set(entityId, idx);
    return idx;
  }

  resolveSource(idx: number): string | undefined {
    if (idx <= 0 || idx >= this._idxToSource.length) {
      return undefined;
    }
    return this._idxToSource[idx];
  }

  internTeam(team?: string): number {
    if (!team) {
      return 0;
    }
    const existing = this._teamToIdx.get(team);
    if (existing !== undefined) {
      return existing;
    }
    if (this._idxToTeam.length >= 65535) {
      return 0;
    }
    const idx = this._idxToTeam.length;
    this._idxToTeam.push(team);
    this._teamToIdx.set(team, idx);
    return idx;
  }

  resolveTeam(idx: number): string | undefined {
    if (idx <= 0 || idx >= this._idxToTeam.length) {
      return undefined;
    }
    return this._idxToTeam[idx];
  }

  // -------------------------------------------------------------------------
  // Low-level Chunk & Active-Set Access (int-keyed, zero-alloc)
  // -------------------------------------------------------------------------

  cellLocalIndex(gx: number, gz: number): number {
    return ((gz & SURFACE_CHUNK_MASK) << SURFACE_CHUNK_SHIFT) | (gx & SURFACE_CHUNK_MASK);
  }

  getChunk(cx: number, cz: number): SurfaceChunk | undefined {
    return this._chunks.get(packChunkKey(cx, cz));
  }

  getOrCreateChunk(cx: number, cz: number): SurfaceChunk {
    const key = packChunkKey(cx, cz);
    let chunk = this._chunks.get(key);
    if (!chunk) {
      chunk = new SurfaceChunk(cx, cz, key);
      this._chunks.set(key, chunk);
    }
    return chunk;
  }

  getChunkByCoords(gx: number, gz: number): SurfaceChunk | undefined {
    return this._chunks.get(packChunkKey(gx >> SURFACE_CHUNK_SHIFT, gz >> SURFACE_CHUNK_SHIFT));
  }

  getChunkByCellKey(key: number): SurfaceChunk | undefined {
    const gx = unpackCellGx(key);
    const gz = unpackCellGz(key);
    return this._chunks.get(packChunkKey(gx >> SURFACE_CHUNK_SHIFT, gz >> SURFACE_CHUNK_SHIFT));
  }

  getOrCreateChunkByCellKey(key: number): SurfaceChunk {
    const gx = unpackCellGx(key);
    const gz = unpackCellGz(key);
    return this.getOrCreateChunk(gx >> SURFACE_CHUNK_SHIFT, gz >> SURFACE_CHUNK_SHIFT);
  }

  ensureActive(key: number, chunk: SurfaceChunk, localIdx: number): void {
    if (this._activeIndexByKey.has(key)) {
      return;
    }
    const idx = this._activeCount;
    if (idx >= this._activeKeys.length) {
      this._growActiveCapacity(this._activeKeys.length * 2);
    }
    this._activeKeys[idx] = key;
    this._activeChunks[idx] = chunk;
    this._activeLocalIdx[idx] = localIdx;
    this._activeIndexByKey.set(key, idx);
    this._activeCount = idx + 1;
    chunk.activeCount++;
  }

  deactivateCell(key: number, chunk: SurfaceChunk, localIdx: number): void {
    const idx = this._activeIndexByKey.get(key);
    if (idx === undefined) {
      return;
    }
    const last = this._activeCount - 1;
    if (idx !== last) {
      const movedKey = this._activeKeys[last];
      this._activeKeys[idx] = movedKey;
      this._activeChunks[idx] = this._activeChunks[last];
      this._activeLocalIdx[idx] = this._activeLocalIdx[last];
      this._activeIndexByKey.set(movedKey, idx);
    }
    this._activeChunks[last] = undefined;
    this._activeCount = last;
    this._activeIndexByKey.delete(key);
    if (chunk.activeCount > 0) {
      chunk.activeCount--;
    }
    chunk.superconductGroup[localIdx] = 0;
  }

  /** Fast swap-remove by known dense index (used by solver's reverse TTL sweep). */
  deactivateAtDenseIndex(idx: number): void {
    const key = this._activeKeys[idx];
    const chunk = this._activeChunks[idx];
    const localIdx = this._activeLocalIdx[idx];
    const last = this._activeCount - 1;
    if (idx !== last) {
      const movedKey = this._activeKeys[last];
      this._activeKeys[idx] = movedKey;
      this._activeChunks[idx] = this._activeChunks[last];
      this._activeLocalIdx[idx] = this._activeLocalIdx[last];
      this._activeIndexByKey.set(movedKey, idx);
    }
    this._activeChunks[last] = undefined;
    this._activeCount = last;
    this._activeIndexByKey.delete(key);
    if (chunk) {
      if (chunk.activeCount > 0) {
        chunk.activeCount--;
      }
      chunk.superconductGroup[localIdx] = 0;
    }
  }

  markDirty(key: number, chunk: SurfaceChunk, localIdx: number): void {
    if ((chunk.auxFlags[localIdx] & AUX_IN_DIRTY_QUEUE) !== 0) {
      return;
    }
    chunk.auxFlags[localIdx] |= AUX_IN_DIRTY_QUEUE;
    const idx = this._dirtyCount;
    if (idx >= this._dirtyKeys.length) {
      this._growDirtyCapacity(this._dirtyKeys.length * 2);
    }
    this._dirtyKeys[idx] = key;
    this._dirtyChunks[idx] = chunk;
    this._dirtyLocalIdx[idx] = localIdx;
    this._dirtyCount = idx + 1;
  }

  setCellGround(
    chunk: SurfaceChunk,
    localIdx: number,
    groundY: number,
    nxI8: number,
    nzI8: number,
  ): void {
    chunk.groundY[localIdx] = groundY;
    const nOff = localIdx << 1;
    chunk.normalXZ[nOff] = nxI8;
    chunk.normalXZ[nOff + 1] = nzI8;
  }

  // -------------------------------------------------------------------------
  // Geometric Shape Rasterizers (all 5 shapes) + Static Ground Batch Cache
  // -------------------------------------------------------------------------

  collectShapeKeys(
    cmd: SurfacePaintCommand,
    surfaceField?: ScriptSurfaceFieldApi,
  ): ShapeCollectionResult {
    const cs = this._cellSize;
    let candCount = 0;

    switch (cmd.shape) {
      case 'circle': {
        const r = cmd.radius;
        if (!(r > 0)) {
          this._shapeResult.count = 0;
          return this._shapeResult;
        }
        const cx = cmd.center.x;
        const cy = cmd.center.y;
        const cz = cmd.center.z;
        const r2 = r * r;
        const minGx = this.worldToGrid(cx - r);
        const maxGx = this.worldToGrid(cx + r);
        const minGz = this.worldToGrid(cz - r);
        const maxGz = this.worldToGrid(cz + r);
        for (let gz = minGz; gz <= maxGz; gz++) {
          const wz = (gz + 0.5) * cs;
          const dz = wz - cz;
          const dz2 = dz * dz;
          for (let gx = minGx; gx <= maxGx; gx++) {
            const dx = (gx + 0.5) * cs - cx;
            if (dx * dx + dz2 <= r2) {
              candCount = this._pushCandidate(candCount, packCellKey(gx, gz), cy);
            }
          }
        }
        break;
      }

      case 'ring': {
        const rOut = cmd.outerRadius;
        const rIn = cmd.innerRadius > 0 ? cmd.innerRadius : 0;
        if (!(rOut > 0) || rOut < rIn) {
          this._shapeResult.count = 0;
          return this._shapeResult;
        }
        const cx = cmd.center.x;
        const cy = cmd.center.y;
        const cz = cmd.center.z;
        const rIn2 = rIn * rIn;
        const rOut2 = rOut * rOut;
        const minGx = this.worldToGrid(cx - rOut);
        const maxGx = this.worldToGrid(cx + rOut);
        const minGz = this.worldToGrid(cz - rOut);
        const maxGz = this.worldToGrid(cz + rOut);
        for (let gz = minGz; gz <= maxGz; gz++) {
          const dz = (gz + 0.5) * cs - cz;
          const dz2 = dz * dz;
          for (let gx = minGx; gx <= maxGx; gx++) {
            const dx = (gx + 0.5) * cs - cx;
            const d2 = dx * dx + dz2;
            if (d2 >= rIn2 && d2 <= rOut2) {
              candCount = this._pushCandidate(candCount, packCellKey(gx, gz), cy);
            }
          }
        }
        break;
      }

      case 'capsule': {
        const r = cmd.radius;
        if (!(r > 0)) {
          this._shapeResult.count = 0;
          return this._shapeResult;
        }
        const sx = cmd.start.x;
        const sy = cmd.start.y;
        const sz = cmd.start.z;
        const ex = cmd.end.x;
        const ey = cmd.end.y;
        const ez = cmd.end.z;
        const abx = ex - sx;
        const abz = ez - sz;
        const dy = ey - sy;
        const abLen2 = abx * abx + abz * abz;
        const invAbLen2 = abLen2 > 1e-8 ? 1 / abLen2 : 0;
        const r2 = r * r;
        const minX = (sx < ex ? sx : ex) - r;
        const maxX = (sx > ex ? sx : ex) + r;
        const minZ = (sz < ez ? sz : ez) - r;
        const maxZ = (sz > ez ? sz : ez) + r;
        const minGx = this.worldToGrid(minX);
        const maxGx = this.worldToGrid(maxX);
        const minGz = this.worldToGrid(minZ);
        const maxGz = this.worldToGrid(maxZ);
        for (let gz = minGz; gz <= maxGz; gz++) {
          const wz = (gz + 0.5) * cs;
          const apz = wz - sz;
          for (let gx = minGx; gx <= maxGx; gx++) {
            const wx = (gx + 0.5) * cs;
            const apx = wx - sx;
            let t = invAbLen2 > 0 ? (apx * abx + apz * abz) * invAbLen2 : 0;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
            const dx = wx - (sx + abx * t);
            const dz = wz - (sz + abz * t);
            if (dx * dx + dz * dz <= r2) {
              candCount = this._pushCandidate(candCount, packCellKey(gx, gz), sy + dy * t);
            }
          }
        }
        break;
      }

      case 'cone': {
        const len = cmd.length;
        const angleDeg = cmd.angleDeg;
        if (!(len > 0) || !(angleDeg > 0)) {
          this._shapeResult.count = 0;
          return this._shapeResult;
        }
        const dirLen = Math.hypot(cmd.direction.x, cmd.direction.z);
        if (dirLen < 1e-6) {
          this._shapeResult.count = 0;
          return this._shapeResult;
        }
        const dirX = cmd.direction.x / dirLen;
        const dirZ = cmd.direction.z / dirLen;
        const halfRad = (Math.min(angleDeg, 360) * 0.5 * Math.PI) / 180;
        const cosHalf = Math.cos(halfRad);
        const ox = cmd.origin.x;
        const oy = cmd.origin.y;
        const oz = cmd.origin.z;
        const len2 = len * len;
        const minGx = this.worldToGrid(ox - len);
        const maxGx = this.worldToGrid(ox + len);
        const minGz = this.worldToGrid(oz - len);
        const maxGz = this.worldToGrid(oz + len);
        for (let gz = minGz; gz <= maxGz; gz++) {
          const dz = (gz + 0.5) * cs - oz;
          const dz2 = dz * dz;
          for (let gx = minGx; gx <= maxGx; gx++) {
            const dx = (gx + 0.5) * cs - ox;
            const d2 = dx * dx + dz2;
            if (d2 > len2) {
              continue;
            }
            if (d2 < 1e-8) {
              candCount = this._pushCandidate(candCount, packCellKey(gx, gz), oy);
              continue;
            }
            const dot = dx * dirX + dz * dirZ;
            if (dot >= cosHalf * Math.sqrt(d2)) {
              candCount = this._pushCandidate(candCount, packCellKey(gx, gz), oy);
            }
          }
        }
        break;
      }

      case 'polygon': {
        const pts = cmd.points;
        const n = pts.length;
        if (n < 3) {
          this._shapeResult.count = 0;
          return this._shapeResult;
        }
        let minX = pts[0].x;
        let maxX = pts[0].x;
        let minZ = pts[0].z;
        let maxZ = pts[0].z;
        let sumY = pts[0].y;
        for (let i = 1; i < n; i++) {
          const p = pts[i];
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.z < minZ) minZ = p.z;
          if (p.z > maxZ) maxZ = p.z;
          sumY += p.y;
        }
        const refY = cmd.refY !== undefined ? cmd.refY : sumY / n;
        const minGx = this.worldToGrid(minX);
        const maxGx = this.worldToGrid(maxX);
        const minGz = this.worldToGrid(minZ);
        const maxGz = this.worldToGrid(maxZ);
        for (let gz = minGz; gz <= maxGz; gz++) {
          const wz = (gz + 0.5) * cs;
          for (let gx = minGx; gx <= maxGx; gx++) {
            const wx = (gx + 0.5) * cs;
            let inside = false;
            for (let i = 0, j = n - 1; i < n; j = i++) {
              const xi = pts[i].x;
              const zi = pts[i].z;
              const xj = pts[j].x;
              const zj = pts[j].z;
              if ((zi > wz) !== (zj > wz)) {
                const xIntersect = xi + ((wz - zi) * (xj - xi)) / (zj - zi);
                if (wx < xIntersect) {
                  inside = !inside;
                }
              }
            }
            if (inside) {
              candCount = this._pushCandidate(candCount, packCellKey(gx, gz), refY);
            }
          }
        }
        break;
      }
    }

    if (candCount === 0) {
      this._shapeResult.count = 0;
      return this._shapeResult;
    }

    this._ensureShapeCapacity(candCount);

    // Headless mode (no surfaceField): accept every cell at its reference Y with upright normal.
    if (!surfaceField) {
      for (let i = 0; i < candCount; i++) {
        this._shapeKeys[i] = this._candKeys[i];
        this._shapeGroundYs[i] = this._candRefY[i];
        this._shapeNormalsX[i] = 0;
        this._shapeNormalsZ[i] = 0;
      }
      this._shapeResult.keys = this._shapeKeys;
      this._shapeResult.groundYs = this._shapeGroundYs;
      this._shapeResult.normalsX = this._shapeNormalsX;
      this._shapeResult.normalsZ = this._shapeNormalsZ;
      this._shapeResult.count = candCount;
      return this._shapeResult;
    }

    // With surfaceField: resolve static ground cache, batch-sampling all uncached cells at once.
    const maxStepHeight = cmd.options?.maxStepHeight ?? DEFAULT_MAX_STEP_HEIGHT;
    let uncachedCount = 0;
    for (let i = 0; i < candCount; i++) {
      const key = this._candKeys[i];
      if (!this._groundCacheIndex.has(key)) {
        if (uncachedCount >= this._uncachedCandIdx.length) {
          this._growUncachedCapacity(this._uncachedCandIdx.length * 2);
        }
        this._uncachedCandIdx[uncachedCount++] = i;
      }
    }

    if (uncachedCount > 0) {
      let offset = 0;
      while (offset < uncachedCount) {
        const batchCount = Math.min(GROUND_STAGING_CAPACITY, uncachedCount - offset);
        for (let b = 0; b < batchCount; b++) {
          const ci = this._uncachedCandIdx[offset + b];
          const key = this._candKeys[ci];
          const wx = (unpackCellGx(key) + 0.5) * cs;
          const wz = (unpackCellGz(key) + 0.5) * cs;
          const base = b * SURFACE_GROUND_WORDS;
          this._groundBatchF32[base] = wx;
          this._groundBatchF32[base + 1] = this._candRefY[ci];
          this._groundBatchF32[base + 2] = wz;
          this._groundBatchF32[base + 3] = maxStepHeight;
        }
        const processed = surfaceField.sampleGroundBatch(this._groundBatchU32, batchCount);
        const validProcessed = processed < batchCount ? processed : batchCount;
        for (let b = 0; b < validProcessed; b++) {
          const ci = this._uncachedCandIdx[offset + b];
          const key = this._candKeys[ci];
          const base = b * SURFACE_GROUND_WORDS;
          const gy = this._groundBatchF32[base];
          const nx = this._groundBatchF32[base + 1];
          const nz = this._groundBatchF32[base + 2];
          const valid = this._groundBatchU32[base + 3] !== 0 ? 1 : 0;
          this._storeGroundCache(
            key,
            gy,
            quantizeNormalComponent(nx),
            quantizeNormalComponent(nz),
            valid,
          );
        }
        offset += batchCount;
      }
    }

    let outCount = 0;
    for (let i = 0; i < candCount; i++) {
      const key = this._candKeys[i];
      const slot = this._groundCacheIndex.get(key);
      if (slot === undefined || this._groundCacheValid[slot] === 0) {
        continue;
      }
      const gy = this._groundCacheY[slot];
      if (Math.abs(gy - this._candRefY[i]) > maxStepHeight) {
        continue;
      }
      const nOff = slot << 1;
      this._shapeKeys[outCount] = key;
      this._shapeGroundYs[outCount] = gy;
      this._shapeNormalsX[outCount] = this._groundCacheNormalXZ[nOff];
      this._shapeNormalsZ[outCount] = this._groundCacheNormalXZ[nOff + 1];
      outCount++;
    }

    this._shapeResult.keys = this._shapeKeys;
    this._shapeResult.groundYs = this._shapeGroundYs;
    this._shapeResult.normalsX = this._shapeNormalsX;
    this._shapeResult.normalsZ = this._shapeNormalsZ;
    this._shapeResult.count = outCount;
    return this._shapeResult;
  }

  // -------------------------------------------------------------------------
  // Spatial Queries & Area Clearing
  // -------------------------------------------------------------------------

  getCellAtWorld(x: number, z: number, out: CellReadout): boolean {
    const gx = this.worldToGrid(x);
    const gz = this.worldToGrid(z);
    const chunk = this.getChunkByCoords(gx, gz);
    if (!chunk) {
      return false;
    }
    const li = this.cellLocalIndex(gx, gz);
    const mask = chunk.mask[li];
    if (mask === 0) {
      return false;
    }
    const base = li << 2;
    out.mask = mask;
    out.flags = chunk.flags[li];
    out.groundY = chunk.groundY[li];
    out.superconductGroup = chunk.superconductGroup[li];
    out.fireTtl = chunk.ttl[base + ELEM_FIRE];
    out.iceTtl = chunk.ttl[base + ELEM_ICE];
    out.electricTtl = chunk.ttl[base + ELEM_ELECTRIC];
    out.poisonTtl = chunk.ttl[base + ELEM_POISON];
    out.sourceFire = chunk.sourceIdx[base + ELEM_FIRE];
    out.sourceIce = chunk.sourceIdx[base + ELEM_ICE];
    out.sourceElectric = chunk.sourceIdx[base + ELEM_ELECTRIC];
    out.sourcePoison = chunk.sourceIdx[base + ELEM_POISON];
    out.teamFire = chunk.teamIdx[base + ELEM_FIRE];
    out.teamIce = chunk.teamIdx[base + ELEM_ICE];
    out.teamElectric = chunk.teamIdx[base + ELEM_ELECTRIC];
    out.teamPoison = chunk.teamIdx[base + ELEM_POISON];
    return true;
  }

  queryAt(x: number, z: number): SurfaceQueryPointResult | null {
    const gx = this.worldToGrid(x);
    const gz = this.worldToGrid(z);
    const chunk = this.getChunkByCoords(gx, gz);
    if (!chunk) {
      return null;
    }
    const li = this.cellLocalIndex(gx, gz);
    const mask = chunk.mask[li];
    if (mask === 0) {
      return null;
    }
    const base = li << 2;
    return {
      mask,
      flags: chunk.flags[li],
      groundY: chunk.groundY[li],
      superconductGroup: chunk.superconductGroup[li],
      fireTtl: chunk.ttl[base + ELEM_FIRE],
      iceTtl: chunk.ttl[base + ELEM_ICE],
      electricTtl: chunk.ttl[base + ELEM_ELECTRIC],
      poisonTtl: chunk.ttl[base + ELEM_POISON],
    };
  }

  clearArea(center: ScriptVec3, radius: number, mask: number = MASK_ALL_ELEMENTS): number {
    const clearMask = mask & MASK_ALL_ELEMENTS;
    if (!(radius > 0) || clearMask === 0 || this._activeCount === 0) {
      return 0;
    }
    const cs = this._cellSize;
    const cx = center.x;
    const cz = center.z;
    const r2 = radius * radius;
    const minGx = this.worldToGrid(cx - radius);
    const maxGx = this.worldToGrid(cx + radius);
    const minGz = this.worldToGrid(cz - radius);
    const maxGz = this.worldToGrid(cz + radius);
    let clearedCells = 0;

    for (let gz = minGz; gz <= maxGz; gz++) {
      const dz = (gz + 0.5) * cs - cz;
      const dz2 = dz * dz;
      for (let gx = minGx; gx <= maxGx; gx++) {
        const dx = (gx + 0.5) * cs - cx;
        if (dx * dx + dz2 > r2) {
          continue;
        }
        const chunk = this.getChunkByCoords(gx, gz);
        if (!chunk || chunk.activeCount === 0) {
          continue;
        }
        const li = this.cellLocalIndex(gx, gz);
        const oldMask = chunk.mask[li];
        const removed = oldMask & clearMask;
        if (removed === 0) {
          continue;
        }
        const base = li << 2;
        if ((removed & MASK_FIRE) !== 0) {
          chunk.ttl[base + ELEM_FIRE] = 0;
          chunk.maxTtl[base + ELEM_FIRE] = 0;
          chunk.sourceIdx[base + ELEM_FIRE] = 0;
          chunk.teamIdx[base + ELEM_FIRE] = 0;
        }
        if ((removed & MASK_ICE) !== 0) {
          chunk.ttl[base + ELEM_ICE] = 0;
          chunk.maxTtl[base + ELEM_ICE] = 0;
          chunk.sourceIdx[base + ELEM_ICE] = 0;
          chunk.teamIdx[base + ELEM_ICE] = 0;
        }
        if ((removed & MASK_ELECTRIC) !== 0) {
          chunk.ttl[base + ELEM_ELECTRIC] = 0;
          chunk.maxTtl[base + ELEM_ELECTRIC] = 0;
          chunk.sourceIdx[base + ELEM_ELECTRIC] = 0;
          chunk.teamIdx[base + ELEM_ELECTRIC] = 0;
        }
        if ((removed & MASK_POISON) !== 0) {
          chunk.ttl[base + ELEM_POISON] = 0;
          chunk.maxTtl[base + ELEM_POISON] = 0;
          chunk.sourceIdx[base + ELEM_POISON] = 0;
          chunk.teamIdx[base + ELEM_POISON] = 0;
          chunk.auxFlags[li] &= ~AUX_CRYO_BONUS_APPLIED;
        }

        const newMask = oldMask & ~removed;
        chunk.mask[li] = newMask;
        const oldFlags = chunk.flags[li];
        let newFlags = 0;
        if ((newMask & (MASK_FIRE | MASK_ELECTRIC)) === (MASK_FIRE | MASK_ELECTRIC)) {
          newFlags |= SURFACE_FLAG_THERMO_ELECTRIC;
        }
        if ((newMask & (MASK_ICE | MASK_POISON)) === (MASK_ICE | MASK_POISON)) {
          newFlags |= SURFACE_FLAG_CRYO_POISON;
        }
        if ((newMask & (MASK_ICE | MASK_ELECTRIC)) === (MASK_ICE | MASK_ELECTRIC)) {
          newFlags |= SURFACE_FLAG_SUPERCONDUCT;
        }
        if (
          (oldFlags & SURFACE_FLAG_SPREAD_FRONT) !== 0 &&
          (newMask & MASK_ELECTRIC) !== 0 &&
          (newMask & MASK_POISON) === 0
        ) {
          newFlags |= SURFACE_FLAG_SPREAD_FRONT;
        }
        chunk.flags[li] = newFlags;

        if (((oldFlags ^ newFlags) & SURFACE_FLAG_SUPERCONDUCT) !== 0) {
          if ((newFlags & SURFACE_FLAG_SUPERCONDUCT) === 0) {
            chunk.superconductGroup[li] = 0;
          }
          this._superconductDirty = true;
        }

        const key = packCellKey(gx, gz);
        this.markDirty(key, chunk, li);
        if (newMask === 0) {
          this.deactivateCell(key, chunk, li);
        }
        clearedCells++;
      }
    }

    return clearedCells;
  }

  // -------------------------------------------------------------------------
  // Transient Bursts & Zero-Delta Renderer Flush
  // -------------------------------------------------------------------------

  pushBurst(
    kind: number,
    x: number,
    y: number,
    z: number,
    x2 = 0,
    y2 = 0,
    z2 = 0,
    param = 0,
  ): void {
    if (this._burstCount >= this._burstCapacity) {
      this._growBurstCapacity(this._burstCapacity * 2);
    }
    const base = this._burstCount * SURFACE_BURST_WORDS;
    this._burstU32[base] = kind >>> 0;
    this._burstF32[base + 1] = x;
    this._burstF32[base + 2] = y;
    this._burstF32[base + 3] = z;
    this._burstF32[base + 4] = x2;
    this._burstF32[base + 5] = y2;
    this._burstF32[base + 6] = z2;
    this._burstF32[base + 7] = param;
    this._burstCount++;
  }

  flushToRenderer(surfaceField?: ScriptSurfaceFieldApi): {
    deltaCount: number;
    burstCount: number;
  } {
    let totalDeltas = 0;
    let batchDeltas = 0;

    const dirtyCount = this._dirtyCount;
    for (let i = 0; i < dirtyCount; i++) {
      const key = this._dirtyKeys[i];
      const chunk = this._dirtyChunks[i];
      const li = this._dirtyLocalIdx[i];
      this._dirtyChunks[i] = undefined;
      if (!chunk) {
        continue;
      }
      chunk.auxFlags[li] &= ~AUX_IN_DIRTY_QUEUE;

      const mask = chunk.mask[li];
      const flags = chunk.flags[li];
      const base4 = li << 2;
      const r = channelIntensityByte(mask, MASK_FIRE, chunk.ttl[base4 + ELEM_FIRE]);
      const g = channelIntensityByte(mask, MASK_ICE, chunk.ttl[base4 + ELEM_ICE]);
      const b = channelIntensityByte(mask, MASK_ELECTRIC, chunk.ttl[base4 + ELEM_ELECTRIC]);
      const a = channelIntensityByte(mask, MASK_POISON, chunk.ttl[base4 + ELEM_POISON]);

      const nOff = li << 1;
      const nxByte = chunk.normalXZ[nOff] & 0xff;
      const nzByte = chunk.normalXZ[nOff + 1] & 0xff;

      const w2 = ((mask & 0xff) | (nxByte << 8) | (nzByte << 16) | ((flags & 0xff) << 24)) >>> 0;
      const w3 = ((r & 0xff) | ((g & 0xff) << 8) | ((b & 0xff) << 16) | ((a & 0xff) << 24)) >>> 0;

      const prevW2 = chunk.lastSyncedW2[li];
      const prevW3 = chunk.lastSyncedW3[li];

      // Never synced before and currently empty => skip no-op delta.
      if (mask === 0 && prevW3 === 0 && (prevW2 & 0xff) === 0) {
        continue;
      }
      // Exact bit-level change detection: unchanged => emit ZERO bytes!
      if (w2 === prevW2 && w3 === prevW3) {
        continue;
      }

      chunk.lastSyncedW2[li] = w2;
      chunk.lastSyncedW3[li] = w3;

      const dBase = batchDeltas * SURFACE_DELTA_WORDS;
      this._deltaU32[dBase] = key >>> 0;
      this._deltaF32[dBase + 1] = chunk.groundY[li];
      this._deltaU32[dBase + 2] = w2;
      this._deltaU32[dBase + 3] = w3;
      batchDeltas++;
      totalDeltas++;

      if (batchDeltas === DELTA_STAGING_CAPACITY) {
        if (surfaceField) {
          surfaceField.commitCellDeltas(this._deltaU32, batchDeltas);
        }
        batchDeltas = 0;
      }
    }
    this._dirtyCount = 0;

    if (batchDeltas > 0 && surfaceField) {
      surfaceField.commitCellDeltas(this._deltaU32, batchDeltas);
    }

    const totalBursts = this._burstCount;
    if (totalBursts > 0 && surfaceField) {
      if (totalBursts <= BURST_STAGING_CAPACITY) {
        surfaceField.commitBursts(this._burstU32, totalBursts);
      } else {
        let offset = 0;
        while (offset < totalBursts) {
          const count = Math.min(BURST_STAGING_CAPACITY, totalBursts - offset);
          const wordStart = offset * SURFACE_BURST_WORDS;
          const wordCount = count * SURFACE_BURST_WORDS;
          this._burstChunkU32.set(
            this._burstU32.subarray(wordStart, wordStart + wordCount),
            0,
          );
          surfaceField.commitBursts(this._burstChunkU32, count);
          offset += count;
        }
      }
    }
    this._burstCount = 0;

    return { deltaCount: totalDeltas, burstCount: totalBursts };
  }

  clearAll(surfaceField?: ScriptSurfaceFieldApi): void {
    this._chunks.clear();
    for (let i = 0; i < this._activeCount; i++) {
      this._activeChunks[i] = undefined;
    }
    this._activeCount = 0;
    this._activeIndexByKey.clear();

    for (let i = 0; i < this._dirtyCount; i++) {
      this._dirtyChunks[i] = undefined;
    }
    this._dirtyCount = 0;
    this._burstCount = 0;

    this._groundCacheIndex.clear();
    this._groundCacheCount = 0;
    this._superconductDirty = false;

    if (surfaceField) {
      surfaceField.clear();
    }
  }

  // -------------------------------------------------------------------------
  // Internal Buffer Growth & Ground Cache Helpers
  // -------------------------------------------------------------------------

  private _pushCandidate(count: number, key: number, refY: number): number {
    if (count >= this._candKeys.length) {
      const nextCap = this._candKeys.length * 2;
      const nextKeys = new Int32Array(nextCap);
      nextKeys.set(this._candKeys);
      this._candKeys = nextKeys;
      const nextRefY = new Float32Array(nextCap);
      nextRefY.set(this._candRefY);
      this._candRefY = nextRefY;
    }
    this._candKeys[count] = key;
    this._candRefY[count] = refY;
    return count + 1;
  }

  private _ensureShapeCapacity(needed: number): void {
    if (needed <= this._shapeKeys.length) {
      return;
    }
    let nextCap = this._shapeKeys.length;
    while (nextCap < needed) {
      nextCap *= 2;
    }
    this._shapeKeys = new Int32Array(nextCap);
    this._shapeGroundYs = new Float32Array(nextCap);
    this._shapeNormalsX = new Int8Array(nextCap);
    this._shapeNormalsZ = new Int8Array(nextCap);
  }

  private _growUncachedCapacity(nextCap: number): void {
    const next = new Int32Array(nextCap);
    next.set(this._uncachedCandIdx);
    this._uncachedCandIdx = next;
  }

  private _storeGroundCache(
    key: number,
    groundY: number,
    nxI8: number,
    nzI8: number,
    valid: number,
  ): void {
    let slot = this._groundCacheIndex.get(key);
    if (slot === undefined) {
      slot = this._groundCacheCount;
      if (slot >= this._groundCacheY.length) {
        const nextCap = this._groundCacheY.length * 2;
        const nextY = new Float32Array(nextCap);
        nextY.set(this._groundCacheY);
        this._groundCacheY = nextY;
        const nextN = new Int8Array(nextCap * 2);
        nextN.set(this._groundCacheNormalXZ);
        this._groundCacheNormalXZ = nextN;
        const nextV = new Uint8Array(nextCap);
        nextV.set(this._groundCacheValid);
        this._groundCacheValid = nextV;
      }
      this._groundCacheCount = slot + 1;
      this._groundCacheIndex.set(key, slot);
    }
    this._groundCacheY[slot] = groundY;
    const nOff = slot << 1;
    this._groundCacheNormalXZ[nOff] = nxI8;
    this._groundCacheNormalXZ[nOff + 1] = nzI8;
    this._groundCacheValid[slot] = valid;
  }

  private _growActiveCapacity(nextCap: number): void {
    const nextKeys = new Int32Array(nextCap);
    nextKeys.set(this._activeKeys);
    this._activeKeys = nextKeys;
    const nextLi = new Uint8Array(nextCap);
    nextLi.set(this._activeLocalIdx);
    this._activeLocalIdx = nextLi;
    this._activeChunks.length = nextCap;
  }

  private _growDirtyCapacity(nextCap: number): void {
    const nextKeys = new Int32Array(nextCap);
    nextKeys.set(this._dirtyKeys);
    this._dirtyKeys = nextKeys;
    const nextLi = new Uint8Array(nextCap);
    nextLi.set(this._dirtyLocalIdx);
    this._dirtyLocalIdx = nextLi;
    this._dirtyChunks.length = nextCap;
  }

  private _growBurstCapacity(nextCap: number): void {
    const nextU32 = new Uint32Array(nextCap * SURFACE_BURST_WORDS);
    nextU32.set(this._burstU32);
    this._burstU32 = nextU32;
    this._burstF32 = new Float32Array(nextU32.buffer);
    this._burstCapacity = nextCap;
  }
}

export default defineScript({
  displayName: 'Elemental Surface Grid',
  description: 'Zero-GC SoA TypedArray sparse 2.5D grid and shape rasterizer for elemental surfaces.',
});
