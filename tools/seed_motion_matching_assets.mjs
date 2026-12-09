/**
 * Seeds a complete multi-directional locomotion `.danim` suite + default
 * Pose Search Schema (`.dschema.json`) and Motion Matching Database (`.dmm.json`)
 * under `assets/` so Motion Matching can be tested immediately in Dojo.
 */
import fs from 'node:fs';
import path from 'node:path';

const DANIM_MAGIC = 0x4d4e4144; // "DANM"
const DANIM_VERSION = 1;

const BONE_NAMES = [
  'root',
  'pelvis',
  'spine_01',
  'spine_02',
  'neck_01',
  'head',
  'clavicle_l',
  'upperarm_l',
  'lowerarm_l',
  'hand_l',
  'clavicle_r',
  'upperarm_r',
  'lowerarm_r',
  'hand_r',
  'thigh_l',
  'calf_l',
  'foot_l',
  'thigh_r',
  'calf_r',
  'foot_r',
];

function eulerXYZToQuat(rx, ry, rz) {
  const cx = Math.cos(rx * 0.5);
  const sx = Math.sin(rx * 0.5);
  const cy = Math.cos(ry * 0.5);
  const sy = Math.sin(ry * 0.5);
  const cz = Math.cos(rz * 0.5);
  const sz = Math.sin(rz * 0.5);

  // XYZ intrinsic (matching THREE.Euler(..., 'XYZ'))
  const x = sx * cy * cz + cx * sy * sz;
  const y = cx * sy * cz - sx * cy * sz;
  const z = cx * cy * sz + sx * sy * cz;
  const w = cx * cy * cz - sx * sy * sz;
  const len = Math.hypot(x, y, z, w) || 1;
  return [x / len, y / len, z / len, w / len];
}

function isVec3Const(arr, eps = 1e-4) {
  for (let i = 3; i < arr.length; i += 3) {
    if (
      Math.abs(arr[i] - arr[0]) > eps ||
      Math.abs(arr[i + 1] - arr[1]) > eps ||
      Math.abs(arr[i + 2] - arr[2]) > eps
    ) {
      return false;
    }
  }
  return true;
}

function isQuatConst(arr, dotEps = 0.999999) {
  for (let i = 4; i < arr.length; i += 4) {
    const dot = Math.abs(
      arr[i] * arr[0] +
        arr[i + 1] * arr[1] +
        arr[i + 2] * arr[2] +
        arr[i + 3] * arr[3],
    );
    if (dot < dotEps) return false;
  }
  return true;
}

function encodeDanim(doc, binary) {
  const jsonRaw = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonPaddedLen = (jsonRaw.length + 3) & ~3;
  const binPaddedLen = (binary.length + 3) & ~3;
  const out = Buffer.alloc(16 + jsonPaddedLen + binPaddedLen);
  out.writeUInt32LE(DANIM_MAGIC, 0);
  out.writeUInt16LE(DANIM_VERSION, 4);
  out.writeUInt16LE(0, 6);
  out.writeUInt32LE(jsonPaddedLen, 8);
  out.writeUInt32LE(binary.length, 12);
  jsonRaw.copy(out, 16);
  out.fill(0x20, 16 + jsonRaw.length, 16 + jsonPaddedLen);
  binary.copy(out, 16 + jsonPaddedLen);
  return out;
}

/**
 * Integrates planar root arc path with speed(t) and yawRate(t) (rad/s).
 * Returns arrays of rootPos [x,y,z] and rootYaw [rad] for each frame.
 */
function integrateRootTrajectory(frameCount, duration, speedFn, yawRateFn) {
  const pos = new Float32Array(frameCount * 3);
  const yaw = new Float32Array(frameCount);
  const dt = duration / Math.max(1, frameCount - 1);

  let x = 0;
  let z = 0;
  let curYaw = 0;

  for (let f = 0; f < frameCount; f++) {
    pos[f * 3] = x;
    pos[f * 3 + 1] = 0;
    pos[f * 3 + 2] = z;
    yaw[f] = curYaw;

    if (f < frameCount - 1) {
      const tMid = (f + 0.5) * dt;
      const uMid = tMid / duration;
      const spd = speedFn(tMid, uMid);
      const yr = yawRateFn(tMid, uMid);
      const midYaw = curYaw + yr * dt * 0.5;
      x += Math.sin(midYaw) * spd * dt;
      z += Math.cos(midYaw) * spd * dt;
      curYaw += yr * dt;
    }
  }
  return { pos, yaw };
}

function bakeProceduralDanim({
  name,
  duration,
  sampleRate = 60,
  loop = true,
  hasRootMotion = true,
  rootTraj,
  evaluator,
}) {
  const frameCount = Math.max(2, Math.round(duration * sampleRate) + 1);
  const posMap = new Map();
  const rotMap = new Map();

  for (let f = 0; f < frameCount; f++) {
    const t = (f / (frameCount - 1)) * duration;
    const u = duration > 0 ? t / duration : 0;
    const pose = evaluator(t, u, f);

    if (rootTraj) {
      const rx = rootTraj.pos[f * 3];
      const ry = rootTraj.pos[f * 3 + 1];
      const rz = rootTraj.pos[f * 3 + 2];
      const rYaw = rootTraj.yaw[f];
      pose.root = {
        pos: [rx, ry, rz],
        euler: [0, rYaw, 0],
      };
    }

    for (const [bName, val] of Object.entries(pose)) {
      if (val.pos) {
        let arr = posMap.get(bName);
        if (!arr) {
          arr = new Float32Array(frameCount * 3);
          posMap.set(bName, arr);
        }
        arr[f * 3] = val.pos[0];
        arr[f * 3 + 1] = val.pos[1];
        arr[f * 3 + 2] = val.pos[2];
      }
      if (val.euler) {
        let arr = rotMap.get(bName);
        if (!arr) {
          arr = new Float32Array(frameCount * 4);
          rotMap.set(bName, arr);
        }
        const q = eulerXYZToQuat(val.euler[0], val.euler[1], val.euler[2]);
        arr[f * 4] = q[0];
        arr[f * 4 + 1] = q[1];
        arr[f * 4 + 2] = q[2];
        arr[f * 4 + 3] = q[3];
      }
    }
  }

  const binChunks = [];
  let binOffset = 0;
  const appendFloat32 = (arr) => {
    const off = binOffset;
    const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    binChunks.push(buf);
    binOffset += buf.length;
    return off;
  };

  const tracks = [];
  let rootPosBuffer;
  let rootRotBuffer;

  for (let bi = 0; bi < BONE_NAMES.length; bi++) {
    const bName = BONE_NAMES[bi];
    const pArr = posMap.get(bName);
    const rArr = rotMap.get(bName);
    if (!pArr && !rArr) continue;

    let posDef = { mode: 'omit' };
    if (pArr) {
      if (isVec3Const(pArr)) {
        posDef = { mode: 'constant', value: [pArr[0], pArr[1], pArr[2]] };
      } else {
        const off = appendFloat32(pArr);
        posDef = { mode: 'sampled', offset: off, encoding: 'f32x3' };
        if (bName === 'root') {
          rootPosBuffer = { offset: off, count: frameCount, encoding: 'f32x3' };
        }
      }
    }

    let rotDef = { mode: 'omit' };
    if (rArr) {
      if (isQuatConst(rArr)) {
        rotDef = {
          mode: 'constant',
          value: [rArr[0], rArr[1], rArr[2], rArr[3]],
        };
      } else {
        const off = appendFloat32(rArr);
        rotDef = { mode: 'sampled', offset: off, encoding: 'f32x4' };
        if (bName === 'root') {
          rootRotBuffer = { offset: off, count: frameCount, encoding: 'f32x4' };
        }
      }
    }

    tracks.push({
      boneIndex: bi,
      pos: posDef,
      rot: rotDef,
      scale: { mode: 'omit' },
    });
  }

  let totalDisp = [0, 0, 0];
  let avgSpeed = 0;
  if (rootTraj) {
    const last = (frameCount - 1) * 3;
    totalDisp = [
      Number((rootTraj.pos[last] - rootTraj.pos[0]).toFixed(4)),
      0,
      Number((rootTraj.pos[last + 2] - rootTraj.pos[2]).toFixed(4)),
    ];
    let dist = 0;
    for (let f = 1; f < frameCount; f++) {
      const dx = rootTraj.pos[f * 3] - rootTraj.pos[(f - 1) * 3];
      const dz = rootTraj.pos[f * 3 + 2] - rootTraj.pos[(f - 1) * 3 + 2];
      dist += Math.hypot(dx, dz);
    }
    avgSpeed = Number((dist / duration).toFixed(3));
  }

  const doc = {
    version: 1,
    name,
    duration,
    sampleRate,
    frameCount,
    loop,
    blend: { defaultIn: 0.15, defaultOut: 0.18, curve: 'smoothstep' },
    boneNames: BONE_NAMES,
    rootBone: 'root',
    rootMotion: {
      enabled: hasRootMotion,
      axes: { xz: true, y: false, yaw: true },
      totalDisplacement: totalDisp,
      averageSpeed: avgSpeed,
      ...(rootPosBuffer ? { posBuffer: rootPosBuffer } : {}),
      ...(rootRotBuffer ? { rotBuffer: rootRotBuffer } : {}),
    },
    additive: { mode: 'none', refPose: 'bindPose' },
    tracks,
    curves: [],
    notifies: [],
    notifyStates: [],
    syncMarkers: [],
    sections: [],
    editor: {
      previewModelPath: 'models/SKM_UEFN_Mannequin.glb',
      tracks: [
        { id: 'trk_combat', label: 'Combat / Hitbox', kind: 'notifyState', color: '#ff7a1a' },
        { id: 'trk_vfx', label: 'VFX & SFX', kind: 'notify', color: '#4da3ff' },
        { id: 'trk_events', label: 'Gameplay Events', kind: 'notify', color: '#22c55e' },
      ],
    },
    source: {
      tool: 'Dojo Motion Matching Seed Generator',
      bakedAt: new Date().toISOString(),
    },
  };

  return encodeDanim(doc, Buffer.concat(binChunks));
}

function evalLocomotionGait(u, intensity, leanBank = 0, forwardLean = 0.04) {
  const ph = u * Math.PI * 2;
  const stride = Math.sin(ph) * intensity;
  const liftL = Math.max(0, Math.cos(ph)) * intensity;
  const liftR = Math.max(0, -Math.cos(ph)) * intensity;
  const bob = Math.cos(ph * 2) * 0.032 * intensity;

  const thighAmp = 0.45 + 0.42 * intensity;
  const kneeAmp = 0.55 + 0.62 * intensity;
  const armAmp = 0.34 + 0.38 * intensity;
  const elbowBase = -0.35 - 0.72 * intensity;

  return {
    pelvis: {
      pos: [stride * 0.022, 0.935 - 0.03 * intensity + bob, 0],
      euler: [forwardLean, -stride * 0.11, leanBank + stride * 0.03],
    },
    spine_01: { euler: [forwardLean * 0.7, stride * 0.07, leanBank * 0.5] },
    spine_02: { euler: [forwardLean * 0.8, stride * 0.09, leanBank * 0.4] },
    head: { euler: [-forwardLean * 1.4, -stride * 0.08, -leanBank * 0.6] },

    thigh_l: { euler: [-stride * thighAmp - liftL * 0.2, 0, 0.03] },
    calf_l: { euler: [0.14 + liftL * kneeAmp, 0, 0] },
    foot_l: { euler: [stride * 0.28 - liftL * 0.24, 0, -0.02] },

    thigh_r: { euler: [stride * thighAmp - liftR * 0.2, 0, -0.03] },
    calf_r: { euler: [0.14 + liftR * kneeAmp, 0, 0] },
    foot_r: { euler: [-stride * 0.28 - liftR * 0.24, 0, 0.02] },

    upperarm_l: { euler: [stride * armAmp, 0, 0.14] },
    lowerarm_l: { euler: [elbowBase, 0, 0] },
    upperarm_r: { euler: [-stride * armAmp, 0, -0.14] },
    lowerarm_r: { euler: [elbowBase, 0, 0] },
  };
}

function main() {
  const root = process.cwd();
  const locoDir = path.join(root, 'assets', 'animations', 'locomotion');
  const motionDir = path.join(root, 'assets', 'motion');
  fs.mkdirSync(locoDir, { recursive: true });
  fs.mkdirSync(motionDir, { recursive: true });

  const sr = 60;
  const clipConfigs = [
    {
      name: 'MM_Idle',
      duration: 2.0,
      loop: true,
      hasRootMotion: false,
      rootTraj: null,
      evaluator: (_t, u) => {
        const breath = Math.sin(u * Math.PI * 2);
        return {
          pelvis: { pos: [0, 0.935 + breath * 0.01, 0], euler: [0, 0.08, 0] },
          spine_01: { euler: [0.03 + breath * 0.018, -0.04, 0] },
          spine_02: { euler: [0.02 + breath * 0.02, -0.05, 0] },
          head: { euler: [-0.03, 0.08, 0] },
          upperarm_l: { euler: [-0.14, 0, 0.16 + breath * 0.02] },
          lowerarm_l: { euler: [-0.36, 0, 0] },
          upperarm_r: { euler: [-0.2, 0, -0.17 - breath * 0.02] },
          lowerarm_r: { euler: [-0.48, 0, 0] },
          thigh_l: { euler: [-0.07, 0, 0.03] },
          calf_l: { euler: [0.15, 0, 0] },
          foot_l: { euler: [-0.08, 0, -0.03] },
          thigh_r: { euler: [-0.07, 0, -0.03] },
          calf_r: { euler: [0.15, 0, 0] },
          foot_r: { euler: [-0.08, 0, 0.03] },
        };
      },
    },
    {
      name: 'MM_Walk_F_RM',
      duration: 1.05,
      loop: true,
      hasRootMotion: true,
      speedFn: () => 1.75,
      yawRateFn: () => 0,
      evaluator: (_t, u) => evalLocomotionGait(u, 0.55, 0, 0.04),
    },
    {
      name: 'MM_Walk_ArcL_RM',
      duration: 1.05,
      loop: true,
      hasRootMotion: true,
      speedFn: () => 1.65,
      yawRateFn: () => 1.25,
      evaluator: (_t, u) => evalLocomotionGait(u, 0.52, -0.1, 0.04),
    },
    {
      name: 'MM_Walk_ArcR_RM',
      duration: 1.05,
      loop: true,
      hasRootMotion: true,
      speedFn: () => 1.65,
      yawRateFn: () => -1.25,
      evaluator: (_t, u) => evalLocomotionGait(u, 0.52, 0.1, 0.04),
    },
    {
      name: 'MM_Run_F_RM',
      duration: 0.68,
      loop: true,
      hasRootMotion: true,
      speedFn: () => 4.4,
      yawRateFn: () => 0,
      evaluator: (_t, u) => evalLocomotionGait(u, 1.0, 0, 0.14),
    },
    {
      name: 'MM_Run_ArcL_RM',
      duration: 0.68,
      loop: true,
      hasRootMotion: true,
      speedFn: () => 4.05,
      yawRateFn: () => 1.95,
      evaluator: (_t, u) => evalLocomotionGait(u, 0.96, -0.22, 0.14),
    },
    {
      name: 'MM_Run_ArcR_RM',
      duration: 0.68,
      loop: true,
      hasRootMotion: true,
      speedFn: () => 4.05,
      yawRateFn: () => -1.95,
      evaluator: (_t, u) => evalLocomotionGait(u, 0.96, 0.22, 0.14),
    },
    {
      name: 'MM_Start_Run_RM',
      duration: 0.9,
      loop: false,
      hasRootMotion: true,
      speedFn: (_t, u) => 4.4 * Math.min(1, u * 1.35),
      yawRateFn: () => 0,
      evaluator: (_t, u) => {
        const ramp = Math.min(1, u * 1.4);
        return evalLocomotionGait(u * 1.35, 0.2 + 0.8 * ramp, 0, 0.06 + 0.12 * ramp);
      },
    },
    {
      name: 'MM_Stop_Run_RM',
      duration: 0.85,
      loop: false,
      hasRootMotion: true,
      speedFn: (_t, u) => 4.4 * Math.max(0, 1 - u * 1.35),
      yawRateFn: () => 0,
      evaluator: (_t, u) => {
        const decay = Math.max(0, 1 - u * 1.25);
        return evalLocomotionGait(u * 1.15, 0.12 + 0.88 * decay, 0, -0.06 * decay);
      },
    },
    {
      name: 'MM_Turn_L90_RM',
      duration: 0.72,
      loop: false,
      hasRootMotion: true,
      speedFn: (_t, u) => 0.45 * Math.sin(u * Math.PI),
      yawRateFn: (_t, u) => (Math.PI * 0.5 / 0.72) * (1.2 - 0.4 * Math.abs(u - 0.5)),
      evaluator: (_t, u) => evalLocomotionGait(u, 0.32 * Math.sin(u * Math.PI), -0.08, 0.03),
    },
    {
      name: 'MM_Turn_R90_RM',
      duration: 0.72,
      loop: false,
      hasRootMotion: true,
      speedFn: (_t, u) => 0.45 * Math.sin(u * Math.PI),
      yawRateFn: (_t, u) => -(Math.PI * 0.5 / 0.72) * (1.2 - 0.4 * Math.abs(u - 0.5)),
      evaluator: (_t, u) => evalLocomotionGait(u, 0.32 * Math.sin(u * Math.PI), 0.08, 0.03),
    },
  ];

  const dbAssets = [];

  for (let i = 0; i < clipConfigs.length; i++) {
    const cfg = clipConfigs[i];
    const frameCount = Math.max(2, Math.round(cfg.duration * sr) + 1);
    const rootTraj = cfg.hasRootMotion
      ? integrateRootTrajectory(frameCount, cfg.duration, cfg.speedFn, cfg.yawRateFn)
      : null;

    const bytes = bakeProceduralDanim({
      name: cfg.name,
      duration: cfg.duration,
      sampleRate: sr,
      loop: cfg.loop,
      hasRootMotion: cfg.hasRootMotion,
      rootTraj,
      evaluator: cfg.evaluator,
    });

    const relPath = `animations/locomotion/${cfg.name}.danim`;
    const absPath = path.join(root, 'assets', relPath);
    fs.writeFileSync(absPath, bytes);
    console.log(`Generated ${relPath} (${(bytes.length / 1024).toFixed(1)} KB)`);

    dbAssets.push({
      id: `dba_${i}`,
      animPath: relPath,
      enabled: true,
      disableReselection: false,
      samplingRange: [0, 0],
      costBias: 0.0,
    });
  }

  // Write default Pose Search Schema (.dschema.json)
  const schemaDoc = {
    version: 1,
    name: 'PSS_Locomotion',
    sampleRate: 30,
    dataPreprocessor: 'normalize',
    channels: [
      {
        id: 'ch_trajectory',
        type: 'trajectory',
        label: 'Trajectory',
        weight: 7.0,
        samples: [
          {
            id: 'ts_past',
            offset: -0.4,
            flags: ['positionXZ'],
            weight: 0.4,
            color: '#ef4444',
          },
          {
            id: 'ts_now',
            offset: 0.0,
            flags: ['velocityXZ', 'facingXZ'],
            weight: 2.0,
            color: '#2f81f7',
          },
          {
            id: 'ts_future_near',
            offset: 0.35,
            flags: ['positionXZ', 'facingXZ'],
            weight: 0.7,
            color: '#4da3ff',
          },
          {
            id: 'ts_future_far',
            offset: 0.7,
            flags: ['positionXZ', 'velocityXZ', 'facingXZ'],
            weight: 0.5,
            color: '#7cc4fa',
          },
        ],
      },
      {
        id: 'ch_pose',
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
            flags: ['velocity'],
            weight: 0.5,
            normalizationGroup: '',
            color: '#eab308',
          },
        ],
      },
    ],
  };

  const schemaRel = 'motion/PSS_Locomotion.dschema.json';
  fs.writeFileSync(
    path.join(root, 'assets', schemaRel),
    JSON.stringify(schemaDoc, null, 2) + '\n',
  );
  console.log(`Generated ${schemaRel}`);

  // Write default Motion Matching Database (.dmm.json)
  const dbDoc = {
    version: 1,
    name: 'PSD_Locomotion',
    schemaPath: schemaRel,
    previewModelPath: '',
    continuingPoseCostBias: -0.01,
    baseCostBias: 0.0,
    loopingCostBias: -0.005,
    excludeFromDatabaseStart: 0.0,
    excludeFromDatabaseEnd: -0.25,
    searchMode: 'pca_kdtree',
    numberOfPrincipalComponents: 4,
    kdTreeMaxLeafSize: 16,
    kdTreeQueryNumNeighbors: 200,
    poseJumpThresholdTime: [-0.15, 0.15],
    poseReselectHistory: 0.3,
    searchThrottleTime: 0.0,
    blendTime: 0.2,
    useInertialization: true,
    playRateRange: [0.85, 1.15],
    assets: dbAssets,
  };

  const dbRel = 'motion/PSD_Locomotion.dmm.json';
  fs.writeFileSync(
    path.join(root, 'assets', dbRel),
    JSON.stringify(dbDoc, null, 2) + '\n',
  );
  console.log(`Generated ${dbRel}`);
}

main();
