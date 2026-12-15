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
  pullPulseTimer: number;
  lastSentScale: number;
  lastSentIntensity: number;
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
      lockRotations: true,
      color: '#340b63',
      visible: false,
      tags: ['projectile', 'black_hole'],
    });
    if (!sphere) return;

    const initialScale = 0.22;
    const initialIntensity = 1.6;
    const vfx = ctx.world.vfx.spawn(params.blackHoleFx, {
      position: params.startPos,
      parentEntityId: id,
      offset: [0, 0.40, 0],
      loop: true,
      autoDestroy: false,
      scale: initialScale,
      intensity: initialIntensity,
      seed: (this.nextId * 7919) & 0xffff,
    });

    ctx.world.playCameraShake('BlackHoleLoop', { id, loop: true });

    this.active.push({
      id,
      entity: sphere,
      vfx,
      params,
      elapsed: 0,
      pullTimer: params.pullInterval,
      damageTimer: params.damageInterval,
      pullPulseTimer: 0,
      lastSentScale: initialScale,
      lastSentIntensity: initialIntensity,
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
        bh.pullPulseTimer = 0.34;
        this.pullNearbyEnemies(ctx, bh, center);
      }

      if (bh.damageTimer <= 0) {
        bh.damageTimer += bh.params.damageInterval;
        this.dealDamageInRadius(ctx, bh, center, bh.params.tickDamage);
      }

      bh.pullPulseTimer = Math.max(0, bh.pullPulseTimer - dt);
      const dur = Math.max(0.8, bh.params.duration);
      const remaining = dur - bh.elapsed;
      let targetScale = 1.0;
      let targetIntensity = 1.0;

      if (bh.elapsed < 0.35) {
        // Ignition elastic pop: 0.22 -> 1.12 -> 1.0
        const t = bh.elapsed / 0.35;
        if (t < 0.55) {
          const u = t / 0.55;
          const ease = 1 - Math.pow(1 - u, 2);
          targetScale = 0.22 + (1.12 - 0.22) * ease;
        } else {
          const u = (t - 0.55) / 0.45;
          targetScale = 1.12 + (1.0 - 1.12) * u;
        }
        targetIntensity = 1.6 + (1.0 - 1.6) * t;
      } else if (remaining <= 0.22) {
        // Vacuum implosion pinch right before detonation
        const u = Math.min(1, Math.max(0, 1 - remaining / 0.22));
        const u3 = u * u * u;
        targetScale = 1.26 * (1 - u3) + 0.16 * u3;
        targetIntensity = 2.2 + 1.4 * u * u;
      } else if (remaining <= 0.65) {
        // Unstable overcharge shudder before pinch
        const u = Math.min(1, Math.max(0, 1 - (remaining - 0.22) / (0.65 - 0.22)));
        targetScale = 1.12 + (1.26 - 1.12) * u + Math.sin(bh.elapsed * 44) * 0.055;
        targetIntensity = 1.15 + (2.2 - 1.15) * u;
      } else {
        // Active suction with pull-synced inhale dip & rebound
        const mainSpan = Math.max(0.01, dur - 0.65 - 0.35);
        const mainProgress = Math.min(1, Math.max(0, (bh.elapsed - 0.35) / mainSpan));
        targetScale = 1.0 + 0.12 * mainProgress;
        targetIntensity = 1.0 + 0.15 * mainProgress;
        if (bh.pullPulseTimer > 0) {
          const p = 1 - bh.pullPulseTimer / 0.34;
          targetScale += -0.14 * Math.sin(p * Math.PI) + 0.07 * Math.sin(p * Math.PI * 2) * (1 - p);
          targetIntensity += 0.50 * Math.sin(p * Math.PI);
        }
      }

      if (Math.abs(targetScale - bh.lastSentScale) > 0.015) {
        bh.lastSentScale = targetScale;
        bh.vfx.setScale(targetScale);
      }
      if (Math.abs(targetIntensity - bh.lastSentIntensity) > 0.03) {
        bh.lastSentIntensity = targetIntensity;
        bh.vfx.setIntensity(targetIntensity);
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
      includeStatic: false,
    });
    const seen = new Set<string>();
    for (const hit of hits) {
      if (!hit.entityId || seen.has(hit.entityId)) continue;
      seen.add(hit.entityId);
      const target = ctx.world.getEntity(hit.entityId);
      if (!target || !target.enabled || target.mobility !== 'movable') continue;

      const tPos = target.transform.getWorldPosition();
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
      position: { x: center.x, y: center.y + 0.40, z: center.z },
      loop: false,
      autoDestroy: true,
      scale: 1.55,
      intensity: 1.25,
      seed: Math.floor(ctx.world.elapsedTime * 1000) & 0xffff,
    });
    ctx.world.stopCameraShake?.(bh.id);
    ctx.world.playCameraShake('BlackHoleExplode');
    this.dealDamageInRadius(ctx, bh, center, bh.params.explodeDamage);
    ctx.world.actions.destroyDynamicEntity(bh.id);
  }

  public dispose(ctx?: ScriptContext): void {
    for (const bh of this.active) {
      bh.vfx.stop({ graceful: false });
      ctx?.world.stopCameraShake?.(bh.id);
      ctx?.world.actions.destroyDynamicEntity(bh.id);
    }
    this.active.length = 0;
  }
}

export default defineScript({
  displayName: 'BlackHole Actor Manager',
  description: 'Gravity vortex projectile actor runtime module for SchoolGirl Ultimate.',
});
