import { dojoConsole } from '../ConsoleStore';

export interface CachedWgslDep {
  path: string;
  hash: string;
}

export interface CachedWgslEntry {
  key: string;
  wgsl: string;
  deps: CachedWgslDep[];
}

export interface WgslCacheStats {
  hits: number;
  misses: number;
  stale: number;
  seeded: number;
  stored: number;
}

export interface WgslCacheSummary {
  knownCount: number;
  seeded: number;
  hits: number;
  misses: number;
  stale: number;
}

interface StoredWgslRecord extends CachedWgslEntry {
  updatedAt: number;
}

const DB_NAME = 'dojo-wgsl-cache-v1';
const DB_VERSION = 1;
const STORE_NAME = 'shaders';
const MAX_ENTRIES = 512;
const DEV_FETCH_TIMEOUT_MS = 1500;

function isValidEntry(raw: unknown): raw is CachedWgslEntry {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.key !== 'string' || !r.key || typeof r.wgsl !== 'string' || !r.wgsl) return false;
  if (!Array.isArray(r.deps)) return false;
  for (const dep of r.deps) {
    if (
      !dep ||
      typeof dep !== 'object' ||
      typeof (dep as Record<string, unknown>).path !== 'string' ||
      typeof (dep as Record<string, unknown>).hash !== 'string'
    ) {
      return false;
    }
  }
  return true;
}

function devCacheUrl(): string {
  const base = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '');
  return `${base}/__dojo_assets/wgsl-cache`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readIdbRecords(): Promise<StoredWgslRecord[]> {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const raw = Array.isArray(req.result) ? req.result : [];
        const valid: StoredWgslRecord[] = [];
        for (const item of raw) {
          if (isValidEntry(item)) {
            const updatedAt =
              typeof (item as Partial<StoredWgslRecord>).updatedAt === 'number'
                ? (item as StoredWgslRecord).updatedAt
                : 0;
            valid.push({ key: item.key, wgsl: item.wgsl, deps: item.deps, updatedAt });
          }
        }
        resolve(valid);
      };
      req.onerror = () => resolve([]);
      tx.oncomplete = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      db.close();
      resolve([]);
    }
  });
}

async function writeIdbRecords(entries: readonly CachedWgslEntry[]): Promise<void> {
  if (!entries.length) return;
  const db = await openDb();
  if (!db) return;
  const now = Date.now();
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const entry of entries) {
        const rec: StoredWgslRecord = {
          key: entry.key,
          wgsl: entry.wgsl,
          deps: entry.deps,
          updatedAt: now,
        };
        store.put(rec);
      }
      // Best-effort LRU eviction when entry count exceeds MAX_ENTRIES.
      const countReq = store.count();
      countReq.onsuccess = () => {
        if (countReq.result <= MAX_ENTRIES) return;
        const allReq = store.getAll();
        allReq.onsuccess = () => {
          const all = (allReq.result as StoredWgslRecord[]).sort(
            (a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0),
          );
          const drop = all.length - MAX_ENTRIES;
          for (let i = 0; i < drop; i++) {
            if (all[i]?.key) store.delete(all[i].key);
          }
        };
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function readDevServerEntries(): Promise<CachedWgslEntry[]> {
  if (!import.meta.env.DEV || import.meta.env.SSR || typeof fetch === 'undefined') return [];
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), DEV_FETCH_TIMEOUT_MS) : null;
  try {
    const res = await fetch(devCacheUrl(), {
      cache: 'no-store',
      signal: controller?.signal,
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as { entries?: unknown };
    if (!Array.isArray(payload.entries)) return [];
    return payload.entries.filter(isValidEntry);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function writeDevServerEntries(entries: readonly CachedWgslEntry[]): Promise<void> {
  if (!entries.length || !import.meta.env.DEV || import.meta.env.SSR || typeof fetch === 'undefined') return;
  try {
    await fetch(devCacheUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries }),
    });
  } catch {
    // Dev cache persistence is best-effort.
  }
}

/**
 * Persistent WESL -> WGSL cache client.
 * Reads IndexedDB + dev server disk snapshot in parallel during WASM boot,
 * seeds the WASM ShaderCache before pipeline creation starts, and asynchronously
 * persists newly compiled WGSL modules so reloads skip `wesl::compile` and keep
 * identical WGSL bytes for the browser's native WebGPU binary cache.
 */
export class WgslShaderCache {
  private readonly knownKeys = new Set<string>();
  private lastSummary: WgslCacheSummary = {
    knownCount: 0,
    seeded: 0,
    hits: 0,
    misses: 0,
    stale: 0,
  };

  getStatsSummary(): WgslCacheSummary {
    return {
      ...this.lastSummary,
      knownCount: this.knownKeys.size,
    };
  }

  async clearLocalCache(): Promise<boolean> {
    this.knownKeys.clear();
    this.lastSummary = {
      knownCount: 0,
      seeded: 0,
      hits: 0,
      misses: 0,
      stale: 0,
    };
    const db = await openDb();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => {
          db.close();
          resolve(true);
        };
        tx.onerror = () => {
          db.close();
          resolve(false);
        };
        tx.onabort = () => {
          db.close();
          resolve(false);
        };
      } catch {
        db.close();
        resolve(false);
      }
    });
  }

  async loadInitial(): Promise<CachedWgslEntry[]> {
    const [idbRecords, devEntries] = await Promise.all([
      readIdbRecords(),
      readDevServerEntries(),
    ]);

    const merged = new Map<string, CachedWgslEntry>();
    for (const rec of idbRecords) {
      merged.set(rec.key, { key: rec.key, wgsl: rec.wgsl, deps: rec.deps });
      this.knownKeys.add(rec.key);
    }

    const toBackfillIdb: CachedWgslEntry[] = [];
    for (const entry of devEntries) {
      if (!merged.has(entry.key)) {
        merged.set(entry.key, entry);
        this.knownKeys.add(entry.key);
        toBackfillIdb.push(entry);
      }
    }

    // Backfill IndexedDB on devices (e.g. iPad) connecting to a warm dev server.
    if (toBackfillIdb.length > 0) {
      void writeIdbRecords(toBackfillIdb);
    }

    return Array.from(merged.values());
  }

  async persistCompiledJson(entriesJson: string): Promise<number> {
    if (!entriesJson) return 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entriesJson);
    } catch {
      return 0;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) return 0;
    const valid = parsed.filter(isValidEntry);
    if (!valid.length) return 0;
    for (const entry of valid) this.knownKeys.add(entry.key);
    await Promise.all([writeIdbRecords(valid), writeDevServerEntries(valid)]);
    return valid.length;
  }

  logStats(statsJson: string | undefined, seededCount: number, elapsedMs?: number): void {
    if (!statsJson) return;
    try {
      const stats = JSON.parse(statsJson) as Partial<WgslCacheStats>;
      const hits = stats.hits ?? 0;
      const misses = stats.misses ?? 0;
      const stale = stats.stale ?? 0;
      this.lastSummary = {
        knownCount: this.knownKeys.size,
        seeded: seededCount,
        hits,
        misses,
        stale,
      };
      const total = hits + misses;
      const rate = total > 0 ? Math.round((hits / total) * 100) : 100;
      const suffix = elapsedMs !== undefined ? ` in ${Math.round(elapsedMs)}ms` : '';
      dojoConsole.info(
        'wasm',
        'WgslShaderCache',
        `WGSL cache: ${hits}/${total} hit (${rate}%), seeded=${seededCount}, new=${misses}, stale=${stale}${suffix}`,
      );
    } catch {
      // Ignore malformed stats JSON.
    }
  }
}

export const wgslShaderCache = new WgslShaderCache();
