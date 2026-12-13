import { useMemo, useRef } from 'react';
import { dojoAssetManager as io } from '../../engine/assets/DojoAssetManager';
import { extractSurfaceMaterial, parseSurfaceMaterial } from '../../engine/assets/SurfaceMaterial';
import { ObjectPicker, PropertyCategory } from '../inspector';
import { VirtualList } from '../primitives/VirtualList';
import type { AssetEditorProps } from './types';

const SLOT_HEIGHT = 48;

type Props = Pick<AssetEditorProps,'asset'|'catalog'|'onOpenAsset'|'onCatalogRefresh'|'onToast'> & {
  names: readonly string[];
  slots?: Record<string,string>;
  bind: (name: string, path: string) => void;
};
export function ModelMaterialSlots({asset, catalog, onOpenAsset, onCatalogRefresh, onToast, names, slots, bind}: Props) {
  const entries = useMemo(() => new Map(catalog.entries.filter(e => e.kind === 'material').map(e => [e.path,e])), [catalog.entries]);
  const options = useMemo(() => Array.from(entries.values(), e => ({value:e.path, label:e.name, sublabel:e.path})), [entries]);
  const texturePaths = useMemo(() => new Set(catalog.entries.filter(e => e.kind === 'texture').map(e => e.path)), [catalog.entries]);
  const choices = useRef(new Map<string,symbol>());
  async function choose(name: string, path: string) {
    const id = Symbol(); choices.current.set(name, id);
    try {
      if (path) {
        const raw = await io.readFileText(path);
        if (raw === null) throw Error('Missing ' + path);
        parseSurfaceMaterial(raw);
      }
      if (choices.current.get(name) === id) bind(name, path);
    } catch (e) { onToast(String(e), 'error'); }
  }
  async function extract(name: string) {
    try {
      const { doc, images } = await extractSurfaceMaterial(await io.readFileArrayBuffer(asset.path), name);
      const path = `${asset.path.slice(0,-4)}_materials/${encodeURIComponent(name)}.dmat.json`;
      if (await io.readFileText(path) !== null) throw Error(`Already exists: ${path}`);
      for (const [texture, bytes] of images) {
        if (!texturePaths.has(texture)) await io.writeFileBytes(texture, bytes);
      }
      await io.writeFileJson(path, doc);
      await onCatalogRefresh(); bind(name, path);
    } catch (e) { onToast(String(e), 'error'); }
  }
  return <PropertyCategory title="Material Slots">
    <VirtualList items={names} rowHeight={SLOT_HEIGHT} getKey={name => name}
      style={{ height: Math.min(5, names.length) * SLOT_HEIGHT, overflowY: 'auto', overflowX: 'hidden' }}
      renderRow={name => <div className="dojo-model-material-slot">
        <div className="dojo-model-material-name" title={name}>{name}</div>
        <div className="dojo-model-material-binding">
          <ObjectPicker kind="material" value={slots?.[name] ?? ''} options={options} placeholder="Imported GLB material"
            onChange={path => void choose(name, path)} onLocate={() => {
              const entry = entries.get(slots?.[name] ?? ''); if (entry) onOpenAsset(entry);
            }} />
          {!slots?.[name] && <button className="dojo-btn compact" onClick={() => void extract(name)}>Extract</button>}
        </div>
      </div>} />
  </PropertyCategory>;
}
