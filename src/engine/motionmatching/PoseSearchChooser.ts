import {
  ChooserCellCondition,
  ChooserColumnDef,
  ChooserEvaluationMode,
  ChooserRowDef,
  ChooserTableNode,
  MotionContextField,
  MotionMatchingQueryContext,
  PoseSearchChooserDoc,
  generateMotionId,
} from './MotionMatchingTypes';

export interface MotionContextFieldMeta {
  field: MotionContextField;
  label: string;
  kind: ChooserColumnDef['kind'];
  enumOptions?: string[];
  defaultCondition: ChooserCellCondition;
}

export const MOTION_CONTEXT_FIELD_METAS: MotionContextFieldMeta[] = [
  {
    field: 'movementMode',
    label: 'Movement Mode',
    kind: 'enum',
    enumOptions: ['on_ground', 'in_air'],
    defaultCondition: { kind: 'enum', op: 'equal', value: 'on_ground' },
  },
  {
    field: 'stance',
    label: 'Stance',
    kind: 'enum',
    enumOptions: ['stand', 'crouch'],
    defaultCondition: { kind: 'enum', op: 'equal', value: 'stand' },
  },
  {
    field: 'movementState',
    label: 'Movement State',
    kind: 'enum',
    enumOptions: ['idle', 'moving'],
    defaultCondition: { kind: 'enum', op: 'equal', value: 'moving' },
  },
  {
    field: 'gait',
    label: 'Gait',
    kind: 'enum',
    enumOptions: ['walk', 'run', 'sprint'],
    defaultCondition: { kind: 'enum', op: 'equal', value: 'run' },
  },
  {
    field: 'speed2D',
    label: 'Speed 2D (m/s)',
    kind: 'float_range',
    defaultCondition: {
      kind: 'float_range',
      min: 0,
      max: null,
      minInclusive: true,
      maxInclusive: true,
    },
  },
  {
    field: 'timeToLand',
    label: 'Time To Land (s)',
    kind: 'float_range',
    defaultCondition: {
      kind: 'float_range',
      min: 0,
      max: 0.3,
      minInclusive: true,
      maxInclusive: true,
    },
  },
  {
    field: 'isStarting',
    label: 'Is Starting',
    kind: 'bool',
    defaultCondition: { kind: 'bool', value: true },
  },
  {
    field: 'isPivoting',
    label: 'Is Pivoting',
    kind: 'bool',
    defaultCondition: { kind: 'bool', value: true },
  },
  {
    field: 'shouldTurnInPlace',
    label: 'Should Turn In Place',
    kind: 'bool',
    defaultCondition: { kind: 'bool', value: true },
  },
  {
    field: 'shouldSpinTransition',
    label: 'Should Spin Transition',
    kind: 'bool',
    defaultCondition: { kind: 'bool', value: true },
  },
  {
    field: 'justLandedLight',
    label: 'Just Landed Light',
    kind: 'bool',
    defaultCondition: { kind: 'bool', value: true },
  },
  {
    field: 'justLandedHeavy',
    label: 'Just Landed Heavy',
    kind: 'bool',
    defaultCondition: { kind: 'bool', value: true },
  },
  {
    field: 'justTraversed',
    label: 'Just Traversed',
    kind: 'bool',
    defaultCondition: { kind: 'bool', value: true },
  },
];

export const MOTION_CONTEXT_FIELD_MAP = new Map<
  MotionContextField,
  MotionContextFieldMeta
>(MOTION_CONTEXT_FIELD_METAS.map((m) => [m.field, m]));

export function createDefaultPoseSearchChooser(
  name = 'CHT_Locomotion',
  fallbackDatabasePath = '',
): PoseSearchChooserDoc {
  const rootId = 'root';
  const colModeId = generateMotionId('col');
  const colStateId = generateMotionId('col');
  const colGaitId = generateMotionId('col');

  const rootTable: ChooserTableNode = {
    id: rootId,
    name: 'Root',
    columns: [
      {
        id: colModeId,
        label: 'Movement Mode',
        field: 'movementMode',
        kind: 'enum',
        enumOptions: ['on_ground', 'in_air'],
      },
      {
        id: colStateId,
        label: 'Movement State',
        field: 'movementState',
        kind: 'enum',
        enumOptions: ['idle', 'moving'],
      },
      {
        id: colGaitId,
        label: 'Gait',
        field: 'gait',
        kind: 'enum',
        enumOptions: ['walk', 'run', 'sprint'],
      },
    ],
    rows: fallbackDatabasePath
      ? [
          {
            id: generateMotionId('row'),
            label: 'Default Locomotion',
            enabled: true,
            cells: {
              [colModeId]: { kind: 'enum', op: 'equal', value: 'on_ground' },
            },
            output: { type: 'database', databasePath: fallbackDatabasePath },
          },
        ]
      : [],
  };

  return {
    version: 1,
    name,
    mode: 'all_results',
    fallbackDatabasePath,
    previewModelPath: '',
    rootTableId: rootId,
    tables: [rootTable],
  };
}

/**
 * Evaluates a single cell condition against the runtime motion context.
 */
export function evaluateChooserCell(
  column: ChooserColumnDef,
  condition: ChooserCellCondition | undefined,
  ctx: MotionMatchingQueryContext,
): boolean {
  if (!condition || condition.kind === 'any') return true;

  const rawValue = ctx[column.field];

  switch (condition.kind) {
    case 'enum': {
      const actual = String(rawValue);
      return condition.op === 'equal'
        ? actual === condition.value
        : actual !== condition.value;
    }
    case 'multi_enum': {
      if (condition.values.length === 0) return true;
      const actual = String(rawValue);
      for (let i = 0; i < condition.values.length; i++) {
        if (condition.values[i] === actual) return true;
      }
      return false;
    }
    case 'bool': {
      return Boolean(rawValue) === condition.value;
    }
    case 'float_range': {
      const num = typeof rawValue === 'number' ? rawValue : Number(rawValue);
      if (!Number.isFinite(num)) return false;
      if (condition.min !== null && Number.isFinite(condition.min)) {
        const minOk =
          condition.minInclusive === false
            ? num > condition.min
            : num >= condition.min;
        if (!minOk) return false;
      }
      if (condition.max !== null && Number.isFinite(condition.max)) {
        const maxOk =
          condition.maxInclusive === false
            ? num < condition.max
            : num <= condition.max;
        if (!maxOk) return false;
      }
      return true;
    }
  }
}

export function evaluateChooserRow(
  table: ChooserTableNode,
  row: ChooserRowDef,
  ctx: MotionMatchingQueryContext,
): boolean {
  if (!row.enabled) return false;
  const cols = table.columns;
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i];
    const cond = row.cells[col.id];
    if (!evaluateChooserCell(col, cond, ctx)) {
      return false;
    }
  }
  return true;
}

export interface ChooserEvaluationTrace {
  matchedDatabases: string[];
  matchedRowIdsByTable: Map<string, Set<string>>;
  visitedTableIds: Set<string>;
  usedFallback: boolean;
}

/**
 * Builds an O(1) lookup map of tables in a Chooser document.
 */
export function buildChooserTableMap(
  doc: PoseSearchChooserDoc,
): Map<string, ChooserTableNode> {
  const map = new Map<string, ChooserTableNode>();
  for (let i = 0; i < doc.tables.length; i++) {
    const t = doc.tables[i];
    map.set(t.id, t);
  }
  return map;
}

/**
 * Zero-allocation-friendly recursive evaluator for PoseSearchChooserDoc.
 * Writes matched database paths (deduplicated, preserving evaluation order) into `outPaths`.
 */
export function evaluateMotionChooser(
  doc: PoseSearchChooserDoc,
  ctx: MotionMatchingQueryContext,
  outPaths: string[],
  tableMap?: Map<string, ChooserTableNode>,
  seenPathsScratch?: Set<string>,
  visitedTablesScratch?: Set<string>,
): string[] {
  outPaths.length = 0;
  const tMap = tableMap ?? buildChooserTableMap(doc);
  const seen = seenPathsScratch ?? new Set<string>();
  const visited = visitedTablesScratch ?? new Set<string>();
  seen.clear();
  visited.clear();

  const evalTable = (tableId: string, inheritedMode: ChooserEvaluationMode) => {
    if (visited.has(tableId)) return; // Guard against cyclic nested tables
    const table = tMap.get(tableId);
    if (!table) return;
    visited.add(tableId);

    const mode = table.mode ?? inheritedMode;
    const rows = table.rows;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      if (!evaluateChooserRow(table, row, ctx)) continue;

      if (row.output.type === 'database') {
        const dbPath = row.output.databasePath.trim();
        if (dbPath && !seen.has(dbPath)) {
          seen.add(dbPath);
          outPaths.push(dbPath);
        }
        if (mode === 'first_match' && outPaths.length > 0) {
          visited.delete(tableId);
          return;
        }
      } else if (row.output.type === 'nested') {
        const beforeCount = outPaths.length;
        evalTable(row.output.tableId, mode);
        if (mode === 'first_match' && outPaths.length > beforeCount) {
          visited.delete(tableId);
          return;
        }
      }
    }
    visited.delete(tableId);
  };

  evalTable(doc.rootTableId, doc.mode ?? 'all_results');

  if (outPaths.length === 0 && doc.fallbackDatabasePath?.trim()) {
    outPaths.push(doc.fallbackDatabasePath.trim());
  }
  return outPaths;
}

/**
 * Evaluates a Chooser and produces full row/table hit trace for the Editor Live Simulator.
 */
export function evaluateMotionChooserWithTrace(
  doc: PoseSearchChooserDoc,
  ctx: MotionMatchingQueryContext,
): ChooserEvaluationTrace {
  const tMap = buildChooserTableMap(doc);
  const matchedDatabases: string[] = [];
  const seenPaths = new Set<string>();
  const matchedRowIdsByTable = new Map<string, Set<string>>();
  const visitedTableIds = new Set<string>();
  const activeStack = new Set<string>();

  const evalTable = (tableId: string, inheritedMode: ChooserEvaluationMode) => {
    if (activeStack.has(tableId)) return;
    const table = tMap.get(tableId);
    if (!table) return;
    activeStack.add(tableId);
    visitedTableIds.add(tableId);

    let hitRows = matchedRowIdsByTable.get(tableId);
    if (!hitRows) {
      hitRows = new Set<string>();
      matchedRowIdsByTable.set(tableId, hitRows);
    }

    const mode = table.mode ?? inheritedMode;
    for (const row of table.rows) {
      if (!evaluateChooserRow(table, row, ctx)) continue;
      hitRows.add(row.id);

      if (row.output.type === 'database') {
        const dbPath = row.output.databasePath.trim();
        if (dbPath && !seenPaths.has(dbPath)) {
          seenPaths.add(dbPath);
          matchedDatabases.push(dbPath);
        }
        if (mode === 'first_match' && matchedDatabases.length > 0) {
          activeStack.delete(tableId);
          return;
        }
      } else if (row.output.type === 'nested') {
        const beforeCount = matchedDatabases.length;
        evalTable(row.output.tableId, mode);
        if (mode === 'first_match' && matchedDatabases.length > beforeCount) {
          activeStack.delete(tableId);
          return;
        }
      }
    }
    activeStack.delete(tableId);
  };

  evalTable(doc.rootTableId, doc.mode ?? 'all_results');

  let usedFallback = false;
  if (matchedDatabases.length === 0 && doc.fallbackDatabasePath?.trim()) {
    matchedDatabases.push(doc.fallbackDatabasePath.trim());
    usedFallback = true;
  }

  return {
    matchedDatabases,
    matchedRowIdsByTable,
    visitedTableIds,
    usedFallback,
  };
}

/**
 * Collects every unique `.dmm.json` database path referenced anywhere in a Chooser document
 * (including nested tables and fallbackDatabasePath).
 */
export function collectChooserDatabasePaths(
  doc: PoseSearchChooserDoc,
): string[] {
  const set = new Set<string>();
  for (const table of doc.tables) {
    for (const row of table.rows) {
      if (row.output.type === 'database') {
        const p = row.output.databasePath.trim();
        if (p) set.add(p);
      }
    }
  }
  const fb = doc.fallbackDatabasePath?.trim();
  if (fb) set.add(fb);
  return Array.from(set);
}
