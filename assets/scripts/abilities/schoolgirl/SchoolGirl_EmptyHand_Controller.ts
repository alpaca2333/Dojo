import { defineScript, prop, signal } from 'dojo/script';
import { createQiBurstStrikeAffix } from '../../combat/QiBurstStrikeAffix';
import { SkillComponent, type SkillSlot } from '../../combat/SkillComponent';
import { COMBAT_QUERY_INVULNERABLE, type InvulnerabilityQuery } from '../../Health';
import { BlackHoleActorManager } from './BlackHoleActor';
import { createSchoolGirlAttackAbility } from './SchoolGirl_EmptyHand_AttackAbility';
import { createSchoolGirlBlackHoleAbility } from './SchoolGirl_EmptyHand_BlackHoleAbility';
import { createSchoolGirlDashAbility } from './SchoolGirl_EmptyHand_DashAbility';
import { createSchoolGirlDefendAbility } from './SchoolGirl_EmptyHand_DefendAbility';
import { createSchoolGirlDragonKickAbility } from './SchoolGirl_EmptyHand_DragonKickAbility';
import { createSchoolGirlQiBurstAttackAbility } from './SchoolGirl_EmptyHand_QiBurstAttackAbility';

interface SchoolGirlRuntimeState {
  [key: string]: unknown;
  skillComp: SkillComponent | null;
  blackHoles: BlackHoleActorManager | null;
  lastState: string;
}

/**
 * Unified player combat controller for SchoolGirl EmptyHand:
 * - Binds LMB -> Attack, RMB -> Defend, Space -> Dash,
 *   Q -> Skill 1 (DragonKick), E -> Skill 2 (QiBurstAttack),
 *   F -> Skill 3 (Reserved empty slot), R -> Ultimate (BlackHole).
 * - All ability stats & VFX/animation paths are read from `data/SchoolGirlAbilities.dtable.json`.
 */
export default defineScript({
  displayName: 'SchoolGirl EmptyHand Controller',
  description:
    'Player combat controller for SchoolGirl EmptyHand (LMB Attack, RMB Defend, Space Dash, Q DragonKick, E QiBurstAttack, F Skill3, R BlackHole).',

  props: {
    abilityTable: prop.asset('data_table', {
      default: 'data/SchoolGirlAbilities.dtable.json',
      label: 'Ability Config Table',
    }),
    maxMana: prop.number(100, { min: 1, max: 1000, step: 5, label: 'Max Mana' }),
    manaRegenPerSec: prop.number(4, { min: 0, max: 100, step: 0.5, label: 'Mana Regen / s' }),
    maxStamina: prop.number(100, { min: 1, max: 1000, step: 5, label: 'Max Stamina' }),
    staminaRegenPerSec: prop.number(18, { min: 0, max: 100, step: 1, label: 'Stamina Regen / s' }),
    logSkillEvents: prop.boolean(false, { label: 'Log Skill Activations' }),
  },

  signals: {
    onSkillActivated: signal<{ slot: SkillSlot; rowName: string }>(
      'Emitted whenever a skill or attack slot activates',
    ),
    onStateChanged: signal<{ from: string; to: string }>(
      'Emitted when the character combat state machine transitions',
    ),
  },

  state: (): SchoolGirlRuntimeState => ({
    skillComp: null,
    blackHoles: null,
    lastState: 'IdleMove',
  }),

  onStart(ctx) {
    const { entity, props, state, world, log } = ctx;
    const blackHoles = new BlackHoleActorManager();
    const skillComp = new SkillComponent(props.abilityTable);
    skillComp.maxMana = Math.max(1, props.maxMana);
    skillComp.mana = skillComp.maxMana;
    skillComp.manaRegenPerSec = Math.max(0, props.manaRegenPerSec);
    skillComp.maxStamina = Math.max(1, props.maxStamina);
    skillComp.stamina = skillComp.maxStamina;
    skillComp.staminaRegenPerSec = Math.max(0, props.staminaRegenPerSec);

    skillComp.bindContext(ctx);
    skillComp.affixes.registerDefinition(createQiBurstStrikeAffix());

    // Bind all SchoolGirl EmptyHand slots (Slot3 / KeyF reserved empty)
    skillComp.setSlot('Slot_Attack', 'EmptyHand_Attack', createSchoolGirlAttackAbility());
    skillComp.setSlot('Slot_Defend', 'EmptyHand_Defend', createSchoolGirlDefendAbility());
    skillComp.setSlot('Slot_Dash', 'EmptyHand_Dash', createSchoolGirlDashAbility());
    skillComp.setSlot('Slot1', 'EmptyHand_DragonKick', createSchoolGirlDragonKickAbility());
    skillComp.setSlot('Slot2', 'EmptyHand_QiBurstAttack', createSchoolGirlQiBurstAttackAbility());
    skillComp.setSlot('Slot_Ultimate', 'EmptyHand_QiSuck', createSchoolGirlBlackHoleAbility(blackHoles));

    // Space is bound to Dash for SchoolGirl
    world.actions.setSpaceJumpEnabled(false);

    // Use the current action sample, not a second countdown that could outlive the animation.
    entity.on<InvulnerabilityQuery>(COMBAT_QUERY_INVULNERABLE, (query) => {
      if (skillComp.isDefending() || skillComp.isUnselectable()) query.active = true;
    });

    // Only the Defending window triggers the parry FX and slow motion.
    entity.on<{ reason?: string; sourceEntityId?: string }>('onDamageBlocked', (ev) => {
      if (ev?.reason !== 'invulnerable') return;
      if (!skillComp.isDefending()) return;
      const attacker = ev.sourceEntityId ? world.getEntity(ev.sourceEntityId) ?? null : null;
      skillComp.notifyDefended(attacker);
    });

    state.skillComp = skillComp;
    state.blackHoles = blackHoles;
    state.lastState = skillComp.stateMachine.state;

    if (props.logSkillEvents) {
      log.info('SchoolGirl EmptyHand Controller initialized (LMB/RMB/Space/Q/E/F/R)');
    }
  },

  onFixedUpdate(ctx, dt) {
    const { state, input, props, emit, log } = ctx;
    const skillComp = state.skillComp;
    const blackHoles = state.blackHoles;
    if (!skillComp || !blackHoles) return;

    skillComp.step(dt);
    blackHoles.step(ctx, dt);

    const tryTrigger = (slot: SkillSlot): boolean => {
      const ok = skillComp.tryUseSlot(slot);
      if (ok) {
        const entry = skillComp.getSlotConfig(slot);
        if (entry) {
          emit('onSkillActivated', { slot, rowName: entry.rowName });
          if (props.logSkillEvents) {
            log.info(`Activated ${slot} -> ${entry.rowName}`);
          }
        }
      }
      return ok;
    };

    // Priority order: Dash (Space) > Ultimate (R) > Skills (Q/E/F) > Defend (RMB) > Attack (LMB)
    if (input.wasKeyPressed('Space')) {
      tryTrigger('Slot_Dash');
    }
    if (input.wasKeyPressed('KeyR')) {
      tryTrigger('Slot_Ultimate');
    }
    if (input.wasKeyPressed('KeyQ')) {
      tryTrigger('Slot1');
    }
    if (input.wasKeyPressed('KeyE')) {
      tryTrigger('Slot2');
    }
    if (input.wasKeyPressed('KeyF')) {
      // Slot3 reserved for future ability
      tryTrigger('Slot3');
    }
    if (input.wasKeyPressed('MouseRight')) {
      tryTrigger('Slot_Defend');
    }
    if (input.wasKeyPressed('MouseLeft')) {
      skillComp.stateMachine.noticeAttackInput();
      tryTrigger('Slot_Attack');
    } else if (skillComp.stateMachine.hasBufferedAttackInput() && skillComp.isAllowNextAttackStage()) {
      tryTrigger('Slot_Attack');
    }

    const curState = skillComp.stateMachine.state;
    if (curState !== state.lastState) {
      emit('onStateChanged', { from: state.lastState, to: curState });
      state.lastState = curState;
    }
  },

  onDestroy(ctx) {
    ctx.world.actions.setSpaceJumpEnabled(true);
    ctx.state.blackHoles?.dispose(ctx);
    ctx.state.skillComp?.dispose();
    ctx.state.blackHoles = null;
    ctx.state.skillComp = null;
  },
});
