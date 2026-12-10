import { defineScript } from 'dojo/script';
import type {
  AbilityConfigRow,
  AbilityInstance,
  SkillComponent,
  SkillNotifySpec,
} from '../../combat/SkillComponent';

/**
 * Exact UE Montage notifies ported from `SchoolGirl_Skill_DragonKick_Montage`:
 * - ForbidInterrupt: 0.000 -> 0.5270s
 * - DisableInputs(All, Attack, Move): 0.000 -> 0.5286s
 * - CustomMove(C02_Dash_Attack_Distance): @0.2371s, Distance=5.0m (500cm), Duration=0.15s
 * - HitDetection(SchoolGirl_DragonKick): @0.2627s (+ sweep followups during dash)
 *
 * Note: The foot_l flame trail VFX (`VFX_DragonKick_Trail.dvfx.json`) is authored directly
 * as a `TrailVFX` NotifyState on `animations/SchoolGirl/SchoolGirl_Skill_DragonKick.danim`
 * and driven automatically by `PlayerMotionMatchingRuntime`.
 */
export function createSchoolGirlDragonKickAbility(): AbilityInstance {
  let hitEntities = new Set<string>();

  return {
    rowName: 'EmptyHand_DragonKick',
    stateKind: 'Skill',

    onActivate(comp: SkillComponent, row: AbilityConfigRow) {
      const clipPath = row.animations[0];
      if (!clipPath) {
        comp.finishActiveAbility(this.rowName);
        return;
      }

      hitEntities = new Set<string>();
      const yaw = comp.getAimYawRad();

      comp.playAction({
        clipPath,
        playRate: 1.0,
        blendIn: 0.25,
        blendOut: 0.25,
        useRootMotion: true,
        lockMovement: true,
        targetYawRad: yaw,
        turnSpeedDeg: 3000,
      });

      const notifies: SkillNotifySpec[] = [
        { kind: 'ForbidInterrupt', start: 0.0, duration: 0.527 },
        { kind: 'DisableInputs', start: 0.0, duration: 0.5286, inputTypes: ['All', 'Attack', 'Move'] },
        {
          kind: 'CustomMove',
          time: 0.2371,
          distance: 5.0,
          duration: 0.15,
          useEaseOutCurve: true,
        },
        { kind: 'HitDetection', time: 0.2627, index: 0 },
        { kind: 'HitDetection', time: 0.33, index: 1 },
        { kind: 'HitDetection', time: 0.39, index: 2 },
      ];

      comp.scheduleMontageNotifies(notifies, {
        yawRad: yaw,
        onHitDetection: () => {
          const hits = comp.performHitDetection(row.hitBoxes, { yawOverrideRad: yaw });
          let anyHit = false;
          for (const hit of hits) {
            if (hitEntities.has(hit.target.id)) continue;
            hitEntities.add(hit.target.id);
            const applied = comp.performAttackDamage(
              hit.target,
              hit.impactPoint,
              hit.impactNormal,
              row.baseDamage || 15,
              row.damageType || 'fire',
              this.rowName,
            );
            if (applied) {
              anyHit = true;
              if (row.vfx.primaryFx) {
                comp.context.world.vfx.spawn(row.vfx.primaryFx, {
                  position: hit.impactPoint,
                  loop: false,
                  autoDestroy: true,
                  scale: 1.0,
                  seed: Math.floor(comp.elapsed * 1000) & 0xffff,
                });
              }
            }
          }
          if (anyHit && row.hitstopDuration > 0) {
            comp.triggerHitstop(row.hitstopDuration, 0.02);
          }
        },
      });
    },

    onActionFinished(comp: SkillComponent) {
      comp.finishActiveAbility(this.rowName);
    },
  };
}

export default defineScript({
  displayName: 'SchoolGirl EmptyHand DragonKick Ability',
  description: 'Q skill (Dragon Kick) ability module for SchoolGirl EmptyHand.',
});
