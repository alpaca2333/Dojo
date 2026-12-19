import { defineScript, type ScriptEntityApi, type ScriptVec3 } from 'dojo/script';
import {
  getForwardFromQuat,
  type AbilityConfigRow,
  type AbilityInstance,
  type SkillComponent,
} from '../../combat/SkillComponent';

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
      const fxPath = activeConfig?.vfx.primaryFx || 'vfx/SchoolGirl/VFX_Defend_Spark.dvfx.json';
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
