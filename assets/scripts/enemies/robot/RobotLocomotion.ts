import {
  defineScript,
  type ScriptContext,
  type ScriptEntityApi,
  type ScriptQuat,
} from 'dojo/script';

export type RobotLocomotionAnimState =
  | 'none'
  | 'idle'
  | 'run_start'
  | 'run_loop'
  | 'run_stop'
  | 'charge_start'
  | 'charge_loop'
  | 'external';

export interface RobotLocomotionClips {
  idle: string;
  runStart: string;
  runLoop: string;
  runStop: string;
  chargeStart: string;
  chargeLoop: string;
}

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

export function quatToYawRad(q: ScriptQuat): number {
  const siny = 2 * (q.w * q.y + q.x * q.z);
  const cosy = 1 - 2 * (q.y * q.y + q.z * q.z);
  return Math.atan2(siny, cosy);
}

export function wrapAngleRad(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * PIE-isolated per-entity locomotion & 6-state animation chain controller
 * (`idle` -> `run_start` -> `run_loop` -> `run_stop` -> `idle`, plus `charge_start` -> `charge_loop`).
 */
export class RobotLocomotionController {
  public yawRad = 0;
  public animState: RobotLocomotionAnimState = 'none';
  public activePlayId = 0;
  private lastSentX = Number.NaN;
  private lastSentY = Number.NaN;
  private lastSentZ = Number.NaN;
  private lastSentYawDeg = Number.NaN;

  public reset(entity: ScriptEntityApi, clips: RobotLocomotionClips, ctx: ScriptContext): void {
    this.yawRad = quatToYawRad(entity.transform.quaternion);
    const pos = entity.transform.position;
    this.lastSentX = pos.x;
    this.lastSentY = pos.y;
    this.lastSentZ = pos.z;
    this.lastSentYawDeg = this.yawRad * RAD_TO_DEG;
    this.animState = 'none';
    this.activePlayId = 0;
    this.playState(ctx, clips, 'idle', 0.05);
  }

  public markExternalAction(): void {
    this.animState = 'external';
  }

  public syncExternalYaw(yawRad: number, entity: ScriptEntityApi, force = false): void {
    this.yawRad = wrapAngleRad(yawRad);
    const yawDeg = this.yawRad * RAD_TO_DEG;
    if (force || !Number.isFinite(this.lastSentYawDeg) || Math.abs(yawDeg - this.lastSentYawDeg) > 0.02) {
      entity.transform.setRotationDeg(0, yawDeg, 0);
      this.lastSentYawDeg = yawDeg;
    }
  }

  public onAnimFinished(
    ctx: ScriptContext,
    clips: RobotLocomotionClips,
    playId: number,
  ): void {
    if (playId !== this.activePlayId) return;
    if (this.animState === 'run_start') {
      this.playState(ctx, clips, 'run_loop', 0.08);
    } else if (this.animState === 'charge_start') {
      this.playState(ctx, clips, 'charge_loop', 0.08);
    } else if (this.animState === 'run_stop') {
      this.playState(ctx, clips, 'idle', 0.12);
    }
  }

  public resumeAfterExternal(
    ctx: ScriptContext,
    clips: RobotLocomotionClips,
    moving: boolean,
    charging: boolean,
  ): void {
    this.animState = 'none';
    if (moving) {
      this.playState(ctx, clips, charging ? 'charge_loop' : 'run_loop', 0.12);
    } else {
      this.playState(ctx, clips, 'idle', 0.14);
    }
  }

  public rotateToward(
    entity: ScriptEntityApi,
    targetYawRad: number,
    turnSpeedDeg: number,
    dt: number,
  ): void {
    if (dt <= 0) return;
    const delta = wrapAngleRad(targetYawRad - this.yawRad);
    const maxStep = Math.max(30, turnSpeedDeg) * DEG_TO_RAD * dt;
    const step = Math.abs(delta) <= maxStep ? delta : Math.sign(delta) * maxStep;
    this.yawRad = wrapAngleRad(this.yawRad + step);
    const yawDeg = this.yawRad * RAD_TO_DEG;
    if (!Number.isFinite(this.lastSentYawDeg) || Math.abs(yawDeg - this.lastSentYawDeg) > 0.05) {
      entity.transform.setRotationDeg(0, yawDeg, 0);
      this.lastSentYawDeg = yawDeg;
    }
  }

  /**
   * Integrate horizontal motion with capsule wall-sliding, soft squad separation,
   * terrain raycast grounding, and automatic locomotion clip transitions.
   */
  public step(
    ctx: ScriptContext,
    clips: RobotLocomotionClips,
    velX: number,
    velZ: number,
    faceYawRad: number,
    turnSpeedDeg: number,
    mode: 'idle' | 'run' | 'charge',
    dt: number,
  ): void {
    if (dt <= 0) return;
    const { entity, world } = ctx;

    this.rotateToward(entity, faceYawRad, turnSpeedDeg, dt);

    const speed = Math.hypot(velX, velZ);
    if (mode === 'charge') {
      if (this.animState !== 'charge_start' && this.animState !== 'charge_loop') {
        if (clips.chargeStart) {
          this.playState(ctx, clips, 'charge_start', 0.1);
        } else {
          this.playState(ctx, clips, 'charge_loop', 0.1);
        }
      }
    } else if (mode === 'run' && speed > 0.2) {
      if (this.animState !== 'run_start' && this.animState !== 'run_loop') {
        if (this.animState === 'charge_start' || this.animState === 'charge_loop') {
          this.playState(ctx, clips, 'run_loop', 0.12);
        } else if (clips.runStart) {
          this.playState(ctx, clips, 'run_start', 0.12);
        } else {
          this.playState(ctx, clips, 'run_loop', 0.12);
        }
      }
    } else {
      if (
        this.animState === 'run_start' ||
        this.animState === 'run_loop' ||
        this.animState === 'charge_start' ||
        this.animState === 'charge_loop'
      ) {
        if (clips.runStop) {
          this.playState(ctx, clips, 'run_stop', 0.1);
        } else {
          this.playState(ctx, clips, 'idle', 0.14);
        }
      } else if (this.animState === 'none' || this.animState === 'external') {
        this.playState(ctx, clips, 'idle', 0.14);
      }
    }

    const cur = entity.transform.position;
    let dx = velX * dt;
    let dz = velZ * dt;

    // Soft squad separation so robots do not stack into a single point
    const robots = world.findEntitiesByTag('robot');
    let sepX = 0;
    let sepZ = 0;
    for (let i = 0; i < robots.length; i++) {
      const other = robots[i];
      if (!other || !other.enabled || other.id === entity.id) continue;
      const op = other.transform.position;
      const rx = cur.x - op.x;
      const rz = cur.z - op.z;
      const distSq = rx * rx + rz * rz;
      if (distSq > 1e-6 && distSq < 0.90) {
        const dist = Math.sqrt(distSq);
        const push = ((0.95 - dist) / 0.95) * 1.9 * dt;
        sepX += (rx / dist) * push;
        sepZ += (rz / dist) * push;
      }
    }
    dx += sepX;
    dz += sepZ;

    const moveDist = Math.hypot(dx, dz);
    let nextX = cur.x;
    let nextY = cur.y;
    let nextZ = cur.z;

    if (moveDist > 1e-4) {
      const phys = world.physics;
      if (phys) {
        const dirX = dx / moveDist;
        const dirZ = dz / moveDist;
        const origin = { x: cur.x, y: cur.y + 0.9, z: cur.z };
        const hit = phys.shapeCast(
          { kind: 'capsule', halfHeight: 0.54, radius: 0.34 },
          origin,
          { x: dirX, y: 0, z: dirZ },
          moveDist + 0.08,
          undefined,
          {
            excludeEntityIds: [entity.id],
            excludeTags: ['robot', 'projectile'],
            includeTriggers: false,
            includeSolid: true,
          },
        );
        if (hit && hit.distance < moveDist + 0.04) {
          const safeDist = Math.max(0, hit.distance - 0.04);
          nextX += dirX * safeDist;
          nextZ += dirZ * safeDist;
          const rem = moveDist - safeDist;
          if (rem > 1e-4) {
            const nx = hit.normal.x;
            const nz = hit.normal.z;
            const nLen = Math.hypot(nx, nz);
            if (nLen > 1e-3) {
              const unx = nx / nLen;
              const unz = nz / nLen;
              const dot = dx * unx + dz * unz;
              const slideX = dx - dot * unx;
              const slideZ = dz - dot * unz;
              const slideLen = Math.hypot(slideX, slideZ);
              if (slideLen > 1e-4) {
                const sScale = Math.min(1, rem / moveDist);
                const sHit = phys.shapeCast(
                  { kind: 'capsule', halfHeight: 0.54, radius: 0.34 },
                  { x: nextX, y: cur.y + 0.9, z: nextZ },
                  { x: slideX / slideLen, y: 0, z: slideZ / slideLen },
                  slideLen * sScale + 0.04,
                  undefined,
                  {
                    excludeEntityIds: [entity.id],
                    excludeTags: ['robot', 'projectile'],
                    includeTriggers: false,
                    includeSolid: true,
                  },
                );
                const allowed = sHit
                  ? Math.max(0, Math.min(slideLen * sScale, sHit.distance - 0.04))
                  : slideLen * sScale;
                nextX += (slideX / slideLen) * allowed;
                nextZ += (slideZ / slideLen) * allowed;
              }
            }
          }
        } else {
          nextX += dx;
          nextZ += dz;
        }
      } else {
        nextX += dx;
        nextZ += dz;
      }
    }

    // Ground snap via terrain raycast when moving (or initial sync)
    if (world.physics && (moveDist > 1e-4 || !Number.isFinite(this.lastSentY))) {
      const groundHit = world.physics.raycast(
        { x: nextX, y: cur.y + 0.65, z: nextZ },
        { x: 0, y: -1, z: 0 },
        1.5,
        {
          excludeEntityIds: [entity.id],
          excludeTags: ['player', 'enemy', 'projectile'],
          includeTriggers: false,
          includeSolid: true,
        },
      );
      if (groundHit && Number.isFinite(groundHit.point.y)) {
        nextY = groundHit.point.y;
      }
    }

    if (
      !Number.isFinite(this.lastSentX) ||
      Math.abs(nextX - this.lastSentX) > 1e-4 ||
      Math.abs(nextY - this.lastSentY) > 1e-4 ||
      Math.abs(nextZ - this.lastSentZ) > 1e-4
    ) {
      entity.transform.setPosition(nextX, nextY, nextZ);
      this.lastSentX = nextX;
      this.lastSentY = nextY;
      this.lastSentZ = nextZ;
    }
  }

  private playState(
    ctx: ScriptContext,
    clips: RobotLocomotionClips,
    target: Exclude<RobotLocomotionAnimState, 'none' | 'external'>,
    blendIn: number,
  ): void {
    if (this.animState === target) return;
    const clipMap: Record<Exclude<RobotLocomotionAnimState, 'none' | 'external'>, { path: string; loop: boolean }> = {
      idle: { path: clips.idle, loop: true },
      run_start: { path: clips.runStart || clips.runLoop, loop: Boolean(!clips.runStart) },
      run_loop: { path: clips.runLoop, loop: true },
      run_stop: { path: clips.runStop || clips.idle, loop: Boolean(!clips.runStop) },
      charge_start: { path: clips.chargeStart || clips.chargeLoop, loop: Boolean(!clips.chargeStart) },
      charge_loop: { path: clips.chargeLoop || clips.runLoop, loop: true },
    };
    const chosen = clipMap[target];
    if (!chosen.path) return;
    this.animState = target;
    this.activePlayId = ctx.world.anim.play(ctx.entity.id, {
      clipPath: chosen.path,
      loop: chosen.loop,
      playRate: 1.0,
      blendIn,
    });
  }
}

export default defineScript({
  displayName: 'Robot Locomotion Helper',
  description: 'Internal locomotion and animation state helper module for RobotEnforcerAI.',
});
