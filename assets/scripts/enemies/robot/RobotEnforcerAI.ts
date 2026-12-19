import {
  defineScript,
  prop,
  signal,
  type ScriptContext,
  type ScriptEntityApi,
  type ScriptVec3,
  type VfxHandle,
} from 'dojo/script';
import {
  applyDamage,
  grantInvulnerability,
  queryHealth,
  type DamageAppliedEvent,
  type DeathEvent,
} from '../../Health';
import { RobotBreakawayManager } from './RobotBreakawayManager';
import {
  quatToYawRad,
  RobotLocomotionController,
} from './RobotLocomotion';
import { RobotProjectileManager } from './RobotProjectileManager';

export type RobotVariantKind = 'melee' | 'ranged' | 'grenadier' | 'bomber';

export type RobotAiMode =
  | 'idle_guard'
  | 'chase'
  | 'bomber_charge'
  | 'attack'
  | 'self_destruct'
  | 'staggered'
  | 'dead_scattered'
  | 'respawning'
  | 'dead';

const RESPAWN_BEACON_LEAD_SEC = 1.2;
const RESPAWN_DROP_HEIGHT_M = 8.5;
const RESPAWN_DROP_DURATION_SEC = 0.32;
const RESPAWN_RECOVERY_END_SEC = 0.78;
const RESPAWN_INVULN_DURATION_SEC = 0.85;
const RESPAWN_BEACON_VFX_PATH = 'vfx/RobotEnforcer/VFX_Robot_Respawn_Beacon.dvfx.json';
const RESPAWN_LAND_VFX_PATH = 'vfx/RobotEnforcer/VFX_Robot_Respawn_Land.dvfx.json';

function isInactiveMode(mode: RobotAiMode): boolean {
  return mode === 'dead' || mode === 'dead_scattered' || mode === 'respawning';
}

function variantAccentColor(variant: RobotVariantKind): string {
  switch (variant) {
    case 'ranged':
      return '#4dff91';
    case 'grenadier':
      return '#ff8a2b';
    case 'bomber':
      return '#ff3824';
    default:
      return '#2de2ff';
  }
}

export interface RobotVariantRow {
  displayName: string;
  variant: RobotVariantKind;
  maxHealth: number;
  armor: number;
  moveSpeed: number;
  chargeSpeed: number;
  turnSpeedDeg: number;
  aggroRadius: number;
  leashRadius: number;
  attackRange: number;
  preferredMinRange: number;
  attackCooldown: number;
  primaryDamage: number;
  secondaryDamage: number;
  aoeRadius: number;
  damageType: string;
  projectileSpeed: number;
  burstCount: number;
  firePoolDuration: number;
  firePoolTickDamage: number;
  firePoolTickInterval: number;
  selfDestructFuseSec: number;
  knockbackForce: number;
  cameraShakeRow: string;
  anims: {
    idle: string;
    runStart: string;
    runLoop: string;
    runStop: string;
    chargeStart: string;
    chargeLoop: string;
    attackPrimary: string;
    attackSecondary: string;
    hitReact: string;
    death: string;
  };
  vfx: {
    idleFx: string;
    primaryFx: string;
    secondaryFx: string;
    projectileFx: string;
    impactFx: string;
    telegraphFx: string;
    zoneFx: string;
    hazardFx: string;
    trailFx: string;
    deathFx: string;
  };
  overloadOverlayMat: string;
  hitFlashOverlayMat: string;
}

const DEFAULT_FALLBACK_CONFIG: RobotVariantRow = {
  displayName: 'ARC-01 Stun Enforcer',
  variant: 'melee',
  maxHealth: 150,
  armor: 4,
  moveSpeed: 3.9,
  chargeSpeed: 5.8,
  turnSpeedDeg: 400,
  aggroRadius: 9.0,
  leashRadius: 22.0,
  attackRange: 2.05,
  preferredMinRange: 0.0,
  attackCooldown: 1.25,
  primaryDamage: 16,
  secondaryDamage: 26,
  aoeRadius: 2.3,
  damageType: 'electric',
  projectileSpeed: 18.0,
  burstCount: 1,
  firePoolDuration: 0,
  firePoolTickDamage: 0,
  firePoolTickInterval: 0.4,
  selfDestructFuseSec: 0.72,
  knockbackForce: 2.6,
  cameraShakeRow: 'RobotSlamHit',
  anims: {
    idle: 'animations/RobotEnforcer/Robot_Idle.danim',
    runStart: 'animations/RobotEnforcer/Robot_Run_Start.danim',
    runLoop: 'animations/RobotEnforcer/Robot_Run_Loop.danim',
    runStop: 'animations/RobotEnforcer/Robot_Run_Stop.danim',
    chargeStart: 'animations/RobotEnforcer/Robot_Charge_Start.danim',
    chargeLoop: 'animations/RobotEnforcer/Robot_Charge_Loop.danim',
    attackPrimary: 'animations/RobotEnforcer/Robot_Attack_Baton_Swing.danim',
    attackSecondary: 'animations/RobotEnforcer/Robot_Attack_Baton_Slam.danim',
    hitReact: 'animations/RobotEnforcer/Robot_Hit_React.danim',
    death: 'animations/RobotEnforcer/Robot_Death.danim',
  },
  vfx: {
    idleFx: 'vfx/RobotEnforcer/VFX_Robot_Baton_IdleArc.dvfx.json',
    primaryFx: 'vfx/RobotEnforcer/VFX_Robot_Baton_Slash.dvfx.json',
    secondaryFx: 'vfx/RobotEnforcer/VFX_Robot_Baton_Slam.dvfx.json',
    projectileFx: '',
    impactFx: 'vfx/RobotEnforcer/VFX_Robot_HitSpark.dvfx.json',
    telegraphFx: '',
    zoneFx: '',
    hazardFx: '',
    trailFx: '',
    deathFx: 'vfx/RobotEnforcer/VFX_Robot_DeathSpark.dvfx.json',
  },
  overloadOverlayMat: '',
  hitFlashOverlayMat: 'materials/RobotHitFlash.dmat.json',
};

function clampConfig(row: Partial<RobotVariantRow> | undefined): RobotVariantRow {
  const src = row ?? {};
  return {
    ...DEFAULT_FALLBACK_CONFIG,
    ...src,
    anims: {
      ...DEFAULT_FALLBACK_CONFIG.anims,
      ...(src.anims ?? {}),
    },
    vfx: {
      ...DEFAULT_FALLBACK_CONFIG.vfx,
      ...(src.vfx ?? {}),
    },
  };
}

interface RobotRuntimeState {
  [key: string]: unknown;
  config: RobotVariantRow;
  locomotion: RobotLocomotionController | null;
  projectiles: RobotProjectileManager | null;
  breakaway: RobotBreakawayManager | null;
  mode: RobotAiMode;
  spawnPos: ScriptVec3;
  spawnYawRad: number;
  healthBarHeight: number;
  deadTimer: number;
  respawnDelay: number;
  lastDamageDir: ScriptVec3;
  respawnBeaconVfx: VfxHandle | null;
  respawnBeaconSpawned: boolean;
  respawnPhaseTimer: number;
  respawnTouchdownDone: boolean;
  cooldownTimer: number;
  staggerTimer: number;
  hitReactCooldown: number;
  hitFlashTimer: number;
  attackPlayId: number;
  attackKind: 'primary' | 'secondary' | 'rifle' | 'throw' | 'self_destruct';
  attackElapsed: number;
  attackComboIndex: number;
  latchedTelegraph: boolean;
  latchedStrike: boolean;
  latchedShot0: boolean;
  latchedShot1: boolean;
  latchedWindup: boolean;
  latchedThrow: boolean;
  latchedDetonate: boolean;
  selfDestructTriggeredDeath: boolean;
  strafeSign: number;
  strafeFlipTimer: number;
  seedCounter: number;
  idleArcVfx: VfxHandle | null;
  telegraphLaserVfx: VfxHandle | null;
  chargeTrailVfx: VfxHandle | null;
  selfDestructChargeVfx: VfxHandle | null;
  throwableChildIds: string[];
  throwableRestoreTimer: number;
  unsubs: Array<() => void>;
}

const RAD_TO_DEG = 180 / Math.PI;

function computeForwardRight(yawRad: number): {
  fx: number;
  fz: number;
  rx: number;
  rz: number;
} {
  const fx = Math.sin(yawRad);
  const fz = Math.cos(yawRad);
  // Right-handed Y-up with +Z forward -> right hand is (-cos(yaw), 0, sin(yaw))
  const rx = -fz;
  const rz = fx;
  return { fx, fz, rx, rz };
}

function getWeaponWorldOrigin(
  ctx: ScriptContext,
  yawRad: number,
  boneName: string,
  boneLocalOffset: readonly [number, number, number],
  fallbackForward: number,
  fallbackRight: number,
  fallbackUp: number,
): ScriptVec3 {
  const fromBone = ctx.world.anim.getBoneWorldPosition(
    ctx.entity.id,
    boneName,
    boneLocalOffset,
  );
  if (fromBone) return fromBone;
  const pos = ctx.entity.transform.position;
  const { fx, fz, rx, rz } = computeForwardRight(yawRad);
  return {
    x: pos.x + fx * fallbackForward + rx * fallbackRight,
    y: pos.y + fallbackUp,
    z: pos.z + fz * fallbackForward + rz * fallbackRight,
  };
}

function findPrimaryPlayer(ctx: ScriptContext): ScriptEntityApi | null {
  const players = ctx.world.findEntitiesByTag('player');
  let best: ScriptEntityApi | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  const selfPos = ctx.entity.transform.position;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p || !p.enabled) continue;
    const hp = queryHealth(p);
    if (hp && hp.isDead) continue;
    const pp = p.transform.position;
    const dSq =
      (pp.x - selfPos.x) * (pp.x - selfPos.x) +
      (pp.z - selfPos.z) * (pp.z - selfPos.z);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      best = p;
    }
  }
  return best;
}

function setThrowablePropsVisible(
  ctx: ScriptContext,
  childIds: readonly string[],
  visible: boolean,
): void {
  for (let i = 0; i < childIds.length; i++) {
    const child = ctx.world.getEntity(childIds[i]);
    if (child && child.enabled !== visible) {
      child.setEnabled(visible);
    }
  }
}

function stopVfxSafe(handle: VfxHandle | null): null {
  if (handle) {
    handle.stop({ graceful: false });
    handle.dispose();
  }
  return null;
}

function applyOverlayState(
  ctx: ScriptContext,
  state: RobotRuntimeState,
): void {
  if (state.hitFlashTimer > 0 && state.config.hitFlashOverlayMat) {
    ctx.world.setMeshOverlay(ctx.entity, {
      mode: 'material',
      binding: { material: state.config.hitFlashOverlayMat },
    });
    return;
  }
  if (
    (state.mode === 'bomber_charge' || state.mode === 'self_destruct') &&
    state.config.overloadOverlayMat
  ) {
    ctx.world.setMeshOverlay(ctx.entity, {
      mode: 'material',
      binding: { material: state.config.overloadOverlayMat },
    });
    return;
  }
  ctx.world.setMeshOverlay(ctx.entity, { mode: 'default' });
}

function nextSeed(state: RobotRuntimeState, mul: number): number {
  return ((state.seedCounter++ * mul) + 17) & 0xffff;
}

function attachAmbientBatonArc(ctx: ScriptContext, state: RobotRuntimeState): void {
  if (!state.config.vfx.idleFx || state.idleArcVfx) return;
  state.idleArcVfx = ctx.world.vfx.spawn(state.config.vfx.idleFx, {
    parentEntityId: ctx.entity.id,
    boneName: 'weapon_r',
    offset: [0, 0.06, 0.45],
    loop: true,
    autoDestroy: false,
    scale: 0.9,
    intensity: 1.05,
    seed: nextSeed(state, 5021),
  });
}

function startBomberChargeFX(ctx: ScriptContext, state: RobotRuntimeState): void {
  applyOverlayState(ctx, state);
  if (state.config.vfx.trailFx && !state.chargeTrailVfx) {
    state.chargeTrailVfx = ctx.world.vfx.spawn(state.config.vfx.trailFx, {
      parentEntityId: ctx.entity.id,
      boneName: 'back_mount',
      offset: [0, 0.06, 0.22],
      loop: true,
      autoDestroy: false,
      scale: 1.0,
      intensity: 1.15,
      seed: nextSeed(state, 6199),
    });
  }
}

function detonationRadius(state: RobotRuntimeState): number {
  return Math.max(1.5, state.config.aoeRadius);
}

function enterSelfDestruct(ctx: ScriptContext, state: RobotRuntimeState): void {
  const loco = state.locomotion;
  state.mode = 'self_destruct';
  state.attackKind = 'self_destruct';
  state.attackElapsed = 0;
  state.latchedDetonate = false;
  loco?.markExternalAction();
  applyOverlayState(ctx, state);

  state.attackPlayId = ctx.world.anim.play(ctx.entity.id, {
    clipPath: state.config.anims.attackPrimary,
    loop: false,
    playRate: 1.0,
    blendIn: 0.08,
    holdEnd: true,
  });

  if (state.config.vfx.telegraphFx && !state.selfDestructChargeVfx) {
    const pos = ctx.entity.transform.position;
    state.selfDestructChargeVfx = ctx.world.vfx.spawn(state.config.vfx.telegraphFx, {
      // The asset owns the elevated core; its dial is authored at a 3.6 m radius.
      position: [pos.x, pos.y, pos.z],
      parentEntityId: ctx.entity.id,
      offset: [0, 0, 0],
      loop: false,
      autoDestroy: false,
      scale: detonationRadius(state) / 3.6,
      intensity: 1.0,
      seed: nextSeed(state, 7309),
    });
  }
}

function executeMeleeSwing(ctx: ScriptContext, state: RobotRuntimeState): void {
  const loco = state.locomotion;
  if (!loco) return;
  const pos = ctx.entity.transform.position;
  const yawDeg = loco.yawRad * RAD_TO_DEG;

  if (state.config.vfx.primaryFx) {
    ctx.world.vfx.spawn(state.config.vfx.primaryFx, {
      position: [pos.x, pos.y, pos.z],
      rotationDeg: [0, yawDeg, 0],
      loop: false,
      autoDestroy: true,
      scale: 1.0,
      intensity: 1.25,
      seed: nextSeed(state, 4093),
    });
  }

  const player = findPrimaryPlayer(ctx);
  if (!player) return;
  const pp = player.transform.position;
  const dx = pp.x - pos.x;
  const dz = pp.z - pos.z;
  const dist = Math.hypot(dx, dz);
  const hitRange = state.config.attackRange + 0.35;
  if (dist > hitRange || Math.abs(pp.y - pos.y) > 2.2) return;

  const { fx, fz } = computeForwardRight(loco.yawRad);
  const dot = dist > 1e-4 ? (dx / dist) * fx + (dz / dist) * fz : 1;
  if (dot < 0.15) return;

  const res = applyDamage(player, {
    amount: state.config.primaryDamage,
    damageType: state.config.damageType,
    team: 'enemy',
    sourceEntityId: ctx.entity.id,
    hitPoint: { x: pp.x, y: pp.y + 1.0, z: pp.z },
    hitNormal: { x: -fx, y: 0.15, z: -fz },
  });

  if (res.blockedReason === 'invulnerable' && res.parried) {
    // Player RMB Defend parry triggers spark + stun stagger on the robot (Dash Unselectable dodges without parrying).
    if (state.config.vfx.impactFx) {
      ctx.world.vfx.spawn(state.config.vfx.impactFx, {
        position: [pp.x, pp.y + 1.05, pp.z],
        loop: false,
        autoDestroy: true,
        scale: 1.15,
        intensity: 1.35,
        seed: nextSeed(state, 3187),
      });
    }
    triggerStagger(ctx, state, 0.85);
  }
}

function executeMeleeSlam(ctx: ScriptContext, state: RobotRuntimeState): void {
  const loco = state.locomotion;
  if (!loco) return;
  const pos = ctx.entity.transform.position;
  const { fx, fz } = computeForwardRight(loco.yawRad);
  const slamX = pos.x + fx * 1.15;
  const slamZ = pos.z + fz * 1.15;

  if (state.config.vfx.secondaryFx) {
    ctx.world.vfx.spawn(state.config.vfx.secondaryFx, {
      position: [slamX, pos.y + 0.03, slamZ],
      rotationDeg: [0, loco.yawRad * RAD_TO_DEG, 0],
      loop: false,
      autoDestroy: true,
      scale: Math.max(0.75, state.config.aoeRadius / 2.2),
      intensity: 1.3,
      seed: nextSeed(state, 5501),
    });
  }
  if (state.config.cameraShakeRow) {
    ctx.world.playCameraShake(state.config.cameraShakeRow);
  }

  const player = findPrimaryPlayer(ctx);
  if (!player) return;
  const pp = player.transform.position;
  const dist = Math.hypot(pp.x - slamX, pp.z - slamZ);
  if (dist <= state.config.aoeRadius && Math.abs(pp.y - pos.y) <= 2.4) {
    const res = applyDamage(player, {
      amount: state.config.secondaryDamage,
      damageType: state.config.damageType,
      team: 'enemy',
      sourceEntityId: ctx.entity.id,
      hitPoint: { x: pp.x, y: pp.y + 0.9, z: pp.z },
    });
    if (res.blockedReason === 'invulnerable' && res.parried) {
      triggerStagger(ctx, state, 0.9);
    }
  }
}

function updateRangedLaserTelegraph(
  ctx: ScriptContext,
  state: RobotRuntimeState,
  target: ScriptEntityApi | null,
): void {
  const loco = state.locomotion;
  if (!loco || !state.telegraphLaserVfx) return;
  const muzzle = getWeaponWorldOrigin(
    ctx,
    loco.yawRad,
    'weapon_r',
    [0, 0.09, 0.63],
    0.82,
    0.26,
    1.34,
  );
  let endPos: ScriptVec3;
  if (target) {
    const tp = target.transform.position;
    endPos = { x: tp.x, y: tp.y + 1.05, z: tp.z };
  } else {
    const { fx, fz } = computeForwardRight(loco.yawRad);
    endPos = {
      x: muzzle.x + fx * 10,
      y: muzzle.y - 0.15,
      z: muzzle.z + fz * 10,
    };
  }
  const dx = endPos.x - muzzle.x;
  const dy = endPos.y - muzzle.y;
  const dz = endPos.z - muzzle.z;
  const len = Math.hypot(dx, dy, dz);
  state.telegraphLaserVfx.setPosition(muzzle.x, muzzle.y, muzzle.z);
  if (len > 1e-4) {
    const ux = dx / len;
    const uy = dy / len;
    const uz = dz / len;
    const rxDeg = Math.atan2(-uy, uz) * RAD_TO_DEG;
    const ryDeg = Math.atan2(ux, Math.hypot(uy, uz)) * RAD_TO_DEG;
    state.telegraphLaserVfx.setRotationDeg(rxDeg, ryDeg, 0);
  }
}

function fireRifleShot(ctx: ScriptContext, state: RobotRuntimeState, isFinalShot: boolean): void {
  const loco = state.locomotion;
  const projs = state.projectiles;
  if (!loco || !projs) return;

  if (isFinalShot) {
    state.telegraphLaserVfx = stopVfxSafe(state.telegraphLaserVfx);
  }

  const muzzle = getWeaponWorldOrigin(
    ctx,
    loco.yawRad,
    'weapon_r',
    [0, 0.09, 0.63],
    0.82,
    0.26,
    1.34,
  );
  const player = findPrimaryPlayer(ctx);
  const { fx, fz } = computeForwardRight(loco.yawRad);
  const aimPos: ScriptVec3 = player
    ? {
        x: player.transform.position.x,
        y: player.transform.position.y + 1.05,
        z: player.transform.position.z,
      }
    : {
        x: muzzle.x + fx * 10,
        y: muzzle.y - 0.1,
        z: muzzle.z + fz * 10,
      };

  const dx = aimPos.x - muzzle.x;
  const dz = aimPos.z - muzzle.z;
  const shotYawDeg = Math.atan2(dx, dz) * RAD_TO_DEG;

  if (state.config.vfx.primaryFx) {
    ctx.world.vfx.spawn(state.config.vfx.primaryFx, {
      position: [muzzle.x, muzzle.y, muzzle.z],
      rotationDeg: [0, shotYawDeg, 0],
      loop: false,
      autoDestroy: true,
      scale: 0.95,
      intensity: 1.3,
      seed: nextSeed(state, 4637),
    });
  }

  projs.spawnPlasmaBolt(ctx, {
    sourceId: ctx.entity.id,
    startPos: muzzle,
    targetPos: aimPos,
    speed: state.config.projectileSpeed,
    damage: state.config.primaryDamage,
    damageType: state.config.damageType,
    boltFx: state.config.vfx.projectileFx,
    impactFx: state.config.vfx.impactFx,
    cameraShakeRow: state.config.cameraShakeRow,
  });
}

function executeMolotovThrow(ctx: ScriptContext, state: RobotRuntimeState): void {
  const loco = state.locomotion;
  const projs = state.projectiles;
  if (!loco || !projs) return;

  setThrowablePropsVisible(ctx, state.throwableChildIds, false);
  state.throwableRestoreTimer = 1.15;

  const startPos = getWeaponWorldOrigin(
    ctx,
    loco.yawRad,
    'weapon_r',
    [0, 0.05, 0.14],
    0.52,
    0.34,
    1.72,
  );
  const player = findPrimaryPlayer(ctx);
  const { fx, fz } = computeForwardRight(loco.yawRad);
  const selfPos = ctx.entity.transform.position;
  const targetGroundPos: ScriptVec3 = player
    ? {
        x: player.transform.position.x,
        y: player.transform.position.y,
        z: player.transform.position.z,
      }
    : {
        x: selfPos.x + fx * 6.5,
        y: selfPos.y,
        z: selfPos.z + fz * 6.5,
      };

  projs.spawnMolotov(ctx, {
    sourceId: ctx.entity.id,
    startPos,
    targetGroundPos,
    speed: state.config.projectileSpeed,
    gravity: 16.0,
    impactDamage: state.config.primaryDamage,
    aoeRadius: state.config.aoeRadius,
    damageType: state.config.damageType,
    firePoolDuration: state.config.firePoolDuration,
    firePoolTickDamage: state.config.firePoolTickDamage,
    firePoolTickInterval: state.config.firePoolTickInterval,
    trailFx: state.config.vfx.projectileFx,
    dangerZoneFx: state.config.vfx.zoneFx,
    burstFx: state.config.vfx.impactFx,
    firePoolFx: state.config.vfx.hazardFx,
    cameraShakeRow: state.config.cameraShakeRow,
  });
}

function executeBomberDetonation(ctx: ScriptContext, state: RobotRuntimeState): void {
  if (state.latchedDetonate) return;
  state.latchedDetonate = true;
  state.selfDestructTriggeredDeath = true;

  state.selfDestructChargeVfx = stopVfxSafe(state.selfDestructChargeVfx);
  state.chargeTrailVfx = stopVfxSafe(state.chargeTrailVfx);

  const pos = ctx.entity.transform.position;
  if (state.config.vfx.impactFx) {
    ctx.world.vfx.spawn(state.config.vfx.impactFx, {
      position: [pos.x, pos.y + 0.1, pos.z],
      loop: false,
      autoDestroy: true,
      scale: 1.25,
      intensity: 1.35,
      seed: nextSeed(state, 9127),
    });
  }
  if (state.config.cameraShakeRow) {
    ctx.world.playCameraShake(state.config.cameraShakeRow);
  }

  const radius = detonationRadius(state);
  const players = ctx.world.findEntitiesByTag('player');
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p || !p.enabled) continue;
    const pp = p.transform.position;
    const dist = Math.hypot(pp.x - pos.x, pp.z - pos.z);
    if (dist <= radius && Math.abs(pp.y - pos.y) <= 3.0) {
      applyDamage(p, {
        amount: state.config.primaryDamage,
        damageType: state.config.damageType,
        team: 'enemy',
        sourceEntityId: ctx.entity.id,
        hitPoint: { x: pp.x, y: pp.y + 1.0, z: pp.z },
      });
    }
  }

  // Push & lightly splash nearby fellow enemies for dynamic blast chaos
  const robots = ctx.world.findEntitiesByTag('robot');
  for (let i = 0; i < robots.length; i++) {
    const r = robots[i];
    if (!r || !r.enabled || r.id === ctx.entity.id) continue;
    if (queryHealth(r)?.isDead) continue;
    const rp = r.transform.position;
    const dx = rp.x - pos.x;
    const dz = rp.z - pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist > radius) continue;
    if (dist > 0.05) {
      const k = ((radius - dist) / radius) * 1.1;
      ctx.world.actions.applyEntityImpulse(
        r.id,
        { x: (dx / dist) * k, y: 0, z: (dz / dist) * k },
        0.18,
      );
    }
    applyDamage(r, {
      amount: Math.round(state.config.primaryDamage * 0.35),
      damageType: state.config.damageType,
      team: 'enemy',
      allowFriendlyFire: true,
      sourceEntityId: ctx.entity.id,
      hitPoint: { x: rp.x, y: rp.y + 1.0, z: rp.z },
    });
  }

  applyDamage(ctx.entity, {
    amount: 99999,
    damageType: state.config.damageType,
    team: 'enemy',
    allowFriendlyFire: true,
    ignoreArmor: true,
    ignoreInvulnerability: true,
    sourceEntityId: ctx.entity.id,
    hitPoint: { x: pos.x, y: pos.y + 1.0, z: pos.z },
  });
}

function triggerStagger(
  ctx: ScriptContext,
  state: RobotRuntimeState,
  durationSec: number,
): void {
  if (isInactiveMode(state.mode) || state.mode === 'self_destruct') return;
  state.telegraphLaserVfx = stopVfxSafe(state.telegraphLaserVfx);
  state.mode = 'staggered';
  state.staggerTimer = durationSec;
  state.locomotion?.markExternalAction();
  if (state.config.anims.hitReact) {
    state.attackPlayId = ctx.world.anim.play(ctx.entity.id, {
      clipPath: state.config.anims.hitReact,
      loop: false,
      playRate: 1.0,
      blendIn: 0.06,
    });
  }
}

function beginAttack(
  ctx: ScriptContext,
  state: RobotRuntimeState,
  target: ScriptEntityApi,
): void {
  const loco = state.locomotion;
  if (!loco) return;
  const pos = ctx.entity.transform.position;
  const tp = target.transform.position;
  const faceYaw = Math.atan2(tp.x - pos.x, tp.z - pos.z);
  loco.syncExternalYaw(faceYaw, ctx.entity, true);

  if (state.config.variant === 'bomber') {
    enterSelfDestruct(ctx, state);
    return;
  }

  state.mode = 'attack';
  state.attackElapsed = 0;
  state.latchedTelegraph = false;
  state.latchedStrike = false;
  state.latchedShot0 = false;
  state.latchedShot1 = false;
  state.latchedWindup = false;
  state.latchedThrow = false;
  state.latchedDetonate = false;
  loco.markExternalAction();

  if (state.config.variant === 'melee') {
    const isSlam =
      Boolean(state.config.anims.attackSecondary) &&
      state.attackComboIndex % 3 === 2;
    state.attackComboIndex++;
    state.attackKind = isSlam ? 'secondary' : 'primary';
    const clip = isSlam
      ? state.config.anims.attackSecondary
      : state.config.anims.attackPrimary;
    state.attackPlayId = ctx.world.anim.play(ctx.entity.id, {
      clipPath: clip,
      loop: false,
      playRate: 1.0,
      blendIn: 0.1,
    });
  } else if (state.config.variant === 'ranged') {
    state.attackKind = 'rifle';
    state.attackPlayId = ctx.world.anim.play(ctx.entity.id, {
      clipPath: state.config.anims.attackPrimary,
      loop: false,
      playRate: 1.0,
      blendIn: 0.1,
    });
    if (state.config.vfx.telegraphFx && !state.telegraphLaserVfx) {
      const muzzleInit = getWeaponWorldOrigin(
        ctx,
        loco.yawRad,
        'weapon_r',
        [0, 0.09, 0.63],
        0.82,
        0.26,
        1.34,
      );
      state.telegraphLaserVfx = ctx.world.vfx.spawn(state.config.vfx.telegraphFx, {
        position: [muzzleInit.x, muzzleInit.y, muzzleInit.z],
        loop: true,
        autoDestroy: false,
        scale: 1.0,
        intensity: 1.35,
        seed: nextSeed(state, 2857),
      });
      updateRangedLaserTelegraph(ctx, state, target);
    }
  } else {
    state.attackKind = 'throw';
    state.attackPlayId = ctx.world.anim.play(ctx.entity.id, {
      clipPath: state.config.anims.attackPrimary,
      loop: false,
      playRate: 1.0,
      blendIn: 0.1,
    });
  }
}

export default defineScript({
  displayName: 'Robot Enforcer AI',
  description:
    'DataTable-driven tactical AI, zero-pop locomotion animation chain, variant weapons/projectiles, and stylized VFX controller for A.R.I.S.E. Security Droids.',

  props: {
    configTable: prop.asset('data_table', {
      default: 'data/RobotEnforcerVariants.dtable.json',
      label: 'Variant Config Table',
    }),
    variantRow: prop.string('Melee_Arc', {
      label: 'Variant Row Key',
    }),
    aggroRadiusOverride: prop.number(-1, {
      min: -1,
      max: 50,
      step: 0.5,
      label: 'Aggro Radius Override (-1 = Table)',
    }),
    logEvents: prop.boolean(false, {
      label: 'Log State Transitions',
    }),
  },

  signals: {
    onAiStateChanged: signal<{ from: RobotAiMode; to: RobotAiMode }>(
      'Emitted when robot AI transitions state',
    ),
  },

  state: (): RobotRuntimeState => ({
    config: DEFAULT_FALLBACK_CONFIG,
    locomotion: null,
    projectiles: null,
    breakaway: null,
    mode: 'idle_guard',
    spawnPos: { x: 0, y: 0, z: 0 },
    spawnYawRad: 0,
    healthBarHeight: 2.05,
    deadTimer: 0,
    respawnDelay: 6,
    lastDamageDir: { x: 0, y: 0, z: 0 },
    respawnBeaconVfx: null,
    respawnBeaconSpawned: false,
    respawnPhaseTimer: 0,
    respawnTouchdownDone: false,
    cooldownTimer: 0,
    staggerTimer: 0,
    hitReactCooldown: 0,
    hitFlashTimer: 0,
    attackPlayId: 0,
    attackKind: 'primary',
    attackElapsed: 0,
    attackComboIndex: 0,
    latchedTelegraph: false,
    latchedStrike: false,
    latchedShot0: false,
    latchedShot1: false,
    latchedWindup: false,
    latchedThrow: false,
    latchedDetonate: false,
    selfDestructTriggeredDeath: false,
    strafeSign: 1,
    strafeFlipTimer: 2.2,
    seedCounter: 1,
    idleArcVfx: null,
    telegraphLaserVfx: null,
    chargeTrailVfx: null,
    selfDestructChargeVfx: null,
    throwableChildIds: [],
    throwableRestoreTimer: 0,
    unsubs: [],
  }),

  onStart(ctx) {
    const { entity, props, state, world, log } = ctx;
    const rawRow = world.data.getTableRow<Partial<RobotVariantRow>>(
      props.configTable,
      props.variantRow,
    );
    state.config = clampConfig(rawRow);
    const pos = entity.transform.position;
    state.spawnPos = { x: pos.x, y: pos.y, z: pos.z };
    state.spawnYawRad = quatToYawRad(entity.transform.quaternion);

    // Deterministic initial strafe sign from entity ID characters
    let hash = 0;
    for (let i = 0; i < entity.id.length; i++) {
      hash = (hash * 31 + entity.id.charCodeAt(i)) | 0;
    }
    state.strafeSign = (hash & 1) === 0 ? 1 : -1;
    state.seedCounter = (Math.abs(hash) % 97) + 1;

    // Discover child prop entities (e.g., throwable canister for Grenadier)
    const throwables: string[] = [];
    const allEnts = world.getEntities();
    for (let i = 0; i < allEnts.length; i++) {
      const candidate = allEnts[i];
      if (candidate.parentId === entity.id && candidate.hasTag('throwable_prop')) {
        throwables.push(candidate.id);
      }
    }
    state.throwableChildIds = throwables;

    const loco = new RobotLocomotionController();
    state.locomotion = loco;
    state.projectiles = new RobotProjectileManager();
    state.breakaway = new RobotBreakawayManager();
    const healthComp = entity
      .getComponents('script')
      .find((c) => typeof c.script === 'string' && c.script.includes('Health'));
    const rawHbHeight = Number(healthComp?.props?.healthBarHeight);
    state.healthBarHeight = Number.isFinite(rawHbHeight) && rawHbHeight > 0 ? rawHbHeight : 2.05;
    state.breakaway.preload(world, entity);
    loco.reset(entity, state.config.anims, ctx);

    if (state.config.variant === 'melee') {
      attachAmbientBatonArc(ctx, state);
    }

    const unsubFinished = entity.on<{ playId: number; time: number }>(
      'anim:finished',
      (ev) => {
        if (!ev || isInactiveMode(state.mode)) return;
        loco.onAnimFinished(ctx, state.config.anims, ev.playId);

        if (state.mode === 'attack' && ev.playId === state.attackPlayId) {
          // Ensure late latches fire cleanly if animation finishes slightly early
          if (state.attackKind === 'rifle') {
            if (!state.latchedShot0) {
              state.latchedShot0 = true;
              fireRifleShot(ctx, state, false);
            }
            if (!state.latchedShot1) {
              state.latchedShot1 = true;
              fireRifleShot(ctx, state, true);
            }
          } else if (state.attackKind === 'throw' && !state.latchedThrow) {
            state.latchedThrow = true;
            executeMolotovThrow(ctx, state);
          } else if (state.attackKind === 'primary' && !state.latchedStrike) {
            state.latchedStrike = true;
            executeMeleeSwing(ctx, state);
          } else if (state.attackKind === 'secondary' && !state.latchedStrike) {
            state.latchedStrike = true;
            executeMeleeSlam(ctx, state);
          }

          state.telegraphLaserVfx = stopVfxSafe(state.telegraphLaserVfx);
          state.cooldownTimer = state.config.attackCooldown;
          state.mode = 'chase';
          loco.resumeAfterExternal(ctx, state.config.anims, false, false);
        } else if (state.mode === 'self_destruct' && ev.playId === state.attackPlayId) {
          executeBomberDetonation(ctx, state);
        } else if (state.mode === 'staggered' && ev.playId === state.attackPlayId) {
          state.staggerTimer = 0;
          state.mode = state.config.variant === 'bomber' ? 'bomber_charge' : 'chase';
          loco.resumeAfterExternal(
            ctx,
            state.config.anims,
            false,
            state.mode === 'bomber_charge',
          );
        }
      },
    );

    const unsubNotify = entity.on<{
      playId: number;
      notifyType: string;
      label?: string;
      payload?: unknown;
      time: number;
    }>('anim:notify', (ev) => {
      if (!ev || isInactiveMode(state.mode)) return;
      if (ev.playId !== state.attackPlayId) return;
      const nType = ev.notifyType;

      if (state.mode === 'attack') {
        if (state.attackKind === 'primary' && nType === 'AttackStrike' && !state.latchedStrike) {
          state.latchedStrike = true;
          executeMeleeSwing(ctx, state);
        } else if (
          state.attackKind === 'secondary' &&
          nType === 'SlamImpact' &&
          !state.latchedStrike
        ) {
          state.latchedStrike = true;
          executeMeleeSlam(ctx, state);
        } else if (state.attackKind === 'rifle') {
          if (nType === 'AimLockStart') {
            state.latchedTelegraph = true;
          } else if (nType === 'RifleFire') {
            const p = ev.payload as { shotIndex?: number } | undefined;
            if (p?.shotIndex === 1 || state.latchedShot0) {
              if (!state.latchedShot1) {
                state.latchedShot1 = true;
                fireRifleShot(ctx, state, true);
              }
            } else if (!state.latchedShot0) {
              state.latchedShot0 = true;
              fireRifleShot(ctx, state, state.config.burstCount <= 1);
            }
          }
        } else if (state.attackKind === 'throw') {
          if (nType === 'ThrowWindup' && !state.latchedWindup) {
            state.latchedWindup = true;
          } else if (nType === 'ThrowRelease' && !state.latchedThrow) {
            state.latchedThrow = true;
            executeMolotovThrow(ctx, state);
          }
        }
      } else if (state.mode === 'self_destruct' && nType === 'Detonate') {
        executeBomberDetonation(ctx, state);
      }
    });

    const unsubDamaged = entity.on<DamageAppliedEvent>('onDamaged', (ev) => {
      if (isInactiveMode(state.mode)) return;
      const p = entity.transform.position;
      const hitPos = ev?.hitPoint ?? { x: p.x, y: p.y + 1.05, z: p.z };
      if (ev?.knockback && (ev.knockback.x !== 0 || ev.knockback.z !== 0)) {
        state.lastDamageDir = { x: ev.knockback.x, y: 0, z: ev.knockback.z };
      } else if (ev?.hitPoint) {
        state.lastDamageDir = { x: p.x - ev.hitPoint.x, y: 0, z: p.z - ev.hitPoint.z };
      }
      world.vfx.spawn('vfx/RobotEnforcer/VFX_Robot_HitSpark.dvfx.json', {
        position: [hitPos.x, hitPos.y, hitPos.z],
        loop: false,
        autoDestroy: true,
        scale: 0.9,
        intensity: 1.25,
        seed: nextSeed(state, 3761),
      });

      state.hitFlashTimer = 0.12;
      applyOverlayState(ctx, state);

      if (!ev?.killed && state.mode !== 'self_destruct' && state.hitReactCooldown <= 0) {
        state.hitReactCooldown = 0.72;
        if (state.mode === 'idle_guard') {
          state.mode = state.config.variant === 'bomber' ? 'bomber_charge' : 'chase';
          if (state.mode === 'bomber_charge') startBomberChargeFX(ctx, state);
        }
        // Only stagger outside mid-commit attacks unless stunned
        if (state.mode !== 'attack') {
          triggerStagger(ctx, state, 0.38);
        }
      }
    });

    const unsubDied = entity.on<DeathEvent>('onDied', (ev) => {
      if (state.mode === 'dead' || state.mode === 'dead_scattered') {
        return;
      }
      const prev = state.mode;
      const accent = variantAccentColor(state.config.variant);
      state.hitFlashTimer = 0;
      state.deadTimer = 0;
      state.respawnDelay =
        ev?.respawnDelay && ev.respawnDelay > 0
          ? ev.respawnDelay
          : state.config.variant === 'bomber'
            ? 7
            : 6;
      state.respawnBeaconSpawned = false;
      state.respawnBeaconVfx = stopVfxSafe(state.respawnBeaconVfx);
      state.idleArcVfx = stopVfxSafe(state.idleArcVfx);
      state.telegraphLaserVfx = stopVfxSafe(state.telegraphLaserVfx);
      state.chargeTrailVfx = stopVfxSafe(state.chargeTrailVfx);
      state.selfDestructChargeVfx = stopVfxSafe(state.selfDestructChargeVfx);
      world.setMeshOverlay(entity, { mode: 'default' });
      world.setHealthBar?.(entity.id, 0, 0);
      loco.markExternalAction();

      const dp = entity.transform.position;
      const isBlast = state.selfDestructTriggeredDeath;
      // The dedicated detonation owns the flash; keep the death effect as a fallback.
      if (state.config.vfx.deathFx && !(isBlast && state.config.vfx.impactFx)) {
        world.vfx.spawn(state.config.vfx.deathFx, {
          position: [dp.x, dp.y + 0.9, dp.z],
          loop: false,
          autoDestroy: true,
          scale: isBlast ? 1.45 : 1.25,
          intensity: isBlast ? 1.5 : 1.35,
          seed: nextSeed(state, isBlast ? 9137 : 8291),
          params: { accentColor: accent },
        });
      }

      state.mode = 'dead_scattered';
      world.setEntityPresentation?.(entity.id, { visible: false, physicsEnabled: false });
      state.breakaway?.triggerShatter(ctx, {
        mode: isBlast ? 'blast' : 'collapse',
        impactDir: isBlast ? undefined : state.lastDamageDir,
        accentColor: accent,
        seed: nextSeed(state, isBlast ? 9137 : 8291),
      });
      ctx.emit('onAiStateChanged', { from: prev, to: 'dead_scattered' });

      if (props.logEvents) {
        log.info(`[${entity.id}] Robot died (${state.config.variant}, from ${prev}) -> ${state.mode}`);
      }
    });

    const unsubRevived = entity.on('onRevived', () => {
      state.breakaway?.destroyAll(world);
      state.selfDestructTriggeredDeath = false;
      state.cooldownTimer = 0;
      state.staggerTimer = 0;
      state.hitReactCooldown = 0;
      state.hitFlashTimer = 0;
      state.deadTimer = 0;
      state.respawnPhaseTimer = 0;
      state.respawnTouchdownDone = false;
      grantInvulnerability(entity, RESPAWN_INVULN_DURATION_SEC);
      world.setHealthBar?.(entity.id, 0, 0);

      entity.transform.setPosition(
        state.spawnPos.x,
        state.spawnPos.y + RESPAWN_DROP_HEIGHT_M,
        state.spawnPos.z,
      );
      entity.transform.setRotationDeg(0, state.spawnYawRad * RAD_TO_DEG, 0);
      setThrowablePropsVisible(ctx, state.throwableChildIds, true);
      state.throwableRestoreTimer = 0;
      state.mode = 'respawning';
      applyOverlayState(ctx, state);
      world.setEntityPresentation?.(entity.id, { visible: true, physicsEnabled: false });
      loco.syncExternalYaw(state.spawnYawRad, entity, true);
      if (state.config.anims.runStop) {
        world.anim.play(entity.id, {
          clipPath: state.config.anims.runStop,
          loop: false,
          playRate: 0.6,
          blendIn: 0.02,
          startTime: 0,
          holdEnd: true,
        });
      }
    });

    state.unsubs.push(unsubFinished, unsubNotify, unsubDamaged, unsubDied, unsubRevived);

    if (props.logEvents) {
      log.info(`[${entity.id}] RobotEnforcerAI ready (${props.variantRow})`);
    }
  },

  onFixedUpdate(ctx, dt) {
    if (dt <= 0) return;
    const { entity, props, state, world, emit } = ctx;
    const loco = state.locomotion;
    const projs = state.projectiles;
    if (!loco || !projs) return;

    projs.step(ctx, dt);
    state.breakaway?.step(world, dt);

    if (state.hitReactCooldown > 0) state.hitReactCooldown = Math.max(0, state.hitReactCooldown - dt);
    if (state.cooldownTimer > 0) state.cooldownTimer = Math.max(0, state.cooldownTimer - dt);

    if (state.hitFlashTimer > 0) {
      state.hitFlashTimer = Math.max(0, state.hitFlashTimer - dt);
      if (state.hitFlashTimer === 0) {
        applyOverlayState(ctx, state);
      }
    }

    if (state.throwableRestoreTimer > 0) {
      state.throwableRestoreTimer = Math.max(0, state.throwableRestoreTimer - dt);
      if (state.throwableRestoreTimer === 0) {
        setThrowablePropsVisible(ctx, state.throwableChildIds, true);
      }
    }

    if (state.mode === 'dead_scattered') {
      state.deadTimer += dt;
      const remaining = Math.max(0, state.respawnDelay - state.deadTimer);
      if (remaining > 0 && remaining <= RESPAWN_BEACON_LEAD_SEC && !state.respawnBeaconSpawned) {
        state.respawnBeaconSpawned = true;
        state.respawnBeaconVfx = world.vfx.spawn(RESPAWN_BEACON_VFX_PATH, {
          position: [state.spawnPos.x, state.spawnPos.y, state.spawnPos.z],
          loop: true,
          autoDestroy: false,
          scale: 1.0,
          intensity: 1.3,
          seed: nextSeed(state, 6143),
          params: { accentColor: variantAccentColor(state.config.variant) },
        });
      }
      return;
    }

    if (state.mode === 'respawning') {
      state.respawnPhaseTimer += dt;
      if (!state.respawnTouchdownDone) {
        if (state.respawnPhaseTimer < RESPAWN_DROP_DURATION_SEC) {
          const u = state.respawnPhaseTimer / RESPAWN_DROP_DURATION_SEC;
          const dropY = state.spawnPos.y + RESPAWN_DROP_HEIGHT_M * (1 - u * u);
          entity.transform.setPosition(state.spawnPos.x, dropY, state.spawnPos.z);
        } else {
          state.respawnTouchdownDone = true;
          entity.transform.setPosition(state.spawnPos.x, state.spawnPos.y, state.spawnPos.z);
          entity.transform.setRotationDeg(0, state.spawnYawRad * RAD_TO_DEG, 0);
          state.respawnBeaconVfx = stopVfxSafe(state.respawnBeaconVfx);
          world.vfx.spawn(RESPAWN_LAND_VFX_PATH, {
            position: [state.spawnPos.x, state.spawnPos.y, state.spawnPos.z],
            loop: false,
            autoDestroy: true,
            scale: 1.05,
            intensity: 1.3,
            seed: nextSeed(state, 7109),
            params: { accentColor: variantAccentColor(state.config.variant) },
          });
          world.playCameraShake('RobotRespawnLand');
          world.setEntityPresentation?.(entity.id, { visible: true, physicsEnabled: true });
          world.setHealthBar?.(entity.id, 1, state.healthBarHeight);
          state.hitFlashTimer = 0.14;
          applyOverlayState(ctx, state);
          loco.reset(entity, state.config.anims, ctx);
          if (state.config.anims.runStop) {
            world.anim.play(entity.id, {
              clipPath: state.config.anims.runStop,
              loop: false,
              playRate: 1.0,
              blendIn: 0.04,
            });
          }
          if (state.config.variant === 'melee') {
            attachAmbientBatonArc(ctx, state);
          }
        }
      } else if (state.respawnPhaseTimer >= RESPAWN_RECOVERY_END_SEC) {
        state.mode = 'idle_guard';
        state.hitFlashTimer = 0;
        applyOverlayState(ctx, state);
        if (state.config.anims.idle) {
          world.anim.play(entity.id, {
            clipPath: state.config.anims.idle,
            loop: true,
            playRate: 1.0,
            blendIn: 0.12,
          });
        }
        emit('onAiStateChanged', { from: 'respawning', to: 'idle_guard' });
      }
      return;
    }

    if (state.mode === 'dead') return;

    const prevMode = state.mode;
    const pos = entity.transform.position;
    const player = findPrimaryPlayer(ctx);
    const aggroR =
      props.aggroRadiusOverride > 0 ? props.aggroRadiusOverride : state.config.aggroRadius;

    // 1. Staggered wait
    if (state.mode === 'staggered') {
      state.staggerTimer -= dt;
      if (state.staggerTimer <= 0) {
        state.mode = state.config.variant === 'bomber' ? 'bomber_charge' : 'chase';
        loco.resumeAfterExternal(ctx, state.config.anims, false, state.mode === 'bomber_charge');
      }
      if (state.mode !== prevMode) emit('onAiStateChanged', { from: prevMode, to: state.mode });
      return;
    }

    // 2. Self-destruct fuse countdown
    if (state.mode === 'self_destruct') {
      state.attackElapsed += dt;
      if (player) {
        const pp = player.transform.position;
        loco.rotateToward(
          entity,
          Math.atan2(pp.x - pos.x, pp.z - pos.z),
          state.config.turnSpeedDeg,
          dt,
        );
      }
      if (!state.latchedDetonate && state.attackElapsed >= state.config.selfDestructFuseSec) {
        executeBomberDetonation(ctx, state);
      }
      return;
    }

    // 3. Active attack tracking + time-based fallback latches
    if (state.mode === 'attack') {
      state.attackElapsed += dt;
      if (player) {
        const pp = player.transform.position;
        const turnRate =
          state.attackKind === 'rifle'
            ? state.config.turnSpeedDeg * 0.65
            : state.config.turnSpeedDeg * 0.45;
        loco.rotateToward(entity, Math.atan2(pp.x - pos.x, pp.z - pos.z), turnRate, dt);
      }

      if (state.attackKind === 'primary' && !state.latchedStrike && state.attackElapsed >= 0.48) {
        state.latchedStrike = true;
        executeMeleeSwing(ctx, state);
      } else if (state.attackKind === 'secondary' && !state.latchedStrike && state.attackElapsed >= 0.60) {
        state.latchedStrike = true;
        executeMeleeSlam(ctx, state);
      } else if (state.attackKind === 'rifle') {
        updateRangedLaserTelegraph(ctx, state, player);
        if (!state.latchedShot0 && state.attackElapsed >= 0.50) {
          state.latchedShot0 = true;
          fireRifleShot(ctx, state, state.config.burstCount <= 1);
        }
        if (
          state.config.burstCount >= 2 &&
          !state.latchedShot1 &&
          state.attackElapsed >= 0.70
        ) {
          state.latchedShot1 = true;
          fireRifleShot(ctx, state, true);
        }
      } else if (state.attackKind === 'throw' && !state.latchedThrow && state.attackElapsed >= 0.58) {
        state.latchedThrow = true;
        executeMolotovThrow(ctx, state);
      }

      // Safety exit timeout if anim:finished event ever failed to arrive
      if (state.attackElapsed >= 1.65) {
        state.telegraphLaserVfx = stopVfxSafe(state.telegraphLaserVfx);
        state.cooldownTimer = state.config.attackCooldown;
        state.mode = 'chase';
        loco.resumeAfterExternal(ctx, state.config.anims, false, false);
      }
      if (state.mode !== prevMode) emit('onAiStateChanged', { from: prevMode, to: state.mode });
      return;
    }

    // 4. Idle Guard
    if (state.mode === 'idle_guard') {
      if (player) {
        const pp = player.transform.position;
        const dist = Math.hypot(pp.x - pos.x, pp.z - pos.z);
        if (dist <= aggroR) {
          if (state.config.variant === 'bomber') {
            state.mode = 'bomber_charge';
            startBomberChargeFX(ctx, state);
          } else {
            state.mode = 'chase';
          }
          if (state.mode !== prevMode) emit('onAiStateChanged', { from: prevMode, to: state.mode });
          return;
        }
      }
      loco.step(ctx, state.config.anims, 0, 0, state.spawnYawRad, state.config.turnSpeedDeg, 'idle', dt);
      return;
    }

    // 5. No alive target or surpassed leash -> return home or idle
    if (!player) {
      state.mode = 'idle_guard';
      state.chargeTrailVfx = stopVfxSafe(state.chargeTrailVfx);
      applyOverlayState(ctx, state);
      loco.step(ctx, state.config.anims, 0, 0, state.spawnYawRad, state.config.turnSpeedDeg, 'idle', dt);
      if (state.mode !== prevMode) emit('onAiStateChanged', { from: prevMode, to: state.mode });
      return;
    }

    const pp = player.transform.position;
    const dx = pp.x - pos.x;
    const dz = pp.z - pos.z;
    const distToPlayer = Math.hypot(dx, dz);
    const facePlayerYaw = Math.atan2(dx, dz);
    const dirX = distToPlayer > 1e-4 ? dx / distToPlayer : Math.sin(facePlayerYaw);
    const dirZ = distToPlayer > 1e-4 ? dz / distToPlayer : Math.cos(facePlayerYaw);

    const homeDist = Math.hypot(pos.x - state.spawnPos.x, pos.z - state.spawnPos.z);
    if (homeDist > state.config.leashRadius) {
      const hdx = state.spawnPos.x - pos.x;
      const hdz = state.spawnPos.z - pos.z;
      const hd = Math.hypot(hdx, hdz);
      const hyaw = Math.atan2(hdx, hdz);
      const speed = state.config.moveSpeed;
      loco.step(
        ctx,
        state.config.anims,
        (hdx / Math.max(1e-4, hd)) * speed,
        (hdz / Math.max(1e-4, hd)) * speed,
        hyaw,
        state.config.turnSpeedDeg,
        'run',
        dt,
      );
      if (hd < 1.2) {
        state.mode = 'idle_guard';
        state.chargeTrailVfx = stopVfxSafe(state.chargeTrailVfx);
        applyOverlayState(ctx, state);
      }
      return;
    }

    // 6. Bomber frenzy charge
    if (state.mode === 'bomber_charge') {
      const hp = queryHealth(entity);
      const lowHpEmergency = hp && hp.max > 0 && hp.ratio <= 0.25 && distToPlayer <= 3.6;
      if (distToPlayer <= state.config.attackRange || lowHpEmergency) {
        enterSelfDestruct(ctx, state);
        emit('onAiStateChanged', { from: prevMode, to: state.mode });
        return;
      }
      loco.step(
        ctx,
        state.config.anims,
        dirX * state.config.chargeSpeed,
        dirZ * state.config.chargeSpeed,
        facePlayerYaw,
        state.config.turnSpeedDeg,
        'charge',
        dt,
      );
      return;
    }

    // 7. Chase & Variant Tactical Spacing (Melee / Ranged / Grenadier)
    let velX = 0;
    let velZ = 0;
    let moveMode: 'idle' | 'run' = 'idle';

    if (state.config.variant === 'melee') {
      if (distToPlayer <= state.config.attackRange) {
        if (state.cooldownTimer <= 0) {
          beginAttack(ctx, state, player);
          emit('onAiStateChanged', { from: prevMode, to: state.mode });
          return;
        }
      } else {
        velX = dirX * state.config.moveSpeed;
        velZ = dirZ * state.config.moveSpeed;
        moveMode = 'run';
      }
    } else if (state.config.variant === 'ranged') {
      state.strafeFlipTimer -= dt;
      if (state.strafeFlipTimer <= 0) {
        state.strafeFlipTimer = 2.6;
        state.strafeSign = -state.strafeSign;
      }
      let hasLos = true;
      if (world.physics && distToPlayer > 0.5) {
        const hit = world.physics.raycast(
          { x: pos.x, y: pos.y + 1.32, z: pos.z },
          { x: dirX, y: (pp.y + 1.05 - (pos.y + 1.32)) / distToPlayer, z: dirZ },
          distToPlayer - 0.35,
          {
            excludeEntityIds: [entity.id, player.id],
            excludeTags: ['robot', 'projectile'],
            includeTriggers: false,
            includeSolid: true,
          },
        );
        if (hit && hit.distance < distToPlayer - 0.5) {
          hasLos = false;
        }
      }

      if (distToPlayer < state.config.preferredMinRange) {
        // Back away + slight lateral strafe
        const perpX = -dirZ * state.strafeSign;
        const perpZ = dirX * state.strafeSign;
        velX = (-dirX * 0.78 + perpX * 0.45) * state.config.moveSpeed;
        velZ = (-dirZ * 0.78 + perpZ * 0.45) * state.config.moveSpeed;
        moveMode = 'run';
      } else if (distToPlayer > state.config.attackRange) {
        velX = dirX * state.config.moveSpeed;
        velZ = dirZ * state.config.moveSpeed;
        moveMode = 'run';
      } else if (!hasLos) {
        // Strafe around cover to clear line of sight
        const perpX = -dirZ * state.strafeSign;
        const perpZ = dirX * state.strafeSign;
        velX = perpX * state.config.moveSpeed * 0.9;
        velZ = perpZ * state.config.moveSpeed * 0.9;
        moveMode = 'run';
      } else if (state.cooldownTimer <= 0) {
        beginAttack(ctx, state, player);
        emit('onAiStateChanged', { from: prevMode, to: state.mode });
        return;
      }
    } else {
      // Grenadier: lob ballistic Molotovs from medium-long range
      if (distToPlayer < state.config.preferredMinRange) {
        velX = -dirX * state.config.moveSpeed * 0.8;
        velZ = -dirZ * state.config.moveSpeed * 0.8;
        moveMode = 'run';
      } else if (distToPlayer > state.config.attackRange) {
        velX = dirX * state.config.moveSpeed;
        velZ = dirZ * state.config.moveSpeed;
        moveMode = 'run';
      } else if (state.cooldownTimer <= 0) {
        beginAttack(ctx, state, player);
        emit('onAiStateChanged', { from: prevMode, to: state.mode });
        return;
      }
    }

    loco.step(
      ctx,
      state.config.anims,
      velX,
      velZ,
      facePlayerYaw,
      state.config.turnSpeedDeg,
      moveMode,
      dt,
    );
  },

  onDestroy(ctx) {
    const { state } = ctx;
    for (let i = 0; i < state.unsubs.length; i++) {
      state.unsubs[i]();
    }
    state.unsubs.length = 0;
    state.idleArcVfx = stopVfxSafe(state.idleArcVfx);
    state.telegraphLaserVfx = stopVfxSafe(state.telegraphLaserVfx);
    state.chargeTrailVfx = stopVfxSafe(state.chargeTrailVfx);
    state.selfDestructChargeVfx = stopVfxSafe(state.selfDestructChargeVfx);
    state.respawnBeaconVfx = stopVfxSafe(state.respawnBeaconVfx);
    state.breakaway?.destroyAll(ctx.world);
    state.breakaway = null;
    state.projectiles?.dispose();
    state.projectiles = null;
    state.locomotion = null;
    setThrowablePropsVisible(ctx, state.throwableChildIds, true);
    ctx.world.setMeshOverlay(ctx.entity, { mode: 'default' });
  },
});
