import * as THREE from 'three';
import { PhysicsWorld, TriggerOverlapEvent } from './physics/PhysicsWorld';
import {
  CharacterController,
  CharacterControllerWorldMotionOverride,
} from './physics/CharacterController';
import { SpringArmCamera } from './camera/SpringArmCamera';
import { DebugDraw } from './debug/DebugDraw';
import { dojoConsole } from './ConsoleStore';
import type { SceneDocument } from './scene/SceneTypes';
import { scriptRegistry } from './scripting/ScriptRegistry';
import type { ScriptInputAPI } from './scripting/sdk';
import { DojoWorld } from './world/DojoWorld';
import type { Entity } from './world/Entity';
import {
  GizmoMode,
  GizmoSpace,
  ViewportTools,
  ViewportToolsCallbacks,
} from './world/ViewportTools';
import {
  DojoAssetLoader,
  DojoCharacterAsset,
  MeshPartSummary,
  disposeCharacterAsset,
} from './assets/DojoAssetLoader';
import { DojoModelMeta, ModelSocketDef } from './assets/ModelMeta';
import { createProceduralMannequin } from './procedural/ProceduralMannequin';
import { AnimPlayer, AnimGraphMode } from './anim/AnimPlayer';
import { DojoAnimClip, SkeletonMatchReport } from './anim/AnimClip';
import {
  AnimNotifyRunner,
  ActiveNotifyStateSnapshot,
  FiredNotifyLog,
  AnimNotifyCallbacks,
} from './anim/AnimNotifyRunner';
import { Pose } from './anim/Pose';
import {
  ScreenMessageItem,
  ScreenMessageManager,
  ScreenMessageOptions,
} from './ScreenMessageManager';
import {
  AnimBlueprintDebugSnapshot,
  AnimBlueprintDoc,
  AnimEvalContext,
  AnimPipeline,
  EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
  FootLockNodeParams,
  MotionMatchingPrePhysicsInput,
  createDefaultAnimBlueprintDoc,
} from './anim/pipeline';
import { BoneRetargetingMode, DojoSkeleton } from './anim/Skeleton';
import {
  AssetPreviewScene,
  MultiPreviewActorSpec,
  PreviewCameraState,
  PreviewCustomDebugOverlay,
  PreviewMultiDebugOverlay,
} from './preview/AssetPreviewScene';
import {
  ByteDownloadProgress,
  MotionLoadProgress,
  dojoAssetManager,
  isAbortError,
} from './assets/DojoAssetManager';
import {
  CharacterRotationMode,
  MotionGait,
  MotionMatchingController,
  MotionMatchingDebugSnapshot,
  MotionMatchingQueryContext,
  MotionMatchingRuntimeOverrides,
  RootMotionSteerer,
  drawFeatureVectorDebug,
  drawTransformTrajectoryDebug,
} from './motionmatching';
export type { CharacterRotationMode, MotionGait };
import { DOJO_PALETTE } from '../theme/palette';
import {
  LFPStyleSettings,
  DEFAULT_LFP_STYLE_SETTINGS,
} from './render/LFPStyleSettings';
import {
  createLFPStyleSharedUniforms,
  syncLFPStyleSharedUniforms,
  applyLFPStyleToHierarchy,
  LFPStyleSharedUniforms,
} from './render/LFPStyleMaterial';
import { LFPStylePipeline } from './render/LFPStylePipeline';
import {
  createProceduralSkyRig,
  ProceduralSkyRig,
} from './render/ProceduralSky';
import {
  LightningSystem,
  LightningArc,
  LightningArcOptions,
  createDojoLightningShowcase,
} from './vfx/LightningEffect';

export const DEFAULT_SCENE_PATH = 'scenes/Playground.dscene.json';
export const DEFAULT_PLAYGROUND_MODEL_PATH = 'models/SKM_UEFN_Mannequin.glb';
export const DEFAULT_ANIM_BLUEPRINT_PATH =
  'motion/ABP_GASP_Locomotion.dabp.json';
export const DEFAULT_MOTION_MATCHING_DB_PATH =
  'motion/gasp_dense/CHT_GASP_Dense.dchooser.json';
const FALLBACK_MOTION_MATCHING_DB_PATH = 'motion/PSD_GASP_DenseAll.dmm.json';
const SECONDARY_FALLBACK_MM_PATH = 'motion/PSD_Locomotion.dmm.json';

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

function formatMotionAssetLabel(assetPath: string): string {
  const file = assetPath.split('/').pop() ?? assetPath;
  return file.replace(/\.(dchooser|dmm)\.json$/i, '');
}

export type WorkspaceMode =
  | 'playground'
  | 'scene_editor'
  | 'prefab_editor'
  | 'script_editor'
  | 'model_editor'
  | 'anim_editor'
  | 'schema_editor'
  | 'motion_db_editor'
  | 'normalization_set_editor'
  | 'chooser_editor'
  | 'anim_blueprint_editor';

export type PlayState = 'edit' | 'playing' | 'paused';

export interface SceneSession {
  readonly id: string;
  readonly kind: 'scene' | 'prefab';
  readonly editWorld: DojoWorld;
  pieWorld: DojoWorld | null;
  pieCharacterController: CharacterController | null;
  piePlayerEntity: Entity | null;
  readonly viewportTools: ViewportTools;
  playState: PlayState;
  selectedEntityId: string | null;
}

export interface DebugFlags {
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
  showMMChooserDebug: boolean;
  showMMSpeedGraph: boolean;
  showMMBlockTransition: boolean;
}

export interface CharacterScreenAnchor {
  visible: boolean;
  originX: number;
  originY: number;
  cardX: number;
  cardY: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface ClipSummary {
  name: string;
  duration: number;
  loop: boolean;
  hasRootMotion: boolean;
}

export interface BoneSummary {
  index: number;
  name: string;
  parentIndex: number;
  retargetingMode: BoneRetargetingMode;
}

export interface EngineSnapshot {
  ready: boolean;
  workspaceMode: WorkspaceMode;
  playState: PlayState;
  activeSceneSessionId: string | null;
  activeWorldEntityCount: number;
  pieElapsedTime: number;
  fps: number;
  frameTimeMs: number;
  paused: boolean;
  timeScale: number;

  assetName: string;
  assetPath?: string;
  boneCount: number;
  bones: BoneSummary[];
  clips: ClipSummary[];
  modelMeta?: DojoModelMeta;
  meshSummaries: MeshPartSummary[];
  materialNames: string[];
  highlightedBoneName: string | null;

  animMode: AnimGraphMode;
  activeStateLabel: string;
  manualClipName: string;
  currentTime: number;
  duration: number;
  normalizedTime: number;
  activeSampleRate: number;
  locomotionParam: number;

  extractRootMotion: boolean;
  lockInPlaceWhenNoExtract: boolean;
  enableFootIK: boolean;
  enableFootLock: boolean;
  rotationMode: CharacterRotationMode;

  isGrounded: boolean;
  position: [number, number, number];
  speedHorizontal: number;
  lastRootMotionDelta: [number, number, number];
  lastRootMotionSpeed: number;

  activeClipMatchReport: SkeletonMatchReport | null;
  activeNotifyStates: ActiveNotifyStateSnapshot[];
  recentNotifyLogs: FiredNotifyLog[];
  curveValues: Record<string, number>;

  debugFlags: DebugFlags;
  lfpStyle: LFPStyleSettings;
  lightningEnabled: boolean;
  lightningIntensity: number;
  motionMatching: MotionMatchingDebugSnapshot;
  animBlueprint: AnimBlueprintDebugSnapshot;
  screenMessages: readonly ScreenMessageItem[];
}

export const EMPTY_MM_SNAPSHOT: MotionMatchingDebugSnapshot = {
  active: false,
  sourceKind: 'database',
  sourcePath: '',
  chooserName: '',
  activeCandidateDatabases: [],
  winningDatabasePath: '',
  winningDatabaseName: 'No Database',
  winningDatabaseTags: [],
  interruptMode: 'do_not_interrupt',
  motionContext: null,
  databasePath: '',
  databaseName: 'No Database',
  schemaPath: '',
  schemaName: '-',
  searchMode: 'pca_kdtree',
  driveMode: 'steered_root_motion',
  blendMode: 'inertialization',
  blendTime: 0.2,
  blendRemaining: 0,
  continuingPoseCostBias: -0.01,
  poseReselectHistory: 0.3,
  searchThrottleTime: 0,
  enablePlayRateWarping: true,
  totalPoses: 0,
  totalAssets: 0,
  cardinality: 0,
  pcaComponents: 0,
  pcaExplainedVariance: 0,
  currentClipName: '-',
  currentAnimPath: '',
  currentTime: 0,
  currentPoseIdx: -1,
  isContinuingPose: false,
  wantedPlayRate: 1,
  totalCost: 0,
  dissimilarityCost: 0,
  continuingCostAddend: 0,
  notifyCostAddend: 0,
  searchTimeMs: 0,
  candidatesEvaluated: 0,
  bestPosePosInKnn: -1,
  jumpCount: 0,
  channelCosts: [],
  recentTransitions: [],
};

const EMPTY_BONES: BoneSummary[] = [];
const EMPTY_CLIPS: ClipSummary[] = [];
const EMPTY_MESHES: MeshPartSummary[] = [];
const EMPTY_STRINGS: string[] = [];
const EMPTY_NOTIFY_STATES: ActiveNotifyStateSnapshot[] = [];
const EMPTY_NOTIFY_LOGS: FiredNotifyLog[] = [];
const EMPTY_CURVE_VALUES: Record<string, number> = Object.freeze({});

function tuplesEqual3(
  a: [number, number, number],
  b: [number, number, number],
): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function recordsShallowEqual(
  a: Record<string, number>,
  b: Record<string, number>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function areSnapshotsShallowEqual(
  a: EngineSnapshot | undefined,
  b: EngineSnapshot,
): boolean {
  if (!a) return false;
  if (a === b) return true;
  return (
    a.ready === b.ready &&
    a.workspaceMode === b.workspaceMode &&
    a.playState === b.playState &&
    a.activeSceneSessionId === b.activeSceneSessionId &&
    a.activeWorldEntityCount === b.activeWorldEntityCount &&
    a.pieElapsedTime === b.pieElapsedTime &&
    a.fps === b.fps &&
    a.frameTimeMs === b.frameTimeMs &&
    a.paused === b.paused &&
    a.timeScale === b.timeScale &&
    a.assetName === b.assetName &&
    a.assetPath === b.assetPath &&
    a.boneCount === b.boneCount &&
    a.bones === b.bones &&
    a.clips === b.clips &&
    a.modelMeta === b.modelMeta &&
    a.meshSummaries === b.meshSummaries &&
    a.materialNames === b.materialNames &&
    a.highlightedBoneName === b.highlightedBoneName &&
    a.animMode === b.animMode &&
    a.activeStateLabel === b.activeStateLabel &&
    a.manualClipName === b.manualClipName &&
    a.currentTime === b.currentTime &&
    a.duration === b.duration &&
    a.normalizedTime === b.normalizedTime &&
    a.activeSampleRate === b.activeSampleRate &&
    a.locomotionParam === b.locomotionParam &&
    a.extractRootMotion === b.extractRootMotion &&
    a.lockInPlaceWhenNoExtract === b.lockInPlaceWhenNoExtract &&
    a.enableFootIK === b.enableFootIK &&
    a.enableFootLock === b.enableFootLock &&
    a.rotationMode === b.rotationMode &&
    a.isGrounded === b.isGrounded &&
    a.position === b.position &&
    a.speedHorizontal === b.speedHorizontal &&
    a.lastRootMotionDelta === b.lastRootMotionDelta &&
    a.lastRootMotionSpeed === b.lastRootMotionSpeed &&
    a.activeClipMatchReport === b.activeClipMatchReport &&
    a.activeNotifyStates === b.activeNotifyStates &&
    a.recentNotifyLogs === b.recentNotifyLogs &&
    a.curveValues === b.curveValues &&
    a.debugFlags === b.debugFlags &&
    a.lfpStyle === b.lfpStyle &&
    a.lightningEnabled === b.lightningEnabled &&
    a.lightningIntensity === b.lightningIntensity &&
    a.motionMatching === b.motionMatching &&
    a.animBlueprint === b.animBlueprint &&
    a.screenMessages === b.screenMessages
  );
}

const _camForward = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _moveInput = new THREE.Vector3();
const _charForwardScratch = new THREE.Vector3();
const _charWorldMat = new THREE.Matrix4();
const _sockBoneCompMat = new THREE.Matrix4();
const _sockLocalMat = new THREE.Matrix4();
const _sockWorldMat = new THREE.Matrix4();
const _sockPos = new THREE.Vector3();
const _sockQuat = new THREE.Quaternion();
const _sockEuler = new THREE.Euler(0, 0, 0, 'XYZ');
const _sockScale = new THREE.Vector3();
const _hitboxWorldPos = new THREE.Vector3();

// Tight character-following directional shadow frustum (CSM Cascade-0 style) with texel snapping
const SHADOW_FRUSTUM_HALF_EXTENT = 8.5;
const _keyLightOffset = new THREE.Vector3(12, 20, -10);
const _lightForward = _keyLightOffset.clone().normalize();
const _lightRight = new THREE.Vector3()
  .crossVectors(THREE.Object3D.DEFAULT_UP, _lightForward)
  .normalize();
const _lightUp = new THREE.Vector3()
  .crossVectors(_lightForward, _lightRight)
  .normalize();
const _snappedShadowTarget = new THREE.Vector3();
const _originVec = new THREE.Vector3(0, 0, 0);

export class DojoEngine {
  private hostContainer: HTMLElement | null = null;
  private readonly parkingContainer: HTMLDivElement;
  private resizeObserver: ResizeObserver | null = null;
  private lastViewportW = 0;
  private lastViewportH = 0;
  private lastPixelRatio = 0;
  private readonly renderer: THREE.WebGLRenderer;

  // World 1: Playground Game World
  private readonly scene = new THREE.Scene();
  private readonly springArm: SpringArmCamera;
  private readonly debugDraw = new DebugDraw(14000);
  private readonly notifyRunner = new AnimNotifyRunner();
  private mainDirLight: THREE.DirectionalLight | null = null;

  // World 2: Isolated Studio Asset Preview Scene (for Model & Animation Editors)
  private readonly previewScene: AssetPreviewScene;

  // World 3+: Generic Multi-World Scene & Prefab Sessions (Edit + PIE)
  private readonly sceneSessions = new Map<string, SceneSession>();
  private activeSceneSessionId: string | null = null;
  private legacyPhysics: PhysicsWorld | null = null;
  private legacyCharacterController: CharacterController | null = null;
  private readonly pieTriggerEventsScratch: TriggerOverlapEvent[] = [];
  private readonly keysJustPressed = new Set<string>();
  private gizmoMode: GizmoMode = 'translate';
  private gizmoSpace: GizmoSpace = 'world';
  private gizmoSnapEnabled = false;
  private readonly scriptInputApi: ScriptInputAPI = {
    isKeyDown: (code: string) => this.keysDown.has(code),
    wasKeyPressed: (code: string) => this.keysJustPressed.has(code),
    getMoveAxis: () => {
      if (this.virtualMoveActive) {
        return { x: this.virtualMoveX, y: this.virtualMoveY };
      }
      let x = 0;
      let y = 0;
      if (this.keysDown.has('KeyD') || this.keysDown.has('ArrowRight')) x += 1;
      if (this.keysDown.has('KeyA') || this.keysDown.has('ArrowLeft')) x -= 1;
      if (this.keysDown.has('KeyW') || this.keysDown.has('ArrowUp')) y += 1;
      if (this.keysDown.has('KeyS') || this.keysDown.has('ArrowDown')) y -= 1;
      return { x, y };
    },
  };

  private readonly assetLoader = new DojoAssetLoader();
  private readonly lfpUniforms: LFPStyleSharedUniforms;
  private readonly lfpPipeline: LFPStylePipeline;
  private skyRig: ProceduralSkyRig | null = null;
  private playgroundLfpSettings: LFPStyleSettings = {
    ...DEFAULT_LFP_STYLE_SETTINGS,
  };
  private previewLfpSettings: LFPStyleSettings = {
    ...DEFAULT_LFP_STYLE_SETTINGS,
  };

  public readonly lightning = new LightningSystem();
  private lightningPylonGroup: THREE.Group | null = null;
  private lightningEnabled = true;
  private lightningIntensity = 1.0;

  private physics!: PhysicsWorld;
  private characterController!: CharacterController;
  private characterRootGroup = new THREE.Group();

  private currentAsset!: DojoCharacterAsset;
  private animPlayer!: AnimPlayer;
  private motionMatcher!: MotionMatchingController;
  private currentPose!: Pose;
  private readonly animPipeline = new AnimPipeline(
    createDefaultAnimBlueprintDoc(),
    DEFAULT_ANIM_BLUEPRINT_PATH,
  );
  private readonly animEvalCtx = new AnimEvalContext();
  private activeBlueprintPath = DEFAULT_ANIM_BLUEPRINT_PATH;
  private blueprintLoadSeq = 0;
  private blueprintLoadedOnce = false;
  private pendingPipelineTeleport = false;
  private mmPrePhysicsInputScratch: MotionMatchingPrePhysicsInput | null = null;
  private activeMotionDbPath = DEFAULT_MOTION_MATCHING_DB_PATH;
  private motionDbLoadSeq = 0;
  private motionDbLoading = false;
  private playgroundModelLoadSeq = 0;
  private readonly disposeAbortController = new AbortController();
  private motionDbAbortController: AbortController | null = null;
  private modelLoadAbortController: AbortController | null = null;
  private workspaceMode: WorkspaceMode = 'playground';
  private previewOwnerId: string | null = null;
  private readonly previewCameraByOwner = new Map<string, PreviewCameraState>();
  private lastCurveValues: Record<string, number> = {};

  // Simulation controls (Playground)
  private isDisposed = false;
  private rafId = 0;
  private lastTimestamp = 0;
  private paused = false;
  private pendingStepFrames = 0;
  private timeScale = 1.0;
  private enableFootIK = true;
  private enableFootLock = true;
  private readonly screenMessages = new ScreenMessageManager();

  public debugFlags: DebugFlags = {
    showMesh: true,
    showSkeleton: false,
    showJointAxes: false,
    showSockets: true,
    showCapsule: false,
    showRootMotionTrail: true,
    showIKRays: false,
    showFootLockDebug: false,
    showMMTrajectory: true,
    showMMPoseFeatures: true,
    showMMChooserDebug: true,
    showMMSpeedGraph: false,
    showMMBlockTransition: false,
  };

  // Input & character motion context state (Playground)
  private readonly keysDown = new Set<string>();
  /** Analog stick axes in screen space (+x camera right, +y camera forward), magnitude <= 1. */
  private virtualMoveX = 0;
  private virtualMoveY = 0;
  private virtualMoveActive = false;
  /** Gait selected by the on-screen Walk / Run / Sprint control. */
  private virtualMoveGait: MotionGait = 'run';
  private jumpQueued = false;
  private attackQueued = false;
  private isCrouching = false;
  private rotationMode: CharacterRotationMode = 'orient_to_movement';
  private rmbTargetLockHeld = false;
  private wasGrounded = true;
  private airTime = 0;
  private lastAirVerticalSpeed = 0;
  private landLightTimer = 0;
  private landHeavyTimer = 0;
  private pivotHoldTimer = 0;
  private readonly smoothedCharVel = new THREE.Vector3();
  private readonly mmFutureVelScratch = new THREE.Vector3();
  private readonly rootMotionSteerer = new RootMotionSteerer();
  private readonly steeredVelScratch = new THREE.Vector3();
  private readonly steeredFacingScratch = new THREE.Quaternion();
  private readonly worldMotionOverrideScratch: CharacterControllerWorldMotionOverride =
    {
      velocityXZ: this.steeredVelScratch,
      facingQuat: this.steeredFacingScratch,
    };
  private readonly motionContextScratch: MotionMatchingQueryContext = {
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

  // Root Motion trail history (Playground)
  private readonly trailPoints: THREE.Vector3[] = [];
  private readonly maxTrailPoints = 140;
  private trailSampleTimer = 0;

  // Telemetry & React external-store subscription
  private fpsAccumulator = 0;
  private fpsFrames = 0;
  private frameTimeAccumulator = 0;
  private currentFps = 60;
  private lastFrameMs = 0;
  private reportedFrameMs = 0;
  private lastRMDelta: [number, number, number] = [0, 0, 0];
  private lastRMSpeed = 0;
  private uiNotifyTimer = 0;
  private snapshotCache!: EngineSnapshot;
  private readonly listeners = new Set<() => void>();

  // Structural-sharing caches for low-frequency snapshot fields
  private cachedBonesSource: unknown = null;
  private cachedBonesSummary: BoneSummary[] = EMPTY_BONES;
  private cachedClipsKey = '';
  private cachedClipsSummary: ClipSummary[] = EMPTY_CLIPS;

  private readonly notifyCallbacks: AnimNotifyCallbacks = {
    onNotify: (notify) => {
      if (
        notify.type === 'TriggerLightning' ||
        (notify.type === 'SpawnVFX' &&
          String(notify.payload?.vfx ?? '').toLowerCase().includes('lightning'))
      ) {
        if (this.lightningEnabled) {
          this.lightning.triggerAllStrikes(0.55);
        }
      }
      this.rebuildAndNotifySnapshot();
    },
    onStateBegin: () => this.rebuildAndNotifySnapshot(),
    onStateEnd: () => this.rebuildAndNotifySnapshot(),
  };

  constructor(container?: HTMLElement) {
    this.parkingContainer = document.createElement('div');
    this.parkingContainer.style.cssText =
      'position:fixed;left:-9999px;top:-9999px;width:640px;height:360px;pointer-events:none;visibility:hidden;';

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    const dpr = Math.min(window.devicePixelRatio, 2);
    this.renderer.setPixelRatio(dpr);
    const initW = Math.max(1, container?.clientWidth ?? 960);
    const initH = Math.max(1, container?.clientHeight ?? 540);
    this.renderer.setSize(initW, initH, false);
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.lastViewportW = initW;
    this.lastViewportH = initH;
    this.lastPixelRatio = dpr;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;

    // Bright UE-style daylight atmospheric Skybox + PMREM Skylight (IBL)
    this.skyRig = createProceduralSkyRig(this.renderer, {
      zenithColor: 0x3f78c9,
      horizonColor: 0xc2d8f0,
      groundColor: 0x707b8a,
      sunDirection: _keyLightOffset,
      sunColor: 0xfff5df,
      sunIntensity: 1.0,
      radius: 150,
    });
    this.scene.add(this.skyRig.dome);
    this.scene.environment = this.skyRig.envMap;
    this.scene.environmentIntensity = 0.85;
    this.scene.background = new THREE.Color(0xb8d0ea);
    this.scene.fog = new THREE.Fog(0xc0d6ee, 28, 105);

    this.setupLighting();

    const aspect = initW / initH;
    this.springArm = new SpringArmCamera(aspect, this.renderer.domElement);
    this.springArm.onPointerLockChange = (locked) => {
      if (!locked) {
        this.rmbTargetLockHeld = false;
      }
      this.syncPointerLockScreenMessage();
      this.rebuildAndNotifySnapshot();
    };
    this.springArm.onRightButtonChange = (held) => {
      const nextHeld = held && this.isPlayerControlActive();
      if (this.rmbTargetLockHeld === nextHeld) return;
      this.rmbTargetLockHeld = nextHeld;
      this.syncPointerLockScreenMessage();
      this.rebuildAndNotifySnapshot();
    };

    this.scene.add(this.characterRootGroup);

    this.lfpUniforms = createLFPStyleSharedUniforms(this.playgroundLfpSettings);
    this.lfpPipeline = new LFPStylePipeline(this.renderer, this.debugDraw.lineSegments);

    // Create completely isolated Studio Preview Scene for Asset Editors
    this.previewScene = new AssetPreviewScene(
      aspect,
      this.renderer.domElement,
      this.lfpUniforms,
      () => this.rebuildAndNotifySnapshot(),
      this.renderer,
    );

    if (container) {
      this.attachViewport(container);
    } else {
      this.parkingContainer.appendChild(this.renderer.domElement);
    }

    this.snapshotCache = this.buildSnapshot(false);
    this.bindInputEvents();
  }

  /**
   * Reparents the persistent WebGL canvas into a dockable ViewportPanel host
   * without recreating the WebGL context or losing scene/camera state.
   */
  public attachViewport(host: HTMLElement): void {
    if (this.isDisposed) return;
    if (this.hostContainer === host && this.renderer.domElement.parentElement === host) {
      this.resizeToContainer(host);
      return;
    }

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    this.hostContainer = host;
    host.appendChild(this.renderer.domElement);
    this.resizeToContainer(host);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.hostContainer === host && !this.isDisposed) {
          this.resizeToContainer(host);
        }
      });
      this.resizeObserver.observe(host);
    }
  }

  /**
   * Detaches the canvas from a departing ViewportPanel host into an offscreen
   * parking node so the WebGL context remains alive across dock/tab transitions.
   */
  public detachViewport(host: HTMLElement): void {
    if (this.hostContainer !== host) return;
    this.springArm.exitPointerLock();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.hostContainer = null;
    if (this.renderer.domElement.parentElement === host) {
      this.parkingContainer.appendChild(this.renderer.domElement);
    }
  }

  private resizeToContainer(el: HTMLElement): void {
    const w = Math.floor(el.clientWidth);
    const h = Math.floor(el.clientHeight);
    if (w < 2 || h < 2) return;
    const dpr = Math.min(window.devicePixelRatio, 2);
    if (
      w === this.lastViewportW &&
      h === this.lastViewportH &&
      dpr === this.lastPixelRatio
    ) {
      return;
    }
    this.lastViewportW = w;
    this.lastViewportH = h;
    this.lastPixelRatio = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.springArm.resize(w, h);
    this.previewScene.resize(w, h);
    for (const session of this.sceneSessions.values()) {
      session.editWorld.resize(w, h);
      session.pieWorld?.resize(w, h);
    }
    this.lfpPipeline.resize();
  }

  public async init(): Promise<void> {
    if (!this.rafId) {
      this.lastTimestamp = performance.now();
      this.rafId = requestAnimationFrame(this.tick);
    }
    this.physics = await PhysicsWorld.create();
    if (this.isDisposed) return;
    this.legacyPhysics = this.physics;

    applyLFPStyleToHierarchy(this.physics.gymGroup, this.lfpUniforms);
    this.scene.add(this.physics.gymGroup);
    this.characterController = new CharacterController(this.physics);
    this.legacyCharacterController = this.characterController;

    const showcase = createDojoLightningShowcase(this.lightning);
    this.lightningPylonGroup = showcase.pylonGroup;
    applyLFPStyleToHierarchy(showcase.pylonGroup, this.lfpUniforms);
    this.scene.add(showcase.pylonGroup);
    this.scene.add(this.lightning.group);
    this.lightning.setFogDensity(0.017);

    let initialCharacter: DojoCharacterAsset;
    const initialModelLabel =
      DEFAULT_PLAYGROUND_MODEL_PATH.split('/').pop() ??
      DEFAULT_PLAYGROUND_MODEL_PATH;
    let lastModelProgressUiMs = 0;
    this.screenMessages.add(`Downloading Model · ${initialModelLabel}`, {
      key: 'model_loading',
      duration: Infinity,
      severity: 'info',
      detail: '0%',
      progress: 0,
    });
    this.rebuildAndNotifySnapshot();
    try {
      initialCharacter = await dojoAssetManager.loadModel(
        DEFAULT_PLAYGROUND_MODEL_PATH,
        (p: ByteDownloadProgress) => {
          if (this.isDisposed) return;
          const now = performance.now();
          const hasTotal = typeof p.totalBytes === 'number' && p.totalBytes > 0;
          const ratio = hasTotal ? Math.min(1, p.loadedBytes / p.totalBytes!) : 0;
          const done = hasTotal && p.loadedBytes >= p.totalBytes!;
          if (!done && now - lastModelProgressUiMs < 80) return;
          lastModelProgressUiMs = now;
          const detail = hasTotal
            ? `${formatByteSize(p.loadedBytes)} / ${formatByteSize(p.totalBytes!)} · ${Math.round(ratio * 100)}%`
            : formatByteSize(p.loadedBytes);
          this.screenMessages.add(`Downloading Model · ${initialModelLabel}`, {
            key: 'model_loading',
            duration: Infinity,
            severity: 'info',
            detail,
            progress: hasTotal ? ratio : undefined,
          });
          this.rebuildAndNotifySnapshot();
        },
        this.disposeAbortController.signal,
      );
      if (this.isDisposed) {
        disposeCharacterAsset(initialCharacter);
        return;
      }
    } catch (err) {
      if (this.isDisposed || isAbortError(err)) return;
      initialCharacter = createProceduralMannequin();
    } finally {
      if (!this.isDisposed) {
        this.screenMessages.remove('model_loading');
      }
    }
    this.mountPlaygroundCharacter(initialCharacter);

    this.rebuildAndNotifySnapshot();
    if (!this.rafId) {
      this.lastTimestamp = performance.now();
      this.rafId = requestAnimationFrame(this.tick);
    }
  }

  private setupLighting(): void {
    // Bright daylight SkyLight hemisphere (cool sky top + neutral gym ground bounce)
    const hemi = new THREE.HemisphereLight(0xe4f1ff, 0x7d8694, 1.15);
    hemi.position.set(0, 24, 0);
    this.scene.add(hemi);

    const dirLight = new THREE.DirectionalLight(0xfff8ee, 2.75);
    dirLight.position.copy(_keyLightOffset);
    dirLight.castShadow = true;
    const shadowMapRes = Math.min(
      4096,
      this.renderer.capabilities.maxTextureSize || 2048,
    );
    dirLight.shadow.mapSize.set(shadowMapRes, shadowMapRes);
    dirLight.shadow.camera.near = 1;
    dirLight.shadow.camera.far = 52;
    const d = SHADOW_FRUSTUM_HALF_EXTENT;
    dirLight.shadow.camera.left = -d;
    dirLight.shadow.camera.right = d;
    dirLight.shadow.camera.top = d;
    dirLight.shadow.camera.bottom = -d;
    dirLight.shadow.camera.up.copy(_lightUp);
    dirLight.shadow.bias = -0.0002;
    dirLight.shadow.normalBias = 0.014;
    this.scene.add(dirLight);
    this.scene.add(dirLight.target);
    this.mainDirLight = dirLight;
    this.updateShadowFrustum(_originVec);

    const orangeDummyLight = new THREE.PointLight(
      DOJO_PALETTE.orange500,
      3.2,
      8.5,
      1.6,
    );
    orangeDummyLight.position.set(0, 1.55, -4.5);
    this.scene.add(orangeDummyLight);

    const blueDeckLight = new THREE.PointLight(
      DOJO_PALETTE.blue500,
      3.5,
      10.0,
      1.6,
    );
    blueDeckLight.position.set(1.4, 2.5, 6.4);
    this.scene.add(blueDeckLight);
  }

  private isInPreviewMode(): boolean {
    return (
      this.workspaceMode === 'model_editor' ||
      this.workspaceMode === 'anim_editor' ||
      this.workspaceMode === 'schema_editor' ||
      this.workspaceMode === 'motion_db_editor' ||
      this.workspaceMode === 'normalization_set_editor' ||
      this.workspaceMode === 'chooser_editor' ||
      this.workspaceMode === 'anim_blueprint_editor'
    );
  }

  private isInSceneWorldMode(): boolean {
    return (
      this.workspaceMode === 'scene_editor' ||
      this.workspaceMode === 'prefab_editor'
    );
  }

  private isPlayerControlActive(): boolean {
    if (this.workspaceMode === 'playground') return true;
    if (this.isInSceneWorldMode()) {
      const session = this.getActiveSceneSession();
      return Boolean(
        session &&
          session.playState !== 'edit' &&
          session.pieWorld &&
          session.pieCharacterController,
      );
    }
    return false;
  }

  private syncActiveLfpUniforms(): void {
    let active = this.playgroundLfpSettings;
    if (this.isInPreviewMode()) {
      active = this.previewLfpSettings;
    } else if (this.isInSceneWorldMode()) {
      const session = this.getActiveSceneSession();
      const world = session?.pieWorld ?? session?.editWorld;
      if (world) {
        active = world.lfpSettings;
      }
    }
    syncLFPStyleSharedUniforms(this.lfpUniforms, active);
  }

  private mountPlaygroundCharacter(asset: DojoCharacterAsset): void {
    const prevAsset = this.currentAsset;
    this.characterRootGroup.clear();
    if (prevAsset && prevAsset !== asset) {
      disposeCharacterAsset(prevAsset);
    }

    this.currentAsset = asset;
    applyLFPStyleToHierarchy(asset.rootObject, this.lfpUniforms, {
      normalizeRoughnessToLFP: true,
    });
    this.characterRootGroup.add(asset.rootObject);
    asset.rootObject.visible = this.debugFlags.showMesh;

    this.notifyRunner.reset(this.notifyCallbacks, true);
    const prevMode = this.animPlayer?.mode ?? 'motion_matching';
    this.animPlayer = new AnimPlayer(asset.skeleton, asset.clips);
    this.animPlayer.mode = prevMode;
    const prevOverrides = this.motionMatcher?.overrides;
    this.motionMatcher = new MotionMatchingController(asset.skeleton);
    if (prevOverrides) {
      this.motionMatcher.setOverrides(prevOverrides);
    }
    this.currentPose = new Pose(asset.skeleton.boneCount);
    this.currentPose.resetToBindPose(asset.skeleton);
    this.currentPose.computeComponentSpace(asset.skeleton);
    for (const sm of asset.skinnedMeshes) {
      this.currentPose.applyToSkinnedMesh(sm, asset.skeleton);
    }

    if (this.activeMotionDbPath) {
      const wantedDbPath = this.activeMotionDbPath;
      const showFinalLoadFailure = (reason: unknown) => {
        if (this.isDisposed || this.currentAsset !== asset || isAbortError(reason)) {
          return;
        }
        if (
          this.animPlayer?.mode === 'motion_matching' &&
          asset.clips.length > 0
        ) {
          this.animPlayer.mode = 'locomotion';
        } else {
          this.screenMessages.add(
            `MM Load Failed · ${formatMotionAssetLabel(wantedDbPath)}`,
            {
              key: 'mm_error',
              duration: 12,
              severity: 'error',
              detail:
                reason instanceof Error ? reason.message : 'Network or asset error',
            },
          );
        }
        this.rebuildAndNotifySnapshot();
      };

      void this.loadMotionMatchingDatabase(wantedDbPath).catch((err) => {
        if (this.isDisposed || this.currentAsset !== asset || isAbortError(err)) {
          return;
        }
        if (wantedDbPath === DEFAULT_MOTION_MATCHING_DB_PATH) {
          void this.loadMotionMatchingDatabase(
            FALLBACK_MOTION_MATCHING_DB_PATH,
          ).catch((err2) => {
            if (
              this.isDisposed ||
              this.currentAsset !== asset ||
              isAbortError(err2)
            ) {
              return;
            }
            void this.loadMotionMatchingDatabase(
              SECONDARY_FALLBACK_MM_PATH,
            ).catch(showFinalLoadFailure);
          });
        } else {
          showFinalLoadFailure(err);
        }
      });
    }

    this.animEvalCtx.bindSkeleton(asset.skeleton, asset.meta);
    this.animPipeline.reset();
    this.pendingPipelineTeleport = true;
    this.mmPrePhysicsInputScratch = null;

    if (!this.blueprintLoadedOnce && this.activeBlueprintPath) {
      this.blueprintLoadedOnce = true;
      void this.loadAnimBlueprint(this.activeBlueprintPath, false).catch(() => {
        // Keep built-in default blueprint doc if disk asset is missing
      });
    }
  }

  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey) {
      return;
    }
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLSelectElement ||
      e.target instanceof HTMLTextAreaElement ||
      (e.target instanceof HTMLElement && e.target.isContentEditable)
    ) {
      return;
    }
    const code = e.code;

    if (this.workspaceMode === 'script_editor') {
      return;
    }

    if (this.isPlayerControlActive()) {
      const isCtrlKey = code === 'ControlLeft' || code === 'ControlRight';
      const isPlaygroundCtrlMoveKey =
        isCtrlKey ||
        code === 'KeyW' ||
        code === 'KeyA' ||
        code === 'KeyS' ||
        code === 'KeyD' ||
        code === 'ArrowUp' ||
        code === 'ArrowDown' ||
        code === 'ArrowLeft' ||
        code === 'ArrowRight' ||
        code === 'ShiftLeft' ||
        code === 'ShiftRight' ||
        code === 'AltLeft' ||
        code === 'AltRight';
      if (e.ctrlKey) {
        if (!isPlaygroundCtrlMoveKey) {
          return;
        }
        if (!isCtrlKey) {
          e.preventDefault();
        }
      }
      if (!this.keysDown.has(code)) {
        this.keysJustPressed.add(code);
      }
      this.keysDown.add(code);
      if (code === 'Space') {
        e.preventDefault();
        this.jumpQueued = true;
        if (this.isCrouching) {
          this.isCrouching = false;
        }
      } else if (code === 'KeyC' && !e.repeat) {
        this.isCrouching = !this.isCrouching;
        this.rebuildAndNotifySnapshot();
      } else if (code === 'KeyT' && !e.repeat) {
        this.toggleRotationMode();
      } else if (code === 'KeyF' || code === 'KeyJ') {
        this.attackQueued = true;
      } else if (code === 'KeyP') {
        this.togglePause();
      } else if (code === 'BracketRight' && this.paused) {
        this.stepSingleFrame();
      }
    } else if (this.isInSceneWorldMode()) {
      const session = this.getActiveSceneSession();
      if (session && session.playState !== 'edit') {
        if (!this.keysDown.has(code)) {
          this.keysJustPressed.add(code);
        }
        this.keysDown.add(code);
        return;
      }
      if (e.ctrlKey) return;
      if (code === 'KeyF' && session) {
        e.preventDefault();
        if (session.selectedEntityId) {
          this.focusSceneEntity(session.id, session.selectedEntityId);
        } else {
          session.editWorld.editorCamera.reset();
        }
      }
    } else {
      if (e.ctrlKey) {
        return;
      }
      if (code === 'KeyF') {
        e.preventDefault();
        this.resetPreviewCamera();
      } else if (
        this.workspaceMode === 'anim_editor' ||
        this.workspaceMode === 'motion_db_editor'
      ) {
        if (code === 'Space') {
          e.preventDefault();
          this.togglePause();
        } else if (code === 'ArrowRight') {
          e.preventDefault();
          this.stepEditorFrames(1);
        } else if (code === 'ArrowLeft') {
          e.preventDefault();
          this.stepEditorFrames(-1);
        }
      }
    }
  };

  private readonly onKeyUp = (e: KeyboardEvent) => {
    this.keysDown.delete(e.code);
  };

  private readonly onWindowBlur = () => {
    this.keysDown.clear();
    this.clearVirtualMoveInput();
    if (this.rmbTargetLockHeld) {
      this.rmbTargetLockHeld = false;
      this.syncPointerLockScreenMessage();
      this.rebuildAndNotifySnapshot();
    }
  };

  private readonly onResize = () => {
    if (!this.hostContainer) return;
    this.resizeToContainer(this.hostContainer);
  };

  private readonly onCanvasClick = (e: MouseEvent) => {
    if (
      this.isPlayerControlActive() &&
      this.springArm.isPointerLocked &&
      e.button === 0 &&
      !e.altKey &&
      this.animPlayer?.mode === 'locomotion'
    ) {
      this.attackQueued = true;
    }
  };

  private bindInputEvents(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
    window.addEventListener('resize', this.onResize);
    this.renderer.domElement.addEventListener('mousedown', this.onCanvasClick);
  }

  public dispose(): void {
    this.isDisposed = true;
    this.motionDbAbortController?.abort();
    this.motionDbAbortController = null;
    this.modelLoadAbortController?.abort();
    this.modelLoadAbortController = null;
    this.disposeAbortController.abort();
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('resize', this.onResize);
    this.renderer.domElement.removeEventListener(
      'mousedown',
      this.onCanvasClick,
    );
    for (const id of Array.from(this.sceneSessions.keys())) {
      this.releaseSceneSession(id);
    }
    this.legacyPhysics?.dispose();
    this.legacyPhysics = null;
    disposeCharacterAsset(this.currentAsset);
    this.previewScene.dispose();
    this.springArm.dispose();
    this.lightning.dispose();
    this.lfpPipeline.dispose();
    this.skyRig?.dispose();
    this.skyRig = null;
    this.renderer.dispose();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.renderer.domElement.parentElement) {
      this.renderer.domElement.parentElement.removeChild(
        this.renderer.domElement,
      );
    }
    this.hostContainer = null;
  }

  // ==================== Main Frame Loop ====================

  private readonly tick = (now: number) => {
    if (this.isDisposed) return;
    this.rafId = requestAnimationFrame(this.tick);

    const frameStart = performance.now();
    const rawDt = Math.min(0.05, Math.max(0, (now - this.lastTimestamp) / 1000));
    this.lastTimestamp = now;

    if (this.screenMessages.tick(rawDt)) {
      this.rebuildAndNotifySnapshot();
    }

    this.fpsAccumulator += rawDt;
    this.fpsFrames += 1;
    if (this.fpsAccumulator >= 0.4) {
      this.currentFps = Math.round(this.fpsFrames / this.fpsAccumulator);
      this.reportedFrameMs = Number(
        (this.frameTimeAccumulator / Math.max(1, this.fpsFrames)).toFixed(2),
      );
      this.fpsAccumulator = 0;
      this.fpsFrames = 0;
      this.frameTimeAccumulator = 0;
    }

    if (this.workspaceMode === 'script_editor') {
      // No 3D rendering required while editing TypeScript source code
    } else if (this.isInSceneWorldMode()) {
      this.tickActiveSceneWorld(rawDt);
    } else if (this.isInPreviewMode()) {
      // Isolated Preview Scene loop (Playground world is frozen & untouched)
      this.previewScene.update(rawDt, {
        showMesh: this.debugFlags.showMesh,
        showSkeleton: this.debugFlags.showSkeleton,
        showJointAxes: this.debugFlags.showJointAxes,
        showSockets: this.debugFlags.showSockets,
        showRootMotionTrail: this.debugFlags.showRootMotionTrail,
      });
      this.lfpPipeline.render(
        this.previewScene.scene,
        this.previewScene.camera,
        this.previewScene.debugDraw.lineSegments,
      );
    } else {
      // Legacy Playground Game World loop
      let simDt = 0;
      if (!this.paused) {
        simDt = rawDt * this.timeScale;
      } else if (this.pendingStepFrames > 0) {
        simDt = (1 / 60) * this.timeScale;
        this.pendingStepFrames -= 1;
      }

      this.debugDraw.clear();

      if (this.physics && this.characterController && this.currentAsset) {
        this.stepPlaygroundSimulation(simDt, rawDt);
      }

      if (simDt > 0) {
        this.lightning.update(simDt);
      }

      this.debugDraw.flush();
      if (this.skyRig) {
        this.skyRig.dome.position.copy(this.springArm.camera.position);
      }
      this.lfpPipeline.render(
        this.scene,
        this.springArm.camera,
        this.debugDraw.lineSegments,
      );
    }

    this.keysJustPressed.clear();

    this.lastFrameMs = performance.now() - frameStart;
    this.frameTimeAccumulator += this.lastFrameMs;
    this.uiNotifyTimer += rawDt;
    const notifyInterval = this.workspaceMode === 'anim_editor' ? 0.016 : 0.05;
    if (this.uiNotifyTimer >= notifyInterval) {
      this.uiNotifyTimer = 0;
      this.rebuildAndNotifySnapshot();
    }
  };

  private stepPlaygroundSimulation(
    simDt: number,
    rawDt: number,
    outTriggerEvents?: TriggerOverlapEvent[],
  ): void {
    const skeleton = this.currentAsset.skeleton;

    // 1) Gather planar movement intent relative to camera yaw.
    // Keyboard is digital (magnitude 1); the on-screen stick is analog (0..1).
    this.springArm.getPlanarBasis(_camForward, _camRight);
    _moveInput.set(0, 0, 0);
    let inputMagnitude = 0;
    if (this.virtualMoveActive) {
      _moveInput
        .copy(_camRight)
        .multiplyScalar(this.virtualMoveX)
        .addScaledVector(_camForward, this.virtualMoveY);
      inputMagnitude = Math.min(1, _moveInput.length());
    } else {
      if (this.keysDown.has('KeyW') || this.keysDown.has('ArrowUp')) {
        _moveInput.add(_camForward);
      }
      if (this.keysDown.has('KeyS') || this.keysDown.has('ArrowDown')) {
        _moveInput.sub(_camForward);
      }
      if (this.keysDown.has('KeyD') || this.keysDown.has('ArrowRight')) {
        _moveInput.add(_camRight);
      }
      if (this.keysDown.has('KeyA') || this.keysDown.has('ArrowLeft')) {
        _moveInput.sub(_camRight);
      }
      inputMagnitude = Math.min(1, _moveInput.length());
    }
    if (inputMagnitude > 1e-4) {
      if (inputMagnitude > 0.05) {
        _moveInput.multiplyScalar(1 / inputMagnitude);
      } else {
        // Below the movement deadzone: no legal move intent, so never feed a
        // normalized direction into the controller / Motion Matching.
        _moveInput.set(0, 0, 0);
      }
    }
    const hasMoveInput = inputMagnitude > 0.05;
    const analogGait = this.virtualMoveActive ? this.virtualMoveGait : null;
    const isTargetLock = this.getEffectiveRotationMode() === 'strafe';
    // Camera planar forward yaw from SpringArmCamera (character +Z aligns with camera view dir)
    const cameraForwardYaw = Math.atan2(
      -Math.sin(this.springArm.yaw),
      -Math.cos(this.springArm.yaw),
    );
    const desiredFacingYaw = isTargetLock ? cameraForwardYaw : undefined;

    const rawSprintHeld =
      this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight');
    // GASP Strafe rule: only allow Sprint when moving roughly forward relative to camera facing
    // (dot >= 0.5, within ±60°); sideways/backward strafing falls back to Run for 8-way strafe clips.
    const moveForwardDot = hasMoveInput
      ? _moveInput.x * -Math.sin(this.springArm.yaw) +
        _moveInput.z * -Math.cos(this.springArm.yaw)
      : 1;
    // GASP Strafe rule: sprint only counts when moving roughly forward relative
    // to camera facing (dot >= 0.5, within ±60°). This applies to keyboard Shift
    // AND the mobile Sprint control; sideways/backward strafing falls back to Run
    // so 8-way strafe clips are used instead of sprint clips.
    const sprintAllowed = !isTargetLock || moveForwardDot >= 0.5;
    const isSprinting = analogGait
      ? analogGait === 'sprint' && sprintAllowed
      : rawSprintHeld && sprintAllowed;
    const isWalking = analogGait
      ? analogGait === 'walk'
      : this.keysDown.has('AltLeft') || this.keysDown.has('AltRight');
    const isCtrlHeld =
      this.keysDown.has('ControlLeft') || this.keysDown.has('ControlRight');

    // Auto-uncrouch when sprinting
    if (isSprinting && this.isCrouching && hasMoveInput) {
      this.isCrouching = false;
    }
    const effectiveCrouching =
      (this.isCrouching || isCtrlHeld) && !(isSprinting && hasMoveInput);

    // Effective gait: Sprint control in a non-sprintable strafe direction falls
    // back to Run (target speed + Motion Matching bucket must match).
    const activeGait: MotionGait =
      analogGait === 'sprint' && !sprintAllowed
        ? 'run'
        : analogGait ??
          (isSprinting ? 'sprint' : isWalking ? 'walk' : 'run');
    const targetMaxSpeed = effectiveCrouching
      ? activeGait === 'walk'
        ? 1.5
        : 2.1
      : activeGait === 'walk'
        ? 2.0
        : activeGait === 'sprint'
          ? 7.0
          : 5.0;

    const isMM =
      this.animPlayer.mode === 'motion_matching' &&
      Boolean(this.motionMatcher?.getIndex());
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
        ? _moveInput
        : _moveInput.set(0, 0, 0);

    // Airborne and takeoff frames run Physics BEFORE Motion Matching so takeoff
    // and landing impact trigger Jump/Land transitions on the exact same frame
    // (0-frame air/ground lag). Grounded locomotion frames keep Anim -> Physics
    // so ground Root Motion drives the capsule.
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

    // Track landing edge & air vertical velocity (require real airtime so 1-frame KCC micro-bounces never trigger Land)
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

    // 2) Drive BlendSpace parameter smoothly from input
    if (simDt > 0 && this.animPlayer.mode === 'locomotion') {
      const hasInput = hasMoveInput;
      const targetParam = hasInput ? (isSprinting ? 1.0 : 0.5) : 0.0;
      const dampRate = hasInput ? 10.0 : 12.0;
      this.animPlayer.locomotionParam = THREE.MathUtils.lerp(
        this.animPlayer.locomotionParam,
        targetParam,
        1 - Math.exp(-dampRate * simDt),
      );
    }

    // 3) Evaluate Explicit Animation Pose + Root Motion Delta
    // Lightly filter raw RootMotion velocity in Pure RM mode; Steered RM and CMC
    // already produce smooth velocity, so avoid redundant lag during braking/stops.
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
      // Build GASP-style MotionMatchingQueryContext (zero-GC)
      const vel = this.smoothedCharVel;
      const speed2D = Math.hypot(vel.x, vel.z);
      const hasInput = hasMoveInput;
      // GASP rule: MovementState is intent-driven (HasAcceleration).
      // Releasing WASD while Speed2D > 0.2 m/s immediately flips MovementState -> 'idle'
      // so Chooser routes to Stand Idles -> Walk/Run/Sprint Stops + InterruptOnDatabaseChange!
      const isMoving = hasInput;

      // Detect sharp direction reversal (Pivot)
      if (hasInput && speed2D > 1.2 && groundedNow) {
        const invSpd = 1 / speed2D;
        const dot =
          (vel.x * invSpd) * _moveInput.x + (vel.z * invSpd) * _moveInput.z;
        if (dot <= -0.45) {
          this.pivotHoldTimer = 0.22;
        }
      } else if (!hasInput) {
        this.pivotHoldTimer = 0;
      }
      const isPivoting = this.pivotHoldTimer > 0;

      // Estimate future speed from TrajectoryPredictor (or targetMaxSpeed when accelerating from rest)
      this.motionMatcher.trajectoryPredictor.getVelocityAtTime(
        0.5,
        this.mmFutureVelScratch,
        0.05,
      );
      const futureSpeed = Math.max(
        Math.hypot(this.mmFutureVelScratch.x, this.mmFutureVelScratch.z),
        hasInput ? targetMaxSpeed : 0,
      );
      const activeTags = this.motionMatcher.getActiveDatabaseTags();
      const inPivotDb = activeTags.includes('Pivots');
      isPivotingNow = isPivoting || inPivotDb;
      const isStarting =
        groundedNow &&
        isMoving &&
        hasInput &&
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
        _charForwardScratch
          .set(0, 0, 1)
          .applyQuaternion(this.characterController.quaternion);
        const charYaw = Math.atan2(_charForwardScratch.x, _charForwardScratch.z);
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

      if (!this.mmPrePhysicsInputScratch) {
        this.mmPrePhysicsInputScratch = {
          controller: this.motionMatcher,
          charPos: this.characterController.position,
          charFacing: this.characterController.quaternion,
          charVelocity: this.smoothedCharVel,
          desiredInputDir: _moveInput,
          isSprinting,
          extractRootMotion: this.animPlayer.extractRootMotion,
          motionContext: ctx,
          targetMaxSpeed,
          controllerYawRad: this.springArm.yaw,
          isGrounded: groundedNow,
          desiredFacingYawRad: desiredFacingYaw,
        };
      } else {
        this.mmPrePhysicsInputScratch.controller = this.motionMatcher;
        this.mmPrePhysicsInputScratch.isSprinting = isSprinting;
        this.mmPrePhysicsInputScratch.extractRootMotion =
          this.animPlayer.extractRootMotion;
        this.mmPrePhysicsInputScratch.motionContext = ctx;
        this.mmPrePhysicsInputScratch.targetMaxSpeed = targetMaxSpeed;
        this.mmPrePhysicsInputScratch.controllerYawRad = this.springArm.yaw;
        this.mmPrePhysicsInputScratch.isGrounded = groundedNow;
        this.mmPrePhysicsInputScratch.desiredFacingYawRad = desiredFacingYaw;
      }

      // Phase 1 (Pre-Physics): Execute compiled AnimPipeline source & blend nodes
      this.animEvalCtx.dt = simDt;
      this.animEvalCtx.extractRootMotion = this.animPlayer.extractRootMotion;
      this.animEvalCtx.animPlayer = this.animPlayer;
      this.animEvalCtx.motionMatchingInput = this.mmPrePhysicsInputScratch;
      this.animPipeline.evaluatePrePhysics(this.currentPose, this.animEvalCtx);

      // Consume JustLanded edge trigger as soon as Motion Matching has entered a Lands bucket
      // so the character never re-enters a Land clip twice or stalls when the player acts right after landing.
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

    // 4) Drive Rapier Character Controller (skipped here if already stepped pre-anim for air/takeoff)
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

    this.characterRootGroup.position.copy(this.characterController.position);
    this.characterRootGroup.quaternion.copy(
      this.characterController.quaternion,
    );
    this.characterRootGroup.updateMatrixWorld(true);
    _charWorldMat.copy(this.characterRootGroup.matrixWorld);

    this.updateShadowFrustum(this.characterController.position);

    // 5) Phase 2 (Post-Physics): FK + FootLockNode -> GroundFootIKNode -> LegIKSolverNode
    this.animEvalCtx.dt = simDt;
    this.animEvalCtx.physics = this.physics;
    this.animEvalCtx.characterCollider = this.characterController.collider;
    this.animEvalCtx.curveValues = this.lastCurveValues;
    this.animEvalCtx.allowFootIK = this.enableFootIK;
    this.animEvalCtx.allowFootLock = this.enableFootLock;
    this.animEvalCtx.showIKRays = this.debugFlags.showIKRays;
    this.animEvalCtx.showFootLockDebug = this.debugFlags.showFootLockDebug;
    this.animEvalCtx.didTeleport = this.pendingPipelineTeleport;
    this.pendingPipelineTeleport = false;
    this.animEvalCtx.syncWorldTransform(
      this.characterController.position,
      this.characterController.quaternion,
      _charWorldMat,
      this.characterController.velocity,
      this.characterController.isGrounded,
      this.characterController.floorNormal,
    );
    this.animPipeline.evaluatePostPhysics(this.currentPose, this.animEvalCtx);

    // 6) Upload Final Pose to SkinnedMesh(es)
    for (const sm of this.currentAsset.skinnedMeshes) {
      this.currentPose.applyToSkinnedMesh(sm, skeleton);
    }

    // 8) Update SpringArm Camera
    this.springArm.update(
      rawDt,
      this.characterController.position,
      this.physics,
      this.characterController.collider,
    );

    // 9) Record Root Motion Breadcrumb Trail & 3D Debug Draw
    if (simDt > 0) {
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

    this.emitPlaygroundDebugVisuals();
  }

  private hasLocomotionRootMotion(): boolean {
    const walk = this.animPlayer.clips.get(this.animPlayer.walkClipName);
    const run = this.animPlayer.clips.get(this.animPlayer.runClipName);
    return Boolean(walk?.hasRootMotion || run?.hasRootMotion);
  }

  private updateShadowFrustum(focusPos: THREE.Vector3): void {
    if (!this.mainDirLight) return;
    const mapWidth = this.mainDirLight.shadow.mapSize.width || 2048;
    const worldUnitsPerTexel = (SHADOW_FRUSTUM_HALF_EXTENT * 2) / mapWidth;

    const lx =
      Math.round(focusPos.dot(_lightRight) / worldUnitsPerTexel) *
      worldUnitsPerTexel;
    const ly =
      Math.round(focusPos.dot(_lightUp) / worldUnitsPerTexel) *
      worldUnitsPerTexel;
    const lz =
      Math.round(focusPos.dot(_lightForward) / worldUnitsPerTexel) *
      worldUnitsPerTexel;

    _snappedShadowTarget
      .set(0, 0, 0)
      .addScaledVector(_lightRight, lx)
      .addScaledVector(_lightUp, ly)
      .addScaledVector(_lightForward, lz);

    this.mainDirLight.target.position.copy(_snappedShadowTarget);
    this.mainDirLight.position.copy(_snappedShadowTarget).add(_keyLightOffset);
    this.mainDirLight.target.updateMatrixWorld();
    this.mainDirLight.updateMatrixWorld();
  }

  private computeSocketWorldMatrix(
    sock: ModelSocketDef,
    out: THREE.Matrix4,
  ): boolean {
    const skel = this.currentAsset.skeleton;
    const boneIdx = skel.findBoneIndex(sock.boneName);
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
      .copy(_charWorldMat)
      .multiply(_sockBoneCompMat)
      .multiply(_sockLocalMat);
    return true;
  }

  private emitPlaygroundDebugVisuals(): void {
    const skeleton = this.currentAsset.skeleton;

    if (this.debugFlags.showSkeleton) {
      this.debugDraw.drawSkeleton(
        this.currentPose,
        skeleton,
        _charWorldMat,
        this.debugFlags.showJointAxes,
      );
    }

    if (this.debugFlags.showSockets && this.currentAsset.meta?.sockets) {
      for (const sock of this.currentAsset.meta.sockets) {
        if (this.computeSocketWorldMatrix(sock, _sockWorldMat)) {
          this.debugDraw.drawTransformAxes(_sockWorldMat, 0.14);
          _hitboxWorldPos.setFromMatrixPosition(_sockWorldMat);
          this.debugDraw.drawWireSphere(
            _hitboxWorldPos,
            0.026,
            DOJO_PALETTE.orange400,
            10,
          );
        }
      }
    }

    if (this.debugFlags.showCapsule) {
      this.debugDraw.drawWireCapsule(
        this.characterController.position,
        this.characterController.capsuleRadius,
        this.characterController.capsuleHalfHeight,
        this.characterController.isGrounded
          ? DOJO_PALETTE.green500
          : DOJO_PALETTE.yellow500,
      );
    }

    if (this.debugFlags.showRootMotionTrail && this.trailPoints.length >= 2) {
      for (let i = 1; i < this.trailPoints.length; i++) {
        this.debugDraw.addLine(
          this.trailPoints[i - 1],
          this.trailPoints[i],
          DOJO_PALETTE.orange500,
        );
      }
    }

    // Pipeline Post-Physics 3D Debug Visualization (FootLock anchors + Ground IK rays)
    this.animPipeline.drawDebug(this.debugDraw, this.animEvalCtx);

    // Motion Matching 3D Debug Visualization (Query Trajectory vs Matched Pose Features)
    if (
      this.animPlayer?.mode === 'motion_matching' &&
      this.motionMatcher?.getIndex()
    ) {
      const mmIndex = this.motionMatcher.getIndex()!;
      const mmRes = this.motionMatcher.lastResult;

      if (this.debugFlags.showMMTrajectory) {
        // Live Query Trajectory (History = red, Future = cobalt blue)
        drawTransformTrajectoryDebug(
          this.debugDraw,
          this.motionMatcher.trajectoryPredictor.trajectory,
          0.045,
        );
      }

      if (mmRes?.valid && mmRes.poseIdx >= 0) {
        const matchedVec = mmIndex.getPoseVectorSlice(mmRes.poseIdx);
        drawFeatureVectorDebug(
          this.debugDraw,
          mmIndex.schema,
          matchedVec,
          this.characterController.position,
          this.characterController.quaternion,
          {
            drawTrajectory: this.debugFlags.showMMTrajectory,
            drawPoseBones: this.debugFlags.showMMPoseFeatures,
            overrideColorHex: this.debugFlags.showMMTrajectory
              ? undefined
              : DOJO_PALETTE.green500,
            heightOffset: 0.06,
          },
        );
      }
    }
  }

  // ==================== Scene & Prefab Multi-World Sessions (Edit + PIE) ====================

  public getActiveSceneSession(): SceneSession | null {
    if (!this.activeSceneSessionId) return null;
    return this.sceneSessions.get(this.activeSceneSessionId) ?? null;
  }

  public getSceneSession(sessionId: string): SceneSession | null {
    return this.sceneSessions.get(sessionId) ?? null;
  }

  public getActiveWorld(): DojoWorld | null {
    const session = this.getActiveSceneSession();
    if (!session) return null;
    return session.pieWorld ?? session.editWorld;
  }

  public getCanvasElement(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  public async openSceneSession(
    sessionId: string,
    kind: 'scene' | 'prefab',
    doc: SceneDocument,
    gizmoCallbacks?: ViewportToolsCallbacks,
  ): Promise<SceneSession> {
    let session = this.sceneSessions.get(sessionId);
    if (!session) {
      const aspect =
        Math.max(1, this.lastViewportW) / Math.max(1, this.lastViewportH);
      const editWorld = new DojoWorld({
        mode: 'edit',
        aspect,
        renderer: this.renderer,
        lfpUniforms: this.lfpUniforms,
        studioBackdrop: kind === 'prefab',
        prefabLookup: dojoAssetManager.getCachedPrefabDoc,
        scriptResolver: (p) => scriptRegistry.getCached(p),
        modelLoader: (p) => dojoAssetManager.loadModel(p),
        inputApi: this.scriptInputApi,
      });
      if (kind === 'prefab') {
        editWorld.editorCamera.distance = 5.5;
        editWorld.editorCamera.pitch = 0.32;
        editWorld.editorCamera.yaw = 0.52;
        editWorld.editorCamera.target.set(0, 0.9, 0);
        editWorld.editorCamera.syncFromOrbit();
      } else {
        editWorld.editorCamera.distance = 13.5;
        editWorld.editorCamera.pitch = 0.44;
        editWorld.editorCamera.yaw = 0.58;
        editWorld.editorCamera.target.set(0, 1.0, 1.5);
        editWorld.editorCamera.syncFromOrbit();
      }

      const viewportTools = new ViewportTools(gizmoCallbacks);
      viewportTools.setMode(this.gizmoMode);
      viewportTools.setSpace(this.gizmoSpace);
      viewportTools.setSnapEnabled(this.gizmoSnapEnabled);

      session = {
        id: sessionId,
        kind,
        editWorld,
        pieWorld: null,
        pieCharacterController: null,
        piePlayerEntity: null,
        viewportTools,
        playState: 'edit',
        selectedEntityId: null,
      };
      this.sceneSessions.set(sessionId, session);
    }

    await dojoAssetManager.preloadAllPrefabs();
    const scriptPaths = new Set<string>(scriptRegistry.listKnownPaths());
    for (const e of doc.entities) {
      for (const c of e.components) {
        if (c.type === 'script' && c.script) {
          scriptPaths.add(c.script);
        }
      }
    }
    if (scriptPaths.size > 0) {
      await scriptRegistry.preloadAll(Array.from(scriptPaths));
    }

    await session.editWorld.loadScene(doc);
    if (session.selectedEntityId) {
      session.editWorld.selectedEntityId = session.selectedEntityId;
      session.viewportTools.attachEntity(session.selectedEntityId);
    }
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
    return session;
  }

  public activateSceneSession(
    sessionId: string,
    mode: 'scene_editor' | 'prefab_editor',
  ): void {
    // Disable edit camera/gizmo on outgoing session
    const prev = this.getActiveSceneSession();
    if (prev && prev.id !== sessionId) {
      prev.editWorld.editorCamera.enabled = false;
      prev.editWorld.editorCamera.unbind();
      prev.viewportTools.unbind();
      if (prev.pieWorld) {
        prev.pieWorld.editorCamera.enabled = false;
        prev.pieWorld.editorCamera.unbind();
      }
    }

    this.activeSceneSessionId = sessionId;
    this.workspaceMode = mode;
    this.keysDown.clear();
    this.previewScene.cameraEnabled = false;

    const session = this.sceneSessions.get(sessionId);
    if (session) {
      this.syncSceneSessionInputRouting(session);
    }
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
  }

  public deactivateSceneSession(sessionId: string): void {
    const session = this.sceneSessions.get(sessionId);
    if (!session) return;
    session.editWorld.editorCamera.enabled = false;
    session.editWorld.editorCamera.unbind();
    session.viewportTools.unbind();
    if (session.pieWorld) {
      session.pieWorld.editorCamera.enabled = false;
      session.pieWorld.editorCamera.unbind();
    }
  }

  public releaseSceneSession(sessionId: string): void {
    const session = this.sceneSessions.get(sessionId);
    if (!session) return;
    if (session.playState !== 'edit') {
      this.exitPlayMode(sessionId);
    }
    session.viewportTools.unbind();
    session.editWorld.dispose();
    this.sceneSessions.delete(sessionId);
    if (this.activeSceneSessionId === sessionId) {
      this.activeSceneSessionId = null;
    }
    this.rebuildAndNotifySnapshot();
  }

  public async reloadSceneSession(
    sessionId: string,
    doc: SceneDocument,
  ): Promise<void> {
    const session = this.sceneSessions.get(sessionId);
    if (!session) return;
    const prevSelected = session.selectedEntityId;
    session.viewportTools.attachEntity(null);
    await session.editWorld.loadScene(doc);
    if (prevSelected && session.editWorld.getEntity(prevSelected)) {
      session.editWorld.selectedEntityId = prevSelected;
      session.viewportTools.attachEntity(prevSelected);
    } else {
      session.selectedEntityId = null;
      session.editWorld.selectedEntityId = null;
    }
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
  }

  public setSelectedSceneEntity(
    sessionId: string,
    entityId: string | null,
  ): void {
    const session = this.sceneSessions.get(sessionId);
    if (!session) return;
    session.selectedEntityId = entityId;
    session.editWorld.selectedEntityId = entityId;
    if (session.playState === 'edit') {
      session.viewportTools.attachEntity(entityId);
    }
  }

  public focusSceneEntity(sessionId: string, entityId: string): void {
    const session = this.sceneSessions.get(sessionId);
    if (!session) return;
    const world = session.pieWorld ?? session.editWorld;
    const bounds = world.getEntityBounds(entityId);
    if (!bounds) return;
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    bounds.getCenter(center);
    bounds.getSize(size);
    const radius = Math.max(0.8, size.length() * 0.6);
    world.editorCamera.focusOn(center, Math.max(2.6, radius * 2.1));
  }

  public resetSceneCamera(sessionId?: string): void {
    const session = sessionId
      ? this.sceneSessions.get(sessionId)
      : this.getActiveSceneSession();
    if (!session) return;
    if (session.playState !== 'edit' && session.pieCharacterController) {
      this.springArm.yaw = Math.PI;
      this.springArm.pitch = 0.34;
      return;
    }
    const world = session.pieWorld ?? session.editWorld;
    world.editorCamera.reset();
  }

  public setGizmoMode(mode: GizmoMode): void {
    this.gizmoMode = mode;
    for (const s of this.sceneSessions.values()) {
      s.viewportTools.setMode(mode);
    }
  }

  public getGizmoMode(): GizmoMode {
    return this.gizmoMode;
  }

  public setGizmoSpace(space: GizmoSpace): void {
    this.gizmoSpace = space;
    for (const s of this.sceneSessions.values()) {
      s.viewportTools.setSpace(space);
    }
  }

  public getGizmoSpace(): GizmoSpace {
    return this.gizmoSpace;
  }

  public setGizmoSnap(enabled: boolean): void {
    this.gizmoSnapEnabled = enabled;
    for (const s of this.sceneSessions.values()) {
      s.viewportTools.setSnapEnabled(enabled);
    }
  }

  public isGizmoSnapEnabled(): boolean {
    return this.gizmoSnapEnabled;
  }

  public async enterPlayMode(sessionId?: string): Promise<void> {
    const session = sessionId
      ? this.sceneSessions.get(sessionId)
      : this.getActiveSceneSession();
    if (!session) return;
    if (session.playState === 'paused') {
      session.playState = 'playing';
      this.paused = false;
      this.syncSceneSessionInputRouting(session);
      this.rebuildAndNotifySnapshot();
      return;
    }
    if (session.playState === 'playing') return;

    const sourceDoc = session.editWorld.getSourceDoc();
    if (!sourceDoc) return;

    // Ensure prefabs and scripts (including nested prefab scripts) are up to date before PIE
    await dojoAssetManager.preloadAllPrefabs();
    const scriptPaths = new Set<string>(scriptRegistry.listKnownPaths());
    for (const e of sourceDoc.entities) {
      for (const c of e.components) {
        if (c.type === 'script' && c.script) {
          scriptPaths.add(c.script);
        }
      }
    }
    await scriptRegistry.preloadAll(Array.from(scriptPaths));

    session.editWorld.editorCamera.enabled = false;
    session.editWorld.editorCamera.unbind();
    session.viewportTools.unbind();

    const aspect =
      Math.max(1, this.lastViewportW) / Math.max(1, this.lastViewportH);
    const pieWorld = new DojoWorld({
      mode: 'play',
      aspect,
      renderer: this.renderer,
      lfpUniforms: this.lfpUniforms,
      studioBackdrop: session.kind === 'prefab',
      prefabLookup: dojoAssetManager.getCachedPrefabDoc,
      scriptResolver: (p) => scriptRegistry.getCached(p),
      modelLoader: (p) => dojoAssetManager.loadModel(p),
      inputApi: this.scriptInputApi,
    });
    // Copy editor camera framing so non-player scenes open at the exact same vantage point
    pieWorld.editorCamera.target.copy(session.editWorld.editorCamera.target);
    pieWorld.editorCamera.yaw = session.editWorld.editorCamera.yaw;
    pieWorld.editorCamera.pitch = session.editWorld.editorCamera.pitch;
    pieWorld.editorCamera.distance = session.editWorld.editorCamera.distance;
    pieWorld.editorCamera.syncFromOrbit();

    await pieWorld.loadScene(sourceDoc);

    // Attach playable GASP character controller & AnimPipeline if scene contains a player entity
    const playerEntity = pieWorld.findPrimaryPlayerEntity() ?? null;
    let pieCC: CharacterController | null = null;
    if (playerEntity && pieWorld.physics) {
      const ccProps = playerEntity.getComponent('characterController')?.props ?? {};
      pieCC = new CharacterController(pieWorld.physics, {
        capsuleRadius: Number(ccProps.capsuleRadius ?? 0.32),
        capsuleHalfHeight: Number(ccProps.capsuleHalfHeight ?? 0.58),
        walkSpeed: Number(ccProps.walkSpeed ?? 2.0),
        runSpeed: Number(ccProps.runSpeed ?? 5.0),
        jumpSpeed: Number(ccProps.jumpSpeed ?? 6.8),
      });
      const startPos = playerEntity.transform.getWorldPosition();
      const startQuat = playerEntity.transform.getWorldQuaternion();
      pieCC.teleport(startPos.x, startPos.y, startPos.z);
      pieCC.quaternion.copy(startQuat);
      // Register player capsule collider with PhysicsWorld so TriggerZone sensors detect player!
      pieWorld.physics.registerColliderEntity(
        pieCC.collider,
        playerEntity.id,
        false,
      );

      // Apply animPipeline component settings if authored on the player entity
      const animProps = playerEntity.getComponent('animPipeline')?.props;
      if (animProps) {
        if (typeof animProps.extractRootMotion === 'boolean' && this.animPlayer) {
          this.animPlayer.extractRootMotion = animProps.extractRootMotion;
        }
        if (typeof animProps.enableFootIK === 'boolean') {
          this.enableFootIK = animProps.enableFootIK;
        }
        if (typeof animProps.enableFootLock === 'boolean') {
          this.enableFootLock = animProps.enableFootLock;
        }
        if (
          animProps.rotationMode === 'orient_to_movement' ||
          animProps.rotationMode === 'strafe'
        ) {
          this.rotationMode = animProps.rotationMode;
        }
      }

      // Bind engine's live animated character onto PIE world while hiding static edit visual
      playerEntity.visualGroup.visible = false;
      this.physics = pieWorld.physics;
      this.characterController = pieCC;
      this.characterRootGroup.position.copy(startPos);
      this.characterRootGroup.quaternion.copy(startQuat);
      pieWorld.scene.add(this.characterRootGroup);
      this.pendingPipelineTeleport = true;
      this.trailPoints.length = 0;

      // Sync directional light shadow follow target if scene has a directional light
      const dirLightEntity = pieWorld
        .getEntities()
        .find((e) => e.lightObject instanceof THREE.DirectionalLight);
      if (dirLightEntity?.lightObject instanceof THREE.DirectionalLight) {
        pieWorld.scene.add(dirLightEntity.lightObject.target);
      }

      // Apply SpringArmCamera settings if present on player or camera entity
      const armComp =
        playerEntity.getComponent('springArmCamera') ??
        pieWorld
          .getEntities()
          .map((e) => e.getComponent('springArmCamera'))
          .find(Boolean);
      if (armComp?.props) {
        if (typeof armComp.props.distance === 'number') {
          this.springArm.targetArmLength = armComp.props.distance;
        }
        if (typeof armComp.props.heightOffset === 'number') {
          this.springArm.pivotOffset.y = armComp.props.heightOffset;
        }
      }
      this.springArm.yaw = Math.PI;
      this.springArm.pitch = 0.34;
    }

    session.pieWorld = pieWorld;
    session.pieCharacterController = pieCC;
    session.piePlayerEntity = playerEntity;
    session.playState = 'playing';
    this.paused = false;
    this.keysDown.clear();
    this.syncSceneSessionInputRouting(session);
    this.syncActiveLfpUniforms();
    dojoConsole.info('PIE', `Started Play In Editor for "${sourceDoc.name}"`);
    this.rebuildAndNotifySnapshot();
  }

  public pausePlayMode(sessionId?: string): void {
    const session = sessionId
      ? this.sceneSessions.get(sessionId)
      : this.getActiveSceneSession();
    if (!session || session.playState !== 'playing') return;
    session.playState = 'paused';
    this.paused = true;
    this.rebuildAndNotifySnapshot();
  }

  public stepPlayFrame(sessionId?: string): void {
    const session = sessionId
      ? this.sceneSessions.get(sessionId)
      : this.getActiveSceneSession();
    if (!session) return;
    if (session.playState === 'playing') {
      session.playState = 'paused';
      this.paused = true;
    }
    if (session.playState === 'paused') {
      this.pendingStepFrames += 1;
      this.rebuildAndNotifySnapshot();
    }
  }

  public exitPlayMode(sessionId?: string): void {
    const session = sessionId
      ? this.sceneSessions.get(sessionId)
      : this.getActiveSceneSession();
    if (!session || session.playState === 'edit') return;

    this.springArm.exitPointerLock();
    this.springArm.enabled = false;
    this.keysDown.clear();
    this.rmbTargetLockHeld = false;

    if (session.piePlayerEntity) {
      if (this.characterRootGroup.parent === session.pieWorld?.scene) {
        session.pieWorld.scene.remove(this.characterRootGroup);
      }
      this.scene.add(this.characterRootGroup);
      if (this.legacyPhysics && this.legacyCharacterController) {
        this.physics = this.legacyPhysics;
        this.characterController = this.legacyCharacterController;
      }
    }

    if (session.pieWorld) {
      session.pieWorld.dispose();
      session.pieWorld = null;
    }
    session.pieCharacterController = null;
    session.piePlayerEntity = null;
    session.playState = 'edit';
    this.paused = false;

    if (this.activeSceneSessionId === session.id) {
      this.syncSceneSessionInputRouting(session);
    }
    this.syncActiveLfpUniforms();
    dojoConsole.info('PIE', 'Stopped Play In Editor and restored Edit World');
    this.rebuildAndNotifySnapshot();
  }

  public captureViewportScreenshot(mimeType = 'image/png'): string {
    // Render one fresh frame synchronously so toDataURL captures the exact current state
    if (this.isInSceneWorldMode()) {
      const session = this.getActiveSceneSession();
      if (session) {
        const world = session.pieWorld ?? session.editWorld;
        const cam =
          session.pieWorld && session.pieCharacterController
            ? this.springArm.camera
            : world.activeCamera;
        const dbg =
          session.pieWorld && session.pieCharacterController
            ? this.debugDraw.lineSegments
            : world.debugDraw?.lineSegments ?? this.debugDraw.lineSegments;
        this.lfpPipeline.render(world.scene, cam, dbg);
      }
    } else if (this.isInPreviewMode()) {
      this.lfpPipeline.render(
        this.previewScene.scene,
        this.previewScene.camera,
        this.previewScene.debugDraw.lineSegments,
      );
    } else {
      this.lfpPipeline.render(
        this.scene,
        this.springArm.camera,
        this.debugDraw.lineSegments,
      );
    }
    return this.renderer.domElement.toDataURL(mimeType);
  }

  private syncSceneSessionInputRouting(session: SceneSession): void {
    const canvas = this.renderer.domElement;
    if (session.playState === 'edit') {
      this.springArm.enabled = false;
      if (session.pieWorld) {
        session.pieWorld.editorCamera.enabled = false;
        session.pieWorld.editorCamera.unbind();
      }
      session.editWorld.editorCamera.bind(canvas);
      session.editWorld.editorCamera.enabled = true;
      session.viewportTools.bind(session.editWorld, canvas);
      session.viewportTools.attachEntity(session.selectedEntityId);
    } else if (session.pieWorld) {
      session.editWorld.editorCamera.enabled = false;
      session.editWorld.editorCamera.unbind();
      session.viewportTools.unbind();
      if (session.pieCharacterController) {
        this.springArm.enabled = true;
        session.pieWorld.editorCamera.enabled = false;
        session.pieWorld.editorCamera.unbind();
      } else {
        this.springArm.enabled = false;
        if (session.pieWorld.activeCamera === session.pieWorld.editorCamera.camera) {
          session.pieWorld.editorCamera.bind(canvas);
          session.pieWorld.editorCamera.enabled = true;
        }
      }
    }
  }

  private tickActiveSceneWorld(rawDt: number): void {
    const session = this.getActiveSceneSession();
    if (!session) return;

    if (session.playState === 'edit' || !session.pieWorld) {
      session.editWorld.step(rawDt);
      this.lfpPipeline.render(
        session.editWorld.scene,
        session.editWorld.activeCamera,
        session.editWorld.debugDraw?.lineSegments ?? this.debugDraw.lineSegments,
      );
      return;
    }

    const pieWorld = session.pieWorld;
    let simDt = 0;
    if (session.playState === 'playing') {
      simDt = rawDt * this.timeScale;
    } else if (this.pendingStepFrames > 0) {
      simDt = (1 / 60) * this.timeScale;
      this.pendingStepFrames -= 1;
    }

    if (
      session.pieCharacterController &&
      session.piePlayerEntity &&
      this.currentAsset &&
      pieWorld.physics
    ) {
      this.debugDraw.clear();
      this.pieTriggerEventsScratch.length = 0;

      if (simDt > 0) {
        pieWorld.prePhysicsStep(simDt);
      }

      this.stepPlaygroundSimulation(simDt, rawDt, this.pieTriggerEventsScratch);

      // Keep Player Entity transform synced with CharacterController for scripts & sensors
      session.piePlayerEntity.object3d.position.copy(
        session.pieCharacterController.position,
      );
      session.piePlayerEntity.object3d.quaternion.copy(
        session.pieCharacterController.quaternion,
      );

      pieWorld.postPhysicsStep(simDt, this.pieTriggerEventsScratch);
      this.debugDraw.flush();

      this.lfpPipeline.render(
        pieWorld.scene,
        this.springArm.camera,
        this.debugDraw.lineSegments,
      );
    } else {
      if (pieWorld.activeCamera === pieWorld.editorCamera.camera) {
        pieWorld.editorCamera.update(rawDt);
      }
      pieWorld.step(simDt);
      this.lfpPipeline.render(
        pieWorld.scene,
        pieWorld.activeCamera,
        pieWorld.debugDraw?.lineSegments ?? this.debugDraw.lineSegments,
      );
    }
  }

  // ==================== Workspace Switching & Isolated Preview API ====================

  public getPreviewOwnerId(): string | null {
    return this.previewOwnerId;
  }

  /**
   * Claims or resumes ownership of the shared `AssetPreviewScene` for an editor tab.
   * - If `ownerId` already owns the preview scene (e.g. returning from Playground),
   *   `resumed` is `true` and the scene's model, clips, multi-actors, overlays, and
   *   camera are left untouched for an instant 0ms switch-back.
   * - If a different editor owned the preview scene, saves the outgoing owner's camera,
   *   clears transient overlays/multi-actors, and restores `ownerId`'s saved camera if any.
   */
  public activatePreviewSession(
    ownerId: string,
    mode: WorkspaceMode,
  ): { resumed: boolean; restoredCamera: boolean } {
    this.keysDown.clear();
    const sameOwner = this.previewOwnerId === ownerId;
    let restoredCamera = false;

    if (!sameOwner) {
      if (this.previewOwnerId) {
        this.previewCameraByOwner.set(
          this.previewOwnerId,
          this.previewScene.getCameraState(),
        );
      }
      this.previewScene.setCustomDebugOverlay(null);
      this.previewScene.setMultiDebugOverlay(null);
      this.previewScene.setPreviewAnimBlueprint(null);
      this.previewScene.clearMultiPreview();
      this.previewOwnerId = ownerId;

      const savedCam = this.previewCameraByOwner.get(ownerId);
      if (savedCam) {
        this.previewScene.setCameraState(savedCam);
        restoredCamera = true;
      }
    } else {
      restoredCamera = true;
    }

    this.workspaceMode = mode;
    const anchor = mode === 'schema_editor' || mode === 'motion_db_editor';
    this.previewScene.anchorAtOrigin = anchor;
    if (!sameOwner && anchor) {
      this.previewScene.resetTransform();
    }

    const inPreview = this.isInPreviewMode();
    this.springArm.enabled = this.isPlayerControlActive();
    this.previewScene.cameraEnabled = inPreview;
    if (inPreview) {
      const activeScene = this.getActiveSceneSession();
      if (activeScene) {
        activeScene.editWorld.editorCamera.enabled = false;
        activeScene.editWorld.editorCamera.unbind();
        activeScene.viewportTools.unbind();
      }
    }

    if (inPreview && !sameOwner) {
      const prevMeta = this.previewScene.getCharacterAsset()?.meta;
      this.previewLfpSettings = prevMeta?.lfpStyleOverride
        ? { ...DEFAULT_LFP_STYLE_SETTINGS, ...prevMeta.lfpStyleOverride }
        : { ...DEFAULT_LFP_STYLE_SETTINGS };
    }
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
    return { resumed: sameOwner, restoredCamera };
  }

  /**
   * Releases an editor tab's preview ownership and saved camera state when the tab is closed.
   */
  public releasePreviewSession(ownerId: string): void {
    this.previewCameraByOwner.delete(ownerId);
    if (this.previewOwnerId === ownerId) {
      this.previewOwnerId = null;
      this.previewScene.setCustomDebugOverlay(null);
      this.previewScene.setMultiDebugOverlay(null);
      this.previewScene.setPreviewAnimBlueprint(null);
      this.previewScene.clearMultiPreview();
    }
  }

  public setWorkspaceMode(mode: WorkspaceMode): void {
    if (this.workspaceMode === mode) return;
    const prevScene = this.getActiveSceneSession();
    if (
      prevScene &&
      mode !== 'scene_editor' &&
      mode !== 'prefab_editor'
    ) {
      prevScene.editWorld.editorCamera.enabled = false;
      prevScene.editWorld.editorCamera.unbind();
      prevScene.viewportTools.unbind();
    }

    this.workspaceMode = mode;
    this.keysDown.clear();

    const inPreview = this.isInPreviewMode();
    this.springArm.enabled = this.isPlayerControlActive();
    this.previewScene.cameraEnabled = inPreview;

    if (inPreview) {
      this.previewScene.anchorAtOrigin =
        mode === 'schema_editor' || mode === 'motion_db_editor';
      const prevMeta = this.previewScene.getCharacterAsset()?.meta;
      this.previewLfpSettings = prevMeta?.lfpStyleOverride
        ? { ...DEFAULT_LFP_STYLE_SETTINGS, ...prevMeta.lfpStyleOverride }
        : { ...DEFAULT_LFP_STYLE_SETTINGS };
    }
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
  }

  public mountPreviewCharacter(
    asset: DojoCharacterAsset,
    preserveClip = false,
  ): void {
    this.previewScene.mountCharacter(asset, preserveClip);
    this.previewLfpSettings = asset.meta?.lfpStyleOverride
      ? { ...DEFAULT_LFP_STYLE_SETTINGS, ...asset.meta.lfpStyleOverride }
      : { ...DEFAULT_LFP_STYLE_SETTINGS };
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
  }

  public resetPreviewToProceduralMannequin(preserveClip = true): void {
    this.mountPreviewCharacter(createProceduralMannequin(), preserveClip);
  }

  public applyPreviewModelMeta(meta: DojoModelMeta): void {
    this.previewScene.applyModelMeta(meta);
    this.previewLfpSettings = meta.lfpStyleOverride
      ? { ...DEFAULT_LFP_STYLE_SETTINGS, ...meta.lfpStyleOverride }
      : { ...DEFAULT_LFP_STYLE_SETTINGS };
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
  }

  public resetPreviewCamera(distance?: number, pitch?: number): void {
    this.previewScene.resetCamera(distance, pitch);
  }

  public getPreviewAssetPath(): string | undefined {
    return this.previewScene.getCharacterAsset()?.assetPath;
  }

  public setEditorClip(clip: DojoAnimClip | null, autoPlay = true): void {
    this.previewScene.setClip(clip, autoPlay);
    this.rebuildAndNotifySnapshot();
  }

  public seekEditorClip(time: number, pausePlayback = true): void {
    this.previewScene.seek(time, pausePlayback);
    this.rebuildAndNotifySnapshot();
  }

  public syncActiveEditorClipMeta(): void {
    this.previewScene.syncActiveClipMeta();
    this.rebuildAndNotifySnapshot();
  }

  public stepEditorFrames(deltaFrames: number): void {
    this.previewScene.stepFrames(deltaFrames);
    this.rebuildAndNotifySnapshot();
  }

  public setHighlightedBone(boneName: string | null): void {
    this.previewScene.highlightedBoneName = boneName;
    this.rebuildAndNotifySnapshot();
  }

  public clearNotifyLogs(): void {
    this.previewScene.clearNotifyLogs();
    this.rebuildAndNotifySnapshot();
  }

  public setPreviewCustomDebugOverlay(
    overlay: PreviewCustomDebugOverlay | null,
  ): void {
    this.previewScene.setCustomDebugOverlay(overlay);
  }

  public setPreviewMultiClips(
    specs: MultiPreviewActorSpec[],
    options?: {
      resetPlayTime?: boolean;
      autoPlay?: boolean;
      seekTime?: number;
    },
  ): void {
    this.previewScene.setMultiPreviewClips(specs, options);
    this.rebuildAndNotifySnapshot();
  }

  public clearPreviewMultiClips(): void {
    this.previewScene.clearMultiPreview();
    this.rebuildAndNotifySnapshot();
  }

  public setPreviewMultiDebugOverlay(
    overlay: PreviewMultiDebugOverlay | null,
  ): void {
    this.previewScene.setMultiDebugOverlay(overlay);
  }

  public setPreviewAnimBlueprint(doc: AnimBlueprintDoc | null): void {
    this.previewScene.setPreviewAnimBlueprint(doc);
  }

  public getPreviewSkeleton(): DojoSkeleton | null {
    return this.previewScene.getCharacterAsset()?.skeleton ?? null;
  }

  public getCurrentSkeleton(): DojoSkeleton | null {
    return this.currentAsset?.skeleton ?? null;
  }

  private readonly _projCamFwd = new THREE.Vector3();
  private readonly _projCamRight = new THREE.Vector3();
  private readonly _projOrigin = new THREE.Vector3();
  private readonly _projCard = new THREE.Vector3();

  /**
   * Projects a shoulder anchor and side-offset card anchor for the Playground
   * character into viewport CSS pixel coordinates (zero allocations).
   */
  public projectCharacterChooserAnchor(
    out: CharacterScreenAnchor,
    sideOffsetMeters = 0.72,
    heightMeters = 1.42,
  ): boolean {
    if (
      this.workspaceMode !== 'playground' ||
      !this.characterController ||
      !this.springArm ||
      !this.hostContainer
    ) {
      out.visible = false;
      return false;
    }

    const w = this.hostContainer.clientWidth;
    const h = this.hostContainer.clientHeight;
    if (w <= 0 || h <= 0) {
      out.visible = false;
      return false;
    }

    this.springArm.getPlanarBasis(this._projCamFwd, this._projCamRight);
    const pos = this.characterController.position;

    // Leader origin near character's right shoulder
    this._projOrigin.set(
      pos.x + this._projCamRight.x * 0.24,
      pos.y + heightMeters,
      pos.z + this._projCamRight.z * 0.24,
    );
    // Card anchor floating to the right side of the character
    this._projCard.set(
      pos.x + this._projCamRight.x * sideOffsetMeters,
      pos.y + heightMeters + 0.14,
      pos.z + this._projCamRight.z * sideOffsetMeters,
    );

    const cam = this.springArm.camera;
    this._projOrigin.project(cam);
    this._projCard.project(cam);

    if (
      this._projOrigin.z < -1 ||
      this._projOrigin.z > 1 ||
      this._projCard.z < -1 ||
      this._projCard.z > 1
    ) {
      out.visible = false;
      return false;
    }

    out.visible = true;
    out.originX = (this._projOrigin.x * 0.5 + 0.5) * w;
    out.originY = (-this._projOrigin.y * 0.5 + 0.5) * h;
    out.cardX = (this._projCard.x * 0.5 + 0.5) * w;
    out.cardY = (-this._projCard.y * 0.5 + 0.5) * h;
    out.viewportWidth = w;
    out.viewportHeight = h;
    return true;
  }

  public getPreviewCurrentTime(): number {
    return this.previewScene.getCurrentTime();
  }

  public setCrouching(crouching: boolean): void {
    this.isCrouching = crouching;
    this.rebuildAndNotifySnapshot();
  }

  public getCrouching(): boolean {
    return this.isCrouching;
  }

  /**
   * Queues a jump from an external input source (on-screen button, gamepad, ...).
   * Mirrors the Space-key path: the jump is consumed on the next simulated frame.
   */
  public requestJump(): void {
    this.jumpQueued = true;
    if (this.isCrouching) {
      this.isCrouching = false;
    }
  }

  /**
   * Feeds the on-screen analog movement stick.
   * Axes are screen-space: +x = camera right, +y = camera forward. Magnitude is
   * clamped to 1 and only determines movement intent; the gait / target speed is
   * selected separately via {@link setVirtualMoveGait}.
   * While an analog stick is active, keyboard WASD movement is ignored.
   */
  public setVirtualMoveInput(x: number, y: number): void {
    const len = Math.hypot(x, y);
    if (!Number.isFinite(len) || len < 1e-3) {
      this.clearVirtualMoveInput();
      return;
    }
    const scale = len > 1 ? 1 / len : 1;
    this.virtualMoveX = x * scale;
    this.virtualMoveY = y * scale;
    this.virtualMoveActive = true;
  }

  public clearVirtualMoveInput(): void {
    if (
      !this.virtualMoveActive &&
      this.virtualMoveX === 0 &&
      this.virtualMoveY === 0
    ) {
      return;
    }
    this.virtualMoveX = 0;
    this.virtualMoveY = 0;
    this.virtualMoveActive = false;
  }

  /** Selects the locomotion gait for the on-screen stick (Walk / Run / Sprint). */
  public setVirtualMoveGait(gait: MotionGait): void {
    this.virtualMoveGait = gait;
  }

  public getVirtualMoveGait(): MotionGait {
    return this.virtualMoveGait;
  }

  private getEffectiveRotationMode(): CharacterRotationMode {
    return this.rmbTargetLockHeld ? 'strafe' : this.rotationMode;
  }

  private syncPointerLockScreenMessage(): void {
    const key = 'viewport_pointer_lock';
    if (
      !this.springArm.isPointerLocked ||
      this.workspaceMode !== 'playground'
    ) {
      this.screenMessages.remove(key);
      return;
    }

    const effective = this.getEffectiveRotationMode();
    if (effective === 'strafe') {
      this.screenMessages.add('Mouse Captured · Target Lock (Strafe)', {
        key,
        duration: 0,
        severity: 'success',
        detail: this.rmbTargetLockHeld
          ? 'Release RMB Free Look · Shift+F1 Release Cursor'
          : 'T Free Look · Shift+F1 Release Cursor',
      });
    } else {
      this.screenMessages.add(
        'Mouse Captured · Press Shift+F1 to Release Cursor',
        {
          key,
          duration: 0,
          severity: 'info',
          detail: 'Hold RMB Target Lock',
        },
      );
    }
  }

  public getRotationMode(): CharacterRotationMode {
    return this.getEffectiveRotationMode();
  }

  public setRotationMode(mode: CharacterRotationMode): void {
    if (this.rotationMode === mode) return;
    this.rotationMode = mode;
    const touchPrimary =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    this.screenMessages.add(
      mode === 'strafe'
        ? 'Target Lock (Strafe) · ON'
        : 'Target Lock (Strafe) · OFF',
      {
        key: 'rotation_mode',
        duration: 2.0,
        severity: 'info',
        detail: touchPrimary
          ? mode === 'strafe'
            ? 'Character faces camera forward'
            : 'Orient to movement'
          : mode === 'strafe'
            ? 'Character faces camera forward (Hold RMB / T)'
            : 'Orient to movement (Hold RMB / T)',
      },
    );
    this.syncPointerLockScreenMessage();
    this.rebuildAndNotifySnapshot();
  }

  public toggleRotationMode(): void {
    this.setRotationMode(
      this.rotationMode === 'strafe' ? 'orient_to_movement' : 'strafe',
    );
  }

  /**
   * Loads either a single PoseSearchDatabase (`.dmm.json`) OR a multi-bucket
   * PoseSearchChooser (`.dchooser.json`) with automatic NormalizationSet MAD sharing.
   */
  public async loadMotionMatchingSource(assetPath: string): Promise<void> {
    return this.loadMotionMatchingDatabase(assetPath);
  }

  public async loadMotionMatchingDatabase(dbPath: string): Promise<void> {
    const seq = ++this.motionDbLoadSeq;
    this.motionDbAbortController?.abort();
    this.motionDbAbortController = null;
    this.activeMotionDbPath = dbPath;
    if (!this.currentAsset || !this.motionMatcher || this.isDisposed) return;
    if (!dbPath) {
      this.motionDbLoading = false;
      this.screenMessages.remove('mm_loading');
      this.screenMessages.remove('mm_error');
      this.motionMatcher.setIndex(null, '');
      this.rebuildAndNotifySnapshot();
      return;
    }
    const targetAsset = this.currentAsset;
    const targetMatcher = this.motionMatcher;
    const loadAbort = new AbortController();
    this.motionDbAbortController = loadAbort;
    const onDisposeAbort = () => loadAbort.abort();
    this.disposeAbortController.signal.addEventListener(
      'abort',
      onDisposeAbort,
      { once: true },
    );

    this.motionDbLoading = true;
    const mmLabel = formatMotionAssetLabel(dbPath);
    let lastPhase: MotionLoadProgress['phase'] | null = null;
    let lastUiPushMs = 0;

    this.screenMessages.remove('mm_ready');
    this.screenMessages.remove('mm_error');
    this.screenMessages.add(`[1/4] Loading Config · ${mmLabel}`, {
      key: 'mm_loading',
      duration: Infinity,
      severity: 'info',
      detail: '0%',
      progress: 0,
    });
    this.rebuildAndNotifySnapshot();
    try {
      const bundle = await dojoAssetManager.loadAndBuildMotionRuntime(
        dbPath,
        targetAsset.skeleton,
        (p: MotionLoadProgress) => {
          if (
            this.isDisposed ||
            seq !== this.motionDbLoadSeq ||
            this.currentAsset !== targetAsset ||
            this.motionMatcher !== targetMatcher
          ) {
            return;
          }
          const now = performance.now();
          const phaseChanged = p.phase !== lastPhase;
          const isPhaseEnd = p.total > 0 && p.completed >= p.total;
          if (!phaseChanged && !isPhaseEnd && now - lastUiPushMs < 90) {
            return;
          }
          lastPhase = p.phase;
          lastUiPushMs = now;

          const pct = Math.round(Math.max(0, Math.min(1, p.phaseProgress)) * 100);
          let text: string;
          let detail: string;
          switch (p.phase) {
            case 'metadata':
              text = `[1/4] Loading Config · ${mmLabel}`;
              detail =
                p.total > 1 ? `${p.completed}/${p.total} DBs · ${pct}%` : `${pct}%`;
              break;
            case 'downloading': {
              text = `[2/4] Downloading Clips · ${mmLabel}`;
              const bytesText =
                typeof p.loadedBytes === 'number' && p.loadedBytes > 0
                  ? ` · ${formatByteSize(p.loadedBytes)}`
                  : '';
              detail = `${p.completed}/${p.total}${bytesText} · ${pct}%`;
              break;
            }
            case 'extracting':
              text = `[3/4] Extracting Features · ${mmLabel}`;
              detail = `${p.completed}/${p.total} DBs · ${pct}%`;
              break;
            case 'indexing':
              text = `[4/4] Building Index · ${mmLabel}`;
              detail = `PCA & KD-Tree · ${pct}%`;
              break;
          }

          this.screenMessages.add(text, {
            key: 'mm_loading',
            duration: Infinity,
            severity: 'info',
            detail,
            progress: p.phaseProgress,
          });
          this.rebuildAndNotifySnapshot();
        },
        loadAbort.signal,
      );
      if (
        this.isDisposed ||
        seq !== this.motionDbLoadSeq ||
        this.currentAsset !== targetAsset ||
        this.motionMatcher !== targetMatcher
      ) {
        return;
      }
      if (bundle.totalPoses <= 0 || bundle.indicesByPath.size === 0) {
        throw new Error(
          `No valid poses indexed for "${mmLabel}" (failed DBs: ${bundle.failedDbCount}, failed clips: ${bundle.failedAnimCount}/${bundle.expectedAnimCount})`,
        );
      }

      this.motionDbLoading = false;
      this.screenMessages.remove('mm_loading');
      const dlSec = (bundle.downloadTimeMs / 1000).toFixed(1);
      const idxSec = (bundle.indexBuildTimeMs / 1000).toFixed(2);
      const sizeStr =
        bundle.loadedAnimBytes > 0
          ? ` (${formatByteSize(bundle.loadedAnimBytes)})`
          : '';
      const hasPartialFailure =
        bundle.failedDbCount > 0 ||
        bundle.failedAnimCount > 0 ||
        bundle.failedSchemaCount > 0;
      if (hasPartialFailure) {
        const missParts: string[] = [];
        if (bundle.failedDbCount > 0) missParts.push(`${bundle.failedDbCount} DB`);
        if (bundle.failedSchemaCount > 0) {
          missParts.push(`${bundle.failedSchemaCount} Schema`);
        }
        if (bundle.failedAnimCount > 0) {
          missParts.push(`${bundle.failedAnimCount} Clip`);
        }
        this.screenMessages.add(`MM Partial · ${mmLabel}`, {
          key: 'mm_ready',
          duration: 8,
          severity: 'warning',
          detail: `Missing ${missParts.join(', ')} · DL ${dlSec}s`,
        });
      } else {
        this.screenMessages.add(`MM Ready · ${mmLabel}`, {
          key: 'mm_ready',
          duration: 4,
          severity: 'success',
          detail: `DL ${dlSec}s${sizeStr} · Index ${idxSec}s`,
        });
      }
      targetMatcher.setChooserRuntime(bundle);
      if (this.characterController) {
        targetMatcher.resetState(
          this.characterController.position,
          this.characterController.quaternion,
        );
      }
      this.rebuildAndNotifySnapshot();
    } catch (err) {
      if (
        this.isDisposed ||
        seq !== this.motionDbLoadSeq ||
        isAbortError(err)
      ) {
        return;
      }
      this.motionDbLoading = false;
      this.screenMessages.remove('mm_loading');
      this.rebuildAndNotifySnapshot();
      throw err;
    } finally {
      this.disposeAbortController.signal.removeEventListener(
        'abort',
        onDisposeAbort,
      );
      if (this.motionDbAbortController === loadAbort) {
        this.motionDbAbortController = null;
      }
    }
  }

  public setMotionMatchingOverrides(
    patch: Partial<MotionMatchingRuntimeOverrides>,
  ): void {
    if (!this.motionMatcher) return;
    this.motionMatcher.setOverrides(patch);
    if (patch.driveMode !== undefined && this.characterController) {
      this.rootMotionSteerer.syncWorldVelocity(this.characterController.velocity);
    }
    this.rebuildAndNotifySnapshot();
  }

  public resetMotionMatching(): void {
    if (!this.motionMatcher || !this.characterController) return;
    this.smoothedCharVel.set(0, 0, 0);
    this.rootMotionSteerer.reset();
    this.animPipeline.reset();
    this.pendingPipelineTeleport = true;
    this.motionMatcher.resetState(
      this.characterController.position,
      this.characterController.quaternion,
    );
    this.rebuildAndNotifySnapshot();
  }

  // ==================== On-Screen Messages (Viewport HUD) ====================

  public addScreenMessage(
    text: string,
    options?: ScreenMessageOptions,
  ): number {
    const id = this.screenMessages.add(text, options);
    this.rebuildAndNotifySnapshot();
    return id;
  }

  public removeScreenMessage(keyOrId: string | number): boolean {
    const removed = this.screenMessages.remove(keyOrId);
    if (removed) {
      this.rebuildAndNotifySnapshot();
    }
    return removed;
  }

  public clearScreenMessages(): void {
    if (this.screenMessages.getSnapshot().length === 0) return;
    this.screenMessages.clear();
    this.rebuildAndNotifySnapshot();
  }

  // ==================== Shared / Playground Inspector Controls ====================

  public togglePause(): void {
    if (this.isInPreviewMode()) {
      this.previewScene.paused = !this.previewScene.paused;
    } else {
      this.paused = !this.paused;
    }
    this.rebuildAndNotifySnapshot();
  }

  public stepSingleFrame(): void {
    if (this.isInPreviewMode()) {
      this.previewScene.stepFrames(1);
    } else {
      this.paused = true;
      this.pendingStepFrames += 1;
    }
    this.rebuildAndNotifySnapshot();
  }

  public setTimeScale(scale: number): void {
    const clamped = THREE.MathUtils.clamp(scale, 0.05, 2.0);
    if (this.isInPreviewMode()) {
      this.previewScene.timeScale = clamped;
    } else {
      this.timeScale = clamped;
    }
    this.rebuildAndNotifySnapshot();
  }

  public setAnimMode(mode: AnimGraphMode): void {
    if (!this.animPlayer) return;
    this.animPlayer.mode = mode;
    this.animPipeline.reset();
    this.pendingPipelineTeleport = true;
    if (mode === 'motion_matching' && this.motionMatcher && this.characterController) {
      this.motionMatcher.resetState(
        this.characterController.position,
        this.characterController.quaternion,
      );
      if (
        !this.motionMatcher.getIndex() &&
        !this.motionDbLoading &&
        this.activeMotionDbPath
      ) {
        void this.loadMotionMatchingDatabase(this.activeMotionDbPath).catch(() => {});
      }
    }
    this.rebuildAndNotifySnapshot();
  }

  public setManualClip(clipName: string): void {
    if (!this.animPlayer) return;
    this.animPlayer.setManualOverrideClip(null);
    this.animPlayer.showBindPose = false;
    this.animPlayer.manualClipName = clipName;
    this.animPlayer.seekManualClip(0);
    this.rebuildAndNotifySnapshot();
  }

  public seekManualClip(time: number): void {
    if (this.isInPreviewMode()) {
      this.previewScene.seek(time);
      this.rebuildAndNotifySnapshot();
      return;
    }
    if (!this.animPlayer) return;
    this.animPlayer.seekManualClip(time);
    if (this.paused) {
      this.animPlayer.update(0, this.currentPose);
      this.currentPose.computeComponentSpace(this.currentAsset.skeleton);
      for (const sm of this.currentAsset.skinnedMeshes) {
        this.currentPose.applyToSkinnedMesh(sm, this.currentAsset.skeleton);
      }
    }
    this.rebuildAndNotifySnapshot();
  }

  public setExtractRootMotion(enabled: boolean): void {
    if (this.isInPreviewMode()) {
      this.previewScene.extractRootMotion = enabled;
      if (!enabled) this.previewScene.resetTransform();
      this.previewScene.evaluateImmediate();
    } else if (this.animPlayer) {
      this.animPlayer.extractRootMotion = enabled;
    }
    this.rebuildAndNotifySnapshot();
  }

  public setLockInPlaceWhenNoExtract(enabled: boolean): void {
    if (!this.animPlayer) return;
    this.animPlayer.lockInPlaceWhenNoExtract = enabled;
    this.rebuildAndNotifySnapshot();
  }

  public setEnableFootIK(enabled: boolean): void {
    this.enableFootIK = enabled;
    this.rebuildAndNotifySnapshot();
  }

  public setEnableFootLock(enabled: boolean): void {
    this.enableFootLock = enabled;
    this.animPipeline.setFootLockEnabled(enabled);
    this.rebuildAndNotifySnapshot();
  }

  public setFootLockParams(patch: Partial<FootLockNodeParams>): void {
    this.animPipeline.patchFootLockParams(patch);
    this.rebuildAndNotifySnapshot();
  }

  public getActiveAnimBlueprintPath(): string {
    return this.activeBlueprintPath;
  }

  public applyAnimBlueprintDoc(
    doc: AnimBlueprintDoc,
    assetPath?: string,
    syncMotionSource = true,
  ): void {
    if (assetPath !== undefined) {
      this.activeBlueprintPath = assetPath;
    }
    this.animPipeline.loadBlueprint(doc, assetPath);

    const flNode = this.animPipeline.getFootLockNode();
    if (flNode) {
      this.enableFootLock = flNode.enabled;
    }

    const mmParams = this.animPipeline.getMotionMatchingParams();
    const inertParams = this.animPipeline.getInertializationParams();
    if (this.motionMatcher) {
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
      if (
        syncMotionSource &&
        mmParams?.sourcePath &&
        mmParams.sourcePath !== this.activeMotionDbPath
      ) {
        void this.loadMotionMatchingDatabase(mmParams.sourcePath).catch(() => {});
      }
    }

    this.rebuildAndNotifySnapshot();
  }

  public async loadAnimBlueprint(
    assetPath: string,
    syncMotionSource = true,
  ): Promise<void> {
    const seq = ++this.blueprintLoadSeq;
    this.activeBlueprintPath = assetPath;
    if (!assetPath) {
      this.applyAnimBlueprintDoc(
        createDefaultAnimBlueprintDoc(),
        '',
        syncMotionSource,
      );
      return;
    }
    const doc = await dojoAssetManager.loadAnimBlueprint(
      assetPath,
      this.disposeAbortController.signal,
    );
    if (this.isDisposed || seq !== this.blueprintLoadSeq) return;
    this.applyAnimBlueprintDoc(doc, assetPath, syncMotionSource);
  }

  public triggerAttackMontage(): void {
    if (!this.animPlayer) return;
    if (this.animPlayer.attackClipName) {
      this.animPlayer.mode = 'locomotion';
      this.animPlayer.triggerMontage(this.animPlayer.attackClipName);
    }
  }

  public resetCharacterPosition(): void {
    if (this.isInPreviewMode()) {
      this.previewScene.resetTransform();
      this.rebuildAndNotifySnapshot();
      return;
    }
    if (!this.characterController) return;
    this.characterController.teleport(0, 0.05, 0);
    this.characterController.quaternion.identity();
    this.wasGrounded = this.characterController.isGrounded;
    this.airTime = 0;
    this.lastAirVerticalSpeed = 0;
    this.landLightTimer = 0;
    this.landHeavyTimer = 0;
    this.pivotHoldTimer = 0;
    this.smoothedCharVel.set(0, 0, 0);
    this.rootMotionSteerer.reset();
    this.animPipeline.reset();
    this.pendingPipelineTeleport = true;
    this.trailPoints.length = 0;
    if (this.motionMatcher) {
      this.motionMatcher.resetState(
        this.characterController.position,
        this.characterController.quaternion,
      );
    }
    this.rebuildAndNotifySnapshot();
  }

  public setDebugFlags(partial: Partial<DebugFlags>): void {
    this.debugFlags = { ...this.debugFlags, ...partial };
    if (this.currentAsset) {
      this.currentAsset.rootObject.visible = this.debugFlags.showMesh;
    }
    const previewChar = this.previewScene.getCharacterAsset();
    if (previewChar) {
      previewChar.rootObject.visible = this.debugFlags.showMesh;
    }
    this.rebuildAndNotifySnapshot();
  }

  public setLFPStyleSettings(partial: Partial<LFPStyleSettings>): void {
    if (this.isInPreviewMode()) {
      this.previewLfpSettings = { ...this.previewLfpSettings, ...partial };
    } else if (this.isInSceneWorldMode()) {
      const session = this.getActiveSceneSession();
      if (session) {
        session.editWorld.setWorldSettings({
          lfpStyle: { ...session.editWorld.lfpSettings, ...partial },
        });
        if (session.pieWorld) {
          session.pieWorld.setWorldSettings({
            lfpStyle: { ...session.pieWorld.lfpSettings, ...partial },
          });
        }
      }
      this.playgroundLfpSettings = {
        ...this.playgroundLfpSettings,
        ...partial,
      };
    } else {
      this.playgroundLfpSettings = {
        ...this.playgroundLfpSettings,
        ...partial,
      };
    }
    this.syncActiveLfpUniforms();
    this.rebuildAndNotifySnapshot();
  }

  public resetLFPStyleSettings(): void {
    this.setLFPStyleSettings({ ...DEFAULT_LFP_STYLE_SETTINGS });
  }

  public addLightningArc(options: LightningArcOptions): LightningArc {
    const arc = this.lightning.addArc(options);
    arc.setFogDensity(0.017);
    return arc;
  }

  public setLightningEnabled(enabled: boolean): void {
    this.lightningEnabled = enabled;
    this.lightning.setVisible(enabled);
    if (this.lightningPylonGroup) {
      this.lightningPylonGroup.visible = enabled;
    }
    this.rebuildAndNotifySnapshot();
  }

  public setLightningIntensity(intensity: number): void {
    this.lightningIntensity = THREE.MathUtils.clamp(intensity, 0.2, 2.2);
    this.lightning.setIntensity(this.lightningIntensity);
    this.rebuildAndNotifySnapshot();
  }

  public triggerLightningSurge(): void {
    if (!this.lightningEnabled) {
      this.setLightningEnabled(true);
    }
    this.lightning.triggerAllStrikes(0.7);
  }

  public async importFiles(files: FileList | File[]): Promise<void> {
    const { characterAsset, extraClips } =
      await this.assetLoader.loadFromFiles(files);
    if (characterAsset) {
      for (const c of extraClips) {
        characterAsset.clips.push(c);
      }
      this.playgroundModelLoadSeq++;
      this.mountPlaygroundCharacter(characterAsset);
      this.resetCharacterPosition();
    } else if (extraClips.length > 0 && this.animPlayer) {
      for (const c of extraClips) {
        this.animPlayer.addClip(c);
      }
      this.animPlayer.autoBindStandardClips();
    }
    this.rebuildAndNotifySnapshot();
  }

  public async loadPlaygroundModel(modelPath: string): Promise<void> {
    const seq = ++this.playgroundModelLoadSeq;
    this.modelLoadAbortController?.abort();
    this.modelLoadAbortController = null;
    if (!modelPath) {
      this.resetToProceduralMannequin();
      return;
    }
    const modelAbort = new AbortController();
    this.modelLoadAbortController = modelAbort;
    const onDisposeAbort = () => modelAbort.abort();
    this.disposeAbortController.signal.addEventListener(
      'abort',
      onDisposeAbort,
      { once: true },
    );

    const modelLabel = modelPath.split('/').pop() ?? modelPath;
    let lastUiMs = 0;
    this.screenMessages.add(`Downloading Model · ${modelLabel}`, {
      key: 'model_loading',
      duration: Infinity,
      severity: 'info',
      detail: '0%',
      progress: 0,
    });
    this.rebuildAndNotifySnapshot();
    let asset: DojoCharacterAsset;
    try {
      asset = await dojoAssetManager.loadModel(
        modelPath,
        (p: ByteDownloadProgress) => {
          if (this.isDisposed || seq !== this.playgroundModelLoadSeq) return;
          const now = performance.now();
          const hasTotal = typeof p.totalBytes === 'number' && p.totalBytes > 0;
          const ratio = hasTotal ? Math.min(1, p.loadedBytes / p.totalBytes!) : 0;
          const done = hasTotal && p.loadedBytes >= p.totalBytes!;
          if (!done && now - lastUiMs < 80) return;
          lastUiMs = now;
          const detail = hasTotal
            ? `${formatByteSize(p.loadedBytes)} / ${formatByteSize(p.totalBytes!)} · ${Math.round(ratio * 100)}%`
            : formatByteSize(p.loadedBytes);
          this.screenMessages.add(`Downloading Model · ${modelLabel}`, {
            key: 'model_loading',
            duration: Infinity,
            severity: 'info',
            detail,
            progress: hasTotal ? ratio : undefined,
          });
          this.rebuildAndNotifySnapshot();
        },
        modelAbort.signal,
      );
    } catch (err) {
      if (this.isDisposed || seq !== this.playgroundModelLoadSeq || isAbortError(err)) {
        return;
      }
      throw err;
    } finally {
      this.disposeAbortController.signal.removeEventListener(
        'abort',
        onDisposeAbort,
      );
      if (this.modelLoadAbortController === modelAbort) {
        this.modelLoadAbortController = null;
      }
      if (!this.isDisposed && seq === this.playgroundModelLoadSeq) {
        this.screenMessages.remove('model_loading');
        this.rebuildAndNotifySnapshot();
      }
    }
    if (this.isDisposed || seq !== this.playgroundModelLoadSeq) {
      disposeCharacterAsset(asset);
      return;
    }
    this.mountPlaygroundCharacter(asset);
    this.resetCharacterPosition();
  }

  public async resetToDefaultMannequin(): Promise<void> {
    try {
      await this.loadPlaygroundModel(DEFAULT_PLAYGROUND_MODEL_PATH);
    } catch {
      this.resetToProceduralMannequin();
    }
  }

  public resetToProceduralMannequin(): void {
    this.playgroundModelLoadSeq++;
    const procedural = createProceduralMannequin();
    this.mountPlaygroundCharacter(procedural);
    this.resetCharacterPosition();
  }

  // ==================== Store Subscription API ====================

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): EngineSnapshot => {
    return this.snapshotCache;
  };

  private getCachedBonesSummary(
    skeleton: { bones: Array<{ index: number; name: string; parentIndex: number; retargetingMode: BoneRetargetingMode }> } | undefined,
  ): BoneSummary[] {
    if (!skeleton || skeleton.bones.length === 0) return EMPTY_BONES;
    if (
      this.cachedBonesSource === skeleton &&
      this.cachedBonesSummary.length === skeleton.bones.length
    ) {
      let same = true;
      for (let i = 0; i < skeleton.bones.length; i++) {
        if (
          this.cachedBonesSummary[i].retargetingMode !==
          skeleton.bones[i].retargetingMode
        ) {
          same = false;
          break;
        }
      }
      if (same) return this.cachedBonesSummary;
    }
    this.cachedBonesSource = skeleton;
    this.cachedBonesSummary = skeleton.bones.map((b) => ({
      index: b.index,
      name: b.name,
      parentIndex: b.parentIndex,
      retargetingMode: b.retargetingMode,
    }));
    return this.cachedBonesSummary;
  }

  private getCachedClipsSummary(
    clips: Iterable<{ name: string; duration: number; loop: boolean; hasRootMotion: boolean }>,
  ): ClipSummary[] {
    const arr = Array.isArray(clips) ? clips : Array.from(clips);
    if (arr.length === 0) return EMPTY_CLIPS;
    let key = `${arr.length}:`;
    for (let i = 0; i < arr.length; i++) {
      const c = arr[i];
      key += `${c.name}|${c.duration.toFixed(2)}|${c.loop ? 1 : 0}|${c.hasRootMotion ? 1 : 0};`;
    }
    if (key === this.cachedClipsKey) {
      return this.cachedClipsSummary;
    }
    this.cachedClipsKey = key;
    this.cachedClipsSummary = arr.map((c) => ({
      name: c.name,
      duration: Number(c.duration.toFixed(2)),
      loop: c.loop,
      hasRootMotion: c.hasRootMotion,
    }));
    return this.cachedClipsSummary;
  }

  private reuseVec3Tuple(
    prev: [number, number, number] | undefined,
    x: number,
    y: number,
    z: number,
  ): [number, number, number] {
    if (prev && prev[0] === x && prev[1] === y && prev[2] === z) {
      return prev;
    }
    return [x, y, z];
  }

  private reuseCurveValues(
    prev: Record<string, number> | undefined,
    source: Record<string, number>,
  ): Record<string, number> {
    const keys = Object.keys(source);
    if (keys.length === 0) return EMPTY_CURVE_VALUES;
    if (prev && recordsShallowEqual(prev, source)) {
      return prev;
    }
    return { ...source };
  }

  private reuseNotifyStates(
    prev: ActiveNotifyStateSnapshot[] | undefined,
    next: ActiveNotifyStateSnapshot[],
  ): ActiveNotifyStateSnapshot[] {
    if (next.length === 0) return EMPTY_NOTIFY_STATES;
    if (prev && prev.length === next.length) {
      let same = true;
      for (let i = 0; i < next.length; i++) {
        if (
          prev[i].id !== next[i].id ||
          prev[i].type !== next[i].type ||
          prev[i].progress !== next[i].progress
        ) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    return next;
  }

  private reuseNotifyLogs(
    prev: FiredNotifyLog[] | undefined,
    next: FiredNotifyLog[],
  ): FiredNotifyLog[] {
    if (next.length === 0) return EMPTY_NOTIFY_LOGS;
    if (
      prev &&
      prev.length === next.length &&
      prev[0]?.seq === next[0]?.seq &&
      prev[prev.length - 1]?.seq === next[next.length - 1]?.seq
    ) {
      return prev;
    }
    return next;
  }

  private reuseAnimBlueprintSnapshot(
    prev: AnimBlueprintDebugSnapshot | undefined,
    next: AnimBlueprintDebugSnapshot,
  ): AnimBlueprintDebugSnapshot {
    if (
      prev &&
      prev.assetPath === next.assetPath &&
      prev.name === next.name &&
      prev.valid === next.valid &&
      prev.issueCount === next.issueCount &&
      prev.compiledNodes === next.compiledNodes &&
      prev.footLockNodeId === next.footLockNodeId &&
      prev.footLockEnabled === next.footLockEnabled &&
      prev.footLockParams === next.footLockParams &&
      prev.groundFootIKEnabled === next.groundFootIKEnabled &&
      prev.pelvisOffsetY === next.pelvisOffsetY &&
      prev.leftFoot.state === next.leftFoot.state &&
      prev.leftFoot.lockAlpha === next.leftFoot.lockAlpha &&
      prev.leftFoot.contactValue === next.leftFoot.contactValue &&
      prev.leftFoot.offsetDistance === next.leftFoot.offsetDistance &&
      prev.leftFoot.usedCurve === next.leftFoot.usedCurve &&
      prev.rightFoot.state === next.rightFoot.state &&
      prev.rightFoot.lockAlpha === next.rightFoot.lockAlpha &&
      prev.rightFoot.contactValue === next.rightFoot.contactValue &&
      prev.rightFoot.offsetDistance === next.rightFoot.offsetDistance &&
      prev.rightFoot.usedCurve === next.rightFoot.usedCurve
    ) {
      return prev;
    }
    return next;
  }

  private rebuildAndNotifySnapshot(): void {
    const next = this.buildSnapshot(Boolean(this.currentAsset));
    if (areSnapshotsShallowEqual(this.snapshotCache, next)) {
      return;
    }
    this.snapshotCache = next;
    for (const fn of this.listeners) {
      fn();
    }
  }

  private buildSnapshot(ready: boolean): EngineSnapshot {
    const prev = this.snapshotCache;
    const activeSession = this.getActiveSceneSession();
    const activeWorld = activeSession?.pieWorld ?? activeSession?.editWorld ?? null;
    const snapPlayState: PlayState = activeSession?.playState ?? 'edit';
    const snapEntityCount = activeWorld ? activeWorld.getEntities().length : 0;
    const snapPieTime = activeSession?.pieWorld
      ? Number(activeSession.pieWorld.elapsedTime.toFixed(2))
      : 0;

    if (
      !ready ||
      !this.currentAsset ||
      !this.animPlayer ||
      !this.characterController
    ) {
      return {
        ready: false,
        workspaceMode: this.workspaceMode,
        playState: snapPlayState,
        activeSceneSessionId: this.activeSceneSessionId,
        activeWorldEntityCount: snapEntityCount,
        pieElapsedTime: snapPieTime,
        fps: 0,
        frameTimeMs: 0,
        paused: this.paused,
        timeScale: this.timeScale,
        assetName: 'Initializing...',
        boneCount: 0,
        bones: EMPTY_BONES,
        clips: EMPTY_CLIPS,
        meshSummaries: EMPTY_MESHES,
        materialNames: EMPTY_STRINGS,
        highlightedBoneName: null,
        animMode: 'motion_matching',
        activeStateLabel: '-',
        manualClipName: '',
        currentTime: 0,
        duration: 1,
        normalizedTime: 0,
        activeSampleRate: 60,
        locomotionParam: 0,
        extractRootMotion: true,
        lockInPlaceWhenNoExtract: false,
        enableFootIK: this.enableFootIK,
        enableFootLock: this.enableFootLock,
        rotationMode: this.getEffectiveRotationMode(),
        isGrounded: true,
        position: this.reuseVec3Tuple(prev?.position, 0, 0, 0),
        speedHorizontal: 0,
        lastRootMotionDelta: this.reuseVec3Tuple(prev?.lastRootMotionDelta, 0, 0, 0),
        lastRootMotionSpeed: 0,
        activeClipMatchReport: null,
        activeNotifyStates: EMPTY_NOTIFY_STATES,
        recentNotifyLogs: EMPTY_NOTIFY_LOGS,
        curveValues: EMPTY_CURVE_VALUES,
        debugFlags: this.debugFlags,
        lfpStyle: this.playgroundLfpSettings,
        lightningEnabled: this.lightningEnabled,
        lightningIntensity: this.lightningIntensity,
        motionMatching: EMPTY_MM_SNAPSHOT,
        animBlueprint: EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
        screenMessages: this.screenMessages.getSnapshot(),
      };
    }

    if (this.isInPreviewMode()) {
      const pChar = this.previewScene.getCharacterAsset();
      const pSummary = this.previewScene.getActiveSummary();
      const pRm = this.previewScene.lastRMDelta;
      return {
        ready: true,
        workspaceMode: this.workspaceMode,
        playState: snapPlayState,
        activeSceneSessionId: this.activeSceneSessionId,
        activeWorldEntityCount: snapEntityCount,
        pieElapsedTime: snapPieTime,
        fps: this.currentFps,
        frameTimeMs: this.reportedFrameMs,
        paused: this.previewScene.paused,
        timeScale: this.previewScene.timeScale,

        assetName: pChar?.name ?? 'No Model',
        assetPath: pChar?.assetPath,
        boneCount: pChar?.skeleton.boneCount ?? 0,
        bones: this.getCachedBonesSummary(pChar?.skeleton),
        clips: pChar ? this.getCachedClipsSummary(pChar.clips) : EMPTY_CLIPS,
        modelMeta: pChar?.meta,
        meshSummaries: pChar?.meshSummaries ?? EMPTY_MESHES,
        materialNames: pChar?.materialNames ?? EMPTY_STRINGS,
        highlightedBoneName: this.previewScene.highlightedBoneName,

        animMode: 'manual_clip',
        activeStateLabel: pSummary.activeLabel,
        manualClipName: pSummary.manualClipName,
        currentTime: pSummary.currentTime,
        duration: pSummary.duration,
        normalizedTime: pSummary.normalizedTime,
        activeSampleRate: pSummary.sampleRate,
        locomotionParam: 0,

        extractRootMotion: this.previewScene.extractRootMotion,
        lockInPlaceWhenNoExtract: false,
        enableFootIK: false,
        enableFootLock: false,
        rotationMode: this.getEffectiveRotationMode(),

        isGrounded: true,
        position: this.reuseVec3Tuple(prev?.position, 0, 0, 0),
        speedHorizontal: 0,
        lastRootMotionDelta:
          prev && tuplesEqual3(prev.lastRootMotionDelta, pRm)
            ? prev.lastRootMotionDelta
            : pRm,
        lastRootMotionSpeed: Number(this.previewScene.lastRMSpeed.toFixed(2)),

        activeClipMatchReport: pSummary.matchReport,
        activeNotifyStates: this.reuseNotifyStates(
          prev?.activeNotifyStates,
          this.previewScene.getActiveNotifyStates(),
        ),
        recentNotifyLogs: this.reuseNotifyLogs(
          prev?.recentNotifyLogs,
          this.previewScene.getRecentNotifyLogs(),
        ),
        curveValues: this.reuseCurveValues(
          prev?.curveValues,
          this.previewScene.lastCurveValues,
        ),

        debugFlags: this.debugFlags,
        lfpStyle: this.previewLfpSettings,
        lightningEnabled: this.lightningEnabled,
        lightningIntensity: this.lightningIntensity,
        motionMatching: EMPTY_MM_SNAPSHOT,
        animBlueprint: EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
        screenMessages: this.screenMessages.getSnapshot(),
      };
    }

    const rawMmSnap = this.motionMatcher
      ? this.motionMatcher.getDebugSnapshot(
          this.animPlayer.mode === 'motion_matching',
        )
      : EMPTY_MM_SNAPSHOT;
    const mmSnap =
      !rawMmSnap.databasePath && this.motionDbLoading && this.activeMotionDbPath
        ? {
            ...rawMmSnap,
            databasePath: this.activeMotionDbPath,
            databaseName: 'Loading...',
          }
        : rawMmSnap;
    const summary =
      this.animPlayer.mode === 'motion_matching'
        ? {
            activeLabel: mmSnap.active
              ? `MM: ${mmSnap.currentClipName} (#${mmSnap.currentPoseIdx})`
              : this.motionDbLoading
                ? 'Motion Matching (Loading...)'
                : 'Motion Matching (No DB)',
            normalizedTime: 0,
            duration: 1,
            currentTime: mmSnap.currentTime,
          }
        : this.animPlayer.getActiveSummary();
    const pos = this.characterController.position;
    const vel = this.characterController.velocity;
    const speedH = Math.hypot(vel.x, vel.z);
    const activeManual = this.animPlayer.getActiveManualClip();
    const matchReport = activeManual
      ? activeManual.getSkeletonMatchReport(this.currentAsset.skeleton)
      : null;

    return {
      ready: true,
      workspaceMode: this.workspaceMode,
      playState: snapPlayState,
      activeSceneSessionId: this.activeSceneSessionId,
      activeWorldEntityCount: snapEntityCount,
      pieElapsedTime: snapPieTime,
      fps: this.currentFps,
      frameTimeMs: this.reportedFrameMs,
      paused: this.paused,
      timeScale: this.timeScale,

      assetName: this.currentAsset.name,
      assetPath: this.currentAsset.assetPath,
      boneCount: this.currentAsset.skeleton.boneCount,
      bones: this.getCachedBonesSummary(this.currentAsset.skeleton),
      clips: this.getCachedClipsSummary(this.animPlayer.clips.values()),
      modelMeta: this.currentAsset.meta,
      meshSummaries: this.currentAsset.meshSummaries ?? EMPTY_MESHES,
      materialNames: this.currentAsset.materialNames ?? EMPTY_STRINGS,
      highlightedBoneName: null,

      animMode: this.animPlayer.mode,
      activeStateLabel: summary.activeLabel,
      manualClipName: this.animPlayer.manualClipName,
      currentTime: summary.currentTime,
      duration: summary.duration,
      normalizedTime: summary.normalizedTime,
      activeSampleRate: activeManual?.sampleRate ?? 60,
      locomotionParam: this.animPlayer.locomotionParam,

      extractRootMotion: this.animPlayer.extractRootMotion,
      lockInPlaceWhenNoExtract: this.animPlayer.lockInPlaceWhenNoExtract,
      enableFootIK: this.enableFootIK,
      enableFootLock: this.enableFootLock,
      rotationMode: this.getEffectiveRotationMode(),

      isGrounded: this.characterController.isGrounded,
      position: this.reuseVec3Tuple(
        prev?.position,
        Number(pos.x.toFixed(2)),
        Number(pos.y.toFixed(2)),
        Number(pos.z.toFixed(2)),
      ),
      speedHorizontal: Number(speedH.toFixed(2)),
      lastRootMotionDelta:
        prev && tuplesEqual3(prev.lastRootMotionDelta, this.lastRMDelta)
          ? prev.lastRootMotionDelta
          : this.lastRMDelta,
      lastRootMotionSpeed: Number(this.lastRMSpeed.toFixed(2)),

      activeClipMatchReport: matchReport,
      activeNotifyStates: this.reuseNotifyStates(
        prev?.activeNotifyStates,
        this.notifyRunner.getActiveStates(),
      ),
      recentNotifyLogs: this.reuseNotifyLogs(
        prev?.recentNotifyLogs,
        this.notifyRunner.getRecentLogs(),
      ),
      curveValues: this.reuseCurveValues(prev?.curveValues, this.lastCurveValues),

      debugFlags: this.debugFlags,
      lfpStyle: activeWorld ? activeWorld.lfpSettings : this.playgroundLfpSettings,
      lightningEnabled: this.lightningEnabled,
      lightningIntensity: this.lightningIntensity,
      motionMatching: mmSnap,
      animBlueprint: this.reuseAnimBlueprintSnapshot(
        prev?.animBlueprint,
        this.animPipeline.getDebugSnapshot(this.animEvalCtx),
      ),
      screenMessages: this.screenMessages.getSnapshot(),
    };
  }
}
