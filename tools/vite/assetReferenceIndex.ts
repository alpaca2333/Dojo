import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  assetPath,
  extractReferences,
  isSource,
  readDanimMetadata,
  scriptFields,
} from './referenceExtractors';
import type {
  ReferenceLocation,
  ReferencePage,
  ReferencePeer,
} from '../../src/engine/assets/AssetReferences';

type Entry = { stamp: string; edges: ReferenceLocation[]; deps: string[]; warnings: string[] };
type Adj = Map<string, Map<string, ReferenceLocation[]>>;
const VERSION = 3;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export class QueryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function pool<T>(items: T[], fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

export class AssetReferenceIndex {
  private entries = new Map<string, Entry>();
  private incoming: Adj = new Map();
  private outgoing: Adj = new Map();
  private dependents = new Map<string, Set<string>>();
  private problems = new Map<string, string>();
  private pending = new Set<string>();
  private scan = true;
  private force = false;
  private cold = true;
  private working = false;
  private running?: Promise<void>;
  private closed = false;
  private started = false;
  private timer?: ReturnType<typeof setTimeout>;
  private definitions = new Map<string, Promise<any>>();
  private revision = 0;
  private readonly instanceId = randomUUID();
  private queuedCount = 0;
  readonly metrics = { parsed: 0, metadataReads: 0 };
  constructor(
    private root: string,
    private cache: string,
    private publish: () => void = () => {},
  ) {}
  start() {
    if (!this.started) {
      this.started = true;
      this.kick();
    }
  }
  change(raw?: string) {
    if (!this.started || this.closed) return;
    const p = assetPath(raw);
    if (!p) this.scan = true;
    else this.pending.add(p);
    this.kick();
  }
  rebuild() {
    this.force = this.scan = true;
    this.start();
    this.kick();
  }
  private kick() {
    if (this.closed || this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.run();
    }, 30);
  }
  private run() {
    if (!this.running)
      this.running = this.drain()
        .catch((e) => {
          this.problems.set('.', String(e));
          this.cold = false;
          this.working = false;
          this.revision++;
          this.publish();
        })
        .finally(() => {
          this.running = undefined;
          if (this.scan || this.pending.size) this.kick();
        });
    return this.running;
  }
  async idle() {
    this.start();
    do {
      clearTimeout(this.timer);
      this.timer = undefined;
      await this.run();
    } while (!this.closed && (this.scan || this.pending.size));
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
  private replace(p: string, next?: Entry) {
    const old = this.entries.get(p);
    this.problems.delete(p);
    for (const target of this.outgoing.get(p)?.keys() ?? []) {
      const refs = this.incoming.get(target)!;
      refs.delete(p);
      if (!refs.size) this.incoming.delete(target);
    }
    this.outgoing.delete(p);
    for (const dep of old?.deps ?? []) {
      const refs = this.dependents.get(dep)!;
      refs.delete(p);
      if (!refs.size) this.dependents.delete(dep);
    }
    if (!next) {
      this.entries.delete(p);
      return;
    }
    this.entries.set(p, next);
    if (next.warnings.length) this.problems.set(p, next.warnings.join('; '));
    for (const dep of next.deps) {
      if (!this.dependents.has(dep)) this.dependents.set(dep, new Set());
      this.dependents.get(dep)!.add(p);
    }
    for (const e of next.edges) {
      const t = e.targetPath;
      if (!this.outgoing.has(p)) this.outgoing.set(p, new Map());
      const out = this.outgoing.get(p)!;
      if (!out.has(t)) {
        const locations: ReferenceLocation[] = [];
        out.set(t, locations);
        if (!this.incoming.has(t)) this.incoming.set(t, new Map());
        this.incoming.get(t)!.set(p, locations);
      }
      out.get(t)!.push(e);
    }
  }
  private async restore() {
    try {
      const c = JSON.parse(await fs.readFile(this.cache, 'utf8'));
      if (c.version !== VERSION || c.root !== this.root || !Array.isArray(c.entries)) return;
      for (const [p, r] of c.entries) {
        if (
          !assetPath(p) ||
          !Array.isArray(r.edges) ||
          !Array.isArray(r.deps) ||
          !Array.isArray(r.warnings) ||
          !r.edges.every(
            (e: ReferenceLocation) =>
              e.sourcePath === p && assetPath(e.targetPath) && typeof e.fieldPath === 'string',
          )
        )
          throw Error('Invalid cache');
      }
      for (const [p, r] of c.entries) this.replace(p, r);
    } catch {
      /* Missing/corrupt cache has no authority. */
    }
  }
  private async files() {
    const found: string[] = [];
    const walk = async (dir: string) => {
      for (const d of await fs.readdir(path.join(this.root, dir), { withFileTypes: true })) {
        if (d.name.startsWith('.') || d.isSymbolicLink()) continue;
        const p = dir ? `${dir}/${d.name}` : d.name;
        if (d.isDirectory()) await walk(p);
        else if (d.isFile()) found.push(p);
      }
    };
    await walk('');
    return found;
  }
  private async stamp(p: string) {
    const file = path.join(this.root, p);
    try {
      const s = await fs.lstat(file, { bigint: true });
      if (s.isDirectory()) return 'directory';
      if (!s.isFile() || !(await fs.realpath(file)).startsWith(this.root + path.sep)) return undefined;
      return `${s.size}:${s.mtimeNs}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }
  private fileExistsSync(p: string): boolean {
    if (assetPath(p) !== p) return false;
    try {
      return fsSync.lstatSync(path.join(this.root, p)).isFile();
    } catch {
      return false;
    }
  }
  private async read(p: string, stamp: string) {
    const file = path.join(this.root, p);
    this.metrics.metadataReads++;
    if (p.toLowerCase().endsWith('.danim')) return readDanimMetadata(file, Number(stamp.split(':')[0]));
    const text = await fs.readFile(file, 'utf8');
    return p.toLowerCase().endsWith('.ts')
      ? scriptFields(p, text, undefined, (cand) => this.fileExistsSync(cand))
      : JSON.parse(text);
  }
  private definition(p: string) {
    if (!assetPath(p) || !/(?:\.dprefab\.json|\.ts)$/i.test(p)) throw Error('Invalid definition');
    if (!this.definitions.has(p))
      this.definitions.set(
        p,
        (async () => {
          const stamp = await this.stamp(p);
          if (!stamp || stamp === 'directory') throw Error('Missing definition');
          return this.read(p, stamp);
        })(),
      );
    return this.definitions.get(p)!;
  }
  private async drain() {
    if (this.cold) {
      this.root = await fs.realpath(this.root);
      await this.restore();
    }
    let modified = false;
    while (!this.closed && (this.scan || this.pending.size)) {
      this.working = true;
      const scan = this.scan,
        force = this.force,
        notified = this.pending;
      this.scan = this.force = false;
      this.pending = new Set();
      const paths = scan
        ? new Set([...(await this.files()), ...this.entries.keys(), ...notified])
        : notified;
      const changes = new Map<string, string | undefined>();
      await pool([...paths], async (p) => {
        const stamp = await this.stamp(p);
        if (stamp === 'directory' || (!stamp && !this.entries.has(p))) {
          if (
            !scan &&
            (stamp === 'directory' || [...this.entries.keys()].some((k) => k.startsWith(p + '/')))
          )
            this.scan = true;
        } else if (
          force ||
          (stamp && notified.has(p)) ||
          this.entries.get(p)?.stamp !== stamp ||
          (scan && this.problems.has(p))
        )
          changes.set(p, stamp);
      });
      for (const p of [...changes.keys()]) {
        this.definitions.delete(p);
        for (const dep of this.dependents.get(p) ?? [])
          if (!changes.has(dep)) changes.set(dep, this.entries.get(dep)!.stamp);
      }
      this.queuedCount = changes.size;
      const batch = new Map<string, Entry | undefined>();
      await pool([...changes], async ([p, stamp]) => {
        if (this.closed) return;
        const deps = new Set<string>();
        let result: Entry | undefined;
        if (stamp) {
          result = { stamp, edges: [], deps: [], warnings: [] };
          if (isSource(p))
            try {
              this.metrics.parsed++;
              const doc = /(?:\.dprefab\.json|\.ts)$/i.test(p)
                ? await this.definition(p)
                : await this.read(p, stamp);
              Object.assign(
                result,
                await extractReferences(p, doc, (k) => {
                  deps.add(k);
                  return this.definition(k);
                }),
              );
            } catch (e) {
              result.warnings = [e instanceof Error ? e.message : 'Read failed'];
            }
          result.deps = [...deps];
          result.edges.sort((a, b) => compare(a.fieldPath, b.fieldPath));
        }
        // A newer notification arrived during parsing: leave the previous record until the next pass.
        batch.set(p, result);
        this.queuedCount--;
      });
      if (this.closed) return;
      // Publish one coherent graph generation, not N different graphs with the same cursor revision.
      for (const [p, result] of batch) if (!this.pending.has(p)) this.replace(p, result);
      this.definitions.clear();
      modified ||= changes.size > 0;
      const recovered = this.problems.delete('.');
      const announce = changes.size || this.cold || recovered;
      this.cold = this.working = false;
      if (announce) {
        this.revision++;
        this.publish();
      }
    }
    if (modified && !this.closed) {
      // Cache publication is serialized with mutations; never expose a partial JSON file.
      const tmp = `${this.cache}.${this.instanceId}.new`;
      try {
        await fs.mkdir(path.dirname(this.cache), { recursive: true });
        await fs.writeFile(
          tmp,
          JSON.stringify({ version: VERSION, root: this.root, entries: [...this.entries] }),
        );
        await fs.rename(tmp, this.cache);
      } catch {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    }
  }
  /** A destructive operation never trusts the persistent cache or a possibly missed watcher event. */
  async verifiedIncoming(paths: string[]) {
    this.rebuild();
    await this.idle();
    if (this.closed || this.problems.size) {
      const first = this.problems.entries().next().value;
      throw new QueryError(
        409,
        `Cannot rename with an incomplete reference index: ${first?.join(': ') ?? 'closed'}`,
      );
    }
    return new Map(paths.map((p) => [p, [...(this.incoming.get(p)?.values() ?? [])].flat()]));
  }
  query(params: URLSearchParams): ReferencePage {
    this.start();
    const p = assetPath(params.get('path')),
      dir = params.get('direction') ?? 'in',
      peer = params.get('peerPath'),
      usage = params.get('usage');
    if (
      !p ||
      !['in', 'out'].includes(dir) ||
      (peer !== null && !assetPath(peer)) ||
      (usage && usage !== 'scriptMount')
    )
      throw new QueryError(400, 'Invalid reference query');
    const limit = Number(params.get('limit') ?? 24);
    if (!Number.isInteger(limit) || limit < 1 || limit > 128)
      throw new QueryError(400, 'Invalid page size');
    const signature = JSON.stringify([this.instanceId, this.revision, p, dir, peer, usage, limit]);
    let start = 0;
    if (params.has('cursor')) {
      let cursor;
      try {
        cursor = JSON.parse(Buffer.from(params.get('cursor')!, 'base64url').toString());
      } catch {
        throw new QueryError(400, 'Invalid cursor');
      }
      if (cursor?.[0] !== signature) throw new QueryError(409, 'Index changed');
      start = cursor[1];
      if (!Number.isSafeInteger(start) || start < 0) throw new QueryError(400, 'Invalid offset');
    }
    const adj = (dir === 'in' ? this.incoming : this.outgoing).get(p);
    let peers: ReferencePeer[] = [],
      locations: ReferenceLocation[] = [],
      positions = 0;
    // scriptMount requests are flat locations so the legacy Used By pane can jump directly.
    const flat = Boolean(peer || usage);
    for (const [k, edges] of peer ? [[peer, adj?.get(peer) ?? []] as const] : (adj ?? [])) {
      const rows = usage ? edges.filter((e) => e.usage === usage) : edges;
      if (!rows.length) continue;
      peers.push({ path: k, count: rows.length, missing: !this.entries.has(k) });
      positions += rows.length;
      if (flat) for (const row of rows) locations.push(row);
    }
    peers.sort((a, b) => compare(a.path, b.path));
    if (usage)
      locations.sort(
        (a, b) => compare(a.sourcePath, b.sourcePath) || compare(a.fieldPath, b.fieldPath),
      );
    const files = peers.length,
      size = flat ? locations.length : files;
    return {
      revision: this.revision,
      state: this.cold
        ? 'building'
        : this.working || this.pending.size || this.scan
          ? 'updating'
          : this.problems.size
            ? 'partial'
            : 'ready',
      files,
      positions,
      locations: flat ? locations.slice(start, start + limit) : [],
      peers: flat ? [] : peers.slice(start, start + limit),
      nextCursor:
        start + limit < size
          ? Buffer.from(JSON.stringify([signature, start + limit])).toString('base64url')
          : null,
      issueCount: this.problems.size,
      issues: Array.from(this.problems)
        .slice(0, 12)
        .map(([f, msg]) => `${f}: ${msg}`),
      processed: this.entries.size,
      pending: this.queuedCount + this.pending.size,
    };
  }
}
