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
import { ObjectPicker, ObjectReference, PickerOption } from './controls/ObjectPicker';
import { SpinBox } from './controls/SpinBox';
import { Vec3Input } from './controls/Vec3Input';
import { buildCatalogPickerMap, DataFieldNode } from './DataFieldRenderer';

export interface SchemaPropertyRendererProps {
  schema: PropSchemaMap;
  values: Record<string, unknown>;
  catalog: AssetCatalog;
  catalogByPath: ReadonlyMap<string, AssetEntry>;
  entities: readonly EntityPickerItem[];
  fieldPrefix?: string;
  overriddenKeys?: ReadonlySet<string>;
  /** When present, only instance overrides are marked modified and reset removes the patch. */
  onRevertOverride?: (propKey: string) => void;
  readOnly?: boolean;
  onChange: (propKey: string, nextValue: unknown, transactionId?: string) => void;
  onOpenAsset?: (entry: AssetEntry) => void;
  onSelectEntity?: (entityId: string) => void;
}

const NO_PICKER_OPTIONS: PickerOption[] = [];
const ignoreChange = () => {};

function mapAssetKindToPickerKind(
  kinds: readonly AssetKind[],
):
  | 'model'
  | 'material'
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
  | 'data_schema'
  | 'data_asset'
  | 'data_table'
  | 'vfx' {
  if (kinds.length > 1) return 'motion_source';
  const k = kinds[0];
  switch (k) {
    case 'animation':
      return 'anim';
    case 'pose_schema':
      return 'schema';
    case 'material':
    case 'motion_db':
    case 'normalization_set':
    case 'motion_chooser':
    case 'anim_blueprint':
    case 'scene':
    case 'prefab':
    case 'script':
    case 'data_schema':
    case 'data_asset':
    case 'data_table':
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
  catalogByPath,
  entities,
  fieldPrefix = '',
  overriddenKeys,
  onRevertOverride,
  readOnly = false,
  onChange,
  onOpenAsset,
  onSelectEntity,
}: SchemaPropertyRendererProps) {
  const schemaEntries = useMemo(() => Object.entries(schema).map(([key, def]) => {
    const enumOptions = def.kind === 'enum'
      ? def.options.map(({ value, label }) => ({ value, label }))
      : undefined;
    return { key, def, enumOptions, enumLabels: enumOptions && new Map(enumOptions.map((o) => [o.value, o.label])) };
  }), [schema]);

  const assetOptions = useMemo(() => {
    const byProp = new Map<string, PickerOption[]>();
    if (readOnly) return byProp;
    const byKind = new Map<AssetKind, PickerOption[]>();
    for (const { def } of schemaEntries) {
      if (def.kind !== 'asset' || def.readOnly) continue;
      for (const kind of def.assetKinds) {
        if (!byKind.has(kind)) byKind.set(kind, []);
      }
    }
    if (!byKind.size) return byProp;
    for (const entry of catalog.entries) {
      byKind.get(entry.kind)?.push({ value: entry.path, label: entry.name, sublabel: entry.dir || entry.kind.toUpperCase() });
    }
    for (const { key, def } of schemaEntries) {
      if (def.kind === 'asset' && !def.readOnly) byProp.set(key, def.assetKinds.flatMap((kind) => byKind.get(kind) ?? []));
    }
    return byProp;
  }, [catalog.entries, readOnly, schemaEntries]);

  const entityNameById = useMemo(() => {
    const byId = new Map<string, string>();
    if (schemaEntries.some(({ def }) => def.kind === 'entity' && (readOnly || def.readOnly))) {
      for (const { id, name } of entities) byId.set(id, name);
    }
    return byId;
  }, [entities, readOnly, schemaEntries]);

  const compositeAssetOptions = useMemo(() => {
    const hasComposite = schemaEntries.some(
      ({ def }) => def.kind === 'struct' || def.kind === 'array',
    );
    return hasComposite ? buildCatalogPickerMap(catalog) : new Map<AssetKind, PickerOption[]>();
  }, [catalog, schemaEntries]);

  return (
    <>
      {schemaEntries.map(({ key, def, enumOptions, enumLabels }) => {
        if (def.kind === 'struct' || def.kind === 'array') {
          const fieldPath = fieldPrefix ? `${fieldPrefix}.${key}` : key;
          const isOverride = Boolean(overriddenKeys?.has(key));
          return (
            <DataFieldNode
              key={key}
              propKey={key}
              label={formatPropLabel(key, def)}
              def={def}
              value={key in values ? values[key] : clonePropDefault(def)}
              fieldPath={fieldPath}
              indent={0}
              readOnly={readOnly}
              isOverride={isOverride}
              onRevert={
                onRevertOverride ? () => onRevertOverride(key) : undefined
              }
              assetOptionsByKind={compositeAssetOptions}
              catalogByPath={catalogByPath}
              entities={entities}
              entityNameById={entityNameById}
              onChange={(nextVal, txId) => onChange(key, nextVal, txId)}
              onOpenAsset={onOpenAsset}
              onSelectEntity={onSelectEntity}
            />
          );
        }
        const rawVal = key in values ? values[key] : clonePropDefault(def);
        const val = coercePropValue(def, rawVal);
        const defaultVal = clonePropDefault(def);
        const isOverride = Boolean(overriddenKeys?.has(key));
        const isModified = isOverride || (!onRevertOverride && !arePropValuesEqual(val, defaultVal));
        const label = formatPropLabel(key, def);
        const fieldPath = fieldPrefix ? `${fieldPrefix}.${key}` : key;
        const ref = def.kind === 'asset' ? catalogByPath.get(String(val)) : undefined;
        const assetEntry = def.kind === 'asset' && ref && def.assetKinds.includes(ref.kind) ? ref : undefined;
        const openAsset = assetEntry && onOpenAsset ? () => onOpenAsset(assetEntry) : undefined;
        if (readOnly || def.readOnly) {
          let control: React.ReactNode;
          switch (def.kind) {
            case 'asset':
              control = (
                <ObjectReference
                  value={String(val)} label={assetEntry?.name}
                  kind={mapAssetKindToPickerKind(def.assetKinds)} onLocate={openAsset}
                />
              );
              break;
            case 'entity': {
              const id = String(val);
              const name = entityNameById.get(id);
              control = (
                <ObjectReference
                  value={id} label={name} kind="entity" locateLabel="Select Entity"
                  onLocate={name !== undefined && onSelectEntity ? () => onSelectEntity(id) : undefined}
                />
              );
              break;
            }
            case 'boolean':
              control = <BoolToggle checked={Boolean(val)} disabled onChange={ignoreChange} />;
              break;
            default: {
              const text = enumLabels?.get(String(val)) ?? (Array.isArray(val) ? val.join(', ') : String(val));
              control = <TelemetryValue value={def.kind === 'number' && def.unit ? `${text} ${def.unit}` : text || '—'} />;
            }
          }
          return (
            <PropertyRow key={key} label={label} fieldPath={fieldPath}
              description={def.description} isModified={isModified} readonly>
              {control}
            </PropertyRow>
          );
        }
        const reset = onRevertOverride ? () => onRevertOverride(key) : () => onChange(key, clonePropDefault(def));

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
                onChange={(v) => onChange(key, v, `prop:${fieldPath}`)}
                onCommit={(v) => onChange(key, v)}
              />
            );
            break;

          case 'boolean':
            control = (
              <BoolToggle
                checked={Boolean(val)}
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
                options={enumOptions ?? []}
                onChange={(v) => onChange(key, v)}
              />
            );
            break;

          case 'asset':
            control = (
              <ObjectPicker
                value={String(val)}
                options={assetOptions.get(key) ?? NO_PICKER_OPTIONS}
                kind={mapAssetKindToPickerKind(def.assetKinds)}
                placeholder="None"
                allowClear
                onChange={(v) => onChange(key, v)}
                onLocate={openAsset}
              />
            );
            break;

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
            defaultValueText={onRevertOverride ? undefined :
              Array.isArray(defaultVal) ? `[${defaultVal.join(', ')}]` : String(defaultVal)}
            isModified={isModified}
            onReset={!onRevertOverride || isOverride ? reset : undefined}
            resetLabel={onRevertOverride ? 'Reset to Prefab Default' : undefined}
          >
            {control}
          </PropertyRow>
        );
      })}
    </>
  );
}
