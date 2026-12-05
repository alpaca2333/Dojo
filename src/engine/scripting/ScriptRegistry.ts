import { dojoConsole } from '../ConsoleStore';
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
      const existing = this.records.get(norm);
      if (existing && existing.definition) return existing;
      const pending = this.inFlight.get(norm);
      if (pending) return pending;
    }

    const task = this.doLoad(norm, forceReload);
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
    const tsPaths = changedPaths
      .map(normalizeScriptPath)
      .filter((p) => p.toLowerCase().endsWith('.ts') && p.startsWith('scripts/'));
    if (tsPaths.length === 0) return;
    await Promise.allSettled(tsPaths.map((p) => this.load(p, true)));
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

  private async doLoad(
    norm: string,
    forceReload: boolean,
  ): Promise<LoadedScriptRecord> {
    const prevVersion = this.records.get(norm)?.version ?? 0;
    const isDev = Boolean(
      (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV,
    );
    const globKey = toGlobKey(norm);

    try {
      let mod: Record<string, unknown>;
      if (isDev && (forceReload || !(globKey in staticScriptGlobs))) {
        const url = `/assets/${norm}?t=${Date.now()}`;
        mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
      } else if (globKey in staticScriptGlobs) {
        mod = await staticScriptGlobs[globKey]();
      } else {
        const url = `/assets/${norm}`;
        mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
      }

      const exported = mod.default;
      if (!isScriptDefinition(exported)) {
        const errMsg = `Script "${norm}" must default-export defineScript({...}).`;
        const rec: LoadedScriptRecord = {
          path: norm,
          definition: null,
          error: errMsg,
          version: prevVersion + 1,
          updatedAt: Date.now(),
        };
        this.records.set(norm, rec);
        dojoConsole.warn('ScriptRegistry', errMsg, { scriptPath: norm });
        this.revision++;
        this.notify();
        return rec;
      }

      const rec: LoadedScriptRecord = {
        path: norm,
        definition: exported,
        error: null,
        version: prevVersion + 1,
        updatedAt: Date.now(),
      };
      this.records.set(norm, rec);
      this.revision++;
      this.notify();
      return rec;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const rec: LoadedScriptRecord = {
        path: norm,
        definition: null,
        error: msg,
        version: prevVersion + 1,
        updatedAt: Date.now(),
      };
      this.records.set(norm, rec);
      dojoConsole.error('ScriptRegistry', `Failed to load "${norm}": ${msg}`, {
        scriptPath: norm,
        stack: err instanceof Error ? err.stack : undefined,
      });
      this.revision++;
      this.notify();
      return rec;
    }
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
