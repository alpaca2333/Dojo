import { defineScript } from 'dojo/script';

export type CharacterActionState = 'IdleMove' | 'Attack' | 'Dash' | 'Defend' | 'Skill';

export interface CharacterStateGate {
  isAllowInterrupt(): boolean;
  isAllowNextAttackStage(): boolean;
}

/**
 * Lightweight PIE-scoped hierarchical action state machine mirroring LFP's
 * `ULFPNetworkSMInstance` + `LFPSMInstance_Attack` without UE LogicDriver overhead.
 */
export class CharacterStateMachine {
  private current: CharacterActionState = 'IdleMove';
  private activeOwnerId: string | null = null;
  private attackStage = 0;
  private clearStageTimer = 0;
  private readonly clearAttackStageTime: number;
  private attackInputRemaining = 0;
  private readonly attackBufferWindow: number;
  private stateElapsed = 0;

  constructor(clearAttackStageTime = 2.0, attackBufferWindow = 0.5) {
    this.clearAttackStageTime = clearAttackStageTime;
    this.attackBufferWindow = attackBufferWindow;
  }

  public get state(): CharacterActionState {
    return this.current;
  }

  public get ownerId(): string | null {
    return this.activeOwnerId;
  }

  public get elapsedInState(): number {
    return this.stateElapsed;
  }

  public get currentAttackStage(): number {
    return this.attackStage;
  }

  public noticeAttackInput(): void {
    this.attackInputRemaining = this.attackBufferWindow;
  }

  public hasBufferedAttackInput(): boolean {
    return this.attackInputRemaining > 0;
  }

  public consumeAttackInput(): void {
    this.attackInputRemaining = 0;
  }

  public resetClearStageTimer(): void {
    this.clearStageTimer = this.clearAttackStageTime;
  }

  public advanceAttackStage(maxStage: number, allowNextStage: boolean): number {
    if (!allowNextStage) {
      this.attackStage = 0;
    }
    const stage = maxStage > 0 ? this.attackStage % maxStage : this.attackStage;
    this.attackStage += 1;
    this.resetClearStageTimer();
    return stage;
  }

  public canTransitionTo(next: CharacterActionState, gate: CharacterStateGate): boolean {
    if (next === 'IdleMove') return true;
    if (this.current === 'IdleMove') return true;

    if (this.current === 'Attack') {
      if (next === 'Dash') {
        return gate.isAllowInterrupt();
      }
      if (next === 'Attack') {
        return gate.isAllowNextAttackStage();
      }
      return gate.isAllowInterrupt() || gate.isAllowNextAttackStage();
    }

    if (this.current === 'Defend') {
      return gate.isAllowInterrupt();
    }

    if (this.current === 'Dash') {
      return gate.isAllowInterrupt();
    }

    if (this.current === 'Skill') {
      return gate.isAllowInterrupt();
    }

    return false;
  }

  public enter(next: CharacterActionState, ownerId: string | null): void {
    this.current = next;
    this.activeOwnerId = ownerId;
    this.stateElapsed = 0;
    if (next === 'Attack') {
      this.consumeAttackInput();
      this.resetClearStageTimer();
    }
  }

  public finish(expectedOwnerId?: string): boolean {
    if (expectedOwnerId && this.activeOwnerId && this.activeOwnerId !== expectedOwnerId) {
      return false;
    }
    this.current = 'IdleMove';
    this.activeOwnerId = null;
    this.stateElapsed = 0;
    return true;
  }

  public step(dt: number): void {
    if (dt <= 0) return;
    this.stateElapsed += dt;
    if (this.attackInputRemaining > 0) {
      this.attackInputRemaining = Math.max(0, this.attackInputRemaining - dt);
    }
    if (this.current !== 'Attack' && this.clearStageTimer > 0) {
      this.clearStageTimer = Math.max(0, this.clearStageTimer - dt);
      if (this.clearStageTimer === 0) {
        this.attackStage = 0;
      }
    }
  }
}

export default defineScript({
  displayName: 'Character State Machine',
  description: 'Shared action state machine library module for PIE combat.',
});
