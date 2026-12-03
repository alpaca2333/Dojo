import { DojoAssetLoader, DojoCharacterAsset } from './DojoAssetLoader';
import { DojoModelMeta } from './ModelMeta';
import {
  DanimAsset,
  DanimDocument,
  bakeDanimFromThreeClip,
  decodeDanim,
  encodeDanim,
} from '../anim/DanimFormat';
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
  AnimBlueprintDoc,
  createDefaultAnimBlueprintDoc,
  normalizeAnimBlueprintDoc,
} from '../anim/pipeline/AnimBlueprintTypes';

export type AssetKind =
  | 'model'
  | 'animation'
  | 'pose_schema'
  | 'motion_db'
  | 'normalization_set'
  | 'motion_chooser'
  | 'anim_blueprint';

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

export interface MotionMatchingRuntimeBundle {
  sourceKind: 'database' | 'chooser';
  sourcePath: string;
  chooserDoc: PoseSearchChooserDoc | null;
  indicesByPath: Map<string, PoseSearchIndex>;
  primaryDatabasePath: string;
  normalizationSets: Map<string, PoseSearchNormalizationSetDoc>;
  totalBuildTimeMs: number;
  downloadTimeMs: number;
  indexBuildTimeMs: number;
  loadedAnimCount: number;
  loadedAnimBytes: number;
  totalPoses: number;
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
  reason?: 'fs' | 'reconnect';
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

export class DojoAssetManager {
  private readonly loader = new DojoAssetLoader();
  private readonly changeListeners = new Set<(event: AssetChangeEvent) => void>();
  private eventSource: EventSource | null = null;
  private hasConnectedOnce = false;
  private lastRevision = -1;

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
      if (this.changeListeners.size === 0 && this.eventSource) {
        this.eventSource.close();
        this.eventSource = null;
        this.hasConnectedOnce = false;
      }
    };
  }

  private emitAssetChange(event: AssetChangeEvent): void {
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

    const es = new EventSource('/__dojo_assets/events');
    this.eventSource = es;

    es.addEventListener('connected', (evt) => {
      let rev = 0;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as {
          revision?: number;
        };
        rev = parsed.revision ?? 0;
      } catch {
        rev = 0;
      }
      const isReconnect = this.hasConnectedOnce;
      const revChanged = this.lastRevision >= 0 && rev !== this.lastRevision;
      this.hasConnectedOnce = true;
      this.lastRevision = rev;
      if (isReconnect || revChanged) {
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
        };
        const rev = parsed.revision ?? this.lastRevision + 1;
        this.lastRevision = rev;
        this.emitAssetChange({
          revision: rev,
          paths: parsed.paths ?? [],
          ts: parsed.ts ?? Date.now(),
          reason: 'fs',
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
    const res = await fetch('/__dojo_assets/list', { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Failed to list assets (${res.status})`);
    }
    return (await res.json()) as AssetCatalog;
  }

  public async readFileArrayBuffer(
    relPath: string,
    onProgress?: (progress: ByteDownloadProgress) => void,
  ): Promise<ArrayBuffer> {
    const res = await fetch(
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
      { cache: 'no-store' },
    );
    if (!res.ok) {
      throw new Error(`Failed to read "${relPath}" (${res.status})`);
    }
    if (!onProgress || !res.body) {
      const buf = await res.arrayBuffer();
      onProgress?.({ loadedBytes: buf.byteLength, totalBytes: buf.byteLength });
      return buf;
    }

    const contentLenHeader = res.headers.get('content-length');
    const parsedTotal = contentLenHeader ? Number(contentLenHeader) : NaN;
    const totalBytes =
      Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined;

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loadedBytes = 0;
    onProgress({ loadedBytes: 0, totalBytes });

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loadedBytes += value.byteLength;
        onProgress({ loadedBytes, totalBytes });
      }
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

  public async readFileText(relPath: string): Promise<string | null> {
    const res = await fetch(
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
      { cache: 'no-store' },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Failed to read "${relPath}" (${res.status})`);
    }
    return res.text();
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
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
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
    const res = await fetch('/__dojo_assets/mkdir', {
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
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) {
      throw new Error(`Failed to delete "${relPath}"`);
    }
  }

  public async renamePath(from: string, to: string): Promise<void> {
    const res = await fetch('/__dojo_assets/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    });
    if (!res.ok) {
      throw new Error(`Failed to rename "${from}" -> "${to}"`);
    }
  }

  public async loadModel(
    modelPath: string,
    onProgress?: (progress: ByteDownloadProgress) => void,
  ): Promise<DojoCharacterAsset> {
    const buffer = await this.readFileArrayBuffer(modelPath, onProgress);
    const metaPath = getModelMetaPath(modelPath);
    const metaText = await this.readFileText(metaPath);
    let rawMeta: Partial<DojoModelMeta> | undefined;
    if (metaText) {
      try {
        rawMeta = JSON.parse(metaText) as Partial<DojoModelMeta>;
      } catch {
        rawMeta = undefined;
      }
    }

    const fileName = modelPath.split('/').pop() ?? modelPath;
    const baseName = fileName.replace(/\.(glb|gltf)$/i, '');
    return this.loader.loadCharacterFromGlbBuffer(
      buffer,
      baseName,
      rawMeta,
      modelPath,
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

  public async loadAnimation(animPath: string): Promise<DojoAnimClip> {
    const { clip } = await this.loadAnimationWithSize(animPath);
    return clip;
  }

  private async loadAnimationWithSize(
    animPath: string,
  ): Promise<{ clip: DojoAnimClip; byteLength: number }> {
    const buffer = await this.readFileArrayBuffer(animPath);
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
  }

  public async loadPoseSchema(relPath: string): Promise<PoseSearchSchemaDoc> {
    const text = await this.readFileText(relPath);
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
  ): Promise<PoseSearchDatabaseDoc> {
    const text = await this.readFileText(relPath);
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
  ): Promise<PoseSearchNormalizationSetDoc> {
    const text = await this.readFileText(relPath);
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
  ): Promise<PoseSearchChooserDoc> {
    const text = await this.readFileText(relPath);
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

  public async loadAnimBlueprint(relPath: string): Promise<AnimBlueprintDoc> {
    const text = await this.readFileText(relPath);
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

  /**
   * Loads a batch of unique animation paths with bounded concurrency to avoid
   * saturating browser connection pools on 700+ clip sets.
   */
  private async loadAnimationBatch(
    animPaths: string[],
    concurrency = 24,
    onProgress?: (progress: {
      completed: number;
      total: number;
      loadedBytes: number;
    }) => void,
  ): Promise<{
    clipsByAnimPath: Map<string, DojoAnimClip>;
    loadedBytes: number;
  }> {
    const uniquePaths = Array.from(new Set(animPaths.filter(Boolean)));
    const clipsByAnimPath = new Map<string, DojoAnimClip>();
    const total = uniquePaths.length;
    let cursor = 0;
    let completed = 0;
    let loadedBytes = 0;

    onProgress?.({ completed: 0, total, loadedBytes: 0 });

    const worker = async () => {
      while (cursor < uniquePaths.length) {
        const idx = cursor++;
        const animPath = uniquePaths[idx];
        try {
          const { clip, byteLength } = await this.loadAnimationWithSize(animPath);
          clipsByAnimPath.set(animPath, clip);
          loadedBytes += byteLength;
        } catch {
          // Skip missing clips gracefully so editors can still inspect and repair
        }
        completed += 1;
        onProgress?.({ completed, total, loadedBytes });
      }
    };

    const workers: Promise<void>[] = [];
    const count = Math.min(concurrency, uniquePaths.length);
    for (let i = 0; i < count; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return { clipsByAnimPath, loadedBytes };
  }

  /**
   * Builds shared-MAD normalized PoseSearchIndices for a NormalizationSet document.
   */
  public async buildNormalizationSetDoc(
    normDoc: PoseSearchNormalizationSetDoc,
    skeleton: DojoSkeleton,
    onProgress?: (progress: MotionLoadProgress) => void,
  ): Promise<NormalizationSetBuildResult> {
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
    await Promise.all(
      uniqueDbPaths.map(async (dbPath) => {
        try {
          const doc = await this.loadMotionDatabase(dbPath);
          dbDocsByPath.set(dbPath, doc);
        } catch {
          // Skip missing db gracefully
        } finally {
          metaDone += 1;
          onProgress?.({
            phase: 'metadata',
            phaseProgress: metaDone / metaTotal,
            completed: metaDone,
            total: metaTotal,
          });
        }
      }),
    );

    const schemaPaths = new Set<string>();
    const animPaths: string[] = [];
    for (const dbDoc of dbDocsByPath.values()) {
      if (dbDoc.schemaPath) schemaPaths.add(dbDoc.schemaPath);
      for (const a of dbDoc.assets) {
        if (a.enabled && a.animPath) animPaths.push(a.animPath);
      }
    }

    const compiledSchemasByPath = new Map<string, ReturnType<typeof compilePoseSearchSchema>>();
    await Promise.all(
      Array.from(schemaPaths).map(async (sPath) => {
        try {
          const sDoc = await this.loadPoseSchema(sPath);
          compiledSchemasByPath.set(sPath, compilePoseSearchSchema(sDoc));
        } catch {
          compiledSchemasByPath.set(
            sPath,
            compilePoseSearchSchema(createDefaultPoseSearchSchema()),
          );
        }
      }),
    );

    const { clipsByAnimPath } = await this.loadAnimationBatch(
      animPaths,
      24,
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
    );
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
    }
    let lastYield = performance.now();
    for (let i = 0; i < extractPaths.length; i++) {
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
  ): Promise<{
    dbDoc: PoseSearchDatabaseDoc;
    schemaDoc: PoseSearchSchemaDoc;
    index: PoseSearchIndex;
    downloadTimeMs: number;
    indexBuildTimeMs: number;
    loadedAnimCount: number;
    loadedAnimBytes: number;
  }> {
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 0,
      completed: 0,
      total: 1,
    });
    const dbDoc = await this.loadMotionDatabase(dbPath);
    let schemaDoc: PoseSearchSchemaDoc;
    try {
      schemaDoc = dbDoc.schemaPath
        ? await this.loadPoseSchema(dbDoc.schemaPath)
        : createDefaultPoseSearchSchema();
    } catch {
      schemaDoc = createDefaultPoseSearchSchema();
    }

    // If database participates in a NormalizationSet, compute shared MAD deviations across the set
    if (dbDoc.normalizationSetPath?.trim()) {
      try {
        const normDoc = await this.loadNormalizationSet(
          dbDoc.normalizationSetPath.trim(),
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
        );
        const normalizedIndex = normResult.indicesByPath.get(dbPath);
        if (normalizedIndex) {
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
          };
        }
      } catch {
        // Fallback to standalone self-normalization if NormalizationSet cannot be read
      }
    }

    const compiled = compilePoseSearchSchema(schemaDoc);
    const dlStart = performance.now();
    const { clipsByAnimPath, loadedBytes } = await this.loadAnimationBatch(
      dbDoc.assets.filter((a) => a.enabled && a.animPath).map((a) => a.animPath),
      24,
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
    );
    const downloadTimeMs = performance.now() - dlStart;

    if (onProgress) {
      onProgress({
        phase: 'extracting',
        phaseProgress: 0,
        completed: 0,
        total: 1,
      });
      await yieldToMainThread();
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
  ): Promise<MotionMatchingRuntimeBundle> {
    const t0 = performance.now();
    const lower = assetPath.toLowerCase();

    if (!lower.endsWith('.dchooser.json')) {
      const built = await this.loadAndBuildMotionIndex(
        assetPath,
        skeleton,
        onProgress,
      );
      const indicesByPath = new Map<string, PoseSearchIndex>();
      indicesByPath.set(assetPath, built.index);
      const normalizationSets = new Map<string, PoseSearchNormalizationSetDoc>();
      if (built.dbDoc.normalizationSetPath?.trim()) {
        try {
          const ns = await this.loadNormalizationSet(
            built.dbDoc.normalizationSetPath.trim(),
          );
          normalizationSets.set(built.dbDoc.normalizationSetPath.trim(), ns);
        } catch {
          // ignore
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
      };
    }

    // Chooser runtime loading: gather all referenced databases & normalization sets
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 0,
      completed: 0,
      total: 1,
    });
    const chooserDoc = await this.loadMotionChooser(assetPath);
    const chooserDbPaths = collectChooserDatabasePaths(chooserDoc);

    const dbDocsByPath = new Map<string, PoseSearchDatabaseDoc>();
    const normSetPaths = new Set<string>();
    const normalizationSets = new Map<string, PoseSearchNormalizationSetDoc>();

    // Pass 1: Load all Chooser-referenced Database docs
    let dbMetaDone = 0;
    const dbMetaTotal = Math.max(1, chooserDbPaths.length);
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 0,
      completed: 0,
      total: dbMetaTotal,
    });
    await Promise.all(
      chooserDbPaths.map(async (dbPath) => {
        try {
          const doc = await this.loadMotionDatabase(dbPath);
          dbDocsByPath.set(dbPath, doc);
          if (doc.normalizationSetPath?.trim()) {
            normSetPaths.add(doc.normalizationSetPath.trim());
          }
        } catch {
          // Skip missing DB gracefully
        } finally {
          dbMetaDone += 1;
          onProgress?.({
            phase: 'metadata',
            phaseProgress: (dbMetaDone / dbMetaTotal) * 0.8,
            completed: dbMetaDone,
            total: dbMetaTotal,
          });
        }
      }),
    );

    // Pass 2: Load all referenced NormalizationSets and any additional member DBs needed for exact MAD
    await Promise.all(
      Array.from(normSetPaths).map(async (nsPath) => {
        try {
          const nsDoc = await this.loadNormalizationSet(nsPath);
          normalizationSets.set(nsPath, nsDoc);
        } catch {
          // Skip missing NormSet gracefully
        }
      }),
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
      await Promise.all(
        Array.from(new Set(extraDbPaths)).map(async (dbPath) => {
          try {
            const doc = await this.loadMotionDatabase(dbPath);
            dbDocsByPath.set(dbPath, doc);
          } catch {
            // Skip missing DB gracefully
          }
        }),
      );
    }

    // Pass 3: Deduplicate and load all Schemas & Clips in parallel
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
    await Promise.all(
      Array.from(schemaPaths).map(async (sPath) => {
        try {
          const sDoc = await this.loadPoseSchema(sPath);
          compiledSchemasByPath.set(sPath, compilePoseSearchSchema(sDoc));
        } catch {
          compiledSchemasByPath.set(
            sPath,
            compilePoseSearchSchema(createDefaultPoseSearchSchema()),
          );
        }
      }),
    );
    onProgress?.({
      phase: 'metadata',
      phaseProgress: 1,
      completed: dbDocsByPath.size,
      total: dbDocsByPath.size,
    });

    const dlStart = performance.now();
    const { clipsByAnimPath, loadedBytes } = await this.loadAnimationBatch(
      animPaths,
      24,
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
    );
    const downloadTimeMs = performance.now() - dlStart;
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
    }
    const idxStart = performance.now();
    let lastYield = idxStart;
    for (let i = 0; i < dbEntries.length; i++) {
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
    }
    const indicesByPath = new Map<string, PoseSearchIndex>();

    for (const [nsPath, nsDoc] of normalizationSets.entries()) {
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
      if (!indicesByPath.has(dbPath)) {
        indicesByPath.set(dbPath, assemblePoseSearchIndexFromRaw(raw));
      }
    }
    const indexBuildTimeMs = performance.now() - idxStart;

    let totalPoses = 0;
    for (const idx of indicesByPath.values()) {
      totalPoses += idx.numPoses;
    }

    onProgress?.({
      phase: 'indexing',
      phaseProgress: 1,
      completed: indicesByPath.size,
      total: indicesByPath.size,
    });

    const primaryDatabasePath =
      chooserDoc.fallbackDatabasePath?.trim() ||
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
    };
  }

  /**
   * Imports external `.glb` / `.gltf` / `.danim` files into `assets/`:
   * - GLB with SkinnedMesh -> saved as model `.glb` + auto-generated `.dmesh.json` (if missing)
   * - GLB with Animations -> baked into `.danim` (preserving existing notifies/curves if overwriting!)
   * - `.danim` -> saved directly
   */
  public async importExternalFiles(
    files: FileList | File[],
    targetDir = '',
  ): Promise<ImportReport> {
    const importedPaths: string[] = [];
    const messages: string[] = [];

    for (const file of Array.from(files)) {
      const lower = file.name.toLowerCase();

      if (lower.endsWith('.danim')) {
        const buf = await file.arrayBuffer();
        decodeDanim(buf); // validate container
        const destDir = targetDir || 'animations';
        const destPath = joinAssetPath(destDir, sanitizeBaseName(file.name));
        await this.writeFileBytes(destPath, buf);
        importedPaths.push(destPath);
        messages.push(`导入动画 ${destPath}`);
        continue;
      }

      if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
        const buf = await file.arrayBuffer();
        const gltf = await this.loader.parseGlbBuffer(buf);

        let hasSkinnedMesh = false;
        gltf.scene.traverse((obj) => {
          if ((obj as { isSkinnedMesh?: boolean }).isSkinnedMesh) {
            hasSkinnedMesh = true;
          }
        });

        const baseName = sanitizeBaseName(
          file.name.replace(/\.(glb|gltf)$/i, ''),
        );

        if (hasSkinnedMesh) {
          const destDir = targetDir || 'models';
          const ext = lower.endsWith('.glb') ? '.glb' : '.gltf';
          const modelPath = joinAssetPath(destDir, `${baseName}${ext}`);
          await this.writeFileBytes(modelPath, buf);

          const metaPath = getModelMetaPath(modelPath);
          const existingMeta = await this.readFileText(metaPath);
          if (!existingMeta) {
            const tempAsset = this.loader.buildCharacterFromGltf(
              gltf,
              baseName,
              undefined,
              modelPath,
            );
            if (tempAsset.meta) {
              await this.writeFileJson(metaPath, tempAsset.meta);
            }
          }

          importedPaths.push(modelPath);
          messages.push(`导入模型 ${modelPath}`);
        }

        if (gltf.animations.length > 0) {
          const animDir = targetDir || 'animations';
          for (let i = 0; i < gltf.animations.length; i++) {
            const threeClip = gltf.animations[i];
            const clipBaseName =
              gltf.animations.length === 1
                ? baseName
                : sanitizeBaseName(threeClip.name || `${baseName}_${i}`);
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
              threeClip,
              {
                name: clipBaseName,
                sampleRate: 60,
                sourceFileName: file.name,
                sourceTool: 'Dojo GLB Importer',
              },
              existingDoc,
            );

            await this.saveAnimation(animPath, baked);
            importedPaths.push(animPath);
            messages.push(
              existingDoc
                ? `重导并保留标注: ${animPath}`
                : `烘焙动画: ${animPath} (${baked.doc.frameCount}f, ${(baked.binary.byteLength / 1024).toFixed(1)}KB)`,
            );
          }
        }

        if (!hasSkinnedMesh && gltf.animations.length === 0) {
          messages.push(`跳过 ${file.name}（未检测到 SkinnedMesh 或动画轨道）`);
        }
      }
    }

    return { importedPaths, messages };
  }
}

export const dojoAssetManager = new DojoAssetManager();
