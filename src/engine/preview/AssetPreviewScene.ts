import * as THREE from 'three';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import { OrbitSurfaceIndex } from '../camera/OrbitSurfaceIndex';
import { panOrbitTarget } from '../camera/panOrbitTarget';
import { DebugDraw } from '../debug/DebugDraw';
import {
  DojoCharacterAsset,
  disposeCharacterAsset,
} from '../assets/DojoAssetLoader';
import { DojoModelMeta, ModelSocketDef } from '../assets/ModelMeta';
import { createProceduralMannequin } from '../procedural/ProceduralMannequin';
import { AnimPlayer } from '../anim/AnimPlayer';
import { DojoAnimClip, SkeletonMatchReport } from '../anim/AnimClip';
import {
  AnimNotifyRunner,
  ActiveNotifyStateSnapshot,
  FiredNotifyLog,
  AnimNotifyCallbacks,
} from '../anim/AnimNotifyRunner';
import { Pose } from '../anim/Pose';
import {
  AnimBlueprintDoc,
  AnimEvalContext,
  AnimPipeline,
} from '../anim/pipeline';
import { sampleClipRootTransformExtended } from '../motionmatching/PoseSearchIndex';
import { DOJO_PALETTE } from '../../theme/palette';
import {
  applyLFPStyleToHierarchy,
  LFPStyleSharedUniforms,
} from '../render/LFPStyleMaterial';
import {
  AnimNotifyVfxBridge,
  VfxDocument,
  VfxInstance,
  VfxWorldRuntime,
  dojoVfxAssetCache,
} from '../vfx';
import {
  createProceduralSkyRig,
  ProceduralSkyRig,
} from '../render/ProceduralSky';

export const MAX_MULTI_PREVIEW_ACTORS = 50;

export interface PreviewDebugFlags {
  showMesh: boolean;
  showSkeleton: boolean;
  showJointAxes: boolean;
  showSockets: boolean;
  showRootMotionTrail: boolean;
}

export interface PreviewCameraState {
  yaw: number;
  pitch: number;
  distance: number;
  target: [number, number, number];
}

export type PreviewCustomDebugOverlay = (
  debugDraw: DebugDraw,
  rootPos: THREE.Vector3,
  rootQuat: THREE.Quaternion,
  activeClip: DojoAnimClip | null,
  currentTime: number,
) => void;

export interface MultiPreviewActorSpec {
  id: string;
  clip: DojoAnimClip;
  clipName: string;
  firstSampleTime: number;
  lastSampleTime: number;
  looping: boolean;
  colorHex: number;
  indexAssetIdx: number;
  firstPoseIdx: number;
  poseCount: number;
  /** Pose timestamps matching poseIndices (sorted ascending) */
  trajectoryTimes: Float32Array;
  /** Indexed pose indices parallel to trajectoryTimes */
  trajectoryPoseIndices: Int32Array;
  /** Precomputed relative root positions along the clip */
  trajectoryPoints: THREE.Vector3[];
  /** Precomputed relative root rotations along the clip */
  trajectoryFacings: THREE.Quaternion[];
  /** Planar root speed per sample */
  trajectorySpeeds: Float32Array;
  /** BlockTransition flag per sample */
  trajectoryBlockTransitions: boolean[];
  /** Root transform at firstSampleTime (used for O(1) continuous world transform) */
  startRootPos: THREE.Vector3;
  invStartRootRot: THREE.Quaternion;
}

export interface MultiPreviewActorState {
  spec: MultiPreviewActorSpec;
  currentTime: number;
  currentPoseIdx: number;
  worldPos: THREE.Vector3;
  worldQuat: THREE.Quaternion;
}

export type PreviewMultiDebugOverlay = (
  debugDraw: DebugDraw,
  actors: readonly MultiPreviewActorState[],
) => void;

interface MultiActorPoolSlot {
  root: THREE.Group;
  skinnedMeshes: THREE.SkinnedMesh[];
  pose: Pose;
  state: MultiPreviewActorState;
}

const _offset = new THREE.Vector3();
const _charWorldMat = new THREE.Matrix4();
const _sockBoneCompMat = new THREE.Matrix4();
const _sockLocalMat = new THREE.Matrix4();
const _sockWorldMat = new THREE.Matrix4();
const _sockPos = new THREE.Vector3();
const _sockQuat = new THREE.Quaternion();
const _sockEuler = new THREE.Euler(0, 0, 0, 'XYZ');
const _sockScale = new THREE.Vector3();
const _hitboxWorldPos = new THREE.Vector3();
const _worldDelta = new THREE.Vector3();
const _multiRootPos = new THREE.Vector3();
const _multiRootRot = new THREE.Quaternion();
const _multiBoundsCenter = new THREE.Vector3();
const _previewKeyLightOffset = new THREE.Vector3(3.5, 6.2, 4.2);

function findNearestPoseLocalIndex(
  times: Float32Array,
  targetTime: number,
): number {
  const n = times.length;
  if (n <= 1 || targetTime <= times[0]) return 0;
  if (targetTime >= times[n - 1]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] < targetTime) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (
    lo > 0 &&
    Math.abs(times[lo - 1] - targetTime) <= Math.abs(times[lo] - targetTime)
  ) {
    return lo - 1;
  }
  return lo;
}

/**
 * Isolated Studio Preview Scene for Model & Animation Asset Editors.
 * Completely decoupled from the Playground game world, physics simulation, and player state.
 */
export class AssetPreviewScene {
  public readonly scene = new THREE.Scene();
  public readonly camera: THREE.PerspectiveCamera;
  public readonly debugDraw = new DebugDraw(65536);
  public readonly mainDirLight: THREE.DirectionalLight;

  private readonly domElement: HTMLElement;
  private readonly lfpUniforms: LFPStyleSharedUniforms;
  private skyRig: ProceduralSkyRig | null = null;
  private readonly characterRoot = new THREE.Group();
  private readonly multiPreviewGroup = new THREE.Group();
  private readonly notifyRunner = new AnimNotifyRunner();

  private characterAsset: DojoCharacterAsset | null = null;
  private animPlayer: AnimPlayer | null = null;
  private pose: Pose | null = null;
  private activeClip: DojoAnimClip | null = null;

  // Multi-actor preview pool (for UE-style PSDB multi-selection)
  private readonly multiActorPool: MultiActorPoolSlot[] = [];
  private multiPreviewSpecs: MultiPreviewActorSpec[] = [];
  private readonly activeMultiStates: MultiPreviewActorState[] = [];
  private multiPlayTime = 0;
  private multiMaxDuration = 1;
  private multiDebugOverlay: PreviewMultiDebugOverlay | null = null;
  private currentShadowHalfExtent = 3.2;

  // Preview-only playback & inspection state
  public paused = false;
  public timeScale = 1.0;
  public extractRootMotion = true;
  /** When true, root motion is stripped from the mesh while keeping the character centered at origin (ideal for Motion Matching feature inspection). */
  public anchorAtOrigin = false;
  public highlightedBoneName: string | null = null;
  public lastCurveValues: Record<string, number> = {};
  public lastRMDelta: [number, number, number] = [0, 0, 0];
  public lastRMSpeed = 0;

  private readonly previewCharPos = new THREE.Vector3(0, 0, 0);
  private readonly previewCharQuat = new THREE.Quaternion();
  private readonly previewCharVel = new THREE.Vector3(0, 0, 0);
  private readonly trailPoints: THREE.Vector3[] = [];
  private readonly maxTrailPoints = 140;
  private trailTimer = 0;
  private customDebugOverlay: PreviewCustomDebugOverlay | null = null;
  private previewPipeline: AnimPipeline | null = null;
  private readonly previewEvalCtx = new AnimEvalContext();
  private previewDidTeleport = false;

  // Orbit / Pan / Zoom Studio Camera state
  public cameraEnabled = false;
  private yaw = 0.45;
  private pitch = 0.22;
  private distance = 3.1;
  private readonly target = new THREE.Vector3(0, 0.96, 0);
  private readonly followedPreviewPos = new THREE.Vector3();
  private readonly orbitSurfaces = new OrbitSurfaceIndex();
  private dragMode: 'none' | 'orbit' | 'pan' = 'none';
  private lastPointerX = 0;
  private lastPointerY = 0;

  private readonly onNotifyChanged: () => void;
  public readonly vfxRuntime: VfxWorldRuntime;
  private readonly notifyVfxBridge: AnimNotifyVfxBridge;
  private readonly notifyCallbacks: AnimNotifyCallbacks;

  // Standalone VFX Editor preview mode state
  private previewVfxInstance: VfxInstance | null = null;
  private previewVfxDoc: VfxDocument | null = null;
  private vfxShowGround = true;
  private vfxShowSilhouette = false;
  private vfxLoop = true;
  private vfxSeed = 1337;
  private vfxSpeed = 1.0;
  private vfxPaused = false;
  private vfxStageGroup: THREE.Group | null = null;
  private vfxGrid: THREE.GridHelper | null = null;
  private vfxFloorMat: THREE.MeshStandardMaterial | null = null;

  constructor(
    aspect: number,
    domElement: HTMLElement,
    lfpUniforms: LFPStyleSharedUniforms,
    onNotifyChanged: () => void,
    renderer?: THREE.WebGLRenderer,
  ) {
    this.domElement = domElement;
    this.lfpUniforms = lfpUniforms;
    this.onNotifyChanged = onNotifyChanged;

    this.vfxRuntime = new VfxWorldRuntime(this.scene, false);
    this.notifyVfxBridge = new AnimNotifyVfxBridge({
      getVfxRuntime: () => this.vfxRuntime,
      getCharacterAsset: () => this.characterAsset,
      getRootObject: () => this.characterRoot,
    });
    this.notifyCallbacks = this.notifyVfxBridge.wrapCallbacks({
      onNotify: () => this.onNotifyChanged(),
      onStateBegin: () => this.onNotifyChanged(),
      onStateEnd: () => this.onNotifyChanged(),
    });

    this.camera = new THREE.PerspectiveCamera(42, aspect, 0.05, 100);
    if (renderer) {
      this.skyRig = createProceduralSkyRig(renderer, {
        zenithColor: 0x3b4d66,
        horizonColor: 0x8ea3bd,
        groundColor: 0x4c5461,
        sunDirection: new THREE.Vector3(3.5, 6.2, 4.2),
        sunColor: 0xfff6e8,
        sunIntensity: 0.65,
        radius: 55,
      });
      this.scene.add(this.skyRig.dome);
      this.scene.environment = this.skyRig.envMap;
      this.scene.environmentIntensity = 0.9;
    }
    this.scene.background = new THREE.Color(0x6c7d94);
    this.scene.fog = new THREE.Fog(0x7c8fa8, 22, 68);

    this.mainDirLight = this.setupStudioStage();
    this.scene.add(this.characterRoot);
    this.multiPreviewGroup.visible = false;
    this.scene.add(this.multiPreviewGroup);

    this.bindCameraEvents();
    this.updateCameraTransform();

    // Seed with procedural mannequin until an asset is explicitly mounted
    this.mountCharacter(createProceduralMannequin(), false);
  }

  private setupStudioStage(): THREE.DirectionalLight {
    // Bright studio hemisphere skylight
    const hemi = new THREE.HemisphereLight(0xeef5ff, 0x6f7887, 1.2);
    hemi.position.set(0, 12, 0);
    this.scene.add(hemi);

    // Key directional light with tight high-res shadow frustum around character
    const dir = new THREE.DirectionalLight(0xfff9f0, 2.55);
    dir.position.set(3.5, 6.2, 4.2);
    dir.castShadow = true;
    dir.shadow.mapSize.set(2048, 2048);
    dir.shadow.camera.near = 0.5;
    dir.shadow.camera.far = 36;
    const d = 3.2;
    dir.shadow.camera.left = -d;
    dir.shadow.camera.right = d;
    dir.shadow.camera.top = d;
    dir.shadow.camera.bottom = -d;
    dir.shadow.bias = -0.0002;
    dir.shadow.normalBias = 0.012;
    this.scene.add(dir);
    this.scene.add(dir.target);

    // Subtle cool studio back-fill light
    const coolFill = new THREE.PointLight(DOJO_PALETTE.blue400, 2.2, 8.0, 1.5);
    coolFill.position.set(-2.6, 2.0, -2.4);
    this.scene.add(coolFill);

    // Subtle warm key bounce light
    const warmFill = new THREE.PointLight(DOJO_PALETTE.orange400, 1.1, 7.0, 1.6);
    warmFill.position.set(2.4, 1.2, -1.6);
    this.scene.add(warmFill);

    // Studio floor disc (receives shadows & LFPStyle shading)
    const stageGroup = new THREE.Group();
    stageGroup.name = 'PreviewStudioStage';

    const floorGeom = new THREE.CylinderGeometry(14.0, 14.0, 0.06, 64);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x666f7d,
      roughness: 0.8,
      metalness: 0.04,
    });
    const floor = new THREE.Mesh(floorGeom, floorMat);
    floor.position.y = -0.03;
    floor.receiveShadow = true;
    stageGroup.add(floor);
    this.orbitSurfaces.add(floor);
    this.vfxFloorMat = floorMat;
    this.vfxStageGroup = stageGroup;

    // Subtle central turntable plinth ring
    const ringGeom = new THREE.RingGeometry(1.02, 1.055, 64);
    ringGeom.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x3b82f6,
      transparent: true,
      opacity: 0.35,
    });
    const ring = new THREE.Mesh(ringGeom, ringMat);
    ring.position.y = 0.002;
    stageGroup.add(ring);

    applyLFPStyleToHierarchy(stageGroup, this.lfpUniforms);
    this.scene.add(stageGroup);

    // Studio reference grid (1m major / 0.5m minor)
    const grid = new THREE.GridHelper(24, 48, 0x343846, 0x22242c);
    grid.position.y = 0.001;
    this.scene.add(grid);
    this.vfxGrid = grid;

    return dir;
  }

  // ==================== Standalone VFX Editor Preview ====================

  public isInVfxPreviewMode(): boolean {
    return this.previewVfxInstance !== null;
  }

  public hasDepthVfx(): boolean {
    return (
      this.vfxRuntime.hasDepthVfx() ||
      Boolean(this.previewVfxInstance?.hasDepthLayers)
    );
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
    const prevTime =
      options?.preserveTime && this.previewVfxInstance
        ? this.previewVfxInstance.getElapsedTime()
        : 0;

    if (this.previewVfxInstance) {
      this.scene.remove(this.previewVfxInstance.group);
      this.previewVfxInstance.dispose();
      this.previewVfxInstance = null;
    }
    this.previewVfxDoc = doc;

    if (!doc) {
      // Restore standard bright studio backdrop for Model/Anim editors
      if (this.skyRig) this.skyRig.dome.visible = true;
      this.scene.background = new THREE.Color(0x6c7d94);
      this.scene.fog = new THREE.Fog(0x7c8fa8, 22, 68);
      if (this.vfxFloorMat) this.vfxFloorMat.color.setHex(0x666f7d);
      if (this.vfxStageGroup) this.vfxStageGroup.visible = true;
      if (this.vfxGrid) this.vfxGrid.visible = true;
      this.characterRoot.visible = true;
      return;
    }

    if (options?.seed !== undefined) this.vfxSeed = options.seed;
    if (options?.loop !== undefined) this.vfxLoop = options.loop;
    else this.vfxLoop = doc.loop;
    if (options?.speed !== undefined) this.vfxSpeed = options.speed;
    if (options?.paused !== undefined) this.vfxPaused = options.paused;
    if (options?.showGround !== undefined) this.vfxShowGround = options.showGround;
    if (options?.showSilhouette !== undefined)
      this.vfxShowSilhouette = options.showSilhouette;

    // Dark anime studio backdrop so HDR bloom & premultiplied dark edges both read cleanly
    if (this.skyRig) this.skyRig.dome.visible = false;
    this.scene.background = new THREE.Color(0x131620);
    this.scene.fog = new THREE.Fog(0x131620, 20, 62);
    if (this.vfxFloorMat) this.vfxFloorMat.color.setHex(0x232734);
    if (this.vfxStageGroup) this.vfxStageGroup.visible = this.vfxShowGround;
    if (this.vfxGrid) this.vfxGrid.visible = this.vfxShowGround;
    this.characterRoot.visible = this.vfxShowSilhouette;

    const inst = new VfxInstance(doc, {
      headless: false,
      seed: this.vfxSeed,
      loop: this.vfxLoop,
      playbackSpeed: this.vfxSpeed,
      autoDestroy: false,
      textureResolver: (uri) => dojoVfxAssetCache.resolveExternalTexture(uri),
    });
    const leavesTrail = doc.layers.some(
      (layer) => layer.kind === 'particles' && Number(layer.spawn?.spacing ?? 0) > 0,
    );
    inst.enablePreviewKickArc(leavesTrail);
    this.previewVfxInstance = inst;
    this.scene.add(inst.group);

    if (prevTime > 0) {
      inst.seek(prevTime, this.camera);
    } else {
      inst.update(0, this.camera);
    }
  }

  public setVfxPreviewOptions(options: {
    showGround?: boolean;
    showSilhouette?: boolean;
    loop?: boolean;
    speed?: number;
    seed?: number;
    paused?: boolean;
  }): void {
    if (options.showGround !== undefined) {
      this.vfxShowGround = options.showGround;
      if (this.previewVfxInstance) {
        if (this.vfxStageGroup) this.vfxStageGroup.visible = this.vfxShowGround;
        if (this.vfxGrid) this.vfxGrid.visible = this.vfxShowGround;
      }
    }
    if (options.showSilhouette !== undefined) {
      this.vfxShowSilhouette = options.showSilhouette;
      if (this.previewVfxInstance) {
        this.characterRoot.visible = this.vfxShowSilhouette;
      }
    }
    if (options.loop !== undefined) {
      this.vfxLoop = options.loop;
      this.previewVfxInstance?.setLoop(this.vfxLoop);
    }
    if (options.speed !== undefined) {
      this.vfxSpeed = Math.max(0, options.speed);
      this.previewVfxInstance?.setPlaybackSpeed(this.vfxSpeed);
    }
    if (options.paused !== undefined) {
      this.vfxPaused = options.paused;
    }
    if (options.seed !== undefined && options.seed !== this.vfxSeed) {
      this.vfxSeed = options.seed;
      this.previewVfxInstance?.restart(this.vfxSeed);
    }
  }

  public seekVfxPreview(time: number, pausePlayback = true): void {
    if (!this.previewVfxInstance) return;
    if (pausePlayback) this.vfxPaused = true;
    this.previewVfxInstance.seek(time, this.camera);
  }

  public restartVfxPreview(): void {
    if (!this.previewVfxInstance) return;
    this.previewVfxInstance.restart(this.vfxSeed);
    this.previewVfxInstance.update(0, this.camera);
  }

  public stepVfxPreview(dt = 1 / 60): void {
    if (!this.previewVfxInstance) return;
    this.vfxPaused = true;
    this.previewVfxInstance.update(dt, this.camera);
  }

  public setVfxPreviewParam(name: string, value: unknown): void {
    this.previewVfxInstance?.setParam(name, value);
  }

  public getVfxPreviewState(): {
    active: boolean;
    elapsed: number;
    duration: number;
    paused: boolean;
    loop: boolean;
    speed: number;
    seed: number;
    showGround: boolean;
    showSilhouette: boolean;
    activeParticles: number;
    alive: boolean;
  } {
    const inst = this.previewVfxInstance;
    const det = inst?.getDeterministicState();
    return {
      active: Boolean(inst),
      elapsed: det?.elapsed ?? 0,
      duration: this.previewVfxDoc?.duration ?? 1.0,
      paused: this.vfxPaused,
      loop: this.vfxLoop,
      speed: this.vfxSpeed,
      seed: this.vfxSeed,
      showGround: this.vfxShowGround,
      showSilhouette: this.vfxShowSilhouette,
      activeParticles: det?.activeParticles ?? 0,
      alive: det?.alive ?? false,
    };
  }

  // ==================== Studio Orbit / Pan / Zoom Camera ====================

  public orbitByPixels(dx: number, dy: number): void {
    this.yaw -= dx * 0.0065;
    this.pitch = THREE.MathUtils.clamp(this.pitch + dy * 0.0055, -0.55, 1.42);
    this.updateCameraTransform();
  }

  public dollyByFactor(factor: number): void {
    this.distance = THREE.MathUtils.clamp(
      this.distance * factor, Math.min(0.65, this.distance), Math.max(24, this.distance),
    );
    this.updateCameraTransform();
  }

  public panByPixels(dx: number, dy: number, viewportHeight?: number): void {
    panOrbitTarget(this.camera, this.target, this.distance, dx, dy, viewportHeight);
    if (viewportHeight === undefined) this.target.y = THREE.MathUtils.clamp(this.target.y, 0.1, 3.0);
    this.updateCameraTransform();
  }

  public projectOrbitPivotToSurface(): void {
    const distance = this.orbitSurfaces.forwardHitDistance(this.camera);
    if (distance === null) return;
    this.distance = distance;
    this.camera.getWorldDirection(this.target).multiplyScalar(distance).add(this.camera.position);
  }

  private readonly onPointerDown = (e: PointerEvent) => {
    if (!this.cameraEnabled) return;
    // Allow Shift + RMB in dev mode to open browser DevTools context menu
    if (import.meta.env.DEV && e.shiftKey && e.button === 2) return;
    if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
      this.dragMode = 'pan';
    } else if (e.button === 0 || e.button === 2) {
      this.dragMode = 'orbit';
    } else {
      return;
    }
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.domElement.setPointerCapture(e.pointerId);
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this.cameraEnabled || this.dragMode === 'none') return;
    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (this.dragMode === 'orbit') {
      this.orbitByPixels(dx, dy);
    } else {
      this.panByPixels(dx, dy);
    }
  };

  private readonly onPointerUp = (e: PointerEvent) => {
    if (this.dragMode !== 'none') {
      this.dragMode = 'none';
      if (this.domElement.hasPointerCapture(e.pointerId)) {
        this.domElement.releasePointerCapture(e.pointerId);
      }
    }
  };

  private readonly onWheel = (e: WheelEvent) => {
    if (!this.cameraEnabled) return;
    e.preventDefault();
    this.dollyByFactor(Math.exp(e.deltaY * 0.0012));
  };

  private readonly onContextMenu = (e: MouseEvent) => {
    if (import.meta.env.DEV && e.shiftKey) return;
    e.preventDefault();
  };

  private bindCameraEvents(): void {
    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.domElement.addEventListener('pointermove', this.onPointerMove);
    this.domElement.addEventListener('pointerup', this.onPointerUp);
    this.domElement.addEventListener('wheel', this.onWheel, { passive: false });
    this.domElement.addEventListener('contextmenu', this.onContextMenu);
  }

  public resetCamera(distance = 3.1, pitch = 0.22): void {
    this.yaw = 0.45;
    this.pitch = pitch;
    this.distance = distance;
    this.target.set(this.previewCharPos.x, 0.96, this.previewCharPos.z);
    this.followedPreviewPos.copy(this.previewCharPos);
    this.updateCameraTransform();
  }

  public getCameraState(): PreviewCameraState {
    return {
      yaw: this.yaw,
      pitch: this.pitch,
      distance: this.distance,
      target: [this.target.x, this.target.y, this.target.z],
    };
  }

  public setCameraState(state: PreviewCameraState): void {
    this.yaw = state.yaw;
    this.pitch = state.pitch;
    this.distance = state.distance;
    this.target.set(state.target[0], state.target[1], state.target[2]);
    this.followedPreviewPos.copy(this.previewCharPos);
    this.updateCameraTransform();
  }

  public resize(width: number, height: number): void {
    this.camera.aspect = Math.max(0.1, width / Math.max(1, height));
    this.camera.updateProjectionMatrix();
  }

  private updateCameraTransform(): void {
    const cosPitch = Math.cos(this.pitch);
    _offset.set(
      Math.sin(this.yaw) * cosPitch,
      Math.sin(this.pitch),
      Math.cos(this.yaw) * cosPitch,
    );
    this.camera.position
      .copy(this.target)
      .addScaledVector(_offset, this.distance);
    this.camera.lookAt(this.target);
  }

  // ==================== Character & Animation Mounting ====================

  public mountCharacter(
    asset: DojoCharacterAsset,
    preserveClip = true,
  ): void {
    this.disposeMultiActorPool();
    this.multiPreviewSpecs = [];
    this.activeMultiStates.length = 0;
    this.multiPreviewGroup.visible = false;
    this.characterRoot.visible = true;

    const prevClip = this.activeClip;
    const prevTime = this.animPlayer?.manualTime ?? 0;
    const prevPaused = this.paused;

    const prev = this.characterAsset;
    if (prev) this.orbitSurfaces.remove(prev.rootObject);
    this.characterRoot.clear();
    if (prev && prev !== asset) {
      disposeCharacterAsset(prev);
    }

    this.characterAsset = asset;
    applyLFPStyleToHierarchy(asset.rootObject, this.lfpUniforms, {
      normalizeRoughnessToLFP: true,
    });
    this.characterRoot.add(asset.rootObject);
    this.orbitSurfaces.add(asset.rootObject);

    this.notifyRunner.reset(this.notifyCallbacks, true);
    this.animPlayer = new AnimPlayer(asset.skeleton, asset.clips);
    this.animPlayer.mode = 'manual_clip';
    this.animPlayer.extractRootMotion = this.extractRootMotion;

    this.pose = new Pose(asset.skeleton.boneCount);
    this.highlightedBoneName = null;
    this.resetTransform();

    if (preserveClip && prevClip) {
      this.activeClip = prevClip;
      this.animPlayer.showBindPose = false;
      this.animPlayer.setManualOverrideClip(prevClip);
      this.animPlayer.seekManualClip(prevTime);
      this.paused = prevPaused;
    } else {
      this.activeClip = null;
      this.animPlayer.showBindPose = true;
    }
    this.evaluateImmediate();
  }

  // ==================== Multi-Actor Preview Pool (UE PSDB Style) ====================

  private setShadowFrustumHalfExtent(halfExtent: number): void {
    const clamped = THREE.MathUtils.clamp(halfExtent, 3.2, 10.5);
    if (Math.abs(clamped - this.currentShadowHalfExtent) < 0.05) return;
    this.currentShadowHalfExtent = clamped;
    const cam = this.mainDirLight.shadow.camera;
    cam.left = -clamped;
    cam.right = clamped;
    cam.top = clamped;
    cam.bottom = -clamped;
    cam.updateProjectionMatrix();
  }

  private ensureMultiActorSlot(index: number): MultiActorPoolSlot | null {
    if (index < this.multiActorPool.length) {
      return this.multiActorPool[index];
    }
    if (!this.characterAsset) return null;

    // Ensure source rootObject is visible before cloning so cloned hierarchy starts visible
    const prevVis = this.characterAsset.rootObject.visible;
    this.characterAsset.rootObject.visible = true;

    while (this.multiActorPool.length <= index) {
      const clonedModel = SkeletonUtils.clone(this.characterAsset.rootObject);
      const skinnedMeshes: THREE.SkinnedMesh[] = [];
      clonedModel.traverse((obj) => {
        if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
          const sm = obj as THREE.SkinnedMesh;
          sm.castShadow = true;
          sm.receiveShadow = true;
          sm.frustumCulled = false;
          skinnedMeshes.push(sm);
        }
      });

      const slotRoot = new THREE.Group();
      slotRoot.name = `MultiPreviewActor_${this.multiActorPool.length}`;
      slotRoot.add(clonedModel);
      slotRoot.visible = false;
      this.multiPreviewGroup.add(slotRoot);
      this.orbitSurfaces.add(clonedModel);

      const dummySpec = this.multiPreviewSpecs[0];
      const slot: MultiActorPoolSlot = {
        root: slotRoot,
        skinnedMeshes,
        pose: new Pose(this.characterAsset.skeleton.boneCount),
        state: {
          spec: dummySpec,
          currentTime: 0,
          currentPoseIdx: 0,
          worldPos: new THREE.Vector3(),
          worldQuat: new THREE.Quaternion(),
        },
      };
      this.multiActorPool.push(slot);
    }

    this.characterAsset.rootObject.visible = prevVis;
    return this.multiActorPool[index];
  }

  private disposeMultiActorPool(): void {
    for (let i = 0; i < this.multiActorPool.length; i++) {
      const slot = this.multiActorPool[i];
      // Dispose only per-instance skeleton boneTexture; NEVER dispose shared geometries/materials
      for (const sm of slot.skinnedMeshes) {
        sm.skeleton?.dispose();
      }
      this.orbitSurfaces.remove(slot.root);
      this.multiPreviewGroup.remove(slot.root);
    }
    this.multiActorPool.length = 0;
  }

  public setMultiPreviewClips(
    specs: MultiPreviewActorSpec[],
    options?: {
      resetPlayTime?: boolean;
      autoPlay?: boolean;
      seekTime?: number;
    },
  ): void {
    if (!this.characterAsset || specs.length === 0) {
      this.clearMultiPreview();
      return;
    }

    const capped =
      specs.length > MAX_MULTI_PREVIEW_ACTORS
        ? specs.slice(0, MAX_MULTI_PREVIEW_ACTORS)
        : specs;
    this.multiPreviewSpecs = capped;

    let maxDur = 0;
    for (let i = 0; i < capped.length; i++) {
      const span = Math.max(
        0,
        capped[i].lastSampleTime - capped[i].firstSampleTime,
      );
      if (span > maxDur) maxDur = span;
    }
    this.multiMaxDuration = Math.max(0.001, maxDur);

    if (options?.seekTime !== undefined) {
      this.multiPlayTime = THREE.MathUtils.clamp(
        options.seekTime,
        0,
        this.multiMaxDuration,
      );
    } else if (options?.resetPlayTime ?? true) {
      this.multiPlayTime = 0;
    } else {
      this.multiPlayTime = THREE.MathUtils.clamp(
        this.multiPlayTime,
        0,
        this.multiMaxDuration,
      );
    }

    if (options?.autoPlay !== undefined) {
      this.paused = !options.autoPlay;
    }

    this.characterRoot.visible = false;
    this.multiPreviewGroup.visible = true;

    this.activeMultiStates.length = 0;
    for (let i = 0; i < capped.length; i++) {
      const slot = this.ensureMultiActorSlot(i);
      if (!slot) continue;
      slot.state.spec = capped[i];
      this.activeMultiStates.push(slot.state);
    }
    for (let i = capped.length; i < this.multiActorPool.length; i++) {
      this.multiActorPool[i].root.visible = false;
    }

    this.evaluateMultiPreviewActors(true);
  }

  public clearMultiPreview(): void {
    if (this.multiPreviewSpecs.length === 0 && !this.multiPreviewGroup.visible) {
      return;
    }
    this.multiPreviewSpecs = [];
    this.activeMultiStates.length = 0;
    this.multiPlayTime = 0;
    this.multiMaxDuration = 1;
    for (let i = 0; i < this.multiActorPool.length; i++) {
      this.multiActorPool[i].root.visible = false;
    }
    this.multiPreviewGroup.visible = false;
    this.characterRoot.visible = true;
    this.setShadowFrustumHalfExtent(3.2);
  }

  public isMultiPreviewActive(): boolean {
    return this.multiPreviewSpecs.length > 0;
  }

  public setMultiDebugOverlay(overlay: PreviewMultiDebugOverlay | null): void {
    this.multiDebugOverlay = overlay;
  }

  public getMultiActorStates(): readonly MultiPreviewActorState[] {
    return this.activeMultiStates;
  }

  private evaluateMultiPreviewActors(showMesh: boolean): void {
    if (!this.characterAsset || this.multiPreviewSpecs.length === 0) return;
    const skeleton = this.characterAsset.skeleton;
    const count = this.activeMultiStates.length;

    let minX = 0;
    let maxX = 0;
    let minZ = 0;
    let maxZ = 0;

    for (let i = 0; i < count; i++) {
      const slot = this.multiActorPool[i];
      const st = slot.state;
      const spec = st.spec;

      const curT = THREE.MathUtils.clamp(
        spec.firstSampleTime + this.multiPlayTime,
        spec.firstSampleTime,
        spec.lastSampleTime,
      );
      st.currentTime = curT;

      const localIdx = findNearestPoseLocalIndex(spec.trajectoryTimes, curT);
      st.currentPoseIdx =
        spec.trajectoryPoseIndices.length > 0
          ? spec.trajectoryPoseIndices[localIdx]
          : spec.firstPoseIdx;

      // Sample skeletal pose with root motion extracted so slot.root owns world placement
      spec.clip.sample(skeleton, curT, curT, true, slot.pose);
      slot.pose.computeComponentSpace(skeleton);
      for (let m = 0; m < slot.skinnedMeshes.length; m++) {
        slot.pose.applyToSkinnedMesh(slot.skinnedMeshes[m], skeleton);
      }

      // Compute smooth continuous world transform relative to startRootTransform
      sampleClipRootTransformExtended(
        spec.clip,
        skeleton,
        curT,
        _multiRootPos,
        _multiRootRot,
      );
      st.worldPos
        .subVectors(_multiRootPos, spec.startRootPos)
        .applyQuaternion(spec.invStartRootRot);
      st.worldQuat
        .copy(spec.invStartRootRot)
        .multiply(_multiRootRot)
        .normalize();

      slot.root.position.copy(st.worldPos);
      slot.root.quaternion.copy(st.worldQuat);
      slot.root.visible = showMesh;
      slot.root.updateMatrixWorld(true);

      if (i === 0) {
        minX = maxX = st.worldPos.x;
        minZ = maxZ = st.worldPos.z;
      } else {
        if (st.worldPos.x < minX) minX = st.worldPos.x;
        if (st.worldPos.x > maxX) maxX = st.worldPos.x;
        if (st.worldPos.z < minZ) minZ = st.worldPos.z;
        if (st.worldPos.z > maxZ) maxZ = st.worldPos.z;
      }
    }

    // Fit directional shadow frustum around active multi-preview actors
    _multiBoundsCenter.set((minX + maxX) * 0.5, 0, (minZ + maxZ) * 0.5);
    const radius = Math.hypot((maxX - minX) * 0.5, (maxZ - minZ) * 0.5);
    this.setShadowFrustumHalfExtent(radius + 2.4);
    this.mainDirLight.target.position.copy(_multiBoundsCenter);
    this.mainDirLight.position
      .copy(_multiBoundsCenter)
      .add(_previewKeyLightOffset);
    this.mainDirLight.target.updateMatrixWorld();
    this.mainDirLight.updateMatrixWorld();
  }

  public getCharacterAsset(): DojoCharacterAsset | null {
    return this.characterAsset;
  }

  public applyModelMeta(meta: DojoModelMeta): void {
    if (this.characterAsset) {
      this.characterAsset.meta = meta;
    }
  }

  public setClip(clip: DojoAnimClip | null, autoPlay = true): void {
    this.activeClip = clip;
    this.notifyRunner.reset(this.notifyCallbacks, true);
    this.notifyRunner.clearLogs();
    this.resetTransform();

    if (!this.animPlayer) return;
    this.animPlayer.mode = 'manual_clip';
    if (!clip) {
      this.animPlayer.setManualOverrideClip(null);
      this.animPlayer.showBindPose = true;
      this.paused = false;
    } else {
      this.animPlayer.showBindPose = false;
      this.animPlayer.setManualOverrideClip(clip);
      this.paused = !autoPlay;
    }
    this.evaluateImmediate();
  }

  public syncActiveClipMeta(): void {
    if (this.activeClip) {
      this.activeClip.syncMetadataFromDanim();
      this.evaluateImmediate();
    }
  }

  public seek(time: number, pausePlayback = true): void {
    if (this.multiPreviewSpecs.length > 0) {
      if (pausePlayback) {
        this.paused = true;
      }
      this.multiPlayTime = THREE.MathUtils.clamp(
        time,
        0,
        this.multiMaxDuration,
      );
      this.evaluateMultiPreviewActors(true);
      return;
    }
    if (!this.animPlayer) return;
    if (pausePlayback) {
      this.paused = true;
    }
    if (time <= 0.001) {
      this.resetTransform();
    }
    this.animPlayer.seekManualClip(time);
    this.evaluateImmediate();
  }

  public stepFrames(deltaFrames: number): void {
    if (this.multiPreviewSpecs.length > 0) {
      this.paused = true;
      const sr = this.multiPreviewSpecs[0]?.clip.sampleRate ?? 30;
      const stepSec = 1 / Math.max(1, sr);
      let nextTime = this.multiPlayTime + deltaFrames * stepSec;
      if (nextTime < 0) nextTime = 0;
      if (nextTime > this.multiMaxDuration) nextTime = this.multiMaxDuration;
      this.seek(nextTime, true);
      return;
    }
    if (!this.animPlayer) return;
    const clip = this.animPlayer.getActiveManualClip();
    if (!clip) return;
    this.paused = true;
    const stepSec = 1 / Math.max(1, clip.sampleRate);
    let nextTime = this.animPlayer.manualTime + deltaFrames * stepSec;
    if (clip.loop) {
      nextTime = ((nextTime % clip.duration) + clip.duration) % clip.duration;
    } else {
      nextTime = Math.max(0, Math.min(clip.duration, nextTime));
    }
    this.seek(nextTime);
  }

  public resetTransform(): void {
    this.previewCharPos.set(0, 0, 0);
    this.previewCharQuat.identity();
    this.trailPoints.length = 0;
    this.previewDidTeleport = true;
    this.previewPipeline?.reset();
    this.characterRoot.position.copy(this.previewCharPos);
    this.characterRoot.quaternion.copy(this.previewCharQuat);
    this.characterRoot.updateMatrixWorld(true);
    if (this.multiPreviewSpecs.length > 0) {
      this.multiPlayTime = 0;
      this.evaluateMultiPreviewActors(true);
    }
  }

  public setPreviewAnimBlueprint(doc: AnimBlueprintDoc | null): void {
    if (!doc) {
      this.previewPipeline = null;
      return;
    }
    if (!this.previewPipeline) {
      this.previewPipeline = new AnimPipeline(doc);
      this.followedPreviewPos.copy(this.previewCharPos);
    } else {
      this.previewPipeline.loadBlueprint(doc);
    }
    if (this.characterAsset) {
      this.previewEvalCtx.bindSkeleton(
        this.characterAsset.skeleton,
        this.characterAsset.meta,
      );
    }
    this.previewDidTeleport = true;
  }

  public clearNotifyLogs(): void {
    this.notifyRunner.clearLogs();
  }

  public setCustomDebugOverlay(overlay: PreviewCustomDebugOverlay | null): void {
    this.customDebugOverlay = overlay;
  }

  public getCurrentTime(): number {
    if (this.multiPreviewSpecs.length > 0) {
      return this.multiPlayTime;
    }
    return this.animPlayer?.manualTime ?? 0;
  }

  public getActiveNotifyStates(): ActiveNotifyStateSnapshot[] {
    return this.notifyRunner.getActiveStates();
  }

  public getRecentNotifyLogs(): FiredNotifyLog[] {
    return this.notifyRunner.getRecentLogs();
  }

  public getActiveSummary(): {
    activeLabel: string;
    normalizedTime: number;
    duration: number;
    currentTime: number;
    sampleRate: number;
    manualClipName: string;
    matchReport: SkeletonMatchReport | null;
  } {
    if (this.multiPreviewSpecs.length > 0 && this.characterAsset) {
      const first = this.multiPreviewSpecs[0];
      const count = this.multiPreviewSpecs.length;
      const dur = this.multiMaxDuration;
      const cur = this.multiPlayTime;
      return {
        activeLabel:
          count === 1
            ? first.clipName
            : `${count} Clips (${first.clipName} +${count - 1})`,
        normalizedTime: dur > 1e-4 ? THREE.MathUtils.clamp(cur / dur, 0, 1) : 0,
        duration: dur,
        currentTime: cur,
        sampleRate: first.clip.sampleRate ?? 30,
        manualClipName: first.clipName,
        matchReport: first.clip.getSkeletonMatchReport(
          this.characterAsset.skeleton,
        ),
      };
    }
    if (!this.animPlayer || !this.characterAsset) {
      return {
        activeLabel: 'No Preview Asset',
        normalizedTime: 0,
        duration: 1,
        currentTime: 0,
        sampleRate: 60,
        manualClipName: '',
        matchReport: null,
      };
    }
    const summary = this.animPlayer.getActiveSummary();
    const activeManual = this.animPlayer.getActiveManualClip();
    return {
      ...summary,
      sampleRate: activeManual?.sampleRate ?? 60,
      manualClipName: this.animPlayer.manualClipName,
      matchReport: activeManual
        ? activeManual.getSkeletonMatchReport(this.characterAsset.skeleton)
        : null,
    };
  }

  // ==================== Per-Frame Evaluation & Debug Draw ====================

  public evaluateImmediate(): void {
    if (!this.characterAsset || !this.animPlayer || !this.pose) return;
    this.animPlayer.extractRootMotion = this.extractRootMotion;
    this.animPlayer.update(0, this.pose);
    this.pose.computeComponentSpace(this.characterAsset.skeleton);
    for (const sm of this.characterAsset.skinnedMeshes) {
      this.pose.applyToSkinnedMesh(sm, this.characterAsset.skeleton);
    }
    const evalSample = this.animPlayer.lastEvaluatedSample;
    if (evalSample) {
      this.lastCurveValues = evalSample.clip.evaluateAllCurves(
        evalSample.currTime,
      );
      this.notifyRunner.syncForScrub(
        evalSample.clip,
        evalSample.currTime,
        this.notifyCallbacks,
      );
    } else {
      this.lastCurveValues = {};
      this.notifyRunner.reset(this.notifyCallbacks, true);
    }
  }

  public update(rawDt: number, debugFlags: PreviewDebugFlags): void {
    this.debugDraw.clear();

    // Standalone VFX Editor preview mode
    if (this.previewVfxInstance) {
      this.characterRoot.visible = this.vfxShowSilhouette;
      if (!this.vfxPaused && rawDt > 0) {
        this.previewVfxInstance.update(rawDt, this.camera);
      } else {
        this.previewVfxInstance.update(0, this.camera);
      }
      this.debugDraw.flush();
      return;
    }

    if (!this.characterAsset || !this.animPlayer || !this.pose) {
      this.debugDraw.flush();
      return;
    }

    // Multi-actor preview mode (UE PoseSearchDatabaseEditor multi-selection)
    if (this.multiPreviewSpecs.length > 0) {
      const simDt = this.paused ? 0 : rawDt * this.timeScale;
      if (simDt > 0 && this.multiMaxDuration > 1e-4) {
        this.multiPlayTime += simDt;
        if (this.multiPlayTime > this.multiMaxDuration) {
          this.multiPlayTime = this.multiPlayTime % this.multiMaxDuration;
        }
      }

      this.evaluateMultiPreviewActors(debugFlags.showMesh);

      const skeleton = this.characterAsset.skeleton;
      const highlightIdx = this.highlightedBoneName
        ? skeleton.findBoneIndex(this.highlightedBoneName)
        : -1;
      if (debugFlags.showSkeleton || highlightIdx >= 0) {
        for (let i = 0; i < this.activeMultiStates.length; i++) {
          const slot = this.multiActorPool[i];
          this.debugDraw.drawSkeleton(
            slot.pose,
            skeleton,
            slot.root.matrixWorld,
            debugFlags.showJointAxes,
            highlightIdx,
          );
        }
      }

      if (this.multiDebugOverlay) {
        this.multiDebugOverlay(this.debugDraw, this.activeMultiStates);
      }

      this.debugDraw.flush();
      return;
    }

    this.characterAsset.rootObject.visible = debugFlags.showMesh;
    this.animPlayer.extractRootMotion = this.extractRootMotion;

    const simDt = this.paused ? 0 : rawDt * this.timeScale;
    this.animPlayer.update(simDt, this.pose);

    const rm = this.pose.rootMotionDelta;
    if (simDt > 0) {
      this.lastRMDelta = [rm.deltaPos.x, rm.deltaPos.y, rm.deltaPos.z];
      this.lastRMSpeed = rm.deltaPos.length() / simDt;

      // Apply Root Motion displacement in Preview Stage (auto-wrap back to origin if far out)
      if (
        this.extractRootMotion &&
        !this.anchorAtOrigin &&
        rm.deltaPos.lengthSq() > 1e-10
      ) {
        _worldDelta.copy(rm.deltaPos).applyQuaternion(this.previewCharQuat);
        this.previewCharPos.add(_worldDelta);
        this.previewCharQuat.multiply(rm.deltaRot).normalize();
        if (this.previewCharPos.length() > 4.5) {
          this.previewCharPos.set(0, 0, 0);
          this.trailPoints.length = 0;
          this.previewDidTeleport = true;
        }
      }
    }

    const evalSample = this.animPlayer.lastEvaluatedSample;
    if (evalSample) {
      // Reset back to studio origin when a looping root-motion clip wraps around
      if (
        simDt > 0 &&
        evalSample.clip.loop &&
        evalSample.currTime < evalSample.prevTime &&
        evalSample.clip.hasRootMotion
      ) {
        this.previewCharPos.set(0, 0, 0);
        this.previewCharQuat.identity();
        this.trailPoints.length = 0;
        this.previewDidTeleport = true;
      }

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
      } else {
        this.notifyRunner.syncForScrub(
          evalSample.clip,
          evalSample.currTime,
          this.notifyCallbacks,
        );
      }
    } else {
      this.lastCurveValues = {};
      this.notifyRunner.reset(this.notifyCallbacks, true);
    }

    this.characterRoot.position.copy(this.previewCharPos);
    this.characterRoot.quaternion.copy(this.previewCharQuat);
    this.characterRoot.updateMatrixWorld(true);
    _charWorldMat.copy(this.characterRoot.matrixWorld);

    // Keep shadow frustum centered on preview character
    this.mainDirLight.target.position.copy(this.previewCharPos);
    this.mainDirLight.position
      .copy(this.previewCharPos)
      .add(_previewKeyLightOffset);
    this.mainDirLight.target.updateMatrixWorld();
    this.mainDirLight.updateMatrixWorld();

    if (this.previewPipeline) {
      if (this.previewEvalCtx.skeleton !== this.characterAsset.skeleton) {
        this.previewEvalCtx.bindSkeleton(
          this.characterAsset.skeleton,
          this.characterAsset.meta,
        );
      }
      // Follow root motion without overwriting the orbit target placed by panning.
      const dx = this.previewCharPos.x - this.followedPreviewPos.x;
      const dz = this.previewCharPos.z - this.followedPreviewPos.z;
      if (dx || dz) {
        this.target.x += dx;
        this.target.z += dz;
        this.followedPreviewPos.copy(this.previewCharPos);
        this.updateCameraTransform();
      }
      this.previewEvalCtx.dt = simDt;
      this.previewEvalCtx.physics = null;
      this.previewEvalCtx.characterCollider = undefined;
      this.previewEvalCtx.curveValues = this.lastCurveValues;
      this.previewEvalCtx.allowFootIK = false;
      this.previewEvalCtx.allowFootLock = true;
      this.previewEvalCtx.showIKRays = false;
      this.previewEvalCtx.showFootLockDebug = true;
      this.previewEvalCtx.didTeleport = this.previewDidTeleport;
      this.previewDidTeleport = false;
      if (simDt > 1e-5) {
        this.previewCharVel.copy(_worldDelta).divideScalar(simDt);
      } else {
        this.previewCharVel.set(0, 0, 0);
      }
      this.previewEvalCtx.syncWorldTransform(
        this.previewCharPos,
        this.previewCharQuat,
        _charWorldMat,
        this.previewCharVel,
        true,
      );
      this.previewPipeline.evaluatePostPhysics(this.pose, this.previewEvalCtx);
      this.previewPipeline.drawDebug(this.debugDraw, this.previewEvalCtx);
    } else {
      this.pose.computeComponentSpace(this.characterAsset.skeleton);
    }
    for (const sm of this.characterAsset.skinnedMeshes) {
      this.pose.applyToSkinnedMesh(sm, this.characterAsset.skeleton);
    }

    if (simDt > 0 && this.previewCharPos.lengthSq() > 1e-5) {
      this.trailTimer += simDt;
      if (this.trailTimer >= 0.03) {
        this.trailTimer = 0;
        const p = this.previewCharPos.clone();
        p.y += 0.025;
        if (
          this.trailPoints.length === 0 ||
          this.trailPoints[this.trailPoints.length - 1].distanceToSquared(p) >
            0.0004
        ) {
          this.trailPoints.push(p);
          if (this.trailPoints.length > this.maxTrailPoints) {
            this.trailPoints.shift();
          }
        }
      }
    }

    this.emitDebugVisuals(debugFlags);
    this.vfxRuntime.update(simDt, this.camera);
    this.debugDraw.flush();
  }

  private computeSocketWorldMatrix(
    sock: ModelSocketDef,
    out: THREE.Matrix4,
  ): boolean {
    if (!this.characterAsset || !this.pose) return false;
    const boneIdx = this.characterAsset.skeleton.findBoneIndex(sock.boneName);
    if (boneIdx < 0) return false;
    this.pose.getComponentMatrix(boneIdx, _sockBoneCompMat);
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

  private emitDebugVisuals(debugFlags: PreviewDebugFlags): void {
    if (!this.characterAsset || !this.pose) return;
    const skeleton = this.characterAsset.skeleton;
    const highlightIdx = this.highlightedBoneName
      ? skeleton.findBoneIndex(this.highlightedBoneName)
      : -1;

    if (debugFlags.showSkeleton || highlightIdx >= 0) {
      this.debugDraw.drawSkeleton(
        this.pose,
        skeleton,
        _charWorldMat,
        debugFlags.showJointAxes,
        highlightIdx,
      );
    }

    if (debugFlags.showSockets && this.characterAsset.meta?.sockets) {
      for (const sock of this.characterAsset.meta.sockets) {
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

    for (const activeState of this.notifyRunner.getActiveStates()) {
      if (activeState.type === 'HitboxWindow') {
        const radius =
          typeof activeState.payload.radius === 'number'
            ? activeState.payload.radius
            : 0.24;
        const socketName =
          typeof activeState.payload.socket === 'string'
            ? activeState.payload.socket
            : '';
        const boneName =
          typeof activeState.payload.bone === 'string'
            ? activeState.payload.bone
            : '';

        let placed = false;
        if (socketName && this.characterAsset.meta?.sockets) {
          const sock = this.characterAsset.meta.sockets.find(
            (s) => s.name === socketName,
          );
          if (sock && this.computeSocketWorldMatrix(sock, _sockWorldMat)) {
            _hitboxWorldPos.setFromMatrixPosition(_sockWorldMat);
            placed = true;
          }
        }
        if (!placed) {
          let bIdx = boneName ? skeleton.findBoneIndex(boneName) : -1;
          if (bIdx < 0) bIdx = skeleton.findBoneIndex('hand_r');
          if (bIdx < 0) bIdx = skeleton.pelvisBoneIndex;
          if (bIdx >= 0) {
            this.pose.getComponentMatrix(bIdx, _sockBoneCompMat);
            _sockWorldMat.multiplyMatrices(_charWorldMat, _sockBoneCompMat);
            _hitboxWorldPos.setFromMatrixPosition(_sockWorldMat);
            placed = true;
          }
        }
        if (placed) {
          this.debugDraw.drawWireSphere(
            _hitboxWorldPos,
            radius,
            DOJO_PALETTE.red500,
            18,
          );
        }
      }
    }

    if (debugFlags.showRootMotionTrail && this.trailPoints.length >= 2) {
      for (let i = 1; i < this.trailPoints.length; i++) {
        this.debugDraw.addLine(
          this.trailPoints[i - 1],
          this.trailPoints[i],
          DOJO_PALETTE.orange500,
        );
      }
    }

    if (this.customDebugOverlay) {
      const clip = this.animPlayer?.getActiveManualClip() ?? null;
      const t = this.animPlayer?.manualTime ?? 0;
      this.customDebugOverlay(
        this.debugDraw,
        this.previewCharPos,
        this.previewCharQuat,
        clip,
        t,
      );
    }
  }

  public dispose(): void {
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.domElement.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('pointerup', this.onPointerUp);
    this.domElement.removeEventListener('wheel', this.onWheel);
    this.domElement.removeEventListener('contextmenu', this.onContextMenu);
    this.disposeMultiActorPool();
    if (this.previewVfxInstance) {
      this.scene.remove(this.previewVfxInstance.group);
      this.previewVfxInstance.dispose();
      this.previewVfxInstance = null;
    }
    this.notifyVfxBridge.dispose();
    this.vfxRuntime.dispose();
    this.skyRig?.dispose();
    this.skyRig = null;
    this.orbitSurfaces.clear();
    disposeCharacterAsset(this.characterAsset);
    this.characterAsset = null;
  }
}
