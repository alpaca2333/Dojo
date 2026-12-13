import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import builtinFragment from '../../../crates/dojo-render/src/shaders/lfp_style.wesl?raw';
import { dojoAssetManager as io } from '../../engine/assets/DojoAssetManager';
import { parseSurfaceMaterial, type SurfaceMaterial } from '../../engine/assets/SurfaceMaterial';
import { DojoDockWorkspace, type DockPanelDef } from '../dock/DojoDockWorkspace';
import { IconCode, IconCube, IconPlus, IconSliders } from '../icons/DojoIcons';
import { PropertyInspector } from '../inspector';
import { RichTooltip } from '../primitives/RichTooltip';
import { ViewportPanel } from '../viewport/ViewportPanel';
import { EditorToolbar, EditorWorkspaceLayout } from './EditorToolbar';
import CodeMirrorCanvas from './script/CodeMirrorCanvas';
import { MaterialParameters } from './MaterialParameters';
import { useAssetEditorLifecycle } from './useAssetEditorLifecycle';
import type { AssetEditorProps } from './types';
import './MaterialEditor.css';

const NO_DIAGNOSTICS = [] as const;
interface ShaderBuffer { path: string; text: string; base: string }

async function checkBaseline(path: string, base: string) {
  if (await io.readFileText(path) !== base) throw Error(`${path} changed on disk; reload before saving.`);
}

function buildMaterialLayout(api: DockviewApi) {
  const viewport = api.addPanel({ id: 'viewport', component: 'slot', title: 'Viewport' });
  const narrow = api.width > 0 && api.width < 700;
  const details = api.addPanel({
    id: 'details', component: 'slot', title: 'Details',
    position: { referencePanel: viewport, direction: narrow ? 'below' : 'right' },
    ...(narrow ? { initialHeight: Math.round(api.height * 0.5) } : { initialWidth: 370 }),
  });
  api.addPanel({
    id: 'source', component: 'slot', title: 'JSON', inactive: true,
    position: { referencePanel: details, direction: 'within' },
  });
  api.addPanel({
    id: 'wesl', component: 'slot', title: 'WESL',
    position: { referencePanel: viewport, direction: 'below' },
    initialHeight: Math.max(145, Math.round(api.height * 0.38)),
  });
}

function buildShaderLayout(api: DockviewApi) {
  api.addPanel({ id: 'source', component: 'slot', title: 'WESL' });
}

export function MaterialEditorView({
  asset, catalog, engine, snap, isActive, onDirtyChange, onCatalogRefresh, onToast, dockRef, onDockStateChange,
}: AssetEditorProps) {
  const shader = asset.kind === 'shader';
  const [text, setText] = useState('');
  const [base, setBase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const textureOptions = useMemo(() => catalog.entries.filter(e => e.kind === 'texture')
    .map(e => ({ value: e.path, label: e.name, sublabel: e.path })), [catalog.entries]);
  const saving = useRef(false);
  const parsed = useMemo(() => {
    if (shader) return {};
    try { return { doc: parseSurfaceMaterial(text) }; }
    catch (e) { return { error: String(e) }; }
  }, [text, shader]);
  const doc = parsed.doc;
  const saved = useMemo(() => {
    if (shader || !base) return undefined;
    try { return parseSurfaceMaterial(base); } catch { return undefined; }
  }, [base, shader]);
  const shaders = useMemo(() => new Map(catalog.entries.filter(e => e.kind === 'shader').map(e => [e.path, e])), [catalog.entries]);
  const shaderOptions = useMemo(() => [
    { value: 'builtin:lfp', label: 'Built-in LFP' },
    ...Array.from(shaders.values(), e => ({ value: e.path, label: e.name })),
  ], [shaders]);

  // Own the linked document here, not in the dock slot: closing a panel must not lose edits.
  const [linked, setLinked] = useState<ShaderBuffer>();
  const [loadError, setLoadError] = useState('');
  const linkedDirty = !!linked && linked.text !== linked.base;
  const detached = linkedDirty && !!doc && doc.shader !== linked.path;
  const linkedPath = linkedDirty ? linked.path : doc?.shader;
  const boundPath = linkedPath && shaders.has(linkedPath) ? linkedPath : undefined;
  useEffect(() => {
    setLoadError('');
    if (!boundPath || linked?.path === boundPath || linkedDirty) return;
    const controller = new AbortController();
    void io.readFileText(boundPath, controller.signal).then(raw => {
      if (controller.signal.aborted) return;
      if (raw === null) throw Error(`Missing shader: ${boundPath}`);
      setLinked({ path: boundPath, text: raw, base: raw });
    }).catch(e => { if (!controller.signal.aborted) setLoadError(String(e)); });
    return () => controller.abort();
  }, [boundPath, linked?.path, linkedDirty]);

  const dirty = text !== base || linkedDirty;
  useEffect(() => { onDirtyChange(asset.path, dirty); }, [asset.path, dirty, onDirtyChange]);
  const edit = useCallback((next: string) => {
    setText(next);
    setError('');
  }, []);
  const editLinked = useCallback((next: string) => {
    setLinked(prev => prev && { ...prev, text: next });
    setError('');
  }, []);
  const update = useCallback((next: SurfaceMaterial) => edit(JSON.stringify(next, null, 2) + '\n'), [edit]);
  const save = useCallback(async () => {
    if (saving.current || !dirty || detached) return;
    saving.current = true;
    setBusy(true);
    try {
      const material = shader ? undefined : parseSurfaceMaterial(text);
      if (material && material.shader !== 'builtin:lfp' && !shaders.has(material.shader)) {
        throw Error('Missing shader: ' + material.shader);
      }
      if (material?.vertexShader && !shaders.has(material.vertexShader)) throw Error('Missing vertex shader: ' + material.vertexShader);
      if (shader || linkedDirty) {
        const diagnostic = engine.validateWesl(shader ? text : linked!.text);
        if (diagnostic) throw Error(diagnostic);
      }
      // Check both documents before writing either. Advance each baseline only after its write succeeds.
      await checkBaseline(asset.path, base);
      if (linkedDirty) {
        await checkBaseline(linked.path, linked.base);
        await io.writeFileBytes(linked.path, new TextEncoder().encode(linked.text));
        setLinked({ ...linked, base: linked.text });
        engine.refreshSurfaceAsset(linked.path);
      }
      if (text !== base) {
        await io.writeFileBytes(asset.path, new TextEncoder().encode(text));
        setBase(text);
        engine.refreshSurfaceAsset(asset.path);
      }
      setError('');
      onToast('Saved ' + asset.name, 'success');
    } catch (e) { setError(String(e)); }
    finally { saving.current = false; setBusy(false); }
  }, [asset, base, text, engine, shader, shaders, onToast, dirty, detached, linked, linkedDirty]);

  const { loaded } = useAssetEditorLifecycle({
    assetPath: asset.path, workspaceMode: shader ? 'script_editor' : 'material_editor', engine, isActive, onSave: save,
    loadAsset: async signal => {
      const raw = await io.readFileText(asset.path);
      if (signal.cancelled) return;
      if (raw === null) throw Error('Missing ' + asset.path);
      setText(raw);
      setBase(raw);
    },
    onActivate: ctx => {
      if (!shader && !ctx.restoredCamera) engine.resetPreviewCamera();
    },
    onLoadError: e => setError(String(e)),
    renameDraft: {
      capture: () => ({ documents: [
        { id: 'current', role: 'current', path: asset.path, text },
        { id: 'base', role: 'baseline', path: asset.path, text: base },
        ...(linkedDirty ? [
          { id: 'wesl', role: 'current' as const, path: linked.path, text: linked.text },
          { id: 'wesl-base', role: 'baseline' as const, path: linked.path, text: linked.base },
        ] : []),
      ] }),
      restore: draft => {
        const current = draft.documents.find(x => x.id === 'current')!.text;
        const baseline = draft.documents.find(x => x.id === 'base')!.text;
        setText(current);
        setBase(baseline);
        const code = draft.documents.find(x => x.id === 'wesl');
        const original = draft.documents.find(x => x.id === 'wesl-base');
        if (code && original) setLinked({ path: code.path, text: code.text, base: original.text });
      },
    },
  });
  const openShader = useCallback(() => {
    dockRef.current?.dockPanel('wesl', { referencePanel: 'viewport', direction: 'below' });
  }, [dockRef]);
  const forkShader = useCallback(async () => {
    if (!doc || saving.current) return;
    saving.current = true;
    setBusy(true);
    try {
      const path = asset.path.replace(/\.dmat\.json$/, '.wesl');
      if (await io.readFileText(path) !== null) throw Error('Shader already exists: ' + path);
      const source = doc.shader === 'builtin:lfp' ? builtinFragment : linked?.path === doc.shader ? linked.text : undefined;
      if (!source) throw Error('Wait for the WESL program to finish loading.');
      await io.writeFileBytes(path, new TextEncoder().encode(source));
      await onCatalogRefresh();
      setLinked({ path, base: source, text: source });
      update({ ...doc, shader: path, vertexShader: doc.vertexShader === doc.shader ? path : doc.vertexShader });
      openShader();
    } catch (e) { setError(String(e)); }
    finally { saving.current = false; setBusy(false); }
  }, [asset.path, doc, linked, onCatalogRefresh, update, openShader]);

  const renderViewport = useCallback(() => <ViewportPanel engine={engine} snap={snap} mode="material_editor" />, [engine, snap]);
  const renderDetails = useCallback(() => {
    if (!loaded) return <PropertyInspector emptyText="Loading…" />;
    if (!doc) return <div className="dojo-inspector-empty">
      <button className="dojo-btn" onClick={() => dockRef.current?.dockPanel('source')}><IconCode /> Edit JSON</button>
    </div>;
    return <MaterialParameters doc={doc} saved={saved} disabled={busy} shaderOptions={shaderOptions}
      textureOptions={textureOptions} update={update} openShader={openShader} />;
  }, [loaded, doc, saved, busy, shaderOptions, textureOptions, update, openShader, dockRef]);
  const renderSource = useCallback(() => (
    <div className="dojo-material-source" aria-label={shader ? 'WESL source' : 'Complete material JSON'}>
      <CodeMirrorCanvas fileKey={asset.path} language={shader ? 'wesl' : 'json'} diagnostics={NO_DIAGNOSTICS}
        value={text} readOnly={busy || !loaded} onChange={edit} onSave={save} />
    </div>
  ), [asset.path, shader, text, busy, loaded, edit, save]);
  const renderWesl = useCallback(() => {
    const builtin = linkedPath === 'builtin:lfp';
    const buffer = linked?.path === linkedPath ? linked : undefined;
    if (!builtin && !buffer) return <div className="dojo-inspector-empty">
      {loadError || (boundPath ? 'Loading…' : 'Select a shader in Details.')}
    </div>;
    return <div className="dojo-material-wesl">
      <span className="dojo-toolbar-path" title={linkedPath}>{builtin ? 'Built-in LFP · Read only' : linkedPath}</span>
      <div className="dojo-material-source" aria-label="WESL source">
        <CodeMirrorCanvas fileKey={linkedPath!} language="wesl" diagnostics={NO_DIAGNOSTICS}
          value={buffer?.text ?? builtinFragment} readOnly={busy || builtin} onChange={editLinked} onSave={save} />
      </div>
    </div>;
  }, [linkedPath, linked, boundPath, loadError, busy, editLinked, save]);
  const panels = useMemo<DockPanelDef[]>(() => {
    const source: DockPanelDef = {
      id: 'source', title: shader ? 'WESL' : 'JSON', icon: <IconCode size={12} />, render: renderSource,
      closable: !shader, minimizable: !shader, defaultSidebarSide: 'right',
    };
    return shader ? [source] : [
      { id: 'viewport', title: 'Viewport', icon: <IconCube size={12} />, render: renderViewport, closable: false, minimizable: false },
      { id: 'details', title: 'Details', icon: <IconSliders size={12} />, render: renderDetails, defaultSidebarSide: 'right' },
      source,
      { id: 'wesl', title: 'WESL', icon: <IconCode size={12} />, render: renderWesl, dirty: linkedDirty, defaultSidebarSide: 'right' },
    ];
  }, [shader, renderViewport, renderDetails, renderSource, renderWesl, linkedDirty]);
  const diagnostic = error || (loaded && parsed.error);
  return <section className="dojo-material-editor">
    <EditorWorkspaceLayout toolbar={<EditorToolbar
      save={{ dirty: loaded && dirty && !parsed.error && !detached, saving: busy, onSave: save,
        tooltip: shader ? 'Save WESL (Cmd/Ctrl + S)' : 'Save and update preview (Cmd/Ctrl + S)' }}
      left={doc && (doc.shader === 'builtin:lfp' ? (
        <RichTooltip simpleText="Create an editable WESL copy of the built-in LFP shader">
          <button className="dojo-btn subtle" disabled={busy || detached} onClick={forkShader}><IconPlus /> Create WESL Copy</button>
        </RichTooltip>
      ) : (
        <>
          <button className="dojo-btn subtle" disabled={busy || !shaders.has(doc.shader)} onClick={openShader}>
            <IconCode /> Edit WESL
          </button>
          {doc.shader !== asset.path.replace(/\.dmat\.json$/, '.wesl') && <RichTooltip simpleText="Copy the shared program before editing it for this material only">
            <button className="dojo-btn subtle" disabled={busy || detached || linked?.path !== doc.shader} onClick={forkShader}><IconPlus /> Create WESL Copy</button>
          </RichTooltip>}
        </>
      ))}
      right={<span className="dojo-toolbar-path" title={asset.path}>assets/{asset.path}</span>}
    />}>
      {diagnostic && <pre role="alert">{diagnostic}</pre>}
      {detached && <div className="dojo-material-binding-warning" role="alert">
        <span className="dojo-toolbar-path">Unsaved WESL: {linked.path}</span>
        <button className="dojo-btn compact" onClick={() => update({ ...doc, shader: linked.path })}>Restore Binding</button>
        <button className="dojo-btn compact" onClick={() => setLinked(undefined)}>Discard WESL Edits</button>
      </div>}
      <DojoDockWorkspace ref={dockRef} workspaceKey={shader ? 'wesl_editor' : 'material_editor_v2'} panels={panels}
        buildDefaultLayout={shader ? buildShaderLayout : buildMaterialLayout} onLayoutStateChange={onDockStateChange} />
    </EditorWorkspaceLayout>
  </section>;
}
