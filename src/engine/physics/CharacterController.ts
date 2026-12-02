import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { PhysicsWorld } from './PhysicsWorld';
import { RootMotionDelta } from '../anim/Pose';

const _worldRM = new THREE.Vector3();
const _desiredMove = new THREE.Vector3();
const _targetQuat = new THREE.Quaternion();
const _upAxis = new THREE.Vector3(0, 1, 0);

export interface CharacterControllerConfig {
  capsuleRadius?: number;
  capsuleHalfHeight?: number;
  walkSpeed?: number;
  runSpeed?: number;
  jumpSpeed?: number;
  turnSpeed?: number;
}

/**
 * UE CharacterMovementComponent-inspired kinematic capsule controller
 * backed by Rapier's KinematicCharacterController.
 * Consumes animation RootMotionDelta when available, or kinematic velocity as fallback.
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

  public isGrounded = true;
  public walkSpeed: number;
  public runSpeed: number;
  public jumpSpeed: number;
  public turnSpeed: number;

  private verticalVelocity = 0;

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

    const centerOffsetY = this.capsuleHalfHeight + this.capsuleRadius;
    const rbDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
      this.position.x,
      this.position.y + centerOffsetY,
      this.position.z,
    );
    this.rigidBody = this.physics.world.createRigidBody(rbDesc);

    const colDesc = RAPIER.ColliderDesc.capsule(
      this.capsuleHalfHeight,
      this.capsuleRadius,
    ).setFriction(0.0);
    this.collider = this.physics.world.createCollider(colDesc, this.rigidBody);

    this.kcc = this.physics.world.createCharacterController(0.01);
    this.kcc.setUp({ x: 0, y: 1, z: 0 });
    this.kcc.setMaxSlopeClimbAngle(THREE.MathUtils.degToRad(45));
    this.kcc.setMinSlopeSlideAngle(THREE.MathUtils.degToRad(50));
    this.kcc.enableAutostep(0.32, 0.2, true);
    this.kcc.enableSnapToGround(0.25);
    this.kcc.setSlideEnabled(true);
  }

  public get capsuleCenterOffsetY(): number {
    return this.capsuleHalfHeight + this.capsuleRadius;
  }

  public teleport(x: number, y: number, z: number): void {
    this.position.set(x, y, z);
    this.verticalVelocity = 0;
    this.velocity.set(0, 0, 0);
    this.rigidBody.setNextKinematicTranslation({
      x,
      y: y + this.capsuleCenterOffsetY,
      z,
    });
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
  ): void {
    if (dt <= 0) return;

    // 1) Apply Root Motion rotation delta first
    if (useRootMotion) {
      this.quaternion.multiply(rootMotionDelta.deltaRot).normalize();
    }

    // 2) Smoothly orient character toward world input direction (+Z is character forward)
    const inputLen = Math.min(1, moveInputDir.length());
    if (inputLen > 0.01 && !lockSteering) {
      const targetYaw = Math.atan2(moveInputDir.x, moveInputDir.z);
      _targetQuat.setFromAxisAngle(_upAxis, targetYaw);
      const slerpFactor = 1 - Math.exp(-this.turnSpeed * dt);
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

    // 3) Compute horizontal desired translation
    _desiredMove.set(0, 0, 0);
    if (useRootMotion) {
      _worldRM
        .copy(rootMotionDelta.deltaPos)
        .applyQuaternion(this.quaternion);
      _desiredMove.x = _worldRM.x;
      _desiredMove.z = _worldRM.z;
      _desiredMove.y += _worldRM.y;
    } else if (inputLen > 0.01) {
      const targetSpeed = isSprinting ? this.runSpeed : this.walkSpeed;
      _desiredMove.x = moveInputDir.x * targetSpeed * dt;
      _desiredMove.z = moveInputDir.z * targetSpeed * dt;
    }

    // 4) Vertical jump & gravity integration
    if (this.isGrounded) {
      if (jumpRequested) {
        this.verticalVelocity = this.jumpSpeed;
        this.isGrounded = false;
      } else if (this.verticalVelocity < 0) {
        this.verticalVelocity = -0.5;
      }
    } else {
      this.verticalVelocity += -16.0 * dt;
    }

    // Disable ground snapping while ascending so jump impulse isn't glued back down
    if (this.verticalVelocity > 0.2) {
      this.kcc.disableSnapToGround();
    } else {
      this.kcc.enableSnapToGround(0.25);
    }

    _desiredMove.y += this.verticalVelocity * dt;

    // 5) Solve sweep/slide/step against Rapier world
    this.kcc.computeColliderMovement(this.collider, {
      x: _desiredMove.x,
      y: _desiredMove.y,
      z: _desiredMove.z,
    });

    const resolved = this.kcc.computedMovement();
    this.isGrounded = this.kcc.computedGrounded();

    if (this.isGrounded && this.verticalVelocity < 0) {
      this.verticalVelocity = -0.5;
    }

    this.velocity.set(resolved.x / dt, resolved.y / dt, resolved.z / dt);
    this.position.x += resolved.x;
    this.position.y += resolved.y;
    this.position.z += resolved.z;

    // Respawn safety net if fallen off gym bounds
    if (this.position.y < -12) {
      this.teleport(0, 0.5, 0);
      return;
    }

    this.rigidBody.setNextKinematicTranslation({
      x: this.position.x,
      y: this.position.y + this.capsuleCenterOffsetY,
      z: this.position.z,
    });
  }
}
