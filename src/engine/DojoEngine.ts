import * as THREE from 'three';
import { PhysicsWorld } from './physics/PhysicsWorld';
import { CharacterController } from './physics/CharacterController';
import { SpringArmCamera } from './camera/SpringArmCamera';
import { DebugDraw } from './debug/DebugDraw';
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
import { solveTwoBoneIK } from './anim/IK';
import { BoneRetargetingMode, DojoSkeleton } from './anim/Skeleton';
import {
  AssetPreviewScene,
  PreviewCustomDebugOverlay,
} from './preview/AssetPreviewScene';
import { dojoAssetManager } from './assets/DojoAssetManager';
import {
  MotionMatchingController,
  MotionMatchingDebugSnapshot,
  MotionMatchingRuntimeOverrides,
  drawFeatureVectorDebug,
  drawTransformTrajectoryDebug,
} from './motionmatching';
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
  LightningSystem,
  LightningArc,
  LightningArcOptions,
  createDojoLightningShowcase,
} from './vfx/LightningEffect';

export type WorkspaceMode =
  | 'playground'
  | 'model_editor'
  | 'anim_editor'
  | 'schema_editor'
  | 'motion_db_editor';

export interface DebugFlags {
  showMesh: boolean;
  showSkeleton: boolean;
  showJointAxes: boolean;
  showSockets: boolean;
  showCapsule: boolean;
  showRootMotionTrail: boolean;
  showIKRays: boolean;
  showMMTrajectory: boolean;
  showMMPoseFeatures: boolean;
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
}

export const EMPTY_MM_SNAPSHOT: MotionMatchingDebugSnapshot = {
  active: false,
  databasePath: '',
  databaseName: 'No Database',
  schemaPath: '',
  schemaName: '-',
  searchMode: 'pca_kdtree',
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

const _camForward = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _moveInput = new THREE.Vector3();
const _charWorldMat = new THREE.Matrix4();
const _invCharWorldMat = new THREE.Matrix4();
const _invCharQuat = new THREE.Quaternion();
const _rayOrigin = new THREE.Vector3();
const _downDir = new THREE.Vector3(0, -1, 0);
const _footCompPos = new THREE.Vector3();
const _footWorldPos = new THREE.Vector3();
const _targetWorldPos = new THREE.Vector3();
const _targetCompPos = new THREE.Vector3();
const _normalComp = new THREE.Vector3();
const _poleForwardComp = new THREE.Vector3(0, 0.15, 1).normalize();
const _pelvisPos = new THREE.Vector3();
const _normalTip = new THREE.Vector3();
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

interface LimbChainIndices {
  thighL: number;
  calfL: number;
  footL: number;
  thighR: number;
  calfR: number;
  footR: number;
}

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
  private readonly localPointLights: THREE.PointLight[] = [];

  // World 2: Isolated Studio Asset Preview Scene (for Model & Animation Editors)
  private readonly previewScene: AssetPreviewScene;

  private readonly assetLoader = new DojoAssetLoader();
  private readonly lfpUniforms: LFPStyleSharedUniforms;
  private readonly lfpPipeline: LFPStylePipeline;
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
  private activeMotionDbPath = 'motion/PSD_Locomotion.dmm.json';
  private workspaceMode: WorkspaceMode = 'playground';
  private soleHeight = 0.075;
  private lastCurveValues: Record<string, number> = {};

  private ikIndices: LimbChainIndices = {
    thighL: -1,
    calfL: -1,
    footL: -1,
    thighR: -1,
    calfR: -1,
    footR: -1,
  };

  // Simulation controls (Playground)
  private isDisposed = false;
  private rafId = 0;
  private lastTimestamp = 0;
  private paused = false;
  private pendingStepFrames = 0;
  private timeScale = 1.0;
  private enableFootIK = true;
  private smoothedPelvisOffsetY = 0;
  private smoothedFootOffsetL = 0;
  private smoothedFootOffsetR = 0;

  public debugFlags: DebugFlags = {
    showMesh: true,
    showSkeleton: false,
    showJointAxes: false,
    showSockets: true,
    showCapsule: false,
    showRootMotionTrail: true,
    showIKRays: false,
    showMMTrajectory: true,
    showMMPoseFeatures: true,
  };

  // Input state (Playground)
  private readonly keysDown = new Set<string>();
  private jumpQueued = false;
  private attackQueued = false;

  // Root Motion trail history (Playground)
  private readonly trailPoints: THREE.Vector3[] = [];
  private readonly maxTrailPoints = 140;
  private trailSampleTimer = 0;

  // Telemetry & React external-store subscription
  private fpsAccumulator = 0;
  private fpsFrames = 0;
  private currentFps = 60;
  private lastFrameMs = 0;
  private lastRMDelta: [number, number, number] = [0, 0, 0];
  private lastRMSpeed = 0;
  private uiNotifyTimer = 0;
  private snapshotCache!: EngineSnapshot;
  private readonly listeners = new Set<() => void>();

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
    this.renderer.toneMappingExposure = 1.05;

    this.scene.background = new THREE.Color(DOJO_PALETTE.gray900);
    this.scene.fog = new THREE.FogExp2(DOJO_PALETTE.gray900, 0.017);

    this.setupLighting();

    const aspect = initW / initH;
    this.springArm = new SpringArmCamera(aspect, this.renderer.domElement);

    this.scene.add(this.characterRootGroup);

    this.lfpUniforms = createLFPStyleSharedUniforms(this.playgroundLfpSettings);
    this.lfpPipeline = new LFPStylePipeline(
      this.renderer,
      this.debugDraw.lineSegments,
      this.playgroundLfpSettings,
    );

    // Create completely isolated Studio Preview Scene for Asset Editors
    this.previewScene = new AssetPreviewScene(
      aspect,
      this.renderer.domElement,
      this.lfpUniforms,
      () => this.rebuildAndNotifySnapshot(),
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
    this.lfpPipeline.resize();
  }

  public async init(): Promise<void> {
    this.physics = await PhysicsWorld.create();
    if (this.isDisposed) return;

    applyLFPStyleToHierarchy(this.physics.gymGroup, this.lfpUniforms, {
      isCharacter: false,
    });
    this.scene.add(this.physics.gymGroup);
    this.characterController = new CharacterController(this.physics);

    const showcase = createDojoLightningShowcase(this.lightning);
    this.lightningPylonGroup = showcase.pylonGroup;
    applyLFPStyleToHierarchy(showcase.pylonGroup, this.lfpUniforms, {
      isCharacter: false,
    });
    this.scene.add(showcase.pylonGroup);
    this.scene.add(this.lightning.group);
    this.lightning.setFogDensity(0.017);
    this.localPointLights.push(...this.lightning.getPointLights());

    const procedural = createProceduralMannequin();
    this.mountPlaygroundCharacter(procedural);

    // Preload default Motion Matching Database if present under assets/
    void this.loadMotionMatchingDatabase(this.activeMotionDbPath).catch(() => {
      // Optional default database may not exist yet
    });

    this.rebuildAndNotifySnapshot();
    this.lastTimestamp = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  private setupLighting(): void {
    const hemi = new THREE.HemisphereLight(0xf4f4f6, 0x202025, 0.72);
    hemi.position.set(0, 20, 0);
    this.scene.add(hemi);

    const dirLight = new THREE.DirectionalLight(0xfafafa, 2.45);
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

    this.localPointLights.push(orangeDummyLight, blueDeckLight);
  }

  private isInPreviewMode(): boolean {
    return this.workspaceMode !== 'playground';
  }

  private syncActiveLfpUniforms(): void {
    const active = this.isInPreviewMode()
      ? this.previewLfpSettings
      : this.playgroundLfpSettings;
    syncLFPStyleSharedUniforms(this.lfpUniforms, active);
    this.lfpPipeline.applySettings(active);
  }

  private mountPlaygroundCharacter(asset: DojoCharacterAsset): void {
    const prevAsset = this.currentAsset;
    this.characterRootGroup.clear();
    if (prevAsset && prevAsset !== asset) {
      disposeCharacterAsset(prevAsset);
    }

    this.currentAsset = asset;
    applyLFPStyleToHierarchy(asset.rootObject, this.lfpUniforms, {
      isCharacter: true,
      normalizeRoughnessToLFP: true,
    });
    this.characterRootGroup.add(asset.rootObject);
    asset.rootObject.visible = this.debugFlags.showMesh;

    this.notifyRunner.reset(this.notifyCallbacks, true);
    this.animPlayer = new AnimPlayer(asset.skeleton, asset.clips);
    const prevOverrides = this.motionMatcher?.overrides;
    this.motionMatcher = new MotionMatchingController(asset.skeleton);
    if (prevOverrides) {
      this.motionMatcher.setOverrides(prevOverrides);
    }
    this.currentPose = new Pose(asset.skeleton.boneCount);
    this.currentPose.resetToBindPose(asset.skeleton);
    this.currentPose.computeComponentSpace(asset.skeleton);
    this.currentPose.applyToSkinnedMesh(asset.primaryMesh, asset.skeleton);

    if (this.activeMotionDbPath) {
      void this.loadMotionMatchingDatabase(this.activeMotionDbPath).catch(() => {
        // Ignore if database cannot be built for this character
      });
    }

    this.soleHeight = asset.meta?.ik.soleHeight ?? 0.075;
    this.resolveIKBoneIndices(asset.meta);
    this.smoothedPelvisOffsetY = 0;
    this.smoothedFootOffsetL = 0;
    this.smoothedFootOffsetR = 0;
  }

  private resolveIKBoneIndices(meta?: DojoModelMeta): void {
    const skel = this.currentAsset.skeleton;
    const find = (explicit: string | undefined, candidates: string[]) => {
      if (explicit) {
        const idx = skel.findBoneIndex(explicit);
        if (idx >= 0) return idx;
      }
      for (const c of candidates) {
        const exact = skel.findBoneIndex(c);
        if (exact >= 0) return exact;
      }
      for (const b of skel.bones) {
        const low = b.name.toLowerCase();
        if (candidates.some((c) => low.endsWith(c))) return b.index;
      }
      return -1;
    };

    this.ikIndices = {
      thighL: find(meta?.ik.leftLeg.upper, ['thigh_l', 'upleg_l', 'leftupleg']),
      calfL: find(meta?.ik.leftLeg.mid, ['calf_l', 'leg_l', 'leftleg']),
      footL: find(meta?.ik.leftLeg.end, ['foot_l', 'ankle_l', 'leftfoot']),
      thighR: find(meta?.ik.rightLeg.upper, ['thigh_r', 'upleg_r', 'rightupleg']),
      calfR: find(meta?.ik.rightLeg.mid, ['calf_r', 'leg_r', 'rightleg']),
      footR: find(meta?.ik.rightLeg.end, ['foot_r', 'ankle_r', 'rightfoot']),
    };
  }

  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey) {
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

    if (this.workspaceMode === 'playground') {
      this.keysDown.add(code);
      if (code === 'Space') {
        e.preventDefault();
        this.jumpQueued = true;
      } else if (code === 'KeyF' || code === 'KeyJ') {
        this.attackQueued = true;
      } else if (code === 'KeyP') {
        this.togglePause();
      } else if (code === 'BracketRight' && this.paused) {
        this.stepSingleFrame();
      }
    } else {
      if (code === 'KeyF') {
        e.preventDefault();
        this.resetPreviewCamera();
      } else if (this.workspaceMode === 'anim_editor') {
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
  };

  private readonly onResize = () => {
    if (!this.hostContainer) return;
    this.resizeToContainer(this.hostContainer);
  };

  private readonly onCanvasClick = (e: MouseEvent) => {
    if (
      this.workspaceMode === 'playground' &&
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
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('resize', this.onResize);
    this.renderer.domElement.removeEventListener(
      'mousedown',
      this.onCanvasClick,
    );
    disposeCharacterAsset(this.currentAsset);
    this.previewScene.dispose();
    this.springArm.dispose();
    this.lightning.dispose();
    this.lfpPipeline.dispose();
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

    this.fpsAccumulator += rawDt;
    this.fpsFrames += 1;
    if (this.fpsAccumulator >= 0.4) {
      this.currentFps = Math.round(this.fpsFrames / this.fpsAccumulator);
      this.fpsAccumulator = 0;
      this.fpsFrames = 0;
    }

    if (this.isInPreviewMode()) {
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
        this.previewScene.mainDirLight,
        this.previewScene.localPointLights,
        this.previewScene.debugDraw.lineSegments,
      );
    } else {
      // Playground Game World loop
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
      this.lfpPipeline.render(
        this.scene,
        this.springArm.camera,
        this.mainDirLight,
        this.localPointLights,
        this.debugDraw.lineSegments,
      );
    }

    this.lastFrameMs = performance.now() - frameStart;
    this.uiNotifyTimer += rawDt;
    const notifyInterval = this.workspaceMode === 'anim_editor' ? 0.016 : 0.05;
    if (this.uiNotifyTimer >= notifyInterval) {
      this.uiNotifyTimer = 0;
      this.rebuildAndNotifySnapshot();
    }
  };

  private stepPlaygroundSimulation(simDt: number, rawDt: number): void {
    const skeleton = this.currentAsset.skeleton;

    // 1) Gather planar WASD input relative to camera yaw
    this.springArm.getPlanarBasis(_camForward, _camRight);
    _moveInput.set(0, 0, 0);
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
    if (_moveInput.lengthSq() > 1e-4) {
      _moveInput.normalize();
    }
    const isSprinting =
      this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight');

    if (this.attackQueued) {
      this.attackQueued = false;
      if (this.animPlayer.attackClipName) {
        this.animPlayer.triggerMontage(this.animPlayer.attackClipName);
      }
    }

    // 2) Drive BlendSpace parameter smoothly from input
    if (simDt > 0 && this.animPlayer.mode === 'locomotion') {
      const hasInput = _moveInput.lengthSq() > 0.01;
      const targetParam = hasInput ? (isSprinting ? 1.0 : 0.5) : 0.0;
      const dampRate = hasInput ? 10.0 : 12.0;
      this.animPlayer.locomotionParam = THREE.MathUtils.lerp(
        this.animPlayer.locomotionParam,
        targetParam,
        1 - Math.exp(-dampRate * simDt),
      );
    }

    // 3) Evaluate Explicit Animation Pose + Root Motion Delta
    const isMM =
      this.animPlayer.mode === 'motion_matching' &&
      Boolean(this.motionMatcher?.getIndex());

    if (isMM) {
      this.motionMatcher.update(
        simDt,
        this.characterController.position,
        this.characterController.quaternion,
        this.characterController.velocity,
        _moveInput,
        isSprinting,
        this.animPlayer.extractRootMotion,
        this.currentPose,
      );
    } else {
      this.animPlayer.update(simDt, this.currentPose);
    }
    const rm = this.currentPose.rootMotionDelta;

    const evalSample = isMM
      ? this.motionMatcher.lastEvaluatedSample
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

    // 4) Drive Rapier Character Controller
    const jumpReq = this.jumpQueued;
    if (simDt > 0) this.jumpQueued = false;

    const useRMForController =
      this.animPlayer.extractRootMotion &&
      (isMM ||
        this.animPlayer.isMontagePlaying() ||
        this.animPlayer.mode === 'manual_clip' ||
        this.hasLocomotionRootMotion());

    const controllerInput =
      this.animPlayer.mode === 'locomotion' || isMM
        ? _moveInput
        : _moveInput.set(0, 0, 0);

    this.characterController.update(
      simDt,
      controllerInput,
      isSprinting,
      jumpReq,
      useRMForController,
      rm,
      this.animPlayer.isMontagePlaying(),
    );

    this.physics.step(simDt);

    this.characterRootGroup.position.copy(this.characterController.position);
    this.characterRootGroup.quaternion.copy(
      this.characterController.quaternion,
    );
    this.characterRootGroup.updateMatrixWorld(true);
    _charWorldMat.copy(this.characterRootGroup.matrixWorld);

    this.updateShadowFrustum(this.characterController.position);

    // 5) Compute FK ComponentSpace Matrices
    this.currentPose.computeComponentSpace(skeleton);

    // 6) Post-Animation Foot Two-Bone IK Pass
    const ikAllowed =
      this.enableFootIK &&
      (this.currentAsset.meta?.ik.enabled ?? true) &&
      this.characterController.isGrounded;

    if (ikAllowed) {
      this.applyFootIKPass(simDt > 0 ? simDt : 1 / 60);
    } else if (simDt > 0) {
      const decay = Math.exp(-12 * simDt);
      this.smoothedPelvisOffsetY *= decay;
      this.smoothedFootOffsetL *= decay;
      this.smoothedFootOffsetR *= decay;
    }

    // 7) Upload Final Pose to SkinnedMesh(es)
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

  private applyFootIKPass(dt: number): void {
    const { thighL, calfL, footL, thighR, calfR, footR } = this.ikIndices;
    if (
      thighL < 0 ||
      calfL < 0 ||
      footL < 0 ||
      thighR < 0 ||
      calfR < 0 ||
      footR < 0
    ) {
      return;
    }

    const skeleton = this.currentAsset.skeleton;
    const charPos = this.characterController.position;
    const soleHeight = this.soleHeight;

    const probeFoot = (footIdx: number) => {
      this.currentPose.getComponentPosition(footIdx, _footCompPos);
      _footWorldPos.copy(_footCompPos).applyMatrix4(_charWorldMat);

      _rayOrigin.set(_footWorldPos.x, charPos.y + 0.9, _footWorldPos.z);
      const hit = this.physics.raycast(
        _rayOrigin,
        _downDir,
        1.45,
        this.characterController.collider,
      );

      if (this.debugFlags.showIKRays) {
        const endPt = hit
          ? hit.point
          : _rayOrigin.clone().addScaledVector(_downDir, 1.45);
        this.debugDraw.addLine(
          _rayOrigin,
          endPt,
          hit ? DOJO_PALETTE.green500 : DOJO_PALETTE.gray500,
        );
        if (hit) {
          _normalTip.copy(hit.point).addScaledVector(hit.normal, 0.22);
          this.debugDraw.addLine(hit.point, _normalTip, DOJO_PALETTE.yellow500);
        }
      }

      if (!hit) return null;
      const groundDeltaY = hit.point.y - charPos.y;
      return {
        groundDeltaY,
        animCompY: _footCompPos.y,
        animWorldPos: _footWorldPos.clone(),
        hitPoint: hit.point,
        hitNormal: hit.normal,
      };
    };

    const hitL = probeFoot(footL);
    const hitR = probeFoot(footR);
    if (!hitL && !hitR) return;

    const smooth = 1 - Math.exp(-18 * dt);
    const targetOffsetL = hitL
      ? THREE.MathUtils.clamp(hitL.groundDeltaY, -0.38, 0.38)
      : 0;
    const targetOffsetR = hitR
      ? THREE.MathUtils.clamp(hitR.groundDeltaY, -0.38, 0.38)
      : 0;

    this.smoothedFootOffsetL = THREE.MathUtils.lerp(
      this.smoothedFootOffsetL,
      targetOffsetL,
      smooth,
    );
    this.smoothedFootOffsetR = THREE.MathUtils.lerp(
      this.smoothedFootOffsetR,
      targetOffsetR,
      smooth,
    );

    const desiredPelvisDrop = Math.min(
      0,
      this.smoothedFootOffsetL,
      this.smoothedFootOffsetR,
    );
    this.smoothedPelvisOffsetY = THREE.MathUtils.lerp(
      this.smoothedPelvisOffsetY,
      desiredPelvisDrop,
      1 - Math.exp(-14 * dt),
    );

    if (
      skeleton.pelvisBoneIndex >= 0 &&
      Math.abs(this.smoothedPelvisOffsetY) > 1e-4
    ) {
      this.currentPose.getLocalPos(skeleton.pelvisBoneIndex, _pelvisPos);
      _pelvisPos.y += this.smoothedPelvisOffsetY;
      this.currentPose.setLocalPos(skeleton.pelvisBoneIndex, _pelvisPos);
      this.currentPose.computeComponentSpace(skeleton, skeleton.pelvisBoneIndex);
    }

    _invCharWorldMat.copy(_charWorldMat).invert();
    _invCharQuat.copy(this.characterController.quaternion).invert();

    const solveLeg = (
      upper: number,
      mid: number,
      end: number,
      probe: ReturnType<typeof probeFoot>,
      smoothedOffset: number,
      curveOverrideName: string,
    ) => {
      if (!probe) return;
      this.currentPose.getComponentPosition(end, _footCompPos);
      _footWorldPos.copy(_footCompPos).applyMatrix4(_charWorldMat);

      const curveWeight = this.lastCurveValues[curveOverrideName];
      const heightAboveStance = Math.max(0, probe.animCompY - soleHeight);
      const ikWeight =
        curveWeight !== undefined
          ? THREE.MathUtils.clamp(curveWeight, 0, 1)
          : THREE.MathUtils.clamp(1 - heightAboveStance * 3.2, 0.2, 1.0);

      const desiredWorldY = Math.max(
        _footWorldPos.y,
        charPos.y + smoothedOffset + probe.animCompY,
      );
      _targetWorldPos.set(_footWorldPos.x, desiredWorldY, _footWorldPos.z);
      _targetCompPos.copy(_targetWorldPos).applyMatrix4(_invCharWorldMat);
      _normalComp
        .copy(probe.hitNormal)
        .applyQuaternion(_invCharQuat)
        .normalize();

      solveTwoBoneIK(this.currentPose, skeleton, {
        upperBoneIdx: upper,
        midBoneIdx: mid,
        endBoneIdx: end,
        targetCompPos: _targetCompPos,
        poleCompDir: _poleForwardComp,
        endAlignNormalComp: _normalComp,
        weight: ikWeight,
      });
    };

    solveLeg(thighL, calfL, footL, hitL, this.smoothedFootOffsetL, 'FootIK_L');
    solveLeg(thighR, calfR, footR, hitR, this.smoothedFootOffsetR, 'FootIK_R');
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

  // ==================== Workspace Switching & Isolated Preview API ====================

  public setWorkspaceMode(mode: WorkspaceMode): void {
    if (this.workspaceMode === mode) return;
    this.workspaceMode = mode;
    this.keysDown.clear();
    this.previewScene.setCustomDebugOverlay(null);
    this.previewScene.anchorAtOrigin =
      mode === 'schema_editor' || mode === 'motion_db_editor';
    if (this.previewScene.anchorAtOrigin) {
      this.previewScene.resetTransform();
    }

    const inPreview = mode !== 'playground';
    this.springArm.enabled = !inPreview;
    this.previewScene.cameraEnabled = inPreview;

    if (inPreview) {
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

  public getPreviewSkeleton(): DojoSkeleton | null {
    return this.previewScene.getCharacterAsset()?.skeleton ?? null;
  }

  public getPreviewCurrentTime(): number {
    return this.previewScene.getCurrentTime();
  }

  public async loadMotionMatchingDatabase(dbPath: string): Promise<void> {
    this.activeMotionDbPath = dbPath;
    if (!this.currentAsset || !this.motionMatcher) return;
    if (!dbPath) {
      this.motionMatcher.setIndex(null, '');
      this.rebuildAndNotifySnapshot();
      return;
    }
    const { index } = await dojoAssetManager.loadAndBuildMotionIndex(
      dbPath,
      this.currentAsset.skeleton,
    );
    this.motionMatcher.setIndex(index, dbPath);
    if (this.characterController) {
      this.motionMatcher.resetState(
        this.characterController.position,
        this.characterController.quaternion,
      );
    }
    this.rebuildAndNotifySnapshot();
  }

  public setMotionMatchingOverrides(
    patch: Partial<MotionMatchingRuntimeOverrides>,
  ): void {
    if (!this.motionMatcher) return;
    this.motionMatcher.setOverrides(patch);
    this.rebuildAndNotifySnapshot();
  }

  public resetMotionMatching(): void {
    if (!this.motionMatcher || !this.characterController) return;
    this.motionMatcher.resetState(
      this.characterController.position,
      this.characterController.quaternion,
    );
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
    if (mode === 'motion_matching' && this.motionMatcher && this.characterController) {
      this.motionMatcher.resetState(
        this.characterController.position,
        this.characterController.quaternion,
      );
      if (!this.motionMatcher.getIndex() && this.activeMotionDbPath) {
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
    if (arc.pointLight) {
      this.localPointLights.push(arc.pointLight);
    }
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

  public resetToProceduralMannequin(): void {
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

  private rebuildAndNotifySnapshot(): void {
    this.snapshotCache = this.buildSnapshot(Boolean(this.currentAsset));
    for (const fn of this.listeners) {
      fn();
    }
  }

  private buildSnapshot(ready: boolean): EngineSnapshot {
    if (
      !ready ||
      !this.currentAsset ||
      !this.animPlayer ||
      !this.characterController
    ) {
      return {
        ready: false,
        workspaceMode: this.workspaceMode,
        fps: 0,
        frameTimeMs: 0,
        paused: this.paused,
        timeScale: this.timeScale,
        assetName: 'Initializing...',
        boneCount: 0,
        bones: [],
        clips: [],
        meshSummaries: [],
        materialNames: [],
        highlightedBoneName: null,
        animMode: 'locomotion',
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
        isGrounded: true,
        position: [0, 0, 0],
        speedHorizontal: 0,
        lastRootMotionDelta: [0, 0, 0],
        lastRootMotionSpeed: 0,
        activeClipMatchReport: null,
        activeNotifyStates: [],
        recentNotifyLogs: [],
        curveValues: {},
        debugFlags: { ...this.debugFlags },
        lfpStyle: { ...this.playgroundLfpSettings },
        lightningEnabled: this.lightningEnabled,
        lightningIntensity: this.lightningIntensity,
        motionMatching: EMPTY_MM_SNAPSHOT,
      };
    }

    if (this.isInPreviewMode()) {
      const pChar = this.previewScene.getCharacterAsset();
      const pSummary = this.previewScene.getActiveSummary();
      return {
        ready: true,
        workspaceMode: this.workspaceMode,
        fps: this.currentFps,
        frameTimeMs: Number(this.lastFrameMs.toFixed(2)),
        paused: this.previewScene.paused,
        timeScale: this.previewScene.timeScale,

        assetName: pChar?.name ?? 'No Model',
        assetPath: pChar?.assetPath,
        boneCount: pChar?.skeleton.boneCount ?? 0,
        bones:
          pChar?.skeleton.bones.map((b) => ({
            index: b.index,
            name: b.name,
            parentIndex: b.parentIndex,
            retargetingMode: b.retargetingMode,
          })) ?? [],
        clips:
          pChar?.clips.map((c) => ({
            name: c.name,
            duration: Number(c.duration.toFixed(2)),
            loop: c.loop,
            hasRootMotion: c.hasRootMotion,
          })) ?? [],
        modelMeta: pChar?.meta,
        meshSummaries: pChar?.meshSummaries ?? [],
        materialNames: pChar?.materialNames ?? [],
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

        isGrounded: true,
        position: [0, 0, 0],
        speedHorizontal: 0,
        lastRootMotionDelta: this.previewScene.lastRMDelta,
        lastRootMotionSpeed: Number(this.previewScene.lastRMSpeed.toFixed(2)),

        activeClipMatchReport: pSummary.matchReport,
        activeNotifyStates: this.previewScene.getActiveNotifyStates(),
        recentNotifyLogs: this.previewScene.getRecentNotifyLogs(),
        curveValues: { ...this.previewScene.lastCurveValues },

        debugFlags: { ...this.debugFlags },
        lfpStyle: { ...this.previewLfpSettings },
        lightningEnabled: this.lightningEnabled,
        lightningIntensity: this.lightningIntensity,
        motionMatching: EMPTY_MM_SNAPSHOT,
      };
    }

    const mmSnap = this.motionMatcher
      ? this.motionMatcher.getDebugSnapshot(
          this.animPlayer.mode === 'motion_matching',
        )
      : EMPTY_MM_SNAPSHOT;
    const summary =
      this.animPlayer.mode === 'motion_matching'
        ? {
            activeLabel: mmSnap.active
              ? `MM: ${mmSnap.currentClipName} (#${mmSnap.currentPoseIdx})`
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
      fps: this.currentFps,
      frameTimeMs: Number(this.lastFrameMs.toFixed(2)),
      paused: this.paused,
      timeScale: this.timeScale,

      assetName: this.currentAsset.name,
      assetPath: this.currentAsset.assetPath,
      boneCount: this.currentAsset.skeleton.boneCount,
      bones: this.currentAsset.skeleton.bones.map((b) => ({
        index: b.index,
        name: b.name,
        parentIndex: b.parentIndex,
        retargetingMode: b.retargetingMode,
      })),
      clips: Array.from(this.animPlayer.clips.values()).map((c) => ({
        name: c.name,
        duration: Number(c.duration.toFixed(2)),
        loop: c.loop,
        hasRootMotion: c.hasRootMotion,
      })),
      modelMeta: this.currentAsset.meta,
      meshSummaries: this.currentAsset.meshSummaries ?? [],
      materialNames: this.currentAsset.materialNames ?? [],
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

      isGrounded: this.characterController.isGrounded,
      position: [
        Number(pos.x.toFixed(2)),
        Number(pos.y.toFixed(2)),
        Number(pos.z.toFixed(2)),
      ],
      speedHorizontal: Number(speedH.toFixed(2)),
      lastRootMotionDelta: this.lastRMDelta,
      lastRootMotionSpeed: Number(this.lastRMSpeed.toFixed(2)),

      activeClipMatchReport: matchReport,
      activeNotifyStates: this.notifyRunner.getActiveStates(),
      recentNotifyLogs: this.notifyRunner.getRecentLogs(),
      curveValues: { ...this.lastCurveValues },

      debugFlags: { ...this.debugFlags },
      lfpStyle: { ...this.playgroundLfpSettings },
      lightningEnabled: this.lightningEnabled,
      lightningIntensity: this.lightningIntensity,
      motionMatching: mmSnap,
    };
  }
}
