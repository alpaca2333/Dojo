import { useMemo } from 'react';
import type {
  AssetCatalog,
  AssetEntry,
  AssetKind,
} from '../../engine/assets/DojoAssetManager';
import {
  arePropValuesEqual,
  clonePropDefault,
  coercePropValue,
  PropDef,
  PropSchemaMap,
} from '../../engine/scene/PropSchema';
import { PropertyRow } from './PropertyRow';
import { BoolToggle, SelectField, TelemetryValue, TextField } from './controls/BasicControls';
import { EntityPicker, EntityPickerItem } from './controls/EntityPicker';
import { ObjectPicker, PickerOption } from './controls/ObjectPicker';
import { SpinBox } from './controls/SpinBox';
import { Vec3Input } from './controls/Vec3Input';

export interface SchemaPropertyRendererProps {
  schema: PropSchemaMap;
  values: Record<string, unknown>;
  catalog: AssetCatalog;
  entities: readonly EntityPickerItem[];
  fieldPrefix?: string;
  overriddenKeys?: ReadonlySet<string>;
  readOnly?: boolean;
  onChange: (propKey: string, nextValue: unknown, transactionId?: string) => void;
  onOpenAsset?: (entry: AssetEntry) => void;
  onSelectEntity?: (entityId: string) => void;
}

function mapAssetKindToPickerKind(
  kinds: readonly AssetKind[],
):
  | 'model'
  | 'anim'
  | 'schema'
  | 'motion_db'
  | 'normalization_set'
  | 'motion_chooser'
  | 'motion_source'
  | 'anim_blueprint'
  | 'scene'
  | 'prefab'
  | 'script'
  | 'vfx' {
  if (kinds.length > 1) return 'motion_source';
  const k = kinds[0];
  switch (k) {
    case 'animation':
      return 'anim';
    case 'pose_schema':
      return 'schema';
    case 'motion_db':
    case 'normalization_set':
    case 'motion_chooser':
    case 'anim_blueprint':
    case 'scene':
    case 'prefab':
    case 'script':
    case 'vfx':
      return k;
    default:
      return 'model';
  }
}

function formatPropLabel(key: string, def: PropDef): string {
  if (def.label) return def.label;
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (c) => c.toUpperCase())
    .trim();
}

/**
 * Generic Schema-driven Inspector Renderer.
 * Renders both built-in `ComponentRegistry` schemas and user `defineScript` props
 * using Dojo's unified UE5-style PropertyRow + control primitives.
 */
export function SchemaPropertyRenderer({
  schema,
  values,
  catalog,
  entities,
  fieldPrefix = '',
  overriddenKeys,
  readOnly = false,
  onChange,
  onOpenAsset,
  onSelectEntity,
}: SchemaPropertyRendererProps) {
  const entriesByKind = useMemo(() => {
    const map = new Map<AssetKind, AssetEntry[]>();
    for (const entry of catalog.entries) {
      let arr = map.get(entry.kind);
      if (!arr) {
        arr = [];
        map.set(entry.kind, arr);
      }
      arr.push(entry);
    }
    return map;
  }, [catalog.entries]);

  const entryByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const entry of catalog.entries) {
      map.set(entry.path, entry);
    }
    return map;
  }, [catalog.entries]);

  const schemaEntries = useMemo(() => Object.entries(schema), [schema]);

  return (
    <>
      {schemaEntries.map(([key, def]) => {
        const rawVal = key in values ? values[key] : clonePropDefault(def);
        const val = coercePropValue(def, rawVal);
        const defaultVal = clonePropDefault(def);
        const isOverride = Boolean(overriddenKeys?.has(key));
        const isModified = isOverride || !arePropValuesEqual(val, defaultVal);
        const label = formatPropLabel(key, def);
        const fieldPath = fieldPrefix ? `${fieldPrefix}.${key}` : key;
        if (readOnly) {
          const text = Array.isArray(val) ? val.join(', ') : String(val);
          return (
            <PropertyRow key={key} label={label} fieldPath={fieldPath}
              description={def.description} isModified={isModified} readonly>
              <TelemetryValue value={text || '—'} />
            </PropertyRow>
          );
        }
        const reset = () => onChange(key, clonePropDefault(def));

        let control: React.ReactNode = null;

        switch (def.kind) {
          case 'number':
            control = (
              <SpinBox
                value={val as number}
                min={def.min}
                max={def.max}
                step={def.step ?? 0.1}
                precision={def.precision ?? 2}
                unit={def.unit}
                disabled={def.readOnly}
                onChange={(v) => onChange(key, v, `prop:${fieldPath}`)}
                onCommit={(v) => onChange(key, v)}
              />
            );
            break;

          case 'boolean':
            control = (
              <BoolToggle
                checked={Boolean(val)}
                disabled={def.readOnly}
                onChange={(v) => onChange(key, v)}
              />
            );
            break;

          case 'string':
            control = (
              <TextField
                value={String(val)}
                placeholder={def.placeholder}
                onChange={(v) => onChange(key, v, `prop:${fieldPath}`)}
                onCommit={(v) => onChange(key, v)}
              />
            );
            break;

          case 'vec3':
            control = (
              <Vec3Input
                value={val as [number, number, number]}
                step={def.step ?? 0.05}
                precision={def.precision ?? 2}
                unit={def.unit}
                onChange={(v) => onChange(key, v, `prop:${fieldPath}`)}
                onCommit={(v) => onChange(key, v)}
              />
            );
            break;

          case 'color':
            control = (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
                <input
                  type="color"
                  value={/^#[0-9a-fA-F]{6}$/.test(String(val)) ? String(val) : '#ffffff'}
                  onChange={(e) => onChange(key, e.target.value, `prop:${fieldPath}`)}
                  style={{
                    width: 24,
                    height: 20,
                    padding: 0,
                    border: 'none',
                    borderRadius: 3,
                    background: 'transparent',
                    cursor: 'pointer',
                    flexShrink: 0,
                  }}
                />
                <TextField
                  value={String(val)}
                  onChange={(v) => onChange(key, v, `prop:${fieldPath}`)}
                  onCommit={(v) => onChange(key, v)}
                />
              </div>
            );
            break;

          case 'enum':
            control = (
              <SelectField
                value={String(val)}
                options={def.options.map((o) => ({
                  value: o.value,
                  label: o.label,
                }))}
                onChange={(v) => onChange(key, v)}
              />
            );
            break;

          case 'asset': {
            const opts: PickerOption[] = [];
            for (const kind of def.assetKinds) {
              const list = entriesByKind.get(kind) ?? [];
              for (const e of list) {
                opts.push({
                  value: e.path,
                  label: e.name,
                  sublabel: e.dir || kind.toUpperCase(),
                });
              }
            }
            const curPath = String(val);
            const matchedEntry = curPath ? entryByPath.get(curPath) : undefined;
            control = (
              <ObjectPicker
                value={curPath}
                options={opts}
                kind={mapAssetKindToPickerKind(def.assetKinds)}
                placeholder="None"
                allowClear
                onChange={(v) => onChange(key, v)}
                onLocate={
                  matchedEntry && onOpenAsset
                    ? () => onOpenAsset(matchedEntry)
                    : undefined
                }
              />
            );
            break;
          }

          case 'entity':
            control = (
              <EntityPicker
                value={String(val)}
                entities={entities}
                onChange={(v) => onChange(key, v)}
                onLocate={onSelectEntity}
              />
            );
            break;
        }

        return (
          <PropertyRow
            key={key}
            label={label}
            fieldPath={fieldPath}
            description={def.description}
            defaultValueText={
              Array.isArray(defaultVal)
                ? `[${defaultVal.join(', ')}]`
                : String(defaultVal)
            }
            isModified={isModified}
            onReset={def.readOnly ? undefined : reset}
          >
            {control}
          </PropertyRow>
        );
      })}
    </>
  );
}
