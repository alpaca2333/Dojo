import { describeConsoleError, dojoConsole } from '../ConsoleStore';
import { PropSchemaMap } from '../scene/PropSchema';
import {
  isScriptDefinition,
  ScriptDefinition,
  SerializedScriptSchema,
  serializeScriptDefinition,
  SignalSchemaMap,
} from './sdk';

export type AnyScriptDefinition = ScriptDefinition<
  PropSchemaMap,
  SignalSchemaMap,
  Record<string, unknown>
>;

export interface LoadedScriptRecord {
  path: string;
  definition: AnyScriptDefinition | null;
  error: string | null;
  version: number;
  updatedAt: number;
}

type GlobLoader = () => Promise<Record<string, unknown>>;

const staticScriptGlobs = import.meta.glob(
  '/assets/scripts/**/*.ts',
) as Record<string, GlobLoader>;

function normalizeScriptPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^assets\//i, '');
}

function toGlobKey(scriptPath: string): string {
  return `/assets/${normalizeScriptPath(scriptPath)}`;
}

export function createScriptTemplate(name: string): string {
  const safeDisplay = name.replace(/\.ts$/i, '').trim() || 'NewScript';
  return `import { defineScript, prop, signal } from 'dojo/script';

export default defineScript({
  displayName: '${safeDisplay}',
  description: 'Custom Dojo gameplay script.',

  props: {
    speed: prop.number(2.0, { min: 0, max: 20, step: 0.1, label: 'Speed' }),
    active: prop.boolean(true, { label: 'Active' }),
  },

  signals: {
    onTriggered: signal<{ entityId: string }>('Emitted when triggered'),
  },

  state: () => ({
    elapsed: 0,
  }),

  onStart({ entity, log }) {
    log.info(\`\${entity.name} script started\`);
  },

  onFixedUpdate({ entity, props, state }, dt) {
    if (!props.active) return;
    state.elapsed += dt;
    entity.transform.rotateY(dt * props.speed);
  },
});
`;
}

/**
 * Central registry for TypeScript gameplay scripts under `assets/scripts/`.
 * - Uses Vite `import.meta.glob` for production bundling & initial discovery.
 * - In dev mode, supports hot-reloading modified or newly created `.ts` files via
 *   cache-busted dynamic ESM import so `+ New Script` and external AI edits work
 *   immediately without restarting Vite.
 */
class DojoScriptRegistry {
  private readonly records = new Map<string, LoadedScriptRecord>();
  private readonly inFlight = new Map<string, Promise<LoadedScriptRecord>>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  private changedInDev = false;
  private importTimestamp = 0;

  public listKnownPaths(): string[] {
    const set = new Set<string>();
    for (const key of Object.keys(staticScriptGlobs)) {
      set.add(normalizeScriptPath(key));
    }
    for (const key of this.records.keys()) {
      set.add(key);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }

  public getCached(scriptPath: string): AnyScriptDefinition | null {
    const norm = normalizeScriptPath(scriptPath);
    return this.records.get(norm)?.definition ?? null;
  }

  public getRecord(scriptPath: string): LoadedScriptRecord | undefined {
    return this.records.get(normalizeScriptPath(scriptPath));
  }

  public getRevision(): number {
    return this.revision;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public async load(
    scriptPath: string,
    forceReload = false,
  ): Promise<LoadedScriptRecord> {
    const norm = normalizeScriptPath(scriptPath);
    if (!forceReload) {
      const pending = this.inFlight.get(norm);
      if (pending) return pending;
      const existing = this.records.get(norm);
      if (existing?.definition) return existing;
    }

    const task: Promise<LoadedScriptRecord> = this.importScript(norm, forceReload).then(({ rec, code, requestUrl, stack }) => {
      const latest = this.inFlight.get(norm);
      if (latest !== task) return latest ?? this.records.get(norm) ?? rec;
      this.records.set(norm, rec);
      if (code) {
        dojoConsole.error('script-load', 'ScriptRegistry',
          `Failed to ${forceReload ? 'reload' : 'load'} "${norm}": ${rec.error}`, {
            code, scriptPath: norm, requestUrl, stack,
          },
        );
      }
      this.revision++;
      this.notify();
      return rec;
    });
    this.inFlight.set(norm, task);
    try {
      return await task;
    } finally {
      if (this.inFlight.get(norm) === task) {
        this.inFlight.delete(norm);
      }
    }
  }

  public async preloadAll(paths?: readonly string[]): Promise<void> {
    const targets = paths
      ? paths.map(normalizeScriptPath)
      : this.listKnownPaths();
    await Promise.allSettled(targets.map((p) => this.load(p, false)));
  }

  public async reloadChanged(changedPaths: readonly string[]): Promise<void> {
    if (!import.meta.env.DEV || !changedPaths.some(raw => {
      const path = normalizeScriptPath(raw);
      const lower = path.toLowerCase();
      return path.startsWith('scripts/') && lower.endsWith('.ts') && !lower.endsWith('.d.ts');
    })) return;
    this.changedInDev = true;
    // A changed file may be an imported helper, not a mounted script. Re-import
    // requested entries without trying to interpret unopened helpers as defineScript.
    const requested = new Set([...this.records.keys(), ...this.inFlight.keys()]);
    await Promise.allSettled([...requested].map(path => this.load(path, true)));
  }

  public remove(scriptPath: string): void {
    const norm = normalizeScriptPath(scriptPath);
    if (this.records.delete(norm)) {
      this.revision++;
      this.notify();
    }
  }

  public serializeAllSchemas(): SerializedScriptSchema[] {
    const out: SerializedScriptSchema[] = [];
    for (const rec of this.records.values()) {
      if (rec.definition) {
        out.push(serializeScriptDefinition(rec.path, rec.definition));
      }
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  private async importScript(norm: string, forceReload: boolean) {
    const prevVersion = this.records.get(norm)?.version ?? 0;
    const globLoader = staticScriptGlobs[toGlobKey(norm)];
    const isDev = import.meta.env.DEV;
    const useGlob = Boolean(globLoader) && !(isDev && (forceReload || this.changedInDev));
    const assetUrl = `${import.meta.env.BASE_URL}assets/${norm}`;
    if (!useGlob && isDev) this.importTimestamp = Math.max(Date.now(), this.importTimestamp + 1);
    const url = !useGlob && isDev ? `${assetUrl}?t=${this.importTimestamp}` : assetUrl;
    // A production glob is compiled to a chunk; its actual URL isn't known here.
    const requestUrl = useGlob && !isDev ? undefined : url;

    let definition: AnyScriptDefinition | null = null;
    let error: string | null = null;
    let code: string | undefined;
    let stack: string | undefined;
    try {
      const mod = useGlob ? await globLoader() : await import(/* @vite-ignore */ url);
      if (isScriptDefinition(mod.default)) {
        definition = mod.default;
      } else {
        code = 'SCRIPT_EXPORT_INVALID';
        error = 'The module must default-export defineScript({...}).';
      }
    } catch (err) {
      code = 'SCRIPT_IMPORT_FAILED';
      ({ message: error, stack } = describeConsoleError(err));
    }

    const rec: LoadedScriptRecord = {
      path: norm,
      definition,
      error,
      version: prevVersion + 1,
      updatedAt: Date.now(),
    };
    return { rec, code, requestUrl, stack };
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }
}

export const scriptRegistry = new DojoScriptRegistry();
