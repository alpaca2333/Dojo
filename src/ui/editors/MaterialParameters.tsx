import { MATERIAL_RANGES, type SurfaceMaterial } from '../../engine/assets/SurfaceMaterial';
import {
  BoolToggle, ObjectPicker, PropertyCategory, PropertyInspector, PropertyRow,
  SegmentedControl, SpinBox, type PickerOption,
} from '../inspector';

interface Props {
  doc: SurfaceMaterial;
  saved?: SurfaceMaterial;
  shaderOptions: PickerOption[];
  textureOptions: PickerOption[];
  disabled: boolean;
  update: (doc: SurfaceMaterial) => void;
  openShader: () => void;
}

const PARAMETERS = [
  ['intensity', 'Intensity', 0.05, 2], ['rimPower', 'Rim Power', 0.05, 2],
  ['amplitude', 'Amplitude (m)', 0.001, 3], ['frequency', 'Frequency', 0.1, 1], ['speed', 'Speed', 0.1, 1],
] as const;
const TEXTURES = [
  ['baseColorTexture', 'Base Color'], ['metallicRoughnessTexture', 'Metal / Rough'],
  ['normalTexture', 'Normal'], ['occlusionTexture', 'Occlusion'], ['emissiveTexture', 'Emission'],
] as const;
const ALPHA_MODES = [
  { value: 'OPAQUE' as const, label: 'Opaque' },
  { value: 'MASK' as const, label: 'Mask' },
  { value: 'BLEND' as const, label: 'Blend' },
];
const AXES = ['x', 'y', 'z', undefined] as const;

// glTF factors are linear. The browser's color picker and hex readout use sRGB.
function toHex(linear: number) {
  const srgb = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.round(srgb * 255).toString(16).padStart(2, '0');
}

function toLinear(hex: string) {
  const s = parseInt(hex, 16) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function MaterialColor({ label, values, onChange }: {
  label: string; values: number[]; onChange: (values: number[]) => void;
}) {
  const hex = `#${values.slice(0, 3).map(toHex).join('')}`;
  return <div className="dojo-material-color">
    <label className="dojo-material-swatch">
      <span style={{ backgroundColor: hex, opacity: values[3] ?? 1 }} />
      <code>{hex.toUpperCase()}</code>
      <input type="color" value={hex} aria-label={`${label} color picker`} onChange={e => {
        const color = e.currentTarget.value;
        onChange(values.map((v, i) => i < 3 ? toLinear(color.slice(i * 2 + 1, i * 2 + 3)) : v));
      }} />
    </label>
    <div className="dojo-material-channels">
      {values.map((value, i) => <div key={i} title={`${label} · ${'RGBA'[i]}: ${value}`} aria-label={`${label} ${'RGBA'[i]}`}>
        <SpinBox axis={AXES[i]} min={0} max={1} step={0.001} precision={3} value={value}
          onChange={n => {
            const next = values.slice();
            next[i] = n;
            onChange(next);
          }} />
      </div>)}
    </div>
  </div>;
}

/** Display glTF defaults without writing them back. Reset against the saved material, not a generic white surface. */
export function MaterialParameters({ doc, saved, shaderOptions, textureOptions, disabled, update, openShader }: Props) {
  const material = doc.material;
  const pbr = material.pbrMetallicRoughness;
  const original = saved?.material;
  const originalPbr = original?.pbrMetallicRoughness;
  const patch = (fields: Partial<typeof material>) => update({ ...doc, material: { ...material, ...fields } });
  const patchPbr = (fields: NonNullable<typeof pbr>) => {
    const next = { ...pbr, ...fields };
    const empty = !originalPbr && Object.values(next).every(v => v === undefined);
    patch({ pbrMetallicRoughness: empty ? undefined : next });
  };
  const builtin = doc.shader === 'builtin:lfp';
  const reset = (current: unknown, baseline: unknown, restore: () => void) => ({
    isModified: !!saved && JSON.stringify(current) !== JSON.stringify(baseline),
    onReset: restore, resetLabel: 'Revert to saved value',
  });
  return <div className="dojo-material-details" ref={node => { if (node) node.inert = disabled; }}>
    <PropertyInspector defaultKeyWidthPct={35}>
      <PropertyCategory title="Shader">
        <PropertyRow label="WESL" fieldPath="shader" description="Forward fragment program, optionally with a vertex entry point."
          {...reset(doc.shader, saved?.shader, () => { if (saved) update({ ...doc, shader: saved.shader, vertexShader: saved.vertexShader, parameters: saved.parameters }); })}>
          <ObjectPicker value={doc.shader} options={shaderOptions} allowClear={false} onLocate={builtin ? undefined : openShader}
            locateLabel="Open shader" onChange={shader => update({ ...doc, shader, vertexShader: undefined, parameters: undefined })} />
        </PropertyRow>
        {!builtin && <PropertyRow label="Vertex Entry" description="Use the vertex entry point in this WESL file instead of Bevy's default vertex program.">
          <BoolToggle checked={!!doc.vertexShader} onChange={v => update({ ...doc, vertexShader: v ? doc.shader : undefined })} />
        </PropertyRow>}
        {!builtin && <PropertyRow label="Rim / Noise" description="Expose binding 101 parameters for compatible shaders such as Energy.wesl.">
          <BoolToggle checked={!!doc.parameters} onChange={v => update({ ...doc, parameters: v ? { intensity: 3, rimPower: 2, amplitude: 0, frequency: 18, speed: 5 } : undefined })} />
        </PropertyRow>}
        {doc.parameters && PARAMETERS.map(([key, label, step, precision]) => <PropertyRow key={key} label={label}
          {...reset(doc.parameters![key], saved?.parameters?.[key], () => { if (saved?.parameters) update({ ...doc, parameters: { ...doc.parameters!, [key]: saved.parameters[key] } }); })}>
          <SpinBox value={doc.parameters![key]} min={MATERIAL_RANGES[key][0]} max={MATERIAL_RANGES[key][1]} step={step} precision={precision}
            onChange={value => update({ ...doc, parameters: { ...doc.parameters!, [key]: value } })} />
        </PropertyRow>)}
      </PropertyCategory>
      <PropertyCategory title="Surface">
        <PropertyRow label="Base Color" fieldPath="material.pbrMetallicRoughness.baseColorFactor" searchKeywords="albedo tint rgba"
          description="sRGB swatch with linear red, green, blue and alpha multipliers below."
          {...reset(pbr?.baseColorFactor, originalPbr?.baseColorFactor, () => patchPbr({ baseColorFactor: originalPbr?.baseColorFactor }))}>
          <MaterialColor label="Base Color" values={pbr?.baseColorFactor ?? [1, 1, 1, 1]}
            onChange={baseColorFactor => patchPbr({ baseColorFactor })} />
        </PropertyRow>
        {(['metallicFactor', 'roughnessFactor'] as const).map(key => <PropertyRow key={key}
          label={key === 'metallicFactor' ? 'Metallic' : 'Roughness'} fieldPath={`material.pbrMetallicRoughness.${key}`}
          description={key === 'metallicFactor' ? 'From dielectric (0) to metal (1).' : 'From smooth (0) to rough (1).'}
          {...reset(pbr?.[key], originalPbr?.[key], () => patchPbr({ [key]: originalPbr?.[key] }))}>
          <SpinBox value={pbr?.[key] ?? 1} min={0} max={1} step={0.001} onChange={n => patchPbr({ [key]: n })} />
        </PropertyRow>)}
        <PropertyRow label="Emission" fieldPath="material.emissiveFactor" searchKeywords="glow emissive rgb"
          description="sRGB swatch with linear red, green and blue emission factors below."
          {...reset(material.emissiveFactor, original?.emissiveFactor, () => patch({ emissiveFactor: original?.emissiveFactor }))}>
          <MaterialColor label="Emission" values={material.emissiveFactor ?? [0, 0, 0]} onChange={emissiveFactor => patch({ emissiveFactor })} />
        </PropertyRow>
      </PropertyCategory>
      <PropertyCategory title="Rendering">
        <PropertyRow label="Alpha Mode" fieldPath="material.alphaMode" description="Ignore alpha, clip at a threshold, or blend with the background."
          {...reset(material.alphaMode, original?.alphaMode, () => patch({ alphaMode: original?.alphaMode }))}>
          <SegmentedControl value={material.alphaMode ?? 'OPAQUE'} options={ALPHA_MODES} onChange={alphaMode => patch({ alphaMode })} />
        </PropertyRow>
        {(material.alphaMode === 'MASK' || material.alphaCutoff !== original?.alphaCutoff) &&
          <PropertyRow label="Cutoff" indent={1} fieldPath="material.alphaCutoff" description="In Mask mode, discard pixels with alpha below this threshold."
            {...reset(material.alphaCutoff, original?.alphaCutoff, () => patch({ alphaCutoff: original?.alphaCutoff }))}>
            <SpinBox value={material.alphaCutoff ?? 0.5} min={0} step={0.001} onChange={alphaCutoff => patch({ alphaCutoff })} />
          </PropertyRow>}
        <PropertyRow label="Double Sided" fieldPath="material.doubleSided" description="Render both faces of each triangle."
          {...reset(material.doubleSided, original?.doubleSided, () => patch({ doubleSided: original?.doubleSided }))}>
          <BoolToggle checked={!!material.doubleSided} onChange={doubleSided => patch({ doubleSided })} />
        </PropertyRow>
      </PropertyCategory>
      <PropertyCategory title="Textures">
        {TEXTURES.map(([key, label]) => {
          const inPbr = key === 'baseColorTexture' || key === 'metallicRoughnessTexture';
          const ref = inPbr ? pbr?.[key] : material[key];
          const baseline = inPbr ? originalPbr?.[key] : original?.[key];
          const setRef = (path?: string, original = ref) => {
            const textures = doc.textures.slice();
            let index = textures.findIndex(t => t.path === path);
            if (path && index < 0) { index = textures.push({ path }) - 1; }
            const next = path ? { ...original, index } : undefined;
            update({ ...doc, textures, material: inPbr ? { ...material, pbrMetallicRoughness: { ...pbr, [key]: next } } : { ...material, [key]: next } });
          };
          const path = ref && doc.textures[ref.index]?.path;
          return <PropertyRow key={key} label={label} fieldPath={`material.${inPbr ? 'pbrMetallicRoughness.' : ''}${key}`}
            searchKeywords={path} description={path ?? 'Unassigned'}
            {...reset(ref, baseline, () => setRef(baseline && saved?.textures[baseline.index]?.path, baseline))}>
            <ObjectPicker value={path ?? ''} options={textureOptions} onChange={value => setRef(value)} />
          </PropertyRow>;
        })}
      </PropertyCategory>
    </PropertyInspector>
  </div>;
}
