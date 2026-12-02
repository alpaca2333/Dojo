import * as THREE from 'three';
import { DojoSkeleton } from '../anim/Skeleton';
import { DojoAnimClip } from '../anim/AnimClip';
import { Pose } from '../anim/Pose';
import { EvaluatedClipSampleInfo } from '../anim/AnimPlayer';
import {
  ChannelCostEntry,
  MotionMatchingDebugSnapshot,
  MotionMatchingRuntimeOverrides,
  MotionMatchingTransitionLog,
  PoseSearchMode,
  PoseSearchResult,
} from './MotionMatchingTypes';
import {
  encodeFeatureVector3,
  estimateTrajectorySpeedRatio,
} from './PoseSearchSchema';
import { PoseSearchIndex } from './PoseSearchIndex';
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

/**
 * Core Runtime Motion Matching Controller.
 * Implements UE 5.8 FAnimNode_MotionMatching + UPoseSearchLibrary::MotionMatch:
 * - Trajectory prediction & history
 * - Query feature vector assembly (Continuing Pose vs Pose History)
 * - Continuing Pose Cost Bias evaluation
 * - PCA-KDTree kNN & BruteForce search with NonSelectable filters
 * - Dynamic PlayRate speed-ratio warping
 * - Quintic Inertialization & Crossfade blending
 */
export class MotionMatchingController {
  public readonly skeleton: DojoSkeleton;
  public readonly trajectoryPredictor = new TrajectoryPredictor();
  public readonly poseHistory: PoseHistory;
  public readonly inertializer: PoseInertializer;

  private index: PoseSearchIndex | null = null;
  private databasePath = '';

  // Active playback state
  private activeClip: DojoAnimClip | null = null;
  private activeAnimPath = '';
  private activeTime = 0;
  private prevTime = 0;
  private activePoseIdx = -1;
  private wantedPlayRate = 1.0;
  private elapsedSinceSearch = 0;
  private jumpCount = 0;
  private transitionSeq = 0;
  private clock = 0;

  // Live query & result buffers (zero-GC)
  private queryVector = new Float32Array(0);
  private pcaQueryVector = new Float32Array(0);
  private readonly targetPoseScratch: Pose;
  private readonly nonSelectableSet = new Set<number>();

  // Runtime tuning overrides (for live experimentation in Dojo Playground)
  public overrides: MotionMatchingRuntimeOverrides = {
    enablePlayRateWarping: true,
  };

  // Telemetry & Debugger state
  public lastResult: PoseSearchResult | null = null;
  public lastEvaluatedSample: EvaluatedClipSampleInfo | null = null;
  private readonly recentTransitions: MotionMatchingTransitionLog[] = [];
  private readonly maxTransitionLogs = 24;

  constructor(skeleton: DojoSkeleton) {
    this.skeleton = skeleton;
    this.poseHistory = new PoseHistory(skeleton.boneCount, 18);
    this.inertializer = new PoseInertializer(skeleton.boneCount);
    this.targetPoseScratch = new Pose(skeleton.boneCount);
  }

  public setIndex(index: PoseSearchIndex | null, databasePath = ''): void {
    this.index = index;
    this.databasePath = databasePath;
    this.resetState();

    if (index) {
      this.queryVector = new Float32Array(index.cardinality);
      this.pcaQueryVector = new Float32Array(Math.max(1, index.pcaComponents));
    } else {
      this.queryVector = new Float32Array(0);
      this.pcaQueryVector = new Float32Array(0);
    }
  }

  public getIndex(): PoseSearchIndex | null {
    return this.index;
  }

  public getDatabasePath(): string {
    return this.databasePath;
  }

  public getLastQueryVector(): Float32Array {
    return this.queryVector;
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
    this.lastResult = null;
    this.lastEvaluatedSample = null;
    this.recentTransitions.length = 0;
    this.poseHistory.reset();
    this.inertializer.reset();

    if (charPos && charFacing) {
      this.trajectoryPredictor.reset(charPos, charFacing);
    }
  }

  private getEffectiveSearchMode(): PoseSearchMode {
    return this.overrides.searchMode ?? this.index?.dbDoc.searchMode ?? 'pca_kdtree';
  }

  private getEffectiveUseInertialization(): boolean {
    return (
      this.overrides.useInertialization ??
      this.index?.dbDoc.useInertialization ??
      true
    );
  }

  private getEffectiveBlendTime(): number {
    return this.overrides.blendTime ?? this.index?.dbDoc.blendTime ?? 0.2;
  }

  private getEffectiveContinuingBias(): number {
    return (
      this.overrides.continuingPoseCostBias ??
      this.index?.dbDoc.continuingPoseCostBias ??
      -0.01
    );
  }

  private getEffectiveReselectHistory(): number {
    return (
      this.overrides.poseReselectHistory ??
      this.index?.dbDoc.poseReselectHistory ??
      0.3
    );
  }

  private getEffectiveSearchThrottle(): number {
    return (
      this.overrides.searchThrottleTime ??
      this.index?.dbDoc.searchThrottleTime ??
      0.0
    );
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
  ): void {
    this.lastEvaluatedSample = null;

    if (!this.index || this.index.numPoses === 0 || this.index.cardinality === 0) {
      outPose.resetToBindPose(this.skeleton);
      return;
    }

    const idx = this.index;
    const dbDoc = idx.dbDoc;
    this.clock += Math.max(0, dt);

    // 1) Update trajectory history + future movement prediction
    this.trajectoryPredictor.update(
      dt,
      charPos,
      charFacing,
      charVelocity,
      desiredInputDir,
      isSprinting,
    );

    // 2) Advance currently playing clip time & PoseIndicesHistory
    this.prevTime = this.activeTime;
    if (this.activeClip && dt > 0) {
      this.activeTime += dt * this.wantedPlayRate;
      if (this.activeClip.loop) {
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
    }

    // 3) Locate continuing pose index for current playing animation
    let continuingPoseIdx = -1;
    if (this.activeAnimPath) {
      continuingPoseIdx = idx.findPoseIndexForClipTime(
        this.activeAnimPath,
        this.activeTime,
      );
    }

    // 4) Determine if we should perform a full database search this frame
    this.elapsedSinceSearch += dt;
    const throttle = this.getEffectiveSearchThrottle();
    const forceSearch =
      !this.activeClip ||
      continuingPoseIdx < 0 ||
      (!this.activeClip.loop &&
        this.activeTime >=
          this.activeClip.duration + Math.min(-0.05, dbDoc.excludeFromDatabaseEnd));
    const shouldSearch =
      forceSearch || dt > 0 && this.elapsedSinceSearch >= throttle;

    if (shouldSearch) {
      this.elapsedSinceSearch = 0;

      // Build query feature vector from TrajectoryPredictor + ContinuingPose/PoseHistory
      this.buildQueryVector(idx, charPos, charFacing, continuingPoseIdx);

      // Search database
      const result = this.performSearch(idx, continuingPoseIdx);
      this.lastResult = result;

      if (result.valid) {
        const jumped =
          !result.isContinuingPose &&
          (result.animPath !== this.activeAnimPath ||
            Math.abs(result.assetTime - this.activeTime) > 1e-3);

        // Compute PlayRate warping
        if (this.overrides.enablePlayRateWarping !== false) {
          const [minRate, maxRate] = dbDoc.playRateRange;
          if (maxRate > minRate + 1e-4) {
            const rawRatio = estimateTrajectorySpeedRatio(
              idx.schema,
              this.queryVector,
              idx.values,
              result.poseIdx * idx.cardinality,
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
          const prevClipTime = this.activeTime;
          const nextClip = idx.clipsByAnimPath.get(result.animPath) ?? null;

          if (nextClip) {
            // Sample new target pose to initialize Inertializer delta cleanly
            nextClip.sample(
              this.skeleton,
              result.assetTime,
              result.assetTime,
              extractRootMotion,
              this.targetPoseScratch,
            );

            const useInertial = this.getEffectiveUseInertialization();
            const blendTime = this.getEffectiveBlendTime();
            this.inertializer.triggerTransition(
              this.targetPoseScratch,
              blendTime,
              useInertial,
            );

            if (this.activePoseIdx >= 0 && reselectHistory > 0) {
              this.poseHistory.updatePoseIndicesHistory(
                0,
                reselectHistory,
                this.activePoseIdx,
              );
            }

            this.activeClip = nextClip;
            this.activeAnimPath = result.animPath;
            this.prevTime = result.assetTime;
            this.activeTime = result.assetTime;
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

    // 5) Sample active clip into outPose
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

    // 6) Apply Inertialization / Crossfade & record pose for velocity continuity
    this.inertializer.applyAndRecord(dt, outPose);

    // 7) Compute component space & record PoseHistory for UseCharacterPose queries
    outPose.computeComponentSpace(this.skeleton);
    this.poseHistory.recordPose(dt, outPose, this.skeleton, charPos, charFacing);
  }

  /**
   * Assembles the runtime Query Feature Vector according to Schema channels.
   */
  private buildQueryVector(
    idx: PoseSearchIndex,
    charPos: THREE.Vector3,
    charFacing: THREE.Quaternion,
    continuingPoseIdx: number,
  ): void {
    const qVec = this.queryVector;
    const schema = idx.schema;
    _invRootQuat.copy(charFacing).invert();

    const continuingSlice =
      continuingPoseIdx >= 0 ? idx.getPoseVectorSlice(continuingPoseIdx) : null;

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
          encodeFeatureVector3(qVec, off, _localVec, ch.stripY, ch.normalize);
        } else if (ch.kind === 'velocity') {
          this.trajectoryPredictor.getVelocityAtTime(tOff, _sampleVel, 0.05);
          _localVec.copy(_sampleVel).applyQuaternion(_invRootQuat);
          encodeFeatureVector3(qVec, off, _localVec, ch.stripY, ch.normalize);
        } else if (ch.kind === 'heading') {
          this.trajectoryPredictor.getSampleAtTime(
            tOff,
            _samplePos,
            _sampleFacing,
            true,
          );
          _relQuat.copy(_invRootQuat).multiply(_sampleFacing).normalize();
          axisOfQuat(ch.headingAxis, _relQuat, _axisVec);
          encodeFeatureVector3(qVec, off, _axisVec, ch.stripY, true);
        }
      } else {
        // Bone pose channel: UE5 UseContinuingPose vs UseCharacterPose
        if (ch.inputQueryPose === 'useContinuingPose' && continuingSlice) {
          for (let k = 0; k < ch.cardinality; k++) {
            qVec[off + k] = continuingSlice[off + k];
          }
          continue;
        }

        const boneIdx = this.skeleton.findBoneIndex(ch.boneName);
        if (boneIdx < 0 || !this.poseHistory.hasHistory) {
          if (continuingSlice) {
            for (let k = 0; k < ch.cardinality; k++) {
              qVec[off + k] = continuingSlice[off + k];
            }
          } else {
            for (let k = 0; k < ch.cardinality; k++) qVec[off + k] = 0;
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
          encodeFeatureVector3(qVec, off, _bonePos, ch.stripY, ch.normalize);
        } else if (ch.kind === 'velocity') {
          this.poseHistory.getBoneVelocity(
            boneIdx,
            ch.useCharacterSpaceVelocities,
            _boneVel,
          );
          encodeFeatureVector3(qVec, off, _boneVel, ch.stripY, ch.normalize);
        } else if (ch.kind === 'heading') {
          this.poseHistory.getBoneComponentTransform(
            boneIdx,
            ch.sampleTimeOffset,
            _bonePos,
            _boneRot,
          );
          axisOfQuat(ch.headingAxis, _boneRot, _axisVec);
          encodeFeatureVector3(qVec, off, _axisVec, ch.stripY, true);
        }
      }
    }
  }

  /**
   * Executes Continuing Pose evaluation + full PCA-KDTree or BruteForce search.
   */
  private performSearch(
    idx: PoseSearchIndex,
    continuingPoseIdx: number,
  ): PoseSearchResult {
    const tStart = performance.now();
    const dbDoc = idx.dbDoc;
    const continuingBias = this.getEffectiveContinuingBias();
    const searchMode = this.getEffectiveSearchMode();

    let bestPoseIdx = -1;
    let bestTotalCost = Infinity;
    let bestDissim = Infinity;
    let bestNotifyCost = 0;
    let bestContinuingAddend = 0;
    let bestIsContinuing = false;
    let bestPosePosInKnn = -1;
    let candidatesEvaluated = 0;

    // 1) Evaluate Continuing Pose first (UE UPoseSearchDatabase::SearchContinuingPose)
    if (continuingPoseIdx >= 0 && continuingPoseIdx < idx.numPoses) {
      const meta = idx.poseMetadata[continuingPoseIdx];
      const dissim = idx.comparePoseToQuery(continuingPoseIdx, this.queryVector);
      const total = dissim + meta.costAddend + continuingBias;
      bestPoseIdx = continuingPoseIdx;
      bestTotalCost = total;
      bestDissim = dissim;
      bestNotifyCost = meta.costAddend;
      bestContinuingAddend = continuingBias;
      bestIsContinuing = true;
      candidatesEvaluated++;
    }

    // 2) Populate NonSelectable set (UE PopulateNonSelectableIdx)
    this.nonSelectableSet.clear();
    for (const histPoseIdx of this.poseHistory.poseIndicesHistory.keys()) {
      this.nonSelectableSet.add(histPoseIdx);
    }

    if (continuingPoseIdx >= 0 && continuingPoseIdx < idx.numPoses) {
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

    // 3) Full Search: PCA-KDTree vs Brute Force
    if (searchMode === 'pca_kdtree' && idx.kdTree && idx.pcaComponents > 0) {
      idx.projectQueryToPCA(this.queryVector, this.pcaQueryVector);
      const k = Math.max(
        1,
        Math.min(idx.numPoses, Math.round(dbDoc.kdTreeQueryNumNeighbors || 200)),
      );
      const neighbors = idx.kdTree.findKNearest(
        this.pcaQueryVector,
        k,
        this.nonSelectableSet,
      );

      for (let ni = 0; ni < neighbors.length; ni++) {
        const poseIdx = neighbors[ni].poseIdx;
        const meta = idx.poseMetadata[poseIdx];
        if (meta.blockTransition) continue;
        const dissim = idx.comparePoseToQuery(poseIdx, this.queryVector);
        const total = dissim + meta.costAddend;
        candidatesEvaluated++;

        if (total < bestTotalCost) {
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
      // Exhaustive Brute Force search
      for (let poseIdx = 0; poseIdx < idx.numPoses; poseIdx++) {
        if (this.nonSelectableSet.has(poseIdx)) continue;
        const meta = idx.poseMetadata[poseIdx];
        if (meta.blockTransition) continue;
        const dissim = idx.comparePoseToQuery(poseIdx, this.queryVector);
        const total = dissim + meta.costAddend;
        candidatesEvaluated++;

        if (total < bestTotalCost) {
          bestPoseIdx = poseIdx;
          bestTotalCost = total;
          bestDissim = dissim;
          bestNotifyCost = meta.costAddend;
          bestContinuingAddend = 0;
          bestIsContinuing = false;
        }
      }
    }

    // Fallback if every pose was filtered out
    if (bestPoseIdx < 0 && idx.numPoses > 0) {
      bestPoseIdx = 0;
      const meta = idx.poseMetadata[0];
      bestDissim = idx.comparePoseToQuery(0, this.queryVector);
      bestNotifyCost = meta.costAddend;
      bestTotalCost = bestDissim + bestNotifyCost;
      bestIsContinuing = false;
    }

    const searchTimeMs = performance.now() - tStart;

    if (bestPoseIdx < 0) {
      return {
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
      };
    }

    const winMeta = idx.poseMetadata[bestPoseIdx];
    const channelCosts: ChannelCostEntry[] = idx.computeChannelCosts(
      bestPoseIdx,
      this.queryVector,
    );

    return {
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
    };
  }

  public getDebugSnapshot(active: boolean): MotionMatchingDebugSnapshot {
    const idx = this.index;
    const res = this.lastResult;
    const useInertial = this.getEffectiveUseInertialization();

    return {
      active: active && Boolean(idx),
      databasePath: this.databasePath,
      databaseName: idx?.dbDoc.name ?? 'No Database',
      schemaPath: idx?.dbDoc.schemaPath ?? '',
      schemaName: idx?.schema.doc.name ?? '-',
      searchMode: this.getEffectiveSearchMode(),
      blendMode: useInertial ? 'inertialization' : 'crossfade',
      blendTime: this.getEffectiveBlendTime(),
      blendRemaining: Number(this.inertializer.remainingTime.toFixed(3)),
      continuingPoseCostBias: this.getEffectiveContinuingBias(),
      poseReselectHistory: this.getEffectiveReselectHistory(),
      searchThrottleTime: this.getEffectiveSearchThrottle(),
      enablePlayRateWarping: this.overrides.enablePlayRateWarping !== false,

      totalPoses: idx?.stats.totalPoses ?? 0,
      totalAssets: idx?.stats.activeAssets ?? 0,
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
