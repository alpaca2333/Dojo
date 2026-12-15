import { defineScript, type ScriptHitboxWindowStatus, type ScriptVec3 } from 'dojo/script';
import type {
  AbilityConfigRow,
  AbilityInstance,
  SkillComponent,
  SkillNotifySpec,
} from '../../combat/SkillComponent';

/**
 * Montage events sourced from `SchoolGirl_Skill_DragonKick.danim`:
 * - CustomMove(C02_Dash_Attack_Distance): @0.2371s, Distance=5.0m (500cm), Duration=0.15s
 * - HitboxWindow NotifyState: `foot_l` sphere @0.2291s for 0.2042s (see the .danim clip)
 *
 * Attack detection sweeps the animation-authored foot HitboxWindow volume between its previous
 * and current world centers, so fast dashes cannot tunnel through targets. The foot_l flame
 * trail VFX (`VFX_DragonKick_Trail.dvfx.json`) is also authored on the clip as a `TrailVFX`
 * NotifyState.
 */
export function createSchoolGirlDragonKickAbility(): AbilityInstance {
  let hitEntities = new Set<string>();
  let lastWindowCenters = new Map<string, ScriptVec3>();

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
      lastWindowCenters = new Map<string, ScriptVec3>();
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
        {
          kind: 'CustomMove',
          time: 0.2371,
          distance: 5.0,
          duration: 0.15,
          useEaseOutCurve: true,
        },
      ];
      comp.scheduleMontageNotifies(notifies, { yawRad: yaw });
    },

    onHitboxWindow(comp: SkillComponent, window: ScriptHitboxWindowStatus) {
      const row = comp.getAbilityConfig(this.rowName);
      const phys = comp.context.world.physics;
      if (!row || !phys) return;

      const filter = {
        excludeEntityIds: [comp.context.entity.id],
        excludeTags: ['ground'],
        includeTriggers: false,
        includeSolid: true,
      };
      const previous = lastWindowCenters.get(window.id);
      lastWindowCenters.set(window.id, window.center);

      const hits: Array<{ entityId?: string; point: ScriptVec3; normal: ScriptVec3 }> = [];
      if (previous) {
        const dx = window.center.x - previous.x;
        const dy = window.center.y - previous.y;
        const dz = window.center.z - previous.z;
        const dist = Math.hypot(dx, dy, dz);
        if (dist > 1e-4) {
          hits.push(...phys.shapeCastAll(
            { kind: 'sphere', radius: window.radius },
            previous,
            { x: dx / dist, y: dy / dist, z: dz / dist },
            dist,
            undefined,
            filter,
          ));
        }
      }
      hits.push(...phys.overlapSphere(window.center, window.radius, filter));

      const damage = row.baseDamage || 15;
      const damageType = row.damageType || 'fire';
      let anyHit = false;
      for (const hit of hits) {
        if (!hit.entityId || hitEntities.has(hit.entityId)) continue;
        const target = comp.context.world.getEntity(hit.entityId);
        if (!target || !target.enabled) continue;
        hitEntities.add(hit.entityId);
        const impactPoint = hit.point ?? target.transform.position;
        const impactNormal = hit.normal ?? { x: 0, y: 1, z: 0 };
        const applied = comp.performAttackDamage(
          target,
          impactPoint,
          impactNormal,
          damage,
          damageType,
          this.rowName,
        );
        if (!applied) continue;
        anyHit = true;
        if (row.vfx.primaryFx) {
          const hitIndex = hitEntities.size;
          const seed = (
            Math.imul(Math.floor(comp.elapsed * 1000) + hitIndex * 7919, 2654435761) ^
            Math.imul(Math.round(impactPoint.x * 100), 1597334677) ^
            Math.imul(Math.round(impactPoint.z * 100), 3812015801)
          ) >>> 0 & 0xffff;
          const scaleRand = ((Math.imul(seed ^ 0x9e37, 2246822519) >>> 0) / 0xffffffff);
          comp.context.world.vfx.spawn(row.vfx.primaryFx, {
            position: impactPoint,
            loop: false,
            autoDestroy: true,
            scale: 0.88 + scaleRand * 0.26,
            seed,
          });
        }
      }
      if (anyHit) comp.triggerHitFeedback(row);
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
