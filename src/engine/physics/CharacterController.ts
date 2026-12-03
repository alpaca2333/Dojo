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
const MIN_STEP_WIDTH = 0.2;
const MAX_SLOPE_ANGLE = THREE.MathUtils.degToRad(45);
const MIN_WALKABLE_NORMAL_Y = Math.cos(MAX_SLOPE_ANGLE);
const GRAVITY = -16.0;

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

  // Reusable zero-GC Rapier query primitives
  private readonly floorSweepShape: RAPIER.Capsule;
  private readonly floorRay = new RAPIER.Ray(
    { x: 0, y: 0, z: 0 },
    { x: 0, y: -1, z: 0 },
  );
  private readonly castPos = { x: 0, y: 0, z: 0 };
  private readonly castRot = { x: 0, y: 0, z: 0, w: 1 };
  private readonly castDown = { x: 0, y: -1, z: 0 };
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
    this.collider = this.physics.world.createCollider(colDesc, this.rigidBody);

    this.kcc = this.physics.world.createCharacterController(KCC_OFFSET);
    this.kcc.setUp({ x: 0, y: 1, z: 0 });
    this.kcc.setMaxSlopeClimbAngle(MAX_SLOPE_ANGLE);
    this.kcc.setMinSlopeSlideAngle(THREE.MathUtils.degToRad(50));
    this.kcc.setNormalNudgeFactor(1e-4);
    this.kcc.enableAutostep(MAX_STEP_HEIGHT, MIN_STEP_WIDTH, true);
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
  ): void {
    if (dt <= 0) return;

    const prevX = this.position.x;
    const prevY = this.position.y;
    const prevZ = this.position.z;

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
      // 1) Apply Root Motion rotation delta first
      if (useRootMotion) {
        this.quaternion.multiply(rootMotionDelta.deltaRot).normalize();
      }

      // 2) Smoothly orient character toward world input direction (+Z is character forward)
      const inputLen = Math.min(1, moveInputDir.length());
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
      this.verticalVelocity = this.jumpSpeed;
      this.floorNormal.set(0, 1, 0);
    }

    if (this.isGrounded) {
      this.stepGrounded(desiredX, desiredZ);
    } else {
      this.stepFalling(dt, desiredX, desiredZ);
    }

    this.velocity.set(
      (this.position.x - prevX) / dt,
      (this.position.y - prevY) / dt,
      (this.position.z - prevZ) / dt,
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
   * 2) Sweep/slide/autostep via Rapier KCC without downward press or snapToGround.
   * 3) Independently probe floor straight down and adjust height within [MIN, MAX] deadband.
   */
  private stepGrounded(dx: number, dz: number): void {
    this.verticalVelocity = 0;

    // Project horizontal displacement parallel to current walkable slope
    let rampY = 0;
    const ny = this.floorNormal.y;
    if (ny < 0.9999 && ny >= MIN_WALKABLE_NORMAL_Y) {
      rampY = -(this.floorNormal.x * dx + this.floorNormal.z * dz) / ny;
    }

    if (dx * dx + dz * dz > 1e-12) {
      this.kcc.enableAutostep(MAX_STEP_HEIGHT, MIN_STEP_WIDTH, true);
      this.moveVec.x = dx;
      this.moveVec.y = rampY;
      this.moveVec.z = dz;
      this.kcc.computeColliderMovement(this.collider, this.moveVec);
      const resolved = this.kcc.computedMovement();
      this.position.x += resolved.x;
      this.capsuleBottomY += resolved.y;
      this.position.z += resolved.z;
    }

    // Independent vertical FindFloor (matches UE MaxStepHeight + MAX_FLOOR_DIST)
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
   * UE PhysFalling equivalent:
   * 1) Integrate gravity and sweep full 3D motion without autostep.
   * 2) Cancel upward velocity on ceiling impact.
   * 3) When descending, check short vertical FindFloor to land cleanly on walkable surfaces.
   */
  private stepFalling(dt: number, dx: number, dz: number): void {
    this.verticalVelocity += GRAVITY * dt;
    const desiredY = this.verticalVelocity * dt;

    this.kcc.disableAutostep();
    this.moveVec.x = dx;
    this.moveVec.y = desiredY;
    this.moveVec.z = dz;
    this.kcc.computeColliderMovement(this.collider, this.moveVec);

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

    const hit = this.physics.world.castShape(
      this.castPos,
      this.castRot,
      this.castDown,
      this.floorSweepShape,
      0.0,
      maxDist,
      true,
      undefined,
      undefined,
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
    const rayHit = this.physics.world.castRayAndGetNormal(
      this.floorRay,
      this.capsuleCenterOffsetY + maxDist,
      true,
      undefined,
      undefined,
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
