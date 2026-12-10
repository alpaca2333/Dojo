import type {
  DataAssetDocument,
  DataTableDocument,
} from './DataAssetTypes';
import type {
  ScriptDataApi,
  ScriptDataTableView,
} from '../scripting/sdk';

function normalizeDataPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^assets\//i, '');
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const v of Object.values(value as Record<string, unknown>)) {
      deepFreeze(v);
    }
  }
  return value;
}

function buildTableView(doc: DataTableDocument): ScriptDataTableView {
  const rowOrder = Object.freeze([...doc.rowOrder]);
  const rowMap = new Map<string, Readonly<Record<string, unknown>>>();
  const orderedEntries: Array<readonly [string, Readonly<Record<string, unknown>>]> = [];
  const orderedValues: Array<Readonly<Record<string, unknown>>> = [];

  for (const key of rowOrder) {
    const rawRow = doc.rows[key];
    if (!rawRow || typeof rawRow !== 'object') continue;
    const frozenRow = deepFreeze(structuredClone(rawRow));
    rowMap.set(key, frozenRow);
    orderedEntries.push(Object.freeze([key, frozenRow] as const));
    orderedValues.push(frozenRow);
  }

  Object.freeze(orderedEntries);
  Object.freeze(orderedValues);

  return Object.freeze({
    rowOrder,
    get size() {
      return rowMap.size;
    },
    has(rowKey: string) {
      return rowMap.has(rowKey);
    },
    get<T extends Record<string, unknown> = Record<string, unknown>>(
      rowKey: string,
    ) {
      return rowMap.get(rowKey) as Readonly<T> | undefined;
    },
    entries() {
      return orderedEntries;
    },
    values() {
      return orderedValues;
    },
  });
}

export const EMPTY_SCRIPT_DATA_API: ScriptDataApi = Object.freeze({
  getAsset() {
    return undefined;
  },
  getTable() {
    return undefined;
  },
  getTableRow() {
    return undefined;
  },
});

export class ScriptDataStore {
  private readonly assets = new Map<string, Readonly<Record<string, unknown>>>();
  private readonly tables = new Map<string, ScriptDataTableView>();

  public readonly api: ScriptDataApi = Object.freeze({
    getAsset: <T extends Record<string, unknown> = Record<string, unknown>>(
      assetPath: string,
    ): Readonly<T> | undefined => {
      if (!assetPath) return undefined;
      return this.assets.get(normalizeDataPath(assetPath)) as
        | Readonly<T>
        | undefined;
    },
    getTable: <T extends Record<string, unknown> = Record<string, unknown>>(
      tablePath: string,
    ): ScriptDataTableView<T> | undefined => {
      if (!tablePath) return undefined;
      return this.tables.get(normalizeDataPath(tablePath)) as
        | ScriptDataTableView<T>
        | undefined;
    },
    getTableRow: <T extends Record<string, unknown> = Record<string, unknown>>(
      tablePath: string,
      rowKey: string,
    ): Readonly<T> | undefined => {
      if (!tablePath || !rowKey) return undefined;
      return this.tables.get(normalizeDataPath(tablePath))?.get(rowKey) as
        | Readonly<T>
        | undefined;
    },
  });

  public setAsset(path: string, doc: DataAssetDocument): void {
    const norm = normalizeDataPath(path);
    const frozen = deepFreeze(structuredClone(doc.data ?? {}));
    this.assets.set(norm, frozen);
  }

  public setTable(path: string, doc: DataTableDocument): void {
    const norm = normalizeDataPath(path);
    this.tables.set(norm, buildTableView(doc));
  }

  public clear(): void {
    this.assets.clear();
    this.tables.clear();
  }
}
