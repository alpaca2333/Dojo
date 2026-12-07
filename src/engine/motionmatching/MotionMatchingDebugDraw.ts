import {
  AnimQuat,
  AnimVec3,
  DebugDrawLineSink,
  QuatLike,
  Vec3Like,
} from '../anim/AnimMath';
import { DOJO_PALETTE } from '../../theme/palette';
import {
  CompiledSchema,
  TransformTrajectory,
} from './MotionMatchingTypes';
import { decodeFeatureVector3 } from './PoseSearchSchema';

const _p0 = new AnimVec3();
const _p1 = new AnimVec3();
const _p2 = new AnimVec3();
const _p3 = new AnimVec3();
const _dir = new AnimVec3();
const _side = new AnimVec3();
const _arrowA = new AnimVec3();
const _arrowB = new AnimVec3();
const _up = new AnimVec3(0, 1, 0);
const _localPos = new AnimVec3();
const _worldPos = new AnimVec3();
const _localVec = new AnimVec3();
const _worldVec = new AnimVec3();
const _facingQuat = new AnimQuat();

// Reusable scratch pools for zero-GC per-frame drawFeatureVectorDebug
const _originWorld = new AnimVec3();
const _trajPosByOffset = new Map<number, AnimVec3>();
const _bonePosByName = new Map<string, AnimVec3>();
const _sortedTrajPoints: Array<{
  offset: number;
  pos: AnimVec3;
  color: number;
}> = [];
const _vecPool: AnimVec3[] = [];
let _vecPoolCursor = 0;

function allocScratchVec(x: number, y: number, z: number): AnimVec3 {
  if (_vecPoolCursor >= _vecPool.length) {
    _vecPool.push(new AnimVec3());
  }
  return _vecPool[_vecPoolCursor++].set(x, y, z);
}

/**
 * Curated high-contrast color palette for distinguishing multi-selected
 * assets and their root-motion trajectories in the PSDB Editor.
 */
export const MULTI_PREVIEW_TRAJECTORY_PALETTE: ReadonlyArray<{
  hex: number;
  css: string;
}> = [
  { hex: 0x3b82f6, css: '#3b82f6' }, // Cobalt Blue
  { hex: 0xf97316, css: '#f97316' }, // Studio Orange
  { hex: 0x22c55e, css: '#22c55e' }, // Emerald Green
  { hex: 0xeab308, css: '#eab308' }, // Gold Yellow
  { hex: 0xec4899, css: '#ec4899' }, // Rose Pink
  { hex: 0x06b6d4, css: '#06b6d4' }, // Cyan
  { hex: 0xa855f7, css: '#a855f7' }, // Violet
  { hex: 0xef4444, css: '#ef4444' }, // Crimson Red
  { hex: 0x14b8a6, css: '#14b8a6' }, // Teal
  { hex: 0x84cc16, css: '#84cc16' }, // Lime
  { hex: 0xf59e0b, css: '#f59e0b' }, // Amber
  { hex: 0x6366f1, css: '#6366f1' }, // Indigo
];

export function getMultiPreviewColor(index: number): {
  hex: number;
  css: string;
} {
  const len = MULTI_PREVIEW_TRAJECTORY_PALETTE.length;
  return MULTI_PREVIEW_TRAJECTORY_PALETTE[((index % len) + len) % len];
}

function drawArrow(
  debugDraw: DebugDrawLineSink,
  origin: AnimVec3,
  vec: AnimVec3,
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
  debugDraw: DebugDrawLineSink,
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
      _facingQuat.set(s.facing.x, s.facing.y, s.facing.z, s.facing.w);
      _dir.set(0, 0, 1).applyQuaternion(_facingQuat);
      drawArrow(debugDraw, _p0, _dir, 0.22, color);
    }
  }
}

export interface FeatureVectorDebugDrawOptions {
  drawTrajectory?: boolean;
  drawPoseBones?: boolean;
  overrideColorHex?: number;
  heightOffset?: number;
  sphereSegs?: number;
}

/**
 * Decodes and renders a CompiledSchema feature vector (either a runtime Query,
 * a Matched Pose from the Database, or an Editor Preview frame) in 3D space.
 * Zero-allocation in hot rAF loops via module scratch pools.
 */
export function drawFeatureVectorDebug(
  debugDraw: DebugDrawLineSink,
  schema: CompiledSchema,
  featureVector: Float32Array,
  rootWorldPos: Readonly<Vec3Like>,
  rootWorldQuat: Readonly<QuatLike>,
  options: FeatureVectorDebugDrawOptions = {},
): void {
  if (featureVector.length < schema.cardinality) return;
  const drawTraj = options.drawTrajectory ?? true;
  const drawBones = options.drawPoseBones ?? true;
  const heightOff = options.heightOffset ?? 0.04;
  const overrideColor = options.overrideColorHex;
  const sphereSegs = options.sphereSegs ?? 10;

  _vecPoolCursor = 0;
  _trajPosByOffset.clear();
  _bonePosByName.clear();
  _sortedTrajPoints.length = 0;

  // Origin point at t = 0
  _originWorld.set(
    rootWorldPos.x,
    rootWorldPos.y + heightOff,
    rootWorldPos.z,
  );
  _trajPosByOffset.set(0, _originWorld);

  // Pass 1: Decode all Position channels
  for (let i = 0; i < schema.channels.length; i++) {
    const ch = schema.channels[i];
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
      const pooled = allocScratchVec(_worldPos.x, _worldPos.y, _worldPos.z);
      _trajPosByOffset.set(ch.sampleTimeOffset, pooled);
      _sortedTrajPoints.push({
        offset: ch.sampleTimeOffset,
        pos: pooled,
        color,
      });
      debugDraw.drawWireSphere(pooled, 0.032, color, sphereSegs);
    } else if (drawBones) {
      const pooled = allocScratchVec(_worldPos.x, _worldPos.y, _worldPos.z);
      _bonePosByName.set(ch.boneName, pooled);
      debugDraw.drawWireSphere(pooled, 0.038, color, sphereSegs);
    }
  }

  // Draw Trajectory curve connecting sorted trajectory position points (including t = 0)
  if (drawTraj && _sortedTrajPoints.length > 0) {
    let hasZero = false;
    for (let i = 0; i < _sortedTrajPoints.length; i++) {
      if (Math.abs(_sortedTrajPoints[i].offset) < 1e-4) {
        hasZero = true;
        break;
      }
    }
    if (!hasZero) {
      _sortedTrajPoints.push({
        offset: 0,
        pos: _originWorld,
        color: overrideColor ?? DOJO_PALETTE.orange400,
      });
    }
    _sortedTrajPoints.sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < _sortedTrajPoints.length; i++) {
      debugDraw.addLine(
        _sortedTrajPoints[i - 1].pos,
        _sortedTrajPoints[i].pos,
        overrideColor ?? _sortedTrajPoints[i].color,
      );
    }
  }

  // Pass 2: Decode all Velocity & Heading channels
  for (let i = 0; i < schema.channels.length; i++) {
    const ch = schema.channels[i];
    if (ch.kind === 'position') continue;
    const color = overrideColor ?? ch.colorHex;
    decodeFeatureVector3(featureVector, ch.offset, ch.stripY, _localVec);
    _worldVec.copy(_localVec).applyQuaternion(rootWorldQuat);

    if (ch.source === 'trajectory') {
      if (!drawTraj) continue;
      const anchor = _trajPosByOffset.get(ch.sampleTimeOffset) ?? _originWorld;
      if (ch.kind === 'velocity') {
        const scale = ch.normalize ? 0.35 : 0.14;
        drawArrow(debugDraw, anchor, _worldVec, scale, color);
      } else if (ch.kind === 'heading') {
        drawArrow(debugDraw, anchor, _worldVec, 0.28, color);
      }
    } else if (drawBones) {
      const anchor = _bonePosByName.get(ch.boneName);
      if (!anchor) continue;
      if (ch.kind === 'velocity') {
        drawArrow(debugDraw, anchor, _worldVec, 0.12, color);
      } else if (ch.kind === 'heading') {
        drawArrow(debugDraw, anchor, _worldVec, 0.2, color);
      }
    }
  }
}

export interface AssetTrajectoryDebugOptions {
  points: readonly { x: number; y: number; z: number }[];
  facings: readonly { x: number; y: number; z: number; w: number }[];
  speeds?: ArrayLike<number>;
  blockTransitions?: readonly boolean[];
  currentPos: { x: number; y: number; z: number };
  currentQuat: { x: number; y: number; z: number; w: number };
  colorHex: number;
  heightOffset?: number;
  drawPath?: boolean;
  drawSpeedGraph?: boolean;
  drawBlockTransition?: boolean;
  facingTickStride?: number;
}

/**
 * Draws the complete root-motion trajectory of a PSDB asset in 3D space (UE FDatabasePreviewActor style):
 * - Continuous ground curve from firstSampleTime to lastSampleTime
 * - Periodic facing direction arrows & endpoint marker
 * - Current actor ground position ring + heading arrow
 * - Optional UE-style Root Motion Speed Ribbon & BlockTransition pose markers
 */
export function drawAssetTrajectoryDebug(
  debugDraw: DebugDrawLineSink,
  opts: AssetTrajectoryDebugOptions,
): void {
  const { points, facings, colorHex } = opts;
  const n = points.length;
  if (n === 0) return;

  const h = opts.heightOffset ?? 0.025;
  const drawPath = opts.drawPath ?? true;

  if (drawPath) {
    // 1) Continuous trajectory polyline
    for (let i = 1; i < n; i++) {
      const a = points[i - 1];
      const b = points[i];
      _p0.set(a.x, a.y + h, a.z);
      _p1.set(b.x, b.y + h, b.z);
      debugDraw.addLine(_p0, _p1, colorHex);
    }

    // 2) Facing arrows at regular intervals (plus end sample)
    const stride = opts.facingTickStride ?? Math.max(4, Math.floor(n / 8));
    for (let i = 0; i < n; i++) {
      if (i !== 0 && i !== n - 1 && i % stride !== 0) continue;
      const pt = points[i];
      const f = facings[i];
      _p0.set(pt.x, pt.y + h, pt.z);
      _facingQuat.set(f.x, f.y, f.z, f.w);
      _dir.set(0, 0, 1).applyQuaternion(_facingQuat);
      drawArrow(debugDraw, _p0, _dir, i === n - 1 ? 0.22 : 0.14, colorHex);
    }

    // 3) Endpoint diamond/sphere marker
    const last = points[n - 1];
    _p0.set(last.x, last.y + h, last.z);
    debugDraw.drawWireSphere(_p0, 0.026, colorHex, 6);

    // 4) Current actor ground ring & facing arrow
    const cur = opts.currentPos;
    const ringSegs = 12;
    const ringR = 0.16;
    for (let s = 0; s < ringSegs; s++) {
      const a0 = (s / ringSegs) * Math.PI * 2;
      const a1 = ((s + 1) / ringSegs) * Math.PI * 2;
      _p0.set(
        cur.x + Math.cos(a0) * ringR,
        cur.y + h + 0.005,
        cur.z + Math.sin(a0) * ringR,
      );
      _p1.set(
        cur.x + Math.cos(a1) * ringR,
        cur.y + h + 0.005,
        cur.z + Math.sin(a1) * ringR,
      );
      debugDraw.addLine(_p0, _p1, colorHex);
    }
    _p0.set(cur.x, cur.y + h + 0.005, cur.z);
    _facingQuat.set(
      opts.currentQuat.x,
      opts.currentQuat.y,
      opts.currentQuat.z,
      opts.currentQuat.w,
    );
    _dir.set(0, 0, 1).applyQuaternion(_facingQuat);
    drawArrow(debugDraw, _p0, _dir, 0.28, colorHex);
  }

  // 5) Optional UE-style Root Motion Speed Ribbon (vertical stems + upper envelope)
  if (opts.drawSpeedGraph && opts.speeds && opts.speeds.length === n && n > 1) {
    const speedScale = 0.22;
    for (let i = 0; i < n; i++) {
      const pt = points[i];
      const sp = opts.speeds[i] * speedScale;
      _p0.set(pt.x, pt.y + h, pt.z);
      _p1.set(pt.x, pt.y + h + sp, pt.z);
      debugDraw.addLine(_p0, _p1, DOJO_PALETTE.gray500);

      if (i > 0) {
        const prev = points[i - 1];
        const prevSp = opts.speeds[i - 1] * speedScale;
        const segColor = i % 2 === 0 ? 0xa855f7 : DOJO_PALETTE.orange400;
        _p2.set(prev.x, prev.y + h + prevSp, prev.z);
        _p3.set(prev.x, prev.y + h, prev.z);
        debugDraw.addLine(_p2, _p1, segColor);
        if (!drawPath) {
          debugDraw.addLine(_p3, _p0, segColor);
        }
      }
    }
  }

  // 6) Optional UE-style Block Transition pose markers (green = selectable, red = blocked)
  if (
    opts.drawBlockTransition &&
    opts.blockTransitions &&
    opts.blockTransitions.length === n
  ) {
    const crossHalf = 0.025;
    for (let i = 0; i < n; i++) {
      const pt = points[i];
      const c = opts.blockTransitions[i]
        ? DOJO_PALETTE.red500
        : DOJO_PALETTE.green500;
      const y = pt.y + h + 0.015;
      _p0.set(pt.x - crossHalf, y, pt.z);
      _p1.set(pt.x + crossHalf, y, pt.z);
      debugDraw.addLine(_p0, _p1, c);
      _p0.set(pt.x, y, pt.z - crossHalf);
      _p1.set(pt.x, y, pt.z + crossHalf);
      debugDraw.addLine(_p0, _p1, c);
    }
  }
}
