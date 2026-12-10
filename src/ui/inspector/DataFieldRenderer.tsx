import React, { useCallback, useMemo, useState } from 'react';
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
import { IconPlus, IconTrash } from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';
import { VirtualList } from '../primitives/VirtualList';
import { PropertyCategory } from './PropertyCategory';
import { PropertyRow } from './PropertyRow';
import {
  BoolToggle,
  SelectField,
  TelemetryValue,
  TextField,
} from './controls/BasicControls';
import { EntityPicker, EntityPickerItem } from './controls/EntityPicker';
import {
  ObjectPicker,
  ObjectReference,
  PickerOption,
} from './controls/ObjectPicker';
import { SpinBox } from './controls/SpinBox';
import { Vec3Input } from './controls/Vec3Input';

const NO_PICKER_OPTIONS: PickerOption[] = [];
const EMPTY_ENTITIES: readonly EntityPickerItem[] = [];
const VIRTUALIZE_ARRAY_THRESHOLD = 40;

export function mapAssetKindToPickerKind(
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

export function formatFieldLabel(key: string, def?: PropDef): string {
  if (def?.label) return def.label;
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (c) => c.toUpperCase())
    .trim();
}

export function buildCatalogPickerMap(
  catalog: AssetCatalog,
): Map<AssetKind, PickerOption[]> {
  const byKind = new Map<AssetKind, PickerOption[]>();
  for (const entry of catalog.entries) {
    let list = byKind.get(entry.kind);
    if (!list) {
      list = [];
      byKind.set(entry.kind, list);
    }
    list.push({
      value: entry.path,
      label: entry.name,
      sublabel: entry.dir || entry.kind.toUpperCase(),
    });
  }
  return byKind;
}

interface DataFieldNodeProps {
  propKey: string;
  label: string;
  def: PropDef;
  value: unknown;
  fieldPath: string;
  indent: number;
  readOnly: boolean;
  isOverride?: boolean;
  onRevert?: () => void;
  assetOptionsByKind: ReadonlyMap<AssetKind, PickerOption[]>;
  catalogByPath: ReadonlyMap<string, AssetEntry>;
  entities: readonly EntityPickerItem[];
  entityNameById: ReadonlyMap<string, string>;
  onChange: (nextValue: unknown, transactionId?: string) => void;
  onOpenAsset?: (entry: AssetEntry) => void;
  onSelectEntity?: (entityId: string) => void;
  headerActions?: React.ReactNode;
}

export function DataFieldNode({
  label,
  def,
  value,
  fieldPath,
  indent,
  readOnly,
  isOverride,
  onRevert,
  assetOptionsByKind,
  catalogByPath,
  entities,
  entityNameById,
  onChange,
  onOpenAsset,
  onSelectEntity,
  headerActions,
}: DataFieldNodeProps) {
  const [expanded, setExpanded] = useState(indent < 1);
  const val = useMemo(() => coercePropValue(def, value), [def, value]);
  const defaultVal = useMemo(() => clonePropDefault(def), [def]);
  const isModified =
    Boolean(isOverride) || (!onRevert && !arePropValuesEqual(val, defaultVal));
  const resetHandler = onRevert ?? (() => onChange(clonePropDefault(def)));
  const isEffectiveReadOnly = readOnly || Boolean(def.readOnly);

  if (def.kind === 'struct') {
    const structObj = (val && typeof val === 'object' && !Array.isArray(val)
      ? val
      : {}) as Record<string, unknown>;
    const fieldCount = Object.keys(def.fields).length;
    return (
      <>
        <PropertyRow
          label={label}
          fieldPath={fieldPath}
          description={def.description}
          indent={indent}
          expandable
          expanded={expanded}
          onToggleExpand={() => setExpanded((v) => !v)}
          isModified={isModified}
          readonly={isEffectiveReadOnly}
          onReset={isEffectiveReadOnly ? undefined : resetHandler}
          resetLabel={onRevert ? 'Reset to Prefab Default' : undefined}
        >
          <div className="dojo-data-composite-row">
            <TelemetryValue value={`{ ${fieldCount} fields }`} tone="muted" />
            {headerActions}
          </div>
        </PropertyRow>
        {expanded &&
          Object.entries(def.fields).map(([childKey, childDef]) => (
            <DataFieldNode
              key={childKey}
              propKey={childKey}
              label={formatFieldLabel(childKey, childDef)}
              def={childDef}
              value={structObj[childKey]}
              fieldPath={`${fieldPath}.${childKey}`}
              indent={indent + 1}
              readOnly={isEffectiveReadOnly}
              assetOptionsByKind={assetOptionsByKind}
              catalogByPath={catalogByPath}
              entities={entities}
              entityNameById={entityNameById}
              onOpenAsset={onOpenAsset}
              onSelectEntity={onSelectEntity}
              onChange={(nextChild, txId) => {
                onChange({ ...structObj, [childKey]: nextChild }, txId);
              }}
            />
          ))}
      </>
    );
  }

  if (def.kind === 'array') {
    const arr = Array.isArray(val) ? val : [];
    const canAdd =
      !isEffectiveReadOnly &&
      (def.maxItems === undefined || arr.length < def.maxItems);
    const canRemove =
      !isEffectiveReadOnly &&
      (def.minItems === undefined || arr.length > def.minItems);

    const handleAddItem = () => {
      if (!canAdd) return;
      onChange([...arr, clonePropDefault(def.item)]);
      setExpanded(true);
    };

    const handleRemoveItem = (idx: number) => {
      if (!canRemove) return;
      const next = arr.slice();
      next.splice(idx, 1);
      onChange(next);
    };

    const handleUpdateItem = (
      idx: number,
      nextItem: unknown,
      txId?: string,
    ) => {
      const next = arr.slice();
      next[idx] = nextItem;
      onChange(next, txId);
    };

    const isScalarItem =
      def.item.kind !== 'struct' && def.item.kind !== 'array';
    const shouldVirtualize = isScalarItem && arr.length > VIRTUALIZE_ARRAY_THRESHOLD;

    return (
      <>
        <PropertyRow
          label={label}
          fieldPath={fieldPath}
          description={def.description}
          indent={indent}
          expandable
          expanded={expanded}
          onToggleExpand={() => setExpanded((v) => !v)}
          isModified={isModified}
          readonly={isEffectiveReadOnly}
          onReset={isEffectiveReadOnly ? undefined : resetHandler}
          resetLabel={onRevert ? 'Reset to Prefab Default' : undefined}
        >
          <div className="dojo-data-composite-row">
            <TelemetryValue value={`[ ${arr.length} items ]`} tone="muted" />
            {canAdd && (
              <RichTooltip simpleText="Add Element">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={handleAddItem}
                >
                  <IconPlus size={10} />
                </button>
              </RichTooltip>
            )}
            {headerActions}
          </div>
        </PropertyRow>

        {expanded && arr.length === 0 && (
          <div
            className="dojo-data-array-empty"
            style={{ paddingLeft: (indent + 1) * 12 + 18 }}
          >
            Empty array
          </div>
        )}

        {expanded && shouldVirtualize && (
          <div style={{ height: Math.min(280, arr.length * 26 + 4) }}>
            <VirtualList
              items={arr}
              rowHeight={26}
              getKey={(_, idx) => `${fieldPath}[${idx}]`}
              renderRow={(itemVal, idx) => (
                <DataFieldNode
                  propKey={`${idx}`}
                  label={`[${idx}]`}
                  def={def.item}
                  value={itemVal}
                  fieldPath={`${fieldPath}[${idx}]`}
                  indent={indent + 1}
                  readOnly={isEffectiveReadOnly}
                  assetOptionsByKind={assetOptionsByKind}
                  catalogByPath={catalogByPath}
                  entities={entities}
                  entityNameById={entityNameById}
                  onOpenAsset={onOpenAsset}
                  onSelectEntity={onSelectEntity}
                  onChange={(nextItem, txId) =>
                    handleUpdateItem(idx, nextItem, txId)
                  }
                  headerActions={
                    canRemove ? (
                      <RichTooltip simpleText="Remove Element">
                        <button
                          type="button"
                          className="dojo-icon-btn sm"
                          onClick={() => handleRemoveItem(idx)}
                        >
                          <IconTrash size={10} />
                        </button>
                      </RichTooltip>
                    ) : undefined
                  }
                />
              )}
            />
          </div>
        )}

        {expanded &&
          !shouldVirtualize &&
          arr.map((itemVal, idx) => (
            <DataFieldNode
              key={`${fieldPath}[${idx}]`}
              propKey={`${idx}`}
              label={`[${idx}]`}
              def={def.item}
              value={itemVal}
              fieldPath={`${fieldPath}[${idx}]`}
              indent={indent + 1}
              readOnly={isEffectiveReadOnly}
              assetOptionsByKind={assetOptionsByKind}
              catalogByPath={catalogByPath}
              entities={entities}
              entityNameById={entityNameById}
              onOpenAsset={onOpenAsset}
              onSelectEntity={onSelectEntity}
              onChange={(nextItem, txId) =>
                handleUpdateItem(idx, nextItem, txId)
              }
              headerActions={
                canRemove ? (
                  <RichTooltip simpleText="Remove Element">
                    <button
                      type="button"
                      className="dojo-icon-btn sm"
                      onClick={() => handleRemoveItem(idx)}
                    >
                      <IconTrash size={10} />
                    </button>
                  </RichTooltip>
                ) : undefined
              }
            />
          ))}
      </>
    );
  }

  // Leaf fields
  const ref = def.kind === 'asset' ? catalogByPath.get(String(val)) : undefined;
  const assetEntry =
    def.kind === 'asset' && ref && def.assetKinds.includes(ref.kind)
      ? ref
      : undefined;
  const openAsset =
    assetEntry && onOpenAsset ? () => onOpenAsset(assetEntry) : undefined;

  let control: React.ReactNode = null;
  if (isEffectiveReadOnly) {
    switch (def.kind) {
      case 'asset':
        control = (
          <ObjectReference
            value={String(val)}
            label={assetEntry?.name}
            kind={mapAssetKindToPickerKind(def.assetKinds)}
            onLocate={openAsset}
          />
        );
        break;
      case 'entity': {
        const id = String(val);
        const name = entityNameById.get(id);
        control = (
          <ObjectReference
            value={id}
            label={name}
            kind="entity"
            locateLabel="Select Entity"
            onLocate={
              name !== undefined && onSelectEntity
                ? () => onSelectEntity(id)
                : undefined
            }
          />
        );
        break;
      }
      case 'boolean':
        control = (
          <BoolToggle checked={Boolean(val)} disabled onChange={() => {}} />
        );
        break;
      default: {
        const enumLabel =
          def.kind === 'enum'
            ? def.options.find((o) => o.value === String(val))?.label
            : undefined;
        const text =
          enumLabel ??
          (Array.isArray(val) ? val.join(', ') : String(val));
        control = (
          <TelemetryValue
            value={
              def.kind === 'number' && def.unit
                ? `${text} ${def.unit}`
                : text || '—'
            }
          />
        );
      }
    }
  } else {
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
            onChange={(v) => onChange(v, `prop:${fieldPath}`)}
            onCommit={(v) => onChange(v)}
          />
        );
        break;

      case 'boolean':
        control = (
          <BoolToggle
            checked={Boolean(val)}
            onChange={(v) => onChange(v)}
          />
        );
        break;

      case 'string':
        control = def.multiline ? (
          <textarea
            className="dojo-input dojo-data-textarea"
            rows={3}
            value={String(val)}
            placeholder={def.placeholder}
            onChange={(e) => onChange(e.target.value, `prop:${fieldPath}`)}
          />
        ) : (
          <TextField
            value={String(val)}
            placeholder={def.placeholder}
            onChange={(v) => onChange(v, `prop:${fieldPath}`)}
            onCommit={(v) => onChange(v)}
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
            onChange={(v) => onChange(v, `prop:${fieldPath}`)}
            onCommit={(v) => onChange(v)}
          />
        );
        break;

      case 'color':
        control = (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
            <input
              type="color"
              value={
                /^#[0-9a-fA-F]{6}$/.test(String(val)) ? String(val) : '#ffffff'
              }
              onChange={(e) => onChange(e.target.value, `prop:${fieldPath}`)}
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
              onChange={(v) => onChange(v, `prop:${fieldPath}`)}
              onCommit={(v) => onChange(v)}
            />
          </div>
        );
        break;

      case 'enum':
        control = (
          <SelectField
            value={String(val)}
            options={def.options.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(v) => onChange(v)}
          />
        );
        break;

      case 'asset': {
        const opts = def.assetKinds.flatMap(
          (k) => assetOptionsByKind.get(k) ?? NO_PICKER_OPTIONS,
        );
        control = (
          <ObjectPicker
            value={String(val)}
            options={opts}
            kind={mapAssetKindToPickerKind(def.assetKinds)}
            placeholder="None"
            allowClear
            onChange={(v) => onChange(v)}
            onLocate={openAsset}
          />
        );
        break;
      }

      case 'entity':
        control = (
          <EntityPicker
            value={String(val)}
            entities={entities}
            onChange={(v) => onChange(v)}
            onLocate={onSelectEntity}
          />
        );
        break;
    }
  }

  const defaultText = onRevert
    ? undefined
    : Array.isArray(defaultVal)
      ? `[${defaultVal.join(', ')}]`
      : typeof defaultVal === 'object' && defaultVal !== null
        ? JSON.stringify(defaultVal)
        : String(defaultVal);

  return (
    <PropertyRow
      label={label}
      fieldPath={fieldPath}
      description={def.description}
      defaultValueText={defaultText}
      indent={indent}
      multiline={def.kind === 'string' && Boolean(def.multiline)}
      isModified={isModified}
      readonly={isEffectiveReadOnly}
      onReset={isEffectiveReadOnly || (onRevert && !isOverride) ? undefined : resetHandler}
      resetLabel={onRevert ? 'Reset to Prefab Default' : undefined}
    >
      {headerActions ? (
        <div className="dojo-data-composite-row">
          <div style={{ flex: 1, minWidth: 0 }}>{control}</div>
          {headerActions}
        </div>
      ) : (
        control
      )}
    </PropertyRow>
  );
}

export interface DataFieldsRendererProps {
  schema: PropSchemaMap;
  values: Record<string, unknown>;
  catalog: AssetCatalog;
  catalogByPath: ReadonlyMap<string, AssetEntry>;
  entities?: readonly EntityPickerItem[];
  fieldPrefix?: string;
  groupByCategory?: boolean;
  readOnly?: boolean;
  onChange: (propKey: string, nextValue: unknown, transactionId?: string) => void;
  onOpenAsset?: (entry: AssetEntry) => void;
  onSelectEntity?: (entityId: string) => void;
}

export function DataFieldsRenderer({
  schema,
  values,
  catalog,
  catalogByPath,
  entities = EMPTY_ENTITIES,
  fieldPrefix = '',
  groupByCategory = true,
  readOnly = false,
  onChange,
  onOpenAsset,
  onSelectEntity,
}: DataFieldsRendererProps) {
  const assetOptionsByKind = useMemo(
    () => buildCatalogPickerMap(catalog),
    [catalog],
  );

  const entityNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of entities) map.set(e.id, e.name);
    return map;
  }, [entities]);

  const categories = useMemo(() => {
    const entries = Object.entries(schema);
    if (!groupByCategory) {
      return [{ title: 'Properties', entries }];
    }
    const groups = new Map<string, Array<[string, PropDef]>>();
    for (const entry of entries) {
      const cat = entry[1].category?.trim() || 'General';
      let list = groups.get(cat);
      if (!list) {
        list = [];
        groups.set(cat, list);
      }
      list.push(entry);
    }
    return Array.from(groups.entries()).map(([title, list]) => ({
      title,
      entries: list,
    }));
  }, [schema, groupByCategory]);

  const renderEntries = useCallback(
    (entries: Array<[string, PropDef]>) =>
      entries.map(([key, def]) => {
        const prefix = fieldPrefix ? `${fieldPrefix}.${key}` : key;
        return (
          <DataFieldNode
            key={key}
            propKey={key}
            label={formatFieldLabel(key, def)}
            def={def}
            value={key in values ? values[key] : clonePropDefault(def)}
            fieldPath={prefix}
            indent={0}
            readOnly={readOnly}
            assetOptionsByKind={assetOptionsByKind}
            catalogByPath={catalogByPath}
            entities={entities}
            entityNameById={entityNameById}
            onChange={(nextVal, txId) => onChange(key, nextVal, txId)}
            onOpenAsset={onOpenAsset}
            onSelectEntity={onSelectEntity}
          />
        );
      }),
    [
      assetOptionsByKind,
      catalogByPath,
      entities,
      entityNameById,
      fieldPrefix,
      onChange,
      onOpenAsset,
      onSelectEntity,
      readOnly,
      values,
    ],
  );

  if (!groupByCategory) {
    return <>{renderEntries(Object.entries(schema))}</>;
  }

  return (
    <>
      {categories.map((cat) => (
        <PropertyCategory key={cat.title} title={cat.title} defaultOpen>
          {renderEntries(cat.entries)}
        </PropertyCategory>
      ))}
    </>
  );
}
