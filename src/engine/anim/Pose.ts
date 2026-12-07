import {
  AnimQuat,
  AnimVec3,
  Mat4FromArrayLike,
  QuatLike,
  Vec3Like,
  composeMat4Into,
  multiplyMat4Into,
} from './AnimMath';
import { DojoSkeleton } from './Skeleton';

const _quatA = new AnimQuat();
const _quatB = new AnimQuat();
const _quatRef = new AnimQuat();

export interface SkinnedMeshTargetLike {
  skeleton: {
    bones: ReadonlyArray<
      | {
          position: { set(x: number, y: number, z: number): unknown };
          quaternion: {
            set(x: number, y: number, z: number, w: number): unknown;
          };
          scale: { set(x: number, y: number, z: number): unknown };
        }
      | undefined
    >;
  };
}

/**
 * Character-space delta transform extracted from the root bone over [t0, t1].
 */
export class RootMotionDelta {
  public readonly deltaPos = new AnimVec3();
  public readonly deltaRot = new AnimQuat();

  public reset(): void {
    this.deltaPos.set(0, 0, 0);
    this.deltaRot.identity();
  }

  public copyFrom(other: RootMotionDelta): void {
    this.deltaPos.copy(other.deltaPos);
    this.deltaRot.copy(other.deltaRot);
  }

  public static blend(
    out: RootMotionDelta,
    a: RootMotionDelta,
    b: RootMotionDelta,
    alpha: number,
  ): void {
    out.deltaPos.lerpVectors(a.deltaPos, b.deltaPos, alpha);
    _quatA.copy(a.deltaRot);
    _quatB.copy(b.deltaRot);
    if (_quatA.dot(_quatB) < 0) {
      _quatB.set(-_quatB.x, -_quatB.y, -_quatB.z, -_quatB.w);
    }
    out.deltaRot.slerpQuaternions(_quatA, _quatB, alpha);
  }
}

/**
 * Explicit flat-typed-array Pose buffer (analogous to UE FCompactPose + ComponentSpace).
 * Zero allocations during per-frame evaluation, blending, IK, and skinning upload.
 */
export class Pose {
  public readonly boneCount: number;
  public readonly localPos: Float32Array;
  public readonly localRot: Float32Array;
  public readonly localScale: Float32Array;
  public readonly componentMatrices: Float32Array;
  public readonly rootMotionDelta = new RootMotionDelta();

  constructor(boneCount: number) {
    this.boneCount = boneCount;
    this.localPos = new Float32Array(boneCount * 3);
    this.localRot = new Float32Array(boneCount * 4);
    this.localScale = new Float32Array(boneCount * 3);
    this.componentMatrices = new Float32Array(boneCount * 16);

    for (let i = 0; i < boneCount; i++) {
      this.localRot[i * 4 + 3] = 1;
      this.localScale[i * 3 + 0] = 1;
      this.localScale[i * 3 + 1] = 1;
      this.localScale[i * 3 + 2] = 1;
      this.componentMatrices[i * 16 + 0] = 1;
      this.componentMatrices[i * 16 + 5] = 1;
      this.componentMatrices[i * 16 + 10] = 1;
      this.componentMatrices[i * 16 + 15] = 1;
    }
  }

  public resetToBindPose(skeleton: DojoSkeleton): void {
    const bones = skeleton.bones;
    for (let i = 0; i < this.boneCount; i++) {
      const b = bones[i];
      const i3 = i * 3;
      const i4 = i * 4;
      this.localPos[i3] = b.bindPos.x;
      this.localPos[i3 + 1] = b.bindPos.y;
      this.localPos[i3 + 2] = b.bindPos.z;

      this.localRot[i4] = b.bindRot.x;
      this.localRot[i4 + 1] = b.bindRot.y;
      this.localRot[i4 + 2] = b.bindRot.z;
      this.localRot[i4 + 3] = b.bindRot.w;

      this.localScale[i3] = b.bindScale.x;
      this.localScale[i3 + 1] = b.bindScale.y;
      this.localScale[i3 + 2] = b.bindScale.z;
    }
    this.rootMotionDelta.reset();
  }

  public copyFrom(other: Pose): void {
    this.localPos.set(other.localPos);
    this.localRot.set(other.localRot);
    this.localScale.set(other.localScale);
    this.componentMatrices.set(other.componentMatrices);
    this.rootMotionDelta.copyFrom(other.rootMotionDelta);
  }

  public getLocalPos<T extends Vec3Like>(boneIdx: number, out: T): T {
    const i3 = boneIdx * 3;
    out.x = this.localPos[i3];
    out.y = this.localPos[i3 + 1];
    out.z = this.localPos[i3 + 2];
    return out;
  }

  public setLocalPos(boneIdx: number, v: Readonly<Vec3Like>): void {
    const i3 = boneIdx * 3;
    this.localPos[i3] = v.x;
    this.localPos[i3 + 1] = v.y;
    this.localPos[i3 + 2] = v.z;
  }

  public getLocalRot<T extends QuatLike>(boneIdx: number, out: T): T {
    const i4 = boneIdx * 4;
    out.x = this.localRot[i4];
    out.y = this.localRot[i4 + 1];
    out.z = this.localRot[i4 + 2];
    out.w = this.localRot[i4 + 3];
    return out;
  }

  public setLocalRot(boneIdx: number, q: Readonly<QuatLike>): void {
    const i4 = boneIdx * 4;
    this.localRot[i4] = q.x;
    this.localRot[i4 + 1] = q.y;
    this.localRot[i4 + 2] = q.z;
    this.localRot[i4 + 3] = q.w;
  }

  public getComponentMatrix<T extends Mat4FromArrayLike>(
    boneIdx: number,
    out: T,
  ): T {
    return out.fromArray(this.componentMatrices, boneIdx * 16);
  }

  public getComponentPosition<T extends Vec3Like>(boneIdx: number, out: T): T {
    const offset = boneIdx * 16;
    out.x = this.componentMatrices[offset + 12];
    out.y = this.componentMatrices[offset + 13];
    out.z = this.componentMatrices[offset + 14];
    return out;
  }

  /**
   * Forward kinematics: LocalPose -> ComponentSpace (character root space).
   * Relies on DojoSkeleton's topological ordering (parentIndex < i).
   */
  public computeComponentSpace(skeleton: DojoSkeleton, startBone = 0): void {
    const bones = skeleton.bones;
    const comp = this.componentMatrices;
    for (let i = startBone; i < this.boneCount; i++) {
      const i3 = i * 3;
      const i4 = i * 4;
      const i16 = i * 16;

      composeMat4Into(
        this.localPos[i3],
        this.localPos[i3 + 1],
        this.localPos[i3 + 2],
        this.localRot[i4],
        this.localRot[i4 + 1],
        this.localRot[i4 + 2],
        this.localRot[i4 + 3],
        this.localScale[i3],
        this.localScale[i3 + 1],
        this.localScale[i3 + 2],
        comp,
        i16,
      );

      const parentIdx = bones[i].parentIndex;
      if (parentIdx >= 0) {
        multiplyMat4Into(comp, parentIdx * 16, comp, i16, comp, i16);
      }
    }
  }

  /**
   * Uploads final local pose transforms to THREE.SkinnedMesh bones so GPU skinning
   * and any socket child attachments stay synchronized.
   */
  public applyToSkinnedMesh(
    skinnedMesh: SkinnedMeshTargetLike,
    skeleton: DojoSkeleton,
  ): void {
    const threeBones = skinnedMesh.skeleton.bones;
    const map = skeleton.threeBoneIndices;
    for (let i = 0; i < this.boneCount; i++) {
      const tb = threeBones[map[i]];
      if (!tb) continue;
      const i3 = i * 3;
      const i4 = i * 4;
      tb.position.set(
        this.localPos[i3],
        this.localPos[i3 + 1],
        this.localPos[i3 + 2],
      );
      tb.quaternion.set(
        this.localRot[i4],
        this.localRot[i4 + 1],
        this.localRot[i4 + 2],
        this.localRot[i4 + 3],
      );
      tb.scale.set(
        this.localScale[i3],
        this.localScale[i3 + 1],
        this.localScale[i3 + 2],
      );
    }
  }

  /**
   * Blends two poses (including their RootMotionDelta) using shortest-arc slerp.
   */
  public static blend(out: Pose, a: Pose, b: Pose, alpha: number): void {
    const t = Math.max(0, Math.min(1, alpha));
    if (t <= 0) {
      if (out !== a) out.copyFrom(a);
      return;
    }
    if (t >= 1) {
      if (out !== b) out.copyFrom(b);
      return;
    }

    const invT = 1 - t;
    const count = out.boneCount;

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const i4 = i * 4;

      out.localPos[i3] = a.localPos[i3] * invT + b.localPos[i3] * t;
      out.localPos[i3 + 1] = a.localPos[i3 + 1] * invT + b.localPos[i3 + 1] * t;
      out.localPos[i3 + 2] = a.localPos[i3 + 2] * invT + b.localPos[i3 + 2] * t;

      out.localScale[i3] = a.localScale[i3] * invT + b.localScale[i3] * t;
      out.localScale[i3 + 1] =
        a.localScale[i3 + 1] * invT + b.localScale[i3 + 1] * t;
      out.localScale[i3 + 2] =
        a.localScale[i3 + 2] * invT + b.localScale[i3 + 2] * t;

      _quatA.set(
        a.localRot[i4],
        a.localRot[i4 + 1],
        a.localRot[i4 + 2],
        a.localRot[i4 + 3],
      );
      _quatB.set(
        b.localRot[i4],
        b.localRot[i4 + 1],
        b.localRot[i4 + 2],
        b.localRot[i4 + 3],
      );
      if (_quatA.dot(_quatB) < 0) {
        _quatB.set(-_quatB.x, -_quatB.y, -_quatB.z, -_quatB.w);
      }
      _quatA.slerp(_quatB, t);
      out.localRot[i4] = _quatA.x;
      out.localRot[i4 + 1] = _quatA.y;
      out.localRot[i4 + 2] = _quatA.z;
      out.localRot[i4 + 3] = _quatA.w;
    }

    RootMotionDelta.blend(
      out.rootMotionDelta,
      a.rootMotionDelta,
      b.rootMotionDelta,
      t,
    );
  }

  /**
   * Applies local-space additive delta (additive - refPose) onto base pose.
   */
  public static applyAdditive(
    out: Pose,
    base: Pose,
    additive: Pose,
    refPose: Pose,
    weight: number,
  ): void {
    if (weight <= 0) {
      if (out !== base) out.copyFrom(base);
      return;
    }
    const count = out.boneCount;
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const i4 = i * 4;

      out.localPos[i3] =
        base.localPos[i3] +
        (additive.localPos[i3] - refPose.localPos[i3]) * weight;
      out.localPos[i3 + 1] =
        base.localPos[i3 + 1] +
        (additive.localPos[i3 + 1] - refPose.localPos[i3 + 1]) * weight;
      out.localPos[i3 + 2] =
        base.localPos[i3 + 2] +
        (additive.localPos[i3 + 2] - refPose.localPos[i3 + 2]) * weight;

      _quatA.set(
        base.localRot[i4],
        base.localRot[i4 + 1],
        base.localRot[i4 + 2],
        base.localRot[i4 + 3],
      );
      _quatB.set(
        additive.localRot[i4],
        additive.localRot[i4 + 1],
        additive.localRot[i4 + 2],
        additive.localRot[i4 + 3],
      );
      _quatRef
        .set(
          refPose.localRot[i4],
          refPose.localRot[i4 + 1],
          refPose.localRot[i4 + 2],
          refPose.localRot[i4 + 3],
        )
        .invert();

      // delta = additive * inv(ref)
      _quatB.multiply(_quatRef);
      _quatRef.identity().slerp(_quatB, weight);
      _quatA.multiply(_quatRef).normalize();

      out.localRot[i4] = _quatA.x;
      out.localRot[i4 + 1] = _quatA.y;
      out.localRot[i4 + 2] = _quatA.z;
      out.localRot[i4 + 3] = _quatA.w;
    }
  }
}
