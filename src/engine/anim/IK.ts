import * as THREE from 'three';
import { DojoSkeleton } from './Skeleton';
import { Pose } from './Pose';

const _posA = new THREE.Vector3();
const _posB = new THREE.Vector3();
const _posC = new THREE.Vector3();
const _target = new THREE.Vector3();
const _ab = new THREE.Vector3();
const _bc = new THREE.Vector3();
const _at = new THREE.Vector3();
const _uHat = new THREE.Vector3();
const _pHat = new THREE.Vector3();
const _desiredB = new THREE.Vector3();
const _curDir = new THREE.Vector3();
const _desDir = new THREE.Vector3();
const _swing = new THREE.Quaternion();
const _compMat = new THREE.Matrix4();
const _parentCompMat = new THREE.Matrix4();
const _compRot = new THREE.Quaternion();
const _origEndCompRot = new THREE.Quaternion();
const _parentCompRot = new THREE.Quaternion();
const _invParentRot = new THREE.Quaternion();
const _tmpPos = new THREE.Vector3();
const _tmpScale = new THREE.Vector3();
const _newLocalRot = new THREE.Quaternion();
const _origLocalRot = new THREE.Quaternion();
const _upVec = new THREE.Vector3(0, 1, 0);
const _tiltQuat = new THREE.Quaternion();
const _polePosA = new THREE.Vector3();
const _polePosB = new THREE.Vector3();
const _polePosC = new THREE.Vector3();
const _poleAC = new THREE.Vector3();
const _poleAB = new THREE.Vector3();

export interface TwoBoneIKParams {
  upperBoneIdx: number;
  midBoneIdx: number;
  endBoneIdx: number;
  /** Target end-effector position in Character Component Space */
  targetCompPos: THREE.Vector3;
  /** Pole vector direction in Character Component Space (e.g. knee forward +Z) */
  poleCompDir: THREE.Vector3;
  /** Optional desired end-effector rotation in Component Space (overrides original FK rotation when provided) */
  desiredEndCompRot?: THREE.Quaternion;
  /** Optional ground normal in Character Component Space to align the foot */
  endAlignNormalComp?: THREE.Vector3;
  /** Soft-IK knee pop damping start ratio of full limb length (default 0.94, <= 0 disables) */
  softExtensionStart?: number;
  /** Maximum reach ratio of full limb length (default 0.996) */
  maxExtensionRatio?: number;
  weight: number;
}

/**
 * Extracts the current knee/elbow bend pole direction from the FK pose in Component Space.
 * Preserves authentic knee orientation during strafing, turning, and crouching, falling back
 * to `fallbackPole` only when the limb is nearly straight. Zero allocations.
 */
export function computeDynamicKneePole(
  pose: Pose,
  upperBoneIdx: number,
  midBoneIdx: number,
  endBoneIdx: number,
  fallbackPole: THREE.Vector3,
  outPole: THREE.Vector3,
): THREE.Vector3 {
  if (upperBoneIdx < 0 || midBoneIdx < 0 || endBoneIdx < 0) {
    return outPole.copy(fallbackPole).normalize();
  }
  pose.getComponentPosition(upperBoneIdx, _polePosA);
  pose.getComponentPosition(midBoneIdx, _polePosB);
  pose.getComponentPosition(endBoneIdx, _polePosC);

  _poleAC.subVectors(_polePosC, _polePosA);
  const acLenSq = _poleAC.lengthSq();
  if (acLenSq < 1e-6) {
    return outPole.copy(fallbackPole).normalize();
  }
  _poleAB.subVectors(_polePosB, _polePosA);
  const proj = _poleAB.dot(_poleAC) / acLenSq;
  outPole.copy(_poleAB).addScaledVector(_poleAC, -proj);

  const bendSq = outPole.lengthSq();
  // Smooth blend toward fallback when the knee is almost fully straight (< 1.5cm bend)
  if (bendSq < 1e-5) {
    return outPole.copy(fallbackPole).normalize();
  }
  const bendLen = Math.sqrt(bendSq);
  outPole.multiplyScalar(1 / bendLen);
  if (bendLen < 0.035) {
    const t = THREE.MathUtils.clamp((bendLen - 0.005) / 0.03, 0, 1);
    outPole.lerp(fallbackPole, 1 - t).normalize();
  }
  return outPole;
}

function setBoneCompRotation(
  pose: Pose,
  skeleton: DojoSkeleton,
  boneIdx: number,
  desiredCompRot: THREE.Quaternion,
  weight: number,
): void {
  const parentIdx = skeleton.bones[boneIdx].parentIndex;
  if (parentIdx >= 0) {
    pose.getComponentMatrix(parentIdx, _parentCompMat);
    _parentCompMat.decompose(_tmpPos, _parentCompRot, _tmpScale);
    _invParentRot.copy(_parentCompRot).invert();
  } else {
    _invParentRot.identity();
  }

  _newLocalRot.copy(_invParentRot).multiply(desiredCompRot).normalize();
  pose.getLocalRot(boneIdx, _origLocalRot);
  if (_origLocalRot.dot(_newLocalRot) < 0) {
    _newLocalRot.set(
      -_newLocalRot.x,
      -_newLocalRot.y,
      -_newLocalRot.z,
      -_newLocalRot.w,
    );
  }
  _origLocalRot.slerp(_newLocalRot, weight);
  pose.setLocalRot(boneIdx, _origLocalRot);
}

/**
 * Bone-axis-agnostic analytical Two-Bone IK solver in Component Space.
 * Works identically regardless of whether bones point along +X (UE), +Y (glTF/Blender), or arbitrary axes.
 */
export function solveTwoBoneIK(
  pose: Pose,
  skeleton: DojoSkeleton,
  params: TwoBoneIKParams,
): void {
  const { upperBoneIdx, midBoneIdx, endBoneIdx, weight } = params;
  if (
    upperBoneIdx < 0 ||
    midBoneIdx < 0 ||
    endBoneIdx < 0 ||
    weight <= 0.0001
  ) {
    return;
  }

  pose.getComponentPosition(upperBoneIdx, _posA);
  pose.getComponentPosition(midBoneIdx, _posB);
  pose.getComponentPosition(endBoneIdx, _posC);

  // Preserve original end-effector component rotation before modifying upper/mid bones
  pose.getComponentMatrix(endBoneIdx, _compMat);
  _compMat.decompose(_tmpPos, _origEndCompRot, _tmpScale);

  _ab.subVectors(_posB, _posA);
  _bc.subVectors(_posC, _posB);
  const lenAB = _ab.length();
  const lenBC = _bc.length();
  if (lenAB < 1e-5 || lenBC < 1e-5) return;

  // Clamp target reach smoothly within triangle inequality bounds + Soft-IK damping
  const fullLen = lenAB + lenBC;
  const fkDist = _posC.distanceTo(_posA);
  const minReach = Math.abs(lenAB - lenBC) + 1e-4;
  const maxExtRatio = THREE.MathUtils.clamp(
    params.maxExtensionRatio ?? 0.996,
    0.8,
    0.9995,
  );
  const maxReach = fullLen * maxExtRatio;

  _at.subVectors(params.targetCompPos, _posA);
  let dist = _at.length();
  if (dist < 1e-5) return;

  const softStartRatio = params.softExtensionStart ?? 0.94;
  if (softStartRatio > 0 && softStartRatio < maxExtRatio) {
    // Never compress a leg that is already extended past softStartRatio in the source FK pose;
    // Soft-IK only damps additional stretching introduced by IK targets to prevent snap on lock entry/exit.
    const softStart = Math.min(
      maxReach - 1e-4,
      Math.max(fullLen * softStartRatio, fkDist),
    );
    if (dist > softStart) {
      const margin = Math.max(1e-4, maxReach - softStart);
      const excess = dist - softStart;
      // C1-smooth asymptotic soft-extension curve prevents knee popping
      dist = softStart + margin * (1 - Math.exp(-excess / margin));
    }
  }
  dist = THREE.MathUtils.clamp(dist, minReach, maxReach);

  _uHat.copy(_at).normalize();
  _target.copy(_posA).addScaledVector(_uHat, dist);

  // Orthogonalize pole direction against hip->target axis uHat
  _pHat
    .copy(params.poleCompDir)
    .addScaledVector(_uHat, -params.poleCompDir.dot(_uHat));
  if (_pHat.lengthSq() < 1e-6) {
    // Fallback to current knee offset direction if pole is collinear
    _pHat.copy(_ab).addScaledVector(_uHat, -_ab.dot(_uHat));
    if (_pHat.lengthSq() < 1e-6) {
      _pHat.set(0, 0, 1);
    }
  }
  _pHat.normalize();

  // Law of cosines for exact mid-joint (knee/elbow) position
  const cosAlpha = THREE.MathUtils.clamp(
    (lenAB * lenAB + dist * dist - lenBC * lenBC) / (2 * lenAB * dist),
    -1,
    1,
  );
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

  _desiredB
    .copy(_posA)
    .addScaledVector(_uHat, lenAB * cosAlpha)
    .addScaledVector(_pHat, lenAB * sinAlpha);

  // 1) Swing upper bone from current AB -> desired AB'
  pose.getComponentMatrix(upperBoneIdx, _compMat);
  _compMat.decompose(_tmpPos, _compRot, _tmpScale);

  _curDir.copy(_ab).normalize();
  _desDir.subVectors(_desiredB, _posA).normalize();
  _swing.setFromUnitVectors(_curDir, _desDir);
  _compRot.premultiply(_swing).normalize();

  setBoneCompRotation(pose, skeleton, upperBoneIdx, _compRot, weight);
  pose.computeComponentSpace(skeleton, upperBoneIdx);

  // 2) Swing mid bone from updated B'C' -> B'Target
  pose.getComponentPosition(midBoneIdx, _posB);
  pose.getComponentPosition(endBoneIdx, _posC);
  pose.getComponentMatrix(midBoneIdx, _compMat);
  _compMat.decompose(_tmpPos, _compRot, _tmpScale);

  _curDir.subVectors(_posC, _posB).normalize();
  _desDir.subVectors(_target, _posB).normalize();
  _swing.setFromUnitVectors(_curDir, _desDir);
  _compRot.premultiply(_swing).normalize();

  setBoneCompRotation(pose, skeleton, midBoneIdx, _compRot, weight);
  pose.computeComponentSpace(skeleton, midBoneIdx);

  // 3) Align end bone (foot) to desired rotation and/or ground slope normal
  if (params.desiredEndCompRot) {
    _origEndCompRot.copy(params.desiredEndCompRot).normalize();
  }
  if (params.endAlignNormalComp) {
    _tiltQuat.setFromUnitVectors(_upVec, params.endAlignNormalComp);
    _origEndCompRot.premultiply(_tiltQuat).normalize();
  }
  setBoneCompRotation(pose, skeleton, endBoneIdx, _origEndCompRot, weight);
  pose.computeComponentSpace(skeleton, endBoneIdx);
}
