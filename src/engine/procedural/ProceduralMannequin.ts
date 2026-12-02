import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DojoSkeleton, BoneRetargetingMode } from '../anim/Skeleton';
import { DojoAnimClip, BoneKeyframeTrack } from '../anim/AnimClip';
import { DojoCharacterAsset } from '../assets/DojoAssetLoader';
import { DOJO_PALETTE } from '../../theme/palette';

interface RigBoneSpec {
  name: string;
  parent: string | null;
  pos: [number, number, number];
  retarget: BoneRetargetingMode;
}

const MANNEQUIN_RIG_SPECS: RigBoneSpec[] = [
  { name: 'root', parent: null, pos: [0, 0, 0], retarget: 'Animation' },
  {
    name: 'pelvis',
    parent: 'root',
    pos: [0, 0.94, 0],
    retarget: 'AnimationScaled',
  },
  { name: 'spine_01', parent: 'pelvis', pos: [0, 0.16, 0], retarget: 'Skeleton' },
  {
    name: 'spine_02',
    parent: 'spine_01',
    pos: [0, 0.22, 0],
    retarget: 'Skeleton',
  },
  {
    name: 'neck_01',
    parent: 'spine_02',
    pos: [0, 0.2, 0],
    retarget: 'Skeleton',
  },
  { name: 'head', parent: 'neck_01', pos: [0, 0.1, 0], retarget: 'Skeleton' },

  // Left Arm
  {
    name: 'clavicle_l',
    parent: 'spine_02',
    pos: [0.08, 0.16, 0],
    retarget: 'Skeleton',
  },
  {
    name: 'upperarm_l',
    parent: 'clavicle_l',
    pos: [0.12, -0.02, 0],
    retarget: 'Skeleton',
  },
  {
    name: 'lowerarm_l',
    parent: 'upperarm_l',
    pos: [0, -0.27, 0],
    retarget: 'Skeleton',
  },
  {
    name: 'hand_l',
    parent: 'lowerarm_l',
    pos: [0, -0.25, 0],
    retarget: 'Skeleton',
  },

  // Right Arm
  {
    name: 'clavicle_r',
    parent: 'spine_02',
    pos: [-0.08, 0.16, 0],
    retarget: 'Skeleton',
  },
  {
    name: 'upperarm_r',
    parent: 'clavicle_r',
    pos: [-0.12, -0.02, 0],
    retarget: 'Skeleton',
  },
  {
    name: 'lowerarm_r',
    parent: 'upperarm_r',
    pos: [0, -0.27, 0],
    retarget: 'Skeleton',
  },
  {
    name: 'hand_r',
    parent: 'lowerarm_r',
    pos: [0, -0.25, 0],
    retarget: 'Skeleton',
  },

  // Left Leg (+X is character left when facing +Z in right-handed Y-up: thumb +X left, +Y up, +Z forward)
  {
    name: 'thigh_l',
    parent: 'pelvis',
    pos: [0.105, -0.04, 0.01],
    retarget: 'Skeleton',
  },
  {
    name: 'calf_l',
    parent: 'thigh_l',
    pos: [0, -0.42, 0.02],
    retarget: 'Skeleton',
  },
  {
    name: 'foot_l',
    parent: 'calf_l',
    pos: [0, -0.4, -0.02],
    retarget: 'Skeleton',
  },

  // Right Leg
  {
    name: 'thigh_r',
    parent: 'pelvis',
    pos: [-0.105, -0.04, 0.01],
    retarget: 'Skeleton',
  },
  {
    name: 'calf_r',
    parent: 'thigh_r',
    pos: [0, -0.42, 0.02],
    retarget: 'Skeleton',
  },
  {
    name: 'foot_r',
    parent: 'calf_r',
    pos: [0, -0.4, -0.02],
    retarget: 'Skeleton',
  },
];

function attachBoneSkinPart(
  geom: THREE.BufferGeometry,
  boneWorldMatrix: THREE.Matrix4,
  localOffset: [number, number, number],
  boneIndex: number,
  colorHex: number,
): THREE.BufferGeometry {
  const g = geom.index ? geom.toNonIndexed() : geom.clone();
  g.translate(localOffset[0], localOffset[1], localOffset[2]);
  g.applyMatrix4(boneWorldMatrix);

  const vCount = g.attributes.position.count;
  const skinIndices = new Uint16Array(vCount * 4);
  const skinWeights = new Float32Array(vCount * 4);
  const colors = new Float32Array(vCount * 3);
  const col = new THREE.Color(colorHex);

  for (let i = 0; i < vCount; i++) {
    skinIndices[i * 4] = boneIndex;
    skinWeights[i * 4] = 1.0;
    colors[i * 3] = col.r;
    colors[i * 3 + 1] = col.g;
    colors[i * 3 + 2] = col.b;
  }

  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  g.setAttribute(
    'skinWeight',
    new THREE.Float32BufferAttribute(skinWeights, 4),
  );
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return g;
}

function bakeProceduralClip(
  name: string,
  duration: number,
  fps: number,
  loop: boolean,
  hasRootMotion: boolean,
  evaluator: (
    t: number,
    norm: number,
  ) => Record<
    string,
    { pos?: [number, number, number]; euler?: [number, number, number] }
  >,
): DojoAnimClip {
  const steps = Math.max(2, Math.round(duration * fps) + 1);
  const times = new Float32Array(steps);
  for (let s = 0; s < steps; s++) {
    times[s] = (s / (steps - 1)) * duration;
  }

  const posBuffers = new Map<string, Float32Array>();
  const rotBuffers = new Map<string, Float32Array>();
  const euler = new THREE.Euler(0, 0, 0, 'XYZ');
  const quat = new THREE.Quaternion();

  for (let s = 0; s < steps; s++) {
    const t = times[s];
    const norm = duration > 0 ? t / duration : 0;
    const frame = evaluator(t, norm);

    for (const [boneName, val] of Object.entries(frame)) {
      if (val.pos) {
        let pBuf = posBuffers.get(boneName);
        if (!pBuf) {
          pBuf = new Float32Array(steps * 3);
          posBuffers.set(boneName, pBuf);
        }
        pBuf[s * 3] = val.pos[0];
        pBuf[s * 3 + 1] = val.pos[1];
        pBuf[s * 3 + 2] = val.pos[2];
      }
      if (val.euler) {
        let rBuf = rotBuffers.get(boneName);
        if (!rBuf) {
          rBuf = new Float32Array(steps * 4);
          rotBuffers.set(boneName, rBuf);
        }
        euler.set(val.euler[0], val.euler[1], val.euler[2], 'XYZ');
        quat.setFromEuler(euler);
        rBuf[s * 4] = quat.x;
        rBuf[s * 4 + 1] = quat.y;
        rBuf[s * 4 + 2] = quat.z;
        rBuf[s * 4 + 3] = quat.w;
      }
    }
  }

  const allBoneNames = new Set<string>([
    ...posBuffers.keys(),
    ...rotBuffers.keys(),
  ]);
  const tracks: BoneKeyframeTrack[] = [];
  for (const boneName of allBoneNames) {
    const tr: BoneKeyframeTrack = { boneName };
    if (posBuffers.has(boneName)) {
      tr.posTimes = times;
      tr.posValues = posBuffers.get(boneName);
    }
    if (rotBuffers.has(boneName)) {
      tr.rotTimes = times;
      tr.rotValues = rotBuffers.get(boneName);
    }
    tracks.push(tr);
  }

  return new DojoAnimClip(name, duration, tracks, { loop, hasRootMotion });
}

/**
 * Generates an articulated UE-topology Humanoid SkinnedMesh + genuine Root-Motion clips
 * so the sandbox runs out of the box before importing real UE .uasset exports.
 */
export function createProceduralMannequin(): DojoCharacterAsset {
  const threeBones: THREE.Bone[] = [];
  const boneByName = new Map<string, THREE.Bone>();
  const retargetingModes: Record<string, BoneRetargetingMode> = {};

  for (const spec of MANNEQUIN_RIG_SPECS) {
    const bone = new THREE.Bone();
    bone.name = spec.name;
    bone.position.set(spec.pos[0], spec.pos[1], spec.pos[2]);
    if (spec.parent) {
      boneByName.get(spec.parent)!.add(bone);
    }
    threeBones.push(bone);
    boneByName.set(spec.name, bone);
    retargetingModes[spec.name] = spec.retarget;
  }

  const rootBone = threeBones[0];
  rootBone.updateMatrixWorld(true);

  const idxOf = (name: string) =>
    MANNEQUIN_RIG_SPECS.findIndex((s) => s.name === name);
  const wMat = (name: string) => boneByName.get(name)!.matrixWorld;

  // Charcoal graphite chassis + Studio Blue armor trim + Warm Orange visor/joints
  const bodyPrimary = DOJO_PALETTE.blue500;
  const bodyDark = DOJO_PALETTE.gray750;
  const jointAccent = DOJO_PALETTE.orange500;
  const bladeColor = DOJO_PALETTE.gray100;

  const parts: THREE.BufferGeometry[] = [
    // Pelvis & Spine
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.26, 0.14, 0.17),
      wMat('pelvis'),
      [0, 0.04, 0],
      idxOf('pelvis'),
      bodyDark,
    ),
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.27, 0.2, 0.17),
      wMat('spine_01'),
      [0, 0.1, 0],
      idxOf('spine_01'),
      bodyPrimary,
    ),
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.32, 0.21, 0.19),
      wMat('spine_02'),
      [0, 0.1, 0.01],
      idxOf('spine_02'),
      bodyPrimary,
    ),
    // Visor on chest/head so +Z facing direction is unmistakable
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.18, 0.18, 0.19),
      wMat('head'),
      [0, 0.09, 0],
      idxOf('head'),
      bodyDark,
    ),
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.16, 0.055, 0.04),
      wMat('head'),
      [0, 0.1, 0.095],
      idxOf('head'),
      jointAccent,
    ),

    // Arms
    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.052, 0.18, 6, 10),
      wMat('upperarm_l'),
      [0, -0.13, 0],
      idxOf('upperarm_l'),
      bodyPrimary,
    ),
    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.044, 0.17, 6, 10),
      wMat('lowerarm_l'),
      [0, -0.12, 0],
      idxOf('lowerarm_l'),
      bodyDark,
    ),
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.06, 0.09, 0.08),
      wMat('hand_l'),
      [0, -0.04, 0.01],
      idxOf('hand_l'),
      jointAccent,
    ),

    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.052, 0.18, 6, 10),
      wMat('upperarm_r'),
      [0, -0.13, 0],
      idxOf('upperarm_r'),
      bodyPrimary,
    ),
    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.044, 0.17, 6, 10),
      wMat('lowerarm_r'),
      [0, -0.12, 0],
      idxOf('lowerarm_r'),
      bodyDark,
    ),
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.06, 0.09, 0.08),
      wMat('hand_r'),
      [0, -0.04, 0.01],
      idxOf('hand_r'),
      jointAccent,
    ),
    // Practice Katana / Baton in Right Hand pointing +Z
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.022, 0.032, 0.78),
      wMat('hand_r'),
      [0, -0.05, 0.36],
      idxOf('hand_r'),
      bladeColor,
    ),

    // Legs
    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.068, 0.28, 6, 12),
      wMat('thigh_l'),
      [0, -0.2, 0],
      idxOf('thigh_l'),
      bodyDark,
    ),
    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.054, 0.28, 6, 12),
      wMat('calf_l'),
      [0, -0.2, 0],
      idxOf('calf_l'),
      bodyPrimary,
    ),
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.095, 0.075, 0.21),
      wMat('foot_l'),
      [0, -0.04, 0.05],
      idxOf('foot_l'),
      jointAccent,
    ),

    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.068, 0.28, 6, 12),
      wMat('thigh_r'),
      [0, -0.2, 0],
      idxOf('thigh_r'),
      bodyDark,
    ),
    attachBoneSkinPart(
      new THREE.CapsuleGeometry(0.054, 0.28, 6, 12),
      wMat('calf_r'),
      [0, -0.2, 0],
      idxOf('calf_r'),
      bodyPrimary,
    ),
    attachBoneSkinPart(
      new THREE.BoxGeometry(0.095, 0.075, 0.21),
      wMat('foot_r'),
      [0, -0.04, 0.05],
      idxOf('foot_r'),
      jointAccent,
    ),
  ];

  const mergedGeom = mergeGeometries(parts, false);
  mergedGeom.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.6,
    metalness: 0.12,
  });

  const skinnedMesh = new THREE.SkinnedMesh(mergedGeom, mat);
  skinnedMesh.name = 'SK_DojoMannequin';
  skinnedMesh.castShadow = true;
  skinnedMesh.receiveShadow = true;
  skinnedMesh.frustumCulled = false;

  const threeSkeleton = new THREE.Skeleton(threeBones);
  skinnedMesh.add(rootBone);
  skinnedMesh.bind(threeSkeleton);

  const rootGroup = new THREE.Group();
  rootGroup.name = 'ProceduralMannequin';
  rootGroup.add(skinnedMesh);

  const dojoSkeleton = DojoSkeleton.fromThreeSkinnedMesh(skinnedMesh, {
    rootBoneName: 'root',
    pelvisBoneName: 'pelvis',
    retargetingModes,
  });

  // Note on bone rotations in right-handed Y-up (+Z forward, +X character-left):
  // Rotating a downward (-Y) limb around +X by -angle swings its tip forward (+Z)!
  // Rotating around +X by +angle swings its tip backward (-Z)!
  const idleClip = bakeProceduralClip(
    'MM_Idle',
    2.4,
    30,
    true,
    false,
    (_t, u) => {
      const ph = u * Math.PI * 2;
      const breath = Math.sin(ph);
      return {
        pelvis: {
          pos: [0, 0.93 + breath * 0.012, 0],
          euler: [0, 0.12, 0],
        },
        spine_01: { euler: [0.04 + breath * 0.02, -0.05, 0] },
        spine_02: { euler: [0.03 + breath * 0.025, -0.07, 0] },
        head: { euler: [-0.04, 0.12, 0] },
        upperarm_l: { euler: [-0.14, 0, 0.16 + breath * 0.02] },
        lowerarm_l: { euler: [-0.38, 0, 0] },
        upperarm_r: { euler: [-0.22, 0, -0.18 - breath * 0.02] },
        lowerarm_r: { euler: [-0.52, 0, 0] },
        thigh_l: { euler: [-0.08, 0, 0.03] },
        calf_l: { euler: [0.16, 0, 0] },
        foot_l: { euler: [-0.08, 0, -0.03] },
        thigh_r: { euler: [-0.08, 0, -0.03] },
        calf_r: { euler: [0.16, 0, 0] },
        foot_r: { euler: [-0.08, 0, 0.03] },
      };
    },
  );

  // Walk with genuine Root Motion: 1.75 m/s * 1.05s = 1.8375m forward along +Z
  const walkDuration = 1.05;
  const walkSpeed = 1.75;
  const walkClip = bakeProceduralClip(
    'MM_Walk_RM',
    walkDuration,
    30,
    true,
    true,
    (t, u) => {
      const ph = u * Math.PI * 2;
      const stride = Math.sin(ph);
      const liftL = Math.max(0, Math.cos(ph));
      const liftR = Math.max(0, -Math.cos(ph));
      const bob = Math.abs(Math.cos(ph)) * 0.028;

      return {
        root: { pos: [0, 0, t * walkSpeed], euler: [0, 0, 0] },
        pelvis: {
          pos: [stride * 0.02, 0.935 - bob, 0],
          euler: [0.03, -stride * 0.08, stride * 0.025],
        },
        spine_01: { euler: [0.04, stride * 0.05, 0] },
        spine_02: { euler: [0.05, stride * 0.07, 0] },
        head: { euler: [-0.06, -stride * 0.06, 0] },

        thigh_l: { euler: [-stride * 0.48 - liftL * 0.14, 0, 0] },
        calf_l: { euler: [0.12 + liftL * 0.62, 0, 0] },
        foot_l: { euler: [stride * 0.22 - liftL * 0.2, 0, 0] },

        thigh_r: { euler: [stride * 0.48 - liftR * 0.14, 0, 0] },
        calf_r: { euler: [0.12 + liftR * 0.62, 0, 0] },
        foot_r: { euler: [-stride * 0.22 - liftR * 0.2, 0, 0] },

        upperarm_l: { euler: [stride * 0.36, 0, 0.12] },
        lowerarm_l: { euler: [-0.32 - Math.max(0, -stride) * 0.2, 0, 0] },
        upperarm_r: { euler: [-stride * 0.36, 0, -0.12] },
        lowerarm_r: { euler: [-0.42 - Math.max(0, stride) * 0.2, 0, 0] },
      };
    },
  );

  // Run with genuine Root Motion: 4.4 m/s * 0.68s = 2.992m forward along +Z
  const runDuration = 0.68;
  const runSpeed = 4.4;
  const runClip = bakeProceduralClip(
    'MM_Run_RM',
    runDuration,
    45,
    true,
    true,
    (t, u) => {
      const ph = u * Math.PI * 2;
      const stride = Math.sin(ph);
      const liftL = Math.max(0, Math.cos(ph));
      const liftR = Math.max(0, -Math.cos(ph));
      const bob = Math.cos(ph * 2) * 0.038;

      return {
        root: { pos: [0, 0, t * runSpeed], euler: [0, 0, 0] },
        pelvis: {
          pos: [stride * 0.025, 0.9 + bob, 0],
          euler: [0.14, -stride * 0.13, stride * 0.035],
        },
        spine_01: { euler: [0.1, stride * 0.09, 0] },
        spine_02: { euler: [0.12, stride * 0.12, 0] },
        head: { euler: [-0.22, -stride * 0.1, 0] },

        thigh_l: { euler: [-stride * 0.85 - liftL * 0.28, 0, 0] },
        calf_l: { euler: [0.22 + liftL * 1.15, 0, 0] },
        foot_l: { euler: [stride * 0.35 - liftL * 0.3, 0, 0] },

        thigh_r: { euler: [stride * 0.85 - liftR * 0.28, 0, 0] },
        calf_r: { euler: [0.22 + liftR * 1.15, 0, 0] },
        foot_r: { euler: [-stride * 0.35 - liftR * 0.3, 0, 0] },

        upperarm_l: { euler: [stride * 0.72, 0, 0.16] },
        lowerarm_l: { euler: [-1.15, 0, 0] },
        upperarm_r: { euler: [-stride * 0.72, 0, -0.16] },
        lowerarm_r: { euler: [-1.15, 0, 0] },
      };
    },
  );

  // DashSlash Montage: Artist-authored non-linear Root Motion burst curve!
  // [0..0.22]: wind-up step back (-0.22m)
  // [0.22..0.52]: explosive dash strike (+2.75m)
  // [0.52..0.88]: settle & follow-through (+2.95m)
  const attackClip = bakeProceduralClip(
    'AM_DashSlash_RM',
    0.88,
    60,
    false,
    true,
    (_t, u) => {
      let rootZ = 0;
      let slashSwing = 0;
      let lunge = 0;

      if (u < 0.24) {
        const k = u / 0.24;
        const ease = k * k * (3 - 2 * k);
        rootZ = -0.22 * ease;
        slashSwing = -1.0 * ease; // Wind-up right shoulder back
        lunge = 0.25 * ease;
      } else if (u < 0.54) {
        const k = (u - 0.24) / 0.3;
        const burst = 1 - Math.pow(1 - k, 3);
        rootZ = -0.22 + 2.95 * burst;
        slashSwing = -1.0 + 2.35 * burst; // Cleave across body
        lunge = 0.25 + 0.45 * Math.sin(k * Math.PI);
      } else {
        const k = (u - 0.54) / 0.34;
        const settle = 1 - Math.pow(1 - k, 2);
        rootZ = 2.73 + 0.22 * settle;
        slashSwing = 1.35 * (1 - settle * 0.85);
        lunge = 0.25 * (1 - settle);
      }

      return {
        root: { pos: [0, 0, rootZ], euler: [0, 0, 0] },
        pelvis: {
          pos: [0, 0.92 - lunge * 0.22, 0],
          euler: [lunge * 0.35, slashSwing * 0.45, 0],
        },
        spine_01: { euler: [lunge * 0.25, slashSwing * 0.35, 0] },
        spine_02: { euler: [lunge * 0.2, slashSwing * 0.45, -slashSwing * 0.12] },
        head: { euler: [-lunge * 0.35, -slashSwing * 0.55, 0] },

        upperarm_r: {
          euler: [-0.95 + slashSwing * 0.35, slashSwing * 0.7, -0.45],
        },
        lowerarm_r: { euler: [-0.45 + Math.max(0, slashSwing) * 0.3, 0, 0] },
        hand_r: { euler: [0.35, 0, 0] },

        upperarm_l: { euler: [0.45, -0.2, 0.35] },
        lowerarm_l: { euler: [-0.85, 0, 0] },

        thigh_l: { euler: [-0.55 * lunge - 0.15, 0, 0.08] },
        calf_l: { euler: [0.85 * lunge + 0.2, 0, 0] },
        foot_l: { euler: [-0.25 * lunge, 0, 0] },

        thigh_r: { euler: [0.65 * lunge - 0.05, 0, -0.08] },
        calf_r: { euler: [0.45 * lunge + 0.18, 0, 0] },
        foot_r: { euler: [-0.35 * lunge, 0, 0] },
      };
    },
  );

  return {
    name: 'SK_DojoMannequin (Procedural)',
    rootObject: rootGroup,
    skinnedMeshes: [skinnedMesh],
    primaryMesh: skinnedMesh,
    skeleton: dojoSkeleton,
    clips: [idleClip, walkClip, runClip, attackClip],
  };
}
