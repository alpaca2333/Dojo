import {
  AnimQuat,
  AnimVec3,
  createIdentityMat4,
} from './anim/AnimMath';
import { DojoAnimClip, SkeletonMatchReport } from './anim/AnimClip';
import { AnimGraphMode } from './anim/AnimPlayer';
import {
  AnimNotifyRunner,
  type ActiveNotifyStateSnapshot,
  type FiredNotifyLog,
} from './anim/AnimNotifyRunner';
import type { DanimDocument } from './anim/DanimFormat';
import {
  BoneDef,
  BoneRetargetingMode,
  DojoSkeleton,
} from './anim/Skeleton';
import {
  AnimBlueprintDebugSnapshot,
  AnimBlueprintDoc,
  EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
  FootLockNodeParams,
  compileAnimBlueprint,
  createDefaultAnimBlueprintDoc,
} from './anim/pipeline/schema';
import {
  ByteDownloadProgress,
  dojoAssetManager,
  isAbortError,
} from './assets/DojoAssetManager';
import { parseGlbForImport } from './assets/GlbPureParser';
import {
  DojoModelMeta,
  createDefaultModelMeta,
  normalizeModelMeta,
} from './assets/ModelMeta';
import { dojoConsole } from './ConsoleStore';
import {
  CharacterRotationMode,
  MotionGait,
  MotionMatchingDebugSnapshot,
  MotionMatchingRuntimeOverrides,
  dojoMotionAssetCache,
} from './motionmatching/schema';
import type { MultiPreviewActorSpec, PreviewCustomDebugOverlay } from './preview/PreviewTypes';
import mannequinRig from './preview/mannequin-rig.json';
import {
  DEFAULT_LFP_STYLE_SETTINGS,
  LFPStyleSettings,
} from './render/LFPStyleSettings';
import {
  AnimationPreviewClipDoc,
  type DamageTextStyle,
  type DamageTextStylePatch,
  DEFAULT_DAMAGE_TEXT_STYLE,
  InputKeyMask,
  PickCandidate,
  PreviewActorClipDoc,
  RuntimeEvent,
  sanitizeDamageTextStyle,
  TelemetrySlot,
} from './runtime/RuntimeProtocol';
import { PieScriptCoordinator } from './runtime/BrowserPieScripts';
import type { PiePlayerHudStore } from './runtime/PiePlayerHudStore';
import {
  WasmAssetBridge,
  ensureSharedWasmAssetBridge,
} from './runtime/WasmAssetBridge';
import { WasmMotionLoader } from './runtime/WasmMotionLoader';
import {
  WasmRuntimeKernel,
  ensureSharedWasmKernel,
} from './runtime/WasmRuntimeKernel';
import { resolveScenePrefabs } from './scene/PrefabResolver';
import {
  ComponentDoc,
  EntityMobility,
  EntityTransformDoc,
  SceneDocument,
  Vec3Tuple,
  WorldSettingsDoc,
  cloneSceneDoc,
  createDefaultWorldSettings,
  resolveEntityMobilities,
} from './scene/SceneTypes';
import {
  ScreenMessageItem,
  ScreenMessageManager,
  ScreenMessageOptions,
} from './ScreenMessageManager';
import {
  VfxDocument,
  dojoVfxDocCache,
} from './vfx/schema';
import type {
  GizmoMode,
  GizmoSpace,
  TouchGizmoDrag,
} from './world/ViewportToolTypes';
import { editorPreferences } from './settings/EditorPreferencesStore';
import {
  isDamageTextStyleCustomized,
  projectSettings,
} from './settings/ProjectSettingsStore';

export type { CharacterRotationMode, MotionGait };

export { DEFAULT_SCENE_PATH } from './runtime/WasmAssetBridge';
export const DEFAULT_PLAYGROUND_MODEL_PATH = 'models/SKM_UEFN_Mannequin.glb';
export const DEFAULT_ANIM_BLUEPRINT_PATH =
  'motion/ABP_GASP_Locomotion.dabp.json';
export const DEFAULT_MOTION_MATCHING_DB_PATH =
  'motion/gasp_dense/CHT_GASP_Dense.dchooser.json';

export type WorkspaceMode =
  | 'playground'
  | 'scene_editor'
  | 'prefab_editor'
  | 'script_editor'
  | 'model_editor'
  | 'material_editor'
  | 'anim_editor'
  | 'schema_editor'
  | 'motion_db_editor'
  | 'normalization_set_editor'
  | 'chooser_editor'
  | 'anim_blueprint_editor'
  | 'vfx_editor'
  | 'data_asset_editor'
  | 'data_table_editor';

export type PlayState = 'edit' | 'playing' | 'paused';

export interface MeshPartSummary {
  name: string;
  vertices: number;
  triangles: number;
}

export interface DojoCharacterAsset {
  name: string;
  assetPath?: string;
  skeleton: DojoSkeleton;
  clips: DojoAnimClip[];
  meta?: DojoModelMeta;
  meshSummaries?: MeshPartSummary[];
  materialNames?: string[];
  textureNames?: string[];
}

export interface SceneSessionEntitySummary {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly enabled: boolean;
  readonly mobility: EntityMobility;
  readonly tags: readonly string[];
  readonly sourcePrefabPath?: string | null;
  readonly prefabInstanceRootId?: string;
  readonly sourcePrefabEntityId?: string;
  readonly isPrefabChild?: boolean;
  transform: EntityTransformDoc;
  readonly components: readonly ComponentDoc[];
}

export interface SceneSession {
  readonly id: string;
  readonly kind: 'scene' | 'prefab';
  doc: SceneDocument;
  entities: SceneSessionEntitySummary[];
  playState: PlayState;
  selectedEntityId: string | null;
  hasPlayer: boolean;
  pieElapsedTime: number;
  lfpStyle: LFPStyleSettings;
  onTransformPreview?: (entityId: string, transform: EntityTransformDoc) => void;
  onTransformCommit?: (
    entityId: string,
    before: EntityTransformDoc,
    after: EntityTransformDoc,
  ) => void;
}

export interface DebugFlags {
  showMesh: boolean;
  showSkeleton: boolean;
  showJointAxes: boolean;
  showSockets: boolean;
  showCapsule: boolean;
  showRootMotionTrail: boolean;
  showRootTrajectory: boolean;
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
  /** Mean runtime frame interval over the FPS sample window (first tick until sampled). */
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
const ZERO_VEC3: [number, number, number] = [0, 0, 0];
const UI_TELEMETRY_INTERVAL_MS = 1000 / 60;

function tuplesEqual3(
  a: [number, number, number],
  b: [number, number, number],
): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function snapshotsShallowEqual(a: EngineSnapshot, b: EngineSnapshot): boolean {
  return (
    a.ready === b.ready &&
    a.workspaceMode === b.workspaceMode &&
    a.playState === b.playState &&
    a.activeSceneSessionId === b.activeSceneSessionId &&
    a.activeWorldEntityCount === b.activeWorldEntityCount &&
    a.pieElapsedTime === b.pieElapsedTime &&
    // FPS is pushed via isolated `subscribeFps` so 1-FPS jitter never re-renders App/workspace trees.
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
    tuplesEqual3(a.position, b.position) &&
    a.speedHorizontal === b.speedHorizontal &&
    tuplesEqual3(a.lastRootMotionDelta, b.lastRootMotionDelta) &&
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

function getModelMetaPath(modelPath: string): string {
  return modelPath.replace(/\.(glb|gltf)$/i, '') + '.dmesh.json';
}

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function createFallbackRootSkeleton(rootName = 'root'): DojoSkeleton {
  const bones: BoneDef[] = [
    {
      index: 0,
      name: rootName,
      parentIndex: -1,
      bindPos: new AnimVec3(0, 0, 0),
      bindRot: new AnimQuat(0, 0, 0, 1),
      bindScale: new AnimVec3(1, 1, 1),
      inverseBindMatrix: createIdentityMat4(),
      retargetingMode: 'Animation',
    },
  ];
  return new DojoSkeleton(bones, new Int32Array([0]), 0, 0);
}

function createProceduralHumanoidSkeleton(): DojoSkeleton {
  // The native PSDB fallback rig uses the same bind pose and bone names.
  const specs = mannequinRig as Array<[string, number, [number, number, number]]>;
  const bones: BoneDef[] = specs.map(([name, parentIndex, p], index) => ({
    index,
    name,
    parentIndex,
    bindPos: new AnimVec3(p[0], p[1], p[2]),
    bindRot: new AnimQuat(0, 0, 0, 1),
    bindScale: new AnimVec3(1, 1, 1),
    inverseBindMatrix: createIdentityMat4(),
    retargetingMode: index === 1 ? 'AnimationScaled' : 'Animation',
  }));
  const indices = new Int32Array(bones.length);
  for (let i = 0; i < bones.length; i++) indices[i] = i;
  return new DojoSkeleton(bones, indices, 0, 1);
}

export function createProceduralMannequinAsset(): DojoCharacterAsset {
  const skeleton = createProceduralHumanoidSkeleton();
  return {
    name: 'Procedural Mannequin',
    assetPath: undefined,
    skeleton,
    clips: [],
    meta: createDefaultModelMeta('Procedural Mannequin', skeleton),
    meshSummaries: EMPTY_MESHES,
    materialNames: EMPTY_STRINGS,
  };
}

/** Motion or State Machine blueprint source to fetch when entering PIE. Edit mode must not call this to preload. */
function extractPieMotionAssetPath(doc: SceneDocument): string | null {
  const { entities } = resolveScenePrefabs(doc, (p) =>
    dojoAssetManager.getCachedPrefabDoc(p),
  );
  const normRel = (raw: unknown): string =>
    typeof raw === 'string'
      ? raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^assets\//, '')
      : '';
  let hasController = false;
  let motionAsset: string | null = null;
  for (const entity of entities) {
    if (entity.enabled === false) continue;
    for (const comp of entity.components ?? []) {
      if (comp.enabled === false) continue;
      if (comp.type === 'characterController') hasController = true;
      if (comp.type !== 'animPipeline' || motionAsset) continue;
      const mode = comp.props?.animMode;
      if (mode === 'state_machine') {
        const bp = normRel(comp.props?.blueprintAsset ?? comp.props?.blueprint);
        if (bp) motionAsset = bp;
        continue;
      }
      if (typeof mode === 'string' && mode.length > 0 && mode !== 'motion_matching') continue;
      const norm = normRel(comp.props?.motionAsset);
      if (norm) {
        motionAsset = norm;
        continue;
      }
      const bp = normRel(comp.props?.blueprintAsset ?? comp.props?.blueprint);
      if (bp) motionAsset = bp;
    }
  }
  return hasController && motionAsset ? motionAsset : null;
}

function buildSessionEntities(doc: SceneDocument): {
  entities: SceneSessionEntitySummary[];
  hasPlayer: boolean;
} {
  const resolved = resolveScenePrefabs(doc, (p) =>
    dojoAssetManager.getCachedPrefabDoc(p),
  );
  const mobilities = resolveEntityMobilities(resolved.entities);
  let hasPlayer = false;
  const entities: SceneSessionEntitySummary[] = resolved.entities.map((e) => {
    const comps = e.components ?? [];
    if (
      comps.some(
        (c) =>
          c.enabled !== false &&
          (c.type === 'playerSpawn' || c.type === 'characterController'),
      )
    ) {
      hasPlayer = true;
    }
    return {
      id: e.id,
      name: e.name,
      parentId: e.parentId ?? null,
      enabled: e.enabled !== false,
      mobility: mobilities.get(e.id) ?? 'static',
      tags: e.tags ? [...e.tags] : [],
      sourcePrefabPath: e.sourcePrefabPath ?? e.prefab ?? null,
      prefabInstanceRootId: e.prefabInstanceRootId,
      sourcePrefabEntityId: e.sourcePrefabEntityId,
      isPrefabChild: e.isPrefabChild,
      transform: {
        position: [...e.transform.position] as [number, number, number],
        rotation: [...e.transform.rotation] as [number, number, number],
        scale: [...e.transform.scale] as [number, number, number],
      },
      components: comps,
    };
  });
  return { entities, hasPlayer };
}

function hexToCss(hex: number): string {
  return `#${(hex & 0xffffff).toString(16).padStart(6, '0')}`;
}

function has3dPreviewViewport(mode: WorkspaceMode): boolean {
  return (
    mode !== 'scene_editor' &&
    mode !== 'prefab_editor' &&
    mode !== 'playground' &&
    mode !== 'script_editor' &&
    mode !== 'data_asset_editor' &&
    mode !== 'data_table_editor'
  );
}

function vfxPreviewAssetKey(ownerId: string): string {
  return `vfx_preview:${ownerId}`;
}

function resolvePreviewAssetKind(mode: WorkspaceMode): string {
  switch (mode) {
    case 'model_editor':
      return 'model';
    case 'material_editor':
      return 'material';
    case 'anim_editor':
      return 'animation';
    case 'vfx_editor':
      return 'vfx';
    case 'motion_db_editor':
      return 'motion_db';
    case 'schema_editor':
      return 'pose_schema';
    case 'anim_blueprint_editor':
      return 'anim_blueprint';
    default:
      return 'model';
  }
}

export const DEFAULT_DEBUG_FLAGS: Readonly<DebugFlags> = Object.freeze({
  showMesh: true,
  showSkeleton: false,
  showJointAxes: false,
  showSockets: false,
  showCapsule: false,
  showRootMotionTrail: false,
  showRootTrajectory: true,
  showIKRays: false,
  showFootLockDebug: false,
  showMMTrajectory: true,
  showMMPoseFeatures: true,
  showMMChooserDebug: false,
  showMMSpeedGraph: false,
  showMMBlockTransition: false,
});

/**
 * Pure-TS, Three.js-free WASM-backed engine facade.
 * Routes all 3D viewport rendering, scene/PIE simulation, gizmos, picking, and
 * AssetPreviewWorld operations to the shared Rust/Bevy WebGPU WASM kernel (`crates/dojo-web`).
 */
export class DojoEngine {
  public debugFlags: DebugFlags = { ...DEFAULT_DEBUG_FLAGS };

  private readonly listeners = new Set<() => void>();
  private readonly fpsListeners = new Set<() => void>();
  private lastFpsPublishAtMs = 0;
  private readonly screenMessages = new ScreenMessageManager();
  private readonly sceneSessions = new Map<string, SceneSession>();
  private readonly previewCameraOwnerSet = new Set<string>();

  private readonly kernel: WasmRuntimeKernel;
  private readonly assetBridge: WasmAssetBridge;
  private readonly motionLoader: WasmMotionLoader;
  private readonly pieScripts: PieScriptCoordinator;
  private unsubscribeWasmEvents: (() => void) | null = null;
  private unsubscribeWasmMounted: (() => void) | null = null;
  private unsubscribeMotionProgress: (() => void) | null = null;
  private unsubscribeAssetChanges: (() => void) | null = null;
  private damageTextStyle: DamageTextStyle = { ...projectSettings.get().damageText };
  private damageTextStyleCustomized = isDamageTextStyleCustomized(this.damageTextStyle);
  private readonly damageTextStyleListeners = new Set<() => void>();
  private pollRafId = 0;
  private lastPollTimeMs = 0;
  private isDisposed = false;
  private isReady = false;

  // Workspace & active session state
  private workspaceMode: WorkspaceMode = 'scene_editor';
  private activeSceneSessionId: string | null = null;
  private activePreviewOwnerId: string | null = null;
  private activePreviewMode: WorkspaceMode | null = null;
  private viewportHostEl: HTMLElement | null = null;
  private editorCameraInteracting = false;

  // Gizmo & playback controls
  private gizmoMode: GizmoMode = 'translate';
  private gizmoSpace: GizmoSpace = editorPreferences.get().defaultGizmoSpace;
  private gizmoSnap = editorPreferences.get().defaultGizmoSnap;
  private gizmoDragging = false;
  private gizmoJustEndedDrag = false;
  private gizmoHoveredAxis: string | null = null;
  private paused = false;
  private timeScale = 1.0;

  // Render settings
  private playgroundLfpSettings: LFPStyleSettings = {
    ...DEFAULT_LFP_STYLE_SETTINGS,
  };
  private previewLfpSettings: LFPStyleSettings = {
    ...DEFAULT_LFP_STYLE_SETTINGS,
  };
  private lightningEnabled = false;
  private lightningIntensity = 1.0;

  // Character / animation / preview state (pure TS, zero Three.js)
  private previewCharacter: DojoCharacterAsset | null = null;
  private activeEditorClip: DojoAnimClip | null = null;
  private previewPlayTime = 0;
  private previewMultiDuration = 0.001;
  private readonly animationNotifyRunner = new AnimNotifyRunner();
  private animationNotifyDoc: DanimDocument | undefined;
  private animationUiTime = 0;
  private animationNeedsScrubSync = true;
  private animationNotifyStates = EMPTY_NOTIFY_STATES;
  private animationNotifyLogs = EMPTY_NOTIFY_LOGS;
  private animationCurveValues = EMPTY_CURVE_VALUES;
  private highlightedBoneName: string | null = null;
  private animMode: AnimGraphMode = 'motion_matching';
  private manualClipName = '';
  private extractRootMotion = true;
  private animationPreviewInPlace = false;
  private lockInPlaceWhenNoExtract = false;
  private enableFootIK = true;
  private enableFootLock = true;
  private rotationMode: CharacterRotationMode = 'orient_to_movement';
  private crouching = false;
  private virtualMoveGait: MotionGait = 'run';
  private virtualMoveX = 0;
  private virtualMoveY = 0;

  // AnimBlueprint state
  private activeAnimBlueprintPath = DEFAULT_ANIM_BLUEPRINT_PATH;
  private activeAnimBlueprintDoc: AnimBlueprintDoc =
    createDefaultAnimBlueprintDoc();
  private cachedAnimBlueprintSnap: AnimBlueprintDebugSnapshot =
    EMPTY_ANIM_BLUEPRINT_SNAPSHOT;

  // VFX preview state (mirrored with WASM telemetry)
  private previewVfxDoc: VfxDocument | null = null;
  private vfxElapsed = 0;
  private vfxPaused = false;
  private vfxSpeed = 1.0;
  private vfxSeed = 1337;
  private vfxShowGround = false;
  private vfxShowSilhouette = false;
  private vfxActiveParticles = 0;

  // Cached 60Hz telemetry values
  private telemetryFps = 0;
  private telemetryFrameMs = 0;
  private telemetryPieTime = 0;
  private telemetryEntityCount = 0;
  private telemetryPosX = 0;
  private telemetryPosY = 0;
  private telemetryPosZ = 0;
  private telemetrySpeedH = 0;
  private telemetryGrounded = true;
  private telemetryClipTime = 0;
  private telemetryClipDuration = 1;
  private telemetryScreenX = 0;
  private telemetryScreenY = 0;
  private telemetryScreenVisible = false;
  private liveMotionMatchingSnap: MotionMatchingDebugSnapshot = EMPTY_MM_SNAPSHOT;

  // Structural-sharing caches (performance.mdc)
  private cachedBonesSkeleton: DojoSkeleton | null = null;
  private cachedBonesSummary: BoneSummary[] = EMPTY_BONES;
  private cachedClipsSource: readonly DojoAnimClip[] | null = null;
  private cachedClipsSummary: ClipSummary[] = EMPTY_CLIPS;
  private cachedMatchClip: DojoAnimClip | null = null;
  private cachedMatchSkeleton: DojoSkeleton | null = null;
  private cachedMatchReport: SkeletonMatchReport | null = null;
  private cachedPosTuple: [number, number, number] = [0, 0, 0];

  // Parsed GLB model metadata cache + model load progress debounce
  private readonly modelAssetCache = new Map<string, DojoCharacterAsset>();
  private readonly modelLoadInFlight = new Map<string, Promise<DojoCharacterAsset>>();
  private readonly deferredPieInvalidations = new Set<string>();
  private deferredPieFullInvalidate = false;
  private modelLoadProgressTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingModelLoadStatus: { pending: number; activePath: string | null } = {
    pending: 0,
    activePath: null,
  };

  private snapshot: EngineSnapshot;

  constructor() {
    this.kernel = ensureSharedWasmKernel();
    this.assetBridge = ensureSharedWasmAssetBridge(this.kernel);
    this.motionLoader = new WasmMotionLoader(this.kernel);
    this.pieScripts = new PieScriptCoordinator(this.kernel);
    this.snapshot = this.buildSnapshot();

    this.unsubscribeWasmEvents = this.kernel.onEvent((ev) => {
      this.handleWasmEvent(ev);
    });
    this.unsubscribeWasmMounted = this.kernel.onMounted(() => {
      if (this.damageTextStyleCustomized) {
        this.kernel.sendCommand({
          type: 'SetDamageTextStyle',
          style: { ...this.damageTextStyle },
        });
      }
      if (this.gizmoSpace !== 'world') {
        this.kernel.sendCommand({ type: 'SetGizmoSpace', space: this.gizmoSpace });
      }
      if (this.gizmoSnap) {
        this.kernel.sendCommand({ type: 'SetGizmoSnap', enabled: true });
      }
    });
    this.unsubscribeMotionProgress = this.motionLoader.onProgress((ev) => {
      this.handleWasmEvent(ev);
    });

    this.unsubscribeAssetChanges = dojoAssetManager.subscribeAssetChanges(
      (event) => {
        const changedPaths = event.paths;
        const pieActive = this.isAnyPieActive();
        if (changedPaths.length === 0) {
          if (pieActive) {
            this.deferredPieFullInvalidate = true;
            return;
          }
          dojoMotionAssetCache.invalidateByAssetPaths(changedPaths);
          dojoVfxDocCache.invalidate();
          this.modelAssetCache.clear();
          this.modelLoadInFlight.clear();
          this.motionLoader.invalidateAsset('');
          this.assetBridge.invalidateAsset('');
          return;
        }
        const immediatePaths: string[] = [];
        for (const p of changedPaths) {
          const norm = p.replace(/\\/g, '/').replace(/^\/+/, '');
          const lower = norm.toLowerCase();
          if (pieActive && this.isDestructivePieAssetPath(lower)) {
            this.deferredPieInvalidations.add(norm);
            continue;
          }
          immediatePaths.push(norm);
          this.applyAssetInvalidation(norm);
        }
        if (immediatePaths.length > 0) {
          dojoMotionAssetCache.invalidateByAssetPaths(immediatePaths);
        }
      },
    );

    this.startTelemetryLoop();
  }

  // ==================== Subscription ====================

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): EngineSnapshot => {
    return this.snapshot;
  };

  /** Isolated FPS subscription (<= 4Hz) so FPS jitter never re-renders App / workspace trees. */
  public subscribeFps = (listener: () => void): (() => void) => {
    this.fpsListeners.add(listener);
    return () => {
      this.fpsListeners.delete(listener);
    };
  };

  public getFps = (): number => {
    return this.telemetryFps;
  };

  public async init(_options: { eagerPlayground?: boolean } = {}): Promise<void> {
    if (this.isDisposed) return;
    await dojoAssetManager.preloadAllPrefabs().catch(() => {});
    if (this.isDisposed) return;
    this.isReady = true;
    this.rebuildAndNotifySnapshot();
  }

  public dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    if (this.pollRafId) {
      cancelAnimationFrame(this.pollRafId);
      this.pollRafId = 0;
    }
    this.unsubscribeWasmEvents?.();
    this.unsubscribeWasmEvents = null;
    this.unsubscribeWasmMounted?.();
    this.unsubscribeWasmMounted = null;
    this.damageTextStyleListeners.clear();
    this.unsubscribeMotionProgress?.();
    this.unsubscribeMotionProgress = null;
    this.unsubscribeAssetChanges?.();
    this.unsubscribeAssetChanges = null;
    if (this.modelLoadProgressTimer !== null) {
      clearTimeout(this.modelLoadProgressTimer);
      this.modelLoadProgressTimer = null;
    }
    this.modelAssetCache.clear();
    this.modelLoadInFlight.clear();
    this.screenMessages.clear();
    const activeSession = this.getActiveSceneSession();
    if (activeSession && activeSession.playState !== 'edit') {
      this.pieScripts.endSession(activeSession.id);
      this.kernel.sendCommand({ type: 'ExitPlayMode', sessionId: activeSession.id });
    }
    this.motionLoader.dispose();
    this.pieScripts.dispose();
    this.sceneSessions.clear();
    this.listeners.clear();
    this.viewportHostEl = null;
  }

  // ==================== Viewport & Canvas Lifecycle ====================

  public attachViewport(hostEl: HTMLElement): void {
    if (this.isDisposed) return;
    this.viewportHostEl = hostEl;
    this.kernel.attachToHost(hostEl);
  }

  public detachViewport(hostEl: HTMLElement): void {
    if (this.viewportHostEl === hostEl) {
      this.viewportHostEl = null;
    }
    this.kernel.detachFromHost(hostEl);
  }

  public getCanvasElement(): HTMLCanvasElement | null {
    return this.kernel.getCanvas();
  }

  public setPieScriptKey(code: string, down: boolean): void {
    this.pieScripts.setKey(code, down);
  }

  public clearPieScriptKeys(): void {
    this.pieScripts.clearKeys();
  }

  public getPlayerHudStore(): PiePlayerHudStore {
    return this.pieScripts.getHudStore();
  }

  public isPieUiInputCaptured(): boolean {
    return this.pieScripts.isUiInputCaptured();
  }

  public setPieHudMobileMode(enabled: boolean): void {
    this.kernel.sendCommand({ type: 'SetPieHudMobileMode', enabled });
  }

  public setWorkspaceMode(mode: WorkspaceMode): void {
    if (this.workspaceMode === mode) return;
    this.workspaceMode = mode;
    this.syncActiveViewportTarget();
    this.rebuildAndNotifySnapshot();
  }

  private isInPreviewMode(): boolean {
    return has3dPreviewViewport(this.workspaceMode);
  }

  private syncActiveViewportTarget(): void {
    if (
      this.workspaceMode === 'scene_editor' ||
      this.workspaceMode === 'prefab_editor'
    ) {
      const session = this.getActiveSceneSession();
      const target = session && session.playState !== 'edit' ? 'pie' : 'edit';
      this.kernel.sendCommand({ type: 'SetActiveViewport', target, id: session?.id ?? '' });
    } else if (this.workspaceMode === 'playground') {
      this.kernel.sendCommand({
        type: 'SetActiveViewport',
        target: 'pie',
        id: this.activeSceneSessionId ?? 'playground',
      });
    } else if (has3dPreviewViewport(this.workspaceMode)) {
      this.kernel.sendCommand({
        type: 'SetActiveViewport',
        target: 'preview',
        id: this.activePreviewOwnerId ?? this.workspaceMode,
      });
    }
  }

  // ==================== Scene & Prefab Sessions ====================

  public getActiveSceneSession(): SceneSession | null {
    if (!this.activeSceneSessionId) return null;
    return this.sceneSessions.get(this.activeSceneSessionId) ?? null;
  }

  public getSceneSession(sessionId: string): SceneSession | null {
    return this.sceneSessions.get(sessionId) ?? null;
  }

  private async ensureScenePrefabsRegistered(doc: SceneDocument): Promise<void> {
    const prefabs = await dojoAssetManager.loadReferencedPrefabs(doc).catch(() => []);
    for (const { path, doc: prefabDoc } of prefabs) {
      this.assetBridge.registerPrefab(path, prefabDoc);
    }
  }

  private registerCachedScenePrefabs(doc: SceneDocument): void {
    const seen = new Set<string>();
    const walk = (current: SceneDocument) => {
      for (const entity of current.entities) {
        const raw = entity.prefab;
        if (!raw) continue;
        const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        const prefab = dojoAssetManager.getCachedPrefabDoc(clean);
        if (!prefab) continue;
        this.assetBridge.registerPrefab(clean, prefab);
        walk(prefab);
      }
    };
    walk(doc);
  }

  public async openSceneSession(
    sessionId: string,
    kind: 'scene' | 'prefab',
    doc: SceneDocument,
    callbacks?: {
      onTransformPreview?: (
        entityId: string,
        transform: EntityTransformDoc,
      ) => void;
      onTransformCommit?: (
        entityId: string,
        before: EntityTransformDoc,
        after: EntityTransformDoc,
      ) => void;
    },
    signal?: { readonly cancelled: boolean },
  ): Promise<void> {
    const cloned = cloneSceneDoc(doc);
    // Load & register only the prefabs referenced by this scene (recursively) BEFORE LoadScene,
    // avoiding a redundant full catalog scan and guaranteeing every prefab (e.g. Player_SchoolGirl)
    // is present in Rust's PrefabDocCache on the very first Edit Mode render.
    await this.ensureScenePrefabsRegistered(cloned);
    if (signal?.cancelled || this.isDisposed) return;
    const { entities, hasPlayer } = buildSessionEntities(cloned);
    const lfpStyle: LFPStyleSettings = {
      ...DEFAULT_LFP_STYLE_SETTINGS,
      ...(cloned.worldSettings?.lfpStyle ?? {}),
    };

    const existing = this.sceneSessions.get(sessionId);
    const session: SceneSession = {
      id: sessionId,
      kind,
      doc: cloned,
      entities,
      playState: existing?.playState ?? 'edit',
      selectedEntityId: existing?.selectedEntityId ?? null,
      hasPlayer,
      pieElapsedTime: existing?.pieElapsedTime ?? 0,
      lfpStyle,
      onTransformPreview: callbacks?.onTransformPreview,
      onTransformCommit: callbacks?.onTransformCommit,
    };

    this.sceneSessions.set(sessionId, session);
    if (kind === 'prefab') {
      this.assetBridge.registerPrefab(sessionId, cloned);
    }
    this.assetBridge.loadScene(sessionId, cloned);
    if (this.activeSceneSessionId === sessionId) {
      this.kernel.sendCommand({ type: 'SetLfpStyle', settings: lfpStyle });
    }
    this.rebuildAndNotifySnapshot();
  }

  public activateSceneSession(
    sessionId: string,
    workspaceMode: WorkspaceMode = 'scene_editor',
  ): void {
    this.activeSceneSessionId = sessionId;
    this.workspaceMode = workspaceMode;
    const session = this.sceneSessions.get(sessionId);
    if (session) {
      this.registerCachedScenePrefabs(session.doc);
      if (session.kind === 'prefab') {
        this.assetBridge.registerPrefab(session.id, session.doc);
      }
      this.assetBridge.loadScene(session.id, session.doc);
      this.kernel.sendCommand({ type: 'SetLfpStyle', settings: session.lfpStyle });
      this.kernel.sendCommand({ type: 'SelectEntity', sessionId: session.id, entityId: session.selectedEntityId });
      this.kernel.sendCommand({ type: 'SetGizmoMode', mode: this.gizmoMode });
      this.kernel.sendCommand({ type: 'SetGizmoSpace', space: this.gizmoSpace });
      this.kernel.sendCommand({ type: 'SetGizmoSnap', enabled: this.gizmoSnap });
      this.kernel.sendCommand({
        type: 'SetActiveViewport',
        target: session.playState === 'edit' ? 'edit' : 'pie',
        id: session.id,
      });
    }
    this.rebuildAndNotifySnapshot();
  }

  public deactivateSceneSession(sessionId: string): void {
    const session = this.sceneSessions.get(sessionId);
    if (session && session.playState !== 'edit') {
      this.exitPlayMode(sessionId);
    }
    if (this.activeSceneSessionId === sessionId) {
      this.activeSceneSessionId = null;
    }
    this.rebuildAndNotifySnapshot();
  }

  public releaseSceneSession(sessionId: string): void {
    const session = this.sceneSessions.get(sessionId);
    if (session && session.playState !== 'edit') {
      this.pieScripts.endSession(sessionId);
      this.kernel.sendCommand({ type: 'ExitPlayMode', sessionId });
    }
    this.sceneSessions.delete(sessionId);
    if (this.activeSceneSessionId === sessionId) {
      this.activeSceneSessionId = null;
    }
    this.flushDeferredPieInvalidations();
    this.rebuildAndNotifySnapshot();
  }

  public async reloadSceneSession(
    sessionId: string,
    doc: SceneDocument,
  ): Promise<void> {
    const session = this.sceneSessions.get(sessionId);
    if (!session) return;
    const cloned = cloneSceneDoc(doc);
    await this.ensureScenePrefabsRegistered(cloned);
    if (this.sceneSessions.get(sessionId) !== session || session.playState !== 'edit') return;
    const { entities, hasPlayer } = buildSessionEntities(cloned);
    session.doc = cloned;
    session.entities = entities;
    session.hasPlayer = hasPlayer;
    if (cloned.worldSettings?.lfpStyle) {
      session.lfpStyle = {
        ...DEFAULT_LFP_STYLE_SETTINGS,
        ...cloned.worldSettings.lfpStyle,
      };
    }
    if (session.kind === 'prefab') {
      this.assetBridge.registerPrefab(sessionId, cloned);
    }
    this.assetBridge.loadScene(sessionId, cloned);
    if (this.activeSceneSessionId === sessionId) {
      this.kernel.sendCommand({ type: 'SetLfpStyle', settings: session.lfpStyle });
      this.kernel.sendCommand({ type: 'SelectEntity', sessionId, entityId: session.selectedEntityId });
    }
    this.rebuildAndNotifySnapshot();
  }

  public setSelectedSceneEntity(
    sessionId: string,
    entityId: string | null,
  ): void {
    const session = this.sceneSessions.get(sessionId);
    if (!session) return;
    session.selectedEntityId = entityId;
    this.kernel.sendCommand({ type: 'SelectEntity', sessionId, entityId });
    this.rebuildAndNotifySnapshot();
  }

  public applySceneEntityTransform(
    sessionId: string,
    entityId: string,
    transform: EntityTransformDoc,
  ): void {
    const session = this.sceneSessions.get(sessionId);
    if (session) {
      const ent = session.entities.find((e) => e.id === entityId);
      if (ent) {
        ent.transform = {
          position: [...transform.position] as [number, number, number],
          rotation: [...transform.rotation] as [number, number, number],
          scale: [...transform.scale] as [number, number, number],
        };
      }
      const docEnt = session.doc.entities.find((e) => e.id === entityId);
      if (docEnt) {
        docEnt.transform = {
          position: [...transform.position] as [number, number, number],
          rotation: [...transform.rotation] as [number, number, number],
          scale: [...transform.scale] as [number, number, number],
        };
      }
    }
    this.kernel.sendCommand({ type: 'ApplyEntityTransform', sessionId, entityId, transform });
  }

  public applySceneWorldSettings(
    sessionId: string,
    worldSettings: Partial<WorldSettingsDoc>,
  ): void {
    const session = this.sceneSessions.get(sessionId);
    if (session) {
      session.doc = {
        ...session.doc,
        worldSettings: {
          ...(session.doc.worldSettings ?? createDefaultWorldSettings()),
          ...worldSettings,
        },
      };
      if (worldSettings.lfpStyle) {
        session.lfpStyle = {
          ...session.lfpStyle,
          ...worldSettings.lfpStyle,
        };
        this.kernel.sendCommand({ type: 'SetLfpStyle', settings: session.lfpStyle });
      }
    }
    this.rebuildAndNotifySnapshot();
  }

  public focusSceneEntity(_sessionId: string, entityId: string): void {
    this.kernel.sendCommand({ type: 'FocusEntity', entityId });
  }

  public async pickSceneEntities(
    _sessionId: string,
    ndcX: number,
    ndcY: number,
  ): Promise<PickCandidate[]> {
    const res = await this.kernel.request({ type: 'PickEntityAt', ndcX, ndcY });
    return res?.candidates ?? [];
  }

  public async pickSceneEntity(
    sessionId: string,
    ndcX: number,
    ndcY: number,
  ): Promise<string | null> {
    const candidates = await this.pickSceneEntities(sessionId, ndcX, ndcY);
    return candidates.length > 0 ? candidates[0].entityId : null;
  }

  public async raycastSceneDropPoint(
    sessionId: string,
    ndcX: number,
    ndcY: number,
  ): Promise<Vec3Tuple | null> {
    const session = this.getActiveSceneSession();
    if (session?.id !== sessionId || session.playState !== 'edit') return null;
    const res = await this.kernel.request({ type: 'PickSceneDropPoint', sessionId, ndcX, ndcY });
    return res?.position ?? null;
  }

  // ==================== Gizmos & Camera ====================

  public setGizmoMode(mode: GizmoMode): void {
    this.gizmoMode = mode;
    this.kernel.sendCommand({ type: 'SetGizmoMode', mode });
  }

  public getGizmoMode(): GizmoMode {
    return this.gizmoMode;
  }

  public setGizmoSpace(space: GizmoSpace): void {
    this.gizmoSpace = space;
    this.kernel.sendCommand({ type: 'SetGizmoSpace', space });
  }

  public getGizmoSpace(): GizmoSpace {
    return this.gizmoSpace;
  }

  public setGizmoSnap(enabled: boolean): void {
    this.gizmoSnap = enabled;
    this.kernel.sendCommand({ type: 'SetGizmoSnap', enabled });
  }

  public isGizmoSnapEnabled(): boolean {
    return this.gizmoSnap;
  }

  public isGizmoDragging(): boolean {
    return this.gizmoDragging || this.gizmoJustEndedDrag;
  }

  public setGizmoDragging(dragging: boolean): void {
    this.gizmoDragging = dragging;
    if (dragging) {
      this.gizmoJustEndedDrag = false;
    }
  }

  public endGizmoDrag(): void {
    if (!this.gizmoDragging) return;
    this.gizmoDragging = false;
    this.gizmoJustEndedDrag = true;
    setTimeout(() => {
      this.gizmoJustEndedDrag = false;
    }, 0);
  }

  public getGizmoHoveredAxis(): string | null {
    return this.gizmoHoveredAxis;
  }

  public hitTestGizmo(ndcX: number, ndcY: number): string | null {
    return this.kernel.hitTestGizmo(ndcX, ndcY);
  }

  public beginTouchGizmoTransform(
    clientX: number,
    clientY: number,
  ): TouchGizmoDrag | null {
    const targetEl = this.viewportHostEl ?? this.getCanvasElement();
    if (!targetEl || this.gizmoMode === 'select') return null;
    const toNdc = (cx: number, cy: number) => {
      const rect = targetEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        x: ((cx - rect.left) / rect.width) * 2 - 1,
        y: 1 - ((cy - rect.top) / rect.height) * 2,
      };
    };
    const startNdc = toNdc(clientX, clientY);
    if (!startNdc) return null;
    const axis = this.kernel.hitTestGizmo(startNdc.x, startNdc.y);
    if (!axis) return null;

    this.setGizmoDragging(true);
    this.kernel.sendCommand({ type: 'GizmoPointerDown', ndcX: startNdc.x, ndcY: startNdc.y });
    let finished = false;
    return {
      move: (cx: number, cy: number) => {
        if (finished) return;
        const p = toNdc(cx, cy);
        if (p) this.kernel.sendCommand({ type: 'GizmoPointerMove', ndcX: p.x, ndcY: p.y });
      },
      finish: (cancelled: boolean) => {
        if (finished) return;
        finished = true;
        if (cancelled) {
          this.kernel.sendCommand({ type: 'GizmoPointerCancel' });
        } else {
          this.kernel.sendCommand({ type: 'GizmoPointerUp' });
        }
        this.endGizmoDrag();
      },
    };
  }

  public setEditorCameraInteracting(interacting: boolean): void {
    this.editorCameraInteracting = interacting;
  }

  public isEditorCameraInteracting(): boolean {
    return this.editorCameraInteracting;
  }

  public orbitEditorCamera(dx: number, dy: number): void {
    if (this.isInPreviewMode()) {
      this.kernel.sendCommand({ type: 'OrbitCamera', deltaYaw: -dx * 0.0065, deltaPitch: dy * 0.0055 });
    } else {
      this.kernel.sendCommand({ type: 'OrbitCamera', deltaYaw: -dx * 0.006, deltaPitch: dy * 0.006 });
    }
  }

  public panDollyEditorCamera(
    dx: number,
    dy: number,
    factor: number,
    viewportHeight: number,
  ): void {
    // Dolly first so the surface ray uses the camera's final pose for the combined gesture.
    if (Number.isFinite(factor) && factor > 0 && factor !== 1) {
      if (this.isInPreviewMode()) {
        this.kernel.sendCommand({ type: 'ZoomCamera', delta: Math.log(factor) / 0.0012 });
      } else if (Math.abs(factor - 1) > 1e-4) {
        this.kernel.sendCommand({ type: 'ZoomCamera', delta: (factor - 1) * 400 });
      }
    }
    if (dx !== 0 || dy !== 0) {
      this.kernel.sendCommand({ type: 'PanCamera', deltaX: dx, deltaY: dy, viewportHeight });
    }
  }

  public resetSceneCamera(_sessionId?: string): void {
    this.kernel.sendCommand({ type: 'ResetCamera' });
  }

  public resetPreviewCamera(distance?: number, pitch?: number): void {
    if (this.activePreviewOwnerId) {
      this.kernel.sendCommand({
        type: 'ResetPreviewCamera',
        ownerId: this.activePreviewOwnerId,
        distance,
        pitch,
      });
    }
  }

  public resetCamera(): void {
    this.kernel.sendCommand({ type: 'ResetCamera' });
  }

  public resetCharacterPosition(): void {
    this.kernel.sendCommand({ type: 'ResetCamera' });
  }

  // ==================== PIE Lifecycle ====================

  private isAnyPieActive(): boolean {
    for (const session of this.sceneSessions.values()) {
      if (session.playState !== 'edit') return true;
    }
    return false;
  }

  private isDestructivePieAssetPath(lower: string): boolean {
    return (
      lower.endsWith('.danim') ||
      lower.endsWith('.dabp.json') ||
      lower.endsWith('.dchooser.json') ||
      lower.endsWith('.dmm.json') ||
      lower.endsWith('.dnorm.json') ||
      lower.endsWith('.dschema.json') ||
      lower.endsWith('.glb') ||
      lower.endsWith('.gltf') ||
      lower.endsWith('.dcloth.json')
    );
  }

  private applyAssetInvalidation(norm: string): void {
    const lower = norm.toLowerCase();
    if (lower.endsWith('.dvfx.json')) {
      dojoVfxDocCache.invalidate(norm);
    } else if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
      this.modelAssetCache.delete(norm);
      this.modelLoadInFlight.delete(norm);
    } else if (lower.endsWith('.dmesh.json')) {
      const stem = norm.slice(0, -'.dmesh.json'.length);
      for (const modelPath of [`${stem}.glb`, `${stem}.gltf`]) {
        this.modelAssetCache.delete(modelPath);
        this.modelLoadInFlight.delete(modelPath);
      }
    }
    this.motionLoader.invalidateAsset(norm);
    this.assetBridge.invalidateAsset(norm);
  }

  private flushDeferredPieInvalidations(): void {
    if (this.isAnyPieActive()) return;
    if (this.deferredPieFullInvalidate) {
      this.deferredPieFullInvalidate = false;
      this.deferredPieInvalidations?.clear();
      dojoMotionAssetCache.invalidateByAssetPaths([]);
      dojoVfxDocCache.invalidate();
      this.modelAssetCache?.clear();
      this.modelLoadInFlight?.clear();
      this.motionLoader?.invalidateAsset('');
      this.assetBridge?.invalidateAsset('');
      return;
    }
    if (!this.deferredPieInvalidations || this.deferredPieInvalidations.size === 0) return;
    const pending = Array.from(this.deferredPieInvalidations);
    this.deferredPieInvalidations.clear();
    dojoMotionAssetCache.invalidateByAssetPaths(pending);
    for (const norm of pending) {
      this.applyAssetInvalidation(norm);
    }
  }

  private releaseButtonFocusForPlayMode(): void {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active.closest('button, summary, [role="button"], [role="menuitem"]')
    ) {
      active.blur();
    }
    const canvas = this.getCanvasElement();
    if (canvas && canvas.tabIndex >= 0) {
      canvas.focus({ preventScroll: true });
    }
  }

  public async enterPlayMode(sessionId?: string): Promise<void> {
    const id = sessionId ?? this.activeSceneSessionId;
    if (!id) return;
    const session = this.sceneSessions.get(id);
    if (!session) return;

    if (session.playState === 'paused') {
      session.playState = 'playing';
      this.paused = false;
      this.releaseButtonFocusForPlayMode();
      this.kernel.sendCommand({ type: 'SetPaused', paused: false });
      this.kernel.sendCommand({ type: 'SetActiveViewport', target: 'pie', id });
      this.rebuildAndNotifySnapshot();
      return;
    }

    if (session.playState === 'playing') return;
    session.playState = 'playing';
    session.pieElapsedTime = 0;
    this.paused = false;
    this.releaseButtonFocusForPlayMode();
    const scriptRunId = this.pieScripts.beginSession(id);
    // A file change can evict prefab docs after the scene opens. Resolve the motion source
    // only after refilling that cache, just as we do for the Rust world and script bindings.
    await this.ensureScenePrefabsRegistered(session.doc);
    if (this.sceneSessions.get(id) !== session || !this.pieScripts.isCurrentRun(scriptRunId)) return;
    this.motionLoader.ensurePieMotionSource(extractPieMotionAssetPath(session.doc));
    this.assetBridge.loadScene(id, session.doc);
    this.kernel.sendCommand({ type: 'EnterPlayMode', sessionId: id, scriptRunId });
    this.kernel.sendCommand({ type: 'SetActiveViewport', target: 'pie', id });
    this.kernel.sendCommand({ type: 'SetPaused', paused: this.paused });
    this.kernel.sendCommand({ type: 'SetTimeScale', scale: this.timeScale });
    this.rebuildAndNotifySnapshot();
  }

  public pausePlayMode(sessionId?: string): void {
    const id = sessionId ?? this.activeSceneSessionId;
    if (!id) return;
    const session = this.sceneSessions.get(id);
    if (!session || session.playState !== 'playing') return;
    session.playState = 'paused';
    this.paused = true;
    this.kernel.sendCommand({ type: 'SetPaused', paused: true });
    this.rebuildAndNotifySnapshot();
  }

  public stepPlayFrame(sessionId?: string, dt = 1 / 60): void {
    const id = sessionId ?? this.activeSceneSessionId;
    if (!id) return;
    const session = this.sceneSessions.get(id);
    if (!session || session.playState === 'edit') return;
    const clampedDt = Number.isFinite(dt) && dt > 0 ? Math.min(Math.max(dt, 1 / 240), 1 / 15) : 1 / 60;
    session.playState = 'paused';
    session.pieElapsedTime += clampedDt;
    this.paused = true;
    this.kernel.sendCommand({ type: 'StepPieFrame', dt: clampedDt });
    this.rebuildAndNotifySnapshot();
  }

  public exitPlayMode(sessionId?: string): void {
    const id = sessionId ?? this.activeSceneSessionId;
    if (!id) return;
    const session = this.sceneSessions.get(id);
    if (!session) return;
    session.playState = 'edit';
    session.pieElapsedTime = 0;
    this.paused = false;
    this.pieScripts.endSession(id);
    this.kernel.clearStagedDamageNumbers?.();
    this.kernel.sendCommand({ type: 'ExitPlayMode', sessionId: id });
    this.kernel.sendCommand({ type: 'SetActiveViewport', target: 'edit', id });
    this.kernel.sendCommand({ type: 'SetPaused', paused: false });
    this.flushDeferredPieInvalidations();
    this.rebuildAndNotifySnapshot();
  }

  /**
   * Zero-GC pass-through for spawning a floating damage number in the active PIE run.
   * Stores no mutable PIE state on `DojoEngine` and does not trigger React snapshot notifications.
   */
  public spawnDamageNumber(
    value: number,
    x: number,
    y: number,
    z: number,
    colorRgba = 0,
    outlineRgba = 0,
    scale = 1,
    flags = 0,
    durationSec = 0,
  ): boolean {
    const runId = this.pieScripts.getActiveRunId(this.activeSceneSessionId ?? undefined);
    if (runId === null) return false;
    this.kernel.stageDamageNumber(
      runId,
      value,
      x,
      y,
      z,
      colorRgba,
      outlineRgba,
      scale,
      flags,
      durationSec,
    );
    return true;
  }

  public flushDamageNumbers(): void {
    const runId = this.pieScripts.getActiveRunId(this.activeSceneSessionId ?? undefined);
    if (runId === null) return;
    this.kernel.flushDamageNumbers(runId);
  }

  public getDamageTextStyle = (): Readonly<DamageTextStyle> => {
    return this.damageTextStyle;
  };

  public subscribeDamageTextStyle = (listener: () => void): (() => void) => {
    this.damageTextStyleListeners.add(listener);
    return () => {
      this.damageTextStyleListeners.delete(listener);
    };
  };

  public setDamageTextStyle(patch: DamageTextStylePatch): void {
    const prev = this.damageTextStyle;
    const next = sanitizeDamageTextStyle(prev, patch);
    if (
      next.fontSizePx === prev.fontSizePx &&
      next.fontWeight === prev.fontWeight &&
      next.italicShear === prev.italicShear &&
      next.outlineWidth === prev.outlineWidth &&
      next.defaultOutlineRgba === prev.defaultOutlineRgba &&
      next.letterSpacing === prev.letterSpacing &&
      next.risePx === prev.risePx &&
      next.spreadXPx === prev.spreadXPx &&
      next.spreadYPx === prev.spreadYPx
    ) {
      return;
    }
    this.damageTextStyle = next;
    this.damageTextStyleCustomized = true;
    this.kernel.sendCommand({ type: 'SetDamageTextStyle', style: { ...next } });
    for (const listener of this.damageTextStyleListeners) {
      listener();
    }
  }

  public resetDamageTextStyle(): void {
    this.setDamageTextStyle(DEFAULT_DAMAGE_TEXT_STYLE);
  }

  // ==================== Asset Preview Sessions ====================

  public getPreviewOwnerId(): string | null {
    return this.activePreviewOwnerId;
  }

  public activatePreviewSession(
    ownerId: string,
    workspaceMode: WorkspaceMode,
  ): { resumed: boolean; restoredCamera: boolean } {
    const usesPreview = has3dPreviewViewport(workspaceMode);
    const resumed =
      this.activePreviewOwnerId === ownerId &&
      this.activePreviewMode === workspaceMode;
    const restoredCamera = usesPreview && this.previewCameraOwnerSet.has(ownerId);

    this.activePreviewOwnerId = usesPreview ? ownerId : null;
    this.activePreviewMode = usesPreview ? workspaceMode : null;
    this.workspaceMode = workspaceMode;

    if (usesPreview) {
      this.previewCameraOwnerSet.add(ownerId);
      const assetKind = resolvePreviewAssetKind(workspaceMode);
      const assetPath = workspaceMode === 'vfx_editor' ? vfxPreviewAssetKey(ownerId) : ownerId;
      this.kernel.sendCommand({ type: 'SpawnPreview', ownerId, assetKind, assetPath });
      this.kernel.sendCommand({ type: 'SetActiveViewport', target: 'preview', id: ownerId });
      this.kernel.sendCommand({ type: 'SetLfpStyle', settings: this.previewLfpSettings });
      if (workspaceMode === 'anim_editor') {
        this.kernel.sendCommand({ type: 'SetDebugFlags', flags: this.debugFlags });
      }
    }

    this.rebuildAndNotifySnapshot();
    return { resumed, restoredCamera };
  }

  public releasePreviewSession(ownerId: string): void {
    const hadPreview = this.previewCameraOwnerSet.delete(ownerId);
    if (hadPreview) {
      this.kernel.sendCommand({ type: 'ReleasePreview', ownerId });
    }
    if (this.activePreviewOwnerId === ownerId) {
      this.activePreviewOwnerId = null;
      this.previewVfxDoc = null;
      this.activeEditorClip = null;
      this.rebuildAndNotifySnapshot();
    }
  }

  // ==================== Pure-TS GLB Model Loader ====================

  public async loadModel(
    modelPath: string,
    onProgress?: (progress: ByteDownloadProgress) => void,
    signal?: AbortSignal,
  ): Promise<DojoCharacterAsset> {
    const normPath = modelPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const cached = this.modelAssetCache.get(normPath);
    if (cached) {
      return cached;
    }

    const existingInFlight = this.modelLoadInFlight.get(normPath);
    if (existingInFlight && !onProgress) {
      const result = await existingInFlight;
      if (signal?.aborted) throw createAbortError();
      return result;
    }

    const load = async (): Promise<DojoCharacterAsset> => {
      const buffer = await dojoAssetManager.readFileArrayBuffer(
        normPath,
        onProgress,
        signal,
      );
      if (signal?.aborted) throw createAbortError();

      // Share the fetched GLB bytes directly with Bevy's WASM PreloadedAssetReader so
      // SpawnPreview / SetPreviewModel doesn't download the same multi-MB GLB a second time.
      if (this.modelLoadInFlight.get(normPath) === loadPromise) {
        this.assetBridge.preloadAssetBytes(normPath, new Uint8Array(buffer));
      }

      const parsed = parseGlbForImport(buffer);
      const fileName = normPath.split('/').pop() ?? normPath;
      const baseName = fileName.replace(/\.(glb|gltf)$/i, '');
      const skeleton = parsed.skeleton ?? createFallbackRootSkeleton();

      let rawMeta: Partial<DojoModelMeta> | undefined;
      try {
        const metaText = await dojoAssetManager.readFileText(
          getModelMetaPath(normPath),
          signal,
        );
        if (metaText) {
          rawMeta = JSON.parse(metaText) as Partial<DojoModelMeta>;
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) throw createAbortError();
        rawMeta = undefined;
      }

      const meta = rawMeta
        ? normalizeModelMeta(rawMeta, baseName, skeleton)
        : createDefaultModelMeta(baseName, skeleton);

      const clips = parsed.animations.map((rawClip) =>
        DojoAnimClip.fromThreeClip(rawClip, {
          rootBoneName: meta.rootBone || 'root',
        }),
      );

      const asset: DojoCharacterAsset = {
        name: meta.name || baseName,
        assetPath: normPath,
        skeleton,
        clips,
        meta,
        meshSummaries: parsed.meshSummaries,
        materialNames: parsed.materialNames,
        textureNames: parsed.textureNames,
      };
      if (this.modelLoadInFlight.get(normPath) === loadPromise) this.modelAssetCache.set(normPath, asset);
      return asset;
    };
    const loadPromise = load();
    this.modelLoadInFlight.set(normPath, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (this.modelLoadInFlight.get(normPath) === loadPromise) this.modelLoadInFlight.delete(normPath);
    }
  }

  public mountPreviewCharacter(
    asset: DojoCharacterAsset,
    preserveClip = false,
  ): void {
    this.previewCharacter = asset;
    if (!preserveClip) {
      this.activeEditorClip = null;
      this.previewPlayTime = 0;
    }
    const ownerId = this.activePreviewOwnerId ?? this.workspaceMode;
    if (this.workspaceMode === 'motion_db_editor' || this.workspaceMode === 'anim_editor') {
      this.kernel.sendCommand({
        type: 'SetPreviewModel',
        ownerId,
        modelPath: asset.assetPath ?? null,
        rootBone: asset.meta?.rootBone ?? 'root',
      });
    } else if (asset.assetPath) {
      this.kernel.sendCommand({
        type: 'SpawnPreview',
        ownerId,
        assetKind: 'model',
        assetPath: asset.assetPath,
      });
    }
    this.rebuildAndNotifySnapshot();
  }

  public resetPreviewToProceduralMannequin(preserveClip = true): void {
    this.mountPreviewCharacter(createProceduralMannequinAsset(), preserveClip);
  }

  public validateWesl(source: string): string { return this.kernel.validateWesl(source); }

  public refreshSurfaceAsset(path: string): void {
    this.assetBridge.invalidateAsset(path);
  }

  public applyPreviewModelMeta(meta: DojoModelMeta): void {
    if (this.previewCharacter) {
      this.previewCharacter = {
        ...this.previewCharacter,
        meta,
      };
    }
    if (meta.lfpStyleOverride) {
      this.setLFPStyleSettings(meta.lfpStyleOverride);
    } else {
      this.rebuildAndNotifySnapshot();
    }
  }

  public configureClothPreview(
    ownerId: string,
    cloth: import('./assets/ClothAsset').ClothDocument | null,
    physics: import('./assets/ClothAsset').PhysicsAsset | null,
    showProxy: boolean, showColliders: boolean, simulate: boolean, reset = false,
  ): void {
    this.kernel.sendCommand({ type: 'ConfigureClothPreview', ownerId, cloth, physics, showProxy, showColliders, simulate, reset });
  }

  public getPreviewAssetPath(): string | undefined {
    return this.previewCharacter?.assetPath;
  }

  public setEditorClip(clip: DojoAnimClip | null, autoPlay = true, seekTime = 0, options?: { inPlace?: boolean }): void {
    this.animationPreviewInPlace = options?.inPlace ?? false;
    if (this.workspaceMode === 'anim_editor' && this.activeEditorClip !== clip) {
      this.animationNotifyRunner.reset();
      this.animationNotifyRunner.clearLogs();
      this.animationNotifyLogs = EMPTY_NOTIFY_LOGS;
    }
    this.activeEditorClip = clip;
    this.previewPlayTime = clip ? Math.max(0, Math.min(clip.duration, seekTime)) : 0;
    this.animationNeedsScrubSync = true;
    this.paused = !autoPlay;
    this.sendAnimationPreviewSettings();
    this.kernel.sendCommand({ type: 'SetPaused', paused: this.paused });
    if (this.workspaceMode === 'anim_editor') {
      this.kernel.sendCommand({ type: 'SetTimeScale', scale: this.timeScale });
    }
    const ownerId = this.activePreviewOwnerId ?? this.workspaceMode;
    if (clip) this.kernel.sendCommand({ type: 'SeekPreview', ownerId, timeSec: this.previewPlayTime });
    this.rebuildAndNotifySnapshot();
  }

  private sendAnimationPreviewSettings(): void {
    const ownerId = this.activePreviewOwnerId;
    if (!ownerId) return;
    const clip = this.activeEditorClip;
    if (this.workspaceMode === 'model_editor') {
      const model = this.previewCharacter;
      if (clip?.assetPath && model?.assetPath) {
        // Lazily promote the static model preview to the existing skeletal playback path.
        this.kernel.sendCommand({ type: 'SetPreviewModel', ownerId, modelPath: model.assetPath, rootBone: model.meta?.rootBone ?? 'root' });
        this.kernel.sendCommand({ type: 'SetAnimationPreview', ownerId, clip: {
          clipPath: clip.assetPath, durationSec: clip.duration, looping: true,
          extractRootMotion: false, rootMotionAxes: [false, false, false], hitboxes: [], sockets: [],
        } });
      } else {
        this.kernel.sendCommand({ type: 'SetAnimationPreview', ownerId, clip: null });
      }
      return;
    }
    if (this.workspaceMode !== 'anim_editor') return;
    if (!clip?.assetPath) {
      this.kernel.sendCommand({ type: 'SetAnimationPreview', ownerId, clip: null });
      return;
    }
    const { xz, y, yaw } = clip.rootMotionAxes;
    const sockets = this.previewCharacter?.meta?.sockets ?? [];
    const bySocketName = new Map(sockets.map((socket) => [socket.name, socket]));
    const skeleton = this.previewCharacter?.skeleton;
    const hitboxes: AnimationPreviewClipDoc['hitboxes'] = [];
    for (const state of clip.danimDoc?.notifyStates ?? []) {
      if (state.type !== 'HitboxWindow' || state.minWeight > 1) continue;
      const socket = typeof state.payload.socket === 'string' ? bySocketName.get(state.payload.socket) : undefined;
      const requestedBone = typeof state.payload.bone === 'string' ? state.payload.bone : '';
      const bone = socket?.boneName || requestedBone;
      const boneIndex = bone ? skeleton?.findBoneIndex(bone) ?? -1 : -1;
      const radius = typeof state.payload.radius === 'number' && Number.isFinite(state.payload.radius)
        ? Math.max(0, state.payload.radius) : 0.24;
      hitboxes.push({
        startSec: state.startTime,
        endSec: state.startTime + state.duration,
        radius,
        bone: boneIndex >= 0 ? bone : null,
        offset: boneIndex >= 0 && socket ? socket.position : [0, 0, 0],
      });
    }
    const parseVec3 = (raw: unknown, fallback: [number, number, number]): [number, number, number] =>
      Array.isArray(raw)
        ? [Number(raw[0]) || 0, Number(raw[1]) || 0, Number(raw[2]) || 0]
        : fallback;
    const vfxNotifies: NonNullable<AnimationPreviewClipDoc['vfxNotifies']> = [];
    const neededVfxPaths = new Set<string>();
    for (const n of clip.danimDoc?.notifies ?? []) {
      const kind = (n.type ?? '').toLowerCase();
      if (kind !== 'spawnvfx' && kind !== 'playvfx' && kind !== 'vfx' && kind !== 'vfx_spawn') continue;
      const vfx = String(n.payload?.vfx ?? n.payload?.vfxPath ?? '').trim();
      if (!vfx) continue;
      neededVfxPaths.add(vfx);
      const sockName = typeof n.payload?.socket === 'string' ? n.payload.socket.trim() : '';
      const sock = sockName ? bySocketName.get(sockName) : undefined;
      const reqBone =
        typeof n.payload?.bone === 'string'
          ? n.payload.bone.trim()
          : typeof n.payload?.boneOrSocket === 'string'
            ? n.payload.boneOrSocket.trim()
            : '';
      const rawBone = sock?.boneName || reqBone || (sockName && sockName.toLowerCase() !== 'root' ? sockName : '');
      const bone = rawBone && skeleton && skeleton.findBoneIndex(rawBone) >= 0 ? rawBone : null;
      const rawOff = parseVec3(n.payload?.offset, [0, 0, 0]);
      const sockOff = bone && sock ? sock.position : ([0, 0, 0] as [number, number, number]);
      vfxNotifies.push({
        id: n.id,
        isState: false,
        startSec: n.time,
        endSec: n.time,
        vfx,
        bone,
        offset: [sockOff[0] + rawOff[0], sockOff[1] + rawOff[1], sockOff[2] + rawOff[2]],
        rotationDeg: parseVec3(n.payload?.rotationDeg, [0, 0, 0]),
        scale: typeof n.payload?.scale === 'number' && Number.isFinite(n.payload.scale) ? n.payload.scale : 1.0,
        attached: (n.payload?.attached ?? n.payload?.attach) !== false,
        destroyAtEnd: false,
      });
    }
    for (const st of clip.danimDoc?.notifyStates ?? []) {
      const kind = (st.type ?? '').toLowerCase();
      if (kind !== 'trailvfx' && kind !== 'timedvfx' && kind !== 'vfx_state') continue;
      const vfx = String(st.payload?.vfx ?? st.payload?.vfxPath ?? '').trim();
      if (!vfx) continue;
      neededVfxPaths.add(vfx);
      const sockName = typeof st.payload?.socket === 'string' ? st.payload.socket.trim() : '';
      const sock = sockName ? bySocketName.get(sockName) : undefined;
      const reqBone =
        typeof st.payload?.bone === 'string'
          ? st.payload.bone.trim()
          : typeof st.payload?.boneOrSocket === 'string'
            ? st.payload.boneOrSocket.trim()
            : '';
      const rawBone = sock?.boneName || reqBone || (sockName && sockName.toLowerCase() !== 'root' ? sockName : '');
      const bone = rawBone && skeleton && skeleton.findBoneIndex(rawBone) >= 0 ? rawBone : null;
      const rawOff = parseVec3(st.payload?.offset, [0, 0, 0]);
      const sockOff = bone && sock ? sock.position : ([0, 0, 0] as [number, number, number]);
      vfxNotifies.push({
        id: st.id,
        isState: true,
        startSec: st.startTime,
        endSec: st.startTime + st.duration,
        vfx,
        bone,
        offset: [sockOff[0] + rawOff[0], sockOff[1] + rawOff[1], sockOff[2] + rawOff[2]],
        rotationDeg: parseVec3(st.payload?.rotationDeg, [0, 0, 0]),
        scale: typeof st.payload?.scale === 'number' && Number.isFinite(st.payload.scale) ? st.payload.scale : 1.0,
        attached: st.payload?.attached !== false,
        destroyAtEnd: st.payload?.destroyAtEnd === true,
      });
    }
    for (const vfxPath of neededVfxPaths) {
      void dojoVfxDocCache
        .getOrLoad(vfxPath, (p) => dojoAssetManager.loadVfxDoc(p))
        .then((cached) => {
          this.assetBridge.registerVfx(vfxPath, JSON.stringify(cached.doc));
        })
        .catch(() => {});
    }
    this.kernel.sendCommand({
      type: 'SetAnimationPreview',
      ownerId,
      clip: {
        clipPath: clip.assetPath,
        durationSec: clip.duration,
        looping: true,
        extractRootMotion: clip.hasRootMotion && this.extractRootMotion,
        rootMotionAxes: [xz && !this.animationPreviewInPlace, y && !this.animationPreviewInPlace, yaw],
        hitboxes,
        sockets: sockets.map((socket) => ({ bone: socket.boneName, offset: socket.position })),
        vfxNotifies,
      },
    });
  }

  private updateAnimationPreviewUi(clip: DojoAnimClip): void {
    const doc = clip.danimDoc;
    const time = this.previewPlayTime;
    const changed = this.animationNotifyDoc !== doc || this.animationNeedsScrubSync;
    const prev = this.animationUiTime;
    if (!changed && time === prev) return;
    const dt = time >= prev ? time - prev : clip.duration - prev + time;
    if (!this.paused && !changed && dt > 0) {
      this.animationNotifyRunner.step(clip, prev, time, 1, dt, undefined, true);
      const logs = this.animationNotifyRunner.getRecentLogs();
      if (logs[0]?.seq !== this.animationNotifyLogs[0]?.seq) {
        this.animationNotifyLogs = logs.length ? logs : EMPTY_NOTIFY_LOGS;
      }
    } else {
      this.animationNotifyRunner.syncForScrub(clip, time);
    }
    const states = this.animationNotifyRunner.getActiveStates();
    this.animationNotifyStates = states.length ? states : EMPTY_NOTIFY_STATES;
    this.animationCurveValues = doc?.curves.length ? clip.evaluateAllCurves(time) : EMPTY_CURVE_VALUES;
    this.animationNotifyDoc = doc;
    this.animationUiTime = time;
    this.animationNeedsScrubSync = false;
  }

  public seekEditorClip(time: number, pausePlayback = true): void {
    const dur = this.workspaceMode === 'motion_db_editor'
      ? this.previewMultiDuration
      : Math.max(1e-4, this.activeEditorClip?.duration ?? 1);
    const clamped = Math.max(0, Math.min(dur, time));
    this.previewPlayTime = clamped;
    this.animationNeedsScrubSync = true;
    if (pausePlayback) {
      this.paused = true;
      this.kernel.sendCommand({ type: 'SetPaused', paused: true });
    }
    const ownerId = this.activePreviewOwnerId ?? this.workspaceMode;
    this.kernel.sendCommand({ type: 'SeekPreview', ownerId, timeSec: clamped });
    this.rebuildAndNotifySnapshot();
  }

  public syncActiveEditorClipMeta(): void {
    this.activeEditorClip?.syncMetadataFromDanim();
    this.sendAnimationPreviewSettings();
    this.rebuildAndNotifySnapshot();
  }

  public stepEditorFrames(deltaFrames: number): void {
    const sr = this.activeEditorClip?.sampleRate ?? 60;
    const sampleRate = Math.max(1, sr);
    const t = this.workspaceMode === 'anim_editor'
      ? (Math.round(this.previewPlayTime * sampleRate) + deltaFrames) / sampleRate
      : this.previewPlayTime + deltaFrames / sampleRate;
    this.seekEditorClip(t, true);
  }

  public setHighlightedBone(boneName: string | null): void {
    if (this.highlightedBoneName === boneName) return;
    this.highlightedBoneName = boneName;
    this.rebuildAndNotifySnapshot();
  }

  public clearNotifyLogs(): void {
    this.animationNotifyRunner.clearLogs();
    this.animationNotifyLogs = EMPTY_NOTIFY_LOGS;
    this.rebuildAndNotifySnapshot();
  }

  public setPreviewCustomDebugOverlay(
    _overlay: PreviewCustomDebugOverlay | null,
  ): void {
    // Debug overlays are rendered natively by the Rust/Bevy preview gizmo pass.
  }

  public setPreviewMultiClips(
    specs: MultiPreviewActorSpec[],
    options?: {
      resetPlayTime?: boolean;
      autoPlay?: boolean;
      seekTime?: number;
      paused?: boolean;
    },
  ): void {
    if (!this.activePreviewOwnerId || this.workspaceMode !== 'motion_db_editor') return;
    let duration = 0.001;
    const actors: PreviewActorClipDoc[] = specs.map((spec) => {
      duration = Math.max(duration, spec.lastSampleTime - spec.firstSampleTime);
      return {
        id: spec.id,
        clipPath: spec.clipPath,
        firstSampleTime: spec.firstSampleTime,
        lastSampleTime: spec.lastSampleTime,
        colorHex: hexToCss(spec.colorHex),
      };
    });
    this.previewMultiDuration = duration;
    const cursor = options?.seekTime ?? (options?.resetPlayTime ? 0 : this.previewPlayTime);
    this.previewPlayTime = actors.length === 0 ? 0 : Math.max(0, Math.min(duration, cursor));
    if (typeof options?.paused === 'boolean') {
      this.paused = options.paused;
    } else if (typeof options?.autoPlay === 'boolean') {
      this.paused = !options.autoPlay;
    }
    this.activeEditorClip = specs[0]?.clip ?? null;
    this.kernel.sendCommand({
      type: 'SetPreviewActors',
      ownerId: this.activePreviewOwnerId,
      actors,
      timeSec: this.previewPlayTime,
    });
    this.kernel.sendCommand({ type: 'SetPaused', paused: this.paused });
    this.rebuildAndNotifySnapshot();
  }

  public setPreviewAnimBlueprint(doc: AnimBlueprintDoc | null): void {
    if (!doc) return;
    this.applyAnimBlueprintDoc(doc);
  }

  public getPreviewSkeleton(): DojoSkeleton | null {
    return this.previewCharacter?.skeleton ?? null;
  }

  public getCurrentSkeleton(): DojoSkeleton | null {
    return this.previewCharacter?.skeleton ?? null;
  }

  public getPreviewCurrentTime(): number {
    return this.previewPlayTime;
  }

  // ==================== VFX Preview ====================

  public setPreviewVfxDoc(
    doc: VfxDocument | null,
    options?: {
      seed?: number;
      showGround?: boolean;
      showSilhouette?: boolean;
      preserveTime?: boolean;
    },
  ): void {
    this.previewVfxDoc = doc;
    if (typeof options?.seed === 'number') this.vfxSeed = options.seed;
    if (typeof options?.showGround === 'boolean') {
      this.vfxShowGround = options.showGround;
    }
    if (typeof options?.showSilhouette === 'boolean') {
      this.vfxShowSilhouette = options.showSilhouette;
    }
    this.vfxElapsed = options?.preserveTime && doc ? Math.min(this.vfxElapsed, doc.duration) : 0;

    const ownerId = this.activePreviewOwnerId ?? 'vfx_editor';
    if (doc) {
      // The preview copy always loops. Transport speed is applied by Bevy's preview clock,
      // not also by the VFX simulator. The original asset stays available to PIE and notifies.
      const previewDoc: VfxDocument = { ...doc, loop: true, playbackSpeed: 1 };
      this.assetBridge.registerVfx(vfxPreviewAssetKey(ownerId), JSON.stringify(previewDoc));
      this.kernel.sendCommand({ type: 'SetPreviewGroundVisible', visible: this.vfxShowGround });
      this.kernel.sendCommand({ type: 'SetPaused', paused: this.vfxPaused });
      this.kernel.sendCommand({ type: 'SetTimeScale', scale: this.vfxSpeed });
      if (!options?.preserveTime) {
        this.kernel.sendCommand({ type: 'SeekPreview', ownerId, timeSec: 0 });
      }
    } else {
      this.kernel.sendCommand({ type: 'ReleasePreview', ownerId });
    }
  }

  public setVfxPreviewOptions(options: {
    showGround?: boolean;
    showSilhouette?: boolean;
    speed?: number;
    seed?: number;
    paused?: boolean;
  }): void {
    if (typeof options.showGround === 'boolean') {
      this.vfxShowGround = options.showGround;
      this.kernel.sendCommand({
        type: 'SetPreviewGroundVisible',
        visible: options.showGround,
      });
    }
    if (typeof options.showSilhouette === 'boolean') {
      this.vfxShowSilhouette = options.showSilhouette;
    }
    if (typeof options.speed === 'number') {
      this.vfxSpeed = options.speed;
      this.kernel.sendCommand({ type: 'SetTimeScale', scale: options.speed });
    }
    if (typeof options.seed === 'number') this.vfxSeed = options.seed;
    if (typeof options.paused === 'boolean') {
      this.vfxPaused = options.paused;
      this.kernel.sendCommand({ type: 'SetPaused', paused: options.paused });
    }
  }

  public seekVfxPreview(time: number, pausePlayback = true): void {
    this.vfxElapsed = Math.max(0, Math.min(this.previewVfxDoc?.duration ?? 1, time));
    if (pausePlayback) {
      this.vfxPaused = true;
      this.kernel.sendCommand({ type: 'SetPaused', paused: true });
    }
    const ownerId = this.activePreviewOwnerId ?? 'vfx_editor';
    this.kernel.sendCommand({ type: 'SeekPreview', ownerId, timeSec: this.vfxElapsed });
  }

  public restartVfxPreview(): void {
    this.vfxElapsed = 0;
    const ownerId = this.activePreviewOwnerId ?? 'vfx_editor';
    this.kernel.sendCommand({ type: 'SeekPreview', ownerId, timeSec: 0 });
  }

  public stepVfxPreview(dt = 1 / 60): void {
    this.seekVfxPreview(this.vfxElapsed + dt * this.vfxSpeed);
  }

  public setVfxPreviewParam(_name: string, _value: unknown): void {
    // Handled natively via VFX document updates
  }

  public getVfxPreviewState(): {
    active: boolean;
    elapsed: number;
    duration: number;
    paused: boolean;
    speed: number;
    seed: number;
    showGround: boolean;
    showSilhouette: boolean;
    activeParticles: number;
    alive: boolean;
  } {
    const active = this.previewVfxDoc !== null;
    const duration = Math.max(0.05, this.previewVfxDoc?.duration ?? 1.0);
    return {
      active,
      elapsed: this.vfxElapsed,
      duration,
      paused: this.vfxPaused,
      speed: this.vfxSpeed,
      seed: this.vfxSeed,
      showGround: this.vfxShowGround,
      showSilhouette: this.vfxShowSilhouette,
      activeParticles: this.vfxActiveParticles,
      alive: active,
    };
  }

  // ==================== Playback, Simulation & Controls ====================

  public togglePause(): void {
    this.paused = !this.paused;
    this.kernel.sendCommand({ type: 'SetPaused', paused: this.paused });
    this.rebuildAndNotifySnapshot();
  }

  public stepSingleFrame(): void {
    this.paused = true;
    this.kernel.sendCommand({ type: 'SetPaused', paused: true });
    this.stepEditorFrames(1);
  }

  public setTimeScale(scale: number): void {
    this.timeScale = Math.max(0.05, Math.min(4.0, scale));
    this.kernel.sendCommand({ type: 'SetTimeScale', scale: this.timeScale });
    this.rebuildAndNotifySnapshot();
  }

  public setAnimMode(mode: AnimGraphMode): void {
    if (this.animMode === mode) return;
    this.animMode = mode;
    this.rebuildAndNotifySnapshot();
  }

  public setManualClip(clipName: string): void {
    this.manualClipName = clipName;
    this.rebuildAndNotifySnapshot();
  }

  public seekManualClip(time: number): void {
    this.seekEditorClip(time, true);
  }

  public setExtractRootMotion(enabled: boolean): void {
    this.extractRootMotion = enabled;
    this.sendAnimationPreviewSettings();
    this.rebuildAndNotifySnapshot();
  }

  public setLockInPlaceWhenNoExtract(enabled: boolean): void {
    this.lockInPlaceWhenNoExtract = enabled;
    this.rebuildAndNotifySnapshot();
  }

  public setEnableFootIK(enabled: boolean): void {
    this.enableFootIK = enabled;
    this.rebuildAndNotifySnapshot();
  }

  public setEnableFootLock(enabled: boolean): void {
    this.enableFootLock = enabled;
    this.rebuildAndNotifySnapshot();
  }

  public setFootLockParams(_patch: Partial<FootLockNodeParams>): void {
    this.rebuildAndNotifySnapshot();
  }

  public getActiveAnimBlueprintPath(): string {
    return this.activeAnimBlueprintPath;
  }

  public applyAnimBlueprintDoc(
    doc: AnimBlueprintDoc,
    assetPath?: string,
    _resetState = false,
  ): void {
    this.activeAnimBlueprintDoc = doc;
    if (assetPath) this.activeAnimBlueprintPath = assetPath;
    const compiled = compileAnimBlueprint(doc);
    this.cachedAnimBlueprintSnap = {
      ...EMPTY_ANIM_BLUEPRINT_SNAPSHOT,
      assetPath: this.activeAnimBlueprintPath,
      name: doc.name,
      valid: compiled.valid,
      issueCount: compiled.issues.length,
      compiledNodes: [
        ...compiled.prePhysicsDefs.map((n) => ({
          id: n.id,
          type: n.type,
          label: n.label || n.type,
          phase: 'pre_physics' as const,
          enabled: n.enabled,
        })),
        ...compiled.postPhysicsDefs.map((n) => ({
          id: n.id,
          type: n.type,
          label: n.label || n.type,
          phase: 'post_physics' as const,
          enabled: n.enabled,
        })),
      ],
      footLockEnabled: this.enableFootLock,
      groundFootIKEnabled: this.enableFootIK,
    };
    this.rebuildAndNotifySnapshot();
  }

  public async loadAnimBlueprint(assetPath: string): Promise<void> {
    const doc = await dojoAssetManager.loadAnimBlueprint(assetPath);
    this.applyAnimBlueprintDoc(doc, assetPath, true);
  }

  public async loadMotionMatchingSource(assetPath: string): Promise<void> {
    await this.loadMotionMatchingDatabase(assetPath);
  }

  public async loadMotionMatchingDatabase(assetPath: string): Promise<void> {
    const skel = this.getCurrentSkeleton();
    if (!skel) return;
    await dojoAssetManager
      .loadAndBuildMotionRuntime(assetPath, skel)
      .catch((err) => {
        dojoConsole.warn(
          'engine',
          'DojoEngine',
          `Motion matching source load skipped (${assetPath}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  public setMotionMatchingOverrides(
    _overrides: Partial<MotionMatchingRuntimeOverrides>,
  ): void {
    this.rebuildAndNotifySnapshot();
  }

  public resetMotionMatching(): void {
    this.rebuildAndNotifySnapshot();
  }

  public setCrouching(crouching: boolean): void {
    this.crouching = crouching;
  }

  public getCrouching(): boolean {
    return this.crouching;
  }

  public requestJump(): void {
    this.kernel.setInput({
      moveAxisX: this.virtualMoveX,
      moveAxisY: this.virtualMoveY,
      keysDownMask:
        (this.virtualMoveGait === 'sprint' ? InputKeyMask.Sprint : 0) |
        InputKeyMask.Jump,
      keysPressedMask: InputKeyMask.Jump,
    });
  }

  public setVirtualMoveInput(x: number, y: number): void {
    this.virtualMoveX = x;
    this.virtualMoveY = y;
    this.kernel.setInput({
      moveAxisX: x,
      moveAxisY: y,
      keysDownMask: this.virtualMoveGait === 'sprint' ? InputKeyMask.Sprint : 0,
      keysPressedMask: InputKeyMask.None,
    });
  }

  public clearVirtualMoveInput(): void {
    this.virtualMoveX = 0;
    this.virtualMoveY = 0;
    this.kernel.setInput({
      moveAxisX: 0,
      moveAxisY: 0,
      keysDownMask: InputKeyMask.None,
      keysPressedMask: InputKeyMask.None,
    });
  }

  public setVirtualMoveGait(gait: MotionGait): void {
    this.virtualMoveGait = gait;
  }

  public getVirtualMoveGait(): MotionGait {
    return this.virtualMoveGait;
  }

  public getRotationMode(): CharacterRotationMode {
    return this.rotationMode;
  }

  public setRotationMode(mode: CharacterRotationMode): void {
    if (this.rotationMode === mode) return;
    this.rotationMode = mode;
    this.rebuildAndNotifySnapshot();
  }

  public toggleRotationMode(): void {
    this.setRotationMode(
      this.rotationMode === 'strafe' ? 'orient_to_movement' : 'strafe',
    );
  }

  public projectCharacterChooserAnchor(out: CharacterScreenAnchor): boolean {
    const canvas = this.kernel.getCanvas();
    const host = this.viewportHostEl ?? canvas?.parentElement;
    const w = host?.clientWidth || canvas?.clientWidth || 0;
    const h = host?.clientHeight || canvas?.clientHeight || 0;
    if (!this.telemetryScreenVisible || w <= 1 || h <= 1) {
      out.visible = false;
      return false;
    }
    const sx = this.telemetryScreenX * w;
    const sy = this.telemetryScreenY * h;
    out.visible = true;
    out.viewportWidth = w;
    out.viewportHeight = h;
    out.originX = sx;
    out.originY = sy;
    out.cardX = sx + 54;
    out.cardY = sy - 32;
    return true;
  }

  // ==================== Style & Debug Settings ====================

  public setDebugFlags(partial: Partial<DebugFlags>): void {
    this.debugFlags = { ...this.debugFlags, ...partial };
    this.kernel.sendCommand({ type: 'SetDebugFlags', flags: partial });
    this.rebuildAndNotifySnapshot();
  }

  public resetDebugFlags(): void {
    this.setDebugFlags({ ...DEFAULT_DEBUG_FLAGS });
  }

  public setLFPStyleSettings(partial: Partial<LFPStyleSettings>): void {
    if (this.isInPreviewMode()) {
      this.previewLfpSettings = { ...this.previewLfpSettings, ...partial };
      this.kernel.sendCommand({ type: 'SetLfpStyle', settings: this.previewLfpSettings });
    } else {
      const session = this.getActiveSceneSession();
      if (session) {
        session.lfpStyle = { ...session.lfpStyle, ...partial };
        this.kernel.sendCommand({ type: 'SetLfpStyle', settings: session.lfpStyle });
      } else {
        this.playgroundLfpSettings = {
          ...this.playgroundLfpSettings,
          ...partial,
        };
        this.kernel.sendCommand({ type: 'SetLfpStyle', settings: this.playgroundLfpSettings });
      }
    }
    this.rebuildAndNotifySnapshot();
  }

  public resetLFPStyleSettings(): void {
    this.setLFPStyleSettings({ ...DEFAULT_LFP_STYLE_SETTINGS });
  }

  // ==================== Screen Messages ====================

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
    if (removed) this.rebuildAndNotifySnapshot();
    return removed;
  }

  public clearScreenMessages(): void {
    this.screenMessages.clear();
    this.rebuildAndNotifySnapshot();
  }

  // ==================== Capture / MCP Diagnostics ====================

  public captureViewportScreenshot(mimeType = 'image/png'): string {
    const canvas = this.getCanvasElement();
    if (!canvas) {
      throw new Error('WASM WebGPU viewport canvas is not mounted');
    }
    return canvas.toDataURL(mimeType);
  }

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
  }): Promise<{
    mimeType: string;
    base64: string;
    timestamps: number[];
    duration: number;
  }> {
    const cached = await dojoVfxDocCache.getOrLoad(options.assetPath, (p) =>
      dojoAssetManager.loadVfxDoc(p),
    );
    const doc = cached.doc;
    const duration = Math.max(0.05, doc.duration);
    const normTimes =
      Array.isArray(options.times) && options.times.length === 4
        ? options.times
        : [0.08, 0.28, 0.55, 0.85].map((f) => Number((f * duration).toFixed(3)));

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

    const ownerId = `contact_sheet:${options.assetPath}`;
    this.assetBridge.registerVfx(ownerId, JSON.stringify(doc));
    this.kernel.sendCommand({ type: 'SpawnPreview', ownerId, assetKind: 'vfx', assetPath: ownerId });
    this.kernel.sendCommand({ type: 'SetActiveViewport', target: 'preview', id: ownerId });

    const positions: Array<[number, number]> = [
      [0, 0],
      [cellW, 0],
      [0, cellH],
      [cellW, cellH],
    ];

    try {
      for (let i = 0; i < 4; i++) {
        const t = Math.max(0, normTimes[i]);
        this.kernel.sendCommand({ type: 'SeekPreview', ownerId, timeSec: t });
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        const srcCanvas = this.getCanvasElement();
        const [ox, oy] = positions[i];
        if (srcCanvas && srcCanvas.width > 0 && srcCanvas.height > 0) {
          ctx2d.drawImage(srcCanvas, ox, oy, cellW, cellH);
        }
        ctx2d.fillStyle = 'rgba(10, 13, 20, 0.78)';
        ctx2d.fillRect(ox + 10, oy + 10, 146, 26);
        ctx2d.strokeStyle = 'rgba(255, 255, 255, 0.16)';
        ctx2d.strokeRect(ox + 10, oy + 10, 146, 26);
        ctx2d.fillStyle = '#f3f6fc';
        ctx2d.font =
          "600 13px 'JetBrains Mono', 'Cascadia Mono', Consolas, 'SF Mono', Menlo, monospace";
        ctx2d.fillText(`#${i + 1}  t = ${t.toFixed(3)}s`, ox + 18, oy + 27);
      }
    } finally {
      this.kernel.sendCommand({ type: 'ReleasePreview', ownerId });
      this.syncActiveViewportTarget();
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

  // ==================== WASM Telemetry & Event Loop ====================

  private handleWasmEvent(ev: RuntimeEvent): void {
    switch (ev.type) {
      case 'Ready':
        this.isReady = true;
        this.rebuildAndNotifySnapshot();
        break;
      case 'SceneLoaded': {
        this.telemetryEntityCount = ev.entityCount;
        this.rebuildAndNotifySnapshot();
        break;
      }
      case 'PlayStateChanged': {
        const session = this.sceneSessions.get(ev.sessionId);
        if (session) {
          session.playState = ev.playState;
          if (ev.playState === 'edit') {
            this.liveMotionMatchingSnap = EMPTY_MM_SNAPSHOT;
            this.telemetryScreenVisible = false;
          }
          this.rebuildAndNotifySnapshot();
        }
        break;
      }
      case 'MotionMatchingSnapshot': {
        this.liveMotionMatchingSnap = ev.snapshot;
        this.rebuildAndNotifySnapshot();
        break;
      }
      case 'MotionMatchingProgress': {
        const pct = Math.round(Math.max(0, Math.min(1, ev.progress)) * 100);
        const detail =
          ev.loadedBytes > 0
            ? `${ev.completed}/${ev.total} · ${(ev.loadedBytes / (1024 * 1024)).toFixed(1)} MB · ${pct}%`
            : ev.total > 0
              ? `${ev.completed}/${ev.total} · ${pct}%`
              : undefined;
        this.screenMessages.add(ev.label, {
          key: 'mm_load_progress',
          severity:
            ev.phase === 'ready'
              ? 'success'
              : ev.phase === 'error'
                ? 'error'
                : 'info',
          detail,
          progress: ev.phase === 'ready' || ev.phase === 'error' ? undefined : ev.progress,
          duration: ev.phase === 'ready' ? 4.5 : ev.phase === 'error' ? 6.0 : 0,
        });
        this.rebuildAndNotifySnapshot();
        break;
      }
      case 'ModelLoadStatus': {
        this.pendingModelLoadStatus = {
          pending: ev.pending,
          activePath: ev.activePath,
        };
        if (ev.failedPath) {
          const shortName = ev.failedPath.split('/').pop() ?? ev.failedPath;
          dojoConsole.error(
            'assets',
            'ModelLoader',
            `Failed to load model "${ev.failedPath}": ${ev.error ?? 'Unknown error'}`,
            { assetPath: ev.failedPath },
          );
          this.screenMessages.add(`Failed to load model: ${shortName}`, {
            key: 'model_load_error',
            severity: 'error',
            detail: ev.error ?? undefined,
            duration: 8.0,
          });
        }
        if (ev.pending <= 0) {
          if (this.modelLoadProgressTimer !== null) {
            clearTimeout(this.modelLoadProgressTimer);
            this.modelLoadProgressTimer = null;
          }
          this.screenMessages.remove('model_load_progress');
          this.rebuildAndNotifySnapshot();
        } else {
          const showPending = () => {
            this.modelLoadProgressTimer = null;
            if (this.isDisposed || this.pendingModelLoadStatus.pending <= 0) return;
            const path = this.pendingModelLoadStatus.activePath ?? '';
            const shortName = path.split('/').pop()?.replace(/\.(glb|gltf)$/i, '') || 'model';
            const label =
              this.pendingModelLoadStatus.pending > 1
                ? `Loading models (${this.pendingModelLoadStatus.pending} remaining): ${shortName}…`
                : `Loading model: ${shortName}…`;
            this.screenMessages.add(label, {
              key: 'model_load_progress',
              severity: 'info',
              progress: 'indeterminate',
              duration: 0,
            });
            this.rebuildAndNotifySnapshot();
          };
          if (this.modelLoadProgressTimer === null) {
            // Brief 120ms debounce prevents flashing a banner on instant cached model spawns.
            this.modelLoadProgressTimer = setTimeout(showPending, 120);
          }
        }
        break;
      }
      case 'GizmoHoverChanged': {
        this.gizmoHoveredAxis = ev.axis;
        break;
      }
      case 'EntityTransformPreview': {
        const session = this.sceneSessions.get(ev.sessionId);
        if (session) {
          const ent = session.entities.find((e) => e.id === ev.entityId);
          if (ent) {
            ent.transform = {
              position: [...ev.transform.position] as [number, number, number],
              rotation: [...ev.transform.rotation] as [number, number, number],
              scale: [...ev.transform.scale] as [number, number, number],
            };
          }
          const docEnt = session.doc.entities.find((e) => e.id === ev.entityId);
          if (docEnt) {
            docEnt.transform = {
              position: [...ev.transform.position] as [number, number, number],
              rotation: [...ev.transform.rotation] as [number, number, number],
              scale: [...ev.transform.scale] as [number, number, number],
            };
          }
          session.onTransformPreview?.(ev.entityId, ev.transform);
        }
        break;
      }
      case 'EntityTransformCommitted': {
        const session = this.sceneSessions.get(ev.sessionId);
        if (session) {
          this.applySceneEntityTransform(ev.sessionId, ev.entityId, ev.transform);
          session.onTransformCommit?.(ev.entityId, ev.before, ev.transform);
        }
        break;
      }
      default:
        break;
    }
  }

  private startTelemetryLoop(): void {
    if (typeof requestAnimationFrame === 'undefined') return;
    this.lastPollTimeMs = performance.now();
    let lastUiPublishAtMs = -Infinity;

    const tick = (nowMs: number) => {
      if (this.isDisposed) return;
      const dtSec = Math.max(0, Math.min(0.1, (nowMs - this.lastPollTimeMs) * 0.001));
      this.lastPollTimeMs = nowMs;

      const messagesExpired = this.screenMessages.tick(dtSec);
      let firstRuntimeTick = false;

      const t = this.kernel.readTelemetry();
      {
        const frameMs = t[TelemetrySlot.FrameTimeMs];
        firstRuntimeTick = this.telemetryFrameMs === 0 && frameMs > 0;
        if (firstRuntimeTick) {
          this.telemetryFrameMs = Math.round(frameMs * 100) / 100;
        }
        const fps = t[TelemetrySlot.Fps];
        if (fps > 0) {
          const roundedFps = Math.round(fps);
          if (
            roundedFps !== this.telemetryFps &&
            (this.telemetryFps === 0 || nowMs - this.lastFpsPublishAtMs >= 250)
          ) {
            this.telemetryFps = roundedFps;
            this.lastFpsPublishAtMs = nowMs;
            for (const listener of this.fpsListeners) {
              listener();
            }
          }
        }
        this.telemetryPieTime =
          Math.round((t[TelemetrySlot.PieElapsedTime] || 0) * 100) / 100;
        this.telemetryEntityCount = Math.round(t[TelemetrySlot.EntityCount] || 0);
        this.telemetryPosX = Math.round((t[TelemetrySlot.PlayerPosX] || 0) * 1000) / 1000;
        this.telemetryPosY = Math.round((t[TelemetrySlot.PlayerPosY] || 0) * 1000) / 1000;
        this.telemetryPosZ = Math.round((t[TelemetrySlot.PlayerPosZ] || 0) * 1000) / 1000;
        this.telemetrySpeedH =
          Math.round((t[TelemetrySlot.PlayerSpeedH] || 0) * 100) / 100;
        this.telemetryGrounded = (t[TelemetrySlot.PlayerGrounded] ?? 1) >= 0.5;
        this.telemetryClipTime = t[TelemetrySlot.ActiveClipTime] || 0;
        this.telemetryClipDuration = t[TelemetrySlot.ActiveClipDuration] || 0;
        this.vfxActiveParticles = Math.round(t[TelemetrySlot.VfxActiveParticles] || 0);
        this.telemetryScreenX = t[TelemetrySlot.PlayerScreenX] || 0;
        this.telemetryScreenY = t[TelemetrySlot.PlayerScreenY] || 0;
        this.telemetryScreenVisible = (t[TelemetrySlot.PlayerScreenVisible] || 0) >= 0.5;
      }

      if (this.isInPreviewMode() && !this.paused && this.activeEditorClip) {
        if (this.workspaceMode === 'motion_db_editor') {
          // The same native clock drives both the skins and the PSDB playhead.
          this.previewPlayTime = Math.min(this.previewMultiDuration, this.telemetryClipTime);
        } else if (this.workspaceMode === 'anim_editor' || this.workspaceMode === 'model_editor') {
          const clip = this.activeEditorClip;
          if (Math.abs(clip.duration - this.telemetryClipDuration) < 0.002) {
            this.previewPlayTime = Math.min(clip.duration, this.telemetryClipTime);
          }
        } else {
          const dur = Math.max(1e-4, this.activeEditorClip.duration);
          const nextT = this.previewPlayTime + dtSec * this.timeScale;
          this.previewPlayTime = this.activeEditorClip.loop
            ? nextT % dur
            : Math.min(dur, nextT);
        }
      }
      if (this.workspaceMode === 'vfx_editor' && this.previewVfxDoc && !this.vfxPaused) {
        this.vfxElapsed = Math.min(this.previewVfxDoc.duration, this.telemetryClipTime);
      }

      // Only the telemetry-driven UI snapshot is rate-limited. Camera input, rendering,
      // telemetry ingestion and explicit edits are independent of this cadence.
      if (firstRuntimeTick || messagesExpired || nowMs - lastUiPublishAtMs >= UI_TELEMETRY_INTERVAL_MS) {
        lastUiPublishAtMs = nowMs;
        this.rebuildAndNotifySnapshot();
      }
      this.pollRafId = requestAnimationFrame(tick);
    };

    this.pollRafId = requestAnimationFrame(tick);
  }

  // ==================== Structural-Sharing Snapshot Builder ====================

  private getCachedBonesSummary(skeleton: DojoSkeleton | null): BoneSummary[] {
    if (!skeleton) return EMPTY_BONES;
    if (this.cachedBonesSkeleton === skeleton) {
      return this.cachedBonesSummary;
    }
    this.cachedBonesSkeleton = skeleton;
    this.cachedBonesSummary = skeleton.bones.map((b) => ({
      index: b.index,
      name: b.name,
      parentIndex: b.parentIndex,
      retargetingMode: b.retargetingMode,
    }));
    return this.cachedBonesSummary;
  }

  private getCachedClipsSummary(
    clips: readonly DojoAnimClip[] | undefined,
  ): ClipSummary[] {
    if (!clips || clips.length === 0) return EMPTY_CLIPS;
    if (this.cachedClipsSource === clips) {
      return this.cachedClipsSummary;
    }
    this.cachedClipsSource = clips;
    this.cachedClipsSummary = clips.map((c) => ({
      name: c.name,
      duration: c.duration,
      loop: c.loop,
      hasRootMotion: c.hasRootMotion,
    }));
    return this.cachedClipsSummary;
  }

  private getCachedMatchReport(
    clip: DojoAnimClip | null,
    skeleton: DojoSkeleton | null,
  ): SkeletonMatchReport | null {
    if (!clip || !skeleton) return null;
    if (
      this.cachedMatchClip === clip &&
      this.cachedMatchSkeleton === skeleton
    ) {
      return this.cachedMatchReport;
    }
    this.cachedMatchClip = clip;
    this.cachedMatchSkeleton = skeleton;
    this.cachedMatchReport = clip.getSkeletonMatchReport(skeleton);
    return this.cachedMatchReport;
  }

  private reusePosTuple(x: number, y: number, z: number): [number, number, number] {
    const prev = this.cachedPosTuple;
    if (prev[0] === x && prev[1] === y && prev[2] === z) {
      return prev;
    }
    this.cachedPosTuple = [x, y, z];
    return this.cachedPosTuple;
  }

  private buildSnapshot(): EngineSnapshot {
    const session = this.getActiveSceneSession();
    const inPreview = this.isInPreviewMode();
    const playState: PlayState = session?.playState ?? 'edit';
    const entityCount =
      this.telemetryEntityCount > 0
        ? this.telemetryEntityCount
        : (session?.entities.length ?? 0);
    const pieElapsedTime =
      playState !== 'edit'
        ? this.telemetryPieTime > 0
          ? this.telemetryPieTime
          : (session?.pieElapsedTime ?? 0)
        : 0;

    const previewChar = this.previewCharacter;
    const activeSkeleton = previewChar?.skeleton ?? null;
    const activeClip = inPreview ? this.activeEditorClip : null;
    const animationClip = this.workspaceMode === 'anim_editor' ? activeClip : null;
    if (animationClip) this.updateAnimationPreviewUi(animationClip);
    const duration = this.workspaceMode === 'motion_db_editor'
      ? this.previewMultiDuration
      : Math.max(1e-4, activeClip?.duration ?? (this.telemetryClipDuration > 0 ? this.telemetryClipDuration : 1));
    const rawTime = inPreview
      ? this.previewPlayTime
      : this.telemetryClipTime;
    const currentTime = Math.round(rawTime * 1000) / 1000;
    const normalizedTime = Math.round((Math.min(duration, Math.max(0, rawTime)) / duration) * 1000) / 1000;

    const activeLfp = inPreview
      ? this.previewLfpSettings
      : (session?.lfpStyle ?? this.playgroundLfpSettings);

    return {
      ready: this.isReady || Boolean(session) || Boolean(previewChar),
      workspaceMode: this.workspaceMode,
      playState,
      activeSceneSessionId: this.activeSceneSessionId,
      activeWorldEntityCount: entityCount,
      pieElapsedTime,
      fps: this.telemetryFps,
      frameTimeMs: this.telemetryFrameMs,
      paused: this.paused,
      timeScale: this.timeScale,

      assetName: inPreview
        ? (previewChar?.name ?? this.activeAnimBlueprintDoc.name ?? 'Preview')
        : (session?.doc.name ?? 'Scene'),
      assetPath: inPreview ? previewChar?.assetPath : session?.id,
      boneCount: activeSkeleton?.boneCount ?? 0,
      bones: this.getCachedBonesSummary(activeSkeleton),
      clips: this.getCachedClipsSummary(previewChar?.clips),
      modelMeta: previewChar?.meta,
      meshSummaries: previewChar?.meshSummaries ?? EMPTY_MESHES,
      materialNames: previewChar?.materialNames ?? EMPTY_STRINGS,
      highlightedBoneName: this.highlightedBoneName,

      animMode: this.animMode,
      activeStateLabel: inPreview
        ? (activeClip?.name ?? 'Preview')
        : playState === 'edit'
          ? 'Edit Mode'
          : this.liveMotionMatchingSnap.active
            ? this.liveMotionMatchingSnap.winningDatabaseName
            : 'PIE (WASM)',
      manualClipName: activeClip?.name ?? this.manualClipName,
      currentTime,
      duration,
      normalizedTime,
      activeSampleRate: activeClip?.sampleRate ?? 60,
      locomotionParam: 0,

      extractRootMotion: this.extractRootMotion,
      lockInPlaceWhenNoExtract: this.lockInPlaceWhenNoExtract,
      enableFootIK: this.enableFootIK,
      enableFootLock: this.enableFootLock,
      rotationMode: this.rotationMode,

      isGrounded: this.telemetryGrounded,
      position: this.reusePosTuple(
        this.telemetryPosX,
        this.telemetryPosY,
        this.telemetryPosZ,
      ),
      speedHorizontal: this.telemetrySpeedH,
      lastRootMotionDelta: ZERO_VEC3,
      lastRootMotionSpeed: 0,

      activeClipMatchReport: this.getCachedMatchReport(activeClip, activeSkeleton),
      activeNotifyStates: animationClip ? this.animationNotifyStates : EMPTY_NOTIFY_STATES,
      recentNotifyLogs: animationClip ? this.animationNotifyLogs : EMPTY_NOTIFY_LOGS,
      curveValues: animationClip ? this.animationCurveValues : EMPTY_CURVE_VALUES,

      debugFlags: this.debugFlags,
      lfpStyle: activeLfp,
      lightningEnabled: this.lightningEnabled,
      lightningIntensity: this.lightningIntensity,
      motionMatching: this.liveMotionMatchingSnap,
      animBlueprint: this.cachedAnimBlueprintSnap,
      screenMessages: this.screenMessages.getSnapshot(),
    };
  }

  private rebuildAndNotifySnapshot(): void {
    const next = this.buildSnapshot();
    if (this.snapshot && snapshotsShallowEqual(this.snapshot, next)) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}
