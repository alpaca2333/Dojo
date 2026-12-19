import { defineScript } from 'dojo/script';
import { AFFIX_QI_BURST_STRIKE_ID } from '../../combat/QiBurstStrikeAffix';
import type { AbilityConfigRow, AbilityInstance, SkillComponent } from '../../combat/SkillComponent';

/**
 * SchoolGirl EmptyHand QiBurstAttack Ability (E - Skill 2).
 * Ported from LFP `SchoolGirl_EmptyHand_QiBurstAttack_Ability.ts`:
 * Instant buff that grants/refreshes 10 stacks of `Affix_QiBurstAttack` on the character.
 */
export function createSchoolGirlQiBurstAttackAbility(): AbilityInstance {
  return {
    rowName: 'EmptyHand_QiBurstAttack',
    stateKind: 'Skill',
    isInstant: true,

    onActivate(comp: SkillComponent, row: AbilityConfigRow) {
      const stackCount = Math.max(1, Math.round(row.params.stackCount || 10));
      const radius = Math.max(0, row.params.radius || 2.0);
      const damage = Math.max(0, row.params.explodeDamage || row.baseDamage || 10);

      const inst = comp.affixes.addAffix(AFFIX_QI_BURST_STRIKE_ID, stackCount, {
        radius,
        damage,
      });
      if (!inst) {
        comp.context.log.warn('[SchoolGirl_EmptyHand_QiBurstAttack] Failed to add Affix_QiBurstAttack');
        return;
      }
      inst.data.handFxPath = row.vfx.handFx || 'vfx/SchoolGirl/VFX_QiBurst_Hand.dvfx.json';
      inst.data.explodeFxPath = row.vfx.primaryFx || 'vfx/SchoolGirl/VFX_QiBurst_Explode.dvfx.json';
      inst.data.leftHandBone = row.vfx.leftHandBone || 'hand_l';
      inst.data.rightHandBone = row.vfx.rightHandBone || 'hand_r';
      inst.stackCount = stackCount;
    },
  };
}

export default defineScript({
  displayName: 'SchoolGirl EmptyHand QiBurstAttack Ability',
  description: 'E skill (Qi Burst Attack) buff ability module for SchoolGirl EmptyHand.',
});
