import * as THREE from 'three';
import { Pose } from '../Pose';
import { computeDynamicKneePole, solveTwoBoneIK } from '../IK';
import { DebugDraw } from '../../debug/DebugDraw';
import { DOJO_PALETTE } from '../../../theme/palette';
import {
  ANIM_NODE_TYPE_CATALOG,
  AnimBlueprintNodeParams,
  AnimBlueprintNodeType,
  AnimPipelinePhase,
  ClipPlayerNodeParams,
  DEFAULT_FOOT_LOCK_PARAMS,
  DEFAULT_GROUND_FOOT_IK_PARAMS,
  DEFAULT_LEG_IK_SOLVER_PARAMS,
  FootLockNodeParams,
  FootLockRuntimeState,
  GroundFootIKNodeParams,
  InertializationNodeParams,
  LegIKSolverNodeParams,
  LocomotionBlendSpaceNodeParams,
  MotionMatchingNodeParams,
  PoseBlendNodeParams,
} from './AnimBlueprintTypes';
import { AnimEvalContext, FootIKTarget } from './AnimEvalContext';

export interface AnimPipelineNode {
  readonly id: string;
  readonly type: AnimBlueprintNodeType;
  readonly phase: AnimPipelinePhase;
  label: string;
  enabled: boolean;
  configure(params: AnimBlueprintNodeParams): void;
  onReset(): void;
  evaluate(pose: Pose, ctx: AnimEvalContext, secondaryPose?: Pose): void;
  drawDebug?(debugDraw: DebugDraw, ctx: AnimEvalContext): void;
}

// ==================== Shared Zero-GC Scratch Buffers ====================

const _compMat = new THREE.Matrix4();
const _tmpScale = new THREE.Vector3();
const _fkFootCompPos = new THREE.Vector3();
const _fkFootCompQuat = new THREE.Quaternion();
const _fkFootWorldPos = new THREE.Vector3();
const _fkFootWorldQuat = new THREE.Quaternion();
const _fkBallCompPos = new THREE.Vector3();
const _fkBallWorldPos = new THREE.Vector3();
const _fkPivotWorldPos = new THREE.Vector3();
const _ballToFootWorld = new THREE.Vector3();
const _desiredFootWorldPos = new THREE.Vector3();
const _lockedCompPos = new THREE.Vector3();
const _lockedCompQuat = new THREE.Quaternion();
const _invFkCompQuat = new THREE.Quaternion();
const _blendedCompPos = new THREE.Vector3();
const _blendedWorldPos = new THREE.Vector3();
const _curCompOffset = new THREE.Vector3();
const _frameVelScratch = new THREE.Vector3();
const _springQuatScratch = new THREE.Quaternion();

/**
 * Exact analytical critically damped spring toward 0 (C1 velocity-continuous,
 * unconditionally stable for any dt and zero overshoot).
 */
function stepCriticallyDampedScalar(
  x: number,
  v: number,
  omega: number,
  dt: number,
): [number, number] {
  const e = Math.exp(-omega * dt);
  const c = v + omega * x;
  const nextX = (x + c * dt) * e;
  const nextV = (v - omega * c * dt) * e;
  return [nextX, nextV];
}

function stepCriticallyDampedVec3(
  pos: THREE.Vector3,
  vel: THREE.Vector3,
  omega: number,
  dt: number,
): void {
  const e = Math.exp(-omega * dt);
  const cx = vel.x + omega * pos.x;
  const cy = vel.y + omega * pos.y;
  const cz = vel.z + omega * pos.z;

  pos.x = (pos.x + cx * dt) * e;
  pos.y = (pos.y + cy * dt) * e;
  pos.z = (pos.z + cz * dt) * e;

  vel.x = (vel.x - omega * cx * dt) * e;
  vel.y = (vel.y - omega * cy * dt) * e;
  vel.z = (vel.z - omega * cz * dt) * e;
}

const _rayOrigin = new THREE.Vector3();
const _downDir = new THREE.Vector3(0, -1, 0);
const _normalTip = new THREE.Vector3();
const _pelvisPos = new THREE.Vector3();
const _defaultKneePole = new THREE.Vector3(0, 0.15, 1).normalize();
const _kneePoleScratch = new THREE.Vector3();
const _dbgA = new THREE.Vector3();
const _dbgB = new THREE.Vector3();

function shortestArcQuat(q: THREE.Quaternion): THREE.Quaternion {
  if (q.w < 0) {
    q.set(-q.x, -q.y, -q.z, -q.w);
  }
  return q;
}

function drawGroundCross(
  debugDraw: DebugDraw,
  center: THREE.Vector3,
  radius: number,
  color: number,
): void {
  const y = center.y + 0.012;
  _dbgA.set(center.x - radius, y, center.z);
  _dbgB.set(center.x + radius, y, center.z);
  debugDraw.addLine(_dbgA, _dbgB, color);

  _dbgA.set(center.x, y, center.z - radius);
  _dbgB.set(center.x, y, center.z + radius);
  debugDraw.addLine(_dbgA, _dbgB, color);

  const segs = 12;
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    _dbgA.set(
      center.x + Math.cos(a0) * radius,
      y,
      center.z + Math.sin(a0) * radius,
    );
    _dbgB.set(
      center.x + Math.cos(a1) * radius,
      y,
      center.z + Math.sin(a1) * radius,
    );
    debugDraw.addLine(_dbgA, _dbgB, color);
  }
}

// ==================== Phase 1: Pre-Physics Nodes ====================

export class MotionMatchingPipelineNode implements AnimPipelineNode {
  public readonly type = 'motion_matching' as const;
  public readonly phase: AnimPipelinePhase = 'pre_physics';
  public label: string;
  public enabled = true;
  public params: MotionMatchingNodeParams;

  constructor(
    public readonly id: string,
    label: string,
    params: MotionMatchingNodeParams,
  ) {
    this.label = label;
    this.params = { ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = { ...(params as MotionMatchingNodeParams) };
  }

  public onReset(): void {
    // MotionMatchingController reset is coordinated by host engine
  }

  public evaluate(pose: Pose, ctx: AnimEvalContext): void {
    if (!this.enabled) return;
    const mm = ctx.motionMatchingInput;
    if (mm && mm.controller.getIndex()) {
      mm.controller.update(
        ctx.dt,
        mm.charPos,
        mm.charFacing,
        mm.charVelocity,
        mm.desiredInputDir,
        mm.isSprinting,
        mm.extractRootMotion,
        pose,
        mm.motionContext,
        mm.targetMaxSpeed,
        mm.controllerYawRad,
        mm.isGrounded,
        mm.desiredFacingYawRad,
      );
      ctx.lastEvaluatedSample = mm.controller.lastEvaluatedSample;
      ctx.didPoseJump = mm.controller.didJumpThisFrame;
      return;
    }

    // Fallback to AnimPlayer if Motion Matching index is not loaded (e.g. Preview Scene)
    if (ctx.animPlayer) {
      ctx.animPlayer.update(ctx.dt, pose);
      ctx.lastEvaluatedSample = ctx.animPlayer.lastEvaluatedSample;
    }
  }
}

export class LocomotionBlendSpacePipelineNode implements AnimPipelineNode {
  public readonly type = 'locomotion_blendspace' as const;
  public readonly phase: AnimPipelinePhase = 'pre_physics';
  public label: string;
  public enabled = true;
  public params: LocomotionBlendSpaceNodeParams;

  constructor(
    public readonly id: string,
    label: string,
    params: LocomotionBlendSpaceNodeParams,
  ) {
    this.label = label;
    this.params = { ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = { ...(params as LocomotionBlendSpaceNodeParams) };
  }

  public onReset(): void {}

  public evaluate(pose: Pose, ctx: AnimEvalContext): void {
    if (!this.enabled || !ctx.animPlayer) return;
    const prevMode = ctx.animPlayer.mode;
    ctx.animPlayer.mode = 'locomotion';
    ctx.animPlayer.update(ctx.dt, pose);
    ctx.animPlayer.mode = prevMode;
    ctx.lastEvaluatedSample = ctx.animPlayer.lastEvaluatedSample;
  }
}

export class ClipPlayerPipelineNode implements AnimPipelineNode {
  public readonly type = 'clip_player' as const;
  public readonly phase: AnimPipelinePhase = 'pre_physics';
  public label: string;
  public enabled = true;
  public params: ClipPlayerNodeParams;
  private clipTime = 0;

  constructor(
    public readonly id: string,
    label: string,
    params: ClipPlayerNodeParams,
  ) {
    this.label = label;
    this.params = { ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = { ...(params as ClipPlayerNodeParams) };
  }

  public onReset(): void {
    this.clipTime = 0;
  }

  public evaluate(pose: Pose, ctx: AnimEvalContext): void {
    if (!this.enabled || !ctx.animPlayer) return;
    const explicitClip = this.params.clipName
      ? ctx.animPlayer.clips.get(this.params.clipName)
      : undefined;
    if (explicitClip) {
      const prevT = this.clipTime;
      if (ctx.dt > 0) {
        this.clipTime += ctx.dt * (this.params.playRate || 1);
        if (this.params.loop) {
          this.clipTime =
            ((this.clipTime % explicitClip.duration) + explicitClip.duration) %
            explicitClip.duration;
        } else {
          this.clipTime = Math.min(explicitClip.duration, this.clipTime);
        }
      }
      explicitClip.sample(
        ctx.skeleton,
        prevT,
        this.clipTime,
        ctx.extractRootMotion,
        pose,
      );
      ctx.lastEvaluatedSample = {
        clip: explicitClip,
        prevTime: prevT,
        currTime: this.clipTime,
        weight: 1,
      };
      return;
    }

    ctx.animPlayer.update(ctx.dt, pose);
    ctx.lastEvaluatedSample = ctx.animPlayer.lastEvaluatedSample;
  }
}

export class InertializationPipelineNode implements AnimPipelineNode {
  public readonly type = 'inertialization' as const;
  public readonly phase: AnimPipelinePhase = 'pre_physics';
  public label: string;
  public enabled = true;
  public params: InertializationNodeParams;

  constructor(
    public readonly id: string,
    label: string,
    params: InertializationNodeParams,
  ) {
    this.label = label;
    this.params = { ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = { ...(params as InertializationNodeParams) };
  }

  public onReset(): void {}

  public evaluate(_pose: Pose, _ctx: AnimEvalContext): void {
    // Inertialization parameters are applied to MotionMatchingController via blueprint sync;
    // node itself is a zero-cost pass-through in the compiled pre-physics stage.
  }
}

export class PoseBlendPipelineNode implements AnimPipelineNode {
  public readonly type = 'pose_blend' as const;
  public readonly phase: AnimPipelinePhase = 'pre_physics';
  public label: string;
  public enabled = true;
  public params: PoseBlendNodeParams;

  constructor(
    public readonly id: string,
    label: string,
    params: PoseBlendNodeParams,
  ) {
    this.label = label;
    this.params = { ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = { ...(params as PoseBlendNodeParams) };
  }

  public onReset(): void {}

  public evaluate(pose: Pose, ctx: AnimEvalContext, secondaryPose?: Pose): void {
    if (!this.enabled || !secondaryPose) return;
    let alpha = this.params.alpha;
    if (
      this.params.alphaCurveName &&
      ctx.curveValues[this.params.alphaCurveName] !== undefined
    ) {
      alpha = ctx.curveValues[this.params.alphaCurveName];
    }
    Pose.blend(pose, pose, secondaryPose, alpha);
  }
}

// ==================== Phase 2: Post-Physics Nodes ====================

interface FootLockLegRuntime {
  state: FootLockRuntimeState;
  lockWorldPos: THREE.Vector3;
  lockWorldQuat: THREE.Quaternion;
  // Critically damped spring states for C1 velocity-continuous release
  releaseOffsetCompPos: THREE.Vector3;
  releaseVelCompPos: THREE.Vector3;
  releaseRotAxis: THREE.Vector3;
  releaseRotAngle: number;
  releaseRotVel: number;
  // Tracked component-space offset velocity while locked (inherited by spring on unlock)
  prevCompOffset: THREE.Vector3;
  compOffsetVel: THREE.Vector3;
  hasPrevCompOffset: boolean;
  // Smooth IK blend weight (eliminates 0 <-> 1 step pops)
  activeWeight: number;
  // Prevents rapid stretch-snap-replant oscillation after safety unplant
  blockedUntilUncontact: boolean;
  prevFkPivotWorldPos: THREE.Vector3;
  hasPrevFkPivot: boolean;
  lockAlpha: number;
}

function createFootLockLegRuntime(): FootLockLegRuntime {
  return {
    state: 'free',
    lockWorldPos: new THREE.Vector3(),
    lockWorldQuat: new THREE.Quaternion(),
    releaseOffsetCompPos: new THREE.Vector3(),
    releaseVelCompPos: new THREE.Vector3(),
    releaseRotAxis: new THREE.Vector3(0, 1, 0),
    releaseRotAngle: 0,
    releaseRotVel: 0,
    prevCompOffset: new THREE.Vector3(),
    compOffsetVel: new THREE.Vector3(),
    hasPrevCompOffset: false,
    activeWeight: 0,
    blockedUntilUncontact: false,
    prevFkPivotWorldPos: new THREE.Vector3(),
    hasPrevFkPivot: false,
    lockAlpha: 0,
  };
}

/**
 * World-space Stance Foot Locking Node (UE 5.8 AnimNode_FootPlacement inspired).
 * - Default mode: `pivot_ball` (pins ball_l/r in world space and derives ankle target from the
 *   ball->foot offset so the heel lifts naturally during toe-off). Also supports `lock_pos_rot`
 *   and `lock_pos_only`.
 * - Signal source: `auto` prefers `.danim` `contact_l` / `contact_r` (100% present on GASP)
 *   and respects `disableleftfootik` / `disablerightfootik`, falling back to kinematic height
 *   + planar speed heuristics for external/procedural animations.
 * - Hysteresis lock/unlock + safety unplant radius/angle + exponential residual release.
 */
export class FootLockPipelineNode implements AnimPipelineNode {
  public readonly type = 'foot_lock' as const;
  public readonly phase: AnimPipelinePhase = 'post_physics';
  public label: string;
  public enabled = true;
  public params: FootLockNodeParams;

  private readonly left = createFootLockLegRuntime();
  private readonly right = createFootLockLegRuntime();
  private readonly prevCharPos = new THREE.Vector3();
  private hasPrevCharPos = false;

  constructor(
    public readonly id: string,
    label: string,
    params: FootLockNodeParams = DEFAULT_FOOT_LOCK_PARAMS,
  ) {
    this.label = label;
    this.params = { ...DEFAULT_FOOT_LOCK_PARAMS, ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = {
      ...DEFAULT_FOOT_LOCK_PARAMS,
      ...(params as Partial<FootLockNodeParams>),
    };
  }

  public patchParams(patch: Partial<FootLockNodeParams>): void {
    this.params = { ...this.params, ...patch };
  }

  public onReset(): void {
    this.resetLeg(this.left);
    this.resetLeg(this.right);
    this.hasPrevCharPos = false;
  }

  private resetLeg(leg: FootLockLegRuntime): void {
    leg.state = 'free';
    leg.lockWorldPos.set(0, 0, 0);
    leg.lockWorldQuat.identity();
    leg.releaseOffsetCompPos.set(0, 0, 0);
    leg.releaseVelCompPos.set(0, 0, 0);
    leg.releaseRotAxis.set(0, 1, 0);
    leg.releaseRotAngle = 0;
    leg.releaseRotVel = 0;
    leg.prevCompOffset.set(0, 0, 0);
    leg.compOffsetVel.set(0, 0, 0);
    leg.hasPrevCompOffset = false;
    leg.activeWeight = 0;
    leg.blockedUntilUncontact = false;
    leg.prevFkPivotWorldPos.set(0, 0, 0);
    leg.hasPrevFkPivot = false;
    leg.lockAlpha = 0;
  }

  public evaluate(pose: Pose, ctx: AnimEvalContext): void {
    const limbs = ctx.limbIndices;
    if (limbs.footL < 0 || limbs.footR < 0) return;

    // Detect sudden teleport / stage reset (> 0.8m single-frame displacement)
    let teleported = ctx.didTeleport;
    if (this.hasPrevCharPos) {
      if (this.prevCharPos.distanceToSquared(ctx.charWorldPos) > 0.64) {
        teleported = true;
      }
    }
    this.prevCharPos.copy(ctx.charWorldPos);
    this.hasPrevCharPos = true;

    if (!this.enabled || !ctx.allowFootLock || teleported) {
      if (teleported || !this.enabled || !ctx.allowFootLock) {
        this.resetLeg(this.left);
        this.resetLeg(this.right);
      }
      // Still populate FK debug positions so downstream / UI can inspect contact curves
      this.populatePassiveFootDebug(
        pose,
        ctx,
        limbs.footL,
        limbs.ballL,
        this.params.leftContactCurve,
        ctx.footTargets.left,
      );
      this.populatePassiveFootDebug(
        pose,
        ctx,
        limbs.footR,
        limbs.ballR,
        this.params.rightContactCurve,
        ctx.footTargets.right,
      );
      return;
    }

    this.evaluateFoot(
      pose,
      ctx,
      this.left,
      limbs.footL,
      limbs.ballL,
      this.params.leftContactCurve,
      this.params.leftDisableCurve,
      ctx.footTargets.left,
    );

    this.evaluateFoot(
      pose,
      ctx,
      this.right,
      limbs.footR,
      limbs.ballR,
      this.params.rightContactCurve,
      this.params.rightDisableCurve,
      ctx.footTargets.right,
    );
  }

  private populatePassiveFootDebug(
    pose: Pose,
    ctx: AnimEvalContext,
    footIdx: number,
    ballIdx: number,
    contactCurveName: string,
    target: FootIKTarget,
  ): void {
    pose.getComponentPosition(footIdx, _fkFootCompPos);
    target.fkFootWorldPos.copy(_fkFootCompPos).applyMatrix4(ctx.charWorldMat);
    if (ballIdx >= 0) {
      pose.getComponentPosition(ballIdx, _fkBallCompPos);
      target.fkPivotWorldPos.copy(_fkBallCompPos).applyMatrix4(ctx.charWorldMat);
    } else {
      target.fkPivotWorldPos.copy(target.fkFootWorldPos);
    }
    const cVal = contactCurveName ? ctx.curveValues[contactCurveName] : undefined;
    target.contactValue = cVal ?? 0;
    target.usedCurve = cVal !== undefined;
    target.lockState = 'free';
    target.lockAlpha = 0;
    target.offsetDistance = 0;
  }

  private evaluateFoot(
    pose: Pose,
    ctx: AnimEvalContext,
    leg: FootLockLegRuntime,
    footIdx: number,
    ballIdx: number,
    contactCurveName: string,
    disableCurveName: string,
    target: FootIKTarget,
  ): void {
    const p = this.params;
    const dt = ctx.dt;

    // 1) Read FK foot & optional ball transforms in Component & World space
    pose.getComponentMatrix(footIdx, _compMat);
    _compMat.decompose(_fkFootCompPos, _fkFootCompQuat, _tmpScale);
    _fkFootWorldPos.copy(_fkFootCompPos).applyMatrix4(ctx.charWorldMat);
    _fkFootWorldQuat.copy(ctx.charWorldQuat).multiply(_fkFootCompQuat).normalize();

    const useBallPivot = p.mode === 'pivot_ball' && ballIdx >= 0;
    if (useBallPivot) {
      pose.getComponentPosition(ballIdx, _fkBallCompPos);
      _fkBallWorldPos.copy(_fkBallCompPos).applyMatrix4(ctx.charWorldMat);
      _fkPivotWorldPos.copy(_fkBallWorldPos);
    } else {
      _fkPivotWorldPos.copy(_fkFootWorldPos);
    }

    target.fkFootWorldPos.copy(_fkFootWorldPos);
    target.fkPivotWorldPos.copy(_fkPivotWorldPos);

    // 2) Estimate FK pivot planar speed for kinematic fallback
    let fkPivotSpeedXZ = 0;
    if (leg.hasPrevFkPivot && dt > 1e-5) {
      const vx = (_fkPivotWorldPos.x - leg.prevFkPivotWorldPos.x) / dt;
      const vz = (_fkPivotWorldPos.z - leg.prevFkPivotWorldPos.z) / dt;
      fkPivotSpeedXZ = Math.hypot(vx, vz);
    }
    leg.prevFkPivotWorldPos.copy(_fkPivotWorldPos);
    leg.hasPrevFkPivot = true;

    // 3) Evaluate disable curve & lock signal (curve-first with kinematic fallback)
    const disableVal = disableCurveName ? ctx.curveValues[disableCurveName] : undefined;
    const curveDisabled = disableVal !== undefined && disableVal >= 0.5;

    const rawContact = contactCurveName ? ctx.curveValues[contactCurveName] : undefined;
    const useCurve =
      p.signalSource === 'curve' ||
      (p.signalSource === 'auto' && rawContact !== undefined);

    const lockThresh = THREE.MathUtils.clamp(p.lockThreshold, 0.05, 0.99);
    const unlockThresh = THREE.MathUtils.clamp(
      Math.min(p.unlockThreshold, lockThresh - 0.05),
      0.01,
      0.95,
    );

    let wantLock = false;
    const pivotHeightAboveGround = useBallPivot
      ? Math.max(0, _fkBallCompPos.y)
      : Math.max(0, _fkFootCompPos.y - ctx.soleHeight);
    // Ground proximity guard prevents locking a foot mid-air when Motion Matching jumps
    // to a new clip whose contact curve is already 1.0 while Inertialization is still lowering the foot.
    const maxEntryHeight = Math.max(0.14, p.kinematicHeightThreshold * 1.25);
    const nearGroundForEntry = pivotHeightAboveGround <= maxEntryHeight;

    if (useCurve) {
      const sig = rawContact ?? 0;
      target.contactValue = sig;
      target.usedCurve = true;
      wantLock =
        !curveDisabled &&
        ctx.isGrounded &&
        (leg.state === 'locked'
          ? sig > unlockThresh
          : sig >= lockThresh && nearGroundForEntry);
    } else {
      const footHeight = Math.max(0, _fkFootCompPos.y - ctx.soleHeight);
      const speedThresh = Math.max(0.05, p.kinematicSpeedThreshold);
      const heightThresh = Math.max(0.02, p.kinematicHeightThreshold);
      wantLock =
        !curveDisabled &&
        ctx.isGrounded &&
        (leg.state === 'locked'
          ? footHeight <= heightThresh * 1.65 && fkPivotSpeedXZ <= speedThresh * 1.9
          : footHeight <= heightThresh && fkPivotSpeedXZ <= speedThresh);
      target.contactValue = wantLock ? 1 : 0;
      target.usedCurve = false;
    }

    // Clear safety-unplant anti-oscillation latch once the foot leaves contact or fully settles
    if (!wantLock) {
      leg.blockedUntilUncontact = false;
    }

    const lockWeight = THREE.MathUtils.clamp(p.lockWeight, 0, 1);
    const unplantRadius = Math.max(0.08, p.unplantRadius);
    const unplantAngleRad = THREE.MathUtils.degToRad(
      THREE.MathUtils.clamp(p.unplantAngleDeg, 5, 175),
    );
    const lockRotation = p.mode === 'lock_pos_rot';

    // 4) Foot lock state machine: free -> locked -> releasing -> free
    if (leg.state === 'free') {
      if (wantLock && !leg.blockedUntilUncontact) {
        leg.lockWorldPos.copy(_fkPivotWorldPos);
        leg.lockWorldQuat.copy(_fkFootWorldQuat);
        leg.releaseOffsetCompPos.set(0, 0, 0);
        leg.releaseVelCompPos.set(0, 0, 0);
        leg.releaseRotAngle = 0;
        leg.releaseRotVel = 0;
        leg.prevCompOffset.set(0, 0, 0);
        leg.compOffsetVel.set(0, 0, 0);
        leg.hasPrevCompOffset = false;
        leg.state = 'locked';
        leg.lockAlpha = 1;
      } else if (dt > 0 && leg.activeWeight > 0) {
        leg.activeWeight = Math.max(0, leg.activeWeight - dt * 18);
      }
    } else if (leg.state === 'releasing') {
      // Allow seamless replant only when NOT blocked by safety-unplant and residual is well settled
      const replantLim = unplantRadius * 0.28;
      if (
        wantLock &&
        !leg.blockedUntilUncontact &&
        leg.releaseOffsetCompPos.lengthSq() <= replantLim * replantLim
      ) {
        _blendedCompPos.addVectors(_fkFootCompPos, leg.releaseOffsetCompPos);
        _blendedWorldPos.copy(_blendedCompPos).applyMatrix4(ctx.charWorldMat);
        if (useBallPivot) {
          _ballToFootWorld.subVectors(_fkFootWorldPos, _fkBallWorldPos);
          leg.lockWorldPos.subVectors(_blendedWorldPos, _ballToFootWorld);
        } else {
          leg.lockWorldPos.copy(_blendedWorldPos);
        }
        _springQuatScratch.setFromAxisAngle(
          leg.releaseRotAxis,
          leg.releaseRotAngle,
        );
        leg.lockWorldQuat
          .copy(ctx.charWorldQuat)
          .multiply(_springQuatScratch)
          .multiply(_fkFootCompQuat)
          .normalize();
        leg.prevCompOffset.copy(leg.releaseOffsetCompPos);
        leg.compOffsetVel.copy(leg.releaseVelCompPos);
        leg.hasPrevCompOffset = true;
        leg.releaseOffsetCompPos.set(0, 0, 0);
        leg.releaseVelCompPos.set(0, 0, 0);
        leg.releaseRotAngle = 0;
        leg.releaseRotVel = 0;
        leg.state = 'locked';
        leg.lockAlpha = 1;
      }
    }

    if (leg.state === 'locked') {
      if (useBallPivot) {
        // Pin ball_l/r in world space; add current animated ball->foot vector for natural heel lift
        _ballToFootWorld.subVectors(_fkFootWorldPos, _fkBallWorldPos);
        _desiredFootWorldPos.addVectors(leg.lockWorldPos, _ballToFootWorld);
      } else {
        _desiredFootWorldPos.copy(leg.lockWorldPos);
      }

      let dx = _desiredFootWorldPos.x - _fkFootWorldPos.x;
      let dz = _desiredFootWorldPos.z - _fkFootWorldPos.z;
      let dy = Math.abs(_desiredFootWorldPos.y - _fkFootWorldPos.y);
      let horizDist = Math.hypot(dx, dz);

      // Gentle edge soft-drag in [78%, 100%] of unplantRadius cushions extreme pulls before unplant
      const softDragStart = unplantRadius * 0.78;
      if (horizDist > softDragStart && horizDist <= unplantRadius && dt > 0) {
        const edgeRatio =
          (horizDist - softDragStart) / Math.max(1e-4, unplantRadius - softDragStart);
        const dragAlpha = 1 - Math.exp(-edgeRatio * edgeRatio * 10 * dt);
        leg.lockWorldPos.x = THREE.MathUtils.lerp(
          leg.lockWorldPos.x,
          _fkPivotWorldPos.x,
          dragAlpha,
        );
        leg.lockWorldPos.z = THREE.MathUtils.lerp(
          leg.lockWorldPos.z,
          _fkPivotWorldPos.z,
          dragAlpha,
        );
        if (useBallPivot) {
          _desiredFootWorldPos.addVectors(leg.lockWorldPos, _ballToFootWorld);
        } else {
          _desiredFootWorldPos.copy(leg.lockWorldPos);
        }
        dx = _desiredFootWorldPos.x - _fkFootWorldPos.x;
        dz = _desiredFootWorldPos.z - _fkFootWorldPos.z;
        dy = Math.abs(_desiredFootWorldPos.y - _fkFootWorldPos.y);
        horizDist = Math.hypot(dx, dz);
      }

      // Track current component-space offset & smoothed velocity so release is C1 continuous
      _lockedCompPos
        .copy(_desiredFootWorldPos)
        .applyMatrix4(ctx.invCharWorldMat);
      _curCompOffset.subVectors(_lockedCompPos, _fkFootCompPos);
      if (leg.hasPrevCompOffset && dt > 1e-5) {
        _frameVelScratch
          .subVectors(_curCompOffset, leg.prevCompOffset)
          .divideScalar(dt);
        // Clamp extreme velocity spikes on pose jumps
        const spd = _frameVelScratch.length();
        if (spd > 4.5) _frameVelScratch.multiplyScalar(4.5 / spd);
        const velSmooth = 1 - Math.exp(-20 * dt);
        leg.compOffsetVel.lerp(_frameVelScratch, velSmooth);
      }
      leg.prevCompOffset.copy(_curCompOffset);
      leg.hasPrevCompOffset = true;

      const rotDiff = lockRotation
        ? leg.lockWorldQuat.angleTo(_fkFootWorldQuat)
        : 0;

      const safetyUnplant =
        horizDist > unplantRadius ||
        dy > unplantRadius * 1.15 ||
        (lockRotation && rotDiff > unplantAngleRad);

      if (!wantLock || safetyUnplant) {
        // Capture Component-Space residual + velocity into critically damped spring
        leg.releaseOffsetCompPos.copy(_curCompOffset);
        leg.releaseVelCompPos.copy(leg.compOffsetVel);

        if (lockRotation) {
          _lockedCompQuat
            .copy(ctx.invCharWorldQuat)
            .multiply(leg.lockWorldQuat)
            .normalize();
          _invFkCompQuat.copy(_fkFootCompQuat).invert();
          _springQuatScratch
            .copy(_lockedCompQuat)
            .multiply(_invFkCompQuat)
            .normalize();
          shortestArcQuat(_springQuatScratch);
          const sinHalf = Math.hypot(
            _springQuatScratch.x,
            _springQuatScratch.y,
            _springQuatScratch.z,
          );
          if (sinHalf > 1e-5) {
            leg.releaseRotAxis.set(
              _springQuatScratch.x / sinHalf,
              _springQuatScratch.y / sinHalf,
              _springQuatScratch.z / sinHalf,
            );
            leg.releaseRotAngle = 2 * Math.atan2(sinHalf, _springQuatScratch.w);
          } else {
            leg.releaseRotAxis.set(0, 1, 0);
            leg.releaseRotAngle = 0;
          }
          leg.releaseRotVel = 0;
        } else {
          leg.releaseRotAngle = 0;
          leg.releaseRotVel = 0;
        }
        if (safetyUnplant) {
          leg.blockedUntilUncontact = true;
        }
        leg.state = 'releasing';
      } else {
        // Smooth weight ramp-in (~0.035s) avoids sudden IK step on lock entry
        if (dt > 0) {
          leg.activeWeight = THREE.MathUtils.lerp(
            leg.activeWeight,
            1.0,
            1 - Math.exp(-32 * dt),
          );
        } else {
          leg.activeWeight = 1.0;
        }

        target.hasTarget = true;
        target.targetWorldPos.copy(_desiredFootWorldPos);
        target.targetCompPos.copy(_lockedCompPos);
        target.lockAnchorWorldPos.copy(leg.lockWorldPos);

        if (lockRotation) {
          target.hasTargetRotation = true;
          target.targetWorldQuat.copy(leg.lockWorldQuat);
          target.targetCompQuat
            .copy(ctx.invCharWorldQuat)
            .multiply(leg.lockWorldQuat)
            .normalize();
        }

        target.ikWeight = Math.max(target.ikWeight, lockWeight * leg.activeWeight);
        target.lockAlpha = leg.activeWeight;
        target.lockState = 'locked';
        target.offsetDistance = horizDist;
        return;
      }
    }

    if (leg.state === 'releasing') {
      if (dt > 0) {
        // Analytical critically damped spring: C1 velocity continuous, zero overshoot
        const omega = 4.2 / Math.max(0.03, p.releaseDuration);
        stepCriticallyDampedVec3(
          leg.releaseOffsetCompPos,
          leg.releaseVelCompPos,
          omega,
          dt,
        );
        if (Math.abs(leg.releaseRotAngle) > 1e-4 || Math.abs(leg.releaseRotVel) > 1e-4) {
          const [nextAng, nextAngVel] = stepCriticallyDampedScalar(
            leg.releaseRotAngle,
            leg.releaseRotVel,
            omega * 1.15,
            dt,
          );
          leg.releaseRotAngle = nextAng;
          leg.releaseRotVel = nextAngVel;
        }
      }

      const posLen = leg.releaseOffsetCompPos.length();
      const velLen = leg.releaseVelCompPos.length();
      const rotAng = Math.abs(leg.releaseRotAngle);

      if (posLen < 0.002 && velLen < 0.02 && rotAng < 0.008) {
        leg.releaseOffsetCompPos.set(0, 0, 0);
        leg.releaseVelCompPos.set(0, 0, 0);
        leg.releaseRotAngle = 0;
        leg.releaseRotVel = 0;
        leg.activeWeight = 0;
        leg.blockedUntilUncontact = false;
        leg.state = 'free';
        leg.lockAlpha = 0;
        target.lockState = 'free';
        target.lockAlpha = 0;
        target.offsetDistance = 0;
        return;
      }

      // Smoothly taper IK weight as residual approaches zero so releasing -> free has zero pop
      const posFactor = THREE.MathUtils.clamp(posLen / 0.025, 0, 1);
      const rotFactor = THREE.MathUtils.clamp(rotAng / 0.08, 0, 1);
      const residualFactor = Math.max(posFactor, rotFactor);
      const smoothWeight =
        residualFactor * residualFactor * (3 - 2 * residualFactor);
      leg.activeWeight = Math.min(leg.activeWeight, Math.max(smoothWeight, 0.05));

      leg.lockAlpha = THREE.MathUtils.clamp(
        Math.max(posLen / Math.max(0.05, unplantRadius * 0.45), rotAng / 0.5),
        0.04,
        1,
      );
      target.hasTarget = true;
      target.targetCompPos.addVectors(_fkFootCompPos, leg.releaseOffsetCompPos);
      target.targetWorldPos
        .copy(target.targetCompPos)
        .applyMatrix4(ctx.charWorldMat);
      target.lockAnchorWorldPos.copy(target.targetWorldPos);

      if (rotAng > 0.004) {
        target.hasTargetRotation = true;
        _springQuatScratch.setFromAxisAngle(
          leg.releaseRotAxis,
          leg.releaseRotAngle,
        );
        target.targetCompQuat
          .copy(_springQuatScratch)
          .multiply(_fkFootCompQuat)
          .normalize();
        target.targetWorldQuat
          .copy(ctx.charWorldQuat)
          .multiply(target.targetCompQuat)
          .normalize();
      }

      target.ikWeight = Math.max(target.ikWeight, lockWeight * smoothWeight);
      target.lockAlpha = leg.lockAlpha;
      target.lockState = 'releasing';
      target.offsetDistance = posLen;
      return;
    }

    target.lockState = 'free';
    target.lockAlpha = 0;
    target.offsetDistance = 0;
  }

  public drawDebug(debugDraw: DebugDraw, ctx: AnimEvalContext): void {
    if (!ctx.showFootLockDebug) return;
    const drawSide = (t: FootIKTarget) => {
      if (t.lockState === 'locked') {
        drawGroundCross(debugDraw, t.lockAnchorWorldPos, 0.075, DOJO_PALETTE.green500);
        debugDraw.drawWireSphere(t.lockAnchorWorldPos, 0.022, DOJO_PALETTE.green500, 10);
        // Pull vector from raw FK pivot to pinned world anchor
        debugDraw.addLine(
          t.fkPivotWorldPos,
          t.lockAnchorWorldPos,
          DOJO_PALETTE.yellow500,
        );
      } else if (t.lockState === 'releasing') {
        drawGroundCross(debugDraw, t.targetWorldPos, 0.055, DOJO_PALETTE.orange500);
        debugDraw.addLine(
          t.fkFootWorldPos,
          t.targetWorldPos,
          DOJO_PALETTE.orange400,
        );
      } else {
        debugDraw.drawWireSphere(t.fkPivotWorldPos, 0.016, DOJO_PALETTE.gray500, 8);
      }
    };
    drawSide(ctx.footTargets.left);
    drawSide(ctx.footTargets.right);
  }
}

/**
 * Terrain Ground Foot IK + Pelvis Drop Compensation Node (migrated from DojoEngine.applyFootIKPass).
 * Probes at each foot's locked XZ target when FootLockNode is active so locked feet conform
 * cleanly to slopes and stairs without floating or clipping.
 */
export class GroundFootIKPipelineNode implements AnimPipelineNode {
  public readonly type = 'ground_foot_ik' as const;
  public readonly phase: AnimPipelinePhase = 'post_physics';
  public label: string;
  public enabled = true;
  public params: GroundFootIKNodeParams;

  private smoothedPelvisOffsetY = 0;
  private smoothedFootOffsetL = 0;
  private smoothedFootOffsetR = 0;
  private lastHasHitL = false;
  private lastHasHitR = false;
  private readonly lastRayOriginL = new THREE.Vector3();
  private readonly lastRayEndL = new THREE.Vector3();
  private readonly lastHitNormalL = new THREE.Vector3(0, 1, 0);
  private readonly lastRayOriginR = new THREE.Vector3();
  private readonly lastRayEndR = new THREE.Vector3();
  private readonly lastHitNormalR = new THREE.Vector3(0, 1, 0);

  constructor(
    public readonly id: string,
    label: string,
    params: GroundFootIKNodeParams = DEFAULT_GROUND_FOOT_IK_PARAMS,
  ) {
    this.label = label;
    this.params = { ...DEFAULT_GROUND_FOOT_IK_PARAMS, ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = {
      ...DEFAULT_GROUND_FOOT_IK_PARAMS,
      ...(params as Partial<GroundFootIKNodeParams>),
    };
  }

  public onReset(): void {
    this.smoothedPelvisOffsetY = 0;
    this.smoothedFootOffsetL = 0;
    this.smoothedFootOffsetR = 0;
    this.lastHasHitL = false;
    this.lastHasHitR = false;
  }

  public evaluate(pose: Pose, ctx: AnimEvalContext): void {
    const limbs = ctx.limbIndices;
    const dt = ctx.dt > 0 ? ctx.dt : 1 / 60;
    const modelAllowsIK = ctx.modelMeta?.ik.enabled ?? true;

    if (
      !this.enabled ||
      !ctx.allowFootIK ||
      !modelAllowsIK ||
      !ctx.physics ||
      !ctx.isGrounded ||
      limbs.thighL < 0 ||
      limbs.calfL < 0 ||
      limbs.footL < 0 ||
      limbs.thighR < 0 ||
      limbs.calfR < 0 ||
      limbs.footR < 0
    ) {
      if (ctx.dt > 0) {
        const decay = Math.exp(-12 * ctx.dt);
        this.smoothedPelvisOffsetY *= decay;
        this.smoothedFootOffsetL *= decay;
        this.smoothedFootOffsetR *= decay;
      }
      this.lastHasHitL = false;
      this.lastHasHitR = false;
      return;
    }

    const p = this.params;
    const charPos = ctx.charWorldPos;
    const soleHeight = ctx.soleHeight;

    const probeSide = (
      footIdx: number,
      target: FootIKTarget,
      rayOriginOut: THREE.Vector3,
      rayEndOut: THREE.Vector3,
      hitNormalOut: THREE.Vector3,
    ): { hit: boolean; groundDeltaY: number; hitY: number; animCompY: number } => {
      pose.getComponentPosition(footIdx, _fkFootCompPos);
      _fkFootWorldPos.copy(_fkFootCompPos).applyMatrix4(ctx.charWorldMat);

      // Probe at locked XZ if FootLockNode produced a target, else FK XZ
      const probeX = target.hasTarget ? target.targetWorldPos.x : _fkFootWorldPos.x;
      const probeZ = target.hasTarget ? target.targetWorldPos.z : _fkFootWorldPos.z;

      _rayOrigin.set(probeX, charPos.y + p.rayStartOffset, probeZ);
      rayOriginOut.copy(_rayOrigin);

      const hit = ctx.physics!.raycast(
        _rayOrigin,
        _downDir,
        p.rayLength,
        ctx.characterCollider,
      );

      if (hit) {
        rayEndOut.copy(hit.point);
        hitNormalOut.copy(hit.normal);
        return {
          hit: true,
          groundDeltaY: THREE.MathUtils.clamp(
            hit.point.y - charPos.y,
            -p.maxFootOffset,
            p.maxFootOffset,
          ),
          hitY: hit.point.y,
          animCompY: _fkFootCompPos.y,
        };
      }

      rayEndOut.copy(_rayOrigin).addScaledVector(_downDir, p.rayLength);
      hitNormalOut.set(0, 1, 0);
      return {
        hit: false,
        groundDeltaY: 0,
        hitY: charPos.y,
        animCompY: _fkFootCompPos.y,
      };
    };

    const resL = probeSide(
      limbs.footL,
      ctx.footTargets.left,
      this.lastRayOriginL,
      this.lastRayEndL,
      this.lastHitNormalL,
    );
    const resR = probeSide(
      limbs.footR,
      ctx.footTargets.right,
      this.lastRayOriginR,
      this.lastRayEndR,
      this.lastHitNormalR,
    );
    this.lastHasHitL = resL.hit;
    this.lastHasHitR = resR.hit;

    if (!resL.hit && !resR.hit) return;

    const footSmooth = 1 - Math.exp(-Math.max(1, p.footSmoothSpeed) * dt);
    this.smoothedFootOffsetL = THREE.MathUtils.lerp(
      this.smoothedFootOffsetL,
      resL.hit ? resL.groundDeltaY : 0,
      footSmooth,
    );
    this.smoothedFootOffsetR = THREE.MathUtils.lerp(
      this.smoothedFootOffsetR,
      resR.hit ? resR.groundDeltaY : 0,
      footSmooth,
    );

    const disablePelvisVal = p.disablePelvisCurve
      ? ctx.curveValues[p.disablePelvisCurve]
      : undefined;
    const pelvisDisabled = disablePelvisVal !== undefined && disablePelvisVal >= 0.5;
    const desiredPelvisDrop = pelvisDisabled
      ? 0
      : Math.min(0, this.smoothedFootOffsetL, this.smoothedFootOffsetR);

    this.smoothedPelvisOffsetY = THREE.MathUtils.lerp(
      this.smoothedPelvisOffsetY,
      desiredPelvisDrop,
      1 - Math.exp(-Math.max(1, p.pelvisSmoothSpeed) * dt),
    );
    ctx.pelvisOffsetY = this.smoothedPelvisOffsetY;

    const applyGroundToTarget = (
      footIdx: number,
      target: FootIKTarget,
      probe: { hit: boolean; groundDeltaY: number; hitY: number; animCompY: number },
      smoothedOffset: number,
      hitNormalWorld: THREE.Vector3,
      curveOverrideName: string,
      disableFootCurve: string,
    ) => {
      if (!probe.hit) return;
      const disableFoot = ctx.curveValues[disableFootCurve];
      if (disableFoot !== undefined && disableFoot >= 0.5) return;

      pose.getComponentPosition(footIdx, _fkFootCompPos);
      _fkFootWorldPos.copy(_fkFootCompPos).applyMatrix4(ctx.charWorldMat);

      const curveWeight = ctx.curveValues[curveOverrideName];
      const heightAboveStance = Math.max(0, probe.animCompY - soleHeight);
      const groundWeight =
        (curveWeight !== undefined
          ? THREE.MathUtils.clamp(curveWeight, 0, 1)
          : THREE.MathUtils.clamp(1 - heightAboveStance * 3.2, 0.2, 1.0)) *
        THREE.MathUtils.clamp(p.weight, 0, 1);

      const groundAdaptedY = charPos.y + smoothedOffset + probe.animCompY;
      const minNoPenetrateY = probe.hitY + soleHeight * 0.85;

      if (target.hasTarget) {
        // Preserve FootLock XZ; adapt Y smoothly to slope height while preserving heel lift
        if (Math.abs(smoothedOffset) > 0.004) {
          target.targetWorldPos.y = Math.max(
            minNoPenetrateY,
            THREE.MathUtils.lerp(target.targetWorldPos.y, groundAdaptedY, 0.85),
          );
        } else if (target.targetWorldPos.y < minNoPenetrateY) {
          target.targetWorldPos.y = minNoPenetrateY;
        }
      } else {
        target.hasTarget = true;
        const desiredWorldY = Math.max(_fkFootWorldPos.y, groundAdaptedY);
        target.targetWorldPos.set(
          _fkFootWorldPos.x,
          desiredWorldY,
          _fkFootWorldPos.z,
        );
      }

      target.targetCompPos
        .copy(target.targetWorldPos)
        .applyMatrix4(ctx.invCharWorldMat);
      target.hasGroundHit = true;
      target.groundHitY = probe.hitY;
      target.groundDeltaY = smoothedOffset;
      target.groundNormalWorld.copy(hitNormalWorld);
      target.groundNormalComp
        .copy(hitNormalWorld)
        .applyQuaternion(ctx.invCharWorldQuat)
        .normalize();
      target.alignNormal = p.alignFootToSlope;
      target.ikWeight = Math.max(target.ikWeight, groundWeight);
    };

    applyGroundToTarget(
      limbs.footL,
      ctx.footTargets.left,
      resL,
      this.smoothedFootOffsetL,
      this.lastHitNormalL,
      'FootIK_L',
      'disableleftfootik',
    );
    applyGroundToTarget(
      limbs.footR,
      ctx.footTargets.right,
      resR,
      this.smoothedFootOffsetR,
      this.lastHitNormalR,
      'FootIK_R',
      'disablerightfootik',
    );
  }

  public drawDebug(debugDraw: DebugDraw, ctx: AnimEvalContext): void {
    if (!ctx.showIKRays) return;
    const drawRay = (
      origin: THREE.Vector3,
      end: THREE.Vector3,
      normal: THREE.Vector3,
      hasHit: boolean,
    ) => {
      debugDraw.addLine(
        origin,
        end,
        hasHit ? DOJO_PALETTE.green500 : DOJO_PALETTE.gray500,
      );
      if (hasHit) {
        _normalTip.copy(end).addScaledVector(normal, 0.22);
        debugDraw.addLine(end, _normalTip, DOJO_PALETTE.yellow500);
      }
    };
    if (this.lastRayOriginL.lengthSq() > 0 || this.lastHasHitL) {
      drawRay(
        this.lastRayOriginL,
        this.lastRayEndL,
        this.lastHitNormalL,
        this.lastHasHitL,
      );
    }
    if (this.lastRayOriginR.lengthSq() > 0 || this.lastHasHitR) {
      drawRay(
        this.lastRayOriginR,
        this.lastRayEndR,
        this.lastHitNormalR,
        this.lastHasHitR,
      );
    }
  }
}

/**
 * Single-Pass Leg IK Solver Node.
 * Applies pelvis height compensation once, then solves analytical Two-Bone IK per leg with
 * Soft-IK reach compression (no knee pop), FK-derived dynamic knee pole vector (no strafe
 * knee twist), and optional world-lock rotation + ground slope normal alignment.
 */
export class LegIKSolverPipelineNode implements AnimPipelineNode {
  public readonly type = 'leg_ik_solver' as const;
  public readonly phase: AnimPipelinePhase = 'post_physics';
  public label: string;
  public enabled = true;
  public params: LegIKSolverNodeParams;

  constructor(
    public readonly id: string,
    label: string,
    params: LegIKSolverNodeParams = DEFAULT_LEG_IK_SOLVER_PARAMS,
  ) {
    this.label = label;
    this.params = { ...DEFAULT_LEG_IK_SOLVER_PARAMS, ...params };
  }

  public configure(params: AnimBlueprintNodeParams): void {
    this.params = {
      ...DEFAULT_LEG_IK_SOLVER_PARAMS,
      ...(params as Partial<LegIKSolverNodeParams>),
    };
  }

  public onReset(): void {}

  public evaluate(pose: Pose, ctx: AnimEvalContext): void {
    if (!this.enabled) return;
    const limbs = ctx.limbIndices;
    const skeleton = ctx.skeleton;
    const p = this.params;
    const globalWeight = THREE.MathUtils.clamp(p.weight, 0, 1);
    if (globalWeight <= 1e-4) return;

    // 1) Apply pelvis vertical offset once before leg IK
    if (limbs.pelvis >= 0 && Math.abs(ctx.pelvisOffsetY) > 1e-4) {
      pose.getLocalPos(limbs.pelvis, _pelvisPos);
      _pelvisPos.y += ctx.pelvisOffsetY;
      pose.setLocalPos(limbs.pelvis, _pelvisPos);
      pose.computeComponentSpace(skeleton, limbs.pelvis);
    }

    // 2) Solve each leg once from merged FootIKTarget channel
    const solveSide = (
      upper: number,
      mid: number,
      end: number,
      target: FootIKTarget,
    ) => {
      if (
        upper < 0 ||
        mid < 0 ||
        end < 0 ||
        !target.hasTarget ||
        target.ikWeight <= 1e-4
      ) {
        return;
      }

      // Refresh target component position from world target (invariant to pelvis drop)
      target.targetCompPos
        .copy(target.targetWorldPos)
        .applyMatrix4(ctx.invCharWorldMat);

      if (p.useDynamicKneePole) {
        computeDynamicKneePole(
          pose,
          upper,
          mid,
          end,
          _defaultKneePole,
          _kneePoleScratch,
        );
      } else {
        _kneePoleScratch.copy(_defaultKneePole);
      }

      solveTwoBoneIK(pose, skeleton, {
        upperBoneIdx: upper,
        midBoneIdx: mid,
        endBoneIdx: end,
        targetCompPos: target.targetCompPos,
        poleCompDir: _kneePoleScratch,
        desiredEndCompRot: target.hasTargetRotation
          ? target.targetCompQuat
          : undefined,
        endAlignNormalComp: target.alignNormal
          ? target.groundNormalComp
          : undefined,
        softExtensionStart: p.softExtensionStart,
        maxExtensionRatio: p.maxExtensionRatio,
        weight: THREE.MathUtils.clamp(target.ikWeight * globalWeight, 0, 1),
      });
    };

    solveSide(limbs.thighL, limbs.calfL, limbs.footL, ctx.footTargets.left);
    solveSide(limbs.thighR, limbs.calfR, limbs.footR, ctx.footTargets.right);
  }
}

export class OutputPosePipelineNode implements AnimPipelineNode {
  public readonly type = 'output_pose' as const;
  public readonly phase: AnimPipelinePhase = 'post_physics';
  public label: string;
  public enabled = true;

  constructor(
    public readonly id: string,
    label: string,
  ) {
    this.label = label;
  }

  public configure(_params: AnimBlueprintNodeParams): void {}
  public onReset(): void {}
  public evaluate(_pose: Pose, _ctx: AnimEvalContext): void {}
}

export function createPipelineNodeFromDef(def: {
  id: string;
  type: AnimBlueprintNodeType;
  label?: string;
  enabled: boolean;
  params: AnimBlueprintNodeParams;
}): AnimPipelineNode {
  const meta = ANIM_NODE_TYPE_CATALOG[def.type];
  const label = def.label?.trim() || meta.title;
  let node: AnimPipelineNode;
  switch (def.type) {
    case 'motion_matching':
      node = new MotionMatchingPipelineNode(
        def.id,
        label,
        def.params as MotionMatchingNodeParams,
      );
      break;
    case 'locomotion_blendspace':
      node = new LocomotionBlendSpacePipelineNode(
        def.id,
        label,
        def.params as LocomotionBlendSpaceNodeParams,
      );
      break;
    case 'clip_player':
      node = new ClipPlayerPipelineNode(
        def.id,
        label,
        def.params as ClipPlayerNodeParams,
      );
      break;
    case 'inertialization':
      node = new InertializationPipelineNode(
        def.id,
        label,
        def.params as InertializationNodeParams,
      );
      break;
    case 'pose_blend':
      node = new PoseBlendPipelineNode(
        def.id,
        label,
        def.params as PoseBlendNodeParams,
      );
      break;
    case 'foot_lock':
      node = new FootLockPipelineNode(
        def.id,
        label,
        def.params as FootLockNodeParams,
      );
      break;
    case 'ground_foot_ik':
      node = new GroundFootIKPipelineNode(
        def.id,
        label,
        def.params as GroundFootIKNodeParams,
      );
      break;
    case 'leg_ik_solver':
      node = new LegIKSolverPipelineNode(
        def.id,
        label,
        def.params as LegIKSolverNodeParams,
      );
      break;
    case 'output_pose':
    default:
      node = new OutputPosePipelineNode(def.id, label);
      break;
  }
  node.enabled = def.enabled;
  return node;
}
