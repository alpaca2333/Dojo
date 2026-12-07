/**
 * Pure-TS asset preview types and constants shared between AssetPreviewScene
 * and React asset editors. Zero Three.js dependencies.
 */
import type {
  DebugDrawLineSink,
  QuatLike,
  Vec3Like,
} from '../anim/AnimMath';
import type { DojoAnimClip } from '../anim/AnimClip';

export type { DebugDrawLineSink, QuatLike, Vec3Like };

export const MAX_MULTI_PREVIEW_ACTORS = 50;

export interface PreviewDebugFlags {
  showMesh: boolean;
  showSkeleton: boolean;
  showJointAxes: boolean;
  showSockets: boolean;
  showRootMotionTrail: boolean;
}

export interface PreviewCameraState {
  yaw: number;
  pitch: number;
  distance: number;
  target: [number, number, number];
}

export type PreviewCustomDebugOverlay = (
  debugDraw: DebugDrawLineSink,
  rootPos: Vec3Like,
  rootQuat: QuatLike,
  activeClip: DojoAnimClip | null,
  currentTime: number,
) => void;

export interface MultiPreviewActorSpec {
  id: string;
  clip: DojoAnimClip;
  clipName: string;
  firstSampleTime: number;
  lastSampleTime: number;
  looping: boolean;
  colorHex: number;
  indexAssetIdx: number;
  firstPoseIdx: number;
  poseCount: number;
  /** Pose timestamps matching poseIndices (sorted ascending) */
  trajectoryTimes: Float32Array;
  /** Indexed pose indices parallel to trajectoryTimes */
  trajectoryPoseIndices: Int32Array;
  /** Precomputed relative root positions along the clip */
  trajectoryPoints: Vec3Like[];
  /** Precomputed relative root rotations along the clip */
  trajectoryFacings: QuatLike[];
  /** Planar root speed per sample */
  trajectorySpeeds: Float32Array;
  /** BlockTransition flag per sample */
  trajectoryBlockTransitions: boolean[];
  /** Root transform at firstSampleTime (used for O(1) continuous world transform) */
  startRootPos: Vec3Like;
  invStartRootRot: QuatLike;
}

export interface MultiPreviewActorState {
  spec: MultiPreviewActorSpec;
  currentTime: number;
  currentPoseIdx: number;
  worldPos: Vec3Like;
  worldQuat: QuatLike;
}

export type PreviewMultiDebugOverlay = (
  debugDraw: DebugDrawLineSink,
  actors: readonly MultiPreviewActorState[],
) => void;
