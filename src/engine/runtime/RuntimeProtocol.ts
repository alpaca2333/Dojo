import type { ConsoleLevel } from '../ConsoleStore';
import type { DebugFlags, PlayState } from '../DojoEngine';
import type { MotionMatchingDebugSnapshot } from '../motionmatching/schema';
import type { LFPStyleSettings } from '../render/LFPStyleSettings';
import type { RenderFeatures } from '../render/RenderFeatures';
import type { CollisionChannel, EntityDoc, EntityTransformDoc, SceneDocument, Vec3Tuple } from '../scene/SceneTypes';
import type {
  ScriptMeshOverlayParams,
  ScriptPlayerActionStatus,
  ScriptUiLayer,
  ScriptUiPointerEvent,
} from '../scripting/sdk';
import type { GizmoMode, GizmoSpace, TouchGizmoDrag } from '../world/ViewportToolTypes';

export type { GizmoMode, GizmoSpace, TouchGizmoDrag };

/**
 * Fixed offsets into the 60Hz shared `Float32Array` telemetry view exported by the Rust WASM kernel.
 * Reading telemetry directly from linear memory eliminates per-frame JSON serialization & GC churn.
 */
export const enum TelemetrySlot {
  Fps = 0,
  FrameTimeMs = 1,
  PieElapsedTime = 2,
  EntityCount = 3,
  PlayerPosX = 4,
  PlayerPosY = 5,
  PlayerPosZ = 6,
  PlayerSpeedH = 7,
  PlayerGrounded = 8,
  ActiveClipTime = 9,
  ActiveClipDuration = 10,
  MmPoseIndex = 11,
  MmBestCost = 12,
  MmSearchTimeUs = 13,
  VfxActiveParticles = 14,
  VfxActiveInstances = 15,
  PlayerScreenX = 16,
  PlayerScreenY = 17,
  PlayerScreenVisible = 18,
  SlotCount = 32,
}

/** Input key bitmask constants matching `crates/dojo-schema/src/commands.rs`. */
export const enum InputKeyMask {
  None = 0,
  Sprint = 1 << 0,
  Jump = 1 << 1,
  Interact = 1 << 2,
  Dodge = 1 << 3,
  Walk = 1 << 4,
  Crouch = 1 << 5,
  StrafeToggle = 1 << 6,
}

/** JSON asset categories accepted by `dojo_wasm_register_json_asset`. */
export type JsonAssetKind =
  | 'prefab'
  | 'vfx'
  | 'mm_chooser'
  | 'mm_database'
  | 'mm_norm_set'
  | 'mm_schema'
  | 'anim_blueprint';

export type WasmLoadProgress =
  | { phase: 'download'; fraction?: number }
  | { phase: 'compile' }
  | { phase: 'renderer' };

/**
 * Normalized viewport input packet captured by React `ViewportPanel` and forwarded to WASM.
 * Keeping DOM listeners in React guarantees Bevy never steals keyboard focus from CodeMirror / Dockview.
 */
export interface ViewportInputFrame {
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
  pointerX: number;
  pointerY: number;
  pointerDeltaX: number;
  pointerDeltaY: number;
  wheelDeltaY: number;
  buttonsMask: number;
  modifiersMask: number;
  orbitDeltaYaw: number;
  orbitDeltaPitch: number;
  panDeltaX: number;
  panDeltaY: number;
  zoomDelta: number;
  moveAxisX: number;
  moveAxisY: number;
  keysDownMask: number;
  keysPressedMask: number;
}

export interface PreviewActorClipDoc {
  id: string;
  clipPath: string;
  firstSampleTime: number;
  lastSampleTime: number;
  colorHex: string;
}

export interface PreviewVfxNotifyDoc {
  id: string;
  isState: boolean;
  startSec: number;
  endSec: number;
  vfx: string;
  bone: string | null;
  offset: Vec3Tuple;
  rotationDeg: Vec3Tuple;
  scale: number;
  attached: boolean;
  destroyAtEnd: boolean;
}

export interface AnimationPreviewClipDoc {
  clipPath: string;
  durationSec: number;
  looping: boolean;
  extractRootMotion: boolean;
  rootMotionAxes: [boolean, boolean, boolean];
  hitboxes: Array<{ startSec: number; endSec: number; radius: number; bone: string | null; offset: Vec3Tuple }>;
  sockets: Array<{ bone: string; offset: Vec3Tuple }>;
  vfxNotifies?: PreviewVfxNotifyDoc[];
}

export interface PickCandidate {
  entityId: string;
  distance: number;
}

export interface PieScriptTransform {
  entityId: string;
  transform: EntityTransformDoc;
  mask?: number;
}

export interface PieScriptEnabledChange {
  entityId: string;
  enabled: boolean;
}

export interface PhysicsQueryVec3 {
  x: number;
  y: number;
  z: number;
}

export interface PhysicsQueryQuat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export type PhysicsQueryShapeDoc =
  | { kind: 'sphere'; radius: number }
  | { kind: 'box'; halfExtents: PhysicsQueryVec3 }
  | { kind: 'capsule'; halfHeight: number; radius: number };

export interface PhysicsQueryFilterDoc {
  excludeEntityIds?: readonly string[];
  includeEntityIds?: readonly string[];
  requiredTags?: readonly string[];
  anyTags?: readonly string[];
  excludeTags?: readonly string[];
  channels?: readonly CollisionChannel[];
  includeTriggers?: boolean;
  includeSolid?: boolean;
  includeStatic?: boolean;
  includeMovable?: boolean;
  maxHits?: number;
}

export type PhysicsQueryRequest =
  | {
      op: 'raycast' | 'raycastAll';
      origin: PhysicsQueryVec3;
      direction: PhysicsQueryVec3;
      maxDistance: number;
      filter?: PhysicsQueryFilterDoc;
    }
  | {
      op: 'shapeCast' | 'shapeCastAll';
      shape: PhysicsQueryShapeDoc;
      origin: PhysicsQueryVec3;
      direction: PhysicsQueryVec3;
      maxDistance: number;
      rotation?: PhysicsQueryQuat | null;
      filter?: PhysicsQueryFilterDoc;
    }
  | {
      op: 'overlap';
      shape: PhysicsQueryShapeDoc;
      position: PhysicsQueryVec3;
      rotation?: PhysicsQueryQuat | null;
      filter?: PhysicsQueryFilterDoc;
    };

export interface PhysicsQueryHitDoc {
  entityId?: string;
  distance: number;
  point: PhysicsQueryVec3;
  normal: PhysicsQueryVec3;
  isTrigger: boolean;
}

export interface PhysicsQueryResponse {
  hits: PhysicsQueryHitDoc[];
}

export interface PieActionSegmentDoc {
  startTime: number;
  endTime: number;
  playRate?: number;
}

export type PiePlayerActionStatus = ScriptPlayerActionStatus;

export interface PieEntityAnimEvent {
  entityId: string;
  playId: number;
  kind: 'finished' | 'notify';
  notifyType?: string;
  label?: string;
  payload?: Record<string, unknown>;
  time: number;
}

export interface PieScriptStep {
  type: 'PieScriptStep';
  runId: number;
  dt: number;
  elapsedTime: number;
  moveAxisX: number;
  moveAxisY: number;
  keysDownMask: number;
  keysPressedMask: number;
  player: PieScriptTransform | null;
  triggers: { entered: boolean; triggerEntityId: string; otherEntityId: string }[];
  aimWorldPos?: Vec3Tuple | null;
  cameraYaw?: number;
  actionState?: PiePlayerActionStatus | null;
  dynamicEntities?: PieScriptTransform[];
  entityAnimEvents?: PieEntityAnimEvent[];
  uiEvents?: ScriptUiPointerEvent[];
  uiPointer?: [number, number, number, number] | null;
  uiInputCaptured?: boolean;
  uiTouchLayout?: boolean;
}

export interface MotionMatchingProgressEvent {
  type: 'MotionMatchingProgress';
  phase: string;
  progress: number;
  completed: number;
  total: number;
  loadedBytes: number;
  label: string;
}

export interface DamageTextStyle {
  fontSizePx: number;
  fontWeight: number;
  italicShear: number;
  outlineWidth: number;
  defaultOutlineRgba: number;
  letterSpacing: number;
  risePx: number;
  spreadXPx: number;
  spreadYPx: number;
}

export type DamageTextStylePatch = Partial<DamageTextStyle>;

export const DEFAULT_DAMAGE_TEXT_STYLE: Readonly<DamageTextStyle> = Object.freeze({
  fontSizePx: 36,
  fontWeight: 0,
  italicShear: 0,
  outlineWidth: 0.145,
  defaultOutlineRgba: 0x0a0a0ff2,
  letterSpacing: 1.0,
  risePx: 56,
  spreadXPx: 48,
  spreadYPx: 28,
});

function clampDamageStyleNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value < min ? min : value > max ? max : value;
}

export function sanitizeDamageTextStyle(
  base: Readonly<DamageTextStyle>,
  patch: DamageTextStylePatch,
): DamageTextStyle {
  return {
    fontSizePx: clampDamageStyleNumber(patch.fontSizePx, base.fontSizePx, 12, 128),
    fontWeight: clampDamageStyleNumber(patch.fontWeight, base.fontWeight, -0.09, 0.09),
    italicShear: clampDamageStyleNumber(patch.italicShear, base.italicShear, -0.35, 0.45),
    outlineWidth: clampDamageStyleNumber(patch.outlineWidth, base.outlineWidth, 0, 0.28),
    defaultOutlineRgba:
      typeof patch.defaultOutlineRgba === 'number' && Number.isFinite(patch.defaultOutlineRgba)
        ? patch.defaultOutlineRgba >>> 0
        : base.defaultOutlineRgba >>> 0,
    letterSpacing: clampDamageStyleNumber(patch.letterSpacing, base.letterSpacing, 0.6, 1.5),
    risePx: clampDamageStyleNumber(patch.risePx, base.risePx, 10, 240),
    spreadXPx: clampDamageStyleNumber(patch.spreadXPx, base.spreadXPx, 0, 200),
    spreadYPx: clampDamageStyleNumber(patch.spreadYPx, base.spreadYPx, 0, 160),
  };
}

/**
 * Structured low-frequency commands sent from the TypeScript Editor Shell / CommandBus
 * into the Rust `dojo-runtime` kernel (1:1 Serde mirror in `crates/dojo-schema`).
 */
export interface PiePlayerHudHealthDoc {
  current: number;
  max: number;
  ratio: number;
  isDead: boolean;
  lastDamageTime: number;
  lastDamageAmount: number;
  respawnRemaining: number;
}

export interface PiePlayerHudResourceDoc {
  mana: number;
  maxMana: number;
}

export interface PiePlayerHudSkillDoc {
  slot: string;
  keyLabel: string;
  rowName: string;
  displayName: string;
  iconId: string;
  cooldownRemaining: number;
  cooldownTotal: number;
  manaCost: number;
  canAfford: boolean;
  active: boolean;
  pressed: boolean;
  stacks: number;
  isUltimate: boolean;
  accentColor: string;
}

export interface PiePlayerHudDamageIndicatorDoc {
  id: number;
  angleDeg: number;
  ageSec: number;
  durationSec: number;
  intensity: number;
  hitCount: number;
  isOmnidirectional: boolean;
}

export interface PiePlayerHudShieldDoc {
  current: number;
  max: number;
  ratio: number;
  regenerating: boolean;
  regenDelayRemaining: number;
  regenDelayTotal: number;
  lastHitTime: number;
}

export interface PiePlayerHudStateDoc {
  active: boolean;
  elapsedTime: number;
  health: PiePlayerHudHealthDoc | null;
  shield?: PiePlayerHudShieldDoc | null;
  resource: PiePlayerHudResourceDoc | null;
  skills: PiePlayerHudSkillDoc[];
  damageIndicators: PiePlayerHudDamageIndicatorDoc[];
}

export interface ScriptUiPointerInputDoc {
  kind: 'move' | 'down' | 'up' | 'leave';
  button: number;
  x: number;
  y: number;
  viewportW: number;
  viewportH: number;
  shiftKey: boolean;
}

export interface PieHudPointerInputDoc {
  pointerId: number;
  phase: 'down' | 'move' | 'up' | 'cancel';
  x: number;
  y: number;
  viewportW: number;
  viewportH: number;
}

export type RuntimeCommand =
  | { type: 'LoadScene'; sessionId: string; doc: SceneDocument }
  | { type: 'SetActiveViewport'; target: 'edit' | 'pie' | 'preview'; id: string }
  | { type: 'EnterPlayMode'; sessionId: string; scriptRunId?: number }
  | { type: 'ExitPlayMode'; sessionId: string }
  | { type: 'PieScriptsReady'; runId: number }
  | { type: 'ApplyPieScriptTransforms'; runId: number; transforms: PieScriptTransform[] }
  | { type: 'ApplyPieScriptEnabled'; runId: number; changes: PieScriptEnabledChange[] }
  | {
      type: 'PlayPiePlayerAction';
      runId: number;
      actionId: number;
      clipPath: string;
      playRate?: number;
      blendIn?: number;
      blendOut?: number;
      useRootMotion?: boolean;
      lockMovement?: boolean;
      targetYawRad?: number | null;
      turnSpeedDeg?: number;
      segments?: PieActionSegmentDoc[];
      maxDuration?: number;
    }
  | {
      type: 'StartPiePlayerCustomMove';
      runId: number;
      distance: number;
      duration: number;
      yawRad?: number | null;
      useEaseOutCurve?: boolean;
    }
  | { type: 'StopPiePlayerAction'; runId: number; actionId?: number | null; blendOut?: number }
  | { type: 'SetPiePlayerActionRate'; runId: number; actionId: number; playRate: number }
  | { type: 'SetPiePlayerActionRootMotion'; runId: number; actionId: number; useRootMotion: boolean }
  | {
      type: 'PlayPieEntityAnim';
      runId: number;
      entityId: string;
      playId: number;
      clipPath: string;
      looping?: boolean;
      playRate?: number;
      blendIn?: number;
      startTime?: number;
      holdEnd?: boolean;
    }
  | { type: 'StopPieEntityAnim'; runId: number; entityId: string; blendOut?: number }
  | { type: 'SetPieEntityAnimRate'; runId: number; entityId: string; playRate: number }
  | { type: 'SetPieHealthBar'; runId: number; entityId: string; fraction: number; height: number }
  | { type: 'SetPiePlayerHud'; runId: number; hud: PiePlayerHudStateDoc }
  | { type: 'SetPieSpaceJumpEnabled'; runId: number; enabled: boolean }
  | { type: 'ApplyPieEntityImpulse'; runId: number; entityId: string; displacement: Vec3Tuple; duration: number }
  | {
      type: 'PlayPieCameraShake';
      runId: number;
      preset: { durationSec: number; frequencyHz: number; horizontalM: number; verticalM: number; rollDeg: number };
      id?: string;
      loop?: boolean;
    }
  | { type: 'StopPieCameraShake'; runId: number; id: string }
  | {
      type: 'SpawnPieVfx';
      runId: number;
      vfxId: number;
      assetPath: string;
      position: Vec3Tuple;
      rotationDeg?: Vec3Tuple;
      scale?: number;
      intensity?: number;
      looping?: boolean;
      playbackSpeed?: number;
      seed?: number;
      autoDestroy?: boolean;
      parentEntityId?: string | null;
      boneName?: string | null;
      offset?: Vec3Tuple;
      params?: Record<string, unknown>;
    }
  | {
      type: 'UpdatePieVfx';
      runId: number;
      vfxId: number;
      position?: Vec3Tuple;
      rotationDeg?: Vec3Tuple;
      scale?: number;
      intensity?: number;
      params?: Record<string, unknown>;
    }
  | { type: 'StopPieVfx'; runId: number; vfxId: number; graceful?: boolean }
  | {
      type: 'SpawnPieDynamicSphere';
      runId: number;
      entityId: string;
      position: Vec3Tuple;
      velocity: Vec3Tuple;
      radius?: number;
      angularDamping?: number;
      linearDamping?: number;
      gravityScale?: number;
      lockRotations?: boolean;
      color?: string;
      visible?: boolean;
    }
  | { type: 'DestroyPieDynamicEntity'; runId: number; entityId: string }
  | { type: 'PreloadPieModel'; runId: number; modelPath: string }
  | {
      type: 'SpawnPieDynamicModel';
      runId: number;
      entityId: string;
      modelPath: string;
      position: Vec3Tuple;
      rotation?: [number, number, number, number];
      scale?: Vec3Tuple;
      velocity?: Vec3Tuple;
      angularVelocity?: Vec3Tuple;
      colliderSize?: Vec3Tuple;
      colliderOffset?: Vec3Tuple;
      mass?: number;
      friction?: number;
      restitution?: number;
      linearDamping?: number;
      angularDamping?: number;
      gravityScale?: number;
      worldOnlyCollision?: boolean;
      castShadow?: boolean;
      receiveShadow?: boolean;
      visible?: boolean;
      materialOverrides?: ReadonlyArray<{ slot: string; material: string }>;
    }
  | {
      type: 'SetPieEntityPresentation';
      runId: number;
      entityId: string;
      visible: boolean;
      physicsEnabled: boolean;
    }
  | { type: 'SetPaused'; paused: boolean }
  | { type: 'StepPieFrame'; dt?: number }
  | { type: 'SetTimeScale'; scale: number }
  | { type: 'SelectEntity'; sessionId: string; entityId: string | null }
  | { type: 'ApplyEntityTransform'; sessionId: string; entityId: string; transform: EntityTransformDoc }
  | { type: 'SetGizmoMode'; mode: GizmoMode }
  | { type: 'SetGizmoSpace'; space: GizmoSpace }
  | { type: 'SetGizmoSnap'; enabled: boolean }
  | { type: 'GizmoPointerHover'; ndcX: number; ndcY: number }
  | { type: 'GizmoPointerDown'; ndcX: number; ndcY: number }
  | { type: 'GizmoPointerMove'; ndcX: number; ndcY: number }
  | { type: 'GizmoPointerUp' }
  | { type: 'GizmoPointerCancel' }
  | { type: 'SetLfpStyle'; settings: Partial<LFPStyleSettings> }
  | { type: 'SetDamageTextStyle'; style: DamageTextStylePatch }
  | { type: 'SetRenderFeatures'; features: RenderFeatures }
  | { type: 'SetDebugFlags'; flags: Partial<DebugFlags> }
  | { type: 'ResetCamera' }
  | { type: 'ResetPreviewCamera'; ownerId: string; distance?: number; pitch?: number }
  | { type: 'FocusEntity'; entityId: string }
  | { type: 'OrbitCamera'; deltaYaw: number; deltaPitch: number }
  | { type: 'LookEditorCamera'; target: 'edit' | 'preview'; id: string; deltaYaw: number; deltaPitch: number }
  | { type: 'SetEditorCameraMovement'; target: 'edit' | 'preview'; id: string; direction: Vec3Tuple; levelForward?: boolean }
  | { type: 'PanCamera'; deltaX: number; deltaY: number; viewportHeight?: number }
  | { type: 'ZoomCamera'; delta: number }
  | { type: 'PickEntityAt'; ndcX: number; ndcY: number; requestId: number }
  | { type: 'PickSceneDropPoint'; sessionId: string; ndcX: number; ndcY: number; requestId: number }
  | { type: 'SpawnPreview'; ownerId: string; assetKind: string; assetPath: string }
  | { type: 'ReleasePreview'; ownerId: string }
  | { type: 'SetPreviewGroundVisible'; visible: boolean }
  | { type: 'SeekPreview'; ownerId: string; timeSec: number }
  | { type: 'GetClothDiagnostics'; requestId: number }
  | { type: 'SetPieMeshOverlay'; runId: number; entityId: string; selection: import('../assets/MeshOverlay').MeshOverlayOverride }
  | { type: 'SetPieOverlayParams'; runId: number; entityId: string; params: ScriptMeshOverlayParams }
  | { type: 'SetPieScriptUiLayer'; runId: number; layer: ScriptUiLayer }
  | { type: 'RemovePieScriptUiLayer'; runId: number; layerId: string }
  | { type: 'PieUiPointer'; input: ScriptUiPointerInputDoc }
  | { type: 'PieHudPointer'; input: PieHudPointerInputDoc }
  | { type: 'SetPieHudMobileMode'; enabled: boolean }
  | { type: 'ConfigureClothPreview'; ownerId: string; cloth: import('../assets/ClothAsset').ClothDocument | null; physics: import('../assets/ClothAsset').PhysicsAsset | null; showProxy: boolean; showColliders: boolean; simulate: boolean; reset?: boolean }
  | { type: 'SetPreviewModel'; ownerId: string; modelPath: string | null; rootBone: string }
  | { type: 'SetAnimationPreview'; ownerId: string; clip: AnimationPreviewClipDoc | null }
  | { type: 'SetPreviewActors'; ownerId: string; actors: PreviewActorClipDoc[]; timeSec: number }
  | { type: 'InvalidateAsset'; assetPath: string };

/**
 * Low-frequency structured events emitted by the Rust runtime back to the React Editor Shell.
 */
export type RuntimeEvent =
  | { type: 'RenderFeaturesChanged'; features: RenderFeatures }
  | { type: 'ClothDiagnostics'; requestId: number; instances: Array<Record<string, unknown>> }
  | { type: 'Ready'; backend: string; adapterName: string }
  | { type: 'SceneLoaded'; sessionId: string; entityCount: number }
  | { type: 'PlayStateChanged'; sessionId: string; playState: PlayState }
  | { type: 'PickResult'; requestId: number; candidates: PickCandidate[] }
  | { type: 'SceneDropPointResult'; requestId: number; position: Vec3Tuple | null }
  | { type: 'GizmoHoverChanged'; axis: string | null }
  | { type: 'EntityTransformPreview'; sessionId: string; entityId: string; transform: EntityTransformDoc }
  | { type: 'EntityTransformCommitted'; sessionId: string; entityId: string; before: EntityTransformDoc; transform: EntityTransformDoc; transactionId: string }
  | { type: 'ConsoleLog'; level: ConsoleLevel; channel: string; source: string; message: string; entityId?: string; scriptPath?: string; line?: number }
  | { type: 'PlayerPoseSummary'; position: Vec3Tuple; grounded: boolean }
  | { type: 'PieScriptMount'; runId: number; entities: EntityDoc[] }
  | PieScriptStep
  | { type: 'PieVirtualKey'; code: string; down: boolean }
  | { type: 'MotionMatchingSnapshot'; snapshot: MotionMatchingDebugSnapshot }
  | MotionMatchingProgressEvent
  | {
      type: 'ModelLoadStatus';
      pending: number;
      activePath: string | null;
      failedPath: string | null;
      error: string | null;
    };

export type RuntimeRequestMap = {
  PickEntityAt: { type: 'PickEntityAt'; ndcX: number; ndcY: number };
  PickSceneDropPoint: { type: 'PickSceneDropPoint'; sessionId: string; ndcX: number; ndcY: number };
  GetClothDiagnostics: { type: 'GetClothDiagnostics' };
};

export type RuntimeRequestType = keyof RuntimeRequestMap;

export type RuntimeResponseEvent = Extract<
  RuntimeEvent,
  { type: 'PickResult' | 'SceneDropPointResult' | 'ClothDiagnostics' }
>;

export type RuntimeResponseMap = {
  PickEntityAt: Extract<RuntimeEvent, { type: 'PickResult' }>;
  PickSceneDropPoint: Extract<RuntimeEvent, { type: 'SceneDropPointResult' }>;
  GetClothDiagnostics: Extract<RuntimeEvent, { type: 'ClothDiagnostics' }>;
};
