import {
  defineScript,
  type ScriptContext,
  type ScriptVec3,
  type VfxHandle,
} from 'dojo/script';
import { applyDamage, queryInvulnerability } from '../../Health';
import { solveProjectileLaunchVelocity } from '../../abilities/schoolgirl/BlackHoleActor';
import {
  paintElementalCircle,
  paintElementalRing,
} from '../../combat/elemental/ElementalSurfaceManager';

export interface PlasmaBoltSpawnOptions {
  sourceId: string;
  startPos: ScriptVec3;
  targetPos: ScriptVec3;
  speed: number;
  damage: number;
  damageType: string;
  boltFx: string;
  impactFx: string;
  cameraShakeRow: string;
}

export interface MolotovSpawnOptions {
  sourceId: string;
  startPos: ScriptVec3;
  targetGroundPos: ScriptVec3;
  speed: number;
  gravity?: number;
  impactDamage: number;
  aoeRadius: number;
  damageType: string;
  firePoolDuration: number;
  firePoolTickDamage: number;
  firePoolTickInterval: number;
  trailFx: string;
  dangerZoneFx: string;
  burstFx: string;
  firePoolFx: string;
  cameraShakeRow: string;
}

interface ActivePlasmaBolt {
  sourceId: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  elapsed: number;
  maxLife: number;
  damage: number;
  damageType: string;
  impactFx: string;
  cameraShakeRow: string;
  vfx: VfxHandle | null;
}

interface ActiveMolotov {
  sourceId: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  gravity: number;
  groundY: number;
  elapsed: number;
  maxLife: number;
  impactDamage: number;
  aoeRadius: number;
  damageType: string;
  firePoolDuration: number;
  burstFx: string;
  cameraShakeRow: string;
  trailVfx: VfxHandle | null;
  dangerVfx: VfxHandle | null;
}

interface ExpandingFirePool {
  sourceId: string;
  center: ScriptVec3;
  startRadius: number;
  targetRadius: number;
  paintedRadius: number;
  totalDurationSec: number;
  elapsed: number;
  expandDurationSec: number;
}

const RAD_TO_DEG = 180 / Math.PI;
const BOLT_DAMAGE_RADIUS = 0.42;
const MOLOTOV_CORE_RADIUS_M = 0.55;
const MOLOTOV_EXPAND_DURATION_SEC = 0.34;
const MOLOTOV_EXPAND_STEP_M = 0.28;

/**
 * PIE-scoped manager for Robot Plasma Bolts, ballistic Molotov / Grenade arcs,
 * ground danger rings, and elemental fire surfaces. Zero module-level state.
 */
export class RobotProjectileManager {
  private readonly bolts: ActivePlasmaBolt[] = [];
  private readonly molotovs: ActiveMolotov[] = [];
  private readonly expandingPools: ExpandingFirePool[] = [];
  private seedCounter = 1;

  public spawnPlasmaBolt(ctx: ScriptContext, opts: PlasmaBoltSpawnOptions): void {
    const dx = opts.targetPos.x - opts.startPos.x;
    const dy = opts.targetPos.y - opts.startPos.y;
    const dz = opts.targetPos.z - opts.startPos.z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return;

    const dirX = dx / len;
    const dirY = dy / len;
    const dirZ = dz / len;
    const speed = Math.max(1, opts.speed);
    const rxDeg = Math.atan2(-dirY, dirZ) * RAD_TO_DEG;
    const ryDeg = Math.atan2(dirX, Math.hypot(dirY, dirZ)) * RAD_TO_DEG;

    const vfx = opts.boltFx
      ? ctx.world.vfx.spawn(opts.boltFx, {
          position: [opts.startPos.x, opts.startPos.y, opts.startPos.z],
          rotationDeg: [rxDeg, ryDeg, 0],
          loop: true,
          autoDestroy: false,
          scale: 1.0,
          intensity: 1.35,
          seed: (this.seedCounter++ * 7919) & 0xffff,
        })
      : null;

    this.bolts.push({
      sourceId: opts.sourceId,
      x: opts.startPos.x,
      y: opts.startPos.y,
      z: opts.startPos.z,
      vx: dirX * speed,
      vy: dirY * speed,
      vz: dirZ * speed,
      elapsed: 0,
      maxLife: 2.2,
      damage: opts.damage,
      damageType: opts.damageType,
      impactFx: opts.impactFx,
      cameraShakeRow: opts.cameraShakeRow,
      vfx,
    });
  }

  public spawnMolotov(ctx: ScriptContext, opts: MolotovSpawnOptions): void {
    const gravity = opts.gravity ?? 16.0;
    const launch = solveProjectileLaunchVelocity(
      opts.startPos,
      opts.targetGroundPos,
      opts.speed,
      gravity,
    );

    const dangerScale = Math.max(0.4, opts.aoeRadius / 2.2);
    const dangerVfx = opts.dangerZoneFx
      ? ctx.world.vfx.spawn(opts.dangerZoneFx, {
          position: [
            opts.targetGroundPos.x,
            opts.targetGroundPos.y + 0.04,
            opts.targetGroundPos.z,
          ],
          loop: true,
          autoDestroy: false,
          scale: dangerScale,
          intensity: 1.15,
          seed: (this.seedCounter++ * 4219) & 0xffff,
        })
      : null;

    const trailVfx = opts.trailFx
      ? ctx.world.vfx.spawn(opts.trailFx, {
          position: [opts.startPos.x, opts.startPos.y, opts.startPos.z],
          loop: true,
          autoDestroy: false,
          scale: 1.0,
          intensity: 1.2,
          seed: (this.seedCounter++ * 3571) & 0xffff,
        })
      : null;

    this.molotovs.push({
      sourceId: opts.sourceId,
      x: opts.startPos.x,
      y: opts.startPos.y,
      z: opts.startPos.z,
      vx: launch.x,
      vy: launch.y,
      vz: launch.z,
      gravity,
      groundY: opts.targetGroundPos.y,
      elapsed: 0,
      maxLife: 3.5,
      impactDamage: opts.impactDamage,
      aoeRadius: opts.aoeRadius,
      damageType: opts.damageType,
      firePoolDuration: opts.firePoolDuration,
      burstFx: opts.burstFx,
      cameraShakeRow: opts.cameraShakeRow,
      trailVfx,
      dangerVfx,
    });
  }

  public step(ctx: ScriptContext, dt: number): void {
    if (dt <= 0) return;
    this.stepBolts(ctx, dt);
    this.stepMolotovs(ctx, dt);
    this.stepExpandingPools(ctx, dt);
  }

  private stepBolts(ctx: ScriptContext, dt: number): void {
    let i = 0;
    while (i < this.bolts.length) {
      const b = this.bolts[i];
      b.elapsed += dt;
      if (b.elapsed >= b.maxLife) {
        b.vfx?.stop({ graceful: false });
        this.bolts.splice(i, 1);
        continue;
      }

      const stepX = b.vx * dt;
      const stepY = b.vy * dt;
      const stepZ = b.vz * dt;
      const stepDist = Math.hypot(stepX, stepY, stepZ);
      const nextX = b.x + stepX;
      const nextY = b.y + stepY;
      const nextZ = b.z + stepZ;

      let hitPoint: ScriptVec3 | null = null;
      let hitNormal: ScriptVec3 = { x: 0, y: 1, z: 0 };
      let hitEntityId: string | undefined;

      if (stepDist > 1e-4 && ctx.world.physics) {
        const hit = ctx.world.physics.shapeCast(
          { kind: 'sphere', radius: 0.14 },
          { x: b.x, y: b.y, z: b.z },
          { x: stepX / stepDist, y: stepY / stepDist, z: stepZ / stepDist },
          stepDist,
          undefined,
          {
            excludeEntityIds: [b.sourceId],
            excludeTags: ['enemy', 'robot', 'projectile'],
            includeTriggers: false,
            includeSolid: true,
          },
        );
        if (hit) {
          const hitTarget = hit.entityId ? ctx.world.getEntity(hit.entityId) : null;
          if (!hitTarget || !queryInvulnerability(hitTarget).unselectable) {
            hitPoint = hit.point;
            hitNormal = hit.normal;
            hitEntityId = hit.entityId;
          }
        }
      }

      // Fallback distance hit check vs player collider center if physics sweep missed thin movement
      if (!hitPoint) {
        const players = ctx.world.findEntitiesByTag('player');
        for (let p = 0; p < players.length; p++) {
          const pl = players[p];
          if (!pl || !pl.enabled) continue;
          if (queryInvulnerability(pl).unselectable) continue;
          const pp = pl.transform.position;
          const dist = Math.hypot(nextX - pp.x, nextY - (pp.y + 1.0), nextZ - pp.z);
          if (dist <= BOLT_DAMAGE_RADIUS + 0.35) {
            hitPoint = { x: nextX, y: nextY, z: nextZ };
            hitNormal = { x: -stepX / Math.max(1e-4, stepDist), y: 0.2, z: -stepZ / Math.max(1e-4, stepDist) };
            hitEntityId = pl.id;
            break;
          }
        }
      }

      if (hitPoint) {
        b.vfx?.setPosition(hitPoint.x, hitPoint.y, hitPoint.z);
        b.vfx?.stop({ graceful: false });

        if (b.impactFx) {
          ctx.world.vfx.spawn(b.impactFx, {
            position: [hitPoint.x, hitPoint.y, hitPoint.z],
            loop: false,
            autoDestroy: true,
            scale: 1.0,
            intensity: 1.2,
            seed: (this.seedCounter++ * 6133) & 0xffff,
          });
        }

        if (hitEntityId) {
          const target = ctx.world.getEntity(hitEntityId);
          if (target && !target.hasTag('enemy') && !target.hasTag('robot')) {
            const res = applyDamage(target, {
              amount: b.damage,
              damageType: b.damageType,
              team: 'enemy',
              sourceEntityId: b.sourceId,
              hitPoint,
              hitNormal,
            });
            if (res.applied && b.cameraShakeRow) {
              ctx.world.playCameraShake(b.cameraShakeRow);
            }
          }
        }

        this.bolts.splice(i, 1);
        continue;
      }

      b.x = nextX;
      b.y = nextY;
      b.z = nextZ;
      b.vfx?.setPosition(b.x, b.y, b.z);
      i++;
    }
  }

  private stepMolotovs(ctx: ScriptContext, dt: number): void {
    let i = 0;
    while (i < this.molotovs.length) {
      const m = this.molotovs[i];
      m.elapsed += dt;

      const prevX = m.x;
      const prevY = m.y;
      const prevZ = m.z;
      m.vy -= m.gravity * dt;
      const nextX = prevX + m.vx * dt;
      const nextY = prevY + m.vy * dt;
      const nextZ = prevZ + m.vz * dt;

      let impacted = false;
      let impactPos: ScriptVec3 = { x: nextX, y: Math.max(m.groundY, nextY), z: nextZ };

      const segX = nextX - prevX;
      const segY = nextY - prevY;
      const segZ = nextZ - prevZ;
      const segLen = Math.hypot(segX, segY, segZ);
      if (segLen > 1e-4 && ctx.world.physics) {
        const hit = ctx.world.physics.shapeCast(
          { kind: 'sphere', radius: 0.16 },
          { x: prevX, y: prevY, z: prevZ },
          { x: segX / segLen, y: segY / segLen, z: segZ / segLen },
          segLen,
          undefined,
          {
            excludeEntityIds: [m.sourceId],
            excludeTags: ['enemy', 'robot', 'projectile'],
            includeTriggers: false,
            includeSolid: true,
          },
        );
        if (hit) {
          impacted = true;
          impactPos = hit.point;
        }
      }

      if (!impacted && (nextY <= m.groundY + 0.06 || m.elapsed >= m.maxLife)) {
        impacted = true;
        impactPos = { x: nextX, y: m.groundY, z: nextZ };
      }

      if (impacted) {
        m.trailVfx?.stop({ graceful: true });
        m.dangerVfx?.stop({ graceful: false });
        this.detonateMolotov(ctx, m, impactPos);
        this.molotovs.splice(i, 1);
        continue;
      }

      m.x = nextX;
      m.y = nextY;
      m.z = nextZ;
      m.trailVfx?.setPosition(m.x, m.y, m.z);
      i++;
    }
  }

  private detonateMolotov(
    ctx: ScriptContext,
    m: ActiveMolotov,
    center: ScriptVec3,
  ): void {
    const groundY = center.y;
    if (m.burstFx) {
      ctx.world.vfx.spawn(m.burstFx, {
        position: [center.x, groundY + 0.05, center.z],
        loop: false,
        autoDestroy: true,
        scale: Math.max(0.5, m.aoeRadius / 2.2),
        intensity: 1.25,
        seed: (this.seedCounter++ * 8191) & 0xffff,
      });
    }
    if (m.cameraShakeRow) {
      ctx.world.playCameraShake(m.cameraShakeRow);
    }

    this.applyAoeDamage(ctx, m.sourceId, center, m.aoeRadius, m.impactDamage, m.damageType);

    if (m.firePoolDuration > 0.05) {
      const coreRadius = Math.min(m.aoeRadius, MOLOTOV_CORE_RADIUS_M);
      paintElementalCircle(ctx.world, 'fire', center, coreRadius, {
        durationSec: m.firePoolDuration,
        sourceEntityId: m.sourceId,
        team: 'enemy',
      });
      if (m.aoeRadius > coreRadius + 0.05) {
        this.expandingPools.push({
          sourceId: m.sourceId,
          center: { x: center.x, y: center.y, z: center.z },
          startRadius: coreRadius,
          targetRadius: m.aoeRadius,
          paintedRadius: coreRadius,
          totalDurationSec: m.firePoolDuration,
          elapsed: 0,
          expandDurationSec: MOLOTOV_EXPAND_DURATION_SEC,
        });
      }
    }
  }

  private stepExpandingPools(ctx: ScriptContext, dt: number): void {
    let i = 0;
    while (i < this.expandingPools.length) {
      const pool = this.expandingPools[i];
      pool.elapsed += dt;
      const t = Math.min(1, pool.elapsed / pool.expandDurationSec);
      // Fast ease-out splash surge matching shattered fuel spreading across the floor.
      const eased = 1 - (1 - t) * (1 - t);
      const nextRadius =
        pool.startRadius + (pool.targetRadius - pool.startRadius) * eased;
      const done = t >= 1;

      if (done || nextRadius - pool.paintedRadius >= MOLOTOV_EXPAND_STEP_M) {
        const innerRadius = Math.max(0, pool.paintedRadius - 0.2);
        const outerRadius = done ? pool.targetRadius : nextRadius;
        const remainingDuration = Math.max(0.2, pool.totalDurationSec - pool.elapsed);
        paintElementalRing(ctx.world, 'fire', pool.center, innerRadius, outerRadius, {
          durationSec: remainingDuration,
          sourceEntityId: pool.sourceId,
          team: 'enemy',
        });
        pool.paintedRadius = outerRadius;
      }

      if (done) {
        this.expandingPools.splice(i, 1);
      } else {
        i++;
      }
    }
  }

  private applyAoeDamage(
    ctx: ScriptContext,
    sourceId: string,
    center: ScriptVec3,
    radius: number,
    damage: number,
    damageType: string,
  ): void {
    if (damage <= 0 || radius <= 0) return;
    const players = ctx.world.findEntitiesByTag('player');
    for (let i = 0; i < players.length; i++) {
      const target = players[i];
      if (!target || !target.enabled) continue;
      const tp = target.transform.position;
      const dist = Math.hypot(tp.x - center.x, tp.z - center.z);
      if (dist <= radius + 0.35 && Math.abs(tp.y - center.y) <= 2.4) {
        applyDamage(target, {
          amount: damage,
          damageType,
          team: 'enemy',
          sourceEntityId: sourceId,
          hitPoint: { x: tp.x, y: tp.y + 0.9, z: tp.z },
        });
      }
    }
  }

  public dispose(): void {
    for (let i = 0; i < this.bolts.length; i++) {
      this.bolts[i].vfx?.stop({ graceful: false });
      this.bolts[i].vfx?.dispose();
    }
    this.bolts.length = 0;

    for (let i = 0; i < this.molotovs.length; i++) {
      this.molotovs[i].trailVfx?.stop({ graceful: false });
      this.molotovs[i].trailVfx?.dispose();
      this.molotovs[i].dangerVfx?.stop({ graceful: false });
      this.molotovs[i].dangerVfx?.dispose();
    }
    this.molotovs.length = 0;
    this.expandingPools.length = 0;
  }
}

export default defineScript({
  displayName: 'Robot Projectile Manager',
  description: 'Internal plasma bolt and ballistic incendiary projectile manager for RobotEnforcerAI.',
});
