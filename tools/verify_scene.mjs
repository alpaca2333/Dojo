/**
 * Dojo Scene / Prefab / Script / VFX Static Validator & Native Deterministic Verification Suite.
 *
 * Verifies:
 *  1. Gameplay script routes work under a Vite base path, and browser PIE scripts dispatch triggers and reset on Stop.
 *  2. Structural validity, asset reference integrity, and `dojo/script` v2 isolation for every
 *     `.dscene.json`, `.dprefab.json`, `.ts` script, and `.dvfx.json` asset.
 *  3. CommandBus + SceneCommandHistory Undo/Redo, including per-instance prefab property overrides.
 *  4. Native Rust single-kernel `dojo-cli verify` suite: headless physics, CharacterController,
 *     multi-PIE determinism, embedded QuickJS-NG real TS scripts, Motion Matching, and VFX determinism.
 *
 * Usage: npm run verify:scene
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

function withCargoPath(env = process.env) {
  const cargoBin = env.HOME ? path.join(env.HOME, '.cargo', 'bin') : '';
  const currentPath = env.PATH ?? '';
  const nextPath = cargoBin
    ? `${cargoBin}${path.delimiter}${currentPath}`
    : currentPath;
  return { ...env, PATH: nextPath };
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

async function verifyBrowserPieScripts(vite, entities) {
  const { BrowserPieScripts } = await vite.ssrLoadModule('/src/engine/runtime/BrowserPieScripts.ts');
  const doorId = 'demo_sliding_gate/door_panel';
  const triggerEntityId = 'demo_sliding_gate/trigger_zone';
  const otherEntityId = 'player_spawn';
  const door = entities.find((entity) => entity.id === doorId);
  const baseY = door.transform.position[1];
  const outputs = new Map();
  const makeHost = () => new BrowserPieScripts(entities, (batch) => {
    for (const { entityId, transform } of batch) outputs.set(entityId, structuredClone(transform));
  });
  let elapsedTime = 0;
  const step = (host, entered, actorId = otherEntityId) => host.step({
    type: 'PieScriptStep', runId: 1, dt: 1 / 60, elapsedTime: elapsedTime += 1 / 60,
    moveAxisX: 0, moveAxisY: 0, keysDownMask: 0, keysPressedMask: 0, player: null,
    triggers: entered === undefined ? [] : [{ entered, triggerEntityId, otherEntityId: actorId }],
  });

  const first = makeHost();
  await first.start();
  step(first);
  assert.ok(outputs.get('demo_beacon')?.rotation.some((v) => v !== 0), 'Rotator.ts must run even without a trigger');
  assert.ok(!outputs.has(doorId), 'A stationary door must not submit a transform');
  // Door panel overlapping its own trigger zone must not open itself
  step(first, true, doorId);
  for (let i = 0; i < 15; i++) step(first);
  assert.ok(!outputs.has(doorId), 'SlidingDoor.ts must ignore onTriggerEnter from itself');
  // Player enters -> door opens; door exiting its own trigger zone must not close or oscillate it
  step(first, true, otherEntityId);
  for (let i = 0; i < 30; i++) step(first);
  step(first, false, doorId);
  for (let i = 0; i < 60; i++) step(first);
  assert.ok(outputs.get(doorId).position[1] > baseY + 2.5, 'SlidingDoor.ts must open fully and ignore self exit');
  // Second occupant enters -> first exits -> door stays open until all occupants exit
  step(first, true, 'npc_companion');
  step(first, false, otherEntityId);
  for (let i = 0; i < 30; i++) step(first);
  assert.ok(outputs.get(doorId).position[1] > baseY + 2.5, 'SlidingDoor.ts must stay open while another occupant remains');
  step(first, false, 'npc_companion');
  // Door re-entering its own trigger zone while closing must not reopen it
  for (let i = 0; i < 20; i++) step(first);
  step(first, true, doorId);
  for (let i = 0; i < 90; i++) step(first);
  assert.ok(Math.abs(outputs.get(doorId).position[1] - baseY) < 0.05, 'SlidingDoor.ts must close cleanly on exit');
  assert.equal(door.transform.position[1], baseY, 'PIE must not mutate the edit document');
  first.dispose();

  outputs.clear();
  const stoppedDuringLoad = makeHost();
  const loading = stoppedDuringLoad.start();
  stoppedDuringLoad.dispose();
  await loading;
  step(stoppedDuringLoad, true);
  assert.equal(outputs.size, 0, 'Stop must cancel late mounting and further writes');

  const second = makeHost();
  elapsedTime = 0;
  await second.start();
  step(second);
  assert.ok(!outputs.has(doorId), 'A new PIE run must start with the door closed');
  step(second, true);
  assert.ok(outputs.get(doorId).position[1] > baseY, 'A new PIE run must register fresh trigger listeners');
  second.dispose();
  console.log('PASS: Browser PIE runs Rotator.ts and opens/closes SlidingDoor.ts with no state carried across Stop.');
}

async function verifyHealthAndHitDetectionBrowserPie(vite) {
  const { BrowserPieScripts } = await vite.ssrLoadModule('/src/engine/runtime/BrowserPieScripts.ts');
  const { createDefaultTransform } = await vite.ssrLoadModule('/src/engine/scene/SceneTypes.ts');
  const { applyDamage, healEntity, queryHealth, reviveEntity } = await vite.ssrLoadModule('/assets/scripts/Health.ts');

  const entities = [
    {
      id: 'hero',
      name: 'Hero',
      parentId: null,
      enabled: true,
      tags: ['player'],
      transform: createDefaultTransform(),
      components: [
        {
          type: 'script',
          enabled: true,
          script: 'scripts/Health.ts',
          props: { maxHealth: 100, armor: 5, invulnerableDuration: 0.2, team: 'player', disableOnDeath: true },
        },
      ],
    },
    {
      id: 'lava_zone',
      name: 'Lava Zone',
      parentId: null,
      enabled: true,
      tags: ['hazard'],
      transform: createDefaultTransform(),
      components: [
        {
          type: 'script',
          enabled: true,
          script: 'scripts/DamageZone.ts',
          props: { damage: 30, team: 'hazard', tickInterval: 0.25, requiredTag: 'player', overlapRadius: 2.0 },
        },
      ],
    },
  ];

  const enabledWrites = [];
  const queryCalls = [];
  const makeHost = () =>
    new BrowserPieScripts(
      entities,
      () => {},
      {
        writeEnabled: (changes) => enabledWrites.push(...changes),
        queryPhysics: (req) => {
          queryCalls.push(req);
          if (req.op === 'overlap') {
            return {
              hits: [
                {
                  entityId: 'hero',
                  distance: 0.5,
                  point: { x: 0, y: 1, z: 0 },
                  normal: { x: 0, y: 1, z: 0 },
                  isTrigger: false,
                },
              ],
            };
          }
          return { hits: [] };
        },
      },
    );

  const host = makeHost();
  await host.start();

  const heroApi = host.runner.wrapEntity(host.byId.get('hero'));
  assert.equal(queryHealth(heroApi)?.current, 100);

  // Armor 5 reduces 30 raw -> 25 dealt, leaving 75 HP and triggering 0.2s i-frames.
  let elapsed = 0;
  const step = () =>
    host.step({
      type: 'PieScriptStep',
      runId: 1,
      dt: 1 / 60,
      elapsedTime: (elapsed += 1 / 60),
      moveAxisX: 0,
      moveAxisY: 0,
      keysDownMask: 0,
      keysPressedMask: 0,
      player: null,
      triggers: [],
    });

  step();
  assert.ok(queryCalls.some((q) => q.op === 'overlap'), 'DamageZone must query world.physics.overlapSphere');
  assert.equal(queryHealth(heroApi)?.current, 75, 'First hit: 30 - 5 armor = 25 damage');

  // Immediate friendly-fire hit is blocked; heal restores health up to maxHealth.
  const ff = applyDamage(heroApi, { amount: 50, team: 'player', ignoreInvulnerability: true });
  assert.equal(ff.applied, false);
  assert.equal(ff.blockedReason, 'friendly_fire');

  const healed = healEntity(heroApi, 15);
  assert.equal(healed.amountHealed, 15);
  assert.equal(queryHealth(heroApi)?.current, 90);

  // Step 1 second of periodic lava ticks -> kills hero and triggers disableOnDeath.
  for (let i = 0; i < 65; i++) step();
  assert.equal(queryHealth(heroApi)?.isDead, true);
  assert.equal(queryHealth(heroApi)?.current, 0);
  assert.ok(
    enabledWrites.some((c) => c.entityId === 'hero' && c.enabled === false),
    'disableOnDeath must flush entity.setEnabled(false) to runtime',
  );

  // Revive re-enables hero cleanly.
  assert.equal(reviveEntity(heroApi), true);
  assert.equal(queryHealth(heroApi)?.isDead, false);
  assert.equal(queryHealth(heroApi)?.current, 100);
  host.dispose();

  // New PIE run must start fresh at 100 HP.
  const host2 = makeHost();
  await host2.start();
  const hero2Api = host2.runner.wrapEntity(host2.byId.get('hero'));
  assert.equal(queryHealth(hero2Api)?.current, 100);
  assert.equal(queryHealth(hero2Api)?.isDead, false);
  host2.dispose();
  console.log('PASS: Browser PIE Health.ts + DamageZone.ts + hit detection queries verified.');
}

async function verifyPieMotionSourceAfterPrefabReload(vite, sceneDoc, prefabLookup) {
  const { DojoEngine } = await vite.ssrLoadModule('/src/engine/DojoEngine.ts');
  const { dojoAssetManager } = await vite.ssrLoadModule('/src/engine/assets/DojoAssetManager.ts');
  const { PieScriptCoordinator } = await vite.ssrLoadModule('/src/engine/runtime/BrowserPieScripts.ts');
  const commands = [];
  const motionSources = [];
  const registrations = [];
  const kernel = { onEvent: () => () => {}, sendCommand: (command) => commands.push(command) };
  const session = { doc: sceneDoc, playState: 'edit', pieElapsedTime: 0 };
  const engine = Object.assign(Object.create(DojoEngine.prototype), {
    sceneSessions: new Map([['schoolgirl', session]]),
    pieScripts: new PieScriptCoordinator(kernel),
    ensureScenePrefabsRegistered: () => new Promise((resolve) => registrations.push(resolve)),
    motionLoader: { ensurePieMotionSource: (source) => motionSources.push(source) },
    assetBridge: { loadScene: () => {} },
    kernel,
    rebuildAndNotifySnapshot: () => {},
  });
  const getCachedPrefabDoc = dojoAssetManager.getCachedPrefabDoc;
  try {
    dojoAssetManager.getCachedPrefabDoc = () => null; // Simulate a file watcher eviction.
    const cancelled = engine.enterPlayMode('schoolgirl');
    engine.exitPlayMode('schoolgirl');
    const started = engine.enterPlayMode('schoolgirl');
    registrations.shift()();
    await cancelled;
    assert.deepEqual(motionSources, [], 'A stopped run must not start loading motion assets');
    assert.ok(!commands.some((command) => command.type === 'EnterPlayMode'));
    dojoAssetManager.getCachedPrefabDoc = prefabLookup;
    registrations.shift()();
    await started;
    assert.deepEqual(motionSources, ['motion/ABP_SchoolGirl_EmptyHand.dabp.json']);
    assert.equal(commands.filter((command) => command.type === 'EnterPlayMode').length, 1);
  } finally {
    dojoAssetManager.getCachedPrefabDoc = getCachedPrefabDoc;
    engine.pieScripts.dispose();
  }
  console.log('PASS: PIE resolves the motion source after a cold prefab lookup and ignores cancelled runs.');
}

async function verifySchoolGirlAbilitiesBrowserPie(vite, schoolGirlEntities) {
  const { BrowserPieScripts } = await vite.ssrLoadModule('/src/engine/runtime/BrowserPieScripts.ts');
  const { queryHealth, applyDamage, reviveEntity } = await vite.ssrLoadModule('/assets/scripts/Health.ts');
  const { decodeDanim } = await vite.ssrLoadModule('/src/engine/anim/DanimFormat.ts');
  const readDanim = (rel) => decodeDanim(new Uint8Array(fs.readFileSync(path.join(ASSETS_DIR, rel))));
  const abilitiesTable = JSON.parse(
    fs.readFileSync(path.join(ASSETS_DIR, 'data/SchoolGirlAbilities.dtable.json'), 'utf8'),
  );

  const shakesTable = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, 'data/CameraShakes.dtable.json'), 'utf8'));
  const sentCommands = [];
  const shakeCommands = () => sentCommands.filter(c => c.type === 'PlayPieCameraShake');
  const impactQueries = [];
  const aoeSphereQueries = [];
  const sweepQueries = [];
  const stagedDamageNumbers = [];
  const makeHost = (commandSink = sentCommands) => {
    const host = new BrowserPieScripts(schoolGirlEntities, () => {}, {
      runId: 99,
      sendCommand: (cmd) => commandSink.push(cmd),
      stageDamageNumber: (runId, value, x, y, z, colorRgba, outlineRgba, scale, flags, durationSec) => {
        stagedDamageNumbers.push({ runId, value, x, y, z, colorRgba, outlineRgba, scale, flags, durationSec });
      },
      queryPhysics: (req) => {
        if (req.op === 'overlap' || req.op === 'shapeCastAll') {
          const dummy = host.byId.get('schoolgirl_npc_a');
          if (req.op === 'shapeCastAll') {
            sweepQueries.push(req);
          } else if (
            req.filter?.excludeTags?.includes('ground') &&
            !(req.shape.kind === 'sphere' && req.shape.radius > 1)
          ) {
            impactQueries.push(req); // Skip the larger QiBurst splash, not part of the melee profiles.
          } else if (req.shape.kind === 'sphere' && req.shape.radius > 1) {
            aoeSphereQueries.push(req);
          }
          const exclude = new Set(req.filter?.excludeEntityIds ?? []);
          if (dummy && dummy.enabled && !exclude.has(dummy.id)) {
            return {
              hits: [{
                entityId: dummy.id,
                distance: 1.0,
                point: { x: dummy.position[0], y: dummy.position[1], z: dummy.position[2] },
                normal: { x: 0, y: 0, z: -1 },
                isTrigger: false,
              }],
            };
          }
        }
        return { hits: [] };
      },
    });
    host.dataStore.setTable('data/SchoolGirlAbilities.dtable.json', abilitiesTable);
    host.dataStore.setTable('data/CameraShakes.dtable.json', shakesTable);
    return host;
  };

  const host = makeHost();
  await host.start();
  const playerRec = host.byId.get('player_spawn');
  const dummyRec = host.byId.get('schoolgirl_npc_a');
  assert.ok(playerRec && dummyRec, 'SchoolGirl_Locomotion must contain player and SchoolGirl NPC');
  for (const suffix of ['a', 'b', 'c']) {
    const npc = host.byId.get(`schoolgirl_npc_${suffix}`);
    assert.ok(npc?.tags.includes('enemy') && npc.components.some((c) => c.type === 'collider'));
    assert.equal(queryHealth(host.runner.wrapEntity(npc)).current, 120);
    assert.ok(sentCommands.some((c) => c.type === 'SetPieHealthBar' && c.entityId === npc.id && c.fraction === 1));
  }
  const playerApi = host.runner.wrapEntity(playerRec);
  const dummyApi = host.runner.wrapEntity(dummyRec);

  const activated = [];
  playerApi.on('onSkillActivated', (ev) => activated.push(ev.rowName));

  let t = 0;
  let activeAction = null;
  let cancelledComboTime = 0;
  let sampleWindows = () => ({});
  let sampleHitboxes = () => [];
  let impactPoints = [];
  const tick = (dt = 1 / 60, dynPos = null, playbackDt = dt) => {
    t += dt;
    if (activeAction) activeAction.hitDetections = [];
    if (activeAction?.active) {
      const prev = activeAction.time;
      activeAction.time = Math.min(prev + playbackDt, activeAction.duration);
      activeAction.hitDetections = impactPoints.filter((p) => prev < p.time && p.time <= activeAction.time)
        .map((p) => p.profileIndex);
      if (activeAction.time >= activeAction.duration) {
        activeAction.active = false;
        activeAction.finished = true;
      }
      activeAction.windows = activeAction.active ? sampleWindows(activeAction.time) : {};
      activeAction.hitboxWindows = activeAction.active ? sampleHitboxes(activeAction.time) : [];
    } else if (activeAction?.moveCancelComboOpen) {
      cancelledComboTime += playbackDt;
      const windows = sampleWindows(cancelledComboTime);
      activeAction.moveCancelComboOpen = cancelledComboTime < activeAction.duration &&
        windows.allowNextAttackStage === true && !windows.disableAttack;
    }
    const dynamicEntities = dynPos
      ? [{
          entityId: '__black_hole_1',
          transform: { position: dynPos, rotation: [0, 0, 0], scale: [1, 1, 1] },
        }]
      : [];
    host.step({
      type: 'PieScriptStep',
      runId: 99,
      dt,
      elapsedTime: t,
      moveAxisX: 0,
      moveAxisY: 0,
      keysDownMask: 0,
      keysPressedMask: 0,
      player: {
        entityId: 'player_spawn',
        transform: { position: [-1, 0, 2], rotation: [0, 90, 0], scale: [1, 1, 1] },
      },
      triggers: [],
      // Aim is deliberately NOT aligned with the actual +X facing.
      aimWorldPos: [dummyRec.position[0], 0, dummyRec.position[2] + 1],
      cameraYaw: Math.PI,
      actionState: activeAction ? { ...activeAction } : null,
      dynamicEntities,
    });
  };
  const trackLatestAction = (dur = 1.0) => {
    const plays = sentCommands.filter((c) => c.type === 'PlayPiePlayerAction');
    const last = plays[plays.length - 1];
    if (last) {
      activeAction = {
        actionId: last.actionId, time: 0, duration: dur, active: true, finished: false, hitboxWindows: [],
      };
      const { doc } = readDanim(last.clipPath);
      impactPoints = doc.notifies.filter((n) => n.type === 'HitDetection').flatMap((n) => {
        if (!last.segments?.length) return [{ time: n.time, ...n.payload }];
        let elapsed = 0;
        for (const seg of last.segments) {
          const end = Math.min(seg.endTime, doc.duration);
          if (n.time >= seg.startTime && n.time <= end) {
            return [{ time: elapsed + (n.time - seg.startTime) / seg.playRate, ...n.payload }];
          }
          elapsed += (end - seg.startTime) / seg.playRate;
        }
        return [];
      });
      // Fake the kernel step's windows from the authored source-clip intervals (not TS ability timings).
      const toClipTime = (time) => {
        let clipTime = time;
        for (const seg of last.segments ?? []) {
          const end = Math.min(seg.endTime, doc.duration);
          const span = (end - seg.startTime) / seg.playRate;
          clipTime = seg.startTime + Math.min(time, span) * seg.playRate;
          if (time <= span) break;
          time -= span;
        }
        return clipTime;
      };
      sampleWindows = (time) => {
        const clipTime = toClipTime(time);
        const flags = {};
        for (const w of doc.notifyStates) {
          if (clipTime < w.startTime || clipTime >= w.startTime + w.duration) continue;
          if (w.type === 'DisableInputs') {
            for (const type of w.payload.inputTypes) {
              for (const k of type === 'All' ? ['Move', 'Attack', 'Skills'] : [type]) flags[`disable${k}`] = true;
            }
          } else {
            flags[w.type[0].toLowerCase() + w.type.slice(1)] = true;
          }
        }
        return flags;
      };
      // Fake kernel HitboxWindow sampling: bone-attached sphere moving along the kick arc.
      sampleHitboxes = (time) => {
        const clipTime = toClipTime(time);
        const windows = [];
        for (const w of doc.notifyStates) {
          if (w.type !== 'HitboxWindow') continue;
          if (clipTime < w.startTime || clipTime >= w.startTime + w.duration) continue;
          windows.push({
            id: w.id,
            bone: w.payload?.bone ?? w.payload?.socket ?? '',
            radius: w.payload?.radius ?? 0.22,
            center: { x: -1, y: 0.4, z: 2 + (clipTime - w.startTime) * 6 },
          });
        }
        return windows;
      };
    }
  };

  const cancelIntoMovement = () => {
    assert.equal(activeAction.windows.allowMoveCancel, true);
    cancelledComboTime = activeAction.time;
    Object.assign(activeAction, {
      moveCancelled: true, active: false, finished: true, windows: {}, hitboxWindows: [],
      moveCancelComboOpen: activeAction.windows.allowNextAttackStage === true && !activeAction.windows.disableAttack,
    });
  };

  // Space -> Dash must disable default Space jump and play Dash
  assert.ok(
    sentCommands.some((c) => c.type === 'SetPieSpaceJumpEnabled' && c.enabled === false),
    'SchoolGirl controller must take over Space for Dash',
  );
  host.setKey('Space', true);
  tick(1 / 60);
  host.setKey('Space', false);
  trackLatestAction(0.5778);
  assert.equal(activated[activated.length - 1], 'EmptyHand_Dash');
  tick(0.1);
  // Advancing world time alone (e.g. hitstop) must not close an animation window.
  for (let i = 0; i < 30; i++) tick(1 / 60, null, 0);
  assert.equal(queryHealth(playerApi).isInvulnerable, true, 'Dash iframe must follow clip time');
  while (activeAction.active && sampleWindows(activeAction.time).unselectable) tick();
  assert.equal(queryHealth(playerApi).isInvulnerable, false, 'Dash iframe ends at the authored clip boundary');
  for (let i = 0; i < 60; i++) tick(1 / 60);

  // KeyE -> QiBurstAttack (instant buff, spawns hand_l & hand_r VFX)
  host.setKey('KeyE', true);
  tick(1 / 60);
  host.setKey('KeyE', false);
  assert.equal(activated[activated.length - 1], 'EmptyHand_QiBurstAttack');
  assert.ok(
    sentCommands.some((c) => c.type === 'SpawnPieVfx' && c.boneName === 'hand_l') &&
      sentCommands.some((c) => c.type === 'SpawnPieVfx' && c.boneName === 'hand_r'),
    'QiBurstAttack must attach HandFX to hand_l and hand_r',
  );

  // MouseLeft -> Full 4-stage Attack combo, including a short movement at the end of stage 2.
  const hpBeforeAttack = queryHealth(dummyApi).current;
  const attackClips = [];
  for (let stage = 0; stage < 4; stage++) {
    if (stage !== 1) { // Stage 2 was activated from buffered input below.
      host.setKey('MouseLeft', true);
      tick(1 / 60);
      host.setKey('MouseLeft', false);
    }
    const plays = sentCommands.filter((c) => c.type === 'PlayPiePlayerAction');
    const lastPlay = plays[plays.length - 1];
    attackClips.push(lastPlay.clipPath);
    trackLatestAction(stage === 2 ? 1.889 : stage === 3 ? 2.183 : 1.0);
    const hpBeforeStage = queryHealth(dummyApi).current;
    const queriesBefore = impactQueries.length;
    const shakesBefore = shakeCommands().length;
    if (stage === 0) {
      for (let i = 0; i < 10; i++) tick(1 / 60, null, 0);
      assert.equal(queryHealth(dummyApi).current, hpBeforeStage, 'Frozen playback must not fire a notify');
      assert.equal(shakeCommands().length, shakesBefore);
      // Early LMB is buffered; it cannot start the next clip until both gates pass.
      for (let i = 0; i < 16; i++) tick();
      host.setKey('MouseLeft', true);
      tick();
      host.setKey('MouseLeft', false);
      assert.equal(activated.filter((n) => n === 'EmptyHand_Attack').length, 1);
      for (let i = 0; i < 4; i++) tick();
      assert.equal(activated.filter((n) => n === 'EmptyHand_Attack').length, 2);
    } else {
      const waitFrames = stage === 2 ? 32 : stage === 1 ? 30 : 28;
      for (let i = 0; i < waitFrames; i++) tick();
      if (stage === 1) {
        cancelIntoMovement();
        for (let i = 0; i < 6; i++) tick();
        assert.equal(activeAction.moveCancelComboOpen, true, 'Attack 2 must still be chainable after a short move');
      }
    }
    assert.ok(queryHealth(dummyApi).current < hpBeforeStage, `Stage ${stage + 1} must damage the NPC`);
    const hits = impactPoints.filter(p => p.time <= activeAction.time).length;
    const scaledAttackShake = {
      ...shakesTable.rows.AttackHit,
      horizontalM: shakesTable.rows.AttackHit.horizontalM * 1.35,
      verticalM: shakesTable.rows.AttackHit.verticalM * 1.35,
      rollDeg: shakesTable.rows.AttackHit.rollDeg * 1.35,
    };
    assert.ok(scaledAttackShake.horizontalM > shakesTable.rows.AttackHit.horizontalM,
      'QiBurst explosion shake must be stronger than the plain AttackHit preset');
    const expectedStageShakes = [];
    for (let i = 0; i < hits; i++) {
      expectedStageShakes.push({ type: 'PlayPieCameraShake', runId: 99, preset: shakesTable.rows.AttackHit });
      expectedStageShakes.push({ type: 'PlayPieCameraShake', runId: 99, preset: scaledAttackShake });
    }
    assert.deepEqual(shakeCommands().slice(shakesBefore), expectedStageShakes,
      `Stage ${stage + 1}: QiBurst explosion adds a stronger shake after the base hit shake`);
    assert.ok(
      sentCommands.some((c) =>
        c.type === 'SetPiePlayerActionRootMotion' &&
        c.actionId === lastPlay.actionId &&
        c.useRootMotion === false),
      `Stage ${stage + 1} must stop montage root motion after snapping to the target`,
    );
    assert.equal(impactQueries.length - queriesBefore, 2 + Number(stage === 3) - Number(stage === 2),
      'One overlap per configured shape, only on the notify frame');
  }
  assert.deepEqual(
    attackClips,
    [
      'animations/SchoolGirl/SchoolGirl_Attack_01.danim',
      'animations/SchoolGirl/SchoolGirl_Attack_02.danim',
      'animations/SchoolGirl/SchoolGirl_Attack_03.danim',
      'animations/SchoolGirl/SchoolGirl_Attack_04_03.danim',
    ],
    'Attack combo must cycle through all 4 UE attack animations',
  );
  assert.equal(activated.filter((n) => n === 'EmptyHand_Attack').length, 4);
  const hpAfterAttack = queryHealth(dummyApi).current;
  assert.equal(hpBeforeAttack - hpAfterAttack, 92, 'Each profile damages its target once, even if two shapes hit');
  assert.ok(sentCommands.some((c) => c.type === 'SetPieHealthBar' && c.entityId === dummyRec.id && c.fraction === hpAfterAttack / 120),
    'Damage must publish the NPC’s new bar fill');
  assert.deepEqual(impactQueries.slice(0, 2).map((q) => q.shape.kind), ['box', 'sphere']);
  assert.ok(Math.abs(impactQueries[0].position.x - (-1 + 0.7)) < 1e-6);
  assert.ok(Math.abs(impactQueries[0].position.z - 2) < 1e-6);
  assert.ok(Math.abs(impactQueries[0].rotation.y - Math.SQRT1_2) < 1e-6);
  assert.ok(
    sentCommands.some((c) => c.type === 'SpawnPieVfx' && c.assetPath === 'vfx/SchoolGirl/VFX_QiBurst_Explode.dvfx.json'),
    'Attack hit with QiBurst active must spawn VFX_QiBurst_Explode',
  );
  for (let i = 0; i < 120; i++) tick(1 / 60);

  // KeyQ -> DragonKick (5.0m CustomMove + TrailVFX notifyState on .danim + fire damage)
  const atk1 = readDanim('animations/SchoolGirl/SchoolGirl_Attack_01.danim');
  const atk2 = readDanim('animations/SchoolGirl/SchoolGirl_Attack_02.danim');
  const atk3 = readDanim('animations/SchoolGirl/SchoolGirl_Attack_03.danim');
  const atk4 = readDanim('animations/SchoolGirl/SchoolGirl_Attack_04_03.danim');
  assert.ok(
    atk1.doc.notifies.some((n) => n.type === 'SpawnVFX' && n.payload?.vfx === 'vfx/SchoolGirl/VFX_SchoolGirl_EmptyHand_01.dvfx.json'),
    'SchoolGirl_Attack_01.danim must carry SpawnVFX notify for VFX_SchoolGirl_EmptyHand_01',
  );
  assert.equal(
    atk2.doc.notifies.filter((n) => n.type === 'SpawnVFX' && n.payload?.vfx === 'vfx/SchoolGirl/VFX_SchoolGirl_EmptyHand_01.dvfx.json').length,
    2,
    'SchoolGirl_Attack_02.danim must carry 2 SpawnVFX notifies for VFX_SchoolGirl_EmptyHand_01',
  );
  assert.ok(
    atk3.doc.notifies.some((n) => n.type === 'SpawnVFX' && n.payload?.vfx === 'vfx/SchoolGirl/VFX_SchoolGirl_EmptyHand_03.dvfx.json'),
    'SchoolGirl_Attack_03.danim must carry SpawnVFX notify for VFX_SchoolGirl_EmptyHand_03',
  );
  assert.ok(
    atk4.doc.notifies.some((n) => n.type === 'SpawnVFX' && n.payload?.vfx === 'vfx/SchoolGirl/VFX_SchoolGirl_EmptyHand_03.dvfx.json') &&
      atk4.doc.notifies.some((n) => n.type === 'SpawnVFX' && n.payload?.vfx === 'vfx/SchoolGirl/VFX_SchoolGirl_EmptyHand_01.dvfx.json'),
    'SchoolGirl_Attack_04_03.danim must carry SpawnVFX notifies for EmptyHand_03 and EmptyHand_01',
  );
  const defendDanim = readDanim('animations/SchoolGirl/SchoolGirl_DefendKick.danim');
  assert.ok(
    defendDanim.doc.notifies.some(
      (n) => n.type === 'SpawnVFX' && n.payload?.vfx === 'vfx/SchoolGirl/VFX_SchoolGirl_EmptyHand_Defend.dvfx.json',
    ),
    'SchoolGirl_DefendKick.danim must carry SpawnVFX notify for VFX_SchoolGirl_EmptyHand_Defend',
  );
  const qiSuckDanim = readDanim('animations/SchoolGirl/SchoolGirl_Skill_QiSuck.danim');
  assert.ok(
    qiSuckDanim.doc.notifyStates.some(
      (ns) =>
        ns.type === 'TrailVFX' &&
        ns.payload?.vfx === 'vfx/SchoolGirl/VFX_Qi_SuckPulse.dvfx.json' &&
        ns.payload?.bone === 'foot_r',
    ) &&
      qiSuckDanim.doc.notifies.some(
        (n) => n.type === 'SpawnVFX' && n.payload?.vfx === 'vfx/SchoolGirl/VFX_SchoolGirl_EmptyHand_04.dvfx.json',
      ),
    'SchoolGirl_Skill_QiSuck.danim must carry TrailVFX (VFX_Qi_SuckPulse on foot_r) and SpawnVFX (EmptyHand_04)',
  );
  const dragonKickBuf = fs.readFileSync(
    path.join(ASSETS_DIR, 'animations/SchoolGirl/SchoolGirl_Skill_DragonKick.danim'),
  );
  const dragonKickDanim = decodeDanim(new Uint8Array(dragonKickBuf));
  assert.ok(
    dragonKickDanim.doc.notifyStates.some(
      (ns) =>
        ns.type === 'TrailVFX' &&
        ns.payload?.vfx === 'vfx/SchoolGirl/VFX_DragonKick_Trail.dvfx.json' &&
        ns.payload?.bone === 'foot_l' &&
        ns.payload?.rotationDeg?.[1] === -90,
    ),
    'SchoolGirl_Skill_DragonKick.danim must carry TrailVFX notifyState attached to foot_l with -90 Y rotation',
  );
  const kickHitboxWindow = dragonKickDanim.doc.notifyStates.find((ns) => ns.type === 'HitboxWindow');
  assert.ok(
    kickHitboxWindow &&
      (kickHitboxWindow.payload?.bone ?? kickHitboxWindow.payload?.socket) === 'foot_l' &&
      Math.abs((kickHitboxWindow.payload?.radius ?? 0) - 0.32) < 1e-6,
    'SchoolGirl_Skill_DragonKick.danim must carry a foot_l HitboxWindow notifyState for sweep detection',
  );
  const hpBeforeKick = queryHealth(dummyApi).current;
  const shakesBeforeKick = shakeCommands().length;
  const sweepsBeforeKick = sweepQueries.length;
  host.setKey('KeyQ', true);
  tick(1 / 60);
  host.setKey('KeyQ', false);
  trackLatestAction(1.933);
  assert.equal(activated[activated.length - 1], 'EmptyHand_DragonKick');
  for (let i = 0; i < 25; i++) tick(1 / 60);
  assert.notEqual(activeAction.windows.allowMoveCancel, true, 'DragonKick startup must not allow locomotion cancel');
  for (let i = 0; i < 15; i++) tick(1 / 60);
  assert.ok(
    sentCommands.some((c) => c.type === 'StartPiePlayerCustomMove' && c.distance === 5.0),
    'DragonKick must trigger 5.0m CustomMove',
  );
  assert.ok(queryHealth(dummyApi).current < hpBeforeKick, 'DragonKick must deal fire damage');
  assert.ok(
    sweepQueries.length > sweepsBeforeKick &&
      sweepQueries.slice(sweepsBeforeKick).every((q) =>
        q.shape.kind === 'sphere' && Math.abs(q.shape.radius - 0.32) < 1e-6 && q.maxDistance > 0),
    'DragonKick must sweep the foot_l HitboxWindow sphere between animated centers',
  );
  const scaledDragonKickShake = {
    ...shakesTable.rows.DragonKickHit,
    horizontalM: shakesTable.rows.DragonKickHit.horizontalM * 1.35,
    verticalM: shakesTable.rows.DragonKickHit.verticalM * 1.35,
    rollDeg: shakesTable.rows.DragonKickHit.rollDeg * 1.35,
  };
  assert.deepEqual(shakeCommands().slice(shakesBeforeKick), [{
    type: 'PlayPieCameraShake', runId: 99, preset: shakesTable.rows.DragonKickHit,
  }, {
    type: 'PlayPieCameraShake', runId: 99, preset: scaledDragonKickShake,
  }], 'Dragon Kick sweep plays its own hit shake once, then the stronger QiBurst explosion shake');
  assert.equal(activeAction.windows.allowMoveCancel, true, 'DragonKick recovery must allow locomotion before clip end');
  // Deliver the kernel move-cancel status while the outgoing visual pose is still blending.
  cancelIntoMovement();
  tick();

  // MouseRight -> Defend (blocks incoming enemy attack during Defending window & spawns Defend_Spark)
  host.setKey('MouseRight', true);
  tick(1 / 60);
  host.setKey('MouseRight', false);
  trackLatestAction(1.167);
  assert.equal(activated[activated.length - 1], 'EmptyHand_Defend');
  for (let i = 0; i < 5; i++) tick(1 / 60); // advance into Defending after clip/segment time mapping
  const playerHpBefore = queryHealth(playerApi).current;
  const blockedRes = applyDamage(playerApi, {
    amount: 20,
    damageType: 'physical',
    team: 'enemy',
    sourceEntityId: 'dummy_striker',
  });
  assert.equal(blockedRes.applied, false);
  assert.equal(blockedRes.blockedReason, 'invulnerable');
  assert.equal(queryHealth(playerApi).current, playerHpBefore);
  assert.ok(
    sentCommands.some((c) => c.type === 'SpawnPieVfx' && c.assetPath === 'vfx/SchoolGirl/VFX_Defend_Spark.dvfx.json'),
    'Defend block must spawn VFX_Defend_Spark',
  );
  for (let i = 0; i < 25; i++) tick();
  assert.equal(activeAction.active, true);
  assert.equal(queryHealth(playerApi).isInvulnerable, false, 'Defending ends before the montage ends');
  for (let i = 0; i < 95; i++) tick(1 / 60);

  // KeyR -> BlackHole (spawns dynamic sphere, loops subtle rumble, pulls targets, ticks damage, and explodes)
  const shakesBeforeBlackHole = shakeCommands().length;
  const stopShakesBeforeBlackHole = sentCommands.filter((c) => c.type === 'StopPieCameraShake').length;
  host.setKey('KeyR', true);
  tick(1 / 60);
  host.setKey('KeyR', false);
  trackLatestAction(1.333);
  assert.equal(activated[activated.length - 1], 'EmptyHand_QiSuck');
  for (let i = 0; i < 45; i++) tick(1 / 60);
  const spawnedBlackHole = sentCommands.findLast((c) => c.type === 'SpawnPieDynamicSphere');
  assert.ok(
    spawnedBlackHole,
    'BlackHole must spawn a dynamic physics sphere',
  );
  assert.deepEqual(
    shakeCommands().slice(shakesBeforeBlackHole),
    [{
      type: 'PlayPieCameraShake',
      runId: 99,
      preset: shakesTable.rows.BlackHoleLoop,
      id: spawnedBlackHole.entityId,
      loop: true,
    }],
    'BlackHole must start a subtle looping camera shake on spawn',
  );
  for (let i = 0; i < 320; i++) tick(1 / 60, [dummyRec.position[0] + 1.5, 0.55, dummyRec.position[2]]);
  assert.ok(
    sentCommands.some((c) => c.type === 'ApplyPieEntityImpulse'),
    'BlackHole must apply pull impulse to nearby targets',
  );
  assert.ok(
    sentCommands.some((c) => c.type === 'SpawnPieVfx' && c.assetPath === 'vfx/SchoolGirl/VFX_Qi_Explosion.dvfx.json'),
    'BlackHole must detonate with VFX_Qi_Explosion',
  );
  assert.deepEqual(
    sentCommands.filter((c) => c.type === 'StopPieCameraShake').slice(stopShakesBeforeBlackHole),
    [{ type: 'StopPieCameraShake', runId: 99, id: spawnedBlackHole.entityId }],
    'BlackHole must stop its looping camera shake on detonation',
  );
  assert.deepEqual(
    shakeCommands().slice(shakesBeforeBlackHole + 1),
    [{ type: 'PlayPieCameraShake', runId: 99, preset: shakesTable.rows.BlackHoleExplode }],
    'BlackHole detonation must play BlackHoleExplode camera shake',
  );
  assert.ok(
    sentCommands.some((c) => c.type === 'DestroyPieDynamicEntity'),
    'BlackHole must destroy its dynamic sphere after detonation',
  );

  // KeyF -> JumpSlam (4.5m ballistic CustomMove + hand_r TrailVFX + world-space Qi ground slam + AoE + radial knockback + JumpSlamImpact shake)
  const jumpSlamDanim = readDanim('animations/SchoolGirl/SchoolGirl_Skill_JumpSlam.danim');
  assert.ok(
    jumpSlamDanim.doc.notifyStates.some(
      (ns) =>
        ns.type === 'TrailVFX' &&
        ns.payload?.vfx === 'vfx/SchoolGirl/VFX_Qi_JumpSlam_Trail.dvfx.json' &&
        ns.payload?.bone === 'hand_r',
    ) &&
      jumpSlamDanim.doc.notifyStates.some((ns) => ns.type === 'ForbidInterrupt') &&
      jumpSlamDanim.doc.notifyStates.some((ns) => ns.type === 'DisableInputs') &&
      jumpSlamDanim.doc.notifyStates.some((ns) => ns.type === 'AllowMoveCancel'),
    'SchoolGirl_Skill_JumpSlam.danim must carry hand_r TrailVFX (VFX_Qi_JumpSlam_Trail) and combat action windows',
  );
  reviveEntity(dummyApi, 120);
  const cmdsBeforeSlam = sentCommands.length;
  const shakesBeforeSlam = shakeCommands().length;
  const aoeBeforeSlam = aoeSphereQueries.length;
  const dmgNumsBeforeSlam = stagedDamageNumbers.length;
  const hpBeforeSlam = queryHealth(dummyApi).current;
  host.setKey('KeyF', true);
  tick(1 / 60);
  host.setKey('KeyF', false);
  trackLatestAction(1.836);
  assert.equal(activated[activated.length - 1], 'EmptyHand_JumpSlam', 'KeyF must activate EmptyHand_JumpSlam');
  const slamPlay = sentCommands.slice(cmdsBeforeSlam).find((c) => c.type === 'PlayPiePlayerAction');
  assert.ok(
    slamPlay &&
      slamPlay.clipPath === 'animations/SchoolGirl/SchoolGirl_Skill_JumpSlam.danim' &&
      slamPlay.useRootMotion === false &&
      Math.abs((slamPlay.playRate ?? 1) - 1.2) < 1e-5 &&
      Array.isArray(slamPlay.segments) &&
      slamPlay.segments.length === 5,
    'JumpSlam must play SchoolGirl_Skill_JumpSlam.danim at 1.2x speedScale with useRootMotion=false and 5 retiming segments',
  );
  // Advance past F25 takeoff (0.278s montage) -> ballistic CustomMove scaled by 1.2x
  for (let i = 0; i < 18; i++) tick(1 / 60);
  const slamMove = sentCommands
    .slice(cmdsBeforeSlam)
    .find((c) => c.type === 'StartPiePlayerCustomMove');
  assert.ok(
    slamMove &&
      Math.abs(slamMove.distance - 4.5) < 1e-5 &&
      Math.abs(slamMove.duration - 0.503 / 1.2) < 1e-5 &&
      slamMove.useEaseOutCurve === false,
    'JumpSlam must trigger 4.5m / (0.503 / 1.2)s linear CustomMove at F25 takeoff',
  );
  assert.notEqual(
    activeAction.windows.allowMoveCancel,
    true,
    'JumpSlam midair phase must not allow movement cancel',
  );
  // Advance past F68 fist slam impact (0.791s montage)
  for (let i = 0; i < 34; i++) tick(1 / 60);
  const slamCmds = sentCommands.slice(cmdsBeforeSlam);
  const slamVfx = slamCmds.find(
    (c) => c.type === 'SpawnPieVfx' && c.assetPath === 'vfx/SchoolGirl/VFX_Qi_JumpSlam_Impact.dvfx.json',
  );
  assert.ok(
    slamVfx && !slamVfx.parentEntityId && Math.abs((slamVfx.position?.[1] ?? -1) - 0) < 1e-5,
    'JumpSlam impact must spawn world-space VFX_Qi_JumpSlam_Impact at ground height',
  );
  assert.ok(
    aoeSphereQueries.slice(aoeBeforeSlam).some((q) => Math.abs(q.shape.radius - 3.5) < 1e-5),
    'JumpSlam impact must query a 3.5m overlap sphere',
  );
  assert.equal(
    hpBeforeSlam - queryHealth(dummyApi).current,
    30,
    'JumpSlam must deal 30 AoE damage to enemies in radius',
  );
  assert.ok(
    stagedDamageNumbers
      .slice(dmgNumsBeforeSlam)
      .some((n) => n.value === 30 && n.colorRgba === 0x4de1ffff),
    'JumpSlam damage must stage a vivid electric-cyan floating damage number',
  );
  const slamImpulse = slamCmds.find(
    (c) => c.type === 'ApplyPieEntityImpulse' && c.entityId === dummyRec.id,
  );
  assert.ok(
    slamImpulse &&
      Math.abs(slamImpulse.duration - 0.18) < 1e-5 &&
      Math.hypot(slamImpulse.displacement[0], slamImpulse.displacement[2]) > 2.5,
    'JumpSlam must apply outward radial physics knockback impulse to hit enemies',
  );
  assert.ok(
    slamCmds.some((c) => c.type === 'SetPiePlayerActionRate' && Math.abs(c.playRate - 0.02) < 1e-5),
    'JumpSlam hit must trigger hitstop',
  );
  assert.ok(
    shakeCommands()
      .slice(shakesBeforeSlam)
      .some((c) => JSON.stringify(c.preset) === JSON.stringify(shakesTable.rows.JumpSlamImpact)),
    'JumpSlam impact must play JumpSlamImpact camera shake',
  );
  // Advance past hitstop & into AllowMoveCancel recovery window (1.132s montage)
  for (let i = 0; i < 30; i++) tick(1 / 60);
  assert.equal(
    activeAction.windows.allowMoveCancel,
    true,
    'JumpSlam recovery must open AllowMoveCancel window before clip end',
  );
  for (let i = 0; i < 60; i++) tick(1 / 60);

  // The move-cancel handoff expires with the original combo window, not the 2s stage timer.
  const pressAttack = () => {
    host.setKey('MouseLeft', true);
    tick();
    host.setKey('MouseLeft', false);
    return sentCommands.findLast((c) => c.type === 'PlayPiePlayerAction').clipPath;
  };
  assert.equal(pressAttack(), attackClips[0]);
  trackLatestAction();
  for (let i = 0; i < 36; i++) tick();
  cancelIntoMovement();
  for (let i = 0; i < 16; i++) tick();
  assert.equal(activeAction.moveCancelComboOpen, false);
  assert.equal(pressAttack(), attackClips[0], 'Attack after the original window must start at stage 1');

  trackLatestAction();
  for (let i = 0; i < 36; i++) tick();
  cancelIntoMovement();
  assert.equal(pressAttack(), attackClips[1], 'Attack on the move-cancel frame must still chain');

  const tap = (key) => {
    host.setKey(key, true);
    tick();
    host.setKey(key, false);
  };
  trackLatestAction();
  sampleWindows = () => ({ disableSkills: true, forbidInterrupt: true });
  let activationCount = activated.length;
  tap('KeyQ');
  for (let i = 0; i < 13; i++) tick();
  sampleWindows = () => ({ allowNextAttackStage: true });
  tick();
  assert.equal(activated.length, activationCount, 'Expired skill input must not play when the window opens');

  sampleWindows = () => ({ disableSkills: true, forbidInterrupt: true });
  tap('KeyQ');
  tap('KeyQ');
  tap('KeyE');
  tap('MouseLeft');
  assert.equal(activated.length, activationCount, 'Closed windows must defer skills and attack');
  sampleWindows = () => ({ allowNextAttackStage: true });
  tick();
  assert.deepEqual(activated.slice(activationCount), ['EmptyHand_DragonKick'], 'The highest-priority pending skill wins');
  for (let i = 0; i < 14; i++) tick();
  assert.equal(activated.length, activationCount + 1, 'A successful skill consumes its input and clears other pending commands');

  trackLatestAction(0.1);
  for (let i = 0; i < 8; i++) tick();
  assert.equal(pressAttack(), attackClips[0]);
  trackLatestAction(0.1);
  sampleWindows = () => ({});
  activationCount = activated.length;
  tap('MouseLeft');
  for (let i = 0; i < 8; i++) tick();
  assert.equal(activated.length, activationCount, 'A buffered follow-up cannot restart an expired combo');

  tap('KeyE');
  assert.equal(activated.at(-1), 'EmptyHand_QiBurstAttack');
  const qiBurstCooldown = abilitiesTable.rows.EmptyHand_QiBurstAttack.cooldownSec;
  tick(qiBurstCooldown - 0.1);
  activationCount = activated.length;
  tap('KeyE');
  for (let i = 0; i < 7; i++) tick();
  assert.equal(activated.length, activationCount, 'Pressing on cooldown must not auto-cast when the cooldown ends');

  assert.equal(pressAttack(), attackClips[0]);
  trackLatestAction();
  activationCount = activated.length;
  const queriesBeforeCancel = impactQueries.length;
  sampleWindows = () => ({ forbidInterrupt: true, unselectable: true, disableMove: true, disableSkills: true, disableAttack: true });
  tap('MouseLeft');
  assert.equal(activated.length, activationCount, 'Follow-up attack still waits for its window');
  tap('Space');
  assert.deepEqual(activated.slice(activationCount), ['EmptyHand_Dash'], 'Dash immediately interrupts locked attack startup');
  // Simulate a remaining sample from the outgoing attack crossing its hit frame after Dash has started.
  for (let i = 0; i < 15; i++) tick();
  assert.equal(impactQueries.length, queriesBeforeCancel, 'The outgoing attack must not hit after being interrupted');
  trackLatestAction(0.5778);
  for (let i = 0; i < 40; i++) tick();
  assert.equal(activated.length, activationCount + 1, 'Dash clears the buffered follow-up attack');
  // A full attack notify with no overlapping targets must not play a shake.
  dummyRec.enabled = false;
  const shakesBeforeMiss = shakeCommands().length;
  const queriesBeforeMiss = impactQueries.length;
  pressAttack();
  trackLatestAction(1);
  for (let i = 0; i < 40; i++) tick();
  assert.ok(impactQueries.length > queriesBeforeMiss, 'Miss test must reach the impact query');
  assert.equal(shakeCommands().length, shakesBeforeMiss);

  // Baseline: without QiBurst active, a landed basic attack plays only the base AttackHit shake.
  {
    const baseCommands = [];
    const baseHost = makeHost(baseCommands);
    await baseHost.start();
    const baseDummyRec = baseHost.byId.get('schoolgirl_npc_a');
    let baseT = 0;
    let baseAction = null;
    let baseImpactPoints = [];
    const baseTick = (dt = 1 / 60) => {
      baseT += dt;
      if (baseAction) {
        baseAction.hitDetections = [];
        if (baseAction.active) {
          const prev = baseAction.time;
          baseAction.time = Math.min(prev + dt, baseAction.duration);
          baseAction.hitDetections = baseImpactPoints
            .filter((p) => prev < p.time && p.time <= baseAction.time)
            .map((p) => p.profileIndex);
          if (baseAction.time >= baseAction.duration) {
            baseAction.active = false;
            baseAction.finished = true;
          }
        }
      }
      baseHost.step({
        type: 'PieScriptStep',
        runId: 99,
        dt,
        elapsedTime: baseT,
        moveAxisX: 0,
        moveAxisY: 0,
        keysDownMask: 0,
        keysPressedMask: 0,
        player: {
          entityId: 'player_spawn',
          transform: { position: [-1, 0, 2], rotation: [0, 90, 0], scale: [1, 1, 1] },
        },
        triggers: [],
        aimWorldPos: [baseDummyRec.position[0], 0, baseDummyRec.position[2] + 1],
        cameraYaw: Math.PI,
        actionState: baseAction ? { ...baseAction } : null,
        dynamicEntities: [],
      });
    };
    baseHost.setKey('MouseLeft', true);
    baseTick();
    baseHost.setKey('MouseLeft', false);
    const basePlay = baseCommands.find((c) => c.type === 'PlayPiePlayerAction');
    assert.ok(basePlay, 'Baseline attack must start');
    baseAction = {
      actionId: basePlay.actionId, time: 0, duration: 1, active: true, finished: false,
      hitDetections: [], hitboxWindows: [],
    };
    const { doc } = readDanim(basePlay.clipPath);
    baseImpactPoints = doc.notifies
      .filter((n) => n.type === 'HitDetection')
      .map((n) => ({ time: n.time, profileIndex: n.payload.profileIndex }));
    for (let i = 0; i < 20; i++) baseTick();
    assert.deepEqual(
      baseCommands.filter((c) => c.type === 'PlayPieCameraShake').map((c) => c.preset),
      [shakesTable.rows.AttackHit],
      'Without QiBurst, an attack hit must play only the base AttackHit shake',
    );
    baseHost.dispose();
  }

  // Directional SnapToTarget regression suite: mouse aim direction must govern snapping.
  {
    const runAttackSnapCase = async ({ playerPos, aimWorldPos, setup }) => {
      const cmds = [];
      const caseHost = makeHost(cmds);
      await caseHost.start();
      setup?.(caseHost);
      let caseT = 0;
      let caseAction = null;
      const caseTick = (dt = 1 / 60) => {
        caseT += dt;
        if (caseAction?.active) {
          caseAction.time = Math.min(caseAction.time + dt, caseAction.duration);
        }
        caseHost.step({
          type: 'PieScriptStep',
          runId: 99,
          dt,
          elapsedTime: caseT,
          moveAxisX: 0,
          moveAxisY: 0,
          keysDownMask: 0,
          keysPressedMask: 0,
          player: {
            entityId: 'player_spawn',
            transform: { position: playerPos, rotation: [0, 0, 0], scale: [1, 1, 1] },
          },
          triggers: [],
          aimWorldPos,
          cameraYaw: Math.PI,
          actionState: caseAction ? { ...caseAction } : null,
          dynamicEntities: [],
        });
      };
      caseHost.setKey('MouseLeft', true);
      caseTick();
      caseHost.setKey('MouseLeft', false);
      const play = cmds.find((c) => c.type === 'PlayPiePlayerAction');
      assert.ok(play, 'Attack snap test must start an attack action');
      caseAction = {
        actionId: play.actionId, time: 0, duration: 1, active: true, finished: false,
        hitDetections: [], hitboxWindows: [],
      };
      // Advance a few ticks so time=0.0 SnapToTarget fires.
      for (let i = 0; i < 4; i++) caseTick();
      caseHost.dispose();
      return {
        play,
        customMoves: cmds.filter((c) => c.type === 'StartPiePlayerCustomMove'),
        rootMotionStops: cmds.filter((c) => c.type === 'SetPiePlayerActionRootMotion' && c.useRootMotion === false),
      };
    };

    // 1. Opposite direction (180 deg) while standing right next to NPC A (0.8m away): must NOT snap.
    const opposite = await runAttackSnapCase({
      playerPos: [0, 0, 1.2],
      aimWorldPos: [0, 0, -2.0],
    });
    assert.equal(opposite.customMoves.length, 0, 'Aiming opposite to a close enemy must NOT snap toward it');
    assert.equal(opposite.rootMotionStops.length, 0, 'Opposite-direction attack must keep montage root motion');
    assert.ok(Math.cos(opposite.play.targetYawRad) < -0.999, 'Opposite-direction attack must face -Z');

    // 2. Sideways (90 deg) while standing right next to NPC A (0.8m away, no enemy in aim cone): must NOT snap.
    const sideways = await runAttackSnapCase({
      playerPos: [0, 0, 1.2],
      aimWorldPos: [3.0, 0, 1.2],
      setup: (caseHost) => {
        caseHost.byId.get('schoolgirl_npc_b').enabled = false;
        caseHost.byId.get('schoolgirl_npc_c').enabled = false;
      },
    });
    assert.equal(sideways.customMoves.length, 0, 'Aiming 90 deg away from a close enemy must NOT snap');
    assert.equal(sideways.rootMotionStops.length, 0, 'Sideways attack must keep montage root motion');

    // 2b. With NPC B in the +X aim cone (38.8 deg, 2.31m) and NPC A right next to player at 90 deg (0.8m):
    // must ignore close off-angle NPC A and snap to NPC B instead.
    const sidewaysWithForwardEnemy = await runAttackSnapCase({
      playerPos: [0, 0, 1.2],
      aimWorldPos: [3.0, 0, 1.2],
    });
    assert.equal(sidewaysWithForwardEnemy.customMoves.length, 1, 'In-cone NPC B must be snapped to');
    const expectedYawBFromZ12 = Math.atan2(1.8, 2.65 - 1.2);
    assert.ok(
      Math.abs(sidewaysWithForwardEnemy.customMoves[0].yawRad - expectedYawBFromZ12) < 1e-4,
      'Must snap to in-cone NPC B instead of closer 90-deg NPC A',
    );

    // 3. Multi-enemy selection: closer NPC A (2.0m) vs aimed NPC B (3.2m at [1.8, 0, 2.65]).
    const aimedFarther = await runAttackSnapCase({
      playerPos: [0, 0, 0],
      aimWorldPos: [1.8, 0, 2.65],
    });
    assert.equal(aimedFarther.customMoves.length, 1, 'Aiming directly at NPC B must trigger a snap move');
    assert.equal(aimedFarther.rootMotionStops.length, 1, 'Snapping to NPC B must disable montage root motion');
    const expectedYawB = Math.atan2(1.8, 2.65);
    assert.ok(
      Math.abs(aimedFarther.customMoves[0].yawRad - expectedYawB) < 1e-4,
      `Snap must target aimed NPC B (expected yaw ${expectedYawB}, got ${aimedFarther.customMoves[0].yawRad})`,
    );
    assert.ok(
      Math.abs(aimedFarther.customMoves[0].distance - (Math.hypot(1.8, 2.65) - 0.8)) < 1e-4,
      'Snap distance must stop at configured stopDistance (0.8m) in front of NPC B',
    );
    assert.equal(
      aimedFarther.play.useRootMotion,
      false,
      'When an in-cone snap target is already acquired on activation, initial root motion must be disabled',
    );

    // 4. Close-range forward aim (0.65m < stopDistance 0.8m, slightly off-angle within cone): stay at origin (distance=0).
    const closeForward = await runAttackSnapCase({
      playerPos: [0, 0, 1.35],
      aimWorldPos: [0.25, 0, 2.2],
    });
    assert.equal(closeForward.play.useRootMotion, false, 'Close-range target attack must suppress root motion from frame 0');
    assert.equal(closeForward.customMoves.length, 1, 'Close-range forward snap must emit a facing-align command');
    assert.equal(closeForward.customMoves[0].distance, 0, 'Already closer than stopDistance (0.8m) must stay at origin');
    assert.ok(
      Math.abs(closeForward.customMoves[0].yawRad) < 1e-4,
      'Close-range forward snap must align yaw toward NPC A (0 rad)',
    );
    assert.equal(closeForward.rootMotionStops.length, 1, 'Close-range snap must stop root motion');

    // 4b. Configurable stopDistance: changing row.snap.stopDistance in DataTable must immediately govern snap distance.
    const customStop = await runAttackSnapCase({
      playerPos: [0, 0, 0],
      aimWorldPos: [0, 0, 2.0],
      setup: (caseHost) => {
        const customTable = structuredClone(abilitiesTable);
        customTable.rows.EmptyHand_Attack.snap.stopDistance = 1.25;
        caseHost.dataStore.setTable('data/SchoolGirlAbilities.dtable.json', customTable);
      },
    });
    assert.equal(customStop.customMoves.length, 1);
    assert.ok(
      Math.abs(customStop.customMoves[0].distance - (2.0 - 1.25)) < 1e-4,
      'Custom DataTable snap.stopDistance (1.25m) must take effect immediately',
    );

    // 5. Elevation guard: enemy far above player must NOT snap even along exact aim ray.
    const elevated = await runAttackSnapCase({
      playerPos: [0, 0, 0],
      aimWorldPos: [0, 0, 2.0],
      setup: (caseHost) => {
        caseHost.byId.get('schoolgirl_npc_a').position = [0, 3.5, 2];
        caseHost.byId.get('schoolgirl_npc_b').enabled = false;
        caseHost.byId.get('schoolgirl_npc_c').enabled = false;
      },
    });
    assert.equal(elevated.customMoves.length, 0, 'Unreachable elevated enemy must NOT trigger snap');
    assert.equal(elevated.rootMotionStops.length, 0, 'Unreachable elevated enemy must keep root motion');
  }
  host.dispose();
  console.log('PASS: SchoolGirl EmptyHand 6 abilities (Attack/Defend/Dash/DragonKick/QiBurst/BlackHole) verified.');
}

async function verifyPrefabPropOverrides(vite, applySceneCommand, SceneCommandHistory, resolveScenePrefabs) {
  const { createDefaultTransform, normalizeSceneDoc } = await vite.ssrLoadModule('/src/engine/scene/SceneTypes.ts');
  const { buildWorldComponentItems } = await vite.ssrLoadModule('/src/ui/editors/world/worldComponentItems.ts');
  const prefab = 'prefabs/OverrideTest.dprefab.json';
  const script = 'scripts/SlidingDoor.ts';
  const entity = (id, parentId = null, components = []) => ({ id, name: id, parentId, components, transform: createDefaultTransform() });
  const makeDoc = (kind, entities) => ({ version: 1, kind, name: kind, entities });
  const source = makeDoc('prefab', [
    entity('template', null, [{ type: 'light', props: { intensity: 6, color: '#ff0000' } }]),
    entity('door', 'template', [
      { type: 'script', id: 'first', script, props: { openHeight: 2, triggerEntity: 'door' } },
      { type: 'script', id: 'second', script, props: { openHeight: 3 } },
    ]),
  ]);
  const beforeSource = structuredClone(source);
  const lookup = (path) => path === prefab ? source : null;
  const base = makeDoc('scene', [
    { ...entity('first_instance'), prefab },
    { ...entity('second_instance'), prefab },
    entity('door'), // A scene ref that collides with a child ID in the prefab source.
  ]);
  const root = { entityId: 'first_instance', componentKey: 'light', propKey: 'intensity' };
  const child = { entityId: 'first_instance', childId: 'door', componentKey: 'script:second', propKey: 'openHeight' };
  const set = (doc, target, value) => {
    const result = applySceneCommand(doc, { type: 'prefab.setComponentProp', ...target, value }, lookup);
    assert.ok(result.ok, result.error);
    return result.doc;
  };
  const revert = (doc, target) => {
    const result = applySceneCommand(doc, { type: 'prefab.revertComponentProp', ...target }, lookup);
    assert.ok(result.ok, result.error);
    return result.doc;
  };
  assert.equal(set(base, root, 6), base, 'Unchanged values must not dirty the document');
  const rootEdited = set(base, root, 2); // Same as schema default, not the prefab default.
  const childEdited = set(rootEdited, child, 5);
  const refTarget = { ...child, componentKey: 'script:first', propKey: 'triggerEntity' };
  const edited = set(childEdited, refTarget, 'door');
  assert.deepEqual(edited.entities[0].overrides, {
    self: { components: { light: { intensity: 2 } } },
    children: { door: { components: { 'script:first': { triggerEntity: 'door' }, 'script:second': { openHeight: 5 } } } },
  });
  assert.deepEqual(edited.entities[0].components, []);
  assert.equal(base.entities[0].overrides, undefined, 'Commands must not mutate earlier revisions');
  assert.deepEqual(source, beforeSource, 'Editing an instance must not mutate its source');
  const roundTrip = normalizeSceneDoc(JSON.parse(JSON.stringify(edited)), 'scene');
  const resolved = new Map(resolveScenePrefabs(roundTrip, lookup).entities.map((e) => [e.id, e]));
  assert.equal(resolved.get('first_instance').components[0].props.intensity, 2);
  assert.equal(resolved.get('second_instance').components[0].props.intensity, 6);
  assert.equal(resolved.get('first_instance/door').components[0].props.openHeight, 2);
  assert.equal(resolved.get('first_instance/door').components[0].props.triggerEntity, 'door');
  assert.equal(resolved.get('first_instance/door').components[1].props.openHeight, 5);
  assert.equal(resolved.get('second_instance/door').components[0].props.triggerEntity, 'second_instance/door');
  assert.equal(resolved.get('second_instance/door').components[1].props.openHeight, 3);
  const updatedSource = structuredClone(source);
  updatedSource.entities[0].components[0].props.color = '#0000ff';
  const [updatedInstance] = resolveScenePrefabs(roundTrip, () => updatedSource).entities;
  assert.deepEqual(updatedInstance.components[0].props, { intensity: 2, color: '#0000ff' },
    'Unmodified fields must follow source updates without affecting the override');

  const node = resolved.get('first_instance/door');
  const [firstScript, secondScript] = buildWorldComponentItems(node, node, roundTrip.entities[0]);
  assert.deepEqual(firstScript.overriddenKeys, new Set(['triggerEntity']));
  assert.deepEqual(secondScript.overriddenKeys, new Set(['openHeight']));
  assert.equal(secondScript.prefabTarget.componentKey, 'script:second');
  assert.equal(secondScript.prefabTarget.childId, 'door');

  const resetRoot = revert(edited, root);
  assert.equal(resetRoot.entities[0].overrides.self, undefined);
  assert.deepEqual(resetRoot.entities[0].overrides.children, edited.entities[0].overrides.children);
  assert.deepEqual(revert(revert(resetRoot, child), refTarget), base, 'Reverting last property removes empty patches');
  const history = new SceneCommandHistory();
  history.record(edited, resetRoot, 'prefab.revertComponentProp');
  assert.deepEqual(history.undo(), edited);
  assert.deepEqual(history.redo(), resetRoot);

  const legacy = structuredClone(base);
  legacy.entities[0].overrides = { children: { door: { components: { [script]: { openHeight: 8 } } } } };
  const firstTarget = { ...child, componentKey: 'script:first' };
  const migrated = set(legacy, firstTarget, 9);
  const readChild = (doc) => resolveScenePrefabs(doc, lookup).entities.find((e) => e.id === 'first_instance/door');
  assert.deepEqual(readChild(migrated).components.map((c) => c.props.openHeight), [9, 3]);
  assert.deepEqual(revert(migrated, firstTarget), base, 'Revert removes both stable and legacy aliases for this field');

  const wrapper = 'prefabs/Wrapper.dprefab.json';
  const nestedLookup = (path) => path === wrapper ? makeDoc('prefab', [{ ...entity('inner'), prefab }]) : lookup(path);
  const nestedDoc = makeDoc('scene', [{ ...entity('first_instance'), prefab: wrapper }]);
  const nestedResult = applySceneCommand(nestedDoc, {
    type: 'prefab.setComponentProp', ...child, childId: 'inner/door', value: 7,
  }, nestedLookup);
  assert.ok(nestedResult.ok, nestedResult.error);
  assert.deepEqual(nestedResult.doc.entities[0].overrides.children, {
    'inner/door': { components: { 'script:second': { openHeight: 7 } } },
  });
  const nestedDoor = resolveScenePrefabs(nestedResult.doc, nestedLookup).entities.find((e) => e.id === 'first_instance/inner/door');
  assert.equal(nestedDoor.components[1].props.openHeight, 7);

  for (const target of [{ ...child, childId: 'missing' }, { ...child, componentKey: 'missing' }, { ...child, propKey: '__enabled' }]) {
    const result = applySceneCommand(base, { type: 'prefab.setComponentProp', ...target, value: 5 }, lookup);
    assert.equal(result.ok, false);
    assert.equal(result.doc, base);
  }
  console.log('PASS: Prefab instance and child property overrides round-trip, stay isolated, and revert individually.');
}

async function verifyEntityMobilityAndScriptSync(vite) {
  const {
    createDefaultTransform,
    resolveEntityMobilities,
    validateSceneDocStructure,
  } = await vite.ssrLoadModule('/src/engine/scene/SceneTypes.ts');
  const { resolveScenePrefabs } = await vite.ssrLoadModule('/src/engine/scene/PrefabResolver.ts');
  const { applySceneCommand, SceneCommandHistory } = await vite.ssrLoadModule('/src/engine/commands/CommandBus.ts');
  const { BrowserPieScripts } = await vite.ssrLoadModule('/src/engine/runtime/BrowserPieScripts.ts');
  const { SignalBus } = await vite.ssrLoadModule('/src/engine/scripting/SignalBus.ts');
  const { BlackHoleActorManager } = await vite.ssrLoadModule('/assets/scripts/abilities/schoolgirl/BlackHoleActor.ts');

  const mkEnt = (id, parentId = null, components = [], extra = {}) => ({
    id,
    name: id,
    parentId,
    enabled: true,
    transform: createDefaultTransform(),
    components,
    ...extra,
  });

  // 1. resolveEntityMobilities: defaults, inferred components, parent propagation, prefab overrides
  const mobPrefab = {
    version: 1,
    kind: 'prefab',
    name: 'MobPrefab',
    entities: [
      mkEnt('root', null, [], { mobility: 'static' }),
      mkEnt('moving_part', 'root', [], { mobility: 'movable' }),
      mkEnt('sub_child', 'moving_part', [], { mobility: 'static' }),
    ],
  };
  const testDoc = {
    version: 1,
    kind: 'scene',
    name: 'MobScene',
    entities: [
      mkEnt('def_static'),
      mkEnt('inf_dyn', null, [{ type: 'rigidBody', enabled: true, props: { bodyType: 'dynamic' } }]),
      mkEnt('inf_kin', null, [{ type: 'rigidBody', enabled: true, props: { bodyType: 'kinematic' } }]),
      mkEnt('cc_ent', null, [{ type: 'characterController', enabled: true, props: {} }], { mobility: 'static' }),
      mkEnt('mov_parent', null, [], { mobility: 'movable' }),
      mkEnt('stat_child', 'mov_parent', [], { mobility: 'static' }),
      { ...mkEnt('pref_inh'), prefab: 'prefabs/Mob.dprefab.json' },
      { ...mkEnt('pref_ovr', null, [], { mobility: 'movable' }), prefab: 'prefabs/Mob.dprefab.json' },
    ],
  };
  const resolvedMob = resolveScenePrefabs(testDoc, (p) => (p === 'prefabs/Mob.dprefab.json' ? mobPrefab : null));
  const mobMap = resolveEntityMobilities(resolvedMob.entities);
  assert.equal(mobMap.get('def_static'), 'static');
  assert.equal(mobMap.get('inf_dyn'), 'movable');
  assert.equal(mobMap.get('inf_kin'), 'movable');
  assert.equal(mobMap.get('cc_ent'), 'movable');
  assert.equal(mobMap.get('mov_parent'), 'movable');
  assert.equal(mobMap.get('stat_child'), 'movable');
  assert.equal(mobMap.get('pref_inh'), 'static');
  assert.equal(mobMap.get('pref_inh/moving_part'), 'movable');
  assert.equal(mobMap.get('pref_inh/sub_child'), 'movable');
  assert.equal(mobMap.get('pref_ovr'), 'movable');

  // 2. validateSceneDocStructure mobility warnings & errors
  const badDoc = {
    version: 1,
    kind: 'scene',
    name: 'ValidationTest',
    entities: [
      mkEnt('bad_val', null, [], { mobility: 'flying' }),
      mkEnt('bad_cc', null, [{ type: 'characterController', enabled: true, props: {} }], { mobility: 'static' }),
      mkEnt('bad_rb', null, [{ type: 'rigidBody', enabled: true, props: { bodyType: 'dynamic' } }], { mobility: 'static' }),
      mkEnt('p_mov', null, [], { mobility: 'movable' }),
      mkEnt('c_stat', 'p_mov', [], { mobility: 'static' }),
    ],
  };
  const codes = new Set(validateSceneDocStructure(badDoc).map((i) => `${i.severity}:${i.code}`));
  assert.ok(codes.has('error:INVALID_MOBILITY'));
  assert.ok(codes.has('warning:STATIC_CHARACTER_CONTROLLER_CONFLICT'));
  assert.ok(codes.has('warning:STATIC_DYNAMIC_RIGIDBODY_CONFLICT'));
  assert.ok(codes.has('warning:STATIC_CHILD_OF_MOVABLE_PARENT'));

  // 3. CommandBus mobility commands, rigidBody downgrade/auto-promote, CC rejection, Undo/Redo
  const cmdHistory = new SceneCommandHistory();
  let cmdDoc = {
    version: 1,
    kind: 'scene',
    name: 'MobCmd',
    entities: [
      mkEnt('box', null, [
        { type: 'rigidBody', enabled: true, props: { bodyType: 'fixed' } },
      ], { mobility: 'static' }),
      mkEnt('hero', null, [
        { type: 'characterController', enabled: true, props: {} },
      ], { mobility: 'movable' }),
    ],
  };
  const rejectCc = applySceneCommand(cmdDoc, {
    type: 'scene.setEntityMobility',
    entityId: 'hero',
    mobility: 'static',
  });
  assert.equal(rejectCc.ok, false, 'Static mobility must be rejected on CharacterController');

  const promoteByRb = applySceneCommand(cmdDoc, {
    type: 'entity.setComponentProp',
    entityId: 'box',
    componentIndex: 0,
    propKey: 'bodyType',
    value: 'dynamic',
  });
  assert.equal(promoteByRb.ok, true);
  assert.equal(promoteByRb.doc.entities[0].mobility, 'movable', 'Setting dynamic rigidBody auto-promotes mobility');
  cmdHistory.record(cmdDoc, promoteByRb.doc, 'promote');
  cmdDoc = promoteByRb.doc;

  const downgradeStatic = applySceneCommand(cmdDoc, {
    type: 'scene.setEntityMobility',
    entityId: 'box',
    mobility: 'static',
  });
  assert.equal(downgradeStatic.ok, true);
  assert.equal(downgradeStatic.doc.entities[0].mobility, 'static');
  assert.equal(downgradeStatic.doc.entities[0].components[0].props.bodyType, 'fixed', 'Setting static downgrades dynamic rigidBody to fixed');
  cmdHistory.record(cmdDoc, downgradeStatic.doc, 'downgrade');
  cmdDoc = downgradeStatic.doc;

  const undoDown = cmdHistory.undo();
  assert.ok(undoDown);
  assert.equal(undoDown.entities[0].mobility, 'movable');
  assert.equal(undoDown.entities[0].components[0].props.bodyType, 'dynamic');

  // 4. BrowserPieScripts / ScriptRunner static guard, mask === 4, and hierarchy getWorldPosition
  const flushedBatches = [];
  const host = new BrowserPieScripts(
    [
      mkEnt('static_wall', null, [], {
        mobility: 'static',
        transform: { position: [2, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      }),
      mkEnt('mov_parent', null, [], {
        mobility: 'movable',
        transform: { position: [1, 0, 2], rotation: [0, 90, 0], scale: [2, 1, 1] },
      }),
      mkEnt('mov_child', 'mov_parent', [], {
        mobility: 'static',
        transform: { position: [3, 1, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      }),
    ],
    (changes) => flushedBatches.push(changes),
    { runId: 55 },
  );
  await host.start();

  const staticApi = host.runner.wrapEntity(host.byId.get('static_wall'));
  const movParentApi = host.runner.wrapEntity(host.byId.get('mov_parent'));
  const movChildApi = host.runner.wrapEntity(host.byId.get('mov_child'));
  assert.equal(staticApi.mobility, 'static');
  assert.equal(movParentApi.mobility, 'movable');
  assert.equal(movChildApi.mobility, 'movable', 'Static child under movable parent resolves to movable');

  staticApi.transform.setPosition(9, 9, 9);
  staticApi.transform.translate(1, 0, 0);
  staticApi.transform.rotateY(0.5);
  staticApi.transform.setScale(3, 3, 3);
  assert.equal(staticApi.transform.position.x, 2, 'Static entity must ignore script position mutations');

  const childWorld = movChildApi.transform.getWorldPosition();
  assert.ok(Math.abs(childWorld.x - 1) < 1e-4, `expected world x=1, got ${childWorld.x}`);
  assert.ok(Math.abs(childWorld.y - 1) < 1e-4, `expected world y=1, got ${childWorld.y}`);
  assert.ok(Math.abs(childWorld.z - -4) < 1e-4, `expected world z=-4, got ${childWorld.z}`);

  movChildApi.transform.setScale(2, 2, 2);
  host.step({
    type: 'PieScriptStep',
    runId: 55,
    dt: 1 / 60,
    elapsedTime: 1 / 60,
    moveAxisX: 0,
    moveAxisY: 0,
    keysDownMask: 0,
    keysPressedMask: 0,
    player: null,
    triggers: [],
  });
  assert.equal(flushedBatches.length, 1);
  assert.deepEqual(
    flushedBatches[0].map((c) => ({ id: c.entityId, mask: c.mask })),
    [{ id: 'mov_child', mask: 4 }],
    'Only movable setScale emits mask=4; static entity emits nothing',
  );

  // 5. BlackHoleActorManager passes includeStatic: false, guards target.mobility, uses getWorldPosition()
  const bh = new BlackHoleActorManager();
  const capturedFilters = [];
  const capturedImpulses = [];
  const fakeBhEntity = {
    id: '__black_hole_test',
    name: 'BH',
    parentId: null,
    enabled: true,
    mobility: 'movable',
    tags: ['projectile'],
    transform: {
      position: { x: 0, y: 1, z: 0 },
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      setPosition() {}, setPositionY() {}, translate() {}, setRotationDeg() {}, rotateY() {}, setScale() {},
      getWorldPosition: () => ({ x: 0, y: 1, z: 0 }),
      getWorldQuaternion: () => ({ x: 0, y: 0, z: 0, w: 1 }),
      toDoc: () => createDefaultTransform(),
    },
    components: [],
    getComponent: () => undefined,
    getComponents: () => [],
    hasTag: (t) => t === 'projectile',
    setEnabled() {},
    on: () => () => {},
    off() {},
    emit() {},
  };
  const fakeCtx = {
    entity: fakeBhEntity,
    dt: 1 / 60,
    world: {
      elapsedTime: 0,
      signals: new SignalBus(),
      vfx: {
        activeCount: 0,
        spawn() {
          return {
            id: 1, assetPath: '', isAlive: true,
            setParam() {}, setIntensity() {}, setScale() {}, setPosition() {}, stop() {}, dispose() {},
          };
        },
        getByEntity: () => [],
        stopAllOnEntity() {},
      },
      data: {
        getAsset() { throw new Error('unused'); },
        getTable() { throw new Error('unused'); },
        findAssetByName() { return null; },
        findTableByName() { return null; },
      },
      physics: {
        raycast: () => null,
        raycastAll: () => [],
        shapeCast: () => null,
        shapeCastAll: () => [],
        overlapSphere(_c, _r, filter) {
          capturedFilters.push(filter);
          return [
            { entityId: 'static_wall', distance: 0.5, point: { x: 2, y: 0, z: 0 }, normal: { x: -1, y: 0, z: 0 }, isTrigger: false },
            { entityId: 'mov_child', distance: 1.0, point: { x: 1, y: 1, z: -4 }, normal: { x: 0, y: 0, z: 1 }, isTrigger: false },
          ];
        },
        overlapBox: () => [],
        overlapCapsule: () => [],
      },
      actions: {
        playPlayerAction: () => 0,
        stopPlayerAction() {},
        setPlayerActionRate() {},
        customMovePlayer() {},
        getPlayerActionState: () => null,
        setHealthBar() {},
        setSpaceJumpEnabled() {},
        applyEntityImpulse(entityId, displacement, duration) {
          capturedImpulses.push({ entityId, displacement, duration });
        },
        setMeshOverlay() {},
        playCameraShake() {},
        spawnDynamicSphere: () => fakeBhEntity,
        destroyDynamicEntity() {},
      },
      getEntity(id) {
        if (id === 'static_wall') return staticApi;
        if (id === 'mov_child') return movChildApi;
        if (id === '__black_hole_test') return fakeBhEntity;
        return undefined;
      },
      getEntities: () => [staticApi, movChildApi, fakeBhEntity],
      findEntitiesByTag: () => [],
    },
    input: {
      isKeyDown: () => false,
      wasKeyPressed: () => false,
      getMoveAxis: () => ({ x: 0, y: 0 }),
      getAimWorldPosition: () => null,
      getCameraYaw: () => Math.PI,
    },
    props: {},
    log: () => {},
  };
  bh.spawn(fakeCtx, {
    casterId: 'player',
    startPos: { x: 0, y: 1, z: 0 },
    launchVelocity: { x: 0, y: 0, z: 0 },
    duration: 1.0,
    pullRadius: 6.0,
    pullSpeed: 5.0,
    pullInterval: 0.1,
    damageInterval: 0.5,
    tickDamage: 0,
    explodeDamage: 0,
    blackHoleFx: 'vfx/SchoolGirl/VFX_BlackHole.dvfx.json',
    explodeFx: 'vfx/SchoolGirl/VFX_Qi_Explosion.dvfx.json',
  });
  bh.step(fakeCtx, 0.12);
  assert.ok(capturedFilters.length >= 1 && capturedFilters[0]?.includeStatic === false, 'BlackHole pull overlap must exclude static colliders');
  assert.ok(capturedImpulses.some((i) => i.entityId === 'mov_child'), 'BlackHole must pull movable target');
  assert.equal(capturedImpulses.some((i) => i.entityId === 'static_wall'), false, 'BlackHole must NEVER pull static target');
  // Since mov_child world pose is (1, 1, -4) and BH center is (0, 1, 0), pull displacement must be towards (-1, 0, +4)
  const imp = capturedImpulses.find((i) => i.entityId === 'mov_child');
  assert.ok(imp.displacement.x < 0 && imp.displacement.z > 0, `expected pull toward BH origin from world (1,1,-4), got ${JSON.stringify(imp.displacement)}`);

  host.dispose();
  console.log('PASS: Entity mobility, validation, CommandBus, ScriptRunner static guard, and BlackHole filter verified.');
}

function runNativeDojoCliVerify() {
  console.log('--- 4. Native Single-Kernel Verification (dojo-cli verify) ---');
  const binName = process.platform === 'win32' ? 'dojo-cli.exe' : 'dojo-cli';
  const releaseCli = path.join(PROJECT_ROOT, 'target', 'release', binName);
  const usePrebuilt = fs.existsSync(releaseCli);

  const cmd = usePrebuilt ? releaseCli : 'cargo';
  const args = usePrebuilt
    ? ['verify']
    : ['run', '-p', 'dojo-cli', '--', 'verify'];

  console.log(`Running: ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    env: withCargoPath(),
  });
  if (res.error) {
    throw new Error(`Failed to spawn native verifier "${cmd}": ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Native dojo-cli verify failed with exit code ${res.status ?? 1}`);
  }
  console.log('PASS: Native dojo-cli verify passed (physics, CharacterController, multi-PIE, QuickJS-NG scripts, Motion Matching, VFX).');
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
    // --- 0. Vite Base-Path Script & Static Asset Routes ---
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
    const { isScriptDefinition } = await vite.ssrLoadModule(
      '/src/engine/scripting/sdk.ts',
    );
    const { scriptRegistry } = await vite.ssrLoadModule(
      '/src/engine/scripting/ScriptRegistry.ts',
    );
    const { applySceneCommand, SceneCommandHistory } =
      await vite.ssrLoadModule('/src/engine/commands/CommandBus.ts');
    const {
      normalizeVfxDoc,
      validateVfxDoc,
      getKnownVfxModuleSets,
      getKnownProceduralVfxLayerTypes,
      listBuiltinVfxUris,
    } = await vite.ssrLoadModule('/src/engine/vfx/index.ts');
    const { dataSchemaRegistry } = await vite.ssrLoadModule(
      '/src/engine/data/DataSchemaRegistry.ts',
    );
    const {
      normalizeDataAssetDoc,
      normalizeDataTableDoc,
      collectDataAssetReferences,
      collectDataTableReferences,
    } = await vite.ssrLoadModule('/src/engine/data/DataAssetTypes.ts');

    // --- 1. Static Validation: Scenes, Prefabs, Scripts (`dojo/script` v2 isolation) ---
    const sceneFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.dscene.json'),
    );
    const prefabFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.dprefab.json'),
    );
    const isDataSchemaRel = (rel) =>
      rel.toLowerCase().startsWith('schemas/') ||
      rel.toLowerCase().endsWith('.dschema.ts');
    const allTsFiles = collectFiles(
      ASSETS_DIR,
      (n) => n.toLowerCase().endsWith('.ts') && !n.toLowerCase().endsWith('.d.ts'),
    );
    const dataSchemaFiles = allTsFiles.filter(isDataSchemaRel);
    const scriptFiles = allTsFiles.filter((rel) => !isDataSchemaRel(rel));
    const dataAssetFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.ddata.json'),
    );
    const dataTableFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.dtable.json'),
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

    // Verify dojo/script v2 boundary: zero legacy renderer or engine internal imports
    const sdkSource = fs.readFileSync(
      path.join(PROJECT_ROOT, 'src/engine/scripting/sdk.ts'),
      'utf8',
    );
    assert.ok(
      !/from\s+['"]three['"]|world\/Entity|world\/DojoWorld|vfx\/VfxWorldRuntime/.test(sdkSource),
      'src/engine/scripting/sdk.ts must remain backend-agnostic (zero renderer / legacy runtime imports)',
    );
    for (const rel of [...scriptFiles, ...dataSchemaFiles]) {
      const src = fs.readFileSync(path.join(ASSETS_DIR, rel), 'utf8');
      const importRegex = /from\s+['"]([^'"]+)['"]/g;
      let m;
      while ((m = importRegex.exec(src)) !== null) {
        const spec = m[1];
        if (spec === 'three' || spec.startsWith('three/') || spec.includes('src/engine')) {
          errors.push(
            `[${rel}] Forbidden import "${spec}": gameplay scripts and data schemas must only import from 'dojo/script' or relative helpers.`,
          );
        }
      }
    }

    // --- 1b. Data Schemas, DataAssets (*.ddata.json), DataTables (*.dtable.json) ---
    await dataSchemaRegistry.preloadAll(dataSchemaFiles);
    for (const rel of dataSchemaFiles) {
      const modRec = dataSchemaRegistry.getModuleRecord(rel);
      if (!modRec || modRec.error || modRec.schemas.length === 0) {
        errors.push(
          `[${rel}] DataSchema failed to load: ${modRec?.error ?? 'no defineDataSchema exports found'}`,
        );
      }
    }
    for (const rel of dataAssetFiles) {
      const raw = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, rel), 'utf8'));
      const doc = normalizeDataAssetDoc(raw);
      const schemaRec = doc.schemaId ? dataSchemaRegistry.getSchema(doc.schemaId) : undefined;
      if (doc.schemaId && !schemaRec) {
        errors.push(`[${rel}] Unknown DataSchema id "${doc.schemaId}"`);
      }
      if (doc.schemaPath && !assetExists(doc.schemaPath)) {
        errors.push(`[${rel}] Missing schemaPath "${doc.schemaPath}"`);
      }
      if (schemaRec?.definition) {
        for (const ref of collectDataAssetReferences(doc, schemaRec.definition)) {
          if (!assetExists(ref.value)) {
            errors.push(`[${rel}] References missing asset "${ref.value}" (${ref.fieldPath})`);
          }
        }
      }
    }
    for (const rel of dataTableFiles) {
      const raw = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, rel), 'utf8'));
      const doc = normalizeDataTableDoc(raw);
      const schemaRec = doc.rowSchemaId ? dataSchemaRegistry.getSchema(doc.rowSchemaId) : undefined;
      if (doc.rowSchemaId && !schemaRec) {
        errors.push(`[${rel}] Unknown row DataSchema id "${doc.rowSchemaId}"`);
      }
      if (doc.rowSchemaPath && !assetExists(doc.rowSchemaPath)) {
        errors.push(`[${rel}] Missing rowSchemaPath "${doc.rowSchemaPath}"`);
      }
      if (schemaRec?.definition) {
        for (const ref of collectDataTableReferences(doc, schemaRec.definition)) {
          if (!assetExists(ref.value)) {
            errors.push(`[${rel}] References missing asset "${ref.value}" (${ref.fieldPath})`);
          }
        }
      }
    }

    assert.equal(
      errors.length,
      0,
      `Static scene validation failed:\n${errors.join('\n')}`,
    );
    console.log('PASS: All scenes, prefabs, scripts, and references are valid (dojo/script v2 isolated).');
    const playground = docsByPath.get('scenes/Playground.dscene.json');
    assert.ok(playground, 'Expected the Playground script fixtures');
    await verifyBrowserPieScripts(vite, resolveScenePrefabs(playground, prefabLookup).entities);
    await verifyHealthAndHitDetectionBrowserPie(vite);
    const schoolGirlScene = docsByPath.get('scenes/SchoolGirl_Locomotion.dscene.json');
    assert.ok(schoolGirlScene, 'Expected SchoolGirl_Locomotion.dscene.json');
    await verifyPieMotionSourceAfterPrefabReload(vite, schoolGirlScene, prefabLookup);
    await verifySchoolGirlAbilitiesBrowserPie(
      vite,
      resolveScenePrefabs(schoolGirlScene, prefabLookup).entities,
    );

    // --- 2. Static Validation: VFX Assets (*.dvfx.json) ---
    const vfxFiles = collectFiles(ASSETS_DIR, (n) =>
      n.toLowerCase().endsWith('.dvfx.json'),
    );
    console.log(`--- 2. VFX Static Validation (${vfxFiles.length} vfx assets) ---`);
    assert.ok(
      vfxFiles.length >= 4,
      `Expected at least 4 sample .dvfx.json assets, found ${vfxFiles.length}`,
    );

    const knownMods = getKnownVfxModuleSets();
    const knownProc = getKnownProceduralVfxLayerTypes();
    const builtinUris = listBuiltinVfxUris().all;

    for (const relVfx of vfxFiles) {
      const rawText = fs.readFileSync(path.join(ASSETS_DIR, relVfx), 'utf8');
      const parsed = JSON.parse(rawText);
      const issues = validateVfxDoc(parsed, {
        initTypes: knownMods.initTypes,
        updateTypes: knownMods.updateTypes,
        proceduralTypes: knownProc,
        builtinUris,
      });
      const vfxErrors = issues.filter((it) => it.severity === 'error');
      assert.equal(
        vfxErrors.length,
        0,
        `VFX validation failed for "${relVfx}":\n${vfxErrors.map((e) => `  ${e.path}: ${e.message}`).join('\n')}`,
      );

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
      normalizeVfxDoc(parsed);
    }
    console.log(`PASS: All ${vfxFiles.length} VFX assets and external asset references are valid.`);

    // --- 3. CommandBus & Undo/Redo Round-Trip Determinism ---
    console.log('--- 3. CommandBus & Undo/Redo Determinism ---');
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
    await verifyPrefabPropOverrides(vite, applySceneCommand, SceneCommandHistory, resolveScenePrefabs);
    await verifyEntityMobilityAndScriptSync(vite);
  } finally {
    await vite.close();
  }

  // Cloth uses the real shipped skin/animation fixtures and fresh per-instance solver state.
  const cloth = spawnSync(process.execPath, ['tools/verify_cloth.mjs'], {
    cwd: PROJECT_ROOT, stdio: 'inherit', env: withCargoPath(process.env),
  });
  if (cloth.error) throw cloth.error;
  assert.equal(cloth.status, 0, 'Cloth asset and deterministic simulation verification failed');

  // --- 4. Native Single-Kernel Headless Verification ---
  runNativeDojoCliVerify();

  console.log('\nALL SCENE / PREFAB / SCRIPT / VFX / NATIVE VERIFICATION CHECKS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
