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

export const RobotVariantConfigSchema = defineDataSchema({
  id: 'Game.RobotVariantConfig',
  label: 'Robot Variant Config',
  category: 'Combat',
  description: 'Per-variant combat, locomotion, animation, and VFX parameters for A.R.I.S.E. Robot Enforcer enemies.',
  usage: 'table',
  fields: {
    displayName: prop.string('Robot Enforcer', { label: 'Display Name' }),
    variant: prop.enum('melee', ['melee', 'ranged', 'grenadier', 'bomber'] as const, {
      label: 'Variant Role',
    }),
    maxHealth: prop.number(120, { label: 'Max Health', min: 1, max: 5000, step: 5 }),
    armor: prop.number(2, { label: 'Flat Armor', min: 0, max: 500, step: 1 }),
    moveSpeed: prop.number(3.6, { label: 'Move Speed (m/s)', min: 0.5, max: 20, step: 0.1 }),
    chargeSpeed: prop.number(6.2, { label: 'Charge Speed (m/s)', min: 0.5, max: 25, step: 0.1 }),
    turnSpeedDeg: prop.number(360, { label: 'Turn Speed (deg/s)', min: 30, max: 1080, step: 15 }),
    aggroRadius: prop.number(10.0, { label: 'Aggro Radius (m)', min: 1, max: 40, step: 0.5 }),
    leashRadius: prop.number(22.0, { label: 'Leash Radius (m)', min: 4, max: 80, step: 1 }),
    attackRange: prop.number(2.1, { label: 'Attack Range (m)', min: 0.5, max: 30, step: 0.1 }),
    preferredMinRange: prop.number(0.0, { label: 'Preferred Min Range (m)', min: 0, max: 25, step: 0.25 }),
    attackCooldown: prop.number(1.4, { label: 'Attack Cooldown (s)', min: 0.2, max: 10, step: 0.05 }),
    primaryDamage: prop.number(18, { label: 'Primary Damage', min: 0, max: 999, step: 1 }),
    secondaryDamage: prop.number(28, { label: 'Secondary Damage', min: 0, max: 999, step: 1 }),
    aoeRadius: prop.number(2.4, { label: 'AoE Radius (m)', min: 0.2, max: 15, step: 0.1 }),
    damageType: prop.string('electric', { label: 'Damage Type' }),
    projectileSpeed: prop.number(18, { label: 'Projectile Speed (m/s)', min: 1, max: 60, step: 0.5 }),
    burstCount: prop.number(1, { label: 'Burst Count', min: 1, max: 6, step: 1 }),
    firePoolDuration: prop.number(0, { label: 'Fire Pool Duration (0 = Frag)', min: 0, max: 20, step: 0.25 }),
    firePoolTickDamage: prop.number(5, { label: 'Fire Pool Tick Damage', min: 0, max: 200, step: 1 }),
    firePoolTickInterval: prop.number(0.4, { label: 'Fire Pool Tick Interval (s)', min: 0.1, max: 3, step: 0.05 }),
    selfDestructFuseSec: prop.number(0.72, { label: 'Self-Destruct Fuse (s)', min: 0.2, max: 5, step: 0.05 }),
    knockbackForce: prop.number(2.4, { label: 'Knockback Force', min: 0, max: 20, step: 0.2 }),
    cameraShakeRow: prop.string('', { label: 'Camera Shake Row' }),
    anims: prop.struct(
      {
        idle: prop.asset('animation', { label: 'Idle', default: '' }),
        runStart: prop.asset('animation', { label: 'Run Start', default: '' }),
        runLoop: prop.asset('animation', { label: 'Run Loop', default: '' }),
        runStop: prop.asset('animation', { label: 'Run Stop', default: '' }),
        chargeStart: prop.asset('animation', { label: 'Charge Start', default: '' }),
        chargeLoop: prop.asset('animation', { label: 'Charge Loop', default: '' }),
        attackPrimary: prop.asset('animation', { label: 'Primary Attack', default: '' }),
        attackSecondary: prop.asset('animation', { label: 'Secondary Attack', default: '' }),
        hitReact: prop.asset('animation', { label: 'Hit React', default: '' }),
        death: prop.asset('animation', { label: 'Death', default: '' }),
      },
      { label: 'Animations' },
    ),
    vfx: prop.struct(
      {
        idleFx: prop.asset('vfx', { label: 'Idle FX', default: '' }),
        primaryFx: prop.asset('vfx', { label: 'Primary FX', default: '' }),
        secondaryFx: prop.asset('vfx', { label: 'Secondary FX', default: '' }),
        projectileFx: prop.asset('vfx', { label: 'Projectile FX', default: '' }),
        impactFx: prop.asset('vfx', { label: 'Impact FX', default: '' }),
        telegraphFx: prop.asset('vfx', { label: 'Telegraph FX', default: '' }),
        zoneFx: prop.asset('vfx', { label: 'Danger Zone FX', default: '' }),
        hazardFx: prop.asset('vfx', { label: 'Ground Hazard FX', default: '' }),
        trailFx: prop.asset('vfx', { label: 'Trail FX', default: '' }),
        deathFx: prop.asset('vfx', { label: 'Death FX', default: '' }),
      },
      { label: 'VFX Config' },
    ),
    overloadOverlayMat: prop.asset('material', { label: 'Overload Overlay Material', default: '' }),
    hitFlashOverlayMat: prop.asset('material', { label: 'Hit Flash Overlay Material', default: '' }),
  },
});

export const ElementalSurfaceConfigSchema = defineDataSchema({
  id: 'Game.ElementalSurfaceConfig',
  label: 'Elemental Surface Config',
  category: 'Combat',
  description: 'Parameters for 4 elemental ground surfaces (Fire/Ice/Electric/Poison) and 6 pairwise reactions.',
  usage: 'table',
  fields: {
    displayName: prop.string('Elemental Surface', { label: 'Display Name' }),
    cellSize: prop.number(0.4, { label: 'Cell Size (m)', min: 0.2, max: 2.0, step: 0.05, unit: 'm' }),
    durationSec: prop.number(6.0, { label: 'Default Duration (s)', min: 0.5, max: 60.0, step: 0.25, unit: 's' }),
    tickIntervalSec: prop.number(0.4, { label: 'Tick Interval (s)', min: 0.1, max: 5.0, step: 0.05, unit: 's' }),
    tickDamage: prop.number(8, { label: 'Tick Damage', min: 0, max: 999, step: 1 }),
    slowFactor: prop.number(0.0, { label: 'Move Slow Factor', min: 0, max: 0.9, step: 0.05 }),
    damageType: prop.string('fire', { label: 'Damage Type' }),
    // Reaction parameters (used on the "Reactions" row)
    thermoBaseIntervalSec: prop.number(2.1, { label: 'Fire+Elec Base Interval (s)', min: 0.2, max: 10.0, step: 0.05 }),
    thermoMinIntervalSec: prop.number(0.45, { label: 'Fire+Elec Min Interval (s)', min: 0.15, max: 5.0, step: 0.05 }),
    thermoWarnSec: prop.number(0.35, { label: 'Fire+Elec Telegraph (s)', min: 0.1, max: 2.0, step: 0.05 }),
    thermoStrikeRadius: prop.number(1.8, { label: 'Fire+Elec Strike Radius (m)', min: 0.4, max: 8.0, step: 0.1 }),
    thermoStrikeDamage: prop.number(24, { label: 'Fire+Elec Strike Damage', min: 0, max: 999, step: 1 }),
    igniteWaveDelaySec: prop.number(0.045, { label: 'Fire+Poison Wave Delay (s)', min: 0.01, max: 0.5, step: 0.005 }),
    igniteBlastRadius: prop.number(1.0, { label: 'Fire+Poison Cell AoE Radius (m)', min: 0.3, max: 5.0, step: 0.1 }),
    igniteBlastDamage: prop.number(18, { label: 'Fire+Poison Blast Damage', min: 0, max: 999, step: 1 }),
    igniteHitDebounceSec: prop.number(0.15, { label: 'Fire+Poison Target Debounce (s)', min: 0.02, max: 1.0, step: 0.01 }),
    superconductRatio: prop.number(0.65, { label: 'Ice+Elec Chain Ratio', min: 0.1, max: 2.0, step: 0.05 }),
    superconductMinDamage: prop.number(12, { label: 'Ice+Elec Min Chain Damage', min: 0, max: 500, step: 1 }),
    superconductCooldownSec: prop.number(0.25, { label: 'Ice+Elec Chain Cooldown (s)', min: 0.05, max: 2.0, step: 0.05 }),
    superconductVulnBonus: prop.number(0.15, { label: 'Ice+Elec Vulnerability Bonus', min: 0, max: 1.0, step: 0.05 }),
    superconductVulnDurationSec: prop.number(2.0, { label: 'Ice+Elec Vulnerability Sec', min: 0.2, max: 15.0, step: 0.1 }),
    cryoPoisonBonusSec: prop.number(3.0, { label: 'Ice+Poison Bonus Duration (s)', min: 0, max: 30.0, step: 0.25 }),
    electricPoisonSpreadSpeedMps: prop.number(2.4, { label: 'Elec+Poison Spread (m/s)', min: 0.4, max: 20.0, step: 0.2 }),
  },
});
