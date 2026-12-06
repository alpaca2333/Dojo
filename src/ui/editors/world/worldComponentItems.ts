import { dojoAssetManager } from '../../../engine/assets/DojoAssetManager';
import { getComponentDef } from '../../../engine/scene/ComponentRegistry';
import { resolveScenePrefabs } from '../../../engine/scene/PrefabResolver';
import { getComponentOverrideKey, type ComponentDoc, type EntityDoc, type SceneKind } from '../../../engine/scene/SceneTypes';
import { scriptRegistry } from '../../../engine/scripting/ScriptRegistry';

export interface WorldComponentItem {
  key: string;
  component: ComponentDoc;
  /** Null for components inherited from the prefab, which are read-only here. */
  localIndex: number | null;
  label: string;
}

export const NO_WORLD_COMPONENTS: readonly WorldComponentItem[] = [];

export function buildWorldComponentItems(entity: EntityDoc, kind: SceneKind): WorldComponentItem[] {
  const localIndices = new Map<string, number>();
  const components = entity.prefab
    ? resolveScenePrefabs(
        { version: 1, kind, name: entity.name, entities: [entity] },
        dojoAssetManager.getCachedPrefabDoc,
      ).entities[0]?.components ?? entity.components
    : entity.components;
  if (components !== entity.components) {
    entity.components.forEach((component, index) => {
      const key = getComponentOverrideKey(component);
      if (!localIndices.has(key)) localIndices.set(key, index);
    });
  }

  const occurrences = new Map<string, number>();
  return components.map((component, index) => {
    const localIndex = components === entity.components
      ? index
      : localIndices.get(getComponentOverrideKey(component)) ?? null;
    const local = localIndex !== null ? entity.components[localIndex] : undefined;
    const identity = local ?? component;
    const base = identity.id ? `${identity.type}:${identity.id}` : getComponentOverrideKey(identity);
    const slot = occurrences.get(base) ?? 0;
    occurrences.set(base, slot + 1);
    const key = JSON.stringify([base, slot]);
    const path = component.script ?? '';
    const label = component.type === 'script'
      ? `Script · ${scriptRegistry.getRecord(path)?.definition?.displayName || path.split('/').pop()?.replace(/\.ts$/i, '') || 'Unassigned'}`
      : getComponentDef(component.type)?.label ?? component.type;
    return { key, component, localIndex, label };
  });
}
