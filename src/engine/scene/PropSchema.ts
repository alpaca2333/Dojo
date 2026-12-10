import type { AssetKind } from '../assets/DojoAssetManager';

export type PropKind =
  | 'number'
  | 'boolean'
  | 'string'
  | 'vec3'
  | 'color'
  | 'enum'
  | 'asset'
  | 'entity'
  | 'struct'
  | 'array';

export interface PropBaseMeta {
  label?: string;
  description?: string;
  category?: string;
  readOnly?: boolean;
}

export interface NumberPropDef extends PropBaseMeta {
  kind: 'number';
  default: number;
  min?: number;
  max?: number;
  step?: number;
  precision?: number;
  unit?: string;
}

export interface BooleanPropDef extends PropBaseMeta {
  kind: 'boolean';
  default: boolean;
}

export interface StringPropDef extends PropBaseMeta {
  kind: 'string';
  default: string;
  placeholder?: string;
  multiline?: boolean;
}

export interface Vec3PropDef extends PropBaseMeta {
  kind: 'vec3';
  default: [number, number, number];
  step?: number;
  precision?: number;
  unit?: string;
}

export interface ColorPropDef extends PropBaseMeta {
  kind: 'color';
  default: string;
}

export interface EnumOption<T extends string = string> {
  value: T;
  label: string;
}

export interface EnumPropDef<T extends string = string> extends PropBaseMeta {
  kind: 'enum';
  default: T;
  options: readonly EnumOption<T>[];
}

export interface AssetPropDef extends PropBaseMeta {
  kind: 'asset';
  assetKinds: readonly AssetKind[];
  default: string;
}

export interface EntityPropDef extends PropBaseMeta {
  kind: 'entity';
  default: string;
}

export interface StructPropDef<S extends PropSchemaMap = PropSchemaMap>
  extends PropBaseMeta {
  kind: 'struct';
  fields: S;
}

export interface ArrayPropDef<Item extends PropDef = PropDef>
  extends PropBaseMeta {
  kind: 'array';
  item: Item;
  default?: readonly unknown[];
  minItems?: number;
  maxItems?: number;
}

export type PropDef =
  | NumberPropDef
  | BooleanPropDef
  | StringPropDef
  | Vec3PropDef
  | ColorPropDef
  | EnumPropDef<string>
  | AssetPropDef
  | EntityPropDef
  | StructPropDef<PropSchemaMap>
  | ArrayPropDef<PropDef>;

export type PropSchemaMap = Record<string, PropDef>;

export type InferPropValue<P extends PropDef> = P extends NumberPropDef
  ? number
  : P extends BooleanPropDef
    ? boolean
    : P extends StringPropDef
      ? string
      : P extends Vec3PropDef
        ? [number, number, number]
        : P extends ColorPropDef
          ? string
          : P extends EnumPropDef<infer E>
            ? E
            : P extends AssetPropDef
              ? string
              : P extends EntityPropDef
                ? string
                : P extends StructPropDef<infer S>
                  ? { [K in keyof S]: InferPropValue<S[K]> }
                  : P extends ArrayPropDef<infer Item>
                    ? InferPropValue<Item>[]
                    : unknown;

export type InferProps<S extends PropSchemaMap> = {
  [K in keyof S]: InferPropValue<S[K]>;
};

export interface SerializedPropMeta {
  kind: PropKind;
  default: unknown;
  label?: string;
  description?: string;
  category?: string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: readonly EnumOption[];
  assetKinds?: readonly AssetKind[];
  fields?: Record<string, SerializedPropMeta>;
  item?: SerializedPropMeta;
  minItems?: number;
  maxItems?: number;
}

export const prop = {
  number(
    defaultValue: number,
    opts?: Omit<NumberPropDef, 'kind' | 'default'>,
  ): NumberPropDef {
    return { kind: 'number', default: defaultValue, ...opts };
  },

  boolean(
    defaultValue: boolean,
    opts?: Omit<BooleanPropDef, 'kind' | 'default'>,
  ): BooleanPropDef {
    return { kind: 'boolean', default: defaultValue, ...opts };
  },

  string(
    defaultValue = '',
    opts?: Omit<StringPropDef, 'kind' | 'default'>,
  ): StringPropDef {
    return { kind: 'string', default: defaultValue, ...opts };
  },

  vec3(
    defaultValue: [number, number, number] = [0, 0, 0],
    opts?: Omit<Vec3PropDef, 'kind' | 'default'>,
  ): Vec3PropDef {
    return {
      kind: 'vec3',
      default: [defaultValue[0], defaultValue[1], defaultValue[2]],
      ...opts,
    };
  },

  color(
    defaultValue = '#ffffff',
    opts?: Omit<ColorPropDef, 'kind' | 'default'>,
  ): ColorPropDef {
    return { kind: 'color', default: defaultValue, ...opts };
  },

  enum<const T extends string>(
    defaultValue: T,
    options: readonly (T | EnumOption<T>)[],
    opts?: Omit<EnumPropDef<T>, 'kind' | 'default' | 'options'>,
  ): EnumPropDef<T> {
    const normalized: EnumOption<T>[] = options.map((opt) =>
      typeof opt === 'string' ? { value: opt as T, label: opt } : opt,
    );
    return {
      kind: 'enum',
      default: defaultValue,
      options: normalized,
      ...opts,
    };
  },

  asset(
    assetKinds: AssetKind | readonly AssetKind[],
    opts?: Omit<AssetPropDef, 'kind' | 'assetKinds' | 'default'> & {
      default?: string;
    },
  ): AssetPropDef {
    const kinds = Array.isArray(assetKinds)
      ? [...assetKinds]
      : [assetKinds as AssetKind];
    return {
      kind: 'asset',
      assetKinds: kinds,
      default: opts?.default ?? '',
      label: opts?.label,
      description: opts?.description,
      category: opts?.category,
      readOnly: opts?.readOnly,
    };
  },

  entity(
    opts?: Omit<EntityPropDef, 'kind' | 'default'> & { default?: string },
  ): EntityPropDef {
    return {
      kind: 'entity',
      default: opts?.default ?? '',
      label: opts?.label,
      description: opts?.description,
      category: opts?.category,
      readOnly: opts?.readOnly,
    };
  },

  struct<S extends PropSchemaMap>(
    fields: S,
    opts?: Omit<StructPropDef<S>, 'kind' | 'fields'>,
  ): StructPropDef<S> {
    return {
      kind: 'struct',
      fields,
      ...opts,
    };
  },

  array<Item extends PropDef>(
    item: Item,
    opts?: Omit<ArrayPropDef<Item>, 'kind' | 'item' | 'default'> & {
      default?: readonly InferPropValue<Item>[];
    },
  ): ArrayPropDef<Item> {
    return {
      kind: 'array',
      item,
      ...opts,
    };
  },
};

export function clonePropDefault(def: PropDef): unknown {
  if (def.kind === 'vec3') {
    return [def.default[0], def.default[1], def.default[2]];
  }
  if (def.kind === 'struct') {
    return buildDefaultProps(def.fields);
  }
  if (def.kind === 'array') {
    if (Array.isArray(def.default)) {
      return def.default.map((item) => coercePropValue(def.item, item));
    }
    return [];
  }
  return def.default;
}

export function coercePropValue(def: PropDef, raw: unknown): unknown {
  if (raw === undefined || raw === null) {
    return clonePropDefault(def);
  }
  switch (def.kind) {
    case 'number': {
      const n = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(n)) return def.default;
      let clamped = n;
      if (typeof def.min === 'number') clamped = Math.max(def.min, clamped);
      if (typeof def.max === 'number') clamped = Math.min(def.max, clamped);
      return clamped;
    }
    case 'boolean':
      return Boolean(raw);
    case 'string':
    case 'color':
    case 'asset':
    case 'entity':
      return typeof raw === 'string' ? raw : String(raw);
    case 'enum': {
      const str = String(raw);
      const valid = def.options.some((o) => o.value === str);
      return valid ? str : def.default;
    }
    case 'vec3': {
      if (Array.isArray(raw) && raw.length >= 3) {
        const x = Number(raw[0]);
        const y = Number(raw[1]);
        const z = Number(raw[2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          return [x, y, z];
        }
      }
      return clonePropDefault(def);
    }
    case 'struct': {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return buildDefaultProps(def.fields, raw as Record<string, unknown>);
      }
      return clonePropDefault(def);
    }
    case 'array': {
      if (Array.isArray(raw)) {
        return raw.map((item) => coercePropValue(def.item, item));
      }
      return clonePropDefault(def);
    }
  }
}

export function buildDefaultProps<S extends PropSchemaMap>(
  schema: S,
  overrides?: Record<string, unknown>,
): InferProps<S> {
  const out: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(schema)) {
    out[key] =
      overrides && key in overrides
        ? coercePropValue(def, overrides[key])
        : clonePropDefault(def);
  }
  return out as InferProps<S>;
}

export function arePropValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!arePropValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (
    a &&
    b &&
    typeof a === 'object' &&
    typeof b === 'object' &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const keysA = Object.keys(a as Record<string, unknown>);
    const keysB = Object.keys(b as Record<string, unknown>);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (
        !arePropValuesEqual(
          (a as Record<string, unknown>)[k],
          (b as Record<string, unknown>)[k],
        )
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function serializePropSchema(
  schema: PropSchemaMap,
): Record<string, SerializedPropMeta> {
  const out: Record<string, SerializedPropMeta> = {};
  for (const [key, def] of Object.entries(schema)) {
    const entry: SerializedPropMeta = {
      kind: def.kind,
      default: clonePropDefault(def),
    };
    if (def.label) entry.label = def.label;
    if (def.description) entry.description = def.description;
    if (def.category) entry.category = def.category;
    if (def.kind === 'number') {
      if (def.min !== undefined) entry.min = def.min;
      if (def.max !== undefined) entry.max = def.max;
      if (def.step !== undefined) entry.step = def.step;
      if (def.unit) entry.unit = def.unit;
    } else if (def.kind === 'vec3') {
      if (def.step !== undefined) entry.step = def.step;
      if (def.unit) entry.unit = def.unit;
    } else if (def.kind === 'enum') {
      entry.options = def.options;
    } else if (def.kind === 'asset') {
      entry.assetKinds = def.assetKinds;
    } else if (def.kind === 'struct') {
      entry.fields = serializePropSchema(def.fields);
    } else if (def.kind === 'array') {
      entry.item = serializePropDef(def.item);
      if (def.minItems !== undefined) entry.minItems = def.minItems;
      if (def.maxItems !== undefined) entry.maxItems = def.maxItems;
    }
    out[key] = entry;
  }
  return out;
}

function serializePropDef(def: PropDef): SerializedPropMeta {
  return serializePropSchema({ __item: def }).__item;
}
