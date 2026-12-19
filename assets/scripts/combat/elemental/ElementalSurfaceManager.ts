import {
  defineScript,
  prop,
  type ScriptEntityApi,
  type ScriptVec3,
  type ScriptWorldApi,
} from 'dojo/script';
import {
  applyDamage,
  applyVulnerability,
  queryHealth,
  type DamageAppliedEvent,
} from '../../Health';
import {
  BURST_SUPERCONDUCT_ARC,
  DEFAULT_ELEMENTAL_SURFACE_CONFIG,
  ELEM_ELECTRIC,
  ELEM_FIRE,
  ELEM_ICE,
  ELEM_POISON,
  SIGNAL_COMBAT_ENTITY_DAMAGED,
  SIGNAL_SURFACE_CLEAR,
  SIGNAL_SURFACE_PAINT,
  SIGNAL_SURFACE_QUERY,
  type ElementChannelConfig,
  type ElementName,
  type ElementalReactionConfig,
  type ElementalSurfaceRuntimeConfig,
  type ReactionAoeEvent,
  type SurfaceClearCommand,
  type SurfacePaintCommand,
  type SurfacePaintOptions,
  type SurfaceQueryPointResult,
} from './ElementalSurfaceTypes';
import {
  createCellReadout,
  ElementalSurfaceGrid,
  type CellReadout,
} from './ElementalSurfaceGrid';
import { ElementalReactionSolver } from './ElementalReactionSolver';

// ---------------------------------------------------------------------------
// Pure World-Signal Helpers (zero global state, 100% PIE isolated)
// ---------------------------------------------------------------------------

const SURFACE_QUERY_RESULT_KEY = '__dojoElementalSurfaceQueryResult';
const WHITELIST_REFRESH_INTERVAL_SEC = 0.5;
const AOE_VERTICAL_TOLERANCE = 2.0;
const FOOT_VERTICAL_TOLERANCE = 1.25;

interface SurfaceQueryCarrier {
  readonly x: number;
  readonly z: number;
}

function attachQueryResult(
  carrier: SurfaceQueryCarrier,
  result: SurfaceQueryPointResult | null,
): void {
  Object.defineProperty(carrier, SURFACE_QUERY_RESULT_KEY, {
    value: result,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

function readQueryResult(carrier: SurfaceQueryCarrier): SurfaceQueryPointResult | null {
  return (
    ((carrier as unknown as Record<string, unknown>)[SURFACE_QUERY_RESULT_KEY] as
      | SurfaceQueryPointResult
      | null
      | undefined) ?? null
  );
}

function cloneVec3(v: ScriptVec3): ScriptVec3 {
  return { x: v.x, y: v.y, z: v.z };
}

export function paintElementalCircle(
  world: ScriptWorldApi,
  element: ElementName,
  center: ScriptVec3,
  radius: number,
  options?: SurfacePaintOptions,
): void {
  const cmd: SurfacePaintCommand = {
    shape: 'circle',
    element,
    center: cloneVec3(center),
    radius,
    options,
  };
  world.signals.emit(SIGNAL_SURFACE_PAINT, cmd);
}

export function paintElementalRing(
  world: ScriptWorldApi,
  element: ElementName,
  center: ScriptVec3,
  innerRadius: number,
  outerRadius: number,
  options?: SurfacePaintOptions,
): void {
  const cmd: SurfacePaintCommand = {
    shape: 'ring',
    element,
    center: cloneVec3(center),
    innerRadius,
    outerRadius,
    options,
  };
  world.signals.emit(SIGNAL_SURFACE_PAINT, cmd);
}

export function paintElementalCapsule(
  world: ScriptWorldApi,
  element: ElementName,
  start: ScriptVec3,
  end: ScriptVec3,
  radius: number,
  options?: SurfacePaintOptions,
): void {
  const cmd: SurfacePaintCommand = {
    shape: 'capsule',
    element,
    start: cloneVec3(start),
    end: cloneVec3(end),
    radius,
    options,
  };
  world.signals.emit(SIGNAL_SURFACE_PAINT, cmd);
}

export function paintElementalCone(
  world: ScriptWorldApi,
  element: ElementName,
  origin: ScriptVec3,
  direction: ScriptVec3,
  length: number,
  angleDeg: number,
  options?: SurfacePaintOptions,
): void {
  const cmd: SurfacePaintCommand = {
    shape: 'cone',
    element,
    origin: cloneVec3(origin),
    direction: cloneVec3(direction),
    length,
    angleDeg,
    options,
  };
  world.signals.emit(SIGNAL_SURFACE_PAINT, cmd);
}

export function paintElementalPolygon(
  world: ScriptWorldApi,
  element: ElementName,
  points: readonly ScriptVec3[],
  options?: SurfacePaintOptions,
  refY?: number,
): void {
  const cleanPoints: ScriptVec3[] = new Array(points.length);
  for (let i = 0; i < points.length; i++) {
    cleanPoints[i] = cloneVec3(points[i]);
  }
  const cmd: SurfacePaintCommand = {
    shape: 'polygon',
    element,
    points: cleanPoints,
    refY,
    options,
  };
  world.signals.emit(SIGNAL_SURFACE_PAINT, cmd);
}

export function clearElementalSurface(
  world: ScriptWorldApi,
  center: ScriptVec3,
  radius: number,
  mask?: number,
): void {
  const cmd: SurfaceClearCommand = {
    center: cloneVec3(center),
    radius,
    mask,
  };
  world.signals.emit(SIGNAL_SURFACE_CLEAR, cmd);
}

export function queryElementalSurfaceAt(
  world: ScriptWorldApi,
  pos: ScriptVec3,
): SurfaceQueryPointResult | null {
  const carrier: SurfaceQueryCarrier = { x: pos.x, z: pos.z };
  world.signals.emit(SIGNAL_SURFACE_QUERY, carrier);
  return readQueryResult(carrier);
}

// ---------------------------------------------------------------------------
// Config Loading & Entity Utilities
// ---------------------------------------------------------------------------

function cloneDefaultConfig(): ElementalSurfaceRuntimeConfig {
  const d = DEFAULT_ELEMENTAL_SURFACE_CONFIG;
  return {
    cellSize: d.cellSize,
    elements: [
      { ...d.elements[0] },
      { ...d.elements[1] },
      { ...d.elements[2] },
      { ...d.elements[3] },
    ],
    reactions: { ...d.reactions },
  };
}

function readNum(
  row: Readonly<Record<string, unknown>> | undefined,
  key: string,
  fallback: number,
): number {
  const v = row?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function readStr(
  row: Readonly<Record<string, unknown>> | undefined,
  key: string,
  fallback: string,
): string {
  const v = row?.[key];
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

function mergeChannelRow(
  row: Readonly<Record<string, unknown>> | undefined,
  fallback: ElementChannelConfig,
): ElementChannelConfig {
  if (!row) return { ...fallback };
  return {
    durationSec: readNum(row, 'durationSec', fallback.durationSec),
    tickIntervalSec: readNum(row, 'tickIntervalSec', fallback.tickIntervalSec),
    tickDamage: readNum(row, 'tickDamage', fallback.tickDamage),
    slowFactor: readNum(row, 'slowFactor', fallback.slowFactor),
    damageType: readStr(row, 'damageType', fallback.damageType),
  };
}

function mergeReactionsRow(
  row: Readonly<Record<string, unknown>> | undefined,
  fallback: ElementalReactionConfig,
): ElementalReactionConfig {
  if (!row) return { ...fallback };
  return {
    thermoBaseIntervalSec: readNum(row, 'thermoBaseIntervalSec', fallback.thermoBaseIntervalSec),
    thermoMinIntervalSec: readNum(row, 'thermoMinIntervalSec', fallback.thermoMinIntervalSec),
    thermoWarnSec: readNum(row, 'thermoWarnSec', fallback.thermoWarnSec),
    thermoStrikeRadius: readNum(row, 'thermoStrikeRadius', fallback.thermoStrikeRadius),
    thermoStrikeDamage: readNum(row, 'thermoStrikeDamage', fallback.thermoStrikeDamage),
    igniteWaveDelaySec: readNum(row, 'igniteWaveDelaySec', fallback.igniteWaveDelaySec),
    igniteBlastRadius: readNum(row, 'igniteBlastRadius', fallback.igniteBlastRadius),
    igniteBlastDamage: readNum(row, 'igniteBlastDamage', fallback.igniteBlastDamage),
    igniteHitDebounceSec: readNum(row, 'igniteHitDebounceSec', fallback.igniteHitDebounceSec),
    superconductRatio: readNum(row, 'superconductRatio', fallback.superconductRatio),
    superconductMinDamage: readNum(row, 'superconductMinDamage', fallback.superconductMinDamage),
    superconductCooldownSec: readNum(
      row,
      'superconductCooldownSec',
      fallback.superconductCooldownSec,
    ),
    superconductVulnBonus: readNum(row, 'superconductVulnBonus', fallback.superconductVulnBonus),
    superconductVulnDurationSec: readNum(
      row,
      'superconductVulnDurationSec',
      fallback.superconductVulnDurationSec,
    ),
    cryoPoisonBonusSec: readNum(row, 'cryoPoisonBonusSec', fallback.cryoPoisonBonusSec),
    electricPoisonSpreadSpeedMps: readNum(
      row,
      'electricPoisonSpreadSpeedMps',
      fallback.electricPoisonSpreadSpeedMps,
    ),
  };
}

function loadSurfaceConfig(
  world: ScriptWorldApi,
  tablePath: string,
): ElementalSurfaceRuntimeConfig {
  const cfg = cloneDefaultConfig();
  const table = world.data.getTable<Record<string, unknown>>(tablePath);
  if (!table) return cfg;

  const fireRow = table.get('Fire');
  const iceRow = table.get('Ice');
  const electricRow = table.get('Electric');
  const poisonRow = table.get('Poison');
  const reactionsRow = table.get('Reactions') ?? fireRow;

  cfg.cellSize = Math.max(
    0.1,
    readNum(reactionsRow, 'cellSize', readNum(fireRow, 'cellSize', cfg.cellSize)),
  );
  cfg.elements = [
    mergeChannelRow(fireRow, cfg.elements[ELEM_FIRE]),
    mergeChannelRow(iceRow, cfg.elements[ELEM_ICE]),
    mergeChannelRow(electricRow, cfg.elements[ELEM_ELECTRIC]),
    mergeChannelRow(poisonRow, cfg.elements[ELEM_POISON]),
  ];
  cfg.reactions = mergeReactionsRow(reactionsRow, cfg.reactions);
  return cfg;
}

function hasHealthScriptComponent(entity: ScriptEntityApi): boolean {
  const comps = entity.components;
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    if (c.type === 'script' && c.enabled !== false && typeof c.script === 'string') {
      if (c.script === 'scripts/Health.ts' || c.script.endsWith('/Health.ts')) {
        return true;
      }
    }
  }
  return false;
}

function getEntityWorldPos(entity: ScriptEntityApi): ScriptVec3 {
  return entity.parentId === null ? entity.transform.position : entity.transform.getWorldPosition();
}

function decrementTimerMap(map: Map<string, number>, dt: number): void {
  if (map.size === 0) return;
  for (const [id, remaining] of map) {
    const next = remaining - dt;
    if (next <= 0) {
      map.delete(id);
    } else {
      map.set(id, next);
    }
  }
}

interface ManagerState {
  [key: string]: unknown;
  config: ElementalSurfaceRuntimeConfig;
  grid: ElementalSurfaceGrid | null;
  solver: ElementalReactionSolver | null;
  unsubscribes: Array<() => void>;
  damageableEntities: ScriptEntityApi[];
  whitelistRefreshTimer: number;
  aoeScratch: ReactionAoeEvent[];
  readoutScratch: CellReadout;
  entityTickTimers: Map<string, Float32Array>;
  igniteDebounceMap: Map<string, number>;
  superconductCooldownMap: Map<string, number>;
  liveIdScratch: Set<string>;
  strikeSeedCounter: number;
}

function refreshDamageableWhitelist(world: ScriptWorldApi, state: ManagerState): void {
  const list = state.damageableEntities;
  const liveIds = state.liveIdScratch;
  list.length = 0;
  liveIds.clear();

  const all = world.getEntities();
  for (let i = 0; i < all.length; i++) {
    const ent = all[i];
    if (hasHealthScriptComponent(ent)) {
      list.push(ent);
      liveIds.add(ent.id);
    }
  }

  for (const id of state.entityTickTimers.keys()) {
    if (!liveIds.has(id)) state.entityTickTimers.delete(id);
  }
  for (const id of state.igniteDebounceMap.keys()) {
    if (!liveIds.has(id)) state.igniteDebounceMap.delete(id);
  }
  for (const id of state.superconductCooldownMap.keys()) {
    if (!liveIds.has(id)) state.superconductCooldownMap.delete(id);
  }
}

// ---------------------------------------------------------------------------
// Mountable Elemental Surface Manager Script
// ---------------------------------------------------------------------------

export default defineScript({
  displayName: 'Elemental Surface Manager',
  description:
    'PIE-isolated world coordinator for 4-channel elemental ground surfaces (Fire/Ice/Electric/Poison), reactions, AoE settlement, and Superconduct chaining.',

  props: {
    configTable: prop.string('data/ElementalSurfaces.dtable.json', {
      label: 'Surface Config Table',
    }),
  },

  state: (): ManagerState => ({
    config: cloneDefaultConfig(),
    grid: null,
    solver: null,
    unsubscribes: [],
    damageableEntities: [],
    whitelistRefreshTimer: 0,
    aoeScratch: [],
    readoutScratch: createCellReadout(),
    entityTickTimers: new Map<string, Float32Array>(),
    igniteDebounceMap: new Map<string, number>(),
    superconductCooldownMap: new Map<string, number>(),
    liveIdScratch: new Set<string>(),
    strikeSeedCounter: 1,
  }),

  onStart({ world, props, state }) {
    const config = loadSurfaceConfig(world, props.configTable || 'data/ElementalSurfaces.dtable.json');
    state.config = config;

    const grid = new ElementalSurfaceGrid(config);
    const solver = new ElementalReactionSolver(grid, config);
    state.grid = grid;
    state.solver = solver;

    world.surfaceField?.configure(config.cellSize);

    state.unsubscribes.length = 0;
    state.aoeScratch.length = 0;
    state.entityTickTimers.clear();
    state.igniteDebounceMap.clear();
    state.superconductCooldownMap.clear();
    state.strikeSeedCounter = 1;
    state.whitelistRefreshTimer = WHITELIST_REFRESH_INTERVAL_SEC;
    refreshDamageableWhitelist(world, state);

    state.unsubscribes.push(
      world.signals.on<SurfacePaintCommand>(SIGNAL_SURFACE_PAINT, (cmd) => {
        if (!cmd || !state.solver) return;
        state.solver.paint(cmd, world.surfaceField);
      }),
    );

    state.unsubscribes.push(
      world.signals.on<SurfaceClearCommand>(SIGNAL_SURFACE_CLEAR, (cmd) => {
        if (!cmd || !state.grid) return;
        state.grid.clearArea(cmd.center, cmd.radius, cmd.mask);
      }),
    );

    state.unsubscribes.push(
      world.signals.on<SurfaceQueryCarrier>(SIGNAL_SURFACE_QUERY, (carrier) => {
        if (!carrier || typeof carrier !== 'object' || !state.grid) return;
        attachQueryResult(carrier, state.grid.queryAt(carrier.x, carrier.z));
      }),
    );

    state.unsubscribes.push(
      world.signals.on<DamageAppliedEvent>(SIGNAL_COMBAT_ENTITY_DAMAGED, (event) => {
        if (!event || !state.grid || !state.solver) return;
        if (event.damageType === 'superconduct' || event.amount <= 0) return;

        const victim = world.getEntity(event.entityId);
        if (!victim || !victim.enabled) return;

        const vPos = getEntityWorldPos(victim);
        const group = state.solver.getSuperconductGroupAt(
          vPos.x,
          vPos.y,
          vPos.z,
          FOOT_VERTICAL_TOLERANCE,
        );
        if (group <= 0) return;
        if ((state.superconductCooldownMap.get(victim.id) ?? 0) > 0) return;

        const reactions = state.config.reactions;
        state.superconductCooldownMap.set(
          victim.id,
          Math.max(0.05, reactions.superconductCooldownSec),
        );

        let sourceTeam: string | undefined;
        if (event.sourceEntityId) {
          const sourceEnt = world.getEntity(event.sourceEntityId);
          if (sourceEnt) {
            sourceTeam = queryHealth(sourceEnt)?.team;
          }
        }

        const chainDmg = Math.max(
          Math.round(event.amount * reactions.superconductRatio),
          reactions.superconductMinDamage,
        );

        const targets = state.damageableEntities;
        for (let i = 0; i < targets.length; i++) {
          const other = targets[i];
          if (!other.enabled || other.id === victim.id || other.id === event.sourceEntityId) {
            continue;
          }
          const otherHp = queryHealth(other);
          if (!otherHp || otherHp.isDead) continue;
          if (sourceTeam && sourceTeam !== 'neutral' && otherHp.team === sourceTeam) {
            continue;
          }

          const tPos = getEntityWorldPos(other);
          const otherGroup = state.solver.getSuperconductGroupAt(
            tPos.x,
            tPos.y,
            tPos.z,
            FOOT_VERTICAL_TOLERANCE,
          );
          if (otherGroup !== group) continue;

          state.grid.pushBurst(
            BURST_SUPERCONDUCT_ARC,
            vPos.x,
            vPos.y + 0.75,
            vPos.z,
            tPos.x,
            tPos.y + 0.75,
            tPos.z,
            1.0,
          );
          if (chainDmg > 0) {
            applyDamage(other, {
              amount: chainDmg,
              damageType: 'superconduct',
              sourceEntityId: event.sourceEntityId,
              team: sourceTeam,
              allowFriendlyFire: false,
              hitPoint: { x: tPos.x, y: tPos.y + 0.9, z: tPos.z },
            });
          }
          applyVulnerability(other, {
            bonusRatio: reactions.superconductVulnBonus,
            durationSec: reactions.superconductVulnDurationSec,
            sourceTag: 'superconduct',
          });
        }

        if (!event.killed) {
          applyVulnerability(victim, {
            bonusRatio: reactions.superconductVulnBonus,
            durationSec: reactions.superconductVulnDurationSec,
            sourceTag: 'superconduct',
          });
        }
      }),
    );
  },

  onFixedUpdate({ world, state }, dt) {
    const grid = state.grid;
    const solver = state.solver;
    if (!grid || !solver || dt <= 0) return;

    decrementTimerMap(state.igniteDebounceMap, dt);
    decrementTimerMap(state.superconductCooldownMap, dt);

    state.whitelistRefreshTimer -= dt;
    if (state.whitelistRefreshTimer <= 0) {
      state.whitelistRefreshTimer = WHITELIST_REFRESH_INTERVAL_SEC;
      refreshDamageableWhitelist(world, state);
    }

    // 1. Step cellular reactions & collect AoE events (zero-allocation scratch buffer)
    const aoeEvents = state.aoeScratch;
    aoeEvents.length = 0;
    solver.step(dt, aoeEvents);

    // 2. Settle reaction AoE events (ignite_blast, thermo_strike)
    const entities = state.damageableEntities;
    for (let i = 0; i < aoeEvents.length; i++) {
      const aoe = aoeEvents[i];
      if (aoe.kind === 'thermo_strike') {
        world.playCameraShake('RobotPlasmaHit', { strengthScale: 0.75 });
        const seed = (state.strikeSeedCounter++ * 7919) & 0xffff;
        const yawDeg = (seed * 137.508) % 360;
        world.vfx.spawn('vfx/VFX_ThermoThunderStrike.dvfx.json', {
          position: [aoe.x, aoe.y, aoe.z],
          rotationDeg: [0, yawDeg, 0],
          loop: false,
          autoDestroy: true,
          scale: 1.0,
          intensity: 1.05,
          seed,
        });
      }
      if (aoe.damage <= 0 || aoe.radius <= 0) continue;

      const rSq = aoe.radius * aoe.radius;
      const isIgnite = aoe.kind === 'ignite_blast';
      const sourceEntityId = grid.resolveSource(aoe.sourceIdx);
      const team = grid.resolveTeam(aoe.teamIdx);
      const damageType = aoe.damageType || (isIgnite ? 'ignite_blast' : 'thermo_lightning');

      for (let j = 0; j < entities.length; j++) {
        const ent = entities[j];
        if (!ent.enabled) continue;
        if (isIgnite && (state.igniteDebounceMap.get(ent.id) ?? 0) > 0) continue;

        const pos = getEntityWorldPos(ent);
        if (Math.abs(pos.y - aoe.y) > AOE_VERTICAL_TOLERANCE) continue;

        const dx = pos.x - aoe.x;
        const dz = pos.z - aoe.z;
        if (dx * dx + dz * dz > rSq) continue;

        const hp = queryHealth(ent);
        if (!hp || hp.isDead) continue;

        const res = applyDamage(ent, {
          amount: aoe.damage,
          damageType,
          sourceEntityId,
          team,
          hitPoint: { x: pos.x, y: pos.y + 0.9, z: pos.z },
        });
        if (isIgnite && res.applied) {
          state.igniteDebounceMap.set(
            ent.id,
            Math.max(0.01, state.config.reactions.igniteHitDebounceSec),
          );
        }
      }
    }

    // 3. O(K) foot-lookup over cached damageable entity whitelist
    const readout = state.readoutScratch;
    const elementsCfg = state.config.elements;
    const hasActiveCells = grid.activeCount > 0;

    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      if (!ent.enabled) continue;

      let timers = state.entityTickTimers.get(ent.id);
      if (!timers) {
        timers = new Float32Array(4);
        state.entityTickTimers.set(ent.id, timers);
      }
      for (let ch = 0; ch < 4; ch++) {
        if (timers[ch] > 0) {
          timers[ch] = timers[ch] > dt ? timers[ch] - dt : 0;
        }
      }

      if (!hasActiveCells) continue;

      const pos = getEntityWorldPos(ent);
      if (!grid.getCellAtWorld(pos.x, pos.z, readout)) continue;
      if (readout.mask === 0) continue;
      if (Math.abs(pos.y - readout.groundY) > FOOT_VERTICAL_TOLERANCE) continue;

      const hp = queryHealth(ent);
      if (!hp || hp.isDead) continue;

      for (let ch = 0; ch < 4; ch++) {
        if ((readout.mask & (1 << ch)) === 0) continue;
        const chCfg = elementsCfg[ch];
        if (chCfg.tickDamage <= 0) continue;
        if (timers[ch] > 0) continue;

        const sourceIdx =
          ch === ELEM_FIRE
            ? readout.sourceFire
            : ch === ELEM_ICE
              ? readout.sourceIce
              : ch === ELEM_ELECTRIC
                ? readout.sourceElectric
                : readout.sourcePoison;
        const teamIdx =
          ch === ELEM_FIRE
            ? readout.teamFire
            : ch === ELEM_ICE
              ? readout.teamIce
              : ch === ELEM_ELECTRIC
                ? readout.teamElectric
                : readout.teamPoison;

        const res = applyDamage(ent, {
          amount: chCfg.tickDamage,
          damageType: chCfg.damageType,
          sourceEntityId: grid.resolveSource(sourceIdx),
          team: grid.resolveTeam(teamIdx),
          hitPoint: { x: pos.x, y: pos.y + 0.9, z: pos.z },
        });
        if (res.applied || res.blockedReason === 'friendly_fire') {
          timers[ch] = Math.max(0.05, chCfg.tickIntervalSec);
        }
      }
    }

    // 4. Flush cell visual deltas & transient reaction bursts to Rust renderer
    grid.flushToRenderer(world.surfaceField);
  },

  onDestroy({ world, state }) {
    for (let i = 0; i < state.unsubscribes.length; i++) {
      state.unsubscribes[i]();
    }
    state.unsubscribes.length = 0;
    state.solver?.clear();
    state.grid?.clearAll(world.surfaceField);
    state.solver = null;
    state.grid = null;
    state.damageableEntities.length = 0;
    state.entityTickTimers.clear();
    state.igniteDebounceMap.clear();
    state.superconductCooldownMap.clear();
    state.strikeSeedCounter = 1;
    state.liveIdScratch.clear();
    state.aoeScratch.length = 0;
  },
});
