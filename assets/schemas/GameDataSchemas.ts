import { defineDataSchema, prop } from 'dojo/script';

export const WeaponConfigSchema = defineDataSchema({
  id: 'Game.WeaponConfig',
  label: 'Weapon Config',
  category: 'Gameplay',
  description: 'Shared configuration schema for weapons and combat items.',
  usage: 'both',
  fields: {
    displayName: prop.string('Unnamed Weapon', { label: 'Display Name' }),
    weaponClass: prop.enum('sword', ['sword', 'bow', 'staff', 'fist'] as const, {
      label: 'Weapon Class',
    }),
    rarity: prop.enum('common', ['common', 'rare', 'epic', 'legendary'] as const, {
      label: 'Rarity',
    }),
    stats: prop.struct(
      {
        baseDamage: prop.number(15, { label: 'Base Damage', min: 0, max: 9999, step: 1 }),
        attackSpeed: prop.number(1.0, { label: 'Attack Speed', min: 0.1, max: 10, step: 0.05 }),
        critChance: prop.number(0.1, { label: 'Crit Chance', min: 0, max: 1, step: 0.01 }),
        staminaCost: prop.number(12, { label: 'Stamina Cost', min: 0, max: 200, step: 1 }),
      },
      { label: 'Combat Stats' },
    ),
    hitVfx: prop.asset('vfx', { label: 'Hit VFX', default: '' }),
    attackAnim: prop.asset('animation', { label: 'Attack Animation', default: '' }),
    tintColor: prop.color('#6ec6ff', { label: 'Trail Color' }),
    tags: prop.array(prop.string('melee', { label: 'Tag' }), {
      label: 'Tags',
      default: ['melee'],
    }),
    twoHanded: prop.boolean(false, { label: 'Two-Handed' }),
  },
});

export const PlayerBalanceConfigSchema = defineDataSchema({
  id: 'Game.PlayerBalanceConfig',
  label: 'Player Balance Config',
  category: 'Gameplay',
  description: 'Global player locomotion, health, and stamina tuning parameters.',
  usage: 'asset',
  fields: {
    maxHealth: prop.number(100, { label: 'Max Health', min: 1, max: 10000, step: 1 }),
    maxStamina: prop.number(100, { label: 'Max Stamina', min: 1, max: 1000, step: 1 }),
    staminaRegenPerSec: prop.number(22, { label: 'Stamina Regen / s', min: 0, max: 500, step: 0.5 }),
    movement: prop.struct(
      {
        walkSpeed: prop.number(2.4, { label: 'Walk Speed', min: 0.1, max: 20, step: 0.1 }),
        runSpeed: prop.number(5.8, { label: 'Run Speed', min: 0.1, max: 30, step: 0.1 }),
        sprintSpeed: prop.number(8.2, { label: 'Sprint Speed', min: 0.1, max: 40, step: 0.1 }),
        jumpImpulse: prop.number(6.5, { label: 'Jump Impulse', min: 0, max: 30, step: 0.1 }),
        cameraOffset: prop.vec3([0, 1.55, 0], { label: 'Camera Offset' }),
      },
      { label: 'Movement' },
    ),
    comboMultipliers: prop.array(
      prop.number(1.0, { label: 'Hit Multiplier', min: 0.1, max: 10, step: 0.05 }),
      {
        label: 'Combo Multipliers',
        default: [1.0, 1.15, 1.4],
      },
    ),
    levelCurves: prop.array(
      prop.struct(
        {
          level: prop.number(1, { label: 'Level', min: 1, max: 100, step: 1 }),
          bonusHp: prop.number(20, { label: 'Bonus HP', min: 0, max: 1000, step: 5 }),
          bonusAtk: prop.number(4, { label: 'Bonus ATK', min: 0, max: 500, step: 1 }),
        },
        { label: 'Level Tier' },
      ),
      {
        label: 'Level Curves',
        default: [
          { level: 1, bonusHp: 0, bonusAtk: 0 },
          { level: 2, bonusHp: 25, bonusAtk: 5 },
        ],
      },
    ),
  },
});
