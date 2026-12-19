import { defineScript, type ScriptVec3 } from 'dojo/script';

export type ItemType = 'main_weapon' | 'invention' | 'exoskeleton' | 'consumable';
export type RarityTier = 1 | 2 | 3 | 4 | 5 | 6;

export interface ItemShieldConfig {
  readonly enabled: boolean;
  readonly maxShield: number;
  readonly regenPerSecond: number;
  readonly regenDelay: number;
  readonly overlayMaterial: string;
}

export interface ItemConsumableConfig {
  readonly healAmount: number;
  readonly manaRestore: number;
  readonly shieldRestore: number;
  readonly cooldownSec: number;
}

export interface ItemConfigRow {
  readonly [key: string]: unknown;
  readonly displayName: string;
  readonly description: string;
  readonly itemType: ItemType;
  readonly rarity: number;
  readonly stackable: boolean;
  readonly maxStack: number;
  readonly modelAsset: string;
  readonly iconAsset: string;
  readonly dropScale: number;
  readonly attachBone: string;
  readonly attachOffset: readonly [number, number, number];
  readonly shield: ItemShieldConfig;
  readonly consumable: ItemConsumableConfig;
}

export interface RarityVisualMeta {
  readonly tier: RarityTier;
  readonly label: string;
  readonly shortTag: string;
  /** Primary sRGB hex color for UI borders, text, and Borderlands 3 loot beam core. */
  readonly color: string;
  /** Secondary deeper sRGB hex color for outer loot beam aura & gradients. */
  readonly outerColor: string;
  /** Subtle dark slot background tint (sRGBA hex). */
  readonly slotBg: string;
  /** Loot beam height scale multiplier (1 = white lowest, 6 = orange tallest). */
  readonly beamHeightScale: number;
  /** Loot beam HDR intensity multiplier. */
  readonly beamIntensity: number;
}

/**
 * 1-6 Rarity Tiers strictly matching specification:
 * 1: White, 2: Green, 3: Blue, 4: Purple, 5: Gold, 6: Orange.
 */
export const RARITY_TABLE: Readonly<Record<RarityTier, RarityVisualMeta>> = Object.freeze({
  1: {
    tier: 1,
    label: '1级 · 普通',
    shortTag: 'T1 普通',
    color: '#E6ECF5',
    outerColor: '#8B9BB2',
    slotBg: '#1c222ce8',
    beamHeightScale: 0.72,
    beamIntensity: 1.05,
  },
  2: {
    tier: 2,
    label: '2级 · 精良',
    shortTag: 'T2 精良',
    color: '#39E57A',
    outerColor: '#10873E',
    slotBg: '#12261ce8',
    beamHeightScale: 0.88,
    beamIntensity: 1.25,
  },
  3: {
    tier: 3,
    label: '3级 · 稀有',
    shortTag: 'T3 稀有',
    color: '#3BA7FF',
    outerColor: '#0E58B8',
    slotBg: '#112136e8',
    beamHeightScale: 1.05,
    beamIntensity: 1.45,
  },
  4: {
    tier: 4,
    label: '4级 · 史诗',
    shortTag: 'T4 史诗',
    color: '#B85CFF',
    outerColor: '#661EB3',
    slotBg: '#211532e8',
    beamHeightScale: 1.24,
    beamIntensity: 1.65,
  },
  5: {
    tier: 5,
    label: '5级 · 臻金',
    shortTag: 'T5 臻金',
    color: '#F7D23E',
    outerColor: '#B88208',
    slotBg: '#2c2410e8',
    beamHeightScale: 1.44,
    beamIntensity: 1.9,
  },
  6: {
    tier: 6,
    label: '6级 · 烈橙',
    shortTag: 'T6 烈橙',
    color: '#FF6219',
    outerColor: '#BA2900',
    slotBg: '#30170ee8',
    beamHeightScale: 1.68,
    beamIntensity: 2.25,
  },
});

export function clampRarityTier(raw: number | undefined): RarityTier {
  const n = Math.round(Number(raw) || 1);
  if (n <= 1) return 1;
  if (n === 2) return 2;
  if (n === 3) return 3;
  if (n === 4) return 4;
  if (n === 5) return 5;
  return 6;
}

export function getRarityMeta(raw: number | undefined): RarityVisualMeta {
  return RARITY_TABLE[clampRarityTier(raw)];
}

export const ITEM_TYPE_LABELS: Readonly<Record<ItemType, string>> = Object.freeze({
  main_weapon: '主武器',
  invention: '发明物',
  exoskeleton: '外骨骼',
  consumable: '可使用物品',
});

export type InventoryZone =
  | 'mainWeapon'
  | 'invention'
  | 'exoskeleton'
  | 'quickUse'
  | 'backpack';

export interface InventorySlotRef {
  readonly zone: InventoryZone;
  readonly index: number;
}

export interface InventoryItemStack {
  readonly itemId: string;
  readonly rarity: RarityTier;
  quantity: number;
}

export function slotAcceptsItemType(zone: InventoryZone, itemType: ItemType): boolean {
  switch (zone) {
    case 'mainWeapon':
      return itemType === 'main_weapon';
    case 'invention':
      return itemType === 'invention';
    case 'exoskeleton':
      return itemType === 'exoskeleton';
    case 'quickUse':
      return itemType === 'consumable';
    case 'backpack':
      return true;
  }
}

export const BACKPACK_COLS = 6;
export const BACKPACK_ROWS = 6;
export const BACKPACK_CAPACITY = BACKPACK_COLS * BACKPACK_ROWS; // 36
export const QUICK_USE_CAPACITY = 4;

// World / Entity Signal Constants (pure PIE-isolated communication)
export const SIGNAL_LOOT_REGISTER = 'inventory:lootRegister';
export const SIGNAL_LOOT_UNREGISTER = 'inventory:lootUnregister';
export const SIGNAL_LOOT_SPAWN_DROP = 'inventory:lootSpawnDrop';
export const SIGNAL_LOOT_PICKED_UP = 'inventory:lootPickedUp';
export const SIGNAL_LOOT_QUERY_ALL = 'inventory:lootQueryAll';
export const SIGNAL_INVENTORY_STATE_CHANGED = 'inventory:stateChanged';
export const SIGNAL_INVENTORY_ACTION = 'inventory:uiAction';
export const SIGNAL_SHIELD_SET_CONFIG = 'shield:setConfig';
export const SIGNAL_SHIELD_RESTORE = 'shield:restore';
export const SIGNAL_SHIELD_STATE_CHANGED = 'shield:stateChanged';
export const SIGNAL_COMBAT_RESTORE_MANA = 'combat:restoreMana';

export interface WorldLootEntry {
  readonly lootId: string;
  readonly entityId: string;
  readonly itemId: string;
  readonly rarity: RarityTier;
  readonly quantity: number;
  readonly position: ScriptVec3;
  readonly pickupRadius: number;
  readonly isDynamic: boolean;
}

export interface ShieldRuntimeConfig {
  readonly enabled: boolean;
  readonly maxShield: number;
  readonly regenPerSecond: number;
  readonly regenDelay: number;
  readonly overlayMaterial: string;
  readonly sourceItemName?: string;
}

export interface ShieldRuntimeSnapshot {
  readonly active: boolean;
  readonly current: number;
  readonly max: number;
  readonly ratio: number;
  readonly regenPerSecond: number;
  readonly regenDelay: number;
  readonly regenDelayRemaining: number;
  readonly regenerating: boolean;
  readonly lastHitTime: number;
  readonly sourceItemName: string;
}

export interface InventoryUiSnapshot {
  readonly isOpen: boolean;
  readonly mainWeapon: InventoryItemStack | null;
  readonly invention: InventoryItemStack | null;
  readonly exoskeleton: InventoryItemStack | null;
  readonly quickUse: readonly (InventoryItemStack | null)[];
  readonly backpack: readonly (InventoryItemStack | null)[];
  readonly quickCooldowns: readonly number[];
  readonly quickCooldownTotals: readonly number[];
  readonly nearbyLoot: {
    readonly lootId: string;
    readonly itemId: string;
    readonly displayName: string;
    readonly rarity: RarityTier;
    readonly quantity: number;
    readonly itemType: ItemType;
  } | null;
  readonly shield: ShieldRuntimeSnapshot;
  readonly toastText: string;
  readonly toastColor: string;
  readonly revision: number;
}

export default defineScript({
  displayName: 'Item & Equipment Types',
  description: 'Shared 1-6 rarity metadata, inventory slot validation, and equipment/shield signal contracts.',
});
