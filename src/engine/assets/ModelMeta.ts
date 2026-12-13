import type { DojoSkeleton } from '../anim/Skeleton';
import type { LFPStyleSettings } from '../render/LFPStyleSettings';

export interface ModelSocketDef {
  id: string;
  name: string;
  boneName: string;
  position: [number, number, number];
  rotationEulerDeg: [number, number, number];
  scale: [number, number, number];
}

export interface ModelIKLegChain {
  upper: string;
  mid: string;
  end: string;
  /** Optional forefoot / ball bone for pivot-around-ball Foot Locking (e.g. ball_l / ball_r) */
  toe?: string;
}

export interface ModelIKConfig {
  enabled: boolean;
  soleHeight: number;
  leftLeg: ModelIKLegChain;
  rightLeg: ModelIKLegChain;
}

export interface DojoModelMeta {
  version: number;
  name: string;
  rootBone: string;
  pelvisBone: string;
  ik: ModelIKConfig;
  sockets: ModelSocketDef[];
  lfpStyleOverride?: Partial<LFPStyleSettings>;
  materialSlots?: Record<string, string>;
  clothAsset?: string;
}

function findBoneNameByCandidates(
  skeleton: DojoSkeleton,
  candidates: string[],
): string {
  for (const c of candidates) {
    if (skeleton.findBoneIndex(c) >= 0) return c;
  }
  for (const b of skeleton.bones) {
    const low = b.name.toLowerCase();
    if (candidates.some((c) => low === c || low.endsWith(c))) {
      return b.name;
    }
  }
  return '';
}

export function createDefaultModelMeta(
  name: string,
  skeleton: DojoSkeleton,
): DojoModelMeta {
  const rootBone =
    skeleton.bones[skeleton.rootBoneIndex]?.name ??
    findBoneNameByCandidates(skeleton, ['root']) ??
    'root';
  const pelvisBone =
    skeleton.bones[skeleton.pelvisBoneIndex]?.name ??
    findBoneNameByCandidates(skeleton, ['pelvis', 'hips']) ??
    'pelvis';

  const leftLeg: ModelIKLegChain = {
    upper: findBoneNameByCandidates(skeleton, ['thigh_l', 'upleg_l', 'leftupleg']),
    mid: findBoneNameByCandidates(skeleton, ['calf_l', 'leg_l', 'leftleg']),
    end: findBoneNameByCandidates(skeleton, ['foot_l', 'ankle_l', 'leftfoot']),
    toe: findBoneNameByCandidates(skeleton, ['ball_l', 'toe_l', 'lefttoebase']),
  };

  const rightLeg: ModelIKLegChain = {
    upper: findBoneNameByCandidates(skeleton, ['thigh_r', 'upleg_r', 'rightupleg']),
    mid: findBoneNameByCandidates(skeleton, ['calf_r', 'leg_r', 'rightleg']),
    end: findBoneNameByCandidates(skeleton, ['foot_r', 'ankle_r', 'rightfoot']),
    toe: findBoneNameByCandidates(skeleton, ['ball_r', 'toe_r', 'righttoebase']),
  };

  const handR = findBoneNameByCandidates(skeleton, ['hand_r', 'righthand']);
  const sockets: ModelSocketDef[] = [];
  if (handR) {
    sockets.push({
      id: 'sock_weapon_r',
      name: 'weapon_r',
      boneName: handR,
      position: [0, 0, 0.08],
      rotationEulerDeg: [0, 0, 0],
      scale: [1, 1, 1],
    });
  }

  return {
    version: 1,
    name,
    rootBone,
    pelvisBone,
    ik: {
      enabled: Boolean(leftLeg.upper && leftLeg.mid && leftLeg.end && rightLeg.upper && rightLeg.mid && rightLeg.end),
      soleHeight: 0.075,
      leftLeg,
      rightLeg,
    },
    sockets,
  };
}

export function normalizeModelMeta(
  raw: Partial<DojoModelMeta>,
  fallbackName: string,
  skeleton: DojoSkeleton,
): DojoModelMeta {
  const defaults = createDefaultModelMeta(fallbackName, skeleton);
  return {
    ...raw, // Editing a slot must not drop unrelated sidecar fields.
    version: raw.version ?? 1,
    name: raw.name ?? defaults.name,
    rootBone: raw.rootBone ?? defaults.rootBone,
    pelvisBone: raw.pelvisBone ?? defaults.pelvisBone,
    ik: {
      enabled: raw.ik?.enabled ?? defaults.ik.enabled,
      soleHeight: raw.ik?.soleHeight ?? defaults.ik.soleHeight,
      leftLeg: {
        upper: raw.ik?.leftLeg?.upper ?? defaults.ik.leftLeg.upper,
        mid: raw.ik?.leftLeg?.mid ?? defaults.ik.leftLeg.mid,
        end: raw.ik?.leftLeg?.end ?? defaults.ik.leftLeg.end,
        toe: raw.ik?.leftLeg?.toe ?? defaults.ik.leftLeg.toe,
      },
      rightLeg: {
        upper: raw.ik?.rightLeg?.upper ?? defaults.ik.rightLeg.upper,
        mid: raw.ik?.rightLeg?.mid ?? defaults.ik.rightLeg.mid,
        end: raw.ik?.rightLeg?.end ?? defaults.ik.rightLeg.end,
        toe: raw.ik?.rightLeg?.toe ?? defaults.ik.rightLeg.toe,
      },
    },
    sockets: Array.isArray(raw.sockets) ? raw.sockets : defaults.sockets,
    lfpStyleOverride: raw.lfpStyleOverride,
    materialSlots: raw.materialSlots,
    clothAsset: raw.clothAsset,
  };
}
