import * as THREE from 'three';
import { PhysicsWorld, TriggerOverlapEvent } from './physics/PhysicsWorld';
import { CharacterController } from './physics/CharacterController';
import { SpringArmCamera } from './camera/SpringArmCamera';
import { DebugDraw } from './debug/DebugDraw';
import { describeConsoleError, dojoConsole } from './ConsoleStore';
import type { SceneDocument } from './scene/SceneTypes';
import { scriptRegistry } from './scripting/ScriptRegistry';
import type { ScriptInputAPI } from './scripting/sdk';
import { DojoWorld } from './world/DojoWorld';
import { dojoVfxAssetCache } from './vfx/VfxAssetCache';
import type { VfxDocument } from './vfx/VfxTypes';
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
import { DojoModelMeta } from './assets/ModelMeta';
import { createProceduralMannequin } from './procedural/ProceduralMannequin';
import { AnimGraphMode } from './anim/AnimPlayer';
import { DojoAnimClip, SkeletonMatchReport } from './anim/AnimClip';
import {
  ActiveNotifyStateSnapshot,
  FiredNotifyLog,
  AnimNotifyCallbacks,
} from './anim/AnimNotifyRunner';
import {
  ScreenMessageItem,
  ScreenMessageManager,
  ScreenMessageOptions,
} from './ScreenMessageManager';
import {
  AnimBlueprintDebugSnapshot,
  AnimBlueprintDoc,
  EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
  FootLockNodeParams,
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
  MotionMatchingDebugSnapshot,
  MotionMatchingRuntimeOverrides,
  ReadonlyMotionMatchingRuntimeBundle,
  dojoMotionAssetCache,
} from './motionmatching';
export type { CharacterRotationMode, MotionGait };
import {
  PlayerSimulationRuntime,
  PlayerStepInput,
} from './runtime/PlayerSimulationRuntime';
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
  | 'anim_blueprint_editor'
  | 'vfx_editor';

export type PlayState = 'edit' | 'playing' | 'paused';

export interface SceneSession {
  readonly id: string;
  readonly kind: 'scene' | 'prefab';
  readonly editWorld: DojoWorld;
  pieWorld: DojoWorld | null;
  /** Ephemeral per-PIE character runtime: instantiated on Play and destroyed on Stop. */
  piePlayer: PlayerSimulationRuntime | null;
  readonly viewportTools: ViewportTools;
  playState: PlayState;
  selectedEntityId: string | null;
  pieTransitionSeq: number;
  pieInitAbortController: AbortController | null;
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

  // World 1: Legacy Standalone Playground Game World (explicit eagerPlayground callers)
  private readonly scene = new THREE.Scene();
  private readonly springArm: SpringArmCamera;
  private readonly debugDraw = new DebugDraw(14000);
  private mainDirLight: THREE.DirectionalLight | null = null;
  private legacyPhysics: PhysicsWorld | null = null;
  private legacyPlayerRuntime: PlayerSimulationRuntime | null = null;

  // World 2: Isolated Studio Asset Preview Scene (for Model & Animation Editors)
  private readonly previewScene: AssetPreviewScene;

  // World 3+: Generic Multi-World Scene & Prefab Sessions (Edit + ephemeral PIE)
  private readonly sceneSessions = new Map<string, SceneSession>();
  private activeSceneSessionId: string | null = null;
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

  // Read-only caches (immutable across PIE sessions; invalidated on asset change)
  private readonly blueprintDocCache = new Map<string, AnimBlueprintDoc>();
  private readonly motionLoadAbortByRuntime = new WeakMap<
    PlayerSimulationRuntime,
    AbortController
  >();
  private unsubscribeAssetChanges: (() => void) | null = null;

  private playgroundModelLoadSeq = 0;
  private readonly disposeAbortController = new AbortController();
  private modelLoadAbortController: AbortController | null = null;
  private workspaceMode: WorkspaceMode = 'playground';
  private previewOwnerId: string | null = null;
  private readonly previewCameraByOwner = new Map<string, PreviewCameraState>();

  // Host simulation controls
  private isDisposed = false;
  private rafId = 0;
  private lastTimestamp = 0;
  private paused = false;
  private pendingStepFrames = 0;
  private timeScale = 1.0;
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

  // Host input device state (cleared on every PIE enter / exit / mode switch)
  private readonly keysDown = new Set<string>();
  /** Analog stick axes in screen space (+x camera right, +y camera forward), magnitude <= 1. */
  private virtualMoveX = 0;
  private virtualMoveY = 0;
  private virtualMoveActive = false;
  /** Gait selected by the on-screen Walk / Run / Sprint control. */
  private virtualMoveGait: MotionGait = 'run';
  private rmbTargetLockHeld = false;
  private readonly playerStepInputScratch: PlayerStepInput = {
    simDt: 0,
    moveInputDir: _moveInput,
    inputMagnitude: 0,
    cameraYawRad: Math.PI,
    effectiveRotationMode: 'orient_to_movement',
    analogGait: null,
    rawSprintHeld: false,
    rawWalkHeld: false,
    rawCrouchHeld: false,
  };

  // Telemetry & React external-store subscription
  private fpsAccumulator = 0;
  private fpsFrames = 0;
  private frameTimeAccumulator = 0;
  private currentFps = 60;
  private lastFrameMs = 0;
  private reportedFrameMs = 0;
  private uiNotifyTimer = 0;
  private snapshotCache!: EngineSnapshot;
  private readonly listeners = new Set<() => void>();

  // Structural-sharing caches for low-frequency snapshot fields
  private cachedBonesSource: unknown = null;
  private cachedBonesSummary: BoneSummary[] = EMPTY_BONES;
  private cachedClipsKey = '';
  private cachedClipsSummary: ClipSummary[] = EMPTY_CLIPS;

  private createNotifyCallbacks(
    lightningResolver: () => LightningSystem | null,
  ): AnimNotifyCallbacks {
    return {
      onNotify: (notify) => {
        if (
          notify.type === 'TriggerLightning' ||
          (notify.type === 'SpawnVFX' &&
            String(notify.payload?.vfx ?? '').toLowerCase().includes('lightning'))
        ) {
          if (this.lightningEnabled) {
            lightningResolver()?.triggerAllStrikes(0.55);
          }
        }
        this.rebuildAndNotifySnapshot();
      },
      onStateBegin: () => this.rebuildAndNotifySnapshot(),
      onStateEnd: () => this.rebuildAndNotifySnapshot(),
    };
  }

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

    // Automatically invalidate read-only Motion/Blueprint caches when disk assets change
    this.unsubscribeAssetChanges = dojoAssetManager.subscribeAssetChanges(
      (evt) => {
        const paths = evt.reason === 'reconnect' ? [] : evt.paths;
        dojoMotionAssetCache.invalidateByAssetPaths(paths);
        if (paths.length === 0) {
          this.blueprintDocCache.clear();
          dojoVfxAssetCache.invalidate();
        } else {
          for (const p of paths) {
            const norm = p.replace(/\\/g, '/').replace(/^\/+/, '');
            const lower = norm.toLowerCase();
            if (lower.endsWith('.dabp.json')) {
              this.blueprintDocCache.delete(norm);
            } else if (
              lower.endsWith('.dvfx.json') ||
              lower.endsWith('.png') ||
              lower.endsWith('.jpg') ||
              lower.endsWith('.jpeg') ||
              lower.endsWith('.webp')
            ) {
              dojoVfxAssetCache.invalidate(norm);
            }
          }
        }
      },
    );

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

  public async init(options: { eagerPlayground?: boolean } = {}): Promise<void> {
    if (!this.rafId) {
      this.lastTimestamp = performance.now();
      this.rafId = requestAnimationFrame(this.tick);
    }
    if (options.eagerPlayground) {
      await this.ensureLegacyPlaygroundReady();
    } else {
      this.rebuildAndNotifySnapshot();
    }
  }

  private getActivePlayerRuntime(): PlayerSimulationRuntime | null {
    if (this.workspaceMode === 'playground') {
      return this.legacyPlayerRuntime;
    }
    if (this.isInSceneWorldMode()) {
      return this.getActiveSceneSession()?.piePlayer ?? null;
    }
    return null;
  }

  private getAnyLivePlayerRuntime(): PlayerSimulationRuntime | null {
    const active = this.getActivePlayerRuntime();
    if (active) return active;
    for (const s of this.sceneSessions.values()) {
      if (s.piePlayer && !s.piePlayer.isDisposed) {
        return s.piePlayer;
      }
    }
    return this.legacyPlayerRuntime;
  }

  private async loadCharacterAssetWithProgress(
    modelPath: string,
    signal: AbortSignal,
  ): Promise<DojoCharacterAsset> {
    const cleanModelPath = modelPath || DEFAULT_PLAYGROUND_MODEL_PATH;
    const modelLabel = cleanModelPath.split('/').pop() ?? cleanModelPath;
    let lastModelProgressUiMs = 0;
    this.screenMessages.add(`Downloading Model · ${modelLabel}`, {
      key: 'model_loading',
      duration: Infinity,
      severity: 'info',
      detail: '0%',
      progress: 0,
    });
    this.rebuildAndNotifySnapshot();
    try {
      return await dojoAssetManager.loadModel(
        cleanModelPath,
        (p: ByteDownloadProgress) => {
          if (this.isDisposed || signal.aborted) return;
          const now = performance.now();
          const hasTotal = typeof p.totalBytes === 'number' && p.totalBytes > 0;
          const ratio = hasTotal ? Math.min(1, p.loadedBytes / p.totalBytes!) : 0;
          const done = hasTotal && p.loadedBytes >= p.totalBytes!;
          if (!done && now - lastModelProgressUiMs < 80) return;
          lastModelProgressUiMs = now;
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
        signal,
      );
    } finally {
      if (!this.isDisposed) {
        this.screenMessages.remove('model_loading');
      }
    }
  }

  private async loadCachedBlueprintDoc(
    blueprintPath: string,
    signal: AbortSignal,
  ): Promise<AnimBlueprintDoc | undefined> {
    const norm = blueprintPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm) return undefined;
    const cached = this.blueprintDocCache.get(norm);
    if (cached) return cached;
    try {
      const doc = await dojoAssetManager.loadAnimBlueprint(norm, signal);
      if (!signal.aborted && !this.isDisposed) {
        this.blueprintDocCache.set(norm, structuredClone(doc));
      }
      return doc;
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      const { message, stack } = describeConsoleError(err);
      dojoConsole.warn('assets', 'DojoEngine', `Could not load Animation Blueprint "${norm}": ${message}`, {
        code: 'ANIM_BLUEPRINT_LOAD_FAILED', assetPath: norm, stack,
      });
      return undefined;
    }
  }

  private resolveCachedMotionBundle(
    motionAssetPath: string,
    skeleton: DojoSkeleton,
  ): ReadonlyMotionMatchingRuntimeBundle | null {
    if (!motionAssetPath) return null;
    const direct = dojoMotionAssetCache.get(motionAssetPath, skeleton);
    if (direct) return direct;
    if (motionAssetPath === DEFAULT_MOTION_MATCHING_DB_PATH) {
      return (
        dojoMotionAssetCache.get(FALLBACK_MOTION_MATCHING_DB_PATH, skeleton) ??
        dojoMotionAssetCache.get(SECONDARY_FALLBACK_MM_PATH, skeleton)
      );
    }
    return null;
  }

  /**
   * Initializes the legacy standalone Playground world. The mobile shell uses scene PIE instead.
   * On desktop Scene Editor, physics / character / Motion Matching are loaded lazily
   * on-demand ONLY when entering PIE on a scene that contains a playable character.
   */
  public async ensureLegacyPlaygroundReady(): Promise<void> {
    if (this.legacyPhysics && this.legacyPlayerRuntime) return;

    if (!this.legacyPhysics) {
      const phys = await PhysicsWorld.create();
      if (this.isDisposed) {
        phys.dispose();
        return;
      }
      this.legacyPhysics = phys;

      applyLFPStyleToHierarchy(phys.gymGroup, this.lfpUniforms);
      this.scene.add(phys.gymGroup);

      const showcase = createDojoLightningShowcase(this.lightning);
      this.lightningPylonGroup = showcase.pylonGroup;
      applyLFPStyleToHierarchy(showcase.pylonGroup, this.lfpUniforms);
      this.scene.add(showcase.pylonGroup);
      this.scene.add(this.lightning.group);
      this.lightning.setFogDensity(0.017);
    }

    if (!this.legacyPlayerRuntime) {
      let loadedChar: DojoCharacterAsset;
      try {
        loadedChar = await this.loadCharacterAssetWithProgress(
          DEFAULT_PLAYGROUND_MODEL_PATH,
          this.disposeAbortController.signal,
        );
      } catch (err) {
        if (this.isDisposed || isAbortError(err)) return;
        const { message, stack } = describeConsoleError(err);
        dojoConsole.warn('assets', 'DojoEngine', `Using a fallback mannequin: ${message}`, {
          code: 'PLAYER_MODEL_FALLBACK', assetPath: DEFAULT_PLAYGROUND_MODEL_PATH, stack,
        });
        loadedChar = createProceduralMannequin();
      }
      if (this.isDisposed) {
        disposeCharacterAsset(loadedChar);
        return;
      }
      await this.mountLegacyPlaygroundCharacter(loadedChar, {
        autoloadMotionDb: true,
        autoloadBlueprint: true,
      });
    }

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
      this.workspaceMode === 'anim_blueprint_editor' ||
      this.workspaceMode === 'vfx_editor'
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
          session.piePlayer &&
          !session.piePlayer.isDisposed,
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

  private triggerMotionDbLoadForRuntime(
    runtime: PlayerSimulationRuntime,
    wantedDbPath: string,
  ): void {
    const showFinalLoadFailure = (reason: unknown) => {
      if (this.isDisposed || runtime.isDisposed || isAbortError(reason)) {
        return;
      }
      const { message, stack } = describeConsoleError(reason);
      dojoConsole.error('assets', 'DojoEngine', `Could not load Motion Matching for "${wantedDbPath}": ${message}`, {
        code: 'MOTION_MATCHING_LOAD_FAILED', assetPath: wantedDbPath, stack,
      });
      if (
        runtime.animPlayer.mode === 'motion_matching' &&
        runtime.animPlayer.clips.size > 0
      ) {
        runtime.animPlayer.mode = 'locomotion';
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

    void this.loadMotionMatchingForRuntime(runtime, wantedDbPath).catch(
      (err) => {
        if (this.isDisposed || runtime.isDisposed || isAbortError(err)) {
          return;
        }
        if (wantedDbPath === DEFAULT_MOTION_MATCHING_DB_PATH) {
          void this.loadMotionMatchingForRuntime(
            runtime,
            FALLBACK_MOTION_MATCHING_DB_PATH,
          ).catch((err2) => {
            if (this.isDisposed || runtime.isDisposed || isAbortError(err2)) {
              return;
            }
            void this.loadMotionMatchingForRuntime(
              runtime,
              SECONDARY_FALLBACK_MM_PATH,
            ).catch(showFinalLoadFailure);
          });
        } else {
          showFinalLoadFailure(err);
        }
      },
    );
  }

  private async mountLegacyPlaygroundCharacter(
    asset: DojoCharacterAsset,
    options: { autoloadMotionDb?: boolean; autoloadBlueprint?: boolean } = {},
  ): Promise<void> {
    if (!this.legacyPhysics) {
      disposeCharacterAsset(asset);
      return;
    }
    const autoloadMotionDb = options.autoloadMotionDb ?? true;
    const autoloadBlueprint = options.autoloadBlueprint ?? true;

    const prev = this.legacyPlayerRuntime;
    const prevMode = prev?.animPlayer.mode ?? 'motion_matching';
    const prevOverrides = prev?.motionMatcher.overrides;
    const prevBpPath = prev?.activeBlueprintPath || DEFAULT_ANIM_BLUEPRINT_PATH;
    const prevMotionPath =
      prev?.activeMotionDbPath || DEFAULT_MOTION_MATCHING_DB_PATH;
    const prevCC = prev?.characterController ?? null;

    if (prev) {
      prev.dispose();
      this.legacyPlayerRuntime = null;
    }

    const cc = prevCC ?? new CharacterController(this.legacyPhysics);
    cc.teleport(0, 0.05, 0);
    cc.quaternion.identity();

    let bpDoc: AnimBlueprintDoc | undefined;
    if (autoloadBlueprint && prevBpPath) {
      try {
        bpDoc = await this.loadCachedBlueprintDoc(
          prevBpPath,
          this.disposeAbortController.signal,
        );
      } catch {
        bpDoc = undefined;
      }
      if (this.isDisposed) {
        disposeCharacterAsset(asset);
        return;
      }
    }

    const cachedBundle =
      autoloadMotionDb && prevMotionPath
        ? this.resolveCachedMotionBundle(prevMotionPath, asset.skeleton)
        : null;

    const runtime = new PlayerSimulationRuntime({
      physics: this.legacyPhysics,
      characterController: cc,
      skeleton: asset.skeleton,
      characterAsset: asset,
      ownsCharacterAsset: true,
      mountScene: this.scene,
      initialBlueprintDoc: bpDoc,
      initialBlueprintPath: prevBpPath,
      initialMotionBundle: cachedBundle,
      initialMotionAssetPath: prevMotionPath,
      initialAnimMode: prevMode,
      showMesh: this.debugFlags.showMesh,
      lfpUniforms: this.lfpUniforms,
      notifyCallbacks: this.createNotifyCallbacks(() => this.lightning),
      initialMmOverrides: prevOverrides,
    });
    this.legacyPlayerRuntime = runtime;
    this.springArm.snapToTarget(cc.position, { yaw: Math.PI, pitch: 0.34 });

    if (autoloadMotionDb && prevMotionPath && !cachedBundle) {
      this.triggerMotionDbLoadForRuntime(runtime, prevMotionPath);
    }
    this.rebuildAndNotifySnapshot();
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
      const runtime = this.getActivePlayerRuntime();
      if (code === 'Space') {
        e.preventDefault();
        runtime?.requestJump();
      } else if (code === 'KeyC' && !e.repeat) {
        if (runtime) {
          runtime.isCrouching = !runtime.isCrouching;
          this.rebuildAndNotifySnapshot();
        }
      } else if (code === 'KeyT' && !e.repeat) {
        this.toggleRotationMode();
      } else if (code === 'KeyF' || code === 'KeyJ') {
        if (runtime) {
          runtime.attackQueued = true;
        }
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
    const runtime = this.getActivePlayerRuntime();
    if (
      runtime &&
      this.isPlayerControlActive() &&
      this.springArm.isPointerLocked &&
      e.button === 0 &&
      !e.altKey &&
      runtime.animPlayer.mode === 'locomotion'
    ) {
      runtime.attackQueued = true;
    }
  };

  private readonly onViewportContextRestored = () => {
    for (const session of this.sceneSessions.values()) {
      session.editWorld.invalidateEditShadows();
    }
  };

  private bindInputEvents(): void {
    this.renderer.domElement.addEventListener(
      'webglcontextrestored',
      this.onViewportContextRestored,
    );
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
    window.addEventListener('resize', this.onResize);
    this.renderer.domElement.addEventListener('mousedown', this.onCanvasClick);
  }

  public dispose(): void {
    this.isDisposed = true;
    this.unsubscribeAssetChanges?.();
    this.unsubscribeAssetChanges = null;
    this.modelLoadAbortController?.abort();
    this.modelLoadAbortController = null;
    this.disposeAbortController.abort();
    cancelAnimationFrame(this.rafId);
    this.renderer.domElement.removeEventListener(
      'webglcontextrestored',
      this.onViewportContextRestored,
    );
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
    this.legacyPlayerRuntime?.dispose();
    this.legacyPlayerRuntime = null;
    this.legacyPhysics?.dispose();
    this.legacyPhysics = null;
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

      if (this.legacyPlayerRuntime && !this.legacyPlayerRuntime.isDisposed) {
        this.stepPlayerRuntimeWithCamera(
          this.legacyPlayerRuntime,
          simDt,
          rawDt,
          undefined,
          true,
        );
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

  private fillPlayerStepInput(
    simDt: number,
    runtime: PlayerSimulationRuntime,
  ): PlayerStepInput {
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

    const inp = this.playerStepInputScratch;
    inp.simDt = simDt;
    inp.moveInputDir = _moveInput;
    inp.inputMagnitude = inputMagnitude;
    inp.cameraYawRad = this.springArm.yaw;
    inp.effectiveRotationMode = this.getEffectiveRotationMode(runtime);
    inp.analogGait = this.virtualMoveActive ? this.virtualMoveGait : null;
    inp.rawSprintHeld =
      this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight');
    inp.rawWalkHeld =
      this.keysDown.has('AltLeft') || this.keysDown.has('AltRight');
    inp.rawCrouchHeld =
      this.keysDown.has('ControlLeft') || this.keysDown.has('ControlRight');
    return inp;
  }

  private stepPlayerRuntimeWithCamera(
    runtime: PlayerSimulationRuntime,
    simDt: number,
    rawDt: number,
    outTriggerEvents?: TriggerOverlapEvent[],
    updateLegacyShadowFrustum = false,
  ): void {
    runtime.syncDebugEvalFlags(
      this.debugFlags.showIKRays,
      this.debugFlags.showFootLockDebug,
    );
    const stepInput = this.fillPlayerStepInput(simDt, runtime);
    runtime.step(stepInput, outTriggerEvents);

    if (updateLegacyShadowFrustum) {
      this.updateShadowFrustum(runtime.characterController.position);
    }

    this.springArm.update(
      rawDt,
      runtime.characterController.position,
      runtime.physics,
      runtime.characterController.collider,
    );

    runtime.emitDebugVisuals(this.debugDraw, this.debugFlags);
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
        piePlayer: null,
        viewportTools,
        playState: 'edit',
        selectedEntityId: null,
        pieTransitionSeq: 0,
        pieInitAbortController: null,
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
    if (session.playState !== 'edit' || session.pieInitAbortController) {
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
    if (session.playState !== 'edit' && session.piePlayer) {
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
    if (session.playState === 'playing' || session.pieInitAbortController) {
      return;
    }

    const sourceDoc = session.editWorld.getSourceDoc();
    if (!sourceDoc) return;

    const transitionSeq = ++session.pieTransitionSeq;
    const initAbort = new AbortController();
    session.pieInitAbortController = initAbort;
    const onDisposeAbort = () => initAbort.abort();
    this.disposeAbortController.signal.addEventListener(
      'abort',
      onDisposeAbort,
      { once: true },
    );

    const isCancelled = () =>
      this.isDisposed ||
      transitionSeq !== session.pieTransitionSeq ||
      initAbort.signal.aborted;

    let pieWorld: DojoWorld | null = null;
    let piePlayer: PlayerSimulationRuntime | null = null;
    let loadedChar: DojoCharacterAsset | null = null;

    try {
      // Ensure prefabs and scripts (including nested prefab scripts) are up to date before PIE
      await dojoAssetManager.preloadAllPrefabs(initAbort.signal);
      if (isCancelled()) return;

      const scriptPaths = new Set<string>(scriptRegistry.listKnownPaths());
      for (const e of sourceDoc.entities) {
        for (const c of e.components) {
          if (c.type === 'script' && c.script) {
            scriptPaths.add(c.script);
          }
        }
      }
      await scriptRegistry.preloadAll(Array.from(scriptPaths));
      if (isCancelled()) return;

      session.editWorld.editorCamera.enabled = false;
      session.editWorld.editorCamera.unbind();
      session.viewportTools.unbind();

      const aspect =
        Math.max(1, this.lastViewportW) / Math.max(1, this.lastViewportH);
      pieWorld = new DojoWorld({
        mode: 'play',
        aspect,
        renderer: this.renderer,
        lfpUniforms: this.lfpUniforms,
        studioBackdrop: session.kind === 'prefab',
        prefabLookup: dojoAssetManager.getCachedPrefabDoc,
        scriptResolver: (p) => scriptRegistry.getCached(p),
        modelLoader: (p) => dojoAssetManager.loadModel(p),
        inputApi: this.scriptInputApi,
        skipPlayerModelLoad: true,
      });
      // Copy editor camera framing so non-player scenes open at the exact same vantage point
      pieWorld.editorCamera.target.copy(session.editWorld.editorCamera.target);
      pieWorld.editorCamera.yaw = session.editWorld.editorCamera.yaw;
      pieWorld.editorCamera.pitch = session.editWorld.editorCamera.pitch;
      pieWorld.editorCamera.distance = session.editWorld.editorCamera.distance;
      pieWorld.editorCamera.syncFromOrbit();

      await pieWorld.loadScene(sourceDoc);
      if (isCancelled()) {
        pieWorld.dispose();
        pieWorld = null;
        return;
      }

      // Reset all host transient input state before starting the new PIE simulation
      this.keysDown.clear();
      this.keysJustPressed.clear();
      this.clearVirtualMoveInput();
      this.rmbTargetLockHeld = false;
      this.pendingStepFrames = 0;

      // Instantiate an ephemeral PlayerSimulationRuntime ONLY if this scene has a player entity
      const playerEntity = pieWorld.findPrimaryPlayerEntity() ?? null;
      if (playerEntity && pieWorld.physics) {
        const modelPath =
          typeof playerEntity.getComponent('modelMesh')?.props?.asset === 'string'
            ? (playerEntity.getComponent('modelMesh')!.props!.asset as string)
            : DEFAULT_PLAYGROUND_MODEL_PATH;
        const ccProps =
          playerEntity.getComponent('characterController')?.props ?? {};
        const animProps = playerEntity.getComponent('animPipeline')?.props;
        const blueprintPath =
          typeof animProps?.blueprintAsset === 'string'
            ? animProps.blueprintAsset
            : '';
        const explicitMotionPath =
          typeof animProps?.motionAsset === 'string'
            ? animProps.motionAsset
            : '';
        const animMode: AnimGraphMode =
          animProps?.animMode === 'motion_matching' ||
          animProps?.animMode === 'locomotion' ||
          animProps?.animMode === 'manual_clip'
            ? animProps.animMode
            : explicitMotionPath
              ? 'motion_matching'
              : 'locomotion';

        try {
          loadedChar = await this.loadCharacterAssetWithProgress(
            modelPath,
            initAbort.signal,
          );
        } catch (err) {
          if (isCancelled() || isAbortError(err)) {
            pieWorld.dispose();
            pieWorld = null;
            return;
          }
          const { message, stack } = describeConsoleError(err);
          dojoConsole.warn('assets', 'DojoEngine', `Using a fallback mannequin in PIE: ${message}`, {
            code: 'PLAYER_MODEL_FALLBACK', assetPath: modelPath, entityId: playerEntity.id, stack,
          });
          loadedChar = createProceduralMannequin();
        }
        if (isCancelled()) {
          disposeCharacterAsset(loadedChar);
          loadedChar = null;
          pieWorld.dispose();
          pieWorld = null;
          return;
        }

        let bpDoc: AnimBlueprintDoc | undefined;
        if (blueprintPath) {
          try {
            bpDoc = await this.loadCachedBlueprintDoc(
              blueprintPath,
              initAbort.signal,
            );
          } catch (err) {
            if (isCancelled() || isAbortError(err)) {
              disposeCharacterAsset(loadedChar);
              loadedChar = null;
              pieWorld.dispose();
              pieWorld = null;
              return;
            }
            bpDoc = undefined;
          }
        }
        if (isCancelled()) {
          disposeCharacterAsset(loadedChar);
          loadedChar = null;
          pieWorld.dispose();
          pieWorld = null;
          return;
        }

        const walkSpeed = Number(ccProps.walkSpeed ?? 2.0);
        const runSpeed = Number(ccProps.runSpeed ?? 5.0);
        const sprintSpeed = Number(ccProps.sprintSpeed ?? 7.0);
        const pieCC = new CharacterController(pieWorld.physics, {
          capsuleRadius: Number(ccProps.capsuleRadius ?? 0.32),
          capsuleHalfHeight: Number(ccProps.capsuleHalfHeight ?? 0.58),
          walkSpeed,
          runSpeed,
          jumpSpeed: Number(ccProps.jumpSpeed ?? 6.8),
        });
        const startPos = playerEntity.transform.getWorldPosition();
        const startQuat = playerEntity.transform.getWorldQuaternion();
        pieCC.teleport(startPos.x, startPos.y, startPos.z);
        pieCC.quaternion.copy(startQuat);
        pieWorld.physics.registerColliderEntity(
          pieCC.collider,
          playerEntity.id,
          false,
        );

        const blueprintMmNode = bpDoc?.nodes.find(
          (n) => n.type === 'motion_matching' && n.enabled,
        );
        const blueprintMotionPath =
          blueprintMmNode &&
          typeof (blueprintMmNode.params as { sourcePath?: unknown }).sourcePath ===
            'string'
            ? ((blueprintMmNode.params as { sourcePath: string }).sourcePath ?? '')
            : '';
        const effectiveMotionPath = explicitMotionPath || blueprintMotionPath;

        // Read-only compiled cache hit -> 0ms instant attach on PIE Run #2+
        const cachedBundle =
          animMode === 'motion_matching' && effectiveMotionPath
            ? this.resolveCachedMotionBundle(
                effectiveMotionPath,
                loadedChar.skeleton,
              )
            : null;

        playerEntity.visualGroup.visible = false;

        const pieWorldRef = pieWorld;
        piePlayer = new PlayerSimulationRuntime({
          physics: pieWorld.physics,
          characterController: pieCC,
          skeleton: loadedChar.skeleton,
          characterAsset: loadedChar,
          ownsCharacterAsset: true,
          mountScene: pieWorld.scene,
          playerEntity,
          initialBlueprintDoc: bpDoc,
          initialBlueprintPath: blueprintPath,
          initialMotionBundle: cachedBundle,
          initialMotionAssetPath: effectiveMotionPath,
          initialAnimMode: animMode,
          extractRootMotion:
            typeof animProps?.extractRootMotion === 'boolean'
              ? animProps.extractRootMotion
              : true,
          enableFootIK:
            typeof animProps?.enableFootIK === 'boolean'
              ? animProps.enableFootIK
              : true,
          enableFootLock:
            typeof animProps?.enableFootLock === 'boolean'
              ? animProps.enableFootLock
              : true,
          rotationMode:
            animProps?.rotationMode === 'orient_to_movement' ||
            animProps?.rotationMode === 'strafe'
              ? animProps.rotationMode
              : 'orient_to_movement',
          walkSpeed,
          runSpeed,
          sprintSpeed,
          showMesh: this.debugFlags.showMesh,
          lfpUniforms: this.lfpUniforms,
          vfxRuntime: pieWorldRef.vfx,
          notifyCallbacks: this.createNotifyCallbacks(() =>
            pieWorldRef.findPrimaryLightningSystem(),
          ),
        });
        // Ownership transferred to piePlayer
        loadedChar = null;

        // Sync directional light shadow follow target if scene has a directional light
        const dirLightEntity = pieWorld
          .getEntities()
          .find((e) => e.lightObject instanceof THREE.DirectionalLight);
        if (dirLightEntity?.lightObject instanceof THREE.DirectionalLight) {
          pieWorld.scene.add(dirLightEntity.lightObject.target);
        }

        // Snap SpringArmCamera cleanly to spawn so Frame 0 has zero carryover from prior PIE runs
        const armComp =
          playerEntity.getComponent('springArmCamera') ??
          pieWorld
            .getEntities()
            .map((e) => e.getComponent('springArmCamera'))
            .find(Boolean);
        this.springArm.snapToTarget(startPos, {
          yaw: Math.PI,
          pitch: 0.34,
          targetArmLength:
            typeof armComp?.props?.distance === 'number'
              ? armComp.props.distance
              : 4.2,
          pivotOffsetY:
            typeof armComp?.props?.heightOffset === 'number'
              ? armComp.props.heightOffset
              : 1.38,
          fov:
            typeof armComp?.props?.fov === 'number'
              ? armComp.props.fov
              : 52,
        });

        // Cache miss (PIE Run #1): load Motion Matching asynchronously scoped to this piePlayer
        if (
          animMode === 'motion_matching' &&
          effectiveMotionPath &&
          !cachedBundle
        ) {
          this.triggerMotionDbLoadForRuntime(piePlayer, effectiveMotionPath);
        }
      }

      session.pieWorld = pieWorld;
      session.piePlayer = piePlayer;
      session.playState = 'playing';
      this.paused = false;
      this.syncSceneSessionInputRouting(session);
      this.syncActiveLfpUniforms();
      dojoConsole.info('pie', 'DojoEngine', `Started Play In Editor for "${sourceDoc.name}"`);
      this.rebuildAndNotifySnapshot();
    } catch (err) {
      if (loadedChar) disposeCharacterAsset(loadedChar);
      if (piePlayer) piePlayer.dispose();
      if (pieWorld) pieWorld.dispose();
      if (!isAbortError(err) && !isCancelled()) {
        const { message, stack } = describeConsoleError(err);
        dojoConsole.error('pie', 'DojoEngine', `Could not start PIE for "${sourceDoc.name}": ${message}`, {
          code: 'PIE_START_FAILED', assetPath: session.id, stack,
        });
        throw err;
      }
    } finally {
      this.disposeAbortController.signal.removeEventListener(
        'abort',
        onDisposeAbort,
      );
      if (session.pieInitAbortController === initAbort) {
        session.pieInitAbortController = null;
      }
    }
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
    if (!session) return;

    // Cancel any in-flight async enterPlayMode transition
    session.pieTransitionSeq++;
    if (session.pieInitAbortController) {
      session.pieInitAbortController.abort();
      session.pieInitAbortController = null;
    }

    const wasActive =
      session.playState !== 'edit' ||
      session.pieWorld !== null ||
      session.piePlayer !== null;
    if (!wasActive) return;

    this.springArm.exitPointerLock();
    this.springArm.enabled = false;
    this.keysDown.clear();
    this.keysJustPressed.clear();
    this.clearVirtualMoveInput();
    this.rmbTargetLockHeld = false;
    this.pendingStepFrames = 0;

    this.screenMessages.remove('mm_loading');
    this.screenMessages.remove('mm_ready');
    this.screenMessages.remove('mm_error');
    this.screenMessages.remove('model_loading');
    this.screenMessages.remove('viewport_pointer_lock');

    // Fully destroy ephemeral PIE player runtime & PIE world (zero carryover to next PIE run)
    if (session.piePlayer) {
      session.piePlayer.dispose();
      session.piePlayer = null;
    }
    if (session.pieWorld) {
      session.pieWorld.dispose();
      session.pieWorld = null;
    }
    session.playState = 'edit';
    this.paused = false;

    if (this.activeSceneSessionId === session.id) {
      this.syncSceneSessionInputRouting(session);
    }
    this.syncActiveLfpUniforms();
    dojoConsole.info('pie', 'DojoEngine', 'Stopped Play In Editor and restored Edit World');
    this.rebuildAndNotifySnapshot();
  }

  public captureViewportScreenshot(mimeType = 'image/png'): string {
    // Render one fresh frame synchronously so toDataURL captures the exact current state
    if (this.isInSceneWorldMode()) {
      const session = this.getActiveSceneSession();
      if (session) {
        const pieWorld = session.pieWorld;
        if (!pieWorld) {
          this.renderEditWorld(session.editWorld);
        } else {
          this.lfpPipeline.render(
            pieWorld.scene,
            session.piePlayer ? this.springArm.camera : pieWorld.activeCamera,
            session.piePlayer
              ? this.debugDraw.lineSegments
              : pieWorld.debugDraw?.lineSegments ?? this.debugDraw.lineSegments,
          );
        }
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
      if (session.piePlayer) {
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

  private renderEditWorld(world: DojoWorld): void {
    const shadowMap = this.renderer.shadowMap;
    const autoUpdate = shadowMap.autoUpdate;
    // A camera move doesn't change the light-space depth; skip the extra scene pass.
    shadowMap.autoUpdate = autoUpdate && world.consumeEditShadowInvalidation();
    try {
      this.lfpPipeline.render(
        world.scene,
        world.activeCamera,
        world.debugDraw?.lineSegments ?? this.debugDraw.lineSegments,
      );
    } finally {
      shadowMap.autoUpdate = autoUpdate;
    }
  }

  private tickActiveSceneWorld(rawDt: number): void {
    const session = this.getActiveSceneSession();
    if (!session) return;

    if (session.playState === 'edit' || !session.pieWorld) {
      session.editWorld.step(rawDt);
      this.renderEditWorld(session.editWorld);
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

    if (session.piePlayer && !session.piePlayer.isDisposed && pieWorld.physics) {
      // PIE with a player renders through the spring-arm camera, so camera-facing VFX
      // (billboards / camera trails) must orient to that camera instead of `activeCamera`.
      pieWorld.vfxCamera = this.springArm.camera;
      this.debugDraw.clear();
      this.pieTriggerEventsScratch.length = 0;

      if (simDt > 0) {
        pieWorld.prePhysicsStep(simDt);
      }

      this.stepPlayerRuntimeWithCamera(
        session.piePlayer,
        simDt,
        rawDt,
        this.pieTriggerEventsScratch,
        false,
      );

      pieWorld.postPhysicsStep(simDt, this.pieTriggerEventsScratch);
      this.debugDraw.flush();

      this.lfpPipeline.render(
        pieWorld.scene,
        this.springArm.camera,
        this.debugDraw.lineSegments,
      );
    } else {
      pieWorld.vfxCamera = null;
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
      this.previewScene.setPreviewVfxDoc(null);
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
      this.previewScene.setPreviewVfxDoc(null);
      this.previewScene.clearMultiPreview();
    }
  }

  public setPreviewVfxDoc(
    doc: VfxDocument | null,
    options?: {
      seed?: number;
      loop?: boolean;
      speed?: number;
      paused?: boolean;
      showGround?: boolean;
      showSilhouette?: boolean;
      preserveTime?: boolean;
    },
  ): void {
    this.previewScene.setPreviewVfxDoc(doc, options);
  }

  public setVfxPreviewOptions(options: {
    showGround?: boolean;
    showSilhouette?: boolean;
    loop?: boolean;
    speed?: number;
    seed?: number;
    paused?: boolean;
  }): void {
    this.previewScene.setVfxPreviewOptions(options);
  }

  public seekVfxPreview(time: number, pausePlayback = true): void {
    this.previewScene.seekVfxPreview(time, pausePlayback);
  }

  public restartVfxPreview(): void {
    this.previewScene.restartVfxPreview();
  }

  public stepVfxPreview(dt = 1 / 60): void {
    this.previewScene.stepVfxPreview(dt);
  }

  public setVfxPreviewParam(name: string, value: unknown): void {
    this.previewScene.setVfxPreviewParam(name, value);
  }

  public getVfxPreviewState() {
    return this.previewScene.getVfxPreviewState();
  }

  /**
   * Renders a deterministic 2x2 contact sheet of a `.dvfx.json` asset at 4 timestamps
   * through `LFPStylePipeline` (HDR + Karis Bloom + Depth Resolve) for AI visual self-inspection.
   */
  public async captureVfxContactSheet(options: {
    assetPath: string;
    times?: number[];
    cameraDistance?: number;
    pitchDeg?: number;
    yawDeg?: number;
    showGround?: boolean;
    showSilhouette?: boolean;
    seed?: number;
    params?: Record<string, unknown>;
  }): Promise<{ mimeType: string; base64: string; timestamps: number[]; duration: number }> {
    const cached = await dojoVfxAssetCache.get(options.assetPath);
    const doc = cached.doc;
    const duration = Math.max(0.05, doc.duration);
    const leavesTrail = doc.layers.some(
      (layer) => layer.kind === 'particles' && Number(layer.spawn?.spacing ?? 0) > 0,
    );
    const normTimes =
      Array.isArray(options.times) && options.times.length === 4
        ? options.times
        : leavesTrail
          ? [0.12, 0.26, 0.4, 0.52]
          : [0.08, 0.28, 0.55, 0.85].map((f) => Number((f * duration).toFixed(3)));

    const prevCam = this.previewScene.getCameraState();
    const prevWasVfx = this.previewScene.isInVfxPreviewMode();

    const cellW = 512;
    const cellH = 384;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = cellW * 2;
    outCanvas.height = cellH * 2;
    const ctx2d = outCanvas.getContext('2d');
    if (!ctx2d) {
      throw new Error('Could not create 2D canvas context for VFX contact sheet');
    }
    ctx2d.fillStyle = '#0e1118';
    ctx2d.fillRect(0, 0, outCanvas.width, outCanvas.height);

    try {
      this.previewScene.setPreviewVfxDoc(doc, {
        seed: options.seed ?? 1337,
        loop: false,
        paused: true,
        showGround: options.showGround ?? true,
        showSilhouette: options.showSilhouette ?? false,
      });
      if (options.params) {
        for (const [k, v] of Object.entries(options.params)) {
          this.previewScene.setVfxPreviewParam(k, v);
        }
      }
      this.previewScene.setCameraState({
        yaw: ((options.yawDeg ?? (leavesTrail ? 40 : 32)) * Math.PI) / 180,
        pitch: ((options.pitchDeg ?? (leavesTrail ? 82 : 20)) * Math.PI) / 180,
        distance: options.cameraDistance ?? (leavesTrail ? 5.2 : 3.6),
        target: leavesTrail ? [0.95, 0.35, 1.35] : [0, 0.9, 0],
      });

      const positions: Array<[number, number]> = [
        [0, 0],
        [cellW, 0],
        [0, cellH],
        [cellW, cellH],
      ];

      for (let i = 0; i < 4; i++) {
        const t = Math.max(0, normTimes[i]);
        this.previewScene.seekVfxPreview(t, true);
        this.lfpPipeline.render(
          this.previewScene.scene,
          this.previewScene.camera,
          this.previewScene.debugDraw.lineSegments,
        );
        const [ox, oy] = positions[i];
        ctx2d.drawImage(this.renderer.domElement, ox, oy, cellW, cellH);

        // Timestamp pill overlay
        ctx2d.fillStyle = 'rgba(10, 13, 20, 0.78)';
        ctx2d.fillRect(ox + 10, oy + 10, 146, 26);
        ctx2d.strokeStyle = 'rgba(255, 255, 255, 0.16)';
        ctx2d.strokeRect(ox + 10, oy + 10, 146, 26);
        ctx2d.fillStyle = '#f3f6fc';
        ctx2d.font = '600 13px monospace';
        ctx2d.fillText(
          `#${i + 1}  t = ${t.toFixed(3)}s`,
          ox + 18,
          oy + 27,
        );
      }

      // Grid divider lines
      ctx2d.strokeStyle = 'rgba(255, 255, 255, 0.18)';
      ctx2d.lineWidth = 2;
      ctx2d.beginPath();
      ctx2d.moveTo(cellW, 0);
      ctx2d.lineTo(cellW, cellH * 2);
      ctx2d.moveTo(0, cellH);
      ctx2d.lineTo(cellW * 2, cellH);
      ctx2d.stroke();
    } finally {
      if (!prevWasVfx) {
        this.previewScene.setPreviewVfxDoc(null);
      }
      this.previewScene.setCameraState(prevCam);
    }

    const dataUrl = outCanvas.toDataURL('image/png');
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    return {
      mimeType: 'image/png',
      base64,
      timestamps: normTimes,
      duration,
    };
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

  private getNavigableEditorWorld(): DojoWorld | null {
    if (!this.isInSceneWorldMode()) return null;
    const session = this.getActiveSceneSession();
    if (session?.playState === 'edit' && !session.viewportTools.isDragging()) {
      return session.editWorld;
    }
    return null;
  }

  public orbitEditorCamera(dx: number, dy: number): void {
    const camera = this.isInPreviewMode() ? this.previewScene : this.getNavigableEditorWorld()?.editorCamera;
    camera?.orbitByPixels(dx, dy);
  }

  public panDollyEditorCamera(dx: number, dy: number, factor: number, viewportHeight: number): void {
    const world = this.getNavigableEditorWorld();
    const preview = this.isInPreviewMode() ? this.previewScene : null;
    const camera = world?.editorCamera ?? preview;
    if (!camera) return;
    if (factor !== 1) camera.dollyByFactor(factor);
    if (dx || dy) {
      camera.panByPixels(dx, dy, viewportHeight);
      (world ?? preview)?.projectOrbitPivotToSurface();
    }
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
    return (
      this.getAnyLivePlayerRuntime()?.skeleton ??
      this.previewScene.getCharacterAsset()?.skeleton ??
      null
    );
  }

  private readonly _projCamFwd = new THREE.Vector3();
  private readonly _projCamRight = new THREE.Vector3();
  private readonly _projOrigin = new THREE.Vector3();
  private readonly _projCard = new THREE.Vector3();

  /**
   * Projects a shoulder anchor and side-offset card anchor for the active playable
   * character (PIE or Legacy Playground) into viewport CSS pixel coordinates (zero allocations).
   */
  public projectCharacterChooserAnchor(
    out: CharacterScreenAnchor,
    sideOffsetMeters = 0.72,
    heightMeters = 1.42,
  ): boolean {
    const runtime = this.getActivePlayerRuntime();
    if (
      !this.isPlayerControlActive() ||
      !runtime ||
      runtime.isDisposed ||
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
    const pos = runtime.characterController.position;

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
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.isCrouching = crouching;
    this.rebuildAndNotifySnapshot();
  }

  public getCrouching(): boolean {
    return this.getActivePlayerRuntime()?.isCrouching ?? false;
  }

  /**
   * Queues a jump from an external input source (on-screen button, gamepad, ...).
   * Mirrors the Space-key path: the jump is consumed on the next simulated frame.
   */
  public requestJump(): void {
    this.getActivePlayerRuntime()?.requestJump();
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

  private getEffectiveRotationMode(
    runtime: PlayerSimulationRuntime | null = this.getActivePlayerRuntime(),
  ): CharacterRotationMode {
    if (this.rmbTargetLockHeld) return 'strafe';
    return runtime?.rotationMode ?? 'orient_to_movement';
  }

  private syncPointerLockScreenMessage(): void {
    const key = 'viewport_pointer_lock';
    if (!this.springArm.isPointerLocked || !this.isPlayerControlActive()) {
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
    const runtime = this.getActivePlayerRuntime();
    if (!runtime || runtime.rotationMode === mode) return;
    runtime.rotationMode = mode;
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
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    this.setRotationMode(
      runtime.rotationMode === 'strafe' ? 'orient_to_movement' : 'strafe',
    );
  }

  /**
   * Loads either a single PoseSearchDatabase (`.dmm.json`) OR a multi-bucket
   * PoseSearchChooser (`.dchooser.json`) with automatic NormalizationSet MAD sharing.
   */
  public async loadMotionMatchingSource(assetPath: string): Promise<void> {
    return this.loadMotionMatchingDatabase(assetPath);
  }

  public async loadMotionMatchingDatabase(
    dbPath: string,
    options: { bypassCache?: boolean } = {},
  ): Promise<void> {
    if (options.bypassCache && dbPath) {
      dojoMotionAssetCache.invalidateSource(dbPath);
    }
    const runtime = this.getAnyLivePlayerRuntime();
    if (!runtime || runtime.isDisposed || this.isDisposed) return;
    return this.loadMotionMatchingForRuntime(runtime, dbPath, options);
  }

  private async loadMotionMatchingForRuntime(
    runtime: PlayerSimulationRuntime,
    dbPath: string,
    options: { bypassCache?: boolean } = {},
  ): Promise<void> {
    if (this.isDisposed || runtime.isDisposed) return;

    const seq = ++runtime.motionDbLoadSeq;
    const prevAbort = this.motionLoadAbortByRuntime.get(runtime);
    if (prevAbort) {
      prevAbort.abort();
      this.motionLoadAbortByRuntime.delete(runtime);
    }
    runtime.activeMotionDbPath = dbPath;

    if (!dbPath) {
      runtime.motionDbLoading = false;
      this.screenMessages.remove('mm_loading');
      this.screenMessages.remove('mm_error');
      runtime.motionMatcher.setIndex(null, '');
      this.rebuildAndNotifySnapshot();
      return;
    }

    // Read-only compiled cache hit -> instant 0ms attachment onto fresh MotionMatchingController
    if (!options.bypassCache) {
      const cached = dojoMotionAssetCache.get(dbPath, runtime.skeleton);
      if (cached) {
        runtime.motionDbLoading = false;
        this.screenMessages.remove('mm_loading');
        this.screenMessages.remove('mm_error');
        runtime.attachMotionMatchingBundle(cached);
        this.rebuildAndNotifySnapshot();
        return;
      }
    }

    const loadAbort = new AbortController();
    this.motionLoadAbortByRuntime.set(runtime, loadAbort);
    const onParentAbort = () => loadAbort.abort();
    this.disposeAbortController.signal.addEventListener(
      'abort',
      onParentAbort,
      { once: true },
    );
    runtime.abortController.signal.addEventListener('abort', onParentAbort, {
      once: true,
    });

    runtime.motionDbLoading = true;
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
        runtime.skeleton,
        (p: MotionLoadProgress) => {
          if (
            this.isDisposed ||
            runtime.isDisposed ||
            seq !== runtime.motionDbLoadSeq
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

          const pct = Math.round(
            Math.max(0, Math.min(1, p.phaseProgress)) * 100,
          );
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
        runtime.isDisposed ||
        seq !== runtime.motionDbLoadSeq
      ) {
        return;
      }
      if (bundle.totalPoses <= 0 || bundle.indicesByPath.size === 0) {
        throw new Error(
          `No valid poses indexed for "${mmLabel}" (failed DBs: ${bundle.failedDbCount}, failed clips: ${bundle.failedAnimCount}/${bundle.expectedAnimCount})`,
        );
      }

      // Freeze & publish to read-only cache so subsequent PIE runs attach in 0ms
      const frozenBundle = dojoMotionAssetCache.set(
        dbPath,
        runtime.skeleton,
        bundle,
      );

      runtime.motionDbLoading = false;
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

      runtime.attachMotionMatchingBundle(frozenBundle);
      this.rebuildAndNotifySnapshot();
    } catch (err) {
      if (
        this.isDisposed ||
        runtime.isDisposed ||
        seq !== runtime.motionDbLoadSeq ||
        isAbortError(err)
      ) {
        return;
      }
      runtime.motionDbLoading = false;
      this.screenMessages.remove('mm_loading');
      this.rebuildAndNotifySnapshot();
      throw err;
    } finally {
      this.disposeAbortController.signal.removeEventListener(
        'abort',
        onParentAbort,
      );
      runtime.abortController.signal.removeEventListener(
        'abort',
        onParentAbort,
      );
      if (this.motionLoadAbortByRuntime.get(runtime) === loadAbort) {
        this.motionLoadAbortByRuntime.delete(runtime);
      }
    }
  }

  public setMotionMatchingOverrides(
    patch: Partial<MotionMatchingRuntimeOverrides>,
  ): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.setMotionMatchingOverrides(patch);
    this.rebuildAndNotifySnapshot();
  }

  public resetMotionMatching(): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.resetMotionMatching();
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
    const runtime = this.getAnyLivePlayerRuntime();
    if (!runtime || runtime.isDisposed) return;
    runtime.animPlayer.mode = mode;
    runtime.resetMotionMatching();
    if (
      mode === 'motion_matching' &&
      !runtime.motionMatcher.getIndex() &&
      !runtime.motionDbLoading &&
      runtime.activeMotionDbPath
    ) {
      void this.loadMotionMatchingForRuntime(
        runtime,
        runtime.activeMotionDbPath,
      ).catch(() => {});
    }
    this.rebuildAndNotifySnapshot();
  }

  public setManualClip(clipName: string): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.animPlayer.setManualOverrideClip(null);
    runtime.animPlayer.showBindPose = false;
    runtime.animPlayer.manualClipName = clipName;
    runtime.animPlayer.seekManualClip(0);
    this.rebuildAndNotifySnapshot();
  }

  public seekManualClip(time: number): void {
    if (this.isInPreviewMode()) {
      this.previewScene.seek(time);
      this.rebuildAndNotifySnapshot();
      return;
    }
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.animPlayer.seekManualClip(time);
    if (this.paused) {
      runtime.animPlayer.update(0, runtime.currentPose);
      runtime.currentPose.computeComponentSpace(runtime.skeleton);
      if (runtime.characterAsset) {
        for (const sm of runtime.characterAsset.skinnedMeshes) {
          runtime.currentPose.applyToSkinnedMesh(sm, runtime.skeleton);
        }
      }
    }
    this.rebuildAndNotifySnapshot();
  }

  public setExtractRootMotion(enabled: boolean): void {
    if (this.isInPreviewMode()) {
      this.previewScene.extractRootMotion = enabled;
      if (!enabled) this.previewScene.resetTransform();
      this.previewScene.evaluateImmediate();
    } else {
      const runtime = this.getActivePlayerRuntime();
      if (runtime) {
        runtime.animPlayer.extractRootMotion = enabled;
      }
    }
    this.rebuildAndNotifySnapshot();
  }

  public setLockInPlaceWhenNoExtract(enabled: boolean): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.animPlayer.lockInPlaceWhenNoExtract = enabled;
    this.rebuildAndNotifySnapshot();
  }

  public setEnableFootIK(enabled: boolean): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.enableFootIK = enabled;
    this.rebuildAndNotifySnapshot();
  }

  public setEnableFootLock(enabled: boolean): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.setEnableFootLock(enabled);
    this.rebuildAndNotifySnapshot();
  }

  public setFootLockParams(patch: Partial<FootLockNodeParams>): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.setFootLockParams(patch);
    this.rebuildAndNotifySnapshot();
  }

  public getActiveAnimBlueprintPath(): string {
    return (
      this.getAnyLivePlayerRuntime()?.activeBlueprintPath ??
      DEFAULT_ANIM_BLUEPRINT_PATH
    );
  }

  public applyAnimBlueprintDoc(
    doc: AnimBlueprintDoc,
    assetPath?: string,
    syncMotionSource = true,
  ): void {
    if (assetPath) {
      const norm = assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
      this.blueprintDocCache.set(norm, structuredClone(doc));
    }

    const runtime = this.getAnyLivePlayerRuntime();
    if (runtime && !runtime.isDisposed) {
      const nextMotionSource = runtime.applyAnimBlueprintDoc(doc, assetPath);
      if (
        syncMotionSource &&
        nextMotionSource &&
        nextMotionSource !== runtime.activeMotionDbPath
      ) {
        void this.loadMotionMatchingForRuntime(
          runtime,
          nextMotionSource,
        ).catch(() => {});
      }
    }

    this.rebuildAndNotifySnapshot();
  }

  public async loadAnimBlueprint(
    assetPath: string,
    syncMotionSource = true,
  ): Promise<void> {
    const runtime = this.getAnyLivePlayerRuntime();
    const seq = runtime ? ++runtime.blueprintLoadSeq : 0;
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
    if (this.isDisposed) return;
    if (runtime && (runtime.isDisposed || seq !== runtime.blueprintLoadSeq)) {
      return;
    }
    this.applyAnimBlueprintDoc(doc, assetPath, syncMotionSource);
  }

  public triggerAttackMontage(): void {
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    if (runtime.animPlayer.attackClipName) {
      runtime.animPlayer.mode = 'locomotion';
      runtime.animPlayer.triggerMontage(runtime.animPlayer.attackClipName);
    }
  }

  public resetCharacterPosition(): void {
    if (this.isInPreviewMode()) {
      this.previewScene.resetTransform();
      this.rebuildAndNotifySnapshot();
      return;
    }
    const runtime = this.getActivePlayerRuntime();
    if (!runtime) return;
    runtime.resetPosition();
    this.springArm.snapToTarget(runtime.characterController.position, {
      yaw: Math.PI,
      pitch: 0.34,
      targetArmLength: this.springArm.targetArmLength,
      pivotOffsetY: this.springArm.pivotOffset.y,
    });
    this.rebuildAndNotifySnapshot();
  }

  public setDebugFlags(partial: Partial<DebugFlags>): void {
    this.debugFlags = { ...this.debugFlags, ...partial };
    this.legacyPlayerRuntime?.setMeshVisible(this.debugFlags.showMesh);
    for (const s of this.sceneSessions.values()) {
      s.piePlayer?.setMeshVisible(this.debugFlags.showMesh);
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
      await this.mountLegacyPlaygroundCharacter(characterAsset);
      this.resetCharacterPosition();
    } else if (extraClips.length > 0) {
      const runtime = this.getActivePlayerRuntime();
      if (runtime) {
        for (const c of extraClips) {
          runtime.animPlayer.addClip(c);
        }
        runtime.animPlayer.autoBindStandardClips();
      }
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

    let asset: DojoCharacterAsset;
    try {
      asset = await this.loadCharacterAssetWithProgress(
        modelPath,
        modelAbort.signal,
      );
    } catch (err) {
      if (
        this.isDisposed ||
        seq !== this.playgroundModelLoadSeq ||
        isAbortError(err)
      ) {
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
        this.rebuildAndNotifySnapshot();
      }
    }
    if (this.isDisposed || seq !== this.playgroundModelLoadSeq) {
      disposeCharacterAsset(asset);
      return;
    }
    await this.mountLegacyPlaygroundCharacter(asset);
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
    void this.mountLegacyPlaygroundCharacter(procedural).then(() => {
      this.resetCharacterPosition();
    });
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
    const runtime = this.getActivePlayerRuntime();
    const next = this.buildSnapshot(Boolean(runtime && !runtime.isDisposed));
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
        rotationMode: this.getEffectiveRotationMode(null),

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

    const runtime = this.getActivePlayerRuntime();
    if (!ready || !runtime || runtime.isDisposed) {
      return {
        ready: Boolean(activeWorld),
        workspaceMode: this.workspaceMode,
        playState: snapPlayState,
        activeSceneSessionId: this.activeSceneSessionId,
        activeWorldEntityCount: snapEntityCount,
        pieElapsedTime: snapPieTime,
        fps: this.currentFps,
        frameTimeMs: this.reportedFrameMs,
        paused: this.paused,
        timeScale: this.timeScale,
        assetName: activeWorld?.getSourceDoc()?.name ?? 'Scene',
        boneCount: 0,
        bones: EMPTY_BONES,
        clips: EMPTY_CLIPS,
        meshSummaries: EMPTY_MESHES,
        materialNames: EMPTY_STRINGS,
        highlightedBoneName: null,
        animMode: 'motion_matching',
        activeStateLabel: snapPlayState === 'edit' ? 'Edit Mode' : '-',
        manualClipName: '',
        currentTime: 0,
        duration: 1,
        normalizedTime: 0,
        activeSampleRate: 60,
        locomotionParam: 0,
        extractRootMotion: true,
        lockInPlaceWhenNoExtract: false,
        enableFootIK: true,
        enableFootLock: true,
        rotationMode: this.getEffectiveRotationMode(null),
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
        lfpStyle: activeWorld ? activeWorld.lfpSettings : this.playgroundLfpSettings,
        lightningEnabled: this.lightningEnabled,
        lightningIntensity: this.lightningIntensity,
        motionMatching: EMPTY_MM_SNAPSHOT,
        animBlueprint: EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
        screenMessages: this.screenMessages.getSnapshot(),
      };
    }

    const rawMmSnap = runtime.motionMatcher.getDebugSnapshot(
      runtime.animPlayer.mode === 'motion_matching',
    );
    const mmSnap =
      !rawMmSnap.databasePath &&
      runtime.motionDbLoading &&
      runtime.activeMotionDbPath
        ? {
            ...rawMmSnap,
            databasePath: runtime.activeMotionDbPath,
            databaseName: 'Loading...',
          }
        : rawMmSnap;
    const summary =
      runtime.animPlayer.mode === 'motion_matching'
        ? {
            activeLabel: mmSnap.active
              ? `MM: ${mmSnap.currentClipName} (#${mmSnap.currentPoseIdx})`
              : runtime.motionDbLoading
                ? 'Motion Matching (Loading...)'
                : 'Motion Matching (No DB)',
            normalizedTime: 0,
            duration: 1,
            currentTime: mmSnap.currentTime,
          }
        : runtime.animPlayer.getActiveSummary();
    const pos = runtime.characterController.position;
    const vel = runtime.characterController.velocity;
    const speedH = Math.hypot(vel.x, vel.z);
    const activeManual = runtime.animPlayer.getActiveManualClip();
    const matchReport = activeManual
      ? activeManual.getSkeletonMatchReport(runtime.skeleton)
      : null;
    const charAsset = runtime.characterAsset;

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

      assetName: charAsset?.name ?? 'Character',
      assetPath: charAsset?.assetPath,
      boneCount: runtime.skeleton.boneCount,
      bones: this.getCachedBonesSummary(runtime.skeleton),
      clips: this.getCachedClipsSummary(runtime.animPlayer.clips.values()),
      modelMeta: charAsset?.meta,
      meshSummaries: charAsset?.meshSummaries ?? EMPTY_MESHES,
      materialNames: charAsset?.materialNames ?? EMPTY_STRINGS,
      highlightedBoneName: null,

      animMode: runtime.animPlayer.mode,
      activeStateLabel: summary.activeLabel,
      manualClipName: runtime.animPlayer.manualClipName,
      currentTime: summary.currentTime,
      duration: summary.duration,
      normalizedTime: summary.normalizedTime,
      activeSampleRate: activeManual?.sampleRate ?? 60,
      locomotionParam: runtime.animPlayer.locomotionParam,

      extractRootMotion: runtime.animPlayer.extractRootMotion,
      lockInPlaceWhenNoExtract: runtime.animPlayer.lockInPlaceWhenNoExtract,
      enableFootIK: runtime.enableFootIK,
      enableFootLock: runtime.enableFootLock,
      rotationMode: this.getEffectiveRotationMode(runtime),

      isGrounded: runtime.characterController.isGrounded,
      position: this.reuseVec3Tuple(
        prev?.position,
        Number(pos.x.toFixed(2)),
        Number(pos.y.toFixed(2)),
        Number(pos.z.toFixed(2)),
      ),
      speedHorizontal: Number(speedH.toFixed(2)),
      lastRootMotionDelta:
        prev && tuplesEqual3(prev.lastRootMotionDelta, runtime.lastRMDelta)
          ? prev.lastRootMotionDelta
          : runtime.lastRMDelta,
      lastRootMotionSpeed: Number(runtime.lastRMSpeed.toFixed(2)),

      activeClipMatchReport: matchReport,
      activeNotifyStates: this.reuseNotifyStates(
        prev?.activeNotifyStates,
        runtime.notifyRunner.getActiveStates(),
      ),
      recentNotifyLogs: this.reuseNotifyLogs(
        prev?.recentNotifyLogs,
        runtime.notifyRunner.getRecentLogs(),
      ),
      curveValues: this.reuseCurveValues(
        prev?.curveValues,
        runtime.lastCurveValues,
      ),

      debugFlags: this.debugFlags,
      lfpStyle: activeWorld ? activeWorld.lfpSettings : this.playgroundLfpSettings,
      lightningEnabled: this.lightningEnabled,
      lightningIntensity: this.lightningIntensity,
      motionMatching: mmSnap,
      animBlueprint: this.reuseAnimBlueprintSnapshot(
        prev?.animBlueprint,
        runtime.animPipeline.getDebugSnapshot(runtime.animEvalCtx),
      ),
      screenMessages: this.screenMessages.getSnapshot(),
    };
  }
}
