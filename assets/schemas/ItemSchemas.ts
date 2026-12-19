import { defineDataSchema, prop } from 'dojo/script';

export const ITEM_TYPES = [
  'main_weapon',
  'invention',
  'exoskeleton',
  'consumable',
] as const;

export const ItemConfigSchema = defineDataSchema({
  id: 'Game.ItemConfig',
  label: 'Equipment & Item Config',
  category: 'Gameplay',
  description:
    'DataTable row schema for equipment, inventions, exoskeletons, and stackable consumables with 1-6 rarity tiers.',
  usage: 'table',
  fields: {
    displayName: prop.string('Unnamed Item', { label: 'Display Name' }),
    description: prop.string('', { label: 'Description', multiline: true }),
    itemType: prop.enum('invention', ITEM_TYPES, { label: 'Item Type' }),
    rarity: prop.number(1, { label: 'Rarity Tier (1-6)', min: 1, max: 6, step: 1 }),
    stackable: prop.boolean(false, { label: 'Stackable' }),
    maxStack: prop.number(1, { label: 'Max Stack', min: 1, max: 999, step: 1 }),
    modelAsset: prop.asset('model', { label: '3D Model (.glb)', default: '' }),
    iconAsset: prop.string('', { label: '2D UI Icon (relative to assets/)' }),
    dropScale: prop.number(1.0, { label: 'Ground Drop Scale', min: 0.1, max: 5.0, step: 0.05 }),
    attachBone: prop.string('', { label: 'Equip Attach Bone (Optional)' }),
    attachOffset: prop.vec3([0, 0.08, -0.22], { label: 'Equip Attach Offset' }),
    shield: prop.struct(
      {
        enabled: prop.boolean(false, { label: 'Grants Energy Shield' }),
        maxShield: prop.number(120, { label: 'Max Shield', min: 1, max: 10000, step: 5 }),
        regenPerSecond: prop.number(25, { label: 'Regen / Sec', min: 0, max: 1000, step: 1 }),
        regenDelay: prop.number(3.5, { label: 'Regen Delay (s)', min: 0, max: 30, step: 0.25 }),
        overlayMaterial: prop.asset('material', {
          label: 'Shield Overlay Material',
          default: 'materials/DuneShield.dmat.json',
        }),
      },
      { label: 'Shield Stats' },
    ),
    consumable: prop.struct(
      {
        healAmount: prop.number(0, { label: 'Heal HP', min: 0, max: 5000, step: 5 }),
        manaRestore: prop.number(0, { label: 'Restore Mana', min: 0, max: 5000, step: 5 }),
        shieldRestore: prop.number(0, { label: 'Restore Shield', min: 0, max: 5000, step: 5 }),
        cooldownSec: prop.number(1.0, { label: 'Use Cooldown (s)', min: 0, max: 60, step: 0.1 }),
      },
      { label: 'Consumable Effect' },
    ),
  },
});
