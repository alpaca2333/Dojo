import type { ConsoleLevel } from '../ConsoleStore';
import type { DebugFlags, EngineSnapshot, PlayState, WorkspaceMode } from '../DojoEngine';
import type { MotionMatchingDebugSnapshot } from '../motionmatching/schema';
import type { LFPStyleSettings } from '../render/LFPStyleSettings';
import type { EntityDoc, EntityTransformDoc, SceneDocument, Vec3Tuple } from '../scene/SceneTypes';
import type { GizmoMode, GizmoSpace, TouchGizmoDrag } from '../world/ViewportToolTypes';

export type { GizmoMode, GizmoSpace, TouchGizmoDrag };

export type RuntimeBackendKind = 'webgl-three' | 'wgpu-native';

/**
 * Resolves the active 3D runtime backend.
 * Phase 6 cutover: Dojo runs unconditionally on the Rust/Bevy WebGPU WASM kernel (`'wgpu-native'`).
 */
export function resolveRuntimeBackendFromUrl(): RuntimeBackendKind {
  return 'wgpu-native';
}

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

export interface AnimationPreviewClipDoc {
  clipPath: string;
  durationSec: number;
  looping: boolean;
  extractRootMotion: boolean;
  rootMotionAxes: [boolean, boolean, boolean];
  hitboxes: Array<{ startSec: number; endSec: number; radius: number; bone: string | null; offset: Vec3Tuple }>;
  sockets: Array<{ bone: string; offset: Vec3Tuple }>;
}

export interface PickCandidate {
  entityId: string;
  distance: number;
}

export interface PieScriptTransform {
  entityId: string;
  transform: EntityTransformDoc;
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
}

/**
 * Structured low-frequency commands sent from the TypeScript Editor Shell / CommandBus
 * into the Rust `dojo-runtime` kernel (1:1 Serde mirror in `crates/dojo-schema`).
 */
export type RuntimeCommand =
  | { type: 'LoadScene'; sessionId: string; doc: SceneDocument }
  | { type: 'SetActiveViewport'; target: 'edit' | 'pie' | 'preview'; id: string }
  | { type: 'EnterPlayMode'; sessionId: string; scriptRunId?: number }
  | { type: 'ExitPlayMode'; sessionId: string }
  | { type: 'PieScriptsReady'; runId: number }
  | { type: 'ApplyPieScriptTransforms'; runId: number; transforms: PieScriptTransform[] }
  | { type: 'SetPaused'; paused: boolean }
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
  | { type: 'SeekPreview'; ownerId: string; timeSec: number }
  | { type: 'GetClothDiagnostics'; requestId: number }
  | { type: 'ConfigureClothPreview'; ownerId: string; cloth: import('../assets/ClothAsset').ClothDocument | null; physics: import('../assets/ClothAsset').PhysicsAsset | null; showProxy: boolean; showColliders: boolean; simulate: boolean; reset?: boolean }
  | { type: 'SetPreviewModel'; ownerId: string; modelPath: string | null; rootBone: string }
  | { type: 'SetAnimationPreview'; ownerId: string; clip: AnimationPreviewClipDoc | null }
  | { type: 'SetPreviewActors'; ownerId: string; actors: PreviewActorClipDoc[]; timeSec: number }
  | { type: 'InvalidateAsset'; assetPath: string };

/**
 * Low-frequency structured events emitted by the Rust runtime back to the React Editor Shell.
 */
export type RuntimeEvent =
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
  | { type: 'MotionMatchingSnapshot'; snapshot: MotionMatchingDebugSnapshot }
  | {
      type: 'MotionMatchingProgress';
      phase: string;
      progress: number;
      completed: number;
      total: number;
      loadedBytes: number;
      label: string;
    }
  | {
      type: 'ModelLoadStatus';
      pending: number;
      activePath: string | null;
      failedPath: string | null;
      error: string | null;
    };

/**
 * Backend-agnostic contract between the React/Dockview editor shell and the 3D engine runtime.
 * Implemented by legacy `DojoEngine` (Three.js) and `NativeWasmRuntimeBridge` (Rust/Bevy WASM).
 */
export interface IDojoRuntimeBridge {
  readonly backendKind: RuntimeBackendKind;
  subscribe(listener: () => void): () => void;
  getSnapshot(): EngineSnapshot;
  attachViewport(hostEl: HTMLElement): void;
  detachViewport(hostEl: HTMLElement): void;
  setWorkspaceMode(mode: WorkspaceMode): void;
  setLFPStyleSettings(patch: Partial<LFPStyleSettings>): void;
  setDebugFlags(patch: Partial<DebugFlags>): void;
  resetCamera(): void;
  dispose(): void;
}
