import * as THREE from 'three';
import {
  TrajectoryPredictorConfig,
  TransformTrajectory,
  TransformTrajectorySample,
} from './MotionMatchingTypes';

/**
 * Default trajectory prediction parameters calibrated directly to GASP `.danim`
 * Root Motion curves (Walk / Run / Sprint Starts & Stops in Dojo meters/s):
 * - Acceleration ~ 6.8 m/s^2 (matches Walk/Run/Sprint Start 0.35s & 0.70s curves)
 * - GroundFriction ~ 5.0 (smooth lateral turning arcs)
 * - BrakingDeceleration ~ 17.5 m/s^2 + BrakingFriction ~ 0.8
 *   (matches GASP Walk Stop 0.13s/0.15m, Run Stop 0.28s/0.62m, Sprint Stop 0.33s/1.14m)
 * - RotateTowardsMovementSpeed ~ 4.4 rad/s constant rate (matches GASP Reface Start 90/180)
 * - BendVelocityTowardsAcceleration = 0.0 (UE 5.8 default, preserves turn curvature)
 * - MaxControllerYawRate = 110 deg/s (covers GASP Run/Sprint Turn 90 curved arcs)
 */
export const DEFAULT_TRAJECTORY_CONFIG: TrajectoryPredictorConfig = {
  historyCount: 10,
  historySampleInterval: 0.04,
  predictionCount: 12,
  predictionSampleInterval: 0.1,
  maxWalkSpeed: 2.0,
  maxRunSpeed: 5.0,
  acceleration: 6.8,
  groundFriction: 5.0,
  brakingDeceleration: 17.5,
  brakingFriction: 0.8,
  rotateTowardsMovementSpeed: 4.4,
  bendVelocityTowardsAcceleration: 0.0,
  maxControllerYawRate: THREE.MathUtils.degToRad(110),
};

const _vel = new THREE.Vector3();
const _velBefore = new THREE.Vector3();
const _acc = new THREE.Vector3();
const _accDir = new THREE.Vector3();
const _prevVel = new THREE.Vector3();
const _revAccel = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _facing = new THREE.Quaternion();
const _fwd = new THREE.Vector3();
const _stepYawQuat = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _pA = new THREE.Vector3();
const _pB = new THREE.Vector3();
const _qA = new THREE.Quaternion();
const _qB = new THREE.Quaternion();

function normalizeAngleRad(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

/**
 * Character movement trajectory history + future ground/air prediction.
 * Directly modeled after UE 5.8 UPoseSearchTrajectoryLibrary & FPoseSearchTrajectoryData:
 * - Tracks controller/view yaw rate and rotates future acceleration & facing each step
 *   to predict true curved arcs when steering.
 * - Integrates CMC-faithful ground acceleration, lateral friction turning, and braking deceleration.
 * - Integrates ballistic gravity in mid-air for 3D Jump schemas.
 */
export class TrajectoryPredictor {
  public readonly config: TrajectoryPredictorConfig;
  public readonly trajectory: TransformTrajectory = { samples: [] };

  private historyTimer = 0;
  private initialized = false;
  private hasLastControllerYaw = false;
  private lastControllerYaw = 0;
  private smoothedControllerYawRate = 0;

  constructor(config: Partial<TrajectoryPredictorConfig> = {}) {
    this.config = { ...DEFAULT_TRAJECTORY_CONFIG, ...config };
  }

  public reset(position: THREE.Vector3, facing: THREE.Quaternion): void {
    const {
      historyCount,
      historySampleInterval,
      predictionCount,
      predictionSampleInterval,
    } = this.config;

    const total = historyCount + 1 + predictionCount;
    this.trajectory.samples = [];

    for (let i = 0; i < total; i++) {
      let t = 0;
      if (i < historyCount) {
        t = (i - historyCount) * historySampleInterval;
      } else if (i === historyCount) {
        t = 0;
      } else {
        t = (i - historyCount) * predictionSampleInterval;
      }
      this.trajectory.samples.push({
        position: position.clone(),
        facing: facing.clone().normalize(),
        accumulatedSeconds: t,
      });
    }
    this.historyTimer = 0;
    this.hasLastControllerYaw = false;
    this.smoothedControllerYawRate = 0;
    this.initialized = true;
  }

  public getControllerYawRate(): number {
    return this.smoothedControllerYawRate;
  }

  /**
   * Advances history ring and simulates future movement trajectory based on
   * live character state, player movement intent, and controller yaw rate.
   */
  public update(
    dt: number,
    currentPos: THREE.Vector3,
    currentFacing: THREE.Quaternion,
    currentVelocity: THREE.Vector3,
    desiredInputDir: THREE.Vector3,
    isSprinting: boolean,
    targetMaxSpeed?: number,
    controllerYawRad?: number,
    isGrounded = true,
    desiredFacingYawRad?: number,
  ): void {
    if (!this.initialized) {
      this.reset(currentPos, currentFacing);
    }

    const cfg = this.config;
    const hCount = cfg.historyCount;
    const pCount = cfg.predictionCount;
    const samples = this.trajectory.samples;

    // 0) Update Controller Yaw Rate (UE 5.8 FPoseSearchTrajectoryData::UpdateData)
    if (controllerYawRad !== undefined && Number.isFinite(controllerYawRad)) {
      if (this.hasLastControllerYaw && dt > 1e-4) {
        const deltaYaw = normalizeAngleRad(
          controllerYawRad - this.lastControllerYaw,
        );
        const maxRate =
          cfg.maxControllerYawRate ?? THREE.MathUtils.degToRad(110);
        const rawRate = THREE.MathUtils.clamp(
          deltaYaw / dt,
          -maxRate,
          maxRate,
        );
        const alpha = 1 - Math.exp(-16 * dt);
        this.smoothedControllerYawRate = THREE.MathUtils.lerp(
          this.smoothedControllerYawRate,
          rawRate,
          alpha,
        );
        if (Math.abs(this.smoothedControllerYawRate) < 0.01) {
          this.smoothedControllerYawRate = 0;
        }
      }
      this.lastControllerYaw = controllerYawRad;
      this.hasLastControllerYaw = true;
    } else if (dt > 0) {
      this.smoothedControllerYawRate *= Math.exp(-16 * dt);
    }

    // 1) Update History Samples (indices 0 .. hCount - 1) with exact timestamps
    if (dt > 0) {
      for (let i = 0; i < hCount; i++) {
        samples[i].accumulatedSeconds -= dt;
      }
      this.historyTimer += dt;
      if (this.historyTimer >= cfg.historySampleInterval) {
        // Shift history back by one slot (preserving exact aged timestamps)
        for (let i = 0; i < hCount - 1; i++) {
          samples[i].position.copy(samples[i + 1].position);
          samples[i].facing.copy(samples[i + 1].facing);
          samples[i].accumulatedSeconds = samples[i + 1].accumulatedSeconds;
        }
        // Record previous frame's current sample (which was exactly `dt` seconds ago!)
        samples[hCount - 1].position.copy(samples[hCount].position);
        samples[hCount - 1].facing.copy(samples[hCount].facing);
        samples[hCount - 1].accumulatedSeconds = -dt;
        this.historyTimer = 0;
      }
    }

    // 2) Update Current Sample (index hCount, t = 0)
    const cur = samples[hCount];
    cur.position.copy(currentPos);
    cur.facing.copy(currentFacing).normalize();
    cur.accumulatedSeconds = 0;

    // 3) Compute target acceleration from player input
    const inputMag = Math.min(1, desiredInputDir.length());
    const maxSpeed =
      targetMaxSpeed !== undefined
        ? targetMaxSpeed
        : isSprinting
          ? cfg.maxRunSpeed
          : cfg.maxWalkSpeed;
    if (inputMag > 0.01) {
      _acc
        .copy(desiredInputDir)
        .multiplyScalar(
          (cfg.acceleration / Math.max(inputMag, 1e-4)) * inputMag,
        );
      _acc.y = 0;
    } else {
      _acc.set(0, 0, 0);
    }

    // 4) Simulate Future Ground / Air Movement Prediction
    _pos.copy(currentPos);
    if (isGrounded) {
      _vel.set(currentVelocity.x, 0, currentVelocity.z);
    } else {
      _vel.copy(currentVelocity);
    }
    _facing.copy(currentFacing).normalize();

    if (
      isGrounded &&
      cfg.bendVelocityTowardsAcceleration > 0 &&
      _acc.lengthSq() > 1e-4
    ) {
      const speed = _vel.length();
      if (speed > 0.05) {
        _accDir.copy(_acc).normalize();
        const bend = THREE.MathUtils.clamp(
          cfg.bendVelocityTowardsAcceleration,
          0,
          1,
        );
        _vel
          .normalize()
          .lerp(_accDir, bend)
          .normalize()
          .multiplyScalar(speed);
      }
    }

    const subSteps = 2;
    const stepDt = cfg.predictionSampleInterval / subSteps;
    const baseYawRate = this.smoothedControllerYawRate;
    const hasLockedFacing =
      desiredFacingYawRad !== undefined && Number.isFinite(desiredFacingYawRad);
    let predTargetFacingYaw = hasLockedFacing ? desiredFacingYawRad! : 0;
    let simTime = 0;

    for (let i = 1; i <= pCount; i++) {
      for (let s = 0; s < subSteps; s++) {
        simTime += stepDt;

        if (isGrounded) {
          // Rotate desired acceleration & facing by controller yaw rate (UE 5.8 curved arc prediction)
          if (Math.abs(baseYawRate) > 1e-4) {
            // Gently decay predicted turn rate over long horizon to avoid tight spirals at +1.2s
            const stepYaw = baseYawRate * Math.exp(-0.35 * simTime) * stepDt;
            _stepYawQuat.setFromAxisAngle(_up, stepYaw);
            if (_acc.lengthSq() > 1e-6) {
              _acc.applyQuaternion(_stepYawQuat);
            }
            if (hasLockedFacing) {
              predTargetFacingYaw = normalizeAngleRad(
                predTargetFacingYaw + stepYaw,
              );
            } else {
              _facing.premultiply(_stepYawQuat).normalize();
            }
          }

          _velBefore.copy(_vel);
          this.stepGroundPrediction(stepDt, _vel, _acc, maxSpeed);
          // Trapezoidal integration matches continuous acceleration/braking distance without Euler lag
          _pos.addScaledVector(_velBefore, 0.5 * stepDt);
          _pos.addScaledVector(_vel, 0.5 * stepDt);

          if (hasLockedFacing) {
            // Target Lock / Strafe mode: facing stays aligned to camera forward regardless of travel dir
            _fwd.set(0, 0, 1).applyQuaternion(_facing);
            const curYaw = Math.atan2(_fwd.x, _fwd.z);
            const diff = normalizeAngleRad(predTargetFacingYaw - curYaw);
            const maxStep = 12.0 * stepDt;
            const nextYaw =
              curYaw + THREE.MathUtils.clamp(diff, -maxStep, maxStep);
            _facing.setFromAxisAngle(_up, nextYaw);
          } else {
            // Rotate facing towards acceleration/movement at constant angular velocity
            // (UE 5.8 FPoseSearchTrajectoryData QInterpConstantTo, calibrated to GASP Reface Starts)
            const steerVec = _acc.lengthSq() > 1e-4 ? _acc : _vel;
            const steerSq = steerVec.x * steerVec.x + steerVec.z * steerVec.z;
            if (steerSq > 0.01) {
              _fwd.set(0, 0, 1).applyQuaternion(_facing);
              const curYaw = Math.atan2(_fwd.x, _fwd.z);
              const targetYaw = Math.atan2(steerVec.x, steerVec.z);
              const diff = normalizeAngleRad(targetYaw - curYaw);
              const maxStep = cfg.rotateTowardsMovementSpeed * stepDt;
              const nextYaw =
                curYaw + THREE.MathUtils.clamp(diff, -maxStep, maxStep);
              _facing.setFromAxisAngle(_up, nextYaw);
            }
          }
        } else {
          // Pure ballistic air prediction for 3D Jump schema (no ground clamp at y=0,
          // matching UE 5.8 falling trajectory & Jump/Fall database parabolic arcs)
          _vel.y += -16.0 * stepDt;
          _pos.addScaledVector(_vel, stepDt);
          if (hasLockedFacing) {
            if (Math.abs(baseYawRate) > 1e-4) {
              const stepYaw = baseYawRate * Math.exp(-0.35 * simTime) * stepDt;
              predTargetFacingYaw = normalizeAngleRad(
                predTargetFacingYaw + stepYaw,
              );
            }
            _fwd.set(0, 0, 1).applyQuaternion(_facing);
            const curYaw = Math.atan2(_fwd.x, _fwd.z);
            const diff = normalizeAngleRad(predTargetFacingYaw - curYaw);
            const maxStep = 12.0 * stepDt;
            const nextYaw =
              curYaw + THREE.MathUtils.clamp(diff, -maxStep, maxStep);
            _facing.setFromAxisAngle(_up, nextYaw);
          }
        }
      }

      const dst = samples[hCount + i];
      dst.position.copy(_pos);
      dst.facing.copy(_facing);
      dst.accumulatedSeconds = i * cfg.predictionSampleInterval;
    }
  }

  /**
   * Direct port of UE 5.8 FPoseSearchTrajectoryData::StepCharacterMovementGroundPrediction
   */
  private stepGroundPrediction(
    dt: number,
    vel: THREE.Vector3,
    acc: THREE.Vector3,
    maxSpeed: number,
  ): void {
    const cfg = this.config;
    if (acc.lengthSq() < 1e-6) {
      // Braking phase (UCharacterMovementComponent::ApplyVelocityBraking)
      if (vel.lengthSq() < 1e-6) {
        vel.set(0, 0, 0);
        return;
      }
      _prevVel.copy(vel);
      const speed = vel.length();
      _revAccel
        .copy(vel)
        .multiplyScalar(-cfg.brakingDeceleration / Math.max(speed, 1e-5));

      let remaining = dt;
      const maxSubStep = 1 / 30;
      while (remaining > 1e-5) {
        const sub =
          remaining > maxSubStep
            ? Math.min(maxSubStep, remaining * 0.5)
            : remaining;
        remaining -= sub;
        vel.x += (-cfg.brakingFriction * vel.x + _revAccel.x) * sub;
        vel.z += (-cfg.brakingFriction * vel.z + _revAccel.z) * sub;
        if (vel.dot(_prevVel) <= 0) {
          vel.set(0, 0, 0);
          return;
        }
      }
      if (vel.lengthSq() < 0.0004) {
        vel.set(0, 0, 0);
      }
    } else {
      // Acceleration phase with lateral friction steering (UCharacterMovementComponent::CalcVelocity)
      const velSize = vel.length();
      _accDir.copy(acc).normalize();
      const frictionFactor = Math.min(dt * cfg.groundFriction, 1.0);
      vel.x -= (vel.x - _accDir.x * velSize) * frictionFactor;
      vel.z -= (vel.z - _accDir.z * velSize) * frictionFactor;

      vel.x += acc.x * dt;
      vel.z += acc.z * dt;
      const nextLen = Math.hypot(vel.x, vel.z);
      if (nextLen > maxSpeed) {
        const scale = maxSpeed / nextLen;
        vel.x *= scale;
        vel.z *= scale;
      }
    }
  }

  /**
   * Samples interpolated (or extrapolated) world position and facing at timeOffset seconds.
   */
  public getSampleAtTime(
    time: number,
    outPos: THREE.Vector3,
    outFacing: THREE.Quaternion,
    extrapolate = true,
  ): void {
    const samples = this.trajectory.samples;
    const n = samples.length;
    if (n === 0) {
      outPos.set(0, 0, 0);
      outFacing.identity();
      return;
    }
    if (n === 1) {
      outPos.copy(samples[0].position);
      outFacing.copy(samples[0].facing);
      return;
    }

    if (time <= samples[0].accumulatedSeconds) {
      if (extrapolate && n >= 2) {
        const s0 = samples[0];
        const s1 = samples[1];
        const span = s1.accumulatedSeconds - s0.accumulatedSeconds;
        if (span > 1e-5) {
          const dt = time - s0.accumulatedSeconds;
          outPos
            .subVectors(s1.position, s0.position)
            .multiplyScalar(dt / span)
            .add(s0.position);
          outFacing.copy(s0.facing);
          return;
        }
      }
      outPos.copy(samples[0].position);
      outFacing.copy(samples[0].facing);
      return;
    }

    const last = samples[n - 1];
    if (time >= last.accumulatedSeconds) {
      if (extrapolate && n >= 2) {
        const s0 = samples[n - 2];
        const s1 = last;
        const span = s1.accumulatedSeconds - s0.accumulatedSeconds;
        if (span > 1e-5) {
          const dt = time - s1.accumulatedSeconds;
          outPos
            .subVectors(s1.position, s0.position)
            .multiplyScalar(dt / span)
            .add(s1.position);
          outFacing.copy(s1.facing);
          return;
        }
      }
      outPos.copy(last.position);
      outFacing.copy(last.facing);
      return;
    }

    // Binary search for bracketing interval
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (samples[mid].accumulatedSeconds <= time) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const s0: TransformTrajectorySample = samples[lo];
    const s1: TransformTrajectorySample = samples[hi];
    const span = s1.accumulatedSeconds - s0.accumulatedSeconds;
    const alpha = span > 1e-5 ? (time - s0.accumulatedSeconds) / span : 0;

    outPos.lerpVectors(s0.position, s1.position, alpha);
    _qA.copy(s0.facing);
    _qB.copy(s1.facing);
    if (_qA.dot(_qB) < 0) {
      _qB.set(-_qB.x, -_qB.y, -_qB.z, -_qB.w);
    }
    outFacing.slerpQuaternions(_qA, _qB, alpha).normalize();
  }

  /**
   * Computes finite-difference world linear velocity at timeOffset.
   */
  public getVelocityAtTime(
    time: number,
    outVel: THREE.Vector3,
    delta = 0.05,
  ): THREE.Vector3 {
    const t0 = time - delta;
    const t1 = time + delta;
    this.getSampleAtTime(t0, _pA, _qA, true);
    this.getSampleAtTime(t1, _pB, _qB, true);
    const invSpan = 1 / Math.max(t1 - t0, 1e-4);
    return outVel.subVectors(_pB, _pA).multiplyScalar(invSpan);
  }
}
