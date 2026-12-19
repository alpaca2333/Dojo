import {
  defineScript,
  prop,
  signal,
  type ScriptEntityApi,
  type ScriptVec3,
} from 'dojo/script';
import {
  COMBAT_ABSORB_DAMAGE,
  type DamageAbsorbQuery,
  type DamageAppliedEvent,
} from '../Health';
import {
  SIGNAL_SHIELD_RESTORE,
  SIGNAL_SHIELD_SET_CONFIG,
  SIGNAL_SHIELD_STATE_CHANGED,
  type ShieldRuntimeConfig,
  type ShieldRuntimeSnapshot,
} from '../inventory/ItemTypes';

const DMG_COLOR_SHIELD = 0x4de1ffff;
const DMG_COLOR_SHIELD_BREAK = 0xff3b30ff;
const DMG_COLOR_SHIELD_RECOVER = 0x62f5ffff;
const DEFAULT_SHIELD_OVERLAY = 'materials/DuneShield.dmat.json';
const SHIELD_BREAK_VFX = 'vfx/SchoolGirl/VFX_Defend_Spark.dvfx.json';

interface EnergyShieldState {
  [key: string]: unknown;
  active: boolean;
  maxShield: number;
  currentShield: number;
  regenPerSecond: number;
  regenDelay: number;
  regenDelayTimer: number;
  overlayMaterial: string;
  overlayApplied: boolean;
  lastSyncedOverlayRatio: number;
  lastHitTime: number;
  sourceItemName: string;
  lastPublishedStateKey: string;
}

function resolveSurfaceHitPoint(
  target: ScriptEntityApi,
  sourceEntity: ScriptEntityApi | undefined,
  rawHitPoint: ScriptVec3 | undefined,
  rawHitNormal: ScriptVec3 | undefined,
): ScriptVec3 {
  const pos = target.transform.getWorldPosition();
  const centerY = pos.y + 0.98;
  const surfaceRadius = 0.34;

  // If caller provided a hitPoint noticeably offset from entity center (e.g. projectile raycast), keep it.
  if (rawHitPoint) {
    const dx = rawHitPoint.x - pos.x;
    const dz = rawHitPoint.z - pos.z;
    const horizDist = Math.hypot(dx, dz);
    if (horizDist >= 0.16 && horizDist <= 1.2) {
      return rawHitPoint;
    }
  }

  // Prefer direction toward the attacker so top-down crimson impact always lights up the struck side.
  if (sourceEntity) {
    const sp = sourceEntity.transform.getWorldPosition();
    const dx = sp.x - pos.x;
    const dz = sp.z - pos.z;
    const len = Math.hypot(dx, dz);
    if (len > 1e-3) {
      const y = rawHitPoint ? Math.max(pos.y + 0.35, Math.min(pos.y + 1.55, rawHitPoint.y)) : centerY;
      return {
        x: pos.x + (dx / len) * surfaceRadius,
        y,
        z: pos.z + (dz / len) * surfaceRadius,
      };
    }
  }

  // Fallback to hitNormal if available.
  if (rawHitNormal) {
    const len = Math.hypot(rawHitNormal.x, rawHitNormal.y, rawHitNormal.z);
    if (len > 1e-3) {
      return {
        x: pos.x + (rawHitNormal.x / len) * surfaceRadius,
        y: centerY + (rawHitNormal.y / len) * 0.2,
        z: pos.z + (rawHitNormal.z / len) * surfaceRadius,
      };
    }
  }

  return { x: pos.x, y: centerY, z: pos.z + surfaceRadius };
}

export default defineScript({
  displayName: 'Energy Shield System',
  description:
    'Equipment-driven energy shield with max capacity, regen rate, post-hit regen delay, damage interception, and Dune-style localized red impact overlay.',

  props: {
    defaultEnabled: prop.boolean(false, { label: 'Enabled Without Equipment' }),
    defaultMaxShield: prop.number(120, { label: 'Default Max Shield', min: 1, max: 10000, step: 5 }),
    defaultRegenPerSecond: prop.number(25, { label: 'Default Regen / Sec', min: 0, max: 1000, step: 1 }),
    defaultRegenDelay: prop.number(3.5, { label: 'Default Regen Delay (s)', min: 0, max: 30, step: 0.25 }),
    overlayMaterial: prop.asset('material', {
      label: 'Overlay Material',
      default: DEFAULT_SHIELD_OVERLAY,
    }),
    logEvents: prop.boolean(false, { label: 'Log Shield Events' }),
  },

  signals: {
    onShieldDamaged: signal<{ absorbed: number; current: number; max: number; broken: boolean }>(
      'Emitted when energy shield absorbs incoming damage',
    ),
    onShieldBroken: signal<{ entityId: string }>('Emitted when shield depletes to 0'),
    onShieldChanged: signal<ShieldRuntimeSnapshot>('Emitted when shield value or config changes'),
  },

  state: (): EnergyShieldState => ({
    active: false,
    maxShield: 0,
    currentShield: 0,
    regenPerSecond: 0,
    regenDelay: 0,
    regenDelayTimer: 0,
    overlayMaterial: DEFAULT_SHIELD_OVERLAY,
    overlayApplied: false,
    lastSyncedOverlayRatio: -1,
    lastHitTime: -10,
    sourceItemName: '',
    lastPublishedStateKey: '',
  }),

  onStart({ entity, props, state, world, emit, log }) {
    const isPlayer = entity.hasTag('player');

    const makeSnapshot = (): ShieldRuntimeSnapshot => {
      const ratio = state.maxShield > 0 ? Math.max(0, Math.min(1, state.currentShield / state.maxShield)) : 0;
      const regenerating =
        state.active &&
        state.regenPerSecond > 0 &&
        state.currentShield < state.maxShield - 0.01 &&
        state.regenDelayTimer <= 0;
      return {
        active: state.active,
        current: state.currentShield,
        max: state.maxShield,
        ratio,
        regenPerSecond: state.regenPerSecond,
        regenDelay: state.regenDelay,
        regenDelayRemaining: state.regenDelayTimer,
        regenerating,
        lastHitTime: state.lastHitTime,
        sourceItemName: state.sourceItemName,
      };
    };

    const syncOverlayPresence = (forceParams = false) => {
      const shouldShow = state.active && state.currentShield > 0.01 && Boolean(state.overlayMaterial);
      if (shouldShow) {
        if (!state.overlayApplied) {
          world.setMeshOverlay(entity, {
            mode: 'material',
            binding: { material: state.overlayMaterial },
          });
          state.overlayApplied = true;
          forceParams = true;
        }
        const ratio = state.maxShield > 0 ? state.currentShield / state.maxShield : 0;
        if (forceParams || Math.abs(ratio - state.lastSyncedOverlayRatio) >= 0.025) {
          state.lastSyncedOverlayRatio = ratio;
          world.setMeshOverlayParams?.(entity, {
            shieldRatio: ratio,
            hitRadius: 0.56,
            hitDuration: 0.72,
            hitColorHex: '#FF2418',
            hitIntensity: 1.35,
          });
        }
      } else if (state.overlayApplied) {
        world.setMeshOverlay(entity, { mode: 'none' });
        state.overlayApplied = false;
        state.lastSyncedOverlayRatio = -1;
      }
    };

    const publishState = (force = false) => {
      const snap = makeSnapshot();
      const key = `${snap.active ? 1 : 0}|${Math.round(snap.current * 10)}|${Math.round(snap.max)}|${Math.round(snap.regenDelayRemaining * 10)}|${snap.regenerating ? 1 : 0}|${snap.sourceItemName}`;
      if (!force && key === state.lastPublishedStateKey) {
        return;
      }
      state.lastPublishedStateKey = key;

      if (isPlayer && world.hud?.setShield) {
        if (snap.active && snap.max > 0) {
          world.hud.setShield({
            current: snap.current,
            max: snap.max,
            ratio: snap.ratio,
            regenerating: snap.regenerating,
            regenDelayRemaining: snap.regenDelayRemaining,
            regenDelayTotal: snap.regenDelay,
            lastHitTime: snap.lastHitTime,
          });
        } else {
          world.hud.setShield(null);
        }
      }
      emit('onShieldChanged', snap);
      entity.emit(SIGNAL_SHIELD_STATE_CHANGED, snap);
    };

    const applyConfig = (cfg: ShieldRuntimeConfig) => {
      if (!cfg.enabled || cfg.maxShield <= 0) {
        state.active = false;
        state.maxShield = 0;
        state.currentShield = 0;
        state.regenPerSecond = 0;
        state.regenDelay = 0;
        state.regenDelayTimer = 0;
        state.sourceItemName = '';
        syncOverlayPresence(true);
        publishState(true);
        if (props.logEvents) log.info('Energy shield deactivated (unequipped)');
        return;
      }
      const wasActive = state.active;
      const prevMax = state.maxShield;
      state.active = true;
      state.maxShield = Math.max(1, cfg.maxShield);
      state.regenPerSecond = Math.max(0, cfg.regenPerSecond);
      state.regenDelay = Math.max(0, cfg.regenDelay);
      state.overlayMaterial = cfg.overlayMaterial || props.overlayMaterial || DEFAULT_SHIELD_OVERLAY;
      state.sourceItemName = cfg.sourceItemName || '能量护盾';
      // Freshly equipping grants full shield immediately so the player sees the Dune overlay right away.
      if (!wasActive || Math.abs(prevMax - state.maxShield) > 0.5) {
        state.currentShield = state.maxShield;
        state.regenDelayTimer = 0;
      } else {
        state.currentShield = Math.min(state.currentShield, state.maxShield);
      }
      syncOverlayPresence(true);
      publishState(true);
      if (props.logEvents) {
        log.info(
          `Energy shield active: ${state.currentShield}/${state.maxShield} (regen=${state.regenPerSecond}/s, delay=${state.regenDelay}s)`,
        );
      }
    };

    if (props.defaultEnabled) {
      applyConfig({
        enabled: true,
        maxShield: props.defaultMaxShield,
        regenPerSecond: props.defaultRegenPerSecond,
        regenDelay: props.defaultRegenDelay,
        overlayMaterial: props.overlayMaterial || DEFAULT_SHIELD_OVERLAY,
        sourceItemName: '能量护盾',
      });
    } else {
      publishState(true);
    }

    entity.on<ShieldRuntimeConfig>(SIGNAL_SHIELD_SET_CONFIG, (cfg) => {
      if (cfg && typeof cfg === 'object') {
        applyConfig(cfg);
      }
    });

    entity.on<{ amount?: number }>(SIGNAL_SHIELD_RESTORE, (ev) => {
      if (!state.active || state.maxShield <= 0) return;
      const amt = typeof ev?.amount === 'number' && Number.isFinite(ev.amount) && ev.amount > 0 ? ev.amount : 0;
      if (amt <= 0) return;
      const prev = state.currentShield;
      state.currentShield = Math.min(state.maxShield, state.currentShield + amt);
      const gained = state.currentShield - prev;
      if (gained > 0.01) {
        const pos = entity.transform.getWorldPosition();
        world.spawnDamageNumber(
          Math.max(1, Math.round(gained)),
          pos.x,
          pos.y + 1.65,
          pos.z,
          DMG_COLOR_SHIELD_RECOVER,
          0,
          1.0,
          1, // +
          0,
        );
        syncOverlayPresence(true);
        publishState(true);
      }
    });

    // Any HP damage also resets the shield regeneration delay timer.
    entity.on<DamageAppliedEvent>('onDamaged', () => {
      if (state.active) {
        state.regenDelayTimer = state.regenDelay;
        publishState(false);
      }
    });

    // Core damage absorption hook from Health.ts
    entity.on<DamageAbsorbQuery>(COMBAT_ABSORB_DAMAGE, (query) => {
      if (!state.active || state.maxShield <= 0 || query.remaining <= 0) return;

      // Any hit resets post-damage regeneration delay
      state.regenDelayTimer = state.regenDelay;
      state.lastHitTime = world.elapsedTime;

      if (state.currentShield <= 0.001) {
        publishState(false);
        return;
      }

      const absorbed = Math.min(state.currentShield, query.remaining);
      state.currentShield = Math.max(0, state.currentShield - absorbed);
      query.absorbed += absorbed;
      query.remaining = Math.max(0, query.remaining - absorbed);
      const broken = state.currentShield <= 0.001;
      if (broken) {
        state.currentShield = 0;
        query.shieldBroken = true;
      }

      const sourceEnt = query.sourceEntityId ? world.getEntity(query.sourceEntityId) : undefined;
      const hitWorldPos = resolveSurfaceHitPoint(entity, sourceEnt, query.hitPoint, query.hitNormal);

      // Push localized crimson impact point + ripple into DuneShield.wesl
      const ratio = state.maxShield > 0 ? state.currentShield / state.maxShield : 0;
      state.lastSyncedOverlayRatio = ratio;
      world.setMeshOverlayParams?.(entity, {
        shieldRatio: ratio,
        hitWorldPos,
        hitRadius: broken ? 0.85 : 0.58,
        hitDuration: broken ? 0.5 : 0.72,
        hitColorHex: '#FF2418',
        hitIntensity: broken ? 2.0 : 1.45,
      });

      // Floating cyan shield damage number (or crimson-tinted on break)
      const pos = entity.transform.getWorldPosition();
      world.spawnDamageNumber(
        Math.max(1, Math.round(absorbed)),
        pos.x,
        pos.y + 1.65,
        pos.z,
        broken ? DMG_COLOR_SHIELD_BREAK : DMG_COLOR_SHIELD,
        0,
        broken ? 1.15 : 0.96,
        0,
        0,
      );

      if (broken) {
        world.vfx.spawn(SHIELD_BREAK_VFX, {
          position: hitWorldPos,
          scale: 1.25,
          intensity: 1.8,
          autoDestroy: true,
        });
        syncOverlayPresence(true);
        emit('onShieldBroken', { entityId: entity.id });
        if (props.logEvents) log.warn('Energy shield depleted!');
      }

      emit('onShieldDamaged', {
        absorbed,
        current: state.currentShield,
        max: state.maxShield,
        broken,
      });
      publishState(true);
    });
  },

  onFixedUpdate({ entity, state, world, emit }, dt) {
    if (!state.active || state.maxShield <= 0) return;

    let changed = false;
    if (state.regenDelayTimer > 0) {
      state.regenDelayTimer = Math.max(0, state.regenDelayTimer - dt);
      changed = true;
    }

    if (
      state.regenDelayTimer <= 0 &&
      state.regenPerSecond > 0 &&
      state.currentShield < state.maxShield
    ) {
      const wasBroken = state.currentShield <= 0.001;
      state.currentShield = Math.min(state.maxShield, state.currentShield + state.regenPerSecond * dt);
      changed = true;

      if (wasBroken && state.currentShield > 0.01) {
        // Shield came back online -> restore Dune overlay
        if (!state.overlayApplied && state.overlayMaterial) {
          world.setMeshOverlay(entity, {
            mode: 'material',
            binding: { material: state.overlayMaterial },
          });
          state.overlayApplied = true;
        }
        const ratio = state.currentShield / state.maxShield;
        state.lastSyncedOverlayRatio = ratio;
        world.setMeshOverlayParams?.(entity, {
          shieldRatio: ratio,
          hitRadius: 0.56,
          hitDuration: 0.72,
          hitColorHex: '#FF2418',
          hitIntensity: 1.35,
        });
      } else if (state.overlayApplied) {
        const ratio = state.currentShield / state.maxShield;
        if (Math.abs(ratio - state.lastSyncedOverlayRatio) >= 0.025 || state.currentShield >= state.maxShield) {
          state.lastSyncedOverlayRatio = ratio;
          world.setMeshOverlayParams?.(entity, { shieldRatio: ratio });
        }
      }
    }

    if (changed) {
      const ratio = state.maxShield > 0 ? Math.max(0, Math.min(1, state.currentShield / state.maxShield)) : 0;
      const regenerating =
        state.regenPerSecond > 0 &&
        state.currentShield < state.maxShield - 0.01 &&
        state.regenDelayTimer <= 0;
      const snap: ShieldRuntimeSnapshot = {
        active: state.active,
        current: state.currentShield,
        max: state.maxShield,
        ratio,
        regenPerSecond: state.regenPerSecond,
        regenDelay: state.regenDelay,
        regenDelayRemaining: state.regenDelayTimer,
        regenerating,
        lastHitTime: state.lastHitTime,
        sourceItemName: state.sourceItemName,
      };
      const key = `${snap.active ? 1 : 0}|${Math.round(snap.current * 10)}|${Math.round(snap.max)}|${Math.round(snap.regenDelayRemaining * 10)}|${snap.regenerating ? 1 : 0}|${snap.sourceItemName}`;
      if (key !== state.lastPublishedStateKey) {
        state.lastPublishedStateKey = key;
        if (entity.hasTag('player') && world.hud?.setShield) {
          world.hud.setShield({
            current: snap.current,
            max: snap.max,
            ratio: snap.ratio,
            regenerating: snap.regenerating,
            regenDelayRemaining: snap.regenDelayRemaining,
            regenDelayTotal: snap.regenDelay,
            lastHitTime: snap.lastHitTime,
          });
        }
        emit('onShieldChanged', snap);
        entity.emit(SIGNAL_SHIELD_STATE_CHANGED, snap);
      }
    }
  },

  onDestroy({ entity, state, world }) {
    if (state.overlayApplied) {
      world.setMeshOverlay(entity, { mode: 'none' });
      state.overlayApplied = false;
    }
  },
});
