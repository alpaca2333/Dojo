import {
  DAMAGE_FLAG_CRIT_BANG,
  DAMAGE_FLAG_SHOW_PLUS,
  defineScript,
  prop,
  signal,
  type ScriptEntityApi,
  type ScriptVec3,
} from 'dojo/script';

const DMG_COLOR_PHYSICAL = 0xffffffff;
const DMG_COLOR_FIRE = 0xffaa2bff;
const DMG_COLOR_ICE_LIGHTNING = 0x4de1ffff;
const DMG_COLOR_CRIT = 0xff3355ff;
const DMG_COLOR_HEAL = 0x4dff88ff;

function resolveDamageNumberColor(damageType: string): number {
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
export const COMBAT_HEAL = 'combat:heal';
export const COMBAT_REVIVE = 'combat:revive';
export const COMBAT_SET_INVULNERABLE = 'combat:setInvulnerable';
export const COMBAT_QUERY_INVULNERABLE = 'combat:queryInvulnerable';
export const COMBAT_QUERY_HEALTH = 'combat:queryHealth';

export interface InvulnerabilityQuery {
  active: boolean;
}

function isInvulnerable(entity: ScriptEntityApi, invulnTimer: number): boolean {
  if (invulnTimer > 0) return true;
  const query: InvulnerabilityQuery = { active: false };
  entity.emit(COMBAT_QUERY_INVULNERABLE, query);
  return query.active;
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

    if (props.healthBarHeight > 0 && world.setHealthBar) {
      entity.on<HealthSnapshot>('onHealthChanged', ({ ratio }) => {
        world.setHealthBar?.(entity.id, ratio, props.healthBarHeight);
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
      const fail = (reason: DamageBlockReason) => {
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
      if (!dmg.ignoreInvulnerability && isInvulnerable(entity, state.invulnTimer)) {
        fail('invulnerable');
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

      const mitigated = dmg.ignoreArmor
        ? dmg.amount
        : Math.max(0, dmg.amount - Math.max(0, props.armor));
      const applied = Math.min(state.current, mitigated);
      state.current = Math.max(0, state.current - applied);
      state.timeSinceDamaged = 0;
      if (props.invulnerableDuration > 0) {
        state.invulnTimer = props.invulnerableDuration;
      }
      state.totalDamageTaken += applied;

      const killed = state.current <= 0;
      const damageType = dmg.damageType || 'generic';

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

      emit('onDamaged', {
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
      });
      emit('onHealthChanged', makeSnapshot());

      if (props.logEvents) {
        log.info(
          `"${entity.name}" took ${applied} (${damageType}) damage -> ${state.current}/${state.max}`,
        );
      }

      if (killed) {
        state.isDead = true;
        if (props.respawnDelay > 0 && !props.disableOnDeath) {
          state.respawnTimer = props.respawnDelay;
        }
        emit('onDied', {
          entityId: entity.id,
          damageType,
          sourceEntityId: dmg.sourceEntityId,
          hitPoint: dmg.hitPoint,
        });
        if (props.logEvents) {
          log.warn(`"${entity.name}" died (source=${dmg.sourceEntityId ?? 'unknown'})`);
        }
        if (props.disableOnDeath) {
          entity.setEnabled(false);
        }
      }

      attachNonEnumerableResult<DamagePayload, DamageResult>(dmg, {
        handled: true,
        applied: applied > 0,
        damageDealt: applied,
        currentHealth: state.current,
        maxHealth: state.max,
        killed,
      });
    });
  },

  onFixedUpdate({ entity, props, state, emit }, dt) {
    if (state.invulnTimer > 0) {
      state.invulnTimer = Math.max(0, state.invulnTimer - dt);
    }

    if (state.isDead) {
      if (props.respawnDelay > 0 && state.respawnTimer > 0) {
        state.respawnTimer = Math.max(0, state.respawnTimer - dt);
        if (state.respawnTimer === 0) {
          state.isDead = false;
          state.current = state.max;
          state.invulnTimer = 0;
          state.timeSinceDamaged = props.regenDelay;
          const snap: HealthSnapshot = {
            entityId: entity.id,
            current: state.current,
            max: state.max,
            ratio: 1,
            isDead: false,
            isInvulnerable: false,
            team: props.team,
          };
          emit('onRevived', snap);
          emit('onHealthChanged', snap);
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
