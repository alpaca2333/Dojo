import type { DojoSkeleton } from '../anim/Skeleton';
import type {
  MotionMatchingSourceKind,
  PoseSearchChooserDoc,
  PoseSearchNormalizationSetDoc,
} from './MotionMatchingTypes';
import type { PoseSearchIndex } from './PoseSearchIndex';

/**
 * Compiled, immutable Motion Matching runtime asset bundle produced by
 * `DojoAssetManager.loadAndBuildMotionRuntime()`.
 *
 * Architectural invariant:
 * - This bundle contains ONLY read-only compiled data (`.danim` clips, feature
 *   matrices, PCA matrices, KD-Trees, Chooser/NormalizationSet docs).
 * - It MUST NEVER store per-session mutable simulation state (playback cursor,
 *   trajectory history, inertializer residuals, pose cooldowns, or controller refs).
 * - Multiple ephemeral `PlayerSimulationRuntime` instances (PIE #1, PIE #2, ...)
 *   safely share the exact same cached `ReadonlyMotionMatchingRuntimeBundle`
 *   with zero cross-session state contamination.
 */
export interface MotionMatchingRuntimeBundle {
  sourceKind: MotionMatchingSourceKind;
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
  expectedAnimCount: number;
  failedDbCount: number;
  failedSchemaCount: number;
  failedAnimCount: number;
}

export type ReadonlyMotionMatchingRuntimeBundle =
  Readonly<MotionMatchingRuntimeBundle>;

function normalizeAssetPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

const MOTION_ASSET_EXTENSIONS = [
  '.dchooser.json',
  '.dmm.json',
  '.dschema.json',
  '.dnorm.json',
  '.danim',
] as const;

export function isMotionRelatedAssetPath(relPath: string): boolean {
  const lower = normalizeAssetPath(relPath).toLowerCase();
  for (let i = 0; i < MOTION_ASSET_EXTENSIONS.length; i++) {
    if (lower.endsWith(MOTION_ASSET_EXTENSIONS[i])) {
      return true;
    }
  }
  return false;
}

/**
 * Computes a fast, deterministic FNV-1a structural signature for a `DojoSkeleton`.
 * Two skeletons produce the same signature if and only if they share identical bone
 * order, names, parent links, root/pelvis indices, and quantized bind transforms.
 */
export function computeSkeletonSignature(skeleton: DojoSkeleton): string {
  let hash = 0x811c9dc5;
  const mixInt = (v: number) => {
    hash ^= v & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (v >>> 8) & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (v >>> 16) & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (v >>> 24) & 0xff;
    hash = Math.imul(hash, 0x01000193);
  };
  const mixStr = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      hash ^= s.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    hash ^= 0xff;
    hash = Math.imul(hash, 0x01000193);
  };

  mixInt(skeleton.boneCount);
  mixInt(skeleton.rootBoneIndex);
  mixInt(skeleton.pelvisBoneIndex);

  for (let i = 0; i < skeleton.bones.length; i++) {
    const b = skeleton.bones[i];
    mixStr(b.name);
    mixInt(b.parentIndex);
    mixInt(Math.round(b.bindPos.x * 10000));
    mixInt(Math.round(b.bindPos.y * 10000));
    mixInt(Math.round(b.bindPos.z * 10000));
    mixInt(Math.round(b.bindRot.x * 10000));
    mixInt(Math.round(b.bindRot.y * 10000));
    mixInt(Math.round(b.bindRot.z * 10000));
    mixInt(Math.round(b.bindRot.w * 10000));
  }

  return `${skeleton.boneCount}:${skeleton.rootBoneIndex}:${skeleton.pelvisBoneIndex}:${(hash >>> 0).toString(16)}`;
}

interface CacheEntry {
  readonly bundle: ReadonlyMotionMatchingRuntimeBundle;
  readonly sourcePath: string;
  readonly referencedPaths: Set<string>;
}

/**
 * Read-only cache of compiled Motion Matching runtime bundles (`PoseSearchIndex`
 * + decoded `.danim` clips + PCA/KD-Trees), strictly separated from ephemeral
 * per-PIE `PlayerSimulationRuntime` / `MotionMatchingController` instances.
 *
 * Enables 0ms Motion Matching attachment on PIE Run #2+ while guaranteeing zero
 * state leakage across runs, and automatically invalidates affected entries when
 * motion assets change on disk.
 */
export class MotionMatchingAssetCache {
  private readonly entries = new Map<string, CacheEntry>();

  private makeKey(sourcePath: string, skeleton: DojoSkeleton): string {
    return `${normalizeAssetPath(sourcePath)}::${computeSkeletonSignature(skeleton)}`;
  }

  public get(
    sourcePath: string,
    skeleton: DojoSkeleton,
  ): ReadonlyMotionMatchingRuntimeBundle | null {
    if (!sourcePath) return null;
    const key = this.makeKey(sourcePath, skeleton);
    return this.entries.get(key)?.bundle ?? null;
  }

  public set(
    sourcePath: string,
    skeleton: DojoSkeleton,
    bundle: MotionMatchingRuntimeBundle,
  ): ReadonlyMotionMatchingRuntimeBundle {
    const normSource = normalizeAssetPath(sourcePath);
    const key = this.makeKey(normSource, skeleton);
    const referencedPaths = new Set<string>();
    referencedPaths.add(normSource);
    if (bundle.sourcePath) {
      referencedPaths.add(normalizeAssetPath(bundle.sourcePath));
    }
    if (bundle.primaryDatabasePath) {
      referencedPaths.add(normalizeAssetPath(bundle.primaryDatabasePath));
    }
    for (const nsPath of bundle.normalizationSets.keys()) {
      referencedPaths.add(normalizeAssetPath(nsPath));
    }
    for (const [dbPath, idx] of bundle.indicesByPath.entries()) {
      referencedPaths.add(normalizeAssetPath(dbPath));
      if (idx.schemaPath) {
        referencedPaths.add(normalizeAssetPath(idx.schemaPath));
      }
      if (idx.dbDoc.normalizationSetPath) {
        referencedPaths.add(normalizeAssetPath(idx.dbDoc.normalizationSetPath));
      }
      for (const animPath of idx.clipsByAnimPath.keys()) {
        referencedPaths.add(normalizeAssetPath(animPath));
      }
    }

    const frozen = Object.freeze({ ...bundle });
    this.entries.set(key, {
      bundle: frozen,
      sourcePath: normSource,
      referencedPaths,
    });
    return frozen;
  }

  /**
   * Invalidates cached bundles affected by changed asset paths.
   * Passing an empty array (e.g. SSE reconnect) clears all cached bundles.
   */
  public invalidateByAssetPaths(changedPaths: readonly string[]): number {
    if (this.entries.size === 0) return 0;
    if (changedPaths.length === 0) {
      const count = this.entries.size;
      this.entries.clear();
      return count;
    }

    const normChanged = changedPaths
      .map(normalizeAssetPath)
      .filter((p) => p.length > 0 && isMotionRelatedAssetPath(p));
    if (normChanged.length === 0) return 0;

    let removed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      let hit = false;
      for (let i = 0; i < normChanged.length; i++) {
        if (entry.referencedPaths.has(normChanged[i])) {
          hit = true;
          break;
        }
      }
      if (hit) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  public invalidateSource(sourcePath: string): number {
    const norm = normalizeAssetPath(sourcePath);
    let removed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.sourcePath === norm || entry.referencedPaths.has(norm)) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  public clear(): void {
    this.entries.clear();
  }

  public get size(): number {
    return this.entries.size;
  }
}

/** Shared read-only Motion Matching runtime bundle cache across the application. */
export const dojoMotionAssetCache = new MotionMatchingAssetCache();
