import { decodeDanim } from '../anim/DanimFormat';
import { dojoAssetManager } from '../assets/DojoAssetManager';
import { dojoConsole } from '../ConsoleStore';
import { ScriptDataStore } from '../data/ScriptDataStore';
import { resolveEntityMobilities, type EntityDoc } from '../scene/SceneTypes';
import type {
  ScriptDynamicSphereOptions,
  ScriptEntityAnimApi,
  ScriptEntityAnimPlayOptions,
  ScriptOverlapHit,
  ScriptPhysicsApi,
  ScriptPhysicsQueryFilter,
  ScriptPlayActionOptions,
  ScriptPlayerActionApi,
  ScriptPlayerActionStatus,
  ScriptQuat,
  ScriptQueryShape,
  ScriptRaycastHit,
  ScriptShapeHit,
  ScriptVec3,
  ScriptVfxApi,
  VfxHandle,
  VfxSpawnOptions,
} from '../scripting/sdk';
import { scriptRegistry } from '../scripting/ScriptRegistry';
import { getScriptComponentPath, ScriptRunner, type PureScriptEntityRecord } from '../scripting/ScriptRunner';
import { SignalBus } from '../scripting/SignalBus';
import {
  InputKeyMask,
  type PhysicsQueryFilterDoc,
  type PhysicsQueryRequest,
  type PhysicsQueryResponse,
  type PieScriptEnabledChange,
  type PieScriptStep,
  type PieScriptTransform,
  type RuntimeCommand,
  type RuntimeEvent,
} from './RuntimeProtocol';
import { normalizeAssetRelPath } from './WasmAssetBridge';
import type { WasmRuntimeKernel } from './WasmRuntimeKernel';

// Touch and other synthesized actions have masks but no DOM key events.
const actionKeys: Readonly<Record<string, number | undefined>> = {
  Space: InputKeyMask.Jump,
  ShiftLeft: InputKeyMask.Sprint,
  KeyC: InputKeyMask.Crouch,
  KeyT: InputKeyMask.StrafeToggle,
};

function normalizeFilter(filter?: ScriptPhysicsQueryFilter): PhysicsQueryFilterDoc | undefined {
  if (!filter) return undefined;
  return {
    excludeEntityIds: filter.excludeEntityIds ? [...filter.excludeEntityIds] : undefined,
    includeEntityIds: filter.includeEntityIds ? [...filter.includeEntityIds] : undefined,
    requiredTags: filter.requiredTags ? [...filter.requiredTags] : undefined,
    anyTags: filter.anyTags ? [...filter.anyTags] : undefined,
    excludeTags: filter.excludeTags ? [...filter.excludeTags] : undefined,
    channels: filter.channels ? [...filter.channels] : undefined,
    includeTriggers: filter.includeTriggers,
    includeSolid: filter.includeSolid,
    includeStatic: filter.includeStatic !== false,
    includeMovable: filter.includeMovable !== false,
    maxHits: filter.maxHits,
  };
}

function buildBrowserPhysicsApi(
  queryFn: (req: PhysicsQueryRequest) => PhysicsQueryResponse,
): ScriptPhysicsApi {
  return {
    raycast(origin, direction, maxDistance = 100, filter): ScriptRaycastHit | null {
      const res = queryFn({
        op: 'raycast',
        origin: { x: origin.x, y: origin.y, z: origin.z },
        direction: { x: direction.x, y: direction.y, z: direction.z },
        maxDistance,
        filter: normalizeFilter(filter),
      });
      return res.hits[0] ?? null;
    },
    raycastAll(origin, direction, maxDistance = 100, filter): ScriptRaycastHit[] {
      return queryFn({
        op: 'raycastAll',
        origin: { x: origin.x, y: origin.y, z: origin.z },
        direction: { x: direction.x, y: direction.y, z: direction.z },
        maxDistance,
        filter: normalizeFilter(filter),
      }).hits;
    },
    shapeCast(
      shape: ScriptQueryShape,
      origin: ScriptVec3,
      direction: ScriptVec3,
      maxDistance = 100,
      rotation?: ScriptQuat,
      filter?: ScriptPhysicsQueryFilter,
    ): ScriptShapeHit | null {
      const res = queryFn({
        op: 'shapeCast',
        shape,
        origin: { x: origin.x, y: origin.y, z: origin.z },
        direction: { x: direction.x, y: direction.y, z: direction.z },
        maxDistance,
        rotation: rotation ? { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w } : null,
        filter: normalizeFilter(filter),
      });
      return res.hits[0] ?? null;
    },
    shapeCastAll(
      shape: ScriptQueryShape,
      origin: ScriptVec3,
      direction: ScriptVec3,
      maxDistance = 100,
      rotation?: ScriptQuat,
      filter?: ScriptPhysicsQueryFilter,
    ): ScriptShapeHit[] {
      return queryFn({
        op: 'shapeCastAll',
        shape,
        origin: { x: origin.x, y: origin.y, z: origin.z },
        direction: { x: direction.x, y: direction.y, z: direction.z },
        maxDistance,
        rotation: rotation ? { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w } : null,
        filter: normalizeFilter(filter),
      }).hits;
    },
    overlap(
      shape: ScriptQueryShape,
      position: ScriptVec3,
      rotation?: ScriptQuat,
      filter?: ScriptPhysicsQueryFilter,
    ): ScriptOverlapHit[] {
      return queryFn({
        op: 'overlap',
        shape,
        position: { x: position.x, y: position.y, z: position.z },
        rotation: rotation ? { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w } : null,
        filter: normalizeFilter(filter),
      }).hits.map((h) => ({
        entityId: h.entityId ?? '',
        distance: h.distance,
        point: h.point,
        normal: h.normal,
        isTrigger: h.isTrigger,
      }));
    },
    overlapSphere(center, radius, filter) {
      return this.overlap({ kind: 'sphere', radius }, center, undefined, filter);
    },
    overlapBox(center, halfExtents, rotation, filter) {
      return this.overlap({ kind: 'box', halfExtents }, center, rotation, filter);
    },
    overlapCapsule(center, halfHeight, radius, rotation, filter) {
      return this.overlap({ kind: 'capsule', halfHeight, radius }, center, rotation, filter);
    },
  };
}

function toVec3Tuple(
  v: ScriptVec3 | readonly [number, number, number] | undefined,
  fallback: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  if (!v) return fallback;
  if (Array.isArray(v)) {
    return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  }
  const vec = v as ScriptVec3;
  return [Number(vec.x) || 0, Number(vec.y) || 0, Number(vec.z) || 0];
}

function collectReferencedMediaPaths(
  value: unknown,
  danimOut: Set<string>,
  vfxOut: Set<string>,
): void {
  if (typeof value === 'string') {
    const clean = normalizeAssetRelPath(value);
    const lower = clean.toLowerCase();
    if (lower.endsWith('.danim')) {
      danimOut.add(clean);
    } else if (lower.endsWith('.dvfx.json')) {
      vfxOut.add(clean);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectReferencedMediaPaths(value[i], danimOut, vfxOut);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectReferencedMediaPaths(v, danimOut, vfxOut);
    }
  }
}

export interface BrowserPieScriptsOptions {
  runId?: number;
  writeEnabled?: (changes: PieScriptEnabledChange[]) => void;
  queryPhysics?: (req: PhysicsQueryRequest) => PhysicsQueryResponse;
  queryBonePose?: (
    entityId: string,
    boneName: string,
    offset?: { x: number; y: number; z: number },
  ) => { x: number; y: number; z: number } | null;
  sendCommand?: (cmd: RuntimeCommand) => void;
  stageDamageNumber?: (
    runId: number,
    value: number,
    x: number,
    y: number,
    z: number,
    colorRgba: number,
    outlineRgba: number,
    scale: number,
    flags: number,
    durationSec: number,
  ) => void;
  flushDamageNumbers?: (runId: number) => void;
  clearStagedDamageNumbers?: () => void;
  registerDanim?: (relPath: string, bytes: Uint8Array) => void;
  registerVfxJson?: (relPath: string, json: string) => void;
  assetsBaseUrl?: string;
}

/** One browser script world per Play, destroyed on Stop. Rust owns the scene and physics. */
export class BrowserPieScripts {
  private readonly signals = new SignalBus();
  private readonly entities: PureScriptEntityRecord[] = [];
  private readonly byId = new Map<string, PureScriptEntityRecord>();
  private readonly byTag = new Map<string, PureScriptEntityRecord[]>();
  private readonly dirtyMasks = new Map<PureScriptEntityRecord, number>();
  private readonly dirtyEnabled = new Set<PureScriptEntityRecord>();
  private readonly dataStore = new ScriptDataStore();
  private readonly keysDown = new Set<string>();
  private readonly keysPressed = new Set<string>();
  private readonly moveAxis = { x: 0, y: 0 };
  private readonly runner: ScriptRunner;
  private readonly physicsApi: ScriptPhysicsApi | null;
  private readonly queryBonePoseFn?: BrowserPieScriptsOptions['queryBonePose'];
  private readonly writeEnabled?: (changes: PieScriptEnabledChange[]) => void;
  private readonly sendCommand?: (cmd: RuntimeCommand) => void;
  private readonly stageDamageNumberFn?: BrowserPieScriptsOptions['stageDamageNumber'];
  private readonly flushDamageNumbersFn?: BrowserPieScriptsOptions['flushDamageNumbers'];
  private readonly clearStagedDamageNumbersFn?: BrowserPieScriptsOptions['clearStagedDamageNumbers'];
  private readonly registerDanim?: (relPath: string, bytes: Uint8Array) => void;
  private readonly registerVfxJson?: (relPath: string, json: string) => void;
  private readonly assetsBaseUrl: string;
  private readonly runId: number;
  private elapsed = 0;
  private downMask = 0;
  private pressedMask = 0;
  private aimWorldPos: ScriptVec3 | null = null;
  private cameraYaw = Math.PI;
  private actionState: ScriptPlayerActionStatus | null = null;
  private nextVfxId = 1;
  private nextActionId = 1;
  private nextEntityAnimPlayId = 1;
  private nextDynamicEntityId = 1;
  private activeVfxCount = 0;
  private disposed = false;
  private started = false;

  constructor(
    docs: readonly EntityDoc[],
    private readonly writeTransforms: (changes: PieScriptTransform[]) => void,
    options?: BrowserPieScriptsOptions,
  ) {
    this.runId = options?.runId ?? 1;
    this.writeEnabled = options?.writeEnabled;
    this.queryBonePoseFn = options?.queryBonePose;
    this.sendCommand = options?.sendCommand;
    this.stageDamageNumberFn = options?.stageDamageNumber;
    this.flushDamageNumbersFn = options?.flushDamageNumbers;
    this.clearStagedDamageNumbersFn = options?.clearStagedDamageNumbers;
    this.registerDanim = options?.registerDanim;
    this.registerVfxJson = options?.registerVfxJson;
    this.assetsBaseUrl = (options?.assetsBaseUrl ?? 'assets').replace(/\/+$/, '');
    this.physicsApi = options?.queryPhysics ? buildBrowserPhysicsApi(options.queryPhysics) : null;
    const markDirty = (
      entity: PureScriptEntityRecord,
      field: 'position' | 'rotation' | 'scale',
    ) => {
      const bit = field === 'position' ? 1 : field === 'rotation' ? 2 : 4;
      this.dirtyMasks.set(entity, (this.dirtyMasks.get(entity) ?? 0) | bit);
    };
    const mobilities = resolveEntityMobilities(docs);
    for (const doc of docs) {
      const entity: PureScriptEntityRecord = {
        id: doc.id,
        name: doc.name,
        parentId: doc.parentId,
        enabled: doc.enabled !== false,
        mobility: mobilities.get(doc.id) ?? 'static',
        tags: doc.tags ?? [],
        components: doc.components,
        position: [...doc.transform.position],
        rotationDeg: [...doc.transform.rotation],
        scale: [...doc.transform.scale],
        signals: new SignalBus(),
        onTransformMutated: (field) => markDirty(entity, field),
        onEnabledMutated: () => this.dirtyEnabled.add(entity),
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
    const vfxApi: ScriptVfxApi = {
      get activeCount() {
        return host.activeVfxCount;
      },
      spawn(assetPath: string, opts?: VfxSpawnOptions): VfxHandle {
        const vfxId = host.nextVfxId++;
        const cleanPath = normalizeAssetRelPath(assetPath);
        let alive = true;
        host.activeVfxCount += 1;
        host.sendCommand?.({
          type: 'SpawnPieVfx',
          runId: host.runId,
          vfxId,
          assetPath: cleanPath,
          position: toVec3Tuple(opts?.position),
          rotationDeg: opts?.rotationDeg ? [...opts.rotationDeg] : [0, 0, 0],
          scale: opts?.scale ?? 1,
          intensity: opts?.intensity ?? 1,
          looping: opts?.loop,
          playbackSpeed: opts?.playbackSpeed ?? 1,
          seed: opts?.seed ?? 1337,
          autoDestroy: opts?.autoDestroy ?? true,
          parentEntityId: opts?.parentEntityId ?? null,
          boneName: opts?.boneName ?? null,
          offset: opts?.offset ? [...opts.offset] : [0, 0, 0],
          params: opts?.params,
        });
        const stopInternal = (graceful: boolean) => {
          if (!alive) return;
          alive = false;
          host.activeVfxCount = Math.max(0, host.activeVfxCount - 1);
          host.sendCommand?.({
            type: 'StopPieVfx',
            runId: host.runId,
            vfxId,
            graceful,
          });
        };
        return {
          id: vfxId,
          assetPath: cleanPath,
          get isAlive() {
            return alive;
          },
          setParam(name: string, value: unknown) {
            if (!alive || !name) return;
            host.sendCommand?.({
              type: 'UpdatePieVfx', runId: host.runId, vfxId, params: { [name]: value },
            });
          },
          setIntensity(intensity: number) {
            if (!alive) return;
            host.sendCommand?.({ type: 'UpdatePieVfx', runId: host.runId, vfxId, intensity });
          },
          setScale(scale: number) {
            if (!alive) return;
            host.sendCommand?.({ type: 'UpdatePieVfx', runId: host.runId, vfxId, scale });
          },
          setPosition(x: number, y: number, z: number) {
            if (!alive) return;
            host.sendCommand?.({
              type: 'UpdatePieVfx',
              runId: host.runId,
              vfxId,
              position: [x, y, z],
            });
          },
          setRotationDeg(x: number, y: number, z: number) {
            if (!alive) return;
            host.sendCommand?.({
              type: 'UpdatePieVfx',
              runId: host.runId,
              vfxId,
              rotationDeg: [x, y, z],
            });
          },
          stop(stopOpts) {
            stopInternal(stopOpts?.graceful ?? true);
          },
          dispose() {
            stopInternal(false);
          },
        };
      },
    };

    const actionsApi: ScriptPlayerActionApi = {
      play(opts: ScriptPlayActionOptions): number {
        const actionId = host.nextActionId++;
        host.actionState = {
          actionId,
          time: 0,
          duration: 1,
          active: true,
          finished: false,
        };
        host.sendCommand?.({
          type: 'PlayPiePlayerAction',
          runId: host.runId,
          actionId,
          clipPath: normalizeAssetRelPath(opts.clipPath),
          playRate: opts.playRate ?? 1,
          blendIn: opts.blendIn ?? 0.08,
          blendOut: opts.blendOut ?? 0.15,
          useRootMotion: opts.useRootMotion ?? true,
          lockMovement: opts.lockMovement ?? true,
          targetYawRad: opts.targetYawRad ?? null,
          turnSpeedDeg: opts.turnSpeedDeg ?? 3000,
          segments: opts.segments ? opts.segments.map((s) => ({
            startTime: s.startTime,
            endTime: s.endTime,
            playRate: s.playRate ?? 1,
          })) : undefined,
          maxDuration: opts.maxDuration,
        });
        return actionId;
      },
      startCustomMove(opts) {
        host.sendCommand?.({
          type: 'StartPiePlayerCustomMove',
          runId: host.runId,
          distance: opts.distance,
          duration: opts.duration,
          yawRad: opts.yawRad ?? null,
          useEaseOutCurve: opts.useEaseOutCurve ?? true,
        });
      },
      stop(actionId?: number, blendOut = 0.12) {
        host.sendCommand?.({
          type: 'StopPiePlayerAction',
          runId: host.runId,
          actionId: actionId ?? null,
          blendOut,
        });
      },
      setPlayRate(actionId: number, playRate: number) {
        host.sendCommand?.({
          type: 'SetPiePlayerActionRate',
          runId: host.runId,
          actionId,
          playRate,
        });
      },
      setRootMotion(actionId: number, enabled: boolean) {
        host.sendCommand?.({
          type: 'SetPiePlayerActionRootMotion',
          runId: host.runId,
          actionId,
          useRootMotion: Boolean(enabled),
        });
      },
      getStatus() {
        return host.actionState;
      },
      setSpaceJumpEnabled(enabled: boolean) {
        host.sendCommand?.({
          type: 'SetPieSpaceJumpEnabled',
          runId: host.runId,
          enabled: Boolean(enabled),
        });
      },
      applyEntityImpulse(entityId: string, displacement: ScriptVec3, durationSec = 0) {
        host.sendCommand?.({
          type: 'ApplyPieEntityImpulse',
          runId: host.runId,
          entityId,
          displacement: [displacement.x, displacement.y, displacement.z],
          duration: durationSec,
        });
      },
      spawnDynamicSphere(opts: ScriptDynamicSphereOptions) {
        const id = opts.id || `__pie_dyn_${host.nextDynamicEntityId++}`;
        const pos = toVec3Tuple(opts.position);
        const vel = toVec3Tuple(opts.velocity);
        const record: PureScriptEntityRecord = {
          id,
          name: opts.name ?? id,
          parentId: null,
          enabled: true,
          mobility: 'movable',
          tags: opts.tags ? [...opts.tags] : ['projectile'],
          components: [],
          position: [...pos],
          rotationDeg: [0, 0, 0],
          scale: [1, 1, 1],
          signals: new SignalBus(),
          onTransformMutated: (field) => {
            const bit = field === 'position' ? 1 : field === 'rotation' ? 2 : 4;
            host.dirtyMasks.set(record, (host.dirtyMasks.get(record) ?? 0) | bit);
          },
          onEnabledMutated: () => host.dirtyEnabled.add(record),
        };
        host.entities.push(record);
        host.byId.set(id, record);
        for (const tag of record.tags) {
          const matches = host.byTag.get(tag);
          if (matches) matches.push(record);
          else host.byTag.set(tag, [record]);
        }
        host.sendCommand?.({
          type: 'SpawnPieDynamicSphere',
          runId: host.runId,
          entityId: id,
          position: pos,
          velocity: vel,
          radius: opts.radius ?? 0.6,
          angularDamping: opts.angularDamping ?? 8,
          linearDamping: opts.linearDamping ?? 0,
          gravityScale: opts.gravityScale ?? 1,
          lockRotations: opts.lockRotations ?? false,
          color: opts.color,
          visible: opts.visible ?? false,
        });
        return host.runner.wrapEntity(record);
      },
      destroyDynamicEntity(entityId: string) {
        host.sendCommand?.({
          type: 'DestroyPieDynamicEntity',
          runId: host.runId,
          entityId,
        });
        const rec = host.byId.get(entityId);
        if (rec) {
          host.byId.delete(entityId);
          const idx = host.entities.indexOf(rec);
          if (idx >= 0) host.entities.splice(idx, 1);
          for (const tag of rec.tags) {
            const list = host.byTag.get(tag);
            if (list) {
              const ti = list.indexOf(rec);
              if (ti >= 0) list.splice(ti, 1);
            }
          }
          rec.signals.clear();
        }
      },
      setTimeScale(scale: number) {
        host.sendCommand?.({
          type: 'SetTimeScale',
          scale,
        });
      },
    };

    const animApi: ScriptEntityAnimApi = {
      play(entityId: string, opts: ScriptEntityAnimPlayOptions): number {
        const playId = host.nextEntityAnimPlayId++;
        const cleanClip = normalizeAssetRelPath(opts.clipPath);
        if (!entityId || !cleanClip || host.disposed) return playId;
        host.sendCommand?.({
          type: 'PlayPieEntityAnim',
          runId: host.runId,
          entityId,
          playId,
          clipPath: cleanClip,
          looping: opts.loop ?? true,
          playRate: opts.playRate ?? 1,
          blendIn: opts.blendIn ?? 0.12,
          startTime: opts.startTime ?? 0,
          holdEnd: opts.holdEnd ?? false,
        });
        return playId;
      },
      stop(entityId: string, blendOut = 0.15) {
        if (!entityId || host.disposed) return;
        host.sendCommand?.({
          type: 'StopPieEntityAnim',
          runId: host.runId,
          entityId,
          blendOut,
        });
      },
      setPlayRate(entityId: string, playRate: number) {
        if (!entityId || host.disposed) return;
        host.sendCommand?.({
          type: 'SetPieEntityAnimRate',
          runId: host.runId,
          entityId,
          playRate,
        });
      },
      getBoneWorldPosition(entityId, boneName, offset) {
        if (!entityId || !boneName || host.disposed) return null;
        if (host.queryBonePoseFn) {
          const tuple = toVec3Tuple(offset);
          const pos = host.queryBonePoseFn(entityId, boneName, {
            x: tuple[0],
            y: tuple[1],
            z: tuple[2],
          });
          if (pos) return pos;
        }
        return null;
      },
    };

    this.runner = new ScriptRunner({
      get elapsedTime() { return host.elapsed; },
      signals: this.signals,
      vfx: vfxApi,
      physics: this.physicsApi,
      data: this.dataStore.api,
      actions: actionsApi,
      anim: animApi,
      playCameraShake: (rowName, options) => {
        if (host.disposed) return;
        const row = host.dataStore.api.getTableRow('data/CameraShakes.dtable.json', rowName);
        if (!row) return;
        const { durationSec, frequencyHz, horizontalM, verticalM, rollDeg } = row;
        if (typeof durationSec !== 'number' || typeof frequencyHz !== 'number' ||
            typeof horizontalM !== 'number' || typeof verticalM !== 'number' || typeof rollDeg !== 'number' ||
            ![durationSec, frequencyHz, horizontalM, verticalM, rollDeg].every(Number.isFinite)) return;
        const requestedScale = options?.strengthScale;
        const scale = typeof requestedScale === 'number' && Number.isFinite(requestedScale) && requestedScale > 0
          ? requestedScale : 1;
        const preset = {
          durationSec,
          frequencyHz,
          horizontalM: horizontalM * scale,
          verticalM: verticalM * scale,
          rollDeg: rollDeg * scale,
        };
        if (options?.loop) {
          if (!options.id) return;
          host.sendCommand?.({ type: 'PlayPieCameraShake', runId: host.runId, preset, id: options.id, loop: true });
        } else {
          host.sendCommand?.({ type: 'PlayPieCameraShake', runId: host.runId, preset });
        }
      },
      stopCameraShake: (id) => {
        if (!host.disposed && id) {
          host.sendCommand?.({ type: 'StopPieCameraShake', runId: host.runId, id });
        }
      },
      setMeshOverlay: (entityId, selection) => {
        if (!host.disposed) host.sendCommand?.({ type: 'SetPieMeshOverlay', runId: host.runId, entityId, selection });
      },
      setHealthBar: (entityId, fraction, height) => {
        host.sendCommand?.({ type: 'SetPieHealthBar', runId: host.runId, entityId, fraction, height });
      },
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
        if (host.disposed) return;
        host.stageDamageNumberFn?.(
          host.runId,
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
      setDamageTextStyle: (style) => {
        if (host.disposed || !style || typeof style !== 'object') return;
        host.sendCommand?.({ type: 'SetDamageTextStyle', style });
      },
      getEntity: (id) => id == null ? undefined : this.byId.get(id),
      getEntities: () => this.entities,
      findEntitiesByTag: (tag) => this.byTag.get(tag) ?? [],
      spawn: () => null,
    }, {
      isKeyDown: (code) => this.keysDown.has(code) || !!(this.downMask & (actionKeys[code] ?? 0)),
      wasKeyPressed: (code) => this.keysPressed.has(code) || !!(this.pressedMask & (actionKeys[code] ?? 0)),
      getMoveAxis: () => this.moveAxis,
      getAimWorldPosition: () => this.aimWorldPos,
      getCameraYaw: () => this.cameraYaw,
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
    const loadScripts = paths.size ? scriptRegistry.preloadAll([...paths]) : Promise.resolve();
    const loadData = this.preloadDataAssets();
    await Promise.all([loadScripts, loadData]);
    if (this.disposed || this.started) return;
    for (const entity of this.entities) {
      this.runner.mountEntityScripts(entity, (path) => scriptRegistry.getCached(path), false);
    }
    this.started = true;
    this.runner.startAll();
    this.flushTransforms();
  }

  private async preloadDataAssets(): Promise<void> {
    try {
      const catalog = await dojoAssetManager.listAssets();
      if (this.disposed) return;
      const dataEntries = catalog.entries.filter(
        (e) => e.kind === 'data_asset' || e.kind === 'data_table',
      );
      const danimRefs = new Set<string>();
      const vfxRefs = new Set<string>();
      for (const ent of this.entities) {
        for (const comp of ent.components) {
          if (comp.enabled === false) continue;
          collectReferencedMediaPaths(comp.props, danimRefs, vfxRefs);
        }
      }
      for (const entry of catalog.entries) {
        if (entry.kind === 'vfx') {
          const clean = normalizeAssetRelPath(entry.path);
          if (clean) vfxRefs.add(clean);
        }
      }
      if (dataEntries.length > 0) {
        await Promise.allSettled(
          dataEntries.map(async (entry) => {
            if (entry.kind === 'data_asset') {
              const doc = await dojoAssetManager.loadDataAssetDoc(entry.path);
              if (!this.disposed) {
                this.dataStore.setAsset(entry.path, doc);
                collectReferencedMediaPaths(doc.data, danimRefs, vfxRefs);
              }
            } else {
              const doc = await dojoAssetManager.loadDataTableDoc(entry.path);
              if (!this.disposed) {
                this.dataStore.setTable(entry.path, doc);
                collectReferencedMediaPaths(doc.rows, danimRefs, vfxRefs);
              }
            }
          }),
        );
      }
      if (this.disposed || typeof fetch !== 'function') return;
      if (this.registerDanim && danimRefs.size > 0) {
        const danimJobs: Promise<void>[] = [];
        for (const animPath of danimRefs) {
          danimJobs.push(
            fetch(`${this.assetsBaseUrl}/${animPath}`)
              .then(async (res) => {
                if (!res.ok || this.disposed) return;
                const bytes = new Uint8Array(await res.arrayBuffer());
                if (this.disposed) return;
                try {
                  const decoded = decodeDanim(bytes);
                  collectReferencedMediaPaths(decoded.doc.notifies, danimRefs, vfxRefs);
                  collectReferencedMediaPaths(decoded.doc.notifyStates, danimRefs, vfxRefs);
                } catch {
                  // Ignore malformed or partial notify metadata during preload
                }
                this.registerDanim?.(animPath, bytes);
              })
              .catch(() => {}),
          );
        }
        await Promise.allSettled(danimJobs);
      }
      if (!this.disposed && this.registerVfxJson && vfxRefs.size > 0) {
        const vfxJobs: Promise<void>[] = [];
        for (const vfxPath of vfxRefs) {
          vfxJobs.push(
            fetch(`${this.assetsBaseUrl}/${vfxPath}`)
              .then(async (res) => {
                if (!res.ok || this.disposed) return;
                const text = await res.text();
                if (!this.disposed) this.registerVfxJson?.(vfxPath, text);
              })
              .catch(() => {}),
          );
        }
        await Promise.allSettled(vfxJobs);
      }
    } catch {
      // Non-fatal if asset catalog endpoint is unavailable (e.g., unit test harness)
    }
  }

  public step(event: PieScriptStep): void {
    if (!this.started || this.disposed) return;
    this.elapsed = event.elapsedTime;
    this.moveAxis.x = event.moveAxisX;
    this.moveAxis.y = event.moveAxisY;
    this.downMask = event.keysDownMask;
    this.pressedMask = event.keysPressedMask;
    this.aimWorldPos = event.aimWorldPos
      ? { x: event.aimWorldPos[0], y: event.aimWorldPos[1], z: event.aimWorldPos[2] }
      : null;
    this.cameraYaw = event.cameraYaw ?? Math.PI;
    this.actionState = event.actionState ?? null;
    if (event.player) {
      const player = this.byId.get(event.player.entityId);
      if (player) {
        const { position, rotation, scale } = event.player.transform;
        player.position = position;
        player.rotationDeg = rotation;
        player.scale = scale;
      }
    }
    if (event.dynamicEntities?.length) {
      for (const dyn of event.dynamicEntities) {
        const ent = this.byId.get(dyn.entityId);
        if (ent) {
          ent.position = dyn.transform.position;
          ent.rotationDeg = dyn.transform.rotation;
          ent.scale = dyn.transform.scale;
        }
      }
    }
    if (event.entityAnimEvents?.length) {
      for (const animEv of event.entityAnimEvents) {
        const ent = this.byId.get(animEv.entityId);
        if (!ent?.enabled) continue;
        try {
          if (animEv.kind === 'finished') {
            ent.signals.emit('anim:finished', {
              playId: animEv.playId,
              time: animEv.time,
            });
          } else if (animEv.kind === 'notify') {
            ent.signals.emit('anim:notify', {
              playId: animEv.playId,
              notifyType: animEv.notifyType ?? '',
              label: animEv.label,
              payload: animEv.payload,
              time: animEv.time,
            });
          }
        } catch (error) {
          dojoConsole.error('script-runtime', 'BrowserPieScripts', String(error), { entityId: ent.id });
        }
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
    this.clearStagedDamageNumbersFn?.();
    this.runner.dispose();
    this.signals.clear();
    for (const entity of this.entities) entity.signals.clear();
    this.entities.length = 0;
    this.byId.clear();
    this.byTag.clear();
    this.dirtyMasks.clear();
    this.dirtyEnabled.clear();
    this.dataStore.clear();
    this.clearKeys();
  }

  private flushTransforms(): void {
    if (this.dirtyMasks.size) {
      this.writeTransforms(
        Array.from(this.dirtyMasks.entries(), ([e, mask]) => ({
          entityId: e.id,
          transform: {
            position: [...e.position],
            rotation: [...e.rotationDeg],
            scale: [...e.scale],
          },
          mask,
        })),
      );
      this.dirtyMasks.clear();
    }
    if (this.dirtyEnabled.size) {
      this.writeEnabled?.(Array.from(this.dirtyEnabled, (e) => ({
        entityId: e.id,
        enabled: e.enabled,
      })));
      this.dirtyEnabled.clear();
    }
    this.flushDamageNumbersFn?.(this.runId);
  }
}

/**
 * Coordinates browser-side PIE script sessions by subscribing to `WasmRuntimeKernel` events,
 * keeping `WasmRuntimeKernel` itself completely agnostic to gameplay scripting.
 */
export class PieScriptCoordinator {
  private nextRunId = 1;
  private activeRun: { id: number; sessionId: string; host?: BrowserPieScripts } | null = null;
  private readonly unsubscribeEvents: () => void;

  constructor(private readonly kernel: WasmRuntimeKernel) {
    this.unsubscribeEvents = this.kernel.onEvent((ev) => this.handleEvent(ev));
  }

  public beginSession(sessionId: string): number {
    this.activeRun?.host?.dispose();
    this.kernel.clearStagedDamageNumbers?.();
    const id = this.nextRunId++;
    this.activeRun = { id, sessionId };
    return id;
  }

  public isCurrentRun(runId: number): boolean {
    return this.activeRun?.id === runId;
  }

  public getActiveRunId(sessionId?: string): number | null {
    if (!this.activeRun) return null;
    if (sessionId && this.activeRun.sessionId !== sessionId) return null;
    return this.activeRun.id;
  }

  public endSession(sessionId: string): void {
    if (this.activeRun?.sessionId === sessionId) {
      this.activeRun.host?.dispose();
      this.activeRun = null;
      this.kernel.clearStagedDamageNumbers?.();
    }
  }

  public setKey(code: string, down: boolean): void {
    this.activeRun?.host?.setKey(code, down);
  }

  public clearKeys(): void {
    this.activeRun?.host?.clearKeys();
  }

  private handleEvent(ev: RuntimeEvent): void {
    if (ev.type !== 'PieScriptMount' && ev.type !== 'PieScriptStep') return;
    const run = this.activeRun;
    if (!run || run.id !== ev.runId) return;
    if (ev.type === 'PieScriptStep') {
      run.host?.step(ev);
      return;
    }
    if (run.host) return;
    const host = new BrowserPieScripts(
      ev.entities,
      (transforms) => {
        if (this.activeRun === run) {
          this.kernel.sendCommand({ type: 'ApplyPieScriptTransforms', runId: run.id, transforms });
        }
      },
      {
        runId: run.id,
        writeEnabled: (changes) => {
          if (this.activeRun === run) {
            this.kernel.sendCommand({ type: 'ApplyPieScriptEnabled', runId: run.id, changes });
          }
        },
        queryPhysics: (req) => this.kernel.queryPhysics(req),
        queryBonePose: (entityId, boneName, offset) =>
          this.kernel.queryBoneWorldPosition(entityId, boneName, offset),
        sendCommand: (cmd) => {
          if (this.activeRun === run) {
            this.kernel.sendCommand(cmd);
          }
        },
        stageDamageNumber: (
          runId,
          value,
          x,
          y,
          z,
          colorRgba,
          outlineRgba,
          scale,
          flags,
          durationSec,
        ) => {
          if (this.activeRun === run) {
            this.kernel.stageDamageNumber(
              runId,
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
          }
        },
        flushDamageNumbers: (runId) => {
          if (this.activeRun === run) {
            this.kernel.flushDamageNumbers(runId);
          }
        },
        clearStagedDamageNumbers: () => {
          if (this.activeRun === run) {
            this.kernel.clearStagedDamageNumbers();
          }
        },
        registerDanim: (relPath, bytes) => {
          if (this.activeRun === run) {
            this.kernel.registerDanim(relPath, bytes);
          }
        },
        registerVfxJson: (relPath, json) => {
          if (this.activeRun === run) {
            this.kernel.registerJsonAsset('vfx', relPath, json);
          }
        },
        assetsBaseUrl: this.kernel.getAssetsBaseUrl(),
      },
    );
    run.host = host;
    void host.start().catch((error) => {
      if (this.activeRun !== run) return;
      dojoConsole.error('script-runtime', 'BrowserPieScripts', `Failed to start browser scripts: ${String(error)}`);
    }).finally(() => {
      if (this.activeRun === run) {
        this.kernel.sendCommand({ type: 'PieScriptsReady', runId: run.id });
      }
    });
  }

  public dispose(): void {
    this.unsubscribeEvents();
    this.activeRun?.host?.dispose();
    this.activeRun = null;
    this.kernel.clearStagedDamageNumbers?.();
  }
}
