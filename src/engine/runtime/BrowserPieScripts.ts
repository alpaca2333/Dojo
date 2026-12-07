import { dojoConsole } from '../ConsoleStore';
import type { EntityDoc } from '../scene/SceneTypes';
import { scriptRegistry } from '../scripting/ScriptRegistry';
import { getScriptComponentPath, ScriptRunner, type PureScriptEntityRecord } from '../scripting/ScriptRunner';
import { SignalBus } from '../scripting/SignalBus';
import { InputKeyMask, type PieScriptStep, type PieScriptTransform } from './IDojoRuntimeBridge';

// Touch and other synthesized actions have masks but no DOM key events.
const actionKeys: Readonly<Record<string, number | undefined>> = {
  Space: InputKeyMask.Jump,
  ShiftLeft: InputKeyMask.Sprint,
  KeyC: InputKeyMask.Crouch,
  KeyT: InputKeyMask.StrafeToggle,
};

/** One browser script world per Play, destroyed on Stop. Rust owns the scene and physics. */
export class BrowserPieScripts {
  private readonly signals = new SignalBus();
  private readonly entities: PureScriptEntityRecord[] = [];
  private readonly byId = new Map<string, PureScriptEntityRecord>();
  private readonly byTag = new Map<string, PureScriptEntityRecord[]>();
  private readonly dirty = new Set<PureScriptEntityRecord>();
  private readonly keysDown = new Set<string>();
  private readonly keysPressed = new Set<string>();
  private readonly moveAxis = { x: 0, y: 0 };
  private readonly runner: ScriptRunner;
  private elapsed = 0;
  private downMask = 0;
  private pressedMask = 0;
  private disposed = false;
  private started = false;

  constructor(
    docs: readonly EntityDoc[],
    private readonly writeTransforms: (changes: PieScriptTransform[]) => void,
  ) {
    for (const doc of docs) {
      const entity: PureScriptEntityRecord = {
        id: doc.id,
        name: doc.name,
        parentId: doc.parentId,
        enabled: doc.enabled !== false,
        tags: doc.tags ?? [],
        components: doc.components,
        position: [...doc.transform.position],
        rotationDeg: [...doc.transform.rotation],
        scale: [...doc.transform.scale],
        signals: new SignalBus(),
        onTransformMutated: () => this.dirty.add(entity),
      };
      this.entities.push(entity);
      this.byId.set(entity.id, entity);
      for (const tag of entity.tags) {
        const matches = this.byTag.get(tag);
        if (matches) matches.push(entity);
        else this.byTag.set(tag, [entity]);
      }
    }
    const host = this;
    this.runner = new ScriptRunner({
      get elapsedTime() { return host.elapsed; },
      signals: this.signals,
      getEntity: (id) => id == null ? undefined : this.byId.get(id),
      getEntities: () => this.entities,
      findEntitiesByTag: (tag) => this.byTag.get(tag) ?? [],
      spawn: () => null,
    }, {
      isKeyDown: (code) => this.keysDown.has(code) || !!(this.downMask & (actionKeys[code] ?? 0)),
      wasKeyPressed: (code) => this.keysPressed.has(code) || !!(this.pressedMask & (actionKeys[code] ?? 0)),
      getMoveAxis: () => this.moveAxis,
    });
  }

  public async start(): Promise<void> {
    const paths = new Set<string>();
    for (const entity of this.entities) {
      for (const comp of entity.components) {
        if (comp.type !== 'script' || comp.enabled === false) continue;
        const path = getScriptComponentPath(comp);
        if (path) paths.add(path);
      }
    }
    if (paths.size) await scriptRegistry.preloadAll([...paths]);
    if (this.disposed || this.started) return;
    for (const entity of this.entities) {
      this.runner.mountEntityScripts(entity, (path) => scriptRegistry.getCached(path), false);
    }
    this.started = true;
    this.runner.startAll();
    this.flushTransforms();
  }

  public step(event: PieScriptStep): void {
    if (!this.started || this.disposed) return;
    this.elapsed = event.elapsedTime;
    this.moveAxis.x = event.moveAxisX;
    this.moveAxis.y = event.moveAxisY;
    this.downMask = event.keysDownMask;
    this.pressedMask = event.keysPressedMask;
    if (event.player) {
      const player = this.byId.get(event.player.entityId);
      if (player) {
        const { position, rotation, scale } = event.player.transform;
        player.position = position;
        player.rotationDeg = rotation;
        player.scale = scale;
      }
    }
    for (const trigger of event.triggers) {
      const entity = this.byId.get(trigger.triggerEntityId);
      if (!entity?.enabled) continue;
      const other = this.byId.get(trigger.otherEntityId);
      try {
        entity.signals.emit(trigger.entered ? 'onTriggerEnter' : 'onTriggerExit', {
          otherEntityId: trigger.otherEntityId,
          otherEntity: other ? this.runner.wrapEntity(other) : undefined,
        });
      } catch (error) {
        dojoConsole.error('script-runtime', 'BrowserPieScripts', String(error), { entityId: entity.id });
      }
    }
    this.runner.fixedUpdate(event.dt);
    this.runner.update(event.dt);
    this.keysPressed.clear();
    this.flushTransforms();
  }

  public setKey(code: string, down: boolean): void {
    if (down) {
      if (!this.keysDown.has(code)) this.keysPressed.add(code);
      this.keysDown.add(code);
    } else {
      this.keysDown.delete(code);
    }
  }

  public clearKeys(): void {
    this.keysDown.clear();
    this.keysPressed.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.runner.dispose();
    this.signals.clear();
    for (const entity of this.entities) entity.signals.clear();
    this.entities.length = 0;
    this.byId.clear();
    this.byTag.clear();
    this.dirty.clear();
    this.clearKeys();
  }

  private flushTransforms(): void {
    if (!this.dirty.size) return;
    this.writeTransforms(Array.from(this.dirty, (e) => ({
      entityId: e.id,
      transform: { position: e.position, rotation: e.rotationDeg, scale: e.scale },
    })));
    this.dirty.clear();
  }
}
