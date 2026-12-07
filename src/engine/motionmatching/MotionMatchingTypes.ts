// ==================== Schema Asset Document (.dschema.json) ====================

export type PoseSearchDataPreprocessor =
  | 'none'
  | 'normalize'
  | 'normalize_only_by_deviation'
  | 'normalize_with_common_schema';

export type PoseSearchInputQueryPose =
  | 'useContinuingPose'
  | 'useCharacterPose';

export type TrajectorySampleFlag =
  | 'position'
  | 'positionXZ'
  | 'velocity'
  | 'velocityXZ'
  | 'velocityDirXZ'
  | 'facing'
  | 'facingXZ';

export type PoseBoneFlag = 'position' | 'velocity' | 'rotation';

export interface TrajectorySampleDef {
  id: string;
  /** Time offset in seconds relative to sample time (negative = past, positive = future) */
  offset: number;
  flags: TrajectorySampleFlag[];
  weight: number;
  normalizationGroup?: string;
  color: string;
}

export interface TrajectoryChannelDef {
  id: string;
  type: 'trajectory';
  label: string;
  weight: number;
  samples: TrajectorySampleDef[];
}

export interface PoseSampledBoneDef {
  id: string;
  boneName: string;
  flags: PoseBoneFlag[];
  weight: number;
  normalizationGroup?: string;
  color: string;
}

export interface PoseChannelDef {
  id: string;
  type: 'pose';
  label: string;
  weight: number;
  inputQueryPose: PoseSearchInputQueryPose;
  useCharacterSpaceVelocities: boolean;
  sampledBones: PoseSampledBoneDef[];
}

export type PoseSearchChannelDef = TrajectoryChannelDef | PoseChannelDef;

export interface PoseSearchSchemaDoc {
  version: 1;
  name: string;
  sampleRate: number;
  dataPreprocessor: PoseSearchDataPreprocessor;
  channels: PoseSearchChannelDef[];
}

// ==================== Compiled Schema (Flat Atomic Channels) ====================

export type AtomicFeatureKind = 'position' | 'velocity' | 'heading';
export type FeatureSourceKind = 'trajectory' | 'bone';

export interface CompiledFeatureChannel {
  index: number;
  parentChannelId: string;
  parentLabel: string;
  label: string;
  source: FeatureSourceKind;
  kind: AtomicFeatureKind;
  offset: number;
  cardinality: number;
  stripY: boolean;
  normalize: boolean;
  weight: number;
  normalizationGroup: string;
  sampleTimeOffset: number;
  boneName: string;
  headingAxis: 'x' | 'y' | 'z';
  inputQueryPose: PoseSearchInputQueryPose;
  useCharacterSpaceVelocities: boolean;
  colorHex: number;
}

export interface CompiledSchema {
  doc: PoseSearchSchemaDoc;
  sampleRate: number;
  cardinality: number;
  channels: CompiledFeatureChannel[];
  /** Unique bone names referenced by pose channels */
  requiredBoneNames: string[];
  /** Indices of non-normalized trajectory velocity channels (used for speed-ratio PlayRate warping) */
  trajectoryVelocityChannelIndices: number[];
}

// ==================== Database Asset Document (.dmm.json) ====================

export type PoseSearchMode = 'pca_kdtree' | 'brute_force';

export interface PoseSearchDatabaseAssetEntry {
  id: string;
  /** Relative path under assets/ (e.g. "animations/locomotion/MM_Run_F.danim") */
  animPath: string;
  enabled: boolean;
  disableReselection: boolean;
  /** Optional override for whether PoseSearch treats this clip as looping (UE5 Looping option) */
  loopingOverride?: 'default' | 'loop' | 'no_loop';
  /** [0, 0] means entire clip range */
  samplingRange: [number, number];
  /** Per-clip cost addend (negative favors clip, positive penalizes) */
  costBias: number;
}

export interface PoseSearchDatabaseDoc {
  version: 1;
  name: string;
  /** Relative path to .dschema.json under assets/ */
  schemaPath: string;
  /** Optional relative path to preview .glb under assets/ (empty = Procedural Mannequin) */
  previewModelPath?: string;
  /** Optional relative path to .dnorm.json for cross-database shared MAD normalization */
  normalizationSetPath?: string;
  /** Optional gameplay/ABP tags exposed when this database is active (e.g. ["Pivots"]) */
  tags?: string[];

  continuingPoseCostBias: number;
  baseCostBias: number;
  loopingCostBias: number;

  /** Trimming for non-looping clips: [startOffset, endOffset] (endOffset typically -0.3) */
  excludeFromDatabaseStart: number;
  excludeFromDatabaseEnd: number;

  searchMode: PoseSearchMode;
  numberOfPrincipalComponents: number;
  kdTreeMaxLeafSize: number;
  kdTreeQueryNumNeighbors: number;

  /** Don't jump to poses of same clip within [min, max] seconds around continuing pose */
  poseJumpThresholdTime: [number, number];
  /** Prevent reselecting poses chosen within the last N seconds */
  poseReselectHistory: number;
  /** Minimum interval between full database searches (0 = every frame) */
  searchThrottleTime: number;

  blendTime: number;
  useInertialization: boolean;
  playRateRange: [number, number];

  assets: PoseSearchDatabaseAssetEntry[];
}

// ==================== Normalization Set Document (.dnorm.json) ====================

export interface PoseSearchNormalizationSetDoc {
  version: 1;
  name: string;
  /** Relative paths to .dmm.json databases participating in shared MAD normalization */
  databases: string[];
}

// ==================== Motion Matching Chooser Document (.dchooser.json) ====================

export type MotionMovementMode = 'on_ground' | 'in_air';
export type MotionStance = 'stand' | 'crouch';
export type MotionMovementState = 'idle' | 'moving';
export type MotionGait = 'walk' | 'run' | 'sprint';
export type MotionMatchingInterruptMode =
  | 'do_not_interrupt'
  | 'interrupt_on_database_change';
export type MotionMatchingSourceKind = 'database' | 'chooser';

export interface MotionMatchingQueryContext {
  movementMode: MotionMovementMode;
  stance: MotionStance;
  movementState: MotionMovementState;
  gait: MotionGait;
  speed2D: number;
  timeToLand: number;
  isStarting: boolean;
  isPivoting: boolean;
  shouldTurnInPlace: boolean;
  shouldSpinTransition: boolean;
  justLandedLight: boolean;
  justLandedHeavy: boolean;
  justTraversed: boolean;
  currentDatabaseTags: readonly string[];
}

export type ChooserEvaluationMode = 'all_results' | 'first_match';
export type ChooserColumnKind = 'enum' | 'multi_enum' | 'bool' | 'float_range';

export type MotionContextField =
  | 'movementMode'
  | 'stance'
  | 'movementState'
  | 'gait'
  | 'speed2D'
  | 'timeToLand'
  | 'isStarting'
  | 'isPivoting'
  | 'shouldTurnInPlace'
  | 'shouldSpinTransition'
  | 'justLandedLight'
  | 'justLandedHeavy'
  | 'justTraversed';

export type ChooserCellCondition =
  | { kind: 'any' }
  | { kind: 'enum'; op: 'equal' | 'not_equal'; value: string }
  | { kind: 'multi_enum'; values: string[] }
  | { kind: 'bool'; value: boolean }
  | {
      kind: 'float_range';
      min: number | null;
      max: number | null;
      minInclusive?: boolean;
      maxInclusive?: boolean;
    };

export interface ChooserColumnDef {
  id: string;
  label: string;
  field: MotionContextField;
  kind: ChooserColumnKind;
  enumOptions?: string[];
}

export type ChooserRowOutput =
  | { type: 'database'; databasePath: string }
  | { type: 'nested'; tableId: string };

export interface ChooserRowDef {
  id: string;
  label?: string;
  enabled: boolean;
  /** Map from ChooserColumnDef.id -> condition (missing key means 'any') */
  cells: Record<string, ChooserCellCondition>;
  output: ChooserRowOutput;
}

export interface ChooserTableNode {
  id: string;
  name: string;
  /** Optional override for table evaluation mode; falls back to document mode */
  mode?: ChooserEvaluationMode;
  columns: ChooserColumnDef[];
  rows: ChooserRowDef[];
}

export interface PoseSearchChooserDoc {
  version: 1;
  name: string;
  mode: ChooserEvaluationMode;
  fallbackDatabasePath?: string;
  /** Optional preview model override */
  previewModelPath?: string;
  rootTableId: string;
  tables: ChooserTableNode[];
}

export function createDefaultMotionContext(): MotionMatchingQueryContext {
  return {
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
}

// ==================== Trajectory Types ====================

export interface MotionVec3Like {
  x: number;
  y: number;
  z: number;
}

export interface MotionQuatLike {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface TransformTrajectorySample<
  TVec extends MotionVec3Like = MotionVec3Like,
  TQuat extends MotionQuatLike = MotionQuatLike,
> {
  position: TVec;
  facing: TQuat;
  accumulatedSeconds: number;
}

export interface TransformTrajectory<
  TVec extends MotionVec3Like = MotionVec3Like,
  TQuat extends MotionQuatLike = MotionQuatLike,
> {
  samples: TransformTrajectorySample<TVec, TQuat>[];
}

export interface TrajectoryPredictorConfig {
  historyCount: number;
  historySampleInterval: number;
  predictionCount: number;
  predictionSampleInterval: number;
  maxWalkSpeed: number;
  maxRunSpeed: number;
  acceleration: number;
  groundFriction: number;
  brakingDeceleration: number;
  brakingFriction: number;
  rotateTowardsMovementSpeed: number;
  bendVelocityTowardsAcceleration: number;
  /** Max controller/camera yaw rate (rad/s) projected into future curved arcs (UE5 MaxControllerYawRate) */
  maxControllerYawRate?: number;
}

// ==================== Search Index & Result Types ====================

export interface IndexedPoseMetadata {
  poseIdx: number;
  indexAssetIdx: number;
  sourceAssetIdx: number;
  animPath: string;
  clipName: string;
  time: number;
  costAddend: number;
  blockTransition: boolean;
  speed: number;
}

export interface SearchIndexAsset {
  indexAssetIdx: number;
  sourceAssetIdx: number;
  animPath: string;
  clipName: string;
  duration: number;
  looping: boolean;
  disableReselection: boolean;
  firstPoseIdx: number;
  poseCount: number;
  firstSampleIdx: number;
  lastSampleIdx: number;
  firstSampleTime: number;
  lastSampleTime: number;
}

export interface SearchIndexStats {
  totalPoses: number;
  totalAssets: number;
  activeAssets: number;
  cardinality: number;
  pcaComponents: number;
  pcaExplainedVariance: number;
  averageSpeed: number;
  maxSpeed: number;
  averageAcceleration: number;
  maxAcceleration: number;
  memoryBytes: number;
  buildTimeMs: number;
}

export interface ChannelCostEntry {
  channelIndex: number;
  label: string;
  parentLabel: string;
  source: FeatureSourceKind;
  cost: number;
  weight: number;
  colorHex: number;
}

export interface PoseSearchCost {
  totalCost: number;
  dissimilarityCost: number;
  notifyCostAddend: number;
  continuingPoseCostAddend: number;
}

export interface PoseSearchResult {
  valid: boolean;
  poseIdx: number;
  indexAssetIdx: number;
  sourceAssetIdx: number;
  animPath: string;
  clipName: string;
  assetTime: number;
  cost: PoseSearchCost;
  isContinuingPose: boolean;
  wantedPlayRate: number;
  searchTimeMs: number;
  candidatesEvaluated: number;
  bestPosePosInKnn: number;
  channelCosts: ChannelCostEntry[];
  databasePath?: string;
  databaseName?: string;
  databaseTags?: string[];
}

export interface MotionMatchingTransitionLog {
  id: number;
  timestamp: number;
  fromClip: string;
  fromTime: number;
  toClip: string;
  toTime: number;
  poseIdx: number;
  totalCost: number;
  blendMode: 'inertialization' | 'crossfade';
  fromDatabase?: string;
  toDatabase?: string;
  interruptMode?: MotionMatchingInterruptMode;
}

export type MotionMatchingDriveMode =
  | 'steered_root_motion'
  | 'raw_root_motion'
  | 'kinematic_cmc';

export type CharacterRotationMode = 'orient_to_movement' | 'strafe';

export interface MotionMatchingRuntimeOverrides {
  searchMode?: PoseSearchMode;
  useInertialization?: boolean;
  blendTime?: number;
  continuingPoseCostBias?: number;
  poseReselectHistory?: number;
  searchThrottleTime?: number;
  enablePlayRateWarping?: boolean;
  driveMode?: MotionMatchingDriveMode;
}

export interface MotionMatchingDebugSnapshot {
  active: boolean;
  sourceKind: MotionMatchingSourceKind;
  sourcePath: string;
  chooserName: string;
  activeCandidateDatabases: string[];
  winningDatabasePath: string;
  winningDatabaseName: string;
  winningDatabaseTags: string[];
  interruptMode: MotionMatchingInterruptMode;
  motionContext: MotionMatchingQueryContext | null;

  databasePath: string;
  databaseName: string;
  schemaPath: string;
  schemaName: string;
  searchMode: PoseSearchMode;
  driveMode: MotionMatchingDriveMode;
  blendMode: 'inertialization' | 'crossfade';
  blendTime: number;
  blendRemaining: number;
  continuingPoseCostBias: number;
  poseReselectHistory: number;
  searchThrottleTime: number;
  enablePlayRateWarping: boolean;

  totalPoses: number;
  totalAssets: number;
  cardinality: number;
  pcaComponents: number;
  pcaExplainedVariance: number;

  currentClipName: string;
  currentAnimPath: string;
  currentTime: number;
  currentPoseIdx: number;
  isContinuingPose: boolean;
  wantedPlayRate: number;

  totalCost: number;
  dissimilarityCost: number;
  continuingCostAddend: number;
  notifyCostAddend: number;
  searchTimeMs: number;
  candidatesEvaluated: number;
  bestPosePosInKnn: number;
  jumpCount: number;

  channelCosts: ChannelCostEntry[];
  recentTransitions: MotionMatchingTransitionLog[];
}

export function generateMotionId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function parseCssHexColor(hex: string, fallback = 0x2f81f7): number {
  const clean = hex.trim().replace(/^#/, '');
  const parsed = Number.parseInt(clean, 16);
  return Number.isFinite(parsed) ? parsed : fallback;
}
