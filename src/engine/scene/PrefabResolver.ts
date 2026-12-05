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

  // Append or merge extra scene-level components attached directly to prefab instance
  for (const extra of extraComponents) {
    const key = getComponentOverrideKey(extra);
    const existingIdx = result.findIndex(
      (c) => getComponentOverrideKey(c) === key,
    );
    if (existingIdx >= 0) {
      const target = result[existingIdx];
      target.enabled = extra.enabled ?? target.enabled;
      target.props = { ...(target.props ?? {}), ...(extra.props ?? {}) };
      for (const propKey of Object.keys(extra.props ?? {})) {
        overriddenFields.add(`comp.${key}.${propKey}`);
      }
    } else {
      result.push({
        ...extra,
        props: extra.props ? structuredClone(extra.props) : {},
      });
      overriddenFields.add(`comp.${key}`);
    }
  }

  // Apply sparse overrides map
  if (componentOverrides) {
    for (const [compKey, propPatch] of Object.entries(componentOverrides)) {
      const target = result.find(
        (c) => getComponentOverrideKey(c) === compKey || c.type === compKey,
      );
      if (!target) continue;
      if (!target.props) target.props = {};
      for (const [propKey, val] of Object.entries(propPatch)) {
        if (propKey === '__enabled') {
          target.enabled = Boolean(val);
        } else {
          target.props[propKey] = structuredClone(val);
        }
        overriddenFields.add(`comp.${getComponentOverrideKey(target)}.${propKey}`);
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
      tags: entity.tags
        ? [...entity.tags]
        : prefabRoot.tags
          ? [...prefabRoot.tags]
          : undefined,
      transform: structuredClone(entity.transform),
      prefab: prefabPath,
      overrides: entity.overrides ? structuredClone(entity.overrides) : undefined,
      components: remapEntityRefs(
        mergeComponentsWithOverrides(
          prefabRoot.components,
          entity.components,
          entity.overrides?.self?.components,
          rootOverridden,
        ),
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
    baseCompMap.set(getComponentOverrideKey(c), c);
  }

  const compOverrides: Record<string, Record<string, unknown>> = {};
  for (const c of editedEntity.components) {
    const key = getComponentOverrideKey(c);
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
  const bucket: EntityOverridePatch = targetChildId
    ? ((overrides.children ??= {}), (overrides.children[targetChildId] ??= {}))
    : (overrides.self ??= {});
  bucket.components ??= {};
  bucket.components[componentKey] ??= {};
  bucket.components[componentKey][propKey] = structuredClone(value);
}
