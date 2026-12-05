/**
 * Generates Dojo's AI-Native Engine Capability Manifest (`.dojo/manifest.json`)
 * and JSON Schema (`.dojo/scene.schema.json`) directly from the live TypeScript
 * `ComponentRegistry`, all `assets/scripts/*.ts` definitions, and the `assets/` catalog.
 *
 * Usage: npm run manifest
 */
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'vite';

const PROJECT_ROOT = process.cwd();
const ASSETS_DIR = path.resolve(PROJECT_ROOT, 'assets');
const OUT_DIR = path.resolve(PROJECT_ROOT, '.dojo');

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function classifyAssetKind(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.dscene.json')) return 'scene';
  if (lower.endsWith('.dprefab.json')) return 'prefab';
  if (lower.endsWith('.ts') && !lower.endsWith('.d.ts')) return 'script';
  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) return 'model';
  if (lower.endsWith('.danim')) return 'animation';
  if (lower.endsWith('.dschema.json')) return 'pose_schema';
  if (lower.endsWith('.dmm.json')) return 'motion_db';
  if (lower.endsWith('.dnorm.json')) return 'normalization_set';
  if (lower.endsWith('.dchooser.json')) return 'motion_chooser';
  if (lower.endsWith('.dabp.json')) return 'anim_blueprint';
  return null;
}

function scanAssets(dir, relBase = '') {
  const grouped = {
    scene: [],
    prefab: [],
    script: [],
    model: [],
    animation: [],
    anim_blueprint: [],
    pose_schema: [],
    motion_db: [],
    normalization_set: [],
    motion_chooser: [],
  };
  if (!fs.existsSync(dir)) return grouped;

  const walk = (absDir, relDir) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (d.name.startsWith('.')) continue;
      const abs = path.join(absDir, d.name);
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isDirectory()) {
        walk(abs, rel);
      } else if (d.isFile()) {
        const kind = classifyAssetKind(d.name);
        if (kind && grouped[kind]) {
          grouped[kind].push(toPosix(rel));
        }
      }
    }
  };
  walk(dir, relBase);
  return grouped;
}

function buildSceneJsonSchema(componentSchemas) {
  const componentTypes = componentSchemas.map((c) => c.type);
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://dojo.local/schemas/scene.schema.json',
    title: 'Dojo Scene / Prefab Document (.dscene.json / .dprefab.json)',
    type: 'object',
    required: ['version', 'kind', 'name', 'entities'],
    properties: {
      version: { const: 1 },
      kind: { enum: ['scene', 'prefab'] },
      name: { type: 'string', minLength: 1 },
      worldSettings: {
        type: 'object',
        properties: {
          gravity: { $ref: '#/$defs/vec3' },
          skyPreset: { enum: ['daylight', 'studio', 'dusk', 'night'] },
          backgroundColor: { type: 'string' },
          fogEnabled: { type: 'boolean' },
          fogColor: { type: 'string' },
          fogNear: { type: 'number' },
          fogFar: { type: 'number' },
          environmentIntensity: { type: 'number' },
          defaultCameraEntity: { type: 'string' },
          lfpStyle: { type: 'object' },
        },
      },
      entities: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'name', 'parentId', 'transform', 'components'],
          properties: {
            id: { type: 'string', pattern: '^[a-zA-Z0-9_\\-/]+$' },
            name: { type: 'string' },
            parentId: { type: ['string', 'null'] },
            enabled: { type: 'boolean' },
            tags: { type: 'array', items: { type: 'string' } },
            prefab: { type: 'string' },
            overrides: { type: 'object' },
            transform: {
              type: 'object',
              required: ['position', 'rotation', 'scale'],
              properties: {
                position: { $ref: '#/$defs/vec3' },
                rotation: { $ref: '#/$defs/vec3' },
                scale: { $ref: '#/$defs/vec3' },
              },
            },
            components: {
              type: 'array',
              items: {
                type: 'object',
                required: ['type'],
                properties: {
                  type: { enum: componentTypes },
                  id: { type: 'string' },
                  enabled: { type: 'boolean' },
                  script: { type: 'string' },
                  props: { type: 'object' },
                },
              },
            },
          },
        },
      },
    },
    $defs: {
      vec3: {
        type: 'array',
        items: { type: 'number' },
        minItems: 3,
        maxItems: 3,
      },
    },
  };
}

export async function generateEngineManifest({ quiet = false } = {}) {
  const vite = await createServer({
    root: PROJECT_ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    const { serializeComponentRegistry } = await vite.ssrLoadModule(
      '/src/engine/scene/ComponentRegistry.ts',
    );
    const { isScriptDefinition, serializeScriptDefinition } =
      await vite.ssrLoadModule('/src/engine/scripting/sdk.ts');

    const components = serializeComponentRegistry();
    const assets = scanAssets(ASSETS_DIR);

    const scripts = [];
    for (const relScript of assets.script) {
      try {
        const mod = await vite.ssrLoadModule(`/assets/${relScript}`);
        if (isScriptDefinition(mod.default)) {
          scripts.push(serializeScriptDefinition(relScript, mod.default));
        }
      } catch (err) {
        scripts.push({
          path: relScript,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const manifest = {
      engine: 'Dojo',
      manifestVersion: 1,
      generatedAt: new Date().toISOString(),
      conventions: {
        sceneFiles: 'assets/scenes/*.dscene.json',
        prefabFiles: 'assets/prefabs/*.dprefab.json',
        scriptFiles: 'assets/scripts/*.ts',
        scriptSdkImport: "import { defineScript, prop, signal } from 'dojo/script';",
        builtInSignals: ['onTriggerEnter', 'onTriggerExit'],
      },
      commands: [
        'scene.createEntity',
        'scene.deleteEntity',
        'scene.duplicateEntity',
        'scene.reparentEntity',
        'scene.renameEntity',
        'scene.setEntityEnabled',
        'scene.setEntityTags',
        'scene.setTransform',
        'scene.setWorldSettings',
        'entity.addComponent',
        'entity.removeComponent',
        'entity.setComponentEnabled',
        'entity.setComponentProp',
        'entity.attachScript',
        'entity.detachScript',
        'prefab.unpack',
        'prefab.revertOverrides',
        'prefab.convertEntityToInstance',
      ],
      components,
      scripts,
      assets,
    };

    const sceneSchema = buildSceneJsonSchema(components);

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const manifestPath = path.join(OUT_DIR, 'manifest.json');
    const schemaPath = path.join(OUT_DIR, 'scene.schema.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    fs.writeFileSync(schemaPath, JSON.stringify(sceneSchema, null, 2) + '\n', 'utf8');

    if (!quiet) {
      console.log(
        `Generated .dojo/manifest.json (${components.length} components, ${scripts.length} scripts, ${assets.scene.length} scenes, ${assets.prefab.length} prefabs)`,
      );
      console.log('Generated .dojo/scene.schema.json');
    }
    return manifest;
  } finally {
    await vite.close();
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirectRun) {
  generateEngineManifest().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
