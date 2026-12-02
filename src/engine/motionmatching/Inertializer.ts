import * as THREE from 'three';
import { Pose } from '../anim/Pose';

const _qPrev = new THREE.Quaternion();
const _qPrev2 = new THREE.Quaternion();
const _qTarget = new THREE.Quaternion();
const _qTargetInv = new THREE.Quaternion();
const _qDelta = new THREE.Quaternion();
const _qDeltaPrev = new THREE.Quaternion();
const _qOffset = new THREE.Quaternion();
const _axis = new THREE.Vector3();
const _vDiff = new THREE.Vector3();
const _vPrevDiff = new THREE.Vector3();

/**
 * Evaluates a C2-continuous quintic inertialization polynomial from (x0, v0) to (0, 0, 0)
 * over duration t1. Based on David Bollo's GDC 2018 Inertialization algorithm (used in UE5).
 */
function evaluateInertialScalar(
  x0: number,
  v0: number,
  t: number,
  duration: number,
): number {
  if (duration <= 1e-5 || t >= duration || Math.abs(x0) < 1e-6) {
    return 0;
  }

  // Clamp effective duration if velocity is moving toward 0 fast enough to overshoot
  let t1 = duration;
  if (x0 * v0 < 0) {
    const maxNoOvershootT = -5 * (x0 / v0);
    if (maxNoOvershootT < t1) {
      t1 = Math.max(1e-4, maxNoOvershootT);
    }
  }
  if (t >= t1) return 0;

  // Compute clamped initial acceleration a0 so curve stays monotonic
  let a0 = (-8 * v0 * t1 - 20 * x0) / (t1 * t1);
  if (x0 > 0 && a0 > 0) a0 = 0;
  if (x0 < 0 && a0 < 0) a0 = 0;

  const t1_2 = t1 * t1;
  const t1_3 = t1_2 * t1;
  const t1_4 = t1_3 * t1;
  const t1_5 = t1_4 * t1;

  const A = -(a0 * t1_2 + 6 * v0 * t1 + 12 * x0) / (2 * t1_5);
  const B = (3 * a0 * t1_2 + 16 * v0 * t1 + 30 * x0) / (2 * t1_4);
  const C = -(3 * a0 * t1_2 + 12 * v0 * t1 + 20 * x0) / (2 * t1_3);

  const t2 = t * t;
  const t3 = t2 * t;
  const t4 = t3 * t;
  const t5 = t4 * t;

  return A * t5 + B * t4 + C * t3 + 0.5 * a0 * t2 + v0 * t + x0;
}

/**
 * Zero-GC Pose Inertializer + Crossfade BlendStack comparator.
 * Supports seamless chained pose jumps (UE5 Inertialization node equivalent)
 * as well as standard Crossfade blending for side-by-side comparison in Dojo.
 */
export class PoseInertializer {
  public readonly boneCount: number;

  // History of last two final output poses for velocity estimation
  private readonly prevPose: Pose;
  private readonly prev2Pose: Pose;
  private prevDt = 1 / 60;
  private historyCount = 0;

  // Inertialization per-bone residuals captured on transition
  private readonly posX0: Float32Array;
  private readonly posV0: Float32Array;
  private readonly posAxis: Float32Array; // unit direction of position offset (boneCount * 3)

  private readonly rotAngle0: Float32Array;
  private readonly rotVel0: Float32Array;
  private readonly rotAxis: Float32Array; // rotation axis (boneCount * 3)

  // Crossfade snapshot pose
  private readonly crossfadeSourcePose: Pose;

  private activeMode: 'none' | 'inertialization' | 'crossfade' = 'none';
  private elapsed = 0;
  private duration = 0.2;

  constructor(boneCount: number) {
    this.boneCount = boneCount;
    this.prevPose = new Pose(boneCount);
    this.prev2Pose = new Pose(boneCount);
    this.crossfadeSourcePose = new Pose(boneCount);

    this.posX0 = new Float32Array(boneCount);
    this.posV0 = new Float32Array(boneCount);
    this.posAxis = new Float32Array(boneCount * 3);

    this.rotAngle0 = new Float32Array(boneCount);
    this.rotVel0 = new Float32Array(boneCount);
    this.rotAxis = new Float32Array(boneCount * 3);
  }

  public reset(): void {
    this.activeMode = 'none';
    this.elapsed = 0;
    this.historyCount = 0;
  }

  public get isBlending(): boolean {
    return this.activeMode !== 'none' && this.elapsed < this.duration;
  }

  public get remainingTime(): number {
    return this.isBlending ? Math.max(0, this.duration - this.elapsed) : 0;
  }

  /**
   * Triggers a smooth transition from the last output pose toward `newTargetPose`.
   */
  public triggerTransition(
    newTargetPose: Pose,
    blendTime: number,
    useInertialization: boolean,
  ): void {
    if (blendTime <= 1e-4 || this.historyCount === 0) {
      this.activeMode = 'none';
      return;
    }

    this.duration = Math.max(0.02, blendTime);
    this.elapsed = 0;

    if (!useInertialization) {
      this.crossfadeSourcePose.copyFrom(this.prevPose);
      this.activeMode = 'crossfade';
      return;
    }

    this.activeMode = 'inertialization';
    const invDt = this.historyCount >= 2 ? 1 / Math.max(this.prevDt, 1e-4) : 0;

    for (let i = 0; i < this.boneCount; i++) {
      const i3 = i * 3;
      const i4 = i * 4;

      // 1) Position residual along unit offset direction
      _vDiff.set(
        this.prevPose.localPos[i3] - newTargetPose.localPos[i3],
        this.prevPose.localPos[i3 + 1] - newTargetPose.localPos[i3 + 1],
        this.prevPose.localPos[i3 + 2] - newTargetPose.localPos[i3 + 2],
      );
      const x0 = _vDiff.length();
      this.posX0[i] = x0;
      if (x0 > 1e-5) {
        const invX = 1 / x0;
        const ax = _vDiff.x * invX;
        const ay = _vDiff.y * invX;
        const az = _vDiff.z * invX;
        this.posAxis[i3] = ax;
        this.posAxis[i3 + 1] = ay;
        this.posAxis[i3 + 2] = az;

        if (invDt > 0) {
          _vPrevDiff.set(
            this.prev2Pose.localPos[i3] - newTargetPose.localPos[i3],
            this.prev2Pose.localPos[i3 + 1] - newTargetPose.localPos[i3 + 1],
            this.prev2Pose.localPos[i3 + 2] - newTargetPose.localPos[i3 + 2],
          );
          const xPrev = _vPrevDiff.x * ax + _vPrevDiff.y * ay + _vPrevDiff.z * az;
          this.posV0[i] = (x0 - xPrev) * invDt;
        } else {
          this.posV0[i] = 0;
        }
      } else {
        this.posV0[i] = 0;
      }

      // 2) Rotation residual: qDelta = qPrev * inv(qTarget)
      _qPrev.set(
        this.prevPose.localRot[i4],
        this.prevPose.localRot[i4 + 1],
        this.prevPose.localRot[i4 + 2],
        this.prevPose.localRot[i4 + 3],
      );
      _qTarget.set(
        newTargetPose.localRot[i4],
        newTargetPose.localRot[i4 + 1],
        newTargetPose.localRot[i4 + 2],
        newTargetPose.localRot[i4 + 3],
      );
      _qTargetInv.copy(_qTarget).invert();
      _qDelta.multiplyQuaternions(_qPrev, _qTargetInv).normalize();
      if (_qDelta.w < 0) {
        _qDelta.set(-_qDelta.x, -_qDelta.y, -_qDelta.z, -_qDelta.w);
      }

      const sinHalf = Math.hypot(_qDelta.x, _qDelta.y, _qDelta.z);
      const angle0 = 2 * Math.atan2(sinHalf, _qDelta.w);
      this.rotAngle0[i] = angle0;

      if (sinHalf > 1e-5 && angle0 > 1e-5) {
        const invS = 1 / sinHalf;
        const rx = _qDelta.x * invS;
        const ry = _qDelta.y * invS;
        const rz = _qDelta.z * invS;
        this.rotAxis[i3] = rx;
        this.rotAxis[i3 + 1] = ry;
        this.rotAxis[i3 + 2] = rz;

        if (invDt > 0) {
          _qPrev2.set(
            this.prev2Pose.localRot[i4],
            this.prev2Pose.localRot[i4 + 1],
            this.prev2Pose.localRot[i4 + 2],
            this.prev2Pose.localRot[i4 + 3],
          );
          _qDeltaPrev.multiplyQuaternions(_qPrev2, _qTargetInv).normalize();
          if (_qDeltaPrev.w < 0) {
            _qDeltaPrev.set(
              -_qDeltaPrev.x,
              -_qDeltaPrev.y,
              -_qDeltaPrev.z,
              -_qDeltaPrev.w,
            );
          }
          const projSin =
            _qDeltaPrev.x * rx + _qDeltaPrev.y * ry + _qDeltaPrev.z * rz;
          const prevAngle = 2 * Math.atan2(projSin, _qDeltaPrev.w);
          this.rotVel0[i] = (angle0 - prevAngle) * invDt;
        } else {
          this.rotVel0[i] = 0;
        }
      } else {
        this.rotVel0[i] = 0;
      }
    }
  }

  /**
   * Applies active inertialization / crossfade onto `inOutPose`, then archives
   * the resulting pose for future velocity calculations.
   */
  public applyAndRecord(dt: number, inOutPose: Pose): void {
    if (this.activeMode !== 'none' && dt >= 0) {
      this.elapsed += dt;
      if (this.elapsed >= this.duration) {
        this.activeMode = 'none';
      } else if (this.activeMode === 'crossfade') {
        const u = this.elapsed / this.duration;
        const smooth = u * u * (3 - 2 * u);
        Pose.blend(inOutPose, this.crossfadeSourcePose, inOutPose, smooth);
      } else if (this.activeMode === 'inertialization') {
        const t = this.elapsed;
        const dur = this.duration;

        for (let i = 0; i < this.boneCount; i++) {
          const i3 = i * 3;
          const i4 = i * 4;

          const x0 = this.posX0[i];
          if (x0 > 1e-5) {
            const mag = evaluateInertialScalar(x0, this.posV0[i], t, dur);
            inOutPose.localPos[i3] += this.posAxis[i3] * mag;
            inOutPose.localPos[i3 + 1] += this.posAxis[i3 + 1] * mag;
            inOutPose.localPos[i3 + 2] += this.posAxis[i3 + 2] * mag;
          }

          const a0 = this.rotAngle0[i];
          if (a0 > 1e-5) {
            const ang = evaluateInertialScalar(a0, this.rotVel0[i], t, dur);
            if (Math.abs(ang) > 1e-5) {
              _axis.set(
                this.rotAxis[i3],
                this.rotAxis[i3 + 1],
                this.rotAxis[i3 + 2],
              );
              _qOffset.setFromAxisAngle(_axis, ang);
              _qTarget.set(
                inOutPose.localRot[i4],
                inOutPose.localRot[i4 + 1],
                inOutPose.localRot[i4 + 2],
                inOutPose.localRot[i4 + 3],
              );
              _qTarget.premultiply(_qOffset).normalize();
              inOutPose.localRot[i4] = _qTarget.x;
              inOutPose.localRot[i4 + 1] = _qTarget.y;
              inOutPose.localRot[i4 + 2] = _qTarget.z;
              inOutPose.localRot[i4 + 3] = _qTarget.w;
            }
          }
        }
      }
    }

    // Archive output poses for finite-difference velocity on future transitions
    if (dt > 1e-5 || this.historyCount === 0) {
      if (this.historyCount >= 1) {
        this.prev2Pose.copyFrom(this.prevPose);
      }
      this.prevPose.copyFrom(inOutPose);
      if (dt > 1e-5) {
        this.prevDt = dt;
      }
      this.historyCount = Math.min(2, this.historyCount + 1);
    }
  }
}
