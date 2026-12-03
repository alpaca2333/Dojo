import * as THREE from 'three';

const _upAxis = new THREE.Vector3(0, 1, 0);
const _rawWorldVel = new THREE.Vector3();
const _targetVel = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');

function normalizeAngleRad(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

export interface RootMotionSteererConfig {
  /**
   * How strongly grounded moving Root Motion direction aligns toward desired input [0..1].
   * 0 = keep raw clip direction, 1 = full alignment to player input while preserving clip speed.
   */
  directionSteeringStrength: number;
  /** Maximum horizontal velocity turn rate (rad/s) at run speed for smooth curved arcs. */
  maxVelocityTurnRate: number;
  /** Exponential tracking rate (1/s) for animation speed magnitude during normal playback. */
  speedTrackRate: number;
  /** Softened speed tracking rate (1/s) during a Pose Jump transition window. */
  jumpSpeedTrackRate: number;
  /** Exponential vector tracking rate (1/s) during 180-deg pivot reversals or low-speed starts. */
  pivotTrackRate: number;
  /** Exponential direction convergence rate (1/s) before maxVelocityTurnRate clamping. */
  directionTrackRate: number;
  /** Lateral velocity damping [0..1] during pivots (0 = strip all sideways drift, 1 = keep raw). */
  pivotLateralRetention: number;
  /** Minimum guaranteed braking deceleration (m/s^2) when player releases input. */
  minBrakingDecel: number;
  /** Maximum braking deceleration cap (m/s^2) so instant jump-to-idle still eases smoothly. */
  maxBrakingDecel: number;
  /** Constant facing turn rate (rad/s) during starts when clip lacks Root Rotation (matched to TrajectoryPredictor). */
  startFacingTurnRate: number;
  /** Constant facing turn rate (rad/s) during steady cruising turns when clip lacks Root Rotation. */
  cruiseFacingTurnRate: number;
  /** Horizontal air acceleration (m/s^2) when airborne. */
  airControlAccel: number;
}

export const DEFAULT_ROOT_MOTION_STEERER_CONFIG: RootMotionSteererConfig = {
  directionSteeringStrength: 0.94,
  maxVelocityTurnRate: 7.2,
  speedTrackRate: 24.0,
  jumpSpeedTrackRate: 14.0,
  pivotTrackRate: 14.5,
  directionTrackRate: 16.0,
  pivotLateralRetention: 0.22,
  minBrakingDecel: 8.0,
  maxBrakingDecel: 34.0,
  startFacingTurnRate: 4.4,
  cruiseFacingTurnRate: 6.8,
  airControlAccel: 4.5,
};

export interface RootMotionSteerInput {
  dt: number;
  rawDeltaPos: THREE.Vector3;
  rawDeltaRot: THREE.Quaternion;
  charQuat: THREE.Quaternion;
  moveInputDir: THREE.Vector3;
  isGrounded: boolean;
  isPivoting: boolean;
  didJump: boolean;
  jumpBlendTime: number;
  targetMaxSpeed: number;
  /** Optional world yaw (rad) to lock character facing to (Target Lock / Strafe mode). */
  desiredFacingYaw?: number;
}

/**
 * Continuous world-space Root Motion velocity smoother & direction steerer.
 *
 * Preserves authentic animation locomotion speed cadence (start acceleration,
 * stride speed, braking deceleration) while guaranteeing C1-smooth trajectory
 * direction across Motion Matching pose jumps, keyboard step turns, stops,
 * pivots, and airborne arcs.
 */
export class RootMotionSteerer {
  public readonly config: RootMotionSteererConfig;

  private readonly currentVel = new THREE.Vector3();
  private smoothedYawRate = 0;
  private jumpBlendRemaining = 0;

  constructor(config: Partial<RootMotionSteererConfig> = {}) {
    this.config = { ...DEFAULT_ROOT_MOTION_STEERER_CONFIG, ...config };
  }

  public reset(initialVel?: THREE.Vector3): void {
    if (initialVel) {
      this.currentVel.set(initialVel.x, 0, initialVel.z);
    } else {
      this.currentVel.set(0, 0, 0);
    }
    this.smoothedYawRate = 0;
    this.jumpBlendRemaining = 0;
  }

  /**
   * Synchronizes internal horizontal velocity with post-collision physics velocity
   * (e.g., when sliding along a wall or switching drive modes live).
   */
  public syncWorldVelocity(actualVel: THREE.Vector3): void {
    if (Number.isFinite(actualVel.x) && Number.isFinite(actualVel.z)) {
      this.currentVel.set(actualVel.x, 0, actualVel.z);
    }
  }

  /**
   * Computes continuous world horizontal velocity and conflict-free capsule facing
   * for the current simulation step. Zero allocations.
   */
  public step(
    input: RootMotionSteerInput,
    outWorldVel: THREE.Vector3,
    outFacingQuat: THREE.Quaternion,
  ): void {
    const {
      dt,
      rawDeltaPos,
      rawDeltaRot,
      charQuat,
      moveInputDir,
      isGrounded,
      isPivoting,
      didJump,
      jumpBlendTime,
      targetMaxSpeed,
      desiredFacingYaw,
    } = input;

    if (dt <= 1e-5) {
      outWorldVel.copy(this.currentVel);
      outFacingQuat.copy(charQuat);
      return;
    }

    const cfg = this.config;
    const invDt = 1 / dt;

    if (didJump) {
      const windowSec = THREE.MathUtils.clamp(jumpBlendTime * 0.85, 0.08, 0.22);
      if (windowSec > this.jumpBlendRemaining) {
        this.jumpBlendRemaining = windowSec;
      }
    } else if (this.jumpBlendRemaining > 0) {
      this.jumpBlendRemaining = Math.max(0, this.jumpBlendRemaining - dt);
    }

    // 1) Decode raw animation Root Motion velocity & yaw rate in world space
    _rawWorldVel.copy(rawDeltaPos).applyQuaternion(charQuat).multiplyScalar(invDt);
    _rawWorldVel.y = 0;
    const rmSpeed = Math.hypot(_rawWorldVel.x, _rawWorldVel.z);

    _tmpEuler.setFromQuaternion(rawDeltaRot, 'YXZ');
    const rawYawRate = THREE.MathUtils.clamp(_tmpEuler.y * invDt, -12, 12);
    const yawRateAlpha = 1 - Math.exp(-14.0 * dt);
    this.smoothedYawRate = THREE.MathUtils.lerp(
      this.smoothedYawRate,
      rawYawRate,
      yawRateAlpha,
    );

    const prevSpeed = Math.hypot(this.currentVel.x, this.currentVel.z);
    const hasPrevDir = prevSpeed > 0.08;
    const prevDirX = hasPrevDir ? this.currentVel.x / prevSpeed : 0;
    const prevDirZ = hasPrevDir ? this.currentVel.z / prevSpeed : 1;

    const inputLen = Math.min(1, Math.hypot(moveInputDir.x, moveInputDir.z));
    const hasInput = inputLen > 0.01;
    const inDirX = hasInput ? moveInputDir.x / inputLen : 0;
    const inDirZ = hasInput ? moveInputDir.z / inputLen : 0;

    let reversing = false;

    // 2) Construct steered target horizontal velocity by movement regime
    if (!isGrounded) {
      // Airborne: preserve horizontal launch momentum + light air steering.
      // Never inject clip Root Motion into airborne velocity (e.g. a stationary vertical jump
      // must stay vertical even if an airborne clip carries residual horizontal root motion).
      _targetVel.copy(this.currentVel);
      if (hasInput) {
        const maxAirSpeed = Math.max(prevSpeed, targetMaxSpeed);
        _targetVel.x += inDirX * cfg.airControlAccel * inputLen * dt;
        _targetVel.z += inDirZ * cfg.airControlAccel * inputLen * dt;
        const airSpd = Math.hypot(_targetVel.x, _targetVel.z);
        if (airSpd > maxAirSpeed && airSpd > 1e-4) {
          const s = maxAirSpeed / airSpd;
          _targetVel.x *= s;
          _targetVel.z *= s;
        }
      }
    } else if (hasInput) {
      const dotPrevIn = hasPrevDir ? prevDirX * inDirX + prevDirZ * inDirZ : 1.0;
      reversing = isPivoting || (prevSpeed > 0.6 && dotPrevIn <= -0.35);

      if (reversing) {
        // 180-deg pivot: keep axial deceleration/re-acceleration of clip, damp sideways drift
        const vAlong = _rawWorldVel.x * inDirX + _rawWorldVel.z * inDirZ;
        const latX = _rawWorldVel.x - vAlong * inDirX;
        const latZ = _rawWorldVel.z - vAlong * inDirZ;
        _targetVel.set(
          vAlong * inDirX + latX * cfg.pivotLateralRetention,
          0,
          vAlong * inDirZ + latZ * cfg.pivotLateralRetention,
        );
      } else if (rmSpeed > 0.025) {
        // Normal grounded locomotion: preserve animation speed rhythm, steer direction toward input
        const rmDirX = _rawWorldVel.x / rmSpeed;
        const rmDirZ = _rawWorldVel.z / rmSpeed;
        const dotRmIn = rmDirX * inDirX + rmDirZ * inDirZ;

        if (dotRmIn <= 0.1 || cfg.directionSteeringStrength >= 0.999) {
          // Never allow an opposing or near-perpendicular clip to jerk away from player input
          _targetVel.set(inDirX * rmSpeed, 0, inDirZ * rmSpeed);
        } else {
          const rmAngle = Math.atan2(rmDirX, rmDirZ);
          const inAngle = Math.atan2(inDirX, inDirZ);
          const steeredAngle =
            rmAngle +
            normalizeAngleRad(inAngle - rmAngle) * cfg.directionSteeringStrength;
          _targetVel.set(
            Math.sin(steeredAngle) * rmSpeed,
            0,
            Math.cos(steeredAngle) * rmSpeed,
          );
        }
      } else {
        _targetVel.set(0, 0, 0);
      }
    } else {
      // Grounded braking / stopping / idle (no input)
      if (rmSpeed <= 0.02) {
        _targetVel.set(0, 0, 0);
      } else if (prevSpeed > 0.14) {
        // Braking from motion: follow Stop clip deceleration speed along continuous momentum heading
        _targetVel.set(prevDirX * rmSpeed, 0, prevDirZ * rmSpeed);
      } else {
        // Already at rest (idle micro-motion)
        _targetVel.copy(_rawWorldVel);
      }
    }

    // 3) Advance continuous velocity state (polar turn-rate-bounded vs vector pivot/low-speed)
    const targetSpeed = Math.hypot(_targetVel.x, _targetVel.z);
    const inJumpWindow = this.jumpBlendRemaining > 0;
    const effSpeedRate = inJumpWindow
      ? cfg.jumpSpeedTrackRate
      : cfg.speedTrackRate;

    if (!isGrounded) {
      this.currentVel.copy(_targetVel);
    } else if (!hasInput) {
      // Crisp, monotonic braking with zero exponential lag:
      // - Preserves continuous momentum direction (no Stop clip kinks)
      // - Never re-accelerates on Stop pose jumps (prevents Run_Stop <-> Walk_Stop ping-pong)
      // - Follows authentic Stop clip deceleration tightly inside [minBrakingDecel, maxBrakingDecel]
      if (prevSpeed <= 0.08 && rmSpeed <= 0.12) {
        this.currentVel.set(0, 0, 0);
      } else if (prevSpeed > 0.08) {
        const cappedRmSpeed = Math.min(prevSpeed, rmSpeed);
        const minAllowedNext = Math.max(0, prevSpeed - cfg.maxBrakingDecel * dt);
        const maxAllowedNext = Math.max(0, prevSpeed - cfg.minBrakingDecel * dt);
        const nextSpeed = THREE.MathUtils.clamp(
          cappedRmSpeed,
          minAllowedNext,
          maxAllowedNext,
        );
        if (nextSpeed < 0.06 && rmSpeed < 0.12) {
          this.currentVel.set(0, 0, 0);
        } else {
          this.currentVel.set(prevDirX * nextSpeed, 0, prevDirZ * nextSpeed);
        }
      } else {
        const alpha = 1 - Math.exp(-cfg.speedTrackRate * dt);
        this.currentVel.lerp(_targetVel, alpha);
        this.currentVel.y = 0;
        if (this.currentVel.lengthSq() < 0.0004) {
          this.currentVel.set(0, 0, 0);
        }
      }
    } else if (
      !reversing &&
      prevSpeed > 0.18 &&
      targetSpeed > 0.18
    ) {
      const prevAngle = Math.atan2(this.currentVel.x, this.currentVel.z);
      const targetAngle = Math.atan2(_targetVel.x, _targetVel.z);
      const angleDiff = normalizeAngleRad(targetAngle - prevAngle);

      // Scale turn rate slightly by speed so walks pivot briskly and sprints carve weighty arcs
      const speedTurnScale = THREE.MathUtils.clamp(
        1.15 - (prevSpeed / 7.5) * 0.35,
        0.72,
        1.2,
      );
      const maxAngleStep = cfg.maxVelocityTurnRate * speedTurnScale * dt;
      const desiredStep = angleDiff * (1 - Math.exp(-cfg.directionTrackRate * dt));
      const angleStep = THREE.MathUtils.clamp(
        desiredStep,
        -maxAngleStep,
        maxAngleStep,
      );
      const nextAngle = prevAngle + angleStep;

      const speedAlpha = 1 - Math.exp(-effSpeedRate * dt);
      const nextSpeed = THREE.MathUtils.lerp(prevSpeed, targetSpeed, speedAlpha);

      this.currentVel.set(
        Math.sin(nextAngle) * nextSpeed,
        0,
        Math.cos(nextAngle) * nextSpeed,
      );
    } else {
      const vecRate = reversing
        ? cfg.pivotTrackRate
        : inJumpWindow
          ? cfg.jumpSpeedTrackRate
          : cfg.speedTrackRate;
      const alpha = 1 - Math.exp(-vecRate * dt);
      this.currentVel.lerp(_targetVel, alpha);
      this.currentVel.y = 0;
      if (targetSpeed < 0.01 && this.currentVel.lengthSq() < 0.0004) {
        this.currentVel.set(0, 0, 0);
      }
    }

    outWorldVel.copy(this.currentVel);

    // 4) Compute Motion-Model-aligned, Root-Rotation-first capsule facing
    _fwd.set(0, 0, 1).applyQuaternion(charQuat);
    const curYaw = Math.atan2(_fwd.x, _fwd.z);
    const appliedSpeed = Math.hypot(this.currentVel.x, this.currentVel.z);

    // Detect if the active animation itself drives root yaw (e.g. Reface_Start_180 / 090, TurnInPlace)
    const clipHasRootRotation =
      Math.abs(rawYawRate) > 0.25 || Math.abs(this.smoothedYawRate) > 0.35;
    const activeClipYawRate = inJumpWindow ? this.smoothedYawRate : rawYawRate;

    let nextYaw = curYaw;
    if (desiredFacingYaw !== undefined && Number.isFinite(desiredFacingYaw)) {
      // Target Lock / Strafe mode: always face camera forward direction smoothly & tightly
      const yawDiff = normalizeAngleRad(desiredFacingYaw - curYaw);
      const alpha = 1 - Math.exp(-16.0 * dt);
      nextYaw = curYaw + yawDiff * alpha;
    } else if (isGrounded && reversing && hasInput) {
      // During 180-deg running Pivot, let clip yaw lead + gentle assist toward new input
      const inputYaw = Math.atan2(inDirX, inDirZ);
      const afterClipYaw = curYaw + activeClipYawRate * dt;
      const remDiff = normalizeAngleRad(inputYaw - afterClipYaw);
      const maxAssist = 2.6 * dt;
      nextYaw =
        afterClipYaw + THREE.MathUtils.clamp(remDiff, -maxAssist, maxAssist);
    } else if (hasInput) {
      const targetYaw =
        appliedSpeed > 0.4
          ? Math.atan2(this.currentVel.x, this.currentVel.z)
          : Math.atan2(inDirX, inDirZ);
      const curDiff = normalizeAngleRad(targetYaw - curYaw);

      if (clipHasRootRotation) {
        // Clip owns the turn (e.g. Reface_Start_F_L_180): follow clip Root Rotation 1:1
        // so capsule facing never outruns the animation and breaks Continuing Pose
        const afterClipYaw = curYaw + activeClipYawRate * dt;
        const remDiff = normalizeAngleRad(targetYaw - afterClipYaw);
        const clipHelps = activeClipYawRate * curDiff > 0;
        const maxResidual = (clipHelps ? 1.0 : 2.5) * dt;
        nextYaw =
          afterClipYaw +
          THREE.MathUtils.clamp(remDiff, -maxResidual, maxResidual);
      } else {
        // No root rotation in clip (e.g. straight Loop curving): rotate at constant angular
        // speed matched to TrajectoryPredictor (QInterpConstantTo)
        const turnRate =
          appliedSpeed > 2.2
            ? cfg.cruiseFacingTurnRate
            : cfg.startFacingTurnRate;
        const maxStep = turnRate * dt;
        nextYaw = curYaw + THREE.MathUtils.clamp(curDiff, -maxStep, maxStep);
      }
    } else if (appliedSpeed > 0.15) {
      // Grounded braking: keep facing steady along continuous travel heading
      const travelYaw = Math.atan2(this.currentVel.x, this.currentVel.z);
      const yawDiff = normalizeAngleRad(travelYaw - curYaw);
      const maxStep = 3.5 * dt;
      nextYaw = curYaw + THREE.MathUtils.clamp(yawDiff, -maxStep, maxStep);
    } else {
      // Idle / Turn-In-Place: preserve clip root rotation cleanly
      nextYaw = curYaw + activeClipYawRate * dt;
    }

    outFacingQuat.setFromAxisAngle(_upAxis, nextYaw);
  }
}
