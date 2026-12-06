import {
  InferProps,
  PropSchemaMap,
  prop,
  serializePropSchema,
  SerializedPropMeta,
} from '../scene/PropSchema';
import type { Entity } from '../world/Entity';
import type { DojoWorld } from '../world/DojoWorld';

export { prop };
export type { PropDef, PropSchemaMap, InferProps } from '../scene/PropSchema';
export type { VfxHandle, VfxSpawnOptions } from '../vfx/VfxWorldRuntime';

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
  readonly entity: Entity;
  readonly world: DojoWorld;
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
