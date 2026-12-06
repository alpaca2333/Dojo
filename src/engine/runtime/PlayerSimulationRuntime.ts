import * as THREE from 'three';
import { PhysicsWorld, TriggerOverlapEvent } from '../physics/PhysicsWorld';
import {
  CharacterController,
  CharacterControllerWorldMotionOverride,
} from '../physics/CharacterController';
import type { Entity } from '../world/Entity';
import {
  DojoCharacterAsset,
  disposeCharacterAsset,
} from '../assets/DojoAssetLoader';
import type { ModelSocketDef } from '../assets/ModelMeta';
import { DojoSkeleton } from '../anim/Skeleton';
import { DojoAnimClip } from '../anim/AnimClip';
import { AnimPlayer, AnimGraphMode } from '../anim/AnimPlayer';
import {
  AnimNotifyRunner,
  AnimNotifyCallbacks,
} from '../anim/AnimNotifyRunner';
import { AnimNotifyVfxBridge } from '../vfx/AnimNotifyVfxBridge';
import type { VfxWorldRuntime } from '../vfx/VfxWorldRuntime';
import { Pose } from '../anim/Pose';
import {
  AnimBlueprintDoc,
  AnimEvalContext,
  AnimPipeline,
  FootLockNodeParams,
  MotionMatchingPrePhysicsInput,
  createDefaultAnimBlueprintDoc,
} from '../anim/pipeline';
import {
  CharacterRotationMode,
  MotionGait,
  MotionMatchingController,
  MotionMatchingQueryContext,
  MotionMatchingRuntimeOverrides,
  ReadonlyMotionMatchingRuntimeBundle,
  RootMotionSteerer,
  drawFeatureVectorDebug,
  drawTransformTrajectoryDebug,
} from '../motionmatching';
import {
  applyLFPStyleToHierarchy,
  LFPStyleSharedUniforms,
} from '../render/LFPStyleMaterial';
import type { DebugDraw } from '../debug/DebugDraw';
import { DOJO_PALETTE } from '../../theme/palette';

export interface PlayerDebugDrawFlags {
  showMesh: boolean;
  showSkeleton: boolean;
  showJointAxes: boolean;
  showSockets: boolean;
  showCapsule: boolean;
  showRootMotionTrail: boolean;
  showIKRays: boolean;
  showFootLockDebug: boolean;
  showMMTrajectory: boolean;
  showMMPoseFeatures: boolean;
}

export interface PlayerStepInput {
  simDt: number;
  /** World-space planar movement intent vector (normalized or scaled in [0, 1]). */
  moveInputDir: THREE.Vector3;
  /** Magnitude of planar movement intent in [0, 1]. */
  inputMagnitude: number;
  /** Camera planar yaw in radians (SpringArm convention: forward = (-sin(yaw), -cos(yaw))). */
  cameraYawRad: number;
  /** Effective rotation mode for this frame (accounts for temporary RMB target lock hold). */
  effectiveRotationMode: CharacterRotationMode;
  /** Optional analog/mobile gait override, or null to derive from sprint/walk flags. */
  analogGait: MotionGait | null;
  rawSprintHeld: boolean;
  rawWalkHeld: boolean;
  rawCrouchHeld: boolean;
}

export interface PlayerSimulationRuntimeOptions {
  physics: PhysicsWorld;
  characterController: CharacterController;
  skeleton: DojoSkeleton;
  /** Optional visual character asset (`null` in headless simulation). */
  characterAsset?: DojoCharacterAsset | null;
  /** Whether `dispose()` should dispose `characterAsset` GPU resources. Default `true`. */
  ownsCharacterAsset?: boolean;
  /** Optional Three.js scene into which `characterRootGroup` is mounted. */
  mountScene?: THREE.Scene | null;
  /** Associated PIE Entity whose transform mirrors `characterController`. */
  playerEntity?: Entity | null;
  /** Explicit clip list for `AnimPlayer` (defaults to `characterAsset?.clips ?? []`). */
  initialClips?: DojoAnimClip[];
  /** Optional initial blueprint doc (deep-cloned internally so cached docs remain immutable). */
  initialBlueprintDoc?: AnimBlueprintDoc;
  initialBlueprintPath?: string;
  /** Optional pre-cached read-only Motion Matching bundle attached immediately at t=0. */
  initialMotionBundle?: ReadonlyMotionMatchingRuntimeBundle | null;
  initialMotionAssetPath?: string;
  initialAnimMode?: AnimGraphMode;
  extractRootMotion?: boolean;
  enableFootIK?: boolean;
  enableFootLock?: boolean;
  rotationMode?: CharacterRotationMode;
  walkSpeed?: number;
  runSpeed?: number;
  sprintSpeed?: number;
  showMesh?: boolean;
  lfpUniforms?: LFPStyleSharedUniforms;
  notifyCallbacks?: AnimNotifyCallbacks;
  vfxRuntime?: VfxWorldRuntime;
  initialMmOverrides?: Partial<MotionMatchingRuntimeOverrides>;
}

// Pure temporary registers overwritten synchronously within single calls (never retained)
const _unitScale = new THREE.Vector3(1, 1, 1);
const _sockBoneCompMat = new THREE.Matrix4();
const _sockLocalMat = new THREE.Matrix4();
const _sockWorldMat = new THREE.Matrix4();
const _sockPos = new THREE.Vector3();
const _sockQuat = new THREE.Quaternion();
const _sockEuler = new THREE.Euler(0, 0, 0, 'XYZ');
const _sockScale = new THREE.Vector3();
const _hitboxWorldPos = new THREE.Vector3();

/**
 * Ephemeral, self-contained simulation runtime for a single playable character session
 * (PIE Play World, Legacy Playground, or Headless Deterministic Verification).
 *
 * Architectural invariant (PIE State Isolation):
 * - Owns 100% of mutable character state: `CharacterController`, `AnimPlayer`,
 *   `MotionMatchingController`, `AnimPipeline`, `AnimEvalContext`, `Pose`,
 *   `RootMotionSteerer`, `AnimNotifyRunner`, locomotion timers, trail points,
 *   and zero-GC per-frame scratch structs (`mmPrePhysicsInputScratch`, etc.).
 * - Never shared across PIE runs: created fresh on `enterPlayMode()` and
 *   deterministically destroyed on `exitPlayMode()`.
 * - Consumes heavy compiled assets (`ReadonlyMotionMatchingRuntimeBundle`,
 *   `AnimBlueprintDoc`) strictly as read-only inputs from caches so PIE #2+
 *   attaches in 0ms with bit-for-bit identical initial state.
 */
export class PlayerSimulationRuntime {
  public readonly physics: PhysicsWorld;
  public readonly characterController: CharacterController;
  public readonly skeleton: DojoSkeleton;
  public readonly characterAsset: DojoCharacterAsset | null;
  public readonly ownsCharacterAsset: boolean;
  public readonly characterRootGroup: THREE.Group | null;
  public readonly playerEntity: Entity | null;

  public readonly animPlayer: AnimPlayer;
  public readonly motionMatcher: MotionMatchingController;
  public readonly animPipeline: AnimPipeline;
  public readonly animEvalCtx: AnimEvalContext;
  public readonly currentPose: Pose;
  public readonly rootMotionSteerer = new RootMotionSteerer();
  public readonly notifyRunner = new AnimNotifyRunner();
  public readonly abortController = new AbortController();

  public readonly spawnPosition: THREE.Vector3;
  public readonly spawnQuaternion: THREE.Quaternion;

  public activeBlueprintPath: string;
  public activeMotionDbPath: string;
  public motionDbLoading = false;
  public motionDbLoadSeq = 0;
  public blueprintLoadSeq = 0;

  public walkSpeed: number;
  public runSpeed: number;
  public sprintSpeed: number;
  public enableFootIK: boolean;
  public enableFootLock: boolean;
  public rotationMode: CharacterRotationMode;
  public isCrouching = false;
  public jumpQueued = false;
  public attackQueued = false;

  public lastCurveValues: Record<string, number> = {};
  public lastRMDelta: [number, number, number] = [0, 0, 0];
  public lastRMSpeed = 0;

  private disposed = false;
  private wasGrounded: boolean;
  private airTime = 0;
  private lastAirVerticalSpeed = 0;
  private landLightTimer = 0;
  private landHeavyTimer = 0;
  private pivotHoldTimer = 0;
  private pendingPipelineTeleport = true;

  // Zero-GC per-runtime scratch objects (strictly bound to THIS runtime instance)
  private readonly smoothedCharVel = new THREE.Vector3();
  private readonly mmFutureVelScratch = new THREE.Vector3();
  private readonly steeredVelScratch = new THREE.Vector3();
  private readonly steeredFacingScratch = new THREE.Quaternion();
  private readonly worldMotionOverrideScratch: CharacterControllerWorldMotionOverride;
  private readonly motionContextScratch: MotionMatchingQueryContext;
  private readonly mmPrePhysicsInputScratch: MotionMatchingPrePhysicsInput;
  private readonly charWorldMat = new THREE.Matrix4();
  private readonly moveInputScratch = new THREE.Vector3();
  private readonly charForwardScratch = new THREE.Vector3();

  private readonly trailPoints: THREE.Vector3[] = [];
  private readonly maxTrailPoints = 140;
  private trailSampleTimer = 0;

  private readonly notifyVfxBridge: AnimNotifyVfxBridge;
  private readonly notifyCallbacks: AnimNotifyCallbacks;

  constructor(options: PlayerSimulationRuntimeOptions) {
    this.physics = options.physics;
    this.characterController = options.characterController;
    this.skeleton = options.skeleton;
    this.characterAsset = options.characterAsset ?? null;
    this.ownsCharacterAsset = options.ownsCharacterAsset ?? true;
    this.playerEntity = options.playerEntity ?? null;
    this.notifyVfxBridge = new AnimNotifyVfxBridge({
      getVfxRuntime: () => options.vfxRuntime ?? null,
      getCharacterAsset: () => this.characterAsset,
      getRootObject: () => this.characterRootGroup,
    });
    this.notifyCallbacks = this.notifyVfxBridge.wrapCallbacks(
      options.notifyCallbacks,
    );

    this.spawnPosition = this.characterController.position.clone();
    this.spawnQuaternion = this.characterController.quaternion.clone().normalize();
    this.wasGrounded = this.characterController.isGrounded;

    this.walkSpeed = options.walkSpeed ?? 2.0;
    this.runSpeed = options.runSpeed ?? 5.0;
    this.sprintSpeed = options.sprintSpeed ?? 7.0;
    this.enableFootIK = options.enableFootIK ?? true;
    this.enableFootLock = options.enableFootLock ?? true;
    this.rotationMode = options.rotationMode ?? 'orient_to_movement';
    this.activeBlueprintPath = options.initialBlueprintPath ?? '';
    this.activeMotionDbPath = options.initialMotionAssetPath ?? '';

    const clips = options.initialClips ?? this.characterAsset?.clips ?? [];
    this.animPlayer = new AnimPlayer(this.skeleton, clips);
    this.animPlayer.mode = options.initialAnimMode ?? 'motion_matching';
    this.animPlayer.extractRootMotion = options.extractRootMotion ?? true;

    this.motionMatcher = new MotionMatchingController(this.skeleton);
    if (options.initialMmOverrides) {
      this.motionMatcher.setOverrides(options.initialMmOverrides);
    }

    this.currentPose = new Pose(this.skeleton.boneCount);
    this.currentPose.resetToBindPose(this.skeleton);
    this.currentPose.computeComponentSpace(this.skeleton);

    this.animEvalCtx = new AnimEvalContext();
    this.animEvalCtx.bindSkeleton(this.skeleton, this.characterAsset?.meta);

    const clonedBp = options.initialBlueprintDoc
      ? structuredClone(options.initialBlueprintDoc)
      : createDefaultAnimBlueprintDoc();
    this.animPipeline = new AnimPipeline(clonedBp, this.activeBlueprintPath);
    this.syncBlueprintOverridesToRuntime(options.enableFootLock);
    this.animPipeline.reset();

    this.worldMotionOverrideScratch = {
      velocityXZ: this.steeredVelScratch,
      facingQuat: this.steeredFacingScratch,
    };

    this.motionContextScratch = {
      movementMode: 'on_ground',
      stance: 'stand',
      movementState: 'idle',
      gait: 'run',
      speed2D: 0,
      timeToLand: 0,
      isStarting: false,
      isPivoting: false,
      shouldTurnInPlace: false,
      shouldSpinTransition: false,
      justLandedLight: false,
      justLandedHeavy: false,
      justTraversed: false,
      currentDatabaseTags: [],
    };

    this.mmPrePhysicsInputScratch = {
      controller: this.motionMatcher,
      charPos: this.characterController.position,
      charFacing: this.characterController.quaternion,
      charVelocity: this.smoothedCharVel,
      desiredInputDir: this.moveInputScratch,
      isSprinting: false,
      extractRootMotion: this.animPlayer.extractRootMotion,
      motionContext: this.motionContextScratch,
      targetMaxSpeed: this.runSpeed,
      controllerYawRad: Math.PI,
      isGrounded: this.wasGrounded,
      desiredFacingYawRad: undefined,
    };

    if (this.characterAsset) {
      if (options.lfpUniforms) {
        applyLFPStyleToHierarchy(
          this.characterAsset.rootObject,
          options.lfpUniforms,
          { normalizeRoughnessToLFP: true },
        );
      }
      this.characterAsset.rootObject.visible = options.showMesh ?? true;
      for (const sm of this.characterAsset.skinnedMeshes) {
        this.currentPose.applyToSkinnedMesh(sm, this.skeleton);
      }

      const rootGroup = new THREE.Group();
      rootGroup.name = 'PlayerSimulationRoot';
      rootGroup.position.copy(this.characterController.position);
      rootGroup.quaternion.copy(this.characterController.quaternion);
      rootGroup.add(this.characterAsset.rootObject);
      rootGroup.updateMatrixWorld(true);
      this.charWorldMat.copy(rootGroup.matrixWorld);
      this.characterRootGroup = rootGroup;

      if (options.mountScene) {
        options.mountScene.add(rootGroup);
      }
    } else {
      this.characterRootGroup = null;
      this.charWorldMat.compose(
        this.characterController.position,
        this.characterController.quaternion,
        _unitScale,
      );
    }

    if (options.initialMotionBundle) {
      this.attachMotionMatchingBundle(options.initialMotionBundle);
    }
  }

  public get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Attaches a read-only compiled `MotionMatchingRuntimeBundle` to this runtime's
   * isolated `MotionMatchingController` and initializes trajectory/pose history from
   * the character's current transform.
   */
  public attachMotionMatchingBundle(
    bundle: ReadonlyMotionMatchingRuntimeBundle,
  ): void {
    if (this.disposed) return;
    this.motionMatcher.setChooserRuntime({
      sourceKind: bundle.sourceKind,
      sourcePath: bundle.sourcePath,
      chooserDoc: bundle.chooserDoc,
      indicesByPath: bundle.indicesByPath,
      primaryDatabasePath: bundle.primaryDatabasePath,
    });
    this.motionMatcher.resetState(
      this.characterController.position,
      this.characterController.quaternion,
    );
    this.rootMotionSteerer.syncWorldVelocity(this.characterController.velocity);
    this.pendingPipelineTeleport = true;
  }

  /**
   * Loads a cloned Animation Blueprint doc into this runtime's `AnimPipeline` and
   * syncs Motion Matching / Inertialization parameters to `motionMatcher`.
   * Returns the blueprint's configured Motion Matching `sourcePath` if any.
   */
  public applyAnimBlueprintDoc(
    doc: AnimBlueprintDoc,
    assetPath?: string,
  ): string | undefined {
    if (this.disposed) return undefined;
    if (assetPath !== undefined) {
      this.activeBlueprintPath = assetPath;
    }
    this.animPipeline.loadBlueprint(structuredClone(doc), assetPath);
    return this.syncBlueprintOverridesToRuntime();
  }

  private syncBlueprintOverridesToRuntime(
    explicitFootLockOverride?: boolean,
  ): string | undefined {
    const flNode = this.animPipeline.getFootLockNode();
    if (flNode) {
      if (explicitFootLockOverride !== undefined) {
        this.enableFootLock = explicitFootLockOverride;
        this.animPipeline.setFootLockEnabled(explicitFootLockOverride);
      } else {
        this.enableFootLock = flNode.enabled;
      }
    }

    const mmParams = this.animPipeline.getMotionMatchingParams();
    const inertParams = this.animPipeline.getInertializationParams();
    const overridePatch: Partial<MotionMatchingRuntimeOverrides> = {};
    if (mmParams) {
      overridePatch.driveMode = mmParams.driveMode;
      overridePatch.searchMode = mmParams.searchMode;
      overridePatch.enablePlayRateWarping = mmParams.enablePlayRateWarping;
    }
    if (inertParams) {
      overridePatch.useInertialization = inertParams.mode === 'inertialization';
      overridePatch.blendTime = inertParams.blendTime;
    }
    if (Object.keys(overridePatch).length > 0) {
      this.motionMatcher.setOverrides(overridePatch);
    }
    return mmParams?.sourcePath || undefined;
  }

  public setMotionMatchingOverrides(
    patch: Partial<MotionMatchingRuntimeOverrides>,
  ): void {
    if (this.disposed) return;
    this.motionMatcher.setOverrides(patch);
    if (patch.driveMode !== undefined) {
      this.rootMotionSteerer.syncWorldVelocity(this.characterController.velocity);
    }
  }

  public setEnableFootLock(enabled: boolean): void {
    if (this.disposed) return;
    this.enableFootLock = enabled;
    this.animPipeline.setFootLockEnabled(enabled);
  }

  public setFootLockParams(patch: Partial<FootLockNodeParams>): void {
    if (this.disposed) return;
    this.animPipeline.patchFootLockParams(patch);
  }

  public setMeshVisible(visible: boolean): void {
    if (this.characterAsset) {
      this.characterAsset.rootObject.visible = visible;
    }
  }

  public requestJump(): void {
    if (this.disposed) return;
    this.jumpQueued = true;
    if (this.isCrouching) {
      this.isCrouching = false;
    }
  }

  public resetMotionMatching(): void {
    if (this.disposed) return;
    this.smoothedCharVel.set(0, 0, 0);
    this.rootMotionSteerer.reset();
    this.animPipeline.reset();
    this.pendingPipelineTeleport = true;
    this.motionMatcher.resetState(
      this.characterController.position,
      this.characterController.quaternion,
    );
  }

  public resetPosition(
    pos: THREE.Vector3 = this.spawnPosition,
    quat: THREE.Quaternion = this.spawnQuaternion,
  ): void {
    if (this.disposed) return;
    this.characterController.teleport(pos.x, pos.y, pos.z);
    this.characterController.quaternion.copy(quat).normalize();
    this.wasGrounded = this.characterController.isGrounded;
    this.airTime = 0;
    this.lastAirVerticalSpeed = 0;
    this.landLightTimer = 0;
    this.landHeavyTimer = 0;
    this.pivotHoldTimer = 0;
    this.isCrouching = false;
    this.jumpQueued = false;
    this.attackQueued = false;
    this.smoothedCharVel.set(0, 0, 0);
    this.rootMotionSteerer.reset();
    this.animPipeline.reset();
    this.notifyRunner.reset(this.notifyCallbacks, true);
    this.lastCurveValues = {};
    this.lastRMDelta = [0, 0, 0];
    this.lastRMSpeed = 0;
    this.currentPose.rootMotionDelta.reset();
    this.pendingPipelineTeleport = true;
    this.trailPoints.length = 0;
    this.trailSampleTimer = 0;
    this.motionMatcher.resetState(
      this.characterController.position,
      this.characterController.quaternion,
    );
    this.syncVisualAndEntityTransform();
  }

  /**
   * Advances character simulation (Physics, Motion Matching / AnimPipeline Pre-Physics,
   * Notifies, RootMotionSteerer, CharacterController, Post-Physics FootLock + FootIK,
   * and SkinnedMesh pose upload) by one frame. Zero heap allocations in steady state.
   */
  public step(
    input: PlayerStepInput,
    outTriggerEvents?: TriggerOverlapEvent[],
  ): void {
    if (this.disposed) return;

    const { simDt, cameraYawRad, effectiveRotationMode, analogGait } = input;
    const inputMagnitude = Math.min(1, Math.max(0, input.inputMagnitude));
    const hasMoveInput = inputMagnitude > 0.05;

    if (hasMoveInput) {
      this.moveInputScratch.copy(input.moveInputDir);
      const len = Math.hypot(
        this.moveInputScratch.x,
        this.moveInputScratch.z,
      );
      if (len > 1e-4) {
        this.moveInputScratch.set(
          this.moveInputScratch.x / len,
          0,
          this.moveInputScratch.z / len,
        );
      } else {
        this.moveInputScratch.set(0, 0, 0);
      }
    } else {
      this.moveInputScratch.set(0, 0, 0);
    }

    const isTargetLock = effectiveRotationMode === 'strafe';
    const cameraForwardYaw = Math.atan2(
      -Math.sin(cameraYawRad),
      -Math.cos(cameraYawRad),
    );
    const desiredFacingYaw = isTargetLock ? cameraForwardYaw : undefined;

    const moveForwardDot = hasMoveInput
      ? this.moveInputScratch.x * -Math.sin(cameraYawRad) +
        this.moveInputScratch.z * -Math.cos(cameraYawRad)
      : 1;
    // GASP Strafe rule: sprint only counts when moving roughly forward relative to camera facing (dot >= 0.5)
    const sprintAllowed = !isTargetLock || moveForwardDot >= 0.5;
    const isSprinting = analogGait
      ? analogGait === 'sprint' && sprintAllowed
      : input.rawSprintHeld && sprintAllowed;
    const isWalking = analogGait ? analogGait === 'walk' : input.rawWalkHeld;

    if (isSprinting && this.isCrouching && hasMoveInput) {
      this.isCrouching = false;
    }
    const effectiveCrouching =
      (this.isCrouching || input.rawCrouchHeld) &&
      !(isSprinting && hasMoveInput);

    const activeGait: MotionGait =
      analogGait === 'sprint' && !sprintAllowed
        ? 'run'
        : (analogGait ??
          (isSprinting ? 'sprint' : isWalking ? 'walk' : 'run'));
    const targetMaxSpeed = effectiveCrouching
      ? activeGait === 'walk'
        ? Math.min(1.5, this.walkSpeed)
        : Math.min(2.1, this.runSpeed)
      : activeGait === 'walk'
        ? this.walkSpeed
        : activeGait === 'sprint'
          ? this.sprintSpeed
          : this.runSpeed;

    const isMM =
      this.animPlayer.mode === 'motion_matching' &&
      Boolean(this.motionMatcher.getIndex());
    const mmDriveMode = isMM
      ? this.motionMatcher.getEffectiveDriveMode()
      : 'raw_root_motion';
    const isSteeredMM =
      isMM &&
      this.animPlayer.extractRootMotion &&
      mmDriveMode === 'steered_root_motion';
    const isKinematicMM = isMM && mmDriveMode === 'kinematic_cmc';
    const useRMForController =
      this.animPlayer.extractRootMotion &&
      !isKinematicMM &&
      (isMM ||
        this.animPlayer.isMontagePlaying() ||
        this.animPlayer.mode === 'manual_clip' ||
        this.hasLocomotionRootMotion());

    const jumpReq = this.jumpQueued;
    if (simDt > 0) this.jumpQueued = false;

    const controllerInput =
      this.animPlayer.mode === 'locomotion' || isMM
        ? this.moveInputScratch
        : this.moveInputScratch.set(0, 0, 0);

    // Airborne and takeoff frames run Physics BEFORE Motion Matching so takeoff
    // and landing impact trigger Jump/Land transitions on the exact same frame.
    const physicsFirstThisFrame =
      isMM &&
      simDt > 0 &&
      (!this.characterController.isGrounded || jumpReq);

    if (physicsFirstThisFrame) {
      let worldMotionOverride:
        | CharacterControllerWorldMotionOverride
        | undefined;
      if (isSteeredMM) {
        this.rootMotionSteerer.step(
          {
            dt: simDt,
            rawDeltaPos: this.currentPose.rootMotionDelta.deltaPos,
            rawDeltaRot: this.currentPose.rootMotionDelta.deltaRot,
            charQuat: this.characterController.quaternion,
            moveInputDir: controllerInput,
            isGrounded: false,
            isPivoting: false,
            didJump: false,
            jumpBlendTime: this.motionMatcher.lastTransitionBlendTime,
            targetMaxSpeed,
            desiredFacingYaw,
          },
          this.steeredVelScratch,
          this.steeredFacingScratch,
        );
        worldMotionOverride = this.worldMotionOverrideScratch;
      }

      const effectiveTurnOverride = isKinematicMM ? 8.0 : undefined;
      this.characterController.update(
        simDt,
        controllerInput,
        isSprinting,
        jumpReq,
        useRMForController,
        this.currentPose.rootMotionDelta,
        this.animPlayer.isMontagePlaying(),
        targetMaxSpeed,
        effectiveTurnOverride,
        worldMotionOverride,
        desiredFacingYaw,
      );
      this.rootMotionSteerer.syncWorldVelocity(this.characterController.velocity);
      this.physics.step(simDt, outTriggerEvents);
    }

    // Track landing edge & air vertical velocity
    const groundedNow = this.characterController.isGrounded;
    if (!groundedNow) {
      if (simDt > 0) this.airTime += simDt;
      this.lastAirVerticalSpeed = Math.min(
        this.lastAirVerticalSpeed,
        this.characterController.verticalSpeed,
      );
    } else {
      if (
        !this.wasGrounded &&
        this.airTime >= 0.16 &&
        this.lastAirVerticalSpeed <= -1.2
      ) {
        if (Math.abs(this.lastAirVerticalSpeed) >= 7.0) {
          this.landHeavyTimer = 0.12;
          this.landLightTimer = 0;
        } else {
          this.landLightTimer = 0.12;
          this.landHeavyTimer = 0;
        }
      }
      this.airTime = 0;
      this.lastAirVerticalSpeed = 0;
    }
    this.wasGrounded = groundedNow;

    if (simDt > 0) {
      if (this.landLightTimer > 0) {
        this.landLightTimer = Math.max(0, this.landLightTimer - simDt);
      }
      if (this.landHeavyTimer > 0) {
        this.landHeavyTimer = Math.max(0, this.landHeavyTimer - simDt);
      }
      if (this.pivotHoldTimer > 0) {
        this.pivotHoldTimer = Math.max(0, this.pivotHoldTimer - simDt);
      }
    }

    if (this.attackQueued) {
      this.attackQueued = false;
      if (this.animPlayer.attackClipName) {
        this.animPlayer.triggerMontage(this.animPlayer.attackClipName);
      }
    }

    // Drive BlendSpace parameter smoothly from input
    if (simDt > 0 && this.animPlayer.mode === 'locomotion') {
      const targetParam = hasMoveInput ? (isSprinting ? 1.0 : 0.5) : 0.0;
      const dampRate = hasMoveInput ? 10.0 : 12.0;
      this.animPlayer.locomotionParam = THREE.MathUtils.lerp(
        this.animPlayer.locomotionParam,
        targetParam,
        1 - Math.exp(-dampRate * simDt),
      );
    }

    // Evaluate Explicit Animation Pose + Root Motion Delta
    if (simDt > 0) {
      if (
        isMM &&
        (mmDriveMode === 'steered_root_motion' ||
          mmDriveMode === 'kinematic_cmc')
      ) {
        this.smoothedCharVel.copy(this.characterController.velocity);
      } else {
        const velAlpha = 1 - Math.exp(-22 * simDt);
        this.smoothedCharVel.lerp(this.characterController.velocity, velAlpha);
      }
      if (this.smoothedCharVel.lengthSq() < 1e-4) {
        this.smoothedCharVel.set(0, 0, 0);
      }
    }

    let mmTurnSpeedOverride: number | undefined;
    let isPivotingNow = false;

    if (isMM) {
      const vel = this.smoothedCharVel;
      const speed2D = Math.hypot(vel.x, vel.z);
      const isMoving = hasMoveInput;

      if (hasMoveInput && speed2D > 1.2 && groundedNow) {
        const invSpd = 1 / speed2D;
        const dot =
          (vel.x * invSpd) * this.moveInputScratch.x +
          (vel.z * invSpd) * this.moveInputScratch.z;
        if (dot <= -0.45) {
          this.pivotHoldTimer = 0.22;
        }
      } else if (!hasMoveInput) {
        this.pivotHoldTimer = 0;
      }
      const isPivoting = this.pivotHoldTimer > 0;

      this.motionMatcher.trajectoryPredictor.getVelocityAtTime(
        0.5,
        this.mmFutureVelScratch,
        0.05,
      );
      const futureSpeed = Math.max(
        Math.hypot(this.mmFutureVelScratch.x, this.mmFutureVelScratch.z),
        hasMoveInput ? targetMaxSpeed : 0,
      );
      const activeTags = this.motionMatcher.getActiveDatabaseTags();
      const inPivotDb = activeTags.includes('Pivots');
      isPivotingNow = isPivoting || inPivotDb;
      const isStarting =
        groundedNow &&
        isMoving &&
        hasMoveInput &&
        !isPivoting &&
        !inPivotDb &&
        futureSpeed - speed2D >= 1.0;

      mmTurnSpeedOverride = isPivotingNow ? 2.0 : 5.5;

      const vSpeed = this.characterController.verticalSpeed;
      const timeToLand =
        !groundedNow && vSpeed < -0.2
          ? Math.max(
              0,
              Math.min(
                2.0,
                Math.max(0, this.characterController.position.y) /
                  Math.max(0.5, -vSpeed),
              ),
            )
          : !groundedNow
            ? 0.8
            : 0;

      let shouldTurnInPlace = false;
      if (isTargetLock && groundedNow && !isMoving && speed2D < 0.25) {
        this.charForwardScratch
          .set(0, 0, 1)
          .applyQuaternion(this.characterController.quaternion);
        const charYaw = Math.atan2(
          this.charForwardScratch.x,
          this.charForwardScratch.z,
        );
        let yawDiff = cameraForwardYaw - charYaw;
        while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
        while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
        const camYawRate = Math.abs(
          this.motionMatcher.trajectoryPredictor.getControllerYawRate(),
        );
        shouldTurnInPlace = Math.abs(yawDiff) > 0.35 || camYawRate > 0.85;
      }

      const ctx = this.motionContextScratch;
      ctx.movementMode = groundedNow ? 'on_ground' : 'in_air';
      ctx.stance = effectiveCrouching ? 'crouch' : 'stand';
      ctx.movementState = isMoving ? 'moving' : 'idle';
      ctx.gait = activeGait;
      ctx.speed2D = speed2D;
      ctx.timeToLand = timeToLand;
      ctx.isStarting = isStarting;
      ctx.isPivoting = isPivoting;
      ctx.shouldTurnInPlace = shouldTurnInPlace;
      ctx.shouldSpinTransition = false;
      ctx.justLandedLight = this.landLightTimer > 0;
      ctx.justLandedHeavy = this.landHeavyTimer > 0;
      ctx.justTraversed = false;
      ctx.currentDatabaseTags = activeTags;

      // Refresh every field explicitly so pointers can never go stale
      const mmIn = this.mmPrePhysicsInputScratch;
      mmIn.controller = this.motionMatcher;
      mmIn.charPos = this.characterController.position;
      mmIn.charFacing = this.characterController.quaternion;
      mmIn.charVelocity = this.smoothedCharVel;
      mmIn.desiredInputDir = this.moveInputScratch;
      mmIn.isSprinting = isSprinting;
      mmIn.extractRootMotion = this.animPlayer.extractRootMotion;
      mmIn.motionContext = ctx;
      mmIn.targetMaxSpeed = targetMaxSpeed;
      mmIn.controllerYawRad = cameraYawRad;
      mmIn.isGrounded = groundedNow;
      mmIn.desiredFacingYawRad = desiredFacingYaw;

      // Phase 1 (Pre-Physics): Execute compiled AnimPipeline source & blend nodes
      this.animEvalCtx.dt = simDt;
      this.animEvalCtx.extractRootMotion = this.animPlayer.extractRootMotion;
      this.animEvalCtx.animPlayer = this.animPlayer;
      this.animEvalCtx.motionMatchingInput = mmIn;
      this.animPipeline.evaluatePrePhysics(this.currentPose, this.animEvalCtx);

      if (
        (this.landLightTimer > 0 || this.landHeavyTimer > 0) &&
        this.motionMatcher.getActiveDatabaseTags().includes('Lands')
      ) {
        this.landLightTimer = 0;
        this.landHeavyTimer = 0;
      }
    } else {
      this.animEvalCtx.motionMatchingInput = null;
      this.animPlayer.update(simDt, this.currentPose);
      this.animEvalCtx.lastEvaluatedSample = this.animPlayer.lastEvaluatedSample;
    }

    const rm = this.currentPose.rootMotionDelta;

    const evalSample = isMM
      ? (this.animEvalCtx.lastEvaluatedSample ??
        this.motionMatcher.lastEvaluatedSample)
      : this.animPlayer.lastEvaluatedSample;
    if (evalSample) {
      this.lastCurveValues = evalSample.clip.evaluateAllCurves(
        evalSample.currTime,
      );
      if (simDt > 0) {
        this.notifyRunner.step(
          evalSample.clip,
          evalSample.prevTime,
          evalSample.currTime,
          evalSample.weight,
          simDt,
          this.notifyCallbacks,
        );
      }
    } else {
      this.lastCurveValues = {};
      this.notifyRunner.reset(this.notifyCallbacks, true);
    }

    if (simDt > 0) {
      this.lastRMDelta = [rm.deltaPos.x, rm.deltaPos.y, rm.deltaPos.z];
      this.lastRMSpeed = rm.deltaPos.length() / simDt;
    }

    // Drive Rapier Character Controller (if not already stepped physics-first for air/takeoff)
    if (!physicsFirstThisFrame) {
      let worldMotionOverride:
        | CharacterControllerWorldMotionOverride
        | undefined;
      if (isSteeredMM && simDt > 0) {
        this.rootMotionSteerer.step(
          {
            dt: simDt,
            rawDeltaPos: rm.deltaPos,
            rawDeltaRot: rm.deltaRot,
            charQuat: this.characterController.quaternion,
            moveInputDir: controllerInput,
            isGrounded: groundedNow,
            isPivoting: isPivotingNow,
            didJump: this.motionMatcher.didJumpThisFrame,
            jumpBlendTime: this.motionMatcher.lastTransitionBlendTime,
            targetMaxSpeed,
            desiredFacingYaw,
          },
          this.steeredVelScratch,
          this.steeredFacingScratch,
        );
        worldMotionOverride = this.worldMotionOverrideScratch;
      }

      const effectiveTurnOverride = isKinematicMM
        ? 8.0
        : isMM && useRMForController && !isSteeredMM
          ? mmTurnSpeedOverride
          : undefined;

      this.characterController.update(
        simDt,
        controllerInput,
        isSprinting,
        jumpReq,
        useRMForController,
        rm,
        this.animPlayer.isMontagePlaying(),
        targetMaxSpeed,
        effectiveTurnOverride,
        worldMotionOverride,
        desiredFacingYaw,
      );

      if (simDt > 0) {
        this.rootMotionSteerer.syncWorldVelocity(this.characterController.velocity);
      }

      this.physics.step(simDt, outTriggerEvents);
    }

    this.syncVisualAndEntityTransform();

    // Phase 2 (Post-Physics): FK + FootLockNode -> GroundFootIKNode -> LegIKSolverNode
    this.animEvalCtx.dt = simDt;
    this.animEvalCtx.physics = this.physics;
    this.animEvalCtx.characterCollider = this.characterController.collider;
    this.animEvalCtx.curveValues = this.lastCurveValues;
    this.animEvalCtx.allowFootIK = this.enableFootIK;
    this.animEvalCtx.allowFootLock = this.enableFootLock;
    this.animEvalCtx.didTeleport = this.pendingPipelineTeleport;
    this.pendingPipelineTeleport = false;
    this.animEvalCtx.syncWorldTransform(
      this.characterController.position,
      this.characterController.quaternion,
      this.charWorldMat,
      this.characterController.velocity,
      this.characterController.isGrounded,
      this.characterController.floorNormal,
    );
    this.animPipeline.evaluatePostPhysics(this.currentPose, this.animEvalCtx);

    // Upload Final Pose to SkinnedMesh(es) when visual asset is present
    if (this.characterAsset) {
      for (const sm of this.characterAsset.skinnedMeshes) {
        this.currentPose.applyToSkinnedMesh(sm, this.skeleton);
      }
    }

    // Record Root Motion Breadcrumb Trail
    if (simDt > 0 && this.characterRootGroup) {
      this.trailSampleTimer += simDt;
      if (this.trailSampleTimer >= 0.035) {
        this.trailSampleTimer = 0;
        const p = this.characterController.position.clone();
        p.y += 0.03;
        if (
          this.trailPoints.length === 0 ||
          this.trailPoints[this.trailPoints.length - 1].distanceToSquared(p) >
            0.0009
        ) {
          this.trailPoints.push(p);
          if (this.trailPoints.length > this.maxTrailPoints) {
            this.trailPoints.shift();
          }
        }
      }
    }
  }

  public syncDebugEvalFlags(showIKRays: boolean, showFootLockDebug: boolean): void {
    this.animEvalCtx.showIKRays = showIKRays;
    this.animEvalCtx.showFootLockDebug = showFootLockDebug;
  }

  public emitDebugVisuals(
    debugDraw: DebugDraw,
    debugFlags: PlayerDebugDrawFlags,
  ): void {
    if (this.disposed) return;

    if (debugFlags.showSkeleton) {
      debugDraw.drawSkeleton(
        this.currentPose,
        this.skeleton,
        this.charWorldMat,
        debugFlags.showJointAxes,
      );
    }

    if (debugFlags.showSockets && this.characterAsset?.meta?.sockets) {
      for (const sock of this.characterAsset.meta.sockets) {
        if (this.computeSocketWorldMatrix(sock, _sockWorldMat)) {
          debugDraw.drawTransformAxes(_sockWorldMat, 0.14);
          _hitboxWorldPos.setFromMatrixPosition(_sockWorldMat);
          debugDraw.drawWireSphere(
            _hitboxWorldPos,
            0.026,
            DOJO_PALETTE.orange400,
            10,
          );
        }
      }
    }

    if (debugFlags.showCapsule) {
      debugDraw.drawWireCapsule(
        this.characterController.position,
        this.characterController.capsuleRadius,
        this.characterController.capsuleHalfHeight,
        this.characterController.isGrounded
          ? DOJO_PALETTE.green500
          : DOJO_PALETTE.yellow500,
      );
    }

    if (debugFlags.showRootMotionTrail && this.trailPoints.length >= 2) {
      for (let i = 1; i < this.trailPoints.length; i++) {
        debugDraw.addLine(
          this.trailPoints[i - 1],
          this.trailPoints[i],
          DOJO_PALETTE.orange500,
        );
      }
    }

    this.animPipeline.drawDebug(debugDraw, this.animEvalCtx);

    if (
      this.animPlayer.mode === 'motion_matching' &&
      this.motionMatcher.getIndex()
    ) {
      const mmIndex = this.motionMatcher.getIndex()!;
      const mmRes = this.motionMatcher.lastResult;

      if (debugFlags.showMMTrajectory) {
        drawTransformTrajectoryDebug(
          debugDraw,
          this.motionMatcher.trajectoryPredictor.trajectory,
          0.045,
        );
      }

      if (mmRes?.valid && mmRes.poseIdx >= 0) {
        const matchedVec = mmIndex.getPoseVectorSlice(mmRes.poseIdx);
        drawFeatureVectorDebug(
          debugDraw,
          mmIndex.schema,
          matchedVec,
          this.characterController.position,
          this.characterController.quaternion,
          {
            drawTrajectory: debugFlags.showMMTrajectory,
            drawPoseBones: debugFlags.showMMPoseFeatures,
            overrideColorHex: debugFlags.showMMTrajectory
              ? undefined
              : DOJO_PALETTE.green500,
            heightOffset: 0.06,
          },
        );
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort();
    this.motionDbLoading = false;
    this.notifyRunner.reset(undefined, true);
    this.notifyVfxBridge.dispose();
    this.animEvalCtx.physics = null;
    this.animEvalCtx.characterCollider = undefined;
    this.animEvalCtx.animPlayer = null;
    this.animEvalCtx.motionMatchingInput = null;
    this.trailPoints.length = 0;

    if (this.characterRootGroup) {
      if (this.characterRootGroup.parent) {
        this.characterRootGroup.parent.remove(this.characterRootGroup);
      }
      this.characterRootGroup.clear();
    }
    if (this.ownsCharacterAsset && this.characterAsset) {
      disposeCharacterAsset(this.characterAsset);
    }
  }

  private syncVisualAndEntityTransform(): void {
    if (this.characterRootGroup) {
      this.characterRootGroup.position.copy(this.characterController.position);
      this.characterRootGroup.quaternion.copy(
        this.characterController.quaternion,
      );
      this.characterRootGroup.updateMatrixWorld(true);
      this.charWorldMat.copy(this.characterRootGroup.matrixWorld);
    } else {
      this.charWorldMat.compose(
        this.characterController.position,
        this.characterController.quaternion,
        _unitScale,
      );
    }

    if (this.playerEntity) {
      this.playerEntity.object3d.position.copy(
        this.characterController.position,
      );
      this.playerEntity.object3d.quaternion.copy(
        this.characterController.quaternion,
      );
    }
  }

  private hasLocomotionRootMotion(): boolean {
    const walk = this.animPlayer.clips.get(this.animPlayer.walkClipName);
    const run = this.animPlayer.clips.get(this.animPlayer.runClipName);
    return Boolean(walk?.hasRootMotion || run?.hasRootMotion);
  }

  private computeSocketWorldMatrix(
    sock: ModelSocketDef,
    out: THREE.Matrix4,
  ): boolean {
    const boneIdx = this.skeleton.findBoneIndex(sock.boneName);
    if (boneIdx < 0) return false;
    this.currentPose.getComponentMatrix(boneIdx, _sockBoneCompMat);
    _sockPos.set(sock.position[0], sock.position[1], sock.position[2]);
    _sockEuler.set(
      THREE.MathUtils.degToRad(sock.rotationEulerDeg[0]),
      THREE.MathUtils.degToRad(sock.rotationEulerDeg[1]),
      THREE.MathUtils.degToRad(sock.rotationEulerDeg[2]),
      'XYZ',
    );
    _sockQuat.setFromEuler(_sockEuler);
    _sockScale.set(sock.scale[0], sock.scale[1], sock.scale[2]);
    _sockLocalMat.compose(_sockPos, _sockQuat, _sockScale);

    out
      .copy(this.charWorldMat)
      .multiply(_sockBoneCompMat)
      .multiply(_sockLocalMat);
    return true;
  }
}
