/**
 * CharacterController step-up / grounding regression suite.
 *
 * Runs the real `CharacterController` against the real test-gym physics world headlessly and
 * pins the behaviours that are easy to break silently:
 *  - stairs (0.18m rise) must be climbable at every refresh rate (60/90/120/144/240Hz).
 *    Rapier's built-in `autostep` fails above ~60Hz because it depends on the per-frame
 *    horizontal displacement, which is why the controller resolves steps explicitly.
 *  - stepping up must never amplify horizontal speed (no forward "step snap"): the per-tick
 *    horizontal displacement may not exceed the intended locomotion step by more than 15%.
 *  - rises above `MAX_STEP_HEIGHT` (0.32m) and full-height walls must never be climbable.
 *  - the character must stay grounded on flat floor and on top of the stairs (no flicker).
 *  - walking off the deck must transition to falling and land again.
 *
 * Usage: npm run verify:cc
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createServer } from 'vite';

const NO_ROOT_MOTION = {
  deltaPos: new THREE.Vector3(),
  deltaRot: new THREE.Quaternion(),
};

async function main() {
  const vite = await createServer({
    root: process.cwd(),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    const { PhysicsWorld } = await vite.ssrLoadModule(
      '/src/engine/physics/PhysicsWorld.ts',
    );
    const { CharacterController } = await vite.ssrLoadModule(
      '/src/engine/physics/CharacterController.ts',
    );

    /** Simulates a constant world-space input direction and returns travel metrics. */
    async function simulate({
      hz,
      start,
      dir,
      seconds,
      sprint = false,
      speedOverride,
    }) {
      const physics = await PhysicsWorld.create();
      const cc = new CharacterController(physics);
      cc.teleport(start[0], start[1], start[2]);
      const dt = 1 / hz;
      const frames = Math.round(seconds * hz);
      let groundedFrames = 0;
      let maxTickMove = 0;
      const prev = cc.position.clone();
      for (let f = 0; f < frames; f++) {
        cc.update(
          dt,
          dir,
          sprint,
          false,
          false,
          NO_ROOT_MOTION,
          false,
          speedOverride,
        );
        physics.step(dt);
        maxTickMove = Math.max(
          maxTickMove,
          Math.hypot(
            cc.position.x - prev.x,
            cc.position.z - prev.z,
          ) / dt,
        );
        prev.copy(cc.position);
        if (cc.isGrounded) groundedFrames++;
      }
      return {
        position: cc.position.clone(),
        groundedRatio: groundedFrames / frames,
        /** Highest instantaneous horizontal speed implied by the capsule position. */
        maxHorizontalSpeed: maxTickMove,
      };
    }

    const HZ_LIST = [60, 90, 120, 144, 240];
    const FORWARD = new THREE.Vector3(0, 0, 1);
    const BACKWARD = new THREE.Vector3(0, 0, -1);
    const DECK_TOP = 8 * 0.18; // test gym staircase top / elevated deck height (1.44m)

    console.log('--- 1. Staircase climb is frame-rate independent ---');
    for (const hz of HZ_LIST) {
      const r = await simulate({
        hz,
        start: [4.5, 0, 0.2],
        dir: FORWARD,
        seconds: 3.0,
      });
      assert.ok(
        r.position.y > DECK_TOP - 0.05,
        `stairs not climbable at ${hz}Hz (y=${r.position.y.toFixed(3)})`,
      );
      assert.ok(
        r.groundedRatio > 0.99,
        `character lost ground while climbing at ${hz}Hz (grounded=${(r.groundedRatio * 100).toFixed(1)}%)`,
      );
      assert.ok(
        r.maxHorizontalSpeed < 1.75 * 1.15,
        `step-up amplified horizontal speed at ${hz}Hz (${r.maxHorizontalSpeed.toFixed(2)} m/s > 2.01 m/s)`,
      );
      console.log(
        `  ${String(hz).padStart(3)}Hz  y=${r.position.y.toFixed(2)}  z=${r.position.z.toFixed(2)}  grounded=${(r.groundedRatio * 100).toFixed(0)}%  maxSpeed=${r.maxHorizontalSpeed.toFixed(2)}m/s`,
      );
    }

    console.log('--- 2. Staircase climb at sprint speed ---');
    for (const hz of [60, 144]) {
      const r = await simulate({
        hz,
        start: [4.5, 0, 0.2],
        dir: FORWARD,
        seconds: 2.0,
        sprint: true,
      });
      assert.ok(
        r.position.y > DECK_TOP - 0.05,
        `sprint stairs not climbable at ${hz}Hz (y=${r.position.y.toFixed(3)})`,
      );
      console.log(`  ${String(hz).padStart(3)}Hz  y=${r.position.y.toFixed(2)}`);
    }

    console.log('--- 3. Slow walk still climbs without speed gain ---');
    for (const hz of [60, 144]) {
      const r = await simulate({
        hz,
        start: [4.5, 0, 0.2],
        dir: FORWARD,
        seconds: 9.0,
        speedOverride: 0.3,
      });
      assert.ok(
        r.position.y > 0.5,
        `slow walk (0.3m/s) cannot climb stairs at ${hz}Hz (y=${r.position.y.toFixed(3)})`,
      );
      assert.ok(
        r.maxHorizontalSpeed < 0.3 * 1.6,
        `slow walk step-up amplified speed at ${hz}Hz (${r.maxHorizontalSpeed.toFixed(2)} m/s)`,
      );
      console.log(
        `  ${String(hz).padStart(3)}Hz  y=${r.position.y.toFixed(2)}  maxSpeed=${r.maxHorizontalSpeed.toFixed(2)}m/s`,
      );
    }

    console.log('--- 4. Rises above MAX_STEP_HEIGHT stay blocked ---');
    for (const hz of [60, 144]) {
      // 0.38m stepping stone (MAX_STEP_HEIGHT is 0.32m)
      const stone = await simulate({
        hz,
        start: [2.7, 0, -3.6],
        dir: FORWARD,
        seconds: 2.0,
      });
      assert.ok(
        stone.position.y < 0.05,
        `${hz}Hz climbed a 0.38m stone (y=${stone.position.y.toFixed(3)})`,
      );
      // 1.44m deck front wall
      const wall = await simulate({
        hz,
        start: [1.4, 0, 3.0],
        dir: FORWARD,
        seconds: 2.0,
      });
      assert.ok(
        wall.position.y < 0.05,
        `${hz}Hz climbed the 1.44m deck wall (y=${wall.position.y.toFixed(3)})`,
      );
      console.log(
        `  ${String(hz).padStart(3)}Hz  stone y=${stone.position.y.toFixed(2)}  wall y=${wall.position.y.toFixed(2)}`,
      );
    }

    console.log('--- 5. Flat floor / ledge drop keep their state ---');
    for (const hz of [60, 144]) {
      const flat = await simulate({
        hz,
        start: [0, 0, -10],
        dir: FORWARD,
        seconds: 3.0,
        sprint: true,
      });
      assert.ok(
        flat.groundedRatio === 1 && Math.abs(flat.position.y) < 0.02,
        `flat floor grounding unstable at ${hz}Hz (grounded=${flat.groundedRatio}, y=${flat.position.y.toFixed(3)})`,
      );
      // Walk off the elevated deck end (z = 8.2) and fall back to the gym floor.
      const drop = await simulate({
        hz,
        start: [1.4, DECK_TOP, 5.0],
        dir: BACKWARD,
        seconds: 3.0,
      });
      assert.ok(
        drop.position.y < 0.05 && drop.groundedRatio < 0.99,
        `ledge drop broken at ${hz}Hz (y=${drop.position.y.toFixed(3)}, grounded=${drop.groundedRatio})`,
      );
      console.log(
        `  ${String(hz).padStart(3)}Hz  flat grounded=${(flat.groundedRatio * 100).toFixed(0)}%  drop y=${drop.position.y.toFixed(2)}`,
      );
    }

    console.log('\nAll CharacterController checks passed.');
  } finally {
    await vite.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('VERIFICATION FAILED:', err);
    process.exit(1);
  });
