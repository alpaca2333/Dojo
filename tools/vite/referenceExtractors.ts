import fs from 'node:fs/promises';
import ts from 'typescript';
import { getComponentDef } from '../../src/engine/scene/ComponentRegistry';
import {
  resolveScenePrefabs,
  indexPrefabComponentTargets,
} from '../../src/engine/scene/PrefabResolver';
import type { SceneDocument } from '../../src/engine/scene/SceneTypes';
import type { ReferenceLocation } from '../../src/engine/assets/AssetReferences';

export function assetPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const path = value.replaceAll('\\', '/');
  if (!path || /[:\x00-\x1f]/.test(path) || path.split('/').some((s) => !s || s === '.' || s === '..'))
    return;
  return path;
}
export const isSource = (p: string) =>
  /(?:\.(?:dscene|dprefab|dmm|dnorm|dchooser|dabp|dvfx|dmesh|dmat|dcloth|dphysics|ddata|dtable)\.json|\.danim|(?<!\.d)\.ts)$/i.test(p);
const esc = (s: string) => s.replaceAll('~', '~0').replaceAll('/', '~1');

// Never decode or copy the binary animation tracks to inspect editor metadata.
export async function readDanimMetadata(file: string, size: number) {
  const fd = await fs.open(file);
  try {
    const read = async (pos: number, length: number) => {
      const buf = Buffer.alloc(length);
      for (let n = 0; n < length; ) {
        const { bytesRead } = await fd.read(buf, n, length - n, pos + n);
        if (!bytesRead) throw Error('Truncated DANIM');
        n += bytesRead;
      }
      return buf;
    };
    const h = await read(0, 16),
      n = h.readUInt32LE(8);
    if (
      h.readUInt32LE() !== 0x4d4e4144 ||
      h.readUInt16LE(4) !== 1 ||
      n % 4 ||
      16 + n + h.readUInt32LE(12) > size
    )
      throw Error('Invalid DANIM header');
    return JSON.parse((await read(16, n)).toString());
  } finally {
    await fd.close();
  }
}

type DataFieldRefNode =
  | { kind: 'asset'; defaultValue?: string }
  | { kind: 'struct'; fields: Record<string, DataFieldRefNode> }
  | { kind: 'array'; item: DataFieldRefNode };

/** Only literal prop.asset declarations in defineScript/defineDataSchema; never import gameplay code. */
export function scriptFields(
  file: string,
  text: string,
  onDefault?: (pointer: string, value: string, start: number, end: number) => void,
) {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // The parser can recover a partial object even from broken TypeScript; don't publish that as complete.
  const syntax = (ast as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  if (syntax?.length) throw Error(ts.flattenDiagnosticMessageText(syntax[0].messageText, '\n'));
  const fields: Record<string, string> = Object.create(null);
  const member = (obj: ts.Node | undefined, key: string) => {
    if (!obj) return;
    if (!ts.isObjectLiteralExpression(obj)) throw Error(`Non-literal container for ${key}`);
    let value: ts.Expression | undefined;
    for (const p of obj.properties) {
      if (!p.name || ts.isComputedPropertyName(p.name)) throw Error(`Ambiguous declaration of ${key}`);
      if ((!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)) || p.name.text !== key) continue;
      if (value || !ts.isPropertyAssignment(p)) throw Error(`Ambiguous declaration of ${key}`);
      value = p.initializer;
    }
    return value;
  };
  const propNames = new Set<string>(),
    defineNames = new Set<string>(),
    dataSchemaDefineNames = new Set<string>();
  for (const s of ast.statements)
    if (
      ts.isImportDeclaration(s) &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      s.moduleSpecifier.text === 'dojo/script'
    ) {
      const imports = s.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports))
        for (const i of imports.elements) {
          const name = (i.propertyName ?? i.name).text;
          if (name === 'prop') propNames.add(i.name.text);
          if (name === 'defineScript') defineNames.add(i.name.text);
          if (name === 'defineDataSchema') dataSchemaDefineNames.add(i.name.text);
        }
    }

  const parsePropNode = (expr: ts.Expression, pointer: string): DataFieldRefNode | null => {
    if (
      !ts.isCallExpression(expr) ||
      !ts.isPropertyAccessExpression(expr.expression) ||
      !propNames.has(expr.expression.expression.getText(ast))
    ) {
      return null;
    }
    const kindName = expr.expression.name.text;
    if (kindName === 'asset') {
      const d = member(expr.arguments[1], 'default');
      const val = d && ts.isStringLiteralLike(d) ? d.text : '';
      if (d && ts.isStringLiteralLike(d)) {
        onDefault?.(pointer, d.text, d.getStart(ast), d.end);
      }
      return { kind: 'asset', defaultValue: val };
    }
    if (kindName === 'struct' && expr.arguments[0] && ts.isObjectLiteralExpression(expr.arguments[0])) {
      const childFields: Record<string, DataFieldRefNode> = Object.create(null);
      for (const p of expr.arguments[0].properties) {
        if (!ts.isPropertyAssignment(p) || (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name))) continue;
        const k = p.name.text;
        const parsed = parsePropNode(p.initializer, `${pointer}/${esc(k)}`);
        if (parsed) childFields[k] = parsed;
      }
      return { kind: 'struct', fields: childFields };
    }
    if (kindName === 'array' && expr.arguments[0]) {
      const itemNode = parsePropNode(expr.arguments[0], `${pointer}/__item`);
      if (itemNode) return { kind: 'array', item: itemNode };
    }
    return null;
  };

  for (const s of ast.statements)
    if (
      ts.isExportAssignment(s) &&
      ts.isCallExpression(s.expression) &&
      defineNames.has(s.expression.expression.getText(ast))
    ) {
      const config = s.expression.arguments[0];
      if (
        !config ||
        !ts.isObjectLiteralExpression(config) ||
        config.properties.some(ts.isSpreadAssignment)
      )
        throw Error('Non-literal script definition');
      const props = member(config, 'props');
      if (props && !ts.isObjectLiteralExpression(props)) throw Error('Non-literal script props schema');
      const seen = new Set<string>();
      if (props && ts.isObjectLiteralExpression(props))
        for (const p of props.properties) {
          if (!ts.isPropertyAssignment(p) || (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)))
            throw Error('Non-literal script prop');
          const key = p.name.text;
          if (seen.has(key)) throw Error(`Ambiguous script prop: ${key}`);
          seen.add(key);
          const call = p.initializer;
          if (
            ts.isCallExpression(call) &&
            ts.isPropertyAccessExpression(call.expression) &&
            propNames.has(call.expression.expression.getText(ast)) &&
            call.expression.name.text === 'asset'
          ) {
            const d = member(call.arguments[1], 'default');
            fields[key] = d && ts.isStringLiteralLike(d) ? d.text : '';
            if (d && ts.isStringLiteralLike(d))
              onDefault?.(`/props/${esc(key)}/default`, d.text, d.getStart(ast), d.end);
          }
        }
      return fields;
    }

  const dataSchemas: Record<string, Record<string, DataFieldRefNode>> = Object.create(null);
  let foundDataSchema = false;
  const collectDataSchemaCall = (call: ts.CallExpression) => {
    if (!dataSchemaDefineNames.has(call.expression.getText(ast))) return;
    const config = call.arguments[0];
    if (!config || !ts.isObjectLiteralExpression(config)) return;
    const idNode = member(config, 'id');
    const schemaId = idNode && ts.isStringLiteralLike(idNode) ? idNode.text : '';
    if (!schemaId) return;
    foundDataSchema = true;
    const fieldsExpr = member(config, 'fields');
    const schemaFields: Record<string, DataFieldRefNode> = Object.create(null);
    if (fieldsExpr && ts.isObjectLiteralExpression(fieldsExpr)) {
      for (const p of fieldsExpr.properties) {
        if (!ts.isPropertyAssignment(p) || (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name))) continue;
        const k = p.name.text;
        const parsed = parsePropNode(p.initializer, `/schemas/${esc(schemaId)}/${esc(k)}/default`);
        if (parsed) schemaFields[k] = parsed;
      }
    }
    dataSchemas[schemaId] = schemaFields;
  };
  for (const s of ast.statements) {
    if (ts.isExportAssignment(s) && ts.isCallExpression(s.expression)) {
      collectDataSchemaCall(s.expression);
    } else if (ts.isVariableStatement(s)) {
      for (const decl of s.declarationList.declarations) {
        if (decl.initializer && ts.isCallExpression(decl.initializer)) {
          collectDataSchemaCall(decl.initializer);
        }
      }
    }
  }
  const normFile = file.replaceAll('\\', '/').toLowerCase();
  if (foundDataSchema || normFile.startsWith('schemas/') || normFile.endsWith('.dschema.ts')) {
    return { __dojoDataSchemas: dataSchemas } as unknown as Record<string, string>;
  }

  throw Error('Script schema is not statically resolvable');
}

type Json = Record<string, any>; // Input is heterogeneous serialized asset data, not a runtime document.
export async function extractReferences(
  sourcePath: string,
  doc: Json,
  loadDefinition: (p: string) => Promise<Json>,
) {
  const edges: ReferenceLocation[] = [],
    warnings = new Set<string>();
  const add = (
    value: unknown,
    fieldPath: string,
    usage: string,
    context?: Partial<Pick<ReferenceLocation, 'entityId' | 'entityName' | 'nodeId'>>,
  ) => {
    const targetPath = assetPath(value);
    if (targetPath) edges.push({ sourcePath, targetPath, fieldPath, usage, ...context });
  };
  const suffix = sourcePath.toLowerCase();
  const walkDataNodeRefs = (
    node: DataFieldRefNode,
    value: unknown,
    fieldPath: string,
  ) => {
    if (node.kind === 'asset') {
      add(value, fieldPath, 'property');
    } else if (node.kind === 'struct' && value && typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as Json;
      for (const [k, childNode] of Object.entries(node.fields)) {
        walkDataNodeRefs(childNode, obj[k], `${fieldPath}/${esc(k)}`);
      }
    } else if (node.kind === 'array' && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        walkDataNodeRefs(node.item, value[i], `${fieldPath}/${i}`);
      }
    }
  };

  if (suffix.endsWith('.ts')) {
    const schemas = (doc as Json).__dojoDataSchemas as
      | Record<string, Record<string, DataFieldRefNode>>
      | undefined;
    if (schemas) {
      const walkDefault = (node: DataFieldRefNode, pointer: string) => {
        if (node.kind === 'asset') {
          add(node.defaultValue, pointer, 'scriptDefault');
        } else if (node.kind === 'struct') {
          for (const [k, child] of Object.entries(node.fields)) {
            walkDefault(child, `${pointer}/${esc(k)}`);
          }
        } else if (node.kind === 'array') {
          walkDefault(node.item, `${pointer}/__item`);
        }
      };
      for (const [schemaId, schemaFields] of Object.entries(schemas)) {
        for (const [k, node] of Object.entries(schemaFields)) {
          walkDefault(node, `/schemas/${esc(schemaId)}/${esc(k)}/default`);
        }
      }
    } else {
      for (const [key, value] of Object.entries(doc))
        add(value, `/props/${esc(key)}/default`, 'scriptDefault');
    }
  } else if (suffix.endsWith('.ddata.json')) {
    add(doc.schemaPath, '/schemaPath', 'dataSchema');
    const sp = assetPath(doc.schemaPath);
    if (sp && typeof doc.schemaId === 'string' && doc.data && typeof doc.data === 'object') {
      try {
        const schemaDoc = await loadDefinition(sp);
        const schemaFields = (schemaDoc as Json).__dojoDataSchemas?.[doc.schemaId] as
          | Record<string, DataFieldRefNode>
          | undefined;
        if (schemaFields) {
          for (const [k, node] of Object.entries(schemaFields)) {
            walkDataNodeRefs(node, doc.data[k], `/data/${esc(k)}`);
          }
        }
      } catch {
        warnings.add(`Unknown data schema: ${sp}`);
      }
    }
  } else if (suffix.endsWith('.dtable.json')) {
    add(doc.rowSchemaPath, '/rowSchemaPath', 'dataSchema');
    const sp = assetPath(doc.rowSchemaPath);
    if (sp && typeof doc.rowSchemaId === 'string' && doc.rows && typeof doc.rows === 'object') {
      try {
        const schemaDoc = await loadDefinition(sp);
        const schemaFields = (schemaDoc as Json).__dojoDataSchemas?.[doc.rowSchemaId] as
          | Record<string, DataFieldRefNode>
          | undefined;
        if (schemaFields) {
          for (const [rowKey, rowVal] of Object.entries(doc.rows as Record<string, Json>)) {
            if (!rowVal || typeof rowVal !== 'object') continue;
            for (const [k, node] of Object.entries(schemaFields)) {
              walkDataNodeRefs(node, rowVal[k], `/rows/${esc(rowKey)}/${esc(k)}`);
            }
          }
        }
      } catch {
        warnings.add(`Unknown data schema: ${sp}`);
      }
    }
  } else if (/\.d(scene|prefab)\.json$/.test(suffix)) {
    for (const [i, e] of (doc as SceneDocument).entities.entries()) {
      const at = `/entities/${i}`,
        ctx = { entityId: e.id, entityName: e.name };
      add(e.prefab, `${at}/prefab`, 'prefab', ctx);
      const props = async (type: string, values: Json, prefix: string, script?: string) => {
        let fields: Json | undefined;
        if (
          type === 'script' &&
          assetPath(script) &&
          Object.keys(values).some((k) => k !== 'script' && k !== '__enabled')
        ) {
          try {
            fields = await loadDefinition(assetPath(script)!);
          } catch {
            warnings.add(`Unknown script schema: ${script}`);
          }
        }
        const schema = getComponentDef(type)?.props;
        if (type === 'modelMesh' && Array.isArray(values.materialOverrides)) {
          for (const [i, slot] of values.materialOverrides.entries()) add(slot?.material, `${prefix}/materialOverrides/${i}/material`, 'material', ctx);
        }
        for (const [key, v] of Object.entries(values)) {
          if (type === 'script' && key === 'script') continue;
          if (schema?.[key]?.kind === 'asset' || (fields && Object.hasOwn(fields, key)))
            add(v, `${prefix}/${esc(key)}`, 'property', ctx);
        }
      };
      for (const [j, c] of (e.components ?? []).entries()) {
        const p = `${at}/components/${j}`,
          script = c.script || (c.props?.script as string);
        if (c.type === 'script')
          add(script, c.script ? `${p}/script` : `${p}/props/script`, 'scriptMount', ctx);
        if (c.type === 'script' && c.script && c.props?.script)
          add(c.props.script, `${p}/props/script`, 'scriptFallback', ctx);
        await props(c.type, c.props ?? {}, `${p}/props`, script);
      }
      let resolved: ReturnType<typeof resolveScenePrefabs> | undefined;
      const patch = async (values: Json, p: string, child?: string) => {
        for (const [key, v] of Object.entries(values)) {
          const loc = `${p}/${esc(key)}`,
            type = key.split(':')[0];
          let script: string | undefined;
          if (key.toLowerCase().endsWith('.ts') && assetPath(key)) {
            script = key;
            add(key, loc, 'overrideKey', ctx);
          } else if (type === 'script') {
            if (!resolved) {
              const defs = new Map<string, SceneDocument>();
              const load = async (p: string) => {
                if (defs.has(p)) return;
                const d = (await loadDefinition(p)) as SceneDocument;
                defs.set(p, d);
                for (const ent of d.entities) if (ent.prefab) await load(ent.prefab);
              };
              try {
                if (e.prefab) await load(e.prefab);
                resolved = resolveScenePrefabs(
                  { ...doc, entities: [e] } as SceneDocument,
                  (p) => defs.get(p) ?? null,
                );
                if (resolved.issues.length) warnings.add('Incomplete prefab hierarchy');
              } catch {
                warnings.add(`Unresolved prefab: ${e.prefab}`);
              }
            }
            const ent = resolved?.entities.find((x) => x.id === (child ? `${e.id}/${child}` : e.id));
            const c = indexPrefabComponentTargets(ent?.components ?? []).get(key);
            script = c?.script || (c?.props?.script as string);
            if (!script) warnings.add(`Unresolved script override: ${key}`);
          }
          if (script || type === 'script') add(v.script, `${loc}/script`, 'scriptFallback', ctx);
          await props(script ? 'script' : type, v, loc, script);
        }
      };
      await patch(e.overrides?.self?.components ?? {}, `${at}/overrides/self/components`);
      for (const [id, o] of Object.entries(e.overrides?.children ?? {}))
        await patch(o.components ?? {}, `${at}/overrides/children/${esc(id)}/components`, id);
    }
  } else if (suffix.endsWith('.dmesh.json')) {
    add(doc.clothAsset, '/clothAsset', 'cloth');
    for (const [name, target] of Object.entries(doc.materialSlots ?? {})) add(target, `/materialSlots/${esc(name)}`, 'material');
  } else if (suffix.endsWith('.dmat.json')) {
    for (const [i, texture] of (doc.textures ?? []).entries()) add(texture.path, `/textures/${i}/path`, 'texture');
    add(doc.vertexShader, '/vertexShader', 'shader');
    if (doc.shader !== 'builtin:lfp') add(doc.shader, '/shader', 'shader');
  } else if (suffix.endsWith('.dcloth.json') || suffix.endsWith('.dphysics.json')) {
    add(doc.modelPath, '/modelPath', 'model');
    if (suffix.endsWith('.dcloth.json')) add(doc.physicsAsset, '/physicsAsset', 'physics');
  } else if (suffix.endsWith('.danim')) {
    add(doc.editor?.previewModelPath, '/editor/previewModelPath', 'preview');
    for (const key of ['notifies', 'notifyStates'])
      for (const [i, n] of (doc[key] ?? []).entries()) {
        if (['vfx_spawn', 'vfx_state'].includes(n.type))
          add(n.payload?.vfxPath, `/${key}/${i}/payload/vfxPath`, 'vfx', { nodeId: n.id });
        if (['SpawnVFX', 'TrailVFX', 'TimedVfx', 'PlayVfx'].includes(n.type))
          add(n.payload?.vfx, `/${key}/${i}/payload/vfx`, 'vfx', { nodeId: n.id });
      }
  } else if (suffix.endsWith('.dvfx.json')) {
    for (const [i, layer] of doc.layers.entries()) {
      if (!['mesh', 'ribbon', 'particles', 'light', 'procedural'].includes(layer.kind)) {
        warnings.add(`Unknown VFX layer kind at /layers/${i}`);
        continue;
      }
      if (layer.kind === 'light' || layer.kind === 'procedural') continue;
      const particles = layer.kind === 'particles';
      const obj = particles ? layer.render : layer,
        p = `/layers/${i}${particles ? '/render' : ''}`;
      if (layer.kind !== 'ribbon') add(obj?.mesh, `${p}/mesh`, 'mesh');
      for (const k of ['mainTex', 'maskTex', 'dissolveTex', 'distortionTex'])
        add(obj?.material?.[k], `${p}/material/${k}`, 'material');
    }
  } else {
    if (!suffix.endsWith('.dnorm.json')) add(doc.previewModelPath, '/previewModelPath', 'preview');
    if (suffix.endsWith('.dabp.json')) {
      add(doc.previewAnimPath, '/previewAnimPath', 'preview');
      for (const [i, n] of doc.nodes.entries()) {
        if (n.type === 'motion_matching') {
          add(n.params?.sourcePath, `/nodes/${i}/params/sourcePath`, 'motionSource', { nodeId: n.id });
        } else if (n.type === 'state_machine' && Array.isArray(n.params?.states)) {
          for (const [j, s] of n.params.states.entries()) {
            add(s?.clipPath, `/nodes/${i}/params/states/${j}/clipPath`, 'animation', { nodeId: n.id });
          }
        }
      }
    } else if (suffix.endsWith('.dmm.json')) {
      for (const k of ['schemaPath', 'normalizationSetPath']) add(doc[k], `/${k}`, 'database');
      for (const [i, a] of doc.assets.entries()) add(a.animPath, `/assets/${i}/animPath`, 'animation');
    } else if (suffix.endsWith('.dnorm.json')) {
      for (const [i, p] of doc.databases.entries()) add(p, `/databases/${i}`, 'database');
    } else if (suffix.endsWith('.dchooser.json')) {
      add(doc.fallbackDatabasePath, '/fallbackDatabasePath', 'database');
      for (const [i, t] of doc.tables.entries())
        for (const [j, r] of t.rows.entries())
          if (r.output?.type === 'database')
            add(r.output.databasePath, `/tables/${i}/rows/${j}/output/databasePath`, 'database', {
              nodeId: r.id,
            });
    }
  }
  return { edges, warnings: [...warnings] };
}
