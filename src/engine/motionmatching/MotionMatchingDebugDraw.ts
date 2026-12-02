import * as THREE from 'three';
import { DebugDraw } from '../debug/DebugDraw';
import { DOJO_PALETTE } from '../../theme/palette';
import {
  CompiledSchema,
  TransformTrajectory,
} from './MotionMatchingTypes';
import { decodeFeatureVector3 } from './PoseSearchSchema';

const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _side = new THREE.Vector3();
const _arrowA = new THREE.Vector3();
const _arrowB = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _localPos = new THREE.Vector3();
const _worldPos = new THREE.Vector3();
const _localVec = new THREE.Vector3();
const _worldVec = new THREE.Vector3();

function drawArrow(
  debugDraw: DebugDraw,
  origin: THREE.Vector3,
  vec: THREE.Vector3,
  scale: number,
  colorHex: number,
): void {
  const len = vec.length() * scale;
  if (len < 1e-3) return;
  _p1.copy(origin).addScaledVector(vec, scale);
  debugDraw.addLine(origin, _p1, colorHex);

  _dir.copy(vec).normalize();
  _side.crossVectors(_dir, _up);
  if (_side.lengthSq() < 1e-4) {
    _side.set(1, 0, 0);
  } else {
    _side.normalize();
  }
  const headLen = Math.min(0.12, len * 0.28);
  const headWidth = headLen * 0.55;
  _arrowA
    .copy(_p1)
    .addScaledVector(_dir, -headLen)
    .addScaledVector(_side, headWidth);
  _arrowB
    .copy(_p1)
    .addScaledVector(_dir, -headLen)
    .addScaledVector(_side, -headWidth);
  debugDraw.addLine(_p1, _arrowA, colorHex);
  debugDraw.addLine(_p1, _arrowB, colorHex);
}

/**
 * Draws the live TransformTrajectory (past history in red, future prediction in cobalt blue,
 * with facing tick arrows at each sample).
 */
export function drawTransformTrajectoryDebug(
  debugDraw: DebugDraw,
  trajectory: TransformTrajectory,
  heightOffset = 0.04,
): void {
  const samples = trajectory.samples;
  if (samples.length < 2) return;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const isPast = s.accumulatedSeconds < -1e-4;
    const isNow = Math.abs(s.accumulatedSeconds) <= 1e-4;
    const color = isPast
      ? DOJO_PALETTE.red500
      : isNow
        ? DOJO_PALETTE.yellow500
        : DOJO_PALETTE.blue400;

    _p0.set(s.position.x, s.position.y + heightOffset, s.position.z);

    if (i > 0) {
      const prev = samples[i - 1];
      _p1.set(prev.position.x, prev.position.y + heightOffset, prev.position.z);
      debugDraw.addLine(_p1, _p0, color);
    }

    // Draw sample marker & facing direction arrow every couple samples or future points
    if (isNow || !isPast || i % 3 === 0) {
      debugDraw.drawWireSphere(_p0, isNow ? 0.04 : 0.024, color, 8);
      _dir.set(0, 0, 1).applyQuaternion(s.facing);
      drawArrow(debugDraw, _p0, _dir, 0.22, color);
    }
  }
}

export interface FeatureVectorDebugDrawOptions {
  drawTrajectory?: boolean;
  drawPoseBones?: boolean;
  overrideColorHex?: number;
  heightOffset?: number;
}

/**
 * Decodes and renders a CompiledSchema feature vector (either a runtime Query,
 * a Matched Pose from the Database, or an Editor Preview frame) in 3D space.
 */
export function drawFeatureVectorDebug(
  debugDraw: DebugDraw,
  schema: CompiledSchema,
  featureVector: Float32Array,
  rootWorldPos: THREE.Vector3,
  rootWorldQuat: THREE.Quaternion,
  options: FeatureVectorDebugDrawOptions = {},
): void {
  if (featureVector.length < schema.cardinality) return;
  const drawTraj = options.drawTrajectory ?? true;
  const drawBones = options.drawPoseBones ?? true;
  const heightOff = options.heightOffset ?? 0.04;
  const overrideColor = options.overrideColorHex;

  // Map timeOffset -> world trajectory position (for attaching velocity/facing arrows)
  const trajPosByOffset = new Map<number, THREE.Vector3>();
  const sortedTrajPoints: Array<{
    offset: number;
    pos: THREE.Vector3;
    color: number;
  }> = [];

  // Origin point at t = 0
  const originWorld = new THREE.Vector3(
    rootWorldPos.x,
    rootWorldPos.y + heightOff,
    rootWorldPos.z,
  );
  trajPosByOffset.set(0, originWorld);

  // Map boneName -> world bone position (for attaching bone velocity/heading arrows)
  const bonePosByName = new Map<string, THREE.Vector3>();

  // Pass 1: Decode all Position channels
  for (const ch of schema.channels) {
    if (ch.kind !== 'position') continue;
    const color = overrideColor ?? ch.colorHex;
    decodeFeatureVector3(featureVector, ch.offset, ch.stripY, _localPos);
    _worldPos
      .copy(_localPos)
      .applyQuaternion(rootWorldQuat)
      .add(rootWorldPos);

    if (ch.source === 'trajectory') {
      if (!drawTraj) continue;
      _worldPos.y += heightOff;
      const cloned = _worldPos.clone();
      trajPosByOffset.set(ch.sampleTimeOffset, cloned);
      sortedTrajPoints.push({
        offset: ch.sampleTimeOffset,
        pos: cloned,
        color,
      });
      debugDraw.drawWireSphere(cloned, 0.035, color, 10);
    } else if (drawBones) {
      const cloned = _worldPos.clone();
      bonePosByName.set(ch.boneName, cloned);
      debugDraw.drawWireSphere(cloned, 0.042, color, 10);
    }
  }

  // Draw Trajectory curve connecting sorted trajectory position points (including t = 0)
  if (drawTraj && sortedTrajPoints.length > 0) {
    if (!sortedTrajPoints.some((p) => Math.abs(p.offset) < 1e-4)) {
      sortedTrajPoints.push({
        offset: 0,
        pos: originWorld,
        color: overrideColor ?? DOJO_PALETTE.orange400,
      });
    }
    sortedTrajPoints.sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < sortedTrajPoints.length; i++) {
      debugDraw.addLine(
        sortedTrajPoints[i - 1].pos,
        sortedTrajPoints[i].pos,
        overrideColor ?? sortedTrajPoints[i].color,
      );
    }
  }

  // Pass 2: Decode all Velocity & Heading channels
  for (const ch of schema.channels) {
    if (ch.kind === 'position') continue;
    const color = overrideColor ?? ch.colorHex;
    decodeFeatureVector3(featureVector, ch.offset, ch.stripY, _localVec);
    _worldVec.copy(_localVec).applyQuaternion(rootWorldQuat);

    if (ch.source === 'trajectory') {
      if (!drawTraj) continue;
      const anchor = trajPosByOffset.get(ch.sampleTimeOffset) ?? originWorld;
      if (ch.kind === 'velocity') {
        const scale = ch.normalize ? 0.35 : 0.14;
        drawArrow(debugDraw, anchor, _worldVec, scale, color);
      } else if (ch.kind === 'heading') {
        drawArrow(debugDraw, anchor, _worldVec, 0.28, color);
      }
    } else if (drawBones) {
      const anchor = bonePosByName.get(ch.boneName);
      if (!anchor) continue;
      if (ch.kind === 'velocity') {
        drawArrow(debugDraw, anchor, _worldVec, 0.12, color);
      } else if (ch.kind === 'heading') {
        drawArrow(debugDraw, anchor, _worldVec, 0.2, color);
      }
    }
  }
}
