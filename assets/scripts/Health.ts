import {
  DAMAGE_FLAG_CRIT_BANG,
  DAMAGE_FLAG_SHOW_PLUS,
  defineScript,
  prop,
  signal,
  type ScriptEntityApi,
  type ScriptVec3,
} from 'dojo/script';
import {
  SIGNAL_COMBAT_APPLY_VULNERABILITY,
  SIGNAL_COMBAT_ENTITY_DAMAGED,
  type VulnerabilityPayload,
} from './combat/elemental/ElementalSurfaceTypes';

const DMG_COLOR_PHYSICAL = 0xffffffff;
const DMG_COLOR_FIRE = 0xffaa2bff;
const DMG_COLOR_ICE_LIGHTNING = 0x4de1ffff;
const DMG_COLOR_POISON = 0x68ff52ff;
const DMG_COLOR_IGNITE_BLAST = 0xffbb2eff;
const DMG_COLOR_THERMO_LIGHTNING = 0xff66f0ff;
const DMG_COLOR_SUPERCONDUCT = 0x7cf4ffff;
const DMG_COLOR_CRIT = 0xff3355ff;
const DMG_COLOR_HEAL = 0x4dff88ff;

function resolveDamageNumberColor(damageType: string): number {
  if (damageType === 'poison') {
    return DMG_COLOR_POISON;
  }
  if (damageType === 'ignite_blast') {
    return DMG_COLOR_IGNITE_BLAST;
  }
  if (damageType === 'thermo_lightning') {
    return DMG_COLOR_THERMO_LIGHTNING;
  }
  if (damageType === 'superconduct') {
    return DMG_COLOR_SUPERCONDUCT;
  }
  if (damageType === 'fire' || damageType === 'skill' || damageType === 'hazard') {
    return DMG_COLOR_FIRE;
  }
  if (
    damageType === 'ice' ||
    damageType === 'frost' ||
    damageType === 'lightning' ||
    damageType === 'electric'
  ) {
    return DMG_COLOR_ICE_LIGHTNING;
  }
  return DMG_COLOR_PHYSICAL;
}

// ---------------------------------------------------------------------------
// Combat & Health Protocol (pure data, PIE-isolated, Browser + QuickJS safe)
// ---------------------------------------------------------------------------

export const COMBAT_APPLY_DAMAGE = 'combat:applyDamage';
export const COMBAT_ABSORB_DAMAGE = 'combat:absorbDamage';
export const COMBAT_HEAL = 'combat:heal';
export const COMBAT_REVIVE = 'combat:revive';
export const COMBAT_SET_INVULNERABLE = 'combat:setInvulnerable';
export const COMBAT_QUERY_INVULNERABLE = 'combat:queryInvulnerable';
export const COMBAT_QUERY_HEALTH = 'combat:queryHealth';

export interface InvulnerabilityQuery {
  active: boolean;
  /** True while an `Unselectable` action window is active (immune to all external damage). */
  unselectable?: boolean;
  /** True while a `Defending` guard/parry window is active. */
  defending?: boolean;
}

export function queryInvulnerability(entity: ScriptEntityApi): InvulnerabilityQuery {
  const query: InvulnerabilityQuery = { active: false };
  entity.emit(COMBAT_QUERY_INVULNERABLE, query);
  if (query.unselectable || query.defending) {
    query.active = true;
  }
  return query;
}

function resolveInvulnerability(entity: ScriptEntityApi, invulnTimer: number): InvulnerabilityQuery {
  const query = queryInvulnerability(entity);
  if (invulnTimer > 0) {
    query.active = true;
  }
  return query;
}

function isInvulnerable(entity: ScriptEntityApi, invulnTimer: number): boolean {
  return resolveInvulnerability(entity, invulnTimer).active;
}

const RESULT_KEY = '__dojoCombatResult';

export interface DamagePayload {
  amount: number;
  damageType?: string;
  sourceEntityId?: string;
  team?: string;
  hitPoint?: ScriptVec3;
  hitNormal?: ScriptVec3;
  knockback?: ScriptVec3;
  ignoreArmor?: boolean;
  ignoreInvulnerability?: boolean;
  allowFriendlyFire?: boolean;
  isCrit?: boolean;
  colorRgba?: number;
  outlineRgba?: number;
}

export type DamageBlockReason = 'dead' | 'invulnerable' | 'friendly_fire' | 'invalid_amount';

export interface DamageResult {
  handled: boolean;
  applied: boolean;
  damageDealt: number;
  blockedReason?: DamageBlockReason;
  /** True when damage was blocked specifically by an active `Defending` guard/parry window. */
  parried?: boolean;
  /** True when damage was blocked while the target was `Unselectable`. */
  unselectable?: boolean;
  currentHealth: number;
  maxHealth: number;
  killed: boolean;
}

export interface HealPayload {
  amount: number;
  sourceEntityId?: string;
  revive?: boolean;
}

export interface HealResult {
  handled: boolean;
  applied: boolean;
  amountHealed: number;
  currentHealth: number;
  maxHealth: number;
}

export interface RevivePayload {
  health?: number;
}

export interface SetInvulnerablePayload {
  duration: number;
}

export interface HealthSnapshot {
  entityId: string;
  current: number;
  max: number;
  ratio: number;
  isDead: boolean;
  isInvulnerable: boolean;
  team: string;
  respawnRemaining?: number;
  respawnDelay?: number;
}

export interface DamageAbsorbQuery {
  readonly amount: number;
  readonly rawAmount: number;
  readonly damageType: string;
  readonly sourceEntityId?: string;
  readonly hitPoint?: ScriptVec3;
  readonly hitNormal?: ScriptVec3;
  absorbed: number;
  remaining: number;
  shieldBroken?: boolean;
}

export interface DamageAppliedEvent {
  entityId: string;
  amount: number;
  rawAmount: number;
  damageType: string;
  current: number;
  max: number;
  killed: boolean;
  sourceEntityId?: string;
  hitPoint?: ScriptVec3;
  hitNormal?: ScriptVec3;
  knockback?: ScriptVec3;
}

export interface DamageBlockedEvent {
  entityId: string;
  rawAmount: number;
  reason: DamageBlockReason;
  sourceEntityId?: string;
}

export interface HealAppliedEvent {
  entityId: string;
  amount: number;
  current: number;
  max: number;
  sourceEntityId?: string;
}

export interface DeathEvent {
  entityId: string;
  damageType: string;
  sourceEntityId?: string;
  hitPoint?: ScriptVec3;
  respawnDelay?: number;
}

function attachNonEnumerableResult<T extends object, R>(carrier: T, result: R): void {
  Object.defineProperty(carrier, RESULT_KEY, {
    value: result,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

function readNonEnumerableResult<R>(carrier: object): R | undefined {
  return (carrier as Record<string, unknown>)[RESULT_KEY] as R | undefined;
}

function sanitizeVec3(v?: ScriptVec3): ScriptVec3 | undefined {
  if (!v) return undefined;
  return { x: v.x, y: v.y, z: v.z };
}

export function applyDamage(target: ScriptEntityApi, payload: DamagePayload): DamageResult {
  const clean: DamagePayload = {
    amount: payload.amount,
    damageType: payload.damageType ?? 'generic',
    sourceEntityId: payload.sourceEntityId,
    team: payload.team,
    hitPoint: sanitizeVec3(payload.hitPoint),
    hitNormal: sanitizeVec3(payload.hitNormal),
    knockback: sanitizeVec3(payload.knockback),
    ignoreArmor: Boolean(payload.ignoreArmor),
    ignoreInvulnerability: Boolean(payload.ignoreInvulnerability),
    allowFriendlyFire: Boolean(payload.allowFriendlyFire),
    isCrit: Boolean(payload.isCrit),
    colorRgba: payload.colorRgba,
    outlineRgba: payload.outlineRgba,
  };
  target.emit(COMBAT_APPLY_DAMAGE, clean);
  return (
    readNonEnumerableResult<DamageResult>(clean) ?? {
      handled: false,
      applied: false,
      damageDealt: 0,
      currentHealth: 0,
      maxHealth: 0,
      killed: false,
    }
  );
}

export function healEntity(
  target: ScriptEntityApi,
  amount: number,
  options?: { sourceEntityId?: string; revive?: boolean },
): HealResult {
  const clean: HealPayload = {
    amount,
    sourceEntityId: options?.sourceEntityId,
    revive: Boolean(options?.revive),
  };
  target.emit(COMBAT_HEAL, clean);
  return (
    readNonEnumerableResult<HealResult>(clean) ?? {
      handled: false,
      applied: false,
      amountHealed: 0,
      currentHealth: 0,
      maxHealth: 0,
    }
  );
}

export function reviveEntity(target: ScriptEntityApi, health?: number): boolean {
  const clean: RevivePayload = health === undefined ? {} : { health };
  target.emit(COMBAT_REVIVE, clean);
  return readNonEnumerableResult<boolean>(clean) ?? false;
}

export function grantInvulnerability(target: ScriptEntityApi, durationSec: number): boolean {
  const clean: SetInvulnerablePayload = { duration: Math.max(0, durationSec) };
  target.emit(COMBAT_SET_INVULNERABLE, clean);
  return readNonEnumerableResult<boolean>(clean) ?? false;
}

export function applyVulnerability(target: ScriptEntityApi, payload: VulnerabilityPayload): void {
  if (
    !payload ||
    typeof payload.bonusRatio !== 'number' ||
    !Number.isFinite(payload.bonusRatio) ||
    payload.bonusRatio <= 0 ||
    typeof payload.durationSec !== 'number' ||
    !Number.isFinite(payload.durationSec) ||
    payload.durationSec <= 0
  ) {
    return;
  }
  const clean: VulnerabilityPayload = {
    bonusRatio: payload.bonusRatio,
    durationSec: payload.durationSec,
    sourceTag: payload.sourceTag,
  };
  target.emit(SIGNAL_COMBAT_APPLY_VULNERABILITY, clean);
}

export function queryHealth(target: ScriptEntityApi): HealthSnapshot | null {
  const carrier: Record<string, never> = {};
  target.emit(COMBAT_QUERY_HEALTH, carrier);
  return readNonEnumerableResult<HealthSnapshot>(carrier) ?? null;
}

export function hasHealth(target: ScriptEntityApi): boolean {
  return queryHealth(target) !== null;
}

// ---------------------------------------------------------------------------
// Mountable Health Script Component
// ---------------------------------------------------------------------------

export default defineScript({
  displayName: 'Health',
  description:
    'Entity health, armor mitigation, invulnerability frames, regeneration, death, and optional auto-respawn.',

  props: {
    maxHealth: prop.number(100, {
      min: 1,
      max: 100000,
      step: 1,
      label: 'Max Health',
    }),
    initialHealth: prop.number(-1, {
      min: -1,
      max: 100000,
      step: 1,
      label: 'Initial Health (-1 = Max)',
    }),
    armor: prop.number(0, {
      min: 0,
      max: 10000,
      step: 1,
      label: 'Flat Armor',
    }),
    invulnerableDuration: prop.number(0.25, {
      min: 0,
      max: 10,
      step: 0.05,
      unit: 's',
      label: 'Invulnerable Duration',
    }),
    regenPerSecond: prop.number(0, {
      min: 0,
      max: 1000,
      step: 0.5,
      label: 'Regen / Sec',
    }),
    regenDelay: prop.number(3.0, {
      min: 0,
      max: 60,
      step: 0.25,
      unit: 's',
      label: 'Regen Delay',
    }),
    team: prop.string('neutral', {
      label: 'Team',
      placeholder: 'e.g. player, enemy, neutral',
    }),
    allowFriendlyFire: prop.boolean(false, {
      label: 'Allow Friendly Fire',
    }),
    disableOnDeath: prop.boolean(false, {
      label: 'Disable Entity On Death',
    }),
    respawnDelay: prop.number(0, {
      min: 0,
      max: 300,
      step: 0.5,
      unit: 's',
      label: 'Auto Respawn Delay (0 = Off)',
    }),
    healthBarHeight: prop.number(0, {
      min: 0, max: 20, step: 0.05, unit: 'm', label: 'Health Bar Height (0 = Off)',
    }),
    showDamageNumbers: prop.boolean(true, {
      label: 'Show Floating Damage Numbers',
    }),
    damageNumberOffsetY: prop.number(1.5, {
      min: 0,
      max: 20,
      step: 0.05,
      unit: 'm',
      label: 'Damage Number Height Offset',
    }),
    logEvents: prop.boolean(false, {
      label: 'Log Damage & Death',
    }),
  },

  signals: {
    onDamaged: signal<DamageAppliedEvent>('Emitted when non-zero damage is applied'),
    onDamageBlocked: signal<DamageBlockedEvent>('Emitted when damage is blocked'),
    onHealed: signal<HealAppliedEvent>('Emitted when health is restored'),
    onHealthChanged: signal<HealthSnapshot>('Emitted when health or alive state changes'),
    onDied: signal<DeathEvent>('Emitted once when health reaches 0'),
    onRevived: signal<HealthSnapshot>('Emitted when revived or respawned'),
  },

  state: () => ({
    current: 100,
    max: 100,
    isDead: false,
    invulnTimer: 0,
    vulnBonus: 0,
    vulnTimer: 0,
    timeSinceDamaged: 0,
    respawnTimer: 0,
    totalDamageTaken: 0,
    totalHealingReceived: 0,
  }),

  onStart({ entity, props, state, emit, log, world }) {
    const maxHp = Math.max(1, props.maxHealth);
    const startHp =
      props.initialHealth >= 0 ? Math.min(maxHp, Math.max(0, props.initialHealth)) : maxHp;
    state.max = maxHp;
    state.current = startHp;
    state.isDead = startHp <= 0;
    state.invulnTimer = 0;
    state.vulnBonus = 0;
    state.vulnTimer = 0;
    state.timeSinceDamaged = props.regenDelay;
    state.respawnTimer = state.isDead && props.respawnDelay > 0 ? props.respawnDelay : 0;
    state.totalDamageTaken = 0;
    state.totalHealingReceived = 0;

    const makeSnapshot = (): HealthSnapshot => ({
      entityId: entity.id,
      current: state.current,
      max: state.max,
      ratio: state.max > 0 ? state.current / state.max : 0,
      isDead: state.isDead,
      isInvulnerable: isInvulnerable(entity, state.invulnTimer),
      team: props.team,
    });

    const reviveInternal = (targetHealth?: number): boolean => {
      if (!state.isDead && state.current >= state.max) return false;
      const nextHp =
        targetHealth === undefined
          ? state.max
          : Math.min(state.max, Math.max(1, targetHealth));
      state.isDead = false;
      state.current = nextHp;
      state.invulnTimer = 0;
      state.vulnBonus = 0;
      state.vulnTimer = 0;
      state.respawnTimer = 0;
      state.timeSinceDamaged = props.regenDelay;
      if (!entity.enabled) {
        entity.setEnabled(true);
      }
      const snap = makeSnapshot();
      emit('onRevived', snap);
      emit('onHealthChanged', snap);
      if (props.logEvents) {
        log.info(`"${entity.name}" revived (${snap.current}/${snap.max})`);
      }
      return true;
    };

    const isPlayerHudOwner = entity.hasTag('player');
    if (isPlayerHudOwner && world.hud) {
      entity.on<HealthSnapshot>('onHealthChanged', (snap) => {
        world.hud?.setHealth({
          entityId: snap.entityId,
          current: snap.current,
          max: snap.max,
          ratio: snap.ratio,
          isDead: snap.isDead,
          isInvulnerable: snap.isInvulnerable,
          respawnRemaining: snap.respawnRemaining,
          respawnDelay: snap.respawnDelay,
        });
      });
      entity.on<DamageAppliedEvent>('onDamaged', (ev) => {
        world.hud?.setHealth({
          entityId: ev.entityId,
          current: ev.current,
          max: ev.max,
          ratio: ev.max > 0 ? ev.current / ev.max : 0,
          isDead: ev.killed,
          isInvulnerable: isInvulnerable(entity, state.invulnTimer),
          damaged: true,
          lastDamageAmount: ev.amount,
        });
        if (ev.amount > 0) {
          const sourceEnt = ev.sourceEntityId ? world.getEntity(ev.sourceEntityId) : undefined;
          world.hud?.reportDamage({
            amount: ev.amount,
            maxHealth: ev.max,
            damageType: ev.damageType,
            sourceEntityId: ev.sourceEntityId,
            sourcePosition: sourceEnt ? sourceEnt.transform.getWorldPosition() : undefined,
            hitPoint: ev.hitPoint,
          });
        }
      });
      entity.on<HealAppliedEvent>('onHealed', (ev) => {
        world.hud?.setHealth({
          entityId: ev.entityId,
          current: ev.current,
          max: ev.max,
          ratio: ev.max > 0 ? ev.current / ev.max : 0,
          isDead: state.isDead,
          isInvulnerable: isInvulnerable(entity, state.invulnTimer),
          healed: true,
        });
      });
    }

    if (props.healthBarHeight > 0 && world.setHealthBar) {
      entity.on<HealthSnapshot>('onHealthChanged', ({ ratio, isDead }) => {
        world.setHealthBar?.(entity.id, ratio, isDead ? 0 : props.healthBarHeight);
      });
    }
    emit('onHealthChanged', makeSnapshot());

    entity.on<Record<string, never>>(COMBAT_QUERY_HEALTH, (req) => {
      if (req && typeof req === 'object') {
        attachNonEnumerableResult(req, makeSnapshot());
      }
    });

    entity.on<SetInvulnerablePayload>(COMBAT_SET_INVULNERABLE, (req) => {
      const dur = req && typeof req.duration === 'number' && req.duration > 0 ? req.duration : 0;
      state.invulnTimer = Math.max(state.invulnTimer, dur);
      if (req && typeof req === 'object') {
        attachNonEnumerableResult(req, true);
      }
    });

    entity.on<VulnerabilityPayload>(SIGNAL_COMBAT_APPLY_VULNERABILITY, (req) => {
      if (!req || state.isDead) return;
      const bonus =
        typeof req.bonusRatio === 'number' && Number.isFinite(req.bonusRatio)
          ? req.bonusRatio
          : 0;
      const dur =
        typeof req.durationSec === 'number' && Number.isFinite(req.durationSec)
          ? req.durationSec
          : 0;
      if (bonus <= 0 || dur <= 0) return;
      state.vulnBonus = Math.max(state.vulnBonus, bonus);
      state.vulnTimer = Math.max(state.vulnTimer, dur);
    });

    entity.on<RevivePayload>(COMBAT_REVIVE, (req) => {
      const revived = reviveInternal(req?.health);
      if (req && typeof req === 'object') {
        attachNonEnumerableResult(req, revived);
      }
    });

    entity.on<HealPayload>(COMBAT_HEAL, (req) => {
      if (!req || typeof req.amount !== 'number' || !Number.isFinite(req.amount) || req.amount <= 0) {
        if (req && typeof req === 'object') {
          attachNonEnumerableResult<HealPayload, HealResult>(req, {
            handled: true,
            applied: false,
            amountHealed: 0,
            currentHealth: state.current,
            maxHealth: state.max,
          });
        }
        return;
      }

      if (state.isDead) {
        if (req.revive) {
          reviveInternal(req.amount);
          attachNonEnumerableResult<HealPayload, HealResult>(req, {
            handled: true,
            applied: true,
            amountHealed: state.current,
            currentHealth: state.current,
            maxHealth: state.max,
          });
        } else {
          attachNonEnumerableResult<HealPayload, HealResult>(req, {
            handled: true,
            applied: false,
            amountHealed: 0,
            currentHealth: state.current,
            maxHealth: state.max,
          });
        }
        return;
      }

      const prev = state.current;
      state.current = Math.min(state.max, state.current + req.amount);
      const healed = state.current - prev;
      if (healed > 0) {
        state.totalHealingReceived += healed;
        if (props.showDamageNumbers) {
          const offsetY =
            props.damageNumberOffsetY > 0
              ? props.damageNumberOffsetY
              : props.healthBarHeight > 0
                ? props.healthBarHeight
                : 1.5;
          const pos =
            entity.parentId === null
              ? entity.transform.position
              : entity.transform.getWorldPosition();
          world.spawnDamageNumber(
            Math.max(1, Math.round(healed)),
            pos.x,
            pos.y + offsetY,
            pos.z,
            DMG_COLOR_HEAL,
            0,
            1.0,
            DAMAGE_FLAG_SHOW_PLUS,
            0,
          );
        }
        emit('onHealed', {
          entityId: entity.id,
          amount: healed,
          current: state.current,
          max: state.max,
          sourceEntityId: req.sourceEntityId,
        });
        emit('onHealthChanged', makeSnapshot());
      }
      attachNonEnumerableResult<HealPayload, HealResult>(req, {
        handled: true,
        applied: healed > 0,
        amountHealed: healed,
        currentHealth: state.current,
        maxHealth: state.max,
      });
    });

    entity.on<DamagePayload>(COMBAT_APPLY_DAMAGE, (dmg) => {
      const fail = (
        reason: DamageBlockReason,
        flags?: { parried?: boolean; unselectable?: boolean },
      ) => {
        emit('onDamageBlocked', {
          entityId: entity.id,
          rawAmount: typeof dmg?.amount === 'number' ? dmg.amount : 0,
          reason,
          sourceEntityId: dmg?.sourceEntityId,
        });
        if (dmg && typeof dmg === 'object') {
          attachNonEnumerableResult<DamagePayload, DamageResult>(dmg, {
            handled: true,
            applied: false,
            damageDealt: 0,
            blockedReason: reason,
            parried: flags?.parried,
            unselectable: flags?.unselectable,
            currentHealth: state.current,
            maxHealth: state.max,
            killed: false,
          });
        }
      };

      if (!dmg || typeof dmg.amount !== 'number' || !Number.isFinite(dmg.amount) || dmg.amount <= 0) {
        fail('invalid_amount');
        return;
      }
      if (state.isDead) {
        fail('dead');
        return;
      }
      const invuln = resolveInvulnerability(entity, state.invulnTimer);
      const isSelfInflicted = dmg.sourceEntityId === entity.id;
      if (invuln.unselectable && !isSelfInflicted) {
        fail('invulnerable', { unselectable: true, parried: false });
        return;
      }
      if (!dmg.ignoreInvulnerability && invuln.active) {
        fail('invulnerable', {
          parried: Boolean(invuln.defending),
          unselectable: Boolean(invuln.unselectable),
        });
        return;
      }
      const sameTeam =
        Boolean(dmg.team) &&
        Boolean(props.team) &&
        dmg.team === props.team &&
        props.team !== 'neutral';
      if (sameTeam && !props.allowFriendlyFire && !dmg.allowFriendlyFire) {
        fail('friendly_fire');
        return;
      }

      const baseMitigated = dmg.ignoreArmor
        ? dmg.amount
        : Math.max(0, dmg.amount - Math.max(0, props.armor));
      const mitigated = baseMitigated * (1 + Math.max(0, state.vulnBonus));

      // Allow mounted shield/barrier scripts to intercept incoming damage before HP reduction.
      const absorbQuery: DamageAbsorbQuery = {
        amount: mitigated,
        rawAmount: dmg.amount,
        damageType: dmg.damageType || 'generic',
        sourceEntityId: dmg.sourceEntityId,
        hitPoint: dmg.hitPoint,
        hitNormal: dmg.hitNormal,
        absorbed: 0,
        remaining: mitigated,
      };
      entity.emit(COMBAT_ABSORB_DAMAGE, absorbQuery);
      const remainingAfterShield = Math.max(0, Math.min(mitigated, absorbQuery.remaining));
      const shieldAbsorbed = Math.max(0, mitigated - remainingAfterShield);

      const applied = Math.min(state.current, remainingAfterShield);
      state.current = Math.max(0, state.current - applied);
      state.timeSinceDamaged = 0;
      if (props.invulnerableDuration > 0) {
        state.invulnTimer = props.invulnerableDuration;
      }
      state.totalDamageTaken += applied;

      const killed = state.current <= 0;
      const damageType = dmg.damageType || 'generic';

      // If shield absorbed 100% of damage, report directional indicator to player HUD without reducing HP.
      if (applied <= 0 && shieldAbsorbed > 0 && isPlayerHudOwner && world.hud) {
        const sourceEnt = dmg.sourceEntityId ? world.getEntity(dmg.sourceEntityId) : undefined;
        world.hud.reportDamage({
          amount: shieldAbsorbed,
          maxHealth: state.max,
          damageType,
          sourceEntityId: dmg.sourceEntityId,
          sourcePosition: sourceEnt ? sourceEnt.transform.getWorldPosition() : undefined,
          hitPoint: dmg.hitPoint,
        });
      }

      if (applied > 0 && props.showDamageNumbers) {
        // Always anchor at the damaged entity's own world position (+ vertical offset),
        // never `dmg.hitPoint`, because AOE skills pass the AOE center as `hitPoint`.
        // Per-spawn 2D screen-space random offset is applied on the Rust renderer side.
        const offsetY =
          props.damageNumberOffsetY > 0
            ? props.damageNumberOffsetY
            : props.healthBarHeight > 0
              ? props.healthBarHeight
              : 1.5;
        const pos =
          entity.parentId === null
            ? entity.transform.position
            : entity.transform.getWorldPosition();
        const isCrit =
          Boolean(dmg.isCrit) ||
          damageType === 'crit' ||
          damageType === 'critical' ||
          applied >= state.max * 0.35;
        const fillRgba =
          dmg.colorRgba && dmg.colorRgba !== 0
            ? dmg.colorRgba
            : isCrit
              ? DMG_COLOR_CRIT
              : resolveDamageNumberColor(damageType);
        const outlineRgba = dmg.outlineRgba ? dmg.outlineRgba >>> 0 : 0;
        world.spawnDamageNumber(
          Math.max(1, Math.round(applied)),
          pos.x,
          pos.y + offsetY,
          pos.z,
          fillRgba,
          outlineRgba,
          isCrit ? 1.25 : 1.0,
          isCrit ? DAMAGE_FLAG_CRIT_BANG : 0,
          0,
        );
      }

      const appliedEvent: DamageAppliedEvent = {
        entityId: entity.id,
        amount: applied,
        rawAmount: dmg.amount,
        damageType,
        current: state.current,
        max: state.max,
        killed,
        sourceEntityId: dmg.sourceEntityId,
        hitPoint: dmg.hitPoint,
        hitNormal: dmg.hitNormal,
        knockback: dmg.knockback,
      };
      emit('onDamaged', appliedEvent);
      if (killed) {
        state.isDead = true;
        state.vulnBonus = 0;
        state.vulnTimer = 0;
        if (props.respawnDelay > 0 && !props.disableOnDeath) {
          state.respawnTimer = props.respawnDelay;
        }
      }
      emit('onHealthChanged', {
        ...makeSnapshot(),
        isDead: state.isDead,
        respawnRemaining: state.isDead ? state.respawnTimer : 0,
        respawnDelay: props.respawnDelay,
      });

      if (props.logEvents) {
        log.info(
          `"${entity.name}" took ${applied} (${damageType}) damage -> ${state.current}/${state.max}`,
        );
      }

      if (killed) {
        emit('onDied', {
          entityId: entity.id,
          damageType,
          sourceEntityId: dmg.sourceEntityId,
          hitPoint: dmg.hitPoint,
          respawnDelay: props.respawnDelay,
        });
        if (props.logEvents) {
          log.warn(`"${entity.name}" died (source=${dmg.sourceEntityId ?? 'unknown'})`);
        }
        if (props.disableOnDeath) {
          entity.setEnabled(false);
        }
      }

      const result: DamageResult = {
        handled: true,
        applied: applied > 0 || shieldAbsorbed > 0,
        damageDealt: applied + shieldAbsorbed,
        currentHealth: state.current,
        maxHealth: state.max,
        killed,
      };
      attachNonEnumerableResult<DamagePayload, DamageResult>(dmg, result);
      if (result.applied && result.damageDealt > 0) {
        world.signals.emit(SIGNAL_COMBAT_ENTITY_DAMAGED, appliedEvent);
      }
    });
  },

  onFixedUpdate({ entity, props, state, emit }, dt) {
    if (state.invulnTimer > 0) {
      state.invulnTimer = Math.max(0, state.invulnTimer - dt);
    }
    if (state.vulnTimer > 0) {
      state.vulnTimer = Math.max(0, state.vulnTimer - dt);
      if (state.vulnTimer === 0) {
        state.vulnBonus = 0;
      }
    }

    if (state.isDead) {
      if (props.respawnDelay > 0 && state.respawnTimer > 0) {
        state.respawnTimer = Math.max(0, state.respawnTimer - dt);
        if (state.respawnTimer === 0) {
          state.isDead = false;
          state.current = state.max;
          state.invulnTimer = 0;
          state.vulnBonus = 0;
          state.vulnTimer = 0;
          state.timeSinceDamaged = props.regenDelay;
          const snap: HealthSnapshot = {
            entityId: entity.id,
            current: state.current,
            max: state.max,
            ratio: 1,
            isDead: false,
            isInvulnerable: false,
            team: props.team,
            respawnRemaining: 0,
            respawnDelay: props.respawnDelay,
          };
          emit('onHealthChanged', snap);
          emit('onRevived', snap);
        }
      }
      return;
    }

    state.timeSinceDamaged += dt;
    if (
      props.regenPerSecond > 0 &&
      state.current < state.max &&
      state.timeSinceDamaged >= props.regenDelay
    ) {
      const prev = state.current;
      state.current = Math.min(state.max, state.current + props.regenPerSecond * dt);
      const healed = state.current - prev;
      if (healed > 0) {
        state.totalHealingReceived += healed;
        emit('onHealthChanged', {
          entityId: entity.id,
          current: state.current,
          max: state.max,
          ratio: state.max > 0 ? state.current / state.max : 0,
          isDead: false,
          isInvulnerable: isInvulnerable(entity, state.invulnTimer),
          team: props.team,
        });
      }
    }
  },
});
