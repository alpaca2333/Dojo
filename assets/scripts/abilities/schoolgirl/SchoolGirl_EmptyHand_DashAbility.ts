import { defineScript } from 'dojo/script';
import {
  getForwardFromQuat,
  getYawFromVector,
  type AbilityConfigRow,
  type AbilityInstance,
  type SkillComponent,
  type SkillNotifySpec,
} from '../../combat/SkillComponent';

/**
 * Exact UE Montage notifies ported from `SchoolGirl_Dash_8_Montage`:
 * - SequenceLength = 0.5778s
 * - DisableInputs(Move, Skills): 0.000 -> 0.2445s
 * - ForbidInterrupt: 0.000 -> 0.2429s
 * - AllowNextAttackStage: 0.000 -> 0.5778s
 * - Unselectable (iframe): 0.0372 -> 0.2386s (duration 0.2013s)
 * - CustomMove (C02_Dash_Attack_Distance): @0.0503s, Distance=3.5m, Duration=0.53s
 */
const DASH_NOTIFIES: readonly SkillNotifySpec[] = [
  { kind: 'DisableInputs', start: 0.0, duration: 0.2445, inputTypes: ['Move', 'Skills'] },
  { kind: 'ForbidInterrupt', start: 0.0, duration: 0.2429 },
  { kind: 'AllowNextAttackStage', start: 0.0, duration: 0.5778 },
  { kind: 'Unselectable', start: 0.0372, duration: 0.2013 },
  { kind: 'CustomMove', time: 0.0503, distance: 3.5, duration: 0.53, useEaseOutCurve: true },
];

/**
 * SchoolGirl EmptyHand Dash Ability (Space).
 * Ported from LFP `SchoolGirl_EmptyHand_DashAbility.ts` & UE `SchoolGirl_Dash_8_Montage`.
 */
export function createSchoolGirlDashAbility(): AbilityInstance {
  return {
    rowName: 'EmptyHand_Dash',
    stateKind: 'Dash',

    onActivate(comp: SkillComponent, row: AbilityConfigRow) {
      const clipPath = row.animations[0];
      if (!clipPath) {
        comp.finishActiveAbility(this.rowName);
        return;
      }

      const axis = comp.context.input.getMoveAxis();
      const camYaw = comp.context.input.getCameraYaw();
      const fwdX = -Math.sin(camYaw);
      const fwdZ = -Math.cos(camYaw);
      const rightX = Math.cos(camYaw);
      const rightZ = -Math.sin(camYaw);

      const moveX = fwdX * axis.y + rightX * axis.x;
      const moveZ = fwdZ * axis.y + rightZ * axis.x;
      const moveLenSq = moveX * moveX + moveZ * moveZ;

      let yaw: number;
      if (moveLenSq > 1e-4) {
        yaw = getYawFromVector(moveX, moveZ);
      } else {
        const fwd = getForwardFromQuat(comp.context.entity.transform.quaternion);
        yaw = getYawFromVector(fwd.x, fwd.z);
      }

      comp.playAction({
        clipPath,
        playRate: 1.0,
        blendIn: 0.1,
        blendOut: 0.25,
        useRootMotion: false,
        lockMovement: true,
        targetYawRad: yaw,
        turnSpeedDeg: 999999,
        maxDuration: row.params.duration > 0 ? row.params.duration : 0.5778,
      });

      comp.scheduleMontageNotifies(DASH_NOTIFIES, { yawRad: yaw });
    },

    onActionFinished(comp: SkillComponent) {
      comp.finishActiveAbility(this.rowName);
    },
  };
}

export default defineScript({
  displayName: 'SchoolGirl EmptyHand Dash Ability',
  description: 'Directional curve-driven dash ability module for SchoolGirl EmptyHand.',
});
