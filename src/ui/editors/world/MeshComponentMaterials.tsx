import { useEffect, useMemo, useState } from 'react';
import { dojoAssetManager, type AssetCatalog, type AssetEntry } from '../../../engine/assets/DojoAssetManager';
import { readGltfContainer } from '../../../engine/assets/GlbPureParser';
import { ObjectPicker, PropertyRow, BoolToggle } from '../../inspector';
import { VirtualList } from '../../primitives/VirtualList';
import type { AssetEditorProps } from '../types';

interface Props {
  values: Record<string, unknown>;
  catalog: AssetCatalog;
  byPath: ReadonlyMap<string, AssetEntry>;
  readOnly: boolean;
  setProp: (name: string, value: unknown) => void;
  open: AssetEditorProps['onOpenAsset'];
  revert: (name: string) => void;
  overrides: ReadonlySet<string>;
}

/** The instance stores only overrides. Always display the concrete effective material. */
export function MeshComponentMaterials({ values, catalog, byPath, readOnly, setProp, open, revert, overrides }: Props) {
  const path = String(values.asset || values.model || '');
  const [model, setModel] = useState<{ path: string; names: string[]; defaults: Record<string, string> }>();
  const [error, setError] = useState('');
  const stamp = byPath.get(path)?.mtimeMs;
  useEffect(() => {
    setError('');
    if (!path) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void (async () => {
      const [meta, bytes] = await Promise.all([
        dojoAssetManager.readFileText(path.replace(/\.(glb|gltf)$/i, '.dmesh.json'), signal),
        dojoAssetManager.readFileArrayBuffer(path, undefined, signal),
      ]);
      if (signal.aborted) return;
      const defaults = meta ? JSON.parse(meta).materialSlots ?? {} : {};
      const names = new Set<string>();
      for (const material of readGltfContainer(bytes).gltf.materials ?? []) if (material.name) names.add(material.name);
      setModel({ path, names: [...names], defaults });
    })().catch(e => { if (!signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [path, stamp]);
  const options = useMemo(() => catalog.entries.filter(e => e.kind === 'material')
    .map(e => ({ value: e.path, label: e.name, sublabel: e.path })), [catalog.entries]);
  const slots = useMemo(() => {
    const result = new Map<string, string>();
    if (Array.isArray(values.materialOverrides)) {
      for (const entry of values.materialOverrides) if (entry?.material) result.set(entry.slot, entry.material);
    }
    return result;
  }, [values.materialOverrides]);
  const excluded = useMemo(() => new Set<string>(Array.isArray(values.overlayExcludedSlots) ? values.overlayExcludedSlots : []), [values.overlayExcludedSlots]);
  if (error) return <div className="dojo-field-error">{error}</div>;
  if (!model || model.path !== path || !model.names.length) return null;
  const overlay = !!values.overlayMaterial;
  const rowHeight = overlay ? 76 : 50;
  return <>
    <PropertyRow label="Materials" isModified={overrides.has('materialOverrides')} onReset={overrides.has('materialOverrides') ? () => revert('materialOverrides') : undefined}>
      <span>{model.names.length} slots · {slots.size} overridden</span>
    </PropertyRow>
    {overlay && overrides.has('overlayExcludedSlots') && <PropertyRow label="Overlay Slots" isModified onReset={() => revert('overlayExcludedSlots')}><span>Instance override</span></PropertyRow>}
    <div ref={node => { if (node) node.inert = readOnly; }}>
      <VirtualList items={model.names} rowHeight={rowHeight} getKey={name => name}
        style={{ height: Math.min(4, model.names.length) * rowHeight, overflowY: 'auto', overflowX: 'hidden' }}
        renderRow={name => {
          const assigned = slots.get(name);
          const path = assigned || model.defaults[name] || '';
          const entry = byPath.get(path);
          return <div>
            <div className="dojo-model-material-name" title={name}>{name} · {assigned ? 'Override' : 'Default'}</div>
            <ObjectPicker kind="material" value={path} options={options} placeholder="Imported material" allowClear={!!assigned}
              onLocate={entry ? () => open(entry) : undefined} locateLabel="Edit Material"
              onChange={material => {
                const next = new Map(slots);
                if (material) next.set(name, material); else next.delete(name);
                setProp('materialOverrides', Array.from(next, ([slot, material]) => ({ slot, material })));
              }} />
            {overlay && <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <BoolToggle checked={!excluded.has(name)} onChange={include => {
                const next = new Set(excluded);
                if (include) next.delete(name); else next.add(name);
                setProp('overlayExcludedSlots', [...next]);
              }} /> Include in overlay
            </div>}
          </div>;
        }} />
    </div>
  </>;
}
