import {
  buildDefaultProps,
  PropSchemaMap,
} from '../scene/PropSchema';
import {
  collectAssetRefsInPropValue,
  DataAssetRefLocation,
  DataSchemaDefinition,
} from './DataSchema';

export interface DataAssetDocument<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  format: 'dojo-data-asset';
  version: 1;
  schemaId: string;
  schemaPath?: string;
  data: T;
}

export interface DataTableDocument<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  format: 'dojo-data-table';
  version: 1;
  rowSchemaId: string;
  rowSchemaPath?: string;
  rowOrder: string[];
  rows: Record<string, T>;
}

export function createDefaultDataAssetDoc<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  schema: DataSchemaDefinition<PropSchemaMap>,
  schemaPath?: string,
): DataAssetDocument<T> {
  return {
    format: 'dojo-data-asset',
    version: 1,
    schemaId: schema.id,
    ...(schemaPath ? { schemaPath } : {}),
    data: buildDefaultProps(schema.fields) as T,
  };
}

export function normalizeDataAssetDoc(
  raw: Partial<DataAssetDocument> | null | undefined,
  schema?: DataSchemaDefinition<PropSchemaMap> | null,
): DataAssetDocument {
  const schemaId =
    typeof raw?.schemaId === 'string' && raw.schemaId.trim()
      ? raw.schemaId.trim()
      : schema?.id ?? '';
  const schemaPath =
    typeof raw?.schemaPath === 'string' && raw.schemaPath.trim()
      ? raw.schemaPath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      : undefined;
  const rawData =
    raw?.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : {};
  const data = schema
    ? buildDefaultProps(schema.fields, rawData)
    : { ...rawData };
  return {
    format: 'dojo-data-asset',
    version: 1,
    schemaId,
    ...(schemaPath ? { schemaPath } : {}),
    data,
  };
}

export function createDefaultDataTableDoc<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  schema: DataSchemaDefinition<PropSchemaMap>,
  schemaPath?: string,
): DataTableDocument<T> {
  return {
    format: 'dojo-data-table',
    version: 1,
    rowSchemaId: schema.id,
    ...(schemaPath ? { rowSchemaPath: schemaPath } : {}),
    rowOrder: ['Row_1'],
    rows: {
      Row_1: buildDefaultProps(schema.fields) as T,
    },
  };
}

export function normalizeDataTableDoc(
  raw: Partial<DataTableDocument> | null | undefined,
  schema?: DataSchemaDefinition<PropSchemaMap> | null,
): DataTableDocument {
  const rowSchemaId =
    typeof raw?.rowSchemaId === 'string' && raw.rowSchemaId.trim()
      ? raw.rowSchemaId.trim()
      : schema?.id ?? '';
  const rowSchemaPath =
    typeof raw?.rowSchemaPath === 'string' && raw.rowSchemaPath.trim()
      ? raw.rowSchemaPath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      : undefined;
  const rawRows =
    raw?.rows && typeof raw.rows === 'object' && !Array.isArray(raw.rows)
      ? (raw.rows as Record<string, unknown>)
      : {};

  const orderSet = new Set<string>();
  const rowOrder: string[] = [];
  if (Array.isArray(raw?.rowOrder)) {
    for (const k of raw.rowOrder) {
      if (typeof k === 'string' && k && Object.hasOwn(rawRows, k) && !orderSet.has(k)) {
        orderSet.add(k);
        rowOrder.push(k);
      }
    }
  }
  for (const k of Object.keys(rawRows)) {
    if (k && !orderSet.has(k)) {
      orderSet.add(k);
      rowOrder.push(k);
    }
  }

  const rows: Record<string, Record<string, unknown>> = {};
  for (const key of rowOrder) {
    const rawRow = rawRows[key];
    const obj =
      rawRow && typeof rawRow === 'object' && !Array.isArray(rawRow)
        ? (rawRow as Record<string, unknown>)
        : {};
    rows[key] = schema ? buildDefaultProps(schema.fields, obj) : { ...obj };
  }

  return {
    format: 'dojo-data-table',
    version: 1,
    rowSchemaId,
    ...(rowSchemaPath ? { rowSchemaPath } : {}),
    rowOrder,
    rows,
  };
}

export function collectDataAssetReferences(
  doc: DataAssetDocument,
  schema: DataSchemaDefinition<PropSchemaMap>,
): DataAssetRefLocation[] {
  const out: DataAssetRefLocation[] = [];
  for (const [key, def] of Object.entries(schema.fields)) {
    const escKey = key.replaceAll('~', '~0').replaceAll('/', '~1');
    collectAssetRefsInPropValue(def, doc.data[key], `/data/${escKey}`, out);
  }
  return out;
}

export function collectDataTableReferences(
  doc: DataTableDocument,
  schema: DataSchemaDefinition<PropSchemaMap>,
): DataAssetRefLocation[] {
  const out: DataAssetRefLocation[] = [];
  for (const rowKey of doc.rowOrder) {
    const row = doc.rows[rowKey];
    if (!row) continue;
    const escRow = rowKey.replaceAll('~', '~0').replaceAll('/', '~1');
    for (const [key, def] of Object.entries(schema.fields)) {
      const escKey = key.replaceAll('~', '~0').replaceAll('/', '~1');
      collectAssetRefsInPropValue(
        def,
        row[key],
        `/rows/${escRow}/${escKey}`,
        out,
      );
    }
  }
  return out;
}
