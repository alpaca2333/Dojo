/**
 * Headless unit & performance verification for the Elemental Surface Core:
 * - All 5 geometric shape rasterizers (circle, ring, capsule, cone, polygon) at 0.4m cell size
 * - Whole-PIE static ground batch sampling & caching (single batch call per paint, valid===0 skip)
 * - All 6 elemental reactions & cross-reaction invariants
 * - 1,000+ active cells x 600 steps performance benchmark (< 0.5 ms/step) + 0-delta steady-state assertion
 *
 * Usage: node tools/verify_elemental_surface.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createServer } from 'vite';

const PROJECT_ROOT = process.cwd();

function createMockSurfaceField(groundSampler) {
  const deltaHistory = [];
  const burstHistory = [];
  let sampleBatchCalls = 0;
  let totalSampledRecords = 0;
  let clearCalls = 0;

  const f32Buf = new ArrayBuffer(4);
  const f32View = new Float32Array(f32Buf);
  const u32View = new Uint32Array(f32Buf);
  const u32ToF32 = (u) => {
    u32View[0] = u >>> 0;
    return f32View[0];
  };
  const f32ToU32 = (f) => {
    f32View[0] = f;
    return u32View[0] >>> 0;
  };

  return {
    get sampleBatchCalls() {
      return sampleBatchCalls;
    },
    get totalSampledRecords() {
      return totalSampledRecords;
    },
    get clearCalls() {
      return clearCalls;
    },
    deltaHistory,
    burstHistory,
    resetCounters() {
      sampleBatchCalls = 0;
      totalSampledRecords = 0;
      deltaHistory.length = 0;
      burstHistory.length = 0;
    },
    configure() {},
    sampleGroundBatch(inOutWords, count) {
      sampleBatchCalls++;
      totalSampledRecords += count;
      for (let i = 0; i < count; i++) {
        const base = i * 4;
        const x = u32ToF32(inOutWords[base]);
        const refY = u32ToF32(inOutWords[base + 1]);
        const z = u32ToF32(inOutWords[base + 2]);
        const maxStep = u32ToF32(inOutWords[base + 3]);
        const res = groundSampler
          ? groundSampler(x, refY, z, maxStep)
          : { groundY: refY, nx: 0, nz: 0, valid: 1 };
        inOutWords[base] = f32ToU32(res.groundY);
        inOutWords[base + 1] = f32ToU32(res.nx);
        inOutWords[base + 2] = f32ToU32(res.nz);
        inOutWords[base + 3] = res.valid ? 1 : 0;
      }
      return count;
    },
    commitCellDeltas(words, count) {
      for (let i = 0; i < count; i++) {
        const base = i * 4;
        const packed = words[base];
        const gx = (packed << 16) >> 16;
        const gz = packed >> 16;
        const groundY = u32ToF32(words[base + 1]);
        const w2 = words[base + 2];
        const w3 = words[base + 3];
        deltaHistory.push({
          gx,
          gz,
          groundY,
          mask: w2 & 0xff,
          nx: ((w2 >> 8) << 24) >> 24,
          nz: ((w2 >> 16) << 24) >> 24,
          flags: (w2 >>> 24) & 0xff,
          r: w3 & 0xff,
          g: (w3 >>> 8) & 0xff,
          b: (w3 >>> 16) & 0xff,
          a: (w3 >>> 24) & 0xff,
        });
      }
    },
    commitBursts(words, count) {
      for (let i = 0; i < count; i++) {
        const base = i * 8;
        burstHistory.push({
          kind: words[base],
          x: u32ToF32(words[base + 1]),
          y: u32ToF32(words[base + 2]),
          z: u32ToF32(words[base + 3]),
          x2: u32ToF32(words[base + 4]),
          y2: u32ToF32(words[base + 5]),
          z2: u32ToF32(words[base + 6]),
          param: u32ToF32(words[base + 7]),
        });
      }
    },
    clear() {
      clearCalls++;
    },
  };
}

async function main() {
  const vite = await createServer({
    root: PROJECT_ROOT,
    configFile: false,
    resolve: {
      alias: {
        'dojo/script': path.resolve(PROJECT_ROOT, 'src/engine/scripting/sdk.ts'),
      },
    },
    server: { middlewareMode: true, watch: null },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    const types = await vite.ssrLoadModule(
      '/assets/scripts/combat/elemental/ElementalSurfaceTypes.ts',
    );
    const gridMod = await vite.ssrLoadModule(
      '/assets/scripts/combat/elemental/ElementalSurfaceGrid.ts',
    );
    const solverMod = await vite.ssrLoadModule(
      '/assets/scripts/combat/elemental/ElementalReactionSolver.ts',
    );

    const {
      BURST_IGNITE_BLAST,
      BURST_STEAM,
      BURST_THUNDER_STRIKE,
      BURST_THUNDER_WARN,
      DEFAULT_ELEMENTAL_SURFACE_CONFIG,
      MASK_ELECTRIC,
      MASK_FIRE,
      MASK_ICE,
      MASK_POISON,
      SURFACE_FLAG_CRYO_POISON,
      SURFACE_FLAG_SPREAD_FRONT,
      SURFACE_FLAG_SUPERCONDUCT,
      SURFACE_FLAG_THERMO_ELECTRIC,
      unpackCellGx,
      unpackCellGz,
    } = types;
    const { ElementalSurfaceGrid, createCellReadout } = gridMod;
    const { ElementalReactionSolver } = solverMod;

    // -----------------------------------------------------------------------
    // 1. All 5 Geometric Rasterizers at 0.4m Cell Size + Ground Batch Cache
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      assert.equal(grid.cellSize, 0.4);

      // 1a. Circle (including negative coordinates)
      const circle = grid.collectShapeKeys({
        shape: 'circle',
        element: 'fire',
        center: { x: -1.0, y: 0.5, z: -1.0 },
        radius: 1.2,
      });
      const circleCount = circle.count;
      assert.ok(circleCount > 20 && circleCount < 40, `circle count=${circleCount}`);
      for (let i = 0; i < circleCount; i++) {
        const wx = grid.gridToWorldCenter(unpackCellGx(circle.keys[i]));
        const wz = grid.gridToWorldCenter(unpackCellGz(circle.keys[i]));
        const dist = Math.hypot(wx + 1.0, wz + 1.0);
        assert.ok(dist <= 1.2 + 1e-6, `circle cell outside radius: ${dist}`);
        assert.equal(circle.groundYs[i], 0.5);
      }

      // 1b. Ring (hollow center, filled annulus)
      const ring = grid.collectShapeKeys({
        shape: 'ring',
        element: 'ice',
        center: { x: 0, y: 0, z: 0 },
        innerRadius: 1.0,
        outerRadius: 2.0,
      });
      const ringCount = ring.count;
      assert.ok(ringCount > 40, `ring count=${ringCount}`);
      for (let i = 0; i < ringCount; i++) {
        const wx = grid.gridToWorldCenter(unpackCellGx(ring.keys[i]));
        const wz = grid.gridToWorldCenter(unpackCellGz(ring.keys[i]));
        const dist = Math.hypot(wx, wz);
        assert.ok(dist >= 1.0 - 1e-6 && dist <= 2.0 + 1e-6, `ring cell out of bounds: ${dist}`);
      }

      // 1c. Capsule (segment from (0,0,0) to (4,2,0), radius 0.6 -> 2 rows x 12 cols = 24 cells)
      const capsule = grid.collectShapeKeys({
        shape: 'capsule',
        element: 'electric',
        start: { x: 0, y: 0, z: 0 },
        end: { x: 4, y: 2, z: 0 },
        radius: 0.6,
      });
      const capsuleCount = capsule.count;
      assert.equal(capsuleCount, 24, `capsule count=${capsuleCount}`);
      for (let i = 0; i < capsuleCount; i++) {
        const wx = grid.gridToWorldCenter(unpackCellGx(capsule.keys[i]));
        const wz = grid.gridToWorldCenter(unpackCellGz(capsule.keys[i]));
        const clampedX = Math.max(0, Math.min(4, wx));
        const dist = Math.hypot(wx - clampedX, wz);
        assert.ok(dist <= 0.6 + 1e-6, `capsule cell out of bounds: ${dist}`);
      }

      // 1d. Cone (origin (0,0,0), direction +X, length 3.0, angle 90 deg)
      const cone = grid.collectShapeKeys({
        shape: 'cone',
        element: 'fire',
        origin: { x: 0, y: 0, z: 0 },
        direction: { x: 1, y: 0, z: 0 },
        length: 3.0,
        angleDeg: 90,
      });
      const coneCount = cone.count;
      assert.ok(coneCount >= 30, `cone count=${coneCount}`);
      const cos45 = Math.cos(Math.PI / 4);
      for (let i = 0; i < coneCount; i++) {
        const wx = grid.gridToWorldCenter(unpackCellGx(cone.keys[i]));
        const wz = grid.gridToWorldCenter(unpackCellGz(cone.keys[i]));
        const dist = Math.hypot(wx, wz);
        assert.ok(dist <= 3.0 + 1e-6, `cone cell beyond length: ${dist}`);
        if (dist > 1e-5) {
          assert.ok(wx / dist >= cos45 - 1e-5, `cone cell outside angle: wx=${wx}, wz=${wz}`);
        }
      }

      // 1e. Polygon (2m x 2m square [0..2] x [0..2])
      const poly = grid.collectShapeKeys({
        shape: 'polygon',
        element: 'poison',
        points: [
          { x: 0, y: 1.0, z: 0 },
          { x: 2, y: 1.0, z: 0 },
          { x: 2, y: 1.0, z: 2 },
          { x: 0, y: 1.0, z: 2 },
        ],
      });
      const polyCount = poly.count;
      // Exact 5x5 = 25 cells at 0.4m cell size
      assert.equal(polyCount, 25, `2m x 2m square at 0.4m should have 25 cells, got ${polyCount}`);

      // 1f. Static ground batch cache: 1 batch call on cold paint, 0 on repeat, valid===0 skipped
      const mockSf = createMockSurfaceField((x, _refY, z) => {
        if (x > 0.8) {
          return { groundY: 0, nx: 0, nz: 0, valid: 0 }; // cliff drop-off
        }
        return { groundY: 1.25 + x * 0.1, nx: 0.2, nz: -0.1, valid: 1 };
      });
      const res1 = grid.collectShapeKeys(
        {
          shape: 'circle',
          element: 'fire',
          center: { x: 0.4, y: 1.25, z: 0.4 },
          radius: 1.2,
        },
        mockSf,
      );
      const res1Count = res1.count;
      assert.equal(mockSf.sampleBatchCalls, 1, 'Expected exactly 1 ground batch call for cold paint');
      assert.ok(res1Count > 0);
      for (let i = 0; i < res1Count; i++) {
        const wx = grid.gridToWorldCenter(unpackCellGx(res1.keys[i]));
        assert.ok(wx <= 0.8 + 1e-6, `Cliff cell valid===0 should have been skipped: wx=${wx}`);
      }
      const res2 = grid.collectShapeKeys(
        {
          shape: 'circle',
          element: 'fire',
          center: { x: 0.4, y: 1.25, z: 0.4 },
          radius: 1.2,
        },
        mockSf,
      );
      assert.equal(mockSf.sampleBatchCalls, 1, 'Repeat paint over cached area must make 0 new batch calls');
      assert.equal(res2.count, res1Count);
      console.log(
        `[PASS] 5 Shapes & Ground Cache: circle=${circleCount}, ring=${ringCount}, capsule=${capsuleCount}, cone=${coneCount}, poly=${polyCount}, cachedValid=${res1Count}`,
      );
    }

    // -----------------------------------------------------------------------
    // 2. Reaction 1: Fire + Ice Mutual Annihilation + Steam Burst
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      const solver = new ElementalReactionSolver(grid);
      const mockSf = createMockSurfaceField();

      solver.paint({
        shape: 'circle',
        element: 'ice',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.5,
      });
      assert.ok(grid.activeCount > 0);
      grid.flushToRenderer(mockSf);
      mockSf.resetCounters();

      solver.paint({
        shape: 'circle',
        element: 'fire',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.5,
      });
      assert.equal(grid.activeCount, 0, 'Fire + Ice must mutually annihilate all overlapping cells');
      assert.equal(grid.queryAt(0.2, 0.2), null);
      const { burstCount } = grid.flushToRenderer(mockSf);
      assert.ok(burstCount > 0);
      assert.ok(
        mockSf.burstHistory.every((b) => b.kind === BURST_STEAM),
        'Expected BURST_STEAM on Fire + Ice annihilation',
      );

      // Reverse order: Fire first, then Ice
      mockSf.resetCounters();
      solver.paint({
        shape: 'circle',
        element: 'fire',
        center: { x: 2.2, y: 0, z: 2.2 },
        radius: 0.3,
      });
      assert.equal(grid.activeCount, 1);
      solver.paint({
        shape: 'circle',
        element: 'ice',
        center: { x: 2.2, y: 0, z: 2.2 },
        radius: 0.3,
      });
      assert.equal(grid.activeCount, 0);
      grid.flushToRenderer(mockSf);
      assert.equal(mockSf.burstHistory.length, 1);
      assert.equal(mockSf.burstHistory[0].kind, BURST_STEAM);
      console.log('[PASS] Reaction 1: Fire + Ice mutual annihilation + BURST_STEAM');
    }

    // -----------------------------------------------------------------------
    // 3. Reaction 2: Fire + Electric Coexistence & Warn -> Strike Sequence
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      const solver = new ElementalReactionSolver(grid);
      const mockSf = createMockSurfaceField();

      solver.paint({
        shape: 'circle',
        element: 'fire',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.9,
        options: { sourceEntityId: 'hero', team: 'player', durationSec: 10 },
      });
      solver.paint({
        shape: 'circle',
        element: 'electric',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.9,
        options: { sourceEntityId: 'hero', team: 'player', durationSec: 10 },
      });

      const q = grid.queryAt(0.2, 0.2);
      assert.ok(q !== null);
      assert.equal(q.mask, MASK_FIRE | MASK_ELECTRIC);
      assert.ok((q.flags & SURFACE_FLAG_THERMO_ELECTRIC) !== 0);
      grid.flushToRenderer(mockSf);
      mockSf.resetCounters();

      const aoeEvents = [];
      let sawWarn = false;
      let sawStrikeBurst = false;
      let warnTime = -1;
      let strikeTime = -1;
      const dt = 0.05;
      for (let step = 1; step <= 80; step++) {
        const t = step * dt;
        solver.step(dt, aoeEvents);
        grid.flushToRenderer(mockSf);
        for (const b of mockSf.burstHistory) {
          if (b.kind === BURST_THUNDER_WARN && !sawWarn) {
            sawWarn = true;
            warnTime = t;
            assert.ok(
              Math.abs(b.param - DEFAULT_ELEMENTAL_SURFACE_CONFIG.reactions.thermoWarnSec) < 1e-4,
              `Expected warn param=${DEFAULT_ELEMENTAL_SURFACE_CONFIG.reactions.thermoWarnSec}, got ${b.param}`,
            );
          }
          if (b.kind === BURST_THUNDER_STRIKE && !sawStrikeBurst) {
            sawStrikeBurst = true;
            strikeTime = t;
          }
        }
        mockSf.resetCounters();
        if (sawWarn && sawStrikeBurst && aoeEvents.length > 0) {
          break;
        }
      }
      assert.ok(sawWarn, 'Expected BURST_THUNDER_WARN');
      assert.ok(sawStrikeBurst, 'Expected BURST_THUNDER_STRIKE');
      assert.ok(aoeEvents.length >= 1, 'Expected thermo_strike ReactionAoeEvent');
      assert.equal(aoeEvents[0].kind, 'thermo_strike');
      assert.equal(
        aoeEvents[0].damage,
        DEFAULT_ELEMENTAL_SURFACE_CONFIG.reactions.thermoStrikeDamage,
      );
      assert.equal(grid.resolveSource(aoeEvents[0].sourceIdx), 'hero');
      assert.equal(grid.resolveTeam(aoeEvents[0].teamIdx), 'player');
      const delay = strikeTime - warnTime;
      assert.ok(
        delay >= DEFAULT_ELEMENTAL_SURFACE_CONFIG.reactions.thermoWarnSec - 1e-4 &&
          delay <= DEFAULT_ELEMENTAL_SURFACE_CONFIG.reactions.thermoWarnSec + dt + 1e-4,
        `Warn->strike delay out of range: ${delay.toFixed(3)}s`,
      );
      console.log(
        `[PASS] Reaction 2: Fire + Electric warn(${warnTime.toFixed(2)}s) -> strike(${strikeTime.toFixed(2)}s)`,
      );
    }

    // -----------------------------------------------------------------------
    // 4. Reaction 3: Fire + Poison Chain-Detonation Wave Leaving Refreshed Fire
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      const solver = new ElementalReactionSolver(grid);
      const mockSf = createMockSurfaceField();

      // Paint a 5-cell horizontal poison strip: gx = 0..4, gz = 0
      solver.paint({
        shape: 'capsule',
        element: 'poison',
        start: { x: 0.2, y: 0, z: 0.2 },
        end: { x: 1.8, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 8, sourceEntityId: 'mob', team: 'enemy' },
      });
      assert.equal(grid.activeCount, 5, `Expected 5 poison strip cells, got ${grid.activeCount}`);
      grid.flushToRenderer(mockSf);
      mockSf.resetCounters();

      // Ignite ONLY the leftmost cell (gx=0, gz=0) with fire
      solver.paint({
        shape: 'circle',
        element: 'fire',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 6.0, sourceEntityId: 'pyro', team: 'player' },
      });

      // Cell 0 is immediately converted from poison -> fire; cells 1..4 are still poison!
      assert.equal(grid.queryAt(0.2, 0.2)?.mask, MASK_FIRE);
      assert.equal(grid.queryAt(0.6, 0.2)?.mask, MASK_POISON);
      assert.equal(grid.queryAt(1.8, 0.2)?.mask, MASK_POISON);

      const aoeEvents = [];
      // Step 1 (0.01s): drains immediate blast from cell 0, wave hasn't reached cell 1 yet (0.045s)
      solver.step(0.01, aoeEvents);
      assert.equal(aoeEvents.length, 1);
      assert.equal(aoeEvents[0].kind, 'ignite_blast');
      assert.equal(grid.queryAt(0.6, 0.2)?.mask, MASK_POISON);

      // Step through wave propagation (~0.25s total)
      for (let s = 0; s < 12; s++) {
        solver.step(0.025, aoeEvents);
      }
      grid.flushToRenderer(mockSf);

      assert.equal(aoeEvents.length, 5, `Expected 5 chain ignite_blast events, got ${aoeEvents.length}`);
      const blastBursts = mockSf.burstHistory.filter((b) => b.kind === BURST_IGNITE_BLAST);
      assert.equal(blastBursts.length, 5, `Expected 5 BURST_IGNITE_BLAST bursts, got ${blastBursts.length}`);

      // All 5 cells must now be pure Fire with refreshed TTL (~5.7-6.0s) and zero Poison
      for (let gx = 0; gx < 5; gx++) {
        const q = grid.queryAt(grid.gridToWorldCenter(gx), 0.2);
        assert.ok(q !== null);
        assert.equal(q.mask, MASK_FIRE, `Cell ${gx} should be Fire after chain ignite`);
        assert.ok(q.fireTtl > 5.5, `Cell ${gx} fire TTL should be refreshed, got ${q.fireTtl}`);
        assert.equal(q.poisonTtl, 0);
      }
      // Verify ±50% per-hop jitter breaks lockstep detonation across 8 neighbors of a 3x3 poison patch.
      const patchGrid = new ElementalSurfaceGrid();
      const patchSolver = new ElementalReactionSolver(patchGrid);
      patchSolver.paint({
        shape: 'circle',
        element: 'poison',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.6,
        options: { durationSec: 8 },
      });
      patchSolver.paint({
        shape: 'circle',
        element: 'fire',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 6 },
      });
      const ringTimes = [];
      const tmpAoe = [];
      const baseDelay = DEFAULT_ELEMENTAL_SURFACE_CONFIG.reactions.igniteWaveDelaySec;
      const stepDt = 0.002;
      // Drain center cell (t=0)
      patchSolver.step(stepDt, tmpAoe);
      tmpAoe.length = 0;
      for (let t = stepDt; t <= baseDelay * 1.65; t += stepDt) {
        patchSolver.step(stepDt, tmpAoe);
        for (let k = 0; k < tmpAoe.length; k++) {
          ringTimes.push(t);
        }
        tmpAoe.length = 0;
      }
      assert.ok(ringTimes.length >= 4, `Expected >=4 neighbor detonations, got ${ringTimes.length}`);
      const minT = Math.min(...ringTimes);
      const maxT = Math.max(...ringTimes);
      assert.ok(
        minT >= baseDelay * 0.5 - stepDt && maxT <= baseDelay * 1.5 + stepDt * 2,
        `Jittered ring times out of [0.5x, 1.5x] range: min=${minT.toFixed(4)}s max=${maxT.toFixed(4)}s`,
      );
      assert.ok(
        maxT - minT > baseDelay * 0.2,
        `Expected visible spread across neighbors, got spread=${(maxT - minT).toFixed(4)}s`,
      );
      console.log('[PASS] Reaction 3: Fire + Poison 5-cell chain wave + refreshed fire (±50% jitter)');
    }

    // -----------------------------------------------------------------------
    // 5. Reaction 4: Ice + Electric Superconduct Merge / Split Components
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      const solver = new ElementalReactionSolver(grid);

      // Patch A around x=0.2, Patch B around x=1.4 (separated by gap at x=0.6..1.0)
      for (const cx of [0.2, 1.4]) {
        solver.paint({
          shape: 'circle',
          element: 'ice',
          center: { x: cx, y: 0, z: 0.2 },
          radius: 0.18,
          options: { durationSec: 10 },
        });
        solver.paint({
          shape: 'circle',
          element: 'electric',
          center: { x: cx, y: 0, z: 0.2 },
          radius: 0.18,
          options: { durationSec: 10 },
        });
      }

      const gA1 = solver.getSuperconductGroupAt(0.2, 0, 0.2);
      const gB1 = solver.getSuperconductGroupAt(1.4, 0, 0.2);
      assert.ok(gA1 > 0 && gB1 > 0, `Expected positive superconduct groups: ${gA1}, ${gB1}`);
      assert.notEqual(gA1, gB1, 'Disconnected superconduct patches must have distinct group IDs');
      assert.equal(
        solver.getSuperconductGroupAt(0.2, 5.0, 0.2, 1.6),
        0,
        'Entity above maxVerticalDist must return group 0',
      );

      // Paint Ice + Electric bridge across x=0.6 and x=1.0 to merge A & B
      solver.paint({
        shape: 'capsule',
        element: 'ice',
        start: { x: 0.6, y: 0, z: 0.2 },
        end: { x: 1.0, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 10 },
      });
      solver.paint({
        shape: 'capsule',
        element: 'electric',
        start: { x: 0.6, y: 0, z: 0.2 },
        end: { x: 1.0, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 10 },
      });

      const gA2 = solver.getSuperconductGroupAt(0.2, 0, 0.2);
      const gB2 = solver.getSuperconductGroupAt(1.4, 0, 0.2);
      assert.ok(gA2 > 0);
      assert.equal(gA2, gB2, 'Bridged superconduct patches must merge into the same group ID');

      // Clear bridge at x=0.8 -> must lazily split back into 2 distinct groups
      grid.clearArea({ x: 0.8, y: 0, z: 0.2 }, 0.35);
      const gA3 = solver.getSuperconductGroupAt(0.2, 0, 0.2);
      const gB3 = solver.getSuperconductGroupAt(1.4, 0, 0.2);
      assert.ok(gA3 > 0 && gB3 > 0);
      assert.notEqual(gA3, gB3, 'Clearing bridge must split superconduct back into 2 groups');
      console.log(`[PASS] Reaction 4: Ice + Electric superconduct split(${gA1}/${gB1}) -> merge(${gA2}) -> split(${gA3}/${gB3})`);
    }

    // -----------------------------------------------------------------------
    // 6. Reaction 5: Ice + Poison Cryo-Lock Bonus Dedupe, Freeze & Resume
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      const solver = new ElementalReactionSolver(grid);
      const aoe = [];

      solver.paint({
        shape: 'circle',
        element: 'poison',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 5.0 },
      });
      solver.paint({
        shape: 'circle',
        element: 'ice',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 2.0 },
      });

      const q1 = grid.queryAt(0.2, 0.2);
      assert.ok(q1 !== null);
      assert.equal(q1.mask, MASK_ICE | MASK_POISON);
      assert.ok((q1.flags & SURFACE_FLAG_CRYO_POISON) !== 0);
      const expectedPoisonTtl = 5.0 + DEFAULT_ELEMENTAL_SURFACE_CONFIG.reactions.cryoPoisonBonusSec;
      assert.ok(
        Math.abs(q1.poisonTtl - expectedPoisonTtl) < 1e-4,
        `Expected cryo-bonus poison TTL=${expectedPoisonTtl}, got ${q1.poisonTtl}`,
      );

      // Re-painting Ice must NOT stack cryoPoisonBonusSec a second time
      solver.paint({
        shape: 'circle',
        element: 'ice',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 2.0 },
      });
      assert.ok(
        Math.abs(grid.queryAt(0.2, 0.2).poisonTtl - expectedPoisonTtl) < 1e-4,
        'Re-painting Ice must not stack cryoPoisonBonusSec',
      );

      // Advance 1.5s: Ice decays to 0.5s, Poison stays STRICTLY frozen!
      for (let i = 0; i < 15; i++) {
        solver.step(0.1, aoe);
      }
      const q2 = grid.queryAt(0.2, 0.2);
      assert.ok(Math.abs(q2.iceTtl - 0.5) < 1e-3);
      assert.ok(
        Math.abs(q2.poisonTtl - expectedPoisonTtl) < 1e-4,
        `Poison must stay frozen while Ice is active: ${q2.poisonTtl}`,
      );

      // Advance 0.6s -> Ice expires; advance another 1.0s -> Poison resumes normal decay!
      for (let i = 0; i < 6; i++) {
        solver.step(0.1, aoe);
      }
      const q3 = grid.queryAt(0.2, 0.2);
      assert.equal(q3.mask, MASK_POISON, 'Ice should have expired');
      assert.equal(q3.flags & SURFACE_FLAG_CRYO_POISON, 0);

      const poisonAfterThaw = q3.poisonTtl;
      for (let i = 0; i < 10; i++) {
        solver.step(0.1, aoe);
      }
      const q4 = grid.queryAt(0.2, 0.2);
      assert.ok(
        Math.abs(q4.poisonTtl - (poisonAfterThaw - 1.0)) < 1e-3,
        `Poison must resume normal decay after Ice expires: expected ${poisonAfterThaw - 1.0}, got ${q4.poisonTtl}`,
      );
      console.log('[PASS] Reaction 5: Ice + Poison cryo bonus dedupe, TTL freeze, and thaw decay');
    }

    // -----------------------------------------------------------------------
    // 7. Reaction 6: Electric + Poison Conductive Spread + Boundary Isolation
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      const solver = new ElementalReactionSolver(grid);
      const aoe = [];
      const readout = createCellReadout();

      // Paint a 5-cell Electric strip: gx = 0..4, gz = 0
      solver.paint({
        shape: 'capsule',
        element: 'electric',
        start: { x: 0.2, y: 0, z: 0.2 },
        end: { x: 1.8, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 12 },
      });
      // Paint an adjacent Ice-only cell at gx=5, gz=0 (NOT electric -> spread must STOP before it!)
      solver.paint({
        shape: 'circle',
        element: 'ice',
        center: { x: 2.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 12 },
      });

      // Infect gx=0 with Poison
      solver.paint({
        shape: 'circle',
        element: 'poison',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 8, sourceEntityId: 'venom', team: 'enemy' },
      });

      // Immediate neighbor gx=1 must be flagged SURFACE_FLAG_SPREAD_FRONT before infection completes
      const frontCell = grid.queryAt(0.6, 0.2);
      assert.ok(frontCell !== null);
      assert.equal(frontCell.mask, MASK_ELECTRIC);
      assert.ok(
        (frontCell.flags & SURFACE_FLAG_SPREAD_FRONT) !== 0,
        'Expected SURFACE_FLAG_SPREAD_FRONT on electric wavefront cell',
      );

      // Step 1.5s (4 hops * 0.4m / 2.4 m/s = 0.67s, plenty of time to finish all 4 hops)
      for (let i = 0; i < 90; i++) {
        solver.step(1 / 60, aoe);
      }

      // All 5 electric cells must now have Electric + Poison and inherited source/team
      for (let gx = 0; gx < 5; gx++) {
        const ok = grid.getCellAtWorld(grid.gridToWorldCenter(gx), 0.2, readout);
        assert.equal(ok, true);
        assert.equal(
          readout.mask,
          MASK_ELECTRIC | MASK_POISON,
          `Electric cell ${gx} should be infected with Poison`,
        );
        assert.equal(readout.flags & SURFACE_FLAG_SPREAD_FRONT, 0);
        assert.equal(grid.resolveSource(readout.sourcePoison), 'venom');
        assert.equal(grid.resolveTeam(readout.teamPoison), 'enemy');
      }
      // Non-electric boundary cell gx=5 must remain pure Ice (zero poison bleed!)
      const boundary = grid.queryAt(2.2, 0.2);
      assert.equal(boundary?.mask, MASK_ICE, 'Poison spread must stop at non-electric boundary');
      assert.equal(grid.queryAt(2.6, 0.2), null, 'Poison spread must not enter empty cells');

      // Cross-reaction: spreading poison onto an Ice+Electric cell triggers Cryo-Poison;
      // spreading onto a Fire+Electric cell triggers Ignite Blast!
      const crossGrid = new ElementalSurfaceGrid();
      const crossSolver = new ElementalReactionSolver(crossGrid);
      const crossAoe = [];
      crossSolver.paint({
        shape: 'capsule',
        element: 'electric',
        start: { x: 0.2, y: 0, z: 0.2 },
        end: { x: 1.0, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 12 },
      });
      crossSolver.paint({
        shape: 'circle',
        element: 'ice',
        center: { x: 0.6, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 8 },
      });
      crossSolver.paint({
        shape: 'circle',
        element: 'fire',
        center: { x: 1.0, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 8 },
      });
      crossSolver.paint({
        shape: 'circle',
        element: 'poison',
        center: { x: 0.2, y: 0, z: 0.2 },
        radius: 0.15,
        options: { durationSec: 8 },
      });
      for (let i = 0; i < 15; i++) {
        crossSolver.step(1 / 60, crossAoe);
      }
      const midCellBeforeIgnite = crossGrid.queryAt(0.6, 0.2);
      assert.ok(
        midCellBeforeIgnite && (midCellBeforeIgnite.flags & SURFACE_FLAG_CRYO_POISON) !== 0,
        'Spread onto Ice+Electric must trigger Cryo-Poison',
      );
      for (let i = 0; i < 30; i++) {
        crossSolver.step(1 / 60, crossAoe);
      }
      assert.ok(
        crossAoe.some((e) => e.kind === 'ignite_blast'),
        'Spread onto Fire+Electric must trigger Fire+Poison ignite_blast',
      );
      console.log('[PASS] Reaction 6: Electric + Poison conductive spread + boundary stop + cross-reactions');
    }

    // -----------------------------------------------------------------------
    // 8. 1,000+ Active Cells x 600 Steps Benchmark + 0-Delta Steady-State Rule
    // -----------------------------------------------------------------------
    {
      const grid = new ElementalSurfaceGrid();
      const solver = new ElementalReactionSolver(grid);
      const mockSf = createMockSurfaceField();
      const aoe = [];

      // Circle radius 7.2m at 0.4m cell size => ~1,016 active cells
      const painted = solver.paint({
        shape: 'circle',
        element: 'fire',
        center: { x: 0, y: 0, z: 0 },
        radius: 7.2,
        options: { durationSec: 20.0, sourceEntityId: 'bench', team: 'player' },
      });
      assert.ok(painted >= 1000, `Expected >= 1000 active cells for benchmark, got ${painted}`);
      assert.equal(grid.activeCount, painted);

      // Initial flush emits all painted cells once
      const initFlush = grid.flushToRenderer(mockSf);
      assert.equal(initFlush.deltaCount, painted);
      mockSf.resetCounters();

      // Warmup JIT briefly (10 steps = 0.16s, well inside steady burn ttl > 0.65s)
      const dt = 1 / 60;
      for (let i = 0; i < 10; i++) {
        solver.step(dt, aoe);
        const f = grid.flushToRenderer(mockSf);
        assert.equal(f.deltaCount, 0, 'Warmup steady-state frame must emit 0 deltas');
      }

      // Timed benchmark: 600 steps (10 seconds of steady burn, remaining TTL ~9.8s > 0.65s)
      let totalSteadyDeltas = 0;
      const t0 = performance.now();
      for (let i = 0; i < 600; i++) {
        solver.step(dt, aoe);
        const f = grid.flushToRenderer(mockSf);
        totalSteadyDeltas += f.deltaCount;
      }
      const elapsedMs = performance.now() - t0;
      const avgStepMs = elapsedMs / 600;

      assert.equal(
        totalSteadyDeltas,
        0,
        `Steady-state 600 frames MUST emit 0 deltas, got ${totalSteadyDeltas}`,
      );
      assert.equal(mockSf.deltaHistory.length, 0);
      assert.ok(
        avgStepMs < 0.5,
        `Average step+flush time must be < 0.5 ms, got ${avgStepMs.toFixed(4)} ms`,
      );

      // Verify fade-out quantization emits once at <= 0.65s (byte 128) and once at expiry (byte 0)
      let fadeHalfDeltas = 0;
      let fadeZeroDeltas = 0;
      for (let i = 0; i < 700; i++) {
        solver.step(dt, aoe);
        grid.flushToRenderer(mockSf);
      }
      for (const d of mockSf.deltaHistory) {
        if (d.r === 128) fadeHalfDeltas++;
        else if (d.r === 0 && d.mask === 0) fadeZeroDeltas++;
      }
      assert.equal(fadeHalfDeltas, painted, 'Each cell should emit 128 fade-out delta exactly once');
      assert.equal(fadeZeroDeltas, painted, 'Each cell should emit 0 expiry delta exactly once');
      assert.equal(grid.activeCount, 0, 'All cells should be deactivated after expiry');

      console.log(
        `[PASS] Benchmark: ${painted} active cells x 600 steps in ${elapsedMs.toFixed(2)} ms (avg ${avgStepMs.toFixed(4)} ms/step < 0.5 ms, steady deltas=${totalSteadyDeltas})`,
      );
    }

    console.log('\nALL ELEMENTAL SURFACE CORE VERIFICATIONS PASSED!');
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
