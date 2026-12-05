import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { PhysicsWorld } from './PhysicsWorld';
import { RootMotionDelta } from '../anim/Pose';

const _worldRM = new THREE.Vector3();
const _targetQuat = new THREE.Quaternion();
const _upAxis = new THREE.Vector3(0, 1, 0);
const _probeNormal = new THREE.Vector3();

// UE CharacterMovementComponent-aligned floor hover & step constants (meters)
const KCC_OFFSET = 0.01;
const MIN_FLOOR_DIST = 0.015;
const MAX_FLOOR_DIST = 0.025;
const TARGET_FLOOR_DIST = 0.02;
const FLOOR_SWEEP_SHRINK = 0.015;
const MAX_STEP_HEIGHT = 0.32;
const MAX_SLOPE_ANGLE = THREE.MathUtils.degToRad(45);
const MIN_WALKABLE_NORMAL_Y = Math.cos(MAX_SLOPE_ANGLE);
const GRAVITY = -16.0;

/**
 * Horizontal progress ratio below which the KCC sweep counts as "blocked by an obstacle".
 * 0.9 keeps steady slope/vertical-wall sliding untouched while catching step faces.
 */
const KCC_BLOCKED_PROGRESS_RATIO = 0.9;
/** Minimum rise (m) for an accepted step-up: below this the surface is just floor noise and
 * the normal deadband/grounding logic must handle it instead. */
const MIN_STEP_UP_RISE = 0.01;
/** Half-height of the flat tread probe disc (see `probeStepTreadHeight`). */
const STEP_TREAD_PROBE_HALF_HEIGHT = 0.01;
/** Two flat-tread probes are considered "the same tread" within this height tolerance (m). */
const OVERHANG_TREAD_TOLERANCE = 0.03;

export interface CharacterControllerWorldMotionOverride {
  velocityXZ: THREE.Vector3;
  facingQuat: THREE.Quaternion;
}

export interface CharacterControllerConfig {
  capsuleRadius?: number;
  capsuleHalfHeight?: number;
  walkSpeed?: number;
  runSpeed?: number;
  jumpSpeed?: number;
  turnSpeed?: number;
}

/**
 * UE CharacterMovementComponent-inspired dual-mode kinematic capsule controller
 * (`grounded` / `falling`) backed by Rapier.
 *
 * Key invariants (matching UE CMC PhysWalking / PhysFalling):
 * - Grounded movement keeps the capsule hovering within [MIN_FLOOR_DIST, MAX_FLOOR_DIST]
 *   above the floor (> KCC_OFFSET) and projects horizontal motion parallel to the floor
 *   normal with zero downward push, eliminating flat-ground grazing normal jitter.
 * - Ground detection is performed exclusively by an independent vertical `findFloor`
 *   capsule sweep (with center raycast fallback), followed by deadband height adjustment.
 * - `position.y` always represents the feet contact height on the ground (zero visual hover).
 */
export class CharacterController {
  public readonly capsuleRadius: number;
  public readonly capsuleHalfHeight: number;
  public readonly rigidBody: RAPIER.RigidBody;
  public readonly collider: RAPIER.Collider;
  public readonly kcc: RAPIER.KinematicCharacterController;

  /** World position of the character's bottom root (feet level, matching UE root bone at 0,0,0) */
  public readonly position = new THREE.Vector3(0, 0, 0);
  public readonly quaternion = new THREE.Quaternion();
  public readonly velocity = new THREE.Vector3();
  public readonly floorNormal = new THREE.Vector3(0, 1, 0);

  public isGrounded = true;
  public walkSpeed: number;
  public runSpeed: number;
  public jumpSpeed: number;
  public turnSpeed: number;

  private verticalVelocity = 0;
  private capsuleBottomY = TARGET_FLOOR_DIST;
  private readonly kinematicHorizVel = new THREE.Vector3();

  /**
   * World Y of the tread the capsule is currently overhanging after a step-up (`NaN` = none).
   *
   * A capsule's rounded bottom can only reach a tread once its centre is nearly over the tread
   * edge, so right after stepping up the capsule overhangs the tread corner and the capsule
   * floor sweep only sees the ground far below. While this is set, the flat footprint probe
   * (UE `bUseFlatBaseForFloorChecks`) provides the floor instead, so the character keeps the
   * step height while it walks forward at its normal speed onto the tread.
   */
  private overhangTreadY = Number.NaN;

  /** Step-up assist applied by `stepUp` this frame, excluded from the reported `velocity`
   * so a single-frame step snap never manifests as an implausible (20+ m/s) speed spike in
   * Motion Matching queries / camera look-ahead. */
  private stepUpAssistX = 0;
  private stepUpAssistY = 0;
  private stepUpAssistZ = 0;

  // Reusable zero-GC Rapier query primitives
  private readonly floorSweepShape: RAPIER.Capsule;
  private readonly stepTreadShape: RAPIER.Cylinder;
  private readonly floorRay = new RAPIER.Ray(
    { x: 0, y: 0, z: 0 },
    { x: 0, y: -1, z: 0 },
  );
  private readonly castPos = { x: 0, y: 0, z: 0 };
  private readonly castRot = { x: 0, y: 0, z: 0, w: 1 };
  private readonly castDown = { x: 0, y: -1, z: 0 };
  private readonly castUp = { x: 0, y: 1, z: 0 };
  private readonly moveVec = { x: 0, y: 0, z: 0 };

  constructor(
    private readonly physics: PhysicsWorld,
    config: CharacterControllerConfig = {},
  ) {
    this.capsuleRadius = config.capsuleRadius ?? 0.32;
    this.capsuleHalfHeight = config.capsuleHalfHeight ?? 0.56;
    this.walkSpeed = config.walkSpeed ?? 1.75;
    this.runSpeed = config.runSpeed ?? 4.4;
    this.jumpSpeed = config.jumpSpeed ?? 6.6;
    this.turnSpeed = config.turnSpeed ?? 12.0;

    // Slightly narrower sweep capsule with identical total height so walls never block floor sweeps
    const shrink = Math.min(FLOOR_SWEEP_SHRINK, this.capsuleRadius * 0.25);
    this.floorSweepShape = new RAPIER.Capsule(
      this.capsuleHalfHeight + shrink,
      this.capsuleRadius - shrink,
    );
    // Flat-base footprint disc for measuring the real tread height of a step candidate
    this.stepTreadShape = new RAPIER.Cylinder(
      STEP_TREAD_PROBE_HALF_HEIGHT,
      this.capsuleRadius - shrink,
    );

    const rbDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
      this.position.x,
      this.capsuleBottomY + this.capsuleCenterOffsetY,
      this.position.z,
    );
    this.rigidBody = this.physics.world.createRigidBody(rbDesc);

    const colDesc = RAPIER.ColliderDesc.capsule(
      this.capsuleHalfHeight,
      this.capsuleRadius,
    ).setFriction(0.0);
    // Rapier defaults require a dynamic body. Opt the player into overlaps
    // with fixed/kinematic sensors without enabling unrelated scene pairs.
    colDesc.setActiveCollisionTypes(
      RAPIER.ActiveCollisionTypes.DEFAULT |
        RAPIER.ActiveCollisionTypes.KINEMATIC_FIXED |
        RAPIER.ActiveCollisionTypes.KINEMATIC_KINEMATIC,
    );
    this.collider = this.physics.world.createCollider(colDesc, this.rigidBody);

    this.kcc = this.physics.world.createCharacterController(KCC_OFFSET);
    this.kcc.setUp({ x: 0, y: 1, z: 0 });
    this.kcc.setMaxSlopeClimbAngle(MAX_SLOPE_ANGLE);
    this.kcc.setMinSlopeSlideAngle(THREE.MathUtils.degToRad(50));
    this.kcc.setNormalNudgeFactor(1e-4);
    // Rapier autostep depends on the per-frame horizontal displacement and silently stops
    // working at high refresh rates; step-up is resolved explicitly in `stepUp` instead, so it
    // behaves identically at 30/60/120/144/240Hz.
    this.kcc.disableAutostep();
    this.kcc.disableSnapToGround();
    this.kcc.setSlideEnabled(true);

    this.syncPhysicsBody(true);
    this.snapInitialFloor();
  }

  public get capsuleCenterOffsetY(): number {
    return this.capsuleHalfHeight + this.capsuleRadius;
  }

  public get verticalSpeed(): number {
    return this.verticalVelocity;
  }

  public teleport(x: number, y: number, z: number): void {
    this.position.set(x, y, z);
    this.capsuleBottomY = y + TARGET_FLOOR_DIST;
    this.overhangTreadY = Number.NaN;
    this.verticalVelocity = 0;
    this.kinematicHorizVel.set(0, 0, 0);
    this.velocity.set(0, 0, 0);
    this.syncPhysicsBody(true);
    this.snapInitialFloor();
  }

  /**
   * Advances character movement by dt seconds.
   * @param moveInputDir World-space normalized horizontal input direction (len in [0..1])
   * @param isSprinting Whether sprint modifier is held
   * @param jumpRequested Edge-triggered jump press
   * @param useRootMotion Whether horizontal displacement comes from rootMotionDelta
   * @param rootMotionDelta Character-local Root Motion delta extracted from Pose
   * @param lockSteering Lock input rotation during committed attack animations
   */
  public update(
    dt: number,
    moveInputDir: THREE.Vector3,
    isSprinting: boolean,
    jumpRequested: boolean,
    useRootMotion: boolean,
    rootMotionDelta: RootMotionDelta,
    lockSteering = false,
    targetSpeedOverride?: number,
    turnSpeedOverride?: number,
    worldMotionOverride?: CharacterControllerWorldMotionOverride,
    desiredFacingYawOverride?: number,
  ): void {
    if (dt <= 0) return;

    const prevX = this.position.x;
    const prevY = this.position.y;
    const prevZ = this.position.z;
    this.stepUpAssistX = 0;
    this.stepUpAssistY = 0;
    this.stepUpAssistZ = 0;

    let desiredX = 0;
    let desiredZ = 0;

    if (worldMotionOverride) {
      // Pre-steered continuous world velocity & conflict-free facing (Steered RM)
      this.quaternion.copy(worldMotionOverride.facingQuat).normalize();
      desiredX = worldMotionOverride.velocityXZ.x * dt;
      desiredZ = worldMotionOverride.velocityXZ.z * dt;
      this.kinematicHorizVel.set(
        worldMotionOverride.velocityXZ.x,
        0,
        worldMotionOverride.velocityXZ.z,
      );
    } else {
      const hasLockedFacing =
        desiredFacingYawOverride !== undefined &&
        Number.isFinite(desiredFacingYawOverride);

      // 1) Apply Root Motion rotation delta first (skipped in Target Lock / Strafe mode)
      if (useRootMotion && !hasLockedFacing) {
        this.quaternion.multiply(rootMotionDelta.deltaRot).normalize();
      }

      // 2) Smoothly orient character (+Z is character forward)
      const inputLen = Math.min(1, moveInputDir.length());
      if (hasLockedFacing && !lockSteering) {
        _targetQuat.setFromAxisAngle(_upAxis, desiredFacingYawOverride!);
        const slerpFactor = 1 - Math.exp(-16.0 * dt);
        if (this.quaternion.dot(_targetQuat) < 0) {
          _targetQuat.set(
            -_targetQuat.x,
            -_targetQuat.y,
            -_targetQuat.z,
            -_targetQuat.w,
          );
        }
        this.quaternion.slerp(_targetQuat, slerpFactor).normalize();
      } else {
        const effectiveTurnSpeed = turnSpeedOverride ?? this.turnSpeed;
        if (inputLen > 0.01 && !lockSteering && effectiveTurnSpeed > 0) {
          const targetYaw = Math.atan2(moveInputDir.x, moveInputDir.z);
          _targetQuat.setFromAxisAngle(_upAxis, targetYaw);
          const slerpFactor = 1 - Math.exp(-effectiveTurnSpeed * dt);
          if (this.quaternion.dot(_targetQuat) < 0) {
            _targetQuat.set(
              -_targetQuat.x,
              -_targetQuat.y,
              -_targetQuat.z,
              -_targetQuat.w,
            );
          }
          this.quaternion.slerp(_targetQuat, slerpFactor).normalize();
        }
      }

      // 3) Compute horizontal desired displacement
      if (useRootMotion) {
        _worldRM
          .copy(rootMotionDelta.deltaPos)
          .applyQuaternion(this.quaternion);
        desiredX = _worldRM.x;
        desiredZ = _worldRM.z;
        this.kinematicHorizVel.set(desiredX / dt, 0, desiredZ / dt);
      } else {
        const targetSpeed =
          targetSpeedOverride !== undefined
            ? targetSpeedOverride
            : isSprinting
              ? this.runSpeed
              : this.walkSpeed;
        this.integrateKinematicHorizontal(dt, moveInputDir, inputLen, targetSpeed);
        desiredX = this.kinematicHorizVel.x * dt;
        desiredZ = this.kinematicHorizVel.z * dt;
      }
    }

    // 4) Dual-mode physics step (UE PhysWalking vs PhysFalling)
    if (this.isGrounded && jumpRequested) {
      this.isGrounded = false;
      this.overhangTreadY = Number.NaN;
      this.verticalVelocity = this.jumpSpeed;
      this.floorNormal.set(0, 1, 0);
    }

    if (this.isGrounded) {
      this.stepGrounded(desiredX, desiredZ);
    } else {
      this.stepFalling(dt, desiredX, desiredZ);
    }

    this.velocity.set(
      (this.position.x - prevX - this.stepUpAssistX) / dt,
      (this.position.y - prevY - this.stepUpAssistY) / dt,
      (this.position.z - prevZ - this.stepUpAssistZ) / dt,
    );

    // Respawn safety net if fallen off gym bounds
    if (this.position.y < -12) {
      this.teleport(0, 0.5, 0);
      return;
    }

    this.syncPhysicsBody(false);
  }

  private integrateKinematicHorizontal(
    dt: number,
    moveInputDir: THREE.Vector3,
    inputLen: number,
    targetSpeed: number,
  ): void {
    if (inputLen > 0.01) {
      const curSpd = Math.hypot(
        this.kinematicHorizVel.x,
        this.kinematicHorizVel.z,
      );
      const dirX = moveInputDir.x / inputLen;
      const dirZ = moveInputDir.z / inputLen;
      const groundFriction = 5.0;
      const accel = 6.8 * inputLen;
      const fric = Math.min(dt * groundFriction, 1.0);
      this.kinematicHorizVel.x -=
        (this.kinematicHorizVel.x - dirX * curSpd) * fric;
      this.kinematicHorizVel.z -=
        (this.kinematicHorizVel.z - dirZ * curSpd) * fric;
      this.kinematicHorizVel.x += dirX * accel * dt;
      this.kinematicHorizVel.z += dirZ * accel * dt;
      const nextLen = Math.hypot(
        this.kinematicHorizVel.x,
        this.kinematicHorizVel.z,
      );
      if (nextLen > targetSpeed) {
        const s = targetSpeed / nextLen;
        this.kinematicHorizVel.x *= s;
        this.kinematicHorizVel.z *= s;
      }
      return;
    }

    const curSpd = Math.hypot(
      this.kinematicHorizVel.x,
      this.kinematicHorizVel.z,
    );
    if (curSpd > 0.01) {
      const brakingDecel = 17.5;
      const brakingFriction = 0.8;
      const prevX = this.kinematicHorizVel.x;
      const prevZ = this.kinematicHorizVel.z;
      const revX = (-brakingDecel * prevX) / curSpd;
      const revZ = (-brakingDecel * prevZ) / curSpd;
      this.kinematicHorizVel.x += (-brakingFriction * prevX + revX) * dt;
      this.kinematicHorizVel.z += (-brakingFriction * prevZ + revZ) * dt;
      if (
        this.kinematicHorizVel.x * prevX +
          this.kinematicHorizVel.z * prevZ <=
        0
      ) {
        this.kinematicHorizVel.set(0, 0, 0);
      }
    } else {
      this.kinematicHorizVel.set(0, 0, 0);
    }
  }

  /**
   * UE PhysWalking equivalent:
   * 1) Project horizontal delta onto current walkable slope (dy === 0 on flat floor).
   * 2) Sweep/slide via Rapier KCC without downward press or snapToGround.
   * 3) When the sweep is blocked, resolve an explicit dt-independent step-up (`stepUp`).
   * 4) Independently probe floor straight down and adjust height within [MIN, MAX] deadband.
   */
  private stepGrounded(dx: number, dz: number): void {
    this.verticalVelocity = 0;

    // Project horizontal displacement parallel to current walkable slope
    let rampY = 0;
    const ny = this.floorNormal.y;
    if (ny < 0.9999 && ny >= MIN_WALKABLE_NORMAL_Y) {
      rampY = -(this.floorNormal.x * dx + this.floorNormal.z * dz) / ny;
    }

    const desiredLen = Math.hypot(dx, dz);
    if (desiredLen > 1e-6) {
      this.moveVec.x = dx;
      this.moveVec.y = rampY;
      this.moveVec.z = dz;
      this.physics.computeCharacterMovement(this.kcc, this.collider, this.moveVec);
      const resolved = this.kcc.computedMovement();
      this.position.x += resolved.x;
      this.capsuleBottomY += resolved.y;
      this.position.z += resolved.z;

      // Blocked by an obstacle? Only then attempt the (heavier) step-up resolution.
      if (rampY === 0) {
        const progress = Math.hypot(resolved.x, resolved.z);
        if (progress < desiredLen * KCC_BLOCKED_PROGRESS_RATIO) {
          this.stepUp();
        }
      }
    }

    // Independent vertical FindFloor (matches UE MaxStepHeight + MAX_FLOOR_DIST)
    let dist = this.findFloor(
      this.position.x,
      this.capsuleBottomY,
      this.position.z,
      MAX_STEP_HEIGHT + MAX_FLOOR_DIST,
      _probeNormal,
    );

    if (dist >= 0 && dist <= MAX_FLOOR_DIST) {
      // The capsule bottom itself sits on a walkable surface: any step-up overhang is over.
      this.overhangTreadY = Number.NaN;
    } else {
      // Rounded capsule bottom still overhangs a tread it just stepped onto.
      const treadDist = this.resolveOverhangTreadSupport();
      if (treadDist >= 0) {
        dist = treadDist;
        _probeNormal.set(0, 1, 0);
      }
    }

    if (dist >= 0) {
      this.isGrounded = true;
      this.floorNormal.copy(_probeNormal);

      // UE AdjustFloorHeight deadband: only adjust when outside [MIN_FLOOR_DIST, MAX_FLOOR_DIST]
      if (dist < MIN_FLOOR_DIST || dist > MAX_FLOOR_DIST) {
        this.capsuleBottomY += TARGET_FLOOR_DIST - dist;
      }
      this.position.y = this.capsuleBottomY - TARGET_FLOOR_DIST;
    } else {
      // Walked off a ledge deeper than MAX_STEP_HEIGHT -> transition to falling immediately
      this.isGrounded = false;
      this.floorNormal.set(0, 1, 0);
      this.position.y = this.capsuleBottomY - TARGET_FLOOR_DIST;
    }
  }

  /**
   * Frame-rate independent step-up (UE `StepUp` equivalent, replacing Rapier `autostep`).
   *
   * Rapier's built-in `autostep` only lifts when the *per-frame* horizontal sweep is long enough
   * for the capsule to end up over the tread edge, so it silently stops working at high refresh
   * rates (60Hz: 0.029m/frame OK, 120Hz: 0.0146m/frame fails, 144Hz: worse).
   *
   * This implementation is **vertical only**: it measures the tread ahead with a flat footprint
   * probe and lifts the capsule by the real step rise. No horizontal assist is ever applied, so
   * walking speed is never amplified (a forward "step snap" reads as the character flying off).
   * Because the capsule bottom then sits above the tread top, the ordinary horizontal sweep of
   * the following frames is no longer blocked and carries the character onto the tread at its
   * normal speed; the flat-base support (`resolveOverhangTreadSupport`) keeps the step height
   * during the short overhang window in between.
   *
   * Only runs on frames where the horizontal KCC sweep was blocked. Rejections are free of side
   * effects, so walls and rises above `MAX_STEP_HEIGHT` are never climbable.
   */
  private stepUp(): boolean {
    if (this.isStepUpHeadBlocked()) return false;

    const floorY = this.capsuleBottomY - TARGET_FLOOR_DIST;
    const treadY = this.probeStepTreadHeight();
    if (!Number.isFinite(treadY)) return false;
    const rise = treadY - floorY;
    if (rise < MIN_STEP_UP_RISE || rise > MAX_STEP_HEIGHT) return false;

    const prevBottomY = this.capsuleBottomY;
    this.capsuleBottomY = treadY + TARGET_FLOOR_DIST;
    this.floorNormal.set(0, 1, 0);
    this.overhangTreadY = treadY;
    // Vertical assist is reported through `stepUpAssistY` so `velocity` stays plausible.
    this.stepUpAssistY = this.capsuleBottomY - prevBottomY;
    return true;
  }

  /**
   * Flat footprint (UE `bUseFlatBaseForFloorChecks`) support while the rounded capsule bottom
   * only overhangs the tread it just stepped onto.
   *
   * Returns the distance from the capsule bottom to that tread, or `-1` when the overhang state
   * does not apply any more (stale tread / different surface), which falls through to the normal
   * capsule floor sweep.
   */
  private resolveOverhangTreadSupport(): number {
    if (Number.isNaN(this.overhangTreadY)) return -1;
    const treadY = this.probeStepTreadHeight();
    if (
      !Number.isFinite(treadY) ||
      Math.abs(treadY - this.overhangTreadY) > OVERHANG_TREAD_TOLERANCE
    ) {
      this.overhangTreadY = Number.NaN;
      return -1;
    }
    return Math.max(0, this.capsuleBottomY - treadY);
  }

  /**
   * Flat-base footprint probe: world Y of the walkable tread under the capsule footprint,
   * measured with a thin disc of the same radius as the floor sweep shape.
   *
   * Needed because a capsule's rounded bottom only reaches a step's top-front *corner* until it
   * is nearly centred over the tread, whereas a flat base detects the tread as soon as the
   * footprint overlaps it. The disc starts `MAX_STEP_HEIGHT` above the capsule bottom so both
   * step candidates (above the feet) and the current tread (at the feet) are reachable.
   * Returns `NaN` when no walkable surface is found.
   */
  private probeStepTreadHeight(): number {
    const originY =
      this.capsuleBottomY + MAX_STEP_HEIGHT + STEP_TREAD_PROBE_HALF_HEIGHT;
    this.castPos.x = this.position.x;
    this.castPos.y = originY;
    this.castPos.z = this.position.z;
    const hit = this.physics.castSolidShape(
      this.castPos,
      this.castRot,
      this.castDown,
      this.stepTreadShape,
      MAX_STEP_HEIGHT + MAX_FLOOR_DIST + TARGET_FLOOR_DIST,
      this.collider,
    );
    if (!hit || hit.normal1.y < MIN_WALKABLE_NORMAL_Y) return Number.NaN;
    // The disc's bottom face starts exactly at `capsuleBottomY + MAX_STEP_HEIGHT`.
    return (
      originY - STEP_TREAD_PROBE_HALF_HEIGHT - hit.time_of_impact
    );
  }

  /** Rejects a step-up when a full step lift would push the capsule head into geometry. */
  private isStepUpHeadBlocked(): boolean {
    this.castPos.x = this.position.x;
    this.castPos.y = this.capsuleBottomY + this.capsuleCenterOffsetY;
    this.castPos.z = this.position.z;
    const hit = this.physics.castSolidShape(
      this.castPos,
      this.castRot,
      this.castUp,
      this.floorSweepShape,
      MAX_STEP_HEIGHT,
      this.collider,
    );
    return !!hit && hit.time_of_impact < MAX_STEP_HEIGHT;
  }

  /**
   * UE PhysFalling equivalent:
   * 1) Integrate gravity and sweep full 3D motion without autostep.
   * 2) Cancel upward velocity on ceiling impact.
   * 3) When descending, check short vertical FindFloor to land cleanly on walkable surfaces.
   */
  private stepFalling(dt: number, dx: number, dz: number): void {
    this.overhangTreadY = Number.NaN;
    this.verticalVelocity += GRAVITY * dt;
    const desiredY = this.verticalVelocity * dt;

    this.moveVec.x = dx;
    this.moveVec.y = desiredY;
    this.moveVec.z = dz;
    this.physics.computeCharacterMovement(this.kcc, this.collider, this.moveVec);

    const resolved = this.kcc.computedMovement();
    this.position.x += resolved.x;
    this.capsuleBottomY += resolved.y;
    this.position.z += resolved.z;

    // Cancel upward momentum if head bumped a ceiling
    if (this.verticalVelocity > 0 && resolved.y < desiredY * 0.5) {
      const nCols = this.kcc.numComputedCollisions();
      for (let i = 0; i < nCols; i++) {
        const col = this.kcc.computedCollision(i);
        if (col && col.normal1.y < -0.5) {
          this.verticalVelocity = 0;
          break;
        }
      }
    }

    if (this.verticalVelocity <= 0) {
      const dist = this.findFloor(
        this.position.x,
        this.capsuleBottomY,
        this.position.z,
        MAX_FLOOR_DIST + 0.01,
        _probeNormal,
      );
      if (dist >= 0 && dist <= MAX_FLOOR_DIST) {
        this.isGrounded = true;
        this.verticalVelocity = 0;
        this.floorNormal.copy(_probeNormal);
        this.capsuleBottomY += TARGET_FLOOR_DIST - dist;
        this.position.y = this.capsuleBottomY - TARGET_FLOOR_DIST;
        return;
      }
    }

    this.isGrounded = false;
    this.position.y = this.capsuleBottomY - TARGET_FLOOR_DIST;
  }

  /**
   * Pure vertical downward floor probe (UE ComputeFloorDist equivalent).
   * Returns vertical distance from capsule bottom to walkable floor (>= 0), or -1 if unwalkable/none.
   */
  private findFloor(
    x: number,
    capsuleBottomY: number,
    z: number,
    maxDist: number,
    outNormal: THREE.Vector3,
  ): number {
    const centerY = capsuleBottomY + this.capsuleCenterOffsetY;
    this.castPos.x = x;
    this.castPos.y = centerY;
    this.castPos.z = z;

    const hit = this.physics.castSolidShape(
      this.castPos,
      this.castRot,
      this.castDown,
      this.floorSweepShape,
      maxDist,
      this.collider,
    );

    if (
      hit &&
      hit.time_of_impact > 0 &&
      hit.normal1.y >= MIN_WALKABLE_NORMAL_Y
    ) {
      outNormal.set(hit.normal1.x, hit.normal1.y, hit.normal1.z).normalize();
      return hit.time_of_impact;
    }

    // Fallback: center vertical raycast handles start-penetration or unwalkable step-edge grazing
    this.floorRay.origin = this.castPos;
    const rayHit = this.physics.castSolidRay(
      this.floorRay,
      this.capsuleCenterOffsetY + maxDist,
      this.collider,
    );
    if (rayHit && rayHit.normal.y >= MIN_WALKABLE_NORMAL_Y) {
      const dist = rayHit.timeOfImpact - this.capsuleCenterOffsetY;
      if (dist >= -0.05 && dist <= maxDist) {
        outNormal
          .set(rayHit.normal.x, rayHit.normal.y, rayHit.normal.z)
          .normalize();
        return Math.max(0, dist);
      }
    }

    return -1;
  }

  private snapInitialFloor(): void {
    const dist = this.findFloor(
      this.position.x,
      this.capsuleBottomY,
      this.position.z,
      MAX_STEP_HEIGHT + MAX_FLOOR_DIST,
      _probeNormal,
    );
    if (dist >= 0) {
      this.isGrounded = true;
      this.floorNormal.copy(_probeNormal);
      this.capsuleBottomY += TARGET_FLOOR_DIST - dist;
      this.position.y = this.capsuleBottomY - TARGET_FLOOR_DIST;
      this.syncPhysicsBody(true);
    } else {
      this.isGrounded = false;
      this.floorNormal.set(0, 1, 0);
    }
  }

  private syncPhysicsBody(immediate: boolean): void {
    const bodyY = this.capsuleBottomY + this.capsuleCenterOffsetY;
    if (immediate) {
      this.rigidBody.setTranslation(
        { x: this.position.x, y: bodyY, z: this.position.z },
        true,
      );
      this.physics.world.propagateModifiedBodyPositionsToColliders();
    } else {
      this.rigidBody.setNextKinematicTranslation({
        x: this.position.x,
        y: bodyY,
        z: this.position.z,
      });
    }
  }
}
