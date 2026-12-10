import { describeConsoleError, dojoConsole } from '../ConsoleStore';
import { PropSchemaMap } from '../scene/PropSchema';
import {
  DataSchemaDefinition,
  DataSchemaUsage,
  isDataSchemaDefinition,
} from './DataSchema';

export type AnyDataSchemaDefinition = DataSchemaDefinition<PropSchemaMap>;

export interface RegisteredDataSchema {
  id: string;
  path: string;
  exportName: string;
  definition: AnyDataSchemaDefinition;
}

export interface LoadedSchemaModuleRecord {
  path: string;
  schemas: RegisteredDataSchema[];
  error: string | null;
  version: number;
  updatedAt: number;
}

type GlobLoader = () => Promise<Record<string, unknown>>;

const staticSchemaGlobs = import.meta.glob(
  '/assets/schemas/**/*.ts',
) as Record<string, GlobLoader>;

function normalizeSchemaPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^assets\//i, '');
}

export function isDataSchemaPath(raw: string): boolean {
  const lower = normalizeSchemaPath(raw).toLowerCase();
  return (
    lower.endsWith('.ts') &&
    !lower.endsWith('.d.ts') &&
    (lower.startsWith('schemas/') || lower.endsWith('.dschema.ts'))
  );
}

function toGlobKey(schemaPath: string): string {
  return `/assets/${normalizeSchemaPath(schemaPath)}`;
}

export function createDataSchemaTemplate(name: string): string {
  const clean = name.replace(/\.ts$/i, '').trim() || 'CustomDataSchema';
  const id = clean.replace(/[^a-zA-Z0-9_]+/g, '_');
  return `import { defineDataSchema, prop, type InferDataSchema } from 'dojo/script';

export const ${id}Schema = defineDataSchema({
  id: '${id}',
  label: '${clean}',
  category: 'Gameplay',
  usage: 'both',
  description: 'Custom Dojo DataAsset / DataTable schema.',
  fields: {
    displayName: prop.string('New Entry', { label: 'Display Name' }),
    value: prop.number(10, { min: 0, step: 1, label: 'Value' }),
    enabled: prop.boolean(true, { label: 'Enabled' }),
  },
});

export type ${id}Data = InferDataSchema<typeof ${id}Schema>;
export default ${id}Schema;
`;
}

class DojoDataSchemaRegistry {
  private readonly records = new Map<string, LoadedSchemaModuleRecord>();
  private readonly schemasById = new Map<string, RegisteredDataSchema>();
  private readonly inFlight = new Map<
    string,
    Promise<LoadedSchemaModuleRecord>
  >();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  public listKnownPaths(): string[] {
    const set = new Set<string>();
    for (const key of Object.keys(staticSchemaGlobs)) {
      set.add(normalizeSchemaPath(key));
    }
    for (const key of this.records.keys()) {
      set.add(key);
    }
    for (const key of this.extraPaths) {
      set.add(key);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }

  private readonly extraPaths = new Set<string>();

  public registerPaths(paths: readonly string[]): void {
    for (const raw of paths) {
      const norm = normalizeSchemaPath(raw);
      if (isDataSchemaPath(norm)) {
        this.extraPaths.add(norm);
      }
    }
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

  public listSchemas(usage?: DataSchemaUsage): RegisteredDataSchema[] {
    const list = Array.from(this.schemasById.values()).filter((item) => {
      if (!usage || usage === 'both') return true;
      return item.definition.usage === 'both' || item.definition.usage === usage;
    });
    list.sort((a, b) => a.id.localeCompare(b.id));
    return list;
  }

  public getSchema(schemaId: string): RegisteredDataSchema | undefined {
    return this.schemasById.get(schemaId);
  }

  public getSchemaDefinition(schemaId: string): AnyDataSchemaDefinition | null {
    return this.schemasById.get(schemaId)?.definition ?? null;
  }

  public getModuleRecord(
    schemaPath: string,
  ): LoadedSchemaModuleRecord | undefined {
    return this.records.get(normalizeSchemaPath(schemaPath));
  }

  public async loadModule(
    schemaPath: string,
    forceReload = false,
  ): Promise<LoadedSchemaModuleRecord> {
    const norm = normalizeSchemaPath(schemaPath);
    if (!forceReload) {
      const existing = this.records.get(norm);
      if (existing && !existing.error) return existing;
      const pending = this.inFlight.get(norm);
      if (pending) return pending;
    }

    const task = this.doLoadModule(norm, forceReload);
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
      ? paths.map(normalizeSchemaPath)
      : this.listKnownPaths();
    await Promise.allSettled(targets.map((p) => this.loadModule(p, false)));
  }

  public async reloadChanged(changedPaths: readonly string[]): Promise<void> {
    const tsPaths = changedPaths
      .map(normalizeSchemaPath)
      .filter((p) => isDataSchemaPath(p));
    if (tsPaths.length === 0) return;
    await Promise.allSettled(tsPaths.map((p) => this.loadModule(p, true)));
  }

  public removeModule(schemaPath: string): void {
    const norm = normalizeSchemaPath(schemaPath);
    const old = this.records.get(norm);
    if (!old) return;
    for (const s of old.schemas) {
      if (this.schemasById.get(s.id)?.path === norm) {
        this.schemasById.delete(s.id);
      }
    }
    this.records.delete(norm);
    this.revision++;
    this.notify();
  }

  private async doLoadModule(
    norm: string,
    forceReload: boolean,
  ): Promise<LoadedSchemaModuleRecord> {
    const prev = this.records.get(norm);
    const prevVersion = prev?.version ?? 0;
    const globLoader = staticSchemaGlobs[toGlobKey(norm)];
    const isDev = import.meta.env.DEV;
    const useGlob = Boolean(globLoader) && !(isDev && forceReload);
    const assetUrl = `${import.meta.env.BASE_URL}assets/${norm}`;
    const url = !useGlob && isDev ? `${assetUrl}?t=${Date.now()}` : assetUrl;

    const schemas: RegisteredDataSchema[] = [];
    const seenIds = new Set<string>();
    let error: string | null = null;
    try {
      const mod = useGlob
        ? await globLoader()
        : await import(/* @vite-ignore */ url);
      for (const [exportName, val] of Object.entries(mod)) {
        if (!isDataSchemaDefinition(val)) continue;
        if (seenIds.has(val.id)) continue;
        seenIds.add(val.id);
        schemas.push({
          id: val.id,
          path: norm,
          exportName,
          definition: val,
        });
      }
      if (schemas.length === 0) {
        error =
          'Schema module must export at least one defineDataSchema({...}) definition.';
      }
    } catch (err) {
      ({ message: error } = describeConsoleError(err));
      dojoConsole.error(
        'script-load',
        'DataSchemaRegistry',
        `Failed to ${forceReload ? 'reload' : 'load'} schema "${norm}": ${error}`,
        { scriptPath: norm },
      );
    }

    if (prev) {
      for (const oldSchema of prev.schemas) {
        if (this.schemasById.get(oldSchema.id)?.path === norm) {
          this.schemasById.delete(oldSchema.id);
        }
      }
    }
    for (const s of schemas) {
      this.schemasById.set(s.id, s);
    }

    const rec: LoadedSchemaModuleRecord = {
      path: norm,
      schemas,
      error,
      version: prevVersion + 1,
      updatedAt: Date.now(),
    };
    this.records.set(norm, rec);
    this.revision++;
    this.notify();
    return rec;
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

export const dataSchemaRegistry = new DojoDataSchemaRegistry();
