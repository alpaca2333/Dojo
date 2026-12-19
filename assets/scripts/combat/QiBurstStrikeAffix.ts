import { defineScript, type ScriptEntityApi, type ScriptVec3, type VfxHandle } from 'dojo/script';
import { applyDamage } from '../Health';
import type { AffixDefinition, AffixInstance, AffixRuntimeContext, ApplyAttackEventPayload } from './AffixSystem';

export const AFFIX_QI_BURST_STRIKE_ID = 'Affix_QiBurstAttack';

/** Explosion feedback reuses the triggering hit's shake preset but amplifies it. */
const QI_BURST_EXPLODE_SHAKE_SCALE = 1.35;

interface QiBurstHandState {
  leftFx: VfxHandle | null;
  rightFx: VfxHandle | null;
  lastTriggerTimeSec: number;
}

/**
 * Affix: QiBurstStrike (聚气击)
 * Ported from LFP `TS_Affix_QiBurstStrike.ts`:
 * - Keeps glowing Qi VFX attached to `hand_l` / `hand_r` while `stackCount > 0`.
 * - On `onApplyAttack`, detonates an AoE Qi burst at the impact point and consumes 1 stack.
 */
export function createQiBurstStrikeAffix(config?: {
  handFx?: string;
  explodeFx?: string;
  leftHandBone?: string;
  rightHandBone?: string;
}): AffixDefinition {
  const defaultHandFx = config?.handFx ?? 'vfx/SchoolGirl/VFX_QiBurst_Hand.dvfx.json';
  const defaultExplodeFx = config?.explodeFx ?? 'vfx/SchoolGirl/VFX_QiBurst_Explode.dvfx.json';
  const defaultLeftBone = config?.leftHandBone ?? 'hand_l';
  const defaultRightBone = config?.rightHandBone ?? 'hand_r';

  const stopHandFx = (inst: AffixInstance) => {
    const hs = inst.data as unknown as QiBurstHandState;
    hs.leftFx?.stop({ graceful: false });
    hs.rightFx?.stop({ graceful: false });
    hs.leftFx = null;
    hs.rightFx = null;
  };

  return {
    id: AFFIX_QI_BURST_STRIKE_ID,
    subscribedEvents: ['onApplyAttack'],

    onRegistered(inst: AffixInstance, rt: AffixRuntimeContext) {
      const hs: QiBurstHandState = {
        leftFx: null,
        rightFx: null,
        lastTriggerTimeSec: -1,
      };
      inst.data = hs as unknown as Record<string, unknown>;
      if (inst.stackCount <= 0) return;

      const handFx = (inst.data.handFxPath as string) || defaultHandFx;
      const leftBone = (inst.data.leftHandBone as string) || defaultLeftBone;
      const rightBone = (inst.data.rightHandBone as string) || defaultRightBone;
      const pos = rt.ctx.entity.transform.position;

      hs.leftFx = rt.ctx.world.vfx.spawn(handFx, {
        position: pos,
        parentEntityId: rt.ctx.entity.id,
        boneName: leftBone,
        loop: true,
        autoDestroy: false,
        scale: 0.75,
        seed: 101,
      });
      hs.rightFx = rt.ctx.world.vfx.spawn(handFx, {
        position: pos,
        parentEntityId: rt.ctx.entity.id,
        boneName: rightBone,
        loop: true,
        autoDestroy: false,
        scale: 0.75,
        seed: 202,
      });
    },

    onUnregistered(inst: AffixInstance) {
      stopHandFx(inst);
    },

    onEvent(event, rawPayload, inst: AffixInstance, rt: AffixRuntimeContext) {
      if (event !== 'onApplyAttack') return;
      const hs = inst.data as unknown as QiBurstHandState;
      const now = rt.ctx.world.elapsedTime;
      if (now - hs.lastTriggerTimeSec < 0.01) {
        return;
      }
      hs.lastTriggerTimeSec = now;

      const payload = rawPayload as ApplyAttackEventPayload;
      try {
        const owner = rt.ctx.entity;
        let origin: ScriptVec3 = payload.impactPoint;
        if (!origin || (origin.x === 0 && origin.y === 0 && origin.z === 0)) {
          origin = payload.target?.transform.position ?? owner.transform.position;
        }

        const radius = Math.max(0, inst.attributes.radius ?? 2.0);
        const damage = Math.max(0, inst.attributes.damage ?? 10);
        const explodeFx = (inst.data.explodeFxPath as string) || defaultExplodeFx;

        rt.ctx.world.vfx.spawn(explodeFx, {
          position: origin,
          loop: false,
          autoDestroy: true,
          scale: Math.max(0.6, radius * 0.5),
          seed: Math.floor(now * 1000) & 0xffff,
        });

        // Requested after the ability's base hit feedback, so the stronger explosion shake wins.
        if (payload.hitCameraShake) {
          rt.ctx.world.playCameraShake(payload.hitCameraShake, {
            strengthScale: QI_BURST_EXPLODE_SHAKE_SCALE,
          });
        }

        if (radius > 0 && damage > 0 && rt.ctx.world.physics) {
          const hits = rt.ctx.world.physics.overlapSphere(origin, radius, {
            excludeEntityIds: [owner.id],
            excludeTags: ['ground'],
            includeTriggers: false,
            includeSolid: true,
          });
          const seen = new Set<string>();
          for (const hit of hits) {
            if (!hit.entityId || seen.has(hit.entityId)) continue;
            seen.add(hit.entityId);
            const target: ScriptEntityApi | undefined = rt.ctx.world.getEntity(hit.entityId);
            if (!target || !target.enabled) continue;
            applyDamage(target, {
              amount: damage,
              damageType: 'physical',
              team: 'player',
              sourceEntityId: owner.id,
              hitPoint: origin,
              hitNormal: hit.normal,
            });
          }
        }
      } finally {
        rt.manager.decreaseStack(inst.id, 1);
      }
    },
  };
}

export default defineScript({
  displayName: 'QiBurst Strike Affix',
  description: 'QiBurstStrike affix module for SchoolGirl EmptyHand.',
});
