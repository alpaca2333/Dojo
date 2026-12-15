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

export const CameraShakeSchema = defineDataSchema({
  id: 'Game.CameraShake',
  label: 'Camera Shake',
  category: 'Gameplay',
  description: 'Decaying camera shake presets, played by row name.',
  usage: 'table',
  fields: {
    durationSec: prop.number(0.18, { label: 'Duration', unit: 's', min: 0.01, max: 5, step: 0.01 }),
    frequencyHz: prop.number(14, { label: 'Frequency', unit: 'Hz', min: 1, max: 30, step: 1 }),
    horizontalM: prop.number(0.09, { label: 'Horizontal', unit: 'm', min: 0, max: 0.5, step: 0.005 }),
    verticalM: prop.number(0.06, { label: 'Vertical', unit: 'm', min: 0, max: 0.5, step: 0.005 }),
    rollDeg: prop.number(0.65, { label: 'Roll', unit: '°', min: 0, max: 10, step: 0.05 }),
  },
});

export const AbilityConfigSchema = defineDataSchema({
  id: 'Game.AbilityConfig',
  label: 'Ability Config',
  category: 'Combat',
  description: 'DataTable row schema for SchoolGirl skills, hitboxes, costs, and VFX references.',
  usage: 'table',
  fields: {
    displayName: prop.string('Unnamed Skill', { label: 'Display Name' }),
    description: prop.string('', { label: 'Description', multiline: true }),
    slot: prop.enum(
      'Slot_Attack',
      ['Slot_Attack', 'Slot_Defend', 'Slot_Dash', 'Slot1', 'Slot2', 'Slot3', 'Slot_Ultimate'] as const,
      { label: 'Default Slot' },
    ),
    manaCost: prop.number(0, { label: 'Mana Cost', min: 0, max: 500, step: 1 }),
    staminaCost: prop.number(0, { label: 'Stamina Cost', min: 0, max: 500, step: 1 }),
    cooldownSec: prop.number(0, { label: 'Cooldown (s)', min: 0, max: 120, step: 0.1, unit: 's' }),
    tags: prop.array(prop.string('LFP.Skill', { label: 'Tag' }), {
      label: 'Skill Tags',
      default: [],
    }),
    animations: prop.array(prop.asset('animation', { label: 'Clip', default: '' }), {
      label: 'Animations',
      default: [],
    }),
    hitBoxes: prop.array(
      prop.struct(
        {
          shape: prop.enum('box', ['box', 'sphere', 'capsule'] as const, { label: 'Shape' }),
          offset: prop.vec3([0, 0.9, 0.6], { label: 'Local Offset (m)' }),
          extent: prop.vec3([0.5, 0.5, 0.8], { label: 'Half Extent (m)' }),
          degreeRange: prop.number(360, { label: 'Degree Range', min: 0, max: 360, step: 5 }),
        },
        { label: 'HitBox' },
      ),
      { label: 'HitBoxes', default: [] },
    ),
    impactProfiles: prop.array(prop.struct({
      shapes: prop.array(prop.struct({
        shape: prop.enum('box', ['box', 'sphere'] as const, { label: 'Shape' }),
        offset: prop.vec3([0, 0.9, 0.6], { label: 'Local Offset (m)' }),
        extent: prop.vec3([0.5, 0.5, 0.8], { label: 'Box Half Extents / Sphere Radius (X), m' }),
      }, { label: 'Shape' }), { label: 'Shapes', default: [] }),
    }, { label: 'Impact Profile' }), { label: 'HitDetection Profiles', default: [] }),
    baseDamage: prop.number(15, { label: 'Base Damage', min: 0, max: 9999, step: 1 }),
    damageRates: prop.array(prop.number(1.0, { label: 'Rate', min: 0, max: 20, step: 0.1 }), {
      label: 'Combo Damage Rates',
      default: [1.0],
    }),
    damageType: prop.string('physical', { label: 'Damage Type' }),
    hitstopDuration: prop.number(0.05, { label: 'Hitstop (s)', min: 0, max: 1, step: 0.01, unit: 's' }),
    hitCameraShake: prop.string('', { label: 'Hit Camera Shake Row', description: 'Row name in CameraShakes; empty disables shake.' }),
    vfx: prop.struct(
      {
        primaryFx: prop.asset('vfx', { label: 'Primary VFX', default: '' }),
        secondaryFx: prop.asset('vfx', { label: 'Secondary VFX', default: '' }),
        handFx: prop.asset('vfx', { label: 'Hand Buff VFX', default: '' }),
        leftHandBone: prop.string('hand_l', { label: 'Left Hand Bone' }),
        rightHandBone: prop.string('hand_r', { label: 'Right Hand Bone' }),
      },
      { label: 'VFX Config' },
    ),
    snap: prop.struct(
      {
        stopDistance: prop.number(0.8, {
          label: 'Snap Stop Distance (m)',
          description: 'Desired standoff distance from enemy center; if already closer, stay in place.',
          min: 0,
          max: 10,
          step: 0.05,
          unit: 'm',
        }),
        maxRange: prop.number(3.5, {
          label: 'Snap Max Range (m)',
          min: 0,
          max: 20,
          step: 0.1,
          unit: 'm',
        }),
        duration: prop.number(0.1, {
          label: 'Snap Duration (s)',
          min: 0.01,
          max: 1,
          step: 0.01,
          unit: 's',
        }),
        maxAngleDeg: prop.number(45, {
          label: 'Snap Max Angle (°)',
          min: 5,
          max: 180,
          step: 5,
          unit: '°',
        }),
      },
      { label: 'Target Snap' },
    ),
    params: prop.struct(
      {
        duration: prop.number(0.5, { label: 'Duration (s)', min: 0, max: 60, step: 0.05 }),
        offsetForward: prop.number(0.4, { label: 'Forward Offset (m)', min: 0, max: 10, step: 0.05 }),
        pullSpeed: prop.number(3.0, { label: 'Pull Speed (m/s)', min: 0, max: 50, step: 0.25 }),
        launchSpeed: prop.number(10.0, { label: 'Launch Speed (m/s)', min: 0, max: 50, step: 0.5 }),
        pullRadius: prop.number(5.0, { label: 'Pull Radius (m)', min: 0, max: 30, step: 0.25 }),
        pullInterval: prop.number(0.5, { label: 'Pull Interval (s)', min: 0.05, max: 5, step: 0.05 }),
        damageInterval: prop.number(0.2, { label: 'Damage Interval (s)', min: 0.05, max: 5, step: 0.05 }),
        tickDamage: prop.number(1, { label: 'Tick Damage', min: 0, max: 1000, step: 1 }),
        explodeDamage: prop.number(10, { label: 'Explode Damage', min: 0, max: 5000, step: 1 }),
        stackCount: prop.number(10, { label: 'Buff Stack Count', min: 0, max: 100, step: 1 }),
        radius: prop.number(2.0, { label: 'AoE Radius (m)', min: 0, max: 30, step: 0.25 }),
      },
      { label: 'Skill Params' },
    ),
  },
});
