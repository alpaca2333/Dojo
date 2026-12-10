import { defineScript, type ScriptEntityApi, type ScriptVec3 } from 'dojo/script';
import {
  getForwardFromQuat,
  type AbilityConfigRow,
  type AbilityInstance,
  type SkillComponent,
  type SkillNotifySpec,
} from '../../combat/SkillComponent';

/**
 * Exact UE Montage notifies ported from `SchoolGirl_DefendKick_Montage`:
 * - Segment: [0.05..1.80] @ 1.5x (montage duration 1.167s)
 * - ForbidInterrupt: 0.000 -> 0.4504s
 * - DisableInputs(All, Attack, Move, Skills): 0.000 -> 0.4504s
 * - Defending window: 0.0519 -> 0.3819s (duration 0.33s)
 */
const DEFEND_NOTIFIES: readonly SkillNotifySpec[] = [
  { kind: 'ForbidInterrupt', start: 0.0, duration: 0.4504 },
  {
    kind: 'DisableInputs',
    start: 0.0,
    duration: 0.4504,
    inputTypes: ['All', 'Attack', 'Move', 'Skills'],
  },
  { kind: 'Defending', start: 0.0519, duration: 0.33 },
];

/**
 * SchoolGirl EmptyHand Defend Ability (RMB).
 * Ported from LFP `SchoolGirl_EmptyHand_DefendAbility.ts` & UE `SchoolGirl_DefendKick_Montage`.
 */
export function createSchoolGirlDefendAbility(): AbilityInstance {
  let activeConfig: AbilityConfigRow | null = null;

  return {
    rowName: 'EmptyHand_Defend',
    stateKind: 'Defend',

    onActivate(comp: SkillComponent, row: AbilityConfigRow) {
      activeConfig = row;
      const clipPath = row.animations[0];
      if (!clipPath) {
        comp.finishActiveAbility(this.rowName);
        return;
      }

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
        segments: [{ startTime: 0.05, endTime: 1.8, playRate: 1.5 }],
      });

      const defendDuration = row.params.duration > 0 ? row.params.duration : 0.33;
      const notifies: SkillNotifySpec[] = DEFEND_NOTIFIES.map((n) =>
        n.kind === 'Defending' ? { ...n, duration: defendDuration } : n,
      );
      comp.scheduleMontageNotifies(notifies, { yawRad: yaw });
    },

    onDefended(comp: SkillComponent, attacker: ScriptEntityApi | null) {
      const charPos = comp.context.entity.transform.position;
      let dir: ScriptVec3;
      if (attacker) {
        const enemyPos = attacker.transform.position;
        dir = {
          x: enemyPos.x - charPos.x,
          y: enemyPos.y - charPos.y,
          z: enemyPos.z - charPos.z,
        };
      } else {
        dir = getForwardFromQuat(comp.context.entity.transform.quaternion);
      }
      const len = Math.hypot(dir.x, dir.y, dir.z);
      const normal: ScriptVec3 =
        len > 1e-4 ? { x: dir.x / len, y: dir.y / len, z: dir.z / len } : { x: 0, y: 0, z: 1 };
      const offsetForward = activeConfig?.params.offsetForward ?? 0.4;
      const fxPos: ScriptVec3 = {
        x: charPos.x + normal.x * offsetForward,
        y: charPos.y + 1.0 + normal.y * offsetForward,
        z: charPos.z + normal.z * offsetForward,
      };
      const fxPath = activeConfig?.vfx.primaryFx || 'vfx/VFX_Defend_Spark.dvfx.json';
      comp.context.world.vfx.spawn(fxPath, {
        position: fxPos,
        loop: false,
        autoDestroy: true,
        scale: 1.0,
        seed: Math.floor(comp.elapsed * 1000) & 0xffff,
      });
      comp.triggerSlowMotion(0.26, 0.35);
    },

    onActionFinished(comp: SkillComponent) {
      comp.finishActiveAbility(this.rowName);
    },
  };
}

export default defineScript({
  displayName: 'SchoolGirl EmptyHand Defend Ability',
  description: 'Guard/parry ability module for SchoolGirl EmptyHand.',
});
