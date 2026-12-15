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
  snapNotifyTime: number;
  segments?: readonly ScriptActionSegment[];
}

const DEFAULT_SNAP_STOP_DISTANCE = 0.8;
const DEFAULT_SNAP_MAX_RANGE = 3.5;
const DEFAULT_SNAP_DURATION = 0.1;
const DEFAULT_SNAP_MAX_ANGLE_DEG = 45;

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
    snapNotifyTime: 0.0,
  },
  {
    blendIn: 0.1,
    blendOut: 0.25,
    snapNotifyTime: 0.0225,
  },
  {
    blendIn: 0.1,
    blendOut: 0.25,
    snapNotifyTime: 0.0225,
    segments: [
      { startTime: 0.0, endTime: 0.25, playRate: 1.3 },
      { startTime: 0.25, endTime: 0.41, playRate: 1.5 },
      { startTime: 0.41, endTime: 2.0, playRate: 1.0 },
    ],
  },
  {
    blendIn: 0.1,
    blendOut: 0.25,
    snapNotifyTime: 0.0579,
    segments: [
      { startTime: 0.14, endTime: 1.2, playRate: 1.2 },
      { startTime: 1.2, endTime: 2.5, playRate: 1.0 },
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
      const aimTarget = comp.context.input.getAimWorldPosition();
      const yaw = comp.getAimYawRad();
      const snapStopDistance = row.snap?.stopDistance ?? DEFAULT_SNAP_STOP_DISTANCE;
      const snapMaxRange = row.snap?.maxRange ?? DEFAULT_SNAP_MAX_RANGE;
      const snapDuration = row.snap?.duration ?? DEFAULT_SNAP_DURATION;
      const snapMaxAngleDeg = row.snap?.maxAngleDeg ?? DEFAULT_SNAP_MAX_ANGLE_DEG;

      // Suppress initial root motion before SnapToTarget fires when an in-cone target is already acquired,
      // so close-range attacks stay strictly at origin instead of creeping forward into the enemy.
      const initialSnapTarget = comp.findSnapTarget({
        maxDistance: snapMaxRange,
        maxAngleDeg: snapMaxAngleDeg,
        aimYawRad: yaw,
        aimTarget,
      });

      comp.playAction({
        clipPath,
        playRate: 1.0,
        blendIn: def.blendIn,
        blendOut: def.blendOut,
        useRootMotion: !initialSnapTarget,
        lockMovement: true,
        targetYawRad: initialSnapTarget ? initialSnapTarget.yawRad : yaw,
        turnSpeedDeg: 3000,
        segments: def.segments,
      });

      const notifies: readonly SkillNotifySpec[] = [
        {
          kind: 'SnapToTarget',
          time: def.snapNotifyTime,
          snapDistance: snapStopDistance,
          snapThreshold: snapMaxRange,
          snapTime: snapDuration,
          maxAngleDeg: snapMaxAngleDeg,
        },
      ];
      comp.scheduleMontageNotifies(notifies, { yawRad: yaw, aimTarget });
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
