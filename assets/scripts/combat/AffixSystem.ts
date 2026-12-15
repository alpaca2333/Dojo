import { defineScript, type ScriptContext, type ScriptEntityApi, type ScriptVec3 } from 'dojo/script';

export type AffixEventType = 'onApplyAttack' | 'onDefended' | 'onSpawnProjectile';

export interface ApplyAttackEventPayload {
  target: ScriptEntityApi;
  impactPoint: ScriptVec3;
  impactNormal: ScriptVec3;
  damage: number;
  damageType: string;
  sourceSkillRow: string;
  /** Camera shake row configured on the source ability; empty when it has none. */
  hitCameraShake?: string;
}

export interface DefendedEventPayload {
  attacker: ScriptEntityApi | null;
}

export interface SpawnProjectileEventPayload {
  projectileEntityId: string;
}

export interface AffixRuntimeContext {
  readonly ctx: ScriptContext;
  readonly manager: AffixManager;
}

export interface AffixDefinition {
  readonly id: string;
  readonly subscribedEvents: readonly AffixEventType[];
  onRegistered?(instance: AffixInstance, rt: AffixRuntimeContext): void;
  onUnregistered?(instance: AffixInstance, rt: AffixRuntimeContext): void;
  onEvent?(
    event: AffixEventType,
    payload: ApplyAttackEventPayload | DefendedEventPayload | SpawnProjectileEventPayload,
    instance: AffixInstance,
    rt: AffixRuntimeContext,
  ): void;
  onUpdate?(instance: AffixInstance, rt: AffixRuntimeContext, dt: number): void;
}

export interface AffixInstance {
  readonly id: string;
  readonly def: AffixDefinition;
  stackCount: number;
  attributes: Record<string, number>;
  data: Record<string, unknown>;
}

/**
 * PIE-scoped Affix / Buff container mirroring UE `LFPAffixManagerComponent`.
 * Handles stack tracking, event filtering, and clean disposal on Stop.
 */
export class AffixManager {
  private readonly active = new Map<string, AffixInstance>();
  private readonly registry = new Map<string, AffixDefinition>();
  private ctx: ScriptContext | null = null;

  public bindContext(ctx: ScriptContext): void {
    this.ctx = ctx;
  }

  public registerDefinition(def: AffixDefinition): void {
    this.registry.set(def.id, def);
  }

  public addAffix(
    id: string,
    stackCount = 1,
    attributes: Record<string, number> = {},
  ): AffixInstance | null {
    const existing = this.active.get(id);
    if (existing) {
      existing.stackCount = stackCount;
      Object.assign(existing.attributes, attributes);
      return existing;
    }
    const def = this.registry.get(id);
    if (!def || !this.ctx) return null;

    const inst: AffixInstance = {
      id,
      def,
      stackCount,
      attributes: { ...attributes },
      data: {},
    };
    this.active.set(id, inst);
    def.onRegistered?.(inst, { ctx: this.ctx, manager: this });
    return inst;
  }

  public findAffix(id: string): AffixInstance | undefined {
    return this.active.get(id);
  }

  public decreaseStack(id: string, amount = 1): void {
    const inst = this.active.get(id);
    if (!inst) return;
    inst.stackCount -= amount;
    if (inst.stackCount <= 0) {
      this.removeAffix(id);
    }
  }

  public removeAffix(id: string): void {
    const inst = this.active.get(id);
    if (!inst) return;
    this.active.delete(id);
    if (this.ctx) {
      inst.def.onUnregistered?.(inst, { ctx: this.ctx, manager: this });
    }
  }

  public broadcast(
    event: AffixEventType,
    payload: ApplyAttackEventPayload | DefendedEventPayload | SpawnProjectileEventPayload,
  ): void {
    if (!this.ctx) return;
    const list = Array.from(this.active.values());
    for (const inst of list) {
      if (!this.active.has(inst.id)) continue;
      if (!inst.def.subscribedEvents.includes(event)) continue;
      inst.def.onEvent?.(event, payload, inst, { ctx: this.ctx, manager: this });
    }
  }

  public step(dt: number): void {
    if (!this.ctx) return;
    for (const inst of Array.from(this.active.values())) {
      inst.def.onUpdate?.(inst, { ctx: this.ctx, manager: this }, dt);
    }
  }

  public dispose(): void {
    for (const id of Array.from(this.active.keys())) {
      this.removeAffix(id);
    }
    this.ctx = null;
  }
}

export default defineScript({
  displayName: 'Affix System',
  description: 'Shared stackable combat affix/buff registry for PIE scripts.',
});
