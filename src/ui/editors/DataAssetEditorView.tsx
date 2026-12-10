import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import {
  AssetEntry,
  dojoAssetManager,
} from '../../engine/assets/DojoAssetManager';
import {
  createDefaultDataAssetDoc,
  DataAssetDocument,
  normalizeDataAssetDoc,
} from '../../engine/data/DataAssetTypes';
import { dataSchemaRegistry } from '../../engine/data/DataSchemaRegistry';
import { buildDefaultProps } from '../../engine/scene/PropSchema';
import { DockPanelDef, DojoDockWorkspace } from '../dock/DojoDockWorkspace';
import {
  IconCode,
  IconRedo,
  IconReset,
  IconSchema,
  IconSliders,
  IconUndo,
} from '../icons/DojoIcons';
import { DataFieldsRenderer, PropertyCategory, PropertyInspector, PropertyRow, TelemetryValue } from '../inspector';
import { RichTooltip } from '../primitives/RichTooltip';
import {
  EditorToolbar,
  EditorToolbarGroup,
  EditorToolbarSeparator,
  EditorWorkspaceLayout,
} from './EditorToolbar';
import type { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';

const MAX_UNDO_HISTORY = 60;

export function DataAssetEditorView({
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
  const [doc, setDoc] = useState<DataAssetDocument | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [saving, setSaving] = useState(false);
  const [schemaRev, setSchemaRev] = useState(() =>
    dataSchemaRegistry.getRevision(),
  );
  const [historyVersion, setHistoryVersion] = useState(0);

  const docRef = useRef<DataAssetDocument | null>(null);
  docRef.current = doc;
  const savedJsonRef = useRef(savedJson);
  savedJsonRef.current = savedJson;

  const undoStackRef = useRef<DataAssetDocument[]>([]);
  const redoStackRef = useRef<DataAssetDocument[]>([]);
  const lastTxIdRef = useRef<string | null>(null);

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

  // Register any schema .ts paths present in the catalog
  useEffect(() => {
    const schemaPaths = catalog.entries
      .filter((e) => e.kind === 'data_schema')
      .map((e) => e.path);
    if (schemaPaths.length > 0) {
      dataSchemaRegistry.registerPaths(schemaPaths);
    }
  }, [catalog.entries]);

  // Subscribe to Schema HMR reloads
  useEffect(() => {
    return dataSchemaRegistry.subscribe(() => {
      setSchemaRev(dataSchemaRegistry.getRevision());
    });
  }, []);

  const registeredSchema = useMemo(() => {
    void schemaRev;
    if (!doc?.schemaId) return undefined;
    return dataSchemaRegistry.getSchema(doc.schemaId);
  }, [doc?.schemaId, schemaRev]);

  const schemaDef = registeredSchema?.definition ?? null;
  const schemaPath = doc?.schemaPath || registeredSchema?.path || '';
  const schemaEntry = schemaPath ? catalogByPath.get(schemaPath) : undefined;

  const pushUndoSnapshot = useCallback(
    (prev: DataAssetDocument, transactionId?: string) => {
      if (transactionId && lastTxIdRef.current === transactionId) {
        return;
      }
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
      updater: (prev: DataAssetDocument) => DataAssetDocument,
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
    setHistoryVersion((v) => v + 1);
  }, []);

  const handleSave = useCallback(async () => {
    const current = docRef.current;
    if (!current || saving) return;
    setSaving(true);
    try {
      const normalized = schemaDef
        ? normalizeDataAssetDoc(current, schemaDef)
        : current;
      await dojoAssetManager.saveDataAssetDoc(asset.path, normalized);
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
    workspaceMode: 'data_asset_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      const schemaPaths = catalog.entries
        .filter((e) => e.kind === 'data_schema')
        .map((e) => e.path);
      if (schemaPaths.length > 0) {
        dataSchemaRegistry.registerPaths(schemaPaths);
      }
      const loaded = await dojoAssetManager.loadDataAssetDoc(asset.path);
      if (signal.cancelled) return;
      undoStackRef.current = [];
      redoStackRef.current = [];
      lastTxIdRef.current = null;
      docRef.current = loaded;
      setDoc(loaded);
      const snapJson = JSON.stringify(loaded);
      savedJsonRef.current = snapJson;
      setSavedJson(snapJson);
      setHistoryVersion((v) => v + 1);
    },
    onActivate: () => {
      engine.setWorkspaceMode('data_asset_editor');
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
        },
      }),
      restore: async (draft) => {
        const curDoc = draft.documents.find((d) => d.id === 'current');
        const baseDoc = draft.documents.find((d) => d.id === 'baseline');
        if (curDoc) {
          const parsed = JSON.parse(curDoc.text) as DataAssetDocument;
          docRef.current = parsed;
          setDoc(parsed);
        }
        if (baseDoc) {
          savedJsonRef.current = baseDoc.text;
          setSavedJson(baseDoc.text);
        }
        undoStackRef.current = draft.documents
          .filter((d) => d.id.startsWith('undo:'))
          .map((d) => JSON.parse(d.text) as DataAssetDocument);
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

  // Live reload when schema or self changes on disk
  useEffect(() => {
    return dojoAssetManager.subscribeAssetChanges((ev) => {
      void dataSchemaRegistry.reloadChanged(ev.paths);
      const selfChanged = ev.paths.some((p) => p === asset.path);
      if (selfChanged && !dirty) {
        void dojoAssetManager.loadDataAssetDoc(asset.path).then((fresh) => {
          docRef.current = fresh;
          setDoc(fresh);
          const json = JSON.stringify(fresh);
          savedJsonRef.current = json;
          setSavedJson(json);
        });
      }
    });
  }, [asset.path, dirty]);

  // Tab-scoped Undo/Redo keyboard shortcuts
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

  const handleFieldChange = useCallback(
    (propKey: string, nextValue: unknown, transactionId?: string) => {
      updateDoc(
        (prev) => ({
          ...prev,
          data: {
            ...prev.data,
            [propKey]: nextValue,
          },
        }),
        transactionId,
      );
    },
    [updateDoc],
  );

  const handleResetAll = useCallback(() => {
    if (!schemaDef) return;
    updateDoc((prev) => ({
      ...createDefaultDataAssetDoc(schemaDef, prev.schemaPath || schemaPath),
    }));
  }, [schemaDef, schemaPath, updateDoc]);

  const coercedData = useMemo(() => {
    if (!doc) return {};
    if (!schemaDef) return doc.data;
    return buildDefaultProps(schemaDef.fields, doc.data);
  }, [doc, schemaDef]);

  const renderPropertiesPanel = useCallback(() => {
    if (loading || !doc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading DataAsset...</div>
        </div>
      );
    }

    if (!schemaDef) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-data-warning-banner">
            <div>
              Schema <code>{doc.schemaId || '(missing)'}</code> not found in{' '}
              <code>assets/schemas/</code>.
            </div>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() => void dataSchemaRegistry.preloadAll()}
            >
              Reload Schemas
            </button>
          </div>
          <pre className="dojo-data-json-preview">
            {JSON.stringify(doc, null, 2)}
          </pre>
        </div>
      );
    }

    return (
      <PropertyInspector key={doc.schemaId}>
        <DataFieldsRenderer
          schema={schemaDef.fields}
          values={coercedData}
          catalog={catalog}
          catalogByPath={catalogByPath}
          fieldPrefix={doc.schemaId}
          groupByCategory
          onChange={handleFieldChange}
          onOpenAsset={onOpenAsset}
        />
      </PropertyInspector>
    );
  }, [
    loading,
    doc,
    schemaDef,
    coercedData,
    catalog,
    catalogByPath,
    handleFieldChange,
    onOpenAsset,
  ]);

  const formattedJson = useMemo(() => {
    if (!doc) return '';
    return JSON.stringify({ ...doc, data: coercedData }, null, 2);
  }, [doc, coercedData]);

  const renderSchemaInfoPanel = useCallback(() => {
    if (!doc) {
      return (
        <div className="dojo-panel-surface">
          <div className="dojo-inspector-empty">Loading...</div>
        </div>
      );
    }
    return (
      <div className="dojo-data-side-panel">
        <PropertyInspector searchable={false}>
          <PropertyCategory title="Schema Binding" defaultOpen>
            <PropertyRow label="Asset Path" readonly>
              <TelemetryValue value={asset.path} tone="muted" />
            </PropertyRow>
            <PropertyRow label="Schema ID" readonly>
              <TelemetryValue
                value={doc.schemaId || 'Unknown'}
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
            {schemaDef?.description && (
              <PropertyRow label="Description" readonly>
                <TelemetryValue value={schemaDef.description} tone="muted" />
              </PropertyRow>
            )}
          </PropertyCategory>
        </PropertyInspector>

        <div className="dojo-data-json-section">
          <div className="dojo-panel-toolbar">
            <span className="dojo-section-title">JSON Preview</span>
            <button
              type="button"
              className="dojo-btn compact"
              onClick={() => {
                void navigator.clipboard?.writeText(formattedJson);
                onToast('Copied JSON to clipboard', 'info');
              }}
            >
              Copy JSON
            </button>
          </div>
          <pre className="dojo-data-json-preview">{formattedJson}</pre>
        </div>
      </div>
    );
  }, [
    doc,
    asset.path,
    schemaDef,
    schemaEntry,
    schemaPath,
    formattedJson,
    onOpenAsset,
    onToast,
  ]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'data-properties',
        title: schemaDef?.label ? `${schemaDef.label} Properties` : 'Properties',
        icon: <IconSliders size={12} />,
        closable: false,
        minimizable: false,
        render: renderPropertiesPanel,
      },
      {
        id: 'schema-info',
        title: 'Schema & JSON',
        icon: <IconSchema size={12} />,
        defaultSidebarSide: 'right',
        render: renderSchemaInfoPanel,
      },
    ],
    [schemaDef?.label, renderPropertiesPanel, renderSchemaInfoPanel],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const main = api.addPanel({
      id: 'data-properties',
      component: 'slot',
      title: 'Properties',
    });
    api.addPanel({
      id: 'schema-info',
      component: 'slot',
      title: 'Schema & JSON',
      position: { referencePanel: main, direction: 'right' },
      initialWidth: 340,
    });
  }, []);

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
            tooltip: 'Save DataAsset (Cmd/Ctrl + S)',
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
              <RichTooltip simpleText="Reset All Fields to Schema Defaults">
                <button
                  type="button"
                  className="dojo-btn compact"
                  disabled={!schemaDef}
                  onClick={handleResetAll}
                >
                  <IconReset size={11} />
                  <span>Reset Defaults</span>
                </button>
              </RichTooltip>
            </EditorToolbarGroup>
          }
          right={
            <EditorToolbarGroup>
              <span className="dojo-pill-badge ue-data-asset">
                {doc?.schemaId || 'DATA'}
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
        workspaceKey="data_asset_editor"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
