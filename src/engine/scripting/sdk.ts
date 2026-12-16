import {
  InferProps,
  PropDef,
  PropSchemaMap,
  prop,
  serializePropSchema,
  SerializedPropMeta,
} from '../scene/PropSchema';
import type {
  DataAssetDocument,
  DataTableDocument,
} from '../data/DataAssetTypes';
import {
  defineDataSchema,
  isDataSchemaDefinition,
  type DataSchemaDefinition,
  type DataSchemaUsage,
  type DefineDataSchemaOptions,
  type InferDataSchema,
} from '../data/DataSchema';
import type {
  CollisionChannel,
  CollisionPreset,
  ComponentDoc,
  EntityMobility,
  EntityTransformDoc,
} from '../scene/SceneTypes';
import type { SignalListener } from './SignalBus';

export { prop, defineDataSchema, isDataSchemaDefinition };
export type {
  CollisionChannel,
  CollisionPreset,
  EntityMobility,
  PropDef,
  PropSchemaMap,
  InferProps,
  DataSchemaDefinition,
  DataSchemaUsage,
  DefineDataSchemaOptions,
  InferDataSchema,
  DataAssetDocument,
  DataTableDocument,
};
export type { SignalListener } from './SignalBus';

// ---------------------------------------------------------------------------
// Floating damage number flags & RGBA packing (zero-GC, backend-agnostic)
// ---------------------------------------------------------------------------

export const DAMAGE_FLAG_SHOW_PLUS = 1;
export const DAMAGE_FLAG_SHOW_MINUS = 2;
export const DAMAGE_FLAG_CRIT_BANG = 4;

export interface DamageTextStylePatch {
  fontSizePx?: number;
  fontWeight?: number;
  italicShear?: number;
  outlineWidth?: number;
  defaultOutlineRgba?: number;
  letterSpacing?: number;
  risePx?: number;
  spreadXPx?: number;
  spreadYPx?: number;
}

/**
 * Pack 8-bit RGBA channels (0..255) into a `0xRRGGBBAA` unsigned 32-bit integer
 * for zero-GC floating damage number fill/outline styling.
 */
export function packRgba(r: number, g: number, b: number, a = 255): number {
  const cr = r < 0 ? 0 : r > 255 ? 255 : r | 0;
  const cg = g < 0 ? 0 : g > 255 ? 255 : g | 0;
  const cb = b < 0 ? 0 : b > 255 ? 255 : b | 0;
  const ca = a < 0 ? 0 : a > 255 ? 255 : a | 0;
  return (((cr << 24) | (cg << 16) | (cb << 8) | ca) >>> 0);
}

// ---------------------------------------------------------------------------
// Backend-agnostic math & value types (dojo/script v2 — zero Three.js types)
// ---------------------------------------------------------------------------

export interface ScriptVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface ScriptQuat {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export interface ScriptTransformApi {
  readonly position: ScriptVec3;
  readonly quaternion: ScriptQuat;
  readonly scale: ScriptVec3;
  setPosition(x: number, y: number, z: number): void;
  setPositionY(y: number): void;
  translate(dx: number, dy: number, dz: number): void;
  setRotationDeg(x: number, y: number, z: number): void;
  rotateY(rad: number): void;
  setScale(x: number, y: number, z: number): void;
  getWorldPosition(): ScriptVec3;
  getWorldQuaternion(): ScriptQuat;
  toDoc(): EntityTransformDoc;
}

export interface ScriptEntityApi {
  readonly id: string;
  name: string;
  readonly parentId: string | null;
  readonly enabled: boolean;
  readonly mobility: EntityMobility;
  readonly tags: readonly string[];
  readonly transform: ScriptTransformApi;
  readonly components: readonly ComponentDoc[];
  getComponent(type: string): ComponentDoc | undefined;
  getComponents(type: string): ComponentDoc[];
  hasTag(tag: string): boolean;
  setEnabled(enabled: boolean): void;
  on<T = unknown>(signalName: string, listener: SignalListener<T>): () => void;
  off<T = unknown>(signalName: string, listener: SignalListener<T>): void;
  emit<T = unknown>(signalName: string, payload?: T): void;
}

export interface ScriptSignalBusApi {
  on<T = unknown>(eventName: string, listener: SignalListener<T>): () => void;
  once<T = unknown>(eventName: string, listener: SignalListener<T>): () => void;
  off<T = unknown>(eventName: string, listener: SignalListener<T>): void;
  emit<T = unknown>(eventName: string, payload?: T): void;
}

export interface VfxSpawnOptions {
  position?: ScriptVec3 | readonly [number, number, number];
  rotationDeg?: readonly [number, number, number];
  scale?: number;
  intensity?: number;
  loop?: boolean;
  playbackSpeed?: number;
  seed?: number;
  autoDestroy?: boolean;
  params?: Record<string, unknown>;
  /** Optional entity id to track in world space */
  parentEntityId?: string | null;
  /** Optional skeleton bone name on parent entity (e.g. 'hand_l', 'hand_r') */
  boneName?: string | null;
  /** Optional secondary entity id for dual-anchor ribbon trails */
  secondaryAnchorEntityId?: string | null;
  /** Local offset when attached to parent */
  offset?: readonly [number, number, number];
}

export interface ScriptActionSegment {
  readonly startTime: number;
  readonly endTime: number;
  readonly playRate?: number;
}

export interface ScriptPlayActionOptions {
  clipPath: string;
  playRate?: number;
  blendIn?: number;
  blendOut?: number;
  /** Apply the clip's root-motion delta to the player (default true). False plays in place on the clip's XZ/yaw root-motion axes. */
  useRootMotion?: boolean;
  lockMovement?: boolean;
  targetYawRad?: number | null;
  turnSpeedDeg?: number;
  segments?: readonly ScriptActionSegment[];
  maxDuration?: number;
}

export interface ScriptCustomMoveOptions {
  distance: number;
  duration: number;
  yawRad?: number | null;
  useEaseOutCurve?: boolean;
}

export interface ScriptActionWindows {
  readonly allowNextAttackStage: boolean;
  readonly forbidInterrupt: boolean;
  readonly disableMove: boolean;
  readonly disableAttack: boolean;
  readonly disableSkills: boolean;
  readonly defending: boolean;
  readonly unselectable: boolean;
  readonly allowMoveCancel: boolean;
}

export interface ScriptHitboxWindowStatus {
  /** NotifyState id from the `.danim` clip; stable while the window stays active. */
  readonly id: string;
  /** Bone hosting the hitbox volume. */
  readonly bone: string;
  readonly radius: number;
  /** World-space sphere center of the volume in the final animated pose. */
  readonly center: ScriptVec3;
}

export interface ScriptPlayerActionStatus {
  readonly actionId: number;
  /** Montage time, before mapping to the source clip's timeline for NotifyStates. */
  readonly time: number;
  readonly duration: number;
  readonly active: boolean;
  readonly finished: boolean;
  readonly windows?: ScriptActionWindows;
  /** HitDetection profile indices crossed by this action during this step. */
  readonly hitDetections?: readonly number[];
  /** Active bone-attached `HitboxWindow` NotifyState volumes sampled this step. */
  readonly hitboxWindows?: readonly ScriptHitboxWindowStatus[];
  readonly moveCancelled?: boolean;
  /** The move-cancelled action can still hand off to the next attack stage. */
  readonly moveCancelComboOpen?: boolean;
}

export interface ScriptDynamicSphereOptions {
  id?: string;
  name?: string;
  position: ScriptVec3 | readonly [number, number, number];
  velocity?: ScriptVec3 | readonly [number, number, number];
  radius?: number;
  angularDamping?: number;
  linearDamping?: number;
  gravityScale?: number;
  lockRotations?: boolean;
  color?: string;
  visible?: boolean;
  tags?: readonly string[];
}

export interface ScriptPlayerActionApi {
  play(options: ScriptPlayActionOptions): number;
  stop(actionId?: number, blendOut?: number): void;
  setPlayRate(actionId: number, playRate: number): void;
  /** Toggle root-motion displacement for the playing action (movement remains pose-only when false). */
  setRootMotion(actionId: number, enabled: boolean): void;
  getStatus(): ScriptPlayerActionStatus | null;
  startCustomMove(options: ScriptCustomMoveOptions): void;
  setSpaceJumpEnabled(enabled: boolean): void;
  applyEntityImpulse(entityId: string, displacement: ScriptVec3, durationSec?: number): void;
  spawnDynamicSphere(options: ScriptDynamicSphereOptions): ScriptEntityApi | null;
  destroyDynamicEntity(entityId: string): void;
  setTimeScale(scale: number): void;
}

export interface VfxHandle {
  readonly id: number;
  readonly assetPath: string;
  readonly isAlive: boolean;
  setParam(name: string, value: unknown): void;
  setIntensity(intensity: number): void;
  setScale(scale: number): void;
  setPosition(x: number, y: number, z: number): void;
  setRotationDeg(x: number, y: number, z: number): void;
  stop(options?: { graceful?: boolean }): void;
  dispose(): void;
}

export interface ScriptEntityAnimPlayOptions {
  clipPath: string;
  loop?: boolean;
  playRate?: number;
  blendIn?: number;
  startTime?: number;
  holdEnd?: boolean;
}

export interface ScriptEntityAnimApi {
  play(entityId: string, options: ScriptEntityAnimPlayOptions): number;
  stop(entityId: string, blendOut?: number): void;
  setPlayRate(entityId: string, playRate: number): void;
  getBoneWorldPosition(
    entityId: string,
    boneName: string,
    offset?: ScriptVec3 | readonly [number, number, number],
  ): ScriptVec3 | null;
}

export interface ScriptVfxApi {
  readonly activeCount: number;
  spawn(assetPath: string, options?: VfxSpawnOptions): VfxHandle;
}

export interface ScriptPhysicsQueryFilter {
  /** Entity IDs to ignore during the query (e.g. attacker self or owner). */
  readonly excludeEntityIds?: readonly string[];
  /** Optional entity ID allowlist. Empty means all entities. */
  readonly includeEntityIds?: readonly string[];
  /** Entity must possess all of these tags to match. */
  readonly requiredTags?: readonly string[];
  /** Entity must possess at least one of these tags to match (when non-empty). */
  readonly anyTags?: readonly string[];
  /** Entity must possess none of these tags to match. */
  readonly excludeTags?: readonly string[];
  /** Optional collision channel allowlist (BVH-pruned). Empty means all channels (excluding `noCollision`). */
  readonly channels?: readonly CollisionChannel[];
  /** Include sensor/trigger colliders (`isTrigger: true`). Default: false. */
  readonly includeTriggers?: boolean;
  /** Include solid non-trigger colliders. Default: true. */
  readonly includeSolid?: boolean;
  /** Include static colliders (`mobility: 'static'`). Default: true. */
  readonly includeStatic?: boolean;
  /** Include movable colliders (`mobility: 'movable'`). Default: true. */
  readonly includeMovable?: boolean;
  /** Maximum hits returned for multi-hit queries (1..256, default: 32). */
  readonly maxHits?: number;
}

export type ScriptQueryShape =
  | { readonly kind: 'sphere'; readonly radius: number }
  | { readonly kind: 'box'; readonly halfExtents: ScriptVec3 }
  | { readonly kind: 'capsule'; readonly halfHeight: number; readonly radius: number };

export interface ScriptRaycastHit {
  readonly entityId?: string;
  readonly distance: number;
  readonly point: ScriptVec3;
  readonly normal: ScriptVec3;
  readonly isTrigger?: boolean;
}

export interface ScriptShapeHit {
  readonly entityId?: string;
  readonly distance: number;
  readonly point: ScriptVec3;
  readonly normal: ScriptVec3;
  readonly isTrigger?: boolean;
}

export interface ScriptOverlapHit {
  readonly entityId?: string;
  readonly distance: number;
  readonly point: ScriptVec3;
  readonly normal: ScriptVec3;
  readonly isTrigger: boolean;
}

export interface ScriptPhysicsApi {
  raycast(
    origin: ScriptVec3,
    direction: ScriptVec3,
    maxDistance?: number,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptRaycastHit | null;
  raycastAll(
    origin: ScriptVec3,
    direction: ScriptVec3,
    maxDistance?: number,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptRaycastHit[];
  shapeCast(
    shape: ScriptQueryShape,
    origin: ScriptVec3,
    direction: ScriptVec3,
    maxDistance?: number,
    rotation?: ScriptQuat,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptShapeHit | null;
  shapeCastAll(
    shape: ScriptQueryShape,
    origin: ScriptVec3,
    direction: ScriptVec3,
    maxDistance?: number,
    rotation?: ScriptQuat,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptShapeHit[];
  overlap(
    shape: ScriptQueryShape,
    position: ScriptVec3,
    rotation?: ScriptQuat,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptOverlapHit[];
  overlapSphere(
    center: ScriptVec3,
    radius: number,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptOverlapHit[];
  overlapBox(
    center: ScriptVec3,
    halfExtents: ScriptVec3,
    rotation?: ScriptQuat,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptOverlapHit[];
  overlapCapsule(
    center: ScriptVec3,
    halfHeight: number,
    radius: number,
    rotation?: ScriptQuat,
    filter?: ScriptPhysicsQueryFilter,
  ): ScriptOverlapHit[];
}

export interface ScriptDataTableView<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly rowOrder: readonly string[];
  readonly size: number;
  has(rowKey: string): boolean;
  get(rowKey: string): Readonly<T> | undefined;
  entries(): ReadonlyArray<readonly [string, Readonly<T>]>;
  values(): ReadonlyArray<Readonly<T>>;
}

export interface ScriptDataApi {
  getAsset<T extends Record<string, unknown> = Record<string, unknown>>(
    assetPath: string,
  ): Readonly<T> | undefined;
  getTable<T extends Record<string, unknown> = Record<string, unknown>>(
    tablePath: string,
  ): ScriptDataTableView<T> | undefined;
  getTableRow<T extends Record<string, unknown> = Record<string, unknown>>(
    tablePath: string,
    rowKey: string,
  ): Readonly<T> | undefined;
}

export interface ScriptWorldApi {
  readonly elapsedTime: number;
  readonly signals: ScriptSignalBusApi;
  readonly vfx: ScriptVfxApi;
  readonly physics: ScriptPhysicsApi | null;
  readonly data: ScriptDataApi;
  readonly actions: ScriptPlayerActionApi;
  readonly anim: ScriptEntityAnimApi;
  /** Set, suppress, or restore the model's overlay on this entity for the current play session. */
  setMeshOverlay(entity: ScriptEntityApi, selection: import('../assets/MeshOverlay').MeshOverlayOverride): void;
  /** Play a preset from data/CameraShakes.dtable.json. Unknown row names are ignored. */
  playCameraShake(rowName: string, options?: { strengthScale?: number; id?: string; loop?: boolean }): void;
  /** Stop a looping camera shake started with `playCameraShake(..., { id, loop: true })`. */
  stopCameraShake?(id: string): void;
  /** Publish an opt-in viewport health bar, anchored height metres above the entity origin. */
  setHealthBar?(entityId: string, fraction: number, height: number): void;
  /**
   * Spawn a GPU-instanced floating damage number at world position `(x, y, z)`.
   * Zero-GC primitive signature: `colorRgba`/`outlineRgba` are packed `0xRRGGBBAA` (`0` = default),
   * `scale <= 0` defaults to `1.0`, `durationSec <= 0` defaults to `0.95s`.
   */
  spawnDamageNumber(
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
  /** Live-update floating damage text style (font size, weight, italic shear, outline, rise, spread). */
  setDamageTextStyle(patch: DamageTextStylePatch): void;
  getEntity(entityId: string | null | undefined): ScriptEntityApi | undefined;
  getEntities(): readonly ScriptEntityApi[];
  findEntitiesByTag(tag: string): ScriptEntityApi[];
  spawn(
    prefabPath: string,
    transform?: Partial<EntityTransformDoc>,
    name?: string,
  ): ScriptEntityApi | null;
}

// ---------------------------------------------------------------------------
// Signals & Script Definitions
// ---------------------------------------------------------------------------

export interface SignalDef<TPayload = void> {
  readonly __dojoSignal: true;
  readonly description?: string;
  /** Phantom type carrier for TypeScript inference (never read at runtime). */
  readonly _payload?: TPayload;
}

export type SignalSchemaMap = Record<string, SignalDef<unknown>>;

export function signal<TPayload = void>(
  description?: string,
): SignalDef<TPayload> {
  return {
    __dojoSignal: true,
    description,
  };
}

export type InferSignalPayload<S> = S extends SignalDef<infer P> ? P : unknown;

export interface ScriptInputAPI {
  isKeyDown(code: string): boolean;
  wasKeyPressed(code: string): boolean;
  getMoveAxis(): { x: number; y: number };
  getAimWorldPosition(): ScriptVec3 | null;
  getCameraYaw(): number;
}

export interface ScriptLoggerAPI {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ScriptContext<
  P extends PropSchemaMap = PropSchemaMap,
  S extends SignalSchemaMap = SignalSchemaMap,
  TState extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly entity: ScriptEntityApi;
  readonly world: ScriptWorldApi;
  readonly props: Readonly<InferProps<P>>;
  readonly state: TState;
  readonly input: ScriptInputAPI;
  readonly log: ScriptLoggerAPI;
  emit<K extends keyof S & string>(
    signalName: K,
    payload: InferSignalPayload<S[K]>,
  ): void;
  emit(signalName: string, payload?: unknown): void;
}

export interface ScriptDefinition<
  P extends PropSchemaMap = PropSchemaMap,
  S extends SignalSchemaMap = SignalSchemaMap,
  TState extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly __dojoScript: true;
  displayName?: string;
  description?: string;
  runInEditor?: boolean;
  props: P;
  signals: S;
  state?: () => TState;
  onStart?: (ctx: ScriptContext<P, S, TState>) => void;
  onFixedUpdate?: (ctx: ScriptContext<P, S, TState>, dt: number) => void;
  onUpdate?: (ctx: ScriptContext<P, S, TState>, dt: number) => void;
  onDestroy?: (ctx: ScriptContext<P, S, TState>) => void;
}

export interface DefineScriptOptions<
  P extends PropSchemaMap = Record<string, never>,
  S extends SignalSchemaMap = Record<string, never>,
  TState extends Record<string, unknown> = Record<string, unknown>,
> {
  displayName?: string;
  description?: string;
  runInEditor?: boolean;
  props?: P;
  signals?: S;
  state?: () => TState;
  onStart?: (ctx: ScriptContext<P, S, TState>) => void;
  onFixedUpdate?: (ctx: ScriptContext<P, S, TState>, dt: number) => void;
  onUpdate?: (ctx: ScriptContext<P, S, TState>, dt: number) => void;
  onDestroy?: (ctx: ScriptContext<P, S, TState>) => void;
}

export function defineScript<
  P extends PropSchemaMap = Record<string, never>,
  S extends SignalSchemaMap = Record<string, never>,
  TState extends Record<string, unknown> = Record<string, unknown>,
>(
  options: DefineScriptOptions<P, S, TState>,
): ScriptDefinition<P, S, TState> {
  return {
    __dojoScript: true,
    displayName: options.displayName,
    description: options.description,
    runInEditor: options.runInEditor ?? false,
    props: (options.props ?? {}) as P,
    signals: (options.signals ?? {}) as S,
    state: options.state,
    onStart: options.onStart,
    onFixedUpdate: options.onFixedUpdate,
    onUpdate: options.onUpdate,
    onDestroy: options.onDestroy,
  };
}

export function isScriptDefinition(
  value: unknown,
): value is ScriptDefinition<PropSchemaMap, SignalSchemaMap, Record<string, unknown>> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>).__dojoScript === true,
  );
}

export interface SerializedScriptSchema {
  path: string;
  displayName: string;
  description?: string;
  runInEditor: boolean;
  props: Record<string, SerializedPropMeta>;
  signals: Record<string, { description?: string }>;
}

export function serializeScriptDefinition(
  scriptPath: string,
  def: ScriptDefinition<PropSchemaMap, SignalSchemaMap, Record<string, unknown>>,
): SerializedScriptSchema {
  const fallbackName =
    scriptPath
      .split('/')
      .pop()
      ?.replace(/\.ts$/i, '') ?? scriptPath;
  const signals: Record<string, { description?: string }> = {};
  for (const [k, s] of Object.entries(def.signals ?? {})) {
    signals[k] = s.description ? { description: s.description } : {};
  }
  return {
    path: scriptPath,
    displayName: def.displayName || fallbackName,
    description: def.description,
    runInEditor: Boolean(def.runInEditor),
    props: serializePropSchema(def.props ?? {}),
    signals,
  };
}
