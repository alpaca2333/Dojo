import {
  InferProps,
  PropDef,
  PropSchemaMap,
  SerializedPropMeta,
  serializePropSchema,
} from '../scene/PropSchema';

export type DataSchemaUsage = 'asset' | 'table' | 'both';

export interface DefineDataSchemaOptions<
  F extends PropSchemaMap = PropSchemaMap,
> {
  id: string;
  label?: string;
  description?: string;
  category?: string;
  usage?: DataSchemaUsage;
  fields: F;
}

export interface DataSchemaDefinition<
  F extends PropSchemaMap = PropSchemaMap,
> {
  readonly __dojoDataSchema: true;
  readonly id: string;
  readonly label?: string;
  readonly description?: string;
  readonly category?: string;
  readonly usage: DataSchemaUsage;
  readonly fields: F;
}

export type InferDataSchema<D> =
  D extends DataSchemaDefinition<infer F>
    ? InferProps<F>
    : Record<string, unknown>;

export function defineDataSchema<F extends PropSchemaMap>(
  options: DefineDataSchemaOptions<F>,
): DataSchemaDefinition<F> {
  return {
    __dojoDataSchema: true,
    id: options.id,
    label: options.label,
    description: options.description,
    category: options.category,
    usage: options.usage ?? 'both',
    fields: options.fields,
  };
}

export function isDataSchemaDefinition(
  value: unknown,
): value is DataSchemaDefinition<PropSchemaMap> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>).__dojoDataSchema === true &&
      typeof (value as Record<string, unknown>).id === 'string' &&
      (value as Record<string, unknown>).fields &&
      typeof (value as Record<string, unknown>).fields === 'object',
  );
}

export interface SerializedDataSchema {
  id: string;
  path: string;
  label: string;
  description?: string;
  category?: string;
  usage: DataSchemaUsage;
  fields: Record<string, SerializedPropMeta>;
}

export function serializeDataSchema(
  schemaPath: string,
  def: DataSchemaDefinition<PropSchemaMap>,
): SerializedDataSchema {
  return {
    id: def.id,
    path: schemaPath,
    label: def.label || def.id,
    description: def.description,
    category: def.category,
    usage: def.usage,
    fields: serializePropSchema(def.fields),
  };
}

export interface DataAssetRefLocation {
  fieldPath: string;
  value: string;
}

export function collectAssetRefsInPropValue(
  def: PropDef,
  value: unknown,
  pointerPrefix: string,
  out: DataAssetRefLocation[],
): void {
  if (def.kind === 'asset') {
    if (typeof value === 'string' && value.trim()) {
      out.push({ fieldPath: pointerPrefix, value });
    }
    return;
  }
  if (def.kind === 'struct') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const obj = value as Record<string, unknown>;
    for (const [k, fieldDef] of Object.entries(def.fields)) {
      const escKey = k.replaceAll('~', '~0').replaceAll('/', '~1');
      collectAssetRefsInPropValue(
        fieldDef,
        obj[k],
        `${pointerPrefix}/${escKey}`,
        out,
      );
    }
    return;
  }
  if (def.kind === 'array') {
    if (!Array.isArray(value)) return;
    for (let i = 0; i < value.length; i++) {
      collectAssetRefsInPropValue(
        def.item,
        value[i],
        `${pointerPrefix}/${i}`,
        out,
      );
    }
  }
}
