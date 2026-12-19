import { AnimQuat } from '../anim/AnimMath';
import { dojoConsole } from '../ConsoleStore';
import { EMPTY_SCRIPT_DATA_API } from '../data/ScriptDataStore';
import { buildDefaultProps, PropSchemaMap } from '../scene/PropSchema';
import type { ComponentDoc, EntityMobility, EntityTransformDoc } from '../scene/SceneTypes';
import { SignalBus, type SignalListener } from './SignalBus';
import {
  DamageTextStylePatch,
  ScriptContext,
  ScriptDataApi,
  ScriptDefinition,
  ScriptDynamicModelOptions,
  ScriptDynamicSphereOptions,
  ScriptEntityAnimApi,
  ScriptEntityApi,
  ScriptInputAPI,
  ScriptPhysicsApi,
  ScriptPlayActionOptions,
  ScriptPlayerActionApi,
  ScriptPlayerHudApi,
  ScriptQuat,
  ScriptSurfaceFieldApi,
  ScriptTransformApi,
  ScriptVec3,
  ScriptVfxApi,
  ScriptWorldApi,
  SignalSchemaMap,
  VfxHandle,
  VfxSpawnOptions,
} from './sdk';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export interface PureScriptEntityRecord {
  readonly id: string;
  name: string;
  readonly parentId: string | null;
  enabled: boolean;
  readonly mobility: EntityMobility;
  readonly tags: readonly string[];
  readonly components: readonly ComponentDoc[];
  position: [number, number, number];
  rotationDeg: [number, number, number];
  scale: [number, number, number];
  readonly signals: SignalBus;
  onTransformMutated?: (field: 'position' | 'rotation' | 'scale') => void;
  onEnabledMutated?: () => void;
}

export interface PureScriptWorldHost {
  readonly elapsedTime: number;
  readonly signals: SignalBus;
  readonly vfx?: ScriptVfxApi;
  readonly physics?: ScriptPhysicsApi | null;
  readonly data?: ScriptDataApi;
  playCameraShake?(rowName: string, options?: { strengthScale?: number; id?: string; loop?: boolean }): void;
  stopCameraShake?(id: string): void;
  readonly actions?: ScriptPlayerActionApi;
  readonly anim?: ScriptEntityAnimApi;
  readonly hud?: ScriptPlayerHudApi;
  readonly ui?: import('./sdk').ScriptUiApi;
  readonly surfaceField?: ScriptSurfaceFieldApi;
  readonly setHealthBar?: ScriptWorldApi['setHealthBar'];
  spawnDamageNumber?(
    value: number,
    x: number,
    y: number,
    z: number,
    colorRgba?: number,
    outlineRgba?: number,
    scale?: number,
    flags?: number,
    durationSec?: number,
  ): void;
  setDamageTextStyle?(patch: DamageTextStylePatch): void;
  setMeshOverlay?(entityId: string, selection: import('../assets/MeshOverlay').MeshOverlayOverride): void;
  setMeshOverlayParams?(entityId: string, params: import('./sdk').ScriptMeshOverlayParams): void;
  setEntityPresentation?(entityId: string, options: { visible: boolean; physicsEnabled: boolean }): void;
  getEntity(entityId: string | null | undefined): PureScriptEntityRecord | undefined;
  getEntities(): readonly PureScriptEntityRecord[];
  findEntitiesByTag(tag: string): PureScriptEntityRecord[];
  spawn(
    prefabPath: string,
    transform?: Partial<EntityTransformDoc>,
    name?: string,
  ): PureScriptEntityRecord | null;
}

export interface ScriptInstance {
  readonly entityId: string;
  readonly entity: PureScriptEntityRecord;
  readonly scriptPath: string;
  readonly definition: ScriptDefinition<
    PropSchemaMap,
    SignalSchemaMap,
    Record<string, unknown>
  >;
  readonly props: Record<string, unknown>;
  readonly state: Record<string, unknown>;
  readonly context: ScriptContext<
    PropSchemaMap,
    SignalSchemaMap,
    Record<string, unknown>
  >;
  started: boolean;
  faulted: boolean;
  faultMessage?: string;
}

export type ScriptResolver = (
  scriptPath: string,
) => ScriptDefinition<
  PropSchemaMap,
  SignalSchemaMap,
  Record<string, unknown>
> | null;

export function getScriptComponentPath(comp: ComponentDoc): string {
  return comp.script || (typeof comp.props?.script === 'string' ? comp.props.script : '');
}

function extractLineFromError(err: unknown): number | undefined {
  if (!(err instanceof Error) || !err.stack) return undefined;
  const match = err.stack.match(/:(\d+):\d+/);
  return match ? Number(match[1]) : undefined;
}

function eulerDegToQuat(deg: readonly [number, number, number]): ScriptQuat {
  const rx = deg[0] * DEG2RAD * 0.5;
  const ry = deg[1] * DEG2RAD * 0.5;
  const rz = deg[2] * DEG2RAD * 0.5;
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  // XYZ intrinsic Euler (matches Three.js / Dojo scene doc convention)
  const q = new AnimQuat(
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ).normalize();
  return { x: q.x, y: q.y, z: q.z, w: q.w };
}

function mulQuat(a: ScriptQuat, b: ScriptQuat): ScriptQuat {
  const x = a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y;
  const y = a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x;
  const z = a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w;
  const w = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z;
  const len = Math.hypot(x, y, z, w) || 1;
  return { x: x / len, y: y / len, z: z / len, w: w / len };
}

function rotateVecByQuat(q: ScriptQuat, v: ScriptVec3): ScriptVec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

function computeWorldPose(
  entity: PureScriptEntityRecord,
  resolveEntity?: (entityId: string | null | undefined) => PureScriptEntityRecord | undefined,
): { pos: ScriptVec3; quat: ScriptQuat } {
  let pos: ScriptVec3 = {
    x: entity.position[0],
    y: entity.position[1],
    z: entity.position[2],
  };
  let quat = eulerDegToQuat(entity.rotationDeg);
  if (!resolveEntity) return { pos, quat };
  let cur: PureScriptEntityRecord | undefined = entity;
  for (let depth = 0; depth < 32 && cur?.parentId; depth += 1) {
    const parent = resolveEntity(cur.parentId);
    if (!parent) break;
    const pq = eulerDegToQuat(parent.rotationDeg);
    const scaled: ScriptVec3 = {
      x: pos.x * parent.scale[0],
      y: pos.y * parent.scale[1],
      z: pos.z * parent.scale[2],
    };
    const rotated = rotateVecByQuat(pq, scaled);
    pos = {
      x: parent.position[0] + rotated.x,
      y: parent.position[1] + rotated.y,
      z: parent.position[2] + rotated.z,
    };
    quat = mulQuat(pq, quat);
    cur = parent;
  }
  return { pos, quat };
}

function createNoopVfxHandle(id: number, assetPath: string): VfxHandle {
  return {
    id,
    assetPath,
    isAlive: false,
    setParam() {},
    setIntensity() {},
    setScale() {},
    setPosition() {},
    setRotationDeg() {},
    stop() {},
    dispose() {},
  };
}

/**
 * Creates a backend-agnostic sealed `ScriptEntityApi` view over a pure-TS entity snapshot.
 * Zero Three.js dependencies.
 */
function createSealedEntityApi(
  entity: PureScriptEntityRecord,
  resolveEntity?: (entityId: string | null | undefined) => PureScriptEntityRecord | undefined,
): ScriptEntityApi {
  let warnedStatic = false;
  const checkMovable = (opName: string): boolean => {
    if (entity.mobility === 'movable') return true;
    if (!warnedStatic) {
      warnedStatic = true;
      dojoConsole.warn(
        'script-runtime',
        'ScriptRunner',
        `Ignored ${opName} on static entity "${entity.id}". Set entity mobility to Movable to move it in Play Mode.`,
        { entityId: entity.id },
      );
    }
    return false;
  };
  const notifyMutated = (field: 'position' | 'rotation' | 'scale') =>
    entity.onTransformMutated?.(field);

  const posView: ScriptVec3 = {
    get x() {
      return entity.position[0];
    },
    get y() {
      return entity.position[1];
    },
    get z() {
      return entity.position[2];
    },
  };

  const quatView: ScriptQuat = {
    get x() {
      return eulerDegToQuat(entity.rotationDeg).x;
    },
    get y() {
      return eulerDegToQuat(entity.rotationDeg).y;
    },
    get z() {
      return eulerDegToQuat(entity.rotationDeg).z;
    },
    get w() {
      return eulerDegToQuat(entity.rotationDeg).w;
    },
  };

  const scaleView: ScriptVec3 = {
    get x() {
      return entity.scale[0];
    },
    get y() {
      return entity.scale[1];
    },
    get z() {
      return entity.scale[2];
    },
  };

  const transformView: ScriptTransformApi = {
    position: posView,
    quaternion: quatView,
    scale: scaleView,
    setPosition(x: number, y: number, z: number) {
      if (!checkMovable('setPosition')) return;
      if (x === entity.position[0] && y === entity.position[1] && z === entity.position[2]) return;
      entity.position[0] = x;
      entity.position[1] = y;
      entity.position[2] = z;
      notifyMutated('position');
    },
    setPositionY(y: number) {
      if (!checkMovable('setPositionY')) return;
      if (y === entity.position[1]) return;
      entity.position[1] = y;
      notifyMutated('position');
    },
    translate(dx: number, dy: number, dz: number) {
      if (!checkMovable('translate')) return;
      if (dx === 0 && dy === 0 && dz === 0) return;
      entity.position[0] += dx;
      entity.position[1] += dy;
      entity.position[2] += dz;
      notifyMutated('position');
    },
    setRotationDeg(x: number, y: number, z: number) {
      if (!checkMovable('setRotationDeg')) return;
      if (x === entity.rotationDeg[0] && y === entity.rotationDeg[1] && z === entity.rotationDeg[2]) return;
      entity.rotationDeg[0] = x;
      entity.rotationDeg[1] = y;
      entity.rotationDeg[2] = z;
      notifyMutated('rotation');
    },
    rotateY(rad: number) {
      if (!checkMovable('rotateY')) return;
      if (rad === 0) return;
      entity.rotationDeg[1] += rad * RAD2DEG;
      notifyMutated('rotation');
    },
    setScale(x: number, y: number, z: number) {
      if (!checkMovable('setScale')) return;
      if (x === entity.scale[0] && y === entity.scale[1] && z === entity.scale[2]) return;
      entity.scale[0] = x;
      entity.scale[1] = y;
      entity.scale[2] = z;
      notifyMutated('scale');
    },
    getWorldPosition(): ScriptVec3 {
      return computeWorldPose(entity, resolveEntity).pos;
    },
    getWorldQuaternion(): ScriptQuat {
      return computeWorldPose(entity, resolveEntity).quat;
    },
    toDoc(): EntityTransformDoc {
      return {
        position: [entity.position[0], entity.position[1], entity.position[2]],
        rotation: [entity.rotationDeg[0], entity.rotationDeg[1], entity.rotationDeg[2]],
        scale: [entity.scale[0], entity.scale[1], entity.scale[2]],
      };
    },
  };

  return {
    get id() {
      return entity.id;
    },
    get name() {
      return entity.name;
    },
    set name(value: string) {
      entity.name = value;
    },
    get parentId() {
      return entity.parentId;
    },
    get enabled() {
      return entity.enabled;
    },
    get mobility() {
      return entity.mobility;
    },
    get tags() {
      return entity.tags;
    },
    transform: transformView,
    get components() {
      return entity.components;
    },
    getComponent(type: string) {
      return entity.components.find((c) => c.type === type && c.enabled !== false);
    },
    getComponents(type: string) {
      return entity.components.filter((c) => c.type === type && c.enabled !== false);
    },
    hasTag(tag: string) {
      return entity.tags.includes(tag);
    },
    setEnabled(enabled: boolean) {
      const next = Boolean(enabled);
      if (entity.enabled === next) return;
      entity.enabled = next;
      entity.onEnabledMutated?.();
    },
    on<T = unknown>(signalName: string, listener: SignalListener<T>) {
      return entity.signals.on(signalName, listener);
    },
    off<T = unknown>(signalName: string, listener: SignalListener<T>) {
      entity.signals.off(signalName, listener);
    },
    emit<T = unknown>(signalName: string, payload?: T) {
      entity.signals.emit(signalName, payload);
    },
  };
}

/**
 * Pure-TS isolated script execution host operating on plain entity snapshots & mutation callbacks.
 * Zero Three.js dependencies.
 */
export class ScriptRunner {
  private readonly inputApi: ScriptInputAPI;
  private readonly worldHost: PureScriptWorldHost;
  private readonly worldApi: ScriptWorldApi;
  private readonly entityApiCache = new WeakMap<PureScriptEntityRecord, ScriptEntityApi>();
  private readonly instances: ScriptInstance[] = [];
  private readonly fixedUpdaters: ScriptInstance[] = [];
  private readonly updaters: ScriptInstance[] = [];
  private readonly byEntity = new Map<string, ScriptInstance[]>();
  private nextFallbackVfxId = 1;
  private nextFallbackActionId = 1;

  constructor(world: PureScriptWorldHost, inputApi: ScriptInputAPI) {
    this.worldHost = world;
    this.inputApi = {
      isKeyDown: (code) => inputApi.isKeyDown(code),
      wasKeyPressed: (code) => inputApi.wasKeyPressed(code),
      getMoveAxis: () => inputApi.getMoveAxis(),
      getAimWorldPosition: () => inputApi.getAimWorldPosition?.() ?? null,
      getCameraYaw: () => inputApi.getCameraYaw?.() ?? Math.PI,
    };
    this.worldApi = this.createSealedWorldApi(world);
  }

  public wrapEntity(entity: PureScriptEntityRecord): ScriptEntityApi {
    let api = this.entityApiCache.get(entity);
    if (!api) {
      api = createSealedEntityApi(entity, (id) => this.worldHost.getEntity(id));
      this.entityApiCache.set(entity, api);
    }
    return api;
  }

  private createSealedWorldApi(world: PureScriptWorldHost): ScriptWorldApi {
    const self = this;

    const fallbackVfxApi: ScriptVfxApi = {
      activeCount: 0,
      spawn(assetPath: string, _options?: VfxSpawnOptions) {
        return createNoopVfxHandle(self.nextFallbackVfxId++, assetPath);
      },
    };

    const fallbackActionsApi: ScriptPlayerActionApi = {
      play(_options: ScriptPlayActionOptions) {
        return self.nextFallbackActionId++;
      },
      stop() {},
      setPlayRate() {},
      setRootMotion() {},
      getStatus() {
        return null;
      },
      startCustomMove() {},
      setSpaceJumpEnabled() {},
      applyEntityImpulse() {},
      preloadModel() {},
      spawnDynamicSphere(_options: ScriptDynamicSphereOptions) {
        return null;
      },
      spawnDynamicModel(_options: ScriptDynamicModelOptions) {
        return null;
      },
      destroyDynamicEntity() {},
      setTimeScale() {},
    };

    const fallbackAnimApi: ScriptEntityAnimApi = {
      play() {
        return self.nextFallbackActionId++;
      },
      stop() {},
      setPlayRate() {},
      getBoneWorldPosition() {
        return null;
      },
      getBoneWorldPose() {
        return null;
      },
    };

    return {
      get elapsedTime() {
        return world.elapsedTime;
      },
      signals: world.signals,
      get vfx() {
        return world.vfx ?? fallbackVfxApi;
      },
      get physics() {
        return world.physics ?? null;
      },
      get data() {
        return world.data ?? EMPTY_SCRIPT_DATA_API;
      },
      playCameraShake: (rowName, options) => world.playCameraShake?.(rowName, options),
      stopCameraShake: (id) => world.stopCameraShake?.(id),
      setHealthBar: world.setHealthBar,
      spawnDamageNumber: (
        value,
        x,
        y,
        z,
        colorRgba = 0,
        outlineRgba = 0,
        scale = 1,
        flags = 0,
        durationSec = 0,
      ) => {
        world.spawnDamageNumber?.(
          value,
          x,
          y,
          z,
          colorRgba,
          outlineRgba,
          scale,
          flags,
          durationSec,
        );
      },
      setDamageTextStyle: (patch) => {
        world.setDamageTextStyle?.(patch);
      },
      setMeshOverlay: (entity, selection) => world.setMeshOverlay?.(entity.id, selection),
      setMeshOverlayParams: (entity, params) => world.setMeshOverlayParams?.(entity.id, params),
      setEntityPresentation: (entityId, options) => world.setEntityPresentation?.(entityId, options),
      get actions() {
        return world.actions ?? fallbackActionsApi;
      },
      get anim() {
        return world.anim ?? fallbackAnimApi;
      },
      get hud() {
        return world.hud;
      },
      get ui() {
        return world.ui;
      },
      get surfaceField() {
        return world.surfaceField;
      },
      getEntity(entityId: string | null | undefined) {
        const ent = world.getEntity(entityId);
        return ent ? self.wrapEntity(ent) : undefined;
      },
      getEntities() {
        return world.getEntities().map((e) => self.wrapEntity(e));
      },
      findEntitiesByTag(tag: string) {
        return world.findEntitiesByTag(tag).map((e) => self.wrapEntity(e));
      },
      spawn(prefabPath, transform, name) {
        const spawned = world.spawn(prefabPath, transform, name);
        return spawned ? self.wrapEntity(spawned) : null;
      },
    };
  }

  public mountEntityScripts(
    entity: PureScriptEntityRecord,
    resolveScript: ScriptResolver,
    isEditMode: boolean,
  ): void {
    const scriptComps = entity.components.filter(
      (c) => c.type === 'script' && c.enabled !== false,
    );
    for (const comp of scriptComps) {
      const scriptPath = getScriptComponentPath(comp);
      const def = scriptPath ? resolveScript(scriptPath) : null;
      if (!def) {
        dojoConsole.log(
          isEditMode ? 'warn' : 'error',
          'script-load',
          'ScriptRunner',
          scriptPath
            ? `Skipped script "${scriptPath}" on entity "${entity.id}": definition unavailable.`
            : `Skipped an unassigned script component on entity "${entity.id}".`,
          {
            code: 'SCRIPT_MOUNT_SKIPPED',
            scriptPath: scriptPath || undefined,
            entityId: entity.id,
          },
        );
        continue;
      }

      if (isEditMode && !def.runInEditor) {
        continue;
      }

      const props = buildDefaultProps(def.props, comp.props);
      let state: Record<string, unknown> = {};
      if (def.state) {
        try {
          state = def.state() ?? {};
        } catch (err) {
          this.reportFault(entity.id, scriptPath, 'state()', err);
          continue;
        }
      }

      const logApi = {
        info: (message: string) =>
          dojoConsole.info('script-runtime', scriptPath, message, {
            scriptPath,
            entityId: entity.id,
          }),
        warn: (message: string) =>
          dojoConsole.warn('script-runtime', scriptPath, message, {
            scriptPath,
            entityId: entity.id,
          }),
        error: (message: string) =>
          dojoConsole.error('script-runtime', scriptPath, message, {
            scriptPath,
            entityId: entity.id,
          }),
      };

      const entityApi = this.wrapEntity(entity);

      const context: ScriptContext<
        PropSchemaMap,
        SignalSchemaMap,
        Record<string, unknown>
      > = {
        entity: entityApi,
        world: this.worldApi,
        props: Object.freeze(props),
        state,
        input: this.inputApi,
        log: logApi,
        emit: (signalName: string, payload?: unknown) => {
          entity.signals.emit(signalName, payload);
        },
      };

      const inst: ScriptInstance = {
        entityId: entity.id,
        entity,
        scriptPath,
        definition: def,
        props,
        state,
        context,
        started: false,
        faulted: false,
      };

      this.instances.push(inst);
      if (def.onFixedUpdate) this.fixedUpdaters.push(inst);
      if (def.onUpdate) this.updaters.push(inst);

      let list = this.byEntity.get(entity.id);
      if (!list) {
        list = [];
        this.byEntity.set(entity.id, list);
      }
      list.push(inst);
    }
  }

  public startAll(): void {
    for (let i = 0; i < this.instances.length; i++) {
      const inst = this.instances[i];
      if (inst.started || inst.faulted || !inst.entity.enabled) continue;
      inst.started = true;
      if (!inst.definition.onStart) continue;
      try {
        inst.definition.onStart(inst.context);
      } catch (err) {
        inst.faulted = true;
        inst.faultMessage = err instanceof Error ? err.message : String(err);
        this.reportFault(inst.entityId, inst.scriptPath, 'onStart', err);
      }
    }
  }

  public fixedUpdate(dt: number): void {
    if (dt <= 0) return;
    for (let i = 0; i < this.fixedUpdaters.length; i++) {
      const inst = this.fixedUpdaters[i];
      if (inst.faulted || !inst.entity.enabled) continue;
      if (!inst.started) {
        inst.started = true;
        if (inst.definition.onStart) {
          try {
            inst.definition.onStart(inst.context);
          } catch (err) {
            inst.faulted = true;
            inst.faultMessage =
              err instanceof Error ? err.message : String(err);
            this.reportFault(inst.entityId, inst.scriptPath, 'onStart', err);
            continue;
          }
        }
      }
      try {
        inst.definition.onFixedUpdate!(inst.context, dt);
      } catch (err) {
        inst.faulted = true;
        inst.faultMessage = err instanceof Error ? err.message : String(err);
        this.reportFault(inst.entityId, inst.scriptPath, 'onFixedUpdate', err);
      }
    }
  }

  public update(dt: number): void {
    if (dt <= 0) return;
    for (let i = 0; i < this.updaters.length; i++) {
      const inst = this.updaters[i];
      if (inst.faulted || !inst.entity.enabled) continue;
      if (!inst.started) {
        inst.started = true;
        if (inst.definition.onStart) {
          try {
            inst.definition.onStart(inst.context);
          } catch (err) {
            inst.faulted = true;
            inst.faultMessage =
              err instanceof Error ? err.message : String(err);
            this.reportFault(inst.entityId, inst.scriptPath, 'onStart', err);
            continue;
          }
        }
      }
      try {
        inst.definition.onUpdate!(inst.context, dt);
      } catch (err) {
        inst.faulted = true;
        inst.faultMessage = err instanceof Error ? err.message : String(err);
        this.reportFault(inst.entityId, inst.scriptPath, 'onUpdate', err);
      }
    }
  }

  public getEntityScripts(entityId: string): readonly ScriptInstance[] {
    return this.byEntity.get(entityId) ?? [];
  }

  public getAllInstances(): readonly ScriptInstance[] {
    return this.instances;
  }

  public dispose(): void {
    for (let i = 0; i < this.instances.length; i++) {
      const inst = this.instances[i];
      if (inst.started && !inst.faulted && inst.definition.onDestroy) {
        try {
          inst.definition.onDestroy(inst.context);
        } catch (err) {
          this.reportFault(inst.entityId, inst.scriptPath, 'onDestroy', err);
        }
      }
    }
    this.instances.length = 0;
    this.fixedUpdaters.length = 0;
    this.updaters.length = 0;
    this.byEntity.clear();
  }

  private reportFault(
    entityId: string,
    scriptPath: string,
    hook: string,
    err: unknown,
  ): void {
    const msg = err instanceof Error ? err.message : String(err);
    dojoConsole.error(
      'script-runtime',
      'ScriptRunner',
      `[${entityId}] ${scriptPath} (${hook}) faulted: ${msg}`,
      {
        code: 'SCRIPT_HOOK_FAILED',
        scriptPath,
        entityId,
        line: extractLineFromError(err),
        stack: err instanceof Error ? err.stack : undefined,
      },
    );
  }
}
