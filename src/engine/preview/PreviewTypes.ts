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

export interface PreviewDebugFlags {
  showMesh: boolean;
  showSkeleton: boolean;
  showJointAxes: boolean;
  showSockets: boolean;
  showRootMotionTrail: boolean;
  showRootTrajectory?: boolean;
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
  clipPath: string;
  firstSampleTime: number;
  lastSampleTime: number;
  colorHex: number;
}
