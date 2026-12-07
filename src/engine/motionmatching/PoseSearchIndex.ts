import {
  AnimQuat,
  AnimVec3,
  QuatLike,
  Vec3Like,
  decomposeMat4Rotation,
} from '../anim/AnimMath';
import { DojoSkeleton } from '../anim/Skeleton';
import { DojoAnimClip } from '../anim/AnimClip';
import { Pose } from '../anim/Pose';
import {
  ChannelCostEntry,
  CompiledFeatureChannel,
  CompiledSchema,
  IndexedPoseMetadata,
  PoseSearchDatabaseDoc,
  PoseSearchNormalizationSetDoc,
  SearchIndexAsset,
  SearchIndexStats,
} from './MotionMatchingTypes';
import { encodeFeatureVector3 } from './PoseSearchSchema';

const _rootPos0 = new AnimVec3();
const _rootRot0 = new AnimQuat();
const _rootPos1 = new AnimVec3();
const _rootRot1 = new AnimQuat();
const _rootPosStart = new AnimVec3();
const _rootRotStart = new AnimQuat();
const _rootPosEnd = new AnimVec3();
const _rootRotEnd = new AnimQuat();
const _cycleDeltaPos = new AnimVec3();
const _cycleDeltaRot = new AnimQuat();
const _invRot = new AnimQuat();
const _tmpVec = new AnimVec3();
const _tmpVecA = new AnimVec3();
const _tmpVecB = new AnimVec3();
const _tmpPosA = new AnimVec3();
const _tmpRotA = new AnimQuat();
const _tmpPosB = new AnimVec3();
const _tmpRotB = new AnimQuat();
const _tmpQuat = new AnimQuat();
const _axisVec = new AnimVec3();
const _extPos = new AnimVec3();
const _extRot = new AnimQuat();

export function createDefaultPoseSearchDatabase(
  name = 'PSD_Locomotion',
  schemaPath = 'motion/PSS_Locomotion.dschema.json',
): PoseSearchDatabaseDoc {
  return {
    version: 1,
    name,
    schemaPath,
    previewModelPath: '',
    normalizationSetPath: '',
    tags: [],
    continuingPoseCostBias: -0.01,
    baseCostBias: 0.0,
    loopingCostBias: -0.005,
    excludeFromDatabaseStart: 0.0,
    excludeFromDatabaseEnd: -0.3,
    searchMode: 'pca_kdtree',
    numberOfPrincipalComponents: 4,
    kdTreeMaxLeafSize: 16,
    kdTreeQueryNumNeighbors: 200,
    poseJumpThresholdTime: [-0.15, 0.15],
    poseReselectHistory: 0.3,
    searchThrottleTime: 0.0,
    blendTime: 0.2,
    useInertialization: true,
    playRateRange: [0.85, 1.15],
    assets: [],
  };
}

export function createDefaultPoseSearchNormalizationSet(
  name = 'PSN_Locomotion',
): PoseSearchNormalizationSetDoc {
  return {
    version: 1,
    name,
    databases: [],
  };
}

/**
 * Samples a clip's root bone transform at arbitrary time `t`, handling:
 * - Looping animations: accumulates full cycle root translation & rotation when t < 0 or t > duration.
 * - Non-looping animations: linearly extrapolates using boundary root velocity & angular velocity.
 */
export function sampleClipRootTransformExtended(
  clip: DojoAnimClip,
  skeleton: DojoSkeleton,
  t: number,
  outPos: Vec3Like,
  outRot: QuatLike,
): void {
  const dur = clip.duration;
  if (!clip.hasRootMotion || dur <= 1e-4) {
    clip.sampleRootBoneTransform(
      skeleton,
      Math.max(0, Math.min(dur, t)),
      outPos,
      outRot,
    );
    return;
  }

  if (t >= 0 && t <= dur) {
    clip.sampleRootBoneTransform(skeleton, t, outPos, outRot);
    return;
  }

  if (clip.loop) {
    const cycles = Math.floor(t / dur);
    const localT = t - cycles * dur;

    clip.sampleRootBoneTransform(skeleton, 0, _rootPosStart, _rootRotStart);
    clip.sampleRootBoneTransform(skeleton, dur, _rootPosEnd, _rootRotEnd);
    clip.sampleRootBoneTransform(skeleton, localT, _extPos, _extRot);

    // Cycle delta in start-root local space
    _invRot.copy(_rootRotStart).invert();
    _cycleDeltaPos
      .subVectors(_rootPosEnd, _rootPosStart)
      .applyQuaternion(_invRot);
    _cycleDeltaRot.copy(_invRot).multiply(_rootRotEnd).normalize();

    // Accumulate |cycles| forward or backward
    const accPos = new AnimVec3();
    const accRot = new AnimQuat();
    const stepCount = Math.abs(cycles);
    if (cycles > 0) {
      for (let c = 0; c < stepCount; c++) {
        _tmpVec.copy(_cycleDeltaPos).applyQuaternion(accRot);
        accPos.add(_tmpVec);
        accRot.multiply(_cycleDeltaRot).normalize();
      }
    } else {
      const invCycleRot = _cycleDeltaRot.clone().invert();
      const negCyclePos = _cycleDeltaPos
        .clone()
        .negate()
        .applyQuaternion(invCycleRot);
      for (let c = 0; c < stepCount; c++) {
        _tmpVec.copy(negCyclePos).applyQuaternion(accRot);
        accPos.add(_tmpVec);
        accRot.multiply(invCycleRot).normalize();
      }
    }

    // Combine: T(cycles) * (T_start^-1 * T_local) -> in start space + rootPosStart
    _tmpVec
      .subVectors(_extPos, _rootPosStart)
      .applyQuaternion(_invRot)
      .applyQuaternion(accRot)
      .add(accPos)
      .applyQuaternion(_rootRotStart)
      .add(_rootPosStart);
    outPos.x = _tmpVec.x;
    outPos.y = _tmpVec.y;
    outPos.z = _tmpVec.z;

    _extRot
      .premultiply(_invRot)
      .premultiply(accRot)
      .premultiply(_rootRotStart)
      .normalize();
    outRot.x = _extRot.x;
    outRot.y = _extRot.y;
    outRot.z = _extRot.z;
    outRot.w = _extRot.w;
    return;
  }

  // Non-looping boundary extrapolation
  const eps = Math.min(0.05, dur * 0.25);
  if (t < 0) {
    clip.sampleRootBoneTransform(skeleton, 0, _rootPos0, _rootRot0);
    clip.sampleRootBoneTransform(skeleton, eps, _rootPos1, _rootRot1);
    const ratio = t / Math.max(eps, 1e-4); // negative
    _extPos
      .subVectors(_rootPos1, _rootPos0)
      .multiplyScalar(ratio)
      .add(_rootPos0);
    outPos.x = _extPos.x;
    outPos.y = _extPos.y;
    outPos.z = _extPos.z;
    outRot.x = _rootRot0.x;
    outRot.y = _rootRot0.y;
    outRot.z = _rootRot0.z;
    outRot.w = _rootRot0.w;
  } else {
    clip.sampleRootBoneTransform(skeleton, dur - eps, _rootPos0, _rootRot0);
    clip.sampleRootBoneTransform(skeleton, dur, _rootPos1, _rootRot1);
    const ratio = (t - dur) / Math.max(eps, 1e-4); // positive
    _extPos
      .subVectors(_rootPos1, _rootPos0)
      .multiplyScalar(ratio)
      .add(_rootPos1);
    outPos.x = _extPos.x;
    outPos.y = _extPos.y;
    outPos.z = _extPos.z;
    outRot.x = _rootRot1.x;
    outRot.y = _rootRot1.y;
    outRot.z = _rootRot1.z;
    outRot.w = _rootRot1.w;
  }
}

/**
 * Plain-math wrapper around `sampleClipRootTransformExtended` for UI layers without `three` imports.
 */
export function sampleClipRootTransformPlain(
  clip: DojoAnimClip,
  skeleton: DojoSkeleton,
  t: number,
  outPos: { x: number; y: number; z: number },
  outRot: { x: number; y: number; z: number; w: number },
): void {
  sampleClipRootTransformExtended(clip, skeleton, t, outPos, outRot);
}

function getHeadingAxisVector(
  axis: 'x' | 'y' | 'z',
  quat: QuatLike,
  out: AnimVec3,
): AnimVec3 {
  if (axis === 'x') out.set(1, 0, 0);
  else if (axis === 'y') out.set(0, 1, 0);
  else out.set(0, 0, 1);
  return out.applyQuaternion(quat);
}

/**
 * Extracts a full feature vector for a single clip at `sampleTime` according to `schema`.
 * Used both by the offline PoseSearchIndex builder and the Schema Editor live preview.
 */
export function extractClipFeatureVectorAtTime(
  clip: DojoAnimClip,
  skeleton: DojoSkeleton,
  schema: CompiledSchema,
  sampleTime: number,
  outVec: Float32Array,
  outOffset = 0,
  scratchPoses?: { cur: Pose; prev: Pose; next: Pose },
): void {
  const dt = 1 / Math.max(10, schema.sampleRate);
  const poseCur = scratchPoses?.cur ?? new Pose(skeleton.boneCount);
  const posePrev = scratchPoses?.prev ?? new Pose(skeleton.boneCount);
  const poseNext = scratchPoses?.next ?? new Pose(skeleton.boneCount);

  const originPos = new AnimVec3();
  const originRot = new AnimQuat();
  sampleClipRootTransformExtended(clip, skeleton, sampleTime, originPos, originRot);
  const invOriginRot = originRot.clone().invert();

  // Sample skeleton pose at t, t - dt, t + dt only if bone channels exist
  const hasBoneChannels = schema.requiredBoneNames.length > 0;
  let prevSampleTime = sampleTime - dt;
  let nextSampleTime = sampleTime + dt;
  if (hasBoneChannels) {
    const wrapOrClamp = (tt: number) => {
      if (clip.loop) {
        return ((tt % clip.duration) + clip.duration) % clip.duration;
      }
      return Math.max(0, Math.min(clip.duration, tt));
    };
    prevSampleTime = wrapOrClamp(sampleTime - dt);
    nextSampleTime = wrapOrClamp(sampleTime + dt);

    clip.sample(skeleton, sampleTime, sampleTime, clip.hasRootMotion, poseCur);
    poseCur.computeComponentSpace(skeleton);

    clip.sample(skeleton, prevSampleTime, prevSampleTime, clip.hasRootMotion, posePrev);
    posePrev.computeComponentSpace(skeleton);

    clip.sample(skeleton, nextSampleTime, nextSampleTime, clip.hasRootMotion, poseNext);
    poseNext.computeComponentSpace(skeleton);
  }

  for (let ci = 0; ci < schema.channels.length; ci++) {
    const ch = schema.channels[ci];
    const dstOff = outOffset + ch.offset;

    if (ch.source === 'trajectory') {
      const targetT = sampleTime + ch.sampleTimeOffset;
      if (ch.kind === 'position') {
        sampleClipRootTransformExtended(
          clip,
          skeleton,
          targetT,
          _tmpPosA,
          _tmpRotA,
        );
        _tmpVec.subVectors(_tmpPosA, originPos).applyQuaternion(invOriginRot);
        encodeFeatureVector3(outVec, dstOff, _tmpVec, ch.stripY, ch.normalize);
      } else if (ch.kind === 'velocity') {
        sampleClipRootTransformExtended(
          clip,
          skeleton,
          targetT - dt,
          _tmpPosA,
          _tmpRotA,
        );
        sampleClipRootTransformExtended(
          clip,
          skeleton,
          targetT + dt,
          _tmpPosB,
          _tmpRotB,
        );
        _tmpVec
          .subVectors(_tmpPosB, _tmpPosA)
          .multiplyScalar(1 / (2 * dt))
          .applyQuaternion(invOriginRot);
        encodeFeatureVector3(
          outVec,
          dstOff,
          _tmpVec,
          ch.stripY,
          ch.normalize ? 'clamp_unit' : false,
        );
      } else if (ch.kind === 'heading') {
        sampleClipRootTransformExtended(
          clip,
          skeleton,
          targetT,
          _tmpPosA,
          _tmpRotA,
        );
        // Relative rotation = inv(originRot) * targetRot
        _tmpQuat.copy(invOriginRot).multiply(_tmpRotA).normalize();
        getHeadingAxisVector(ch.headingAxis, _tmpQuat, _axisVec);
        encodeFeatureVector3(outVec, dstOff, _axisVec, ch.stripY, true);
      }
    } else {
      // Bone channel
      const boneIdx = skeleton.findBoneIndex(ch.boneName);
      if (boneIdx < 0) {
        for (let k = 0; k < ch.cardinality; k++) outVec[dstOff + k] = 0;
        continue;
      }

      if (ch.kind === 'position') {
        poseCur.getComponentPosition(boneIdx, _tmpVec);
        encodeFeatureVector3(outVec, dstOff, _tmpVec, ch.stripY, ch.normalize);
      } else if (ch.kind === 'velocity') {
        const span = clip.loop
          ? 2 * dt
          : Math.max(nextSampleTime - prevSampleTime, 1e-4);
        posePrev.getComponentPosition(boneIdx, _tmpVecA);
        poseNext.getComponentPosition(boneIdx, _tmpVecB);

        if (ch.useCharacterSpaceVelocities) {
          _tmpVec.subVectors(_tmpVecB, _tmpVecA).multiplyScalar(1 / span);
        } else {
          // Include root motion displacement across [t - dt, t + dt]
          sampleClipRootTransformExtended(
            clip,
            skeleton,
            sampleTime - dt,
            _tmpPosA,
            _tmpRotA,
          );
          sampleClipRootTransformExtended(
            clip,
            skeleton,
            sampleTime + dt,
            _tmpPosB,
            _tmpRotB,
          );
          _tmpVecA.applyQuaternion(_tmpRotA).add(_tmpPosA);
          _tmpVecB.applyQuaternion(_tmpRotB).add(_tmpPosB);
          _tmpVec
            .subVectors(_tmpVecB, _tmpVecA)
            .multiplyScalar(1 / (2 * dt))
            .applyQuaternion(invOriginRot);
        }
        encodeFeatureVector3(
          outVec,
          dstOff,
          _tmpVec,
          ch.stripY,
          ch.normalize ? 'clamp_unit' : false,
        );
      } else if (ch.kind === 'heading') {
        decomposeMat4Rotation(poseCur.componentMatrices, boneIdx * 16, _tmpQuat);
        getHeadingAxisVector(ch.headingAxis, _tmpQuat, _axisVec);
        encodeFeatureVector3(outVec, dstOff, _axisVec, ch.stripY, true);
      }
    }
  }
}

// ==================== Jacobi Symmetric Eigensolver for PCA ====================

/**
 * Deterministic cyclic Jacobi eigensolver for a symmetric D x D matrix.
 * Returns eigenvalues and column-major eigenvectors (col k = eigenvector k).
 */
export function jacobiSymmetricEigen(
  cov: Float64Array,
  dim: number,
  maxSweeps = 50,
): { eigenvalues: Float64Array; eigenvectors: Float64Array } {
  const A = new Float64Array(cov);
  const V = new Float64Array(dim * dim);
  for (let i = 0; i < dim; i++) {
    V[i * dim + i] = 1;
  }

  const eps = 1e-10;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOffDiag = 0;
    for (let p = 0; p < dim; p++) {
      for (let q = p + 1; q < dim; q++) {
        const val = Math.abs(A[p * dim + q]);
        if (val > maxOffDiag) maxOffDiag = val;
      }
    }
    if (maxOffDiag < eps) break;

    for (let p = 0; p < dim - 1; p++) {
      for (let q = p + 1; q < dim; q++) {
        const apq = A[p * dim + q];
        if (Math.abs(apq) < eps * 0.1) continue;

        const app = A[p * dim + p];
        const aqq = A[q * dim + q];
        const tau = (aqq - app) / (2 * apq);
        const t =
          tau >= 0
            ? 1 / (tau + Math.sqrt(1 + tau * tau))
            : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[p * dim + p] = app - t * apq;
        A[q * dim + q] = aqq + t * apq;
        A[p * dim + q] = 0;
        A[q * dim + p] = 0;

        for (let r = 0; r < dim; r++) {
          if (r === p || r === q) continue;
          const arp = A[r * dim + p];
          const arq = A[r * dim + q];
          const nrp = c * arp - s * arq;
          const nrq = s * arp + c * arq;
          A[r * dim + p] = nrp;
          A[p * dim + r] = nrp;
          A[r * dim + q] = nrq;
          A[q * dim + r] = nrq;
        }

        for (let r = 0; r < dim; r++) {
          const vrp = V[r * dim + p];
          const vrq = V[r * dim + q];
          V[r * dim + p] = c * vrp - s * vrq;
          V[r * dim + q] = s * vrp + c * vrq;
        }
      }
    }
  }

  const eigenvalues = new Float64Array(dim);
  for (let i = 0; i < dim; i++) {
    eigenvalues[i] = Math.max(0, A[i * dim + i]);
  }
  return { eigenvalues, eigenvectors: V };
}

// ==================== KD-Tree (PCA-Space Accelerated kNN) ====================

interface KDNode {
  isLeaf: boolean;
  // Leaf payload
  start: number;
  count: number;
  // Internal split
  axis: number;
  splitValue: number;
  left: KDNode | null;
  right: KDNode | null;
}

export interface KDTreeNeighbor {
  poseIdx: number;
  distSq: number;
}

/**
 * Axis-aligned KD-Tree over PCA-projected pose vectors with branch-and-bound
 * max-heap kNN search (modeled after UE 5.8 FKDTree / nanoflann).
 */
export class PoseSearchKDTree {
  public readonly dim: number;
  public readonly maxLeafSize: number;
  private readonly points: Float32Array;
  private readonly pointPoseIndices: Int32Array;
  private readonly root: KDNode | null;
  public readonly pointCount: number;

  constructor(
    pcaValues: Float32Array,
    dim: number,
    selectablePoseIndices: Int32Array,
    maxLeafSize = 16,
  ) {
    this.points = pcaValues;
    this.dim = dim;
    this.maxLeafSize = Math.max(1, maxLeafSize);
    this.pointCount = selectablePoseIndices.length;
    this.pointPoseIndices = new Int32Array(selectablePoseIndices);

    if (this.pointCount > 0 && dim > 0) {
      this.root = this.buildNode(0, this.pointCount);
    } else {
      this.root = null;
    }
  }

  private buildNode(start: number, count: number): KDNode {
    if (count <= this.maxLeafSize) {
      return {
        isLeaf: true,
        start,
        count,
        axis: 0,
        splitValue: 0,
        left: null,
        right: null,
      };
    }

    // Pick split axis with widest bounding-box span
    let bestAxis = 0;
    let bestSpan = -1;
    let bestMin = 0;
    let bestMax = 0;

    for (let d = 0; d < this.dim; d++) {
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = start; i < start + count; i++) {
        const poseIdx = this.pointPoseIndices[i];
        const v = this.points[poseIdx * this.dim + d];
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      const span = maxV - minV;
      if (span > bestSpan) {
        bestSpan = span;
        bestAxis = d;
        bestMin = minV;
        bestMax = maxV;
      }
    }

    if (bestSpan <= 1e-7) {
      return {
        isLeaf: true,
        start,
        count,
        axis: 0,
        splitValue: 0,
        left: null,
        right: null,
      };
    }

    // Sliding midpoint split (matches nanoflann's robust handling of clustered data)
    const midVal = (bestMin + bestMax) * 0.5;
    let leftCursor = start;
    let rightCursor = start + count - 1;
    while (leftCursor <= rightCursor) {
      const pL = this.pointPoseIndices[leftCursor];
      if (this.points[pL * this.dim + bestAxis] < midVal) {
        leftCursor++;
      } else {
        const tmp = this.pointPoseIndices[leftCursor];
        this.pointPoseIndices[leftCursor] = this.pointPoseIndices[rightCursor];
        this.pointPoseIndices[rightCursor] = tmp;
        rightCursor--;
      }
    }

    let leftCount = leftCursor - start;
    let splitValue = midVal;
    // Fallback to exact half-split if degenerate
    if (leftCount === 0 || leftCount === count) {
      const sub = Array.from(
        this.pointPoseIndices.subarray(start, start + count),
      );
      sub.sort(
        (a, b) =>
          this.points[a * this.dim + bestAxis] -
          this.points[b * this.dim + bestAxis],
      );
      for (let i = 0; i < count; i++) {
        this.pointPoseIndices[start + i] = sub[i];
      }
      leftCount = count >>> 1;
      const splitPose = this.pointPoseIndices[start + leftCount];
      splitValue = this.points[splitPose * this.dim + bestAxis];
    }

    return {
      isLeaf: false,
      start,
      count,
      axis: bestAxis,
      splitValue,
      left: this.buildNode(start, leftCount),
      right: this.buildNode(start + leftCount, count - leftCount),
    };
  }

  /**
   * Finds up to `k` nearest neighbors in PCA space, skipping poses in `excludeSet`.
   * Returns neighbors sorted ascending by `distSq`.
   */
  public findKNearest(
    queryPca: Float32Array,
    k: number,
    excludeSet?: Set<number>,
  ): KDTreeNeighbor[] {
    if (!this.root || k <= 0) return [];

    // Max-heap arrays (index 0 = largest distance among current top-k)
    const heapPose = new Int32Array(k);
    const heapDist = new Float32Array(k);
    let heapSize = 0;

    const pushCandidate = (poseIdx: number, distSq: number) => {
      if (heapSize < k) {
        let idx = heapSize++;
        heapPose[idx] = poseIdx;
        heapDist[idx] = distSq;
        // Sift up
        while (idx > 0) {
          const parent = (idx - 1) >>> 1;
          if (heapDist[parent] < heapDist[idx]) {
            const tp = heapPose[parent];
            const td = heapDist[parent];
            heapPose[parent] = heapPose[idx];
            heapDist[parent] = heapDist[idx];
            heapPose[idx] = tp;
            heapDist[idx] = td;
            idx = parent;
          } else {
            break;
          }
        }
      } else if (distSq < heapDist[0]) {
        heapPose[0] = poseIdx;
        heapDist[0] = distSq;
        // Sift down
        let idx = 0;
        while (true) {
          const left = idx * 2 + 1;
          const right = left + 1;
          let largest = idx;
          if (left < heapSize && heapDist[left] > heapDist[largest]) {
            largest = left;
          }
          if (right < heapSize && heapDist[right] > heapDist[largest]) {
            largest = right;
          }
          if (largest !== idx) {
            const tp = heapPose[idx];
            const td = heapDist[idx];
            heapPose[idx] = heapPose[largest];
            heapDist[idx] = heapDist[largest];
            heapPose[largest] = tp;
            heapDist[largest] = td;
            idx = largest;
          } else {
            break;
          }
        }
      }
    };

    const dim = this.dim;
    const pts = this.points;
    const indices = this.pointPoseIndices;

    const search = (node: KDNode | null) => {
      if (!node) return;
      if (node.isLeaf) {
        const end = node.start + node.count;
        for (let i = node.start; i < end; i++) {
          const poseIdx = indices[i];
          if (excludeSet && excludeSet.has(poseIdx)) continue;
          const base = poseIdx * dim;
          let d2 = 0;
          for (let d = 0; d < dim; d++) {
            const diff = pts[base + d] - queryPca[d];
            d2 += diff * diff;
          }
          if (heapSize < k || d2 < heapDist[0]) {
            pushCandidate(poseIdx, d2);
          }
        }
        return;
      }

      const diff = queryPca[node.axis] - node.splitValue;
      const first = diff < 0 ? node.left : node.right;
      const second = diff < 0 ? node.right : node.left;

      search(first);
      const worstDistSq = heapSize < k ? Infinity : heapDist[0];
      if (diff * diff <= worstDistSq) {
        search(second);
      }
    };

    search(this.root);

    const results: KDTreeNeighbor[] = new Array(heapSize);
    for (let i = 0; i < heapSize; i++) {
      results[i] = { poseIdx: heapPose[i], distSq: heapDist[i] };
    }
    results.sort((a, b) => a.distSq - b.distSq);
    return results;
  }
}

// ==================== PoseSearchIndex Container ====================

export class PoseSearchIndex {
  public readonly dbPath: string;
  public readonly dbDoc: PoseSearchDatabaseDoc;
  public readonly schemaPath: string;
  public readonly schema: CompiledSchema;
  public readonly normalizationSource: 'self' | 'normalization_set';
  public readonly values: Float32Array;
  public readonly weightsSqrt: Float32Array;
  public readonly deviations: Float32Array;
  public readonly mean: Float32Array;
  public readonly pcaProjectionMatrix: Float32Array; // dim * pcaComponents (row-major: [d * K + k])
  public readonly pcaValues: Float32Array; // numPoses * pcaComponents
  public readonly pcaComponents: number;
  public readonly kdTree: PoseSearchKDTree | null;

  public readonly poseMetadata: IndexedPoseMetadata[];
  public readonly assets: SearchIndexAsset[];
  public readonly assetsByAnimPath: Map<string, SearchIndexAsset[]>;
  public readonly clipsByAnimPath: Map<string, DojoAnimClip>;
  public readonly stats: SearchIndexStats;

  constructor(params: {
    dbPath?: string;
    dbDoc: PoseSearchDatabaseDoc;
    schemaPath?: string;
    schema: CompiledSchema;
    normalizationSource?: 'self' | 'normalization_set';
    values: Float32Array;
    weightsSqrt: Float32Array;
    deviations: Float32Array;
    mean: Float32Array;
    pcaProjectionMatrix: Float32Array;
    pcaValues: Float32Array;
    pcaComponents: number;
    kdTree: PoseSearchKDTree | null;
    poseMetadata: IndexedPoseMetadata[];
    assets: SearchIndexAsset[];
    clipsByAnimPath: Map<string, DojoAnimClip>;
    stats: SearchIndexStats;
  }) {
    this.dbPath = params.dbPath ?? '';
    this.dbDoc = params.dbDoc;
    this.schemaPath = params.schemaPath ?? params.dbDoc.schemaPath ?? '';
    this.schema = params.schema;
    this.normalizationSource = params.normalizationSource ?? 'self';
    this.values = params.values;
    this.weightsSqrt = params.weightsSqrt;
    this.deviations = params.deviations;
    this.mean = params.mean;
    this.pcaProjectionMatrix = params.pcaProjectionMatrix;
    this.pcaValues = params.pcaValues;
    this.pcaComponents = params.pcaComponents;
    this.kdTree = params.kdTree;
    this.poseMetadata = params.poseMetadata;
    this.assets = params.assets;
    this.clipsByAnimPath = params.clipsByAnimPath;
    this.stats = params.stats;

    const byPath = new Map<string, SearchIndexAsset[]>();
    for (let i = 0; i < params.assets.length; i++) {
      const a = params.assets[i];
      let list = byPath.get(a.animPath);
      if (!list) {
        list = [];
        byPath.set(a.animPath, list);
      }
      list.push(a);
    }
    this.assetsByAnimPath = byPath;
  }

  public getFirstAssetByAnimPath(animPath: string): SearchIndexAsset | undefined {
    return this.assetsByAnimPath.get(animPath)?.[0];
  }

  public get numPoses(): number {
    return this.poseMetadata.length;
  }

  public get cardinality(): number {
    return this.schema.cardinality;
  }

  public getPoseVectorSlice(poseIdx: number): Float32Array {
    const dim = this.cardinality;
    return this.values.subarray(poseIdx * dim, (poseIdx + 1) * dim);
  }

  /**
   * Projects a raw full-dimensional query vector into the weighted-centered PCA subspace.
   */
  public projectQueryToPCA(
    queryValues: Float32Array,
    outPcaQuery: Float32Array,
  ): void {
    const dim = this.cardinality;
    const K = this.pcaComponents;
    const w = this.weightsSqrt;
    const mean = this.mean;
    const proj = this.pcaProjectionMatrix;

    for (let k = 0; k < K; k++) {
      let sum = 0;
      for (let d = 0; d < dim; d++) {
        const centered = queryValues[d] * w[d] - mean[d];
        sum += centered * proj[d * K + k];
      }
      outPcaQuery[k] = sum;
    }
  }

  /**
   * Finds the indexed pose closest to (animPath, time) for Continuing Pose evaluation.
   * Uses O(1) Map lookup by animPath + O(log P) binary search over poseMetadata[].time
   * so clips with ExcludeFromDatabase gaps always resolve to the exact pose.
   */
  public findPoseIndexForClipTime(animPath: string, time: number): number {
    const candidates = this.assetsByAnimPath.get(animPath);
    if (!candidates) return -1;
    const maxTol = Math.max(0.06, 1.5 / Math.max(10, this.schema.sampleRate));

    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i];
      if (a.poseCount <= 0) continue;

      let queryT = time;
      if (a.looping && a.duration > 1e-4) {
        queryT = ((time % a.duration) + a.duration) % a.duration;
      }

      const start = a.firstPoseIdx;
      const end = start + a.poseCount - 1;
      const firstT = this.poseMetadata[start].time;
      const lastT = this.poseMetadata[end].time;

      if (!a.looping && (queryT < firstT - maxTol || queryT > lastT + maxTol)) {
        continue;
      }

      // Binary search for first pose with time >= queryT
      let lo = start;
      let hi = end;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.poseMetadata[mid].time < queryT) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }

      let bestIdx = lo;
      let bestDist = Math.abs(this.poseMetadata[lo].time - queryT);
      if (lo > start) {
        const prevDist = Math.abs(this.poseMetadata[lo - 1].time - queryT);
        if (prevDist < bestDist) {
          bestDist = prevDist;
          bestIdx = lo - 1;
        }
      }

      if (a.looping) {
        // Check wrap-around distance across loop seam
        const wrapFirstDist = Math.abs(firstT + a.duration - queryT);
        if (wrapFirstDist < bestDist) {
          bestDist = wrapFirstDist;
          bestIdx = start;
        }
        const wrapLastDist = Math.abs(queryT + a.duration - lastT);
        if (wrapLastDist < bestDist) {
          bestDist = wrapLastDist;
          bestIdx = end;
        }
        return bestIdx;
      }

      if (bestDist <= maxTol) {
        return bestIdx;
      }
    }
    return -1;
  }

  /**
   * Weighted squared L2 distance: sum_d ((pose[d] - query[d]) * weightsSqrt[d])^2
   */
  public comparePoseToQuery(poseIdx: number, queryValues: Float32Array): number {
    const dim = this.cardinality;
    const base = poseIdx * dim;
    const vals = this.values;
    const w = this.weightsSqrt;
    let sum = 0;
    for (let d = 0; d < dim; d++) {
      const diff = (vals[base + d] - queryValues[d]) * w[d];
      sum += diff * diff;
    }
    return sum;
  }

  /**
   * Computes per-channel dissimilarity cost breakdown for the UI debugger.
   */
  public computeChannelCosts(
    poseIdx: number,
    queryValues: Float32Array,
  ): ChannelCostEntry[] {
    const dim = this.cardinality;
    const base = poseIdx * dim;
    const vals = this.values;
    const w = this.weightsSqrt;
    const out: ChannelCostEntry[] = [];

    for (const ch of this.schema.channels) {
      let c = 0;
      for (let k = 0; k < ch.cardinality; k++) {
        const d = ch.offset + k;
        const diff = (vals[base + d] - queryValues[d]) * w[d];
        c += diff * diff;
      }
      out.push({
        channelIndex: ch.index,
        label: ch.label,
        parentLabel: ch.parentLabel,
        source: ch.source,
        cost: c,
        weight: ch.weight,
        colorHex: ch.colorHex,
      });
    }
    return out;
  }
}

// ==================== Offline Index Builder (UE 5.8 PoseSearchDerivedData) ====================

const MIN_FEATURE_MEAN_DEVIATION = 0.1;

function computeNormalizationGroupKey(ch: CompiledFeatureChannel): string {
  if (ch.normalizationGroup) {
    return `grp:${ch.kind}:${ch.cardinality}:${ch.normalizationGroup}`;
  }
  return `ch:${ch.index}`;
}

/**
 * Semantic key used across multiple databases/schemas inside a NormalizationSet
 * (UE 5.8 NormalizeWithCommonSchema). Channels with the same physical feature
 * definition (or explicit normalizationGroup) pool their raw samples to compute
 * a single shared MAD deviation.
 */
export function computeCommonChannelNormalizationKey(
  ch: CompiledFeatureChannel,
): string {
  if (ch.normalizationGroup) {
    return `grp:${ch.source}:${ch.kind}:${ch.cardinality}:${ch.stripY ? 1 : 0}:${ch.normalize ? 1 : 0}:${ch.normalizationGroup}`;
  }
  return `sem:${ch.source}:${ch.kind}:${ch.cardinality}:${ch.stripY ? 1 : 0}:${ch.normalize ? 1 : 0}:${ch.sampleTimeOffset.toFixed(4)}:${ch.boneName}:${ch.headingAxis}`;
}

export interface ExtractedDatabaseRawFeatures {
  dbPath: string;
  dbDoc: PoseSearchDatabaseDoc;
  schemaPath: string;
  schema: CompiledSchema;
  values: Float32Array;
  poseMetadata: IndexedPoseMetadata[];
  assets: SearchIndexAsset[];
  clipsByAnimPath: Map<string, DojoAnimClip>;
  activeAssets: number;
  averageSpeed: number;
  maxSpeed: number;
  averageAcceleration: number;
  maxAcceleration: number;
  extractTimeMs: number;
}

export interface NormalizationChannelDeviationSummary {
  groupKey: string;
  label: string;
  source: CompiledFeatureChannel['source'];
  cardinality: number;
  deviation: number;
  sampleCount: number;
  schemaNames: string[];
}

export interface NormalizationSetBuildResult {
  indicesByPath: Map<string, PoseSearchIndex>;
  sharedDeviationsByGroupKey: Map<string, number>;
  channelSummaries: NormalizationChannelDeviationSummary[];
  totalPoses: number;
  totalBuildTimeMs: number;
}

/**
 * Stage A: Extracts un-normalized feature matrix, pose metadata, assets, and
 * motion statistics for a single database without running MAD/PCA/KD-Tree yet.
 */
export function extractDatabaseRawFeatures(
  dbDoc: PoseSearchDatabaseDoc,
  schema: CompiledSchema,
  skeleton: DojoSkeleton,
  clipsByAnimPath: Map<string, DojoAnimClip>,
  dbPath = '',
  schemaPath = dbDoc.schemaPath ?? '',
): ExtractedDatabaseRawFeatures {
  const buildStart = performance.now();
  const dim = schema.cardinality;
  const sr = schema.sampleRate;

  const assets: SearchIndexAsset[] = [];
  const poseMetadata: IndexedPoseMetadata[] = [];
  const rawChunks: Float32Array[] = [];

  const scratchPoses = {
    cur: new Pose(skeleton.boneCount),
    prev: new Pose(skeleton.boneCount),
    next: new Pose(skeleton.boneCount),
  };

  let totalSpeed = 0;
  let maxSpeed = 0;
  let totalAccel = 0;
  let maxAccel = 0;
  let accelSamples = 0;
  let activeAssets = 0;

  const rPosA = new AnimVec3();
  const rRotA = new AnimQuat();
  const rPosB = new AnimVec3();
  const rRotB = new AnimQuat();
  const rVel = new AnimVec3();
  const prevVel = new AnimVec3();

  for (let srcIdx = 0; srcIdx < dbDoc.assets.length; srcIdx++) {
    const entry = dbDoc.assets[srcIdx];
    if (!entry.enabled) continue;
    const clip = clipsByAnimPath.get(entry.animPath);
    if (!clip || clip.duration <= 1e-4) continue;

    activeAssets++;
    const hasCustomRange =
      entry.samplingRange[0] !== 0 || entry.samplingRange[1] !== 0;
    let minT = hasCustomRange ? Math.max(0, entry.samplingRange[0]) : 0;
    let maxT = hasCustomRange
      ? Math.min(clip.duration, entry.samplingRange[1])
      : clip.duration;

    const isLooping =
      entry.loopingOverride === 'loop'
        ? true
        : entry.loopingOverride === 'no_loop'
          ? false
          : clip.loop && !hasCustomRange;
    if (!isLooping) {
      minT = Math.max(minT, dbDoc.excludeFromDatabaseStart);
      maxT = Math.min(maxT, clip.duration + dbDoc.excludeFromDatabaseEnd);
    }

    if (maxT < minT) {
      minT = 0;
      maxT = Math.max(0, clip.duration * 0.5);
    }

    const firstSampleIdx = Math.ceil(minT * sr);
    let lastSampleIdx = Math.floor(maxT * sr);
    if (
      isLooping &&
      lastSampleIdx > firstSampleIdx &&
      lastSampleIdx / sr >= clip.duration - 1e-4
    ) {
      lastSampleIdx--;
    }
    if (lastSampleIdx < firstSampleIdx) {
      lastSampleIdx = firstSampleIdx;
    }

    const danimStates = clip.danimDoc?.notifyStates ?? [];
    const firstPoseIdx = poseMetadata.length;
    const indexAssetIdx = assets.length;
    let sampledCount = 0;
    let hasPrevVel = false;

    const dt = 1 / sr;
    const tempVec = new Float32Array(dim);

    for (let sIdx = firstSampleIdx; sIdx <= lastSampleIdx; sIdx++) {
      const t = Math.min(clip.duration, sIdx / sr);

      let excluded = false;
      let blockTransition = false;
      let notifyCostAddend = 0;
      for (const ns of danimStates) {
        if (t >= ns.startTime && t <= ns.startTime + ns.duration) {
          if (
            ns.type === 'PoseSearchExclude' ||
            ns.type === 'AnimNotifyState_PoseSearchExcludeFromDatabase'
          ) {
            excluded = true;
            break;
          } else if (
            ns.type === 'PoseSearchBlockTransition' ||
            ns.type === 'AnimNotifyState_PoseSearchBlockTransition'
          ) {
            blockTransition = true;
          } else if (
            ns.type === 'PoseSearchModifyCost' ||
            ns.type === 'AnimNotifyState_PoseSearchModifyCost'
          ) {
            const add =
              typeof ns.payload?.costAddend === 'number'
                ? ns.payload.costAddend
                : typeof ns.payload?.costModifier === 'number'
                  ? ns.payload.costModifier
                  : 0;
            notifyCostAddend += add;
          }
        }
      }
      if (excluded) continue;

      extractClipFeatureVectorAtTime(
        clip,
        skeleton,
        schema,
        t,
        tempVec,
        0,
        scratchPoses,
      );
      rawChunks.push(new Float32Array(tempVec));

      sampleClipRootTransformExtended(clip, skeleton, t - dt, rPosA, rRotA);
      sampleClipRootTransformExtended(clip, skeleton, t + dt, rPosB, rRotB);
      rVel.subVectors(rPosB, rPosA).multiplyScalar(1 / (2 * dt));
      const speed = Math.hypot(rVel.x, rVel.z);
      totalSpeed += speed;
      if (speed > maxSpeed) maxSpeed = speed;

      if (hasPrevVel) {
        const accel = rVel.distanceTo(prevVel) / dt;
        totalAccel += accel;
        if (accel > maxAccel) maxAccel = accel;
        accelSamples++;
      }
      prevVel.copy(rVel);
      hasPrevVel = true;

      const costAddend =
        dbDoc.baseCostBias +
        (isLooping ? dbDoc.loopingCostBias : 0) +
        entry.costBias +
        notifyCostAddend;

      poseMetadata.push({
        poseIdx: poseMetadata.length,
        indexAssetIdx,
        sourceAssetIdx: srcIdx,
        animPath: entry.animPath,
        clipName: clip.name,
        time: t,
        costAddend,
        blockTransition,
        speed,
      });
      sampledCount++;
    }

    if (sampledCount > 0) {
      assets.push({
        indexAssetIdx,
        sourceAssetIdx: srcIdx,
        animPath: entry.animPath,
        clipName: clip.name,
        duration: clip.duration,
        looping: isLooping,
        disableReselection: entry.disableReselection,
        firstPoseIdx,
        poseCount: sampledCount,
        firstSampleIdx,
        lastSampleIdx: firstSampleIdx + sampledCount - 1,
        firstSampleTime: firstSampleIdx / sr,
        lastSampleTime: (firstSampleIdx + sampledCount - 1) / sr,
      });
    }
  }

  const numPoses = poseMetadata.length;
  const values = new Float32Array(numPoses * dim);
  for (let i = 0; i < numPoses; i++) {
    values.set(rawChunks[i], i * dim);
  }

  return {
    dbPath,
    dbDoc,
    schemaPath,
    schema,
    values,
    poseMetadata,
    assets,
    clipsByAnimPath,
    activeAssets,
    averageSpeed: numPoses > 0 ? totalSpeed / numPoses : 0,
    maxSpeed,
    averageAcceleration: accelSamples > 0 ? totalAccel / accelSamples : 0,
    maxAcceleration: maxAccel,
    extractTimeMs: performance.now() - buildStart,
  };
}

/**
 * Computes single-database MAD deviations per normalization group.
 */
function computeSelfDeviations(raw: ExtractedDatabaseRawFeatures): Float32Array {
  const { schema, values } = raw;
  const dim = schema.cardinality;
  const numPoses = raw.poseMetadata.length;
  const deviations = new Float32Array(dim);
  deviations.fill(1.0);

  if (numPoses === 0 || schema.doc.dataPreprocessor === 'none') {
    return deviations;
  }

  const groups = new Map<string, CompiledFeatureChannel[]>();
  for (const ch of schema.channels) {
    const key = computeNormalizationGroupKey(ch);
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(ch);
  }

  for (const groupChannels of groups.values()) {
    const card = groupChannels[0].cardinality;
    if (card <= 0) continue;

    const totalRows = numPoses * groupChannels.length;
    const meanVec = new Float64Array(card);

    for (const ch of groupChannels) {
      for (let p = 0; p < numPoses; p++) {
        const base = p * dim + ch.offset;
        for (let c = 0; c < card; c++) {
          meanVec[c] += values[base + c];
        }
      }
    }
    for (let c = 0; c < card; c++) {
      meanVec[c] /= totalRows;
    }

    let normSum = 0;
    for (const ch of groupChannels) {
      for (let p = 0; p < numPoses; p++) {
        const base = p * dim + ch.offset;
        let sq = 0;
        for (let c = 0; c < card; c++) {
          const diff = values[base + c] - meanVec[c];
          sq += diff * diff;
        }
        normSum += Math.sqrt(sq);
      }
    }

    const mad = normSum / totalRows;
    const dev = mad > MIN_FEATURE_MEAN_DEVIATION ? mad : 1.0;

    for (const ch of groupChannels) {
      for (let c = 0; c < card; c++) {
        deviations[ch.offset + c] = dev;
      }
    }
  }

  return deviations;
}

/**
 * Stage B (single database): Given raw extracted features and either self or shared
 * MAD deviations, computes weightsSqrt, Jacobi PCA projection, KD-Tree, and PoseSearchIndex.
 */
export function assemblePoseSearchIndexFromRaw(
  raw: ExtractedDatabaseRawFeatures,
  overrideDeviations?: Float32Array,
  normalizationSource: 'self' | 'normalization_set' = 'self',
): PoseSearchIndex {
  const stageBStart = performance.now();
  const { dbDoc, schema, values, poseMetadata, assets, clipsByAnimPath } = raw;
  const dim = schema.cardinality;
  const numPoses = poseMetadata.length;

  const deviations =
    overrideDeviations && overrideDeviations.length === dim
      ? new Float32Array(overrideDeviations)
      : computeSelfDeviations(raw);

  // 2) Preprocess WeightsSqrt (UE 5.8 PreprocessSearchIndexWeights)
  const weightsSqrt = new Float32Array(dim);
  let weightSum = 0;
  for (const ch of schema.channels) {
    const w = Math.max(0, ch.weight);
    for (let c = 0; c < ch.cardinality; c++) {
      weightsSqrt[ch.offset + c] = w;
      weightSum += w;
    }
  }

  if (
    (schema.doc.dataPreprocessor === 'normalize' ||
      schema.doc.dataPreprocessor === 'normalize_with_common_schema') &&
    weightSum > 1e-6
  ) {
    const invSum = 1 / weightSum;
    for (let d = 0; d < dim; d++) {
      weightsSqrt[d] *= invSum;
    }
  }

  for (let d = 0; d < dim; d++) {
    weightsSqrt[d] = Math.sqrt(weightsSqrt[d]);
    if (schema.doc.dataPreprocessor !== 'none' && deviations[d] > 1e-6) {
      weightsSqrt[d] /= deviations[d];
    }
  }

  // 3) PCA Projection (Jacobi Symmetric Eigensolver on Weighted Centered Covariance Matrix)
  const pcaComponents =
    dim > 0 && numPoses > 0
      ? Math.max(
          1,
          Math.min(
            dim,
            Math.min(64, Math.round(dbDoc.numberOfPrincipalComponents || 4)),
          ),
        )
      : 0;

  const mean = new Float32Array(dim);
  const pcaProjectionMatrix = new Float32Array(dim * pcaComponents);
  const pcaValues = new Float32Array(numPoses * pcaComponents);
  let pcaExplainedVariance = 0;

  if (numPoses > 0 && dim > 0 && pcaComponents > 0) {
    const weighted = new Float64Array(numPoses * dim);
    const mean64 = new Float64Array(dim);

    for (let p = 0; p < numPoses; p++) {
      const base = p * dim;
      for (let d = 0; d < dim; d++) {
        const v = values[base + d] * weightsSqrt[d];
        weighted[base + d] = v;
        mean64[d] += v;
      }
    }
    for (let d = 0; d < dim; d++) {
      mean64[d] /= numPoses;
      mean[d] = mean64[d];
    }

    for (let p = 0; p < numPoses; p++) {
      const base = p * dim;
      for (let d = 0; d < dim; d++) {
        weighted[base + d] -= mean64[d];
      }
    }

    const cov = new Float64Array(dim * dim);
    const invDenom = 1 / Math.max(1, numPoses - 1);
    for (let p = 0; p < numPoses; p++) {
      const base = p * dim;
      for (let i = 0; i < dim; i++) {
        const vi = weighted[base + i];
        for (let j = i; j < dim; j++) {
          cov[i * dim + j] += vi * weighted[base + j];
        }
      }
    }
    for (let i = 0; i < dim; i++) {
      for (let j = i; j < dim; j++) {
        const val = cov[i * dim + j] * invDenom;
        cov[i * dim + j] = val;
        cov[j * dim + i] = val;
      }
    }

    const { eigenvalues, eigenvectors } = jacobiSymmetricEigen(cov, dim);

    const order = Array.from({ length: dim }, (_, i) => i);
    order.sort((a, b) => eigenvalues[b] - eigenvalues[a]);

    let totalVar = 0;
    for (let d = 0; d < dim; d++) totalVar += eigenvalues[d];

    let accVar = 0;
    for (let k = 0; k < pcaComponents; k++) {
      const eigIdx = order[k];
      accVar += eigenvalues[eigIdx];
      for (let d = 0; d < dim; d++) {
        pcaProjectionMatrix[d * pcaComponents + k] =
          eigenvectors[d * dim + eigIdx];
      }
    }
    pcaExplainedVariance = totalVar > 1e-8 ? accVar / totalVar : 1.0;

    for (let p = 0; p < numPoses; p++) {
      const wBase = p * dim;
      const pBase = p * pcaComponents;
      for (let k = 0; k < pcaComponents; k++) {
        let sum = 0;
        for (let d = 0; d < dim; d++) {
          sum +=
            weighted[wBase + d] * pcaProjectionMatrix[d * pcaComponents + k];
        }
        pcaValues[pBase + k] = sum;
      }
    }
  }

  // 4) Build KD-Tree over non-blocked poses
  let kdTree: PoseSearchKDTree | null = null;
  if (numPoses > 0 && pcaComponents > 0) {
    const selectable: number[] = [];
    for (let p = 0; p < numPoses; p++) {
      if (!poseMetadata[p].blockTransition) {
        selectable.push(p);
      }
    }
    kdTree = new PoseSearchKDTree(
      pcaValues,
      pcaComponents,
      new Int32Array(selectable),
      dbDoc.kdTreeMaxLeafSize,
    );
  }

  const buildTimeMs = raw.extractTimeMs + (performance.now() - stageBStart);
  const memoryBytes =
    values.byteLength +
    weightsSqrt.byteLength +
    deviations.byteLength +
    mean.byteLength +
    pcaProjectionMatrix.byteLength +
    pcaValues.byteLength +
    numPoses * 48;

  const stats: SearchIndexStats = {
    totalPoses: numPoses,
    totalAssets: dbDoc.assets.length,
    activeAssets: raw.activeAssets,
    cardinality: dim,
    pcaComponents,
    pcaExplainedVariance,
    averageSpeed: raw.averageSpeed,
    maxSpeed: raw.maxSpeed,
    averageAcceleration: raw.averageAcceleration,
    maxAcceleration: raw.maxAcceleration,
    memoryBytes,
    buildTimeMs,
  };

  return new PoseSearchIndex({
    dbPath: raw.dbPath,
    dbDoc,
    schemaPath: raw.schemaPath,
    schema,
    normalizationSource,
    values,
    weightsSqrt,
    deviations,
    mean,
    pcaProjectionMatrix,
    pcaValues,
    pcaComponents,
    kdTree,
    poseMetadata,
    assets,
    clipsByAnimPath,
    stats,
  });
}

/**
 * Stage B (NormalizationSet): Pools raw feature slices across all member databases
 * by semantic channel/normalizationGroup key, computes unified MAD deviations, and
 * assembles each member's PoseSearchIndex using the shared scale.
 */
export function buildNormalizedPoseSearchIndices(
  rawEntries: ExtractedDatabaseRawFeatures[],
): NormalizationSetBuildResult {
  const startMs = performance.now();

  interface GroupBucket {
    groupKey: string;
    label: string;
    source: CompiledFeatureChannel['source'];
    cardinality: number;
    schemaNames: Set<string>;
    refs: Array<{ raw: ExtractedDatabaseRawFeatures; ch: CompiledFeatureChannel }>;
  }

  const buckets = new Map<string, GroupBucket>();
  let totalPoses = 0;

  for (const raw of rawEntries) {
    totalPoses += raw.poseMetadata.length;
    if (raw.schema.doc.dataPreprocessor === 'none') continue;
    for (const ch of raw.schema.channels) {
      if (ch.cardinality <= 0) continue;
      const key = computeCommonChannelNormalizationKey(ch);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          groupKey: key,
          label: ch.normalizationGroup
            ? `${ch.label} [grp:${ch.normalizationGroup}]`
            : ch.label,
          source: ch.source,
          cardinality: ch.cardinality,
          schemaNames: new Set<string>(),
          refs: [],
        };
        buckets.set(key, bucket);
      }
      bucket.schemaNames.add(raw.schema.doc.name || raw.schemaPath);
      bucket.refs.push({ raw, ch });
    }
  }

  const sharedDeviationsByGroupKey = new Map<string, number>();
  const channelSummaries: NormalizationChannelDeviationSummary[] = [];

  for (const bucket of buckets.values()) {
    const card = bucket.cardinality;
    let totalRows = 0;
    for (const ref of bucket.refs) {
      totalRows += ref.raw.poseMetadata.length;
    }

    if (totalRows === 0) {
      sharedDeviationsByGroupKey.set(bucket.groupKey, 1.0);
      channelSummaries.push({
        groupKey: bucket.groupKey,
        label: bucket.label,
        source: bucket.source,
        cardinality: card,
        deviation: 1.0,
        sampleCount: 0,
        schemaNames: Array.from(bucket.schemaNames),
      });
      continue;
    }

    const meanVec = new Float64Array(card);
    for (const { raw, ch } of bucket.refs) {
      const n = raw.poseMetadata.length;
      const dim = raw.schema.cardinality;
      const vals = raw.values;
      for (let p = 0; p < n; p++) {
        const base = p * dim + ch.offset;
        for (let c = 0; c < card; c++) {
          meanVec[c] += vals[base + c];
        }
      }
    }
    for (let c = 0; c < card; c++) {
      meanVec[c] /= totalRows;
    }

    let normSum = 0;
    for (const { raw, ch } of bucket.refs) {
      const n = raw.poseMetadata.length;
      const dim = raw.schema.cardinality;
      const vals = raw.values;
      for (let p = 0; p < n; p++) {
        const base = p * dim + ch.offset;
        let sq = 0;
        for (let c = 0; c < card; c++) {
          const diff = vals[base + c] - meanVec[c];
          sq += diff * diff;
        }
        normSum += Math.sqrt(sq);
      }
    }

    const mad = normSum / totalRows;
    const dev = mad > MIN_FEATURE_MEAN_DEVIATION ? mad : 1.0;
    sharedDeviationsByGroupKey.set(bucket.groupKey, dev);

    channelSummaries.push({
      groupKey: bucket.groupKey,
      label: bucket.label,
      source: bucket.source,
      cardinality: card,
      deviation: dev,
      sampleCount: totalRows,
      schemaNames: Array.from(bucket.schemaNames),
    });
  }

  const indicesByPath = new Map<string, PoseSearchIndex>();
  for (const raw of rawEntries) {
    const dim = raw.schema.cardinality;
    let overrideDeviations: Float32Array | undefined;
    if (raw.schema.doc.dataPreprocessor !== 'none') {
      overrideDeviations = new Float32Array(dim);
      overrideDeviations.fill(1.0);
      for (const ch of raw.schema.channels) {
        const key = computeCommonChannelNormalizationKey(ch);
        const dev = sharedDeviationsByGroupKey.get(key) ?? 1.0;
        for (let c = 0; c < ch.cardinality; c++) {
          overrideDeviations[ch.offset + c] = dev;
        }
      }
    }

    const idx = assemblePoseSearchIndexFromRaw(
      raw,
      overrideDeviations,
      'normalization_set',
    );
    indicesByPath.set(raw.dbPath || raw.dbDoc.name, idx);
  }

  const totalBuildTimeMs =
    rawEntries.reduce((acc, r) => acc + r.extractTimeMs, 0) +
    (performance.now() - startMs);

  return {
    indicesByPath,
    sharedDeviationsByGroupKey,
    channelSummaries,
    totalPoses,
    totalBuildTimeMs,
  };
}

/**
 * Builds a complete PoseSearchIndex for a single database (backward-compatible entrypoint).
 */
export function buildPoseSearchIndex(
  dbDoc: PoseSearchDatabaseDoc,
  schema: CompiledSchema,
  skeleton: DojoSkeleton,
  clipsByAnimPath: Map<string, DojoAnimClip>,
  dbPath = '',
  overrideDeviations?: Float32Array,
  normalizationSource: 'self' | 'normalization_set' = 'self',
): PoseSearchIndex {
  const raw = extractDatabaseRawFeatures(
    dbDoc,
    schema,
    skeleton,
    clipsByAnimPath,
    dbPath,
    dbDoc.schemaPath,
  );
  return assemblePoseSearchIndexFromRaw(
    raw,
    overrideDeviations,
    normalizationSource,
  );
}
