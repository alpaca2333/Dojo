import { defineScript, prop } from 'dojo/script';
import { healEntity } from '../Health';
import {
  BACKPACK_CAPACITY,
  ITEM_TYPE_LABELS,
  QUICK_USE_CAPACITY,
  SIGNAL_COMBAT_RESTORE_MANA,
  SIGNAL_INVENTORY_ACTION,
  SIGNAL_INVENTORY_STATE_CHANGED,
  SIGNAL_LOOT_PICKED_UP,
  SIGNAL_LOOT_QUERY_ALL,
  SIGNAL_LOOT_SPAWN_DROP,
  SIGNAL_SHIELD_RESTORE,
  SIGNAL_SHIELD_SET_CONFIG,
  SIGNAL_SHIELD_STATE_CHANGED,
  slotAcceptsItemType,
  type InventoryItemStack,
  type InventorySlotRef,
  type InventoryUiSnapshot,
  type ItemConfigRow,
  type RarityTier,
  type ShieldRuntimeSnapshot,
  type WorldLootEntry,
} from './ItemTypes';
import type { LootQueryCarrier } from './WorldLootManager';

export type InventoryUiAction =
  | { readonly type: 'toggleOpen'; readonly open?: boolean }
  | { readonly type: 'moveOrSwap'; readonly from: InventorySlotRef; readonly to: InventorySlotRef }
  | { readonly type: 'quickEquipOrUnequip'; readonly slot: InventorySlotRef }
  | { readonly type: 'dropSlot'; readonly slot: InventorySlotRef }
  | { readonly type: 'useQuickSlot'; readonly index: number }
  | { readonly type: 'pickupNearby' };

interface PlayerInventoryState {
  [key: string]: unknown;
  isOpen: boolean;
  mainWeapon: InventoryItemStack | null;
  invention: InventoryItemStack | null;
  exoskeleton: InventoryItemStack | null;
  quickUse: Array<InventoryItemStack | null>;
  backpack: Array<InventoryItemStack | null>;
  quickCooldowns: number[];
  quickCooldownTotals: number[];
  nearbyLoot: InventoryUiSnapshot['nearbyLoot'];
  shieldSnap: ShieldRuntimeSnapshot;
  toastText: string;
  toastColor: string;
  toastTimer: number;
  revision: number;
  dirty: boolean;
  attachedInventionId: string | null;
  attachedInventionItemId: string | null;
  attachedInventionBone: string;
  attachedInventionOffset: readonly [number, number, number];
}

const EMPTY_SHIELD_SNAPSHOT: ShieldRuntimeSnapshot = {
  active: false,
  current: 0,
  max: 0,
  ratio: 0,
  regenPerSecond: 0,
  regenDelay: 0,
  regenDelayRemaining: 0,
  regenerating: false,
  lastHitTime: -10,
  sourceItemName: '',
};

const QUICK_KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4'] as const;

export default defineScript({
  displayName: 'Player Inventory & Equipment',
  description:
    'Authoritative player equipment & 6x6 backpack system: 1 Main Weapon, 1 Invention, 1 Exoskeleton, 4 Quick-Use (1-4), 36 Backpack cells, smart pickup, stacking, and ground drops.',

  props: {
    itemTable: prop.asset('data_table', {
      default: 'data/Items.dtable.json',
      label: 'Item DataTable',
    }),
    pickupKey: prop.string('KeyG', { label: 'Pickup Key Code' }),
    toggleBagKey: prop.string('Tab', { label: 'Toggle Inventory Key Code' }),
    logEvents: prop.boolean(false, { label: 'Log Inventory Events' }),
  },

  state: (): PlayerInventoryState => ({
    isOpen: false,
    mainWeapon: null,
    invention: null,
    exoskeleton: null,
    quickUse: [null, null, null, null],
    backpack: Array.from({ length: BACKPACK_CAPACITY }, () => null),
    quickCooldowns: [0, 0, 0, 0],
    quickCooldownTotals: [0, 0, 0, 0],
    nearbyLoot: null,
    shieldSnap: EMPTY_SHIELD_SNAPSHOT,
    toastText: '',
    toastColor: '#3BA7FF',
    toastTimer: 0,
    revision: 0,
    dirty: true,
    attachedInventionId: null,
    attachedInventionItemId: null,
    attachedInventionBone: '',
    attachedInventionOffset: [0, 0, 0],
  }),

  onStart({ entity, props, state, world, log }) {
    const getConfig = (itemId: string): Readonly<ItemConfigRow> | undefined =>
      world.data.getTableRow<ItemConfigRow>(props.itemTable, itemId);

    const setToast = (text: string, color = '#3BA7FF', duration = 2.4) => {
      state.toastText = text;
      state.toastColor = color;
      state.toastTimer = duration;
      state.dirty = true;
    };

    const getSlot = (ref: InventorySlotRef): InventoryItemStack | null => {
      switch (ref.zone) {
        case 'mainWeapon':
          return state.mainWeapon;
        case 'invention':
          return state.invention;
        case 'exoskeleton':
          return state.exoskeleton;
        case 'quickUse':
          return ref.index >= 0 && ref.index < QUICK_USE_CAPACITY ? state.quickUse[ref.index] : null;
        case 'backpack':
          return ref.index >= 0 && ref.index < BACKPACK_CAPACITY ? state.backpack[ref.index] : null;
      }
    };

    const setSlot = (ref: InventorySlotRef, stack: InventoryItemStack | null) => {
      switch (ref.zone) {
        case 'mainWeapon':
          state.mainWeapon = stack;
          break;
        case 'invention':
          state.invention = stack;
          break;
        case 'exoskeleton':
          state.exoskeleton = stack;
          break;
        case 'quickUse':
          if (ref.index >= 0 && ref.index < QUICK_USE_CAPACITY) {
            state.quickUse[ref.index] = stack;
          }
          break;
        case 'backpack':
          if (ref.index >= 0 && ref.index < BACKPACK_CAPACITY) {
            state.backpack[ref.index] = stack;
          }
          break;
      }
      state.dirty = true;
    };

    const syncEquippedEffects = () => {
      // Check active equipment slots ONLY (backpack items NEVER take effect)
      const activeStacks = [state.invention, state.exoskeleton, state.mainWeapon];
      let shieldCfg: {
        enabled: boolean;
        maxShield: number;
        regenPerSecond: number;
        regenDelay: number;
        overlayMaterial: string;
        sourceItemName?: string;
      } = {
        enabled: false,
        maxShield: 0,
        regenPerSecond: 0,
        regenDelay: 0,
        overlayMaterial: '',
      };

      for (const st of activeStacks) {
        if (!st) continue;
        const cfg = getConfig(st.itemId);
        if (cfg?.shield?.enabled && cfg.shield.maxShield > 0) {
          shieldCfg = {
            enabled: true,
            maxShield: cfg.shield.maxShield,
            regenPerSecond: cfg.shield.regenPerSecond,
            regenDelay: cfg.shield.regenDelay,
            overlayMaterial: cfg.shield.overlayMaterial,
            sourceItemName: cfg.displayName,
          };
          break;
        }
      }

      entity.emit(SIGNAL_SHIELD_SET_CONFIG, shieldCfg);

      // Sync optional 3D Avatar visual for equipped invention (triangular energy shield generator on back)
      const invItem = state.invention;
      const invCfg = invItem ? getConfig(invItem.itemId) : undefined;
      const wantModel = Boolean(invItem && invCfg?.modelAsset && invCfg.attachBone);
      if (!wantModel) {
        if (state.attachedInventionId) {
          world.actions.destroyDynamicEntity(state.attachedInventionId);
          state.attachedInventionId = null;
          state.attachedInventionItemId = null;
        }
      } else if (invItem && invCfg && state.attachedInventionItemId !== invItem.itemId) {
        if (state.attachedInventionId) {
          world.actions.destroyDynamicEntity(state.attachedInventionId);
        }
        const attachId = `__pie_equip_inv_${entity.id}`;
        const bonePose = world.anim.getBoneWorldPose(entity.id, invCfg.attachBone, invCfg.attachOffset);
        const pos = bonePose?.position ?? entity.transform.getWorldPosition();
        const spawned = world.actions.spawnDynamicModel({
          id: attachId,
          name: invCfg.displayName,
          modelPath: invCfg.modelAsset,
          position: [pos.x, pos.y, pos.z],
          scale: [0.58, 0.58, 0.58],
          gravityScale: 0,
          colliderSize: [0.01, 0.01, 0.01],
          worldOnlyCollision: true,
          castShadow: false,
          receiveShadow: false,
          visible: true,
          tags: ['equip_avatar'],
        });
        if (spawned) {
          world.setEntityPresentation?.(attachId, { visible: true, physicsEnabled: false });
        }
        state.attachedInventionId = spawned ? attachId : null;
        state.attachedInventionItemId = spawned ? invItem.itemId : null;
        state.attachedInventionBone = invCfg.attachBone;
        state.attachedInventionOffset = invCfg.attachOffset;
      }
    };

    const insertIntoArray = (
      arr: Array<InventoryItemStack | null>,
      itemId: string,
      rarity: RarityTier,
      qty: number,
      stackable: boolean,
      maxStack: number,
    ): number => {
      let remaining = qty;
      if (stackable && maxStack > 1) {
        for (let i = 0; i < arr.length && remaining > 0; i++) {
          const slot = arr[i];
          if (slot && slot.itemId === itemId && slot.rarity === rarity && slot.quantity < maxStack) {
            const add = Math.min(remaining, maxStack - slot.quantity);
            slot.quantity += add;
            remaining -= add;
          }
        }
      }
      for (let i = 0; i < arr.length && remaining > 0; i++) {
        if (!arr[i]) {
          const put = stackable ? Math.min(remaining, maxStack) : 1;
          arr[i] = { itemId, rarity, quantity: put };
          remaining -= put;
        }
      }
      return remaining;
    };

    /**
     * Smart pickup:
     * 1. Matching functional slot if empty (or stackable/empty Quick-Use slot for consumables).
     * 2. Spill overflow into 6x6 Main Backpack (does not take effect while in backpack).
     */
    const addItemSmart = (itemId: string, rarity: RarityTier, quantity: number): { added: number; equippedDirectly: boolean } => {
      const cfg = getConfig(itemId);
      if (!cfg) return { added: 0, equippedDirectly: false };
      const stackable = Boolean(cfg.stackable);
      const maxStack = stackable ? Math.max(1, Math.round(cfg.maxStack || 1)) : 1;
      let remaining = Math.max(1, Math.round(quantity));
      let equippedDirectly = false;

      if (cfg.itemType === 'main_weapon' && !state.mainWeapon && remaining > 0) {
        state.mainWeapon = { itemId, rarity, quantity: 1 };
        remaining -= 1;
        equippedDirectly = true;
      } else if (cfg.itemType === 'invention' && !state.invention && remaining > 0) {
        state.invention = { itemId, rarity, quantity: 1 };
        remaining -= 1;
        equippedDirectly = true;
      } else if (cfg.itemType === 'exoskeleton' && !state.exoskeleton && remaining > 0) {
        state.exoskeleton = { itemId, rarity, quantity: 1 };
        remaining -= 1;
        equippedDirectly = true;
      } else if (cfg.itemType === 'consumable') {
        const before = remaining;
        remaining = insertIntoArray(state.quickUse, itemId, rarity, remaining, stackable, maxStack);
        if (remaining < before) equippedDirectly = true;
      }

      if (remaining > 0) {
        remaining = insertIntoArray(state.backpack, itemId, rarity, remaining, stackable, maxStack);
      }

      const added = Math.max(0, quantity - remaining);
      if (added > 0) {
        state.dirty = true;
        if (equippedDirectly) {
          syncEquippedEffects();
        }
      }
      return { added, equippedDirectly };
    };

    const moveOrSwap = (from: InventorySlotRef, to: InventorySlotRef) => {
      if (from.zone === to.zone && from.index === to.index) return;
      const src = getSlot(from);
      if (!src) return;
      const srcCfg = getConfig(src.itemId);
      if (!srcCfg) return;

      if (!slotAcceptsItemType(to.zone, srcCfg.itemType)) {
        setToast(`槽位不匹配：${ITEM_TYPE_LABELS[srcCfg.itemType]} 无法放入该槽位`, '#ff5c6c');
        return;
      }

      const dst = getSlot(to);
      if (!dst) {
        // Move to empty slot
        setSlot(to, { ...src });
        setSlot(from, null);
        syncEquippedEffects();
        return;
      }

      const dstCfg = getConfig(dst.itemId);
      if (!dstCfg) return;

      // Stack merge when same item & stackable
      const maxStack = srcCfg.stackable ? Math.max(1, Math.round(srcCfg.maxStack || 1)) : 1;
      if (
        srcCfg.stackable &&
        maxStack > 1 &&
        src.itemId === dst.itemId &&
        src.rarity === dst.rarity &&
        dst.quantity < maxStack
      ) {
        const moveQty = Math.min(src.quantity, maxStack - dst.quantity);
        dst.quantity += moveQty;
        src.quantity -= moveQty;
        if (src.quantity <= 0) {
          setSlot(from, null);
        }
        state.dirty = true;
        syncEquippedEffects();
        return;
      }

      // Swap requires target item to also fit in source slot
      if (!slotAcceptsItemType(from.zone, dstCfg.itemType)) {
        setToast(`无法交换：${ITEM_TYPE_LABELS[dstCfg.itemType]} 不能放入源槽位`, '#ff5c6c');
        return;
      }

      setSlot(to, { ...src });
      setSlot(from, { ...dst });
      syncEquippedEffects();
    };

    const quickEquipOrUnequip = (ref: InventorySlotRef) => {
      const stack = getSlot(ref);
      if (!stack) return;
      const cfg = getConfig(stack.itemId);
      if (!cfg) return;

      if (ref.zone === 'backpack') {
        if (cfg.itemType === 'main_weapon') {
          moveOrSwap(ref, { zone: 'mainWeapon', index: 0 });
        } else if (cfg.itemType === 'invention') {
          moveOrSwap(ref, { zone: 'invention', index: 0 });
        } else if (cfg.itemType === 'exoskeleton') {
          moveOrSwap(ref, { zone: 'exoskeleton', index: 0 });
        } else if (cfg.itemType === 'consumable') {
          // Try stackable quick slot first, then empty quick slot, else swap slot 0
          const maxStack = cfg.stackable ? Math.max(1, cfg.maxStack) : 1;
          for (let i = 0; i < QUICK_USE_CAPACITY; i++) {
            const q = state.quickUse[i];
            if (q && q.itemId === stack.itemId && q.rarity === stack.rarity && q.quantity < maxStack) {
              moveOrSwap(ref, { zone: 'quickUse', index: i });
              return;
            }
          }
          for (let i = 0; i < QUICK_USE_CAPACITY; i++) {
            if (!state.quickUse[i]) {
              moveOrSwap(ref, { zone: 'quickUse', index: i });
              return;
            }
          }
          moveOrSwap(ref, { zone: 'quickUse', index: 0 });
        }
      } else {
        // Unequip functional/quick slot back into 6x6 backpack (merge or first empty)
        const maxStack = cfg.stackable ? Math.max(1, cfg.maxStack) : 1;
        if (cfg.stackable && maxStack > 1) {
          for (let i = 0; i < BACKPACK_CAPACITY; i++) {
            const b = state.backpack[i];
            if (b && b.itemId === stack.itemId && b.rarity === stack.rarity && b.quantity < maxStack) {
              moveOrSwap(ref, { zone: 'backpack', index: i });
              if (!getSlot(ref)) return;
            }
          }
        }
        for (let i = 0; i < BACKPACK_CAPACITY; i++) {
          if (!state.backpack[i]) {
            moveOrSwap(ref, { zone: 'backpack', index: i });
            return;
          }
        }
        setToast('主背包已满，无法卸下', '#ff5c6c');
      }
    };

    const dropSlot = (ref: InventorySlotRef) => {
      const stack = getSlot(ref);
      if (!stack) return;
      const cfg = getConfig(stack.itemId);
      setSlot(ref, null);
      syncEquippedEffects();

      // Drop 1.2m in front of player facing direction
      const pos = entity.transform.getWorldPosition();
      const q = entity.transform.getWorldQuaternion();
      const fx = 2 * (q.x * q.z + q.w * q.y);
      const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
      const fLen = Math.hypot(fx, fz) || 1;
      const dropPos = {
        x: pos.x + (fx / fLen) * 1.25,
        y: pos.y,
        z: pos.z + (fz / fLen) * 1.25,
      };

      world.signals.emit(SIGNAL_LOOT_SPAWN_DROP, {
        itemId: stack.itemId,
        rarity: stack.rarity,
        quantity: stack.quantity,
        position: dropPos,
      });
      setToast(`已丢弃：${cfg?.displayName ?? stack.itemId} ×${stack.quantity}`, '#a4b4c8', 1.8);
      if (props.logEvents) log.info(`Dropped ${stack.itemId} x${stack.quantity}`);
    };

    const useQuickSlot = (index: number) => {
      if (index < 0 || index >= QUICK_USE_CAPACITY) return;
      if (state.quickCooldowns[index] > 0) return;
      const stack = state.quickUse[index];
      if (!stack) return;
      const cfg = getConfig(stack.itemId);
      if (!cfg || cfg.itemType !== 'consumable') return;

      const cons = cfg.consumable;
      let usedEffect = false;
      if (cons.healAmount > 0) {
        const res = healEntity(entity, cons.healAmount, { sourceEntityId: entity.id });
        if (res.applied) usedEffect = true;
      }
      if (cons.manaRestore > 0) {
        entity.emit(SIGNAL_COMBAT_RESTORE_MANA, { amount: cons.manaRestore });
        usedEffect = true;
      }
      if (cons.shieldRestore > 0) {
        entity.emit(SIGNAL_SHIELD_RESTORE, { amount: cons.shieldRestore });
        usedEffect = true;
      }

      if (!usedEffect) {
        setToast(`${cfg.displayName}：当前状态已满，无需使用`, '#94a3b8', 1.5);
        return;
      }

      stack.quantity -= 1;
      if (stack.quantity <= 0) {
        state.quickUse[index] = null;
      }
      const cd = Math.max(0.15, cons.cooldownSec || 1.0);
      state.quickCooldowns[index] = cd;
      state.quickCooldownTotals[index] = cd;
      state.dirty = true;
      setToast(`使用了 ${cfg.displayName}`, '#39E57A', 1.4);
      if (props.logEvents) log.info(`Used quick slot ${index + 1}: ${cfg.displayName}`);
    };

    const pickupNearby = () => {
      const target = state.nearbyLoot;
      if (!target) return;
      const { added, equippedDirectly } = addItemSmart(target.itemId, target.rarity, target.quantity);
      if (added <= 0) {
        setToast('背包已满，无法拾取！', '#ff5c6c');
        return;
      }
      world.signals.emit(SIGNAL_LOOT_PICKED_UP, { lootId: target.lootId });
      const where = equippedDirectly ? '已直接装入功能槽' : '已放入主背包';
      setToast(`拾取 ${target.displayName} ×${added}（${where}）`, '#3BA7FF', 2.0);
      state.nearbyLoot = null;
      state.dirty = true;
      if (props.logEvents) log.info(`Picked up ${target.itemId} x${added} (${where})`);
    };

    entity.on<ShieldRuntimeSnapshot>(SIGNAL_SHIELD_STATE_CHANGED, (snap) => {
      if (!snap) return;
      state.shieldSnap = snap;
      if (state.isOpen) {
        state.dirty = true;
      }
    });

    entity.on<InventoryUiAction>(SIGNAL_INVENTORY_ACTION, (action) => {
      if (!action) return;
      switch (action.type) {
        case 'toggleOpen':
          state.isOpen = action.open !== undefined ? action.open : !state.isOpen;
          state.dirty = true;
          break;
        case 'moveOrSwap':
          moveOrSwap(action.from, action.to);
          break;
        case 'quickEquipOrUnequip':
          quickEquipOrUnequip(action.slot);
          break;
        case 'dropSlot':
          dropSlot(action.slot);
          break;
        case 'useQuickSlot':
          useQuickSlot(action.index);
          break;
        case 'pickupNearby':
          pickupNearby();
          break;
      }
    });

    // Store action helpers on non-serialized fields for onFixedUpdate
    (state as Record<string, unknown>).__pickupNearby = pickupNearby;
    (state as Record<string, unknown>).__useQuickSlot = useQuickSlot;

    syncEquippedEffects();
    state.dirty = true;
  },

  onFixedUpdate({ entity, props, state, world, input }, dt) {
    // Tick toast & quick-use cooldowns
    if (state.toastTimer > 0) {
      state.toastTimer = Math.max(0, state.toastTimer - dt);
      if (state.toastTimer === 0 && state.toastText) {
        state.toastText = '';
        state.dirty = true;
      }
    }
    for (let i = 0; i < QUICK_USE_CAPACITY; i++) {
      if (state.quickCooldowns[i] > 0) {
        const prev = state.quickCooldowns[i];
        state.quickCooldowns[i] = Math.max(0, prev - dt);
        // Quantize UI updates to ~15Hz during active cooldowns to keep UI ultra-light
        if (
          state.quickCooldowns[i] === 0 ||
          Math.floor(prev * 15) !== Math.floor(state.quickCooldowns[i] * 15)
        ) {
          state.dirty = true;
        }
      }
    }

    // Tab toggles fullscreen inventory; Escape closes it
    if (input.wasKeyPressed(props.toggleBagKey || 'Tab')) {
      state.isOpen = !state.isOpen;
      state.dirty = true;
    } else if (state.isOpen && input.wasKeyPressed('Escape')) {
      state.isOpen = false;
      state.dirty = true;
    }

    // Follow bone for equipped 3D triangular shield generator avatar
    if (state.attachedInventionId && state.attachedInventionBone) {
      const avatar = world.getEntity(state.attachedInventionId);
      const pose = world.anim.getBoneWorldPose(
        entity.id,
        state.attachedInventionBone,
        state.attachedInventionOffset,
      );
      if (avatar && pose) {
        avatar.transform.setPosition(pose.position.x, pose.position.y, pose.position.z);
        // Align roughly to player yaw
        const rot = entity.transform.toDoc().rotation;
        avatar.transform.setRotationDeg(rot[0], rot[1], rot[2]);
      }
    }

    // Scan nearby ground loot entries
    const carrier: LootQueryCarrier = {};
    world.signals.emit(SIGNAL_LOOT_QUERY_ALL, carrier);
    const allLoot: WorldLootEntry[] = carrier.entries ?? [];
    const playerPos = entity.transform.getWorldPosition();
    let best: WorldLootEntry | null = null;
    let bestDistSq = Infinity;
    for (let i = 0; i < allLoot.length; i++) {
      const item = allLoot[i];
      const dx = item.position.x - playerPos.x;
      const dz = item.position.z - playerPos.z;
      const dy = Math.abs(item.position.y - playerPos.y);
      const r = item.pickupRadius;
      const dSq = dx * dx + dz * dz;
      if (dSq <= r * r && dy <= 2.2 && dSq < bestDistSq) {
        bestDistSq = dSq;
        best = item;
      }
    }

    const prevLootId = state.nearbyLoot?.lootId ?? null;
    const nextLootId = best?.lootId ?? null;
    if (prevLootId !== nextLootId) {
      if (best) {
        const cfg = world.data.getTableRow<ItemConfigRow>(props.itemTable, best.itemId);
        state.nearbyLoot = {
          lootId: best.lootId,
          itemId: best.itemId,
          displayName: cfg?.displayName ?? best.itemId,
          rarity: best.rarity,
          quantity: best.quantity,
          itemType: cfg?.itemType ?? 'invention',
        };
      } else {
        state.nearbyLoot = null;
      }
      state.dirty = true;
    }

    // Gameplay shortcuts when inventory modal is closed
    if (!state.isOpen) {
      if (state.nearbyLoot && input.wasKeyPressed(props.pickupKey || 'KeyG')) {
        const fn = (state as Record<string, unknown>).__pickupNearby as (() => void) | undefined;
        fn?.();
      }
      const useFn = (state as Record<string, unknown>).__useQuickSlot as ((idx: number) => void) | undefined;
      for (let i = 0; i < QUICK_KEYS.length; i++) {
        if (input.wasKeyPressed(QUICK_KEYS[i])) {
          useFn?.(i);
        }
      }
    }

    // Broadcast updated snapshot to InventoryUi.ts only when dirty
    if (state.dirty) {
      state.dirty = false;
      state.revision += 1;
      const snap: InventoryUiSnapshot = {
        isOpen: state.isOpen,
        mainWeapon: state.mainWeapon ? { ...state.mainWeapon } : null,
        invention: state.invention ? { ...state.invention } : null,
        exoskeleton: state.exoskeleton ? { ...state.exoskeleton } : null,
        quickUse: state.quickUse.map((s) => (s ? { ...s } : null)),
        backpack: state.backpack.map((s) => (s ? { ...s } : null)),
        quickCooldowns: state.quickCooldowns.slice(),
        quickCooldownTotals: state.quickCooldownTotals.slice(),
        nearbyLoot: state.nearbyLoot ? { ...state.nearbyLoot } : null,
        shield: state.shieldSnap,
        toastText: state.toastText,
        toastColor: state.toastColor,
        revision: state.revision,
      };
      entity.emit(SIGNAL_INVENTORY_STATE_CHANGED, snap);
    }
  },

  onDestroy({ state, world }) {
    if (state.attachedInventionId) {
      world.actions.destroyDynamicEntity(state.attachedInventionId);
      state.attachedInventionId = null;
    }
  },
});
