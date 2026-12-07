/**
 * Dojo Scene / Prefab / Script Static Validator & Headless Deterministic Simulation Suite.
 *
 * Verifies:
 *  1. Structural validity & asset reference integrity for every `.dscene.json` & `.dprefab.json`.
 *  2. Scripts are served as ESM under a Vite base path and load via ScriptRegistry.
 *  3. Headless deterministic simulation of `assets/scenes/Playground.dscene.json`:
 *     - `Rotator.ts` rotates & bobs `demo_beacon` accurately over 60 fixed frames.
 *     - The real player capsule crosses the SlidingGate sensor and drives the door open/close
 *       through Rapier overlap events, without the sensor blocking movement or solid raycasts.
 *  4. Categorized diagnostics for script import/mount failures and isolated runtime faults.
 *  5. CommandBus + SceneCommandHistory Undo/Redo round-trip determinism.
 *  6. Consecutive Multi-PIE Motion Matching & AnimPipeline state-isolation determinism
 *     (Cold Run #1 -> Chaos Mid-Air Abort Run #2 -> Clean Run #3 === exact Run #1 match).
 *  7. Edit viewport picks visible meshes and invalidates cached shadows only on world changes.
 *
 * Usage: npm run verify:scene
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import path from 'node:path';
import { createServer } from 'vite';

const PROJECT_ROOT = process.cwd();
const ASSETS_DIR = path.resolve(PROJECT_ROOT, 'assets');
const BASE = '/dojo-verify/';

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

async function verifyBrowserScriptRoutes(vite) {
  const server = createHttpServer(vite.middlewares).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}${BASE}`;
    const registryResponse = await fetch(`${url}src/engine/scripting/ScriptRegistry.ts`);
    assert.equal(registryResponse.status, 200, 'Browser must be able to load ScriptRegistry');
    const registrySource = await registryResponse.text();
    assert.ok(registrySource.includes(`${BASE}assets/scripts/SlidingDoor.ts`));

    const scriptPath = `${url}assets/scripts/SlidingDoor.ts`;
    for (const request of [scriptPath, `${scriptPath}?t=${Date.now()}`]) {
      const response = await fetch(request);
      assert.equal(response.status, 200, `Gameplay script must load: ${request}`);
      assert.match(response.headers.get('content-type') ?? '', /javascript/);
      assert.ok((await response.text()).includes(`${BASE}src/engine/scripting/sdk.ts`));
    }

    const prefabPath = 'prefabs/SlidingGate.dprefab.json';
    for (const route of [`assets/${prefabPath}`, `__dojo_assets/file?path=${encodeURIComponent(prefabPath)}`]) {
      const response = await fetch(`${url}${route}`);
      assert.equal(response.status, 200, `Prefab must still load under the base path: ${route}`);
      assert.equal((await response.json()).kind, 'prefab');
    }
    console.log('PASS: Gameplay modules (including reload), static assets, and the asset API work under a Vite base path.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  const vite = await createServer({
    root: PROJECT_ROOT,
    base: BASE,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    await verifyBrowserScriptRoutes(vite);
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
    const THREE = await vite.ssrLoadModule('three');
    const { CharacterController } = await vite.ssrLoadModule(
      '/src/engine/physics/CharacterController.ts',
    );
    const { createProceduralMannequin } = await vite.ssrLoadModule(
      '/src/engine/procedural/ProceduralMannequin.ts',
    );
    const { decodeDanim } = await vite.ssrLoadModule(
      '/src/engine/anim/DanimFormat.ts',
    );
    const { DojoAnimClip } = await vite.ssrLoadModule(
      '/src/engine/anim/AnimClip.ts',
    );
    const { compilePoseSearchSchema } = await vite.ssrLoadModule(
      '/src/engine/motionmatching/PoseSearchSchema.ts',
    );
    const { buildPoseSearchIndex } = await vite.ssrLoadModule(
      '/src/engine/motionmatching/PoseSearchIndex.ts',
    );
    const { MotionMatchingAssetCache } = await vite.ssrLoadModule(
      '/src/engine/motionmatching/MotionMatchingAssetCache.ts',
    );
    const { normalizeAnimBlueprintDoc } = await vite.ssrLoadModule(
      '/src/engine/anim/pipeline/AnimBlueprintTypes.ts',
    );
    const { PlayerSimulationRuntime } = await vite.ssrLoadModule(
      '/src/engine/runtime/PlayerSimulationRuntime.ts',
    );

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

    // Exercise the same registry and glob preload used by Play In Editor.
    const { scriptRegistry } = await vite.ssrLoadModule('/src/engine/scripting/ScriptRegistry.ts');
    await scriptRegistry.preloadAll();
    const scriptDefs = new Map();
    for (const rel of scriptFiles) {
      const definition = scriptRegistry.getCached(rel);
      assert.ok(
        isScriptDefinition(definition),
        `Script "${rel}" failed to load: ${scriptRegistry.getRecord(rel)?.error ?? 'not discovered'}`,
      );
      scriptDefs.set(rel, definition);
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
    const doorSignals = [];
    doorPanel.on('onOpened', () => doorSignals.push('opened'));
    doorPanel.on('onClosed', () => doorSignals.push('closed'));
    const overlaps = [];
    triggerZone.on('onTriggerEnter', ({ otherEntityId }) => {
      overlaps.push(['enter', otherEntityId]);
    });
    triggerZone.on('onTriggerExit', ({ otherEntityId }) => {
      overlaps.push(['exit', otherEntityId]);
    });

    // Step 60 frames (1.0s) with no overlapping actor: beacon rotates, door stays closed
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

    const physics = world.physics;
    const player = world.getEntity('player_spawn');
    assert.ok(physics && player, 'Playground needs a physics world and player');
    const cc = new CharacterController(physics);
    const { x: gateX, z: gateZ } = triggerZone.transform.getWorldPosition();
    cc.teleport(gateX, 0, gateZ + 4);
    physics.registerColliderEntity(cc.collider, player.id);

    const towardGate = new THREE.Vector3(0, 0, -1);
    const rayOrigin = new THREE.Vector3(gateX, 1, gateZ + 4);
    const castAcrossGate = () => physics.raycast(rayOrigin, towardGate, 8, cc.collider);
    assert.equal(
      castAcrossGate()?.entityId,
      doorPanel.id,
      'Ray must hit the closed door, not its sensor',
    );
    const floorHit = physics.raycast(
      new THREE.Vector3(gateX, 4, gateZ + 1),
      new THREE.Vector3(0, -1, 0),
      5,
      cc.collider,
    );
    assert.equal(
      floorHit?.entityId,
      'gym_floor',
      'Floor ray must pass through the sensor roof and hit solid ground',
    );

    const idle = new THREE.Vector3();
    const noRootMotion = { deltaPos: idle, deltaRot: new THREE.Quaternion() };
    const triggerEvents = [];
    const stepPlayer = (dir, jump = false) => {
      world.prePhysicsStep(dt);
      cc.update(dt, dir, false, jump, false, noRootMotion);
      triggerEvents.length = 0;
      physics.step(dt, triggerEvents);
      world.postPhysicsStep(dt, triggerEvents);
    };
    const walkToZ = (z) => {
      for (let i = 0; i < 240 && cc.position.z > z; i++) {
        stepPlayer(towardGate);
        assert.ok(
          cc.isGrounded && Math.abs(cc.position.y) < 0.04,
          'The sensor must not disrupt grounding',
        );
      }
      assert.ok(cc.position.z <= z, 'The sensor must not block the player');
    };

    // Enter on foot, then jump inside the sensor while the door opens.
    walkToZ(gateZ + 1.2);
    assert.deepEqual(overlaps, [['enter', player.id]], 'Expected one real player enter event');
    let peakY = 0;
    for (let i = 0; i < 90; i++) {
      stepPlayer(idle, i === 0);
      peakY = Math.max(peakY, cc.position.y);
    }
    assert.ok(
      peakY > 1 && cc.isGrounded,
      'The player must be able to jump and land inside the sensor',
    );
    const liftedDelta = doorPanel.transform.position.y - initialDoorY;
    assert.ok(
      liftedDelta > 2.75,
      `Expected door to rise ~2.9m, got +${liftedDelta.toFixed(3)}m`,
    );
    assert.deepEqual(doorSignals, ['opened']);
    assert.equal(castAcrossGate(), null, 'The open doorway must be clear to solid raycasts');

    walkToZ(gateZ - 2.6);
    assert.deepEqual(overlaps, [['enter', player.id], ['exit', player.id]]);
    for (let i = 0; i < 90; i++) stepPlayer(idle);
    assert.ok(Math.abs(doorPanel.transform.position.y - initialDoorY) < 0.02);
    assert.deepEqual(doorSignals, ['opened', 'closed']);
    assert.equal(
      castAcrossGate()?.entityId,
      doorPanel.id,
      'The door collider must block again after closing',
    );
    console.log(
      `PASS: Beacon rotated ${beaconYawDeg.toFixed(1)} deg; player crossed and jumped inside the sensor; gate opened and closed on real overlap events.`,
    );
    world.dispose();

    console.log('--- Edit Viewport Picking ---');
    const pickDoc = createEmptySceneDoc('PickingTest');
    const pickBox = (id, position, parentId = null, enabled = true) => ({
      id, name: id, parentId, enabled,
      transform: { position, rotation: [0, 0, 0], scale: [1, 1, 1] },
      components: [{ type: 'primitiveMesh', props: { shape: 'box', size: [1, 1, 1], edgeLines: true } }],
    });
    pickDoc.entities = [
      pickBox('back', [0, 0, 0]),
      pickBox('front', [0, 0, 2]),
      pickBox('hidden_parent', [0, 0, 4], null, false),
      pickBox('child_of_hidden', [0, 0, 0], 'hidden_parent'),
      pickBox('invisible_material', [0, 0, 5]),
      pickBox('off_axis_outline', [1, 0, 6]),
      pickBox('hidden_mesh', [0, 0, 7]),
    ];
    const pickWorld = new DojoWorld({ mode: 'edit' });
    try {
      await pickWorld.loadScene(pickDoc);
      pickWorld.activeCamera.position.set(0, 0, 10);
      pickWorld.activeCamera.lookAt(0, 0, 0);
      pickWorld.getEntity('invisible_material').visualGroup.children[0].material.visible = false;
      pickWorld.getEntity('hidden_mesh').visualGroup.children[0].visible = false;
      assert.equal(pickWorld.pickEntityAtNdc(0, 0)?.id, 'front');
      assert.deepEqual(pickWorld.pickEntitiesAtNdc(0, 0).map((e) => e.id), ['front', 'back']);
      assert.deepEqual(pickWorld.raycastWorldDropPoint(0, 0).toArray(), [0, 0, 2.5]);

      const edgeBox = pickWorld.getEntity('off_axis_outline');
      const rawRay = new THREE.Raycaster();
      rawRay.setFromCamera(new THREE.Vector2(), pickWorld.activeCamera);
      assert.ok(rawRay.intersectObject(edgeBox.visualGroup, true)[0]?.object.isLine,
        'Fixture must reproduce an off-axis line hit with Three.js default picking');
      pickWorld.getEntity('front').setEnabled(false);
      assert.equal(pickWorld.pickEntityAtNdc(0, 0)?.id, 'back');
      // A pan ray projects to the nearest visible front face along the camera's forward axis.
      const orbit = pickWorld.editorCamera;
      orbit.yaw = orbit.pitch = 0;
      orbit.focusOn(new THREE.Vector3(), 10);
      const eye = orbit.camera.position.toArray();
      const orientation = orbit.camera.quaternion.toArray();
      pickWorld.getEntity('front').setEnabled(true);
      pickWorld.projectOrbitPivotToSurface();
      assert.deepEqual(orbit.target.toArray(), [0, 0, 2.5]);
      assert.equal(orbit.distance, 7.5);
      assert.deepEqual(orbit.camera.position.toArray(), eye);
      assert.deepEqual(orbit.camera.quaternion.toArray(), orientation);
      orbit.orbitByPixels(12, 10);
      assert.deepEqual(orbit.target.toArray(), [0, 0, 2.5]);
      assert.ok(Math.abs(orbit.camera.position.distanceTo(orbit.target) - 7.5) < 1e-9);

      orbit.yaw = orbit.pitch = 0;
      orbit.focusOn(new THREE.Vector3(2, 0, 0), 10);
      pickWorld.projectOrbitPivotToSurface();
      assert.deepEqual(orbit.target.toArray(), [2, 0, 0], 'A miss must keep the existing pivot');
      await pickWorld.loadScene(createEmptySceneDoc('NoSurfaces'));
      orbit.focusOn(new THREE.Vector3(), 10);
      pickWorld.projectOrbitPivotToSurface();
      assert.deepEqual(orbit.target.toArray(), [0, 0, 0], 'Scene reload must remove old surfaces');
    } finally {
      pickWorld.dispose();
    }
    console.log('PASS: Picking and forward pivot projection use visible surfaces; projection preserves the eye and handles misses and reloads.');

    console.log('--- Edit Viewport Shadow Invalidation ---');
    const shadowDoc = createEmptySceneDoc('ShadowTest');
    const shadowCaster = pickBox('caster', [0, 1, 0]);
    shadowCaster.components.push({ type: 'modelMesh', props: { asset: 'fixture.glb' } });
    shadowDoc.entities.push(shadowCaster);
    let finishModelLoad;
    const pendingModel = new Promise((resolve) => { finishModelLoad = resolve; });
    const shadowWorld = new DojoWorld({ mode: 'edit', modelLoader: () => pendingModel });
    try {
      const loaded = shadowWorld.loadScene(shadowDoc);
      assert.ok(shadowWorld.consumeEditShadowInvalidation(), 'Clearing the world invalidates even before rebuild');
      await loaded;
      assert.ok(shadowWorld.consumeEditShadowInvalidation(), 'Rebuilt scene invalidates after async physics init');
      shadowWorld.editorCamera.orbitByPixels(12, 10);
      shadowWorld.step(1 / 60);
      assert.ok(!shadowWorld.consumeEditShadowInvalidation(), 'View motion does not change light-space depth');

      shadowWorld.applyEntityTransform('caster', { ...shadowCaster.transform, position: [2, 1, 0] });
      assert.ok(shadowWorld.consumeEditShadowInvalidation(), 'Moving a caster invalidates the cache');
      assert.ok(!shadowWorld.consumeEditShadowInvalidation(), 'Invalidation is consumed once');

      const modelAttached = new Promise((resolve) => { shadowWorld.onEntityModelLoaded = resolve; });
      finishModelLoad({ rootObject: new THREE.Group() });
      const attached = await modelAttached;
      assert.equal(attached.id, 'caster');
      assert.ok(shadowWorld.consumeEditShadowInvalidation(), 'Async model attachment invalidates the cache');
    } finally {
      shadowWorld.dispose();
    }
    console.log('PASS: Orbit reuses shadows; rebuild, transforms and async models invalidate them.');

    // --- 3. Script Diagnostics & Fault Sandbox Isolation ---
    console.log('--- 3. Script Diagnostics & Fault Sandbox Isolation ---');
    dojoConsole.clear();
    const missingScript = 'scripts/__verify_missing__.ts';
    const missingRecord = await scriptRegistry.load(missingScript);
    assert.equal(missingRecord.definition, null);
    assert.ok(missingRecord.error);
    const importError = dojoConsole.getEntries().find((e) => e.code === 'SCRIPT_IMPORT_FAILED');
    assert.equal(importError?.level, 'error');
    assert.equal(importError.category, 'script-load');
    assert.equal(importError.scriptPath, missingScript);
    assert.ok(importError.requestUrl.startsWith(`${BASE}assets/${missingScript}?t=`));
    let healthyTicks = 0;
    const faultyScript = defineScript({
      displayName: 'Faulty',
      onUpdate() {
        throw new Error('Intentional test fault');
      },
    });
    const healthyScript = defineScript({
      displayName: 'Healthy',
      onStart({ log }) {
        log.info('Healthy script started');
      },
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
        { type: 'script', id: 's3', enabled: true, script: missingScript, props: {} },
      ],
    });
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
    assert.equal(errorLogs[0].category, 'script-runtime');
    assert.equal(errorLogs[0].code, 'SCRIPT_HOOK_FAILED');
    assert.equal(errorLogs[0].entityId, 'sandbox_actor');
    assert.match(errorLogs[0].stack, /Intentional test fault/);
    const skipped = dojoConsole.getEntries().find((e) => e.code === 'SCRIPT_MOUNT_SKIPPED');
    assert.equal(skipped?.category, 'script-load');
    assert.equal(skipped.level, 'error');
    assert.equal(skipped.scriptPath, missingScript);
    assert.equal(skipped.entityId, 'sandbox_actor');
    assert.ok(dojoConsole.getEntries().some((e) =>
      e.category === 'script-runtime' && e.level === 'info' && e.message === 'Healthy script started'
    ));
    assert.equal(dojoConsole.getErrorCount(), 3, 'Console badge counts load, mount, and runtime errors');
    sandboxWorld.dispose();
    dojoConsole.clear();
    assert.equal(dojoConsole.getErrorCount(), 0);
    console.log('PASS: Categorized script diagnostics recorded; sibling scripts remain isolated.');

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

    // --- 5. Consecutive Multi-PIE Motion Matching & AnimPipeline Isolation Determinism ---
    console.log(
      '--- 5. Multi-PIE State Isolation & Motion Matching Determinism ---',
    );
    const mmDbRelPath = 'motion/PSD_Locomotion.dmm.json';
    const mmDbDoc = JSON.parse(
      fs.readFileSync(path.join(ASSETS_DIR, mmDbRelPath), 'utf8'),
    );
    const mmSchemaDoc = JSON.parse(
      fs.readFileSync(path.join(ASSETS_DIR, mmDbDoc.schemaPath), 'utf8'),
    );
    const compiledSchema = compilePoseSearchSchema(mmSchemaDoc);
    const clipsByAnimPath = new Map();
    for (const entry of mmDbDoc.assets) {
      if (!entry.enabled || !entry.animPath) continue;
      const absAnim = path.join(ASSETS_DIR, entry.animPath);
      const nodeBuf = fs.readFileSync(absAnim);
      const arrBuf = nodeBuf.buffer.slice(
        nodeBuf.byteOffset,
        nodeBuf.byteOffset + nodeBuf.byteLength,
      );
      const danim = decodeDanim(arrBuf);
      clipsByAnimPath.set(
        entry.animPath,
        DojoAnimClip.fromDanimAsset(danim, entry.animPath),
      );
    }
    assert.ok(
      clipsByAnimPath.size >= 5,
      `Expected >= 5 locomotion .danim clips, loaded ${clipsByAnimPath.size}`,
    );

    const bpRaw = JSON.parse(
      fs.readFileSync(
        path.join(ASSETS_DIR, 'motion/ABP_GASP_Locomotion.dabp.json'),
        'utf8',
      ),
    );
    const sharedBlueprintDoc = normalizeAnimBlueprintDoc(
      bpRaw,
      'ABP_GASP_Locomotion',
    );
    const origUnplantRadius = sharedBlueprintDoc.nodes.find(
      (n) => n.type === 'foot_lock',
    )?.params?.unplantRadius;

    // Build read-only Motion Matching bundle once and verify cache signature + invalidation
    const refMannequin = createProceduralMannequin();
    const builtIndex = buildPoseSearchIndex(
      mmDbDoc,
      compiledSchema,
      refMannequin.skeleton,
      clipsByAnimPath,
      mmDbRelPath,
    );
    assert.ok(builtIndex.numPoses > 50, 'Built PoseSearchIndex should have poses');

    const mmCache = new MotionMatchingAssetCache();
    const rawBundle = {
      sourceKind: 'database',
      sourcePath: mmDbRelPath,
      chooserDoc: null,
      indicesByPath: new Map([[mmDbRelPath, builtIndex]]),
      primaryDatabasePath: mmDbRelPath,
      normalizationSets: new Map(),
      totalBuildTimeMs: builtIndex.stats.buildTimeMs,
      downloadTimeMs: 0,
      indexBuildTimeMs: builtIndex.stats.buildTimeMs,
      loadedAnimCount: clipsByAnimPath.size,
      loadedAnimBytes: 0,
      totalPoses: builtIndex.numPoses,
      expectedAnimCount: clipsByAnimPath.size,
      failedDbCount: 0,
      failedSchemaCount: 0,
      failedAnimCount: 0,
    };
    const frozenBundle = mmCache.set(mmDbRelPath, refMannequin.skeleton, rawBundle);
    assert.equal(
      Object.isFrozen(frozenBundle),
      true,
      'Cached MotionMatchingRuntimeBundle must be frozen read-only',
    );

    // Distinct skeleton instance with identical topology must hit cache
    const secondMannequin = createProceduralMannequin();
    assert.equal(
      mmCache.get(mmDbRelPath, secondMannequin.skeleton),
      frozenBundle,
      'Fresh skeleton instance with identical topology must hit read-only MotionMatchingAssetCache',
    );
    // Changing any referenced .danim clip must invalidate the cached bundle
    const evicted = mmCache.invalidateByAssetPaths([
      'animations/locomotion/MM_Run_F_RM.danim',
    ]);
    assert.equal(evicted, 1, 'Referenced clip edit must evict cached MM bundle');
    assert.equal(mmCache.get(mmDbRelPath, secondMannequin.skeleton), null);
    // Re-populate cache for multi-PIE determinism checks
    mmCache.set(mmDbRelPath, refMannequin.skeleton, rawBundle);

    const runHeadlessPiePlayer = async (mode) => {
      const pieWorld = new DojoWorld({
        mode: 'headless',
        prefabLookup,
        scriptResolver: (p) => scriptDefs.get(p) ?? null,
      });
      await pieWorld.loadScene(playgroundDoc);
      const playerEntity = pieWorld.findPrimaryPlayerEntity();
      assert.ok(playerEntity && pieWorld.physics, 'Playground must have player entity');

      const mannequin = createProceduralMannequin();
      const cachedBundle = mmCache.get(mmDbRelPath, mannequin.skeleton);
      assert.ok(cachedBundle, 'Expected 0ms read-only MM cache hit');

      const ccProps = playerEntity.getComponent('characterController')?.props ?? {};
      const cc = new CharacterController(pieWorld.physics, {
        capsuleRadius: Number(ccProps.capsuleRadius ?? 0.32),
        capsuleHalfHeight: Number(ccProps.capsuleHalfHeight ?? 0.58),
        walkSpeed: Number(ccProps.walkSpeed ?? 2.0),
        runSpeed: Number(ccProps.runSpeed ?? 5.0),
        jumpSpeed: Number(ccProps.jumpSpeed ?? 6.8),
      });
      const startPos = playerEntity.transform.getWorldPosition();
      const startQuat = playerEntity.transform.getWorldQuaternion();
      cc.teleport(startPos.x, startPos.y, startPos.z);
      cc.quaternion.copy(startQuat);
      pieWorld.physics.registerColliderEntity(cc.collider, playerEntity.id, false);

      const runtime = new PlayerSimulationRuntime({
        physics: pieWorld.physics,
        characterController: cc,
        skeleton: mannequin.skeleton,
        characterAsset: null,
        ownsCharacterAsset: false,
        mountScene: null,
        playerEntity,
        initialBlueprintDoc: sharedBlueprintDoc,
        initialBlueprintPath: 'motion/ABP_GASP_Locomotion.dabp.json',
        initialMotionBundle: cachedBundle,
        initialMotionAssetPath: mmDbRelPath,
        initialAnimMode: 'motion_matching',
        extractRootMotion: true,
        enableFootIK: true,
        enableFootLock: true,
        rotationMode: 'orient_to_movement',
        walkSpeed: Number(ccProps.walkSpeed ?? 2.0),
        runSpeed: Number(ccProps.runSpeed ?? 5.0),
        sprintSpeed: Number(ccProps.sprintSpeed ?? 7.0),
      });

      const moveDir = new THREE.Vector3();
      const triggerScratch = [];
      const trace = [];
      let sawAirborne = false;

      const totalFrames = mode === 'chaos' ? 75 : 90;
      for (let f = 0; f < totalFrames; f++) {
        let inputMag = 0;
        let sprint = false;
        let walk = false;
        let crouch = false;
        let rotMode = 'orient_to_movement';
        let camYaw = Math.PI;

        if (mode === 'chaos') {
          // Wild polluting run: crouch, strafe, 180-deg pivot, sprint, mutate FootLock, abort mid-air!
          if (f === 10) runtime.setFootLockParams({ unplantRadius: 0.99 });
          if (f === 12) runtime.isCrouching = true;
          if (f < 25) {
            moveDir.set(0, 0, 1);
            inputMag = 1;
            sprint = true;
          } else if (f < 48) {
            moveDir.set(0, 0, -1); // 180-deg pivot reversal
            inputMag = 1;
            rotMode = 'strafe';
            camYaw = Math.PI + 0.6;
          } else {
            moveDir.set(0.7, 0, -0.7).normalize();
            inputMag = 1;
            sprint = true;
            crouch = true;
          }
          if (f === 68) runtime.requestJump(); // leave mid-air at frame 74!
        } else {
          // Clean deterministic locomotion + turn + jump + land + brake benchmark
          if (f < 15) {
            moveDir.set(0, 0, 0);
            inputMag = 0;
          } else if (f < 45) {
            moveDir.set(0, 0, 1);
            inputMag = 1;
          } else if (f < 65) {
            moveDir.set(0.70710678, 0, 0.70710678);
            inputMag = 1;
            sprint = true;
            camYaw = Math.PI - 0.35;
          } else if (f < 78) {
            moveDir.set(0, 0, 1);
            inputMag = 1;
          } else {
            moveDir.set(0, 0, 0);
            inputMag = 0;
          }
          if (f === 52) runtime.requestJump();
        }

        triggerScratch.length = 0;
        pieWorld.prePhysicsStep(dt);
        runtime.step(
          {
            simDt: dt,
            moveInputDir: moveDir,
            inputMagnitude: inputMag,
            cameraYawRad: camYaw,
            effectiveRotationMode: rotMode,
            analogGait: null,
            rawSprintHeld: sprint,
            rawWalkHeld: walk,
            rawCrouchHeld: crouch,
          },
          triggerScratch,
        );
        pieWorld.postPhysicsStep(dt, triggerScratch);

        if (!cc.isGrounded) sawAirborne = true;

        const mmSnap = runtime.motionMatcher.getDebugSnapshot(true);
        const bpSnap = runtime.animPipeline.getDebugSnapshot(runtime.animEvalCtx);
        trace.push({
          frame: f,
          px: cc.position.x,
          py: cc.position.y,
          pz: cc.position.z,
          qx: cc.quaternion.x,
          qy: cc.quaternion.y,
          qz: cc.quaternion.z,
          qw: cc.quaternion.w,
          vx: cc.velocity.x,
          vy: cc.velocity.y,
          vz: cc.velocity.z,
          grounded: cc.isGrounded,
          mmActive: mmSnap.active,
          clip: mmSnap.currentClipName,
          poseIdx: mmSnap.currentPoseIdx,
          clipTime: mmSnap.currentTime,
          jumps: mmSnap.jumpCount,
          cost: mmSnap.totalCost,
          pelvisY: bpSnap.pelvisOffsetY,
          footL: bpSnap.leftFoot.state,
          footR: bpSnap.rightFoot.state,
          unplantRadius: bpSnap.footLockParams.unplantRadius,
        });
      }

      runtime.dispose();
      pieWorld.dispose();
      return { trace, sawAirborne };
    };

    const run1 = await runHeadlessPiePlayer('clean');
    const chaosRun = await runHeadlessPiePlayer('chaos');
    const run2 = await runHeadlessPiePlayer('clean');

    const last1 = run1.trace[run1.trace.length - 1];
    const distMoved = Math.hypot(last1.px, last1.pz);
    assert.ok(
      distMoved > 1.5,
      `Expected player to locomote > 1.5m in PIE Run #1, moved ${distMoved.toFixed(3)}m`,
    );
    assert.equal(run1.sawAirborne, true, 'Expected jump to make player airborne');
    assert.equal(
      chaosRun.trace[chaosRun.trace.length - 1].grounded,
      false,
      'Chaos polluter run should intentionally abort mid-air',
    );
    assert.equal(
      last1.mmActive,
      true,
      'Motion Matching must stay active throughout PIE',
    );
    assert.ok(last1.poseIdx >= 0, 'Motion Matching must select valid poses');

    // Assert ZERO drift across EVERY frame between Cold Run #1 and Post-Chaos Run #2
    assert.equal(run1.trace.length, run2.trace.length);
    for (let i = 0; i < run1.trace.length; i++) {
      const a = run1.trace[i];
      const b = run2.trace[i];
      assert.deepEqual(
        b,
        a,
        `Cross-PIE state leak detected at frame ${i}:\nRun #1: ${JSON.stringify(a)}\nRun #2: ${JSON.stringify(b)}`,
      );
    }
    assert.equal(
      run2.trace[0].unplantRadius,
      origUnplantRadius,
      'Mutating FootLock params in Chaos Run must never mutate cached AnimBlueprintDoc',
    );
    console.log(
      `PASS: Consecutive PIE runs (Run #1 -> Chaos Mid-Air Abort -> Run #2) matched bit-for-bit across all ${run1.trace.length} frames (moved ${distMoved.toFixed(2)}m, final clip "${last1.clip}" #${last1.poseIdx}, ${last1.jumps} MM transitions).`,
    );

    // ==================== 6. VFX Asset Validation, Headless Determinism & PIE Isolation ====================
    const {
      normalizeVfxDoc,
      validateVfxDoc,
      getKnownVfxModuleSets,
      getKnownProceduralVfxLayerTypes,
      listBuiltinVfxUris,
      dojoVfxAssetCache,
      VfxWorldRuntime,
    } = await vite.ssrLoadModule('/src/engine/vfx/index.ts');

    const vfxFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.dvfx.json'),
    );
    console.log(`--- 6. VFX Validation & Headless Determinism (${vfxFiles.length} vfx assets) ---`);
    assert.ok(vfxFiles.length >= 4, `Expected at least 4 sample .dvfx.json assets, found ${vfxFiles.length}`);

    const knownMods = getKnownVfxModuleSets();
    const knownProc = getKnownProceduralVfxLayerTypes();
    const builtinUris = listBuiltinVfxUris().all;
    const loadedVfxDocs = new Map();

    for (const relVfx of vfxFiles) {
      const rawText = fs.readFileSync(path.join(ASSETS_DIR, relVfx), 'utf8');
      const parsed = JSON.parse(rawText);
      const issues = validateVfxDoc(parsed, {
        initTypes: knownMods.initTypes,
        updateTypes: knownMods.updateTypes,
        proceduralTypes: knownProc,
        builtinUris,
      });
      const errors = issues.filter((it) => it.severity === 'error');
      assert.equal(
        errors.length,
        0,
        `VFX validation failed for "${relVfx}":\n${errors.map((e) => `  ${e.path}: ${e.message}`).join('\n')}`,
      );

      // Verify any non-builtin external asset references exist on disk
      const checkRef = (uri, label) => {
        if (typeof uri === 'string' && uri.trim() && !uri.startsWith('builtin://')) {
          assert.ok(assetExists(uri), `VFX "${relVfx}" references missing file ${label}="${uri}"`);
        }
      };
      for (const layer of parsed.layers ?? []) {
        if (layer.kind === 'mesh') checkRef(layer.mesh, 'mesh');
        const mat = layer.kind === 'particles' ? layer.render?.material : layer.material;
        if (mat) {
          checkRef(mat.mainTex, 'mainTex');
          checkRef(mat.maskTex, 'maskTex');
          checkRef(mat.dissolveTex, 'dissolveTex');
          checkRef(mat.distortionTex, 'distortionTex');
        }
      }
      loadedVfxDocs.set(relVfx, normalizeVfxDoc(parsed));
    }

    // Deterministic headless simulation & clean disposal check across consecutive runs
    const runVfxDeterminism = (vfxPath) => {
      const doc = loadedVfxDocs.get(vfxPath);
      assert.ok(doc, `Missing expected sample VFX "${vfxPath}"`);
      const rt = new VfxWorldRuntime(null, true);
      const handle = rt.spawnFromDoc(doc, vfxPath, { seed: 4242, loop: false, autoDestroy: false });
      const inst = rt.getInstance(handle.id);
      assert.ok(inst, 'VfxWorldRuntime must expose spawned VfxInstance');
      inst.seek(0.24, null);
      const midState = inst.getDeterministicState();
      for (let f = 0; f < 30; f++) {
        rt.update(1 / 60, null);
      }
      const endState = inst.getDeterministicState();
      rt.dispose();
      assert.equal(rt.activeCount, 0, 'VfxWorldRuntime.dispose() must clear all active instances');
      return { midState, endState };
    };

    const fireSlashPath = 'vfx/VFX_FireSlash.dvfx.json';
    const vfxRunA = runVfxDeterminism(fireSlashPath);
    const vfxRunB = runVfxDeterminism(fireSlashPath);
    assert.ok(vfxRunA.midState.activeParticles > 0, 'VFX_FireSlash must spawn active sparks at t=0.24s');
    assert.deepEqual(vfxRunB, vfxRunA, 'Headless VFX simulation must be bit-for-bit deterministic');

    const ribbonRunA = runVfxDeterminism('vfx/VFX_SwordTrail.dvfx.json');
    const ribbonRunB = runVfxDeterminism('vfx/VFX_SwordTrail.dvfx.json');
    assert.deepEqual(ribbonRunB, ribbonRunA, 'Headless Ribbon VFX simulation must be bit-for-bit deterministic');
    console.log(
      `PASS: All ${vfxFiles.length} VFX assets valid; headless particle & ribbon simulation matched bit-for-bit (mid sparks=${vfxRunA.midState.activeParticles}, digest=${vfxRunA.midState.particleDigest}).`,
    );

    console.log('--- DragonKick Billboard Orientation at 0.25x ---');
    const dragonKickPath = 'vfx/VFX_DragonKick_Trail.dvfx.json';
    const dragonKickDoc = structuredClone(loadedVfxDocs.get(dragonKickPath));
    const flameLayer = dragonKickDoc.layers.find((layer) => layer.id === 'flames');
    const rotation = flameLayer.init.find((module) => module.type === 'rotation');
    // An unused material channel tags each card so the test can follow it through swap-removal.
    flameLayer.init.push({ type: 'customData1', w: { range: [0, 1] } });
    const dragonKickRt = new VfxWorldRuntime(null);
    try {
      const handle = dragonKickRt.spawnFromDoc(dragonKickDoc, dragonKickPath, {
        seed: 1337, playbackSpeed: 0.25, loop: false,
      });
      const inst = dragonKickRt.getInstance(handle.id);
      inst.enablePreviewKickArc(true);
      const flames = inst.group.getObjectByName('VfxParticles:flames');
      assert.ok(flames?.isInstancedMesh);
      const cameraParent = new THREE.Group();
      cameraParent.rotation.y = 0.4;
      const camera = new THREE.PerspectiveCamera();
      camera.rotation.set(-0.8, 0.25, 0.1);
      cameraParent.add(camera);
      const zAxis = new THREE.Vector3(0, 0, 1);
      const cameraNormal = zAxis.clone().applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()));

      const maxSpin = Math.max(...rotation.angularVelDeg.range.map(Math.abs));
      const dt = 1 / 60;
      const maxStepDeg = maxSpin * dt * 0.25 + 0.002;
      const instanceMatrix = new THREE.Matrix4();
      const position = new THREE.Vector3();
      const scale = new THREE.Vector3();
      const worldQuat = new THREE.Quaternion();
      const normal = new THREE.Vector3();
      const tag = flames.geometry.getAttribute('aCustom1');
      let previous = new Map();
      let sawMovedSlot = false;
      let worstStepDeg = 0;
      let worstFacingError = 0;
      for (let frame = 0; frame < 160; frame++) {
        dragonKickRt.update(dt, camera);
        const current = new Map();
        for (let i = 0; i < flames.count; i++) {
          const id = tag.getW(i);
          flames.getMatrixAt(i, instanceMatrix);
          instanceMatrix.decompose(position, worldQuat, scale);
          worldQuat.premultiply(inst.group.quaternion).normalize();
          worstFacingError = Math.max(worstFacingError,
            normal.copy(zAxis).applyQuaternion(worldQuat).distanceTo(cameraNormal));
          const last = previous.get(id);
          if (last) {
            sawMovedSlot ||= last.index !== i;
            worstStepDeg = Math.max(worstStepDeg, worldQuat.angleTo(last.quat) * 180 / Math.PI);
          }
          current.set(id, { index: i, quat: worldQuat.clone() });
        }
        previous = current;
      }
      assert.ok(sawMovedSlot, 'The test must cover surviving fire cards moved by swap-removal');
      assert.ok(worstStepDeg <= maxStepDeg,
        `Billboard roll jumped ${worstStepDeg.toFixed(3)}° in a 0.25x frame (limit ${maxStepDeg.toFixed(3)}°)`);
      assert.ok(worstFacingError < 1e-5, 'Flame cards must face the camera in world space');
      console.log(`PASS: DragonKick flame cards face the camera; largest step ${worstStepDeg.toFixed(3)}° at 0.25x.`);
    } finally {
      dragonKickRt.dispose();
    }

    console.log('--- Edit Viewport VFX Picking ---');
    const slashDoc = loadedVfxDocs.get(fireSlashPath);
    dojoVfxAssetCache.prime(fireSlashPath, slashDoc);
    const vfxPickDoc = createEmptySceneDoc('VfxPickingTest');
    const backdrop = pickBox('backdrop', [0, 0, 0]);
    backdrop.components[0].props.size = [12, 8, 0.4];
    const container = { ...pickBox('container', [0, 0, 0]), components: [] };
    const vfxEntity = (id, position, props, enabled = true) => ({
      ...pickBox(id, position, container.id),
      components: [{ type: 'vfxPlayer', props: { vfx: fireSlashPath, ...props }, enabled }],
    });
    vfxPickDoc.entities = [
      backdrop, container,
      vfxEntity('slash', [0, 0, 2.5], { loop: false }),
      vfxEntity('no_preview', [2, 0, 2.5], { previewInEdit: false }),
      vfxEntity('disabled_component', [-2, 0, 2.5], {}, false),
    ];
    const vfxPickWorld = new DojoWorld({ mode: 'edit' });
    try {
      await vfxPickWorld.loadScene(vfxPickDoc);
      const camera = vfxPickWorld.activeCamera;
      camera.position.set(0, 0.8, 8);
      camera.lookAt(0, 0.8, 0);
      camera.updateWorldMatrix(true, false);
      const instance = vfxPickWorld.vfx.getInstance(1);
      assert.ok(instance, 'Component must start a preview in the edit world');
      instance.seek(0.08, camera);
      const arc = instance.group.getObjectByName('VfxMesh:slash_arc_main');
      assert.ok(arc?.visible);
      arc.updateWorldMatrix(true, false);
      const vertices = arc.geometry.getAttribute('position');
      const indices = arc.geometry.index;
      const triangle = Math.floor(indices.count / 6) * 3;
      const arcNdc = new THREE.Vector3();
      for (let i = 0; i < 3; i++) {
        arcNdc.add(new THREE.Vector3().fromBufferAttribute(vertices, indices.getX(triangle + i)));
      }
      arcNdc.multiplyScalar(1 / 3).applyMatrix4(arc.matrixWorld).project(camera);
      assert.equal(vfxPickWorld.pickEntityAtNdc(arcNdc.x, arcNdc.y)?.id, 'slash');
      assert.deepEqual(vfxPickWorld.pickEntitiesAtNdc(arcNdc.x, arcNdc.y).map((e) => e.id), ['slash', 'backdrop']);
      assert.ok(Math.abs(vfxPickWorld.raycastWorldDropPoint(arcNdc.x, arcNdc.y).z - 0.2) < 1e-6,
        'VFX geometry cannot act as a drop surface');

      instance.seek(1.1, camera);
      assert.ok(!instance.isAlive);
      assert.equal(vfxPickWorld.pickEntityAtNdc(arcNdc.x, arcNdc.y)?.id, 'backdrop');
      const marker = new THREE.Vector3(0, 0.23, 2.5).project(camera);
      const noPreview = new THREE.Vector3(2, 0.23, 2.5).project(camera);
      const disabledComponent = new THREE.Vector3(-2, 0.23, 2.5).project(camera);
      assert.equal(vfxPickWorld.pickEntityAtNdc(marker.x, marker.y)?.id, 'slash', 'Finished effect remains selectable');
      assert.equal(vfxPickWorld.pickEntityAtNdc(noPreview.x, noPreview.y)?.id, 'no_preview');
      assert.equal(vfxPickWorld.pickEntityAtNdc(disabledComponent.x, disabledComponent.y)?.id, 'backdrop');
      assert.ok(Math.abs(vfxPickWorld.raycastWorldDropPoint(marker.x, marker.y).z - 0.2) < 1e-6,
        'The selection marker cannot act as a drop surface');

      instance.seek(0.08, camera);
      vfxPickWorld.getEntity('container').setEnabled(false);
      assert.equal(vfxPickWorld.pickEntityAtNdc(arcNdc.x, arcNdc.y)?.id, 'backdrop');
      assert.equal(vfxPickWorld.pickEntityAtNdc(marker.x, marker.y)?.id, 'backdrop');
      await vfxPickWorld.loadScene({ ...createEmptySceneDoc('NoEffects'), entities: [] });
      assert.deepEqual(vfxPickWorld.pickEntitiesAtNdc(marker.x, marker.y).map((e) => e.id), []);
    } finally {
      vfxPickWorld.dispose();
      dojoVfxAssetCache.invalidate(fireSlashPath);
    }
    console.log('PASS: Scene VFX mesh and idle markers select their owner without becoming drop surfaces.');

    console.log('\nALL SCENE / PREFAB / SCRIPT / VFX VERIFICATION CHECKS PASSED!');
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
