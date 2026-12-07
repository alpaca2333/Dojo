import {
  InferProps,
  PropSchemaMap,
  prop,
  serializePropSchema,
  SerializedPropMeta,
} from '../scene/PropSchema';
import type { ComponentDoc, EntityTransformDoc } from '../scene/SceneTypes';
import type { SignalListener } from './SignalBus';

export { prop };
export type { PropDef, PropSchemaMap, InferProps } from '../scene/PropSchema';
export type { SignalListener } from './SignalBus';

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
  /** Optional secondary entity id for dual-anchor ribbon trails */
  secondaryAnchorEntityId?: string | null;
  /** Local offset when attached to parent */
  offset?: readonly [number, number, number];
}

export interface VfxHandle {
  readonly id: number;
  readonly assetPath: string;
  readonly isAlive: boolean;
  setParam(name: string, value: unknown): void;
  setIntensity(intensity: number): void;
  setScale(scale: number): void;
  setPosition(x: number, y: number, z: number): void;
  stop(options?: { graceful?: boolean }): void;
  dispose(): void;
}

export interface ScriptVfxApi {
  readonly activeCount: number;
  spawn(assetPath: string, options?: VfxSpawnOptions): VfxHandle;
}

export interface ScriptRaycastHit {
  readonly entityId?: string;
  readonly distance: number;
  readonly point: ScriptVec3;
  readonly normal: ScriptVec3;
}

export interface ScriptPhysicsApi {
  raycast(
    origin: ScriptVec3,
    direction: ScriptVec3,
    maxDistance?: number,
  ): ScriptRaycastHit | null;
}

export interface ScriptWorldApi {
  readonly elapsedTime: number;
  readonly signals: ScriptSignalBusApi;
  readonly vfx: ScriptVfxApi;
  readonly physics: ScriptPhysicsApi | null;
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
