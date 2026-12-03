#!/usr/bin/env node
/**
 * Generates UE 5.8 GASP Dense Motion Matching configuration for Dojo from the
 * 718 `.danim` clips already imported under `assets/animations/GASP/`:
 *   - assets/motion/gasp_dense/schemas/ (4 schemas: Default, Idle, Stop, Jump)
 *   - assets/motion/gasp_dense/databases/ (35 Dense buckets)
 *   - assets/motion/gasp_dense/PSN_GASP_Dense_All.dnorm.json
 *   - assets/motion/gasp_dense/CHT_GASP_Dense.dchooser.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const GASP_ANIM_ROOT = path.join(ASSETS_DIR, 'animations', 'GASP');
const OUT_ROOT = path.join(ASSETS_DIR, 'motion', 'gasp_dense');
const SCHEMAS_DIR = path.join(OUT_ROOT, 'schemas');
const DATABASES_DIR = path.join(OUT_ROOT, 'databases');

const NORM_SET_REL = 'motion/gasp_dense/PSN_GASP_Dense_All.dnorm.json';
const PREVIEW_MODEL_REL = 'models/SKM_UEFN_Mannequin.glb';

function walkDanims(dir, relPrefix = '') {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkDanims(abs, rel));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.danim')) {
      results.push({
        relPath: `animations/GASP/${rel}`,
        folder: rel.split('/')[0],
        baseName: entry.name.slice(0, -'.danim'.length),
      });
    }
  }
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function writeJson(absPath, data) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function readDanimHeader(relAnimPath) {
  const abs = path.join(ASSETS_DIR, relAnimPath);
  const buf = fs.readFileSync(abs);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const jsonLen = view.getUint32(8, true);
  return JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
}

/**
 * Computes UE 5.8 PoseSearchBranchIn-aligned samplingRange for Jump/Land clips so:
 * - Land clips skip their [0..~0.5s] (Light) or [0..~1.0s] (Heavy) pre-impact airborne fall
 *   while still keeping those frames in the `.danim` for accurate past-trajectory feature lookup.
 * - Jump Start/Off clips skip their [0..~0.3-0.9s] grounded run-up / crouch anticipation so
 *   airborne queries never jump back onto grounded pre-takeoff frames.
 */
function computeBranchInSamplingRange(relAnimPath, sampleRate, isTrueLoop) {
  if (isTrueLoop) return [0, 0];
  const doc = readDanimHeader(relAnimPath);
  const nss = doc.notifyStates ?? [];
  const branchIn = nss.find(
    (n) =>
      n.type === 'AnimNotifyState_PoseSearchBranchIn' ||
      n.type === 'PoseSearchBranchIn',
  );
  const blockTrans = nss.find(
    (n) =>
      n.type === 'AnimNotifyState_PoseSearchBlockTransition' ||
      n.type === 'PoseSearchBlockTransition',
  );

  let startT = 0;
  if (branchIn) {
    startT = Math.max(0, branchIn.startTime);
    if (blockTrans && Math.ceil(startT * sampleRate) / sampleRate >= blockTrans.startTime) {
      const aligned =
        Math.floor(Math.min(branchIn.startTime, blockTrans.startTime - 1e-4) * sampleRate) /
        sampleRate;
      // Floor to 4 decimals (not round) so PoseSearchIndex's Math.ceil(minT * sr)
      // lands on the aligned frame instead of jumping into BlockTransition.
      startT = Math.max(0, Math.floor(aligned * 10000) / 10000);
    } else {
      startT = Math.floor(startT * 10000) / 10000;
    }
  } else if (blockTrans && blockTrans.startTime > 1 / sampleRate) {
    // Clips like Jump_F_Start_Stand lack BranchIn but mark takeoff with BlockTransition:
    // allow entry only at the takeoff frame right before BlockTransition begins.
    const aligned =
      Math.floor((blockTrans.startTime - 1 / sampleRate) * sampleRate) / sampleRate;
    startT = Math.max(0, Math.floor(aligned * 10000) / 10000);
  } else {
    return [0, 0];
  }

  return [startT, Number(doc.duration.toFixed(4))];
}

// ==================== 1) 4 GASP Schemas ====================

const SCHEMAS = {
  PSS_GASP_Default: {
    version: 1,
    name: 'PSS_GASP_Default',
    sampleRate: 30,
    dataPreprocessor: 'normalize_with_common_schema',
    channels: [
      {
        id: 'ch_traj_default',
        type: 'trajectory',
        label: 'Trajectory',
        weight: 1.0,
        samples: [
          {
            id: 'ts_past',
            offset: -0.05,
            flags: ['positionXZ'],
            weight: 0.3,
            color: '#ef4444',
          },
          {
            id: 'ts_now',
            offset: 0.0,
            flags: ['velocityXZ', 'facingXZ'],
            weight: 1.0,
            color: '#2f81f7',
          },
          {
            id: 'ts_near',
            offset: 0.35,
            flags: ['positionXZ', 'facingXZ'],
            weight: 1.0,
            color: '#4da3ff',
          },
          {
            id: 'ts_far',
            offset: 0.7,
            flags: ['positionXZ', 'velocityXZ', 'facingXZ'],
            weight: 1.0,
            color: '#7cc4fa',
          },
          {
            id: 'ts_dir',
            offset: 1.0,
            flags: ['velocityDirXZ'],
            weight: 1.5,
            color: '#38bdf8',
          },
        ],
      },
      {
        id: 'ch_pose_default',
        type: 'pose',
        label: 'Pose',
        weight: 1.0,
        inputQueryPose: 'useContinuingPose',
        useCharacterSpaceVelocities: true,
        sampledBones: [
          {
            id: 'pb_foot_l',
            boneName: 'foot_l',
            flags: ['position', 'velocity'],
            weight: 0.8,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_foot_r',
            boneName: 'foot_r',
            flags: ['position', 'velocity'],
            weight: 0.8,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_pelvis',
            boneName: 'pelvis',
            flags: ['rotation'],
            weight: 0.1,
            normalizationGroup: '',
            color: '#eab308',
          },
        ],
      },
    ],
  },

  PSS_GASP_Stop: {
    version: 1,
    name: 'PSS_GASP_Stop',
    sampleRate: 30,
    dataPreprocessor: 'normalize_with_common_schema',
    channels: [
      {
        id: 'ch_traj_stop',
        type: 'trajectory',
        label: 'Trajectory (Stop)',
        weight: 5.0,
        samples: [
          {
            id: 'ts_past',
            offset: -0.05,
            flags: ['positionXZ'],
            weight: 0.3,
            color: '#ef4444',
          },
          {
            id: 'ts_now',
            offset: 0.0,
            flags: ['velocityXZ', 'velocityDirXZ', 'facingXZ'],
            weight: 2.0,
            color: '#2f81f7',
          },
          {
            id: 'ts_near',
            offset: 0.35,
            flags: ['positionXZ', 'facingXZ'],
            weight: 1.0,
            color: '#4da3ff',
          },
          {
            id: 'ts_far',
            offset: 0.7,
            flags: ['positionXZ', 'velocityXZ', 'facingXZ'],
            weight: 1.0,
            color: '#7cc4fa',
          },
        ],
      },
      {
        id: 'ch_pose_stop',
        type: 'pose',
        label: 'Pose',
        weight: 1.0,
        inputQueryPose: 'useContinuingPose',
        useCharacterSpaceVelocities: true,
        sampledBones: [
          {
            id: 'pb_foot_l',
            boneName: 'foot_l',
            flags: ['position', 'velocity'],
            weight: 0.8,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_foot_r',
            boneName: 'foot_r',
            flags: ['position', 'velocity'],
            weight: 0.8,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_pelvis',
            boneName: 'pelvis',
            flags: ['rotation'],
            weight: 0.3,
            normalizationGroup: '',
            color: '#eab308',
          },
        ],
      },
    ],
  },

  PSS_GASP_Idle: {
    version: 1,
    name: 'PSS_GASP_Idle',
    sampleRate: 30,
    dataPreprocessor: 'normalize_with_common_schema',
    channels: [
      {
        id: 'ch_traj_idle',
        type: 'trajectory',
        label: 'Trajectory (Idle)',
        weight: 1.0,
        samples: [
          {
            id: 'ts_past',
            offset: -0.05,
            flags: ['positionXZ'],
            weight: 0.3,
            color: '#ef4444',
          },
          {
            id: 'ts_now',
            offset: 0.0,
            flags: ['velocityXZ', 'facingXZ'],
            weight: 1.0,
            color: '#2f81f7',
          },
          {
            id: 'ts_near',
            offset: 0.35,
            flags: ['positionXZ', 'facingXZ'],
            weight: 1.0,
            color: '#4da3ff',
          },
          {
            id: 'ts_far',
            offset: 0.7,
            flags: ['positionXZ', 'velocityXZ', 'facingXZ'],
            weight: 1.0,
            color: '#7cc4fa',
          },
        ],
      },
      {
        id: 'ch_pose_idle',
        type: 'pose',
        label: 'Pose (Idle)',
        weight: 1.0,
        inputQueryPose: 'useContinuingPose',
        useCharacterSpaceVelocities: true,
        sampledBones: [
          {
            id: 'pb_foot_l',
            boneName: 'foot_l',
            flags: ['position', 'velocity'],
            weight: 0.8,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_foot_r',
            boneName: 'foot_r',
            flags: ['position', 'velocity'],
            weight: 0.8,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_pelvis',
            boneName: 'pelvis',
            flags: ['position', 'rotation'],
            weight: 1.0,
            normalizationGroup: '',
            color: '#eab308',
          },
        ],
      },
    ],
  },

  PSS_GASP_Jump: {
    version: 1,
    name: 'PSS_GASP_Jump',
    sampleRate: 30,
    dataPreprocessor: 'normalize_with_common_schema',
    channels: [
      {
        id: 'ch_traj_jump',
        type: 'trajectory',
        label: 'Trajectory (3D Jump)',
        weight: 10.0,
        samples: [
          {
            id: 'ts_past',
            offset: -0.2,
            flags: ['position'],
            weight: 0.25,
            color: '#ef4444',
          },
          {
            id: 'ts_now',
            offset: 0.0,
            flags: ['velocity', 'facing'],
            weight: 1.0,
            color: '#2f81f7',
          },
          {
            id: 'ts_near',
            offset: 0.2,
            flags: ['position', 'velocity'],
            weight: 1.0,
            color: '#4da3ff',
          },
          {
            id: 'ts_far',
            offset: 0.5,
            flags: ['position', 'velocity'],
            weight: 1.0,
            color: '#7cc4fa',
          },
        ],
      },
      {
        id: 'ch_pose_jump',
        type: 'pose',
        label: 'Pose (Jump)',
        weight: 1.0,
        inputQueryPose: 'useContinuingPose',
        useCharacterSpaceVelocities: true,
        sampledBones: [
          {
            id: 'pb_foot_l',
            boneName: 'foot_l',
            flags: ['position', 'velocity'],
            weight: 1.0,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_foot_r',
            boneName: 'foot_r',
            flags: ['position', 'velocity'],
            weight: 1.0,
            normalizationGroup: 'feet',
            color: '#22c55e',
          },
          {
            id: 'pb_pelvis',
            boneName: 'pelvis',
            flags: ['rotation'],
            weight: 0.3,
            normalizationGroup: '',
            color: '#eab308',
          },
        ],
      },
    ],
  },
};

// ==================== 2) 35 Dense Buckets Definition ====================

const allAnims = walkDanims(GASP_ANIM_ROOT);
console.log(`Scanned ${allAnims.length} GASP .danim clips.`);

const matchClips = (predicate) =>
  allAnims.filter(predicate).map((a) => a.relPath);

const BUCKET_SPECS = [
  // --- Stand Idles (7) ---
  {
    name: 'PSD_Dense_Stand_Idles',
    schema: 'PSS_GASP_Idle',
    baseCostBias: 0.1,
    loopingCostBias: -0.1,
    continuingPoseCostBias: -0.01,
    blendTime: 0.35,
    tags: ['Idles'],
    clips: matchClips(
      (a) =>
        a.baseName === 'M_Neutral_Stand_Idle_Loop' ||
        a.baseName === 'M_Neutral_Transition_Crouch_to_Stand',
    ),
  },
  {
    name: 'PSD_Dense_Stand_Walk_Stops',
    schema: 'PSS_GASP_Stop',
    continuingPoseCostBias: -0.3,
    blendTime: 0.3,
    tags: ['Stops'],
    clips: matchClips((a) => a.baseName.startsWith('M_Neutral_Walk_Stop_')),
  },
  {
    name: 'PSD_Dense_Stand_Run_Stops',
    schema: 'PSS_GASP_Stop',
    continuingPoseCostBias: -0.3,
    blendTime: 0.3,
    tags: ['Stops'],
    clips: matchClips((a) => a.baseName.startsWith('M_Neutral_Run_Stop_')),
  },
  {
    name: 'PSD_Dense_Stand_Sprint_Stops',
    schema: 'PSS_GASP_Stop',
    continuingPoseCostBias: -0.3,
    blendTime: 0.3,
    tags: ['Stops'],
    clips: matchClips((a) => a.baseName.startsWith('M_Neutral_Sprint_Stop_')),
  },
  {
    name: 'PSD_Dense_Stand_Idle_Lands_Light',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) =>
        a.folder === 'Jump' && a.baseName.includes('_Land_Stand_Light'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Idle_Lands_Heavy',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) =>
        a.folder === 'Jump' && a.baseName.includes('_Land_Stand_Heavy'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_TurnInPlace',
    schema: 'PSS_GASP_Idle',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['TurnInPlace'],
    clips: matchClips((a) => a.baseName.startsWith('M_Neutral_Stand_Turn_')),
  },

  // --- Stand Walks (7) ---
  {
    name: 'PSD_Dense_Stand_Walk_Starts',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Starts'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Walk_Start_') ||
        a.baseName.startsWith('M_Neutral_Walk_Reface_Start_'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Walk_Loops',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.01,
    blendTime: 0.35,
    tags: ['Loops'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Walk_Loop_') ||
        a.baseName.startsWith('M_Neutral_Walk_Shuffle_') ||
        a.baseName.startsWith('M_Neutral_Transition_Run_to_Walk_') ||
        /^M_Neutral_Walk_Turn_[LR]_090_/.test(a.baseName),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Walk_Pivots',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Pivots'],
    clips: matchClips(
      (a) =>
        a.folder === 'Walk' &&
        (a.baseName.includes('_Pivot_') ||
          a.baseName.includes('_Box_') ||
          a.baseName.includes('_Diamond_') ||
          a.baseName.includes('_Hourglass_') ||
          a.baseName.includes('_Prism_') ||
          a.baseName.includes('_Turn_')),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Walk_SpinTransition',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['SpinTransitions'],
    clips: matchClips(
      (a) =>
        a.folder === 'Walk' &&
        (a.baseName.includes('_Turn_') || a.baseName.includes('_Shuffle_')),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Walk_FromTraversal',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.2,
    tags: ['FromTraversal'],
    clips: matchClips(
      (a) =>
        (a.folder === 'Traversal' &&
          a.baseName.toLowerCase().includes('_walk_')) ||
        a.baseName === 'M_Neutral_Walk_Loop_F',
    ),
  },
  {
    name: 'PSD_Dense_Stand_Walk_Lands_Light',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) => a.folder === 'Jump' && a.baseName.includes('_Land_Walk_Light'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Walk_Lands_Heavy',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) => a.folder === 'Jump' && a.baseName.includes('_Land_Walk_Heavy'),
    ),
  },

  // --- Stand Runs (7) ---
  {
    name: 'PSD_Dense_Stand_Run_Starts',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Starts'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Run_Start_') ||
        a.baseName.startsWith('M_Neutral_Run_Reface_Start_'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Run_Loops',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.01,
    blendTime: 0.35,
    tags: ['Loops'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Run_Loop_') ||
        a.baseName.startsWith('M_Neutral_Run_Shuffle_') ||
        a.baseName.startsWith('M_Neutral_Transition_Walk_to_Run_') ||
        a.baseName.startsWith('M_Neutral_Transition_Sprint_to_Run_') ||
        /^M_Neutral_Run_Turn_[LR]_(090|135)_/.test(a.baseName),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Run_Pivots',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Pivots'],
    clips: matchClips(
      (a) =>
        a.folder === 'Run' &&
        (a.baseName.includes('_Pivot_') ||
          a.baseName.includes('_Box_') ||
          a.baseName.includes('_Diamond_') ||
          a.baseName.includes('_Hourglass_') ||
          a.baseName.includes('_Prism_') ||
          a.baseName.includes('_Turn_')),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Run_SpinTransition',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['SpinTransitions'],
    clips: matchClips(
      (a) =>
        a.folder === 'Run' &&
        (a.baseName.includes('_Turn_') || a.baseName.includes('_Shuffle_')),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Run_FromTraversal',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.2,
    tags: ['FromTraversal'],
    clips: matchClips(
      (a) =>
        (a.folder === 'Traversal' &&
          a.baseName.toLowerCase().includes('_run_')) ||
        a.baseName === 'M_Neutral_Run_Loop_F',
    ),
  },
  {
    name: 'PSD_Dense_Stand_Run_Lands_Light',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) => a.folder === 'Jump' && a.baseName.includes('_Land_Run_Light'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Run_Lands_Heavy',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) => a.folder === 'Jump' && a.baseName.includes('_Land_Run_Heavy'),
    ),
  },

  // --- Stand Sprint (5) ---
  {
    name: 'PSD_Dense_Stand_Sprint_Loops',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.01,
    blendTime: 0.35,
    tags: ['Loops'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Sprint_Loop_') ||
        a.baseName.startsWith('M_Neutral_Transition_Run_to_Sprint_') ||
        a.baseName.startsWith('M_Neutral_Transition_Walk_to_Sprint_') ||
        /^M_Neutral_Sprint_Turn_[LR]_090_/.test(a.baseName),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Sprint_Starts',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Starts'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Sprint_Start_') ||
        a.baseName.startsWith('M_Neutral_Sprint_Reface_Start_'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Sprint_Pivots',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Pivots'],
    clips: matchClips(
      (a) =>
        a.folder === 'Sprint' &&
        (a.baseName.includes('_Diamond_') || a.baseName.includes('_Turn_')),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Sprint_Lands_Light',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) => a.folder === 'Jump' && a.baseName.includes('_Land_Sprint_Light'),
    ),
  },
  {
    name: 'PSD_Dense_Stand_Sprint_Lands_Heavy',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.08,
    blendTime: 0.1,
    tags: ['Lands'],
    clips: matchClips(
      (a) => a.folder === 'Jump' && a.baseName.includes('_Land_Sprint_Heavy'),
    ),
  },

  // --- InAir (3) ---
  {
    name: 'PSD_Dense_Jumps',
    schema: 'PSS_GASP_Jump',
    continuingPoseCostBias: -0.5,
    blendTime: 0.12,
    tags: ['InAir'],
    clips: matchClips(
      (a) =>
        a.folder === 'Jump' &&
        (a.baseName.includes('_Start_') ||
          a.baseName.includes('_Off_') ||
          a.baseName === 'M_Neutral_Jump_Loop_Fall'),
    ),
  },
  {
    name: 'PSD_Dense_Jumps_Far',
    schema: 'PSS_GASP_Jump',
    continuingPoseCostBias: -0.5,
    blendTime: 0.12,
    tags: ['InAir'],
    clips: matchClips(
      (a) =>
        a.folder === 'Jump' &&
        (a.baseName === 'M_Neutral_Jump_Loop_Fall' ||
          a.baseName.includes('_Off_')),
    ),
  },
  {
    name: 'PSD_Dense_Jumps_FromTraversal',
    schema: 'PSS_GASP_Jump',
    continuingPoseCostBias: -0.5,
    blendTime: 0.12,
    tags: ['InAir', 'FromTraversal'],
    clips: matchClips(
      (a) =>
        a.folder === 'Jump' &&
        (a.baseName.includes('_Off_') ||
          a.baseName === 'M_Neutral_Jump_Loop_Fall'),
    ),
  },

  // --- Crouch Idle (3) ---
  {
    name: 'PSD_Dense_Crouch_Idles',
    schema: 'PSS_GASP_Idle',
    baseCostBias: 0.1,
    loopingCostBias: -0.1,
    continuingPoseCostBias: -0.01,
    blendTime: 0.35,
    tags: ['Idles', 'Crouch'],
    clips: matchClips(
      (a) =>
        a.baseName === 'M_Neutral_Crouch_Idle_Loop' ||
        a.baseName === 'M_Neutral_Transition_Stand_to_Crouch',
    ),
  },
  {
    name: 'PSD_Dense_Crouch_Walk_Stops',
    schema: 'PSS_GASP_Stop',
    continuingPoseCostBias: -0.3,
    blendTime: 0.3,
    tags: ['Stops', 'Crouch'],
    clips: matchClips((a) => a.baseName.startsWith('M_Neutral_Crouch_Stop_')),
  },
  {
    name: 'PSD_Dense_Crouch_TurnInPlace',
    schema: 'PSS_GASP_Idle',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['TurnInPlace', 'Crouch'],
    clips: matchClips((a) =>
      a.baseName.startsWith('M_Neutral_Crouch_Idle_Turn_'),
    ),
  },

  // --- Crouch Moving (3) ---
  {
    name: 'PSD_Dense_Crouch_Walk_Starts',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Starts', 'Crouch'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Crouch_Start_') ||
        a.baseName.startsWith('M_Neutral_Crouch_Reface_Start_'),
    ),
  },
  {
    name: 'PSD_Dense_Crouch_Walk_Loops',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.01,
    blendTime: 0.35,
    tags: ['Loops', 'Crouch'],
    clips: matchClips(
      (a) =>
        a.baseName.startsWith('M_Neutral_Crouch_Loop_') ||
        /^M_Neutral_Crouch_Turn_[LR]_(045|090|135)_/.test(a.baseName),
    ),
  },
  {
    name: 'PSD_Dense_Crouch_Walk_Pivots',
    schema: 'PSS_GASP_Default',
    continuingPoseCostBias: -0.05,
    blendTime: 0.25,
    tags: ['Pivots', 'Crouch'],
    clips: matchClips(
      (a) =>
        a.folder === 'Crouch' &&
        (a.baseName.includes('_Pivot_') ||
          a.baseName.includes('_Box_') ||
          a.baseName.includes('_Diamond_') ||
          a.baseName.includes('_Hourglass_') ||
          a.baseName.includes('_Turn_')) &&
        !a.baseName.startsWith('M_Neutral_Crouch_Idle_Turn_'),
    ),
  },
];

// Write Schemas
for (const [name, schemaDoc] of Object.entries(SCHEMAS)) {
  writeJson(path.join(SCHEMAS_DIR, `${name}.dschema.json`), schemaDoc);
}

// Write 35 Databases
const dbRelPath = (name) => `motion/gasp_dense/databases/${name}.dmm.json`;
const allDbRelPaths = [];

for (const spec of BUCKET_SPECS) {
  const rel = dbRelPath(spec.name);
  allDbRelPaths.push(rel);
  const schemaDoc = SCHEMAS[spec.schema];
  const sampleRate = schemaDoc?.sampleRate ?? 30;
  const useBranchInRange =
    (spec.tags ?? []).includes('Lands') || (spec.tags ?? []).includes('InAir');
  const doc = {
    version: 1,
    name: spec.name,
    schemaPath: `motion/gasp_dense/schemas/${spec.schema}.dschema.json`,
    previewModelPath: PREVIEW_MODEL_REL,
    normalizationSetPath: NORM_SET_REL,
    tags: spec.tags ?? [],
    continuingPoseCostBias: spec.continuingPoseCostBias ?? -0.01,
    baseCostBias: spec.baseCostBias ?? 0.0,
    loopingCostBias: spec.loopingCostBias ?? -0.005,
    excludeFromDatabaseStart: 0.0,
    excludeFromDatabaseEnd: -0.3,
    searchMode: 'pca_kdtree',
    numberOfPrincipalComponents: 4,
    kdTreeMaxLeafSize: 16,
    kdTreeQueryNumNeighbors: 200,
    poseJumpThresholdTime: [-0.15, 0.15],
    poseReselectHistory: 0.3,
    searchThrottleTime: 0.0,
    blendTime: spec.blendTime ?? 0.3,
    useInertialization: true,
    playRateRange: [0.85, 1.15],
    assets: spec.clips.map((animPath, i) => {
      const fileBase = animPath.split('/').pop() ?? '';
      const isTrueLoop = /_Loop(?:_|\.danim$)/i.test(fileBase);
      const samplingRange = useBranchInRange
        ? computeBranchInSamplingRange(animPath, sampleRate, isTrueLoop)
        : [0, 0];
      return {
        id: `${spec.name}_a${i}`,
        animPath,
        enabled: true,
        disableReselection: true,
        loopingOverride: isTrueLoop ? 'loop' : 'no_loop',
        samplingRange,
        costBias: 0,
      };
    }),
  };
  writeJson(path.join(DATABASES_DIR, `${spec.name}.dmm.json`), doc);
}

// Write PSN_GASP_Dense_All.dnorm.json
writeJson(path.join(OUT_ROOT, 'PSN_GASP_Dense_All.dnorm.json'), {
  version: 1,
  name: 'PSN_GASP_Dense_All',
  databases: allDbRelPaths,
});

// ==================== 3) CHT_GASP_Dense.dchooser.json ====================
// Faithful port of UE 5.8 CHT_PoseSearchDatabases_Dense.t3d (Speed2D converted cm/s -> m/s)

const eq = (value) => ({ kind: 'enum', op: 'equal', value });
const boolC = (value) => ({ kind: 'bool', value });
const range = (min, max) => ({
  kind: 'float_range',
  min,
  max,
  minInclusive: true,
  maxInclusive: true,
});

const chooserDoc = {
  version: 1,
  name: 'CHT_GASP_Dense',
  mode: 'all_results',
  fallbackDatabasePath: dbRelPath('PSD_Dense_Stand_Idles'),
  previewModelPath: PREVIEW_MODEL_REL,
  rootTableId: 'root',
  tables: [
    // Root table (7 nested branches)
    {
      id: 'root',
      name: 'Root (Dense)',
      columns: [
        {
          id: 'c_mode',
          label: 'Movement Mode',
          field: 'movementMode',
          kind: 'enum',
          enumOptions: ['on_ground', 'in_air'],
        },
        {
          id: 'c_stance',
          label: 'Stance',
          field: 'stance',
          kind: 'enum',
          enumOptions: ['stand', 'crouch'],
        },
        {
          id: 'c_state',
          label: 'Movement State',
          field: 'movementState',
          kind: 'enum',
          enumOptions: ['idle', 'moving'],
        },
        {
          id: 'c_gait',
          label: 'Gait',
          field: 'gait',
          kind: 'enum',
          enumOptions: ['walk', 'run', 'sprint'],
        },
      ],
      rows: [
        {
          id: 'r_stand_idles',
          label: 'Stand Idles',
          enabled: true,
          cells: {
            c_mode: eq('on_ground'),
            c_stance: eq('stand'),
            c_state: eq('idle'),
          },
          output: { type: 'nested', tableId: 'stand_idles' },
        },
        {
          id: 'r_stand_walks',
          label: 'Stand Walks',
          enabled: true,
          cells: {
            c_mode: eq('on_ground'),
            c_stance: eq('stand'),
            c_state: eq('moving'),
            c_gait: eq('walk'),
          },
          output: { type: 'nested', tableId: 'stand_walks' },
        },
        {
          id: 'r_stand_runs',
          label: 'Stand Runs',
          enabled: true,
          cells: {
            c_mode: eq('on_ground'),
            c_stance: eq('stand'),
            c_state: eq('moving'),
            c_gait: eq('run'),
          },
          output: { type: 'nested', tableId: 'stand_runs' },
        },
        {
          id: 'r_stand_sprint',
          label: 'Stand Sprint',
          enabled: true,
          cells: {
            c_mode: eq('on_ground'),
            c_stance: eq('stand'),
            c_state: eq('moving'),
            c_gait: eq('sprint'),
          },
          output: { type: 'nested', tableId: 'stand_sprint' },
        },
        {
          id: 'r_in_air',
          label: 'InAir',
          enabled: true,
          cells: {
            c_mode: eq('in_air'),
          },
          output: { type: 'nested', tableId: 'in_air' },
        },
        {
          id: 'r_crouch_idle',
          label: 'Crouch Idle',
          enabled: true,
          cells: {
            c_mode: eq('on_ground'),
            c_stance: eq('crouch'),
            c_state: eq('idle'),
          },
          output: { type: 'nested', tableId: 'crouch_idle' },
        },
        {
          id: 'r_crouch_moving',
          label: 'Crouch Moving',
          enabled: true,
          cells: {
            c_mode: eq('on_ground'),
            c_stance: eq('crouch'),
            c_state: eq('moving'),
          },
          output: { type: 'nested', tableId: 'crouch_moving' },
        },
      ],
    },

    // 1) Stand Idles
    {
      id: 'stand_idles',
      name: 'Stand Idles',
      columns: [
        { id: 'si_spd', label: 'Speed 2D (m/s)', field: 'speed2D', kind: 'float_range' },
        { id: 'si_ll', label: 'Just Landed Light', field: 'justLandedLight', kind: 'bool' },
        { id: 'si_lh', label: 'Just Landed Heavy', field: 'justLandedHeavy', kind: 'bool' },
        { id: 'si_tip', label: 'Should Turn In Place', field: 'shouldTurnInPlace', kind: 'bool' },
      ],
      rows: [
        {
          id: 'si_0',
          enabled: true,
          cells: { si_spd: range(0, 0.2), si_ll: boolC(false), si_lh: boolC(false), si_tip: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Idles') },
        },
        {
          id: 'si_1',
          enabled: true,
          cells: { si_spd: range(0.2, null), si_ll: boolC(false), si_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_Stops') },
        },
        {
          id: 'si_2',
          enabled: true,
          cells: { si_spd: range(1.0, null), si_ll: boolC(false), si_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_Stops') },
        },
        {
          id: 'si_3',
          enabled: true,
          cells: { si_spd: range(5.5, null), si_ll: boolC(false), si_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Sprint_Stops') },
        },
        {
          id: 'si_4',
          enabled: true,
          cells: { si_ll: boolC(true), si_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Idle_Lands_Light') },
        },
        {
          id: 'si_5',
          enabled: true,
          cells: { si_ll: boolC(false), si_lh: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Idle_Lands_Heavy') },
        },
        {
          id: 'si_6',
          enabled: true,
          cells: { si_ll: boolC(false), si_lh: boolC(false), si_tip: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_TurnInPlace') },
        },
      ],
    },

    // 2) Stand Walks
    {
      id: 'stand_walks',
      name: 'Stand Walks',
      columns: [
        { id: 'sw_start', label: 'Is Starting', field: 'isStarting', kind: 'bool' },
        { id: 'sw_piv', label: 'Is Pivoting', field: 'isPivoting', kind: 'bool' },
        { id: 'sw_trav', label: 'Just Traversed', field: 'justTraversed', kind: 'bool' },
        { id: 'sw_ll', label: 'Just Landed Light', field: 'justLandedLight', kind: 'bool' },
        { id: 'sw_lh', label: 'Just Landed Heavy', field: 'justLandedHeavy', kind: 'bool' },
        { id: 'sw_spin', label: 'Should Spin Transition', field: 'shouldSpinTransition', kind: 'bool' },
      ],
      rows: [
        {
          id: 'sw_0',
          enabled: true,
          cells: { sw_start: boolC(true), sw_ll: boolC(false), sw_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_Starts') },
        },
        {
          id: 'sw_1',
          enabled: true,
          cells: { sw_ll: boolC(false), sw_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_Loops') },
        },
        {
          id: 'sw_2',
          enabled: true,
          cells: { sw_piv: boolC(true), sw_ll: boolC(false), sw_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_Pivots') },
        },
        {
          id: 'sw_3',
          enabled: true,
          cells: { sw_spin: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_SpinTransition') },
        },
        {
          id: 'sw_4',
          enabled: true,
          cells: { sw_trav: boolC(true), sw_ll: boolC(false), sw_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_FromTraversal') },
        },
        {
          id: 'sw_5',
          enabled: true,
          cells: { sw_ll: boolC(true), sw_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_Lands_Light') },
        },
        {
          id: 'sw_6',
          enabled: true,
          cells: { sw_ll: boolC(false), sw_lh: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Walk_Lands_Heavy') },
        },
      ],
    },

    // 3) Stand Runs
    {
      id: 'stand_runs',
      name: 'Stand Runs',
      columns: [
        { id: 'sr_start', label: 'Is Starting', field: 'isStarting', kind: 'bool' },
        { id: 'sr_piv', label: 'Is Pivoting', field: 'isPivoting', kind: 'bool' },
        { id: 'sr_trav', label: 'Just Traversed', field: 'justTraversed', kind: 'bool' },
        { id: 'sr_ll', label: 'Just Landed Light', field: 'justLandedLight', kind: 'bool' },
        { id: 'sr_lh', label: 'Just Landed Heavy', field: 'justLandedHeavy', kind: 'bool' },
        { id: 'sr_spin', label: 'Should Spin Transition', field: 'shouldSpinTransition', kind: 'bool' },
      ],
      rows: [
        {
          id: 'sr_0',
          enabled: true,
          cells: { sr_start: boolC(true), sr_ll: boolC(false), sr_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_Starts') },
        },
        {
          id: 'sr_1',
          enabled: true,
          cells: { sr_ll: boolC(false), sr_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_Loops') },
        },
        {
          id: 'sr_2',
          enabled: true,
          cells: { sr_piv: boolC(true), sr_ll: boolC(false), sr_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_Pivots') },
        },
        {
          id: 'sr_3',
          enabled: true,
          cells: { sr_piv: boolC(false), sr_spin: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_SpinTransition') },
        },
        {
          id: 'sr_4',
          enabled: true,
          cells: { sr_trav: boolC(true), sr_ll: boolC(false), sr_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_FromTraversal') },
        },
        {
          id: 'sr_5',
          enabled: true,
          cells: { sr_ll: boolC(true), sr_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_Lands_Light') },
        },
        {
          id: 'sr_6',
          enabled: true,
          cells: { sr_ll: boolC(false), sr_lh: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Run_Lands_Heavy') },
        },
      ],
    },

    // 4) Stand Sprint
    {
      id: 'stand_sprint',
      name: 'Stand Sprint',
      columns: [
        { id: 'sp_start', label: 'Is Starting', field: 'isStarting', kind: 'bool' },
        { id: 'sp_piv', label: 'Is Pivoting', field: 'isPivoting', kind: 'bool' },
        { id: 'sp_ll', label: 'Just Landed Light', field: 'justLandedLight', kind: 'bool' },
        { id: 'sp_lh', label: 'Just Landed Heavy', field: 'justLandedHeavy', kind: 'bool' },
      ],
      rows: [
        {
          id: 'sp_0',
          enabled: true,
          cells: { sp_piv: boolC(false), sp_ll: boolC(false), sp_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Sprint_Loops') },
        },
        {
          id: 'sp_1',
          enabled: true,
          cells: { sp_start: boolC(true), sp_piv: boolC(false), sp_ll: boolC(false), sp_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Sprint_Starts') },
        },
        {
          id: 'sp_2',
          enabled: true,
          cells: { sp_piv: boolC(true), sp_ll: boolC(false), sp_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Sprint_Pivots') },
        },
        {
          id: 'sp_3',
          enabled: true,
          cells: { sp_ll: boolC(true), sp_lh: boolC(false) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Sprint_Lands_Light') },
        },
        {
          id: 'sp_4',
          enabled: true,
          cells: { sp_ll: boolC(false), sp_lh: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Stand_Sprint_Lands_Heavy') },
        },
      ],
    },

    // 5) InAir
    {
      id: 'in_air',
      name: 'InAir',
      columns: [
        { id: 'ia_ttl', label: 'Time To Land (s)', field: 'timeToLand', kind: 'float_range' },
        { id: 'ia_trav', label: 'Just Traversed', field: 'justTraversed', kind: 'bool' },
      ],
      rows: [
        {
          id: 'ia_0',
          enabled: true,
          cells: { ia_ttl: range(0, 999) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Jumps') },
        },
        {
          id: 'ia_1',
          enabled: true,
          cells: { ia_ttl: range(1.2, 999) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Jumps_Far') },
        },
        {
          id: 'ia_2',
          enabled: true,
          cells: { ia_trav: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Jumps_FromTraversal') },
        },
      ],
    },

    // 6) Crouch Idle
    {
      id: 'crouch_idle',
      name: 'Crouch Idle',
      columns: [
        { id: 'ci_spd', label: 'Speed 2D (m/s)', field: 'speed2D', kind: 'float_range' },
        { id: 'ci_tip', label: 'Should Turn In Place', field: 'shouldTurnInPlace', kind: 'bool' },
      ],
      rows: [
        {
          id: 'ci_0',
          enabled: true,
          cells: { ci_spd: range(0, 0.2) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Crouch_Idles') },
        },
        {
          id: 'ci_1',
          enabled: true,
          cells: { ci_spd: range(0.2, null) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Crouch_Walk_Stops') },
        },
        {
          id: 'ci_2',
          enabled: true,
          cells: { ci_tip: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Crouch_TurnInPlace') },
        },
      ],
    },

    // 7) Crouch Moving
    {
      id: 'crouch_moving',
      name: 'Crouch Moving',
      columns: [
        { id: 'cm_start', label: 'Is Starting', field: 'isStarting', kind: 'bool' },
        { id: 'cm_piv', label: 'Is Pivoting', field: 'isPivoting', kind: 'bool' },
      ],
      rows: [
        {
          id: 'cm_0',
          enabled: true,
          cells: { cm_start: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Crouch_Walk_Starts') },
        },
        {
          id: 'cm_1',
          enabled: true,
          cells: {},
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Crouch_Walk_Loops') },
        },
        {
          id: 'cm_2',
          enabled: true,
          cells: { cm_piv: boolC(true) },
          output: { type: 'database', databasePath: dbRelPath('PSD_Dense_Crouch_Walk_Pivots') },
        },
      ],
    },
  ],
};

writeJson(path.join(OUT_ROOT, 'CHT_GASP_Dense.dchooser.json'), chooserDoc);

// Print verification report
const covered = new Set();
let emptyBuckets = [];
for (const spec of BUCKET_SPECS) {
  if (spec.clips.length === 0) emptyBuckets.push(spec.name);
  for (const c of spec.clips) covered.add(c);
}
console.log(
  `Generated ${Object.keys(SCHEMAS).length} schemas, ${BUCKET_SPECS.length} databases, 1 NormalizationSet, 1 Chooser.`,
);
console.log(
  `Unique GASP clips covered: ${covered.size} / ${allAnims.length}. Empty buckets: ${emptyBuckets.length}`,
);
if (emptyBuckets.length > 0) {
  console.warn('Empty buckets:', emptyBuckets);
}
for (const spec of BUCKET_SPECS) {
  console.log(`  - ${spec.name.padEnd(36)} : ${String(spec.clips.length).padStart(3)} clips (${spec.schema})`);
}
