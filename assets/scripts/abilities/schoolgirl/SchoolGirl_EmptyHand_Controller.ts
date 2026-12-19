import { defineScript, prop, signal, type ScriptPlayerHudSkillSlotPayload } from 'dojo/script';
import {
  AFFIX_QI_BURST_STRIKE_ID,
  createQiBurstStrikeAffix,
} from '../../combat/QiBurstStrikeAffix';
import { SkillComponent, type SkillSlot } from '../../combat/SkillComponent';
import { COMBAT_QUERY_INVULNERABLE, type InvulnerabilityQuery } from '../../Health';
import { BlackHoleActorManager } from './BlackHoleActor';
import { createSchoolGirlAttackAbility } from './SchoolGirl_EmptyHand_AttackAbility';
import { createSchoolGirlBlackHoleAbility } from './SchoolGirl_EmptyHand_BlackHoleAbility';
import { createSchoolGirlDashAbility } from './SchoolGirl_EmptyHand_DashAbility';
import { createSchoolGirlDefendAbility } from './SchoolGirl_EmptyHand_DefendAbility';
import { createSchoolGirlDragonKickAbility } from './SchoolGirl_EmptyHand_DragonKickAbility';
import {
  createSchoolGirlJumpSlamAbility,
  DEFAULT_JUMP_SLAM_SPEED_SCALE,
} from './SchoolGirl_EmptyHand_JumpSlamAbility';
import { createSchoolGirlQiBurstAttackAbility } from './SchoolGirl_EmptyHand_QiBurstAttackAbility';

// First executable command wins; unready buffered commands don't block lower-priority slots.
const COMBAT_BINDINGS = [
  ['Space', 'Slot_Dash'],
  ['KeyR', 'Slot_Ultimate'],
  ['KeyQ', 'Slot1'],
  ['KeyE', 'Slot2'],
  ['KeyF', 'Slot3'],
  ['MouseRight', 'Slot_Defend'],
  ['MouseLeft', 'Slot_Attack'],
] as const;

interface HudSkillBindingMeta {
  readonly slot: SkillSlot;
  readonly keyCode: string;
  readonly keyLabel: string;
  readonly iconId: string;
  readonly fallbackName: string;
  readonly accentColor: string;
  readonly isUltimate?: boolean;
  readonly affixId?: string;
}

const HUD_SKILL_SLOTS: readonly HudSkillBindingMeta[] = [
  {
    slot: 'Slot1',
    keyCode: 'KeyQ',
    keyLabel: 'Q',
    iconId: 'dragon_kick',
    fallbackName: '毁灭龙腾踢',
    accentColor: '#ff6d2e',
  },
  {
    slot: 'Slot2',
    keyCode: 'KeyE',
    keyLabel: 'E',
    iconId: 'qi_burst',
    fallbackName: '聚气击',
    accentColor: '#c472ff',
    affixId: AFFIX_QI_BURST_STRIKE_ID,
  },
  {
    slot: 'Slot3',
    keyCode: 'KeyF',
    keyLabel: 'F',
    iconId: 'jump_slam',
    fallbackName: '裂地跃击',
    accentColor: '#3ce4ff',
  },
  {
    slot: 'Slot_Ultimate',
    keyCode: 'KeyR',
    keyLabel: 'R',
    iconId: 'black_hole',
    fallbackName: '黑洞',
    accentColor: '#9b5cff',
    isUltimate: true,
  },
];

function publishCombatHud(
  skillComp: SkillComponent,
  isKeyDown: (code: string) => boolean,
): void {
  const hud = skillComp.context.world.hud;
  if (!hud) return;

  hud.setResources({
    mana: skillComp.mana,
    maxMana: skillComp.maxMana,
    stamina: skillComp.stamina,
    maxStamina: skillComp.maxStamina,
  });

  const activeRow = skillComp.getActiveRowName();
  const slots: ScriptPlayerHudSkillSlotPayload[] = [];
  for (let i = 0; i < HUD_SKILL_SLOTS.length; i++) {
    const meta = HUD_SKILL_SLOTS[i];
    const entry = skillComp.getSlotConfig(meta.slot);
    const config = entry?.config;
    const rowName = entry?.rowName ?? '';
    const stacks = meta.affixId
      ? Math.max(0, skillComp.affixes.findAffix(meta.affixId)?.stackCount ?? 0)
      : 0;
    const cooldownRemaining = skillComp.getCooldownRemaining(meta.slot);
    const cooldownTotal = skillComp.getCooldownTotal(meta.slot);
    const manaCost = config?.manaCost ?? 0;
    const staminaCost = config?.staminaCost ?? 0;
    slots.push({
      slot: meta.slot,
      keyLabel: meta.keyLabel,
      rowName,
      displayName: config?.displayName || meta.fallbackName,
      iconId: meta.iconId,
      cooldownRemaining,
      cooldownTotal,
      manaCost,
      staminaCost,
      canAfford: config ? skillComp.canAfford(config) : true,
      active: Boolean(rowName && activeRow === rowName) || stacks > 0,
      pressed: isKeyDown(meta.keyCode),
      stacks,
      isUltimate: meta.isUltimate,
      accentColor: meta.accentColor,
    });
  }
  hud.setSkills(slots);
}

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
 *   F -> Skill 3 (JumpSlam), R -> Ultimate (BlackHole).
 * - All ability stats & VFX/animation paths are read from `data/SchoolGirlAbilities.dtable.json`.
 */
export default defineScript({
  displayName: 'SchoolGirl EmptyHand Controller',
  description:
    'Player combat controller for SchoolGirl EmptyHand (LMB Attack, RMB Defend, Space Dash, Q DragonKick, E QiBurstAttack, F JumpSlam, R BlackHole).',

  props: {
    abilityTable: prop.asset('data_table', {
      default: 'data/SchoolGirlAbilities.dtable.json',
      label: 'Ability Config Table',
    }),
    maxMana: prop.number(100, { min: 1, max: 1000, step: 5, label: 'Max Mana' }),
    manaRegenPerSec: prop.number(4, { min: 0, max: 100, step: 0.5, label: 'Mana Regen / s' }),
    maxStamina: prop.number(100, { min: 1, max: 1000, step: 5, label: 'Max Stamina' }),
    staminaRegenPerSec: prop.number(18, { min: 0, max: 100, step: 1, label: 'Stamina Regen / s' }),
    jumpSlamSpeedScale: prop.number(DEFAULT_JUMP_SLAM_SPEED_SCALE, {
      min: 0.25,
      max: 3.0,
      step: 0.05,
      label: 'JumpSlam Speed Scale',
    }),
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

    // Bind all SchoolGirl EmptyHand slots
    skillComp.setSlot('Slot_Attack', 'EmptyHand_Attack', createSchoolGirlAttackAbility());
    skillComp.setSlot('Slot_Defend', 'EmptyHand_Defend', createSchoolGirlDefendAbility());
    skillComp.setSlot('Slot_Dash', 'EmptyHand_Dash', createSchoolGirlDashAbility());
    skillComp.setSlot('Slot1', 'EmptyHand_DragonKick', createSchoolGirlDragonKickAbility());
    skillComp.setSlot('Slot2', 'EmptyHand_QiBurstAttack', createSchoolGirlQiBurstAttackAbility());
    skillComp.setSlot(
      'Slot3',
      'EmptyHand_JumpSlam',
      createSchoolGirlJumpSlamAbility({
        getSpeedScale: () => ctx.props.jumpSlamSpeedScale,
      }),
    );
    skillComp.setSlot('Slot_Ultimate', 'EmptyHand_QiSuck', createSchoolGirlBlackHoleAbility(blackHoles));

    // Space is bound to Dash for SchoolGirl
    world.actions.setSpaceJumpEnabled(false);

    // Use the current action sample, not a second countdown that could outlive the animation.
    entity.on<InvulnerabilityQuery>(COMBAT_QUERY_INVULNERABLE, (query) => {
      const defending = skillComp.isDefending();
      const unselectable = skillComp.isUnselectable();
      if (defending) {
        query.active = true;
        query.defending = true;
      }
      if (unselectable) {
        query.active = true;
        query.unselectable = true;
      }
    });

    // Only the Defending window triggers the parry FX and slow motion.
    entity.on<{ reason?: string; sourceEntityId?: string }>('onDamageBlocked', (ev) => {
      if (ev?.reason !== 'invulnerable') return;
      if (!skillComp.isDefending()) return;
      const attacker = ev.sourceEntityId ? world.getEntity(ev.sourceEntityId) ?? null : null;
      skillComp.notifyDefended(attacker);
    });

    // Allow consumables / items to restore Mana (Qi) cleanly via entity signal.
    entity.on<{ amount?: number }>('combat:restoreMana', (ev) => {
      const amt =
        typeof ev?.amount === 'number' && Number.isFinite(ev.amount) && ev.amount > 0
          ? ev.amount
          : 0;
      if (amt <= 0) return;
      const prev = skillComp.mana;
      skillComp.mana = Math.min(skillComp.maxMana, skillComp.mana + amt);
      const gained = skillComp.mana - prev;
      if (gained > 0.01) {
        const pos = entity.transform.getWorldPosition();
        world.spawnDamageNumber(
          Math.max(1, Math.round(gained)),
          pos.x,
          pos.y + 1.55,
          pos.z,
          0xb85cffff,
          0,
          1.0,
          1, // DAMAGE_FLAG_SHOW_PLUS
          0,
        );
      }
    });

    state.skillComp = skillComp;
    state.blackHoles = blackHoles;
    state.lastState = skillComp.stateMachine.state;
    publishCombatHud(skillComp, (code) => ctx.input.isKeyDown(code));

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

    for (const [key, slot] of COMBAT_BINDINGS) {
      if (!skillComp.tryUseSlot(slot, input.wasKeyPressed(key))) continue;
      const entry = skillComp.getSlotConfig(slot);
      if (entry) {
        emit('onSkillActivated', { slot, rowName: entry.rowName });
        if (props.logSkillEvents) log.info(`Activated ${slot} -> ${entry.rowName}`);
      }
      break;
    }

    const curState = skillComp.stateMachine.state;
    if (curState !== state.lastState) {
      emit('onStateChanged', { from: state.lastState, to: curState });
      state.lastState = curState;
    }
    publishCombatHud(skillComp, (code) => input.isKeyDown(code));
  },

  onDestroy(ctx) {
    ctx.world.actions.setSpaceJumpEnabled(true);
    ctx.state.blackHoles?.dispose(ctx);
    ctx.state.skillComp?.dispose();
    ctx.state.blackHoles = null;
    ctx.state.skillComp = null;
  },
});
