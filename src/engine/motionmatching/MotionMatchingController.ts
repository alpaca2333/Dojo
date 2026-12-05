import * as THREE from 'three';
import { DojoSkeleton } from '../anim/Skeleton';
import { DojoAnimClip } from '../anim/AnimClip';
import { Pose } from '../anim/Pose';
import { EvaluatedClipSampleInfo } from '../anim/AnimPlayer';
import {
  ChannelCostEntry,
  ChooserTableNode,
  CompiledSchema,
  MotionGait,
  MotionMatchingDebugSnapshot,
  MotionMatchingDriveMode,
  MotionMatchingInterruptMode,
  MotionMatchingQueryContext,
  MotionMatchingRuntimeOverrides,
  MotionMatchingSourceKind,
  MotionMatchingTransitionLog,
  MotionMovementMode,
  MotionMovementState,
  MotionStance,
  PoseSearchChooserDoc,
  PoseSearchMode,
  PoseSearchResult,
} from './MotionMatchingTypes';
import {
  encodeFeatureVector3,
  estimateTrajectorySpeedRatio,
} from './PoseSearchSchema';
import { PoseSearchIndex } from './PoseSearchIndex';
import {
  buildChooserTableMap,
  evaluateMotionChooser,
} from './PoseSearchChooser';
import { TrajectoryPredictor } from './TrajectoryPredictor';
import { PoseHistory } from './PoseHistory';
import { PoseInertializer } from './Inertializer';

const _invRootQuat = new THREE.Quaternion();
const _samplePos = new THREE.Vector3();
const _sampleFacing = new THREE.Quaternion();
const _sampleVel = new THREE.Vector3();
const _localVec = new THREE.Vector3();
const _relQuat = new THREE.Quaternion();
const _axisVec = new THREE.Vector3();
const _bonePos = new THREE.Vector3();
const _boneRot = new THREE.Quaternion();
const _boneVel = new THREE.Vector3();

function axisOfQuat(
  axis: 'x' | 'y' | 'z',
  q: THREE.Quaternion,
  out: THREE.Vector3,
): THREE.Vector3 {
  if (axis === 'x') out.set(1, 0, 0);
  else if (axis === 'y') out.set(0, 1, 0);
  else out.set(0, 0, 1);
  return out.applyQuaternion(q);
}

interface CoreMotionStateSnapshot {
  movementMode: MotionMovementMode;
  stance: MotionStance;
  movementState: MotionMovementState;
  gait: MotionGait;
}

/**
 * Core Runtime Motion Matching Controller.
 * Implements UE 5.8 FAnimNode_MotionMatching + UPoseSearchLibrary::MotionMatch:
 * - Single-database AND Multi-Database Chooser (AllResults) joint search
 * - Cross-database NormalizationSet compatible cost comparison
 * - InterruptMode (DoNotInterrupt vs InterruptOnDatabaseChange) & DatabaseTags
 * - Trajectory prediction & history
 * - Per-schema cached query feature vector assembly (Continuing Pose vs Pose History)
 * - PCA-KDTree kNN & BruteForce search with NonSelectable filters
 * - Dynamic PlayRate speed-ratio warping
 * - Quintic Inertialization & Crossfade blending
 */
export class MotionMatchingController {
  public readonly skeleton: DojoSkeleton;
  public readonly trajectoryPredictor = new TrajectoryPredictor();
  public readonly poseHistory: PoseHistory;
  public readonly inertializer: PoseInertializer;

  // Mounted source state (single DB or Chooser multi-DB bundle)
  private sourceKind: MotionMatchingSourceKind = 'database';
  private sourcePath = '';
  private chooserDoc: PoseSearchChooserDoc | null = null;
  private chooserTableMap = new Map<string, ChooserTableNode>();
  private indicesByPath = new Map<string, PoseSearchIndex>();
  private primaryDatabasePath = '';

  // Active playback & database state
  private activeIndex: PoseSearchIndex | null = null;
  private activeDatabasePath = '';
  private activeDatabaseTags: string[] = [];
  private activeClip: DojoAnimClip | null = null;
  private activeAnimPath = '';
  private activeClipLooping = true;
  private activeTime = 0;
  private prevTime = 0;
  private activePoseIdx = -1;
  private wantedPlayRate = 1.0;
  private elapsedSinceSearch = 0;
  private jumpCount = 0;
  private transitionSeq = 0;
  private clock = 0;

  // Per-database pose reselection cooldown history: dbPath -> (poseIdx -> ageSeconds)
  private readonly poseHistoryByDb = new Map<string, Map<number, number>>();

  // Live zero-GC query & scratch buffers
  private queryVector: Float32Array<ArrayBufferLike> = new Float32Array(0);
  private readonly queryVecCacheBySchema = new Map<
    CompiledSchema,
    Float32Array<ArrayBufferLike>
  >();
  private pcaQueryScratch = new Float32Array(64);
  private readonly targetPoseScratch: Pose;
  private readonly bindPoseCache: Pose;
  private readonly bindMatScratch = new THREE.Matrix4();
  private readonly bindScaleScratch = new THREE.Vector3();
  private readonly nonSelectableSet = new Set<number>();
  private readonly candidatePathsScratch: string[] = [];
  private readonly candidateIndicesScratch: PoseSearchIndex[] = [];
  private readonly seenPathsScratch = new Set<string>();
  private readonly visitedTablesScratch = new Set<string>();

  // State transition tracking for InterruptOnDatabaseChange
  private prevCoreState: CoreMotionStateSnapshot | null = null;
  private lastInterruptMode: MotionMatchingInterruptMode = 'do_not_interrupt';
  private lastActiveCandidateNames: string[] = [];
  private lastMotionContext: MotionMatchingQueryContext | null = null;

  // Runtime tuning overrides (for live experimentation in Dojo Playground)
  public overrides: MotionMatchingRuntimeOverrides = {
    enablePlayRateWarping: true,
    driveMode: 'steered_root_motion',
  };

  // Telemetry & Debugger state
  public lastResult: PoseSearchResult | null = null;
  public lastEvaluatedSample: EvaluatedClipSampleInfo | null = null;
  public didJumpThisFrame = false;
  public lastTransitionBlendTime = 0.2;
  private readonly recentTransitions: MotionMatchingTransitionLog[] = [];
  private readonly maxTransitionLogs = 24;

  constructor(skeleton: DojoSkeleton) {
    this.skeleton = skeleton;
    this.poseHistory = new PoseHistory(skeleton.boneCount, 18);
    this.inertializer = new PoseInertializer(skeleton.boneCount);
    this.targetPoseScratch = new Pose(skeleton.boneCount);
    this.bindPoseCache = new Pose(skeleton.boneCount);
    this.bindPoseCache.resetToBindPose(skeleton);
    this.bindPoseCache.computeComponentSpace(skeleton);
  }

  /**
   * Mounts a single PoseSearchIndex (legacy / single-database mode).
   */
  public setIndex(index: PoseSearchIndex | null, databasePath = ''): void {
    this.sourceKind = 'database';
    this.sourcePath = databasePath;
    this.chooserDoc = null;
    this.chooserTableMap.clear();
    this.indicesByPath.clear();
    this.queryVecCacheBySchema.clear();

    if (index) {
      const key = databasePath || index.dbPath || index.dbDoc.name;
      this.indicesByPath.set(key, index);
      this.primaryDatabasePath = key;
      this.activeIndex = index;
      this.activeDatabasePath = key;
      this.activeDatabaseTags = [...(index.dbDoc.tags ?? [])];
      this.queryVector = new Float32Array(index.cardinality);
      this.queryVecCacheBySchema.set(index.schema, this.queryVector);
      this.ensurePcaScratch(index.pcaComponents);
    } else {
      this.primaryDatabasePath = '';
      this.activeIndex = null;
      this.activeDatabasePath = '';
      this.activeDatabaseTags = [];
      this.queryVector = new Float32Array(0);
    }
    this.resetState();
  }

  /**
   * Mounts a multi-bucket Chooser runtime bundle (or single DB bundle).
   */
  public setChooserRuntime(params: {
    sourceKind: MotionMatchingSourceKind;
    sourcePath: string;
    chooserDoc: PoseSearchChooserDoc | null;
    indicesByPath: Map<string, PoseSearchIndex>;
    primaryDatabasePath: string;
  }): void {
    this.sourceKind = params.sourceKind;
    this.sourcePath = params.sourcePath;
    this.chooserDoc = params.chooserDoc;
    this.chooserTableMap = params.chooserDoc
      ? buildChooserTableMap(params.chooserDoc)
      : new Map();
    this.indicesByPath = new Map(params.indicesByPath);
    this.primaryDatabasePath = params.primaryDatabasePath;
    this.queryVecCacheBySchema.clear();

    let maxPca = 4;
    for (const idx of this.indicesByPath.values()) {
      if (!this.queryVecCacheBySchema.has(idx.schema)) {
        this.queryVecCacheBySchema.set(
          idx.schema,
          new Float32Array(idx.cardinality),
        );
      }
      if (idx.pcaComponents > maxPca) maxPca = idx.pcaComponents;
    }
    this.ensurePcaScratch(maxPca);

    const primaryCandidate = params.primaryDatabasePath
      ? this.indicesByPath.get(params.primaryDatabasePath)
      : undefined;
    let primary: PoseSearchIndex | null =
      primaryCandidate && primaryCandidate.numPoses > 0 && primaryCandidate.cardinality > 0
        ? primaryCandidate
        : null;
    if (!primary) {
      for (const idx of this.indicesByPath.values()) {
        if (idx.numPoses > 0 && idx.cardinality > 0) {
          primary = idx;
          break;
        }
      }
    }
    if (!primary) {
      primary = primaryCandidate ?? this.indicesByPath.values().next().value ?? null;
    }

    this.activeIndex = primary;
    this.activeDatabasePath = primary
      ? primary.dbPath || params.primaryDatabasePath
      : '';
    this.activeDatabaseTags = [...(primary?.dbDoc.tags ?? [])];
    this.queryVector = primary
      ? (this.queryVecCacheBySchema.get(primary.schema) ??
        new Float32Array(primary.cardinality))
      : new Float32Array(0);

    this.resetState();
  }

  private ensurePcaScratch(pcaComponents: number): void {
    const needed = Math.max(1, pcaComponents);
    if (this.pcaQueryScratch.length < needed) {
      this.pcaQueryScratch = new Float32Array(needed);
    }
  }

  public getIndex(): PoseSearchIndex | null {
    return this.activeIndex;
  }

  public getDatabasePath(): string {
    return this.activeDatabasePath || this.sourcePath;
  }

  public getSourcePath(): string {
    return this.sourcePath;
  }

  public getSourceKind(): MotionMatchingSourceKind {
    return this.sourceKind;
  }

  public getActiveDatabaseTags(): readonly string[] {
    return this.activeDatabaseTags;
  }

  public getLastQueryVector(): Float32Array {
    return this.queryVector;
  }

  public getEffectiveDriveMode(): MotionMatchingDriveMode {
    return this.overrides.driveMode ?? 'steered_root_motion';
  }

  public setOverrides(patch: Partial<MotionMatchingRuntimeOverrides>): void {
    this.overrides = { ...this.overrides, ...patch };
  }

  public resetState(
    charPos?: THREE.Vector3,
    charFacing?: THREE.Quaternion,
  ): void {
    this.activeClip = null;
    this.activeAnimPath = '';
    this.activeTime = 0;
    this.prevTime = 0;
    this.activePoseIdx = -1;
    this.wantedPlayRate = 1.0;
    this.elapsedSinceSearch = 999;
    this.jumpCount = 0;
    this.transitionSeq = 0;
    this.clock = 0;
    this.lastResult = null;
    this.lastEvaluatedSample = null;
    this.didJumpThisFrame = false;
    this.lastTransitionBlendTime = 0.2;
    this.recentTransitions.length = 0;
    this.poseHistory.reset();
    this.poseHistoryByDb.clear();
    this.inertializer.reset();
    this.prevCoreState = null;
    this.lastInterruptMode = 'do_not_interrupt';
    this.lastActiveCandidateNames = [];
    this.lastMotionContext = null;

    if (this.primaryDatabasePath && this.indicesByPath.has(this.primaryDatabasePath)) {
      const primary = this.indicesByPath.get(this.primaryDatabasePath)!;
      this.activeIndex = primary;
      this.activeDatabasePath = this.primaryDatabasePath;
      this.activeDatabaseTags = [...(primary.dbDoc.tags ?? [])];
    }

    if (charPos && charFacing) {
      this.trajectoryPredictor.reset(charPos, charFacing);
    }
  }

  private getEffectiveSearchMode(idx?: PoseSearchIndex | null): PoseSearchMode {
    return (
      this.overrides.searchMode ??
      idx?.dbDoc.searchMode ??
      this.activeIndex?.dbDoc.searchMode ??
      'pca_kdtree'
    );
  }

  private getEffectiveUseInertialization(idx?: PoseSearchIndex | null): boolean {
    return (
      this.overrides.useInertialization ??
      idx?.dbDoc.useInertialization ??
      this.activeIndex?.dbDoc.useInertialization ??
      true
    );
  }

  private getEffectiveBlendTime(
    targetIdx?: PoseSearchIndex | null,
    ctx?: MotionMatchingQueryContext,
  ): number {
    const base =
      this.overrides.blendTime ??
      targetIdx?.dbDoc.blendTime ??
      this.activeIndex?.dbDoc.blendTime ??
      0.2;
    if (ctx && (ctx.justLandedLight || ctx.justLandedHeavy)) {
      return Math.min(base, 0.1);
    }
    if (ctx && ctx.movementMode === 'in_air') {
      return Math.min(base, 0.12);
    }
    return base;
  }

  private getEffectiveContinuingBias(idx?: PoseSearchIndex | null): number {
    return (
      this.overrides.continuingPoseCostBias ??
      idx?.dbDoc.continuingPoseCostBias ??
      this.activeIndex?.dbDoc.continuingPoseCostBias ??
      -0.01
    );
  }

  private getEffectiveReselectHistory(idx?: PoseSearchIndex | null): number {
    return (
      this.overrides.poseReselectHistory ??
      idx?.dbDoc.poseReselectHistory ??
      this.activeIndex?.dbDoc.poseReselectHistory ??
      0.3
    );
  }

  private getEffectiveSearchThrottle(idx?: PoseSearchIndex | null): number {
    return (
      this.overrides.searchThrottleTime ??
      idx?.dbDoc.searchThrottleTime ??
      this.activeIndex?.dbDoc.searchThrottleTime ??
      0.0
    );
  }

  private updatePerDbPoseHistory(
    dt: number,
    maxHistoryTime: number,
    recordDbPath?: string,
    recordPoseIdx = -1,
  ): void {
    if (dt > 0) {
      for (const map of this.poseHistoryByDb.values()) {
        for (const [poseIdx, age] of map.entries()) {
          const nextAge = age + dt;
          if (nextAge >= maxHistoryTime) {
            map.delete(poseIdx);
          } else {
            map.set(poseIdx, nextAge);
          }
        }
      }
    }
    if (recordDbPath && recordPoseIdx >= 0 && maxHistoryTime > 0) {
      let map = this.poseHistoryByDb.get(recordDbPath);
      if (!map) {
        map = new Map<number, number>();
        this.poseHistoryByDb.set(recordDbPath, map);
      }
      map.set(recordPoseIdx, 0);
    }
  }

  /**
   * Steps Motion Matching for one simulation frame and writes evaluated Pose + RootMotionDelta.
   */
  public update(
    dt: number,
    charPos: THREE.Vector3,
    charFacing: THREE.Quaternion,
    charVelocity: THREE.Vector3,
    desiredInputDir: THREE.Vector3,
    isSprinting: boolean,
    extractRootMotion: boolean,
    outPose: Pose,
    motionContext?: MotionMatchingQueryContext,
    targetMaxSpeed?: number,
    controllerYawRad?: number,
    isGrounded = true,
    desiredFacingYawRad?: number,
  ): void {
    this.lastEvaluatedSample = null;
    this.didJumpThisFrame = false;

    if (this.indicesByPath.size === 0) {
      outPose.resetToBindPose(this.skeleton);
      return;
    }

    this.clock += Math.max(0, dt);

    // 1) Update trajectory history + future movement prediction
    this.trajectoryPredictor.update(
      dt,
      charPos,
      charFacing,
      charVelocity,
      desiredInputDir,
      isSprinting,
      targetMaxSpeed,
      controllerYawRad,
      isGrounded,
      desiredFacingYawRad,
    );

    // 2) Advance currently playing clip time & PoseIndicesHistory
    this.prevTime = this.activeTime;
    if (this.activeClip && dt > 0) {
      this.activeTime += dt * this.wantedPlayRate;
      if (this.activeClipLooping) {
        this.activeTime =
          ((this.activeTime % this.activeClip.duration) +
            this.activeClip.duration) %
          this.activeClip.duration;
      } else {
        this.activeTime = Math.min(this.activeClip.duration, this.activeTime);
      }
    }

    const reselectHistory = this.getEffectiveReselectHistory();
    if (dt > 0) {
      this.poseHistory.updatePoseIndicesHistory(dt, reselectHistory, -1);
      this.updatePerDbPoseHistory(dt, reselectHistory);
    }

    // 3) Evaluate Chooser (or single database) to determine candidate buckets this frame
    this.candidateIndicesScratch.length = 0;
    this.candidatePathsScratch.length = 0;

    let effectiveCtx: MotionMatchingQueryContext | undefined = motionContext;
    if (motionContext) {
      effectiveCtx =
        motionContext.currentDatabaseTags.length > 0 ||
        this.activeDatabaseTags.length === 0
          ? motionContext
          : {
              ...motionContext,
              currentDatabaseTags: this.activeDatabaseTags,
            };
      this.lastMotionContext = effectiveCtx;
    }

    if (this.chooserDoc && effectiveCtx) {
      evaluateMotionChooser(
        this.chooserDoc,
        effectiveCtx,
        this.candidatePathsScratch,
        this.chooserTableMap,
        this.seenPathsScratch,
        this.visitedTablesScratch,
      );
      for (let i = 0; i < this.candidatePathsScratch.length; i++) {
        const p = this.candidatePathsScratch[i];
        const idx = this.indicesByPath.get(p);
        if (idx && idx.numPoses > 0 && idx.cardinality > 0) {
          this.candidateIndicesScratch.push(idx);
        }
      }
    }

    // Fallback to primary, active, or any valid non-empty index if chooser returned no valid buckets
    if (this.candidateIndicesScratch.length === 0) {
      const primaryFb = this.primaryDatabasePath
        ? this.indicesByPath.get(this.primaryDatabasePath)
        : undefined;
      let fallback: PoseSearchIndex | undefined =
        primaryFb && primaryFb.numPoses > 0 && primaryFb.cardinality > 0
          ? primaryFb
          : this.activeIndex &&
              this.activeIndex.numPoses > 0 &&
              this.activeIndex.cardinality > 0
            ? this.activeIndex
            : undefined;
      if (!fallback) {
        for (const idx of this.indicesByPath.values()) {
          if (idx.numPoses > 0 && idx.cardinality > 0) {
            fallback = idx;
            break;
          }
        }
      }
      if (fallback && fallback.numPoses > 0 && fallback.cardinality > 0) {
        this.candidateIndicesScratch.push(fallback);
      }
    }

    if (this.candidateIndicesScratch.length === 0) {
      outPose.resetToBindPose(this.skeleton);
      return;
    }

    this.lastActiveCandidateNames = this.candidateIndicesScratch.map(
      (i) => i.dbDoc.name,
    );

    // 4) Determine InterruptMode (GASP Get_MMInterruptMode)
    const activeDbInCandidates =
      this.activeIndex !== null &&
      this.candidateIndicesScratch.includes(this.activeIndex);

    const coreStateChanged =
      effectiveCtx !== undefined &&
      this.prevCoreState !== null &&
      (effectiveCtx.movementMode !== this.prevCoreState.movementMode ||
        effectiveCtx.stance !== this.prevCoreState.stance ||
        effectiveCtx.movementState !== this.prevCoreState.movementState ||
        effectiveCtx.gait !== this.prevCoreState.gait);

    const urgentTrigger =
      effectiveCtx !== undefined &&
      (effectiveCtx.justLandedLight ||
        effectiveCtx.justLandedHeavy ||
        effectiveCtx.movementMode === 'in_air');

    const interruptMode: MotionMatchingInterruptMode =
      coreStateChanged || (!activeDbInCandidates && urgentTrigger)
        ? 'interrupt_on_database_change'
        : 'do_not_interrupt';
    this.lastInterruptMode = interruptMode;

    if (effectiveCtx) {
      if (!this.prevCoreState) {
        this.prevCoreState = {
          movementMode: effectiveCtx.movementMode,
          stance: effectiveCtx.stance,
          movementState: effectiveCtx.movementState,
          gait: effectiveCtx.gait,
        };
      } else {
        this.prevCoreState.movementMode = effectiveCtx.movementMode;
        this.prevCoreState.stance = effectiveCtx.stance;
        this.prevCoreState.movementState = effectiveCtx.movementState;
        this.prevCoreState.gait = effectiveCtx.gait;
      }
    }

    // 5) Locate continuing pose index in currently playing database
    const continuingIdx = this.activeIndex;
    let continuingPoseIdx = -1;
    if (continuingIdx && this.activeAnimPath) {
      continuingPoseIdx = continuingIdx.findPoseIndexForClipTime(
        this.activeAnimPath,
        this.activeTime,
      );
    }

    // In InterruptOnDatabaseChange mode, if the old database is no longer in candidates,
    // invalidate the continuing pose and force an immediate search.
    const forceInterrupt =
      interruptMode === 'interrupt_on_database_change' && !activeDbInCandidates;
    const allowContinuingPose = !forceInterrupt && continuingPoseIdx >= 0;

    // 6) Determine if we should perform a search this frame
    this.elapsedSinceSearch += dt;
    const throttle = this.getEffectiveSearchThrottle(continuingIdx);
    const activeExcludeEnd = continuingIdx?.dbDoc.excludeFromDatabaseEnd ?? -0.3;
    const clipNearEnd =
      this.activeClip !== null &&
      !this.activeClipLooping &&
      this.activeTime >=
        this.activeClip.duration + Math.min(-0.05, activeExcludeEnd);

    const forceSearch =
      !this.activeClip ||
      continuingPoseIdx < 0 ||
      forceInterrupt ||
      clipNearEnd;
    const shouldSearch =
      forceSearch || (dt > 0 && this.elapsedSinceSearch >= throttle);

    if (shouldSearch) {
      this.elapsedSinceSearch = 0;

      // Perform multi-database joint search
      const { result, winnerIndex, winnerQueryVector } =
        this.performJointSearch(
          this.candidateIndicesScratch,
          continuingIdx,
          continuingPoseIdx,
          allowContinuingPose,
          charPos,
          charFacing,
        );
      this.lastResult = result;

      if (result.valid && winnerIndex) {
        this.queryVector = winnerQueryVector;

        const switchedDb = winnerIndex !== this.activeIndex;
        const jumped =
          !result.isContinuingPose &&
          (switchedDb ||
            result.animPath !== this.activeAnimPath ||
            Math.abs(result.assetTime - this.activeTime) > 1e-3);

        // Compute PlayRate warping using winning bucket's schema & range
        if (this.overrides.enablePlayRateWarping !== false) {
          const [minRate, maxRate] = winnerIndex.dbDoc.playRateRange;
          if (maxRate > minRate + 1e-4) {
            const rawRatio = estimateTrajectorySpeedRatio(
              winnerIndex.schema,
              winnerQueryVector,
              winnerIndex.values,
              result.poseIdx * winnerIndex.cardinality,
            );
            this.wantedPlayRate = THREE.MathUtils.clamp(
              rawRatio,
              minRate,
              maxRate,
            );
          } else {
            this.wantedPlayRate = minRate;
          }
        } else {
          this.wantedPlayRate = 1.0;
        }
        result.wantedPlayRate = this.wantedPlayRate;

        if (jumped) {
          const prevClipName = this.activeClip?.name ?? '-';
          const prevDbName = this.activeIndex?.dbDoc.name ?? '-';
          const prevClipTime = this.activeTime;
          const nextClip =
            winnerIndex.clipsByAnimPath.get(result.animPath) ?? null;

          if (nextClip) {
            nextClip.sample(
              this.skeleton,
              result.assetTime,
              result.assetTime,
              extractRootMotion,
              this.targetPoseScratch,
            );

            const useInertial = this.getEffectiveUseInertialization(winnerIndex);
            const blendTime = this.getEffectiveBlendTime(
              winnerIndex,
              effectiveCtx,
            );
            this.inertializer.triggerTransition(
              this.targetPoseScratch,
              blendTime,
              useInertial,
            );
            this.didJumpThisFrame = true;
            this.lastTransitionBlendTime = blendTime;

            if (this.activePoseIdx >= 0 && reselectHistory > 0) {
              this.poseHistory.updatePoseIndicesHistory(
                0,
                reselectHistory,
                this.activePoseIdx,
              );
              this.updatePerDbPoseHistory(
                0,
                reselectHistory,
                this.activeDatabasePath,
                this.activePoseIdx,
              );
            }

            this.activeIndex = winnerIndex;
            this.activeDatabasePath =
              winnerIndex.dbPath || winnerIndex.dbDoc.name;
            this.activeDatabaseTags = [...(winnerIndex.dbDoc.tags ?? [])];
            this.activeClip = nextClip;
            const winAsset = winnerIndex.assets[result.indexAssetIdx];
            this.activeClipLooping = winAsset ? winAsset.looping : nextClip.loop;
            this.activeAnimPath = result.animPath;
            this.prevTime = result.assetTime;
            if (dt > 0) {
              let nextT = result.assetTime + dt * this.wantedPlayRate;
              if (this.activeClipLooping && nextClip.duration > 1e-4) {
                nextT =
                  ((nextT % nextClip.duration) + nextClip.duration) %
                  nextClip.duration;
              } else {
                nextT = Math.min(nextClip.duration, nextT);
              }
              this.activeTime = nextT;
            } else {
              this.activeTime = result.assetTime;
            }
            this.activePoseIdx = result.poseIdx;
            this.jumpCount++;

            this.recentTransitions.unshift({
              id: ++this.transitionSeq,
              timestamp: this.clock,
              fromClip: prevClipName,
              fromTime: prevClipTime,
              toClip: nextClip.name,
              toTime: result.assetTime,
              poseIdx: result.poseIdx,
              totalCost: result.cost.totalCost,
              blendMode: useInertial ? 'inertialization' : 'crossfade',
              fromDatabase: prevDbName,
              toDatabase: winnerIndex.dbDoc.name,
              interruptMode,
            });
            if (this.recentTransitions.length > this.maxTransitionLogs) {
              this.recentTransitions.pop();
            }
          }
        } else {
          this.activePoseIdx = result.poseIdx;
        }
      }
    }

    // 7) Sample active clip into outPose
    if (this.activeClip) {
      this.activeClip.sample(
        this.skeleton,
        this.prevTime,
        this.activeTime,
        extractRootMotion,
        outPose,
      );
      this.lastEvaluatedSample = {
        clip: this.activeClip,
        prevTime: this.prevTime,
        currTime: this.activeTime,
        weight: 1.0,
      };
    } else {
      outPose.resetToBindPose(this.skeleton);
    }

    // 8) Apply Inertialization / Crossfade & record pose for velocity continuity
    this.inertializer.applyAndRecord(dt, outPose);

    // 9) Compute component space & record PoseHistory for UseCharacterPose queries
    outPose.computeComponentSpace(this.skeleton);
    this.poseHistory.recordPose(dt, outPose, this.skeleton, charPos, charFacing);
  }

  /**
   * Assembles the runtime Query Feature Vector for a specific CompiledSchema.
   * When `continuingIdx` shares the same schema, `useContinuingPose` bone channels
   * read directly from the continuing pose slice; otherwise they fall back cleanly
   * to `PoseHistory` so cross-schema joint queries remain physically accurate.
   */
  private buildQueryVectorForSchema(
    schema: CompiledSchema,
    outVec: Float32Array,
    charPos: THREE.Vector3,
    charFacing: THREE.Quaternion,
    continuingIdx: PoseSearchIndex | null,
    continuingPoseIdx: number,
  ): void {
    _invRootQuat.copy(charFacing).invert();

    const continuingSlice =
      continuingIdx &&
      continuingIdx.schema === schema &&
      continuingPoseIdx >= 0
        ? continuingIdx.getPoseVectorSlice(continuingPoseIdx)
        : null;

    for (let ci = 0; ci < schema.channels.length; ci++) {
      const ch = schema.channels[ci];
      const off = ch.offset;

      if (ch.source === 'trajectory') {
        const tOff = ch.sampleTimeOffset;
        if (ch.kind === 'position') {
          this.trajectoryPredictor.getSampleAtTime(
            tOff,
            _samplePos,
            _sampleFacing,
            true,
          );
          _localVec.subVectors(_samplePos, charPos).applyQuaternion(_invRootQuat);
          encodeFeatureVector3(outVec, off, _localVec, ch.stripY, ch.normalize);
        } else if (ch.kind === 'velocity') {
          const velDelta = 1 / Math.max(10, schema.sampleRate);
          this.trajectoryPredictor.getVelocityAtTime(tOff, _sampleVel, velDelta);
          _localVec.copy(_sampleVel).applyQuaternion(_invRootQuat);
          encodeFeatureVector3(
            outVec,
            off,
            _localVec,
            ch.stripY,
            ch.normalize ? 'clamp_unit' : false,
          );
        } else if (ch.kind === 'heading') {
          this.trajectoryPredictor.getSampleAtTime(
            tOff,
            _samplePos,
            _sampleFacing,
            true,
          );
          _relQuat.copy(_invRootQuat).multiply(_sampleFacing).normalize();
          axisOfQuat(ch.headingAxis, _relQuat, _axisVec);
          encodeFeatureVector3(outVec, off, _axisVec, ch.stripY, true);
        }
      } else {
        if (ch.inputQueryPose === 'useContinuingPose' && continuingSlice) {
          for (let k = 0; k < ch.cardinality; k++) {
            outVec[off + k] = continuingSlice[off + k];
          }
          continue;
        }

        const boneIdx = this.skeleton.findBoneIndex(ch.boneName);
        if (boneIdx < 0) {
          for (let k = 0; k < ch.cardinality; k++) outVec[off + k] = 0;
          continue;
        }

        if (!this.poseHistory.hasHistory) {
          if (continuingSlice) {
            for (let k = 0; k < ch.cardinality; k++) {
              outVec[off + k] = continuingSlice[off + k];
            }
          } else if (ch.kind === 'position') {
            this.bindPoseCache.getComponentPosition(boneIdx, _bonePos);
            encodeFeatureVector3(outVec, off, _bonePos, ch.stripY, ch.normalize);
          } else if (ch.kind === 'heading') {
            this.bindPoseCache.getComponentMatrix(boneIdx, this.bindMatScratch);
            this.bindMatScratch.decompose(
              _bonePos,
              _boneRot,
              this.bindScaleScratch,
            );
            axisOfQuat(ch.headingAxis, _boneRot, _axisVec);
            encodeFeatureVector3(outVec, off, _axisVec, ch.stripY, true);
          } else {
            for (let k = 0; k < ch.cardinality; k++) outVec[off + k] = 0;
          }
          continue;
        }

        if (ch.kind === 'position') {
          this.poseHistory.getBoneComponentTransform(
            boneIdx,
            ch.sampleTimeOffset,
            _bonePos,
            _boneRot,
          );
          encodeFeatureVector3(outVec, off, _bonePos, ch.stripY, ch.normalize);
        } else if (ch.kind === 'velocity') {
          this.poseHistory.getBoneVelocity(
            boneIdx,
            ch.useCharacterSpaceVelocities,
            _boneVel,
          );
          encodeFeatureVector3(
            outVec,
            off,
            _boneVel,
            ch.stripY,
            ch.normalize ? 'clamp_unit' : false,
          );
        } else if (ch.kind === 'heading') {
          this.poseHistory.getBoneComponentTransform(
            boneIdx,
            ch.sampleTimeOffset,
            _bonePos,
            _boneRot,
          );
          axisOfQuat(ch.headingAxis, _boneRot, _axisVec);
          encodeFeatureVector3(outVec, off, _axisVec, ch.stripY, true);
        }
      }
    }
  }

  private getOrBuildQueryVector(
    schema: CompiledSchema,
    builtThisFrame: Set<CompiledSchema>,
    charPos: THREE.Vector3,
    charFacing: THREE.Quaternion,
    continuingIdx: PoseSearchIndex | null,
    continuingPoseIdx: number,
  ): Float32Array {
    let vec = this.queryVecCacheBySchema.get(schema);
    if (!vec || vec.length !== schema.cardinality) {
      vec = new Float32Array(schema.cardinality);
      this.queryVecCacheBySchema.set(schema, vec);
    }
    if (!builtThisFrame.has(schema)) {
      this.buildQueryVectorForSchema(
        schema,
        vec,
        charPos,
        charFacing,
        continuingIdx,
        continuingPoseIdx,
      );
      builtThisFrame.add(schema);
    }
    return vec;
  }

  /**
   * Executes joint search across all active candidate databases (plus optional Continuing Pose).
   */
  private performJointSearch(
    candidates: PoseSearchIndex[],
    continuingIdx: PoseSearchIndex | null,
    continuingPoseIdx: number,
    allowContinuingPose: boolean,
    charPos: THREE.Vector3,
    charFacing: THREE.Quaternion,
  ): {
    result: PoseSearchResult;
    winnerIndex: PoseSearchIndex | null;
    winnerQueryVector: Float32Array;
  } {
    const tStart = performance.now();
    const builtSchemas = new Set<CompiledSchema>();

    let bestIndex: PoseSearchIndex | null = null;
    let bestQueryVec: Float32Array = this.queryVector;
    let bestPoseIdx = -1;
    let bestTotalCost = Infinity;
    let bestDissim = Infinity;
    let bestNotifyCost = 0;
    let bestContinuingAddend = 0;
    let bestIsContinuing = false;
    let bestPosePosInKnn = -1;
    let candidatesEvaluated = 0;

    // 1) Evaluate Continuing Pose first (when allowed by InterruptMode)
    if (
      allowContinuingPose &&
      continuingIdx &&
      continuingPoseIdx >= 0 &&
      continuingPoseIdx < continuingIdx.numPoses
    ) {
      const qVec = this.getOrBuildQueryVector(
        continuingIdx.schema,
        builtSchemas,
        charPos,
        charFacing,
        continuingIdx,
        continuingPoseIdx,
      );
      const continuingBias = this.getEffectiveContinuingBias(continuingIdx);
      const meta = continuingIdx.poseMetadata[continuingPoseIdx];
      const dissim = continuingIdx.comparePoseToQuery(continuingPoseIdx, qVec);
      const total = dissim + meta.costAddend + continuingBias;

      bestIndex = continuingIdx;
      bestQueryVec = qVec;
      bestPoseIdx = continuingPoseIdx;
      bestTotalCost = total;
      bestDissim = dissim;
      bestNotifyCost = meta.costAddend;
      bestContinuingAddend = continuingBias;
      bestIsContinuing = true;
      candidatesEvaluated++;
    }

    // 2) Jointly search all candidate buckets returned by Chooser
    for (let ci = 0; ci < candidates.length; ci++) {
      const idx = candidates[ci];
      if (idx.numPoses === 0 || idx.cardinality === 0) continue;

      const dbDoc = idx.dbDoc;
      const dbKey = idx.dbPath || dbDoc.name;
      const qVec = this.getOrBuildQueryVector(
        idx.schema,
        builtSchemas,
        charPos,
        charFacing,
        continuingIdx,
        continuingPoseIdx,
      );

      // Build NonSelectable set for this database
      this.nonSelectableSet.clear();
      const dbHist = this.poseHistoryByDb.get(dbKey);
      if (dbHist) {
        for (const histPoseIdx of dbHist.keys()) {
          this.nonSelectableSet.add(histPoseIdx);
        }
      }

      if (
        idx === continuingIdx &&
        continuingPoseIdx >= 0 &&
        continuingPoseIdx < idx.numPoses
      ) {
        this.nonSelectableSet.add(continuingPoseIdx);
        const contMeta = idx.poseMetadata[continuingPoseIdx];
        const contAsset = idx.assets[contMeta.indexAssetIdx];

        if (contAsset) {
          if (contAsset.disableReselection) {
            for (let p = 0; p < contAsset.poseCount; p++) {
              this.nonSelectableSet.add(contAsset.firstPoseIdx + p);
            }
          } else {
            const [minJump, maxJump] = dbDoc.poseJumpThresholdTime;
            if (maxJump > minJump) {
              const sr = idx.schema.sampleRate;
              const startOff = Math.floor(minJump * sr);
              const endOff = Math.ceil(maxJump * sr);
              const relCont = continuingPoseIdx - contAsset.firstPoseIdx;
              for (let off = startOff; off <= endOff; off++) {
                let targetRel = relCont + off;
                if (contAsset.looping) {
                  targetRel =
                    ((targetRel % contAsset.poseCount) + contAsset.poseCount) %
                    contAsset.poseCount;
                  this.nonSelectableSet.add(contAsset.firstPoseIdx + targetRel);
                } else if (targetRel >= 0 && targetRel < contAsset.poseCount) {
                  this.nonSelectableSet.add(contAsset.firstPoseIdx + targetRel);
                }
              }
            }
          }
        }
      }

      const searchMode = this.getEffectiveSearchMode(idx);
      if (searchMode === 'pca_kdtree' && idx.kdTree && idx.pcaComponents > 0) {
        this.ensurePcaScratch(idx.pcaComponents);
        idx.projectQueryToPCA(qVec, this.pcaQueryScratch);
        const k = Math.max(
          1,
          Math.min(
            idx.numPoses,
            Math.round(dbDoc.kdTreeQueryNumNeighbors || 200),
          ),
        );
        const neighbors = idx.kdTree.findKNearest(
          this.pcaQueryScratch,
          k,
          this.nonSelectableSet,
        );

        for (let ni = 0; ni < neighbors.length; ni++) {
          const poseIdx = neighbors[ni].poseIdx;
          const meta = idx.poseMetadata[poseIdx];
          if (meta.blockTransition) continue;
          const dissim = idx.comparePoseToQuery(poseIdx, qVec);
          const total = dissim + meta.costAddend;
          candidatesEvaluated++;

          if (total < bestTotalCost) {
            bestIndex = idx;
            bestQueryVec = qVec;
            bestPoseIdx = poseIdx;
            bestTotalCost = total;
            bestDissim = dissim;
            bestNotifyCost = meta.costAddend;
            bestContinuingAddend = 0;
            bestIsContinuing = false;
            bestPosePosInKnn = ni;
          }
        }
      } else {
        for (let poseIdx = 0; poseIdx < idx.numPoses; poseIdx++) {
          if (this.nonSelectableSet.has(poseIdx)) continue;
          const meta = idx.poseMetadata[poseIdx];
          if (meta.blockTransition) continue;
          const dissim = idx.comparePoseToQuery(poseIdx, qVec);
          const total = dissim + meta.costAddend;
          candidatesEvaluated++;

          if (total < bestTotalCost) {
            bestIndex = idx;
            bestQueryVec = qVec;
            bestPoseIdx = poseIdx;
            bestTotalCost = total;
            bestDissim = dissim;
            bestNotifyCost = meta.costAddend;
            bestContinuingAddend = 0;
            bestIsContinuing = false;
            bestPosePosInKnn = -1;
          }
        }
      }
    }

    // Fallback if every pose across all candidate buckets was filtered out
    if ((bestPoseIdx < 0 || !bestIndex) && candidates.length > 0) {
      const fb = candidates[0];
      if (fb.numPoses > 0) {
        const qVec = this.getOrBuildQueryVector(
          fb.schema,
          builtSchemas,
          charPos,
          charFacing,
          continuingIdx,
          continuingPoseIdx,
        );
        bestIndex = fb;
        bestQueryVec = qVec;
        bestPoseIdx = 0;
        const meta = fb.poseMetadata[0];
        bestDissim = fb.comparePoseToQuery(0, qVec);
        bestNotifyCost = meta.costAddend;
        bestTotalCost = bestDissim + bestNotifyCost;
        bestContinuingAddend = 0;
        bestIsContinuing = false;
      }
    }

    const searchTimeMs = performance.now() - tStart;

    if (bestPoseIdx < 0 || !bestIndex) {
      return {
        winnerIndex: null,
        winnerQueryVector: this.queryVector,
        result: {
          valid: false,
          poseIdx: -1,
          indexAssetIdx: -1,
          sourceAssetIdx: -1,
          animPath: '',
          clipName: '',
          assetTime: 0,
          cost: {
            totalCost: Infinity,
            dissimilarityCost: Infinity,
            notifyCostAddend: 0,
            continuingPoseCostAddend: 0,
          },
          isContinuingPose: false,
          wantedPlayRate: 1,
          searchTimeMs,
          candidatesEvaluated,
          bestPosePosInKnn: -1,
          channelCosts: [],
        },
      };
    }

    const winMeta = bestIndex.poseMetadata[bestPoseIdx];
    const channelCosts: ChannelCostEntry[] = bestIndex.computeChannelCosts(
      bestPoseIdx,
      bestQueryVec,
    );

    return {
      winnerIndex: bestIndex,
      winnerQueryVector: bestQueryVec,
      result: {
        valid: true,
        poseIdx: bestPoseIdx,
        indexAssetIdx: winMeta.indexAssetIdx,
        sourceAssetIdx: winMeta.sourceAssetIdx,
        animPath: winMeta.animPath,
        clipName: winMeta.clipName,
        assetTime: bestIsContinuing ? this.activeTime : winMeta.time,
        cost: {
          totalCost: bestTotalCost,
          dissimilarityCost: bestDissim,
          notifyCostAddend: bestNotifyCost,
          continuingPoseCostAddend: bestContinuingAddend,
        },
        isContinuingPose: bestIsContinuing,
        wantedPlayRate: this.wantedPlayRate,
        searchTimeMs,
        candidatesEvaluated,
        bestPosePosInKnn,
        channelCosts,
        databasePath: bestIndex.dbPath,
        databaseName: bestIndex.dbDoc.name,
        databaseTags: bestIndex.dbDoc.tags ?? [],
      },
    };
  }

  public getDebugSnapshot(active: boolean): MotionMatchingDebugSnapshot {
    const idx = this.activeIndex;
    const res = this.lastResult;
    const useInertial = this.getEffectiveUseInertialization(idx);

    let totalPosesAcrossAll = 0;
    let totalAssetsAcrossAll = 0;
    if (this.sourceKind === 'chooser') {
      for (const db of this.indicesByPath.values()) {
        totalPosesAcrossAll += db.stats.totalPoses;
        totalAssetsAcrossAll += db.stats.activeAssets;
      }
    } else if (idx) {
      totalPosesAcrossAll = idx.stats.totalPoses;
      totalAssetsAcrossAll = idx.stats.activeAssets;
    }

    return {
      active: active && this.indicesByPath.size > 0,
      sourceKind: this.sourceKind,
      sourcePath: this.sourcePath,
      chooserName: this.chooserDoc?.name ?? '',
      activeCandidateDatabases: [...this.lastActiveCandidateNames],
      winningDatabasePath: this.activeDatabasePath,
      winningDatabaseName: idx?.dbDoc.name ?? 'No Database',
      winningDatabaseTags: [...this.activeDatabaseTags],
      interruptMode: this.lastInterruptMode,
      motionContext: this.lastMotionContext
        ? {
            ...this.lastMotionContext,
            currentDatabaseTags: [...this.activeDatabaseTags],
          }
        : null,

      databasePath: this.sourcePath || this.activeDatabasePath,
      databaseName:
        this.sourceKind === 'chooser' && this.chooserDoc
          ? `${this.chooserDoc.name} (${this.indicesByPath.size} buckets)`
          : idx?.dbDoc.name ?? 'No Database',
      schemaPath: idx?.dbDoc.schemaPath ?? '',
      schemaName: idx?.schema.doc.name ?? '-',
      searchMode: this.getEffectiveSearchMode(idx),
      driveMode: this.getEffectiveDriveMode(),
      blendMode: useInertial ? 'inertialization' : 'crossfade',
      blendTime: this.getEffectiveBlendTime(idx, this.lastMotionContext ?? undefined),
      blendRemaining: Number(this.inertializer.remainingTime.toFixed(3)),
      continuingPoseCostBias: this.getEffectiveContinuingBias(idx),
      poseReselectHistory: this.getEffectiveReselectHistory(idx),
      searchThrottleTime: this.getEffectiveSearchThrottle(idx),
      enablePlayRateWarping: this.overrides.enablePlayRateWarping !== false,

      totalPoses: totalPosesAcrossAll,
      totalAssets: totalAssetsAcrossAll,
      cardinality: idx?.stats.cardinality ?? 0,
      pcaComponents: idx?.stats.pcaComponents ?? 0,
      pcaExplainedVariance: idx?.stats.pcaExplainedVariance ?? 0,

      currentClipName: this.activeClip?.name ?? '-',
      currentAnimPath: this.activeAnimPath,
      currentTime: Number(this.activeTime.toFixed(3)),
      currentPoseIdx: this.activePoseIdx,
      isContinuingPose: res?.isContinuingPose ?? false,
      wantedPlayRate: Number(this.wantedPlayRate.toFixed(2)),

      totalCost: res?.valid ? Number(res.cost.totalCost.toFixed(4)) : 0,
      dissimilarityCost: res?.valid
        ? Number(res.cost.dissimilarityCost.toFixed(4))
        : 0,
      continuingCostAddend: res?.valid
        ? Number(res.cost.continuingPoseCostAddend.toFixed(4))
        : 0,
      notifyCostAddend: res?.valid
        ? Number(res.cost.notifyCostAddend.toFixed(4))
        : 0,
      searchTimeMs: res ? Number(res.searchTimeMs.toFixed(3)) : 0,
      candidatesEvaluated: res?.candidatesEvaluated ?? 0,
      bestPosePosInKnn: res?.bestPosePosInKnn ?? -1,
      jumpCount: this.jumpCount,

      channelCosts: res?.channelCosts ?? [],
      recentTransitions: [...this.recentTransitions],
    };
  }
}
