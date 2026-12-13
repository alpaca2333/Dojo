import { defineScript, type ScriptActionSegment } from 'dojo/script';
import {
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
 * UE Montage segments & point events ported from (windows are on the .danim clips):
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
      { kind: 'SnapToTarget', time: 0.0, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
    ],
  },
  {
    blendIn: 0.1,
    blendOut: 0.25,
    notifies: [
      { kind: 'SnapToTarget', time: 0.0225, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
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
      { kind: 'SnapToTarget', time: 0.0225, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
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
      { kind: 'SnapToTarget', time: 0.0579, snapDistance: 1.0, snapThreshold: 3.5, snapTime: 0.1 },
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

      comp.scheduleMontageNotifies(def.notifies);
    },

    onHitDetection(comp, profileIndex) {
      const row = comp.getAbilityConfig(this.rowName);
      const profile = row?.impactProfiles?.[profileIndex];
      if (!row || !profile) return;
      const damage = row.baseDamage * (row.damageRates[profileIndex] ?? 1);
      let anyApplied = false;
      for (const hit of comp.performHitDetection(profile.shapes)) {
        if (!comp.performAttackDamage(
          hit.target, hit.impactPoint, hit.impactNormal, damage,
          row.damageType || 'physical', this.rowName,
        )) continue;
        anyApplied = true;
        if (row.vfx.primaryFx) {
          comp.context.world.vfx.spawn(row.vfx.primaryFx, {
            position: hit.impactPoint,
            loop: false,
            autoDestroy: true,
            scale: 1,
            seed: Math.floor(comp.elapsed * 1000) & 0xffff,
          });
        }
      }
      if (anyApplied) comp.triggerHitFeedback(row);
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
