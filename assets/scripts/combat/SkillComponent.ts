import {
  defineScript,
  type ScriptActionSegment,
  type ScriptContext,
  type ScriptEntityApi,
  type ScriptHitboxWindowStatus,
  type ScriptQuat,
  type ScriptVec3,
  type VfxHandle,
} from 'dojo/script';
import { applyDamage, queryHealth } from '../Health';
import { AffixManager, type ApplyAttackEventPayload } from './AffixSystem';
import { CharacterActionState, CharacterStateMachine } from './CharacterStateMachine';

export type SkillSlot =
  | 'Slot_Attack'
  | 'Slot_Defend'
  | 'Slot_Dash'
  | 'Slot1'
  | 'Slot2'
  | 'Slot3'
  | 'Slot_Ultimate';

interface BufferedCombatInput {
  expiresAt: number;
  comboOnly: boolean;
}

export interface HitBoxGeometry {
  shape: 'box' | 'sphere' | 'capsule';
  offset: readonly [number, number, number];
  extent: readonly [number, number, number];
}

export interface HitBoxEntryConfig extends HitBoxGeometry {
  degreeRange: number;
}

export interface AbilityConfigRow {
  displayName: string;
  description: string;
  slot: SkillSlot;
  manaCost: number;
  staminaCost: number;
  cooldownSec: number;
  tags: readonly string[];
  animations: readonly string[];
  hitBoxes: readonly HitBoxEntryConfig[];
  impactProfiles?: readonly { shapes: readonly (HitBoxGeometry & { shape: 'box' | 'sphere' })[] }[];
  baseDamage: number;
  damageRates: readonly number[];
  damageType: string;
  hitstopDuration: number;
  hitCameraShake?: string;
  vfx: {
    primaryFx: string;
    secondaryFx: string;
    handFx: string;
    leftHandBone: string;
    rightHandBone: string;
  };
  snap?: {
    stopDistance: number;
    maxRange: number;
    duration: number;
    maxAngleDeg: number;
  };
  params: {
    duration: number;
    offsetForward: number;
    pullSpeed: number;
    launchSpeed: number;
    pullRadius: number;
    pullInterval: number;
    damageInterval: number;
    tickDamage: number;
    explodeDamage: number;
    stackCount: number;
    radius: number;
  };
}

export interface SkillHitResult {
  target: ScriptEntityApi;
  impactPoint: ScriptVec3;
  impactNormal: ScriptVec3;
}

export interface SkillTimelineEvent {
  timeSec: number;
  fired: boolean;
  action: () => void;
}

export interface SnapTargetOptions {
  maxDistance?: number;
  maxAngleDeg?: number;
  maxHeightDiff?: number;
  aimYawRad?: number | null;
  aimTarget?: ScriptVec3 | null;
  tag?: string;
}

export interface SnapTargetMatch {
  entity: ScriptEntityApi;
  position: ScriptVec3;
  distance: number;
  angleRad: number;
  yawRad: number;
}

/** Scripted montage events. Gameplay windows are authored as .danim NotifyStates. */
export type SkillNotifySpec =
  | {
      kind: 'SnapToTarget';
      time: number;
      snapDistance: number;
      snapThreshold: number;
      snapTime: number;
      maxAngleDeg?: number;
    }
  | { kind: 'CustomMove'; time: number; distance: number; duration: number; useEaseOutCurve?: boolean }
  | { kind: 'HitDetection'; time: number; index?: number }
  | { kind: 'Script'; time: number; tag?: string }
  | {
      kind: 'PlayVfx';
      time: number;
      assetPath: string;
      offset?: readonly [number, number, number];
      rotationDeg?: readonly [number, number, number];
      scale?: number;
      boneName?: string | null;
    }
  | {
      kind: 'TimedVfx';
      start: number;
      duration: number;
      assetPath: string;
      offset?: readonly [number, number, number];
      rotationDeg?: readonly [number, number, number];
      scale?: number;
      boneName?: string | null;
    };

export interface AbilityInstance {
  readonly rowName: string;
  readonly stateKind: Exclude<CharacterActionState, 'IdleMove'>;
  readonly isInstant?: boolean;
  canActivate?(comp: SkillComponent, row: AbilityConfigRow): boolean;
  onActivate(comp: SkillComponent, row: AbilityConfigRow): void;
  onUpdate?(comp: SkillComponent, dt: number): void;
  onCancel?(comp: SkillComponent): void;
  onActionFinished?(comp: SkillComponent, actionId: number): void;
  onHitDetection?(comp: SkillComponent, profileIndex: number): void;
  onHitboxWindow?(comp: SkillComponent, window: ScriptHitboxWindowStatus): void;
  onDefended?(comp: SkillComponent, attacker: ScriptEntityApi | null): void;
}

export function quatRotateVec3(q: ScriptQuat, v: ScriptVec3): ScriptVec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

export function getForwardFromQuat(q: ScriptQuat): ScriptVec3 {
  return quatRotateVec3(q, { x: 0, y: 0, z: 1 });
}

export function getYawFromVector(dx: number, dz: number): number {
  return Math.atan2(dx, dz);
}

/**
 * Data-driven combat skill component inspired by LFP's `LFPSkillComponent`:
 * owns skill slots, DataTable config lookup, Mana/Stamina resources, combo/interrupt/defend/
 * unselectable/input-disable windows, Montage-synced notify execution, CustomMove/SnapToTarget,
 * and Rapier hit detection.
 */
export class SkillComponent {
  public static readonly DEFAULT_TABLE_PATH = 'data/SchoolGirlAbilities.dtable.json';

  public readonly stateMachine: CharacterStateMachine;
  public readonly affixes: AffixManager;

  public mana = 100;
  public maxMana = 100;
  public manaRegenPerSec = 4;

  public stamina = 100;
  public maxStamina = 100;
  public staminaRegenPerSec = 18;

  private readonly slotMap = new Map<SkillSlot, string>();
  private readonly abilities = new Map<string, AbilityInstance>();
  private readonly cooldownUntil = new Map<SkillSlot, number>();
  private readonly cooldownDuration = new Map<SkillSlot, number>();
  private readonly bufferedInputs = new Map<SkillSlot, BufferedCombatInput>();
  private readonly timelineEvents: SkillTimelineEvent[] = [];
  private readonly timedVfxHandles: VfxHandle[] = [];
  private readonly pendingAttackEvents: ApplyAttackEventPayload[] = [];
  private continueAttackStage = false;

  private ctx!: ScriptContext;
  private tablePath: string;
  private activeAbility: AbilityInstance | null = null;
  private activeActionId = 0;
  private moveCancelledAttackId = 0;
  private hitstopTimer = 0;
  private hitstopActionId = 0;
  private hitstopBaseRate = 1;
  private slowmoTimer = 0;

  constructor(
    tablePath = SkillComponent.DEFAULT_TABLE_PATH,
    stateMachine = new CharacterStateMachine(),
    affixes = new AffixManager(),
  ) {
    this.tablePath = tablePath;
    this.stateMachine = stateMachine;
    this.affixes = affixes;
  }

  public get context(): ScriptContext {
    return this.ctx;
  }

  public get elapsed(): number {
    return this.ctx.world.elapsedTime;
  }

  public bindContext(ctx: ScriptContext): void {
    this.ctx = ctx;
    this.affixes.bindContext(ctx);
  }

  public setSlot(slot: SkillSlot, rowName: string, ability: AbilityInstance): void {
    this.bufferedInputs.delete(slot);
    this.slotMap.set(slot, rowName);
    this.abilities.set(rowName, ability);
  }

  public clearSlot(slot: SkillSlot): void {
    this.bufferedInputs.delete(slot);
    this.slotMap.delete(slot);
  }

  public getAbilityConfig(rowName: string): AbilityConfigRow | undefined {
    return this.ctx.world.data.getTableRow<Record<string, unknown>>(
      this.tablePath,
      rowName,
    ) as unknown as AbilityConfigRow | undefined;
  }

  public getSlotConfig(slot: SkillSlot): { rowName: string; config: AbilityConfigRow } | null {
    const rowName = this.slotMap.get(slot);
    if (!rowName) return null;
    const config = this.getAbilityConfig(rowName);
    if (!config) return null;
    return { rowName, config };
  }

  private get actionStatus() {
    const status = this.ctx.world.actions.getStatus();
    return this.activeActionId > 0 && status?.actionId === this.activeActionId ? status : null;
  }

  private get actionWindows() {
    const status = this.actionStatus;
    return status?.active ? status.windows : undefined;
  }

  private canResumeMoveCancelledCombo(): boolean {
    if (!this.moveCancelledAttackId) return false;
    const status = this.ctx.world.actions.getStatus();
    return status?.actionId === this.moveCancelledAttackId && status.moveCancelComboOpen === true;
  }

  public isAllowNextAttackStage(): boolean {
    return this.actionWindows?.allowNextAttackStage === true || this.canResumeMoveCancelledCombo();
  }

  public isUnselectable(): boolean {
    return this.actionWindows?.unselectable ?? false;
  }

  public isAllowInterrupt(): boolean {
    const windows = this.actionWindows;
    return !windows?.forbidInterrupt && !windows?.unselectable;
  }

  public isDefending(): boolean {
    return this.actionWindows?.defending ?? false;
  }

  public isInputEnabled(type: 'Move' | 'Attack' | 'Skills'): boolean {
    const windows = this.actionWindows;
    switch (type) {
      case 'Move': return !windows?.disableMove;
      case 'Attack': return !windows?.disableAttack;
      case 'Skills': return !windows?.disableSkills;
    }
  }

  public stopTimedVfx(): void {
    for (const h of this.timedVfxHandles) {
      h.stop({ graceful: true });
    }
    this.timedVfxHandles.length = 0;
  }

  public advanceAttackStage(maxStage: number): number {
    const stage = this.stateMachine.advanceAttackStage(maxStage, this.continueAttackStage);
    this.continueAttackStage = false;
    return stage;
  }

  public canAfford(config: AbilityConfigRow): boolean {
    return this.mana >= config.manaCost && this.stamina >= config.staminaCost;
  }

  public consumeCost(config: AbilityConfigRow): boolean {
    if (!this.canAfford(config)) return false;
    this.mana = Math.max(0, this.mana - config.manaCost);
    this.stamina = Math.max(0, this.stamina - config.staminaCost);
    return true;
  }

  public getCooldownRemaining(slot: SkillSlot): number {
    const until = this.cooldownUntil.get(slot) ?? 0;
    return Math.max(0, until - this.elapsed);
  }

  public getCooldownTotal(slot: SkillSlot): number {
    const recorded = this.cooldownDuration.get(slot);
    if (recorded !== undefined && recorded > 0) return recorded;
    return Math.max(0, this.getSlotConfig(slot)?.config.cooldownSec ?? 0);
  }

  public getActiveRowName(): string | null {
    return this.activeAbility?.rowName ?? null;
  }

  /** Try a fresh press or retry one pending command, in the caller's slot priority order. */
  public tryUseSlot(slot: SkillSlot, pressed = true): boolean {
    const buffered = this.bufferedInputs.get(slot);
    if (!pressed && !buffered) return false;
    this.bufferedInputs.delete(slot);
    if (!pressed && buffered && buffered.expiresAt <= this.elapsed) return false;

    const isAttack = slot === 'Slot_Attack';
    const isSkill = slot === 'Slot1' || slot === 'Slot2' || slot === 'Slot3' || slot === 'Slot_Ultimate';
    const comboOnly = pressed ? isAttack && this.stateMachine.state === 'Attack' : buffered?.comboOnly === true;
    // A queued follow-up cannot start a new combo after the original montage (or its move-cancel window) ends.
    if (comboOnly && this.stateMachine.state !== 'Attack' && !this.canResumeMoveCancelledCombo()) return false;

    const entry = this.getSlotConfig(slot);
    if (!entry) return false;
    const ability = this.abilities.get(entry.rowName);
    if (!ability || this.getCooldownRemaining(slot) > 0 || !this.canAfford(entry.config)) return false;
    if (ability.canActivate && !ability.canActivate(this, entry.config)) return false;

    const inputAllowed = isAttack ? this.isInputEnabled('Attack')
      : isSkill ? this.isInputEnabled('Skills')
      : slot !== 'Slot_Defend' || this.isInputEnabled('Skills') || this.isInputEnabled('Attack');
    const transitionAllowed = ability.isInstant || this.stateMachine.canTransitionTo(ability.stateKind, {
      isAllowInterrupt: () => this.isAllowInterrupt(),
      isAllowNextAttackStage: () => this.isAllowNextAttackStage(),
    });
    if (!inputAllowed || !transitionAllowed) {
      if (isAttack || isSkill || slot === 'Slot_Dash') {
        this.bufferedInputs.set(slot, !pressed && buffered ? buffered : {
          expiresAt: this.elapsed + (isAttack ? 0.5 : 0.2),
          comboOnly,
        });
      }
      return false;
    }

    if (!this.consumeCost(entry.config)) return false;
    if (entry.config.cooldownSec > 0) {
      this.cooldownUntil.set(slot, this.elapsed + entry.config.cooldownSec);
      this.cooldownDuration.set(slot, entry.config.cooldownSec);
    }
    this.bufferedInputs.clear();
    if (ability.isInstant) {
      ability.onActivate(this, entry.config);
      return true;
    }

    // Capture the combo decision before replacing the running or move-cancelled action.
    this.continueAttackStage = ability.stateKind === 'Attack' && this.isAllowNextAttackStage();
    this.moveCancelledAttackId = 0;
    if (this.activeAbility) {
      this.activeAbility.onCancel?.(this);
      this.timelineEvents.length = 0;
      this.stopTimedVfx();
    }

    this.activeAbility = ability;
    this.activeActionId = 0;
    this.stateMachine.enter(ability.stateKind, entry.rowName);
    ability.onActivate(this, entry.config);
    this.continueAttackStage = false;
    return true;
  }

  public playAction(options: {
    clipPath: string;
    playRate?: number;
    blendIn?: number;
    blendOut?: number;
    useRootMotion?: boolean;
    lockMovement?: boolean;
    targetYawRad?: number | null;
    turnSpeedDeg?: number;
    segments?: readonly ScriptActionSegment[];
    maxDuration?: number;
  }): number {
    this.activeActionId = this.ctx.world.actions.play(options);
    this.hitstopBaseRate = options.playRate ?? 1;
    return this.activeActionId;
  }

  public stopAction(blendOut = 0.12): void {
    if (this.activeActionId > 0) {
      this.ctx.world.actions.stop(this.activeActionId, blendOut);
    }
  }

  public startCustomMove(
    distance: number,
    duration: number,
    yawRad?: number | null,
    useEaseOutCurve = true,
  ): void {
    this.ctx.world.actions.startCustomMove({
      distance,
      duration,
      yawRad: yawRad ?? null,
      useEaseOutCurve,
    });
  }

  private resolveAimDirection(
    origin: ScriptVec3,
    aimYawRad?: number | null,
    aimTarget?: ScriptVec3 | null,
  ): { dirX: number; dirZ: number; yawRad: number; aimPoint: ScriptVec3 | null } {
    const resolvedAimTarget =
      aimTarget !== undefined
        ? aimTarget
        : aimYawRad == null
          ? this.ctx.input.getAimWorldPosition()
          : null;

    if (aimYawRad != null && Number.isFinite(aimYawRad)) {
      return {
        dirX: Math.sin(aimYawRad),
        dirZ: Math.cos(aimYawRad),
        yawRad: aimYawRad,
        aimPoint: resolvedAimTarget ?? null,
      };
    }

    if (resolvedAimTarget) {
      const dx = resolvedAimTarget.x - origin.x;
      const dz = resolvedAimTarget.z - origin.z;
      const lenSq = dx * dx + dz * dz;
      if (lenSq > 1e-5) {
        const len = Math.sqrt(lenSq);
        return {
          dirX: dx / len,
          dirZ: dz / len,
          yawRad: getYawFromVector(dx, dz),
          aimPoint: resolvedAimTarget,
        };
      }
    }

    const fwd = getForwardFromQuat(this.ctx.entity.transform.getWorldQuaternion());
    const fLenSq = fwd.x * fwd.x + fwd.z * fwd.z;
    if (fLenSq > 1e-5) {
      const fLen = Math.sqrt(fLenSq);
      return {
        dirX: fwd.x / fLen,
        dirZ: fwd.z / fLen,
        yawRad: getYawFromVector(fwd.x, fwd.z),
        aimPoint: null,
      };
    }

    return { dirX: 0, dirZ: 1, yawRad: 0, aimPoint: null };
  }

  public findSnapTarget(options: SnapTargetOptions = {}): SnapTargetMatch | null {
    const maxDistance = options.maxDistance ?? 3.5;
    const maxAngleDeg = options.maxAngleDeg ?? 45;
    const maxHeightDiff = options.maxHeightDiff ?? 2.0;
    const tag = options.tag ?? 'enemy';
    if (maxDistance <= 0 || maxAngleDeg <= 0) return null;

    const enemies = this.ctx.world.findEntitiesByTag(tag);
    if (enemies.length === 0) return null;

    const pos = this.ctx.entity.transform.getWorldPosition();
    const aim = this.resolveAimDirection(pos, options.aimYawRad, options.aimTarget);
    const maxAngleRad = (Math.min(180, maxAngleDeg) * Math.PI) / 180;
    const minCos = Math.cos(maxAngleRad);

    let aimPointInZone: ScriptVec3 | null = null;
    if (aim.aimPoint) {
      const adx = aim.aimPoint.x - pos.x;
      const adz = aim.aimPoint.z - pos.z;
      if (Math.hypot(adx, adz) <= maxDistance + 1.0) {
        aimPointInZone = aim.aimPoint;
      }
    }

    let bestMatch: SnapTargetMatch | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const e of enemies) {
      if (!e.enabled || e.id === this.ctx.entity.id) continue;
      const hp = queryHealth(e);
      if (hp?.isDead) continue;

      const ep = e.transform.getWorldPosition();
      if (Math.abs(ep.y - pos.y) > maxHeightDiff) continue;

      const dx = ep.x - pos.x;
      const dz = ep.z - pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist < 1e-4 || dist > maxDistance) continue;

      const cosTheta = Math.max(-1, Math.min(1, (dx * aim.dirX + dz * aim.dirZ) / dist));
      if (cosTheta < minCos - 1e-5) continue;

      const angleRad = Math.acos(cosTheta);
      const normAngle = maxAngleRad > 1e-5 ? angleRad / maxAngleRad : 0;
      const normDist = dist / maxDistance;
      let score = normAngle * 0.72 + normDist * 0.28;

      if (aimPointInZone) {
        const cursorDist = Math.hypot(ep.x - aimPointInZone.x, ep.z - aimPointInZone.z);
        const normCursorDist = Math.min(1, cursorDist / maxDistance);
        score = normAngle * 0.55 + normCursorDist * 0.30 + normDist * 0.15;
      }

      if (score < bestScore) {
        bestScore = score;
        bestMatch = {
          entity: e,
          position: ep,
          distance: dist,
          angleRad,
          yawRad: getYawFromVector(dx, dz),
        };
      }
    }

    return bestMatch;
  }

  public snapToNearestTarget(
    snapDistance = 0.8,
    snapThreshold = 3.5,
    snapTime = 0.1,
    options?: SnapTargetOptions,
  ): boolean {
    const match = this.findSnapTarget({
      ...options,
      maxDistance: options?.maxDistance ?? snapThreshold,
    });
    if (!match) return false;

    const stopDistance = Math.max(0, snapDistance);
    const moveDist = Math.max(0, match.distance - stopDistance);
    // Keep position at origin when already within stopDistance; only move when farther than stopDistance.
    this.startCustomMove(moveDist > 1e-3 ? moveDist : 0, Math.max(0.03, snapTime), match.yawRad, false);
    // Once snapped next to the target, the montage's own root displacement must not push past it.
    if (this.activeActionId > 0) {
      this.ctx.world.actions.setRootMotion(this.activeActionId, false);
    }
    return true;
  }

  public scheduleMontageNotifies(
    notifies: readonly SkillNotifySpec[],
    handlers: {
      yawRad?: number;
      aimTarget?: ScriptVec3 | null;
      onHitDetection?: (index: number) => void;
      onScript?: (tag?: string) => void;
    } = {},
  ): void {
    for (const n of notifies) {
      switch (n.kind) {
        case 'SnapToTarget':
          this.scheduleTimelineEvent(n.time, () => {
            this.snapToNearestTarget(n.snapDistance, n.snapThreshold, n.snapTime, {
              aimYawRad: handlers.yawRad,
              aimTarget: handlers.aimTarget,
              maxAngleDeg: n.maxAngleDeg,
            });
          });
          break;
        case 'CustomMove':
          this.scheduleTimelineEvent(n.time, () => {
            this.startCustomMove(
              n.distance,
              n.duration,
              handlers.yawRad ?? null,
              n.useEaseOutCurve ?? true,
            );
          });
          break;
        case 'HitDetection':
          this.scheduleTimelineEvent(n.time, () => handlers.onHitDetection?.(n.index ?? 0));
          break;
        case 'Script':
          this.scheduleTimelineEvent(n.time, () => handlers.onScript?.(n.tag));
          break;
        case 'PlayVfx':
          this.scheduleTimelineEvent(n.time, () => {
            this.ctx.world.vfx.spawn(n.assetPath, {
              position: this.ctx.entity.transform.position,
              parentEntityId: this.ctx.entity.id,
              boneName: n.boneName ?? null,
              offset: n.offset ?? [0, 0, 0],
              rotationDeg: n.rotationDeg ?? [0, 0, 0],
              scale: n.scale ?? 1,
              loop: false,
              autoDestroy: true,
              seed: Math.floor(this.elapsed * 1000) & 0xffff,
            });
          });
          break;
        case 'TimedVfx': {
          let handle: VfxHandle | null = null;
          this.scheduleTimelineEvent(n.start, () => {
            handle = this.ctx.world.vfx.spawn(n.assetPath, {
              position: this.ctx.entity.transform.position,
              parentEntityId: this.ctx.entity.id,
              boneName: n.boneName ?? null,
              offset: n.offset ?? [0, 0, 0],
              rotationDeg: n.rotationDeg ?? [0, 0, 0],
              scale: n.scale ?? 1,
              loop: true,
              autoDestroy: true,
              seed: Math.floor(this.elapsed * 1000) & 0xffff,
            });
            this.timedVfxHandles.push(handle);
          });
          this.scheduleTimelineEvent(n.start + n.duration, () => {
            handle?.stop({ graceful: true });
            handle = null;
          });
          break;
        }
      }
    }
  }

  /** Call once after a batch with at least one successful damage application. */
  public triggerHitFeedback(row: AbilityConfigRow): void {
    if (row.hitCameraShake) this.ctx.world.playCameraShake(row.hitCameraShake);
    if (row.hitstopDuration > 0) this.triggerHitstop(row.hitstopDuration, 0.02);
    // Affix explosions run after base feedback so their stronger feedback is not overwritten.
    this.flushAttackEvents();
  }

  private flushAttackEvents(): void {
    if (this.pendingAttackEvents.length === 0) return;
    const events = this.pendingAttackEvents.splice(0, this.pendingAttackEvents.length);
    for (const payload of events) {
      this.affixes.broadcast('onApplyAttack', payload);
    }
  }

  public triggerHitstop(durationSec = 0.05, slowRate = 0.02): void {
    if (this.activeActionId <= 0 || durationSec <= 0) return;
    this.hitstopActionId = this.activeActionId;
    this.hitstopTimer = durationSec;
    this.ctx.world.actions.setPlayRate(this.hitstopActionId, slowRate);
  }

  public triggerSlowMotion(durationSec = 0.25, timeScale = 0.35): void {
    if (durationSec <= 0) return;
    this.slowmoTimer = durationSec;
    this.ctx.world.actions.setTimeScale(timeScale);
  }

  public scheduleTimelineEvent(delaySec: number, action: () => void): void {
    this.timelineEvents.push({
      timeSec: Math.max(0, delaySec),
      fired: false,
      action,
    });
  }

  public clearTimelineEvents(): void {
    this.timelineEvents.length = 0;
  }

  public finishActiveAbility(ownerRowName?: string): void {
    if (ownerRowName && this.activeAbility && this.activeAbility.rowName !== ownerRowName) {
      return;
    }
    this.timelineEvents.length = 0;
    this.stopTimedVfx();
    this.pendingAttackEvents.length = 0;
    this.activeAbility = null;
    this.activeActionId = 0;
    this.stateMachine.finish(ownerRowName);
  }

  public getAimTargetLocation(): ScriptVec3 {
    const aim = this.ctx.input.getAimWorldPosition();
    if (aim) return aim;
    const pos = this.ctx.entity.transform.getWorldPosition();
    const fwd = getForwardFromQuat(this.ctx.entity.transform.getWorldQuaternion());
    return {
      x: pos.x + fwd.x * 4.0,
      y: pos.y,
      z: pos.z + fwd.z * 4.0,
    };
  }

  public getAimYawRad(): number {
    const pos = this.ctx.entity.transform.getWorldPosition();
    const target = this.getAimTargetLocation();
    const dx = target.x - pos.x;
    const dz = target.z - pos.z;
    if (dx * dx + dz * dz < 1e-5) {
      const fwd = getForwardFromQuat(this.ctx.entity.transform.getWorldQuaternion());
      return getYawFromVector(fwd.x, fwd.z);
    }
    return getYawFromVector(dx, dz);
  }

  public performHitDetection(
    hitBoxes: readonly HitBoxGeometry[],
    options?: { yawOverrideRad?: number; excludeEntityIds?: readonly string[] },
  ): SkillHitResult[] {
    const phys = this.ctx.world.physics;
    if (!phys || hitBoxes.length === 0) return [];

    const transform = this.ctx.entity.transform;
    const pos = transform.position;
    const quat =
      options?.yawOverrideRad !== undefined
        ? {
            x: 0,
            y: Math.sin(options.yawOverrideRad * 0.5),
            z: 0,
            w: Math.cos(options.yawOverrideRad * 0.5),
          }
        : { ...transform.quaternion };

    const filter = {
      excludeEntityIds: [this.ctx.entity.id, ...(options?.excludeEntityIds ?? [])],
      excludeTags: ['ground'],
      includeTriggers: false,
      includeSolid: true,
    };
    const seen = new Set<string>();
    const results: SkillHitResult[] = [];

    for (const box of hitBoxes) {
      const worldOffset = quatRotateVec3(quat, {
        x: box.offset[0],
        y: box.offset[1],
        z: box.offset[2],
      });
      const center: ScriptVec3 = {
        x: pos.x + worldOffset.x,
        y: pos.y + worldOffset.y,
        z: pos.z + worldOffset.z,
      };

      const dimensions = box.shape === 'sphere' ? 1 : box.shape === 'capsule' ? 2 : 3;
      if (box.extent.slice(0, dimensions).some((v) => !Number.isFinite(v) || v <= 0) ||
          box.offset.some((v) => !Number.isFinite(v))) continue;
      const hits =
        box.shape === 'sphere'
          ? phys.overlapSphere(center, box.extent[0], filter)
          : box.shape === 'capsule'
            ? phys.overlapCapsule(center, box.extent[1], box.extent[0], quat, filter)
            : phys.overlapBox(
                center,
                { x: box.extent[0], y: box.extent[1], z: box.extent[2] },
                quat,
                filter,
              );

      for (const hit of hits) {
        if (!hit.entityId || seen.has(hit.entityId)) continue;
        const target = this.ctx.world.getEntity(hit.entityId);
        if (!target || !target.enabled) continue;
        seen.add(hit.entityId);
        results.push({
          target,
          impactPoint: hit.point ?? target.transform.position,
          impactNormal: hit.normal ?? { x: 0, y: 1, z: 0 },
        });
      }
    }
    return results;
  }

  public performAttackDamage(
    target: ScriptEntityApi,
    impactPoint: ScriptVec3,
    impactNormal: ScriptVec3,
    damage: number,
    damageType: string,
    sourceSkillRow: string,
    knockback?: ScriptVec3,
  ): boolean {
    const res = applyDamage(target, {
      amount: damage,
      damageType,
      team: 'player',
      sourceEntityId: this.ctx.entity.id,
      hitPoint: impactPoint,
      hitNormal: impactNormal,
      knockback,
    });
    if (res.applied) {
      this.pendingAttackEvents.push({
        target,
        impactPoint,
        impactNormal,
        damage: res.damageDealt,
        damageType,
        sourceSkillRow,
        hitCameraShake: this.getAbilityConfig(sourceSkillRow)?.hitCameraShake || undefined,
      });
    }
    return res.applied;
  }

  public notifyDefended(attacker: ScriptEntityApi | null): void {
    this.affixes.broadcast('onDefended', { attacker });
    if (this.activeAbility?.onDefended) {
      this.activeAbility.onDefended(this, attacker);
    } else {
      const defendEntry = this.slotMap.get('Slot_Defend');
      const defendAbility = defendEntry ? this.abilities.get(defendEntry) : undefined;
      defendAbility?.onDefended?.(this, attacker);
    }
  }

  public step(dt: number): void {
    if (dt <= 0) return;

    this.mana = Math.min(this.maxMana, this.mana + this.manaRegenPerSec * dt);
    this.stamina = Math.min(this.maxStamina, this.stamina + this.staminaRegenPerSec * dt);
    const keepAttackStage = this.canResumeMoveCancelledCombo();
    if (!keepAttackStage) this.moveCancelledAttackId = 0;
    this.stateMachine.step(dt, keepAttackStage);
    this.affixes.step(dt);

    if (this.hitstopTimer > 0) {
      this.hitstopTimer = Math.max(0, this.hitstopTimer - dt);
      if (this.hitstopTimer === 0 && this.hitstopActionId > 0) {
        this.ctx.world.actions.setPlayRate(this.hitstopActionId, this.hitstopBaseRate);
        this.hitstopActionId = 0;
      }
    }

    if (this.slowmoTimer > 0) {
      this.slowmoTimer = Math.max(0, this.slowmoTimer - dt);
      if (this.slowmoTimer === 0) {
        this.ctx.world.actions.setTimeScale(1.0);
      }
    }

    if (this.activeAbility) {
      const actionStatus = this.actionStatus;
      if (actionStatus?.moveCancelled) {
        const ability = this.activeAbility;
        this.finishActiveAbility(ability.rowName);
        ability.onCancel?.(this);
        if (ability.stateKind === 'Attack' && actionStatus.moveCancelComboOpen) {
          this.moveCancelledAttackId = actionStatus.actionId;
        }
        return;
      }
      // Scripted point events use Montage time; missing/stale action samples must not advance them.
      const evalTime = this.activeActionId > 0
        ? actionStatus?.time ?? -1
        : this.stateMachine.elapsedInState;

      for (let i = 0; i < this.timelineEvents.length; i++) {
        const ev = this.timelineEvents[i];
        if (!ev.fired && evalTime >= ev.timeSec) {
          ev.fired = true;
          ev.action();
        }
      }

      if (actionStatus?.hitDetections) {
        for (const profileIndex of actionStatus.hitDetections) {
          this.activeAbility.onHitDetection?.(this, profileIndex);
        }
      }
      if (actionStatus?.hitboxWindows) {
        for (const window of actionStatus.hitboxWindows) {
          this.activeAbility.onHitboxWindow?.(this, window);
        }
      }
      this.activeAbility.onUpdate?.(this, dt);
      this.flushAttackEvents();

      if (actionStatus && (actionStatus.finished || !actionStatus.active)) {
        const finishedId = this.activeActionId;
        this.activeActionId = 0;
        this.activeAbility.onActionFinished?.(this, finishedId);
      }
    }
  }

  public dispose(): void {
    if (this.slowmoTimer > 0) {
      this.ctx?.world.actions.setTimeScale(1.0);
      this.slowmoTimer = 0;
    }
    this.timelineEvents.length = 0;
    this.stopTimedVfx();
    this.pendingAttackEvents.length = 0;
    this.activeAbility = null;
    this.activeActionId = 0;
    this.moveCancelledAttackId = 0;
    this.bufferedInputs.clear();
    this.affixes.dispose();
  }
}

export default defineScript({
  displayName: 'Skill Component',
  description: 'Shared data-driven skill runtime component for PIE combat.',
});
