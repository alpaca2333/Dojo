import {
  defineScript,
  type ScriptContext,
  type ScriptEntityApi,
  type ScriptVec3,
  type VfxHandle,
} from 'dojo/script';
import { applyDamage } from '../../Health';

export interface BlackHoleSpawnParams {
  casterId: string;
  startPos: ScriptVec3;
  launchVelocity: ScriptVec3;
  duration: number;
  pullRadius: number;
  pullSpeed: number;
  pullInterval: number;
  damageInterval: number;
  tickDamage: number;
  explodeDamage: number;
  blackHoleFx: string;
  explodeFx: string;
}

interface ActiveBlackHole {
  readonly id: string;
  readonly entity: ScriptEntityApi;
  readonly vfx: VfxHandle;
  readonly params: BlackHoleSpawnParams;
  elapsed: number;
  pullTimer: number;
  damageTimer: number;
}

/**
 * Analytical ballistic arc solver matching UE `BlueprintSuggestProjectileVelocity`
 * (low arc, falling back to 45 deg lob when out of range).
 */
export function solveProjectileLaunchVelocity(
  start: ScriptVec3,
  target: ScriptVec3,
  speed: number,
  gravity = 18.0,
): ScriptVec3 {
  const dx = target.x - start.x;
  const dz = target.z - start.z;
  const dy = target.y - start.y;
  const horiz = Math.hypot(dx, dz);
  const v = Math.max(0.5, speed);

  if (horiz < 0.08) {
    return { x: 0, y: v * 0.5, z: v * 0.5 };
  }

  const dirX = dx / horiz;
  const dirZ = dz / horiz;
  const v2 = v * v;
  const disc = v2 * v2 - gravity * (gravity * horiz * horiz + 2 * dy * v2);

  let cosTheta: number;
  let sinTheta: number;
  if (disc >= 0) {
    const tanTheta = (v2 - Math.sqrt(disc)) / (gravity * horiz);
    const angle = Math.max(-0.25, Math.min(1.25, Math.atan(tanTheta)));
    cosTheta = Math.cos(angle);
    sinTheta = Math.sin(angle);
  } else {
    // Out of range: optimal 45-degree closest arc
    const angle = Math.PI * 0.25;
    cosTheta = Math.cos(angle);
    sinTheta = Math.sin(angle);
  }

  return {
    x: dirX * v * cosTheta,
    y: v * sinTheta,
    z: dirZ * v * cosTheta,
  };
}

/**
 * PIE-scoped runtime manager for active `TS_BlackHoleActor` rolling gravity spheres.
 * Ported from LFP `TS_BlackHoleActor.ts`.
 */
export class BlackHoleActorManager {
  private readonly active: ActiveBlackHole[] = [];
  private nextId = 1;

  public spawn(ctx: ScriptContext, params: BlackHoleSpawnParams): void {
    const id = `__black_hole_${this.nextId++}`;
    const sphere = ctx.world.actions.spawnDynamicSphere({
      id,
      name: 'BlackHoleSphere',
      position: params.startPos,
      velocity: params.launchVelocity,
      radius: 0.55,
      angularDamping: 8,
      linearDamping: 0.2,
      gravityScale: 1.0,
      color: '#340b63',
      visible: true,
      tags: ['projectile', 'black_hole'],
    });
    if (!sphere) return;

    const vfx = ctx.world.vfx.spawn(params.blackHoleFx, {
      position: params.startPos,
      parentEntityId: id,
      loop: true,
      autoDestroy: false,
      scale: 1.0,
      seed: (this.nextId * 7919) & 0xffff,
    });

    this.active.push({
      id,
      entity: sphere,
      vfx,
      params,
      elapsed: 0,
      pullTimer: params.pullInterval,
      damageTimer: params.damageInterval,
    });
  }

  public step(ctx: ScriptContext, dt: number): void {
    if (dt <= 0 || this.active.length === 0) return;

    let i = 0;
    while (i < this.active.length) {
      const bh = this.active[i];
      bh.elapsed += dt;
      bh.pullTimer -= dt;
      bh.damageTimer -= dt;

      const center = bh.entity.transform.position;

      if (bh.pullTimer <= 0) {
        bh.pullTimer += bh.params.pullInterval;
        this.pullNearbyEnemies(ctx, bh, center);
      }

      if (bh.damageTimer <= 0) {
        bh.damageTimer += bh.params.damageInterval;
        this.dealDamageInRadius(ctx, bh, center, bh.params.tickDamage);
      }

      if (bh.elapsed >= bh.params.duration) {
        this.explodeAndDestroy(ctx, bh, center);
        this.active.splice(i, 1);
      } else {
        i += 1;
      }
    }
  }

  private pullNearbyEnemies(
    ctx: ScriptContext,
    bh: ActiveBlackHole,
    center: ScriptVec3,
  ): void {
    const phys = ctx.world.physics;
    if (!phys) return;
    const hits = phys.overlapSphere(center, bh.params.pullRadius, {
      excludeEntityIds: [bh.params.casterId, bh.id],
      excludeTags: ['ground', 'projectile'],
      includeTriggers: false,
      includeSolid: true,
    });
    const seen = new Set<string>();
    for (const hit of hits) {
      if (!hit.entityId || seen.has(hit.entityId)) continue;
      seen.add(hit.entityId);
      const target = ctx.world.getEntity(hit.entityId);
      if (!target || !target.enabled) continue;

      const tPos = target.transform.position;
      const dx = center.x - tPos.x;
      const dz = center.z - tPos.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= 0.1) continue;

      const pullDist = Math.min(bh.params.pullSpeed * bh.params.pullInterval, dist);
      const disp: ScriptVec3 = {
        x: (dx / dist) * pullDist,
        y: 0,
        z: (dz / dist) * pullDist,
      };
      ctx.world.actions.applyEntityImpulse(target.id, disp, bh.params.pullInterval);
    }
  }

  private dealDamageInRadius(
    ctx: ScriptContext,
    bh: ActiveBlackHole,
    center: ScriptVec3,
    amount: number,
  ): void {
    if (amount <= 0 || !ctx.world.physics) return;
    const hits = ctx.world.physics.overlapSphere(center, bh.params.pullRadius, {
      excludeEntityIds: [bh.params.casterId, bh.id],
      excludeTags: ['ground', 'projectile'],
      includeTriggers: false,
      includeSolid: true,
    });
    const seen = new Set<string>();
    for (const hit of hits) {
      if (!hit.entityId || seen.has(hit.entityId)) continue;
      seen.add(hit.entityId);
      const target = ctx.world.getEntity(hit.entityId);
      if (!target || !target.enabled) continue;
      applyDamage(target, {
        amount,
        damageType: 'physical',
        team: 'player',
        sourceEntityId: bh.params.casterId,
        hitPoint: center,
        hitNormal: hit.normal,
      });
    }
  }

  private explodeAndDestroy(
    ctx: ScriptContext,
    bh: ActiveBlackHole,
    center: ScriptVec3,
  ): void {
    bh.vfx.stop({ graceful: false });
    ctx.world.vfx.spawn(bh.params.explodeFx, {
      position: center,
      loop: false,
      autoDestroy: true,
      scale: 1.35,
      seed: Math.floor(ctx.world.elapsedTime * 1000) & 0xffff,
    });
    this.dealDamageInRadius(ctx, bh, center, bh.params.explodeDamage);
    ctx.world.actions.destroyDynamicEntity(bh.id);
  }

  public dispose(ctx?: ScriptContext): void {
    for (const bh of this.active) {
      bh.vfx.stop({ graceful: false });
      ctx?.world.actions.destroyDynamicEntity(bh.id);
    }
    this.active.length = 0;
  }
}

export default defineScript({
  displayName: 'BlackHole Actor Manager',
  description: 'Gravity vortex projectile actor runtime module for SchoolGirl Ultimate.',
});
