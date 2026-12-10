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
  const step = (host, entered) => host.step({
    type: 'PieScriptStep', runId: 1, dt: 1 / 60, elapsedTime: elapsedTime += 1 / 60,
    moveAxisX: 0, moveAxisY: 0, keysDownMask: 0, keysPressedMask: 0, player: null,
    triggers: entered === undefined ? [] : [{ entered, triggerEntityId, otherEntityId }],
  });

  const first = makeHost();
  await first.start();
  step(first);
  assert.ok(outputs.get('demo_beacon')?.rotation.some((v) => v !== 0), 'Rotator.ts must run even without a trigger');
  assert.ok(!outputs.has(doorId), 'A stationary door must not submit a transform');
  step(first, true);
  for (let i = 0; i < 90; i++) step(first);
  assert.ok(outputs.get(doorId).position[1] > baseY + 2.5, 'SlidingDoor.ts must open on enter');
  step(first, false);
  for (let i = 0; i < 90; i++) step(first);
  assert.ok(Math.abs(outputs.get(doorId).position[1] - baseY) < 0.05, 'SlidingDoor.ts must close on exit');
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
      if (!modRec || modRec.error || modRec.schemaIds.length === 0) {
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
      for (const ref of collectDataAssetReferences(doc, schemaRec?.definition)) {
        if (!assetExists(ref)) {
          errors.push(`[${rel}] References missing asset "${ref}"`);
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
      for (const ref of collectDataTableReferences(doc, schemaRec?.definition)) {
        if (!assetExists(ref)) {
          errors.push(`[${rel}] References missing asset "${ref}"`);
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
