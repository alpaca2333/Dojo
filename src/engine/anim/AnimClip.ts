import {
  AnimQuat,
  AnimVec3,
  QuatLike,
  Vec3Like,
  WORLD_UP,
  extractYawYXZ,
} from './AnimMath';
import { DojoSkeleton } from './Skeleton';
import { Pose } from './Pose';
import {
  DanimAsset,
  DanimDocument,
  DanimFloatCurve,
  getDanimFloat32Slice,
} from './DanimFormat';

export interface BoneKeyframeTrack {
  boneName: string;
  posTimes?: Float32Array;
  posValues?: Float32Array;
  rotTimes?: Float32Array;
  rotValues?: Float32Array;
  scaleTimes?: Float32Array;
  scaleValues?: Float32Array;
}

export interface UniformBoneTrack {
  boneName: string;
  posConst?: [number, number, number];
  posSamples?: Float32Array;
  rotConst?: [number, number, number, number];
  rotSamples?: Float32Array;
  scaleConst?: [number, number, number];
  scaleSamples?: Float32Array;
}

export interface SkeletonMatchReport {
  matchedCount: number;
  totalTrackCount: number;
  skeletonBoneCount: number;
  unmatchedTracks: string[];
  unmappedBones: string[];
}

export interface ThreeKeyframeTrackLike {
  name: string;
  times: ArrayLike<number>;
  values: ArrayLike<number>;
}

export interface ThreeAnimationClipLike {
  name: string;
  duration: number;
  tracks: ReadonlyArray<ThreeKeyframeTrackLike>;
}

interface CompiledBinding {
  trackToBone: Int32Array;
  report: SkeletonMatchReport;
}

const _samplePos = new AnimVec3();
const _sampleRot = new AnimQuat();
const _sampleScale = new AnimVec3();
const _quat0 = new AnimQuat();
const _quat1 = new AnimQuat();
const _quatOut = new AnimQuat();

const _rootPos0 = new AnimVec3();
const _rootRot0 = new AnimQuat();
const _rootPos1 = new AnimVec3();
const _rootRot1 = new AnimQuat();
const _invRot0 = new AnimQuat();
const _deltaPosA = new AnimVec3();
const _deltaRotA = new AnimQuat();
const _deltaPosB = new AnimVec3();
const _deltaRotB = new AnimQuat();

function findFrameIndex(times: Float32Array, t: number): number {
  const n = times.length;
  if (n <= 1 || t <= times[0]) return 0;
  if (t >= times[n - 1]) return n - 2;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= t) {
      if (times[mid + 1] > t) return mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, Math.min(n - 2, lo));
}

function sampleSparseVec3(
  times: Float32Array,
  values: Float32Array,
  t: number,
  out: Vec3Like,
): void {
  const n = times.length;
  if (n === 1 || t <= times[0]) {
    out.x = values[0];
    out.y = values[1];
    out.z = values[2];
    return;
  }
  if (t >= times[n - 1]) {
    const last = (n - 1) * 3;
    out.x = values[last];
    out.y = values[last + 1];
    out.z = values[last + 2];
    return;
  }
  const idx = findFrameIndex(times, t);
  const t0 = times[idx];
  const t1 = times[idx + 1];
  const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  const i0 = idx * 3;
  const i1 = (idx + 1) * 3;
  out.x = values[i0] + (values[i1] - values[i0]) * alpha;
  out.y = values[i0 + 1] + (values[i1 + 1] - values[i0 + 1]) * alpha;
  out.z = values[i0 + 2] + (values[i1 + 2] - values[i0 + 2]) * alpha;
}

function sampleSparseQuat(
  times: Float32Array,
  values: Float32Array,
  t: number,
  out: QuatLike,
): void {
  const n = times.length;
  if (n === 1 || t <= times[0]) {
    _quatOut.set(values[0], values[1], values[2], values[3]).normalize();
    out.x = _quatOut.x;
    out.y = _quatOut.y;
    out.z = _quatOut.z;
    out.w = _quatOut.w;
    return;
  }
  if (t >= times[n - 1]) {
    const last = (n - 1) * 4;
    _quatOut
      .set(values[last], values[last + 1], values[last + 2], values[last + 3])
      .normalize();
    out.x = _quatOut.x;
    out.y = _quatOut.y;
    out.z = _quatOut.z;
    out.w = _quatOut.w;
    return;
  }
  const idx = findFrameIndex(times, t);
  const t0 = times[idx];
  const t1 = times[idx + 1];
  const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  const i0 = idx * 4;
  const i1 = (idx + 1) * 4;
  _quat0.set(values[i0], values[i0 + 1], values[i0 + 2], values[i0 + 3]);
  _quat1.set(values[i1], values[i1 + 1], values[i1 + 2], values[i1 + 3]);
  if (_quat0.dot(_quat1) < 0) {
    _quat1.set(-_quat1.x, -_quat1.y, -_quat1.z, -_quat1.w);
  }
  _quatOut.slerpQuaternions(_quat0, _quat1, alpha);
  out.x = _quatOut.x;
  out.y = _quatOut.y;
  out.z = _quatOut.z;
  out.w = _quatOut.w;
}

function sampleUniformVec3(
  values: Float32Array,
  frameCount: number,
  f0: number,
  f1: number,
  alpha: number,
  out: Vec3Like,
): void {
  if (frameCount <= 1 || f0 === f1) {
    const i = f0 * 3;
    out.x = values[i];
    out.y = values[i + 1];
    out.z = values[i + 2];
    return;
  }
  const i0 = f0 * 3;
  const i1 = f1 * 3;
  out.x = values[i0] + (values[i1] - values[i0]) * alpha;
  out.y = values[i0 + 1] + (values[i1 + 1] - values[i0 + 1]) * alpha;
  out.z = values[i0 + 2] + (values[i1 + 2] - values[i0 + 2]) * alpha;
}

function sampleUniformQuat(
  values: Float32Array,
  frameCount: number,
  f0: number,
  f1: number,
  alpha: number,
  out: QuatLike,
): void {
  if (frameCount <= 1 || f0 === f1) {
    const i = f0 * 4;
    _quatOut
      .set(values[i], values[i + 1], values[i + 2], values[i + 3])
      .normalize();
    out.x = _quatOut.x;
    out.y = _quatOut.y;
    out.z = _quatOut.z;
    out.w = _quatOut.w;
    return;
  }
  const i0 = f0 * 4;
  const i1 = f1 * 4;
  _quat0.set(values[i0], values[i0 + 1], values[i0 + 2], values[i0 + 3]);
  _quat1.set(values[i1], values[i1 + 1], values[i1 + 2], values[i1 + 3]);
  if (_quat0.dot(_quat1) < 0) {
    _quat1.set(-_quat1.x, -_quat1.y, -_quat1.z, -_quat1.w);
  }
  _quatOut.slerpQuaternions(_quat0, _quat1, alpha).normalize();
  out.x = _quatOut.x;
  out.y = _quatOut.y;
  out.z = _quatOut.z;
  out.w = _quatOut.w;
}

/**
 * Computes local-space transform delta: T(t0)^-1 * T(t1)
 */
function computeSegmentDelta(
  pos0: AnimVec3,
  rot0: AnimQuat,
  pos1: AnimVec3,
  rot1: AnimQuat,
  outPos: AnimVec3,
  outRot: AnimQuat,
): void {
  _invRot0.copy(rot0).invert();
  outPos.subVectors(pos1, pos0).applyQuaternion(_invRot0);
  outRot.copy(_invRot0).multiply(rot1).normalize();
}

export function evaluateFloatCurve(
  curve: DanimFloatCurve,
  time: number,
): number {
  const keys = curve.keys;
  if (keys.length === 0) return 0;
  if (keys.length === 1 || time <= keys[0].time) return keys[0].value;
  const last = keys[keys.length - 1];
  if (time >= last.time) return last.value;

  for (let i = 0; i < keys.length - 1; i++) {
    const k0 = keys[i];
    const k1 = keys[i + 1];
    if (time >= k0.time && time <= k1.time) {
      if (k0.interp === 'step' || k1.time <= k0.time) {
        return k0.value;
      }
      const alpha = (time - k0.time) / (k1.time - k0.time);
      return k0.value + (k1.value - k0.value) * alpha;
    }
  }
  return last.value;
}

export class DojoAnimClip {
  public name: string;
  public readonly duration: number;
  public readonly sampleRate: number;
  public readonly frameCount: number;
  public loop: boolean;
  public hasRootMotion: boolean;
  public rootMotionAxes = { xz: true, y: false, yaw: true };
  public defaultBlendIn = 0.12;
  public defaultBlendOut = 0.18;

  /** Present when this clip originated from a `.danim` asset */
  public readonly danim?: DanimAsset;
  /** Optional asset path inside `assets/` */
  public assetPath?: string;

  // Sparse tracks (procedural & raw glTF path)
  private readonly sparseTracks: BoneKeyframeTrack[];
  public readonly tracksByBoneName: Map<string, BoneKeyframeTrack>;

  // Uniform tracks (`.danim` O(1) path)
  private readonly uniformTracks: UniformBoneTrack[] | null;
  private readonly uniformRootPos: Float32Array | null = null;
  private readonly uniformRootRot: Float32Array | null = null;

  // Cached per-skeleton compiled track->bone index mappings (loosely coupled by bone name)
  private readonly bindingCache = new WeakMap<DojoSkeleton, CompiledBinding>();

  constructor(
    name: string,
    duration: number,
    tracks: BoneKeyframeTrack[],
    options?: {
      loop?: boolean;
      hasRootMotion?: boolean;
      sampleRate?: number;
      frameCount?: number;
      danim?: DanimAsset;
      uniformTracks?: UniformBoneTrack[];
      uniformRootPos?: Float32Array | null;
      uniformRootRot?: Float32Array | null;
      assetPath?: string;
    },
  ) {
    this.name = name;
    this.duration = Math.max(duration, 1e-4);
    this.sampleRate = options?.sampleRate ?? 60;
    this.frameCount =
      options?.frameCount ??
      Math.max(2, Math.round(this.duration * this.sampleRate) + 1);
    this.loop = options?.loop ?? true;
    this.hasRootMotion = options?.hasRootMotion ?? false;
    this.danim = options?.danim;
    this.assetPath = options?.assetPath;

    this.sparseTracks = tracks;
    this.tracksByBoneName = new Map();
    for (const tr of tracks) {
      this.tracksByBoneName.set(tr.boneName, tr);
    }

    this.uniformTracks = options?.uniformTracks ?? null;
    this.uniformRootPos = options?.uniformRootPos ?? null;
    this.uniformRootRot = options?.uniformRootRot ?? null;

    if (this.danim) {
      this.syncMetadataFromDanim();
    }
  }

  /**
   * Synchronizes mutable metadata fields after timeline/inspector edits to `this.danim.doc`.
   */
  public syncMetadataFromDanim(): void {
    if (!this.danim) return;
    const doc = this.danim.doc;
    this.name = doc.name;
    this.loop = doc.loop;
    this.hasRootMotion = doc.rootMotion.enabled;
    this.rootMotionAxes = { ...doc.rootMotion.axes };
    this.defaultBlendIn = doc.blend.defaultIn;
    this.defaultBlendOut = doc.blend.defaultOut;
  }

  public get danimDoc(): DanimDocument | undefined {
    return this.danim?.doc;
  }

  public evaluateCurve(curveName: string, time: number): number | undefined {
    const curves = this.danim?.doc.curves;
    if (!curves) return undefined;
    const curve = curves.find((c) => c.name === curveName);
    if (!curve) return undefined;
    return evaluateFloatCurve(curve, time);
  }

  public evaluateAllCurves(time: number): Record<string, number> {
    const result: Record<string, number> = {};
    const curves = this.danim?.doc.curves;
    if (!curves) return result;
    for (const c of curves) {
      result[c.name] = evaluateFloatCurve(c, time);
    }
    return result;
  }

  private getCompiledBinding(skeleton: DojoSkeleton): CompiledBinding {
    const cached = this.bindingCache.get(skeleton);
    if (cached) return cached;

    const trackNames = this.uniformTracks
      ? this.uniformTracks.map((t) => t.boneName)
      : this.sparseTracks.map((t) => t.boneName);

    const trackToBone = new Int32Array(trackNames.length);
    const matchedBoneSet = new Set<number>();
    const unmatchedTracks: string[] = [];

    for (let i = 0; i < trackNames.length; i++) {
      const bName = trackNames[i];
      const boneIdx = skeleton.findBoneIndex(bName);
      trackToBone[i] = boneIdx;
      if (boneIdx >= 0) {
        matchedBoneSet.add(boneIdx);
      } else {
        unmatchedTracks.push(bName);
      }
    }

    const unmappedBones: string[] = [];
    for (const bone of skeleton.bones) {
      if (!matchedBoneSet.has(bone.index)) {
        unmappedBones.push(bone.name);
      }
    }

    const binding: CompiledBinding = {
      trackToBone,
      report: {
        matchedCount: matchedBoneSet.size,
        totalTrackCount: trackNames.length,
        skeletonBoneCount: skeleton.boneCount,
        unmatchedTracks,
        unmappedBones,
      },
    };
    this.bindingCache.set(skeleton, binding);
    return binding;
  }

  public getSkeletonMatchReport(skeleton: DojoSkeleton): SkeletonMatchReport {
    return this.getCompiledBinding(skeleton).report;
  }

  private computeUniformFrame(time: number): {
    f0: number;
    f1: number;
    alpha: number;
  } {
    const maxIdx = this.frameCount - 1;
    if (maxIdx <= 0 || time <= 0) return { f0: 0, f1: 0, alpha: 0 };
    if (time >= this.duration) return { f0: maxIdx, f1: maxIdx, alpha: 0 };
    const f = (time / this.duration) * maxIdx;
    const f0 = Math.floor(f);
    const f1 = Math.min(maxIdx, f0 + 1);
    return { f0, f1, alpha: f - f0 };
  }

  public sampleRootBoneTransform(
    skeleton: DojoSkeleton,
    time: number,
    outPos: Vec3Like,
    outRot: QuatLike,
  ): void {
    const rootBone = skeleton.bones[skeleton.rootBoneIndex];

    if (this.uniformTracks) {
      const { f0, f1, alpha } = this.computeUniformFrame(time);
      if (this.uniformRootPos) {
        sampleUniformVec3(
          this.uniformRootPos,
          this.frameCount,
          f0,
          f1,
          alpha,
          outPos,
        );
      } else {
        const rootTrack = this.uniformTracks.find(
          (t) =>
            t.boneName === rootBone.name ||
            t.boneName.toLowerCase() === 'root',
        );
        if (rootTrack?.posSamples) {
          sampleUniformVec3(
            rootTrack.posSamples,
            this.frameCount,
            f0,
            f1,
            alpha,
            outPos,
          );
        } else if (rootTrack?.posConst) {
          outPos.x = rootTrack.posConst[0];
          outPos.y = rootTrack.posConst[1];
          outPos.z = rootTrack.posConst[2];
        } else {
          outPos.x = rootBone.bindPos.x;
          outPos.y = rootBone.bindPos.y;
          outPos.z = rootBone.bindPos.z;
        }
      }

      if (this.uniformRootRot) {
        sampleUniformQuat(
          this.uniformRootRot,
          this.frameCount,
          f0,
          f1,
          alpha,
          outRot,
        );
      } else {
        const rootTrack = this.uniformTracks.find(
          (t) =>
            t.boneName === rootBone.name ||
            t.boneName.toLowerCase() === 'root',
        );
        if (rootTrack?.rotSamples) {
          sampleUniformQuat(
            rootTrack.rotSamples,
            this.frameCount,
            f0,
            f1,
            alpha,
            outRot,
          );
        } else if (rootTrack?.rotConst) {
          _quatOut
            .set(
              rootTrack.rotConst[0],
              rootTrack.rotConst[1],
              rootTrack.rotConst[2],
              rootTrack.rotConst[3],
            )
            .normalize();
          outRot.x = _quatOut.x;
          outRot.y = _quatOut.y;
          outRot.z = _quatOut.z;
          outRot.w = _quatOut.w;
        } else {
          outRot.x = rootBone.bindRot.x;
          outRot.y = rootBone.bindRot.y;
          outRot.z = rootBone.bindRot.z;
          outRot.w = rootBone.bindRot.w;
        }
      }
      return;
    }

    const tr = this.tracksByBoneName.get(rootBone.name);
    if (tr?.posTimes && tr.posValues) {
      sampleSparseVec3(tr.posTimes, tr.posValues, time, outPos);
    } else {
      outPos.x = rootBone.bindPos.x;
      outPos.y = rootBone.bindPos.y;
      outPos.z = rootBone.bindPos.z;
    }
    if (tr?.rotTimes && tr.rotValues) {
      sampleSparseQuat(tr.rotTimes, tr.rotValues, time, outRot);
    } else {
      outRot.x = rootBone.bindRot.x;
      outRot.y = rootBone.bindRot.y;
      outRot.z = rootBone.bindRot.z;
      outRot.w = rootBone.bindRot.w;
    }
  }

  /**
   * Evaluates the clip at currTime into outPose and extracts exact Root Motion delta
   * across [prevTime -> currTime] (including loop wrap-around handling).
   */
  public sample(
    skeleton: DojoSkeleton,
    prevTime: number,
    currTime: number,
    extractRootMotion: boolean,
    outPose: Pose,
  ): void {
    outPose.resetToBindPose(skeleton);

    const bones = skeleton.bones;
    const binding = this.getCompiledBinding(skeleton);
    const trackToBone = binding.trackToBone;

    if (this.uniformTracks) {
      const { f0, f1, alpha } = this.computeUniformFrame(currTime);
      const uTracks = this.uniformTracks;
      for (let ti = 0; ti < uTracks.length; ti++) {
        const boneIdx = trackToBone[ti];
        if (boneIdx < 0) continue;
        const tr = uTracks[ti];
        const i3 = boneIdx * 3;
        const i4 = boneIdx * 4;

        if (tr.posSamples) {
          sampleUniformVec3(
            tr.posSamples,
            this.frameCount,
            f0,
            f1,
            alpha,
            _samplePos,
          );
          outPose.localPos[i3] = _samplePos.x;
          outPose.localPos[i3 + 1] = _samplePos.y;
          outPose.localPos[i3 + 2] = _samplePos.z;
        } else if (tr.posConst) {
          outPose.localPos[i3] = tr.posConst[0];
          outPose.localPos[i3 + 1] = tr.posConst[1];
          outPose.localPos[i3 + 2] = tr.posConst[2];
        }

        if (tr.rotSamples) {
          sampleUniformQuat(
            tr.rotSamples,
            this.frameCount,
            f0,
            f1,
            alpha,
            _sampleRot,
          );
          outPose.localRot[i4] = _sampleRot.x;
          outPose.localRot[i4 + 1] = _sampleRot.y;
          outPose.localRot[i4 + 2] = _sampleRot.z;
          outPose.localRot[i4 + 3] = _sampleRot.w;
        } else if (tr.rotConst) {
          outPose.localRot[i4] = tr.rotConst[0];
          outPose.localRot[i4 + 1] = tr.rotConst[1];
          outPose.localRot[i4 + 2] = tr.rotConst[2];
          outPose.localRot[i4 + 3] = tr.rotConst[3];
        }

        if (tr.scaleSamples) {
          sampleUniformVec3(
            tr.scaleSamples,
            this.frameCount,
            f0,
            f1,
            alpha,
            _sampleScale,
          );
          outPose.localScale[i3] = _sampleScale.x;
          outPose.localScale[i3 + 1] = _sampleScale.y;
          outPose.localScale[i3 + 2] = _sampleScale.z;
        } else if (tr.scaleConst) {
          outPose.localScale[i3] = tr.scaleConst[0];
          outPose.localScale[i3 + 1] = tr.scaleConst[1];
          outPose.localScale[i3 + 2] = tr.scaleConst[2];
        }
      }
    } else {
      for (let ti = 0; ti < this.sparseTracks.length; ti++) {
        const boneIdx = trackToBone[ti];
        if (boneIdx < 0) continue;
        const tr = this.sparseTracks[ti];
        const i3 = boneIdx * 3;
        const i4 = boneIdx * 4;

        if (tr.posTimes && tr.posValues) {
          sampleSparseVec3(tr.posTimes, tr.posValues, currTime, _samplePos);
          outPose.localPos[i3] = _samplePos.x;
          outPose.localPos[i3 + 1] = _samplePos.y;
          outPose.localPos[i3 + 2] = _samplePos.z;
        }

        if (tr.rotTimes && tr.rotValues) {
          sampleSparseQuat(tr.rotTimes, tr.rotValues, currTime, _sampleRot);
          outPose.localRot[i4] = _sampleRot.x;
          outPose.localRot[i4 + 1] = _sampleRot.y;
          outPose.localRot[i4 + 2] = _sampleRot.z;
          outPose.localRot[i4 + 3] = _sampleRot.w;
        }

        if (tr.scaleTimes && tr.scaleValues) {
          sampleSparseVec3(tr.scaleTimes, tr.scaleValues, currTime, _sampleScale);
          outPose.localScale[i3] = _sampleScale.x;
          outPose.localScale[i3 + 1] = _sampleScale.y;
          outPose.localScale[i3 + 2] = _sampleScale.z;
        }
      }
    }

    // Root Motion Extraction
    if (this.hasRootMotion && extractRootMotion) {
      const rootIdx = skeleton.rootBoneIndex;
      const rootBone = bones[rootIdx];

      if (this.loop && currTime < prevTime) {
        this.sampleRootBoneTransform(skeleton, prevTime, _rootPos0, _rootRot0);
        this.sampleRootBoneTransform(
          skeleton,
          this.duration,
          _rootPos1,
          _rootRot1,
        );
        computeSegmentDelta(
          _rootPos0,
          _rootRot0,
          _rootPos1,
          _rootRot1,
          _deltaPosA,
          _deltaRotA,
        );

        this.sampleRootBoneTransform(skeleton, 0, _rootPos0, _rootRot0);
        this.sampleRootBoneTransform(skeleton, currTime, _rootPos1, _rootRot1);
        computeSegmentDelta(
          _rootPos0,
          _rootRot0,
          _rootPos1,
          _rootRot1,
          _deltaPosB,
          _deltaRotB,
        );

        _deltaPosB.applyQuaternion(_deltaRotA);
        outPose.rootMotionDelta.deltaPos.addVectors(_deltaPosA, _deltaPosB);
        outPose.rootMotionDelta.deltaRot
          .copy(_deltaRotA)
          .multiply(_deltaRotB)
          .normalize();
      } else {
        this.sampleRootBoneTransform(skeleton, prevTime, _rootPos0, _rootRot0);
        this.sampleRootBoneTransform(skeleton, currTime, _rootPos1, _rootRot1);
        computeSegmentDelta(
          _rootPos0,
          _rootRot0,
          _rootPos1,
          _rootRot1,
          outPose.rootMotionDelta.deltaPos,
          outPose.rootMotionDelta.deltaRot,
        );
      }

      // Apply per-axis Root Motion extraction mask
      if (!this.rootMotionAxes.xz) {
        outPose.rootMotionDelta.deltaPos.x = 0;
        outPose.rootMotionDelta.deltaPos.z = 0;
      }
      if (!this.rootMotionAxes.y) {
        outPose.rootMotionDelta.deltaPos.y = 0;
      }
      if (!this.rootMotionAxes.yaw) {
        outPose.rootMotionDelta.deltaRot.identity();
      } else {
        const yaw = extractYawYXZ(outPose.rootMotionDelta.deltaRot);
        outPose.rootMotionDelta.deltaRot.setFromAxisAngle(WORLD_UP, yaw);
      }

      // Lock mesh root bone to bind pose so the capsule owns world displacement
      outPose.setLocalPos(rootIdx, rootBone.bindPos);
      outPose.setLocalRot(rootIdx, rootBone.bindRot);
    } else {
      outPose.rootMotionDelta.reset();
    }
  }

  /**
   * Builds an O(1) uniform-sampled DojoAnimClip directly from a decoded DanimAsset.
   */
  public static fromDanimAsset(
    asset: DanimAsset,
    assetPath?: string,
  ): DojoAnimClip {
    const { doc, binary } = asset;
    const fc = doc.frameCount;
    const uniformTracks: UniformBoneTrack[] = [];

    for (const trDef of doc.tracks) {
      const boneName = doc.boneNames[trDef.boneIndex];
      if (!boneName) continue;

      const uTrack: UniformBoneTrack = { boneName };

      if (trDef.pos.mode === 'sampled') {
        uTrack.posSamples = getDanimFloat32Slice(binary, trDef.pos.offset, fc * 3);
      } else if (trDef.pos.mode === 'constant') {
        uTrack.posConst = [
          trDef.pos.value[0],
          trDef.pos.value[1],
          trDef.pos.value[2],
        ];
      }

      if (trDef.rot.mode === 'sampled') {
        uTrack.rotSamples = getDanimFloat32Slice(binary, trDef.rot.offset, fc * 4);
      } else if (trDef.rot.mode === 'constant') {
        uTrack.rotConst = [
          trDef.rot.value[0],
          trDef.rot.value[1],
          trDef.rot.value[2],
          trDef.rot.value[3],
        ];
      }

      if (trDef.scale.mode === 'sampled') {
        uTrack.scaleSamples = getDanimFloat32Slice(
          binary,
          trDef.scale.offset,
          fc * 3,
        );
      } else if (trDef.scale.mode === 'constant') {
        uTrack.scaleConst = [
          trDef.scale.value[0],
          trDef.scale.value[1],
          trDef.scale.value[2],
        ];
      }

      uniformTracks.push(uTrack);
    }

    const uniformRootPos = doc.rootMotion.posBuffer
      ? getDanimFloat32Slice(
          binary,
          doc.rootMotion.posBuffer.offset,
          doc.rootMotion.posBuffer.count * 3,
        )
      : null;

    const uniformRootRot = doc.rootMotion.rotBuffer
      ? getDanimFloat32Slice(
          binary,
          doc.rootMotion.rotBuffer.offset,
          doc.rootMotion.rotBuffer.count * 4,
        )
      : null;

    return new DojoAnimClip(doc.name, doc.duration, [], {
      loop: doc.loop,
      hasRootMotion: doc.rootMotion.enabled,
      sampleRate: doc.sampleRate,
      frameCount: doc.frameCount,
      danim: asset,
      uniformTracks,
      uniformRootPos,
      uniformRootRot,
      assetPath,
    });
  }

  /**
   * Converts a standard THREE.AnimationClip (from GLTFLoader or pure GLB parser) into a DojoAnimClip.
   */
  public static fromThreeClip(
    threeClip: ThreeAnimationClipLike,
    options?: {
      loop?: boolean;
      hasRootMotion?: boolean;
      rootBoneName?: string;
    },
  ): DojoAnimClip {
    const map = new Map<string, BoneKeyframeTrack>();

    for (const track of threeClip.tracks) {
      const dotIdx = track.name.lastIndexOf('.');
      if (dotIdx === -1) continue;
      const targetPath = track.name.slice(0, dotIdx);
      const prop = track.name.slice(dotIdx + 1);
      const slashIdx = targetPath.lastIndexOf('/');
      const boneName =
        slashIdx >= 0 ? targetPath.slice(slashIdx + 1) : targetPath;

      let entry = map.get(boneName);
      if (!entry) {
        entry = { boneName };
        map.set(boneName, entry);
      }

      const times =
        track.times instanceof Float32Array
          ? track.times
          : new Float32Array(track.times);
      const values =
        track.values instanceof Float32Array
          ? track.values
          : new Float32Array(track.values);

      if (prop === 'position') {
        entry.posTimes = times;
        entry.posValues = values;
      } else if (prop === 'quaternion') {
        entry.rotTimes = times;
        entry.rotValues = values;
      } else if (prop === 'scale') {
        entry.scaleTimes = times;
        entry.scaleValues = values;
      }
    }

    let hasRM = options?.hasRootMotion;
    if (hasRM === undefined) {
      const rootName = options?.rootBoneName ?? 'root';
      const rootTrack =
        map.get(rootName) ??
        Array.from(map.values()).find(
          (t) => t.boneName.toLowerCase() === 'root',
        );
      hasRM = false;
      if (rootTrack?.posValues && rootTrack.posValues.length >= 6) {
        const x0 = rootTrack.posValues[0];
        const y0 = rootTrack.posValues[1];
        const z0 = rootTrack.posValues[2];
        for (let i = 3; i < rootTrack.posValues.length; i += 3) {
          const dx = rootTrack.posValues[i] - x0;
          const dy = rootTrack.posValues[i + 1] - y0;
          const dz = rootTrack.posValues[i + 2] - z0;
          if (dx * dx + dy * dy + dz * dz > 0.0025) {
            hasRM = true;
            break;
          }
        }
      }
    }

    return new DojoAnimClip(
      threeClip.name || 'UnnamedClip',
      threeClip.duration,
      Array.from(map.values()),
      { loop: options?.loop ?? true, hasRootMotion: hasRM },
    );
  }
}
