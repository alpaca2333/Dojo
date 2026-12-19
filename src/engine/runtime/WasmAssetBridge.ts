import type { SceneDocument } from '../scene/SceneTypes';
import type { WasmRuntimeKernel } from './WasmRuntimeKernel';
import { startupProgress } from './StartupProgress';

const MODEL_PREFETCH_GRACE_MS = 250;
export const DEFAULT_SCENE_PATH = 'scenes/AsterPort.dscene.json';

export function normalizeAssetRelPath(relPath: string): string {
  return relPath.trim().replace(/^\/+/, '').replace(/^assets\//, '');
}

/** Collects unique normalized `.dvfx.json` paths referenced by `vfxPlayer` components. */
export function extractSceneVfxPaths(doc: SceneDocument | null | undefined): string[] {
  if (!doc || !Array.isArray(doc.entities)) return [];
  const seen = new Set<string>();
  for (const entity of doc.entities) {
    if (!entity || !Array.isArray(entity.components)) continue;
    for (const comp of entity.components) {
      if (!comp || comp.type !== 'vfxPlayer') continue;
      const raw = typeof comp.props?.vfx === 'string' ? comp.props.vfx : '';
      const norm = normalizeAssetRelPath(raw);
      if (norm) seen.add(norm);
    }
  }
  return Array.from(seen);
}

/** Collects unique normalized `.dprefab.json` paths referenced directly by entities. */
export function extractScenePrefabPaths(doc: SceneDocument | null | undefined): string[] {
  if (!doc || !Array.isArray(doc.entities)) return [];
  const seen = new Set<string>();
  for (const entity of doc.entities) {
    if (!entity || typeof entity.prefab !== 'string') continue;
    const norm = normalizeAssetRelPath(entity.prefab);
    if (norm) seen.add(norm);
  }
  return Array.from(seen);
}

/** Collects unique normalized `.glb`/`.gltf` model paths referenced by `modelMesh` components. */
export function extractSceneModelPaths(doc: SceneDocument | null | undefined): string[] {
  if (!doc || !Array.isArray(doc.entities)) return [];
  const seen = new Set<string>();
  for (const entity of doc.entities) {
    if (!entity || !Array.isArray(entity.components)) continue;
    for (const comp of entity.components) {
      if (!comp || comp.type !== 'modelMesh') continue;
      const props = comp.props;
      if (!props) continue;
      const raw =
        (typeof props.asset === 'string' && props.asset) ||
        (typeof props.modelPath === 'string' && props.modelPath) ||
        (typeof props.path === 'string' && props.path) ||
        (typeof props.model === 'string' && props.model) ||
        '';
      const norm = normalizeAssetRelPath(raw);
      if (norm) seen.add(norm);
    }
  }
  return Array.from(seen);
}

export interface PreparedViewportAssets {
  initialScene: SceneDocument | null;
  initialSessionId: string;
  prefabs: Array<{ path: string; doc: SceneDocument }>;
  vfxDocs: Array<{ path: string; docJson: string }>;
  preloadedAssets: Array<{ path: string; bytes: Uint8Array }>;
}

/**
 * Manages browser-to-WASM asset provisioning: initial parallel prefetching,
 * Prefab/VFX/GLB deduplication, pre-boot queuing, scene load coalescing, and invalidation.
 */
export class WasmAssetBridge {
  private readonly pendingPrefabs = new Map<string, SceneDocument>();
  private readonly registeredPrefabJsons = new Map<string, string>();
  private readonly pendingVfxDocs = new Map<string, string>();
  private readonly registeredVfxPaths = new Set<string>();
  private readonly fetchingVfxPaths = new Set<string>();
  private readonly pendingAssetBytes = new Map<string, Uint8Array>();
  private readonly preloadedAssetPaths = new Set<string>();
  private readonly fetchingModelPaths = new Set<string>();
  private lastLoadedSceneKey: string | null = null;
  private disposed = false;

  constructor(private readonly kernel: WasmRuntimeKernel) {}

  /**
   * Fetches the initial scene (or `DEFAULT_SCENE_PATH` fallback), recursively referenced prefabs,
   * VFX documents, and `.glb` models in parallel with WASM download/compilation.
   */
  public async prepareInitialAssets(
    base: string,
    activeScene: { id: string; doc: SceneDocument } | null,
    fallbackScenePath: string = DEFAULT_SCENE_PATH,
  ): Promise<PreparedViewportAssets> {
    let initialScene: SceneDocument | null = activeScene?.doc ?? null;
    let initialSessionId = activeScene?.id ?? fallbackScenePath;
    if (!initialScene) {
      try {
        const res = await fetch(`${base}/${fallbackScenePath}`);
        if (res.ok) {
          initialScene = (await res.json()) as SceneDocument;
          initialSessionId = fallbackScenePath;
        }
      } catch {
        // ignore missing fallback scene
      }
    }

    const prefabs: Array<{ path: string; doc: SceneDocument }> = [];
    const visitedPrefabs = new Set<string>();
    const walkPrefabs = async (doc: SceneDocument | null): Promise<void> => {
      if (!doc) return;
      const refs = extractScenePrefabPaths(doc).filter((p) => !visitedPrefabs.has(p));
      if (refs.length === 0) return;
      for (const p of refs) visitedPrefabs.add(p);
      const loadedDocs: SceneDocument[] = [];
      await Promise.all(
        refs.map(async (p) => {
          try {
            const res = await fetch(`${base}/${p}`);
            if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
            const pDoc = (await res.json()) as SceneDocument;
            prefabs.push({ path: p, doc: pDoc });
            loadedDocs.push(pDoc);
          } catch (error) {
            startupProgress.fail(error);
          }
        }),
      );
      if (loadedDocs.length > 0) {
        await Promise.all(loadedDocs.map((child) => walkPrefabs(child)));
      }
    };
    await walkPrefabs(initialScene);

    const vfxPathSet = new Set<string>();
    const modelPathSet = new Set<string>();
    for (const p of extractSceneVfxPaths(initialScene)) vfxPathSet.add(p);
    for (const m of extractSceneModelPaths(initialScene)) modelPathSet.add(m);
    for (const prefab of prefabs) {
      for (const p of extractSceneVfxPaths(prefab.doc)) vfxPathSet.add(p);
      for (const m of extractSceneModelPaths(prefab.doc)) modelPathSet.add(m);
    }

    const preloadedAssets: Array<{ path: string; bytes: Uint8Array }> = [];
    let finishedPrepare = false;
    const modelPrefetchPromise = Promise.all(
      Array.from(modelPathSet).map(async (modelPath) => {
        try {
          const res = await fetch(`${base}/${modelPath}`, { priority: 'high' } as RequestInit);
          if (!res.ok) return;
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          if (finishedPrepare) {
            this.preloadAssetBytes(modelPath, bytes);
          } else {
            preloadedAssets.push({ path: modelPath, bytes });
          }
        } catch {
          // Bevy AssetServer falls back to HttpWasmAssetReader if prefetch fails.
        }
      }),
    );

    const vfxDocs: Array<{ path: string; docJson: string }> = [];
    await Promise.all(
      Array.from(vfxPathSet).map(async (v) => {
        try {
          const res = await fetch(`${base}/${v}`);
          if (!res.ok) throw new Error(`${v}: HTTP ${res.status}`);
          vfxDocs.push({ path: v, docJson: await res.text() });
        } catch (error) {
          startupProgress.fail(error);
        }
      }),
    );

    if (modelPathSet.size > 0) {
      await Promise.race([
        modelPrefetchPromise,
        new Promise<void>((resolve) => window.setTimeout(resolve, MODEL_PREFETCH_GRACE_MS)),
      ]);
    }
    finishedPrepare = true;

    return {
      initialScene,
      initialSessionId,
      prefabs,
      vfxDocs,
      preloadedAssets,
    };
  }

  /** Flushes prepared and queued prefabs, VFX docs, and raw asset bytes into the initialized WASM kernel. */
  public flushPreparedAndPending(prepared?: PreparedViewportAssets): void {
    if (this.disposed || !this.kernel.isReadyForInjection) return;

    if (prepared) {
      for (const p of prepared.prefabs) {
        this.registerPrefab(p.path, p.doc);
      }
      for (const v of prepared.vfxDocs) {
        this.registerVfx(v.path, v.docJson);
      }
      for (const asset of prepared.preloadedAssets) {
        this.preloadAssetBytes(asset.path, asset.bytes);
      }
    }

    if (this.pendingPrefabs.size > 0) {
      for (const [pPath, pDoc] of this.pendingPrefabs) {
        const json = JSON.stringify(pDoc);
        if (this.registeredPrefabJsons.get(pPath) !== json) {
          this.kernel.registerJsonAsset('prefab', pPath, json);
          this.registeredPrefabJsons.set(pPath, json);
        }
      }
      this.pendingPrefabs.clear();
    }

    if (this.pendingVfxDocs.size > 0) {
      for (const [vPath, vJson] of this.pendingVfxDocs) {
        this.kernel.registerJsonAsset('vfx', vPath, vJson);
        this.registeredVfxPaths.add(vPath);
      }
      this.pendingVfxDocs.clear();
    }

    if (this.pendingAssetBytes.size > 0) {
      for (const [aPath, aBytes] of this.pendingAssetBytes) {
        this.kernel.preloadAssetBytes(aPath, aBytes);
        this.preloadedAssetPaths.add(aPath);
      }
      this.pendingAssetBytes.clear();
    }
  }

  public registerPrefab(relPath: string, doc: SceneDocument): void {
    if (this.disposed) return;
    const norm = normalizeAssetRelPath(relPath);
    if (!norm) return;
    const json = JSON.stringify(doc);
    if (this.registeredPrefabJsons.get(norm) === json) return;
    this.lastLoadedSceneKey = null;
    if (!this.kernel.isReadyForInjection) {
      this.pendingPrefabs.set(norm, doc);
      return;
    }
    this.kernel.registerJsonAsset('prefab', norm, json);
    this.registeredPrefabJsons.set(norm, json);
  }

  public registerVfx(relPath: string, docJson: string): void {
    if (this.disposed) return;
    const norm = normalizeAssetRelPath(relPath);
    if (!norm) return;
    if (!this.kernel.isReadyForInjection) {
      this.pendingVfxDocs.set(norm, docJson);
      return;
    }
    this.kernel.registerJsonAsset('vfx', norm, docJson);
    this.registeredVfxPaths.add(norm);
  }

  public preloadAssetBytes(relPath: string, bytes: Uint8Array): void {
    if (this.disposed) return;
    const norm = normalizeAssetRelPath(relPath);
    if (!norm || bytes.byteLength === 0) return;
    this.preloadedAssetPaths.add(norm);
    if (!this.kernel.isReadyForInjection) {
      this.pendingAssetBytes.set(norm, bytes);
      return;
    }
    this.kernel.preloadAssetBytes(norm, bytes);
  }

  public loadScene(sessionId: string, doc: SceneDocument): void {
    if (this.disposed) return;
    this.preloadSceneVfx(doc);
    this.preloadSceneModels(doc);
    const sceneKey = `${sessionId}\0${JSON.stringify(doc)}`;
    if (this.kernel.isStarted && sceneKey === this.lastLoadedSceneKey) {
      return;
    }
    if (this.kernel.isStarted) {
      this.lastLoadedSceneKey = sceneKey;
    }
    this.kernel.sendCommand({ type: 'LoadScene', sessionId, doc });
  }

  public invalidateAsset(assetPath: string): void {
    const norm = normalizeAssetRelPath(assetPath);
    if (!norm) {
      this.preloadedAssetPaths.clear();
      this.pendingAssetBytes.clear();
      this.registeredPrefabJsons.clear();
      this.registeredVfxPaths.clear();
      this.lastLoadedSceneKey = null;
    } else {
      this.preloadedAssetPaths.delete(norm);
      this.pendingAssetBytes.delete(norm);
      this.registeredPrefabJsons.delete(norm);
      this.registeredVfxPaths.delete(norm);
      const lower = norm.toLowerCase();
      if (lower.endsWith('.dprefab.json') || lower.endsWith('.glb') || lower.endsWith('.gltf')) {
        this.lastLoadedSceneKey = null;
      }
    }
    this.kernel.evictPreloadedAsset(norm);
    this.kernel.sendCommand({ type: 'InvalidateAsset', assetPath: norm });
  }

  private preloadSceneVfx(doc: SceneDocument): void {
    if (typeof fetch !== 'function') return;
    const paths = extractSceneVfxPaths(doc);
    const base = this.kernel.getAssetsBaseUrl().replace(/\/+$/, '');
    for (const vfxPath of paths) {
      if (this.registeredVfxPaths.has(vfxPath) || this.fetchingVfxPaths.has(vfxPath)) {
        continue;
      }
      this.fetchingVfxPaths.add(vfxPath);
      void fetch(`${base}/${vfxPath}`)
        .then((res) => {
          if (!res.ok) throw new Error(`${vfxPath}: HTTP ${res.status}`);
          return res.text();
        })
        .then((docJson) => {
          if (docJson && !this.disposed) {
            this.registerVfx(vfxPath, docJson);
          }
        })
        .catch(error => startupProgress.fail(error))
        .finally(() => {
          this.fetchingVfxPaths.delete(vfxPath);
        });
    }
  }

  private preloadSceneModels(doc: SceneDocument): void {
    if (typeof fetch !== 'function') return;
    const paths = extractSceneModelPaths(doc);
    const base = this.kernel.getAssetsBaseUrl().replace(/\/+$/, '');
    for (const modelPath of paths) {
      if (this.preloadedAssetPaths.has(modelPath) || this.fetchingModelPaths.has(modelPath)) {
        continue;
      }
      this.fetchingModelPaths.add(modelPath);
      void fetch(`${base}/${modelPath}`, { priority: 'high' } as RequestInit)
        .then((res) => (res.ok ? res.arrayBuffer() : null))
        .then((buf) => {
          if (buf && !this.disposed) {
            this.preloadAssetBytes(modelPath, new Uint8Array(buf));
          }
        })
        .catch(() => {
          // Bevy AssetServer will still fall back to HttpWasmAssetReader if prefetch fails.
        })
        .finally(() => {
          this.fetchingModelPaths.delete(modelPath);
        });
    }
  }

  public getPendingLoadCount(): number {
    return this.fetchingModelPaths.size + this.fetchingVfxPaths.size;
  }

  public dispose(): void {
    this.disposed = true;
    this.pendingPrefabs.clear();
    this.registeredPrefabJsons.clear();
    this.pendingVfxDocs.clear();
    this.registeredVfxPaths.clear();
    this.fetchingVfxPaths.clear();
    this.pendingAssetBytes.clear();
    this.preloadedAssetPaths.clear();
    this.fetchingModelPaths.clear();
    this.lastLoadedSceneKey = null;
  }
}

let sharedAssetBridge: WasmAssetBridge | null = null;

export function ensureSharedWasmAssetBridge(kernel: WasmRuntimeKernel): WasmAssetBridge {
  if (!sharedAssetBridge) {
    sharedAssetBridge = new WasmAssetBridge(kernel);
  }
  return sharedAssetBridge;
}
