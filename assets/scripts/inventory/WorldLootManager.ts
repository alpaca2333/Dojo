import { defineScript, prop, type ScriptEntityApi, type ScriptVec3, type VfxHandle } from 'dojo/script';
import {
  clampRarityTier,
  getRarityMeta,
  SIGNAL_LOOT_PICKED_UP,
  SIGNAL_LOOT_QUERY_ALL,
  SIGNAL_LOOT_REGISTER,
  SIGNAL_LOOT_SPAWN_DROP,
  SIGNAL_LOOT_UNREGISTER,
  type ItemConfigRow,
  type RarityTier,
  type WorldLootEntry,
} from './ItemTypes';

const LOOT_BEAM_VFX = 'vfx/items/VFX_Loot_Beam.dvfx.json';

interface DynamicDropRecord {
  readonly lootId: string;
  readonly entityId: string;
  readonly entity: ScriptEntityApi | null;
  readonly beam: VfxHandle;
  readonly baseX: number;
  readonly baseY: number;
  readonly baseZ: number;
  phase: number;
}

interface WorldLootManagerState {
  [key: string]: unknown;
  entries: Map<string, WorldLootEntry>;
  dynamicDrops: Map<string, DynamicDropRecord>;
  nextDropSeq: number;
}

export interface SpawnDropRequest {
  readonly itemId: string;
  readonly rarity?: RarityTier;
  readonly quantity: number;
  readonly position: ScriptVec3;
  readonly pickupRadius?: number;
}

export interface LootQueryCarrier {
  entries?: WorldLootEntry[];
}

export default defineScript({
  displayName: 'World Loot Manager',
  description:
    'PIE-scoped registry for static and dynamically dropped ground items with Borderlands 3 rarity beams.',

  props: {
    itemTable: prop.asset('data_table', {
      default: 'data/Items.dtable.json',
      label: 'Item DataTable',
    }),
    defaultPickupRadius: prop.number(2.3, { label: 'Default Pickup Radius (m)', min: 0.5, max: 8, step: 0.1 }),
  },

  state: (): WorldLootManagerState => ({
    entries: new Map<string, WorldLootEntry>(),
    dynamicDrops: new Map<string, DynamicDropRecord>(),
    nextDropSeq: 1,
  }),

  onStart({ props, state, world, log }) {
    // Preload item models referenced in Items.dtable.json so dropping items has zero hitch
    const table = world.data.getTable<ItemConfigRow>(props.itemTable);
    if (table) {
      for (const row of table.values()) {
        if (row.modelAsset) {
          world.actions.preloadModel(row.modelAsset);
        }
      }
    }

    world.signals.on<WorldLootEntry>(SIGNAL_LOOT_REGISTER, (entry) => {
      if (!entry?.lootId) return;
      state.entries.set(entry.lootId, entry);
    });

    world.signals.on<{ lootId: string }>(SIGNAL_LOOT_UNREGISTER, (ev) => {
      if (!ev?.lootId) return;
      state.entries.delete(ev.lootId);
    });

    world.signals.on<{ lootId: string }>(SIGNAL_LOOT_PICKED_UP, (ev) => {
      if (!ev?.lootId) return;
      state.entries.delete(ev.lootId);
      const dyn = state.dynamicDrops.get(ev.lootId);
      if (dyn) {
        dyn.beam.dispose();
        world.actions.destroyDynamicEntity(dyn.entityId);
        state.dynamicDrops.delete(ev.lootId);
      }
    });

    world.signals.on<SpawnDropRequest>(SIGNAL_LOOT_SPAWN_DROP, (req) => {
      if (!req?.itemId || !(req.quantity > 0)) return;
      const row = world.data.getTableRow<ItemConfigRow>(props.itemTable, req.itemId);
      if (!row) {
        log.warn(`WorldLootManager: unknown itemId "${req.itemId}"`);
        return;
      }
      const rarity = clampRarityTier(req.rarity ?? row.rarity);
      const meta = getRarityMeta(rarity);
      const seq = state.nextDropSeq++;
      const lootId = `dyn_loot_${seq}`;
      const entityId = `__pie_loot_${seq}`;
      const baseX = req.position.x;
      const baseY = req.position.y;
      const baseZ = req.position.z;
      const scale = Math.max(0.15, row.dropScale || 1.0);

      let ent: ScriptEntityApi | null = null;
      if (row.modelAsset) {
        ent = world.actions.spawnDynamicModel({
          id: entityId,
          name: row.displayName,
          modelPath: row.modelAsset,
          position: [baseX, baseY + 0.38, baseZ],
          scale: [scale, scale, scale],
          velocity: [0, 0, 0],
          angularVelocity: [0, 1.15, 0],
          colliderSize: [0.3, 0.3, 0.3],
          gravityScale: 0,
          linearDamping: 8,
          angularDamping: 0,
          worldOnlyCollision: true,
          castShadow: true,
          receiveShadow: true,
          visible: true,
          tags: ['loot'],
        });
        if (ent) {
          world.setEntityPresentation?.(entityId, { visible: true, physicsEnabled: false });
        }
      }

      const beam = world.vfx.spawn(LOOT_BEAM_VFX, {
        position: [baseX, baseY, baseZ],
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

      state.dynamicDrops.set(lootId, {
        lootId,
        entityId,
        entity: ent,
        beam,
        baseX,
        baseY,
        baseZ,
        phase: seq * 1.1,
      });

      state.entries.set(lootId, {
        lootId,
        entityId,
        itemId: req.itemId,
        rarity,
        quantity: Math.max(1, Math.round(req.quantity)),
        position: { x: baseX, y: baseY, z: baseZ },
        pickupRadius: req.pickupRadius ?? props.defaultPickupRadius,
        isDynamic: true,
      });
    });

    world.signals.on<LootQueryCarrier>(SIGNAL_LOOT_QUERY_ALL, (carrier) => {
      if (!carrier || typeof carrier !== 'object') return;
      const list: WorldLootEntry[] = [];
      for (const entry of state.entries.values()) {
        list.push(entry);
      }
      Object.defineProperty(carrier, 'entries', {
        value: list,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    });
  },

  onFixedUpdate({ state }, dt) {
    if (state.dynamicDrops.size === 0) return;
    for (const dyn of state.dynamicDrops.values()) {
      dyn.phase += dt * 2.4;
      if (dyn.entity) {
        const y = dyn.baseY + 0.38 + Math.sin(dyn.phase) * 0.08;
        dyn.entity.transform.setPosition(dyn.baseX, y, dyn.baseZ);
        dyn.entity.transform.rotateY(1.05 * dt);
      }
    }
  },

  onDestroy({ state, world }) {
    for (const dyn of state.dynamicDrops.values()) {
      dyn.beam.dispose();
      world.actions.destroyDynamicEntity(dyn.entityId);
    }
    state.dynamicDrops.clear();
    state.entries.clear();
  },
});
