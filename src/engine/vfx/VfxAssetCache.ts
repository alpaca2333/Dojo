import * as THREE from 'three';
import { dojoAssetManager } from '../assets/DojoAssetManager';
import { cloneVfxDoc, normalizeVfxDoc, VfxDocument } from './VfxTypes';

/**
 * Long-lived, strictly read-only cache of parsed/normalized VFX documents & shared
 * external textures. Never stores mutable per-instance playback state, particle pools,
 * or entity references (enforcing Dojo's PIE isolation contract).
 */
export interface ReadonlyCachedVfxAsset {
  readonly path: string;
  readonly doc: Readonly<VfxDocument>;
  readonly loadedAtMs: number;
}

class VfxAssetCache {
  private readonly docCache = new Map<string, ReadonlyCachedVfxAsset>();
  private readonly inFlight = new Map<string, Promise<ReadonlyCachedVfxAsset>>();
  private readonly textureCache = new Map<string, THREE.Texture>();
  private readonly textureLoader = new THREE.TextureLoader();

  public async get(
    assetPath: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyCachedVfxAsset> {
    const key = assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const cached = this.docCache.get(key);
    if (cached) return cached;

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      const doc = await dojoAssetManager.loadVfxDoc(key, signal);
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
    const key = assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const cached = this.docCache.get(key);
    return cached ? cloneVfxDoc(cached.doc) : null;
  }

  public prime(assetPath: string, doc: VfxDocument): void {
    const key = assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
    this.docCache.set(key, {
      path: key,
      doc: Object.freeze(cloneVfxDoc(normalizeVfxDoc(doc))),
      loadedAtMs: Date.now(),
    });
  }

  public resolveExternalTexture(assetPath: string): THREE.Texture | null {
    if (!assetPath || assetPath.startsWith('builtin://')) return null;
    const key = assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const existing = this.textureCache.get(key);
    if (existing) return existing;

    if (typeof window === 'undefined') {
      return null;
    }
    const url = dojoAssetManager.getAssetFileUrl(key);
    const tex = this.textureLoader.load(url);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    this.textureCache.set(key, tex);
    return tex;
  }

  public invalidate(assetPath?: string): void {
    if (!assetPath) {
      this.docCache.clear();
      return;
    }
    const key = assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
    this.docCache.delete(key);
    const tex = this.textureCache.get(key);
    if (tex) {
      tex.dispose();
      this.textureCache.delete(key);
    }
  }

  public disposeAll(): void {
    this.docCache.clear();
    for (const tex of this.textureCache.values()) {
      tex.dispose();
    }
    this.textureCache.clear();
  }
}

export const dojoVfxAssetCache = new VfxAssetCache();
