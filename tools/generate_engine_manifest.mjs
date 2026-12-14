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

function classifyAssetKind(relPath) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.dscene.json')) return 'scene';
  if (lower.endsWith('.dprefab.json')) return 'prefab';
  if (lower.endsWith('.ddata.json')) return 'data_asset';
  if (lower.endsWith('.dtable.json')) return 'data_table';
  if (lower.endsWith('.ts') && !lower.endsWith('.d.ts')) {
    if (lower.startsWith('schemas/') || lower.endsWith('.dschema.ts')) return 'data_schema';
    return 'script';
  }
  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) return 'model';
  if (lower.endsWith('.danim')) return 'animation';
  if (lower.endsWith('.dschema.json')) return 'pose_schema';
  if (lower.endsWith('.dmm.json')) return 'motion_db';
  if (lower.endsWith('.dnorm.json')) return 'normalization_set';
  if (lower.endsWith('.dchooser.json')) return 'motion_chooser';
  if (lower.endsWith('.dabp.json')) return 'anim_blueprint';
  if (lower.endsWith('.dvfx.json')) return 'vfx';
  return null;
}

function scanAssets(dir, relBase = '') {
  const grouped = {
    scene: [],
    prefab: [],
    script: [],
    data_schema: [],
    data_asset: [],
    data_table: [],
    model: [],
    animation: [],
    anim_blueprint: [],
    pose_schema: [],
    motion_db: [],
    normalization_set: [],
    motion_chooser: [],
    vfx: [],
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
        const kind = classifyAssetKind(toPosix(rel));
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
            mobility: { type: 'string', enum: ['static', 'movable'] },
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

function buildVfxJsonSchema(vfxModules, builtinUris, proceduralDefs) {
  const initTypes = vfxModules.init.map((m) => m.type);
  const updateTypes = vfxModules.update.map((m) => m.type);
  const proceduralTypes = proceduralDefs.map((p) => p.type);

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://dojo.local/schemas/vfx.schema.json',
    title: 'Dojo Stylized Anime VFX Document (*.dvfx.json)',
    type: 'object',
    required: ['version', 'name', 'duration', 'loop', 'layers'],
    properties: {
      version: { const: 1 },
      name: { type: 'string', minLength: 1 },
      description: { type: 'string' },
      duration: { type: 'number', exclusiveMinimum: 0 },
      loop: { type: 'boolean' },
      playbackSpeed: { type: 'number', minimum: 0 },
      steppedFps: { type: 'number', minimum: 0, maximum: 60 },
      params: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          required: ['type', 'default'],
          properties: {
            type: { enum: ['number', 'color', 'boolean', 'vec3', 'string'] },
            default: {},
            label: { type: 'string' },
            min: { type: 'number' },
            max: { type: 'number' },
            step: { type: 'number' },
          },
        },
      },
      layers: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'kind'],
          properties: {
            id: { type: 'string', minLength: 1 },
            name: { type: 'string' },
            enabled: { type: 'boolean' },
            kind: { enum: ['mesh', 'particles', 'ribbon', 'light', 'procedural'] },
            steppedFps: { type: 'number', minimum: 0, maximum: 60 },
            timing: {
              type: 'object',
              properties: {
                delay: { type: 'number', minimum: 0 },
                duration: { type: 'number', exclusiveMinimum: 0 },
                loop: { type: 'boolean' },
              },
            },
            transform: { type: 'object' },
            mesh: { type: 'string' },
            maxParticles: { type: 'integer', minimum: 1, maximum: 2048 },
            space: { enum: ['local', 'world'] },
            spawn: { type: 'object' },
            init: {
              type: 'array',
              items: {
                type: 'object',
                required: ['type'],
                properties: {
                  type: { enum: initTypes },
                  enabled: { type: 'boolean' },
                },
              },
            },
            update: {
              type: 'array',
              items: {
                type: 'object',
                required: ['type'],
                properties: {
                  type: { enum: updateTypes },
                  enabled: { type: 'boolean' },
                },
              },
            },
            render: { type: 'object' },
            mode: { enum: ['trail', 'weaponArc'] },
            proceduralType: { enum: proceduralTypes },
            props: { type: 'object' },
            material: {
              type: 'object',
              properties: {
                preset: { enum: ['anime_uber'] },
                blend: { enum: ['premultiplied', 'additive', 'alpha', 'multiply'] },
                doubleSided: { type: 'boolean' },
                depthWrite: { type: 'boolean' },
                depthTest: { type: 'boolean' },
                mainTex: { type: 'string' },
                maskTex: { type: 'string' },
                dissolveTex: { type: 'string' },
                distortionTex: { type: 'string' },
                polarUv: { type: 'boolean' },
                cameraOffset: { type: 'number' },
                depthFade: { type: 'number', minimum: 0 },
                dissolve: { type: 'object' },
                colorRamp: { type: 'object' },
                fresnel: { type: 'object' },
                vertexNoise: { type: 'object' },
                intersection: { type: 'object' },
              },
            },
          },
        },
      },
    },
    'x-dojo-builtins': {
      textures: [...builtinUris.textures],
      meshes: [...builtinUris.meshes],
      proceduralLayers: proceduralTypes,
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
    const { isScriptDefinition, serializeScriptDefinition, isDataSchemaDefinition } =
      await vite.ssrLoadModule('/src/engine/scripting/sdk.ts');
    const { serializeDataSchema } = await vite.ssrLoadModule(
      '/src/engine/data/DataSchema.ts',
    );
    const {
      serializeVfxModuleRegistry,
      listBuiltinVfxUris,
      listProceduralVfxLayerMeta,
    } = await vite.ssrLoadModule('/src/engine/vfx/index.ts');

    const components = serializeComponentRegistry();
    const vfxModules = serializeVfxModuleRegistry();
    const vfxBuiltinUris = listBuiltinVfxUris();
    const vfxProceduralDefs = listProceduralVfxLayerMeta().map((d) => ({
      type: d.type,
      label: d.label,
      description: d.description,
      defaultProps: d.defaultProps,
    }));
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

    const dataSchemas = [];
    for (const relSchema of assets.data_schema) {
      try {
        const mod = await vite.ssrLoadModule(`/assets/${relSchema}`);
        for (const [expName, expVal] of Object.entries(mod)) {
          if (isDataSchemaDefinition(expVal)) {
            dataSchemas.push({
              path: relSchema,
              exportName: expName,
              ...serializeDataSchema(expVal),
            });
          }
        }
      } catch (err) {
        dataSchemas.push({
          path: relSchema,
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
        dataSchemaFiles: 'assets/schemas/*.ts',
        dataAssetFiles: 'assets/data/*.ddata.json',
        dataTableFiles: 'assets/data/*.dtable.json',
        vfxFiles: 'assets/vfx/*.dvfx.json',
        scriptSdkImport: "import { defineScript, prop, signal } from 'dojo/script';",
        dataSchemaSdkImport: "import { defineDataSchema, prop } from 'dojo/script';",
        builtInSignals: ['onTriggerEnter', 'onTriggerExit'],
        builtInAnimNotifies: ['vfx_spawn', 'vfx_state'],
      },
      commands: [
        'scene.createEntity',
        'scene.deleteEntity',
        'scene.duplicateEntity',
        'scene.reparentEntity',
        'scene.renameEntity',
        'scene.setEntityEnabled',
        'scene.setEntityMobility',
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
        'prefab.setComponentProp',
        'prefab.revertComponentProp',
        'prefab.revertOverrides',
        'prefab.convertEntityToInstance',
      ],
      components,
      scripts,
      dataSchemas,
      vfx: {
        schemaFile: '.dojo/vfx.schema.json',
        blendModes: ['premultiplied', 'additive', 'alpha', 'multiply'],
        layerKinds: ['mesh', 'particles', 'ribbon', 'light', 'procedural'],
        builtinTextures: [...vfxBuiltinUris.textures],
        builtinMeshes: [...vfxBuiltinUris.meshes],
        proceduralLayers: vfxProceduralDefs,
        modules: vfxModules,
      },
      assets,
    };

    const sceneSchema = buildSceneJsonSchema(components);
    const vfxSchema = buildVfxJsonSchema(
      vfxModules,
      vfxBuiltinUris,
      vfxProceduralDefs,
    );

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const manifestPath = path.join(OUT_DIR, 'manifest.json');
    const schemaPath = path.join(OUT_DIR, 'scene.schema.json');
    const vfxSchemaPath = path.join(OUT_DIR, 'vfx.schema.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    fs.writeFileSync(schemaPath, JSON.stringify(sceneSchema, null, 2) + '\n', 'utf8');
    fs.writeFileSync(vfxSchemaPath, JSON.stringify(vfxSchema, null, 2) + '\n', 'utf8');

    if (!quiet) {
      console.log(
        `Generated .dojo/manifest.json (${components.length} components, ${scripts.length} scripts, ${assets.scene.length} scenes, ${assets.prefab.length} prefabs, ${assets.vfx.length} vfx)`,
      );
      console.log('Generated .dojo/scene.schema.json');
      console.log('Generated .dojo/vfx.schema.json');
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
