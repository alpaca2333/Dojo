import type {
  MotionMatchingDriveMode,
  PoseSearchMode,
} from '../../motionmatching/MotionMatchingTypes';

export const ANIM_BLUEPRINT_VERSION = 1;

export type AnimPipelinePhase = 'pre_physics' | 'post_physics';
export type AnimNodeSpace = 'local' | 'component';

export type AnimBlueprintNodeType =
  | 'motion_matching'
  | 'state_machine'
  | 'locomotion_blendspace'
  | 'clip_player'
  | 'inertialization'
  | 'pose_blend'
  | 'foot_lock'
  | 'ground_foot_ik'
  | 'leg_ik_solver'
  | 'bone_dynamics'
  | 'output_pose';

export type AnimStateConditionVar =
  | 'isMoving'
  | 'isGrounded'
  | 'isSprinting'
  | 'isCrouching'
  | 'speed2D'
  | 'speedY'
  | 'stateTime'
  | 'remainingTime'
  | 'remainingRatio';

export type AnimStateConditionOp =
  | 'isTrue'
  | 'isFalse'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export interface AnimStateConditionDef {
  variable: AnimStateConditionVar;
  op: AnimStateConditionOp;
  value?: number;
}

export type AnimStateBlendMode = 'crossfade' | 'inertialization';

export interface AnimStateDef {
  id: string;
  name: string;
  /** Conduit states evaluate outgoing transitions immediately without playing a clip */
  isConduit?: boolean;
  /** Relative path under assets/ to `.danim` clip (empty for conduit states) */
  clipPath?: string;
  loop?: boolean;
  playRate?: number;
  startPosition?: number;
  resetOnEntry?: boolean;
  /** Optional Sync Group name (e.g. "Foot") for UE-style marker-based phase synchronization across states */
  syncGroup?: string;
  position?: [number, number];
}

export interface AnimStateTransitionDef {
  id: string;
  fromStateId: string;
  toStateId: string;
  /** Lower priority number wins when multiple transitions are true simultaneously (UE convention) */
  priority?: number;
  /** Crossfade / inertialization blend duration in seconds */
  duration: number;
  blendMode?: AnimStateBlendMode;
  /** UE bAutomaticRuleBasedOnSequencePlayerInState: triggers when remaining time <= triggerTime (or <= duration when < 0) */
  automaticRule?: boolean;
  automaticRuleTriggerTime?: number;
  /** Logical AND conditions; empty array evaluates true */
  conditions: AnimStateConditionDef[];
}

export interface StateMachineNodeParams {
  entryStateId: string;
  maxTransitionsPerFrame?: number;
  driveMode?: MotionMatchingDriveMode;
  states: AnimStateDef[];
  transitions: AnimStateTransitionDef[];
}

export type FootLockMode = 'pivot_ball' | 'lock_pos_rot' | 'lock_pos_only';
export type FootLockSignalSource = 'auto' | 'curve' | 'kinematic';
export type FootLockRuntimeState = 'free' | 'locked' | 'releasing';

export interface MotionMatchingNodeParams {
  sourcePath: string;
  driveMode: MotionMatchingDriveMode;
  searchMode: PoseSearchMode;
  enablePlayRateWarping: boolean;
}

export interface LocomotionBlendSpaceNodeParams {
  enableMontage: boolean;
}

export interface ClipPlayerNodeParams {
  clipName: string;
  loop: boolean;
  playRate: number;
}

export interface InertializationNodeParams {
  mode: 'inertialization' | 'crossfade';
  blendTime: number;
}

export interface PoseBlendNodeParams {
  alpha: number;
  alphaCurveName: string;
}

export interface FootLockNodeParams {
  mode: FootLockMode;
  signalSource: FootLockSignalSource;
  leftContactCurve: string;
  rightContactCurve: string;
  leftDisableCurve: string;
  rightDisableCurve: string;
  lockThreshold: number;
  unlockThreshold: number;
  kinematicSpeedThreshold: number;
  kinematicHeightThreshold: number;
  unplantRadius: number;
  unplantAngleDeg: number;
  releaseDuration: number;
  lockWeight: number;
}

export interface GroundFootIKNodeParams {
  rayStartOffset: number;
  rayLength: number;
  maxFootOffset: number;
  footSmoothSpeed: number;
  pelvisSmoothSpeed: number;
  disablePelvisCurve: string;
  alignFootToSlope: boolean;
  weight: number;
}

export interface LegIKSolverNodeParams {
  softExtensionStart: number;
  maxExtensionRatio: number;
  useDynamicKneePole: boolean;
  weight: number;
}

export interface BoneDynamicsNodeParams {
  rootBones: string[];
  damping: number;
  stiffness: number;
  worldDamping: number;
  gravity: [number, number, number];
  windScale: number;
  limitAngleDeg: number;
  radius: number;
  dummyBoneLength: number;
  weight: number;
  useBodyColliders: boolean;
  linkAdjacentChains?: boolean;
}

export const DEFAULT_BONE_DYNAMICS_PARAMS: BoneDynamicsNodeParams = {
  rootBones: [],
  damping: 0.15,
  stiffness: 0.12,
  worldDamping: 0.25,
  gravity: [0, -9.81, 0],
  windScale: 1.0,
  limitAngleDeg: 45,
  radius: 0.025,
  dummyBoneLength: 0.12,
  weight: 1.0,
  useBodyColliders: true,
  linkAdjacentChains: false,
};

export interface OutputPoseNodeParams {
  // Sink node has no parameters
  readonly _sink?: true;
}

export interface AnimBlueprintNodeParamsMap {
  motion_matching: MotionMatchingNodeParams;
  state_machine: StateMachineNodeParams;
  locomotion_blendspace: LocomotionBlendSpaceNodeParams;
  clip_player: ClipPlayerNodeParams;
  inertialization: InertializationNodeParams;
  pose_blend: PoseBlendNodeParams;
  foot_lock: FootLockNodeParams;
  ground_foot_ik: GroundFootIKNodeParams;
  leg_ik_solver: LegIKSolverNodeParams;
  bone_dynamics: BoneDynamicsNodeParams;
  output_pose: OutputPoseNodeParams;
}

export type AnimBlueprintNodeParams =
  AnimBlueprintNodeParamsMap[AnimBlueprintNodeType];

export interface AnimBlueprintNodeDef<
  T extends AnimBlueprintNodeType = AnimBlueprintNodeType,
> {
  id: string;
  type: T;
  label?: string;
  enabled: boolean;
  position: [number, number];
  params: AnimBlueprintNodeParamsMap[T];
}

export interface AnimBlueprintConnectionDef {
  id: string;
  fromNodeId: string;
  fromPin: string;
  toNodeId: string;
  toPin: string;
}

export interface AnimBlueprintDoc {
  version: number;
  name: string;
  description?: string;
  previewModelPath?: string;
  previewAnimPath?: string;
  nodes: AnimBlueprintNodeDef[];
  connections: AnimBlueprintConnectionDef[];
}

export interface AnimPinDef {
  name: string;
  label: string;
  space: AnimNodeSpace;
}

export interface AnimNodeTypeMeta {
  type: AnimBlueprintNodeType;
  title: string;
  shortTag: string;
  category: 'source' | 'blend' | 'ik' | 'output';
  phase: AnimPipelinePhase;
  space: AnimNodeSpace;
  description: string;
  inputs: AnimPinDef[];
  outputs: AnimPinDef[];
  createDefaultParams: () => AnimBlueprintNodeParams;
}

export const DEFAULT_FOOT_LOCK_PARAMS: FootLockNodeParams = {
  mode: 'pivot_ball',
  signalSource: 'auto',
  leftContactCurve: 'contact_l',
  rightContactCurve: 'contact_r',
  leftDisableCurve: 'disableleftfootik',
  rightDisableCurve: 'disablerightfootik',
  lockThreshold: 0.7,
  unlockThreshold: 0.35,
  kinematicSpeedThreshold: 0.38,
  kinematicHeightThreshold: 0.13,
  unplantRadius: 0.38,
  unplantAngleDeg: 45,
  releaseDuration: 0.12,
  lockWeight: 1.0,
};

export const DEFAULT_GROUND_FOOT_IK_PARAMS: GroundFootIKNodeParams = {
  rayStartOffset: 0.9,
  rayLength: 1.45,
  maxFootOffset: 0.38,
  footSmoothSpeed: 18,
  pelvisSmoothSpeed: 14,
  disablePelvisCurve: 'disablepelvisadjustment',
  alignFootToSlope: true,
  weight: 1.0,
};

export const DEFAULT_LEG_IK_SOLVER_PARAMS: LegIKSolverNodeParams = {
  softExtensionStart: 0.94,
  maxExtensionRatio: 0.996,
  useDynamicKneePole: true,
  weight: 1.0,
};

export const ANIM_NODE_TYPE_CATALOG: Record<
  AnimBlueprintNodeType,
  AnimNodeTypeMeta
> = {
  motion_matching: {
    type: 'motion_matching',
    title: 'Motion Matching',
    shortTag: 'MM',
    category: 'source',
    phase: 'pre_physics',
    space: 'local',
    description:
      'Evaluates PoseSearch Motion Matching (Chooser or Database) and outputs local Pose + Root Motion.',
    inputs: [],
    outputs: [{ name: 'pose', label: 'Pose', space: 'local' }],
    createDefaultParams: (): MotionMatchingNodeParams => ({
      sourcePath: 'motion/gasp_dense/CHT_GASP_Dense.dchooser.json',
      driveMode: 'steered_root_motion',
      searchMode: 'pca_kdtree',
      enablePlayRateWarping: true,
    }),
  },
  state_machine: {
    type: 'state_machine',
    title: 'State Machine',
    shortTag: 'SM',
    category: 'source',
    phase: 'pre_physics',
    space: 'local',
    description:
      'Finite State Machine with clip states, conduits, conditional/automatic transitions, and smooth crossfade or inertialization blending.',
    inputs: [],
    outputs: [{ name: 'pose', label: 'Pose', space: 'local' }],
    createDefaultParams: (): StateMachineNodeParams => ({
      entryStateId: 'state_idle',
      maxTransitionsPerFrame: 3,
      driveMode: 'steered_root_motion',
      states: [
        {
          id: 'state_idle',
          name: 'Idle',
          clipPath: '',
          loop: true,
          playRate: 1.0,
          startPosition: 0,
          resetOnEntry: true,
          position: [80, 120],
        },
      ],
      transitions: [],
    }),
  },
  locomotion_blendspace: {
    type: 'locomotion_blendspace',
    title: 'Locomotion BlendSpace',
    shortTag: 'BS1D',
    category: 'source',
    phase: 'pre_physics',
    space: 'local',
    description:
      'Phase-synchronized 1D Idle/Walk/Run BlendSpace with optional one-shot Action Montage slot.',
    inputs: [],
    outputs: [{ name: 'pose', label: 'Pose', space: 'local' }],
    createDefaultParams: (): LocomotionBlendSpaceNodeParams => ({
      enableMontage: true,
    }),
  },
  clip_player: {
    type: 'clip_player',
    title: 'Clip Player',
    shortTag: 'CLIP',
    category: 'source',
    phase: 'pre_physics',
    space: 'local',
    description: 'Samples a single animation clip directly into Local Space.',
    inputs: [],
    outputs: [{ name: 'pose', label: 'Pose', space: 'local' }],
    createDefaultParams: (): ClipPlayerNodeParams => ({
      clipName: '',
      loop: true,
      playRate: 1.0,
    }),
  },
  inertialization: {
    type: 'inertialization',
    title: 'Inertialization',
    shortTag: 'INERT',
    category: 'blend',
    phase: 'pre_physics',
    space: 'local',
    description:
      'Configures C2 quintic inertialization or crossfade transition smoothing on pose jumps.',
    inputs: [{ name: 'pose', label: 'Pose', space: 'local' }],
    outputs: [{ name: 'pose', label: 'Pose', space: 'local' }],
    createDefaultParams: (): InertializationNodeParams => ({
      mode: 'inertialization',
      blendTime: 0.2,
    }),
  },
  pose_blend: {
    type: 'pose_blend',
    title: 'Pose Blend',
    shortTag: 'BLEND',
    category: 'blend',
    phase: 'pre_physics',
    space: 'local',
    description:
      'Blends two local poses (Pose A -> Pose B) by constant alpha or an evaluated float curve.',
    inputs: [
      { name: 'poseA', label: 'Pose A', space: 'local' },
      { name: 'poseB', label: 'Pose B', space: 'local' },
    ],
    outputs: [{ name: 'pose', label: 'Pose', space: 'local' }],
    createDefaultParams: (): PoseBlendNodeParams => ({
      alpha: 0.5,
      alphaCurveName: '',
    }),
  },
  foot_lock: {
    type: 'foot_lock',
    title: 'Foot Locking',
    shortTag: 'LOCK',
    category: 'ik',
    phase: 'post_physics',
    space: 'component',
    description:
      'World-space stance foot locking (Pivot Around Ball / Lock Pos+Rot / Pos Only) with hysteresis and spring release.',
    inputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    outputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    createDefaultParams: (): FootLockNodeParams => ({
      ...DEFAULT_FOOT_LOCK_PARAMS,
    }),
  },
  ground_foot_ik: {
    type: 'ground_foot_ik',
    title: 'Ground Foot IK',
    shortTag: 'GROUND',
    category: 'ik',
    phase: 'post_physics',
    space: 'component',
    description:
      'Probes terrain beneath each foot target, computes slope normals, and drives smoothed pelvis drop compensation.',
    inputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    outputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    createDefaultParams: (): GroundFootIKNodeParams => ({
      ...DEFAULT_GROUND_FOOT_IK_PARAMS,
    }),
  },
  leg_ik_solver: {
    type: 'leg_ik_solver',
    title: 'Leg IK Solver',
    shortTag: 'IK',
    category: 'ik',
    phase: 'post_physics',
    space: 'component',
    description:
      'Single-pass analytical Two-Bone Leg IK with Soft-IK reach damping, FK-derived dynamic knee pole, and slope alignment.',
    inputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    outputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    createDefaultParams: (): LegIKSolverNodeParams => ({
      ...DEFAULT_LEG_IK_SOLVER_PARAMS,
    }),
  },
  bone_dynamics: {
    type: 'bone_dynamics',
    title: 'Bone Dynamics',
    shortTag: 'DYN',
    category: 'ik',
    phase: 'post_physics',
    space: 'component',
    description:
      'KawaiiPhysics-style Verlet bone-chain dynamics for hair, ribbons, and ponytails with body collision & WindZone support.',
    inputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    outputs: [{ name: 'pose', label: 'Component Pose', space: 'component' }],
    createDefaultParams: (): BoneDynamicsNodeParams => ({
      ...DEFAULT_BONE_DYNAMICS_PARAMS,
      rootBones: [...DEFAULT_BONE_DYNAMICS_PARAMS.rootBones],
      gravity: [...DEFAULT_BONE_DYNAMICS_PARAMS.gravity] as [number, number, number],
    }),
  },
  output_pose: {
    type: 'output_pose',
    title: 'Output Pose',
    shortTag: 'OUT',
    category: 'output',
    phase: 'post_physics',
    space: 'component',
    description: 'Final pose sink uploaded to the character SkinnedMesh.',
    inputs: [{ name: 'pose', label: 'Final Pose', space: 'component' }],
    outputs: [],
    createDefaultParams: (): OutputPoseNodeParams => ({}),
  },
};

export interface AnimBlueprintCompileIssue {
  severity: 'error' | 'warning';
  message: string;
  nodeId?: string;
}

export interface FootLockSideDebugState {
  state: FootLockRuntimeState;
  lockAlpha: number;
  contactValue: number;
  offsetDistance: number;
  usedCurve: boolean;
}

export interface CompiledPipelineNodeSummary {
  id: string;
  type: AnimBlueprintNodeType;
  label: string;
  phase: AnimPipelinePhase;
  enabled: boolean;
}

export interface AnimBlueprintDebugSnapshot {
  assetPath: string;
  name: string;
  valid: boolean;
  issueCount: number;
  compiledNodes: CompiledPipelineNodeSummary[];
  footLockNodeId: string | null;
  footLockEnabled: boolean;
  footLockParams: FootLockNodeParams;
  leftFoot: FootLockSideDebugState;
  rightFoot: FootLockSideDebugState;
  groundFootIKEnabled: boolean;
  pelvisOffsetY: number;
}

export const EMPTY_FOOT_SIDE_STATE: FootLockSideDebugState = Object.freeze({
  state: 'free',
  lockAlpha: 0,
  contactValue: 0,
  offsetDistance: 0,
  usedCurve: false,
});

export const EMPTY_ANIM_BLUEPRINT_SNAPSHOT: AnimBlueprintDebugSnapshot = {
  assetPath: '',
  name: 'Default Pipeline',
  valid: true,
  issueCount: 0,
  compiledNodes: [],
  footLockNodeId: null,
  footLockEnabled: true,
  footLockParams: DEFAULT_FOOT_LOCK_PARAMS,
  leftFoot: EMPTY_FOOT_SIDE_STATE,
  rightFoot: EMPTY_FOOT_SIDE_STATE,
  groundFootIKEnabled: true,
  pelvisOffsetY: 0,
};

export function generateBlueprintId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 7)}${Date.now().toString(36).slice(-3)}`;
}

export function createDefaultAnimBlueprintDoc(
  name = 'ABP_GASP_Locomotion',
  motionSourcePath = 'motion/gasp_dense/CHT_GASP_Dense.dchooser.json',
): AnimBlueprintDoc {
  return {
    version: ANIM_BLUEPRINT_VERSION,
    name,
    description:
      'GASP two-phase programmable animation pipeline with Motion Matching, Inertialization, Pivot-Around-Ball Foot Locking, Ground Foot IK, and Soft-IK Leg Solver.',
    previewModelPath: 'models/SKM_UEFN_Mannequin.glb',
    previewAnimPath: 'animations/GASP/Walk/M_Neutral_Walk_Loop_F.danim',
    nodes: [
      {
        id: 'node_mm',
        type: 'motion_matching',
        label: 'Motion Matching',
        enabled: true,
        position: [60, 140],
        params: {
          sourcePath: motionSourcePath,
          driveMode: 'steered_root_motion',
          searchMode: 'pca_kdtree',
          enablePlayRateWarping: true,
        },
      },
      {
        id: 'node_inertial',
        type: 'inertialization',
        label: 'Inertialization',
        enabled: true,
        position: [310, 140],
        params: {
          mode: 'inertialization',
          blendTime: 0.2,
        },
      },
      {
        id: 'node_foot_lock',
        type: 'foot_lock',
        label: 'Foot Locking',
        enabled: true,
        position: [590, 140],
        params: { ...DEFAULT_FOOT_LOCK_PARAMS },
      },
      {
        id: 'node_ground_ik',
        type: 'ground_foot_ik',
        label: 'Ground Foot IK',
        enabled: true,
        position: [850, 140],
        params: { ...DEFAULT_GROUND_FOOT_IK_PARAMS },
      },
      {
        id: 'node_leg_ik',
        type: 'leg_ik_solver',
        label: 'Leg IK Solver',
        enabled: true,
        position: [1110, 140],
        params: { ...DEFAULT_LEG_IK_SOLVER_PARAMS },
      },
      {
        id: 'node_output',
        type: 'output_pose',
        label: 'Output Pose',
        enabled: true,
        position: [1370, 140],
        params: {},
      },
    ],
    connections: [
      {
        id: 'conn_1',
        fromNodeId: 'node_mm',
        fromPin: 'pose',
        toNodeId: 'node_inertial',
        toPin: 'pose',
      },
      {
        id: 'conn_2',
        fromNodeId: 'node_inertial',
        fromPin: 'pose',
        toNodeId: 'node_foot_lock',
        toPin: 'pose',
      },
      {
        id: 'conn_3',
        fromNodeId: 'node_foot_lock',
        fromPin: 'pose',
        toNodeId: 'node_ground_ik',
        toPin: 'pose',
      },
      {
        id: 'conn_4',
        fromNodeId: 'node_ground_ik',
        fromPin: 'pose',
        toNodeId: 'node_leg_ik',
        toPin: 'pose',
      },
      {
        id: 'conn_5',
        fromNodeId: 'node_leg_ik',
        fromPin: 'pose',
        toNodeId: 'node_output',
        toPin: 'pose',
      },
    ],
  };
}

export function normalizeAnimBlueprintDoc(
  raw: Partial<AnimBlueprintDoc> | null | undefined,
  fallbackName = 'ABP_Untitled',
): AnimBlueprintDoc {
  if (!raw || !Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    return createDefaultAnimBlueprintDoc(fallbackName);
  }

  const nodes: AnimBlueprintNodeDef[] = [];
  for (const n of raw.nodes) {
    if (!n || !n.id || !n.type || !(n.type in ANIM_NODE_TYPE_CATALOG)) {
      continue;
    }
    const meta = ANIM_NODE_TYPE_CATALOG[n.type];
    const defaults = meta.createDefaultParams();
    const pos: [number, number] =
      Array.isArray(n.position) && n.position.length >= 2
        ? [Number(n.position[0]) || 0, Number(n.position[1]) || 0]
        : [100, 120];
    nodes.push({
      id: String(n.id),
      type: n.type,
      label: typeof n.label === 'string' && n.label.trim() ? n.label : meta.title,
      enabled: n.enabled !== false,
      position: pos,
      params: {
        ...(defaults as Record<string, unknown>),
        ...(n.params && typeof n.params === 'object'
          ? (n.params as Record<string, unknown>)
          : {}),
      } as AnimBlueprintNodeParams,
    });
  }

  if (!nodes.some((n) => n.type === 'output_pose')) {
    nodes.push({
      id: 'node_output',
      type: 'output_pose',
      label: 'Output Pose',
      enabled: true,
      position: [1200, 140],
      params: {},
    });
  }

  const nodeIdSet = new Set(nodes.map((n) => n.id));
  const connections: AnimBlueprintConnectionDef[] = [];
  if (Array.isArray(raw.connections)) {
    for (const c of raw.connections) {
      if (
        !c ||
        !c.fromNodeId ||
        !c.toNodeId ||
        !nodeIdSet.has(c.fromNodeId) ||
        !nodeIdSet.has(c.toNodeId) ||
        c.fromNodeId === c.toNodeId
      ) {
        continue;
      }
      connections.push({
        id: c.id || generateBlueprintId('conn'),
        fromNodeId: c.fromNodeId,
        fromPin: c.fromPin || 'pose',
        toNodeId: c.toNodeId,
        toPin: c.toPin || 'pose',
      });
    }
  }

  return {
    version: raw.version ?? ANIM_BLUEPRINT_VERSION,
    name:
      typeof raw.name === 'string' && raw.name.trim() ? raw.name : fallbackName,
    description: typeof raw.description === 'string' ? raw.description : '',
    previewModelPath:
      typeof raw.previewModelPath === 'string'
        ? raw.previewModelPath
        : 'models/SKM_UEFN_Mannequin.glb',
    previewAnimPath:
      typeof raw.previewAnimPath === 'string'
        ? raw.previewAnimPath
        : 'animations/GASP/Walk/M_Neutral_Walk_Loop_F.danim',
    nodes,
    connections,
  };
}
