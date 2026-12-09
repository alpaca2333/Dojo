import { useCallback, useMemo, useRef, useState } from 'react';
import { jsonRenameDraft, renamedJson } from './assetRenameDraft';
import type { DockviewApi } from 'dockview-react';
import {
  AssetEntry,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import {
  ChooserCellCondition,
  ChooserColumnDef,
  ChooserEvaluationMode,
  ChooserRowDef,
  ChooserTableNode,
  MOTION_CONTEXT_FIELD_MAP,
  MOTION_CONTEXT_FIELD_METAS,
  MotionContextField,
  MotionMatchingQueryContext,
  PoseSearchChooserDoc,
  createDefaultMotionContext,
  createDefaultPoseSearchChooser,
  evaluateMotionChooserWithTrace,
  generateMotionId,
} from '../../engine/motionmatching/schema';
import {
  DockPanelDef,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import {
  BoolToggle,
  ObjectPicker,
  PickerOption,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SegmentedControl,
  SpinBox,
  TelemetryValue,
} from '../inspector';
import { RichTooltip } from '../primitives/RichTooltip';
import {
  IconActivity,
  IconArrowRight,
  IconCompass,
  IconExternal,
  IconOutliner,
  IconPlay,
  IconPlus,
  IconTrash,
} from '../icons/DojoIcons';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';
import type { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';

interface TableTreeEntry {
  table: ChooserTableNode;
  depth: number;
  unlinked: boolean;
}

export function ChooserEditorView({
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
  const [chooserDoc, setChooserDoc] = useState<PoseSearchChooserDoc | null>(
    null,
  );
  const [selectedTableId, setSelectedTableId] = useState<string>('root');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addColField, setAddColField] = useState<MotionContextField>('gait');
  const [simCtx, setSimCtx] = useState<MotionMatchingQueryContext>(() =>
    createDefaultMotionContext(),
  );

  const chooserDocRef = useRef<PoseSearchChooserDoc | null>(null);
  chooserDocRef.current = chooserDoc;

  const dbEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'motion_db'),
    [catalog.entries],
  );

  const dbEntryByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const e of dbEntries) map.set(e.path, e);
    return map;
  }, [dbEntries]);

  const dbPickerOptions = useMemo<PickerOption[]>(
    () =>
      dbEntries.map((d) => ({
        value: d.path,
        label: d.name,
        sublabel: d.dir || '/',
      })),
    [dbEntries],
  );

  const mutateDoc = useCallback(
    (updater: (prev: PoseSearchChooserDoc) => PoseSearchChooserDoc) => {
      setChooserDoc((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        chooserDocRef.current = next;
        return next;
      });
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange],
  );

  const mutateActiveTable = useCallback(
    (updater: (table: ChooserTableNode) => ChooserTableNode) => {
      mutateDoc((prev) => ({
        ...prev,
        tables: prev.tables.map((t) =>
          t.id === selectedTableId ? updater(t) : t,
        ),
      }));
    },
    [mutateDoc, selectedTableId],
  );

  const handleSave = useCallback(async () => {
    const doc = chooserDocRef.current;
    if (!doc) return;
    setSaving(true);
    try {
      await dojoAssetManager.saveMotionChooser(asset.path, doc);
      setDirty(false);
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
  }, [asset.path, asset.name, onDirtyChange, onToast]);

  const handleLoadInPlayground = useCallback(async () => {
    try {
      if (dirty) {
        await handleSave();
      }
      await engine.loadMotionMatchingSource(asset.path);
      engine.setAnimMode('motion_matching');
      onToast(`Loaded ${asset.name} in Playground`, 'success');
    } catch (err) {
      onToast(
        `Playground load failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  }, [dirty, handleSave, engine, asset.path, asset.name, onToast]);

  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'chooser_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      let loaded: PoseSearchChooserDoc;
      try {
        loaded = await dojoAssetManager.loadMotionChooser(asset.path);
      } catch {
        loaded = createDefaultPoseSearchChooser(asset.name);
      }
      if (signal.cancelled) return;
      chooserDocRef.current = loaded;
      setChooserDoc(loaded);
      setSelectedTableId(loaded.rootTableId || loaded.tables[0]?.id || 'root');
      setDirty(false);
      onDirtyChange(asset.path, false);
    },
    onSave: handleSave,
    renameDraft: {
      capture: () => jsonRenameDraft(asset.path, chooserDocRef.current, { dirty, selectedTableId }),
      restore: draft => {
        const restored = renamedJson(draft);
        chooserDocRef.current = restored;
        setChooserDoc(restored);
        setSelectedTableId(draft.state.selectedTableId);
        setDirty(draft.state.dirty);
        onDirtyChange(asset.path, draft.state.dirty);
      },
    },
    onLoadError: (err) => {
      onToast(
        `Load failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  const tableById = useMemo(() => {
    const map = new Map<string, ChooserTableNode>();
    if (chooserDoc) {
      for (const t of chooserDoc.tables) map.set(t.id, t);
    }
    return map;
  }, [chooserDoc]);

  const activeTable = useMemo(() => {
    if (!chooserDoc) return null;
    return (
      tableById.get(selectedTableId) ??
      tableById.get(chooserDoc.rootTableId) ??
      chooserDoc.tables[0] ??
      null
    );
  }, [chooserDoc, tableById, selectedTableId]);

  const tableTree = useMemo<TableTreeEntry[]>(() => {
    if (!chooserDoc) return [];
    const out: TableTreeEntry[] = [];
    const visited = new Set<string>();

    const walk = (id: string, depth: number) => {
      if (visited.has(id)) return;
      const t = tableById.get(id);
      if (!t) return;
      visited.add(id);
      out.push({ table: t, depth, unlinked: false });
      for (const r of t.rows) {
        if (r.output.type === 'nested') {
          walk(r.output.tableId, depth + 1);
        }
      }
    };

    walk(chooserDoc.rootTableId, 0);
    for (const t of chooserDoc.tables) {
      if (!visited.has(t.id)) {
        out.push({ table: t, depth: 0, unlinked: true });
      }
    }
    return out;
  }, [chooserDoc, tableById]);

  const simTrace = useMemo(() => {
    if (!chooserDoc) return null;
    return evaluateMotionChooserWithTrace(chooserDoc, simCtx);
  }, [chooserDoc, simCtx]);

  const handleAddNestedTable = useCallback(() => {
    const newId = generateMotionId('tbl');
    const newTable: ChooserTableNode = {
      id: newId,
      name: `SubTable_${(chooserDocRef.current?.tables.length ?? 0) + 1}`,
      columns: [
        {
          id: generateMotionId('col'),
          label: 'Is Starting',
          field: 'isStarting',
          kind: 'bool',
        },
      ],
      rows: [],
    };
    mutateDoc((prev) => ({
      ...prev,
      tables: [...prev.tables, newTable],
    }));
    setSelectedTableId(newId);
  }, [mutateDoc]);

  const handleDeleteTable = useCallback(
    (tableId: string) => {
      if (!chooserDocRef.current || tableId === chooserDocRef.current.rootTableId) {
        return;
      }
      mutateDoc((prev) => ({
        ...prev,
        tables: prev.tables
          .filter((t) => t.id !== tableId)
          .map((t) => ({
            ...t,
            rows: t.rows.map((r) =>
              r.output.type === 'nested' && r.output.tableId === tableId
                ? { ...r, output: { type: 'database', databasePath: '' } }
                : r,
            ),
          })),
      }));
      if (selectedTableId === tableId) {
        setSelectedTableId(chooserDocRef.current.rootTableId);
      }
    },
    [mutateDoc, selectedTableId],
  );

  const handleAddColumn = useCallback(() => {
    const meta = MOTION_CONTEXT_FIELD_MAP.get(addColField);
    if (!meta) return;
    const newCol: ChooserColumnDef = {
      id: generateMotionId('col'),
      label: meta.label,
      field: meta.field,
      kind: meta.kind,
      enumOptions: meta.enumOptions ? [...meta.enumOptions] : undefined,
    };
    mutateActiveTable((t) => ({
      ...t,
      columns: [...t.columns, newCol],
    }));
  }, [addColField, mutateActiveTable]);

  const handleRemoveColumn = useCallback(
    (colId: string) => {
      mutateActiveTable((t) => ({
        ...t,
        columns: t.columns.filter((c) => c.id !== colId),
        rows: t.rows.map((r) => {
          const nextCells = { ...r.cells };
          delete nextCells[colId];
          return { ...r, cells: nextCells };
        }),
      }));
    },
    [mutateActiveTable],
  );

  const handleAddRow = useCallback(() => {
    const newRow: ChooserRowDef = {
      id: generateMotionId('row'),
      label: '',
      enabled: true,
      cells: {},
      output: { type: 'database', databasePath: '' },
    };
    mutateActiveTable((t) => ({
      ...t,
      rows: [...t.rows, newRow],
    }));
  }, [mutateActiveTable]);

  const handleUpdateRow = useCallback(
    (rowId: string, updater: (r: ChooserRowDef) => ChooserRowDef) => {
      mutateActiveTable((t) => ({
        ...t,
        rows: t.rows.map((r) => (r.id === rowId ? updater(r) : r)),
      }));
    },
    [mutateActiveTable],
  );

  const handleDeleteRow = useCallback(
    (rowId: string) => {
      mutateActiveTable((t) => ({
        ...t,
        rows: t.rows.filter((r) => r.id !== rowId),
      }));
    },
    [mutateActiveTable],
  );

  const handleMoveRow = useCallback(
    (rowId: string, delta: -1 | 1) => {
      mutateActiveTable((t) => {
        const idx = t.rows.findIndex((r) => r.id === rowId);
        if (idx < 0) return t;
        const target = idx + delta;
        if (target < 0 || target >= t.rows.length) return t;
        const nextRows = [...t.rows];
        const tmp = nextRows[idx];
        nextRows[idx] = nextRows[target];
        nextRows[target] = tmp;
        return { ...t, rows: nextRows };
      });
    },
    [mutateActiveTable],
  );

  const renderCellEditor = useCallback(
    (row: ChooserRowDef, col: ChooserColumnDef) => {
      const cond: ChooserCellCondition = row.cells[col.id] ?? { kind: 'any' };
      const setCond = (next: ChooserCellCondition) => {
        handleUpdateRow(row.id, (r) => ({
          ...r,
          cells: { ...r.cells, [col.id]: next },
        }));
      };

      if (col.kind === 'bool') {
        const val =
          cond.kind === 'bool' ? (cond.value ? 'true' : 'false') : 'any';
        return (
          <select
            className={`dojo-chooser-cell-select ${val === 'any' ? 'is-any' : ''}`}
            value={val}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'any') setCond({ kind: 'any' });
              else setCond({ kind: 'bool', value: v === 'true' });
            }}
          >
            <option value="any">Any</option>
            <option value="true">True</option>
            <option value="false">False</option>
          </select>
        );
      }

      if (col.kind === 'enum') {
        const options =
          col.enumOptions ??
          MOTION_CONTEXT_FIELD_MAP.get(col.field)?.enumOptions ??
          [];
        const modeVal =
          cond.kind === 'enum' ? `${cond.op}:${cond.value}` : 'any';
        return (
          <select
            className={`dojo-chooser-cell-select ${modeVal === 'any' ? 'is-any' : ''}`}
            value={modeVal}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === 'any') {
                setCond({ kind: 'any' });
                return;
              }
              const sep = raw.indexOf(':');
              const op = raw.slice(0, sep) as 'equal' | 'not_equal';
              const value = raw.slice(sep + 1);
              setCond({ kind: 'enum', op, value });
            }}
          >
            <option value="any">Any</option>
            {options.map((opt) => (
              <option key={`eq:${opt}`} value={`equal:${opt}`}>
                = {opt}
              </option>
            ))}
            {options.map((opt) => (
              <option key={`neq:${opt}`} value={`not_equal:${opt}`}>
                != {opt}
              </option>
            ))}
          </select>
        );
      }

      if (col.kind === 'multi_enum') {
        const options =
          col.enumOptions ??
          MOTION_CONTEXT_FIELD_MAP.get(col.field)?.enumOptions ??
          [];
        const selected = cond.kind === 'multi_enum' ? cond.values : [];
        return (
          <div className="dojo-chooser-multi-chips">
            {options.map((opt) => {
              const on = selected.includes(opt);
              return (
                <button
                  key={opt}
                  type="button"
                  className={`dojo-chooser-chip ${on ? 'on' : ''}`}
                  onClick={() => {
                    const nextVals = on
                      ? selected.filter((v) => v !== opt)
                      : [...selected, opt];
                    setCond(
                      nextVals.length === 0
                        ? { kind: 'any' }
                        : { kind: 'multi_enum', values: nextVals },
                    );
                  }}
                >
                  {opt}
                </button>
              );
            })}
            {selected.length === 0 && (
              <span className="dojo-muted" style={{ fontSize: 10 }}>
                Any
              </span>
            )}
          </div>
        );
      }

      // float_range
      const minVal = cond.kind === 'float_range' && cond.min !== null ? String(cond.min) : '';
      const maxVal = cond.kind === 'float_range' && cond.max !== null ? String(cond.max) : '';
      return (
        <div className="dojo-chooser-range-cell">
          <input
            type="number"
            step="0.1"
            placeholder="-∞"
            value={minVal}
            onChange={(e) => {
              const rawMin = e.target.value === '' ? null : Number(e.target.value);
              const curMax = cond.kind === 'float_range' ? cond.max : null;
              if (rawMin === null && curMax === null) {
                setCond({ kind: 'any' });
              } else {
                setCond({
                  kind: 'float_range',
                  min: rawMin,
                  max: curMax,
                  minInclusive: true,
                  maxInclusive: true,
                });
              }
            }}
          />
          <span className="dojo-muted">..</span>
          <input
            type="number"
            step="0.1"
            placeholder="+∞"
            value={maxVal}
            onChange={(e) => {
              const rawMax = e.target.value === '' ? null : Number(e.target.value);
              const curMin = cond.kind === 'float_range' ? cond.min : null;
              if (curMin === null && rawMax === null) {
                setCond({ kind: 'any' });
              } else {
                setCond({
                  kind: 'float_range',
                  min: curMin,
                  max: rawMax,
                  minInclusive: true,
                  maxInclusive: true,
                });
              }
            }}
          />
        </div>
      );
    },
    [handleUpdateRow],
  );

  const renderTableTreePanel = useCallback(() => {
    if (loading || !chooserDoc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading Chooser...</div>
        </div>
      );
    }
    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar" style={{ justifyContent: 'space-between' }}>
          <span className="dojo-section-title">
            Nested Tables ({chooserDoc.tables.length})
          </span>
          <RichTooltip simpleText="Create Nested Sub-Table">
            <button
              type="button"
              className="dojo-icon-btn sm"
              onClick={handleAddNestedTable}
            >
              <IconPlus size={12} />
            </button>
          </RichTooltip>
        </div>

        <div className="dojo-panel-scroll">
          {tableTree.map(({ table, depth, unlinked }) => {
            const isSel = activeTable?.id === table.id;
            const isVisited = simTrace?.visitedTableIds.has(table.id) ?? false;
            const hitCount = simTrace?.matchedRowIdsByTable.get(table.id)?.size ?? 0;
            const isRoot = table.id === chooserDoc.rootTableId;
            return (
              <div
                key={table.id}
                className={`dojo-list-item ${isSel ? 'selected' : ''}`}
                style={{ paddingLeft: 8 + Math.min(depth, 6) * 14 }}
                onClick={() => setSelectedTableId(table.id)}
              >
                <span className="dojo-list-item-main">
                  <span
                    className={`dojo-status-dot ${isVisited ? (hitCount > 0 ? 'green' : 'blue') : 'muted'}`}
                  />
                  <span className="dojo-ellipsis">{table.name}</span>
                  {isRoot && <span className="dojo-pill-badge blue">ROOT</span>}
                  {unlinked && <span className="dojo-pill-badge">UNLINKED</span>}
                </span>
                <span className="dojo-list-item-meta">
                  <span className="dojo-mono">
                    {hitCount > 0 ? `${hitCount}/${table.rows.length}` : `${table.rows.length}r`}
                  </span>
                  {!isRoot && (
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteTable(table.id);
                      }}
                    >
                      <IconTrash size={10} />
                    </button>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }, [
    loading,
    chooserDoc,
    tableTree,
    activeTable?.id,
    simTrace,
    handleAddNestedTable,
    handleDeleteTable,
  ]);

  const renderMatrixPanel = useCallback(() => {
    if (loading || !chooserDoc || !activeTable) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading Chooser Matrix...</div>
        </div>
      );
    }

    const hitRowIds = simTrace?.matchedRowIdsByTable.get(activeTable.id);
    const nestedTargets = chooserDoc.tables.filter(
      (t) => t.id !== activeTable.id,
    );

    return (
      <div className="dojo-panel-surface">
        {/* Sub-toolbar for Active Table & Fallback */}
        <div className="dojo-panel-toolbar dojo-chooser-subbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="dojo-muted" style={{ fontSize: 11 }}>
              Table:
            </span>
            <input
              type="text"
              className="dojo-input compact"
              style={{ width: 170 }}
              value={activeTable.name}
              onChange={(e) =>
                mutateActiveTable((t) => ({ ...t, name: e.target.value }))
              }
            />
            <span className="dojo-muted" style={{ fontSize: 11, marginLeft: 6 }}>
              Fallback DB:
            </span>
            <div style={{ width: 190 }}>
              <ObjectPicker
                kind="motion_db"
                value={chooserDoc.fallbackDatabasePath ?? ''}
                options={dbPickerOptions}
                placeholder="None"
                onChange={(v) =>
                  mutateDoc((prev) => ({ ...prev, fallbackDatabasePath: v }))
                }
              />
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <select
              className="dojo-chooser-cell-select"
              style={{ width: 150 }}
              value={addColField}
              onChange={(e) =>
                setAddColField(e.target.value as MotionContextField)
              }
            >
              {MOTION_CONTEXT_FIELD_METAS.map((m) => (
                <option key={m.field} value={m.field}>
                  {m.label} ({m.kind})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={handleAddColumn}
            >
              <IconPlus size={11} />
              <span>Column</span>
            </button>
            <button
              type="button"
              className="dojo-btn accent compact"
              onClick={handleAddRow}
            >
              <IconPlus size={11} />
              <span>Row</span>
            </button>
          </div>
        </div>

        {/* Rules Matrix */}
        <div className="dojo-chooser-matrix-wrap">
          <table className="dojo-chooser-matrix">
            <thead>
              <tr>
                <th style={{ width: 32 }}>#</th>
                <th style={{ width: 30 }}>On</th>
                <th style={{ minWidth: 230 }}>Output (Database / Nested Table)</th>
                {activeTable.columns.map((col) => (
                  <th key={col.id} style={{ minWidth: 126 }}>
                    <div className="dojo-chooser-th-inner">
                      <span>{col.label}</span>
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        title="Remove Column"
                        onClick={() => handleRemoveColumn(col.id)}
                      >
                        <IconTrash size={10} />
                      </button>
                    </div>
                  </th>
                ))}
                <th style={{ width: 76 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {activeTable.rows.map((row, rowIdx) => {
                const isHit = hitRowIds?.has(row.id) ?? false;
                return (
                  <tr
                    key={row.id}
                    className={`${isHit ? 'is-hit' : ''} ${!row.enabled ? 'is-disabled' : ''}`}
                  >
                    <td className="dojo-mono dojo-muted" style={{ textAlign: 'center' }}>
                      {rowIdx + 1}
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <input
                        type="checkbox"
                        checked={row.enabled}
                        onChange={(e) =>
                          handleUpdateRow(row.id, (r) => ({
                            ...r,
                            enabled: e.target.checked,
                          }))
                        }
                      />
                    </td>
                    <td>
                      <div className="dojo-chooser-output-cell">
                        <button
                          type="button"
                          className={`dojo-pill-badge ${row.output.type === 'nested' ? 'blue' : 'green'}`}
                          title="Click to toggle Database vs Nested Table"
                          onClick={() =>
                            handleUpdateRow(row.id, (r) => ({
                              ...r,
                              output:
                                r.output.type === 'database'
                                  ? {
                                      type: 'nested',
                                      tableId: nestedTargets[0]?.id ?? '',
                                    }
                                  : { type: 'database', databasePath: '' },
                            }))
                          }
                        >
                          {row.output.type === 'nested' ? 'SUB' : 'DB'}
                        </button>
                        {row.output.type === 'database' ? (
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <ObjectPicker
                              kind="motion_db"
                              value={row.output.databasePath}
                              options={dbPickerOptions}
                              placeholder="Select Database..."
                              onChange={(v) =>
                                handleUpdateRow(row.id, (r) => ({
                                  ...r,
                                  output: { type: 'database', databasePath: v },
                                }))
                              }
                              onLocate={
                                row.output.databasePath
                                  ? () => {
                                      const found = dbEntryByPath.get(
                                        row.output.type === 'database'
                                          ? row.output.databasePath
                                          : '',
                                      );
                                      if (found) onOpenAsset(found);
                                    }
                                  : undefined
                              }
                            />
                          </div>
                        ) : (
                          <>
                            <select
                              className="dojo-chooser-cell-select"
                              style={{ flex: 1 }}
                              value={row.output.tableId}
                              onChange={(e) =>
                                handleUpdateRow(row.id, (r) => ({
                                  ...r,
                                  output: {
                                    type: 'nested',
                                    tableId: e.target.value,
                                  },
                                }))
                              }
                            >
                              <option value="">Select Nested Table...</option>
                              {nestedTargets.map((nt) => (
                                <option key={nt.id} value={nt.id}>
                                  {nt.name}
                                </option>
                              ))}
                            </select>
                            {row.output.tableId && (
                              <RichTooltip simpleText="Open Nested Table">
                                <button
                                  type="button"
                                  className="dojo-icon-btn sm"
                                  onClick={() => {
                                    if (row.output.type === 'nested') {
                                      setSelectedTableId(row.output.tableId);
                                    }
                                  }}
                                >
                                  <IconArrowRight size={11} />
                                </button>
                              </RichTooltip>
                            )}
                          </>
                        )}
                      </div>
                    </td>

                    {activeTable.columns.map((col) => (
                      <td key={col.id}>{renderCellEditor(row, col)}</td>
                    ))}

                    <td>
                      <div className="dojo-chooser-row-actions">
                        <button
                          type="button"
                          className="dojo-icon-btn sm"
                          disabled={rowIdx === 0}
                          title="Move Up"
                          onClick={() => handleMoveRow(row.id, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="dojo-icon-btn sm"
                          disabled={rowIdx === activeTable.rows.length - 1}
                          title="Move Down"
                          onClick={() => handleMoveRow(row.id, 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="dojo-icon-btn sm"
                          title="Delete Row"
                          onClick={() => handleDeleteRow(row.id)}
                        >
                          <IconTrash size={11} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {activeTable.rows.length === 0 && (
                <tr>
                  <td
                    colSpan={activeTable.columns.length + 4}
                    className="dojo-inspector-empty"
                    style={{ textAlign: 'center', padding: 20 }}
                  >
                    No rules in this table. Click &ldquo;+ Row&rdquo; to add a rule.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }, [
    loading,
    chooserDoc,
    activeTable,
    simTrace,
    mutateActiveTable,
    dbPickerOptions,
    dbEntryByPath,
    onOpenAsset,
    addColField,
    handleAddColumn,
    handleAddRow,
    handleRemoveColumn,
    handleUpdateRow,
    handleMoveRow,
    handleDeleteRow,
    renderCellEditor,
  ]);

  const renderSimulatorPanel = useCallback(() => {
    const matched = simTrace?.matchedDatabases ?? [];
    const applyPreset = (patch: Partial<MotionMatchingQueryContext>) => {
      setSimCtx({ ...createDefaultMotionContext(), ...patch });
    };

    return (
      <PropertyInspector searchable={false}>
        <PropertyCategory title="Quick Presets">
          <div className="dojo-chooser-preset-grid">
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() =>
                applyPreset({
                  movementMode: 'on_ground',
                  stance: 'stand',
                  movementState: 'idle',
                  gait: 'run',
                  speed2D: 0,
                })
              }
            >
              Stand Idle
            </button>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() =>
                applyPreset({
                  movementMode: 'on_ground',
                  stance: 'stand',
                  movementState: 'moving',
                  gait: 'run',
                  speed2D: 2.0,
                  isStarting: true,
                })
              }
            >
              Run Start
            </button>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() =>
                applyPreset({
                  movementMode: 'on_ground',
                  stance: 'stand',
                  movementState: 'moving',
                  gait: 'sprint',
                  speed2D: 6.2,
                  isPivoting: true,
                })
              }
            >
              Sprint Pivot
            </button>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() =>
                applyPreset({
                  movementMode: 'on_ground',
                  stance: 'crouch',
                  movementState: 'moving',
                  gait: 'run',
                  speed2D: 2.0,
                })
              }
            >
              Crouch Move
            </button>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() =>
                applyPreset({
                  movementMode: 'in_air',
                  stance: 'stand',
                  movementState: 'moving',
                  gait: 'run',
                  speed2D: 4.0,
                  timeToLand: 0.25,
                })
              }
            >
              InAir Fall
            </button>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() =>
                applyPreset({
                  movementMode: 'on_ground',
                  stance: 'stand',
                  movementState: 'moving',
                  gait: 'run',
                  speed2D: 3.0,
                  justLandedHeavy: true,
                })
              }
            >
              Heavy Land
            </button>
          </div>
        </PropertyCategory>

        <PropertyCategory
          title={`Resolved Buckets (${matched.length})`}
        >
          {simTrace?.usedFallback && (
            <div style={{ padding: '4px 8px' }}>
              <span className="dojo-pill-badge orange">Fallback Used</span>
            </div>
          )}
          {matched.length === 0 ? (
            <div className="dojo-inspector-empty">
              No databases matched current context
            </div>
          ) : (
            <div className="dojo-chooser-sim-results">
              {matched.map((dbPath, i) => {
                const entry = dbEntryByPath.get(dbPath);
                const label = entry?.name ?? dbPath.split('/').pop() ?? dbPath;
                return (
                  <div key={dbPath} className="dojo-chooser-sim-item">
                    <span className="dojo-mono dojo-muted">{i + 1}.</span>
                    <span className="dojo-ellipsis" title={dbPath}>
                      {label}
                    </span>
                    {entry && (
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        onClick={() => onOpenAsset(entry)}
                      >
                        <IconExternal size={10} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </PropertyCategory>

        <PropertyCategory title="Simulated Context">
          <PropertyRow label="Mode">
            <SegmentedControl
              value={simCtx.movementMode}
              options={[
                { value: 'on_ground', label: 'OnGround' },
                { value: 'in_air', label: 'InAir' },
              ]}
              onChange={(v) =>
                setSimCtx((c) => ({ ...c, movementMode: v }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Stance">
            <SegmentedControl
              value={simCtx.stance}
              options={[
                { value: 'stand', label: 'Stand' },
                { value: 'crouch', label: 'Crouch' },
              ]}
              onChange={(v) => setSimCtx((c) => ({ ...c, stance: v }))}
            />
          </PropertyRow>
          <PropertyRow label="State">
            <SegmentedControl
              value={simCtx.movementState}
              options={[
                { value: 'idle', label: 'Idle' },
                { value: 'moving', label: 'Moving' },
              ]}
              onChange={(v) =>
                setSimCtx((c) => ({ ...c, movementState: v }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Gait">
            <SegmentedControl
              value={simCtx.gait}
              options={[
                { value: 'walk', label: 'Walk' },
                { value: 'run', label: 'Run' },
                { value: 'sprint', label: 'Sprint' },
              ]}
              onChange={(v) => setSimCtx((c) => ({ ...c, gait: v }))}
            />
          </PropertyRow>
          <PropertyRow label="Speed 2D">
            <SpinBox
              value={simCtx.speed2D}
              min={0}
              max={10}
              step={0.1}
              precision={2}
              unit="m/s"
              onChange={(v) => setSimCtx((c) => ({ ...c, speed2D: v }))}
            />
          </PropertyRow>
          <PropertyRow label="Time To Land">
            <SpinBox
              value={simCtx.timeToLand}
              min={0}
              max={3}
              step={0.05}
              precision={2}
              unit="s"
              onChange={(v) => setSimCtx((c) => ({ ...c, timeToLand: v }))}
            />
          </PropertyRow>
          <PropertyRow label="Is Starting">
            <BoolToggle
              checked={simCtx.isStarting}
              onChange={(v) => setSimCtx((c) => ({ ...c, isStarting: v }))}
            />
          </PropertyRow>
          <PropertyRow label="Is Pivoting">
            <BoolToggle
              checked={simCtx.isPivoting}
              onChange={(v) => setSimCtx((c) => ({ ...c, isPivoting: v }))}
            />
          </PropertyRow>
          <PropertyRow label="Turn In Place">
            <BoolToggle
              checked={simCtx.shouldTurnInPlace}
              onChange={(v) =>
                setSimCtx((c) => ({ ...c, shouldTurnInPlace: v }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Spin Transition">
            <BoolToggle
              checked={simCtx.shouldSpinTransition}
              onChange={(v) =>
                setSimCtx((c) => ({ ...c, shouldSpinTransition: v }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Land Light">
            <BoolToggle
              checked={simCtx.justLandedLight}
              onChange={(v) =>
                setSimCtx((c) => ({ ...c, justLandedLight: v }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Land Heavy">
            <BoolToggle
              checked={simCtx.justLandedHeavy}
              onChange={(v) =>
                setSimCtx((c) => ({ ...c, justLandedHeavy: v }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Just Traversed">
            <BoolToggle
              checked={simCtx.justTraversed}
              onChange={(v) =>
                setSimCtx((c) => ({ ...c, justTraversed: v }))
              }
            />
          </PropertyRow>
          <PropertyRow label="Path" readonly>
            <TelemetryValue value={asset.path} tone="muted" />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [simTrace, simCtx, dbEntryByPath, onOpenAsset, asset.path]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'tables',
        title: 'Table Tree',
        icon: <IconOutliner size={12} />,
        defaultSidebarSide: 'left',
        render: renderTableTreePanel,
      },
      {
        id: 'matrix',
        title: 'Rules Matrix',
        icon: <IconCompass size={12} />,
        closable: false,
        minimizable: false,
        render: renderMatrixPanel,
      },
      {
        id: 'simulator',
        title: 'Live Simulator',
        icon: <IconActivity size={12} />,
        defaultSidebarSide: 'right',
        render: renderSimulatorPanel,
      },
    ],
    [renderTableTreePanel, renderMatrixPanel, renderSimulatorPanel],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const main = api.addPanel({
      id: 'matrix',
      component: 'slot',
      title: 'Rules Matrix',
    });
    api.addPanel({
      id: 'tables',
      component: 'slot',
      title: 'Table Tree',
      position: { referencePanel: main, direction: 'left' },
      initialWidth: 230,
    });
    api.addPanel({
      id: 'simulator',
      component: 'slot',
      title: 'Live Simulator',
      position: { referencePanel: main, direction: 'right' },
      initialWidth: 290,
    });
  }, []);

  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            onSave: handleSave,
            tooltip: 'Save Chooser Table (Cmd/Ctrl + S)',
          }}
          center={
            <>
              {chooserDoc && (
                <div style={{ width: 170 }}>
                  <SegmentedControl
                    value={chooserDoc.mode}
                    options={[
                      { value: 'all_results', label: 'AllResults' },
                      { value: 'first_match', label: 'FirstMatch' },
                    ]}
                    onChange={(m) =>
                      mutateDoc((prev) => ({
                        ...prev,
                        mode: m as ChooserEvaluationMode,
                      }))
                    }
                  />
                </div>
              )}
              <RichTooltip simpleText="Save & Load This Chooser in Active Playground">
                <button
                  type="button"
                  className="dojo-btn primary"
                  disabled={!chooserDoc}
                  onClick={() => void handleLoadInPlayground()}
                >
                  <IconPlay size={12} />
                  <span>Run in Playground</span>
                </button>
              </RichTooltip>
            </>
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="chooser_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
