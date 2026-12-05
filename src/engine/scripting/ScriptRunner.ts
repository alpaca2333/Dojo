import { dojoConsole } from '../ConsoleStore';
import { buildDefaultProps, PropSchemaMap } from '../scene/PropSchema';
import {
  ScriptContext,
  ScriptDefinition,
  ScriptInputAPI,
  SignalSchemaMap,
} from './sdk';
import type { Entity } from '../world/Entity';
import type { DojoWorld } from '../world/DojoWorld';

export interface ScriptInstance {
  readonly entityId: string;
  readonly entity: Entity;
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

function extractLineFromError(err: unknown): number | undefined {
  if (!(err instanceof Error) || !err.stack) return undefined;
  const match = err.stack.match(/:(\d+):\d+/);
  return match ? Number(match[1]) : undefined;
}

/**
 * Isolated script execution host for a DojoWorld.
 * - Pre-groups active scripts by implemented hook (zero per-frame allocations / closures).
 * - Wraps every lifecycle hook in try/catch so a faulty script faults only itself and
 *   reports diagnostics to `dojoConsole` without crashing the editor or engine loop.
 */
export class ScriptRunner {
  private readonly world: DojoWorld;
  private readonly inputApi: ScriptInputAPI;
  private readonly instances: ScriptInstance[] = [];
  private readonly fixedUpdaters: ScriptInstance[] = [];
  private readonly updaters: ScriptInstance[] = [];
  private readonly byEntity = new Map<string, ScriptInstance[]>();

  constructor(world: DojoWorld, inputApi: ScriptInputAPI) {
    this.world = world;
    this.inputApi = inputApi;
  }

  public mountEntityScripts(
    entity: Entity,
    resolveScript: ScriptResolver,
    isEditMode: boolean,
  ): void {
    const scriptComps = entity.getComponents('script');
    for (const comp of scriptComps) {
      const scriptPath =
        comp.script ||
        (typeof comp.props?.script === 'string' ? comp.props.script : '');
      const def = scriptPath ? resolveScript(scriptPath) : null;
      if (!def) {
        dojoConsole.log(
          isEditMode ? 'warn' : 'error',
          'script-load',
          'ScriptRunner',
          scriptPath
            ? `Skipped script "${scriptPath}" on entity "${entity.id}": definition unavailable.`
            : `Skipped an unassigned script component on entity "${entity.id}".`,
          { code: 'SCRIPT_MOUNT_SKIPPED', scriptPath: scriptPath || undefined, entityId: entity.id },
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

      const context: ScriptContext<
        PropSchemaMap,
        SignalSchemaMap,
        Record<string, unknown>
      > = {
        entity,
        world: this.world,
        props: Object.freeze(props),
        state,
        input: this.inputApi,
        log: logApi,
        emit: (signalName: string, payload?: unknown) => {
          entity.emit(signalName, payload);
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
