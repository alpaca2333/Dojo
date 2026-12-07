import {
  AnimQuat,
  AnimVec3,
  QuatLike,
  Vec3Like,
  createIdentityMat4,
} from './AnimMath';

export type BoneRetargetingMode = 'Animation' | 'Skeleton' | 'AnimationScaled';

export interface SkeletonSidecarMeta {
  retargetingModes?: Record<string, BoneRetargetingMode>;
  rootBoneName?: string;
  pelvisBoneName?: string;
}

export interface BoneDef {
  index: number;
  name: string;
  parentIndex: number;
  bindPos: AnimVec3;
  bindRot: AnimQuat;
  bindScale: AnimVec3;
  /** Column-major 4x4 inverse bind matrix (16 floats). */
  inverseBindMatrix: Float32Array;
  retargetingMode: BoneRetargetingMode;
}

export interface ThreeBoneLike {
  name: string;
  parent: unknown;
  position: Readonly<Vec3Like>;
  quaternion: Readonly<QuatLike>;
  scale: Readonly<Vec3Like>;
}

export interface ThreeSkinnedMeshLike {
  skeleton: {
    bones: ReadonlyArray<ThreeBoneLike>;
    boneInverses: ReadonlyArray<{ elements: ArrayLike<number> } | undefined>;
  };
}

export class DojoSkeleton {
  public readonly bones: BoneDef[];
  public readonly boneIndexByName: Map<string, number>;
  public readonly rootBoneIndex: number;
  public readonly pelvisBoneIndex: number;
  /** Maps DojoSkeleton bone index -> index inside THREE.Skeleton.bones */
  public readonly threeBoneIndices: Int32Array;

  constructor(
    bones: BoneDef[],
    threeBoneIndices: Int32Array,
    rootBoneIndex = 0,
    pelvisBoneIndex = -1,
  ) {
    this.bones = bones;
    this.threeBoneIndices = threeBoneIndices;
    this.boneIndexByName = new Map();
    for (let i = 0; i < bones.length; i++) {
      this.boneIndexByName.set(bones[i].name, i);
    }
    this.rootBoneIndex = rootBoneIndex;
    this.pelvisBoneIndex = pelvisBoneIndex;
  }

  public get boneCount(): number {
    return this.bones.length;
  }

  public findBoneIndex(name: string): number {
    return this.boneIndexByName.get(name) ?? -1;
  }

  /**
   * Builds an explicit topologically-sorted DojoSkeleton from a THREE.SkinnedMesh
   * (works identically for UE GLTFExporter .glb assets and procedural rigs).
   */
  public static fromThreeSkinnedMesh(
    skinnedMesh: ThreeSkinnedMeshLike,
    meta?: SkeletonSidecarMeta,
  ): DojoSkeleton {
    const threeSkeleton = skinnedMesh.skeleton;
    const srcBones = threeSkeleton.bones;
    const srcBoneSet = new Set<unknown>(srcBones);
    const srcIndexMap = new Map<unknown, number>();
    srcBones.forEach((b, idx) => srcIndexMap.set(b, idx));

    // Topological sort so parentIndex < index is always guaranteed for single-pass FK
    const orderedSrcIndices: number[] = [];
    const visited = new Set<number>();

    const visit = (srcIdx: number) => {
      if (visited.has(srcIdx)) return;
      const bone = srcBones[srcIdx];
      if (bone.parent && srcBoneSet.has(bone.parent)) {
        const pSrcIdx = srcIndexMap.get(bone.parent)!;
        visit(pSrcIdx);
      }
      visited.add(srcIdx);
      orderedSrcIndices.push(srcIdx);
    };

    for (let i = 0; i < srcBones.length; i++) {
      visit(i);
    }

    const srcToDojoIdx = new Map<number, number>();
    orderedSrcIndices.forEach((srcIdx, dojoIdx) => {
      srcToDojoIdx.set(srcIdx, dojoIdx);
    });

    const bones: BoneDef[] = [];
    const threeBoneIndices = new Int32Array(orderedSrcIndices.length);

    let rootBoneIndex = 0;
    let pelvisBoneIndex = -1;

    for (let dojoIdx = 0; dojoIdx < orderedSrcIndices.length; dojoIdx++) {
      const srcIdx = orderedSrcIndices[dojoIdx];
      threeBoneIndices[dojoIdx] = srcIdx;
      const bone = srcBones[srcIdx];

      let parentIndex = -1;
      if (bone.parent && srcBoneSet.has(bone.parent)) {
        const pSrcIdx = srcIndexMap.get(bone.parent)!;
        parentIndex = srcToDojoIdx.get(pSrcIdx) ?? -1;
      }

      const lower = bone.name.toLowerCase();
      if (
        (meta?.rootBoneName && bone.name === meta.rootBoneName) ||
        lower === 'root'
      ) {
        rootBoneIndex = dojoIdx;
      }
      if (
        (meta?.pelvisBoneName && bone.name === meta.pelvisBoneName) ||
        lower === 'pelvis' ||
        lower === 'hips'
      ) {
        pelvisBoneIndex = dojoIdx;
      }

      let defaultMode: BoneRetargetingMode = 'Animation';
      if (meta?.retargetingModes?.[bone.name]) {
        defaultMode = meta.retargetingModes[bone.name];
      } else if (dojoIdx === rootBoneIndex || lower.startsWith('ik_')) {
        defaultMode = 'Animation';
      } else if (dojoIdx === pelvisBoneIndex) {
        defaultMode = 'AnimationScaled';
      } else if (meta?.retargetingModes) {
        // When sidecar is provided, default remaining limb bones to UE's Skeleton mode
        defaultMode = 'Skeleton';
      }

      const srcInv = threeSkeleton.boneInverses[srcIdx];
      const invBind = srcInv
        ? new Float32Array(srcInv.elements)
        : createIdentityMat4();

      bones.push({
        index: dojoIdx,
        name: bone.name,
        parentIndex,
        bindPos: new AnimVec3(
          bone.position.x,
          bone.position.y,
          bone.position.z,
        ),
        bindRot: new AnimQuat(
          bone.quaternion.x,
          bone.quaternion.y,
          bone.quaternion.z,
          bone.quaternion.w,
        ),
        bindScale: new AnimVec3(bone.scale.x, bone.scale.y, bone.scale.z),
        inverseBindMatrix: invBind,
        retargetingMode: defaultMode,
      });
    }

    if (pelvisBoneIndex === -1 && bones.length > 1) {
      const firstChild = bones.find((b) => b.parentIndex === rootBoneIndex);
      if (firstChild) pelvisBoneIndex = firstChild.index;
    }

    return new DojoSkeleton(
      bones,
      threeBoneIndices,
      rootBoneIndex,
      pelvisBoneIndex,
    );
  }
}
