import { defineScript, type ScriptActionSegment } from 'dojo/script';
import {
  getYawFromVector,
  type AbilityConfigRow,
  type AbilityInstance,
  type SkillComponent,
  type SkillNotifySpec,
} from '../../combat/SkillComponent';

interface AttackStageMontageDef {
  blendIn: number;
  blendOut: number;
  segments?: readonly ScriptActionSegment[];
  notifies: readonly SkillNotifySpec[];
}

/**
 * Exact UE Montage segments & SkillEvent notifies ported 1:1 from:
 * - SchoolGirl_Attack_01_Montage / SchoolGirl_Attack_01
 * - SchoolGirl_Attack_02_Montage / SchoolGirl_Attack_02
 * - SchoolGirl_Attack_03_Montage / SchoolGirl_Attack_03
 * - SchoolGirl_Attack_04_Montage / SchoolGirl_Attack_04_03
 */
const ATTACK_STAGES: readonly AttackStageMontageDef[] = [
  {
    blendIn: 0.1,
    blendOut: 0.25,
    notifies: [
      { kind: 'ForbidInterrupt', start: 0.0, duration: 0.343 },
      { kind: 'DisableInputs', start: 0.0, duration: 0.3447, inputTypes: ['Move', 'Skills'] },
      { kind: 'DisableInputs', start: 0.0, duration: 0.3447, inputTypes: ['Attack'] },
      { kind: 'SnapToTarget', time: 0.0, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
      { kind: 'HitDetection', time: 0.2049, index: 0 },
      { kind: 'AllowNextAttackStage', start: 0.2895, duration: 0.5511 },
    ],
  },
  {
    blendIn: 0.1,
    blendOut: 0.25,
    notifies: [
      { kind: 'ForbidInterrupt', start: 0.0, duration: 0.3747 },
      { kind: 'DisableInputs', start: 0.0, duration: 0.3756, inputTypes: ['Move', 'Skills'] },
      { kind: 'DisableInputs', start: 0.0, duration: 0.3738, inputTypes: ['Attack'] },
      { kind: 'SnapToTarget', time: 0.0225, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
      { kind: 'HitDetection', time: 0.1165, index: 1 },
      { kind: 'HitDetection', time: 0.2518, index: 2 },
      { kind: 'AllowNextAttackStage', start: 0.2895, duration: 0.5511 },
    ],
  },
  {
    blendIn: 0.1,
    blendOut: 0.25,
    segments: [
      { startTime: 0.0, endTime: 0.25, playRate: 1.3 },
      { startTime: 0.25, endTime: 0.41, playRate: 1.5 },
      { startTime: 0.41, endTime: 2.0, playRate: 1.0 },
    ],
    notifies: [
      { kind: 'ForbidInterrupt', start: 0.0, duration: 0.5055 },
      { kind: 'DisableInputs', start: 0.0, duration: 0.5024, inputTypes: ['Move', 'Skills'] },
      { kind: 'DisableInputs', start: 0.0, duration: 0.4977, inputTypes: ['Attack'] },
      { kind: 'SnapToTarget', time: 0.0225, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
      { kind: 'AllowNextAttackStage', start: 0.1923, duration: 1.0769 },
      { kind: 'HitDetection', time: 0.25, index: 3 },
    ],
  },
  {
    blendIn: 0.1,
    blendOut: 0.25,
    segments: [
      { startTime: 0.14, endTime: 1.2, playRate: 1.2 },
      { startTime: 1.2, endTime: 2.5, playRate: 1.0 },
    ],
    notifies: [
      { kind: 'ForbidInterrupt', start: 0.0, duration: 0.729 },
      { kind: 'DisableInputs', start: 0.0, duration: 0.729, inputTypes: ['Move', 'Skills'] },
      { kind: 'DisableInputs', start: 0.0, duration: 0.7272, inputTypes: ['Attack'] },
      { kind: 'SnapToTarget', time: 0.0579, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
      { kind: 'HitDetection', time: 0.237, index: 4 },
      { kind: 'AllowNextAttackStage', start: 0.3665, duration: 1.132 },
      { kind: 'HitDetection', time: 0.454, index: 5 },
    ],
  },
];

/**
 * SchoolGirl EmptyHand 4-stage basic melee combo (LMB).
 * Ported 1:1 from LFP `SchoolGirl_EmptyHand_AttackAbility.ts` and UE `SchoolGirl_Attack_01~04_Montage`.
 */
export function createSchoolGirlAttackAbility(): AbilityInstance {
  return {
    rowName: 'EmptyHand_Attack',
    stateKind: 'Attack',

    onActivate(comp: SkillComponent, row: AbilityConfigRow) {
      const anims = row.animations;
      if (!anims.length) {
        comp.finishActiveAbility(this.rowName);
        return;
      }

      const stage = comp.advanceAttackStage(anims.length);
      const clipPath = anims[stage] ?? anims[0];
      const def = ATTACK_STAGES[stage] ?? ATTACK_STAGES[0];
      const yaw = comp.getAimYawRad();

      comp.playAction({
        clipPath,
        playRate: 1.0,
        blendIn: def.blendIn,
        blendOut: def.blendOut,
        useRootMotion: true,
        lockMovement: true,
        targetYawRad: yaw,
        turnSpeedDeg: 3000,
        segments: def.segments,
      });

      comp.scheduleMontageNotifies(def.notifies, {
        yawRad: yaw,
        onHitDetection: (rateIndex: number) => {
          const rate = row.damageRates[rateIndex] ?? 1.0;
          const damage = row.baseDamage * rate;
          const aim = comp.context.entity.transform.position;
          const target = comp.getAimTargetLocation();
          const dx = target.x - aim.x;
          const dz = target.z - aim.z;
          const curForwardYaw = dx * dx + dz * dz > 1e-4 ? getYawFromVector(dx, dz) : yaw;

          const hits = comp.performHitDetection(row.hitBoxes, { yawOverrideRad: curForwardYaw });
          let anyApplied = false;
          for (const hit of hits) {
            const applied = comp.performAttackDamage(
              hit.target,
              hit.impactPoint,
              hit.impactNormal,
              damage,
              row.damageType || 'physical',
              this.rowName,
            );
            if (applied) {
              anyApplied = true;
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
          if (anyApplied && row.hitstopDuration > 0) {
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
  displayName: 'SchoolGirl EmptyHand Attack Ability',
  description: '4-stage empty-hand melee combo ability module.',
});
