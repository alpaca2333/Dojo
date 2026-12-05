/**
 * Dojo Scene / Prefab / Script Static Validator & Headless Deterministic Simulation Suite.
 *
 * Verifies:
 *  1. Structural validity & asset reference integrity for every `.dscene.json` & `.dprefab.json`.
 *  2. Every script referenced by scenes loads cleanly as `defineScript(...)`.
 *  3. Headless deterministic simulation of `assets/scenes/Playground.dscene.json`:
 *     - `Rotator.ts` rotates & bobs `demo_beacon` accurately over 60 fixed frames.
 *     - `SlidingDoor.ts` responds to `demo_sliding_gate/trigger_zone` `onTriggerEnter`,
 *       smoothly raises `demo_sliding_gate/door_panel` kinematic collider, and emits `onOpened`.
 *  4. Fault sandbox isolation: a throwing script faults only itself and never breaks sibling scripts.
 *  5. CommandBus + SceneCommandHistory Undo/Redo round-trip determinism.
 *
 * Usage: npm run verify:scene
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'vite';

const PROJECT_ROOT = process.cwd();
const ASSETS_DIR = path.resolve(PROJECT_ROOT, 'assets');

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function collectFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (d.name.startsWith('.')) continue;
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) {
      collectFiles(abs, predicate, out);
    } else if (d.isFile() && predicate(d.name)) {
      out.push(toPosix(path.relative(ASSETS_DIR, abs)));
    }
  }
  return out;
}

function assetExists(relPath) {
  if (!relPath) return false;
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const abs = path.resolve(ASSETS_DIR, clean);
  if (!abs.startsWith(ASSETS_DIR + path.sep)) return false;
  return fs.existsSync(abs) && fs.statSync(abs).isFile();
}

async function main() {
  const vite = await createServer({
    root: PROJECT_ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    const {
      normalizeSceneDoc,
      validateSceneDocStructure,
      createEmptySceneDoc,
    } = await vite.ssrLoadModule('/src/engine/scene/SceneTypes.ts');
    const { resolveScenePrefabs } = await vite.ssrLoadModule(
      '/src/engine/scene/PrefabResolver.ts',
    );
    const { getComponentDef } = await vite.ssrLoadModule(
      '/src/engine/scene/ComponentRegistry.ts',
    );
    const { defineScript, isScriptDefinition } = await vite.ssrLoadModule(
      '/src/engine/scripting/sdk.ts',
    );
    const { DojoWorld } = await vite.ssrLoadModule(
      '/src/engine/world/DojoWorld.ts',
    );
    const { dojoConsole } = await vite.ssrLoadModule(
      '/src/engine/ConsoleStore.ts',
    );
    const { applySceneCommand, SceneCommandHistory } =
      await vite.ssrLoadModule('/src/engine/commands/CommandBus.ts');

    // Load all scene & prefab docs into memory
    const sceneFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.dscene.json'),
    );
    const prefabFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.dprefab.json'),
    );
    const scriptFiles = collectFiles(
      ASSETS_DIR,
      (n) => n.toLowerCase().endsWith('.ts') && !n.toLowerCase().endsWith('.d.ts'),
    );

    assert.ok(sceneFiles.length >= 1, 'Expected at least 1 .dscene.json asset');
    assert.ok(prefabFiles.length >= 1, 'Expected at least 1 .dprefab.json asset');
    assert.ok(scriptFiles.length >= 1, 'Expected at least 1 .ts script asset');

    const docsByPath = new Map();
    for (const rel of [...sceneFiles, ...prefabFiles]) {
      const raw = JSON.parse(
        fs.readFileSync(path.join(ASSETS_DIR, rel), 'utf8'),
      );
      const fallbackKind = rel.endsWith('.dprefab.json') ? 'prefab' : 'scene';
      docsByPath.set(rel, normalizeSceneDoc(raw, fallbackKind, rel));
    }

    const prefabLookup = (p) => docsByPath.get(p) ?? null;

    // Load all scripts via Vite SSR
    const scriptDefs = new Map();
    for (const rel of scriptFiles) {
      const mod = await vite.ssrLoadModule(`/assets/${rel}`);
      assert.ok(
        isScriptDefinition(mod.default),
        `Script "${rel}" must default-export defineScript(...)`,
      );
      scriptDefs.set(rel, mod.default);
    }

    console.log(
      `--- 1. Static Validation (${sceneFiles.length} scenes, ${prefabFiles.length} prefabs, ${scriptFiles.length} scripts) ---`,
    );

    const errors = [];
    for (const [rel, doc] of docsByPath.entries()) {
      const structIssues = validateSceneDocStructure(doc);
      for (const issue of structIssues) {
        if (issue.severity === 'error') {
          errors.push(`[${rel}] ${issue.code}: ${issue.message}`);
        }
      }

      const { entities: resolved, issues: prefabIssues } = resolveScenePrefabs(
        doc,
        prefabLookup,
      );
      for (const issue of prefabIssues) {
        if (issue.severity === 'error') {
          errors.push(`[${rel}] ${issue.code}: ${issue.message}`);
        }
      }

      const resolvedIdSet = new Set(resolved.map((e) => e.id));
      for (const ent of resolved) {
        for (const comp of ent.components) {
          const def = getComponentDef(comp.type);
          if (!def) {
            errors.push(
              `[${rel}] Entity "${ent.id}" has unknown component "${comp.type}"`,
            );
            continue;
          }

          if (comp.type === 'script') {
            if (!comp.script || !assetExists(comp.script)) {
              errors.push(
                `[${rel}] Entity "${ent.id}" references missing script "${comp.script ?? ''}"`,
              );
              continue;
            }
            const sDef = scriptDefs.get(comp.script);
            if (!sDef) {
              errors.push(
                `[${rel}] Script "${comp.script}" failed to resolve definition`,
              );
              continue;
            }
            // Validate prop.entity and prop.asset references on scripts
            for (const [pk, pDef] of Object.entries(sDef.props ?? {})) {
              const val = comp.props?.[pk];
              if (pDef.kind === 'entity' && typeof val === 'string' && val) {
                if (!resolvedIdSet.has(val)) {
                  errors.push(
                    `[${rel}] Entity "${ent.id}" script "${comp.script}" prop "${pk}" points to missing entity "${val}"`,
                  );
                }
              } else if (
                pDef.kind === 'asset' &&
                typeof val === 'string' &&
                val
              ) {
                if (!assetExists(val)) {
                  errors.push(
                    `[${rel}] Entity "${ent.id}" script "${comp.script}" prop "${pk}" points to missing asset "${val}"`,
                  );
                }
              }
            }
          } else {
            for (const [pk, pDef] of Object.entries(def.props)) {
              const val = comp.props?.[pk];
              if (pDef.kind === 'asset' && typeof val === 'string' && val) {
                if (!assetExists(val)) {
                  errors.push(
                    `[${rel}] Entity "${ent.id}" component "${comp.type}.${pk}" points to missing asset "${val}"`,
                  );
                }
              } else if (
                pDef.kind === 'entity' &&
                typeof val === 'string' &&
                val
              ) {
                if (!resolvedIdSet.has(val)) {
                  errors.push(
                    `[${rel}] Entity "${ent.id}" component "${comp.type}.${pk}" points to missing entity "${val}"`,
                  );
                }
              }
            }
          }
        }
      }
    }

    assert.equal(
      errors.length,
      0,
      `Static scene validation failed:\n${errors.join('\n')}`,
    );
    console.log('PASS: All scenes, prefabs, scripts, and references are valid.');

    // --- 2. Headless Deterministic Simulation of Playground.dscene.json ---
    console.log('--- 2. Headless Deterministic Simulation (Playground.dscene.json) ---');
    const playgroundDoc = docsByPath.get('scenes/Playground.dscene.json');
    assert.ok(playgroundDoc, 'Playground.dscene.json must exist');

    const world = new DojoWorld({
      mode: 'headless',
      prefabLookup,
      scriptResolver: (p) => scriptDefs.get(p) ?? null,
    });
    await world.loadScene(playgroundDoc);

    const beacon = world.getEntity('demo_beacon');
    const doorPanel = world.getEntity('demo_sliding_gate/door_panel');
    const triggerZone = world.getEntity('demo_sliding_gate/trigger_zone');
    assert.ok(beacon, 'demo_beacon should exist in Playground');
    assert.ok(
      doorPanel,
      'demo_sliding_gate/door_panel should be expanded from SlidingGate prefab',
    );
    assert.ok(
      triggerZone,
      'demo_sliding_gate/trigger_zone should be expanded from SlidingGate prefab',
    );

    const initialDoorY = doorPanel.transform.position.y;
    let openedSignalReceived = false;
    doorPanel.on('onOpened', () => {
      openedSignalReceived = true;
    });

    // Step 60 frames (1.0s) before trigger: beacon rotates, door stays closed
    const dt = 1 / 60;
    for (let i = 0; i < 60; i++) {
      world.step(dt);
    }
    const beaconYawDeg = (beacon.transform.rotation.y * 180) / Math.PI;
    assert.ok(
      Math.abs(beaconYawDeg - 75) < 1.5,
      `Expected beacon yaw ~75 deg after 1s, got ${beaconYawDeg.toFixed(2)}`,
    );
    assert.ok(
      Math.abs(doorPanel.transform.position.y - initialDoorY) < 0.02,
      'Door should stay closed before trigger fires',
    );

    // Fire trigger enter signal (simulating player entering TriggerZone) and step 90 frames (1.5s)
    triggerZone.emit('onTriggerEnter', { otherEntityId: 'player_spawn' });
    for (let i = 0; i < 90; i++) {
      world.step(dt);
    }

    const liftedDelta = doorPanel.transform.position.y - initialDoorY;
    assert.ok(
      liftedDelta > 2.75,
      `Expected door to rise ~2.9m after trigger, got +${liftedDelta.toFixed(3)}m`,
    );
    assert.equal(
      openedSignalReceived,
      true,
      'Expected SlidingDoor script to emit onOpened signal',
    );
    console.log(
      `PASS: Beacon rotated ${beaconYawDeg.toFixed(1)} deg; SlidingDoor lifted +${liftedDelta.toFixed(2)}m and emitted onOpened.`,
    );
    world.dispose();

    // --- 3. Script Fault Sandbox Isolation ---
    console.log('--- 3. Script Fault Sandbox Isolation ---');
    let healthyTicks = 0;
    const faultyScript = defineScript({
      displayName: 'Faulty',
      onUpdate() {
        throw new Error('Intentional test fault');
      },
    });
    const healthyScript = defineScript({
      displayName: 'Healthy',
      onUpdate() {
        healthyTicks++;
      },
    });
    const sandboxDoc = createEmptySceneDoc('SandboxTest');
    sandboxDoc.entities.push({
      id: 'sandbox_actor',
      name: 'Sandbox Actor',
      parentId: null,
      enabled: true,
      transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      components: [
        { type: 'script', id: 's1', enabled: true, script: 'scripts/__faulty.ts', props: {} },
        { type: 'script', id: 's2', enabled: true, script: 'scripts/__healthy.ts', props: {} },
      ],
    });
    dojoConsole.clear();
    const sandboxWorld = new DojoWorld({
      mode: 'headless',
      scriptResolver: (p) =>
        p === 'scripts/__faulty.ts'
          ? faultyScript
          : p === 'scripts/__healthy.ts'
            ? healthyScript
            : null,
    });
    await sandboxWorld.loadScene(sandboxDoc);
    for (let i = 0; i < 10; i++) {
      sandboxWorld.step(dt);
    }
    assert.equal(healthyTicks, 10, 'Healthy script must keep running after sibling faults');
    const errorLogs = dojoConsole
      .getEntries()
      .filter((e) => e.level === 'error' && e.scriptPath === 'scripts/__faulty.ts');
    assert.equal(
      errorLogs.length,
      1,
      'Faulty script should log once and then stay fault-isolated',
    );
    sandboxWorld.dispose();
    console.log('PASS: Faulty script isolated cleanly without halting sibling scripts.');

    // --- 4. CommandBus & Undo/Redo Round-Trip ---
    console.log('--- 4. CommandBus & Undo/Redo Determinism ---');
    const baseDoc = createEmptySceneDoc('CmdTest');
    const history = new SceneCommandHistory();
    let cur = baseDoc;

    const r1 = applySceneCommand(cur, {
      type: 'scene.createEntity',
      name: 'TestCube',
      template: 'box',
      position: [1, 2, 3],
    });
    assert.equal(r1.ok, true);
    assert.ok(r1.createdEntityId);
    history.record(cur, r1.doc, 'create');
    cur = r1.doc;

    const r2 = applySceneCommand(cur, {
      type: 'entity.attachScript',
      entityId: r1.createdEntityId,
      scriptPath: 'scripts/Rotator.ts',
      props: { speedDegPerSec: 90 },
    });
    assert.equal(r2.ok, true);
    history.record(cur, r2.doc, 'attach');
    cur = r2.doc;
    assert.equal(cur.entities.length, baseDoc.entities.length + 1);

    const u1 = history.undo();
    assert.ok(u1);
    const u2 = history.undo();
    assert.ok(u2);
    assert.deepEqual(u2, baseDoc, 'Undo twice must restore exact original document');

    const redone1 = history.redo();
    const redone2 = history.redo();
    assert.ok(redone1 && redone2);
    assert.deepEqual(redone2, cur, 'Redo twice must restore exact edited document');
    console.log('PASS: CommandBus + Undo/Redo exact round-trip verified.');

    console.log('\nALL SCENE / PREFAB / SCRIPT VERIFICATION CHECKS PASSED!');
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
