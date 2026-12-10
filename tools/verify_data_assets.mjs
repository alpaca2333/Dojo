/**
 * Unit verification for PropSchema struct/array coercion, DataSchema normalization,
 * DataAsset/DataTable reference collection, and ScriptDataStore runtime lookups.
 *
 * Usage: node tools/verify_data_assets.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'vite';

const PROJECT_ROOT = process.cwd();

async function main() {
  const vite = await createServer({
    root: PROJECT_ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    const { prop, clonePropDefault, coercePropValue, serializePropSchema } =
      await vite.ssrLoadModule('/src/engine/scene/PropSchema.ts');
    const { defineDataSchema, isDataSchemaDefinition, serializeDataSchema } =
      await vite.ssrLoadModule('/src/engine/data/DataSchema.ts');
    const {
      createDefaultDataAssetDoc,
      normalizeDataAssetDoc,
      createDefaultDataTableDoc,
      normalizeDataTableDoc,
      collectDataAssetReferences,
      collectDataTableReferences,
    } = await vite.ssrLoadModule('/src/engine/data/DataAssetTypes.ts');
    const { ScriptDataStore } = await vite.ssrLoadModule(
      '/src/engine/data/ScriptDataStore.ts',
    );
    const { scriptFields, extractReferences } = await vite.ssrLoadModule(
      '/tools/vite/referenceExtractors.ts',
    );

    // 1. PropSchema struct/array defaults, coercion, and serialization
    const testSchema = defineDataSchema({
      id: 'Test.ItemSchema',
      label: 'Item Schema',
      usage: 'both',
      fields: {
        name: prop.string('Sword'),
        rarity: prop.enum(['common', 'rare'] as const, 'common'),
        stats: prop.struct({
          atk: prop.number(10, { min: 1, max: 100 }),
          element: prop.enum(['none', 'fire'] as const, 'none'),
        }),
        effects: prop.array(
          prop.struct({
            vfx: prop.asset('vfx', { default: 'vfx/VFX_Qi_AAAAA.dvfx.json' }),
            scale: prop.number(1, { min: 0.1, max: 5 }),
          }),
          { default: [{ vfx: 'vfx/VFX_Qi_AAAAA.dvfx.json', scale: 1.5 }] },
        ),
      },
    });
    assert.equal(isDataSchemaDefinition(testSchema), true);

    const serialized = serializeDataSchema(testSchema);
    assert.equal(serialized.id, 'Test.ItemSchema');
    assert.equal(serialized.fields.stats.kind, 'struct');
    assert.equal(serialized.fields.effects.kind, 'array');

    const defaultStats = clonePropDefault(testSchema.fields.stats);
    assert.deepEqual(defaultStats, { atk: 10, element: 'none' });
    // Ensure deep clone does not share reference across calls
    defaultStats.atk = 99;
    assert.equal(clonePropDefault(testSchema.fields.stats).atk, 10);

    const coerced = coercePropValue(testSchema.fields.stats, {
      atk: 999,
      element: 'invalid_enum',
    });
    assert.deepEqual(coerced, { atk: 100, element: 'none' });

    const coercedArr = coercePropValue(testSchema.fields.effects, [
      { vfx: 'vfx/Custom.dvfx.json', scale: 0.01 },
    ]);
    assert.deepEqual(coercedArr, [{ vfx: 'vfx/Custom.dvfx.json', scale: 0.1 }]);

    // 2. DataAsset & DataTable normalization + reference extraction
    const assetDoc = createDefaultDataAssetDoc(testSchema, 'schemas/Test.ts');
    assert.equal(assetDoc.format, 'dojo-data-asset');
    assert.equal(assetDoc.data.name, 'Sword');
    const normalizedAsset = normalizeDataAssetDoc(
      { schemaId: 'Test.ItemSchema', data: { name: 'Axe', stats: { atk: 500 } } },
      testSchema,
    );
    assert.equal(normalizedAsset.data.name, 'Axe');
    assert.equal(normalizedAsset.data.stats.atk, 100);
    assert.deepEqual(collectDataAssetReferences(assetDoc, testSchema), [
      'vfx/VFX_Qi_AAAAA.dvfx.json',
    ]);

    const tableDoc = createDefaultDataTableDoc(testSchema, 'schemas/Test.ts');
    assert.equal(tableDoc.rowOrder.length, 1);
    const normalizedTable = normalizeDataTableDoc(
      {
        rowSchemaId: 'Test.ItemSchema',
        rowOrder: ['row_a', 'missing_row'],
        rows: {
          row_a: { name: 'A' },
          row_b: { name: 'B', effects: [{ vfx: 'vfx/VFX_Qi_AAAAA.dvfx.json', scale: 2 }] },
        },
      },
      testSchema,
    );
    assert.deepEqual(normalizedTable.rowOrder, ['row_a', 'row_b']);
    assert.deepEqual(collectDataTableReferences(normalizedTable, testSchema), [
      'vfx/VFX_Qi_AAAAA.dvfx.json',
    ]);

    // 3. ScriptDataStore lookup parity
    const store = new ScriptDataStore();
    store.setAsset('assets/data/Test.ddata.json', normalizedAsset);
    store.setTable('data/TestTable.dtable.json', normalizedTable);
    assert.equal(store.api.getAsset('data/Test.ddata.json').name, 'Axe');
    const view = store.api.getTable('assets/data/TestTable.dtable.json');
    assert.ok(view);
    assert.equal(view.size, 2);
    assert.equal(view.has('row_b'), true);
    assert.equal(store.api.getTableRow('data/TestTable.dtable.json', 'row_b').name, 'B');

    // 4. Static AST extractor on sample GameDataSchemas & sample JSON files
    const schemaSrc = fs.readFileSync(
      path.join(PROJECT_ROOT, 'assets/schemas/GameDataSchemas.ts'),
      'utf8',
    );
    const parsedSchemaFields = scriptFields('schemas/GameDataSchemas.ts', schemaSrc);
    const weaponsJson = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'assets/data/Weapons.dtable.json'), 'utf8'),
    );
    const refs = await extractReferences(
      'data/Weapons.dtable.json',
      weaponsJson,
      async (dep) => {
        if (dep === 'schemas/GameDataSchemas.ts') return parsedSchemaFields;
        throw new Error(`Unexpected dep ${dep}`);
      },
    );
    assert.equal(refs.warnings.length, 0);
    assert.ok(
      refs.edges.some((e) => e.targetPath === 'schemas/GameDataSchemas.ts' && e.usage === 'dataSchema'),
    );
    assert.ok(
      refs.edges.some((e) => e.targetPath === 'vfx/VFX_Qi_AAAAA.dvfx.json'),
    );
    assert.ok(
      refs.edges.some((e) => e.targetPath === 'animations/SchoolGirl/SchoolGirl_Attack_01.danim'),
    );

    const serializedProp = serializePropSchema(testSchema.fields);
    assert.equal(serializedProp.stats.kind, 'struct');
    console.log('PASS: DataSchema, PropSchema struct/array coercion, DataAsset/DataTable normalization, ScriptDataStore, and reference extraction verified.');
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
