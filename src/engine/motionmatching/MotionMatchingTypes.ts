import * as THREE from 'three';

// ==================== Schema Asset Document (.dschema.json) ====================

export type PoseSearchDataPreprocessor =
  | 'none'
  | 'normalize'
  | 'normalize_only_by_deviation';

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

// ==================== Trajectory Types ====================

export interface TransformTrajectorySample {
  position: THREE.Vector3;
  facing: THREE.Quaternion;
  accumulatedSeconds: number;
}

export interface TransformTrajectory {
  samples: TransformTrajectorySample[];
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
}

export interface MotionMatchingRuntimeOverrides {
  searchMode?: PoseSearchMode;
  useInertialization?: boolean;
  blendTime?: number;
  continuingPoseCostBias?: number;
  poseReselectHistory?: number;
  searchThrottleTime?: number;
  enablePlayRateWarping?: boolean;
}

export interface MotionMatchingDebugSnapshot {
  active: boolean;
  databasePath: string;
  databaseName: string;
  schemaPath: string;
  schemaName: string;
  searchMode: PoseSearchMode;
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
