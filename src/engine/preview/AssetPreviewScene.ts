import * as THREE from 'three';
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
import { DOJO_PALETTE } from '../../theme/palette';
import {
  applyLFPStyleToHierarchy,
  LFPStyleSharedUniforms,
} from '../render/LFPStyleMaterial';

export interface PreviewDebugFlags {
  showMesh: boolean;
  showSkeleton: boolean;
  showJointAxes: boolean;
  showSockets: boolean;
  showRootMotionTrail: boolean;
}

export type PreviewCustomDebugOverlay = (
  debugDraw: DebugDraw,
  rootPos: THREE.Vector3,
  rootQuat: THREE.Quaternion,
  activeClip: DojoAnimClip | null,
  currentTime: number,
) => void;

const _offset = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _camUp = new THREE.Vector3();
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
const _previewKeyLightOffset = new THREE.Vector3(3.5, 6.2, 4.2);

/**
 * Isolated Studio Preview Scene for Model & Animation Asset Editors.
 * Completely decoupled from the Playground game world, physics simulation, and player state.
 */
export class AssetPreviewScene {
  public readonly scene = new THREE.Scene();
  public readonly camera: THREE.PerspectiveCamera;
  public readonly debugDraw = new DebugDraw(14000);
  public readonly mainDirLight: THREE.DirectionalLight;
  public readonly localPointLights: THREE.PointLight[] = [];

  private readonly domElement: HTMLElement;
  private readonly lfpUniforms: LFPStyleSharedUniforms;
  private readonly characterRoot = new THREE.Group();
  private readonly notifyRunner = new AnimNotifyRunner();

  private characterAsset: DojoCharacterAsset | null = null;
  private animPlayer: AnimPlayer | null = null;
  private pose: Pose | null = null;
  private activeClip: DojoAnimClip | null = null;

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
  private readonly trailPoints: THREE.Vector3[] = [];
  private readonly maxTrailPoints = 140;
  private trailTimer = 0;
  private customDebugOverlay: PreviewCustomDebugOverlay | null = null;

  // Orbit / Pan / Zoom Studio Camera state
  public cameraEnabled = false;
  private yaw = 0.45;
  private pitch = 0.22;
  private distance = 3.1;
  private readonly target = new THREE.Vector3(0, 0.96, 0);
  private dragMode: 'none' | 'orbit' | 'pan' = 'none';
  private lastPointerX = 0;
  private lastPointerY = 0;

  private readonly onNotifyChanged: () => void;
  private readonly notifyCallbacks: AnimNotifyCallbacks = {
    onNotify: () => this.onNotifyChanged(),
    onStateBegin: () => this.onNotifyChanged(),
    onStateEnd: () => this.onNotifyChanged(),
  };

  constructor(
    aspect: number,
    domElement: HTMLElement,
    lfpUniforms: LFPStyleSharedUniforms,
    onNotifyChanged: () => void,
  ) {
    this.domElement = domElement;
    this.lfpUniforms = lfpUniforms;
    this.onNotifyChanged = onNotifyChanged;

    this.camera = new THREE.PerspectiveCamera(42, aspect, 0.05, 100);
    this.scene.background = new THREE.Color(0x16161a);
    this.scene.fog = new THREE.FogExp2(0x16161a, 0.032);

    this.mainDirLight = this.setupStudioStage();
    this.scene.add(this.characterRoot);

    this.bindCameraEvents();
    this.updateCameraTransform();

    // Seed with procedural mannequin until an asset is explicitly mounted
    this.mountCharacter(createProceduralMannequin(), false);
  }

  private setupStudioStage(): THREE.DirectionalLight {
    // Neutral studio hemisphere
    const hemi = new THREE.HemisphereLight(0xf6f7fb, 0x24262e, 0.85);
    hemi.position.set(0, 12, 0);
    this.scene.add(hemi);

    // Key directional light with tight high-res shadow frustum around character
    const dir = new THREE.DirectionalLight(0xffffff, 2.35);
    dir.position.set(3.5, 6.2, 4.2);
    dir.castShadow = true;
    dir.shadow.mapSize.set(2048, 2048);
    dir.shadow.camera.near = 0.5;
    dir.shadow.camera.far = 22;
    const d = 3.2;
    dir.shadow.camera.left = -d;
    dir.shadow.camera.right = d;
    dir.shadow.camera.top = d;
    dir.shadow.camera.bottom = -d;
    dir.shadow.bias = -0.0002;
    dir.shadow.normalBias = 0.012;
    this.scene.add(dir);
    this.scene.add(dir.target);

    // Subtle cool studio rim accent light
    const rimFill = new THREE.PointLight(DOJO_PALETTE.blue400, 2.2, 8.0, 1.5);
    rimFill.position.set(-2.6, 2.0, -2.4);
    this.scene.add(rimFill);
    this.localPointLights.push(rimFill);

    // Subtle warm key bounce light
    const warmFill = new THREE.PointLight(DOJO_PALETTE.orange400, 1.1, 7.0, 1.6);
    warmFill.position.set(2.4, 1.2, -1.6);
    this.scene.add(warmFill);
    this.localPointLights.push(warmFill);

    // Studio floor disc (receives shadows & participates in LFPStyle Env GBuffer)
    const stageGroup = new THREE.Group();
    stageGroup.name = 'PreviewStudioStage';

    const floorGeom = new THREE.CylinderGeometry(8.5, 8.5, 0.06, 64);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x1d1e23,
      roughness: 0.88,
      metalness: 0.05,
    });
    const floor = new THREE.Mesh(floorGeom, floorMat);
    floor.position.y = -0.03;
    floor.receiveShadow = true;
    stageGroup.add(floor);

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

    applyLFPStyleToHierarchy(stageGroup, this.lfpUniforms, {
      isCharacter: false,
    });
    this.scene.add(stageGroup);

    // Studio reference grid (1m major / 0.5m minor)
    const grid = new THREE.GridHelper(14, 28, 0x343846, 0x22242c);
    grid.position.y = 0.001;
    this.scene.add(grid);

    return dir;
  }

  // ==================== Studio Orbit / Pan / Zoom Camera ====================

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
      this.yaw -= dx * 0.0065;
      this.pitch = THREE.MathUtils.clamp(
        this.pitch + dy * 0.0055,
        -0.55,
        1.42,
      );
    } else if (this.dragMode === 'pan') {
      const panScale = this.distance * 0.0016;
      this.camera.updateMatrixWorld();
      _camRight.setFromMatrixColumn(this.camera.matrixWorld, 0);
      _camUp.setFromMatrixColumn(this.camera.matrixWorld, 1);
      this.target.addScaledVector(_camRight, -dx * panScale);
      this.target.addScaledVector(_camUp, dy * panScale);
      this.target.y = THREE.MathUtils.clamp(this.target.y, 0.1, 3.0);
    }
    this.updateCameraTransform();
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
    this.distance = THREE.MathUtils.clamp(
      this.distance * Math.exp(e.deltaY * 0.0012),
      0.65,
      9.0,
    );
    this.updateCameraTransform();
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
    const prev = this.characterAsset;
    this.characterRoot.clear();
    if (prev && prev !== asset) {
      disposeCharacterAsset(prev);
    }

    this.characterAsset = asset;
    applyLFPStyleToHierarchy(asset.rootObject, this.lfpUniforms, {
      isCharacter: true,
      normalizeRoughnessToLFP: true,
    });
    this.characterRoot.add(asset.rootObject);

    this.notifyRunner.reset(this.notifyCallbacks, true);
    this.animPlayer = new AnimPlayer(asset.skeleton, asset.clips);
    this.animPlayer.mode = 'manual_clip';
    this.animPlayer.extractRootMotion = this.extractRootMotion;

    this.pose = new Pose(asset.skeleton.boneCount);
    this.highlightedBoneName = null;
    this.resetTransform();

    if (preserveClip && this.activeClip) {
      this.animPlayer.showBindPose = false;
      this.animPlayer.setManualOverrideClip(this.activeClip);
    } else {
      this.activeClip = null;
      this.animPlayer.showBindPose = true;
    }
    this.evaluateImmediate();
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

  public seek(time: number): void {
    if (!this.animPlayer) return;
    if (time <= 0.001) {
      this.resetTransform();
    }
    this.animPlayer.seekManualClip(time);
    this.evaluateImmediate();
  }

  public stepFrames(deltaFrames: number): void {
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
    this.characterRoot.position.copy(this.previewCharPos);
    this.characterRoot.quaternion.copy(this.previewCharQuat);
    this.characterRoot.updateMatrixWorld(true);
  }

  public clearNotifyLogs(): void {
    this.notifyRunner.clearLogs();
  }

  public setCustomDebugOverlay(overlay: PreviewCustomDebugOverlay | null): void {
    this.customDebugOverlay = overlay;
  }

  public getCurrentTime(): number {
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
    if (!this.characterAsset || !this.animPlayer || !this.pose) {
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

    this.pose.computeComponentSpace(this.characterAsset.skeleton);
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
    disposeCharacterAsset(this.characterAsset);
    this.characterAsset = null;
  }
}
