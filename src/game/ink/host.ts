import { ScriptRunner, type PureScriptEntityRecord } from '../../engine/scripting/ScriptRunner';
import { SignalBus } from '../../engine/scripting/SignalBus';
import { isScriptDefinition, type ScriptInputAPI } from '../../engine/scripting/sdk';
import { normalizeSceneDoc } from '../../engine/scene/SceneTypes';
import controller from '../../../assets/scripts/EmberCrossing';
import prefab from '../../../assets/prefabs/EmberCrossing.dprefab.json';
import type { Run } from './combat';

// A fresh Dojo script world owns every attempt, including pending inputs and cues.
export function mount(input: ScriptInputAPI, sound: (name: string) => void = () => {}) {
  const doc = normalizeSceneDoc(prefab, 'prefab');
  const entities = doc.entities.map<PureScriptEntityRecord>((e) => ({
    id: e.id,
    name: e.name,
    parentId: e.parentId,
    enabled: e.enabled !== false,
    tags: e.tags ?? [],
    components: e.components,
    position: e.transform.position,
    rotationDeg: e.transform.rotation,
    scale: e.transform.scale,
    signals: new SignalBus(),
  }));
  let elapsed = 0;
  const runner = new ScriptRunner(
    {
      get elapsedTime() {
        return elapsed;
      },
      signals: new SignalBus(),
      getEntity: (id) => entities.find((e) => e.id === id),
      getEntities: () => entities,
      findEntitiesByTag: (tag) => entities.filter((e) => e.tags.includes(tag)),
      spawn: () => null,
    },
    input,
  );
  for (const entity of entities) {
    entity.signals.on('sound', sound);
    runner.mountEntityScripts(
      entity,
      (path) => {
        const definition: unknown = path === 'scripts/EmberCrossing.ts' ? controller : null;
        return isScriptDefinition(definition) ? definition : null;
      },
      false,
    );
  }
  runner.startAll();
  const script = runner.getEntityScripts('ferry')[0];
  if (!script || script.faulted) throw new Error(script?.faultMessage ?? 'Missing encounter script');
  return {
    run: script.state.run as Run,
    step(dt: number) {
      elapsed += dt;
      runner.fixedUpdate(dt);
      if (script.faulted) throw new Error(script.faultMessage);
    },
    dispose() {
      runner.dispose();
      for (const entity of entities) entity.signals.clear();
    },
  };
}
