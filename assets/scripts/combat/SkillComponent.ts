import {
  defineScript,
  type ScriptActionSegment,
  type ScriptContext,
  type ScriptEntityApi,
  type ScriptQuat,
  type ScriptVec3,
  type VfxHandle,
} from 'dojo/script';
import { applyDamage, grantInvulnerability, queryHealth } from '../Health';
import { AffixManager } from './AffixSystem';
import { CharacterActionState, CharacterStateMachine } from './CharacterStateMachine';

export type SkillSlot =
  | 'Slot_Attack'
  | 'Slot_Defend'
  | 'Slot_Dash'
  | 'Slot1'
  | 'Slot2'
  | 'Slot3'
  | 'Slot_Ultimate';

export type SkillInputType = 'Move' | 'Attack' | 'Skills' | 'All';

export interface HitBoxEntryConfig {
  shape: 'box' | 'sphere' | 'capsule';
  offset: readonly [number, number, number];
  extent: readonly [number, number, number];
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
  baseDamage: number;
  damageRates: readonly number[];
  damageType: string;
  hitstopDuration: number;
  vfx: {
    primaryFx: string;
    secondaryFx: string;
    handFx: string;
    leftHandBone: string;
    rightHandBone: string;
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

/**
 * Declarative UE Montage notify/window descriptor migrated 1:1 from UE `AnimNotify_SkillEvent`
 * and `AnimNotifyState_*` tracks.
 */
export type SkillNotifySpec =
  | { kind: 'ForbidInterrupt'; start: number; duration: number }
  | { kind: 'DisableInputs'; start: number; duration: number; inputTypes: readonly SkillInputType[] }
  | { kind: 'AllowNextAttackStage'; start: number; duration: number }
  | { kind: 'Defending'; start: number; duration: number }
  | { kind: 'Unselectable'; start: number; duration: number }
  | { kind: 'SnapToTarget'; time: number; snapDistance: number; snapThreshold: number; snapTime: number }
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
  private readonly timelineEvents: SkillTimelineEvent[] = [];
  private readonly timedVfxHandles: VfxHandle[] = [];
  private readonly disableInputUntil: Record<SkillInputType, number> = {
    Move: -1,
    Attack: -1,
    Skills: -1,
    All: -1,
  };

  private ctx!: ScriptContext;
  private tablePath: string;
  private activeAbility: AbilityInstance | null = null;
  private activeActionId = 0;
  private hitstopTimer = 0;
  private hitstopActionId = 0;
  private hitstopBaseRate = 1;
  private slowmoTimer = 0;

  public allowNextAttackStageUntil = -1;
  public forbidInterruptUntil = -1;
  public defendingUntil = -1;
  public unselectableUntil = -1;

  constructor(
    tablePath = SkillComponent.DEFAULT_TABLE_PATH,
    stateMachine = new CharacterStateMachine(2.0, 0.5),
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
    this.slotMap.set(slot, rowName);
    this.abilities.set(rowName, ability);
  }

  public clearSlot(slot: SkillSlot): void {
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

  public isAllowNextAttackStage(): boolean {
    return this.elapsed <= this.allowNextAttackStageUntil;
  }

  public isUnselectable(): boolean {
    return this.elapsed <= this.unselectableUntil;
  }

  public isAllowInterrupt(): boolean {
    return this.elapsed >= this.forbidInterruptUntil && !this.isUnselectable();
  }

  public isDefending(): boolean {
    return this.elapsed <= this.defendingUntil;
  }

  public isInputEnabled(type: 'Move' | 'Attack' | 'Skills'): boolean {
    const now = this.elapsed;
    if (now <= this.disableInputUntil.All) return false;
    return now > this.disableInputUntil[type];
  }

  public disableInputs(types: readonly SkillInputType[], durationSec: number): void {
    const until = this.elapsed + Math.max(0, durationSec);
    for (const t of types) {
      if (until > this.disableInputUntil[t]) {
        this.disableInputUntil[t] = until;
      }
    }
  }

  public openNextAttackStageWindow(durationSec: number): void {
    this.allowNextAttackStageUntil = this.elapsed + Math.max(0, durationSec);
  }

  public forbidNextAttackStage(): void {
    this.allowNextAttackStageUntil = -1;
  }

  public openForbidInterruptWindow(durationSec: number): void {
    this.forbidInterruptUntil = Math.max(
      this.forbidInterruptUntil,
      this.elapsed + Math.max(0, durationSec),
    );
  }

  public openDefendingWindow(durationSec: number): void {
    const dur = Math.max(0, durationSec);
    this.defendingUntil = Math.max(this.defendingUntil, this.elapsed + dur);
    if (dur > 0) {
      grantInvulnerability(this.ctx.entity, dur);
    }
  }

  public openUnselectableWindow(durationSec: number): void {
    const dur = Math.max(0, durationSec);
    this.unselectableUntil = Math.max(this.unselectableUntil, this.elapsed + dur);
    if (dur > 0) {
      grantInvulnerability(this.ctx.entity, dur);
    }
  }

  public clearWindows(preserveNextAttackStage = false): void {
    if (!preserveNextAttackStage) {
      this.allowNextAttackStageUntil = -1;
    }
    this.forbidInterruptUntil = -1;
    this.defendingUntil = -1;
    this.unselectableUntil = -1;
    this.disableInputUntil.Move = -1;
    this.disableInputUntil.Attack = -1;
    this.disableInputUntil.Skills = -1;
    this.disableInputUntil.All = -1;
  }

  public stopTimedVfx(): void {
    for (const h of this.timedVfxHandles) {
      h.stop({ graceful: true });
    }
    this.timedVfxHandles.length = 0;
  }

  public advanceAttackStage(maxStage: number): number {
    const stage = this.stateMachine.advanceAttackStage(maxStage, this.isAllowNextAttackStage());
    this.forbidNextAttackStage();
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

  public tryUseSlot(slot: SkillSlot): boolean {
    const entry = this.getSlotConfig(slot);
    if (!entry) return false;
    const ability = this.abilities.get(entry.rowName);
    if (!ability) return false;

    if (slot === 'Slot_Attack' && !this.isInputEnabled('Attack')) {
      return false;
    }
    if ((slot === 'Slot1' || slot === 'Slot2' || slot === 'Slot3' || slot === 'Slot_Ultimate') && !this.isInputEnabled('Skills')) {
      return false;
    }
    if (slot === 'Slot_Defend' && !this.isInputEnabled('Skills') && !this.isInputEnabled('Attack')) {
      return false;
    }

    if (this.getCooldownRemaining(slot) > 0) return false;
    if (!this.canAfford(entry.config)) return false;
    if (ability.canActivate && !ability.canActivate(this, entry.config)) return false;

    if (ability.isInstant) {
      if (!this.consumeCost(entry.config)) return false;
      if (entry.config.cooldownSec > 0) {
        this.cooldownUntil.set(slot, this.elapsed + entry.config.cooldownSec);
      }
      ability.onActivate(this, entry.config);
      return true;
    }

    const gate = {
      isAllowInterrupt: () => this.isAllowInterrupt(),
      isAllowNextAttackStage: () => this.isAllowNextAttackStage(),
    };
    if (!this.stateMachine.canTransitionTo(ability.stateKind, gate)) {
      return false;
    }

    if (!this.consumeCost(entry.config)) return false;
    if (entry.config.cooldownSec > 0) {
      this.cooldownUntil.set(slot, this.elapsed + entry.config.cooldownSec);
    }

    if (this.activeAbility) {
      this.activeAbility.onCancel?.(this);
      this.timelineEvents.length = 0;
      this.stopTimedVfx();
      this.clearWindows(ability.stateKind === 'Attack');
    }

    this.activeAbility = ability;
    this.activeActionId = 0;
    this.stateMachine.enter(ability.stateKind, entry.rowName);
    ability.onActivate(this, entry.config);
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

  public snapToNearestTarget(
    snapDistance = 1.0,
    snapThreshold = 3.5,
    snapTime = 0.1,
  ): boolean {
    const enemies = this.ctx.world.findEntitiesByTag('enemy');
    const pos = this.ctx.entity.transform.position;
    let bestTarget: ScriptEntityApi | null = null;
    let bestDist = snapThreshold;

    for (const e of enemies) {
      if (!e.enabled || e.id === this.ctx.entity.id) continue;
      const hp = queryHealth(e);
      if (hp?.isDead) continue;
      const ep = e.transform.position;
      const d = Math.hypot(ep.x - pos.x, ep.z - pos.z);
      if (d <= bestDist) {
        bestDist = d;
        bestTarget = e;
      }
    }
    if (!bestTarget) return false;
    const ep = bestTarget.transform.position;
    const dx = ep.x - pos.x;
    const dz = ep.z - pos.z;
    const yaw = getYawFromVector(dx, dz);
    const moveDist = Math.max(0, bestDist - snapDistance);
    if (moveDist > 0.05) {
      this.startCustomMove(moveDist, Math.max(0.03, snapTime), yaw, false);
    }
    return true;
  }

  public scheduleMontageNotifies(
    notifies: readonly SkillNotifySpec[],
    handlers: {
      yawRad?: number;
      onHitDetection?: (index: number) => void;
      onScript?: (tag?: string) => void;
    } = {},
  ): void {
    for (const n of notifies) {
      switch (n.kind) {
        case 'ForbidInterrupt':
          this.scheduleTimelineEvent(n.start, () => this.openForbidInterruptWindow(n.duration));
          break;
        case 'DisableInputs':
          this.scheduleTimelineEvent(n.start, () => this.disableInputs(n.inputTypes, n.duration));
          break;
        case 'AllowNextAttackStage':
          this.scheduleTimelineEvent(n.start, () => this.openNextAttackStageWindow(n.duration));
          break;
        case 'Defending':
          this.scheduleTimelineEvent(n.start, () => this.openDefendingWindow(n.duration));
          break;
        case 'Unselectable':
          this.scheduleTimelineEvent(n.start, () => this.openUnselectableWindow(n.duration));
          break;
        case 'SnapToTarget':
          this.scheduleTimelineEvent(n.time, () => {
            this.snapToNearestTarget(n.snapDistance, n.snapThreshold, n.snapTime);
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
    this.clearWindows();
    this.activeAbility = null;
    this.activeActionId = 0;
    this.stateMachine.finish(ownerRowName);
  }

  public getAimTargetLocation(): ScriptVec3 {
    const aim = this.ctx.input.getAimWorldPosition();
    if (aim) return aim;
    const pos = this.ctx.entity.transform.position;
    const fwd = getForwardFromQuat(this.ctx.entity.transform.quaternion);
    return {
      x: pos.x + fwd.x * 4.0,
      y: pos.y,
      z: pos.z + fwd.z * 4.0,
    };
  }

  public getAimYawRad(): number {
    const pos = this.ctx.entity.transform.position;
    const target = this.getAimTargetLocation();
    const dx = target.x - pos.x;
    const dz = target.z - pos.z;
    if (dx * dx + dz * dz < 1e-5) {
      const fwd = getForwardFromQuat(this.ctx.entity.transform.quaternion);
      return getYawFromVector(fwd.x, fwd.z);
    }
    return getYawFromVector(dx, dz);
  }

  public performHitDetection(
    hitBoxes: readonly HitBoxEntryConfig[],
    options?: { yawOverrideRad?: number; excludeEntityIds?: readonly string[] },
  ): SkillHitResult[] {
    const phys = this.ctx.world.physics;
    if (!phys || hitBoxes.length === 0) return [];

    const pos = this.ctx.entity.transform.position;
    const quat =
      options?.yawOverrideRad !== undefined
        ? {
            x: 0,
            y: Math.sin(options.yawOverrideRad * 0.5),
            z: 0,
            w: Math.cos(options.yawOverrideRad * 0.5),
          }
        : this.ctx.entity.transform.quaternion;

    const exclude = [this.ctx.entity.id, ...(options?.excludeEntityIds ?? [])];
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

      const filter = {
        excludeEntityIds: exclude,
        excludeTags: ['ground'],
        includeTriggers: false,
        includeSolid: true,
      };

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
      this.affixes.broadcast('onApplyAttack', {
        target,
        impactPoint,
        impactNormal,
        damage: res.damageDealt,
        damageType,
        sourceSkillRow,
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
    this.stateMachine.step(dt);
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
      const actionStatus = this.ctx.world.actions.getStatus();
      // Sync notify evaluation to Montage playback time when playing an action so Hitstop never causes notify drift
      const evalTime =
        this.activeActionId > 0 && actionStatus && actionStatus.actionId === this.activeActionId
          ? actionStatus.time
          : this.stateMachine.elapsedInState;

      for (let i = 0; i < this.timelineEvents.length; i++) {
        const ev = this.timelineEvents[i];
        if (!ev.fired && evalTime >= ev.timeSec) {
          ev.fired = true;
          ev.action();
        }
      }

      this.activeAbility.onUpdate?.(this, dt);

      if (
        this.activeActionId > 0 &&
        actionStatus &&
        actionStatus.actionId === this.activeActionId &&
        (actionStatus.finished || !actionStatus.active)
      ) {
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
    this.activeAbility = null;
    this.affixes.dispose();
  }
}

export default defineScript({
  displayName: 'Skill Component',
  description: 'Shared data-driven skill runtime component for PIE combat.',
});
