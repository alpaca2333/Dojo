import { describeConsoleError, dojoConsole } from '../ConsoleStore';
import { DojoModelMeta, createDefaultModelMeta } from './ModelMeta';
import type { ReferencePage, ReferenceQuery } from './AssetReferences';
import type { AssetRenameParticipant, AssetRenameResult, RenameDocument } from './AssetRename';
import { parseGlbForImport, readGltfContainer } from './GlbPureParser';
import { detachMaterial } from './MaterialExtraction';
import type { SelectAnimationImportMesh, SkeletalMeshAsset } from './SkeletalMeshBinding';
import {
  DanimAsset,
  DanimDocument,
  decodeDanim,
  encodeDanim,
} from '../anim/DanimFormat';
import { bakeDanimFromThreeClip } from '../anim/DanimThreeBaker';
import { DojoAnimClip } from '../anim/AnimClip';
import { DojoSkeleton } from '../anim/Skeleton';
import {
  PoseSearchChooserDoc,
  PoseSearchDatabaseDoc,
  PoseSearchNormalizationSetDoc,
  PoseSearchSchemaDoc,
} from '../motionmatching/MotionMatchingTypes';
import {
  compilePoseSearchSchema,
  createDefaultPoseSearchSchema,
} from '../motionmatching/PoseSearchSchema';
import {
  ExtractedDatabaseRawFeatures,
  NormalizationSetBuildResult,
  PoseSearchIndex,
  assemblePoseSearchIndexFromRaw,
  buildNormalizedPoseSearchIndices,
  buildPoseSearchIndex,
  createDefaultPoseSearchDatabase,
  createDefaultPoseSearchNormalizationSet,
  extractDatabaseRawFeatures,
} from '../motionmatching/PoseSearchIndex';
import {
  collectChooserDatabasePaths,
  createDefaultPoseSearchChooser,
} from '../motionmatching/PoseSearchChooser';
import {
  MotionMatchingRuntimeBundle,
  dojoMotionAssetCache,
} from '../motionmatching/MotionMatchingAssetCache';
export type { MotionMatchingRuntimeBundle };
import {
  AnimBlueprintDoc,
  createDefaultAnimBlueprintDoc,
  normalizeAnimBlueprintDoc,
} from '../anim/pipeline/AnimBlueprintTypes';
import {
  VfxDocument,
  createDefaultVfxDoc,
  normalizeVfxDoc,
} from '../vfx/VfxTypes';
import {
  SceneDocument,
  createEmptyPrefabDoc,
  createEmptySceneDoc,
  normalizeSceneDoc,
} from '../scene/SceneTypes';
import type { PropSchemaMap } from '../scene/PropSchema';
import type { DataSchemaDefinition } from '../data/DataSchema';
import {
  createDataSchemaTemplate,
  dataSchemaRegistry,
} from '../data/DataSchemaRegistry';
import {
  DataAssetDocument,
  DataTableDocument,
  createDefaultDataAssetDoc,
  createDefaultDataTableDoc,
  normalizeDataAssetDoc,
  normalizeDataTableDoc,
} from '../data/DataAssetTypes';
import { createScriptTemplate, scriptRegistry } from '../scripting/ScriptRegistry';

/** A prefix-only gateway never forwards a site-root `/__dojo_assets` request. */
function assetApiUrl(pathAndQuery: string): string {
  const base = import.meta.env.BASE_URL || '/';
  const normBase = base.endsWith('/') ? base : `${base}/`;
  return `${normBase}${pathAndQuery.replace(/^\/+/, '')}`;
}

export type AssetKind =
  | 'scene'
  | 'prefab'
  | 'script'
  | 'data_schema'
  | 'data_asset'
  | 'data_table'
  | 'model'
  | 'animation'
  | 'pose_schema'
  | 'motion_db'
  | 'normalization_set'
  | 'motion_chooser'
  | 'anim_blueprint'
  | 'vfx'
  | 'cloth'
  | 'material'
  | 'texture'
  | 'shader'
  | 'physics';

export interface ScriptDiagnostic {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 'error' | 'warning';
  code: number;
  message: string;
}

export interface ScriptUsageRef {
  assetPath: string;
  assetName: string;
  assetKind: 'scene' | 'prefab';
  entityId: string;
  entityName: string;
}

export type MotionLoadPhase =
  | 'metadata'
  | 'downloading'
  | 'extracting'
  | 'indexing';

export interface MotionLoadProgress {
  phase: MotionLoadPhase;
  /** Normalized progress within the current phase in `[0, 1]`. */
  phaseProgress: number;
  completed: number;
  total: number;
  /** Cumulative animation bytes downloaded so far (for `downloading` phase). */
  loadedBytes?: number;
}

export interface ByteDownloadProgress {
  loadedBytes: number;
  totalBytes?: number;
}

export interface AssetEntry {
  path: string;
  dir: string;
  name: string;
  fileName: string;
  ext: string;
  kind: AssetKind;
  size: number;
  mtimeMs: number;
  metaPath?: string;
  thumbnailPath?: string;
}

export interface AssetCatalog {
  folders: string[];
  entries: AssetEntry[];
}

export interface ImportReport {
  importedPaths: string[];
  messages: string[];
}

export interface AssetChangeEvent {
  revision: number;
  paths: string[];
  ts: number;
  reason?: 'fs' | 'reconnect' | 'reload' | 'manual';
  /** Paths to refresh in editors, excluding this window's saves and committed rename migrations. */
  editorPaths?: string[];
  /** The freshly downloaded source for a manual Code workspace reload. */
  scriptSource?: string;
}

function getModelMetaPath(modelPath: string): string {
  return modelPath.replace(/\.(glb|gltf)$/i, '') + '.dmesh.json';
}

function joinAssetPath(dir: string, fileName: string): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, '');
  return cleanDir ? `${cleanDir}/${fileName}` : fileName;
}

function sanitizeBaseName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5.]+/g, '_');
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const FETCH_MAX_RETRIES = 3;
const METADATA_FETCH_CONCURRENCY = 6;
const ANIM_FETCH_CONCURRENCY = 8;

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

class NonRetryableHttpError extends Error {
  public readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'NonRetryableHttpError';
    this.status = status;
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  workerFn: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  throwIfAborted(signal);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      throwIfAborted(signal);
      const idx = cursor++;
      if (idx >= items.length) break;
      await workerFn(items[idx], idx);
    }
  };
  const count = Math.max(1, Math.min(concurrency, items.length));
  const workers: Promise<void>[] = [];
  for (let i = 0; i < count; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
}

export class DojoAssetManager {
  private readonly referenceListeners = new Set<() => void>();

  public subscribeReferences(listener: () => void): () => void {
    this.referenceListeners.add(listener);
    this.ensureEventSource();
    return () => {
      this.referenceListeners.delete(listener);
      this.closeUnusedStream();
    };
  }

  private closeUnusedStream() {
    if (!this.referenceListeners.size && !this.changeListeners.size && !this.renameParticipant) {
      this.eventSource?.close();
      this.eventSource = null;
      this.hasConnectedOnce = false;
    }
  }

  public async queryReferences(query: ReferenceQuery, signal?: AbortSignal): Promise<ReferencePage> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const res = await fetch(assetApiUrl(`__dojo_assets/references?${params}`), { signal, cache: 'no-store' });
    if (!res.ok) throw Error(res.status === 409 ? 'Index changed' : `Reference query failed (${res.status})`);
    return res.json();
  }

  public async rebuildReferences() {
    const res = await fetch(assetApiUrl('__dojo_assets/references/rebuild'), { method: 'POST' });
    if (!res.ok) throw Error(`Index rebuild failed (${res.status})`);
  }
  private readonly changeListeners = new Set<(event: AssetChangeEvent) => void>();
  private readonly prefabCache = new Map<string, SceneDocument>();
  private prefabsLoaded = false;
  private preloadPrefabsInFlight: Promise<void> | null = null;
  private listAssetsInFlight: Promise<AssetCatalog> | null = null;
  private eventSource: EventSource | null = null;
  private hasConnectedOnce = false;
  private lastRevision = -1;
  private lastServerId: string | null = null;
  private renameProtocol = 0;
  private readonly clientId = globalThis.crypto?.randomUUID?.() ?? `editor-${Date.now()}-${Math.random()}`;
  private renameParticipant: AssetRenameParticipant | null = null;
  private renameInProgress = false;
  private remoteRenameId: string | null = null;
  private readonly deferredAssetChanges: AssetChangeEvent[] = [];

  /** Bypass the HTTP cache for an explicit reload; publish only after the read succeeds. */
  public async reloadAsset(entry: AssetEntry, canApply: () => boolean | Promise<boolean> = () => true): Promise<boolean> {
    if (this.renameInProgress) throw Error('Asset rename in progress; retry reload.');
    const bytes = await this.readFileArrayBuffer(entry.path, undefined, undefined, 'reload');
    if (!await canApply()) return false;
    if (this.renameInProgress) throw Error('Asset rename in progress; retry reload.');
    this.emitAssetChange({
      revision: this.lastRevision,
      paths: entry.metaPath ? [entry.path, entry.metaPath] : [entry.path],
      ts: Date.now(),
      reason: 'manual',
      scriptSource: entry.kind === 'script' || entry.kind === 'data_schema'
        ? new TextDecoder().decode(bytes) : undefined,
    });
    return true;
  }

  public registerRenameParticipant(participant: AssetRenameParticipant): () => void {
    this.renameParticipant = participant;
    this.eventSource?.close();
    this.eventSource = null;
    this.ensureEventSource();
    return () => {
      if (this.renameParticipant !== participant) return;
      this.renameParticipant = null;
      this.eventSource?.close();
      this.eventSource = null;
      if (this.changeListeners.size || this.referenceListeners.size) this.ensureEventSource();
    };
  }

  private beginRename(): RenameDocument[] {
    if (this.renameInProgress) throw Error('Another rename is running.');
    this.renameInProgress = true;
    try { return this.renameParticipant?.prepare() ?? []; }
    catch (error) { this.renameInProgress = false; throw error; }
  }

  private finishRename(result: AssetRenameResult | null): void {
    const movedTsPaths: string[] = [];
    try {
      if (result) {
        this.prefabCache.clear();
        this.prefabsLoaded = false;
        const allMoved = result.moves.flat();
        if (allMoved.length) {
          dojoMotionAssetCache.invalidateByAssetPaths(allMoved);
          for (const p of allMoved) {
            this.skeletalMeshCache.delete(p);
            if (p.toLowerCase().endsWith('.ts')) movedTsPaths.push(p);
          }
        }
      }
      this.renameParticipant?.finish(result);
    } finally {
      this.renameInProgress = false;
      this.remoteRenameId = null;
      if (movedTsPaths.length) {
        void scriptRegistry.reloadChanged(movedTsPaths);
        void dataSchemaRegistry.reloadChanged(movedTsPaths);
      }
      for (const event of this.deferredAssetChanges.splice(0)) this.emitAssetChange(event);
    }
  }

  /**
   * Subscribes to live filesystem changes under `assets/` via the Vite plugin's SSE stream
   * (`/__dojo_assets/events`). Lazily opens a shared EventSource and closes it when no
   * listeners remain.
   */
  public subscribeAssetChanges(
    listener: (event: AssetChangeEvent) => void,
  ): () => void {
    this.changeListeners.add(listener);
    this.ensureEventSource();

    return () => {
      this.changeListeners.delete(listener);
      this.closeUnusedStream();
    };
  }

  private emitAssetChange(event: AssetChangeEvent): void {
    if (this.renameInProgress) { this.deferredAssetChanges.push(event); return; }
    const editorPaths = event.editorPaths ?? event.paths;
    if (editorPaths.some(path => path.toLowerCase().endsWith('.ts'))) {
      void scriptRegistry.reloadChanged(editorPaths);
      void dataSchemaRegistry.reloadChanged(editorPaths);
    }
    for (const path of event.paths) this.skeletalMeshCache.delete(path);
    if (!event.paths.length) this.skeletalMeshCache.clear();
    if (
      event.paths.length === 0 ||
      event.paths.some((p) => p.toLowerCase().endsWith('.dprefab.json'))
    ) {
      this.prefabsLoaded = false;
      if (event.paths.length === 0) {
        this.prefabCache.clear();
      } else {
        for (const p of event.paths) {
          if (p.toLowerCase().endsWith('.dprefab.json')) {
            const clean = p.replace(/\\/g, '/').replace(/^\/+/, '');
            this.prefabCache.delete(clean);
          }
        }
      }
    }
    for (const listener of Array.from(this.changeListeners)) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private ensureEventSource(): void {
    if (this.eventSource || typeof EventSource === 'undefined') return;

    this.renameProtocol = 0;
    const es = new EventSource(assetApiUrl(`__dojo_assets/events?clientId=${encodeURIComponent(this.clientId)}${this.renameParticipant ? '&drafts=1' : ''}`));
    this.eventSource = es;

    es.addEventListener('rename-prepare', async event => {
      const { id } = JSON.parse((event as MessageEvent).data);
      let documents: RenameDocument[] = [];
      let error: string | undefined;
      try {
        documents = this.beginRename();
        this.remoteRenameId = id;
      } catch (err) { error = err instanceof Error ? err.message : String(err); }
      try {
        const response = await fetch(assetApiUrl('__dojo_assets/rename/participate'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId: this.clientId, id, documents, error }),
        });
        if (!response.ok && this.remoteRenameId === id) this.finishRename(null);
      } catch {
        if (this.remoteRenameId === id) this.finishRename(null);
      }
    });
    es.addEventListener('rename-finished', event => {
      const { id, result } = JSON.parse((event as MessageEvent).data);
      if (this.remoteRenameId === id) this.finishRename(result);
    });
    es.addEventListener('error', () => {
      if (this.remoteRenameId) this.finishRename(null);
    });

    const refreshReferences = () => { for (const notify of this.referenceListeners) notify(); };
    es.addEventListener('references-changed', refreshReferences);
    es.addEventListener('connected', (evt) => {
      refreshReferences();
      let rev = 0;
      let serverId: string | null = null;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as {
          revision?: number;
          renameDrafts?: number;
          serverId?: string;
        };
        this.renameProtocol = parsed.renameDrafts ?? 0;
        rev = parsed.revision ?? 0;
        serverId = typeof parsed.serverId === 'string' && parsed.serverId.length > 0
          ? parsed.serverId
          : null;
      } catch {
        rev = 0;
      }
      const isReconnect = this.hasConnectedOnce;
      const revChanged = this.lastRevision >= 0 && rev !== this.lastRevision;
      const serverChanged =
        serverId !== null && this.lastServerId !== null && serverId !== this.lastServerId;
      // Same Vite instance + same revision means the SSE stream only reconnected after a
      // transport hiccup (or rename-participant toggle) with zero filesystem changes; avoid
      // wiping live runtime asset caches.
      const shouldInvalidate =
        revChanged || serverChanged || (isReconnect && serverId === null);
      this.hasConnectedOnce = true;
      this.lastRevision = rev;
      if (serverId !== null) this.lastServerId = serverId;
      if (shouldInvalidate) {
        this.emitAssetChange({
          revision: rev,
          paths: [],
          ts: Date.now(),
          reason: 'reconnect',
        });
      }
    });

    es.addEventListener('assets-changed', (evt) => {
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as {
          revision?: number;
          paths?: string[];
          ts?: number;
          reason?: 'fs' | 'reload';
          writes?: Array<[string, string]>;
        };
        const rev = parsed.revision ?? this.lastRevision + 1;
        this.lastRevision = rev;
        const paths = parsed.paths ?? [];
        const handledPaths = new Set(parsed.writes?.filter(([, writer]) => writer === '' || writer === this.clientId).map(([path]) => path));
        this.emitAssetChange({
          revision: rev,
          paths,
          editorPaths: paths.filter(path => !handledPaths.has(path)),
          ts: parsed.ts ?? Date.now(),
          reason: parsed.reason === 'reload' ? 'reload' : 'fs',
        });
      } catch {
        this.emitAssetChange({
          revision: this.lastRevision + 1,
          paths: [],
          ts: Date.now(),
          reason: 'fs',
        });
      }
    });
  }

  public async listAssets(): Promise<AssetCatalog> {
    if (this.listAssetsInFlight) {
      return this.listAssetsInFlight;
    }
    const req = (async () => {
      const res = await fetch(assetApiUrl('__dojo_assets/list'), { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Failed to list assets (${res.status})`);
      }
      return (await res.json()) as AssetCatalog;
    })();
    this.listAssetsInFlight = req;
    try {
      return await req;
    } finally {
      if (this.listAssetsInFlight === req) {
        this.listAssetsInFlight = null;
      }
    }
  }

  public async readFileArrayBuffer(
    relPath: string,
    onProgress?: (progress: ByteDownloadProgress) => void,
    signal?: AbortSignal,
    cache: 'no-cache' | 'reload' = 'no-cache',
  ): Promise<ArrayBuffer> {
    const url = assetApiUrl(`__dojo_assets/file?path=${encodeURIComponent(relPath)}`);
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
      throwIfAborted(signal);
      try {
        const res = await fetch(url, { cache, signal });
        if (!res.ok) {
          const msg = `Failed to read "${relPath}" (${res.status})`;
          if (!isRetryableHttpStatus(res.status)) {
            throw new NonRetryableHttpError(msg, res.status);
          }
          lastError = new Error(msg);
        } else if (!onProgress || !res.body) {
          const buf = await res.arrayBuffer();
          const contentLenHeader = res.headers.get('content-length');
          const hasEncoding = Boolean(res.headers.get('content-encoding'));
          const parsedTotal = contentLenHeader ? Number(contentLenHeader) : NaN;
          if (
            !hasEncoding &&
            Number.isFinite(parsedTotal) &&
            parsedTotal > 0 &&
            buf.byteLength !== parsedTotal
          ) {
            throw new Error(
              `Truncated read for "${relPath}" (${buf.byteLength}/${parsedTotal} bytes)`,
            );
          }
          onProgress?.({ loadedBytes: buf.byteLength, totalBytes: buf.byteLength });
          return buf;
        } else {
          const contentLenHeader = res.headers.get('content-length');
          const hasEncoding = Boolean(res.headers.get('content-encoding'));
          const parsedTotal = contentLenHeader ? Number(contentLenHeader) : NaN;
          const totalBytes =
            Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined;

          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let loadedBytes = 0;
          onProgress({ loadedBytes: 0, totalBytes });

          try {
            while (true) {
              throwIfAborted(signal);
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                chunks.push(value);
                loadedBytes += value.byteLength;
                onProgress({ loadedBytes, totalBytes });
              }
            }
          } catch (readErr) {
            void reader.cancel().catch(() => {});
            throw readErr;
          }

          if (!hasEncoding && totalBytes !== undefined && loadedBytes !== totalBytes) {
            throw new Error(
              `Truncated stream for "${relPath}" (${loadedBytes}/${totalBytes} bytes)`,
            );
          }

          const merged = new Uint8Array(loadedBytes);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          onProgress({ loadedBytes, totalBytes: totalBytes ?? loadedBytes });
          return merged.buffer;
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw createAbortError();
        }
        if (err instanceof NonRetryableHttpError) {
          throw err;
        }
        lastError = err;
      }

      if (attempt < FETCH_MAX_RETRIES) {
        const backoffMs = 120 * Math.pow(2, attempt) + Math.floor(Math.random() * 60);
        await sleepWithSignal(backoffMs, signal);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to read "${relPath}"`);
  }

  public async readFileText(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const url = assetApiUrl(`__dojo_assets/file?path=${encodeURIComponent(relPath)}`);
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
      throwIfAborted(signal);
      try {
        const res = await fetch(url, { cache: 'no-cache', signal });
        if (res.status === 404) return null;
        if (!res.ok) {
          const msg = `Failed to read "${relPath}" (${res.status})`;
          if (!isRetryableHttpStatus(res.status)) {
            throw new NonRetryableHttpError(msg, res.status);
          }
          lastError = new Error(msg);
        } else {
          return await res.text();
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw createAbortError();
        }
        if (err instanceof NonRetryableHttpError) {
          throw err;
        }
        lastError = err;
      }

      if (attempt < FETCH_MAX_RETRIES) {
        const backoffMs = 120 * Math.pow(2, attempt) + Math.floor(Math.random() * 60);
        await sleepWithSignal(backoffMs, signal);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to read "${relPath}"`);
  }

  public async writeFileBytes(
    relPath: string,
    bytes: Uint8Array | ArrayBuffer,
  ): Promise<void> {
    const body =
      bytes instanceof Uint8Array
        ? new Uint8Array(bytes).buffer
        : bytes;
    const res = await fetch(
      assetApiUrl(`__dojo_assets/file?path=${encodeURIComponent(relPath)}&clientId=${encodeURIComponent(this.clientId)}`),
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      },
    );
    if (!res.ok) {
      const msg = await res.text();
      throw new Error(`Failed to write "${relPath}": ${msg}`);
    }
  }

  public async writeFileJson(relPath: string, data: unknown): Promise<void> {
    const text = JSON.stringify(data, null, 2) + '\n';
    const bytes = new TextEncoder().encode(text);
    await this.writeFileBytes(relPath, bytes);
  }

  public async createFolder(relPath: string): Promise<void> {
    const res = await fetch(assetApiUrl('__dojo_assets/mkdir'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relPath }),
    });
    if (!res.ok) {
      throw new Error(`Failed to create folder "${relPath}"`);
    }
  }

  public async deletePath(relPath: string): Promise<void> {
    const res = await fetch(
      assetApiUrl(`__dojo_assets/file?path=${encodeURIComponent(relPath)}`),
      { method: 'DELETE' },
    );
    if (!res.ok) {
      throw new Error(`Failed to delete "${relPath}"`);
    }
  }

  private async runAssetRenameTransaction(
    endpoint: string,
    payload: Record<string, unknown>,
    failMessage: string,
  ): Promise<AssetRenameResult> {
    this.ensureEventSource();
    const stream = this.eventSource;
    if (stream && stream.readyState === EventSource.CONNECTING) await new Promise<void>((resolve, reject) => {
      const ready = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { stream.removeEventListener('connected', ready); reject(Error('Editor connection is not ready; retry.')); }, 8000);
      stream.addEventListener('connected', ready, { once: true });
    });
    if (stream && this.renameProtocol !== 1) throw Error('The dev server does not support draft-aware renaming; restart it before renaming.');
    const documents = this.beginRename();
    let result: AssetRenameResult | null = null;
    try {
      const res = await fetch(assetApiUrl(endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, documents, clientId: this.clientId }),
      });
      const response = await res.json();
      if (!res.ok) throw new Error(response.error || failMessage);
      result = response;
      return result!;
    } finally {
      this.finishRename(result);
    }
  }

  public async renamePath(from: string, to: string): Promise<AssetRenameResult> {
    return this.runAssetRenameTransaction(
      '__dojo_assets/rename',
      { from, to },
      `Failed to rename "${from}" -> "${to}"`,
    );
  }

  public async movePaths(items: readonly string[], targetDir: string): Promise<AssetRenameResult> {
    return this.runAssetRenameTransaction(
      '__dojo_assets/move',
      { items, targetDir },
      `Failed to move ${items.length} item(s) to "${targetDir || 'assets/'}"`,
    );
  }

  public async saveModelMeta(
    modelPath: string,
    meta: DojoModelMeta,
  ): Promise<string> {
    const metaPath = getModelMetaPath(modelPath);
    await this.writeFileJson(metaPath, meta);
    return metaPath;
  }

  private readonly skeletalMeshCache = new Map<string, { stamp: string; value: Promise<SkeletalMeshAsset | null> }>();

  /** Inspect actual skin joints; static GLBs must never appear as animation preview meshes. */
  public async listSkeletalMeshes(catalog?: AssetCatalog): Promise<SkeletalMeshAsset[]> {
    const entries = (catalog ?? await this.listAssets()).entries.filter((entry) => entry.kind === 'model');
    const paths = new Set(entries.map((entry) => entry.path));
    for (const path of this.skeletalMeshCache.keys()) {
      if (!paths.has(path)) this.skeletalMeshCache.delete(path);
    }
    const meshes: SkeletalMeshAsset[] = [];
    await runWithConcurrency(entries, METADATA_FETCH_CONCURRENCY, async (entry) => {
      const stamp = `${entry.size}:${entry.mtimeMs}`;
      let cached = this.skeletalMeshCache.get(entry.path);
      if (!cached || cached.stamp !== stamp) {
        const value = (async () => {
          const parsed = parseGlbForImport(await this.readFileArrayBuffer(entry.path));
          if (!parsed.hasSkinnedMesh || !parsed.skeleton?.boneCount) return null;
          return { path: entry.path, name: entry.name, dir: entry.dir,
            boneNames: parsed.skeleton.bones.map((bone) => bone.name) };
        })();
        cached = { stamp, value };
        this.skeletalMeshCache.set(entry.path, cached);
      }
      try {
        const mesh = await cached.value;
        if (mesh) meshes.push(mesh);
      } catch (error) {
        this.skeletalMeshCache.delete(entry.path);
        dojoConsole.warn('assets', 'DojoAssetManager', `Could not inspect skeletal mesh "${entry.path}": ${String(error)}`);
      }
    });
    return meshes.sort((a, b) => a.path.localeCompare(b.path));
  }

  public async loadAnimation(
    animPath: string,
    signal?: AbortSignal,
  ): Promise<DojoAnimClip> {
    const { clip } = await this.loadAnimationWithSize(animPath, signal);
    return clip;
  }

  private async loadAnimationWithSize(
    animPath: string,
    signal?: AbortSignal,
  ): Promise<{ clip: DojoAnimClip; byteLength: number }> {
    const buffer = await this.readFileArrayBuffer(animPath, undefined, signal);
    const danimAsset = decodeDanim(buffer);
    return {
      clip: DojoAnimClip.fromDanimAsset(danimAsset, animPath),
      byteLength: buffer.byteLength,
    };
  }

  public async saveAnimation(
    animPath: string,
    danim: DanimAsset,
  ): Promise<void> {
    const encoded = encodeDanim(danim.doc, danim.binary);
    await this.writeFileBytes(animPath, encoded);
    dojoMotionAssetCache.invalidateByAssetPaths([animPath]);
  }

  public async loadPoseSchema(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<PoseSearchSchemaDoc> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`Pose Search Schema not found: "${relPath}"`);
    }
    return JSON.parse(text) as PoseSearchSchemaDoc;
  }

  public async savePoseSchema(
    relPath: string,
    doc: PoseSearchSchemaDoc,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
    dojoMotionAssetCache.invalidateByAssetPaths([relPath]);
  }

  public async createPoseSchema(
    dir: string,
    name: string,
  ): Promise<string> {
    const cleanName = sanitizeBaseName(name.replace(/\.dschema\.json$/i, '')) || 'PSS_NewSchema';
    const destDir = dir || 'motion';
    const relPath = joinAssetPath(destDir, `${cleanName}.dschema.json`);
    const doc = createDefaultPoseSearchSchema(cleanName);
    await this.savePoseSchema(relPath, doc);
    return relPath;
  }

  public async loadMotionDatabase(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<PoseSearchDatabaseDoc> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`Motion Matching Database not found: "${relPath}"`);
    }
    return JSON.parse(text) as PoseSearchDatabaseDoc;
  }

  public async saveMotionDatabase(
    relPath: string,
    doc: PoseSearchDatabaseDoc,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
    dojoMotionAssetCache.invalidateByAssetPaths([relPath]);
  }

  public async createMotionDatabase(
    dir: string,
    name: string,
    schemaPath = 'motion/PSS_Locomotion.dschema.json',
  ): Promise<string> {
    const cleanName = sanitizeBaseName(name.replace(/\.dmm\.json$/i, '')) || 'PSD_NewDatabase';
    const destDir = dir || 'motion';
    const relPath = joinAssetPath(destDir, `${cleanName}.dmm.json`);
    const doc = createDefaultPoseSearchDatabase(cleanName, schemaPath);
    await this.saveMotionDatabase(relPath, doc);
    return relPath;
  }

  public async loadNormalizationSet(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<PoseSearchNormalizationSetDoc> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`Normalization Set not found: "${relPath}"`);
    }
    return JSON.parse(text) as PoseSearchNormalizationSetDoc;
  }

  public async saveNormalizationSet(
    relPath: string,
    doc: PoseSearchNormalizationSetDoc,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
    dojoMotionAssetCache.invalidateByAssetPaths([relPath]);
  }

  public async createNormalizationSet(
    dir: string,
    name: string,
  ): Promise<string> {
    const cleanName =
      sanitizeBaseName(name.replace(/\.dnorm\.json$/i, '')) || 'PSN_NewSet';
    const destDir = dir || 'motion';
    const relPath = joinAssetPath(destDir, `${cleanName}.dnorm.json`);
    const doc = createDefaultPoseSearchNormalizationSet(cleanName);
    await this.saveNormalizationSet(relPath, doc);
    return relPath;
  }

  public async loadMotionChooser(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<PoseSearchChooserDoc> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`Motion Chooser not found: "${relPath}"`);
    }
    return JSON.parse(text) as PoseSearchChooserDoc;
  }

  public async saveMotionChooser(
    relPath: string,
    doc: PoseSearchChooserDoc,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
    dojoMotionAssetCache.invalidateByAssetPaths([relPath]);
  }

  public async createMotionChooser(
    dir: string,
    name: string,
    fallbackDatabasePath = '',
  ): Promise<string> {
    const cleanName =
      sanitizeBaseName(name.replace(/\.dchooser\.json$/i, '')) ||
      'CHT_NewChooser';
    const destDir = dir || 'motion';
    const relPath = joinAssetPath(destDir, `${cleanName}.dchooser.json`);
    const doc = createDefaultPoseSearchChooser(cleanName, fallbackDatabasePath);
    await this.saveMotionChooser(relPath, doc);
    return relPath;
  }

  public async loadAnimBlueprint(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<AnimBlueprintDoc> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`Animation Blueprint not found: "${relPath}"`);
    }
    const parsed = JSON.parse(text) as Partial<AnimBlueprintDoc>;
    const fallbackName =
      relPath
        .split('/')
        .pop()
        ?.replace(/\.dabp\.json$/i, '') ?? 'ABP_Untitled';
    return normalizeAnimBlueprintDoc(parsed, fallbackName);
  }

  public async saveAnimBlueprint(
    relPath: string,
    doc: AnimBlueprintDoc,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
  }

  public async createAnimBlueprint(
    dir: string,
    name: string,
    motionSourcePath = 'motion/gasp_dense/CHT_GASP_Dense.dchooser.json',
  ): Promise<string> {
    const cleanName =
      sanitizeBaseName(name.replace(/\.dabp\.json$/i, '')) || 'ABP_NewBlueprint';
    const destDir = dir || 'motion';
    const relPath = joinAssetPath(destDir, `${cleanName}.dabp.json`);
    const doc = createDefaultAnimBlueprintDoc(cleanName, motionSourcePath);
    await this.saveAnimBlueprint(relPath, doc);
    return relPath;
  }

  public getAssetFileUrl(relPath: string): string {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    return assetApiUrl(`__dojo_assets/file?path=${encodeURIComponent(clean)}`);
  }

  public async loadVfxDoc(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<VfxDocument> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`VFX asset not found: "${relPath}"`);
    }
    const parsed = JSON.parse(text) as Partial<VfxDocument>;
    const fallbackName =
      relPath
        .split('/')
        .pop()
        ?.replace(/\.dvfx\.json$/i, '') ?? 'VFX_Untitled';
    return normalizeVfxDoc(parsed, fallbackName);
  }

  public async saveVfxDoc(relPath: string, doc: VfxDocument): Promise<void> {
    await this.writeFileJson(relPath, doc);
  }

  public async createVfxAsset(dir: string, name: string): Promise<string> {
    const cleanName =
      sanitizeBaseName(name.replace(/\.dvfx\.json$/i, '')) || 'VFX_NewEffect';
    const destDir = dir || 'vfx';
    const relPath = joinAssetPath(destDir, `${cleanName}.dvfx.json`);
    const doc = createDefaultVfxDoc(cleanName);
    await this.saveVfxDoc(relPath, doc);
    return relPath;
  }

  /**
   * Loads a batch of unique animation paths with bounded concurrency & automatic retries
   * to avoid saturating HTTP/1.1 connection pools on 700+ clip sets.
   */
  private async loadAnimationBatch(
    animPaths: string[],
    concurrency = ANIM_FETCH_CONCURRENCY,
    onProgress?: (progress: {
      completed: number;
      total: number;
      loadedBytes: number;
    }) => void,
    signal?: AbortSignal,
  ): Promise<{
    clipsByAnimPath: Map<string, DojoAnimClip>;
    loadedBytes: number;
    expectedCount: number;
    failedPaths: string[];
  }> {
    const uniquePaths = Array.from(new Set(animPaths.filter(Boolean)));
    const clipsByAnimPath = new Map<string, DojoAnimClip>();
    const failedPaths: string[] = [];
    const total = uniquePaths.length;
    let completed = 0;
    let loadedBytes = 0;

    onProgress?.({ completed: 0, total, loadedBytes: 0 });

    await runWithConcurrency(
      uniquePaths,
      concurrency,
      async (animPath) => {
        try {
          const { clip, byteLength } = await this.loadAnimationWithSize(
            animPath,
            signal,
          );
          clipsByAnimPath.set(animPath, clip);
          loadedBytes += byteLength;
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) {
            throw createAbortError();
          }
          // Skip missing/unreadable clips after retries so editors can still inspect & repair
          failedPaths.push(animPath);
        }
        completed += 1;
        onProgress?.({ completed, total, loadedBytes });
      },
      signal,
    );

    return {
      clipsByAnimPath,
      loadedBytes,
      expectedCount: total,
      failedPaths,
    };
  }

  /**
   * Builds shared-MAD normalized PoseSearchIndices for a NormalizationSet document.
   */
  public async buildNormalizationSetDoc(
    normDoc: PoseSearchNormalizationSetDoc,
    skeleton: DojoSkeleton,
    onProgress?: (progress: MotionLoadProgress) => void,
    signal?: AbortSignal,
  ): Promise<NormalizationSetBuildResult> {
    throwIfAborted(signal);
    const uniqueDbPaths = Array.from(
      new Set(normDoc.databases.map((p) => p.trim()).filter(Boolean)),
    );

    const dbDocsByPath = new Map<string, PoseSearchDatabaseDoc>();
    let metaDone = 0;
    const metaTotal = Math.max(1, uniqueDbPaths.length);
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 0,
      completed: 0,
      total: metaTotal,
    });
    await runWithConcurrency(
      uniqueDbPaths,
      METADATA_FETCH_CONCURRENCY,
      async (dbPath) => {
        try {
          const doc = await this.loadMotionDatabase(dbPath, signal);
          dbDocsByPath.set(dbPath, doc);
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw createAbortError();
          // Skip missing db gracefully after retries
        } finally {
          metaDone += 1;
          if (!signal?.aborted) {
            onProgress?.({
              phase: 'metadata',
              phaseProgress: metaDone / metaTotal,
              completed: metaDone,
              total: metaTotal,
            });
          }
        }
      },
      signal,
    );

    const schemaPaths = new Set<string>();
    const animPaths: string[] = [];
    for (const dbDoc of dbDocsByPath.values()) {
      if (dbDoc.schemaPath) schemaPaths.add(dbDoc.schemaPath);
      for (const a of dbDoc.assets) {
        if (a.enabled && a.animPath) animPaths.push(a.animPath);
      }
    }

    const compiledSchemasByPath = new Map<
      string,
      ReturnType<typeof compilePoseSearchSchema>
    >();
    await runWithConcurrency(
      Array.from(schemaPaths),
      METADATA_FETCH_CONCURRENCY,
      async (sPath) => {
        try {
          const sDoc = await this.loadPoseSchema(sPath, signal);
          compiledSchemasByPath.set(sPath, compilePoseSearchSchema(sDoc));
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw createAbortError();
          compiledSchemasByPath.set(
            sPath,
            compilePoseSearchSchema(createDefaultPoseSearchSchema()),
          );
        }
      },
      signal,
    );

    const { clipsByAnimPath } = await this.loadAnimationBatch(
      animPaths,
      ANIM_FETCH_CONCURRENCY,
      onProgress
        ? ({ completed, total, loadedBytes }) => {
            onProgress({
              phase: 'downloading',
              phaseProgress: total > 0 ? completed / total : 1,
              completed,
              total,
              loadedBytes,
            });
          }
        : undefined,
      signal,
    );
    throwIfAborted(signal);
    const defaultCompiled = compilePoseSearchSchema(
      createDefaultPoseSearchSchema(),
    );

    const rawEntries: ExtractedDatabaseRawFeatures[] = [];
    const extractPaths = uniqueDbPaths.filter((p) => dbDocsByPath.has(p));
    if (onProgress) {
      onProgress({
        phase: 'extracting',
        phaseProgress: 0,
        completed: 0,
        total: extractPaths.length,
      });
      await yieldToMainThread();
      throwIfAborted(signal);
    }
    let lastYield = performance.now();
    for (let i = 0; i < extractPaths.length; i++) {
      throwIfAborted(signal);
      const dbPath = extractPaths[i];
      const dbDoc = dbDocsByPath.get(dbPath)!;
      const compiled =
        (dbDoc.schemaPath ? compiledSchemasByPath.get(dbDoc.schemaPath) : undefined) ??
        defaultCompiled;
      rawEntries.push(
        extractDatabaseRawFeatures(
          dbDoc,
          compiled,
          skeleton,
          clipsByAnimPath,
          dbPath,
          dbDoc.schemaPath || '',
        ),
      );
      if (onProgress) {
        onProgress({
          phase: 'extracting',
          phaseProgress:
            extractPaths.length > 0 ? (i + 1) / extractPaths.length : 1,
          completed: i + 1,
          total: extractPaths.length,
        });
        if (performance.now() - lastYield >= 50) {
          await yieldToMainThread();
          throwIfAborted(signal);
          lastYield = performance.now();
        }
      }
    }

    if (onProgress) {
      onProgress({
        phase: 'indexing',
        phaseProgress: 0.25,
        completed: 0,
        total: rawEntries.length,
      });
      await yieldToMainThread();
      throwIfAborted(signal);
    }
    const result = buildNormalizedPoseSearchIndices(rawEntries);
    onProgress?.({
      phase: 'indexing',
      phaseProgress: 1,
      completed: rawEntries.length,
      total: rawEntries.length,
    });
    return result;
  }

  /**
   * Loads a Motion Matching Database (.dmm.json), its referenced Schema (.dschema.json),
   * optional NormalizationSet (.dnorm.json), and all enabled animation clips (.danim),
   * then compiles & builds a ready PoseSearchIndex.
   */
  public async loadAndBuildMotionIndex(
    dbPath: string,
    skeleton: DojoSkeleton,
    onProgress?: (progress: MotionLoadProgress) => void,
    signal?: AbortSignal,
  ): Promise<{
    dbDoc: PoseSearchDatabaseDoc;
    schemaDoc: PoseSearchSchemaDoc;
    index: PoseSearchIndex;
    downloadTimeMs: number;
    indexBuildTimeMs: number;
    loadedAnimCount: number;
    loadedAnimBytes: number;
    expectedAnimCount: number;
    failedAnimCount: number;
    failedSchemaCount: number;
  }> {
    throwIfAborted(signal);
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 0,
      completed: 0,
      total: 1,
    });
    const dbDoc = await this.loadMotionDatabase(dbPath, signal);
    let schemaDoc: PoseSearchSchemaDoc;
    let failedSchemaCount = 0;
    try {
      schemaDoc = dbDoc.schemaPath
        ? await this.loadPoseSchema(dbDoc.schemaPath, signal)
        : createDefaultPoseSearchSchema();
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw createAbortError();
      failedSchemaCount = 1;
      schemaDoc = createDefaultPoseSearchSchema();
    }

    // If database participates in a NormalizationSet, compute shared MAD deviations across the set
    if (dbDoc.normalizationSetPath?.trim()) {
      try {
        const normDoc = await this.loadNormalizationSet(
          dbDoc.normalizationSetPath.trim(),
          signal,
        );
        const normWithSelf: PoseSearchNormalizationSetDoc = normDoc.databases.includes(
          dbPath,
        )
          ? normDoc
          : { ...normDoc, databases: [...normDoc.databases, dbPath] };
        let dlStart = 0;
        let dlEnd = 0;
        let idxStart = 0;
        let loadedAnimCount = 0;
        let loadedAnimBytes = 0;
        const normResult = await this.buildNormalizationSetDoc(
          normWithSelf,
          skeleton,
          (p) => {
            if (p.phase === 'downloading') {
              if (!dlStart) dlStart = performance.now();
              dlEnd = performance.now();
              loadedAnimCount = p.completed;
              loadedAnimBytes = p.loadedBytes ?? loadedAnimBytes;
            } else if (p.phase === 'extracting' && !idxStart) {
              idxStart = performance.now();
            }
            onProgress?.(p);
          },
          signal,
        );
        const normalizedIndex = normResult.indicesByPath.get(dbPath);
        if (normalizedIndex) {
          const enabledPaths = new Set(
            dbDoc.assets.filter((a) => a.enabled && a.animPath).map((a) => a.animPath),
          );
          const missingInDb = Array.from(enabledPaths).filter(
            (p) => !normalizedIndex.clipsByAnimPath.has(p),
          ).length;
          return {
            dbDoc,
            schemaDoc: normalizedIndex.schema.doc,
            index: normalizedIndex,
            downloadTimeMs: dlStart ? Math.max(0, dlEnd - dlStart) : 0,
            indexBuildTimeMs: idxStart
              ? Math.max(0, performance.now() - idxStart)
              : normResult.totalBuildTimeMs,
            loadedAnimCount,
            loadedAnimBytes,
            expectedAnimCount: enabledPaths.size,
            failedAnimCount: missingInDb,
            failedSchemaCount,
          };
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) throw createAbortError();
        // Fallback to standalone self-normalization if NormalizationSet cannot be read
      }
    }

    const compiled = compilePoseSearchSchema(schemaDoc);
    const dlStart = performance.now();
    const { clipsByAnimPath, loadedBytes, expectedCount, failedPaths } =
      await this.loadAnimationBatch(
        dbDoc.assets.filter((a) => a.enabled && a.animPath).map((a) => a.animPath),
        ANIM_FETCH_CONCURRENCY,
        onProgress
          ? ({ completed, total, loadedBytes: bytes }) => {
              onProgress({
                phase: 'downloading',
                phaseProgress: total > 0 ? completed / total : 1,
                completed,
                total,
                loadedBytes: bytes,
              });
            }
          : undefined,
        signal,
      );
    const downloadTimeMs = performance.now() - dlStart;
    throwIfAborted(signal);

    if (onProgress) {
      onProgress({
        phase: 'extracting',
        phaseProgress: 0,
        completed: 0,
        total: 1,
      });
      await yieldToMainThread();
      throwIfAborted(signal);
    }
    const idxStart = performance.now();
    const index = buildPoseSearchIndex(
      dbDoc,
      compiled,
      skeleton,
      clipsByAnimPath,
      dbPath,
    );
    const indexBuildTimeMs = performance.now() - idxStart;
    onProgress?.({
      phase: 'indexing',
      phaseProgress: 1,
      completed: 1,
      total: 1,
    });
    return {
      dbDoc,
      schemaDoc,
      index,
      downloadTimeMs,
      indexBuildTimeMs,
      loadedAnimCount: clipsByAnimPath.size,
      loadedAnimBytes: loadedBytes,
      expectedAnimCount: expectedCount,
      failedAnimCount: failedPaths.length,
      failedSchemaCount,
    };
  }

  /**
   * Unified runtime loader supporting both a single `.dmm.json` database and a
   * multi-bucket `.dchooser.json` Chooser Table (with automatic NormalizationSet
   * grouping and deduplicated parallel clip/schema loading).
   */
  public async loadAndBuildMotionRuntime(
    assetPath: string,
    skeleton: DojoSkeleton,
    onProgress?: (progress: MotionLoadProgress) => void,
    signal?: AbortSignal,
  ): Promise<MotionMatchingRuntimeBundle> {
    throwIfAborted(signal);
    const t0 = performance.now();
    const lower = assetPath.toLowerCase();

    if (!lower.endsWith('.dchooser.json')) {
      const built = await this.loadAndBuildMotionIndex(
        assetPath,
        skeleton,
        onProgress,
        signal,
      );
      const indicesByPath = new Map<string, PoseSearchIndex>();
      indicesByPath.set(assetPath, built.index);
      const normalizationSets = new Map<string, PoseSearchNormalizationSetDoc>();
      if (built.dbDoc.normalizationSetPath?.trim()) {
        try {
          const ns = await this.loadNormalizationSet(
            built.dbDoc.normalizationSetPath.trim(),
            signal,
          );
          normalizationSets.set(built.dbDoc.normalizationSetPath.trim(), ns);
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw createAbortError();
        }
      }
      return {
        sourceKind: 'database',
        sourcePath: assetPath,
        chooserDoc: null,
        indicesByPath,
        primaryDatabasePath: assetPath,
        normalizationSets,
        totalBuildTimeMs: performance.now() - t0,
        downloadTimeMs: built.downloadTimeMs,
        indexBuildTimeMs: built.indexBuildTimeMs,
        loadedAnimCount: built.loadedAnimCount,
        loadedAnimBytes: built.loadedAnimBytes,
        totalPoses: built.index.numPoses,
        expectedAnimCount: built.expectedAnimCount,
        failedDbCount: 0,
        failedSchemaCount: built.failedSchemaCount,
        failedAnimCount: built.failedAnimCount,
      };
    }

    // Chooser runtime loading: gather all referenced databases & normalization sets
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 0,
      completed: 0,
      total: 1,
    });
    const chooserDoc = await this.loadMotionChooser(assetPath, signal);
    const chooserDbPaths = collectChooserDatabasePaths(chooserDoc);

    const dbDocsByPath = new Map<string, PoseSearchDatabaseDoc>();
    const normSetPaths = new Set<string>();
    const normalizationSets = new Map<string, PoseSearchNormalizationSetDoc>();
    const failedDbPaths: string[] = [];
    const failedSchemaPaths: string[] = [];

    // Pass 1: Load all Chooser-referenced Database docs (bounded concurrency + retries)
    let dbMetaDone = 0;
    const dbMetaTotal = Math.max(1, chooserDbPaths.length);
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 0,
      completed: 0,
      total: dbMetaTotal,
    });
    await runWithConcurrency(
      chooserDbPaths,
      METADATA_FETCH_CONCURRENCY,
      async (dbPath) => {
        try {
          const doc = await this.loadMotionDatabase(dbPath, signal);
          dbDocsByPath.set(dbPath, doc);
          if (doc.normalizationSetPath?.trim()) {
            normSetPaths.add(doc.normalizationSetPath.trim());
          }
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw createAbortError();
          failedDbPaths.push(dbPath);
        } finally {
          dbMetaDone += 1;
          if (!signal?.aborted) {
            onProgress?.({
              phase: 'metadata',
              phaseProgress: (dbMetaDone / dbMetaTotal) * 0.8,
              completed: dbMetaDone,
              total: dbMetaTotal,
            });
          }
        }
      },
      signal,
    );

    // Pass 2: Load all referenced NormalizationSets and any additional member DBs needed for exact MAD
    await runWithConcurrency(
      Array.from(normSetPaths),
      METADATA_FETCH_CONCURRENCY,
      async (nsPath) => {
        try {
          const nsDoc = await this.loadNormalizationSet(nsPath, signal);
          normalizationSets.set(nsPath, nsDoc);
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw createAbortError();
        }
      },
      signal,
    );

    const extraDbPaths: string[] = [];
    for (const nsDoc of normalizationSets.values()) {
      for (const p of nsDoc.databases) {
        const clean = p.trim();
        if (clean && !dbDocsByPath.has(clean)) {
          extraDbPaths.push(clean);
        }
      }
    }
    if (extraDbPaths.length > 0) {
      await runWithConcurrency(
        Array.from(new Set(extraDbPaths)),
        METADATA_FETCH_CONCURRENCY,
        async (dbPath) => {
          try {
            const doc = await this.loadMotionDatabase(dbPath, signal);
            dbDocsByPath.set(dbPath, doc);
          } catch (err) {
            if (isAbortError(err) || signal?.aborted) throw createAbortError();
            failedDbPaths.push(dbPath);
          }
        },
        signal,
      );
    }

    // Pass 3: Deduplicate and load all Schemas & Clips with bounded concurrency
    const schemaPaths = new Set<string>();
    const animPaths: string[] = [];
    for (const dbDoc of dbDocsByPath.values()) {
      if (dbDoc.schemaPath) schemaPaths.add(dbDoc.schemaPath);
      for (const a of dbDoc.assets) {
        if (a.enabled && a.animPath) animPaths.push(a.animPath);
      }
    }

    const compiledSchemasByPath = new Map<
      string,
      ReturnType<typeof compilePoseSearchSchema>
    >();
    await runWithConcurrency(
      Array.from(schemaPaths),
      METADATA_FETCH_CONCURRENCY,
      async (sPath) => {
        try {
          const sDoc = await this.loadPoseSchema(sPath, signal);
          compiledSchemasByPath.set(sPath, compilePoseSearchSchema(sDoc));
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw createAbortError();
          failedSchemaPaths.push(sPath);
          compiledSchemasByPath.set(
            sPath,
            compilePoseSearchSchema(createDefaultPoseSearchSchema()),
          );
        }
      },
      signal,
    );
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 1,
      completed: dbDocsByPath.size,
      total: dbDocsByPath.size,
    });

    const dlStart = performance.now();
    const {
      clipsByAnimPath,
      loadedBytes,
      expectedCount: expectedAnimCount,
      failedPaths: failedAnimPaths,
    } = await this.loadAnimationBatch(
      animPaths,
      ANIM_FETCH_CONCURRENCY,
      onProgress
        ? ({ completed, total, loadedBytes: bytes }) => {
            onProgress({
              phase: 'downloading',
              phaseProgress: total > 0 ? completed / total : 1,
              completed,
              total,
              loadedBytes: bytes,
            });
          }
        : undefined,
      signal,
    );
    const downloadTimeMs = performance.now() - dlStart;
    throwIfAborted(signal);
    const defaultCompiled = compilePoseSearchSchema(
      createDefaultPoseSearchSchema(),
    );

    // Stage A: Extract raw features once per unique database
    const dbEntries = Array.from(dbDocsByPath.entries());
    const rawByDbPath = new Map<string, ExtractedDatabaseRawFeatures>();
    if (onProgress) {
      onProgress({
        phase: 'extracting',
        phaseProgress: 0,
        completed: 0,
        total: dbEntries.length,
      });
      await yieldToMainThread();
      throwIfAborted(signal);
    }
    const idxStart = performance.now();
    let lastYield = idxStart;
    for (let i = 0; i < dbEntries.length; i++) {
      throwIfAborted(signal);
      const [dbPath, dbDoc] = dbEntries[i];
      const compiled =
        (dbDoc.schemaPath
          ? compiledSchemasByPath.get(dbDoc.schemaPath)
          : undefined) ?? defaultCompiled;
      rawByDbPath.set(
        dbPath,
        extractDatabaseRawFeatures(
          dbDoc,
          compiled,
          skeleton,
          clipsByAnimPath,
          dbPath,
          dbDoc.schemaPath || '',
        ),
      );
      if (onProgress) {
        onProgress({
          phase: 'extracting',
          phaseProgress: dbEntries.length > 0 ? (i + 1) / dbEntries.length : 1,
          completed: i + 1,
          total: dbEntries.length,
        });
        if (performance.now() - lastYield >= 50) {
          await yieldToMainThread();
          throwIfAborted(signal);
          lastYield = performance.now();
        }
      }
    }

    // Stage B: Assemble indices per NormalizationSet, and standalone for ungrouped DBs
    if (onProgress) {
      onProgress({
        phase: 'indexing',
        phaseProgress: 0.2,
        completed: 0,
        total: dbEntries.length,
      });
      await yieldToMainThread();
      throwIfAborted(signal);
    }
    const indicesByPath = new Map<string, PoseSearchIndex>();

    for (const [nsPath, nsDoc] of normalizationSets.entries()) {
      throwIfAborted(signal);
      const memberSet = new Set<string>(
        nsDoc.databases.map((p) => p.trim()).filter(Boolean),
      );
      // Include any DB that points to this normSetPath even if not explicitly listed
      for (const [dbPath, dbDoc] of dbDocsByPath.entries()) {
        if (dbDoc.normalizationSetPath?.trim() === nsPath) {
          memberSet.add(dbPath);
        }
      }
      const memberRaws: ExtractedDatabaseRawFeatures[] = [];
      for (const mPath of memberSet) {
        const raw = rawByDbPath.get(mPath);
        if (raw) memberRaws.push(raw);
      }
      if (memberRaws.length > 0) {
        const builtSet = buildNormalizedPoseSearchIndices(memberRaws);
        for (const [mPath, idx] of builtSet.indicesByPath.entries()) {
          indicesByPath.set(mPath, idx);
        }
      }
    }

    for (const [dbPath, raw] of rawByDbPath.entries()) {
      throwIfAborted(signal);
      if (!indicesByPath.has(dbPath)) {
        indicesByPath.set(dbPath, assemblePoseSearchIndexFromRaw(raw));
      }
    }
    const indexBuildTimeMs = performance.now() - idxStart;

    let totalPoses = 0;
    for (const idx of indicesByPath.values()) {
      totalPoses += idx.numPoses;
    }

    if (
      failedDbPaths.length > 0 ||
      failedSchemaPaths.length > 0 ||
      failedAnimPaths.length > 0
    ) {
      dojoConsole.warn('assets', 'DojoAssetManager',
        `Partial Motion Matching load for "${assetPath}": ` +
          `${failedDbPaths.length} databases, ${failedSchemaPaths.length} schemas, ` +
          `${failedAnimPaths.length}/${expectedAnimCount} animations failed. ` +
          [failedDbPaths, failedSchemaPaths, failedAnimPaths].flatMap((paths) => paths.slice(0, 8)).join(', '),
        { code: 'MOTION_MATCHING_LOAD_PARTIAL', assetPath },
      );
    }

    onProgress?.({
      phase: 'indexing',
      phaseProgress: 1,
      completed: indicesByPath.size,
      total: indicesByPath.size,
    });

    const fallbackPath = chooserDoc.fallbackDatabasePath?.trim() || '';
    const hasPoses = (p: string) => {
      const idx = indicesByPath.get(p);
      return Boolean(idx && idx.numPoses > 0 && idx.cardinality > 0);
    };
    const primaryDatabasePath =
      (fallbackPath && hasPoses(fallbackPath) ? fallbackPath : '') ||
      chooserDbPaths.find(hasPoses) ||
      Array.from(indicesByPath.keys()).find(hasPoses) ||
      fallbackPath ||
      chooserDbPaths.find((p) => indicesByPath.has(p)) ||
      Array.from(indicesByPath.keys())[0] ||
      '';

    return {
      sourceKind: 'chooser',
      sourcePath: assetPath,
      chooserDoc,
      indicesByPath,
      primaryDatabasePath,
      normalizationSets,
      totalBuildTimeMs: performance.now() - t0,
      downloadTimeMs,
      indexBuildTimeMs,
      loadedAnimCount: clipsByAnimPath.size,
      loadedAnimBytes: loadedBytes,
      totalPoses,
      expectedAnimCount,
      failedDbCount: failedDbPaths.length,
      failedSchemaCount: failedSchemaPaths.length,
      failedAnimCount: failedAnimPaths.length,
    };
  }

  /**
   * Imports external `.glb` / `.gltf` / `.danim` files into `assets/`:
   * - GLB with SkinnedMesh -> saved as model `.glb` + auto-generated `.dmesh.json` (if missing)
   * - GLB with Animations -> baked into `.danim` (preserving existing notifies/curves if overwriting!)
   * - `.danim` -> preserves tracks/annotations, records the explicitly selected preview mesh
   * All selections are validated before any writes; cancellation aborts the batch.
   */
  public async importExternalFiles(
    files: FileList | File[],
    targetDir = '',
    selectSkeletalMesh?: SelectAnimationImportMesh,
  ): Promise<ImportReport> {
    const importedPaths: string[] = [];
    const messages: string[] = [];
    // Preflight the whole batch, so cancellation cannot leave partially imported assets.
    const prepared = [];
    for (const file of Array.from(files)) {
      const lower = file.name.toLowerCase();
      if (!/\.(danim|glb|gltf)$/.test(lower)) continue;
      const buf = await file.arrayBuffer();
      const danim = lower.endsWith('.danim') ? decodeDanim(buf) : null;
      const parsed = danim ? null : parseGlbForImport(buf);
      const baseName = sanitizeBaseName(file.name.replace(/\.(glb|gltf)$/i, ''));
      const modelPath = parsed?.hasSkinnedMesh
        ? joinAssetPath(targetDir || 'models', `${baseName}${lower.endsWith('.glb') ? '.glb' : '.gltf'}`)
        : '';
      prepared.push({ file, lower, buf, danim, parsed, modelPath, meshPath: '' });
    }
    const animations = prepared.filter((item) => item.danim || item.parsed!.animations.length > 0);
    if (animations.length) {
      if (!selectSkeletalMesh) throw new Error('Animation import requires selecting a Skeletal Mesh.');
      const meshes = new Map((await this.listSkeletalMeshes()).map((mesh) => [mesh.path, mesh]));
      // Models in the same batch can be selected, even if they have not been written yet.
      for (const item of prepared) {
        if (item.modelPath && item.parsed?.skeleton?.boneCount) {
          meshes.set(item.modelPath, { path: item.modelPath, name: item.file.name,
            dir: targetDir || 'models', boneNames: item.parsed.skeleton.bones.map((bone) => bone.name) });
        }
      }
      if (!meshes.size) throw new Error('No Skeletal Mesh available. Import a skinned model first, or include one in this batch.');
      for (const item of animations) {
        const selected = await selectSkeletalMesh({
          sourceFileName: item.file.name,
          animationNames: item.danim ? [item.danim.doc.name] : item.parsed!.animations.map((clip) => clip.name),
          meshes: Array.from(meshes.values()),
        });
        if (selected === null) return { importedPaths: [], messages: [] };
        if (!meshes.has(selected)) throw new Error('A valid Skeletal Mesh must be selected for animation import.');
        item.meshPath = selected;
      }
    }

    for (const { file, lower, buf, danim, parsed, meshPath } of prepared) {
      if (danim) {
        // Patch the raw document: importing must not discard unknown authored metadata.
        const jsonLength = new DataView(buf).getUint32(8, true);
        const originalDoc = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 16, jsonLength))) as DanimDocument;
        originalDoc.editor = { ...originalDoc.editor, previewModelPath: meshPath };
        const destDir = targetDir || 'animations';
        const destPath = joinAssetPath(destDir, sanitizeBaseName(file.name));
        await this.saveAnimation(destPath, { doc: originalDoc, binary: danim.binary });
        importedPaths.push(destPath);
        messages.push(`导入动画 ${destPath}`);
        continue;
      }

      if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
        if (!parsed) continue;
        const baseName = sanitizeBaseName(
          file.name.replace(/\.(glb|gltf)$/i, ''),
        );

        if (parsed.hasSkinnedMesh) {
          const destDir = targetDir || 'models';
          const ext = lower.endsWith('.glb') ? '.glb' : '.gltf';
          const modelPath = joinAssetPath(destDir, `${baseName}${ext}`);
          await this.writeFileBytes(modelPath, buf);

          const metaPath = getModelMetaPath(modelPath);
          const existingMeta = await this.readFileText(metaPath);
          if (!existingMeta && parsed.skeleton) {
            const defaultMeta = createDefaultModelMeta(
              baseName,
              parsed.skeleton,
            );
            // Only on first import. A reimport must never overwrite authored materials.
            if (ext === '.glb') {
              const { gltf, binChunk } = readGltfContainer(buf);
              const records = gltf.materials ?? [];
              const counts = new Map<string, number>();
              for (const { name } of records) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
              const written = new Set<string>();
              for (const record of records) {
                const name = record.name;
                if (!name || counts.get(name) !== 1) continue;
                const dst = `${modelPath.slice(0, -4)}_materials/${encodeURIComponent(name)}.dmat.json`;
                try {
                  if (await this.readFileText(dst) !== null) throw Error(`Already exists: ${dst}`);
                  const { doc, images } = await detachMaterial(gltf, binChunk, record);
                  for (const [path, bytes] of images) {
                    if (written.has(path)) continue;
                    await this.writeFileBytes(path, bytes);
                    written.add(path);
                  }
                  await this.writeFileJson(dst, doc);
                  defaultMeta.materialSlots = { ...defaultMeta.materialSlots, [name]: dst };
                } catch (error) { messages.push(`材质 ${name} 保留 GLB 默认值：${String(error)}`); }
              }
            }
            await this.writeFileJson(metaPath, defaultMeta);
          }

          importedPaths.push(modelPath);
          messages.push(`导入模型 ${modelPath}`);
        }

        if (parsed.animations.length > 0) {
          const animDir = targetDir || 'animations';
          for (let i = 0; i < parsed.animations.length; i++) {
            const clip = parsed.animations[i];
            const clipBaseName =
              parsed.animations.length === 1
                ? baseName
                : sanitizeBaseName(clip.name || `${baseName}_${i}`);
            const animPath = joinAssetPath(animDir, `${clipBaseName}.danim`);

            // Preserve existing authored notifies/curves/sections if re-importing over an existing .danim
            let existingDoc: DanimDocument | undefined;
            try {
              const oldBuf = await this.readFileArrayBuffer(animPath);
              existingDoc = decodeDanim(oldBuf).doc;
            } catch {
              existingDoc = undefined;
            }

            const baked = bakeDanimFromThreeClip(
              clip,
              {
                name: clipBaseName,
                sampleRate: 60,
                sourceFileName: file.name,
                sourceTool: 'Dojo GLB Importer',
              },
              existingDoc,
            );

            baked.doc.editor.previewModelPath = meshPath;
            await this.saveAnimation(animPath, baked);
            importedPaths.push(animPath);
            messages.push(
              existingDoc
                ? `重导并保留标注: ${animPath}`
                : `烘焙动画: ${animPath} (${baked.doc.frameCount}f, ${(baked.binary.byteLength / 1024).toFixed(1)}KB)`,
            );
          }
        }

        if (!parsed.hasSkinnedMesh && parsed.animations.length === 0) {
          messages.push(`跳过 ${file.name}（未检测到 SkinnedMesh 或动画轨道）`);
        }
      }
    }

    return { importedPaths, messages };
  }

  // ==================== Scene / Prefab / Script Assets ====================

  public getCachedPrefabDoc = (prefabPath: string): SceneDocument | null => {
    const clean = prefabPath.replace(/\\/g, '/').replace(/^\/+/, '');
    return this.prefabCache.get(clean) ?? null;
  };

  public async preloadAllPrefabs(
    signal?: AbortSignal,
    force = false,
  ): Promise<void> {
    if (this.prefabsLoaded && !force) {
      return;
    }
    if (this.preloadPrefabsInFlight && !force) {
      await this.preloadPrefabsInFlight;
      return;
    }
    const run = (async () => {
      const catalog = await this.listAssets();
      const prefabs = catalog.entries.filter((e) => e.kind === 'prefab');
      await runWithConcurrency(
        prefabs,
        METADATA_FETCH_CONCURRENCY,
        async (entry) => {
          try {
            const doc = await this.loadSceneDoc(entry.path, signal);
            this.prefabCache.set(entry.path, doc);
          } catch (err) {
            if (signal?.aborted || isAbortError(err)) return;
            const { message, stack } = describeConsoleError(err);
            dojoConsole.warn('assets', 'DojoAssetManager', `Could not preload prefab "${entry.path}": ${message}`, {
              code: 'PREFAB_PRELOAD_FAILED', assetPath: entry.path, stack,
            });
          }
        },
        signal,
      );
      if (!signal?.aborted) {
        this.prefabsLoaded = true;
      }
    })();
    this.preloadPrefabsInFlight = run;
    try {
      await run;
    } finally {
      if (this.preloadPrefabsInFlight === run) {
        this.preloadPrefabsInFlight = null;
      }
    }
  }

  /**
   * Recursively loads only the `.dprefab.json` files referenced by `doc` that are not already in
   * `prefabCache`, avoiding a full `/__dojo_assets/list` scan when opening or reloading a scene.
   */
  public async loadReferencedPrefabs(
    doc: SceneDocument,
    signal?: AbortSignal,
  ): Promise<Array<{ path: string; doc: SceneDocument }>> {
    const collected = new Map<string, SceneDocument>();
    const visited = new Set<string>();

    const walk = async (current: SceneDocument): Promise<void> => {
      const toFetch: string[] = [];
      const cachedDocs: SceneDocument[] = [];
      for (const ent of current.entities) {
        const raw = ent.prefab;
        if (!raw) continue;
        const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!clean || visited.has(clean)) continue;
        visited.add(clean);
        const cached = this.prefabCache.get(clean);
        if (cached) {
          collected.set(clean, cached);
          cachedDocs.push(cached);
        } else {
          toFetch.push(clean);
        }
      }

      const fetchedDocs: SceneDocument[] = [];
      if (toFetch.length > 0) {
        await Promise.all(
          toFetch.map(async (prefabPath) => {
            try {
              const loaded = await this.loadSceneDoc(prefabPath, signal);
              this.prefabCache.set(prefabPath, loaded);
              collected.set(prefabPath, loaded);
              fetchedDocs.push(loaded);
            } catch (err) {
              if (signal?.aborted || isAbortError(err)) return;
              const { message, stack } = describeConsoleError(err);
              dojoConsole.warn(
                'assets',
                'DojoAssetManager',
                `Could not load referenced prefab "${prefabPath}": ${message}`,
                { code: 'PREFAB_LOAD_FAILED', assetPath: prefabPath, stack },
              );
            }
          }),
        );
      }

      const nextDocs = [...cachedDocs, ...fetchedDocs];
      if (nextDocs.length > 0) {
        await Promise.all(nextDocs.map((childDoc) => walk(childDoc)));
      }
    };

    await walk(doc);
    return Array.from(collected.entries()).map(([path, prefabDoc]) => ({
      path,
      doc: prefabDoc,
    }));
  }

  public async loadSceneDoc(
    assetPath: string,
    signal?: AbortSignal,
  ): Promise<SceneDocument> {
    const text = await this.readFileText(assetPath, signal);
    if (text === null) {
      throw new Error(`Scene asset not found: ${assetPath}`);
    }
    const fallbackKind = assetPath.toLowerCase().endsWith('.dprefab.json')
      ? 'prefab'
      : 'scene';
    const fallbackName =
      assetPath
        .split('/')
        .pop()
        ?.replace(/\.(dscene|dprefab)\.json$/i, '') ?? 'Untitled';
    const parsed = JSON.parse(text) as unknown;
    const doc = normalizeSceneDoc(parsed, fallbackKind, fallbackName);
    if (doc.kind === 'prefab') {
      this.prefabCache.set(assetPath, doc);
    }
    return doc;
  }

  public async saveSceneDoc(
    assetPath: string,
    doc: SceneDocument,
  ): Promise<void> {
    await this.writeFileJson(assetPath, doc);
    if (doc.kind === 'prefab') {
      this.prefabCache.set(assetPath, structuredClone(doc));
    }
  }

  public async createSceneAsset(
    dir: string,
    name: string,
    initialDoc?: SceneDocument,
  ): Promise<string> {
    const cleanName = sanitizeBaseName(
      name.replace(/\.dscene\.json$/i, '').trim() || 'NewScene',
    );
    const destDir = dir || 'scenes';
    const path = joinAssetPath(destDir, `${cleanName}.dscene.json`);
    const doc = initialDoc ?? createEmptySceneDoc(cleanName);
    await this.saveSceneDoc(path, doc);
    return path;
  }

  public async createPrefabAsset(
    dir: string,
    name: string,
    initialDoc?: SceneDocument,
  ): Promise<string> {
    const cleanName = sanitizeBaseName(
      name.replace(/\.dprefab\.json$/i, '').trim() || 'NewPrefab',
    );
    const destDir = dir || 'prefabs';
    const path = joinAssetPath(destDir, `${cleanName}.dprefab.json`);
    const doc = initialDoc ?? createEmptyPrefabDoc(cleanName);
    await this.saveSceneDoc(path, doc);
    return path;
  }

  public async loadScriptSource(
    assetPath: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const text = await this.readFileText(assetPath, signal);
    if (text === null) {
      throw new Error(`Script not found: ${assetPath}`);
    }
    return text;
  }

  public async saveScriptSource(
    assetPath: string,
    content: string,
  ): Promise<void> {
    const bytes = new TextEncoder().encode(content);
    await this.writeFileBytes(assetPath, bytes);
    await scriptRegistry.reloadChanged([assetPath]);
  }

  public async createScriptAsset(
    dir: string,
    name: string,
    content?: string,
  ): Promise<string> {
    const baseName = sanitizeBaseName(
      name.replace(/\.ts$/i, '').trim() || 'NewScript',
    );
    const destDir = dir || 'scripts';
    const relPath = joinAssetPath(destDir, `${baseName}.ts`);
    const code = content ?? createScriptTemplate(baseName);
    await this.saveScriptSource(relPath, code);
    return relPath;
  }

  public async createDataSchemaAsset(
    dir: string,
    name: string,
    content?: string,
  ): Promise<string> {
    const baseName = sanitizeBaseName(
      name.replace(/\.ts$/i, '').trim() || 'NewDataSchema',
    );
    const destDir = dir || 'schemas';
    const relPath = joinAssetPath(destDir, `${baseName}.ts`);
    const code = content ?? createDataSchemaTemplate(baseName);
    await this.saveScriptSource(relPath, code);
    await dataSchemaRegistry.loadModule(relPath, true);
    return relPath;
  }

  public async loadDataAssetDoc(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<DataAssetDocument> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`DataAsset not found: "${relPath}"`);
    }
    const parsed = JSON.parse(text) as Partial<DataAssetDocument>;
    const schemaPath =
      typeof parsed.schemaPath === 'string' && parsed.schemaPath.trim()
        ? parsed.schemaPath.trim()
        : undefined;
    if (schemaPath) {
      await dataSchemaRegistry.loadModule(schemaPath, false);
    } else {
      await dataSchemaRegistry.preloadAll();
    }
    const schema = parsed.schemaId
      ? dataSchemaRegistry.getSchemaDefinition(parsed.schemaId)
      : null;
    return normalizeDataAssetDoc(parsed, schema);
  }

  public async saveDataAssetDoc(
    relPath: string,
    doc: DataAssetDocument,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
  }

  public async createDataAsset(
    dir: string,
    name: string,
    schema: DataSchemaDefinition<PropSchemaMap>,
    schemaPath?: string,
  ): Promise<string> {
    const cleanName =
      sanitizeBaseName(name.replace(/\.ddata\.json$/i, '')) || 'DA_NewData';
    const destDir = dir || 'data';
    const relPath = joinAssetPath(destDir, `${cleanName}.ddata.json`);
    const doc = createDefaultDataAssetDoc(schema, schemaPath);
    await this.saveDataAssetDoc(relPath, doc);
    return relPath;
  }

  public async loadDataTableDoc(
    relPath: string,
    signal?: AbortSignal,
  ): Promise<DataTableDocument> {
    const text = await this.readFileText(relPath, signal);
    if (!text) {
      throw new Error(`DataTable not found: "${relPath}"`);
    }
    const parsed = JSON.parse(text) as Partial<DataTableDocument>;
    const schemaPath =
      typeof parsed.rowSchemaPath === 'string' && parsed.rowSchemaPath.trim()
        ? parsed.rowSchemaPath.trim()
        : undefined;
    if (schemaPath) {
      await dataSchemaRegistry.loadModule(schemaPath, false);
    } else {
      await dataSchemaRegistry.preloadAll();
    }
    const schema = parsed.rowSchemaId
      ? dataSchemaRegistry.getSchemaDefinition(parsed.rowSchemaId)
      : null;
    return normalizeDataTableDoc(parsed, schema);
  }

  public async saveDataTableDoc(
    relPath: string,
    doc: DataTableDocument,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
  }

  public async createDataTable(
    dir: string,
    name: string,
    schema: DataSchemaDefinition<PropSchemaMap>,
    schemaPath?: string,
  ): Promise<string> {
    const cleanName =
      sanitizeBaseName(name.replace(/\.dtable\.json$/i, '')) || 'DT_NewTable';
    const destDir = dir || 'data';
    const relPath = joinAssetPath(destDir, `${cleanName}.dtable.json`);
    const doc = createDefaultDataTableDoc(schema, schemaPath);
    await this.saveDataTableDoc(relPath, doc);
    return relPath;
  }

  public async getScriptDiagnostics(
    assetPath: string,
    content: string,
  ): Promise<ScriptDiagnostic[]> {
    try {
      const res = await fetch(assetApiUrl('__dojo_assets/ts-diagnostics'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: assetPath, content }),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { diagnostics?: ScriptDiagnostic[] };
      return Array.isArray(data.diagnostics) ? data.diagnostics : [];
    } catch {
      return [];
    }
  }

  public async openInExternalIde(
    assetPath: string,
    line?: number,
  ): Promise<boolean> {
    try {
      const res = await fetch(assetApiUrl('__dojo_assets/open-external'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: assetPath, line }),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { ok?: boolean };
      return Boolean(data.ok);
    } catch {
      return false;
    }
  }

  public async findScriptUsages(
    scriptPath: string,
    signal?: AbortSignal,
    onState?: (state: ReferencePage['state']) => void,
  ): Promise<ScriptUsageRef[]> {
    const seen = new Map<string, ScriptUsageRef>();
    let cursor: string | undefined;
    do {
      const page = await this.queryReferences({ path: scriptPath, direction: 'in', usage: 'scriptMount', cursor, limit: 128 }, signal);
      onState?.(page.state);
      for (const { sourcePath, entityId, entityName } of page.locations) {
        if (!entityId) continue;
        seen.set(`${sourcePath}\0${entityId}`, {
          assetPath: sourcePath,
          assetName: sourcePath.split('/').pop()!.replace(/\.d(scene|prefab)\.json$/i, ''),
          assetKind: sourcePath.endsWith('.dprefab.json') ? 'prefab' : 'scene',
          entityId,
          entityName: entityName ?? entityId,
        });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return [...seen.values()];
  }
}

export const dojoAssetManager = new DojoAssetManager();
