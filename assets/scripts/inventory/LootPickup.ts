import { defineScript, prop, type VfxHandle } from 'dojo/script';
import {
  clampRarityTier,
  getRarityMeta,
  SIGNAL_LOOT_PICKED_UP,
  SIGNAL_LOOT_REGISTER,
  SIGNAL_LOOT_UNREGISTER,
  type ItemConfigRow,
  type RarityTier,
} from './ItemTypes';

const LOOT_BEAM_VFX = 'vfx/items/VFX_Loot_Beam.dvfx.json';

interface LootPickupState {
  [key: string]: unknown;
  lootId: string;
  pickedUp: boolean;
  rarity: RarityTier;
  baseX: number;
  baseY: number;
  baseZ: number;
  phase: number;
  beamHandle: VfxHandle | null;
}

export default defineScript({
  displayName: 'World Loot Pickup',
  description:
    'Ground loot drop with hovering 3D model and Borderlands 3 style rarity indicator beam (tiers 1-6).',

  props: {
    itemTable: prop.asset('data_table', {
      default: 'data/Items.dtable.json',
      label: 'Item DataTable',
    }),
    itemId: prop.string('tri_energy_shield_t3', { label: 'Item Row ID' }),
    quantity: prop.number(1, { label: 'Quantity', min: 1, max: 999, step: 1 }),
    rarityOverride: prop.number(0, { label: 'Rarity Override (0 = Table Default)', min: 0, max: 6, step: 1 }),
    pickupRadius: prop.number(2.3, { label: 'Pickup Radius (m)', min: 0.5, max: 8, step: 0.1 }),
    hoverHeight: prop.number(0.36, { label: 'Hover Height (m)', min: 0.05, max: 2, step: 0.02 }),
    spinSpeedDeg: prop.number(58, { label: 'Spin Speed (deg/s)', min: 0, max: 360, step: 5 }),
  },

  state: (): LootPickupState => ({
    lootId: '',
    pickedUp: false,
    rarity: 1,
    baseX: 0,
    baseY: 0,
    baseZ: 0,
    phase: 0,
    beamHandle: null,
  }),

  onStart({ entity, props, state, world }) {
    const row = world.data.getTableRow<ItemConfigRow>(props.itemTable, props.itemId);
    const rarity = clampRarityTier(props.rarityOverride > 0 ? props.rarityOverride : row?.rarity ?? 1);
    const meta = getRarityMeta(rarity);
    const pos = entity.transform.getWorldPosition();

    state.lootId = `scene_loot_${entity.id}`;
    state.pickedUp = false;
    state.rarity = rarity;
    state.baseX = pos.x;
    state.baseY = pos.y;
    state.baseZ = pos.z;
    state.phase = (pos.x * 1.7 + pos.z * 2.3) % 6.283;

    // Elevate model slightly above ground for crisp readability in 45° top-down view
    if (entity.mobility === 'movable') {
      entity.transform.setPosition(pos.x, pos.y + props.hoverHeight, pos.z);
    }

    // Spawn Borderlands 3 style vertical rarity beam anchored at floor beneath item
    state.beamHandle = world.vfx.spawn(LOOT_BEAM_VFX, {
      position: [pos.x, pos.y, pos.z],
      scale: meta.beamHeightScale,
      intensity: meta.beamIntensity,
      loop: true,
      autoDestroy: false,
      params: {
        accentColor: meta.color,
        outerColor: meta.outerColor,
        intensity: meta.beamIntensity,
      },
    });

    world.signals.emit(SIGNAL_LOOT_REGISTER, {
      lootId: state.lootId,
      entityId: entity.id,
      itemId: props.itemId,
      rarity,
      quantity: Math.max(1, Math.round(props.quantity)),
      position: { x: pos.x, y: pos.y, z: pos.z },
      pickupRadius: props.pickupRadius,
      isDynamic: false,
    });

    world.signals.on<{ lootId: string }>(SIGNAL_LOOT_PICKED_UP, (ev) => {
      if (state.pickedUp || ev?.lootId !== state.lootId) return;
      state.pickedUp = true;
      state.beamHandle?.dispose();
      state.beamHandle = null;
      entity.setEnabled(false);
    });
  },

  onFixedUpdate({ entity, props, state }, dt) {
    if (state.pickedUp || entity.mobility !== 'movable') return;
    state.phase += dt * 2.4;
    const bobY = state.baseY + props.hoverHeight + Math.sin(state.phase) * 0.08;
    entity.transform.setPositionY(bobY);
    if (props.spinSpeedDeg > 0) {
      entity.transform.rotateY((props.spinSpeedDeg * Math.PI * dt) / 180);
    }
  },

  onDestroy({ state, world }) {
    state.beamHandle?.dispose();
    state.beamHandle = null;
    if (state.lootId && !state.pickedUp) {
      world.signals.emit(SIGNAL_LOOT_UNREGISTER, { lootId: state.lootId });
    }
  },
});
