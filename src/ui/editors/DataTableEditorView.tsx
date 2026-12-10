import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import {
  AssetEntry,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import {
  DataTableDocument,
  normalizeDataTableDoc,
} from '../../engine/data/DataAssetTypes';
import { dataSchemaRegistry } from '../../engine/data/DataSchemaRegistry';
import {
  buildDefaultProps,
  clonePropDefault,
  coercePropValue,
  PropDef,
} from '../../engine/scene/PropSchema';
import { DockPanelDef, DojoDockWorkspace } from '../dock/DojoDockWorkspace';
import {
  IconCode,
  IconDatabase,
  IconPlus,
  IconRedo,
  IconReset,
  IconSchema,
  IconSearch,
  IconSliders,
  IconTrash,
  IconUndo,
  IconUpload,
} from '../icons/DojoIcons';
import {
  DataFieldsRenderer,
  formatFieldLabel,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  TelemetryValue,
} from '../inspector';
import { useContextMenu } from '../primitives/ContextMenu';
import { useDialog } from '../primitives/Dialog';
import { RichTooltip } from '../primitives/RichTooltip';
import { VirtualList, VirtualListHandle } from '../primitives/VirtualList';
import {
  EditorToolbar,
  EditorToolbarGroup,
  EditorToolbarSeparator,
  EditorWorkspaceLayout,
} from './EditorToolbar';
import type { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';

const MAX_UNDO_HISTORY = 60;
const ROW_KEY_COL_WIDTH = 160;
const INDEX_COL_WIDTH = 44;
const FIELD_COL_WIDTH = 148;

function escapeCsvCell(raw: string): string {
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replaceAll('"', '""')}"`;
  }
  return raw;
}

function serializeCsvCell(def: PropDef | undefined, val: unknown): string {
  if (val === undefined || val === null) return '';
  if (def && (def.kind === 'struct' || def.kind === 'array' || def.kind === 'vec3')) {
    return JSON.stringify(val);
  }
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

function parseCsvGrid(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function parseCsvCellValue(def: PropDef, raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return clonePropDefault(def);
  switch (def.kind) {
    case 'number':
      return coercePropValue(def, Number(trimmed));
    case 'boolean':
      return coercePropValue(
        def,
        trimmed === 'true' || trimmed === '1' || trimmed.toLowerCase() === 'yes',
      );
    case 'vec3':
    case 'struct':
    case 'array':
      try {
        return coercePropValue(def, JSON.parse(trimmed));
      } catch {
        return clonePropDefault(def);
      }
    default:
      return coercePropValue(def, raw);
  }
}

function triggerDownload(fileName: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatCompactCellValue(def: PropDef, val: unknown): string {
  if (def.kind === 'vec3' && Array.isArray(val)) {
    return `${Number(val[0]).toFixed(1)}, ${Number(val[1]).toFixed(1)}, ${Number(val[2]).toFixed(1)}`;
  }
  if (def.kind === 'struct') {
    const keys =
      val && typeof val === 'object' ? Object.keys(val as object).length : 0;
    return `{ ${keys} fields }`;
  }
  if (def.kind === 'array') {
    return `[ ${Array.isArray(val) ? val.length : 0} items ]`;
  }
  if (def.kind === 'asset') {
    const s = String(val ?? '');
    if (!s) return 'None';
    return s.split('/').pop() ?? s;
  }
  return String(val ?? '');
}

export function DataTableEditorView({
  asset,
  catalog,
  engine,
  isActive,
  dockRef,
  onDockStateChange,
  onDirtyChange,
  onToast,
  onOpenAsset,
}: AssetEditorProps) {
  const [doc, setDoc] = useState<DataTableDocument | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [saving, setSaving] = useState(false);
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [editingKeyTarget, setEditingKeyTarget] = useState<string | null>(null);
  const [editingKeyDraft, setEditingKeyDraft] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<string>('manual');
  const [schemaRev, setSchemaRev] = useState(() =>
    dataSchemaRegistry.getRevision(),
  );
  const [historyVersion, setHistoryVersion] = useState(0);

  const docRef = useRef<DataTableDocument | null>(null);
  docRef.current = doc;
  const savedJsonRef = useRef(savedJson);
  savedJsonRef.current = savedJson;
  const listRef = useRef<VirtualListHandle | null>(null);
  const csvInputRef = useRef<HTMLInputElement | null>(null);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);

  const undoStackRef = useRef<DataTableDocument[]>([]);
  const redoStackRef = useRef<DataTableDocument[]>([]);
  const lastTxIdRef = useRef<string | null>(null);

  const { openContextMenu } = useContextMenu();
  const dialog = useDialog();

  const dirty = useMemo(
    () => (doc ? JSON.stringify(doc) !== savedJson : false),
    [doc, savedJson],
  );

  useEffect(() => {
    onDirtyChange(asset.path, dirty);
  }, [asset.path, dirty, onDirtyChange]);

  const catalogByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const entry of catalog.entries) {
      map.set(entry.path, entry);
    }
    return map;
  }, [catalog.entries]);

  useEffect(() => {
    const schemaPaths = catalog.entries
      .filter((e) => e.kind === 'data_schema')
      .map((e) => e.path);
    if (schemaPaths.length > 0) {
      dataSchemaRegistry.registerPaths(schemaPaths);
    }
  }, [catalog.entries]);

  useEffect(() => {
    return dataSchemaRegistry.subscribe(() => {
      setSchemaRev(dataSchemaRegistry.getRevision());
    });
  }, []);

  const registeredSchema = useMemo(() => {
    void schemaRev;
    if (!doc?.rowSchemaId) return undefined;
    return dataSchemaRegistry.getSchema(doc.rowSchemaId);
  }, [doc?.rowSchemaId, schemaRev]);

  const schemaDef = registeredSchema?.definition ?? null;
  const schemaPath = doc?.rowSchemaPath || registeredSchema?.path || '';
  const schemaEntry = schemaPath ? catalogByPath.get(schemaPath) : undefined;

  const schemaColumns = useMemo(() => {
    if (!schemaDef) return [] as Array<[string, PropDef]>;
    return Object.entries(schemaDef.fields);
  }, [schemaDef]);

  const pushUndoSnapshot = useCallback(
    (prev: DataTableDocument, transactionId?: string) => {
      if (transactionId && lastTxIdRef.current === transactionId) return;
      lastTxIdRef.current = transactionId ?? null;
      undoStackRef.current.push(structuredClone(prev));
      if (undoStackRef.current.length > MAX_UNDO_HISTORY) {
        undoStackRef.current.shift();
      }
      redoStackRef.current = [];
      setHistoryVersion((v) => v + 1);
    },
    [],
  );

  const updateDoc = useCallback(
    (
      updater: (prev: DataTableDocument) => DataTableDocument,
      transactionId?: string,
    ) => {
      setDoc((prev) => {
        if (!prev) return prev;
        pushUndoSnapshot(prev, transactionId);
        const next = updater(prev);
        docRef.current = next;
        return next;
      });
    },
    [pushUndoSnapshot],
  );

  const handleUndo = useCallback(() => {
    const prev = undoStackRef.current.pop();
    const cur = docRef.current;
    if (!prev || !cur) return;
    lastTxIdRef.current = null;
    redoStackRef.current.push(structuredClone(cur));
    docRef.current = prev;
    setDoc(prev);
    setSelectedRowKey((k) =>
      k && prev.rows[k] ? k : (prev.rowOrder[0] ?? null),
    );
    setHistoryVersion((v) => v + 1);
  }, []);

  const handleRedo = useCallback(() => {
    const next = redoStackRef.current.pop();
    const cur = docRef.current;
    if (!next || !cur) return;
    lastTxIdRef.current = null;
    undoStackRef.current.push(structuredClone(cur));
    docRef.current = next;
    setDoc(next);
    setSelectedRowKey((k) =>
      k && next.rows[k] ? k : (next.rowOrder[0] ?? null),
    );
    setHistoryVersion((v) => v + 1);
  }, []);

  const handleSave = useCallback(async () => {
    const current = docRef.current;
    if (!current || saving) return;
    setSaving(true);
    try {
      const normalized = schemaDef
        ? normalizeDataTableDoc(current, schemaDef)
        : current;
      await dojoAssetManager.saveDataTableDoc(asset.path, normalized);
      docRef.current = normalized;
      setDoc(normalized);
      const nextSaved = JSON.stringify(normalized);
      savedJsonRef.current = nextSaved;
      setSavedJson(nextSaved);
      onDirtyChange(asset.path, false);
      onToast(`Saved ${asset.name}`, 'success');
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.name, asset.path, onDirtyChange, onToast, saving, schemaDef]);

  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'data_table_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      const schemaPaths = catalog.entries
        .filter((e) => e.kind === 'data_schema')
        .map((e) => e.path);
      if (schemaPaths.length > 0) {
        dataSchemaRegistry.registerPaths(schemaPaths);
      }
      const loaded = await dojoAssetManager.loadDataTableDoc(asset.path);
      if (signal.cancelled) return;
      undoStackRef.current = [];
      redoStackRef.current = [];
      lastTxIdRef.current = null;
      docRef.current = loaded;
      setDoc(loaded);
      setSelectedRowKey(loaded.rowOrder[0] ?? null);
      const snapJson = JSON.stringify(loaded);
      savedJsonRef.current = snapJson;
      setSavedJson(snapJson);
      setHistoryVersion((v) => v + 1);
    },
    onActivate: () => {
      engine.setWorkspaceMode('data_table_editor');
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => ({
        documents: [
          {
            id: 'current',
            path: asset.path,
            text: JSON.stringify(docRef.current),
            role: 'current',
          },
          {
            id: 'baseline',
            path: asset.path,
            text: savedJsonRef.current,
            role: 'baseline',
          },
          ...undoStackRef.current.map((d, i) => ({
            id: `undo:${i}`,
            path: asset.path,
            text: JSON.stringify(d),
            role: 'history' as const,
          })),
        ],
        state: {
          redoStack: redoStackRef.current,
          selectedRowKey,
        },
      }),
      restore: async (draft) => {
        const curDoc = draft.documents.find((d) => d.id === 'current');
        const baseDoc = draft.documents.find((d) => d.id === 'baseline');
        if (curDoc) {
          const parsed = JSON.parse(curDoc.text) as DataTableDocument;
          docRef.current = parsed;
          setDoc(parsed);
          setSelectedRowKey(
            draft.state?.selectedRowKey && parsed.rows[draft.state.selectedRowKey]
              ? draft.state.selectedRowKey
              : (parsed.rowOrder[0] ?? null),
          );
        }
        if (baseDoc) {
          savedJsonRef.current = baseDoc.text;
          setSavedJson(baseDoc.text);
        }
        undoStackRef.current = draft.documents
          .filter((d) => d.id.startsWith('undo:'))
          .map((d) => JSON.parse(d.text) as DataTableDocument);
        redoStackRef.current = Array.isArray(draft.state?.redoStack)
          ? draft.state.redoStack
          : [];
        setHistoryVersion((v) => v + 1);
      },
    },
    onLoadError: (err) => {
      onToast(
        `Failed to load ${asset.path}: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  useEffect(() => {
    return dojoAssetManager.subscribeAssetChanges((ev) => {
      void dataSchemaRegistry.reloadChanged(ev.paths);
      const selfChanged = ev.paths.some((p) => p === asset.path);
      if (selfChanged && !dirty) {
        void dojoAssetManager.loadDataTableDoc(asset.path).then((fresh) => {
          docRef.current = fresh;
          setDoc(fresh);
          setSelectedRowKey((k) =>
            k && fresh.rows[k] ? k : (fresh.rowOrder[0] ?? null),
          );
          const json = JSON.stringify(fresh);
          savedJsonRef.current = json;
          setSavedJson(json);
        });
      }
    });
  }, [asset.path, dirty]);

  // Row mutations
  const generateUniqueRowKey = useCallback(
    (rows: Record<string, unknown>, base = 'Row'): string => {
      let idx = Object.keys(rows).length + 1;
      let candidate = `${base}_${idx}`;
      while (Object.hasOwn(rows, candidate)) {
        idx++;
        candidate = `${base}_${idx}`;
      }
      return candidate;
    },
    [],
  );

  const handleAddRow = useCallback(() => {
    const cur = docRef.current;
    if (!cur) return;
    const newKey = generateUniqueRowKey(cur.rows, 'Row');
    const newRow = schemaDef ? buildDefaultProps(schemaDef.fields) : {};
    updateDoc((prev) => ({
      ...prev,
      rowOrder: [...prev.rowOrder, newKey],
      rows: { ...prev.rows, [newKey]: newRow },
    }));
    setSelectedRowKey(newKey);
  }, [generateUniqueRowKey, schemaDef, updateDoc]);

  const handleDuplicateRow = useCallback(
    (rowKey: string) => {
      const cur = docRef.current;
      if (!cur || !cur.rows[rowKey]) return;
      const newKey = generateUniqueRowKey(cur.rows, `${rowKey}_Copy`);
      const cloned = structuredClone(cur.rows[rowKey]);
      updateDoc((prev) => {
        const idx = prev.rowOrder.indexOf(rowKey);
        const nextOrder = prev.rowOrder.slice();
        nextOrder.splice(idx >= 0 ? idx + 1 : nextOrder.length, 0, newKey);
        return {
          ...prev,
          rowOrder: nextOrder,
          rows: { ...prev.rows, [newKey]: cloned },
        };
      });
      setSelectedRowKey(newKey);
    },
    [generateUniqueRowKey, updateDoc],
  );

  const handleDeleteRow = useCallback(
    (rowKey: string) => {
      updateDoc((prev) => {
        const idx = prev.rowOrder.indexOf(rowKey);
        const nextOrder = prev.rowOrder.filter((k) => k !== rowKey);
        const nextRows = { ...prev.rows };
        delete nextRows[rowKey];
        if (selectedRowKey === rowKey) {
          setSelectedRowKey(
            nextOrder[Math.min(idx, nextOrder.length - 1)] ?? null,
          );
        }
        return { ...prev, rowOrder: nextOrder, rows: nextRows };
      });
    },
    [selectedRowKey, updateDoc],
  );

  const handleRenameRowKey = useCallback(
    (oldKey: string, nextRawKey: string): boolean => {
      const nextKey = nextRawKey.trim();
      const cur = docRef.current;
      if (!cur || !nextKey || nextKey === oldKey) return false;
      if (Object.hasOwn(cur.rows, nextKey)) {
        onToast(`Row key "${nextKey}" already exists`, 'error');
        return false;
      }
      updateDoc((prev) => {
        const nextOrder = prev.rowOrder.map((k) => (k === oldKey ? nextKey : k));
        const nextRows: Record<string, Record<string, unknown>> = {};
        for (const k of nextOrder) {
          nextRows[k] = k === nextKey ? prev.rows[oldKey] : prev.rows[k];
        }
        return { ...prev, rowOrder: nextOrder, rows: nextRows };
      });
      if (selectedRowKey === oldKey) {
        setSelectedRowKey(nextKey);
      }
      return true;
    },
    [onToast, selectedRowKey, updateDoc],
  );

  const handlePromptRenameRow = useCallback(
    async (oldKey: string) => {
      const res = await dialog.prompt({
        title: 'Rename Row Key',
        label: 'New Row Key',
        defaultValue: oldKey,
        confirmLabel: 'Rename',
        validate: (v) => {
          const t = v.trim();
          if (!t) return 'Row key cannot be empty.';
          if (t !== oldKey && docRef.current?.rows[t]) {
            return `Row key "${t}" already exists.`;
          }
          return null;
        },
      });
      if (res) handleRenameRowKey(oldKey, res);
    },
    [dialog, handleRenameRowKey],
  );

  const handleMoveRow = useCallback(
    (rowKey: string, delta: -1 | 1) => {
      updateDoc((prev) => {
        const idx = prev.rowOrder.indexOf(rowKey);
        const target = idx + delta;
        if (idx < 0 || target < 0 || target >= prev.rowOrder.length) return prev;
        const nextOrder = prev.rowOrder.slice();
        const [item] = nextOrder.splice(idx, 1);
        nextOrder.splice(target, 0, item);
        return { ...prev, rowOrder: nextOrder };
      });
    },
    [updateDoc],
  );

  const handleResetRow = useCallback(
    (rowKey: string) => {
      if (!schemaDef) return;
      const defaults = buildDefaultProps(schemaDef.fields);
      updateDoc((prev) => ({
        ...prev,
        rows: { ...prev.rows, [rowKey]: defaults },
      }));
    },
    [schemaDef, updateDoc],
  );

  const handleCellChange = useCallback(
    (
      rowKey: string,
      fieldKey: string,
      nextValue: unknown,
      transactionId?: string,
    ) => {
      updateDoc(
        (prev) => ({
          ...prev,
          rows: {
            ...prev.rows,
            [rowKey]: {
              ...(prev.rows[rowKey] ?? {}),
              [fieldKey]: nextValue,
            },
          },
        }),
        transactionId,
      );
    },
    [updateDoc],
  );

  // CSV & JSON Import/Export
  const handleExportCsv = useCallback(() => {
    const cur = docRef.current;
    if (!cur) return;
    const cols = schemaColumns.map(([k]) => k);
    const colDefs = new Map(schemaColumns);
    const lines: string[] = [];
    lines.push(['RowKey', ...cols].map(escapeCsvCell).join(','));
    for (const key of cur.rowOrder) {
      const row = cur.rows[key] ?? {};
      const cells = [
        escapeCsvCell(key),
        ...cols.map((c) => escapeCsvCell(serializeCsvCell(colDefs.get(c), row[c]))),
      ];
      lines.push(cells.join(','));
    }
    triggerDownload(`${asset.name}.csv`, lines.join('\n'), 'text/csv;charset=utf-8');
    onToast(`Exported ${cur.rowOrder.length} rows to CSV`, 'success');
  }, [asset.name, onToast, schemaColumns]);

  const handleImportCsv = useCallback(
    async (file: File) => {
      const cur = docRef.current;
      if (!cur) return;
      const text = await file.text();
      const grid = parseCsvGrid(text);
      if (grid.length < 2) {
        onToast('CSV file has no data rows.', 'error');
        return;
      }
      const header = grid[0].map((h) => h.trim());
      const keyColIdx = Math.max(
        0,
        header.findIndex((h) => h.toLowerCase() === 'rowkey' || h.toLowerCase() === 'key' || h.toLowerCase() === 'id'),
      );
      const colDefs = new Map(schemaColumns);
      let importedCount = 0;

      updateDoc((prev) => {
        const nextOrder = prev.rowOrder.slice();
        const nextRows = { ...prev.rows };
        for (let r = 1; r < grid.length; r++) {
          const rawRow = grid[r];
          const rowKey = (rawRow[keyColIdx] ?? '').trim();
          if (!rowKey) continue;
          const baseObj = nextRows[rowKey]
            ? { ...nextRows[rowKey] }
            : schemaDef
              ? buildDefaultProps(schemaDef.fields)
              : {};
          for (let c = 0; c < header.length; c++) {
            if (c === keyColIdx) continue;
            const fieldKey = header[c];
            if (!fieldKey) continue;
            const def = colDefs.get(fieldKey);
            const rawVal = rawRow[c] ?? '';
            baseObj[fieldKey] = def ? parseCsvCellValue(def, rawVal) : rawVal;
          }
          if (!Object.hasOwn(nextRows, rowKey)) {
            nextOrder.push(rowKey);
          }
          nextRows[rowKey] = baseObj;
          importedCount++;
        }
        return { ...prev, rowOrder: nextOrder, rows: nextRows };
      });
      onToast(`Imported ${importedCount} rows from CSV`, 'success');
    },
    [onToast, schemaColumns, schemaDef, updateDoc],
  );

  const handleExportJson = useCallback(() => {
    const cur = docRef.current;
    if (!cur) return;
    triggerDownload(
      `${asset.name}.dtable.json`,
      JSON.stringify(cur, null, 2),
      'application/json;charset=utf-8',
    );
  }, [asset.name]);

  const handleImportJson = useCallback(
    async (file: File) => {
      const text = await file.text();
      try {
        const parsed = JSON.parse(text) as Partial<DataTableDocument>;
        const normalized = normalizeDataTableDoc(
          {
            ...parsed,
            rowSchemaId: docRef.current?.rowSchemaId || parsed.rowSchemaId,
            rowSchemaPath: docRef.current?.rowSchemaPath || parsed.rowSchemaPath,
          },
          schemaDef,
        );
        updateDoc(() => normalized);
        setSelectedRowKey(normalized.rowOrder[0] ?? null);
        onToast(`Imported ${normalized.rowOrder.length} rows from JSON`, 'success');
      } catch (err) {
        onToast(
          `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [onToast, schemaDef, updateDoc],
  );

  // Filtered & sorted rows for VirtualList
  const visibleRowKeys = useMemo(() => {
    if (!doc) return [] as string[];
    const q = searchQuery.trim().toLowerCase();
    let list = doc.rowOrder.filter((key) => {
      if (!q) return true;
      if (key.toLowerCase().includes(q)) return true;
      const row = doc.rows[key];
      if (!row) return false;
      for (const v of Object.values(row)) {
        if (v !== null && v !== undefined && String(v).toLowerCase().includes(q)) {
          return true;
        }
      }
      return false;
    });
    if (sortMode === 'key_asc') {
      list = list.slice().sort((a, b) => a.localeCompare(b));
    } else if (sortMode === 'key_desc') {
      list = list.slice().sort((a, b) => b.localeCompare(a));
    } else if (sortMode.startsWith('col:')) {
      const col = sortMode.slice(4);
      list = list.slice().sort((a, b) => {
        const va = doc.rows[a]?.[col];
        const vb = doc.rows[b]?.[col];
        if (typeof va === 'number' && typeof vb === 'number') return va - vb;
        return String(va ?? '').localeCompare(String(vb ?? ''));
      });
    }
    return list;
  }, [doc, searchQuery, sortMode]);

  const sortOptions = useMemo(() => {
    const opts = [
      { value: 'manual', label: 'Sort: Manual Order' },
      { value: 'key_asc', label: 'Sort: Key (A → Z)' },
      { value: 'key_desc', label: 'Sort: Key (Z → A)' },
    ];
    for (const [k, def] of schemaColumns) {
      if (
        def.kind === 'number' ||
        def.kind === 'string' ||
        def.kind === 'enum' ||
        def.kind === 'boolean'
      ) {
        opts.push({
          value: `col:${k}`,
          label: `Sort: ${formatFieldLabel(k, def)}`,
        });
      }
    }
    return opts;
  }, [schemaColumns]);

  const tableMinWidth =
    INDEX_COL_WIDTH +
    ROW_KEY_COL_WIDTH +
    Math.max(1, schemaColumns.length) * FIELD_COL_WIDTH;

  const gridTemplateColumns = useMemo(
    () =>
      `${INDEX_COL_WIDTH}px ${ROW_KEY_COL_WIDTH}px ${schemaColumns
        .map(() => `minmax(${FIELD_COL_WIDTH}px, 1fr)`)
        .join(' ')}`,
    [schemaColumns],
  );

  const renderTableGridPanel = useCallback(() => {
    if (loading || !doc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading DataTable...</div>
        </div>
      );
    }

    return (
      <div className="dojo-dtable-root">
        <div className="dojo-dtable-filter-bar">
          <div className="dojo-inspector-search" style={{ width: 220 }}>
            <IconSearch size={12} />
            <input
              type="text"
              placeholder="Filter rows by key or value..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <select
            className="dojo-field-select"
            style={{ width: 170 }}
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value)}
          >
            {sortOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>

          <div style={{ flex: 1 }} />

          <span className="dojo-muted dojo-mono">
            {visibleRowKeys.length} / {doc.rowOrder.length} rows
          </span>

          <button
            type="button"
            className="dojo-btn primary compact"
            onClick={handleAddRow}
          >
            <IconPlus size={11} />
            <span>Add Row</span>
          </button>
          <button
            type="button"
            className="dojo-btn compact"
            disabled={!selectedRowKey}
            onClick={() => selectedRowKey && handleDuplicateRow(selectedRowKey)}
          >
            <span>Duplicate</span>
          </button>
          <button
            type="button"
            className="dojo-btn compact"
            disabled={!selectedRowKey}
            onClick={() => selectedRowKey && handleDeleteRow(selectedRowKey)}
          >
            <IconTrash size={11} />
          </button>
        </div>

        <div className="dojo-dtable-scroll">
          <div
            className="dojo-dtable-viewport"
            style={{ minWidth: tableMinWidth }}
          >
            <VirtualList
              ref={listRef}
              items={visibleRowKeys}
              rowHeight={30}
              headerHeight={28}
              revealKey={selectedRowKey}
              getKey={(key) => key}
              header={
                <div
                  className="dojo-dtable-header"
                  style={{ gridTemplateColumns }}
                >
                  <span className="dojo-dtable-cell idx">#</span>
                  <span className="dojo-dtable-cell key">Row Key</span>
                  {schemaColumns.map(([colKey, def]) => (
                    <span
                      key={colKey}
                      className="dojo-dtable-cell"
                      title={def.description || colKey}
                    >
                      {formatFieldLabel(colKey, def)}
                    </span>
                  ))}
                </div>
              }
              empty={
                <div className="dojo-inspector-empty">
                  {doc.rowOrder.length === 0
                    ? 'Table is empty. Click "+ Add Row" to insert a row.'
                    : 'No rows match the current filter.'}
                </div>
              }
              renderRow={(rowKey, index) => {
                const rowData = doc.rows[rowKey] ?? {};
                const selected = selectedRowKey === rowKey;
                const isEditingKey = editingKeyTarget === rowKey;
                return (
                  <div
                    className={`dojo-dtable-row ${selected ? 'selected' : ''}`}
                    style={{ gridTemplateColumns }}
                    onClick={() => setSelectedRowKey(rowKey)}
                    onContextMenu={(e) => {
                      setSelectedRowKey(rowKey);
                      openContextMenu(e, {
                        sections: [
                          {
                            title: rowKey,
                            items: [
                              {
                                id: 'rename_row',
                                label: 'Rename Row Key...',
                                onSelect: () => void handlePromptRenameRow(rowKey),
                              },
                              {
                                id: 'dup_row',
                                label: 'Duplicate Row',
                                onSelect: () => handleDuplicateRow(rowKey),
                              },
                              {
                                id: 'move_up',
                                label: 'Move Up',
                                disabled:
                                  sortMode !== 'manual' ||
                                  doc.rowOrder.indexOf(rowKey) <= 0,
                                onSelect: () => handleMoveRow(rowKey, -1),
                              },
                              {
                                id: 'move_down',
                                label: 'Move Down',
                                disabled:
                                  sortMode !== 'manual' ||
                                  doc.rowOrder.indexOf(rowKey) >=
                                    doc.rowOrder.length - 1,
                                onSelect: () => handleMoveRow(rowKey, 1),
                              },
                              {
                                id: 'reset_row',
                                label: 'Reset Row to Defaults',
                                onSelect: () => handleResetRow(rowKey),
                              },
                            ],
                          },
                          {
                            items: [
                              {
                                id: 'del_row',
                                label: 'Delete Row',
                                danger: true,
                                onSelect: () => handleDeleteRow(rowKey),
                              },
                            ],
                          },
                        ],
                      });
                    }}
                  >
                    <span className="dojo-dtable-cell idx dojo-mono dojo-muted">
                      {index + 1}
                    </span>

                    <div
                      className="dojo-dtable-cell key"
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setEditingKeyTarget(rowKey);
                        setEditingKeyDraft(rowKey);
                      }}
                    >
                      {isEditingKey ? (
                        <input
                          type="text"
                          className="dojo-dtable-inline-input"
                          autoFocus
                          value={editingKeyDraft}
                          onChange={(e) => setEditingKeyDraft(e.target.value)}
                          onBlur={() => {
                            handleRenameRowKey(rowKey, editingKeyDraft);
                            setEditingKeyTarget(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              handleRenameRowKey(rowKey, editingKeyDraft);
                              setEditingKeyTarget(null);
                            } else if (e.key === 'Escape') {
                              setEditingKeyTarget(null);
                            }
                          }}
                        />
                      ) : (
                        <span className="dojo-ellipsis dojo-mono">{rowKey}</span>
                      )}
                    </div>

                    {schemaColumns.map(([colKey, def]) => {
                      const val =
                        colKey in rowData
                          ? coercePropValue(def, rowData[colKey])
                          : clonePropDefault(def);
                      return (
                        <div
                          key={colKey}
                          className="dojo-dtable-cell"
                          onClick={(e) => {
                            setSelectedRowKey(rowKey);
                            e.stopPropagation();
                          }}
                        >
                          {def.kind === 'boolean' ? (
                            <input
                              type="checkbox"
                              checked={Boolean(val)}
                              onChange={(e) =>
                                handleCellChange(rowKey, colKey, e.target.checked)
                              }
                            />
                          ) : def.kind === 'number' ? (
                            <input
                              type="number"
                              className="dojo-dtable-inline-input dojo-mono"
                              step={def.step ?? 'any'}
                              value={Number(val)}
                              onChange={(e) => {
                                const n = Number(e.target.value);
                                if (Number.isFinite(n)) {
                                  handleCellChange(
                                    rowKey,
                                    colKey,
                                    coercePropValue(def, n),
                                    `cell:${rowKey}:${colKey}`,
                                  );
                                }
                              }}
                            />
                          ) : def.kind === 'string' ? (
                            <input
                              type="text"
                              className="dojo-dtable-inline-input"
                              value={String(val)}
                              onChange={(e) =>
                                handleCellChange(
                                  rowKey,
                                  colKey,
                                  e.target.value,
                                  `cell:${rowKey}:${colKey}`,
                                )
                              }
                            />
                          ) : def.kind === 'enum' ? (
                            <select
                              className="dojo-dtable-inline-select"
                              value={String(val)}
                              onChange={(e) =>
                                handleCellChange(rowKey, colKey, e.target.value)
                              }
                            >
                              {def.options.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          ) : def.kind === 'color' ? (
                            <div className="dojo-dtable-color-cell">
                              <span
                                className="dojo-dtable-color-swatch"
                                style={{ background: String(val) }}
                              />
                              <span className="dojo-ellipsis dojo-mono">
                                {String(val)}
                              </span>
                            </div>
                          ) : (
                            <span className="dojo-ellipsis dojo-muted dojo-mono">
                              {formatCompactCellValue(def, val)}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              }}
            />
          </div>
        </div>
      </div>
    );
  }, [
    loading,
    doc,
    searchQuery,
    sortMode,
    sortOptions,
    visibleRowKeys,
    tableMinWidth,
    gridTemplateColumns,
    schemaColumns,
    selectedRowKey,
    editingKeyTarget,
    editingKeyDraft,
    handleAddRow,
    handleDuplicateRow,
    handleDeleteRow,
    openContextMenu,
    handlePromptRenameRow,
    handleMoveRow,
    handleResetRow,
    handleRenameRowKey,
    handleCellChange,
  ]);

  const selectedRowData = useMemo(() => {
    if (!doc || !selectedRowKey) return null;
    const raw = doc.rows[selectedRowKey];
    if (!raw) return null;
    return schemaDef ? buildDefaultProps(schemaDef.fields, raw) : raw;
  }, [doc, selectedRowKey, schemaDef]);

  const renderRowDetailsPanel = useCallback(() => {
    if (!doc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading...</div>
        </div>
      );
    }
    if (!selectedRowKey || !selectedRowData) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">
            Select a row to inspect and edit its full fields.
          </div>
        </div>
      );
    }
    return (
      <div className="dojo-dtable-details-wrap">
        <div className="dojo-dtable-details-header">
          <span className="dojo-section-title dojo-mono">{selectedRowKey}</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() => void handlePromptRenameRow(selectedRowKey)}
            >
              Rename
            </button>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() => handleResetRow(selectedRowKey)}
              disabled={!schemaDef}
            >
              <IconReset size={11} />
            </button>
          </div>
        </div>

        {schemaDef ? (
          <PropertyInspector key={selectedRowKey}>
            <DataFieldsRenderer
              schema={schemaDef.fields}
              values={selectedRowData}
              catalog={catalog}
              catalogByPath={catalogByPath}
              fieldPrefix={`${doc.rowSchemaId}.${selectedRowKey}`}
              groupByCategory
              onChange={(fieldKey, nextVal, txId) =>
                handleCellChange(selectedRowKey, fieldKey, nextVal, txId)
              }
              onOpenAsset={onOpenAsset}
            />
          </PropertyInspector>
        ) : (
          <pre className="dojo-data-json-preview">
            {JSON.stringify(selectedRowData, null, 2)}
          </pre>
        )}
      </div>
    );
  }, [
    doc,
    selectedRowKey,
    selectedRowData,
    schemaDef,
    catalog,
    catalogByPath,
    handlePromptRenameRow,
    handleResetRow,
    handleCellChange,
    onOpenAsset,
  ]);

  const selectedRowJson = useMemo(() => {
    if (!selectedRowKey || !selectedRowData) {
      return doc ? JSON.stringify(doc, null, 2) : '';
    }
    return JSON.stringify({ [selectedRowKey]: selectedRowData }, null, 2);
  }, [doc, selectedRowKey, selectedRowData]);

  const renderSchemaInfoPanel = useCallback(() => {
    if (!doc) return null;
    return (
      <div className="dojo-data-side-panel">
        <PropertyInspector searchable={false}>
          <PropertyCategory title="Table Schema" defaultOpen>
            <PropertyRow label="Asset Path" readonly>
              <TelemetryValue value={asset.path} tone="muted" />
            </PropertyRow>
            <PropertyRow label="Row Schema ID" readonly>
              <TelemetryValue
                value={doc.rowSchemaId || 'Unknown'}
                tone={schemaDef ? 'blue' : 'muted'}
              />
            </PropertyRow>
            <PropertyRow label="Schema File" readonly>
              {schemaEntry ? (
                <button
                  type="button"
                  className="dojo-btn compact"
                  onClick={() => onOpenAsset(schemaEntry)}
                >
                  <IconCode size={11} />
                  <span>{schemaEntry.name}.ts</span>
                </button>
              ) : (
                <TelemetryValue value={schemaPath || 'Not bound'} tone="muted" />
              )}
            </PropertyRow>
            <PropertyRow label="Row Count" readonly>
              <TelemetryValue value={String(doc.rowOrder.length)} />
            </PropertyRow>
          </PropertyCategory>
        </PropertyInspector>

        <div className="dojo-data-json-section">
          <div className="dojo-panel-toolbar">
            <span className="dojo-section-title">
              {selectedRowKey ? `Row JSON (${selectedRowKey})` : 'Table JSON'}
            </span>
          </div>
          <pre className="dojo-data-json-preview">{selectedRowJson}</pre>
        </div>
      </div>
    );
  }, [
    doc,
    asset.path,
    schemaDef,
    schemaEntry,
    schemaPath,
    selectedRowKey,
    selectedRowJson,
    onOpenAsset,
  ]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'table-grid',
        title: 'Data Table',
        icon: <IconDatabase size={12} />,
        closable: false,
        minimizable: false,
        render: renderTableGridPanel,
      },
      {
        id: 'row-details',
        title: 'Row Details',
        icon: <IconSliders size={12} />,
        defaultSidebarSide: 'right',
        render: renderRowDetailsPanel,
      },
      {
        id: 'schema-info',
        title: 'Schema & JSON',
        icon: <IconSchema size={12} />,
        defaultSidebarSide: 'right',
        render: renderSchemaInfoPanel,
      },
    ],
    [renderTableGridPanel, renderRowDetailsPanel, renderSchemaInfoPanel],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const main = api.addPanel({
      id: 'table-grid',
      component: 'slot',
      title: 'Data Table',
    });
    const details = api.addPanel({
      id: 'row-details',
      component: 'slot',
      title: 'Row Details',
      position: { referencePanel: main, direction: 'right' },
      initialWidth: 360,
    });
    api.addPanel({
      id: 'schema-info',
      component: 'slot',
      title: 'Schema & JSON',
      position: { referencePanel: details, direction: 'within' },
      inactive: true,
    });
  }, []);

  // Tab-scoped Undo/Redo
  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (
        (e.key.toLowerCase() === 'z' && e.shiftKey) ||
        e.key.toLowerCase() === 'y'
      ) {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, handleUndo, handleRedo]);

  void historyVersion;
  const canUndo = undoStackRef.current.length > 0;
  const canRedo = redoStackRef.current.length > 0;

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            onSave: handleSave,
            tooltip: 'Save DataTable (Cmd/Ctrl + S)',
          }}
          left={
            <EditorToolbarGroup>
              <RichTooltip simpleText="Undo (Cmd/Ctrl + Z)">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  disabled={!canUndo}
                  onClick={handleUndo}
                  aria-label="Undo"
                >
                  <IconUndo size={12} />
                </button>
              </RichTooltip>
              <RichTooltip simpleText="Redo (Cmd/Ctrl + Shift + Z)">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  disabled={!canRedo}
                  onClick={handleRedo}
                  aria-label="Redo"
                >
                  <IconRedo size={12} />
                </button>
              </RichTooltip>
              <EditorToolbarSeparator />
              <button
                type="button"
                className="dojo-btn compact"
                onClick={() => csvInputRef.current?.click()}
              >
                <IconUpload size={11} />
                <span>Import CSV</span>
              </button>
              <button
                type="button"
                className="dojo-btn compact"
                onClick={handleExportCsv}
              >
                <span>Export CSV</span>
              </button>
              <button
                type="button"
                className="dojo-btn compact"
                onClick={() => jsonInputRef.current?.click()}
              >
                <span>Import JSON</span>
              </button>
              <button
                type="button"
                className="dojo-btn compact"
                onClick={handleExportJson}
              >
                <span>Export JSON</span>
              </button>
              <input
                ref={csvInputRef}
                type="file"
                accept=".csv,text/csv"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportCsv(file);
                  e.target.value = '';
                }}
              />
              <input
                ref={jsonInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportJson(file);
                  e.target.value = '';
                }}
              />
            </EditorToolbarGroup>
          }
          right={
            <EditorToolbarGroup>
              <span className="dojo-pill-badge ue-data-table">
                {doc?.rowSchemaId || 'TABLE'}
              </span>
              {schemaEntry && (
                <button
                  type="button"
                  className="dojo-btn compact"
                  onClick={() => onOpenAsset(schemaEntry)}
                >
                  <IconCode size={11} />
                  <span>Edit Schema</span>
                </button>
              )}
            </EditorToolbarGroup>
          }
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="data_table_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
