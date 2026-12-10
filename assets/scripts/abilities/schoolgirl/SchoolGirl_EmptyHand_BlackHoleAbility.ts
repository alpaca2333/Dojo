import { defineScript, type ScriptVec3 } from 'dojo/script';
import {
  getForwardFromQuat,
  type AbilityConfigRow,
  type AbilityInstance,
  type SkillComponent,
  type SkillNotifySpec,
} from '../../combat/SkillComponent';
import { BlackHoleActorManager, solveProjectileLaunchVelocity } from './BlackHoleActor';

/**
 * Exact UE Montage notifies ported from `SchoolGirl_Skill_QiSuck_Montage`:
 * - Segment: [0.0..2.0] @ 1.5x (montage duration 1.333s)
 * - ForbidInterrupt: 0.000 -> 0.5270s
 * - DisableInputs(All, Attack, Move): 0.000 -> 0.5286s
 * - Script(SpawnBlackHole): @0.3745s
 */
const QISUCK_NOTIFIES: readonly SkillNotifySpec[] = [
  { kind: 'ForbidInterrupt', start: 0.0, duration: 0.527 },
  { kind: 'DisableInputs', start: 0.0, duration: 0.5286, inputTypes: ['All', 'Attack', 'Move'] },
  { kind: 'Script', time: 0.3745, tag: 'SpawnBlackHole' },
];

/**
 * SchoolGirl EmptyHand BlackHole Ability (R - Ultimate).
 * Ported from LFP `SchoolGirl_EmptyHand_BlackHoleAbility.ts` & UE `SchoolGirl_Skill_QiSuck_Montage`.
 */
export function createSchoolGirlBlackHoleAbility(
  blackHoleManager: BlackHoleActorManager,
): AbilityInstance {
  let targetLocation: ScriptVec3 = { x: 0, y: 0, z: 4 };
  let activeRow: AbilityConfigRow | null = null;

  return {
    rowName: 'EmptyHand_QiSuck',
    stateKind: 'Skill',

    onActivate(comp: SkillComponent, row: AbilityConfigRow) {
      activeRow = row;
      const clipPath = row.animations[0];
      if (!clipPath) {
        comp.finishActiveAbility(this.rowName);
        return;
      }

      targetLocation = comp.getAimTargetLocation();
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
        segments: [{ startTime: 0.0, endTime: 2.0, playRate: 1.5 }],
      });

      comp.scheduleMontageNotifies(QISUCK_NOTIFIES, {
        yawRad: yaw,
        onScript: () => {
          const cfg = activeRow;
          if (!cfg) return;
          const caster = comp.context.entity;
          const pos = caster.transform.position;
          const fwd = getForwardFromQuat(caster.transform.quaternion);
          const offsetForward = cfg.params.offsetForward || 0.4;
          const startPos: ScriptVec3 = {
            x: pos.x + fwd.x * offsetForward,
            y: pos.y + 1.05,
            z: pos.z + fwd.z * offsetForward,
          };
          const launchVelocity = solveProjectileLaunchVelocity(
            startPos,
            targetLocation,
            cfg.params.launchSpeed || 10.0,
            18.0,
          );
          blackHoleManager.spawn(comp.context, {
            casterId: caster.id,
            startPos,
            launchVelocity,
            duration: cfg.params.duration || 5.0,
            pullRadius: cfg.params.pullRadius || 5.0,
            pullSpeed: cfg.params.pullSpeed || 3.0,
            pullInterval: cfg.params.pullInterval || 0.5,
            damageInterval: cfg.params.damageInterval || 0.2,
            tickDamage: cfg.params.tickDamage || 1,
            explodeDamage: cfg.params.explodeDamage || 10,
            blackHoleFx: cfg.vfx.primaryFx || 'vfx/VFX_BlackHole.dvfx.json',
            explodeFx: cfg.vfx.secondaryFx || 'vfx/VFX_Qi_Explosion.dvfx.json',
          });
        },
      });
    },

    onActionFinished(comp: SkillComponent) {
      comp.finishActiveAbility(this.rowName);
    },
  };
}

export default defineScript({
  displayName: 'SchoolGirl EmptyHand BlackHole Ability',
  description: 'R ultimate (Black Hole) ability module for SchoolGirl EmptyHand.',
});
