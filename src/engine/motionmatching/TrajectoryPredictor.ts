import * as THREE from 'three';
import {
  TrajectoryPredictorConfig,
  TransformTrajectory,
  TransformTrajectorySample,
} from './MotionMatchingTypes';

export const DEFAULT_TRAJECTORY_CONFIG: TrajectoryPredictorConfig = {
  historyCount: 10,
  historySampleInterval: 0.04,
  predictionCount: 8,
  predictionSampleInterval: 0.15,
  maxWalkSpeed: 1.75,
  maxRunSpeed: 4.4,
  acceleration: 14.0,
  groundFriction: 7.5,
  brakingDeceleration: 10.0,
  brakingFriction: 6.0,
  rotateTowardsMovementSpeed: 10.0,
  bendVelocityTowardsAcceleration: 0.25,
};

const _vel = new THREE.Vector3();
const _acc = new THREE.Vector3();
const _accDir = new THREE.Vector3();
const _prevVel = new THREE.Vector3();
const _revAccel = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _facing = new THREE.Quaternion();
const _targetFacing = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _pA = new THREE.Vector3();
const _pB = new THREE.Vector3();
const _qA = new THREE.Quaternion();
const _qB = new THREE.Quaternion();

/**
 * Character movement trajectory history + future ground prediction.
 * Directly modeled after UE 5.8 UPoseSearchTrajectoryLibrary & FPoseSearchTrajectoryData.
 */
export class TrajectoryPredictor {
  public readonly config: TrajectoryPredictorConfig;
  public readonly trajectory: TransformTrajectory = { samples: [] };

  private historyTimer = 0;
  private initialized = false;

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
    this.initialized = true;
  }

  /**
   * Advances history ring and simulates future movement trajectory based on
   * live character state and player movement intent.
   */
  public update(
    dt: number,
    currentPos: THREE.Vector3,
    currentFacing: THREE.Quaternion,
    currentVelocity: THREE.Vector3,
    desiredInputDir: THREE.Vector3,
    isSprinting: boolean,
  ): void {
    if (!this.initialized) {
      this.reset(currentPos, currentFacing);
    }

    const cfg = this.config;
    const hCount = cfg.historyCount;
    const pCount = cfg.predictionCount;
    const samples = this.trajectory.samples;

    // 1) Update History Samples (indices 0 .. hCount - 1)
    if (dt > 0) {
      this.historyTimer += dt;
      if (this.historyTimer >= cfg.historySampleInterval) {
        // Shift history back by one slot
        for (let i = 0; i < hCount - 1; i++) {
          samples[i].position.copy(samples[i + 1].position);
          samples[i].facing.copy(samples[i + 1].facing);
          samples[i].accumulatedSeconds =
            samples[i + 1].accumulatedSeconds - this.historyTimer;
        }
        // Record previous current sample into most recent history slot
        samples[hCount - 1].position.copy(samples[hCount].position);
        samples[hCount - 1].facing.copy(samples[hCount].facing);
        samples[hCount - 1].accumulatedSeconds = -this.historyTimer;
        this.historyTimer = 0;
      } else {
        for (let i = 0; i < hCount; i++) {
          samples[i].accumulatedSeconds -= dt;
        }
      }
    }

    // 2) Update Current Sample (index hCount, t = 0)
    const cur = samples[hCount];
    cur.position.copy(currentPos);
    cur.facing.copy(currentFacing).normalize();
    cur.accumulatedSeconds = 0;

    // 3) Compute target acceleration from player input
    const inputMag = Math.min(1, desiredInputDir.length());
    const maxSpeed = isSprinting ? cfg.maxRunSpeed : cfg.maxWalkSpeed;
    if (inputMag > 0.01) {
      _acc
        .copy(desiredInputDir)
        .multiplyScalar((cfg.acceleration / Math.max(inputMag, 1e-4)) * inputMag);
      _acc.y = 0;
    } else {
      _acc.set(0, 0, 0);
    }

    // 4) Simulate Future Ground Movement Prediction (UE StepCharacterMovementGroundPrediction)
    _pos.copy(currentPos);
    _vel.set(currentVelocity.x, 0, currentVelocity.z);
    _facing.copy(currentFacing).normalize();

    // Optional velocity bending towards acceleration for snappier turn prediction
    if (cfg.bendVelocityTowardsAcceleration > 0 && _acc.lengthSq() > 1e-4) {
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

    for (let i = 1; i <= pCount; i++) {
      for (let s = 0; s < subSteps; s++) {
        this.stepGroundPrediction(stepDt, _vel, _acc, maxSpeed);
        _pos.addScaledVector(_vel, stepDt);

        const speedSq = _vel.x * _vel.x + _vel.z * _vel.z;
        if (speedSq > 0.01) {
          const targetYaw = Math.atan2(_vel.x, _vel.z);
          _targetFacing.setFromAxisAngle(_up, targetYaw);
          if (_facing.dot(_targetFacing) < 0) {
            _targetFacing.set(
              -_targetFacing.x,
              -_targetFacing.y,
              -_targetFacing.z,
              -_targetFacing.w,
            );
          }
          const alpha =
            1 - Math.exp(-cfg.rotateTowardsMovementSpeed * stepDt);
          _facing.slerp(_targetFacing, alpha).normalize();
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
      // Braking phase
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
        const sub = remaining > maxSubStep ? Math.min(maxSubStep, remaining * 0.5) : remaining;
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
      // Acceleration phase with lateral friction steering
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
