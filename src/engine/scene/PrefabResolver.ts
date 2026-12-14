import { arePropValuesEqual } from './PropSchema';
import {
  ComponentDoc,
  EntityDoc,
  EntityOverridePatch,
  EntityTransformDoc,
  PrefabOverridesDoc,
  SceneDocument,
  SceneValidationIssue,
  getComponentOverrideKey,
  getPrefabComponentKey,
  inferEntityBaseMobility,
} from './SceneTypes';

export interface ResolvedEntityDoc extends EntityDoc {
  /** If expanded from a prefab, points to the prefab asset path. */
  sourcePrefabPath?: string;
  /** The scene-level entity id that instantiated this prefab subtree. */
  prefabInstanceRootId?: string;
  /** The original entity id inside the source prefab document. */
  sourcePrefabEntityId?: string;
  /** True if this entity is a child expanded from a prefab (not directly in scene.entities). */
  isPrefabChild?: boolean;
  /** Tracks which field keys were overridden compared to the prefab source. */
  overriddenFields?: Set<string>;
}

export interface PrefabResolveResult {
  entities: ResolvedEntityDoc[];
  issues: SceneValidationIssue[];
}

export type PrefabLookup = (prefabPath: string) => SceneDocument | null;

function applyTransformPatch(
  base: EntityTransformDoc,
  patch: Partial<EntityTransformDoc> | undefined,
  overriddenFields: Set<string>,
): EntityTransformDoc {
  const out: EntityTransformDoc = {
    position: [base.position[0], base.position[1], base.position[2]],
    rotation: [base.rotation[0], base.rotation[1], base.rotation[2]],
    scale: [base.scale[0], base.scale[1], base.scale[2]],
  };
  if (!patch) return out;
  if (patch.position) {
    out.position = [patch.position[0], patch.position[1], patch.position[2]];
    overriddenFields.add('transform.position');
  }
  if (patch.rotation) {
    out.rotation = [patch.rotation[0], patch.rotation[1], patch.rotation[2]];
    overriddenFields.add('transform.rotation');
  }
  if (patch.scale) {
    out.scale = [patch.scale[0], patch.scale[1], patch.scale[2]];
    overriddenFields.add('transform.scale');
  }
  return out;
}

/** New addresses take priority over legacy script-path and component-type aliases. */
export function indexPrefabComponentTargets(components: readonly ComponentDoc[]): Map<string, ComponentDoc> {
  const targets = new Map<string, ComponentDoc>();
  for (const component of components) {
    const key = getPrefabComponentKey(component);
    if (!targets.has(key)) targets.set(key, component);
  }
  for (const component of components) {
    const key = getComponentOverrideKey(component);
    if (!targets.has(key)) targets.set(key, component);
  }
  for (const component of components) {
    if (!targets.has(component.type)) targets.set(component.type, component);
  }
  return targets;
}

function mergeComponentsWithOverrides(
  baseComponents: readonly ComponentDoc[],
  extraComponents: readonly ComponentDoc[],
  componentOverrides: Record<string, Record<string, unknown>> | undefined,
  overriddenFields: Set<string>,
): ComponentDoc[] {
  const result: ComponentDoc[] = baseComponents.map((c) => ({
    ...c,
    props: c.props ? structuredClone(c.props) : {},
  }));

  // An explicitly attached script with its own ID is a separate component, even at the same path.
  const byKey = new Map<string, ComponentDoc>();
  for (const component of result) {
    const key = getPrefabComponentKey(component);
    if (!byKey.has(key)) byKey.set(key, component);
  }
  for (const extra of extraComponents) {
    const key = getPrefabComponentKey(extra);
    const target = byKey.get(key);
    if (target) {
      target.enabled = extra.enabled ?? target.enabled;
      target.props = { ...(target.props ?? {}), ...(extra.props ?? {}) };
      for (const propKey of Object.keys(extra.props ?? {})) {
        overriddenFields.add(`comp.${key}.${propKey}`);
      }
    } else {
      const added = { ...extra, props: extra.props ? structuredClone(extra.props) : {} };
      result.push(added);
      byKey.set(key, added);
      overriddenFields.add(`comp.${key}`);
    }
  }

  if (componentOverrides) {
    const targets = indexPrefabComponentTargets(result);
    const patches = Object.entries(componentOverrides).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    for (const exact of [false, true]) {
      for (const [key, propPatch] of patches) {
        const target = targets.get(key);
        if (!target) continue;
        const address = getPrefabComponentKey(target);
        if ((key === address) !== exact) continue;
        for (const [propKey, val] of Object.entries(propPatch)) {
          if (propKey === '__enabled') {
            target.enabled = Boolean(val);
          } else {
            Object.defineProperty(target.props ??= {}, propKey, {
              value: structuredClone(val), enumerable: true, writable: true, configurable: true,
            });
          }
          overriddenFields.add(`comp.${address}.${propKey}`);
        }
      }
    }
  }

  return result;
}

function applyOverridePatch(
  entity: ResolvedEntityDoc,
  patch: EntityOverridePatch | undefined,
): void {
  if (!patch) return;
  const fields = entity.overriddenFields ?? new Set<string>();
  entity.overriddenFields = fields;

  if (patch.name !== undefined) {
    entity.name = patch.name;
    fields.add('name');
  }
  if (patch.enabled !== undefined) {
    entity.enabled = patch.enabled;
    fields.add('enabled');
  }
  if (patch.mobility !== undefined) {
    entity.mobility = patch.mobility;
    fields.add('mobility');
  }
  if (patch.tags !== undefined) {
    entity.tags = [...patch.tags];
    fields.add('tags');
  }
  if (patch.transform) {
    entity.transform = applyTransformPatch(
      entity.transform,
      patch.transform,
      fields,
    );
  }
  if (patch.components) {
    entity.components = mergeComponentsWithOverrides(
      entity.components,
      [],
      patch.components,
      fields,
    );
  }
}

/**
 * Expands all `prefab` references in a SceneDocument recursively, applying
 * sparse overrides and remapping child entity ids cleanly to avoid collisions
 * when multiple instances of the same prefab exist in one scene.
 */
export function resolveScenePrefabs(
  doc: SceneDocument,
  lookupPrefab: PrefabLookup,
  stack: readonly string[] = [],
): PrefabResolveResult {
  const resolved: ResolvedEntityDoc[] = [];
  const issues: SceneValidationIssue[] = [];

  for (const entity of doc.entities) {
    if (!entity.prefab) {
      resolved.push({
        ...structuredClone(entity),
      });
      continue;
    }

    const prefabPath = entity.prefab;
    if (stack.includes(prefabPath)) {
      issues.push({
        severity: 'error',
        code: 'PREFAB_CYCLE',
        message: `Circular prefab reference detected: ${[...stack, prefabPath].join(' -> ')}`,
        entityId: entity.id,
        path: prefabPath,
      });
      resolved.push({ ...structuredClone(entity) });
      continue;
    }

    const prefabDoc = lookupPrefab(prefabPath);
    if (!prefabDoc) {
      issues.push({
        severity: 'error',
        code: 'MISSING_PREFAB',
        message: `Prefab "${prefabPath}" referenced by entity "${entity.id}" was not found`,
        entityId: entity.id,
        path: prefabPath,
      });
      resolved.push({ ...structuredClone(entity) });
      continue;
    }

    // Recursively resolve nested prefabs inside this prefab
    const nested = resolveScenePrefabs(prefabDoc, lookupPrefab, [
      ...stack,
      prefabPath,
    ]);
    issues.push(...nested.issues);

    if (nested.entities.length === 0) {
      resolved.push({
        ...structuredClone(entity),
        sourcePrefabPath: prefabPath,
        prefabInstanceRootId: entity.id,
      });
      continue;
    }

    // Identify root entity (first entity with parentId === null, or index 0)
    const prefabRoot =
      nested.entities.find((e) => e.parentId === null) ?? nested.entities[0];

    // Map internal prefab entity ids -> instance-scoped ids
    const idMap = new Map<string, string>();
    idMap.set(prefabRoot.id, entity.id);
    for (const child of nested.entities) {
      if (child.id === prefabRoot.id) continue;
      idMap.set(child.id, `${entity.id}/${child.id}`);
    }

    // Remap internal `prop.entity` / string references inside prefab to instance-scoped ids
    const remapEntityRefs = (components: ComponentDoc[]): ComponentDoc[] => {
      return components.map((c) => {
        if (!c.props) return c;
        const nextProps: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(c.props)) {
          if (typeof v === 'string' && idMap.has(v)) {
            nextProps[k] = idMap.get(v);
          } else {
            nextProps[k] = v;
          }
        }
        return { ...c, props: nextProps };
      });
    };

    // Build instance root entity
    const rootOverridden = new Set<string>();
    const rootMerged: ResolvedEntityDoc = {
      id: entity.id,
      name: entity.name || prefabRoot.name,
      parentId: entity.parentId,
      enabled: entity.enabled ?? prefabRoot.enabled ?? true,
      mobility: entity.mobility ?? prefabRoot.mobility,
      tags: entity.tags
        ? [...entity.tags]
        : prefabRoot.tags
          ? [...prefabRoot.tags]
          : undefined,
      transform: structuredClone(entity.transform),
      prefab: prefabPath,
      overrides: entity.overrides ? structuredClone(entity.overrides) : undefined,
      // Remap inherited references only. Local components/overrides use IDs in the owning document.
      components: mergeComponentsWithOverrides(
        remapEntityRefs(prefabRoot.components),
        entity.components,
        entity.overrides?.self?.components,
        rootOverridden,
      ),
      sourcePrefabPath: prefabPath,
      prefabInstanceRootId: entity.id,
      sourcePrefabEntityId: prefabRoot.id,
      isPrefabChild: false,
      overriddenFields: rootOverridden,
    };

    if (entity.overrides?.self) {
      applyOverridePatch(rootMerged, {
        ...entity.overrides.self,
        components: undefined,
      });
    }
    resolved.push(rootMerged);

    // Build prefab children
    for (const child of nested.entities) {
      if (child.id === prefabRoot.id) continue;
      const scopedId = idMap.get(child.id)!;
      const scopedParent =
        child.parentId !== null
          ? idMap.get(child.parentId) ?? entity.id
          : entity.id;
      const childResolved: ResolvedEntityDoc = {
        ...structuredClone(child),
        id: scopedId,
        parentId: scopedParent,
        components: remapEntityRefs(structuredClone(child.components)),
        sourcePrefabPath: prefabPath,
        prefabInstanceRootId: entity.id,
        sourcePrefabEntityId: child.id,
        isPrefabChild: true,
        overriddenFields: new Set<string>(),
      };

      const childPatch = entity.overrides?.children?.[child.id];
      if (childPatch) {
        applyOverridePatch(childResolved, childPatch);
      }
      resolved.push(childResolved);
    }
  }

  return { entities: resolved, issues };
}

/**
 * Computes a sparse PrefabOverridesDoc patch representing differences
 * between a base prefab entity and an edited instance entity.
 */
export function computeEntityOverridePatch(
  baseEntity: EntityDoc,
  editedEntity: EntityDoc,
  includeTransform: boolean,
): EntityOverridePatch | undefined {
  const patch: EntityOverridePatch = {};
  let hasDiff = false;

  if (editedEntity.name !== baseEntity.name) {
    patch.name = editedEntity.name;
    hasDiff = true;
  }
  if ((editedEntity.enabled ?? true) !== (baseEntity.enabled ?? true)) {
    patch.enabled = editedEntity.enabled ?? true;
    hasDiff = true;
  }
  if (editedEntity.mobility !== baseEntity.mobility) {
    patch.mobility = editedEntity.mobility ?? inferEntityBaseMobility(editedEntity);
    hasDiff = true;
  }
  if (includeTransform) {
    const tPatch: Partial<EntityTransformDoc> = {};
    if (
      !arePropValuesEqual(
        editedEntity.transform.position,
        baseEntity.transform.position,
      )
    ) {
      tPatch.position = [...editedEntity.transform.position];
    }
    if (
      !arePropValuesEqual(
        editedEntity.transform.rotation,
        baseEntity.transform.rotation,
      )
    ) {
      tPatch.rotation = [...editedEntity.transform.rotation];
    }
    if (
      !arePropValuesEqual(
        editedEntity.transform.scale,
        baseEntity.transform.scale,
      )
    ) {
      tPatch.scale = [...editedEntity.transform.scale];
    }
    if (Object.keys(tPatch).length > 0) {
      patch.transform = tPatch;
      hasDiff = true;
    }
  }

  const baseCompMap = new Map<string, ComponentDoc>();
  for (const c of baseEntity.components) {
    baseCompMap.set(getPrefabComponentKey(c), c);
  }

  const compOverrides: Record<string, Record<string, unknown>> = {};
  for (const c of editedEntity.components) {
    const key = getPrefabComponentKey(c);
    const baseC = baseCompMap.get(key);
    const diffProps: Record<string, unknown> = {};
    if (baseC) {
      if ((c.enabled ?? true) !== (baseC.enabled ?? true)) {
        diffProps.__enabled = c.enabled ?? true;
      }
      const baseProps = baseC.props ?? {};
      const curProps = c.props ?? {};
      for (const [pk, pv] of Object.entries(curProps)) {
        if (!arePropValuesEqual(pv, baseProps[pk])) {
          diffProps[pk] = structuredClone(pv);
        }
      }
    } else if (c.props) {
      Object.assign(diffProps, structuredClone(c.props));
    }
    if (Object.keys(diffProps).length > 0) {
      compOverrides[key] = diffProps;
      hasDiff = true;
    }
  }
  if (Object.keys(compOverrides).length > 0) {
    patch.components = compOverrides;
  }

  return hasDiff ? patch : undefined;
}

export function setPrefabOverrideValue(
  instanceEntity: EntityDoc,
  targetChildId: string | null,
  componentKey: string,
  propKey: string,
  value: unknown,
): void {
  if (!instanceEntity.overrides) {
    instanceEntity.overrides = {};
  }
  const overrides: PrefabOverridesDoc = instanceEntity.overrides;
  const bucket: EntityOverridePatch = targetChildId === null
    ? (overrides.self ??= {})
    : Object.hasOwn(overrides.children ?? {}, targetChildId)
      ? overrides.children![targetChildId]
      : (overrides.children = { ...overrides.children, [targetChildId]: {} })[targetChildId];
  const patch = Object.hasOwn(bucket.components ?? {}, componentKey) ? bucket.components![componentKey] : undefined;
  bucket.components = {
    ...bucket.components,
    [componentKey]: { ...patch, [propKey]: structuredClone(value) },
  };
}

export function getPrefabComponentOverrides(instance: EntityDoc, childId: string | null): EntityOverridePatch['components'] {
  return (childId === null ? instance.overrides?.self : instance.overrides?.children?.[childId])?.components;
}

export function revertPrefabOverrideValue(
  instance: EntityDoc,
  childId: string | null,
  componentKeys: readonly string[],
  propKey: string,
): boolean {
  const overrides = instance.overrides;
  const bucket = childId === null ? overrides?.self : overrides?.children?.[childId];
  const components = bucket?.components;
  if (!overrides || !bucket || !components) return false;
  let changed = false;
  for (const key of componentKeys) {
    if (!Object.hasOwn(components, key) || !Object.hasOwn(components[key], propKey)) continue;
    delete components[key][propKey];
    if (Object.keys(components[key]).length === 0) delete components[key];
    changed = true;
  }
  if (!changed) return false;
  if (Object.keys(components).length === 0) delete bucket.components;
  if (Object.keys(bucket).length === 0) {
    if (childId === null) delete overrides.self;
    else delete overrides.children![childId];
  }
  if (overrides.children && Object.keys(overrides.children).length === 0) delete overrides.children;
  if (Object.keys(overrides).length === 0) delete instance.overrides;
  return true;
}
