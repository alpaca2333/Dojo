import * as THREE from 'three';
import { DojoSkeleton } from '../anim/Skeleton';
import { Pose } from '../anim/Pose';

interface PoseHistoryFrame {
  time: number;
  rootWorldPos: THREE.Vector3;
  rootWorldQuat: THREE.Quaternion;
  /** Component-space bone positions: boneCount * 3 */
  compPositions: Float32Array;
  /** Component-space bone rotations: boneCount * 4 */
  compRotations: Float32Array;
}

const _mat = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _q0 = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
const _w0 = new THREE.Vector3();
const _w1 = new THREE.Vector3();
const _invRoot = new THREE.Quaternion();

/**
 * Tracks recently evaluated component-space bone transforms and selected pose indices.
 * Direct equivalent of UE 5.8 FPoseSearchHistory + FPoseIndicesHistory.
 */
export class PoseHistory {
  private readonly maxFrames: number;
  private readonly boneCount: number;
  private readonly frames: PoseHistoryFrame[] = [];
  private clock = 0;

  /** Map from poseIdx -> elapsed seconds since that pose was selected */
  public readonly poseIndicesHistory = new Map<number, number>();

  constructor(boneCount: number, maxFrames = 16) {
    this.boneCount = boneCount;
    this.maxFrames = Math.max(2, maxFrames);
  }

  public reset(): void {
    this.frames.length = 0;
    this.poseIndicesHistory.clear();
    this.clock = 0;
  }

  /**
   * Records a snapshot of the character's evaluated pose after FK component matrices are up to date.
   */
  public recordPose(
    dt: number,
    pose: Pose,
    skeleton: DojoSkeleton,
    rootWorldPos: THREE.Vector3,
    rootWorldQuat: THREE.Quaternion,
  ): void {
    this.clock += Math.max(0, dt);

    let frame: PoseHistoryFrame;
    if (this.frames.length < this.maxFrames) {
      frame = {
        time: this.clock,
        rootWorldPos: rootWorldPos.clone(),
        rootWorldQuat: rootWorldQuat.clone().normalize(),
        compPositions: new Float32Array(this.boneCount * 3),
        compRotations: new Float32Array(this.boneCount * 4),
      };
      this.frames.push(frame);
    } else {
      frame = this.frames.shift()!;
      frame.time = this.clock;
      frame.rootWorldPos.copy(rootWorldPos);
      frame.rootWorldQuat.copy(rootWorldQuat).normalize();
      this.frames.push(frame);
    }

    const count = Math.min(this.boneCount, skeleton.boneCount);
    for (let i = 0; i < count; i++) {
      pose.getComponentMatrix(i, _mat);
      _mat.decompose(_pos, _quat, _scale);
      const i3 = i * 3;
      const i4 = i * 4;
      frame.compPositions[i3] = _pos.x;
      frame.compPositions[i3 + 1] = _pos.y;
      frame.compPositions[i3 + 2] = _pos.z;

      frame.compRotations[i4] = _quat.x;
      frame.compRotations[i4 + 1] = _quat.y;
      frame.compRotations[i4 + 2] = _quat.z;
      frame.compRotations[i4 + 3] = _quat.w;
    }
  }

  /**
   * Advances PoseIndicesHistory timers and records a newly selected poseIdx.
   */
  public updatePoseIndicesHistory(
    dt: number,
    maxHistoryTime: number,
    selectedPoseIdx = -1,
  ): void {
    for (const [poseIdx, age] of this.poseIndicesHistory.entries()) {
      const nextAge = age + dt;
      if (nextAge >= maxHistoryTime) {
        this.poseIndicesHistory.delete(poseIdx);
      } else {
        this.poseIndicesHistory.set(poseIdx, nextAge);
      }
    }
    if (selectedPoseIdx >= 0 && maxHistoryTime > 0) {
      this.poseIndicesHistory.set(selectedPoseIdx, 0);
    }
  }

  public get hasHistory(): boolean {
    return this.frames.length > 0;
  }

  /**
   * Samples component-space bone position & rotation at timeOffset <= 0 relative to latest frame.
   */
  public getBoneComponentTransform(
    boneIdx: number,
    timeOffset: number,
    outPos: THREE.Vector3,
    outRot: THREE.Quaternion,
  ): boolean {
    const n = this.frames.length;
    if (n === 0 || boneIdx < 0 || boneIdx >= this.boneCount) {
      outPos.set(0, 0, 0);
      outRot.identity();
      return false;
    }

    const targetTime = this.frames[n - 1].time + timeOffset;
    if (n === 1 || targetTime >= this.frames[n - 1].time) {
      this.readBoneFromFrame(this.frames[n - 1], boneIdx, outPos, outRot);
      return true;
    }
    if (targetTime <= this.frames[0].time) {
      this.readBoneFromFrame(this.frames[0], boneIdx, outPos, outRot);
      return true;
    }

    let idx = n - 2;
    while (idx > 0 && this.frames[idx].time > targetTime) {
      idx--;
    }
    const f0 = this.frames[idx];
    const f1 = this.frames[idx + 1];
    const span = f1.time - f0.time;
    const alpha = span > 1e-5 ? (targetTime - f0.time) / span : 0;

    this.readBoneFromFrame(f0, boneIdx, _p0, _q0);
    this.readBoneFromFrame(f1, boneIdx, _p1, _q1);
    outPos.lerpVectors(_p0, _p1, alpha);
    if (_q0.dot(_q1) < 0) {
      _q1.set(-_q1.x, -_q1.y, -_q1.z, -_q1.w);
    }
    outRot.slerpQuaternions(_q0, _q1, alpha).normalize();
    return true;
  }

  /**
   * Estimates bone velocity in character space (or world space rotated into latest root frame).
   */
  public getBoneVelocity(
    boneIdx: number,
    useCharacterSpace: boolean,
    outVel: THREE.Vector3,
  ): boolean {
    const n = this.frames.length;
    if (n < 2 || boneIdx < 0 || boneIdx >= this.boneCount) {
      outVel.set(0, 0, 0);
      return false;
    }

    const fLatest = this.frames[n - 1];
    // Find a frame ~0.03s..0.06s earlier for clean low-noise velocity estimate
    let prevIdx = n - 2;
    while (prevIdx > 0 && fLatest.time - this.frames[prevIdx].time < 0.03) {
      prevIdx--;
    }
    const fPrev = this.frames[prevIdx];
    const dt = fLatest.time - fPrev.time;
    if (dt < 1e-5) {
      outVel.set(0, 0, 0);
      return false;
    }

    this.readBoneFromFrame(fPrev, boneIdx, _p0, _q0);
    this.readBoneFromFrame(fLatest, boneIdx, _p1, _q1);

    if (useCharacterSpace) {
      outVel.subVectors(_p1, _p0).multiplyScalar(1 / dt);
    } else {
      // Transform both samples to world space, differentiate, then rotate into latest root frame
      _w0
        .copy(_p0)
        .applyQuaternion(fPrev.rootWorldQuat)
        .add(fPrev.rootWorldPos);
      _w1
        .copy(_p1)
        .applyQuaternion(fLatest.rootWorldQuat)
        .add(fLatest.rootWorldPos);
      _invRoot.copy(fLatest.rootWorldQuat).invert();
      outVel
        .subVectors(_w1, _w0)
        .multiplyScalar(1 / dt)
        .applyQuaternion(_invRoot);
    }
    return true;
  }

  private readBoneFromFrame(
    frame: PoseHistoryFrame,
    boneIdx: number,
    outPos: THREE.Vector3,
    outRot: THREE.Quaternion,
  ): void {
    const i3 = boneIdx * 3;
    const i4 = boneIdx * 4;
    outPos.set(
      frame.compPositions[i3],
      frame.compPositions[i3 + 1],
      frame.compPositions[i3 + 2],
    );
    outRot.set(
      frame.compRotations[i4],
      frame.compRotations[i4 + 1],
      frame.compRotations[i4 + 2],
      frame.compRotations[i4 + 3],
    );
  }
}
