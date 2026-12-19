import { decodeDanim, type DanimNotifyState } from '../anim/DanimFormat';
import { dojoAssetManager } from '../assets/DojoAssetManager';
import { dojoConsole } from '../ConsoleStore';
import { isJsPerfTraceRecording, recordJsPerfSpan } from '../render/JsPerfTrace';
import { ScriptDataStore } from '../data/ScriptDataStore';
import { resolveEntityMobilities, type EntityDoc } from '../scene/SceneTypes';
import type {
  ScriptActionWindows,
  ScriptBoneWorldPose,
  ScriptDynamicModelOptions,
  ScriptDynamicSphereOptions,
  ScriptEntityAnimApi,
  ScriptEntityAnimPlayOptions,
  ScriptOverlapHit,
  ScriptPhysicsApi,
  ScriptPhysicsQueryFilter,
  ScriptPlayActionOptions,
  ScriptPlayerActionApi,
  ScriptPlayerActionStatus,
  ScriptMeshOverlayParams,
  ScriptPlayerHudApi,
  ScriptPlayerHudDamagePayload,
  ScriptPlayerHudHealthPayload,
  ScriptPlayerHudResourcePayload,
  ScriptPlayerHudShieldPayload,
  ScriptPlayerHudSkillSlotPayload,
  ScriptUiApi,
  ScriptUiLayer,
  ScriptUiPointerEvent,
  ScriptQuat,
  ScriptQueryShape,
  ScriptRaycastHit,
  ScriptShapeHit,
  ScriptSurfaceFieldApi,
  ScriptVec3,
  ScriptVfxApi,
  VfxHandle,
  VfxSpawnOptions,
} from '../scripting/sdk';
import { scriptRegistry } from '../scripting/ScriptRegistry';
import { getScriptComponentPath, ScriptRunner, type PureScriptEntityRecord } from '../scripting/ScriptRunner';
import { SignalBus } from '../scripting/SignalBus';
import {
  computeScreenDirectionDeg,
  PiePlayerHudStore,
  type PlayerHudDamageIndicator,
  type PlayerHudHealthState,
  type PlayerHudResourceState,
  type PlayerHudShieldState,
  type PlayerHudSkillSlotState,
} from './PiePlayerHudStore';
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

function sampleClipActionWindows(
  states: readonly DanimNotifyState[] | undefined,
  clipTime: number,
  weight: number,
): ScriptActionWindows | undefined {
  if (!states || states.length === 0) return undefined;
  let allowNextAttackStage = false;
  let forbidInterrupt = false;
  let disableMove = false;
  let disableAttack = false;
  let disableSkills = false;
  let defending = false;
  let unselectable = false;
  let allowMoveCancel = false;

  for (let i = 0; i < states.length; i++) {
    const state = states[i];
    if (
      !(
        state.duration > 0 &&
        clipTime >= state.startTime &&
        clipTime < state.startTime + state.duration &&
        weight >= (state.minWeight ?? 0)
      )
    ) {
      continue;
    }
    switch (state.type) {
      case 'AllowNextAttackStage':
        allowNextAttackStage = true;
        break;
      case 'ForbidInterrupt':
        forbidInterrupt = true;
        break;
      case 'AllowMoveCancel':
        allowMoveCancel = true;
        break;
      case 'Defending':
        defending = true;
        break;
      case 'Unselectable':
        unselectable = true;
        break;
      case 'DisableInputs': {
        const types = (state.payload as { inputTypes?: unknown } | undefined)?.inputTypes;
        if (Array.isArray(types)) {
          for (let j = 0; j < types.length; j++) {
            switch (types[j]) {
              case 'All':
                disableMove = true;
                disableAttack = true;
                disableSkills = true;
                break;
              case 'Move':
                disableMove = true;
                break;
              case 'Attack':
                disableAttack = true;
                break;
              case 'Skills':
                disableSkills = true;
                break;
            }
          }
        }
        break;
      }
    }
  }

  return {
    allowNextAttackStage,
    forbidInterrupt,
    disableMove,
    disableAttack,
    disableSkills,
    defending,
    unselectable,
    allowMoveCancel,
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

function toQuatTuple(
  q: ScriptQuat | readonly [number, number, number, number] | undefined,
  fallback: [number, number, number, number] = [0, 0, 0, 1],
): [number, number, number, number] {
  if (!q) return fallback;
  if (Array.isArray(q)) {
    return [
      Number(q[0]) || 0,
      Number(q[1]) || 0,
      Number(q[2]) || 0,
      q[3] === undefined ? 1 : Number(q[3]) || 0,
    ];
  }
  const quat = q as ScriptQuat;
  return [Number(quat.x) || 0, Number(quat.y) || 0, Number(quat.z) || 0, Number(quat.w) ?? 1];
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
  queryBoneWorldPose?: (
    entityId: string,
    boneName: string,
    offset?: { x: number; y: number; z: number },
  ) => ScriptBoneWorldPose | null;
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
  surfaceField?: {
    configure: (cellSize: number) => void;
    sampleGroundBatch: (inOutWords: Uint32Array, count: number) => number;
    commitCellDeltas: (runId: number, words: Uint32Array, count: number) => void;
    commitBursts: (runId: number, words: Uint32Array, count: number) => void;
    clear: () => void;
  };
  registerDanim?: (relPath: string, bytes: Uint8Array) => void;
  registerVfxJson?: (relPath: string, json: string) => void;
  assetsBaseUrl?: string;
  hudStore?: PiePlayerHudStore;
}

interface ActiveDamageIndicatorRecord {
  id: number;
  sourceEntityId?: string;
  sourceName?: string;
  fallbackX: number;
  fallbackZ: number;
  hasFallbackPos: boolean;
  damageAmount: number;
  damageType: string;
  createdAtSec: number;
  durationSec: number;
  intensity: number;
  hitCount: number;
}

const DEFAULT_DAMAGE_INDICATOR_DURATION_SEC = 1.25;
const MAX_ACTIVE_DAMAGE_INDICATORS = 5;
const EMPTY_HUD_SKILLS: readonly PlayerHudSkillSlotState[] = Object.freeze([]);
const EMPTY_HUD_INDICATORS: readonly PlayerHudDamageIndicator[] = Object.freeze([]);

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
  private readonly queryBoneWorldPoseFn?: BrowserPieScriptsOptions['queryBoneWorldPose'];
  private readonly writeEnabled?: (changes: PieScriptEnabledChange[]) => void;
  private readonly sendCommand?: (cmd: RuntimeCommand) => void;
  private readonly stageDamageNumberFn?: BrowserPieScriptsOptions['stageDamageNumber'];
  private readonly flushDamageNumbersFn?: BrowserPieScriptsOptions['flushDamageNumbers'];
  private readonly clearStagedDamageNumbersFn?: BrowserPieScriptsOptions['clearStagedDamageNumbers'];
  private readonly surfaceFieldHooks?: BrowserPieScriptsOptions['surfaceField'];
  private readonly registerDanim?: (relPath: string, bytes: Uint8Array) => void;
  private readonly registerVfxJson?: (relPath: string, json: string) => void;
  private readonly assetsBaseUrl: string;
  private readonly hudStore?: PiePlayerHudStore;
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
  private nextDamageIndicatorId = 1;
  private readonly preloadedModels = new Set<string>();
  private readonly clipActionWindows = new Map<string, readonly DanimNotifyState[]>();
  private activeVfxCount = 0;
  private hudHealth: PlayerHudHealthState | null = null;
  private hudShield: PlayerHudShieldState | null = null;
  private hudResource: PlayerHudResourceState | null = null;
  private readonly uiListeners = new Set<(ev: ScriptUiPointerEvent) => void>();
  private readonly uiLayerCaptures = new Map<string, boolean>();
  private uiPointerState = { x: 0, y: 0, viewportW: 1280, viewportH: 720 };
  private uiInputCaptured = false;
  private uiTouchLayout = false;
  private hudSkills: readonly PlayerHudSkillSlotState[] = EMPTY_HUD_SKILLS;
  private readonly activeDamageIndicators: ActiveDamageIndicatorRecord[] = [];
  private hudDirty = false;
  private hudHadIndicators = false;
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
    this.queryBoneWorldPoseFn = options?.queryBoneWorldPose;
    this.sendCommand = options?.sendCommand;
    this.stageDamageNumberFn = options?.stageDamageNumber;
    this.flushDamageNumbersFn = options?.flushDamageNumbers;
    this.clearStagedDamageNumbersFn = options?.clearStagedDamageNumbers;
    this.surfaceFieldHooks = options?.surfaceField;
    this.registerDanim = options?.registerDanim;
    this.registerVfxJson = options?.registerVfxJson;
    this.assetsBaseUrl = (options?.assetsBaseUrl ?? 'assets').replace(/\/+$/, '');
    this.hudStore = options?.hudStore;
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
        const cleanClipPath = normalizeAssetRelPath(opts.clipPath);
        const initialClipTime = opts.segments?.[0]?.startTime ?? 0;
        const initialWeight = (opts.blendIn ?? 0.08) <= 0.001 ? 1 : 0;
        const initialWindows = sampleClipActionWindows(
          host.clipActionWindows.get(cleanClipPath),
          initialClipTime,
          initialWeight,
        );
        host.actionState = {
          actionId,
          time: 0,
          duration: 1,
          active: true,
          finished: false,
          windows: initialWindows,
        };
        host.sendCommand?.({
          type: 'PlayPiePlayerAction',
          runId: host.runId,
          actionId,
          clipPath: cleanClipPath,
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
      preloadModel(modelPath: string) {
        const clean = normalizeAssetRelPath(modelPath);
        if (!clean || host.disposed || host.preloadedModels.has(clean)) return;
        host.preloadedModels.add(clean);
        host.sendCommand?.({
          type: 'PreloadPieModel',
          runId: host.runId,
          modelPath: clean,
        });
      },
      spawnDynamicSphere(opts: ScriptDynamicSphereOptions) {
        const id = opts.id || `__pie_dyn_${host.nextDynamicEntityId++}`;
        const pos = toVec3Tuple(opts.position);
        const vel = toVec3Tuple(opts.velocity);
        const record = host.registerDynamicEntityRecord(
          id,
          opts.name ?? id,
          pos,
          [1, 1, 1],
          opts.tags ? [...opts.tags] : ['projectile'],
        );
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
      spawnDynamicModel(opts: ScriptDynamicModelOptions) {
        const cleanModel = normalizeAssetRelPath(opts.modelPath);
        if (!cleanModel || host.disposed) return null;
        const id = opts.id || `__pie_dyn_${host.nextDynamicEntityId++}`;
        const pos = toVec3Tuple(opts.position);
        const rot = toQuatTuple(opts.rotation);
        const scale = toVec3Tuple(opts.scale, [1, 1, 1]);
        const vel = toVec3Tuple(opts.velocity);
        const angVel = toVec3Tuple(opts.angularVelocity);
        const colliderSize = toVec3Tuple(opts.colliderSize, [0.3, 0.3, 0.3]);
        const colliderOffset = toVec3Tuple(opts.colliderOffset);
        const record = host.registerDynamicEntityRecord(
          id,
          opts.name ?? id,
          pos,
          scale,
          opts.tags ? [...opts.tags] : ['debris'],
        );
        host.preloadedModels.add(cleanModel);
        host.sendCommand?.({
          type: 'SpawnPieDynamicModel',
          runId: host.runId,
          entityId: id,
          modelPath: cleanModel,
          position: pos,
          rotation: rot,
          scale,
          velocity: vel,
          angularVelocity: angVel,
          colliderSize,
          colliderOffset,
          mass: opts.mass ?? 3.0,
          friction: opts.friction ?? 0.72,
          restitution: opts.restitution ?? 0.25,
          linearDamping: opts.linearDamping ?? 0.15,
          angularDamping: opts.angularDamping ?? 0.6,
          gravityScale: opts.gravityScale ?? 1.0,
          worldOnlyCollision: opts.worldOnlyCollision ?? true,
          castShadow: opts.castShadow ?? true,
          receiveShadow: opts.receiveShadow ?? true,
          visible: opts.visible ?? true,
          materialOverrides: opts.materialOverrides?.map((ov) => ({
            slot: ov.slot,
            material: normalizeAssetRelPath(ov.material),
          })),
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
          host.dirtyMasks.delete(rec);
          host.dirtyEnabled.delete(rec);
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
      getBoneWorldPose(
        entityId: string,
        boneName: string,
        offset?: ScriptVec3 | readonly [number, number, number],
      ): ScriptBoneWorldPose | null {
        if (!entityId || !boneName || host.disposed || !host.queryBoneWorldPoseFn) {
          return null;
        }
        const tuple = offset ? toVec3Tuple(offset) : undefined;
        return host.queryBoneWorldPoseFn(
          entityId,
          boneName,
          tuple ? { x: tuple[0], y: tuple[1], z: tuple[2] } : undefined,
        );
      },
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

    const hudApi: ScriptPlayerHudApi = {
      setHealth(payload: ScriptPlayerHudHealthPayload) {
        if (host.disposed) return;
        const prev = host.hudHealth;
        const max = Math.max(1, Number(payload.max) || 1);
        const current = Math.max(0, Math.min(max, Number(payload.current) || 0));
        const ratio = Number.isFinite(payload.ratio)
          ? Math.max(0, Math.min(1, payload.ratio))
          : current / max;
        const didDamage = Boolean(payload.damaged) || (prev !== null && current < prev.current - 1e-4);
        const didHeal = Boolean(payload.healed) || (prev !== null && current > prev.current + 0.5);
        host.hudHealth = {
          entityId: payload.entityId,
          current,
          max,
          ratio,
          isDead: Boolean(payload.isDead),
          isInvulnerable: Boolean(payload.isInvulnerable),
          lastDamageTime: didDamage ? host.elapsed : (prev?.lastDamageTime ?? -10),
          lastDamageAmount: didDamage
            ? (payload.lastDamageAmount ?? Math.max(0, (prev?.current ?? current) - current))
            : (prev?.lastDamageAmount ?? 0),
          lastHealTime: didHeal ? host.elapsed : (prev?.lastHealTime ?? -10),
          respawnRemaining: Math.max(0, Number(payload.respawnRemaining) || 0),
          respawnDelay: Math.max(0, Number(payload.respawnDelay) || 0),
        };
        host.hudDirty = true;
      },
      setShield(payload: ScriptPlayerHudShieldPayload | null) {
        if (host.disposed) return;
        if (!payload || !(Number(payload.max) > 0)) {
          if (host.hudShield !== null) {
            host.hudShield = null;
            host.hudDirty = true;
          }
          return;
        }
        const max = Math.max(1, Number(payload.max) || 1);
        const current = Math.max(0, Math.min(max, Number(payload.current) || 0));
        const ratio = Number.isFinite(payload.ratio)
          ? Math.max(0, Math.min(1, payload.ratio))
          : current / max;
        host.hudShield = {
          current,
          max,
          ratio,
          regenerating: Boolean(payload.regenerating),
          regenDelayRemaining: Math.max(0, Number(payload.regenDelayRemaining) || 0),
          regenDelayTotal: Math.max(0, Number(payload.regenDelayTotal) || 0),
          lastHitTime: Number.isFinite(payload.lastHitTime) ? Number(payload.lastHitTime) : -10,
        };
        host.hudDirty = true;
      },
      setResources(payload: ScriptPlayerHudResourcePayload) {
        if (host.disposed) return;
        host.hudResource = {
          mana: Math.max(0, Number(payload.mana) || 0),
          maxMana: Math.max(1, Number(payload.maxMana) || 1),
          stamina: Math.max(0, Number(payload.stamina) || 0),
          maxStamina: Math.max(1, Number(payload.maxStamina) || 1),
        };
        host.hudDirty = true;
      },
      setSkills(skills: readonly ScriptPlayerHudSkillSlotPayload[]) {
        if (host.disposed) return;
        host.hudSkills = skills.map((s) => ({
          slot: s.slot,
          keyLabel: s.keyLabel,
          rowName: s.rowName,
          displayName: s.displayName,
          iconId: s.iconId,
          cooldownRemaining: Math.max(0, Number(s.cooldownRemaining) || 0),
          cooldownTotal: Math.max(0, Number(s.cooldownTotal) || 0),
          manaCost: Math.max(0, Number(s.manaCost) || 0),
          staminaCost: Math.max(0, Number(s.staminaCost) || 0),
          canAfford: Boolean(s.canAfford),
          active: Boolean(s.active),
          pressed: Boolean(s.pressed),
          stacks: Math.max(0, Math.round(Number(s.stacks) || 0)),
          isUltimate: Boolean(s.isUltimate),
          accentColor: s.accentColor,
        }));
        host.hudDirty = true;
      },
      reportDamage(event: ScriptPlayerHudDamagePayload) {
        if (host.disposed) return;
        host.recordHudDamageIndicator(event);
      },
    };

    const uiApi: ScriptUiApi = {
      setLayer(layer: ScriptUiLayer) {
        if (host.disposed || !layer?.layerId) return;
        const captures = Boolean(layer.visible !== false && layer.captureInput);
        host.uiLayerCaptures.set(layer.layerId, captures);
        host.recomputeUiInputCapture();
        host.sendCommand?.({
          type: 'SetPieScriptUiLayer',
          runId: host.runId,
          layer,
        });
      },
      removeLayer(layerId: string) {
        if (host.disposed || !layerId) return;
        host.uiLayerCaptures.delete(layerId);
        host.recomputeUiInputCapture();
        host.sendCommand?.({
          type: 'RemovePieScriptUiLayer',
          runId: host.runId,
          layerId,
        });
      },
      onEvent(handler: (ev: ScriptUiPointerEvent) => void) {
        host.uiListeners.add(handler);
        return () => {
          host.uiListeners.delete(handler);
        };
      },
      getPointer() {
        return host.uiPointerState;
      },
      isInputCaptured() {
        return host.uiInputCaptured;
      },
      isTouchLayout() {
        return host.uiTouchLayout;
      },
    };

    const surfaceFieldApi: ScriptSurfaceFieldApi | undefined = this.surfaceFieldHooks
      ? {
          configure(cellSize: number) {
            if (host.disposed) return;
            host.surfaceFieldHooks?.configure(cellSize);
          },
          sampleGroundBatch(inOutWords: Uint32Array, count: number): number {
            if (host.disposed || count <= 0) return 0;
            return host.surfaceFieldHooks?.sampleGroundBatch(inOutWords, count) ?? 0;
          },
          commitCellDeltas(words: Uint32Array, count: number) {
            if (host.disposed || count <= 0) return;
            host.surfaceFieldHooks?.commitCellDeltas(host.runId, words, count);
          },
          commitBursts(words: Uint32Array, count: number) {
            if (host.disposed || count <= 0) return;
            host.surfaceFieldHooks?.commitBursts(host.runId, words, count);
          },
          clear() {
            if (host.disposed) return;
            host.surfaceFieldHooks?.clear();
          },
        }
      : undefined;

    this.runner = new ScriptRunner({
      get elapsedTime() { return host.elapsed; },
      signals: this.signals,
      vfx: vfxApi,
      physics: this.physicsApi,
      data: this.dataStore.api,
      actions: actionsApi,
      anim: animApi,
      hud: hudApi,
      ui: uiApi,
      surfaceField: surfaceFieldApi,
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
      setMeshOverlayParams: (entityId, params: ScriptMeshOverlayParams) => {
        if (host.disposed || !entityId || !params) return;
        let hitPos: [number, number, number] | undefined;
        if (params.hitWorldPos) {
          if (Array.isArray(params.hitWorldPos)) {
            hitPos = [params.hitWorldPos[0], params.hitWorldPos[1], params.hitWorldPos[2]];
          } else {
            const v = params.hitWorldPos as { x: number; y: number; z: number };
            hitPos = [v.x, v.y, v.z];
          }
        }
        host.sendCommand?.({
          type: 'SetPieOverlayParams',
          runId: host.runId,
          entityId,
          params: {
            ...params,
            hitWorldPos: hitPos,
          },
        });
      },
      setEntityPresentation: (entityId, options) => {
        if (!host.disposed && entityId) {
          host.sendCommand?.({
            type: 'SetPieEntityPresentation',
            runId: host.runId,
            entityId,
            visible: Boolean(options.visible),
            physicsEnabled: Boolean(options.physicsEnabled),
          });
        }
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
    this.flushHud();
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
        const fetchDanimWithRetry = async (animPath: string): Promise<void> => {
          const url = `${this.assetsBaseUrl}/${animPath}`;
          let lastReason = 'unknown error';
          for (let attempt = 0; attempt < 2; attempt++) {
            if (this.disposed) return;
            try {
              const res = await fetch(url);
              if (!res.ok) {
                lastReason = `HTTP ${res.status}`;
                continue;
              }
              const bytes = new Uint8Array(await res.arrayBuffer());
              if (this.disposed) return;
              try {
                const decoded = decodeDanim(bytes);
                collectReferencedMediaPaths(decoded.doc.notifies, danimRefs, vfxRefs);
                collectReferencedMediaPaths(decoded.doc.notifyStates, danimRefs, vfxRefs);
                if (decoded.doc.notifyStates?.length) {
                  this.clipActionWindows.set(animPath, decoded.doc.notifyStates);
                }
              } catch {
                // Ignore malformed or partial notify metadata during preload
              }
              this.registerDanim?.(animPath, bytes);
              return;
            } catch (err) {
              lastReason = err instanceof Error ? err.message : String(err);
            }
          }
          if (!this.disposed) {
            dojoConsole.warn(
              'script-runtime',
              'BrowserPieScripts',
              `Failed to preload action clip "${animPath}" after retry (${lastReason})`,
              { assetPath: animPath, requestUrl: url },
            );
          }
        };
        const danimJobs: Promise<void>[] = [];
        for (const animPath of danimRefs) {
          danimJobs.push(fetchDanimWithRetry(animPath));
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
    if (event.uiPointer && event.uiPointer.length >= 4) {
      this.uiPointerState = {
        x: event.uiPointer[0],
        y: event.uiPointer[1],
        viewportW: event.uiPointer[2],
        viewportH: event.uiPointer[3],
      };
    }
    if (typeof event.uiInputCaptured === 'boolean') {
      this.uiInputCaptured = event.uiInputCaptured;
    }
    if (typeof event.uiTouchLayout === 'boolean') {
      this.uiTouchLayout = event.uiTouchLayout;
    }
    if (event.uiEvents?.length && this.uiListeners.size > 0) {
      for (const uiEv of event.uiEvents) {
        for (const fn of this.uiListeners) {
          try {
            fn(uiEv);
          } catch (error) {
            dojoConsole.error('script-runtime', 'ScriptUi', String(error));
          }
        }
      }
    }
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
    if (isJsPerfTraceRecording()) {
      const tStep = performance.now();
      this.runner.fixedUpdate(event.dt);
      const tFix = performance.now();
      recordJsPerfSpan('js:scripts_fixed_update', 'js', tStep, tFix - tStep);
      this.runner.update(event.dt);
      const tUpd = performance.now();
      recordJsPerfSpan('js:scripts_update', 'js', tFix, tUpd - tFix);
      this.keysPressed.clear();
      this.flushTransforms();
      const tXform = performance.now();
      recordJsPerfSpan('js:flush_transforms', 'js', tUpd, tXform - tUpd);
      this.flushHud();
      const tEnd = performance.now();
      recordJsPerfSpan('js:flush_hud', 'js', tXform, tEnd - tXform);
      recordJsPerfSpan('js:pie_step_total', 'js', tStep, tEnd - tStep);
    } else {
      this.runner.fixedUpdate(event.dt);
      this.runner.update(event.dt);
      this.keysPressed.clear();
      this.flushTransforms();
      this.flushHud();
    }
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

  public isUiInputCaptured(): boolean {
    return this.uiInputCaptured;
  }

  private recomputeUiInputCapture(): void {
    let cap = false;
    for (const v of this.uiLayerCaptures.values()) {
      if (v) {
        cap = true;
        break;
      }
    }
    this.uiInputCaptured = cap;
  }

  public dispose(): void {
    this.uiListeners.clear();
    this.uiLayerCaptures.clear();
    this.uiInputCaptured = false;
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
    this.preloadedModels.clear();
    this.clipActionWindows.clear();
    this.dataStore.clear();
    this.activeDamageIndicators.length = 0;
    this.hudHealth = null;
    this.hudResource = null;
    this.hudSkills = EMPTY_HUD_SKILLS;
    this.hudDirty = false;
    this.hudHadIndicators = false;
    this.hudStore?.reset();
    this.clearKeys();
  }

  private resolvePlayerEntity(): PureScriptEntityRecord | undefined {
    if (this.hudHealth?.entityId) {
      const ent = this.byId.get(this.hudHealth.entityId);
      if (ent) return ent;
    }
    const tagged = this.byTag.get('player');
    return tagged && tagged.length > 0 ? tagged[0] : undefined;
  }

  private recordHudDamageIndicator(event: ScriptPlayerHudDamagePayload): void {
    const amount = Math.max(0, Number(event.amount) || 0);
    if (amount <= 0) return;

    const sourceEntityId = event.sourceEntityId || undefined;
    const sourceEnt = sourceEntityId ? this.byId.get(sourceEntityId) : undefined;
    const maxHp = Math.max(1, event.maxHealth ?? this.hudHealth?.max ?? 100);
    const intensity = Math.max(0.45, Math.min(1.0, 0.45 + (amount / maxHp) * 1.9));
    const durationSec =
      typeof event.durationSec === 'number' && Number.isFinite(event.durationSec) && event.durationSec > 0.2
        ? event.durationSec
        : DEFAULT_DAMAGE_INDICATOR_DURATION_SEC;

    let fallbackX = 0;
    let fallbackZ = 0;
    let hasFallbackPos = false;
    if (sourceEnt) {
      fallbackX = sourceEnt.position[0];
      fallbackZ = sourceEnt.position[2];
      hasFallbackPos = true;
    } else if (event.sourcePosition) {
      fallbackX = event.sourcePosition.x;
      fallbackZ = event.sourcePosition.z;
      hasFallbackPos = true;
    } else if (event.hitPoint) {
      fallbackX = event.hitPoint.x;
      fallbackZ = event.hitPoint.z;
      hasFallbackPos = true;
    }

    if (sourceEntityId) {
      const existing = this.activeDamageIndicators.find(
        (rec) => rec.sourceEntityId === sourceEntityId,
      );
      if (existing) {
        existing.createdAtSec = this.elapsed;
        existing.durationSec = durationSec;
        existing.damageAmount = amount;
        existing.damageType = event.damageType || existing.damageType;
        existing.intensity = Math.max(existing.intensity * 0.75, intensity);
        existing.hitCount += 1;
        if (hasFallbackPos) {
          existing.fallbackX = fallbackX;
          existing.fallbackZ = fallbackZ;
          existing.hasFallbackPos = true;
        }
        if (sourceEnt?.name) existing.sourceName = sourceEnt.name;
        this.hudDirty = true;
        return;
      }
    }

    while (this.activeDamageIndicators.length >= MAX_ACTIVE_DAMAGE_INDICATORS) {
      this.activeDamageIndicators.shift();
    }

    this.activeDamageIndicators.push({
      id: this.nextDamageIndicatorId++,
      sourceEntityId,
      sourceName: sourceEnt?.name,
      fallbackX,
      fallbackZ,
      hasFallbackPos,
      damageAmount: amount,
      damageType: event.damageType || 'generic',
      createdAtSec: this.elapsed,
      durationSec,
      intensity,
      hitCount: 1,
    });
    this.hudDirty = true;
  }

  private flushHud(): void {
    if (!this.hudStore || this.disposed) return;

    const now = this.elapsed;
    let i = 0;
    while (i < this.activeDamageIndicators.length) {
      const rec = this.activeDamageIndicators[i];
      if (now - rec.createdAtSec >= rec.durationSec) {
        this.activeDamageIndicators.splice(i, 1);
        this.hudDirty = true;
      } else {
        i++;
      }
    }

    const hasIndicators = this.activeDamageIndicators.length > 0;
    if (!this.hudDirty && !hasIndicators && !this.hudHadIndicators) {
      return;
    }

    let indicators: readonly PlayerHudDamageIndicator[] = EMPTY_HUD_INDICATORS;
    if (hasIndicators) {
      const player = this.resolvePlayerEntity();
      const playerX = player ? player.position[0] : 0;
      const playerZ = player ? player.position[2] : 0;
      const nextList: PlayerHudDamageIndicator[] = [];
      for (const rec of this.activeDamageIndicators) {
        const liveEnt = rec.sourceEntityId ? this.byId.get(rec.sourceEntityId) : undefined;
        let sx = rec.fallbackX;
        let sz = rec.fallbackZ;
        let hasPos = rec.hasFallbackPos;
        if (liveEnt && liveEnt.enabled) {
          sx = liveEnt.position[0];
          sz = liveEnt.position[2];
          rec.fallbackX = sx;
          rec.fallbackZ = sz;
          rec.hasFallbackPos = true;
          hasPos = true;
        }
        const angle = hasPos
          ? computeScreenDirectionDeg(playerX, playerZ, sx, sz, this.cameraYaw)
          : null;
        nextList.push({
          id: rec.id,
          sourceEntityId: rec.sourceEntityId,
          sourceName: rec.sourceName,
          angleDeg: angle ?? 0,
          damageAmount: rec.damageAmount,
          damageType: rec.damageType,
          ageSec: Math.max(0, now - rec.createdAtSec),
          durationSec: rec.durationSec,
          intensity: rec.intensity,
          hitCount: rec.hitCount,
          isOmnidirectional: angle === null,
        });
      }
      indicators = nextList;
    }

    this.hudDirty = false;
    this.hudHadIndicators = hasIndicators;

    const active = this.hudHealth !== null || this.hudShield !== null || this.hudSkills.length > 0 || hasIndicators;
    const prevSnap = this.hudStore.getSnapshot();
    this.hudStore.publish({
      active,
      elapsedTime: now,
      health: this.hudHealth,
      shield: this.hudShield,
      resource: this.hudResource,
      skills: this.hudSkills,
      damageIndicators: indicators,
    });
    const nextSnap = this.hudStore.getSnapshot();
    if (nextSnap !== prevSnap && this.sendCommand) {
      this.sendCommand({
        type: 'SetPiePlayerHud',
        runId: this.runId,
        hud: {
          active: nextSnap.active,
          elapsedTime: nextSnap.elapsedTime,
          health: nextSnap.health
            ? {
                current: nextSnap.health.current,
                max: nextSnap.health.max,
                ratio: nextSnap.health.ratio,
                isDead: nextSnap.health.isDead,
                lastDamageTime: nextSnap.health.lastDamageTime,
                lastDamageAmount: nextSnap.health.lastDamageAmount,
                respawnRemaining: nextSnap.health.respawnRemaining,
              }
            : null,
          shield: nextSnap.shield
            ? {
                current: nextSnap.shield.current,
                max: nextSnap.shield.max,
                ratio: nextSnap.shield.ratio,
                regenerating: nextSnap.shield.regenerating,
                regenDelayRemaining: nextSnap.shield.regenDelayRemaining,
                regenDelayTotal: nextSnap.shield.regenDelayTotal,
                lastHitTime: nextSnap.shield.lastHitTime,
              }
            : null,
          resource: nextSnap.resource
            ? {
                mana: nextSnap.resource.mana,
                maxMana: nextSnap.resource.maxMana,
              }
            : null,
          skills: nextSnap.skills.map((s) => ({
            slot: s.slot,
            keyLabel: s.keyLabel,
            rowName: s.rowName,
            displayName: s.displayName,
            iconId: s.iconId,
            cooldownRemaining: s.cooldownRemaining,
            cooldownTotal: s.cooldownTotal,
            manaCost: s.manaCost,
            canAfford: s.canAfford,
            active: s.active,
            pressed: s.pressed,
            stacks: s.stacks,
            isUltimate: Boolean(s.isUltimate),
            accentColor: s.accentColor ?? '#70b8ff',
          })),
          damageIndicators: nextSnap.damageIndicators.map((d) => ({
            id: d.id,
            angleDeg: d.angleDeg,
            ageSec: d.ageSec,
            durationSec: d.durationSec,
            intensity: d.intensity,
            hitCount: d.hitCount,
            isOmnidirectional: d.isOmnidirectional,
          })),
        },
      });
    }
  }

  private registerDynamicEntityRecord(
    id: string,
    name: string,
    position: [number, number, number],
    scale: [number, number, number],
    tags: readonly string[],
  ): PureScriptEntityRecord {
    const existing = this.byId.get(id);
    if (existing) {
      this.dirtyMasks.delete(existing);
      this.dirtyEnabled.delete(existing);
      const idx = this.entities.indexOf(existing);
      if (idx >= 0) this.entities.splice(idx, 1);
      for (const t of existing.tags) {
        const list = this.byTag.get(t);
        if (list) {
          const ti = list.indexOf(existing);
          if (ti >= 0) list.splice(ti, 1);
        }
      }
      existing.signals.clear();
    }
    const record: PureScriptEntityRecord = {
      id,
      name,
      parentId: null,
      enabled: true,
      mobility: 'movable',
      tags: [...tags],
      components: [],
      position: [...position],
      rotationDeg: [0, 0, 0],
      scale: [...scale],
      signals: new SignalBus(),
      onTransformMutated: (field) => {
        const bit = field === 'position' ? 1 : field === 'rotation' ? 2 : 4;
        this.dirtyMasks.set(record, (this.dirtyMasks.get(record) ?? 0) | bit);
      },
      onEnabledMutated: () => this.dirtyEnabled.add(record),
    };
    this.entities.push(record);
    this.byId.set(id, record);
    for (const tag of record.tags) {
      const matches = this.byTag.get(tag);
      if (matches) matches.push(record);
      else this.byTag.set(tag, [record]);
    }
    return record;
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
  private readonly hudStore = new PiePlayerHudStore();
  private readonly unsubscribeEvents: () => void;

  constructor(private readonly kernel: WasmRuntimeKernel) {
    this.unsubscribeEvents = this.kernel.onEvent((ev) => this.handleEvent(ev));
  }

  public getHudStore(): PiePlayerHudStore {
    return this.hudStore;
  }

  public beginSession(sessionId: string): number {
    this.activeRun?.host?.dispose();
    this.hudStore.reset();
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
      this.hudStore.reset();
      this.kernel.clearStagedDamageNumbers?.();
    }
  }

  public setKey(code: string, down: boolean): void {
    this.activeRun?.host?.setKey(code, down);
  }

  public clearKeys(): void {
    this.activeRun?.host?.clearKeys();
  }

  public isUiInputCaptured(): boolean {
    return this.activeRun?.host?.isUiInputCaptured() ?? false;
  }

  private handleEvent(ev: RuntimeEvent): void {
    if (ev.type === 'PieVirtualKey') {
      this.activeRun?.host?.setKey(ev.code, ev.down);
      return;
    }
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
        queryBoneWorldPose: (entityId, boneName, offset) => {
          const res = this.kernel.queryBoneWorldPose(entityId, boneName, offset);
          if (!res) return null;
          return {
            position: { x: res.position[0], y: res.position[1], z: res.position[2] },
            rotation: { x: res.rotation[0], y: res.rotation[1], z: res.rotation[2], w: res.rotation[3] },
          };
        },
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
        surfaceField: {
          configure: (cellSize) => {
            if (this.activeRun === run) {
              this.kernel.configureSurfaceField(cellSize);
            }
          },
          sampleGroundBatch: (inOutWords, count) => {
            if (this.activeRun !== run) return 0;
            return this.kernel.sampleSurfaceGroundBatch(inOutWords, count);
          },
          commitCellDeltas: (runId, words, count) => {
            if (this.activeRun === run) {
              this.kernel.commitSurfaceDeltas(runId, words, count);
            }
          },
          commitBursts: (runId, words, count) => {
            if (this.activeRun === run) {
              this.kernel.commitSurfaceBursts(runId, words, count);
            }
          },
          clear: () => {
            if (this.activeRun === run) {
              this.kernel.clearSurfaceField();
            }
          },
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
        hudStore: this.hudStore,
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
    this.hudStore.reset();
    this.kernel.clearStagedDamageNumbers?.();
  }
}
