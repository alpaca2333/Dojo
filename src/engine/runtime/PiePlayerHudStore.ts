/**
 * Lightweight, PIE-scoped external store for Player Combat HUD state.
 *
 * Strictly isolated from `DojoEngine.snapshot` so high-frequency combat updates
 * (cooldowns, damage-direction tracking, mana regen) never re-render the editor
 * workspace or unrelated viewport panels. Reset automatically on Play / Stop.
 */

export interface PlayerHudHealthState {
  readonly entityId: string;
  readonly current: number;
  readonly max: number;
  readonly ratio: number;
  readonly isDead: boolean;
  readonly isInvulnerable: boolean;
  readonly lastDamageTime: number;
  readonly lastDamageAmount: number;
  readonly lastHealTime: number;
  readonly respawnRemaining: number;
  readonly respawnDelay: number;
}

export interface PlayerHudShieldState {
  readonly current: number;
  readonly max: number;
  readonly ratio: number;
  readonly regenerating: boolean;
  readonly regenDelayRemaining: number;
  readonly regenDelayTotal: number;
  readonly lastHitTime: number;
}

export interface PlayerHudResourceState {
  readonly mana: number;
  readonly maxMana: number;
  readonly stamina: number;
  readonly maxStamina: number;
}

export interface PlayerHudSkillSlotState {
  readonly slot: string;
  readonly keyLabel: string;
  readonly rowName: string;
  readonly displayName: string;
  readonly iconId: string;
  readonly cooldownRemaining: number;
  readonly cooldownTotal: number;
  readonly manaCost: number;
  readonly staminaCost: number;
  readonly canAfford: boolean;
  readonly active: boolean;
  readonly pressed: boolean;
  readonly stacks: number;
  readonly isUltimate?: boolean;
  readonly accentColor?: string;
}

export interface PlayerHudDamageIndicator {
  readonly id: number;
  readonly sourceEntityId?: string;
  readonly sourceName?: string;
  readonly angleDeg: number;
  readonly damageAmount: number;
  readonly damageType: string;
  readonly ageSec: number;
  readonly durationSec: number;
  readonly intensity: number;
  readonly hitCount: number;
  readonly isOmnidirectional: boolean;
}

export interface PlayerHudSnapshot {
  readonly active: boolean;
  readonly elapsedTime: number;
  readonly health: PlayerHudHealthState | null;
  readonly shield: PlayerHudShieldState | null;
  readonly resource: PlayerHudResourceState | null;
  readonly skills: readonly PlayerHudSkillSlotState[];
  readonly damageIndicators: readonly PlayerHudDamageIndicator[];
}

export const EMPTY_PLAYER_HUD_SNAPSHOT: PlayerHudSnapshot = Object.freeze({
  active: false,
  elapsedTime: 0,
  health: null,
  shield: null,
  resource: null,
  skills: Object.freeze([]),
  damageIndicators: Object.freeze([]),
});

/**
 * Projects a world-space vector `(source - player)` onto the horizontal camera
 * view plane matching `DojoOrbitCamera` (`forward = (-sin yaw, -cos yaw)`,
 * `right = (cos yaw, -sin yaw)`).
 *
 * Returns clockwise CSS degrees where `0°` is top of screen (ahead of camera),
 * `+90°` is screen right, `180°` is screen bottom (behind camera), and `-90°` is screen left.
 */
export function computeScreenDirectionDeg(
  playerX: number,
  playerZ: number,
  sourceX: number,
  sourceZ: number,
  cameraYawRad: number,
): number | null {
  const dx = sourceX - playerX;
  const dz = sourceZ - playerZ;
  if (dx * dx + dz * dz < 0.015) return null;
  const sinYaw = Math.sin(cameraYawRad);
  const cosYaw = Math.cos(cameraYawRad);
  const fwdX = -sinYaw;
  const fwdZ = -cosYaw;
  const rightX = cosYaw;
  const rightZ = -sinYaw;
  const dotFwd = dx * fwdX + dz * fwdZ;
  const dotRight = dx * rightX + dz * rightZ;
  return (Math.atan2(dotRight, dotFwd) * 180) / Math.PI;
}

function approxEq(a: number, b: number, eps = 1e-3): boolean {
  return Math.abs(a - b) <= eps;
}

function healthEquals(
  a: PlayerHudHealthState | null,
  b: PlayerHudHealthState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.entityId === b.entityId &&
    (a.current <= 0) === (b.current <= 0) &&
    (a.current >= a.max) === (b.current >= b.max) &&
    approxEq(a.current, b.current, 0.05) &&
    approxEq(a.max, b.max, 0.05) &&
    approxEq(a.ratio, b.ratio, 1e-4) &&
    a.isDead === b.isDead &&
    a.isInvulnerable === b.isInvulnerable &&
    a.lastDamageTime === b.lastDamageTime &&
    a.lastDamageAmount === b.lastDamageAmount &&
    a.lastHealTime === b.lastHealTime &&
    (a.respawnRemaining > 0) === (b.respawnRemaining > 0) &&
    approxEq(a.respawnRemaining, b.respawnRemaining, 0.05) &&
    a.respawnDelay === b.respawnDelay
  );
}

function shieldEquals(
  a: PlayerHudShieldState | null,
  b: PlayerHudShieldState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    (a.current <= 0) === (b.current <= 0) &&
    (a.current >= a.max) === (b.current >= b.max) &&
    approxEq(a.current, b.current, 0.1) &&
    approxEq(a.max, b.max, 0.1) &&
    approxEq(a.ratio, b.ratio, 1e-3) &&
    a.regenerating === b.regenerating &&
    approxEq(a.regenDelayRemaining, b.regenDelayRemaining, 0.05) &&
    approxEq(a.regenDelayTotal, b.regenDelayTotal, 0.05) &&
    a.lastHitTime === b.lastHitTime
  );
}

function resourceEquals(
  a: PlayerHudResourceState | null,
  b: PlayerHudResourceState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    (a.mana <= 0) === (b.mana <= 0) &&
    (a.mana >= a.maxMana) === (b.mana >= b.maxMana) &&
    approxEq(a.mana, b.mana, 0.1) &&
    approxEq(a.maxMana, b.maxMana, 0.1) &&
    approxEq(a.stamina, b.stamina, 0.1) &&
    approxEq(a.maxStamina, b.maxStamina, 0.1)
  );
}

function skillSlotEquals(
  x: PlayerHudSkillSlotState,
  y: PlayerHudSkillSlotState,
): boolean {
  if (x === y) return true;
  return (
    x.slot === y.slot &&
    x.keyLabel === y.keyLabel &&
    x.rowName === y.rowName &&
    x.displayName === y.displayName &&
    x.iconId === y.iconId &&
    // Always propagate cooldown entry/exit (0 <-> >0) so quantization never strands a slot at 0.0.
    (x.cooldownRemaining > 0) === (y.cooldownRemaining > 0) &&
    // ~33Hz cooldown quantization keeps 62px sweep smooth while avoiding 120Hz React churn.
    approxEq(x.cooldownRemaining, y.cooldownRemaining, 0.03) &&
    approxEq(x.cooldownTotal, y.cooldownTotal, 0.03) &&
    x.manaCost === y.manaCost &&
    x.staminaCost === y.staminaCost &&
    x.canAfford === y.canAfford &&
    x.active === y.active &&
    x.pressed === y.pressed &&
    x.stacks === y.stacks &&
    x.isUltimate === y.isUltimate &&
    x.accentColor === y.accentColor
  );
}

/**
 * Reconciles skill slots while preserving per-slot object references for unchanged slots,
 * so `memo(SkillSlotCard)` skips re-rendering idle slots while another skill ticks cooldown.
 */
function reconcileSkills(
  prev: readonly PlayerHudSkillSlotState[],
  next: readonly PlayerHudSkillSlotState[],
): { same: boolean; merged: readonly PlayerHudSkillSlotState[] } {
  if (prev === next) return { same: true, merged: prev };
  if (prev.length !== next.length) return { same: false, merged: next };
  let changed = false;
  let merged: PlayerHudSkillSlotState[] | null = null;
  for (let i = 0; i < next.length; i++) {
    if (skillSlotEquals(prev[i], next[i])) {
      if (merged) merged[i] = prev[i];
    } else {
      if (!changed) {
        changed = true;
        merged = prev.slice();
      }
      merged![i] = next[i];
    }
  }
  return changed ? { same: false, merged: merged! } : { same: true, merged: prev };
}

function indicatorsEqual(
  a: readonly PlayerHudDamageIndicator[],
  b: readonly PlayerHudDamageIndicator[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.sourceEntityId !== y.sourceEntityId ||
      x.hitCount !== y.hitCount ||
      !approxEq(x.angleDeg, y.angleDeg, 0.5) ||
      !approxEq(x.ageSec, y.ageSec, 0.025) ||
      x.durationSec !== y.durationSec ||
      !approxEq(x.intensity, y.intensity, 0.02) ||
      x.isOmnidirectional !== y.isOmnidirectional
    ) {
      return false;
    }
  }
  return true;
}

export class PiePlayerHudStore {
  private snapshot: PlayerHudSnapshot = EMPTY_PLAYER_HUD_SNAPSHOT;
  private readonly listeners = new Set<() => void>();

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): PlayerHudSnapshot => this.snapshot;

  public publish(next: PlayerHudSnapshot): void {
    const prev = this.snapshot;
    const sameActive = prev.active === next.active;
    const sameHealth = healthEquals(prev.health, next.health);
    const sameShield = shieldEquals(prev.shield, next.shield);
    const sameResource = resourceEquals(prev.resource, next.resource);
    const skillsRes = reconcileSkills(prev.skills, next.skills);
    const sameIndicators = indicatorsEqual(prev.damageIndicators, next.damageIndicators);

    if (sameActive && sameHealth && sameShield && sameResource && skillsRes.same && sameIndicators) {
      return;
    }

    this.snapshot = {
      active: next.active,
      elapsedTime: next.elapsedTime,
      health: sameHealth ? prev.health : next.health,
      shield: sameShield ? prev.shield : next.shield,
      resource: sameResource ? prev.resource : next.resource,
      skills: skillsRes.merged,
      damageIndicators: sameIndicators ? prev.damageIndicators : next.damageIndicators,
    };
    this.emit();
  }

  public reset(): void {
    if (this.snapshot === EMPTY_PLAYER_HUD_SNAPSHOT) return;
    this.snapshot = EMPTY_PLAYER_HUD_SNAPSHOT;
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
