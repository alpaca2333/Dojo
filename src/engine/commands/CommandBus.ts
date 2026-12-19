import {
  computeSpringArmDistanceUpdates,
  getComponentDef,
  getDefaultComponentProps,
} from '../scene/ComponentRegistry';
import {
  getPrefabComponentOverrides,
  indexPrefabComponentTargets,
  PrefabLookup,
  resolveScenePrefabs,
  revertPrefabOverrideValue,
  setPrefabOverrideValue,
} from '../scene/PrefabResolver';
import { arePropValuesEqual, coercePropValue, type PropSchemaMap } from '../scene/PropSchema';
import {
  cloneSceneDoc,
  ComponentDoc,
  createDefaultTransform,
  EntityDoc,
  EntityMobility,
  EntityTransformDoc,
  generateUniqueEntityId,
  getPrefabComponentKey,
  SceneDocument,
  Vec3Tuple,
  WorldSettingsDoc,
} from '../scene/SceneTypes';

interface PrefabComponentPropTarget {
  /** Authored prefab instance root in this document, not a generated entity ID. */
  entityId: string;
  /** Stable child ID relative to the source prefab (omit for the root). */
  childId?: string;
  componentKey: string;
  propKey: string;
}

export type SceneCommand =
  | {
      type: 'scene.createEntity';
      name?: string;
      parentId?: string | null;
      position?: Vec3Tuple;
      template?:
        | 'empty'
        | 'box'
        | 'sphere'
        | 'cylinder'
        | 'plane'
        | 'pointLight'
        | 'directionalLight'
        | 'camera'
        | 'triggerZone';
      prefab?: string;
      modelAsset?: string;
      /** `.dvfx.json` path. Creates an entity with a `vfxPlayer` at the drop point. */
      vfxAsset?: string;
      scriptPath?: string;
      entity?: Partial<EntityDoc>;
    }
  | { type: 'scene.deleteEntity'; entityId: string }
  | { type: 'scene.duplicateEntity'; entityId: string }
  | {
      type: 'scene.reparentEntity';
      entityId: string;
      newParentId: string | null;
    }
  | { type: 'scene.renameEntity'; entityId: string; name: string }
  | { type: 'scene.setEntityEnabled'; entityId: string; enabled: boolean }
  | { type: 'scene.setEntityMobility'; entityId: string; mobility: EntityMobility }
  | { type: 'scene.setEntityTags'; entityId: string; tags: string[] }
  | {
      type: 'scene.setTransform';
      entityId: string;
      transform: EntityTransformDoc;
      transactionId?: string;
    }
  | {
      type: 'entity.addComponent';
      entityId: string;
      componentType: string;
      props?: Record<string, unknown>;
      script?: string;
    }
  | {
      type: 'entity.removeComponent';
      entityId: string;
      componentIndex: number;
    }
  | {
      type: 'entity.setComponentEnabled';
      entityId: string;
      componentIndex: number;
      enabled: boolean;
    }
  | {
      type: 'entity.setComponentProp';
      entityId: string;
      componentIndex: number;
      propKey: string;
      value: unknown;
      transactionId?: string;
    }
  | {
      type: 'entity.attachScript';
      entityId: string;
      scriptPath: string;
      props?: Record<string, unknown>;
    }
  | {
      type: 'entity.detachScript';
      entityId: string;
      componentIndex?: number;
      scriptPath?: string;
    }
  | {
      type: 'scene.setWorldSettings';
      patch: Partial<WorldSettingsDoc>;
      transactionId?: string;
    }
  | {
      type: 'prefab.unpack';
      entityId: string;
    }
  | (PrefabComponentPropTarget & {
      type: 'prefab.setComponentProp';
      value: unknown;
      transactionId?: string;
    })
  | (PrefabComponentPropTarget & { type: 'prefab.revertComponentProp' })
  | {
      type: 'prefab.revertOverrides';
      entityId: string;
    }
  | {
      type: 'prefab.convertEntityToInstance';
      entityId: string;
      prefabPath: string;
    };

export interface CommandExecutionResult {
  ok: boolean;
  doc: SceneDocument;
  createdEntityId?: string;
  selectedEntityId?: string | null;
  error?: string;
  /** True when only transform changed (fast incremental world sync). */
  transformOnly?: {
    entityId: string;
    transform: EntityTransformDoc;
  };
  /** True when only worldSettings changed (fast incremental sync). */
  worldSettingsOnly?: Partial<WorldSettingsDoc>;
}

function collectDescendantIds(
  entities: readonly EntityDoc[],
  rootId: string,
): Set<string> {
  const result = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of entities) {
      if (e.parentId && result.has(e.parentId) && !result.has(e.id)) {
        result.add(e.id);
        changed = true;
      }
    }
  }
  return result;
}

function buildTemplateEntity(
  entities: readonly EntityDoc[],
  cmd: Extract<SceneCommand, { type: 'scene.createEntity' }>,
): EntityDoc {
  const pos: Vec3Tuple = cmd.position ?? [0, 0, 0];
  const baseTransform = createDefaultTransform();
  baseTransform.position = [pos[0], pos[1], pos[2]];

  if (cmd.prefab) {
    const baseName =
      cmd.name ||
      cmd.prefab
        .split('/')
        .pop()
        ?.replace(/\.dprefab\.json$/i, '') ||
      'PrefabInstance';
    return {
      id: generateUniqueEntityId(entities, baseName),
      name: baseName,
      parentId: cmd.parentId ?? null,
      enabled: true,
      mobility: 'static',
      transform: baseTransform,
      prefab: cmd.prefab,
      components: [],
    };
  }

  if (cmd.modelAsset) {
    const baseName =
      cmd.name ||
      cmd.modelAsset
        .split('/')
        .pop()
        ?.replace(/\.(glb|gltf)$/i, '') ||
      'Model';
    return {
      id: generateUniqueEntityId(entities, baseName),
      name: baseName,
      parentId: cmd.parentId ?? null,
      enabled: true,
      mobility: 'static',
      transform: baseTransform,
      components: [
        {
          type: 'modelMesh',
          enabled: true,
          props: getDefaultComponentProps('modelMesh', {
            asset: cmd.modelAsset,
          }),
        },
      ],
    };
  }

  if (cmd.vfxAsset) {
    const baseName =
      cmd.name ||
      cmd.vfxAsset
        .split('/')
        .pop()
        ?.replace(/\.dvfx\.json$/i, '') ||
      'VFX';
    return {
      id: generateUniqueEntityId(entities, baseName),
      name: baseName,
      parentId: cmd.parentId ?? null,
      enabled: true,
      mobility: 'static',
      transform: baseTransform,
      components: [
        {
          type: 'vfxPlayer',
          enabled: true,
          props: getDefaultComponentProps('vfxPlayer', {
            vfx: cmd.vfxAsset,
          }),
        },
      ],
    };
  }

  const template = cmd.template ?? 'empty';
  let defaultName = 'Entity';
  const components: ComponentDoc[] = [];

  switch (template) {
    case 'box':
      defaultName = 'Box';
      baseTransform.position = [pos[0], pos[1] + 0.5, pos[2]];
      components.push(
        {
          type: 'primitiveMesh',
          enabled: true,
          props: getDefaultComponentProps('primitiveMesh', {
            shape: 'box',
            size: [1, 1, 1],
          }),
        },
        {
          type: 'rigidBody',
          enabled: true,
          props: getDefaultComponentProps('rigidBody', { bodyType: 'fixed' }),
        },
        {
          type: 'collider',
          enabled: true,
          props: getDefaultComponentProps('collider', {
            shape: 'box',
            size: [1, 1, 1],
          }),
        },
      );
      break;
    case 'sphere':
      defaultName = 'Sphere';
      baseTransform.position = [pos[0], pos[1] + 0.5, pos[2]];
      components.push(
        {
          type: 'primitiveMesh',
          enabled: true,
          props: getDefaultComponentProps('primitiveMesh', {
            shape: 'sphere',
            radius: 0.5,
          }),
        },
        {
          type: 'rigidBody',
          enabled: true,
          props: getDefaultComponentProps('rigidBody', { bodyType: 'dynamic' }),
        },
        {
          type: 'collider',
          enabled: true,
          props: getDefaultComponentProps('collider', {
            shape: 'sphere',
            radius: 0.5,
          }),
        },
      );
      break;
    case 'cylinder':
      defaultName = 'Cylinder';
      baseTransform.position = [pos[0], pos[1] + 0.5, pos[2]];
      components.push(
        {
          type: 'primitiveMesh',
          enabled: true,
          props: getDefaultComponentProps('primitiveMesh', {
            shape: 'cylinder',
            radius: 0.4,
            height: 1.0,
          }),
        },
        {
          type: 'rigidBody',
          enabled: true,
          props: getDefaultComponentProps('rigidBody', { bodyType: 'fixed' }),
        },
        {
          type: 'collider',
          enabled: true,
          props: getDefaultComponentProps('collider', {
            shape: 'cylinder',
            radius: 0.4,
            height: 1.0,
          }),
        },
      );
      break;
    case 'plane':
      defaultName = 'Plane';
      components.push({
        type: 'primitiveMesh',
        enabled: true,
        props: getDefaultComponentProps('primitiveMesh', {
          shape: 'plane',
          size: [10, 0.1, 10],
          castShadow: false,
        }),
      });
      break;
    case 'pointLight':
      defaultName = 'Point Light';
      baseTransform.position = [pos[0], pos[1] + 2.5, pos[2]];
      components.push({
        type: 'light',
        enabled: true,
        props: getDefaultComponentProps('light', {
          lightType: 'point',
          intensity: 4.0,
          distance: 15,
          castShadow: false,
        }),
      });
      break;
    case 'directionalLight':
      defaultName = 'Directional Light';
      baseTransform.position = [pos[0] + 10, pos[1] + 18, pos[2] + 8];
      components.push({
        type: 'light',
        enabled: true,
        props: getDefaultComponentProps('light', {
          lightType: 'directional',
          intensity: 2.2,
          castShadow: true,
        }),
      });
      break;
    case 'camera':
      defaultName = 'Camera';
      baseTransform.position = [pos[0], pos[1] + 1.6, pos[2] + 4];
      components.push({
        type: 'camera',
        enabled: true,
        props: getDefaultComponentProps('camera', { isMainCamera: false }),
      });
      break;
    case 'triggerZone':
      defaultName = 'Trigger Zone';
      baseTransform.position = [pos[0], pos[1] + 1.0, pos[2]];
      components.push(
        {
          type: 'rigidBody',
          enabled: true,
          props: getDefaultComponentProps('rigidBody', { bodyType: 'fixed' }),
        },
        {
          type: 'collider',
          enabled: true,
          props: getDefaultComponentProps('collider', {
            shape: 'box',
            size: [2.5, 2.0, 2.5],
            isTrigger: true,
          }),
        },
      );
      break;
    case 'empty':
    default:
      defaultName = 'Empty Entity';
      break;
  }

  if (cmd.scriptPath) {
    components.push({
      type: 'script',
      id: `script_${Date.now().toString(36)}`,
      enabled: true,
      script: cmd.scriptPath,
      props: {},
    });
  }

  const name = cmd.name || cmd.entity?.name || defaultName;
  const id =
    cmd.entity?.id && !entities.some((e) => e.id === cmd.entity?.id)
      ? cmd.entity.id
      : generateUniqueEntityId(entities, name);

  const mobility: EntityMobility =
    cmd.entity?.mobility ??
    (template === 'sphere' || template === 'camera' ? 'movable' : 'static');

  return {
    id,
    name,
    parentId: cmd.entity?.parentId ?? cmd.parentId ?? null,
    enabled: cmd.entity?.enabled ?? true,
    mobility,
    tags: cmd.entity?.tags ? [...cmd.entity.tags] : undefined,
    transform: cmd.entity?.transform
      ? structuredClone(cmd.entity.transform)
      : baseTransform,
    prefab: cmd.entity?.prefab,
    components: cmd.entity?.components
      ? structuredClone(cmd.entity.components)
      : components,
  };
}

/**
 * Pure deterministic reducer applying a SceneCommand onto a SceneDocument.
 * Used identically by UI editors (with Undo/Redo) and by AI MCP tool calls.
 */
export function applySceneCommand(
  currentDoc: SceneDocument,
  cmd: SceneCommand,
  prefabLookup?: PrefabLookup,
  lookupScriptProps?: (path: string) => PropSchemaMap | undefined,
): CommandExecutionResult {
  const doc = cloneSceneDoc(currentDoc);

  switch (cmd.type) {
    case 'scene.createEntity': {
      const entity = buildTemplateEntity(doc.entities, cmd);
      doc.entities.push(entity);
      return {
        ok: true,
        doc,
        createdEntityId: entity.id,
        selectedEntityId: entity.id,
      };
    }

    case 'scene.deleteEntity': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      const removeIds = collectDescendantIds(doc.entities, cmd.entityId);
      doc.entities = doc.entities.filter((e) => !removeIds.has(e.id));
      return { ok: true, doc, selectedEntityId: null };
    }

    case 'scene.duplicateEntity': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      const subtreeIds = collectDescendantIds(doc.entities, cmd.entityId);
      const subtree = doc.entities.filter((e) => subtreeIds.has(e.id));
      const idMap = new Map<string, string>();
      const workingEntities = [...doc.entities];

      const clones: EntityDoc[] = [];
      for (const src of subtree) {
        const cloned = structuredClone(src);
        const newId = generateUniqueEntityId(workingEntities, `${src.id}_copy`);
        idMap.set(src.id, newId);
        cloned.id = newId;
        if (src.id === target.id) {
          cloned.name = `${src.name} Copy`;
          cloned.transform.position[0] += 0.75;
        }
        workingEntities.push(cloned);
        clones.push(cloned);
      }

      for (const c of clones) {
        if (c.parentId && idMap.has(c.parentId)) {
          c.parentId = idMap.get(c.parentId)!;
        }
        doc.entities.push(c);
      }

      const rootCloneId = idMap.get(target.id)!;
      return {
        ok: true,
        doc,
        createdEntityId: rootCloneId,
        selectedEntityId: rootCloneId,
      };
    }

    case 'scene.reparentEntity': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      if (cmd.newParentId !== null) {
        if (cmd.newParentId === cmd.entityId) {
          return { ok: false, doc: currentDoc, error: 'Cannot parent entity to itself' };
        }
        const descendants = collectDescendantIds(doc.entities, cmd.entityId);
        if (descendants.has(cmd.newParentId)) {
          return {
            ok: false,
            doc: currentDoc,
            error: 'Cannot parent entity to one of its own descendants',
          };
        }
        if (!doc.entities.some((e) => e.id === cmd.newParentId)) {
          return {
            ok: false,
            doc: currentDoc,
            error: `Parent entity "${cmd.newParentId}" not found`,
          };
        }
      }
      target.parentId = cmd.newParentId;
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'scene.renameEntity': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      target.name = cmd.name.trim() || target.name;
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'scene.setEntityEnabled': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      target.enabled = cmd.enabled;
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'scene.setEntityMobility': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      if (cmd.mobility !== 'static' && cmd.mobility !== 'movable') {
        return {
          ok: false,
          doc: currentDoc,
          error: `Invalid mobility "${String(cmd.mobility)}"`,
        };
      }
      if (cmd.mobility === 'static') {
        const resolvedRoot =
          target.prefab && prefabLookup
            ? resolveScenePrefabs({ ...doc, entities: [target] }, prefabLookup).entities[0]
            : undefined;
        const hasCc =
          target.components.some(
            (c) => c.enabled !== false && c.type === 'characterController',
          ) ||
          Boolean(
            resolvedRoot?.components.some(
              (c) => c.enabled !== false && c.type === 'characterController',
            ),
          );
        if (hasCc) {
          return {
            ok: false,
            doc: currentDoc,
            error: 'Cannot set static mobility on entity with CharacterController',
          };
        }
      }
      target.mobility = cmd.mobility;
      if (cmd.mobility === 'static') {
        for (const comp of target.components) {
          if (
            comp.type === 'rigidBody' &&
            (comp.props?.bodyType === 'dynamic' || comp.props?.bodyType === 'kinematic')
          ) {
            comp.props = { ...(comp.props ?? {}), bodyType: 'fixed' };
          }
        }
      }
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'scene.setEntityTags': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      target.tags = cmd.tags.map((t) => t.trim()).filter(Boolean);
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'scene.setTransform': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      target.transform = structuredClone(cmd.transform);
      return {
        ok: true,
        doc,
        selectedEntityId: target.id,
        transformOnly: {
          entityId: target.id,
          transform: structuredClone(cmd.transform),
        },
      };
    }

    case 'entity.addComponent': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      const def = getComponentDef(cmd.componentType);
      if (!def) {
        return {
          ok: false,
          doc: currentDoc,
          error: `Unknown component type "${cmd.componentType}"`,
        };
      }
      if (
        !def.allowMultiple &&
        target.components.some((c) => c.type === cmd.componentType)
      ) {
        return {
          ok: false,
          doc: currentDoc,
          error: `Entity "${cmd.entityId}" already has component "${cmd.componentType}"`,
        };
      }
      const comp: ComponentDoc = {
        type: cmd.componentType,
        enabled: true,
        props:
          cmd.componentType === 'script'
            ? { ...(cmd.props ?? {}) }
            : getDefaultComponentProps(cmd.componentType, cmd.props),
      };
      if (def.allowMultiple) {
        comp.id = `${cmd.componentType}_${Date.now().toString(36)}_${target.components.length}`;
      }
      if (cmd.componentType === 'script') comp.script = cmd.script ?? '';
      target.components.push(comp);
      if (
        cmd.componentType === 'characterController' ||
        (cmd.componentType === 'rigidBody' &&
          (comp.props?.bodyType === 'dynamic' || comp.props?.bodyType === 'kinematic'))
      ) {
        target.mobility = 'movable';
      }
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'entity.removeComponent': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      if (
        cmd.componentIndex < 0 ||
        cmd.componentIndex >= target.components.length
      ) {
        return { ok: false, doc: currentDoc, error: 'Component index out of range' };
      }
      target.components.splice(cmd.componentIndex, 1);
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'entity.setComponentEnabled': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      const comp = target?.components[cmd.componentIndex];
      if (!target || !comp) {
        return { ok: false, doc: currentDoc, error: 'Component not found' };
      }
      comp.enabled = cmd.enabled;
      if (
        cmd.enabled &&
        (comp.type === 'characterController' ||
          (comp.type === 'rigidBody' &&
            (comp.props?.bodyType === 'dynamic' || comp.props?.bodyType === 'kinematic')))
      ) {
        target.mobility = 'movable';
      }
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'entity.setComponentProp': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      const comp = target?.components[cmd.componentIndex];
      if (!target || !comp) {
        return { ok: false, doc: currentDoc, error: 'Component not found' };
      }
      if (comp.type === 'script' && cmd.propKey === 'script') {
        comp.script = String(cmd.value ?? '');
      } else {
        comp.props ??= {};
        const springSchema =
          comp.type === 'springArmCamera' ? getComponentDef(comp.type)?.props : undefined;
        const propDef =
          springSchema && Object.hasOwn(springSchema, cmd.propKey)
            ? springSchema[cmd.propKey]
            : undefined;
        const nextValue = propDef
          ? coercePropValue(propDef, cmd.value)
          : structuredClone(cmd.value);
        const companionUpdates =
          comp.type === 'springArmCamera'
            ? computeSpringArmDistanceUpdates(comp.props, cmd.propKey, nextValue)
            : {};
        comp.props[cmd.propKey] = nextValue;
        for (const [key, companionVal] of Object.entries(companionUpdates)) {
          const companionDef =
            springSchema && Object.hasOwn(springSchema, key) ? springSchema[key] : undefined;
          comp.props[key] = companionDef
            ? coercePropValue(companionDef, companionVal)
            : companionVal;
        }
        if (
          comp.type === 'rigidBody' &&
          comp.enabled !== false &&
          cmd.propKey === 'bodyType' &&
          (cmd.value === 'dynamic' || cmd.value === 'kinematic')
        ) {
          target.mobility = 'movable';
        }
      }
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'entity.attachScript': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      const normPath = cmd.scriptPath
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/^assets\//i, '');
      target.components.push({
        type: 'script',
        id: `script_${Date.now().toString(36)}_${target.components.length}`,
        enabled: true,
        script: normPath,
        props: cmd.props ? structuredClone(cmd.props) : {},
      });
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'entity.detachScript': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      if (typeof cmd.componentIndex === 'number') {
        if (
          cmd.componentIndex >= 0 &&
          cmd.componentIndex < target.components.length
        ) {
          target.components.splice(cmd.componentIndex, 1);
          return { ok: true, doc, selectedEntityId: target.id };
        }
      } else if (cmd.scriptPath) {
        const idx = target.components.findIndex(
          (c) => c.type === 'script' && c.script === cmd.scriptPath,
        );
        if (idx >= 0) {
          target.components.splice(idx, 1);
          return { ok: true, doc, selectedEntityId: target.id };
        }
      }
      return { ok: false, doc: currentDoc, error: 'Script component not found' };
    }

    case 'scene.setWorldSettings': {
      if (!doc.worldSettings) {
        return { ok: false, doc: currentDoc, error: 'Document has no worldSettings' };
      }
      doc.worldSettings = {
        ...doc.worldSettings,
        ...cmd.patch,
        lfpStyle: cmd.patch.lfpStyle
          ? {
              ...(doc.worldSettings.lfpStyle ?? {}),
              ...cmd.patch.lfpStyle,
            }
          : doc.worldSettings.lfpStyle,
      };
      return {
        ok: true,
        doc,
        worldSettingsOnly: cmd.patch,
      };
    }

    case 'prefab.unpack': {
      const targetIdx = doc.entities.findIndex((e) => e.id === cmd.entityId);
      if (targetIdx < 0 || !doc.entities[targetIdx].prefab) {
        return { ok: false, doc: currentDoc, error: 'Entity is not a prefab instance' };
      }
      if (!prefabLookup) {
        return { ok: false, doc: currentDoc, error: 'Prefab lookup unavailable' };
      }
      const singleDoc: SceneDocument = {
        version: 1,
        kind: 'scene',
        name: 'unpack_tmp',
        entities: [structuredClone(doc.entities[targetIdx])],
      };
      const { entities: expanded } = resolveScenePrefabs(
        singleDoc,
        prefabLookup,
      );
      const concrete: EntityDoc[] = expanded.map((e) => ({
        id: e.id,
        name: e.name,
        parentId: e.parentId,
        enabled: e.enabled,
        ...(e.mobility ? { mobility: e.mobility } : {}),
        tags: e.tags ? [...e.tags] : undefined,
        transform: structuredClone(e.transform),
        components: structuredClone(e.components),
      }));
      doc.entities.splice(targetIdx, 1, ...concrete);
      return { ok: true, doc, selectedEntityId: concrete[0]?.id ?? null };
    }

    case 'prefab.setComponentProp':
    case 'prefab.revertComponentProp': {
      const instance = doc.entities.find((e) => e.id === cmd.entityId);
      if (!instance?.prefab || !prefabLookup || !prefabLookup(instance.prefab)) {
        return { ok: false, doc: currentDoc, error: 'Prefab instance or source not found' };
      }
      const childId = cmd.childId ?? null;
      const { entities } = resolveScenePrefabs({ ...doc, entities: [instance] }, prefabLookup);
      const resolved = childId === null ? entities[0] : entities.find((e) => e.isPrefabChild && e.sourcePrefabEntityId === childId);
      const components = resolved?.components ?? [];
      const targets = indexPrefabComponentTargets(components);
      const component = targets.get(cmd.componentKey);
      if (!component) {
        return { ok: false, doc: currentDoc, error: 'Inherited component not found' };
      }
      const address = getPrefabComponentKey(component);
      if (components.some((other) => other !== component && getPrefabComponentKey(other) === address) ||
          (childId === null && instance.components.some((local) => getPrefabComponentKey(local) === address))) {
        return { ok: false, doc: currentDoc, error: 'Component is local or does not have a unique prefab address' };
      }
      const schema = component.type === 'script'
        ? (component.script ? lookupScriptProps?.(component.script) : undefined)
        : getComponentDef(component.type)?.props;
      const def = schema && Object.hasOwn(schema, cmd.propKey) ? schema[cmd.propKey] : undefined;
      if (!cmd.propKey || cmd.propKey === '__enabled' || def?.readOnly) {
        return { ok: false, doc: currentDoc, error: 'Property is not editable on a prefab instance' };
      }
      if (cmd.type === 'prefab.revertComponentProp') {
        const keys = Object.keys(getPrefabComponentOverrides(instance, childId) ?? {})
          .filter((key) => targets.get(key) === component);
        if (!revertPrefabOverrideValue(instance, childId, keys, cmd.propKey)) return { ok: true, doc: currentDoc };
      } else {
        if (cmd.value === undefined) {
          return { ok: false, doc: currentDoc, error: 'Property value is required; use revert to remove an override' };
        }
        const current = component.props && Object.hasOwn(component.props, cmd.propKey) ? component.props[cmd.propKey] : undefined;
        const value = def ? coercePropValue(def, cmd.value) : cmd.value;
        const companionUpdates =
          component.type === 'springArmCamera'
            ? computeSpringArmDistanceUpdates(component.props, cmd.propKey, value)
            : {};
        const companionEntries = Object.entries(companionUpdates);
        if (
          arePropValuesEqual(def ? coercePropValue(def, current) : current, value) &&
          companionEntries.length === 0
        ) {
          return { ok: true, doc: currentDoc };
        }
        setPrefabOverrideValue(instance, childId, address, cmd.propKey, value);
        for (const [key, companionVal] of companionEntries) {
          const companionDef = schema && Object.hasOwn(schema, key) ? schema[key] : undefined;
          setPrefabOverrideValue(
            instance,
            childId,
            address,
            key,
            companionDef ? coercePropValue(companionDef, companionVal) : companionVal,
          );
        }
      }
      return { ok: true, doc };
    }

    case 'prefab.revertOverrides': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target || !target.prefab) {
        return { ok: false, doc: currentDoc, error: 'Entity is not a prefab instance' };
      }
      delete target.overrides;
      target.components = [];
      return { ok: true, doc, selectedEntityId: target.id };
    }

    case 'prefab.convertEntityToInstance': {
      const target = doc.entities.find((e) => e.id === cmd.entityId);
      if (!target) {
        return { ok: false, doc: currentDoc, error: `Entity "${cmd.entityId}" not found` };
      }
      const removeChildren = collectDescendantIds(doc.entities, cmd.entityId);
      removeChildren.delete(cmd.entityId);
      doc.entities = doc.entities.filter((e) => !removeChildren.has(e.id));
      target.prefab = cmd.prefabPath;
      target.components = [];
      delete target.overrides;
      return { ok: true, doc, selectedEntityId: target.id };
    }
  }
}

interface HistoryEntry {
  before: SceneDocument;
  after: SceneDocument;
  label: string;
  transactionId?: string;
}

const MAX_UNDO_HISTORY = 100;

/**
 * Per-tab Undo/Redo stack with transaction coalescing for continuous drags
 * (e.g. Gizmo transform drags, SpinBox scrubs).
 */
export class SceneCommandHistory {
  private readonly undoStack: HistoryEntry[] = [];
  private readonly redoStack: HistoryEntry[] = [];

  public finishTransaction(): void {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top) top.transactionId = undefined;
  }

  public record(
    before: SceneDocument,
    after: SceneDocument,
    label: string,
    transactionId?: string,
  ): void {
    this.redoStack.length = 0;
    const top = this.undoStack[this.undoStack.length - 1];
    if (transactionId && top && top.transactionId === transactionId) {
      top.after = cloneSceneDoc(after);
      return;
    }
    this.undoStack.push({
      before: cloneSceneDoc(before),
      after: cloneSceneDoc(after),
      label,
      transactionId,
    });
    if (this.undoStack.length > MAX_UNDO_HISTORY) {
      this.undoStack.shift();
    }
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public undo(): SceneDocument | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push(entry);
    return cloneSceneDoc(entry.before);
  }

  public redo(): SceneDocument | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push(entry);
    return cloneSceneDoc(entry.after);
  }

  /** Rename rebases history too, so Undo cannot restore references to the old asset path. */
  public getDocuments(): SceneDocument[] {
    return [...this.undoStack, ...this.redoStack].flatMap(entry => [entry.before, entry.after]);
  }

  public replaceDocuments(documents: SceneDocument[]): void {
    const entries = [...this.undoStack, ...this.redoStack];
    if (documents.length !== entries.length * 2) throw Error('Invalid history document count');
    entries.forEach((entry, i) => { entry.before = documents[i * 2]; entry.after = documents[i * 2 + 1]; });
  }

  public clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}

export interface ActiveSceneCommandTarget {
  sessionId: string;
  getDoc: () => SceneDocument | null;
  executeCommand: (cmd: SceneCommand) => CommandExecutionResult;
  undo: () => boolean;
  redo: () => boolean;
  save: () => Promise<void>;
}

/**
 * Global hub connecting active editor tabs to external automation (Dojo MCP Bridge).
 */
class DojoCommandHub {
  private readonly targets = new Map<string, ActiveSceneCommandTarget>();
  private activeSessionId: string | null = null;

  public registerTarget(target: ActiveSceneCommandTarget): () => void {
    this.targets.set(target.sessionId, target);
    return () => {
      this.targets.delete(target.sessionId);
      if (this.activeSessionId === target.sessionId) {
        this.activeSessionId = null;
      }
    };
  }

  public setActiveSession(sessionId: string | null): void {
    this.activeSessionId = sessionId;
  }

  public getActiveTarget(): ActiveSceneCommandTarget | null {
    if (this.activeSessionId) {
      const t = this.targets.get(this.activeSessionId);
      if (t) return t;
    }
    for (const t of this.targets.values()) {
      return t;
    }
    return null;
  }

  public listSessionIds(): string[] {
    return Array.from(this.targets.keys());
  }
}

export const dojoCommandHub = new DojoCommandHub();
