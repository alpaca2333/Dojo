import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DockviewApi } from 'dockview-react';
import {
  dojoAssetManager,
  ScriptDiagnostic,
  ScriptUsageRef,
} from '../../engine/assets/DojoAssetManager';
import { scriptRegistry } from '../../engine/scripting/ScriptRegistry';
import { serializeScriptDefinition } from '../../engine/scripting/sdk';
import {
  DockPanelDef,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import {
  IconCode,
  IconExternal,
  IconFolder,
  IconLock,
  IconPrefab,
  IconRefresh,
  IconSave,
  IconScene,
  IconSliders,
  IconTerminal,
  IconUnlock,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';
import { VirtualList } from '../primitives/VirtualList';
import type { AssetEditorProps } from './types';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';

const LazyCodeMirrorCanvas = lazy(() => import('./script/CodeMirrorCanvas'));

export function ScriptEditorView({
  asset,
  catalog,
  engine,
  isActive,
  dockRef,
  onDockStateChange,
  renderContentBrowser,
  onDirtyChange,
  onToast,
  onOpenAsset,
  navRequest,
}: AssetEditorProps) {
  const [source, setSource] = useState('');
  const [savedSource, setSavedSource] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [diagnostics, setDiagnostics] = useState<ScriptDiagnostic[]>([]);
  const [checkingDiags, setCheckingDiags] = useState(false);
  const [usages, setUsages] = useState<ScriptUsageRef[]>([]);
  const [externalChangedBanner, setExternalChangedBanner] = useState(false);
  const [scriptRev, setScriptRev] = useState(() => scriptRegistry.getRevision());
  const [jumpToLine, setJumpToLine] = useState<{
    line: number;
    seq: number;
  } | null>(null);

  const dirty = source !== savedSource;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const diagTimerRef = useRef<number | null>(null);

  useEffect(() => {
    onDirtyChange(asset.path, dirty);
  }, [asset.path, dirty, onDirtyChange]);

  // Subscribe to ScriptRegistry hot-reload updates so Inspector schema stays fresh
  useEffect(() => {
    return scriptRegistry.subscribe(() => {
      setScriptRev(scriptRegistry.getRevision());
    });
  }, []);

  // Forward incoming navigation line jumps (e.g. from Console stack trace or Details)
  useEffect(() => {
    if (navRequest?.line && navRequest.line > 0) {
      setJumpToLine({ line: navRequest.line, seq: navRequest.seq });
    }
  }, [navRequest]);

  const runDiagnostics = useCallback(
    async (text: string) => {
      setCheckingDiags(true);
      try {
        const res = await dojoAssetManager.getScriptDiagnostics(
          asset.path,
          text,
        );
        setDiagnostics(res);
      } finally {
        setCheckingDiags(false);
      }
    },
    [asset.path],
  );

  const refreshUsages = useCallback(async () => {
    try {
      const found = await dojoAssetManager.findScriptUsages(asset.path);
      setUsages(found);
    } catch {
      // ignore usage scan failures
    }
  }, [asset.path]);

  const handleSave = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    try {
      const current = sourceRef.current;
      await dojoAssetManager.saveScriptSource(asset.path, current);
      setSavedSource(current);
      setExternalChangedBanner(false);
      await scriptRegistry.load(asset.path, true);
      void runDiagnostics(current);
      void refreshUsages();
      onToast(`Saved ${asset.path}`, 'success');
    } catch (err) {
      onToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setSaving(false);
    }
  }, [asset.path, saving, runDiagnostics, refreshUsages, onToast]);

  const { loading } = useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: 'script_editor',
    engine,
    isActive,
    loadAsset: async (signal) => {
      const text = await dojoAssetManager.loadScriptSource(asset.path);
      if (signal.cancelled) return;
      setSource(text);
      setSavedSource(text);
      setExternalChangedBanner(false);
      void scriptRegistry.load(asset.path, false);
      void runDiagnostics(text);
      void refreshUsages();
    },
    onActivate: () => {
      engine.setWorkspaceMode('script_editor');
      void refreshUsages();
    },
    onSave: handleSave,
    onLoadError: (err) => {
      onToast(
        `Load script failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    },
  });

  // Live filesystem sync when AI or external IDE modifies this script on disk
  useEffect(() => {
    return dojoAssetManager.subscribeAssetChanges((ev) => {
      const hit = ev.paths.some(
        (p) => p === asset.path || p.endsWith(`/${asset.path}`),
      );
      if (!hit) return;
      void (async () => {
        try {
          const diskText = await dojoAssetManager.loadScriptSource(asset.path);
          if (diskText === sourceRef.current) {
            setSavedSource(diskText);
            return;
          }
          if (!dirtyRef.current) {
            setSource(diskText);
            setSavedSource(diskText);
            await scriptRegistry.load(asset.path, true);
            void runDiagnostics(diskText);
          } else {
            setExternalChangedBanner(true);
          }
        } catch {
          // ignore transient read errors
        }
      })();
    });
  }, [asset.path, runDiagnostics]);

  const handleSourceChange = useCallback(
    (next: string) => {
      setSource(next);
      if (diagTimerRef.current !== null) {
        window.clearTimeout(diagTimerRef.current);
      }
      diagTimerRef.current = window.setTimeout(() => {
        void runDiagnostics(next);
      }, 600);
    },
    [runDiagnostics],
  );

  useEffect(() => {
    return () => {
      if (diagTimerRef.current !== null) {
        window.clearTimeout(diagTimerRef.current);
      }
    };
  }, []);

  const handleReloadFromDisk = useCallback(async () => {
    try {
      const text = await dojoAssetManager.loadScriptSource(asset.path);
      setSource(text);
      setSavedSource(text);
      setExternalChangedBanner(false);
      await scriptRegistry.load(asset.path, true);
      void runDiagnostics(text);
      onToast(`Reloaded ${asset.path} from disk`, 'info');
    } catch (err) {
      onToast(
        `Reload failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  }, [asset.path, runDiagnostics, onToast]);

  const handleOpenExternal = useCallback(async () => {
    const ok = await dojoAssetManager.openInExternalIde(
      asset.path,
      jumpToLine?.line,
    );
    if (!ok) {
      onToast(
        'Could not launch Cursor/VSCode CLI. File is at assets/' + asset.path,
        'info',
      );
    }
  }, [asset.path, jumpToLine?.line, onToast]);

  const scriptRecord = useMemo(() => {
    void scriptRev;
    return scriptRegistry.getRecord(asset.path);
  }, [asset.path, scriptRev]);

  const serializedSchema = useMemo(() => {
    if (!scriptRecord?.definition) return null;
    return serializeScriptDefinition(asset.path, scriptRecord.definition);
  }, [asset.path, scriptRecord]);

  const catalogByPath = useMemo(() => {
    const map = new Map<string, (typeof catalog.entries)[number]>();
    for (const e of catalog.entries) {
      map.set(e.path, e);
    }
    return map;
  }, [catalog.entries]);

  const errorCount = useMemo(
    () => diagnostics.filter((d) => d.severity === 'error').length,
    [diagnostics],
  );
  const warningCount = diagnostics.length - errorCount;

  const renderCodePanel = useCallback(() => {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          background: 'var(--gray-sunken)',
        }}
      >
        <div
          style={{
            height: 30,
            padding: '0 8px',
            background: 'var(--gray-tabwell)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <IconCode size={12} />
            <span
              style={{
                fontSize: 11,
                fontFamily: 'var(--font-mono)',
                color: 'var(--text-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              assets/{asset.path}
            </span>
            {dirty && <span className="dojo-status-dot yellow" title="Unsaved changes" />}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <span
              style={{
                fontSize: 10.5,
                padding: '2px 6px',
                borderRadius: 3,
                background:
                  errorCount > 0
                    ? 'rgba(239, 68, 68, 0.2)'
                    : 'rgba(34, 197, 94, 0.16)',
                color:
                  errorCount > 0 ? '#f87171' : '#4ade80',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {checkingDiags
                ? 'Checking...'
                : errorCount > 0
                  ? `${errorCount} Error${errorCount > 1 ? 's' : ''}`
                  : warningCount > 0
                    ? `OK · ${warningCount} Warn`
                    : 'TS OK'}
            </span>

            <RichTooltip
              simpleText={
                readOnly
                  ? 'Read-Only View Mode (Click to unlock editing)'
                  : 'Edit Mode (Click to lock read-only)'
              }
            >
              <button
                type="button"
                className={`dojo-btn compact ${readOnly ? 'active' : ''}`}
                onClick={() => setReadOnly((v) => !v)}
              >
                {readOnly ? <IconLock size={11} /> : <IconUnlock size={11} />}
                <span>{readOnly ? 'View' : 'Edit'}</span>
              </button>
            </RichTooltip>

            <RichTooltip simpleText="Reload from Disk">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => void handleReloadFromDisk()}
              >
                <IconRefresh size={11} />
              </button>
            </RichTooltip>

            <RichTooltip simpleText="Open in External IDE (Cursor / VSCode)">
              <button
                type="button"
                className="dojo-btn compact"
                onClick={() => void handleOpenExternal()}
              >
                <IconExternal size={11} />
                <span>IDE</span>
              </button>
            </RichTooltip>

            <button
              type="button"
              className={`dojo-btn compact ${dirty ? 'primary' : ''}`}
              disabled={saving || !dirty}
              onClick={() => void handleSave()}
            >
              <IconSave size={11} />
              <span>{saving ? 'Saving' : 'Save'}</span>
            </button>
          </div>
        </div>

        {externalChangedBanner && (
          <div
            style={{
              padding: '5px 10px',
              background: 'rgba(234, 179, 8, 0.16)',
              color: '#facc15',
              fontSize: 11,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>File changed on disk (external editor or AI agent).</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="dojo-btn compact primary"
                onClick={() => void handleReloadFromDisk()}
              >
                Reload Disk
              </button>
              <button
                type="button"
                className="dojo-btn compact"
                onClick={() => setExternalChangedBanner(false)}
              >
                Keep Mine
              </button>
            </div>
          </div>
        )}

        <div style={{ flex: 1, minHeight: 0 }}>
          {loading ? (
            <div className="dojo-browser-empty">Loading script...</div>
          ) : (
            <Suspense
              fallback={
                <div className="dojo-browser-empty">
                  Loading CodeMirror 6 editor...
                </div>
              }
            >
              <LazyCodeMirrorCanvas
                value={source}
                readOnly={readOnly}
                diagnostics={diagnostics}
                jumpToLine={jumpToLine}
                onChange={handleSourceChange}
                onSave={() => void handleSave()}
              />
            </Suspense>
          )}
        </div>
      </div>
    );
  }, [
    asset.path,
    dirty,
    errorCount,
    warningCount,
    checkingDiags,
    readOnly,
    saving,
    externalChangedBanner,
    loading,
    source,
    diagnostics,
    jumpToLine,
    handleReloadFromDisk,
    handleOpenExternal,
    handleSave,
    handleSourceChange,
  ]);

  const renderInspectorPanel = useCallback(() => {
    const propEntries = serializedSchema
      ? Object.entries(serializedSchema.props)
      : [];
    const signalEntries = serializedSchema
      ? Object.entries(serializedSchema.signals)
      : [];

    return (
      <div
        style={{
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--gray-panel)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '8px 10px',
            background: 'var(--gray-elevated-1)',
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--text-primary)',
          }}
        >
          Exported Script Schema
        </div>

        <div style={{ padding: '8px 10px', fontSize: 11, color: 'var(--text-secondary)' }}>
          {scriptRecord?.error ? (
            <div style={{ color: '#f87171', lineHeight: 1.5 }}>
              {scriptRecord.error}
            </div>
          ) : serializedSchema ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                {serializedSchema.displayName}
              </div>
              {serializedSchema.description && (
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  {serializedSchema.description}
                </div>
              )}

              <div style={{ marginTop: 4, fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                Props ({propEntries.length})
              </div>
              {propEntries.length === 0 ? (
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>No declared props</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {propEntries.map(([key, meta]) => (
                    <div
                      key={key}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '3px 6px',
                        borderRadius: 3,
                        background: 'var(--gray-sunken)',
                        fontFamily: 'var(--font-mono)',
                        fontSize: 10.5,
                      }}
                    >
                      <span style={{ color: 'var(--text-primary)' }}>{key}</span>
                      <span style={{ color: '#60a5fa' }}>{meta.kind}</span>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ marginTop: 6, fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                Signals ({signalEntries.length})
              </div>
              {signalEntries.length === 0 ? (
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>No declared signals</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {signalEntries.map(([sigName, meta]) => (
                    <div
                      key={sigName}
                      style={{
                        padding: '3px 6px',
                        borderRadius: 3,
                        background: 'var(--gray-sunken)',
                        fontSize: 10.5,
                      }}
                    >
                      <div style={{ fontFamily: 'var(--font-mono)', color: '#fb923c' }}>
                        {sigName}
                      </div>
                      {meta.description && (
                        <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {meta.description}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div style={{ color: 'var(--text-muted)' }}>
              Save script to evaluate exported schema.
            </div>
          )}
        </div>

        <div
          style={{
            padding: '8px 10px',
            background: 'var(--gray-elevated-1)',
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--text-primary)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>Used By ({usages.length})</span>
          <button
            type="button"
            className="dojo-icon-btn sm"
            title="Refresh References"
            onClick={() => void refreshUsages()}
          >
            <IconRefresh size={10} />
          </button>
        </div>

        <div style={{ flex: 1, minHeight: 0, padding: '4px 6px' }}>
          {usages.length === 0 ? (
            <div className="dojo-browser-empty" style={{ padding: 14 }}>
              Not attached to any scene or prefab entity yet.
            </div>
          ) : (
            <VirtualList
              items={usages}
              rowHeight={34}
              gap={3}
              style={{ height: '100%', overflowY: 'auto' }}
              getKey={(u) => `${u.assetPath}:${u.entityId}`}
              renderRow={(u) => {
                const entry = catalogByPath.get(u.assetPath);
                return (
                  <button
                    type="button"
                    className="dojo-btn compact"
                    style={{
                      width: '100%',
                      height: 32,
                      justifyContent: 'flex-start',
                      gap: 6,
                      padding: '0 8px',
                      background: 'var(--gray-elevated-1)',
                    }}
                    onClick={() => {
                      if (entry) {
                        onOpenAsset(entry, { entityId: u.entityId });
                      }
                    }}
                  >
                    {u.assetKind === 'prefab' ? (
                      <IconPrefab size={11} />
                    ) : (
                      <IconScene size={11} />
                    )}
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 11,
                          color: 'var(--text-primary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: '100%',
                        }}
                      >
                        {u.assetName} → {u.entityName}
                      </span>
                      <span
                        style={{
                          fontSize: 9.5,
                          color: 'var(--text-muted)',
                          fontFamily: 'var(--font-mono)',
                        }}
                      >
                        #{u.entityId}
                      </span>
                    </div>
                  </button>
                );
              }}
            />
          )}
        </div>
      </div>
    );
  }, [
    serializedSchema,
    scriptRecord,
    usages,
    catalogByPath,
    onOpenAsset,
    refreshUsages,
  ]);

  const renderDiagnosticsPanel = useCallback(() => {
    if (diagnostics.length === 0) {
      return (
        <div className="dojo-browser-empty" style={{ padding: 12 }}>
          No TypeScript diagnostics.
        </div>
      );
    }
    return (
      <div style={{ height: '100%', background: 'var(--gray-sunken)', padding: 4 }}>
        <VirtualList
          items={diagnostics}
          rowHeight={26}
          style={{ height: '100%', overflowY: 'auto' }}
          getKey={(d, idx) => `${d.line}:${d.column}:${d.code}:${idx}`}
          renderRow={(d) => (
            <button
              type="button"
              style={{
                width: '100%',
                height: 26,
                border: 'none',
                background: 'transparent',
                color: d.severity === 'error' ? '#f87171' : '#facc15',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '0 8px',
                cursor: 'pointer',
                textAlign: 'left',
                fontSize: 11,
                fontFamily: 'var(--font-mono)',
              }}
              onClick={() =>
                setJumpToLine({ line: d.line, seq: Date.now() })
              }
            >
              <span style={{ opacity: 0.75, minWidth: 52 }}>
                Ln {d.line}:{d.column}
              </span>
              <span style={{ opacity: 0.65 }}>TS{d.code}</span>
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  flex: 1,
                }}
              >
                {d.message}
              </span>
            </button>
          )}
        />
      </div>
    );
  }, [diagnostics]);

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'code_viewport',
        title: asset.fileName,
        icon: <IconCode size={12} />,
        closable: false,
        render: renderCodePanel,
      },
      {
        id: 'script_inspector',
        title: 'Script Inspector',
        icon: <IconSliders size={12} />,
        render: renderInspectorPanel,
      },
      {
        id: 'diagnostics',
        title: `Diagnostics (${diagnostics.length})`,
        icon: <IconTerminal size={12} />,
        render: renderDiagnosticsPanel,
      },
      {
        id: 'content_browser',
        title: 'Content Browser',
        icon: <IconFolder size={12} />,
        defaultMinimized: true,
        render: renderContentBrowser,
      },
    ],
    [
      asset.fileName,
      diagnostics.length,
      renderCodePanel,
      renderInspectorPanel,
      renderDiagnosticsPanel,
      renderContentBrowser,
    ],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const codePanel = api.addPanel({
      id: 'code_viewport',
      component: 'slot',
      title: asset.fileName,
    });
    api.addPanel({
      id: 'script_inspector',
      component: 'slot',
      title: 'Script Inspector',
      position: { referencePanel: codePanel, direction: 'right' },
      initialWidth: 290,
    });
    api.addPanel({
      id: 'diagnostics',
      component: 'slot',
      title: 'Diagnostics',
      position: { referencePanel: codePanel, direction: 'below' },
      initialHeight: 130,
    });
  }, [asset.fileName]);

  return (
    <DojoDockWorkspace
      ref={dockRef}
      workspaceKey="dojo.dock.scriptEditor.v1"
      panels={panels}
      buildDefaultLayout={buildDefaultLayout}
      onLayoutStateChange={onDockStateChange}
    />
  );
}
