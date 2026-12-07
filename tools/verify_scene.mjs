/**
 * Dojo Scene / Prefab / Script / VFX Static Validator & Native Deterministic Verification Suite.
 *
 * Verifies:
 *  1. Gameplay scripts (including reload), static assets, and asset API routes work under a Vite base path.
 *  2. Structural validity, asset reference integrity, and `dojo/script` v2 isolation for every
 *     `.dscene.json`, `.dprefab.json`, `.ts` script, and `.dvfx.json` asset.
 *  3. CommandBus + SceneCommandHistory Undo/Redo exact round-trip determinism.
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

    // --- 1. Static Validation: Scenes, Prefabs, Scripts (`dojo/script` v2 isolation) ---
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
    for (const rel of scriptFiles) {
      const src = fs.readFileSync(path.join(ASSETS_DIR, rel), 'utf8');
      const importRegex = /from\s+['"]([^'"]+)['"]/g;
      let m;
      while ((m = importRegex.exec(src)) !== null) {
        const spec = m[1];
        if (spec === 'three' || spec.startsWith('three/') || spec.includes('src/engine')) {
          errors.push(
            `[${rel}] Forbidden import "${spec}": gameplay scripts must only import from 'dojo/script' or relative helpers.`,
          );
        }
      }
    }

    assert.equal(
      errors.length,
      0,
      `Static scene validation failed:\n${errors.join('\n')}`,
    );
    console.log('PASS: All scenes, prefabs, scripts, and references are valid (dojo/script v2 isolated).');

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
  } finally {
    await vite.close();
  }

  // --- 4. Native Single-Kernel Headless Verification ---
  runNativeDojoCliVerify();

  console.log('\nALL SCENE / PREFAB / SCRIPT / VFX / NATIVE VERIFICATION CHECKS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
