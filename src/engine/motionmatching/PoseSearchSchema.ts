import {
  CompiledFeatureChannel,
  CompiledSchema,
  MotionVec3Like,
  PoseChannelDef,
  PoseSearchSchemaDoc,
  TrajectoryChannelDef,
  generateMotionId,
  parseCssHexColor,
} from './MotionMatchingTypes';

/**
 * Creates a standard UE 5.8-inspired Locomotion PoseSearchSchema preset
 * adapted to Dojo's Y-up (+Z forward, XZ horizontal plane) coordinate system.
 */
export function createDefaultPoseSearchSchema(
  name = 'PSS_Locomotion',
): PoseSearchSchemaDoc {
  const trajChannel: TrajectoryChannelDef = {
    id: generateMotionId('ch'),
    type: 'trajectory',
    label: 'Trajectory',
    weight: 7.0,
    samples: [
      {
        id: generateMotionId('ts'),
        offset: -0.4,
        flags: ['positionXZ'],
        weight: 0.4,
        color: '#ef4444',
      },
      {
        id: generateMotionId('ts'),
        offset: 0.0,
        flags: ['velocityXZ', 'facingXZ'],
        weight: 2.0,
        color: '#2f81f7',
      },
      {
        id: generateMotionId('ts'),
        offset: 0.35,
        flags: ['positionXZ', 'facingXZ'],
        weight: 0.7,
        color: '#4da3ff',
      },
      {
        id: generateMotionId('ts'),
        offset: 0.7,
        flags: ['positionXZ', 'velocityXZ', 'facingXZ'],
        weight: 0.5,
        color: '#7cc4fa',
      },
    ],
  };

  const poseChannel: PoseChannelDef = {
    id: generateMotionId('ch'),
    type: 'pose',
    label: 'Pose',
    weight: 1.0,
    inputQueryPose: 'useContinuingPose',
    useCharacterSpaceVelocities: true,
    sampledBones: [
      {
        id: generateMotionId('pb'),
        boneName: 'foot_l',
        flags: ['position', 'velocity'],
        weight: 1.0,
        normalizationGroup: 'feet',
        color: '#22c55e',
      },
      {
        id: generateMotionId('pb'),
        boneName: 'foot_r',
        flags: ['position', 'velocity'],
        weight: 1.0,
        normalizationGroup: 'feet',
        color: '#22c55e',
      },
      {
        id: generateMotionId('pb'),
        boneName: 'pelvis',
        flags: ['velocity'],
        weight: 0.5,
        normalizationGroup: '',
        color: '#eab308',
      },
    ],
  };

  return {
    version: 1,
    name,
    sampleRate: 30,
    dataPreprocessor: 'normalize',
    channels: [trajChannel, poseChannel],
  };
}

/**
 * Compiles a high-level PoseSearchSchemaDoc into flat atomic feature channels
 * with deterministic offsets, cardinalities, normalization groups, and labels.
 * Analogous to UE 5.8 UPoseSearchSchema::Finalize().
 */
export function compilePoseSearchSchema(
  doc: PoseSearchSchemaDoc,
): CompiledSchema {
  const sampleRate = Math.max(5, Math.min(240, Math.round(doc.sampleRate || 30)));
  const compiled: CompiledFeatureChannel[] = [];
  const boneSet = new Set<string>();
  const trajectoryVelocityChannelIndices: number[] = [];

  let cursor = 0;

  const pushChannel = (
    spec: Omit<CompiledFeatureChannel, 'index' | 'offset'>,
  ) => {
    const idx = compiled.length;
    compiled.push({
      ...spec,
      index: idx,
      offset: cursor,
    });
    if (
      spec.source === 'trajectory' &&
      spec.kind === 'velocity' &&
      !spec.normalize
    ) {
      trajectoryVelocityChannelIndices.push(idx);
    }
    cursor += spec.cardinality;
  };

  for (const ch of doc.channels) {
    if (ch.type === 'trajectory') {
      const parentWeight = Math.max(0, ch.weight);
      for (const s of ch.samples) {
        const w = Math.max(0, s.weight) * parentWeight;
        const colorHex = parseCssHexColor(s.color, 0x2f81f7);
        const offsetTag = `${s.offset >= 0 ? '+' : ''}${s.offset.toFixed(2)}s`;
        const normGroup = s.normalizationGroup?.trim() ?? '';

        const hasPos3D = s.flags.includes('position');
        const hasPosXZ = s.flags.includes('positionXZ');
        if (hasPos3D || hasPosXZ) {
          const stripY = !hasPos3D && hasPosXZ;
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Trajectory',
            label: `Traj Pos${stripY ? '_XZ' : ''} ${offsetTag}`,
            source: 'trajectory',
            kind: 'position',
            cardinality: stripY ? 2 : 3,
            stripY,
            normalize: false,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: s.offset,
            boneName: 'root',
            headingAxis: 'z',
            inputQueryPose: 'useCharacterPose',
            useCharacterSpaceVelocities: false,
            colorHex,
          });
        }

        const hasVel3D = s.flags.includes('velocity');
        const hasVelXZ = s.flags.includes('velocityXZ');
        if (hasVel3D || hasVelXZ) {
          const stripY = !hasVel3D && hasVelXZ;
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Trajectory',
            label: `Traj Vel${stripY ? '_XZ' : ''} ${offsetTag}`,
            source: 'trajectory',
            kind: 'velocity',
            cardinality: stripY ? 2 : 3,
            stripY,
            normalize: false,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: s.offset,
            boneName: 'root',
            headingAxis: 'z',
            inputQueryPose: 'useCharacterPose',
            useCharacterSpaceVelocities: false,
            colorHex,
          });
        }

        if (s.flags.includes('velocityDirXZ')) {
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Trajectory',
            label: `Traj VelDir_XZ ${offsetTag}`,
            source: 'trajectory',
            kind: 'velocity',
            cardinality: 2,
            stripY: true,
            normalize: true,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: s.offset,
            boneName: 'root',
            headingAxis: 'z',
            inputQueryPose: 'useCharacterPose',
            useCharacterSpaceVelocities: false,
            colorHex,
          });
        }

        const hasFace3D = s.flags.includes('facing');
        const hasFaceXZ = s.flags.includes('facingXZ');
        if (hasFace3D || hasFaceXZ) {
          const stripY = !hasFace3D && hasFaceXZ;
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Trajectory',
            label: `Traj Face${stripY ? '_XZ' : ''} ${offsetTag}`,
            source: 'trajectory',
            kind: 'heading',
            cardinality: stripY ? 2 : 3,
            stripY,
            normalize: true,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: s.offset,
            boneName: 'root',
            headingAxis: 'z',
            inputQueryPose: 'useCharacterPose',
            useCharacterSpaceVelocities: false,
            colorHex,
          });
        }
      }
    } else if (ch.type === 'pose') {
      const parentWeight = Math.max(0, ch.weight);
      for (const b of ch.sampledBones) {
        const boneName = b.boneName.trim();
        if (!boneName) continue;
        boneSet.add(boneName);

        const w = Math.max(0, b.weight) * parentWeight;
        const colorHex = parseCssHexColor(b.color, 0x22c55e);
        const normGroup = b.normalizationGroup?.trim() ?? '';

        if (b.flags.includes('position')) {
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Pose',
            label: `Pos ${boneName}`,
            source: 'bone',
            kind: 'position',
            cardinality: 3,
            stripY: false,
            normalize: false,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: 0,
            boneName,
            headingAxis: 'z',
            inputQueryPose: ch.inputQueryPose,
            useCharacterSpaceVelocities: ch.useCharacterSpaceVelocities,
            colorHex,
          });
        }

        if (b.flags.includes('velocity')) {
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Pose',
            label: `Vel ${boneName}`,
            source: 'bone',
            kind: 'velocity',
            cardinality: 3,
            stripY: false,
            normalize: false,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: 0,
            boneName,
            headingAxis: 'z',
            inputQueryPose: ch.inputQueryPose,
            useCharacterSpaceVelocities: ch.useCharacterSpaceVelocities,
            colorHex,
          });
        }

        if (b.flags.includes('rotation')) {
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Pose',
            label: `RotX ${boneName}`,
            source: 'bone',
            kind: 'heading',
            cardinality: 3,
            stripY: false,
            normalize: true,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: 0,
            boneName,
            headingAxis: 'x',
            inputQueryPose: ch.inputQueryPose,
            useCharacterSpaceVelocities: ch.useCharacterSpaceVelocities,
            colorHex,
          });
          pushChannel({
            parentChannelId: ch.id,
            parentLabel: ch.label || 'Pose',
            label: `RotZ ${boneName}`,
            source: 'bone',
            kind: 'heading',
            cardinality: 3,
            stripY: false,
            normalize: true,
            weight: w,
            normalizationGroup: normGroup,
            sampleTimeOffset: 0,
            boneName,
            headingAxis: 'z',
            inputQueryPose: ch.inputQueryPose,
            useCharacterSpaceVelocities: ch.useCharacterSpaceVelocities,
            colorHex,
          });
        }
      }
    }
  }

  return {
    doc,
    sampleRate,
    cardinality: cursor,
    channels: compiled,
    requiredBoneNames: Array.from(boneSet),
    trajectoryVelocityChannelIndices,
  };
}

/**
 * Encodes a 3D vector into a feature vector buffer (with optional XZ projection
 * and normalization / unit-disk clamping matching UE 5.8 FFeatureVectorHelper::EncodeVector
 * & UPoseSearchFeatureChannel_Velocity::bNormalize -> GetClampedToMaxSize(1.f)).
 */
export function encodeFeatureVector3(
  out: Float32Array,
  offset: number,
  v: MotionVec3Like,
  stripY: boolean,
  normalize: boolean | 'clamp_unit',
): void {
  if (stripY) {
    let x = v.x;
    let z = v.z;
    if (normalize === 'clamp_unit') {
      const len = Math.hypot(x, z);
      if (len > 1.0) {
        x /= len;
        z /= len;
      }
    } else if (normalize) {
      const len = Math.hypot(x, z);
      if (len > 1e-5) {
        x /= len;
        z /= len;
      } else {
        x = 0;
        z = 0;
      }
    }
    out[offset] = x;
    out[offset + 1] = z;
  } else {
    let x = v.x;
    let y = v.y;
    let z = v.z;
    if (normalize === 'clamp_unit') {
      const len = Math.hypot(x, y, z);
      if (len > 1.0) {
        x /= len;
        y /= len;
        z /= len;
      }
    } else if (normalize) {
      const len = Math.hypot(x, y, z);
      if (len > 1e-5) {
        x /= len;
        y /= len;
        z /= len;
      } else {
        x = 0;
        y = 0;
        z = 0;
      }
    }
    out[offset] = x;
    out[offset + 1] = y;
    out[offset + 2] = z;
  }
}

export function decodeFeatureVector3<T extends MotionVec3Like>(
  vec: Float32Array,
  offset: number,
  stripY: boolean,
  out: T,
): T {
  if (stripY) {
    out.x = vec[offset];
    out.y = 0;
    out.z = vec[offset + 1];
    return out;
  }
  out.x = vec[offset];
  out.y = vec[offset + 1];
  out.z = vec[offset + 2];
  return out;
}

const _qVel: MotionVec3Like = { x: 0, y: 0, z: 0 };
const _pVel: MotionVec3Like = { x: 0, y: 0, z: 0 };

/**
 * Estimates speed ratio between query and matched pose using trajectory velocity channels.
 * Direct port of UE 5.8 UPoseSearchFeatureChannel_Trajectory::GetEstimatedSpeedRatio().
 */
export function estimateTrajectorySpeedRatio(
  schema: CompiledSchema,
  queryVec: Float32Array,
  poseVec: Float32Array,
  poseOffset = 0,
): number {
  let querySpeedSum = 0;
  let poseSpeedSum = 0;
  for (const chIdx of schema.trajectoryVelocityChannelIndices) {
    const ch = schema.channels[chIdx];
    decodeFeatureVector3(queryVec, ch.offset, ch.stripY, _qVel);
    decodeFeatureVector3(poseVec, poseOffset + ch.offset, ch.stripY, _pVel);
    querySpeedSum += Math.hypot(_qVel.x, _qVel.y, _qVel.z);
    poseSpeedSum += Math.hypot(_pVel.x, _pVel.y, _pVel.z);
  }
  if (poseSpeedSum > 0.15) {
    return querySpeedSum / poseSpeedSum;
  }
  return 1.0;
}
