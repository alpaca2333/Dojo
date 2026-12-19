import { defineScript, type ScriptSurfaceFieldApi } from 'dojo/script';
import {
  BURST_IGNITE_BLAST,
  BURST_STEAM,
  BURST_THUNDER_STRIKE,
  BURST_THUNDER_WARN,
  DEFAULT_ELEMENTAL_SURFACE_CONFIG,
  ELEM_ELECTRIC,
  ELEM_FIRE,
  ELEM_ICE,
  ELEM_POISON,
  elementNameToIndex,
  MASK_ELECTRIC,
  MASK_FIRE,
  MASK_ICE,
  MASK_POISON,
  packCellKey,
  SURFACE_FLAG_CRYO_POISON,
  SURFACE_FLAG_SPREAD_FRONT,
  SURFACE_FLAG_SUPERCONDUCT,
  SURFACE_FLAG_THERMO_ELECTRIC,
  unpackCellGx,
  unpackCellGz,
  type ElementalSurfaceRuntimeConfig,
  type ReactionAoeEvent,
  type SurfacePaintCommand,
} from './ElementalSurfaceTypes';
import {
  AUX_CRYO_BONUS_APPLIED,
  AUX_IN_IGNITE_QUEUE,
  AUX_IN_SPREAD_QUEUE,
  AUX_IN_THERMO_LIST,
  ElementalSurfaceGrid,
  SURFACE_FADE_THRESHOLD_SEC,
  type SurfaceChunk,
} from './ElementalSurfaceGrid';

// 8-neighbor offsets and Euclidean distance multipliers (1.0 orthogonal, sqrt(2) diagonal)
const NEIGHBOR_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const NEIGHBOR_DZ = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
const NEIGHBOR_DIAG = new Float32Array([
  Math.SQRT2,
  1,
  Math.SQRT2,
  1,
  1,
  Math.SQRT2,
  1,
  Math.SQRT2,
]);

const MAX_THERMO_STRIKES_PER_STEP = 4;
const STEAM_BURST_DIRECT_LIMIT = 64;

export class ElementalReactionSolver {
  private readonly _grid: ElementalSurfaceGrid;
  private _config: ElementalSurfaceRuntimeConfig;

  /** Pre-allocated dense list of thermo-electric (Fire + Electric) cell keys. */
  private _thermoKeys = new Int32Array(512);
  private _thermoCount = 0;
  private readonly _thermoIndexByKey = new Map<number, number>();
  private _thermoAccumSec = 0;

  /** Deterministic fast xorshift32 PRNG state for zero-GC thermo strike cell selection. */
  private _rngState = 0x9e3779b9;

  /** Pre-allocated pending thunder strike warnings (warn -> strike after thermoWarnSec). */
  private _strikeX = new Float32Array(64);
  private _strikeY = new Float32Array(64);
  private _strikeZ = new Float32Array(64);
  private _strikeTimer = new Float32Array(64);
  private _strikeSourceIdx = new Uint16Array(64);
  private _strikeTeamIdx = new Uint16Array(64);
  private _strikeCount = 0;

  /** Pre-allocated Fire + Poison ignite chain-detonation wave queue. */
  private _igniteKey = new Int32Array(1024);
  private _igniteDelay = new Float32Array(1024);
  private _igniteDuration = new Float32Array(1024);
  private _igniteSourceIdx = new Uint16Array(1024);
  private _igniteTeamIdx = new Uint16Array(1024);
  private _igniteCount = 0;

  /** Pre-allocated scratch arrays for ignite entries firing on the current step. */
  private _firedIgniteKey = new Int32Array(512);
  private _firedIgniteDuration = new Float32Array(512);
  private _firedIgniteSourceIdx = new Uint16Array(512);
  private _firedIgniteTeamIdx = new Uint16Array(512);

  /** Pre-allocated Electric + Poison conductive spread wavefront queue. */
  private _spreadKey = new Int32Array(1024);
  private _spreadProgress = new Float32Array(1024);
  private _spreadStepRate = new Float32Array(1024);
  private _spreadSourceIdx = new Uint16Array(1024);
  private _spreadTeamIdx = new Uint16Array(1024);
  private _spreadCount = 0;

  /** Pre-allocated scratch arrays for spread entries completing infection on the current step. */
  private _infectedKey = new Int32Array(512);
  private _infectedSourceIdx = new Uint16Array(512);
  private _infectedTeamIdx = new Uint16Array(512);

  /** Pre-allocated BFS queue for lazy superconduct 8-connected component labeling. */
  private _bfsQueue = new Int32Array(1024);

  /** AoE events triggered directly during `paint()` (drained on the next `step()`). */
  private readonly _pendingImmediateAoe: ReactionAoeEvent[] = [];

  constructor(grid: ElementalSurfaceGrid, config?: ElementalSurfaceRuntimeConfig) {
    this._grid = grid;
    this._config = config ?? DEFAULT_ELEMENTAL_SURFACE_CONFIG;
  }

  configure(config: ElementalSurfaceRuntimeConfig): void {
    this._config = config;
    this._grid.configure(config);
  }

  // -------------------------------------------------------------------------
  // Public API: paint, step, getSuperconductGroupAt, clear
  // -------------------------------------------------------------------------

  paint(cmd: SurfacePaintCommand, surfaceField?: ScriptSurfaceFieldApi): number {
    const elemIdx = elementNameToIndex(cmd.element);
    const elemCfg = this._config.elements[elemIdx];
    const opt = cmd.options;
    const durationSec =
      opt?.durationSec !== undefined && opt.durationSec > 0
        ? opt.durationSec
        : elemCfg.durationSec;
    const sourceIdx = this._grid.internSource(opt?.sourceEntityId);
    const teamIdx = this._grid.internTeam(opt?.team);

    const shape = this._grid.collectShapeKeys(cmd, surfaceField);
    const count = shape.count;
    if (count === 0) {
      return 0;
    }

    const keys = shape.keys;
    const groundYs = shape.groundYs;
    const normalsX = shape.normalsX;
    const normalsZ = shape.normalsZ;
    let affected = 0;
    let steamBurstCount = 0;

    for (let i = 0; i < count; i++) {
      const key = keys[i];
      const gx = unpackCellGx(key);
      const gz = unpackCellGz(key);
      const chunk = this._grid.getOrCreateChunkByCellKey(key);
      const li = this._grid.cellLocalIndex(gx, gz);
      this._grid.setCellGround(chunk, li, groundYs[i], normalsX[i], normalsZ[i]);

      const mask = chunk.mask[li];
      const base4 = li << 2;

      if (elemIdx === ELEM_FIRE) {
        // Reaction 1: Fire + Ice => immediate mutual annihilation + steam burst.
        if ((mask & MASK_ICE) !== 0) {
          this._clearChannel(chunk, li, ELEM_FIRE);
          this._clearChannel(chunk, li, ELEM_ICE);
          this._recomputeFlags(key, chunk, li);
          this._grid.markDirty(key, chunk, li);
          if (chunk.mask[li] === 0) {
            this._grid.deactivateCell(key, chunk, li);
          }
          if (steamBurstCount < STEAM_BURST_DIRECT_LIMIT || (steamBurstCount & 3) === 0) {
            this._grid.pushBurst(
              BURST_STEAM,
              this._grid.gridToWorldCenter(gx),
              chunk.groundY[li],
              this._grid.gridToWorldCenter(gz),
              0,
              0,
              0,
              this._grid.cellSize,
            );
          }
          steamBurstCount++;
          affected++;
          continue;
        }

        // Reaction 3: Fire + Poison => immediate ignite explosion + chain wave.
        if ((mask & MASK_POISON) !== 0) {
          this._igniteCell(key, gx, gz, chunk, li, durationSec, sourceIdx, teamIdx, null);
          affected++;
          continue;
        }

        // Standard Fire paint (coexists with Electric => thermo-electric).
        const prevTtl = chunk.ttl[base4 + ELEM_FIRE];
        const nextTtl = prevTtl > durationSec ? prevTtl : durationSec;
        chunk.ttl[base4 + ELEM_FIRE] = nextTtl;
        if (nextTtl > chunk.maxTtl[base4 + ELEM_FIRE]) {
          chunk.maxTtl[base4 + ELEM_FIRE] = nextTtl;
        }
        if (sourceIdx !== 0 || (mask & MASK_FIRE) === 0) {
          chunk.sourceIdx[base4 + ELEM_FIRE] = sourceIdx;
        }
        if (teamIdx !== 0 || (mask & MASK_FIRE) === 0) {
          chunk.teamIdx[base4 + ELEM_FIRE] = teamIdx;
        }
        chunk.mask[li] = mask | MASK_FIRE;
        this._grid.ensureActive(key, chunk, li);
        this._recomputeFlags(key, chunk, li);
        this._grid.markDirty(key, chunk, li);
        affected++;
      } else if (elemIdx === ELEM_ICE) {
        // Reaction 1: Ice + Fire => immediate mutual annihilation + steam burst.
        if ((mask & MASK_FIRE) !== 0) {
          this._clearChannel(chunk, li, ELEM_FIRE);
          this._clearChannel(chunk, li, ELEM_ICE);
          this._recomputeFlags(key, chunk, li);
          this._grid.markDirty(key, chunk, li);
          if (chunk.mask[li] === 0) {
            this._grid.deactivateCell(key, chunk, li);
          }
          if (steamBurstCount < STEAM_BURST_DIRECT_LIMIT || (steamBurstCount & 3) === 0) {
            this._grid.pushBurst(
              BURST_STEAM,
              this._grid.gridToWorldCenter(gx),
              chunk.groundY[li],
              this._grid.gridToWorldCenter(gz),
              0,
              0,
              0,
              this._grid.cellSize,
            );
          }
          steamBurstCount++;
          affected++;
          continue;
        }

        // Standard Ice paint (coexists with Electric => superconduct, Poison => cryo-poison).
        const prevTtl = chunk.ttl[base4 + ELEM_ICE];
        const nextTtl = prevTtl > durationSec ? prevTtl : durationSec;
        chunk.ttl[base4 + ELEM_ICE] = nextTtl;
        if (nextTtl > chunk.maxTtl[base4 + ELEM_ICE]) {
          chunk.maxTtl[base4 + ELEM_ICE] = nextTtl;
        }
        if (sourceIdx !== 0 || (mask & MASK_ICE) === 0) {
          chunk.sourceIdx[base4 + ELEM_ICE] = sourceIdx;
        }
        if (teamIdx !== 0 || (mask & MASK_ICE) === 0) {
          chunk.teamIdx[base4 + ELEM_ICE] = teamIdx;
        }
        chunk.mask[li] = mask | MASK_ICE;
        if ((mask & MASK_POISON) !== 0) {
          this._applyCryoPoisonBonusIfNeeded(chunk, li);
        }
        this._grid.ensureActive(key, chunk, li);
        this._recomputeFlags(key, chunk, li);
        this._grid.markDirty(key, chunk, li);
        affected++;
      } else if (elemIdx === ELEM_ELECTRIC) {
        // Electric coexists with Fire, Ice, and Poison.
        const prevTtl = chunk.ttl[base4 + ELEM_ELECTRIC];
        const nextTtl = prevTtl > durationSec ? prevTtl : durationSec;
        chunk.ttl[base4 + ELEM_ELECTRIC] = nextTtl;
        if (nextTtl > chunk.maxTtl[base4 + ELEM_ELECTRIC]) {
          chunk.maxTtl[base4 + ELEM_ELECTRIC] = nextTtl;
        }
        if (sourceIdx !== 0 || (mask & MASK_ELECTRIC) === 0) {
          chunk.sourceIdx[base4 + ELEM_ELECTRIC] = sourceIdx;
        }
        if (teamIdx !== 0 || (mask & MASK_ELECTRIC) === 0) {
          chunk.teamIdx[base4 + ELEM_ELECTRIC] = teamIdx;
        }
        const nextMask = mask | MASK_ELECTRIC;
        chunk.mask[li] = nextMask;
        this._grid.ensureActive(key, chunk, li);
        this._recomputeFlags(key, chunk, li);
        this._grid.markDirty(key, chunk, li);

        // Reaction 6: Electric + Poison conductive spread.
        if ((nextMask & MASK_POISON) !== 0) {
          this._enqueueSpreadNeighbors(
            gx,
            gz,
            chunk.sourceIdx[base4 + ELEM_POISON],
            chunk.teamIdx[base4 + ELEM_POISON],
          );
        } else {
          this._enqueueSelfIfAdjacentElectricPoison(key, gx, gz, chunk, li);
        }
        affected++;
      } else {
        // ELEM_POISON
        // Reaction 3: Poison onto Fire => immediate ignite explosion + chain wave.
        if ((mask & MASK_FIRE) !== 0) {
          const existingFireTtl = chunk.ttl[base4 + ELEM_FIRE];
          const fireDefaultDur = this._config.elements[ELEM_FIRE].durationSec;
          const fireDur = existingFireTtl > fireDefaultDur ? existingFireTtl : fireDefaultDur;
          const blastSource =
            chunk.sourceIdx[base4 + ELEM_FIRE] !== 0
              ? chunk.sourceIdx[base4 + ELEM_FIRE]
              : sourceIdx;
          const blastTeam =
            chunk.teamIdx[base4 + ELEM_FIRE] !== 0 ? chunk.teamIdx[base4 + ELEM_FIRE] : teamIdx;
          this._igniteCell(key, gx, gz, chunk, li, fireDur, blastSource, blastTeam, null);
          affected++;
          continue;
        }

        // Standard Poison paint (coexists with Ice => cryo-poison, Electric => spread).
        const prevTtl = chunk.ttl[base4 + ELEM_POISON];
        const nextTtl = prevTtl > durationSec ? prevTtl : durationSec;
        chunk.ttl[base4 + ELEM_POISON] = nextTtl;
        if (nextTtl > chunk.maxTtl[base4 + ELEM_POISON]) {
          chunk.maxTtl[base4 + ELEM_POISON] = nextTtl;
        }
        if (sourceIdx !== 0 || (mask & MASK_POISON) === 0) {
          chunk.sourceIdx[base4 + ELEM_POISON] = sourceIdx;
        }
        if (teamIdx !== 0 || (mask & MASK_POISON) === 0) {
          chunk.teamIdx[base4 + ELEM_POISON] = teamIdx;
        }
        const nextMask = mask | MASK_POISON;
        chunk.mask[li] = nextMask;
        chunk.auxFlags[li] &= ~AUX_IN_SPREAD_QUEUE;
        if ((nextMask & MASK_ICE) !== 0) {
          this._applyCryoPoisonBonusIfNeeded(chunk, li);
        }
        this._grid.ensureActive(key, chunk, li);
        this._recomputeFlags(key, chunk, li);
        this._grid.markDirty(key, chunk, li);

        if ((nextMask & MASK_ELECTRIC) !== 0) {
          this._enqueueSpreadNeighbors(gx, gz, sourceIdx, teamIdx);
        }
        affected++;
      }
    }

    return affected;
  }

  step(dt: number, outAoeEvents: ReactionAoeEvent[]): void {
    // 1. Drain any immediate AoE events generated during paint() before this step.
    const pendingLen = this._pendingImmediateAoe.length;
    if (pendingLen > 0) {
      for (let i = 0; i < pendingLen; i++) {
        outAoeEvents.push(this._pendingImmediateAoe[i]);
      }
      this._pendingImmediateAoe.length = 0;
    }

    if (!(dt > 0)) {
      this._rebuildSuperconductGroupsIfDirty();
      return;
    }

    // 2. TTL decay over dense active cells (reverse loop for safe O(1) swap-remove).
    this._stepActiveTtls(dt);

    // 3. Reaction 3: Fire + Poison chain-detonation wave queue.
    if (this._igniteCount > 0) {
      this._stepIgniteWave(dt, outAoeEvents);
    }

    // 4. Reaction 6: Electric + Poison conductive spread wavefront queue.
    if (this._spreadCount > 0) {
      this._stepSpreadWave(dt, outAoeEvents);
    }

    // 5. Reaction 2: Fire + Electric random thunder warning & strike scheduler.
    if (this._strikeCount > 0 || this._thermoCount > 0) {
      this._stepThermoElectric(dt, outAoeEvents);
    }

    // 6. Reaction 4: Lazy rebuild of superconduct 8-connected components if topology changed.
    this._rebuildSuperconductGroupsIfDirty();
  }

  getSuperconductGroupAt(x: number, y: number, z: number, maxVerticalDist = 1.6): number {
    this._rebuildSuperconductGroupsIfDirty();
    const gx = this._grid.worldToGrid(x);
    const gz = this._grid.worldToGrid(z);
    const chunk = this._grid.getChunkByCoords(gx, gz);
    if (!chunk) {
      return 0;
    }
    const li = this._grid.cellLocalIndex(gx, gz);
    if ((chunk.flags[li] & SURFACE_FLAG_SUPERCONDUCT) === 0) {
      return 0;
    }
    if (Math.abs(chunk.groundY[li] - y) > maxVerticalDist) {
      return 0;
    }
    return chunk.superconductGroup[li];
  }

  clear(): void {
    // Clear solver-owned aux bits on any still-active grid cells to keep invariants intact.
    const activeCount = this._grid.activeCount;
    const activeChunks = this._grid.activeChunks;
    const activeLi = this._grid.activeLocalIndices;
    for (let i = 0; i < activeCount; i++) {
      const chunk = activeChunks[i];
      if (chunk) {
        const li = activeLi[i];
        chunk.auxFlags[li] &= ~(AUX_IN_IGNITE_QUEUE | AUX_IN_SPREAD_QUEUE | AUX_IN_THERMO_LIST);
        chunk.flags[li] &= ~SURFACE_FLAG_SPREAD_FRONT;
      }
    }

    this._thermoCount = 0;
    this._thermoIndexByKey.clear();
    this._thermoAccumSec = 0;
    this._strikeCount = 0;
    this._igniteCount = 0;
    this._spreadCount = 0;
    this._pendingImmediateAoe.length = 0;
  }

  // -------------------------------------------------------------------------
  // Step 2: Zero-GC Active TTL Decay + Cryo-Poison Freeze
  // -------------------------------------------------------------------------

  private _stepActiveTtls(dt: number): void {
    const activeCount = this._grid.activeCount;
    if (activeCount === 0) {
      return;
    }
    const activeKeys = this._grid.activeKeys;
    const activeChunks = this._grid.activeChunks;
    const activeLocalIdx = this._grid.activeLocalIndices;
    const fadeThreshold = SURFACE_FADE_THRESHOLD_SEC;
    const mFire = MASK_FIRE;
    const mIce = MASK_ICE;
    const mElec = MASK_ELECTRIC;
    const mPoison = MASK_POISON;
    const eFire = ELEM_FIRE;
    const eIce = ELEM_ICE;
    const eElec = ELEM_ELECTRIC;
    const ePoison = ELEM_POISON;

    for (let i = activeCount - 1; i >= 0; i--) {
      const chunk = activeChunks[i];
      if (!chunk) {
        continue;
      }
      const li = activeLocalIdx[i];
      let mask = chunk.mask[li];
      if (mask === 0) {
        this._grid.deactivateAtDenseIndex(i);
        continue;
      }

      const base4 = li << 2;
      const ttl = chunk.ttl;
      const hasIceAtStart = (mask & mIce) !== 0;
      let expiredAny = false;
      let crossedFade = false;

      // Fire (0)
      if ((mask & mFire) !== 0) {
        const prev = ttl[base4 + eFire];
        const next = prev - dt;
        if (next <= 0) {
          this._clearChannel(chunk, li, eFire);
          mask &= ~mFire;
          expiredAny = true;
        } else {
          ttl[base4 + eFire] = next;
          if (prev > fadeThreshold && next <= fadeThreshold) {
            crossedFade = true;
          }
        }
      }

      // Ice (1)
      if ((mask & mIce) !== 0) {
        const prev = ttl[base4 + eIce];
        const next = prev - dt;
        if (next <= 0) {
          this._clearChannel(chunk, li, eIce);
          mask &= ~mIce;
          expiredAny = true;
        } else {
          ttl[base4 + eIce] = next;
          if (prev > fadeThreshold && next <= fadeThreshold) {
            crossedFade = true;
          }
        }
      }

      // Electric (2)
      if ((mask & mElec) !== 0) {
        const prev = ttl[base4 + eElec];
        const next = prev - dt;
        if (next <= 0) {
          this._clearChannel(chunk, li, eElec);
          mask &= ~mElec;
          expiredAny = true;
        } else {
          ttl[base4 + eElec] = next;
          if (prev > fadeThreshold && next <= fadeThreshold) {
            crossedFade = true;
          }
        }
      }

      // Poison (3) — Reaction 5: FROZEN while Ice was active on this cell!
      if ((mask & mPoison) !== 0 && !hasIceAtStart) {
        const prev = ttl[base4 + ePoison];
        const next = prev - dt;
        if (next <= 0) {
          this._clearChannel(chunk, li, ePoison);
          mask &= ~mPoison;
          expiredAny = true;
        } else {
          ttl[base4 + ePoison] = next;
          if (prev > fadeThreshold && next <= fadeThreshold) {
            crossedFade = true;
          }
        }
      }

      if (expiredAny) {
        const key = activeKeys[i];
        this._recomputeFlags(key, chunk, li);
        this._grid.markDirty(key, chunk, li);
        if (chunk.mask[li] === 0) {
          this._grid.deactivateAtDenseIndex(i);
        }
      } else if (crossedFade) {
        this._grid.markDirty(activeKeys[i], chunk, li);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Reaction 3: Fire + Poison Chain-Detonation Wave
  // -------------------------------------------------------------------------

  private _igniteCell(
    key: number,
    gx: number,
    gz: number,
    chunk: SurfaceChunk,
    li: number,
    fireDurationSec: number,
    sourceIdx: number,
    teamIdx: number,
    outAoeEvents: ReactionAoeEvent[] | null,
  ): void {
    const base4 = li << 2;
    // Clear poison completely.
    this._clearChannel(chunk, li, ELEM_POISON);
    chunk.auxFlags[li] &= ~(AUX_IN_IGNITE_QUEUE | AUX_IN_SPREAD_QUEUE);

    // Set / refresh fire on the cell.
    const prevFire = chunk.ttl[base4 + ELEM_FIRE];
    const nextFire = prevFire > fireDurationSec ? prevFire : fireDurationSec;
    chunk.ttl[base4 + ELEM_FIRE] = nextFire;
    if (nextFire > chunk.maxTtl[base4 + ELEM_FIRE]) {
      chunk.maxTtl[base4 + ELEM_FIRE] = nextFire;
    }
    if (sourceIdx !== 0 || (chunk.mask[li] & MASK_FIRE) === 0) {
      chunk.sourceIdx[base4 + ELEM_FIRE] = sourceIdx;
    }
    if (teamIdx !== 0 || (chunk.mask[li] & MASK_FIRE) === 0) {
      chunk.teamIdx[base4 + ELEM_FIRE] = teamIdx;
    }
    chunk.mask[li] |= MASK_FIRE;

    this._grid.ensureActive(key, chunk, li);
    this._recomputeFlags(key, chunk, li);
    this._grid.markDirty(key, chunk, li);

    // Emit BURST_IGNITE_BLAST and ReactionAoeEvent('ignite_blast').
    const wx = this._grid.gridToWorldCenter(gx);
    const wy = chunk.groundY[li];
    const wz = this._grid.gridToWorldCenter(gz);
    const blastRadius = this._config.reactions.igniteBlastRadius;
    this._grid.pushBurst(BURST_IGNITE_BLAST, wx, wy, wz, 0, 0, 0, blastRadius);

    const evt: ReactionAoeEvent = {
      kind: 'ignite_blast',
      x: wx,
      y: wy,
      z: wz,
      radius: blastRadius,
      damage: this._config.reactions.igniteBlastDamage,
      damageType: 'fire',
      sourceIdx,
      teamIdx,
    };
    if (outAoeEvents) {
      outAoeEvents.push(evt);
    } else {
      this._pendingImmediateAoe.push(evt);
    }

    // Enqueue 8-neighbor poison cells for organic chain detonation (±50% per-hop delay jitter).
    const waveDelay = this._config.reactions.igniteWaveDelaySec;
    for (let n = 0; n < 8; n++) {
      const ngx = gx + NEIGHBOR_DX[n];
      const ngz = gz + NEIGHBOR_DZ[n];
      const nChunk = this._grid.getChunkByCoords(ngx, ngz);
      if (!nChunk || nChunk.activeCount === 0) {
        continue;
      }
      const nLi = this._grid.cellLocalIndex(ngx, ngz);
      if ((nChunk.mask[nLi] & MASK_POISON) === 0) {
        continue;
      }
      if ((nChunk.auxFlags[nLi] & AUX_IN_IGNITE_QUEUE) !== 0) {
        continue;
      }
      nChunk.auxFlags[nLi] |= AUX_IN_IGNITE_QUEUE;
      const jitteredDelay = waveDelay * (0.5 + this._nextRandU32() / 0xffffffff);
      this._pushIgniteQueue(
        packCellKey(ngx, ngz),
        jitteredDelay,
        fireDurationSec,
        sourceIdx,
        teamIdx,
      );
    }
  }

  private _stepIgniteWave(dt: number, outAoeEvents: ReactionAoeEvent[]): void {
    const n = this._igniteCount;
    let writeIdx = 0;
    let firedCount = 0;

    for (let i = 0; i < n; i++) {
      const rem = this._igniteDelay[i] - dt;
      if (rem <= 0) {
        if (firedCount >= this._firedIgniteKey.length) {
          this._growFiredIgniteScratch(this._firedIgniteKey.length * 2);
        }
        this._firedIgniteKey[firedCount] = this._igniteKey[i];
        this._firedIgniteDuration[firedCount] = this._igniteDuration[i];
        this._firedIgniteSourceIdx[firedCount] = this._igniteSourceIdx[i];
        this._firedIgniteTeamIdx[firedCount] = this._igniteTeamIdx[i];
        firedCount++;
      } else {
        this._igniteKey[writeIdx] = this._igniteKey[i];
        this._igniteDelay[writeIdx] = rem;
        this._igniteDuration[writeIdx] = this._igniteDuration[i];
        this._igniteSourceIdx[writeIdx] = this._igniteSourceIdx[i];
        this._igniteTeamIdx[writeIdx] = this._igniteTeamIdx[i];
        writeIdx++;
      }
    }
    this._igniteCount = writeIdx;

    for (let j = 0; j < firedCount; j++) {
      const key = this._firedIgniteKey[j];
      const gx = unpackCellGx(key);
      const gz = unpackCellGz(key);
      const chunk = this._grid.getChunkByCoords(gx, gz);
      if (!chunk) {
        continue;
      }
      const li = this._grid.cellLocalIndex(gx, gz);
      chunk.auxFlags[li] &= ~AUX_IN_IGNITE_QUEUE;

      const mask = chunk.mask[li];
      if ((mask & MASK_POISON) === 0) {
        continue;
      }
      // If Ice froze this poison cell, fire wave annihilates Ice with steam and thaws Poison.
      if ((mask & MASK_ICE) !== 0) {
        this._clearChannel(chunk, li, ELEM_ICE);
        this._recomputeFlags(key, chunk, li);
        this._grid.markDirty(key, chunk, li);
        this._grid.pushBurst(
          BURST_STEAM,
          this._grid.gridToWorldCenter(gx),
          chunk.groundY[li],
          this._grid.gridToWorldCenter(gz),
          0,
          0,
          0,
          this._grid.cellSize,
        );
        continue;
      }

      this._igniteCell(
        key,
        gx,
        gz,
        chunk,
        li,
        this._firedIgniteDuration[j],
        this._firedIgniteSourceIdx[j],
        this._firedIgniteTeamIdx[j],
        outAoeEvents,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Reaction 6: Electric + Poison Conductive Spread Wavefront
  // -------------------------------------------------------------------------

  private _enqueueSpreadNeighbors(
    gx: number,
    gz: number,
    sourceIdx: number,
    teamIdx: number,
  ): void {
    const speed = this._config.reactions.electricPoisonSpreadSpeedMps;
    if (!(speed > 0)) {
      return;
    }
    const cs = this._grid.cellSize;
    for (let n = 0; n < 8; n++) {
      const ngx = gx + NEIGHBOR_DX[n];
      const ngz = gz + NEIGHBOR_DZ[n];
      const nChunk = this._grid.getChunkByCoords(ngx, ngz);
      if (!nChunk || nChunk.activeCount === 0) {
        continue;
      }
      const nLi = this._grid.cellLocalIndex(ngx, ngz);
      const nMask = nChunk.mask[nLi];
      if ((nMask & MASK_ELECTRIC) === 0 || (nMask & MASK_POISON) !== 0) {
        continue;
      }
      if ((nChunk.auxFlags[nLi] & AUX_IN_SPREAD_QUEUE) !== 0) {
        continue;
      }
      const nKey = packCellKey(ngx, ngz);
      const stepRate = speed / (cs * NEIGHBOR_DIAG[n]);
      nChunk.auxFlags[nLi] |= AUX_IN_SPREAD_QUEUE;
      nChunk.flags[nLi] |= SURFACE_FLAG_SPREAD_FRONT;
      this._grid.markDirty(nKey, nChunk, nLi);
      this._pushSpreadQueue(nKey, stepRate, sourceIdx, teamIdx);
    }
  }

  private _enqueueSelfIfAdjacentElectricPoison(
    key: number,
    gx: number,
    gz: number,
    chunk: SurfaceChunk,
    li: number,
  ): void {
    if ((chunk.auxFlags[li] & AUX_IN_SPREAD_QUEUE) !== 0) {
      return;
    }
    const speed = this._config.reactions.electricPoisonSpreadSpeedMps;
    if (!(speed > 0)) {
      return;
    }
    const cs = this._grid.cellSize;
    let bestRate = 0;
    let bestSource = 0;
    let bestTeam = 0;

    for (let n = 0; n < 8; n++) {
      const ngx = gx + NEIGHBOR_DX[n];
      const ngz = gz + NEIGHBOR_DZ[n];
      const nChunk = this._grid.getChunkByCoords(ngx, ngz);
      if (!nChunk || nChunk.activeCount === 0) {
        continue;
      }
      const nLi = this._grid.cellLocalIndex(ngx, ngz);
      if ((nChunk.mask[nLi] & (MASK_ELECTRIC | MASK_POISON)) !== (MASK_ELECTRIC | MASK_POISON)) {
        continue;
      }
      const rate = speed / (cs * NEIGHBOR_DIAG[n]);
      if (rate > bestRate) {
        bestRate = rate;
        const nBase4 = nLi << 2;
        bestSource = nChunk.sourceIdx[nBase4 + ELEM_POISON];
        bestTeam = nChunk.teamIdx[nBase4 + ELEM_POISON];
      }
    }

    if (bestRate > 0) {
      chunk.auxFlags[li] |= AUX_IN_SPREAD_QUEUE;
      chunk.flags[li] |= SURFACE_FLAG_SPREAD_FRONT;
      this._grid.markDirty(key, chunk, li);
      this._pushSpreadQueue(key, bestRate, bestSource, bestTeam);
    }
  }

  private _stepSpreadWave(dt: number, outAoeEvents: ReactionAoeEvent[]): void {
    const n = this._spreadCount;
    let writeIdx = 0;
    let infectedCount = 0;

    for (let i = 0; i < n; i++) {
      const key = this._spreadKey[i];
      const gx = unpackCellGx(key);
      const gz = unpackCellGz(key);
      const chunk = this._grid.getChunkByCoords(gx, gz);
      if (!chunk) {
        continue;
      }
      const li = this._grid.cellLocalIndex(gx, gz);
      const mask = chunk.mask[li];
      // Cancel spread if target lost Electric or already received Poison.
      if ((mask & MASK_ELECTRIC) === 0 || (mask & MASK_POISON) !== 0) {
        chunk.auxFlags[li] &= ~AUX_IN_SPREAD_QUEUE;
        if ((chunk.flags[li] & SURFACE_FLAG_SPREAD_FRONT) !== 0) {
          chunk.flags[li] &= ~SURFACE_FLAG_SPREAD_FRONT;
          this._grid.markDirty(key, chunk, li);
        }
        continue;
      }

      const nextProgress = this._spreadProgress[i] + this._spreadStepRate[i] * dt;
      if (nextProgress >= 1.0) {
        chunk.auxFlags[li] &= ~AUX_IN_SPREAD_QUEUE;
        chunk.flags[li] &= ~SURFACE_FLAG_SPREAD_FRONT;
        if (infectedCount >= this._infectedKey.length) {
          this._growInfectedScratch(this._infectedKey.length * 2);
        }
        this._infectedKey[infectedCount] = key;
        this._infectedSourceIdx[infectedCount] = this._spreadSourceIdx[i];
        this._infectedTeamIdx[infectedCount] = this._spreadTeamIdx[i];
        infectedCount++;
      } else {
        this._spreadKey[writeIdx] = key;
        this._spreadProgress[writeIdx] = nextProgress;
        this._spreadStepRate[writeIdx] = this._spreadStepRate[i];
        this._spreadSourceIdx[writeIdx] = this._spreadSourceIdx[i];
        this._spreadTeamIdx[writeIdx] = this._spreadTeamIdx[i];
        writeIdx++;
      }
    }
    this._spreadCount = writeIdx;

    const poisonDuration = this._config.elements[ELEM_POISON].durationSec;
    const fireDefaultDuration = this._config.elements[ELEM_FIRE].durationSec;

    for (let j = 0; j < infectedCount; j++) {
      const key = this._infectedKey[j];
      const gx = unpackCellGx(key);
      const gz = unpackCellGz(key);
      const chunk = this._grid.getChunkByCoords(gx, gz);
      if (!chunk) {
        continue;
      }
      const li = this._grid.cellLocalIndex(gx, gz);
      const mask = chunk.mask[li];
      if ((mask & MASK_ELECTRIC) === 0 || (mask & MASK_POISON) !== 0) {
        this._grid.markDirty(key, chunk, li);
        continue;
      }

      const srcIdx = this._infectedSourceIdx[j];
      const tmIdx = this._infectedTeamIdx[j];
      const base4 = li << 2;

      // If Fire is present on target cell, spreading poison triggers Fire + Poison ignite blast!
      if ((mask & MASK_FIRE) !== 0) {
        const curFire = chunk.ttl[base4 + ELEM_FIRE];
        const fireDur = curFire > fireDefaultDuration ? curFire : fireDefaultDuration;
        const blastSrc =
          chunk.sourceIdx[base4 + ELEM_FIRE] !== 0 ? chunk.sourceIdx[base4 + ELEM_FIRE] : srcIdx;
        const blastTeam =
          chunk.teamIdx[base4 + ELEM_FIRE] !== 0 ? chunk.teamIdx[base4 + ELEM_FIRE] : tmIdx;
        this._igniteCell(key, gx, gz, chunk, li, fireDur, blastSrc, blastTeam, outAoeEvents);
        continue;
      }

      // Infect target cell with Poison.
      chunk.mask[li] = mask | MASK_POISON;
      chunk.ttl[base4 + ELEM_POISON] = poisonDuration;
      chunk.maxTtl[base4 + ELEM_POISON] = poisonDuration;
      chunk.sourceIdx[base4 + ELEM_POISON] = srcIdx;
      chunk.teamIdx[base4 + ELEM_POISON] = tmIdx;

      if ((mask & MASK_ICE) !== 0) {
        this._applyCryoPoisonBonusIfNeeded(chunk, li);
      }

      this._grid.ensureActive(key, chunk, li);
      this._recomputeFlags(key, chunk, li);
      this._grid.markDirty(key, chunk, li);

      // Propagate to 8-neighbor Electric cells without Poison.
      this._enqueueSpreadNeighbors(gx, gz, srcIdx, tmIdx);
    }
  }

  // -------------------------------------------------------------------------
  // Reaction 2: Fire + Electric Random Thunder Strikes
  // -------------------------------------------------------------------------

  private _stepThermoElectric(dt: number, outAoeEvents: ReactionAoeEvent[]): void {
    const reactions = this._config.reactions;

    // 1. Tick active telegraph warnings -> fire strike AoE + BURST_THUNDER_STRIKE on expiry.
    for (let i = this._strikeCount - 1; i >= 0; i--) {
      const nextT = this._strikeTimer[i] - dt;
      if (nextT <= 0) {
        const x = this._strikeX[i];
        const y = this._strikeY[i];
        const z = this._strikeZ[i];
        const srcIdx = this._strikeSourceIdx[i];
        const tmIdx = this._strikeTeamIdx[i];
        const radius = reactions.thermoStrikeRadius;

        this._grid.pushBurst(BURST_THUNDER_STRIKE, x, y, z, x, y + 6.0, z, radius);
        outAoeEvents.push({
          kind: 'thermo_strike',
          x,
          y,
          z,
          radius,
          damage: reactions.thermoStrikeDamage,
          damageType: 'electric',
          sourceIdx: srcIdx,
          teamIdx: tmIdx,
        });

        const last = this._strikeCount - 1;
        if (i !== last) {
          this._strikeX[i] = this._strikeX[last];
          this._strikeY[i] = this._strikeY[last];
          this._strikeZ[i] = this._strikeZ[last];
          this._strikeTimer[i] = this._strikeTimer[last];
          this._strikeSourceIdx[i] = this._strikeSourceIdx[last];
          this._strikeTeamIdx[i] = this._strikeTeamIdx[last];
        }
        this._strikeCount = last;
      } else {
        this._strikeTimer[i] = nextT;
      }
    }

    // 2. Schedule new thunder warnings based on sqrt-scaled thermo cell count.
    if (this._thermoCount === 0) {
      this._thermoAccumSec = 0;
      return;
    }

    const baseInterval = reactions.thermoBaseIntervalSec;
    const minInterval = reactions.thermoMinIntervalSec;
    const rawInterval = baseInterval / Math.sqrt(this._thermoCount);
    const interval =
      rawInterval < minInterval ? minInterval : rawInterval > baseInterval ? baseInterval : rawInterval;

    this._thermoAccumSec += dt;
    let spawned = 0;

    while (
      this._thermoAccumSec >= interval &&
      this._thermoCount > 0 &&
      spawned < MAX_THERMO_STRIKES_PER_STEP
    ) {
      const picked = this._pickRandomValidThermoCell();
      if (picked === null) {
        this._thermoAccumSec = 0;
        break;
      }
      this._thermoAccumSec -= interval;
      const { gx, gz, chunk, li } = picked;
      const wx = this._grid.gridToWorldCenter(gx);
      const wy = chunk.groundY[li];
      const wz = this._grid.gridToWorldCenter(gz);
      const base4 = li << 2;
      const srcIdx =
        chunk.sourceIdx[base4 + ELEM_ELECTRIC] !== 0
          ? chunk.sourceIdx[base4 + ELEM_ELECTRIC]
          : chunk.sourceIdx[base4 + ELEM_FIRE];
      const tmIdx =
        chunk.teamIdx[base4 + ELEM_ELECTRIC] !== 0
          ? chunk.teamIdx[base4 + ELEM_ELECTRIC]
          : chunk.teamIdx[base4 + ELEM_FIRE];

      this._grid.pushBurst(BURST_THUNDER_WARN, wx, wy, wz, 0, 0, 0, reactions.thermoWarnSec);
      this._pushPendingStrike(wx, wy, wz, reactions.thermoWarnSec, srcIdx, tmIdx);
      spawned++;
    }
  }

  private _pickRandomValidThermoCell(): {
    gx: number;
    gz: number;
    chunk: SurfaceChunk;
    li: number;
  } | null {
    while (this._thermoCount > 0) {
      const idx = this._nextRandU32() % this._thermoCount;
      const key = this._thermoKeys[idx];
      const gx = unpackCellGx(key);
      const gz = unpackCellGz(key);
      const chunk = this._grid.getChunkByCoords(gx, gz);
      if (chunk) {
        const li = this._grid.cellLocalIndex(gx, gz);
        if ((chunk.mask[li] & (MASK_FIRE | MASK_ELECTRIC)) === (MASK_FIRE | MASK_ELECTRIC)) {
          return { gx, gz, chunk, li };
        }
        chunk.auxFlags[li] &= ~AUX_IN_THERMO_LIST;
      }
      this._removeThermoAtDenseIndex(idx);
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Reaction 4: Superconduct Lazy 8-Connected Component BFS
  // -------------------------------------------------------------------------

  private _rebuildSuperconductGroupsIfDirty(): void {
    if (!this._grid.superconductDirty) {
      return;
    }

    const activeCount = this._grid.activeCount;
    const activeKeys = this._grid.activeKeys;
    const activeChunks = this._grid.activeChunks;
    const activeLocalIdx = this._grid.activeLocalIndices;

    // Reset all active cells' superconduct group IDs to 0 first.
    for (let i = 0; i < activeCount; i++) {
      const chunk = activeChunks[i];
      if (chunk) {
        chunk.superconductGroup[activeLocalIdx[i]] = 0;
      }
    }

    let nextGroupId = 1;
    for (let i = 0; i < activeCount; i++) {
      const startChunk = activeChunks[i];
      if (!startChunk) {
        continue;
      }
      const startLi = activeLocalIdx[i];
      if (
        (startChunk.flags[startLi] & SURFACE_FLAG_SUPERCONDUCT) === 0 ||
        startChunk.superconductGroup[startLi] !== 0
      ) {
        continue;
      }

      const groupId = nextGroupId++;
      startChunk.superconductGroup[startLi] = groupId;
      let head = 0;
      let tail = 0;
      this._bfsQueue[tail++] = activeKeys[i];

      while (head < tail) {
        const key = this._bfsQueue[head++];
        const gx = unpackCellGx(key);
        const gz = unpackCellGz(key);

        for (let n = 0; n < 8; n++) {
          const ngx = gx + NEIGHBOR_DX[n];
          const ngz = gz + NEIGHBOR_DZ[n];
          const nChunk = this._grid.getChunkByCoords(ngx, ngz);
          if (!nChunk || nChunk.activeCount === 0) {
            continue;
          }
          const nLi = this._grid.cellLocalIndex(ngx, ngz);
          if (
            (nChunk.flags[nLi] & SURFACE_FLAG_SUPERCONDUCT) === 0 ||
            nChunk.superconductGroup[nLi] !== 0
          ) {
            continue;
          }
          nChunk.superconductGroup[nLi] = groupId;
          if (tail >= this._bfsQueue.length) {
            const nextBfs = new Int32Array(this._bfsQueue.length * 2);
            nextBfs.set(this._bfsQueue);
            this._bfsQueue = nextBfs;
          }
          this._bfsQueue[tail++] = packCellKey(ngx, ngz);
        }
      }
    }

    this._grid.clearSuperconductDirty();
  }

  // -------------------------------------------------------------------------
  // Reaction 5 & Shared Cell Helpers
  // -------------------------------------------------------------------------

  private _applyCryoPoisonBonusIfNeeded(chunk: SurfaceChunk, li: number): void {
    if ((chunk.auxFlags[li] & AUX_CRYO_BONUS_APPLIED) !== 0) {
      return;
    }
    chunk.auxFlags[li] |= AUX_CRYO_BONUS_APPLIED;
    const off = (li << 2) + ELEM_POISON;
    const nextTtl = chunk.ttl[off] + this._config.reactions.cryoPoisonBonusSec;
    chunk.ttl[off] = nextTtl;
    if (nextTtl > chunk.maxTtl[off]) {
      chunk.maxTtl[off] = nextTtl;
    }
  }

  private _clearChannel(chunk: SurfaceChunk, li: number, elemIdx: number): void {
    const off = (li << 2) + elemIdx;
    chunk.ttl[off] = 0;
    chunk.maxTtl[off] = 0;
    chunk.sourceIdx[off] = 0;
    chunk.teamIdx[off] = 0;
    chunk.mask[li] &= ~(1 << elemIdx);
    if (elemIdx === ELEM_POISON) {
      chunk.auxFlags[li] &= ~AUX_CRYO_BONUS_APPLIED;
    }
  }

  private _recomputeFlags(key: number, chunk: SurfaceChunk, li: number): void {
    const mask = chunk.mask[li];
    const oldFlags = chunk.flags[li];
    let newFlags = 0;

    const isThermo = (mask & (MASK_FIRE | MASK_ELECTRIC)) === (MASK_FIRE | MASK_ELECTRIC);
    const isCryoPoison = (mask & (MASK_ICE | MASK_POISON)) === (MASK_ICE | MASK_POISON);
    const isSuperconduct = (mask & (MASK_ICE | MASK_ELECTRIC)) === (MASK_ICE | MASK_ELECTRIC);
    const isSpreadFront =
      (chunk.auxFlags[li] & AUX_IN_SPREAD_QUEUE) !== 0 &&
      (mask & MASK_ELECTRIC) !== 0 &&
      (mask & MASK_POISON) === 0;

    if (isThermo) {
      newFlags |= SURFACE_FLAG_THERMO_ELECTRIC;
      this._addThermoCell(key, chunk, li);
    } else if ((chunk.auxFlags[li] & AUX_IN_THERMO_LIST) !== 0) {
      this._removeThermoCell(key, chunk, li);
    }

    if (isCryoPoison) {
      newFlags |= SURFACE_FLAG_CRYO_POISON;
    }

    if (isSuperconduct) {
      newFlags |= SURFACE_FLAG_SUPERCONDUCT;
    } else {
      chunk.superconductGroup[li] = 0;
    }

    if (isSpreadFront) {
      newFlags |= SURFACE_FLAG_SPREAD_FRONT;
    }

    chunk.flags[li] = newFlags;

    if (((oldFlags ^ newFlags) & SURFACE_FLAG_SUPERCONDUCT) !== 0) {
      this._grid.markSuperconductDirty();
    }
  }

  private _addThermoCell(key: number, chunk: SurfaceChunk, li: number): void {
    if ((chunk.auxFlags[li] & AUX_IN_THERMO_LIST) !== 0) {
      return;
    }
    chunk.auxFlags[li] |= AUX_IN_THERMO_LIST;
    const idx = this._thermoCount;
    if (idx >= this._thermoKeys.length) {
      const next = new Int32Array(this._thermoKeys.length * 2);
      next.set(this._thermoKeys);
      this._thermoKeys = next;
    }
    this._thermoKeys[idx] = key;
    this._thermoIndexByKey.set(key, idx);
    this._thermoCount = idx + 1;
  }

  private _removeThermoCell(key: number, chunk: SurfaceChunk, li: number): void {
    chunk.auxFlags[li] &= ~AUX_IN_THERMO_LIST;
    const idx = this._thermoIndexByKey.get(key);
    if (idx === undefined) {
      return;
    }
    this._removeThermoAtDenseIndex(idx);
  }

  private _removeThermoAtDenseIndex(idx: number): void {
    const key = this._thermoKeys[idx];
    const last = this._thermoCount - 1;
    if (idx !== last) {
      const movedKey = this._thermoKeys[last];
      this._thermoKeys[idx] = movedKey;
      this._thermoIndexByKey.set(movedKey, idx);
    }
    this._thermoCount = last;
    this._thermoIndexByKey.delete(key);
  }

  private _pushPendingStrike(
    x: number,
    y: number,
    z: number,
    timer: number,
    sourceIdx: number,
    teamIdx: number,
  ): void {
    const idx = this._strikeCount;
    if (idx >= this._strikeX.length) {
      const cap = this._strikeX.length * 2;
      const nx = new Float32Array(cap);
      nx.set(this._strikeX);
      this._strikeX = nx;
      const ny = new Float32Array(cap);
      ny.set(this._strikeY);
      this._strikeY = ny;
      const nz = new Float32Array(cap);
      nz.set(this._strikeZ);
      this._strikeZ = nz;
      const nt = new Float32Array(cap);
      nt.set(this._strikeTimer);
      this._strikeTimer = nt;
      const ns = new Uint16Array(cap);
      ns.set(this._strikeSourceIdx);
      this._strikeSourceIdx = ns;
      const ntm = new Uint16Array(cap);
      ntm.set(this._strikeTeamIdx);
      this._strikeTeamIdx = ntm;
    }
    this._strikeX[idx] = x;
    this._strikeY[idx] = y;
    this._strikeZ[idx] = z;
    this._strikeTimer[idx] = timer;
    this._strikeSourceIdx[idx] = sourceIdx;
    this._strikeTeamIdx[idx] = teamIdx;
    this._strikeCount = idx + 1;
  }

  private _pushIgniteQueue(
    key: number,
    delay: number,
    duration: number,
    sourceIdx: number,
    teamIdx: number,
  ): void {
    const idx = this._igniteCount;
    if (idx >= this._igniteKey.length) {
      const cap = this._igniteKey.length * 2;
      const nk = new Int32Array(cap);
      nk.set(this._igniteKey);
      this._igniteKey = nk;
      const nd = new Float32Array(cap);
      nd.set(this._igniteDelay);
      this._igniteDelay = nd;
      const ndur = new Float32Array(cap);
      ndur.set(this._igniteDuration);
      this._igniteDuration = ndur;
      const ns = new Uint16Array(cap);
      ns.set(this._igniteSourceIdx);
      this._igniteSourceIdx = ns;
      const ntm = new Uint16Array(cap);
      ntm.set(this._igniteTeamIdx);
      this._igniteTeamIdx = ntm;
    }
    this._igniteKey[idx] = key;
    this._igniteDelay[idx] = delay;
    this._igniteDuration[idx] = duration;
    this._igniteSourceIdx[idx] = sourceIdx;
    this._igniteTeamIdx[idx] = teamIdx;
    this._igniteCount = idx + 1;
  }

  private _growFiredIgniteScratch(cap: number): void {
    const nk = new Int32Array(cap);
    nk.set(this._firedIgniteKey);
    this._firedIgniteKey = nk;
    const nd = new Float32Array(cap);
    nd.set(this._firedIgniteDuration);
    this._firedIgniteDuration = nd;
    const ns = new Uint16Array(cap);
    ns.set(this._firedIgniteSourceIdx);
    this._firedIgniteSourceIdx = ns;
    const ntm = new Uint16Array(cap);
    ntm.set(this._firedIgniteTeamIdx);
    this._firedIgniteTeamIdx = ntm;
  }

  private _pushSpreadQueue(
    key: number,
    stepRate: number,
    sourceIdx: number,
    teamIdx: number,
  ): void {
    const idx = this._spreadCount;
    if (idx >= this._spreadKey.length) {
      const cap = this._spreadKey.length * 2;
      const nk = new Int32Array(cap);
      nk.set(this._spreadKey);
      this._spreadKey = nk;
      const np = new Float32Array(cap);
      np.set(this._spreadProgress);
      this._spreadProgress = np;
      const nr = new Float32Array(cap);
      nr.set(this._spreadStepRate);
      this._spreadStepRate = nr;
      const ns = new Uint16Array(cap);
      ns.set(this._spreadSourceIdx);
      this._spreadSourceIdx = ns;
      const ntm = new Uint16Array(cap);
      ntm.set(this._spreadTeamIdx);
      this._spreadTeamIdx = ntm;
    }
    this._spreadKey[idx] = key;
    this._spreadProgress[idx] = 0;
    this._spreadStepRate[idx] = stepRate;
    this._spreadSourceIdx[idx] = sourceIdx;
    this._spreadTeamIdx[idx] = teamIdx;
    this._spreadCount = idx + 1;
  }

  private _growInfectedScratch(cap: number): void {
    const nk = new Int32Array(cap);
    nk.set(this._infectedKey);
    this._infectedKey = nk;
    const ns = new Uint16Array(cap);
    ns.set(this._infectedSourceIdx);
    this._infectedSourceIdx = ns;
    const ntm = new Uint16Array(cap);
    ntm.set(this._infectedTeamIdx);
    this._infectedTeamIdx = ntm;
  }

  private _nextRandU32(): number {
    let x = this._rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this._rngState = x === 0 ? 0x9e3779b9 : x;
    return this._rngState >>> 0;
  }
}

export default defineScript({
  displayName: 'Elemental Reaction Solver',
  description: 'Pairwise elemental ground reaction solver (Fire/Ice/Electric/Poison).',
});
