import { cloneVfxDoc, normalizeVfxDoc, VfxDocument } from './VfxTypes';

/**
 * Pure-data, strictly read-only cache of parsed/normalized `.dvfx.json` documents.
 * Never stores mutable per-instance playback state, particle pools, GPU textures,
 * or entity references (enforcing Dojo's PIE isolation contract & Three-free UI imports).
 */
export interface ReadonlyCachedVfxAsset {
  readonly path: string;
  readonly doc: Readonly<VfxDocument>;
  readonly loadedAtMs: number;
}

export class VfxDocCacheStore {
  private readonly docCache = new Map<string, ReadonlyCachedVfxAsset>();
  private readonly inFlight = new Map<string, Promise<ReadonlyCachedVfxAsset>>();

  public normalizeKey(assetPath: string): string {
    return assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  }

  public async getOrLoad(
    assetPath: string,
    loader: (normalizedKey: string) => Promise<VfxDocument>,
  ): Promise<ReadonlyCachedVfxAsset> {
    const key = this.normalizeKey(assetPath);
    const cached = this.docCache.get(key);
    if (cached) return cached;

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      const doc = await loader(key);
      const entry: ReadonlyCachedVfxAsset = {
        path: key,
        doc: Object.freeze(normalizeVfxDoc(doc)),
        loadedAtMs: Date.now(),
      };
      this.docCache.set(key, entry);
      return entry;
    })();

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(key);
    }
  }

  public getDocCopySync(assetPath: string): VfxDocument | null {
    const key = this.normalizeKey(assetPath);
    const cached = this.docCache.get(key);
    return cached ? cloneVfxDoc(cached.doc) : null;
  }

  public prime(assetPath: string, doc: VfxDocument): void {
    const key = this.normalizeKey(assetPath);
    this.docCache.set(key, {
      path: key,
      doc: Object.freeze(cloneVfxDoc(normalizeVfxDoc(doc))),
      loadedAtMs: Date.now(),
    });
  }

  public invalidate(assetPath?: string): void {
    if (!assetPath) {
      this.docCache.clear();
      return;
    }
    this.docCache.delete(this.normalizeKey(assetPath));
  }

  public clear(): void {
    this.docCache.clear();
  }
}

export const dojoVfxDocCache = new VfxDocCacheStore();
