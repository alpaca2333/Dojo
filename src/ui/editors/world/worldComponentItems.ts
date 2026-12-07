import { getComponentDef } from '../../../engine/scene/ComponentRegistry';
import type { SceneSessionEntitySummary } from '../../../engine/DojoEngine';
import { getPrefabComponentOverrides, indexPrefabComponentTargets } from '../../../engine/scene/PrefabResolver';
import { getPrefabComponentKey, type ComponentDoc, type EntityDoc } from '../../../engine/scene/SceneTypes';
import { scriptRegistry } from '../../../engine/scripting/ScriptRegistry';

export interface WorldComponentItem {
  key: string;
  component: ComponentDoc;
  /** Null for inherited components, whose structure is owned by the prefab. */
  localIndex: number | null;
  prefabTarget?: {
    entityId: string;
    childId?: string;
    componentKey: string;
  };
  overriddenKeys?: ReadonlySet<string>;
  label: string;
}

export const NO_WORLD_COMPONENTS: readonly WorldComponentItem[] = [];

export function buildWorldComponentItems(
  entity: Pick<SceneSessionEntitySummary, 'components'>,
  resolved: Pick<SceneSessionEntitySummary, 'components' | 'isPrefabChild' | 'sourcePrefabEntityId'> | undefined,
  instance: EntityDoc | undefined,
): WorldComponentItem[] {
  const childId = resolved?.isPrefabChild ? resolved.sourcePrefabEntityId : undefined;
  const components = instance && resolved ? resolved.components : entity.components;
  const localIndices = new Map<string, number>();
  if (instance && childId === undefined) {
    entity.components.forEach((component, index) => {
      const key = getPrefabComponentKey(component);
      if (!localIndices.has(key)) localIndices.set(key, index);
    });
  }

  const overridesByComponent = new Map<ComponentDoc, Set<string>>();
  const patches = instance && getPrefabComponentOverrides(instance, childId ?? null);
  if (patches) {
    const targets = indexPrefabComponentTargets(components);
    for (const [key, patch] of Object.entries(patches)) {
      const component = targets.get(key);
      if (!component) continue;
      const keys = overridesByComponent.get(component) ?? new Set<string>();
      for (const propKey of Object.keys(patch)) keys.add(propKey);
      overridesByComponent.set(component, keys);
    }
  }

  const counts = new Map<string, number>();
  for (const component of components) {
    const key = getPrefabComponentKey(component);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const occurrences = new Map<string, number>();
  return components.map((component, index) => {
    const address = getPrefabComponentKey(component);
    const localIndex = instance ? localIndices.get(address) ?? null : index;
    const prefabTarget = instance && localIndex === null && counts.get(address) === 1
      ? { entityId: instance.id, childId, componentKey: address }
      : undefined;
    const slot = occurrences.get(address) ?? 0;
    occurrences.set(address, slot + 1);
    const key = JSON.stringify([address, slot]);
    const path = component.script ?? '';
    const label = component.type === 'script'
      ? `Script · ${scriptRegistry.getRecord(path)?.definition?.displayName || path.split('/').pop()?.replace(/\.ts$/i, '') || 'Unassigned'}`
      : getComponentDef(component.type)?.label ?? component.type;
    return { key, component, localIndex, label, prefabTarget, overriddenKeys: overridesByComponent.get(component) };
  });
}
