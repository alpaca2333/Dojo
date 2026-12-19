import type { MotionMatchingProgressEvent } from './RuntimeProtocol';
import { normalizeAssetRelPath } from './WasmAssetBridge';
import type { WasmRuntimeKernel } from './WasmRuntimeKernel';

const MOTION_FETCH_CONCURRENCY = 6;

interface ChooserJsonLike {
  fallbackDatabasePath?: string;
  tables?: Array<{
    rows?: Array<{
      output?: { type?: string; databasePath?: string };
    }>;
  }>;
}

interface DatabaseJsonLike {
  schemaPath?: string;
  normalizationSetPath?: string;
  assets?: Array<{
    animPath?: string;
    enabled?: boolean;
  }>;
}

interface NormSetJsonLike {
  databases?: string[];
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

/**
 * Lazy PIE loader for Motion Matching / AnimBlueprint dependency graphs.
 * Downloads configs and `.danim` clips on demand, injects them into `WasmRuntimeKernel`,
 * and emits structured progress snapshots without polluting the kernel transport layer.
 */
export class WasmMotionLoader {
  private loadGeneration = 0;
  private loadingSource: string | null = null;
  private pendingSource: string | null = null;
  private loadAbort: AbortController | null = null;
  private readonly loadedSources = new Set<string>();
  private readonly progressListeners = new Set<(ev: MotionMatchingProgressEvent) => void>();
  private readonly unsubscribeMounted: () => void;
  private disposed = false;

  constructor(private readonly kernel: WasmRuntimeKernel) {
    this.unsubscribeMounted = this.kernel.onMounted(() => {
      this.flushPending();
    });
  }

  public onProgress(listener: (ev: MotionMatchingProgressEvent) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  private emitProgress(ev: MotionMatchingProgressEvent): void {
    for (const fn of this.progressListeners) fn(ev);
  }

  public ensurePieMotionSource(sourcePath: string | null | undefined): void {
    const norm = sourcePath ? normalizeAssetRelPath(sourcePath) : '';
    if (!norm || this.disposed) return;
    if (this.loadedSources.has(norm) || this.loadingSource === norm) return;
    if (!this.kernel.isStarted || typeof fetch !== 'function') {
      this.pendingSource = norm;
      return;
    }
    this.pendingSource = null;
    this.beginLoad(norm);
  }

  public flushPending(): void {
    const pending = this.pendingSource;
    if (!pending) return;
    this.pendingSource = null;
    this.ensurePieMotionSource(pending);
  }

  public invalidateAsset(assetPath: string): void {
    const norm = normalizeAssetRelPath(assetPath).toLowerCase();
    if (
      norm &&
      !norm.endsWith('.danim') &&
      !norm.endsWith('.dmm.json') &&
      !norm.endsWith('.dchooser.json') &&
      !norm.endsWith('.dnorm.json') &&
      !norm.endsWith('.dschema.json') &&
      !norm.endsWith('.dabp.json')
    ) {
      return;
    }
    const prevLoading = this.loadingSource;
    this.loadedSources.clear();
    this.loadGeneration += 1;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.loadingSource = null;
    if (prevLoading && !this.disposed && this.kernel.isStarted) {
      // Restart the aborted load immediately so an SSE/file invalidation during PIE startup
      // never strands the character with state_machine == None.
      this.beginLoad(prevLoading);
    }
  }

  private beginLoad(sourcePath: string): void {
    if (this.disposed || !this.kernel.isStarted) return;
    this.loadAbort?.abort();
    const abort = new AbortController();
    this.loadAbort = abort;
    this.loadingSource = sourcePath;
    const generation = (this.loadGeneration += 1);
    const base = this.kernel.getAssetsBaseUrl().replace(/\/+$/, '');
    const sourceName =
      sourcePath.split('/').pop()?.replace(/\.(dchooser|dmm|dabp)\.json$/, '') ?? sourcePath;
    const signal = abort.signal;
    const stillCurrent = () =>
      generation === this.loadGeneration && !this.disposed && !signal.aborted;

    void (async () => {
      try {
        this.emitProgress({
          type: 'MotionMatchingProgress',
          phase: 'config',
          progress: 0.02,
          completed: 0,
          total: 1,
          loadedBytes: 0,
          label: `[1/4] Loading Config (${sourceName})`,
        });

        const fetchRequired = async (path: string) => {
          const response = await fetch(`${base}/${path}`, { signal });
          if (!response.ok) throw new Error(`${path} (HTTP ${response.status})`);
          return response;
        };
        const sourceRes = await fetchRequired(sourcePath);
        if (!stillCurrent()) return;
        const sourceJson = await sourceRes.text();
        if (!stillCurrent()) return;

        const dbPathSet = new Set<string>();
        const blueprintClipPaths = new Set<string>();
        if (sourcePath.endsWith('.dabp.json')) {
          this.kernel.registerJsonAsset('anim_blueprint', sourcePath, sourceJson);
          const bpDoc = JSON.parse(sourceJson) as {
            nodes?: Array<{
              type?: string;
              params?: { states?: Array<{ isConduit?: boolean; clipPath?: string }> };
            }>;
          };
          for (const node of bpDoc.nodes ?? []) {
            if (node.type === 'state_machine') {
              for (const st of node.params?.states ?? []) {
                if (!st.isConduit && st.clipPath) {
                  blueprintClipPaths.add(normalizeAssetRelPath(st.clipPath));
                }
              }
            }
          }
        } else if (sourcePath.endsWith('.dchooser.json')) {
          this.kernel.registerJsonAsset('mm_chooser', sourcePath, sourceJson);
          const chooserDoc = JSON.parse(sourceJson) as ChooserJsonLike;
          for (const table of chooserDoc.tables ?? []) {
            for (const row of table.rows ?? []) {
              if (row.output?.type === 'database' && row.output.databasePath) {
                dbPathSet.add(normalizeAssetRelPath(row.output.databasePath));
              }
            }
          }
          if (chooserDoc.fallbackDatabasePath) {
            dbPathSet.add(normalizeAssetRelPath(chooserDoc.fallbackDatabasePath));
          }
        } else if (sourcePath.endsWith('.dmm.json')) {
          dbPathSet.add(sourcePath);
        } else {
          throw new Error(`Unsupported motion source "${sourcePath}"`);
        }

        const initialDbPaths = Array.from(dbPathSet);
        const normSetPaths = new Set<string>();
        const schemaPaths = new Set<string>();
        const animPathSet = new Set<string>(blueprintClipPaths);
        let loadedDbs = 0;

        await runWithConcurrency(initialDbPaths, MOTION_FETCH_CONCURRENCY, async (dbPath) => {
          if (!stillCurrent()) return;
          const res = await fetchRequired(dbPath);
          const text = await res.text();
          if (!stillCurrent()) return;
          this.kernel.registerJsonAsset('mm_database', dbPath, text);
          const dbDoc = JSON.parse(text) as DatabaseJsonLike;
          if (dbDoc.schemaPath) schemaPaths.add(normalizeAssetRelPath(dbDoc.schemaPath));
          if (dbDoc.normalizationSetPath) {
            normSetPaths.add(normalizeAssetRelPath(dbDoc.normalizationSetPath));
          }
          for (const a of dbDoc.assets ?? []) {
            if (a.enabled !== false && a.animPath) {
              animPathSet.add(normalizeAssetRelPath(a.animPath));
            }
          }
          loadedDbs++;
        });

        const extraDbPaths: string[] = [];
        for (const normPath of normSetPaths) {
          if (!stillCurrent()) return;
          const res = await fetchRequired(normPath);
          const text = await res.text();
          if (!stillCurrent()) return;
          this.kernel.registerJsonAsset('mm_norm_set', normPath, text);
          const normDoc = JSON.parse(text) as NormSetJsonLike;
          for (const p of normDoc.databases ?? []) {
            const np = normalizeAssetRelPath(p);
            if (np && !dbPathSet.has(np)) {
              dbPathSet.add(np);
              extraDbPaths.push(np);
            }
          }
        }
        if (extraDbPaths.length > 0) {
          await runWithConcurrency(extraDbPaths, MOTION_FETCH_CONCURRENCY, async (dbPath) => {
            if (!stillCurrent()) return;
            const res = await fetchRequired(dbPath);
            const text = await res.text();
            if (!stillCurrent()) return;
            this.kernel.registerJsonAsset('mm_database', dbPath, text);
            const dbDoc = JSON.parse(text) as DatabaseJsonLike;
            if (dbDoc.schemaPath) schemaPaths.add(normalizeAssetRelPath(dbDoc.schemaPath));
            for (const a of dbDoc.assets ?? []) {
              if (a.enabled !== false && a.animPath) {
                animPathSet.add(normalizeAssetRelPath(a.animPath));
              }
            }
            loadedDbs++;
          });
        }

        await runWithConcurrency(Array.from(schemaPaths), MOTION_FETCH_CONCURRENCY, async (sp) => {
          if (!stillCurrent()) return;
          const res = await fetchRequired(sp);
          const text = await res.text();
          if (!stillCurrent()) return;
          this.kernel.registerJsonAsset('mm_schema', sp, text);
        });

        if (!stillCurrent()) return;
        const uniqueClips = Array.from(animPathSet);
        const totalClips = uniqueClips.length;

        this.emitProgress({
          type: 'MotionMatchingProgress',
          phase: 'downloading',
          progress: 0.08,
          completed: 0,
          total: totalClips,
          loadedBytes: 0,
          label: `[2/4] Downloading Clips 0/${totalClips}`,
        });

        const clipConcurrency = globalThis.matchMedia?.('(pointer: coarse)').matches
          ? 4
          : MOTION_FETCH_CONCURRENCY;
        let completedClips = 0;
        let loadedBytes = 0;
        let lastProgressAt = 0;

        await runWithConcurrency(uniqueClips, clipConcurrency, async (clipPath) => {
          if (!stillCurrent()) return;
          const res = await fetchRequired(clipPath);
          const buf = await res.arrayBuffer();
          if (!stillCurrent()) return;
          const bytes = new Uint8Array(buf);
          this.kernel.registerDanim(clipPath, bytes);
          completedClips++;
          loadedBytes += bytes.byteLength;
          const now = performance.now();
          if (completedClips === totalClips || now - lastProgressAt >= 80) {
            lastProgressAt = now;
            const mb = (loadedBytes / (1024 * 1024)).toFixed(1);
            const frac = completedClips / Math.max(1, totalClips);
            this.emitProgress({
              type: 'MotionMatchingProgress',
              phase: 'downloading',
              progress: 0.08 + frac * 0.47,
              completed: completedClips,
              total: totalClips,
              loadedBytes,
              label: `[2/4] Downloading Clips ${completedClips}/${totalClips} (${mb} MB)`,
            });
          }
        });

        if (!stillCurrent()) return;

        if (sourcePath.endsWith('.dabp.json')) {
          this.kernel.commitMotionSource(sourcePath);
          this.loadedSources.add(sourcePath);
          if (this.loadingSource === sourcePath) {
            this.loadingSource = null;
            this.loadAbort = null;
          }
          this.emitProgress({
            type: 'MotionMatchingProgress',
            phase: 'ready',
            progress: 1.0,
            completed: totalClips,
            total: totalClips,
            loadedBytes,
            label: `State Machine Ready (${sourceName}, ${totalClips} clips)`,
          });
          return;
        }

        this.emitProgress({
          type: 'MotionMatchingProgress',
          phase: 'extracting',
          progress: 0.55,
          completed: loadedDbs,
          total: loadedDbs,
          loadedBytes,
          label: '[3/4] Preparing feature extraction…',
        });
        this.kernel.commitMotionSource(sourcePath);
        this.loadedSources.add(sourcePath);
        if (this.loadingSource === sourcePath) {
          this.loadingSource = null;
          this.loadAbort = null;
        }
      } catch (err) {
        if (this.loadingSource === sourcePath) {
          this.loadingSource = null;
          this.loadAbort = null;
        }
        if (!stillCurrent()) return;
        const aborted = err instanceof Error && err.name === 'AbortError';
        if (aborted) return;
        this.emitProgress({
          type: 'MotionMatchingProgress',
          phase: 'error',
          progress: 0,
          completed: 0,
          total: 0,
          loadedBytes: 0,
          label: `Motion Matching load failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
  }

  public dispose(): void {
    this.disposed = true;
    this.unsubscribeMounted();
    this.loadGeneration += 1;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.loadingSource = null;
    this.pendingSource = null;
    this.loadedSources.clear();
    this.progressListeners.clear();
  }
}
