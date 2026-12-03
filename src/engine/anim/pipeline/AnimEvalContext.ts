import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { DojoSkeleton } from '../Skeleton';
import type { DojoModelMeta } from '../../assets/ModelMeta';
import type { PhysicsWorld } from '../../physics/PhysicsWorld';
import type { AnimPlayer, EvaluatedClipSampleInfo } from '../AnimPlayer';
import type { MotionMatchingController } from '../../motionmatching/MotionMatchingController';
import type { MotionMatchingQueryContext } from '../../motionmatching/MotionMatchingTypes';
import type { FootLockRuntimeState } from './AnimBlueprintTypes';

export interface LimbChainIndices {
  pelvis: number;
  thighL: number;
  calfL: number;
  footL: number;
  ballL: number;
  thighR: number;
  calfR: number;
  footR: number;
  ballR: number;
}

export function resolveLimbChainIndices(
  skeleton: DojoSkeleton,
  meta?: DojoModelMeta,
): LimbChainIndices {
  const find = (explicit: string | undefined, candidates: string[]) => {
    if (explicit) {
      const idx = skeleton.findBoneIndex(explicit);
      if (idx >= 0) return idx;
    }
    for (const c of candidates) {
      const exact = skeleton.findBoneIndex(c);
      if (exact >= 0) return exact;
    }
    for (const b of skeleton.bones) {
      const low = b.name.toLowerCase();
      if (candidates.some((c) => low === c || low.endsWith(c))) {
        return b.index;
      }
    }
    return -1;
  };

  return {
    pelvis:
      skeleton.pelvisBoneIndex >= 0
        ? skeleton.pelvisBoneIndex
        : find(meta?.pelvisBone, ['pelvis', 'hips']),
    thighL: find(meta?.ik.leftLeg.upper, ['thigh_l', 'upleg_l', 'leftupleg']),
    calfL: find(meta?.ik.leftLeg.mid, ['calf_l', 'leg_l', 'leftleg']),
    footL: find(meta?.ik.leftLeg.end, ['foot_l', 'ankle_l', 'leftfoot']),
    ballL: find(meta?.ik.leftLeg.toe, ['ball_l', 'toe_l', 'lefttoebase']),
    thighR: find(meta?.ik.rightLeg.upper, ['thigh_r', 'upleg_r', 'rightupleg']),
    calfR: find(meta?.ik.rightLeg.mid, ['calf_r', 'leg_r', 'rightleg']),
    footR: find(meta?.ik.rightLeg.end, ['foot_r', 'ankle_r', 'rightfoot']),
    ballR: find(meta?.ik.rightLeg.toe, ['ball_r', 'toe_r', 'righttoebase']),
  };
}

/**
 * Reusable zero-GC foot IK target channel shared across post-physics pipeline stages:
 * FootLockNode -> GroundFootIKNode -> LegIKSolverNode.
 */
export class FootIKTarget {
  public hasTarget = false;
  public readonly targetWorldPos = new THREE.Vector3();
  public readonly targetCompPos = new THREE.Vector3();
  public hasTargetRotation = false;
  public readonly targetWorldQuat = new THREE.Quaternion();
  public readonly targetCompQuat = new THREE.Quaternion();

  // Terrain ground probe state written by GroundFootIKNode
  public hasGroundHit = false;
  public groundHitY = 0;
  public groundDeltaY = 0;
  public readonly groundNormalWorld = new THREE.Vector3(0, 1, 0);
  public readonly groundNormalComp = new THREE.Vector3(0, 1, 0);
  public alignNormal = false;

  // Blending & diagnostics
  public ikWeight = 0;
  public lockAlpha = 0;
  public lockState: FootLockRuntimeState = 'free';
  public contactValue = 0;
  public usedCurve = false;
  public offsetDistance = 0;

  // Scratch/debug snapshots in world space
  public readonly fkFootWorldPos = new THREE.Vector3();
  public readonly fkPivotWorldPos = new THREE.Vector3();
  public readonly lockAnchorWorldPos = new THREE.Vector3();

  public resetFrame(): void {
    this.hasTarget = false;
    this.hasTargetRotation = false;
    this.hasGroundHit = false;
    this.groundHitY = 0;
    this.groundDeltaY = 0;
    this.groundNormalWorld.set(0, 1, 0);
    this.groundNormalComp.set(0, 1, 0);
    this.alignNormal = false;
    this.ikWeight = 0;
    this.lockAlpha = 0;
    this.lockState = 'free';
    this.contactValue = 0;
    this.usedCurve = false;
    this.offsetDistance = 0;
  }
}

export interface MotionMatchingPrePhysicsInput {
  controller: MotionMatchingController;
  charPos: THREE.Vector3;
  charFacing: THREE.Quaternion;
  charVelocity: THREE.Vector3;
  desiredInputDir: THREE.Vector3;
  isSprinting: boolean;
  extractRootMotion: boolean;
  motionContext?: MotionMatchingQueryContext;
  targetMaxSpeed?: number;
  controllerYawRad?: number;
  isGrounded: boolean;
  desiredFacingYawRad?: number;
}

/**
 * Reusable zero-GC per-frame animation pipeline evaluation context.
 * Flows across Phase 1 (pre_physics) and Phase 2 (post_physics) without heap allocation.
 */
export class AnimEvalContext {
  public dt = 0;
  public skeleton!: DojoSkeleton;
  public modelMeta?: DojoModelMeta;
  public limbIndices: LimbChainIndices = {
    pelvis: -1,
    thighL: -1,
    calfL: -1,
    footL: -1,
    ballL: -1,
    thighR: -1,
    calfR: -1,
    footR: -1,
    ballR: -1,
  };
  public soleHeight = 0.085;

  // World & physics state (refreshed before post_physics)
  public physics: PhysicsWorld | null = null;
  public characterCollider: RAPIER.Collider | undefined = undefined;
  public readonly charWorldPos = new THREE.Vector3();
  public readonly charWorldQuat = new THREE.Quaternion();
  public readonly charWorldMat = new THREE.Matrix4();
  public readonly invCharWorldMat = new THREE.Matrix4();
  public readonly invCharWorldQuat = new THREE.Quaternion();
  public readonly charVelocity = new THREE.Vector3();
  public readonly floorNormal = new THREE.Vector3(0, 1, 0);
  public isGrounded = true;
  public didTeleport = false;
  public didPoseJump = false;

  // Global host overrides (e.g. Playground toggles)
  public allowFootIK = true;
  public allowFootLock = true;
  public showIKRays = false;
  public showFootLockDebug = false;

  // Pre-physics source bindings
  public animPlayer: AnimPlayer | null = null;
  public motionMatchingInput: MotionMatchingPrePhysicsInput | null = null;
  public extractRootMotion = true;
  public lastEvaluatedSample: EvaluatedClipSampleInfo | null = null;
  public curveValues: Record<string, number> = {};

  // Shared post-physics channels
  public pelvisOffsetY = 0;
  public readonly footTargets = {
    left: new FootIKTarget(),
    right: new FootIKTarget(),
  };

  public bindSkeleton(skeleton: DojoSkeleton, meta?: DojoModelMeta): void {
    this.skeleton = skeleton;
    this.modelMeta = meta;
    this.limbIndices = resolveLimbChainIndices(skeleton, meta);
    this.soleHeight = meta?.ik.soleHeight ?? 0.085;
  }

  public syncWorldTransform(
    pos: THREE.Vector3,
    quat: THREE.Quaternion,
    worldMat: THREE.Matrix4,
    velocity: THREE.Vector3,
    isGrounded: boolean,
    floorNormal?: THREE.Vector3,
  ): void {
    this.charWorldPos.copy(pos);
    this.charWorldQuat.copy(quat);
    this.charWorldMat.copy(worldMat);
    this.invCharWorldMat.copy(worldMat).invert();
    this.invCharWorldQuat.copy(quat).invert();
    this.charVelocity.copy(velocity);
    this.isGrounded = isGrounded;
    if (floorNormal) {
      this.floorNormal.copy(floorNormal);
    } else {
      this.floorNormal.set(0, 1, 0);
    }
  }

  public beginPostPhysicsFrame(): void {
    this.pelvisOffsetY = 0;
    this.footTargets.left.resetFrame();
    this.footTargets.right.resetFrame();
  }
}
