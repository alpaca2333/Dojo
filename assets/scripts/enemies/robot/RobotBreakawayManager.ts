import {
  defineScript,
  type ScriptContext,
  type ScriptDynamicModelMaterialOverride,
  type ScriptEntityApi,
  type ScriptQuat,
  type ScriptVec3,
  type ScriptWorldApi,
  type VfxHandle,
} from 'dojo/script';

export type BreakawayShatterMode = 'collapse' | 'blast';

interface BodyDebrisChunkSpec {
  readonly id: string;
  readonly modelPath: string;
  readonly boneName: string;
  readonly mass: number;
  readonly colliderSize: readonly [number, number, number];
  readonly colliderOffset: readonly [number, number, number];
  readonly restLocalPos: readonly [number, number, number];
  readonly restLocalQuat: readonly [number, number, number, number];
  readonly speedTier: 'heavy' | 'medium' | 'poppy';
}

interface PropColliderSpec {
  readonly mass: number;
  readonly colliderSize: readonly [number, number, number];
  readonly colliderOffset: readonly [number, number, number];
  readonly fallbackBonePos: readonly [number, number, number];
  readonly fallbackBoneQuat: readonly [number, number, number, number];
}

interface ActiveDebrisChunk {
  readonly id: string;
  readonly chunkKey: string;
  readonly entity: ScriptEntityApi;
  readonly baseScale: ScriptVec3;
}

interface ActiveBreakawayTether {
  readonly a: ActiveDebrisChunk;
  readonly b: ActiveDebrisChunk;
  readonly handle: VfxHandle;
  lastPosX: number;
  lastPosY: number;
  lastPosZ: number;
  lastDx: number;
  lastDy: number;
  lastDz: number;
}

const DEBRIS_SHRINK_START_SEC = 2.65;
const DEBRIS_DESPAWN_VFX_SEC = 2.82;
const DEBRIS_TOTAL_LIFETIME_SEC = 3.0;
const TETHER_MAX_AGE_SEC = 0.55;
const TETHER_MAX_DIST_M = 2.3;
const CHUNK_ARC_STOP_SEC = 1.85;
const DEBRIS_DESPAWN_VFX_PATH = 'vfx/RobotEnforcer/VFX_Robot_Debris_Despawn.dvfx.json';
const TETHER_VFX_PATH = 'vfx/RobotEnforcer/VFX_Robot_Breakaway_Tether.dvfx.json';
const DEBRIS_ARC_VFX_PATH = 'vfx/RobotEnforcer/VFX_Robot_Debris_Arc.dvfx.json';
const SNAP_SPARK_VFX_PATH = 'vfx/RobotEnforcer/VFX_Robot_HitSpark.dvfx.json';
const DEG_TO_RAD = Math.PI / 180;

// Derived directly from /data1/Projects/blender-test/robot_enforcer/debris/debris_manifest.json
// (26,036 triangles across 11 bone-local chunks; max round-trip alignment error 3.03e-8 m).
const BODY_DEBRIS_CHUNKS: readonly BodyDebrisChunkSpec[] = [
  {
    id: 'Head',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_Head.glb',
    boneName: 'head',
    mass: 4.5,
    colliderSize: [0.2856, 0.35, 0.2915],
    colliderOffset: [-0.0135, 0.075, 0.0108],
    restLocalPos: [0, 1.55, 0],
    restLocalQuat: [0, 0, 0, 1],
    speedTier: 'poppy',
  },
  {
    id: 'Torso',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_Torso.glb',
    boneName: 'spine_02',
    mass: 14.0,
    colliderSize: [0.504, 0.5252, 0.3338],
    colliderOffset: [0, 0.0326, 0.0232],
    restLocalPos: [0, 1.19, 0],
    restLocalQuat: [0, 0, 0, 1],
    speedTier: 'heavy',
  },
  {
    id: 'Pelvis',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_Pelvis.glb',
    boneName: 'pelvis',
    mass: 10.0,
    colliderSize: [0.3286, 0.3902, 0.1746],
    colliderOffset: [0, 0.1251, 0.0062],
    restLocalPos: [0, 0.91, 0],
    restLocalQuat: [0, 0, 0, 1],
    speedTier: 'heavy',
  },
  {
    id: 'UpperArmL',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_UpperArmL.glb',
    boneName: 'upperarm_l',
    mass: 3.2,
    colliderSize: [0.1904, 0.3616, 0.185],
    colliderOffset: [0.019, 0.1213, 0.0071],
    restLocalPos: [0.25, 1.41, 0],
    restLocalQuat: [-0.97434, -0.15811, -0.15811, 0.02566],
    speedTier: 'medium',
  },
  {
    id: 'UpperArmR',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_UpperArmR.glb',
    boneName: 'upperarm_r',
    mass: 3.2,
    colliderSize: [0.1972, 0.3616, 0.1873],
    colliderOffset: [-0.0224, 0.1213, 0.0083],
    restLocalPos: [-0.25, 1.41, 0],
    restLocalQuat: [-0.97434, 0.15811, 0.15811, 0.02566],
    speedTier: 'medium',
  },
  {
    id: 'ForearmL',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_ForearmL.glb',
    boneName: 'lowerarm_l',
    mass: 2.8,
    colliderSize: [0.1614, 0.3695, 0.1629],
    colliderOffset: [0.0106, 0.1788, -0.0119],
    restLocalPos: [0.33, 1.17, 0],
    restLocalQuat: [0.98086, 0.13388, 0.13388, 0.04556],
    speedTier: 'poppy',
  },
  {
    id: 'ForearmR',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_ForearmR.glb',
    boneName: 'lowerarm_r',
    mass: 2.8,
    colliderSize: [0.1614, 0.3695, 0.1629],
    colliderOffset: [-0.0106, 0.1788, -0.0119],
    restLocalPos: [-0.33, 1.17, 0],
    restLocalQuat: [0.98086, -0.13388, -0.13388, 0.04556],
    speedTier: 'poppy',
  },
  {
    id: 'ThighL',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_ThighL.glb',
    boneName: 'thigh_l',
    mass: 5.5,
    colliderSize: [0.2, 0.5304, 0.1548],
    colliderOffset: [0.0091, 0.193, 0.0009],
    restLocalPos: [0.12, 0.91, 0],
    restLocalQuat: [0.98512, 0.12124, 0.12124, 0.0117],
    speedTier: 'medium',
  },
  {
    id: 'ThighR',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_ThighR.glb',
    boneName: 'thigh_r',
    mass: 5.5,
    colliderSize: [0.2, 0.5304, 0.1548],
    colliderOffset: [-0.0091, 0.193, 0.0009],
    restLocalPos: [-0.12, 0.91, 0],
    restLocalQuat: [0.98512, -0.12124, -0.12124, 0.0117],
    speedTier: 'medium',
  },
  {
    id: 'ShinBootL',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_ShinBootL.glb',
    boneName: 'calf_l',
    mass: 5.0,
    colliderSize: [0.2581, 0.6212, 0.3648],
    colliderOffset: [-0.0055, 0.2512, -0.0724],
    restLocalPos: [0.21, 0.54, 0.02],
    restLocalQuat: [-0.9943, -0.07232, -0.07232, 0.03009],
    speedTier: 'medium',
  },
  {
    id: 'ShinBootR',
    modelPath: 'models/RobotEnforcer/debris/SM_Robot_Debris_ShinBootR.glb',
    boneName: 'calf_r',
    mass: 5.0,
    colliderSize: [0.2581, 0.6212, 0.3648],
    colliderOffset: [0.0055, 0.2512, -0.0724],
    restLocalPos: [-0.21, 0.54, 0.02],
    restLocalQuat: [-0.9943, 0.07232, 0.07232, 0.03009],
    speedTier: 'medium',
  },
];

const PROP_COLLIDER_SPECS: Readonly<Record<string, PropColliderSpec>> = {
  'models/RobotEnforcer/SM_Robot_StunBaton.glb': {
    mass: 2.6,
    colliderSize: [0.1176, 0.2567, 0.664],
    colliderOffset: [0, 0.0278, 0.2732],
    fallbackBonePos: [-0.4, 0.88, 0.06],
    fallbackBoneQuat: [0, 0, 0, 1],
  },
  'models/RobotEnforcer/SM_Robot_PulseRifle.glb': {
    mass: 3.2,
    colliderSize: [0.1528, 0.3244, 0.8555],
    colliderOffset: [0, 0.0382, 0.2023],
    fallbackBonePos: [-0.4, 0.88, 0.06],
    fallbackBoneQuat: [0, 0, 0, 1],
  },
  'models/RobotEnforcer/SM_Robot_OpticPod.glb': {
    mass: 1.6,
    colliderSize: [0.1327, 0.2385, 0.2294],
    colliderOffset: [-0.0663, 0.025, 0.0148],
    fallbackBonePos: [-0.109, 1.67, 0.01],
    fallbackBoneQuat: [0, 0, 0, 1],
  },
  'models/RobotEnforcer/SM_Robot_MolotovCanister.glb': {
    mass: 1.2,
    colliderSize: [0.0998, 0.26, 0.1006],
    colliderOffset: [0, 0, 0.0004],
    fallbackBonePos: [-0.4, 0.88, 0.06],
    fallbackBoneQuat: [0, 0, 0, 1],
  },
  'models/RobotEnforcer/SM_Robot_AmmoPack.glb': {
    mass: 3.4,
    colliderSize: [0.2942, 0.3791, 0.199],
    colliderOffset: [0, 0.0223, 0.0995],
    fallbackBonePos: [0, 1.35, -0.14],
    fallbackBoneQuat: [0, 0, 0, 1],
  },
  'models/RobotEnforcer/SM_Robot_VolatileCore.glb': {
    mass: 3.8,
    colliderSize: [0.382, 0.3898, 0.29],
    colliderOffset: [0, 0.0499, 0.145],
    fallbackBonePos: [0, 1.35, -0.14],
    fallbackBoneQuat: [0, 0, 0, 1],
  },
};

function normalizeAssetPath(raw: string): string {
  let clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (clean.startsWith('assets/')) clean = clean.slice('assets/'.length);
  return clean;
}

class DeterministicPrng {
  private state: number;

  constructor(seed: number) {
    this.state = (seed >>> 0) || 1337;
  }

  public next(): number {
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return this.state / 4294967296;
  }

  public range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }
}

function quatNormalize(q: ScriptQuat): ScriptQuat {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  if (len <= 1e-6) return { x: 0, y: 0, z: 0, w: 1 };
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
}

function quatMultiply(a: ScriptQuat, b: ScriptQuat): ScriptQuat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

function quatRotateVec3(q: ScriptQuat, v: ScriptVec3): ScriptVec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

function eulerXYZDegToQuat(deg: readonly [number, number, number]): ScriptQuat {
  const hx = deg[0] * DEG_TO_RAD * 0.5;
  const hy = deg[1] * DEG_TO_RAD * 0.5;
  const hz = deg[2] * DEG_TO_RAD * 0.5;
  const sx = Math.sin(hx);
  const cx = Math.cos(hx);
  const sy = Math.sin(hy);
  const cy = Math.cos(hy);
  const sz = Math.sin(hz);
  const cz = Math.cos(hz);
  return quatNormalize({
    x: sx * cy * cz + cx * sy * sz,
    y: cx * sy * cz - sx * cy * sz,
    z: cx * cy * sz + sx * sy * cz,
    w: cx * cy * cz - sx * sy * sz,
  });
}

function toVec3Tuple(raw: unknown, fallback: readonly [number, number, number]): [number, number, number] {
  if (!Array.isArray(raw) || raw.length < 3) return [fallback[0], fallback[1], fallback[2]];
  return [Number(raw[0]) || 0, Number(raw[1]) || 0, Number(raw[2]) || 0];
}

function readMaterialOverrides(entity: ScriptEntityApi): ScriptDynamicModelMaterialOverride[] {
  const modelComp = entity.getComponents('modelMesh').find((c) => c.enabled !== false);
  const rawList = modelComp?.props?.materialOverrides;
  if (!Array.isArray(rawList)) return [];
  const out: ScriptDynamicModelMaterialOverride[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i] as { slot?: unknown; material?: unknown } | null;
    if (!entry || typeof entry.slot !== 'string' || typeof entry.material !== 'string') continue;
    const mat = normalizeAssetPath(entry.material);
    if (entry.slot.trim() && mat) {
      out.push({ slot: entry.slot.trim(), material: mat });
    }
  }
  return out;
}

interface AttachedPropSpec {
  readonly modelPath: string;
  readonly boneName: string;
  readonly offset: readonly [number, number, number];
  readonly rotationDeg: readonly [number, number, number];
  readonly scale: ScriptVec3;
  readonly materialOverrides: ScriptDynamicModelMaterialOverride[];
}

function discoverAttachedProps(world: ScriptWorldApi, parentEntity: ScriptEntityApi): AttachedPropSpec[] {
  const all = world.getEntities();
  const out: AttachedPropSpec[] = [];
  for (let i = 0; i < all.length; i++) {
    const child = all[i];
    if (child.parentId !== parentEntity.id || !child.enabled) continue;
    const modelComp = child.getComponents('modelMesh').find((c) => c.enabled !== false);
    if (!modelComp) continue;
    const rawAsset =
      modelComp.props?.asset ??
      modelComp.props?.modelPath ??
      modelComp.props?.path ??
      modelComp.props?.model;
    if (typeof rawAsset !== 'string') continue;
    const modelPath = normalizeAssetPath(rawAsset);
    if (!modelPath) continue;
    const attachComp = child.getComponents('boneAttach').find((c) => c.enabled !== false);
    const boneName =
      typeof attachComp?.props?.boneName === 'string' && attachComp.props.boneName.trim()
        ? attachComp.props.boneName.trim()
        : 'weapon_r';
    const offset = toVec3Tuple(attachComp?.props?.offset, [0, 0, 0]);
    const rotationDeg = toVec3Tuple(
      attachComp?.props?.rotationDeg ?? attachComp?.props?.rotation,
      [0, 0, 0],
    );
    out.push({
      modelPath,
      boneName,
      offset,
      rotationDeg,
      scale: child.transform.scale,
      materialOverrides: readMaterialOverrides(child),
    });
  }
  return out;
}

function computeRestFallbackPose(
  rootPos: ScriptVec3,
  rootQuat: ScriptQuat,
  localPos: readonly [number, number, number],
  localQuat: readonly [number, number, number, number],
  attachOffset: readonly [number, number, number],
  attachRotDeg: readonly [number, number, number],
): { position: ScriptVec3; rotation: ScriptQuat } {
  const lq = quatNormalize({
    x: localQuat[0],
    y: localQuat[1],
    z: localQuat[2],
    w: localQuat[3],
  });
  const worldBoneRot = quatNormalize(quatMultiply(rootQuat, lq));
  const rootOff = quatRotateVec3(rootQuat, { x: localPos[0], y: localPos[1], z: localPos[2] });
  const boneOff = quatRotateVec3(worldBoneRot, {
    x: attachOffset[0],
    y: attachOffset[1],
    z: attachOffset[2],
  });
  return {
    position: {
      x: rootPos.x + rootOff.x + boneOff.x,
      y: rootPos.y + rootOff.y + boneOff.y,
      z: rootPos.z + rootOff.z + boneOff.z,
    },
    rotation: quatNormalize(quatMultiply(worldBoneRot, eulerXYZDegToQuat(attachRotDeg))),
  };
}

/**
 * Per-entity PIE-isolated manager for 3D rigid-body robot breakaway debris.
 * Spawns 11 bone-local chassis pieces + equipped props with exact variant materials,
 * simulates full 3D Rapier physics for 3 seconds (shrink-out + spark puffs at 2.65–3.00s),
 * then destroys every dynamic body cleanly.
 */
export class RobotBreakawayManager {
  private activeChunks: ActiveDebrisChunk[] = [];
  private activeTethers: ActiveBreakawayTether[] = [];
  private activeChunkArcs: VfxHandle[] = [];
  private age = 0;
  private despawnVfxFired = false;
  private chunkArcsStopped = false;
  private accentColor = '#2de2ff';
  private spawnSerial = 0;

  public get activeCount(): number {
    return this.activeChunks.length;
  }

  public preload(world: ScriptWorldApi, entity: ScriptEntityApi): void {
    for (let i = 0; i < BODY_DEBRIS_CHUNKS.length; i++) {
      world.actions.preloadModel(BODY_DEBRIS_CHUNKS[i].modelPath);
    }
    const attached = discoverAttachedProps(world, entity);
    for (let i = 0; i < attached.length; i++) {
      world.actions.preloadModel(attached[i].modelPath);
    }
  }

  public triggerShatter(
    ctx: ScriptContext,
    options: {
      mode: BreakawayShatterMode;
      impactDir?: ScriptVec3;
      accentColor?: string;
      seed: number;
    },
  ): void {
    const { entity, world } = ctx;
    this.destroyAll(world);

    this.age = 0;
    this.despawnVfxFired = false;
    this.chunkArcsStopped = false;
    this.accentColor = options.accentColor || '#2de2ff';
    this.spawnSerial += 1;

    const prng = new DeterministicPrng((options.seed ^ (this.spawnSerial * 7919)) >>> 0);
    const rootPos = entity.transform.position;
    const rootQuat = quatNormalize(entity.transform.quaternion);
    const rootScale = entity.transform.scale;
    const groundFloorMinY = rootPos.y + 0.14;
    const centerPos: ScriptVec3 = { x: rootPos.x, y: rootPos.y + 1.0, z: rootPos.z };
    const robotOverrides = readMaterialOverrides(entity);

    const impDir = options.impactDir ?? { x: 0, y: 0, z: 0 };
    const impLen = Math.hypot(impDir.x, impDir.z);
    const impNx = impLen > 1e-4 ? impDir.x / impLen : 0;
    const impNz = impLen > 1e-4 ? impDir.z / impLen : 0;

    const pushImpulseFor = (
      spawnPos: ScriptVec3,
      tier: 'heavy' | 'medium' | 'poppy',
    ): { velocity: ScriptVec3; angularVelocity: ScriptVec3 } => {
      const dx = spawnPos.x - centerPos.x;
      const dz = spawnPos.z - centerPos.z;
      const dist = Math.hypot(dx, dz);
      const angle = prng.range(0, Math.PI * 2);
      const outX = dist > 0.06 ? dx / dist : Math.cos(angle);
      const outZ = dist > 0.06 ? dz / dist : Math.sin(angle);
      const dirMixX = outX * 0.72 + Math.cos(angle) * 0.28 + impNx * 0.35;
      const dirMixZ = outZ * 0.72 + Math.sin(angle) * 0.28 + impNz * 0.35;
      const mixLen = Math.hypot(dirMixX, dirMixZ) || 1;
      const nx = dirMixX / mixLen;
      const nz = dirMixZ / mixLen;

      let radialSpeed: number;
      let upSpeed: number;
      let spinMax: number;
      if (options.mode === 'blast') {
        radialSpeed = tier === 'heavy' ? prng.range(3.8, 5.8) : prng.range(5.2, 8.8);
        upSpeed = tier === 'heavy' ? prng.range(4.2, 6.2) : prng.range(5.2, 8.6);
        spinMax = tier === 'heavy' ? 11.0 : 18.0;
      } else if (tier === 'heavy') {
        radialSpeed = prng.range(1.4, 2.5);
        upSpeed = prng.range(2.0, 3.1);
        spinMax = 6.5;
      } else if (tier === 'poppy') {
        radialSpeed = prng.range(2.5, 4.3);
        upSpeed = prng.range(3.1, 4.9);
        spinMax = 11.5;
      } else {
        radialSpeed = prng.range(1.9, 3.5);
        upSpeed = prng.range(2.4, 4.0);
        spinMax = 9.0;
      }

      const spin = (): number => (prng.next() < 0.5 ? -1 : 1) * prng.range(spinMax * 0.42, spinMax);
      return {
        velocity: {
          x: nx * radialSpeed,
          y: upSpeed,
          z: nz * radialSpeed,
        },
        angularVelocity: { x: spin(), y: spin(), z: spin() },
      };
    };

    const spawnChunk = (
      chunkKey: string,
      modelPath: string,
      position: ScriptVec3,
      rotation: ScriptQuat,
      scale: ScriptVec3,
      colliderSize: readonly [number, number, number],
      colliderOffset: readonly [number, number, number],
      mass: number,
      tier: 'heavy' | 'medium' | 'poppy',
      materialOverrides: readonly ScriptDynamicModelMaterialOverride[],
    ) => {
      const clampedPos: ScriptVec3 = {
        x: position.x,
        y: Math.max(position.y, groundFloorMinY),
        z: position.z,
      };
      const dynId = `__debris_${entity.id}_${this.spawnSerial}_${chunkKey}`;
      const { velocity, angularVelocity } = pushImpulseFor(clampedPos, tier);
      const spawned = world.actions.spawnDynamicModel({
        id: dynId,
        name: dynId,
        modelPath,
        position: clampedPos,
        rotation,
        scale,
        velocity,
        angularVelocity,
        colliderSize,
        colliderOffset,
        mass,
        friction: 0.72,
        restitution: options.mode === 'blast' ? 0.34 : 0.24,
        linearDamping: 0.14,
        angularDamping: 0.52,
        gravityScale: 1.0,
        worldOnlyCollision: true,
        castShadow: true,
        receiveShadow: true,
        visible: true,
        materialOverrides,
        tags: ['robot_debris', entity.id],
      });
      if (spawned) {
        this.activeChunks.push({
          id: dynId,
          chunkKey,
          entity: spawned,
          baseScale: scale,
        });
      }
    };

    for (let i = 0; i < BODY_DEBRIS_CHUNKS.length; i++) {
      const spec = BODY_DEBRIS_CHUNKS[i];
      const livePose = world.anim.getBoneWorldPose(entity.id, spec.boneName);
      const pose = livePose
        ? { position: livePose.position, rotation: quatNormalize(livePose.rotation) }
        : computeRestFallbackPose(
            rootPos,
            rootQuat,
            spec.restLocalPos,
            spec.restLocalQuat,
            [0, 0, 0],
            [0, 0, 0],
          );
      spawnChunk(
        spec.id,
        spec.modelPath,
        pose.position,
        pose.rotation,
        rootScale,
        spec.colliderSize,
        spec.colliderOffset,
        spec.mass,
        spec.speedTier,
        robotOverrides,
      );
    }

    const props = discoverAttachedProps(world, entity);
    for (let i = 0; i < props.length; i++) {
      const p = props[i];
      const collider = PROP_COLLIDER_SPECS[p.modelPath] ?? {
        mass: 2.5,
        colliderSize: [0.24, 0.24, 0.24] as const,
        colliderOffset: [0, 0, 0] as const,
        fallbackBonePos: [0, 1.15, 0.15] as const,
        fallbackBoneQuat: [0, 0, 0, 1] as const,
      };
      const bonePose = world.anim.getBoneWorldPose(entity.id, p.boneName, p.offset);
      const pose = bonePose
        ? {
            position: bonePose.position,
            rotation: quatNormalize(
              quatMultiply(quatNormalize(bonePose.rotation), eulerXYZDegToQuat(p.rotationDeg)),
            ),
          }
        : computeRestFallbackPose(
            rootPos,
            rootQuat,
            collider.fallbackBonePos,
            collider.fallbackBoneQuat,
            p.offset,
            p.rotationDeg,
          );
      const overrides = p.materialOverrides.length > 0 ? p.materialOverrides : robotOverrides;
      const combinedScale: ScriptVec3 = {
        x: rootScale.x * p.scale.x,
        y: rootScale.y * p.scale.y,
        z: rootScale.z * p.scale.z,
      };
      spawnChunk(
        `Prop_${i}`,
        p.modelPath,
        pose.position,
        pose.rotation,
        combinedScale,
        collider.colliderSize,
        collider.colliderOffset,
        collider.mass,
        'poppy',
        overrides,
      );
    }

    // Bridge separating key chunks with live snapping lightning tethers and attach trailing sparks.
    const byKey = new Map<string, ActiveDebrisChunk>();
    for (let i = 0; i < this.activeChunks.length; i++) {
      byKey.set(this.activeChunks[i].chunkKey, this.activeChunks[i]);
    }
    const tetherPairs: ReadonlyArray<readonly [string, string]> = [
      ['Torso', 'Head'],
      ['Torso', 'Pelvis'],
      ['Torso', 'ForearmR'],
    ];
    for (let i = 0; i < tetherPairs.length; i++) {
      const a = byKey.get(tetherPairs[i][0]);
      const b = byKey.get(tetherPairs[i][1]);
      if (!a || !b) continue;
      const pa = a.entity.transform.position;
      const pb = b.entity.transform.position;
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      const dz = pb.z - pa.z;
      const handle = world.vfx.spawn(TETHER_VFX_PATH, {
        position: [pa.x, pa.y, pa.z],
        loop: true,
        autoDestroy: false,
        scale: 1.0,
        intensity: options.mode === 'blast' ? 1.5 : 1.35,
        seed: (this.spawnSerial * 613 + i * 97) & 0xffff,
        params: {
          accentColor: this.accentColor,
          endOffset: [dx, dy, dz],
        },
      });
      this.activeTethers.push({
        a,
        b,
        handle,
        lastPosX: pa.x,
        lastPosY: pa.y,
        lastPosZ: pa.z,
        lastDx: dx,
        lastDy: dy,
        lastDz: dz,
      });
    }

    const arcHostKeys = ['Torso', 'Head'] as const;
    for (let i = 0; i < arcHostKeys.length; i++) {
      const hostChunk = byKey.get(arcHostKeys[i]);
      if (!hostChunk) continue;
      const p = hostChunk.entity.transform.position;
      const handle = world.vfx.spawn(DEBRIS_ARC_VFX_PATH, {
        position: [p.x, p.y, p.z],
        parentEntityId: hostChunk.id,
        loop: true,
        autoDestroy: false,
        scale: 1.0,
        intensity: options.mode === 'blast' ? 1.4 : 1.2,
        seed: (this.spawnSerial * 881 + i * 173) & 0xffff,
        params: { accentColor: this.accentColor },
      });
      this.activeChunkArcs.push(handle);
    }
  }

  public step(world: ScriptWorldApi, dt: number): void {
    if (this.activeChunks.length === 0 || dt <= 0) return;
    this.age += dt;

    if (this.age >= DEBRIS_TOTAL_LIFETIME_SEC) {
      this.destroyAll(world);
      return;
    }

    for (let i = this.activeTethers.length - 1; i >= 0; i--) {
      const tether = this.activeTethers[i];
      const pa = tether.a.entity.transform.position;
      const pb = tether.b.entity.transform.position;
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      const dz = pb.z - pa.z;
      const dist = Math.hypot(dx, dy, dz);
      if (this.age >= TETHER_MAX_AGE_SEC || dist > TETHER_MAX_DIST_M || dist < 0.04) {
        tether.handle.stop({ graceful: false });
        tether.handle.dispose();
        if (dist >= 0.04) {
          world.vfx.spawn(SNAP_SPARK_VFX_PATH, {
            position: [pa.x + dx * 0.5, pa.y + dy * 0.5, pa.z + dz * 0.5],
            loop: false,
            autoDestroy: true,
            scale: 0.55,
            intensity: 1.15,
            seed: (this.spawnSerial * 409 + i * 71) & 0xffff,
            params: { accentColor: this.accentColor },
          });
        }
        this.activeTethers.splice(i, 1);
      } else {
        if (
          Math.abs(pa.x - tether.lastPosX) > 1e-3 ||
          Math.abs(pa.y - tether.lastPosY) > 1e-3 ||
          Math.abs(pa.z - tether.lastPosZ) > 1e-3
        ) {
          tether.lastPosX = pa.x;
          tether.lastPosY = pa.y;
          tether.lastPosZ = pa.z;
          tether.handle.setPosition(pa.x, pa.y, pa.z);
        }
        if (
          Math.abs(dx - tether.lastDx) > 1e-3 ||
          Math.abs(dy - tether.lastDy) > 1e-3 ||
          Math.abs(dz - tether.lastDz) > 1e-3
        ) {
          tether.lastDx = dx;
          tether.lastDy = dy;
          tether.lastDz = dz;
          tether.handle.setParam('endOffset', [dx, dy, dz]);
        }
      }
    }

    if (this.age >= CHUNK_ARC_STOP_SEC && !this.chunkArcsStopped) {
      this.chunkArcsStopped = true;
      for (let i = 0; i < this.activeChunkArcs.length; i++) {
        this.activeChunkArcs[i].stop({ graceful: true });
      }
    }

    if (this.age >= DEBRIS_DESPAWN_VFX_SEC && !this.despawnVfxFired) {
      this.despawnVfxFired = true;
      let vfxCount = 0;
      for (let i = 0; i < this.activeChunks.length && vfxCount < 5; i++) {
        const c = this.activeChunks[i];
        if (
          c.chunkKey === 'Torso' ||
          c.chunkKey === 'Head' ||
          c.chunkKey === 'Pelvis' ||
          c.chunkKey.startsWith('Prop_') ||
          c.chunkKey === 'ForearmR'
        ) {
          const pos = c.entity.transform.position;
          world.vfx.spawn(DEBRIS_DESPAWN_VFX_PATH, {
            position: [pos.x, pos.y + 0.05, pos.z],
            loop: false,
            autoDestroy: true,
            scale: 0.9,
            intensity: 1.15,
            seed: (this.spawnSerial * 997 + i * 131) & 0xffff,
            params: { accentColor: this.accentColor },
          });
          vfxCount += 1;
        }
      }
    }

    if (this.age >= DEBRIS_SHRINK_START_SEC) {
      const t = Math.min(
        1,
        Math.max(0, (this.age - DEBRIS_SHRINK_START_SEC) / (DEBRIS_TOTAL_LIFETIME_SEC - DEBRIS_SHRINK_START_SEC)),
      );
      const shrink = Math.max(0.001, 1 - t * t);
      for (let i = 0; i < this.activeChunks.length; i++) {
        const c = this.activeChunks[i];
        c.entity.transform.setScale(
          c.baseScale.x * shrink,
          c.baseScale.y * shrink,
          c.baseScale.z * shrink,
        );
      }
    }
  }

  public destroyAll(world: ScriptWorldApi): void {
    for (let i = 0; i < this.activeTethers.length; i++) {
      this.activeTethers[i].handle.stop({ graceful: false });
      this.activeTethers[i].handle.dispose();
    }
    this.activeTethers.length = 0;
    for (let i = 0; i < this.activeChunkArcs.length; i++) {
      this.activeChunkArcs[i].stop({ graceful: false });
      this.activeChunkArcs[i].dispose();
    }
    this.activeChunkArcs.length = 0;
    for (let i = 0; i < this.activeChunks.length; i++) {
      world.actions.destroyDynamicEntity(this.activeChunks[i].id);
    }
    this.activeChunks.length = 0;
    this.age = 0;
    this.despawnVfxFired = false;
    this.chunkArcsStopped = false;
  }
}

export default defineScript({
  displayName: 'Robot Breakaway Helper',
  description: 'Internal rigid-body breakaway debris and lightning VFX helper for RobotEnforcerAI.',
});
