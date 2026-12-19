import {
  defineScript,
  type ScriptActionSegment,
  type ScriptVec3,
} from 'dojo/script';
import {
  getForwardFromQuat,
  type AbilityConfigRow,
  type AbilityInstance,
  type SkillComponent,
  type SkillNotifySpec,
} from '../../combat/SkillComponent';

export interface JumpSlamAbilityOptions {
  /** Overall playback & leap speed multiplier (1.2 = 20% faster than base 1.836s retiming). */
  speedScale?: number;
  /** Optional dynamic getter (e.g. bound to Inspector `props.jumpSlamSpeedScale`) evaluated on each cast. */
  getSpeedScale?: () => number;
  leapDistance?: number;
  leapStartTime?: number;
  leapDuration?: number;
  leapUseEaseOutCurve?: boolean;
  slamTime?: number;
  offsetForward?: number;
  radius?: number;
  knockbackDistance?: number;
  knockbackDuration?: number;
  impactVfx?: string;
  cameraShakeRow?: string;
  useRootMotion?: boolean;
  playRate?: number;
  blendIn?: number;
  blendOut?: number;
  segments?: readonly ScriptActionSegment[];
}

/**
 * Overall speed multiplier for JumpSlam (`1.2` = +20% faster than base 1.836s retiming -> ~1.53s total).
 * Scales animation `playRate`, `CustomMove` leap duration, and blend times together so takeoff (F25),
 * landing (F67), and fist slam (F68) stay frame-locked at any speed value.
 */
export const DEFAULT_JUMP_SLAM_SPEED_SCALE = 1.2;

const DEFAULT_LEAP_DISTANCE = 4.5;
const DEFAULT_LEAP_START_TIME = 0.278;
const DEFAULT_LEAP_DURATION = 0.503;
const DEFAULT_LEAP_USE_EASE_OUT_CURVE = false;
const DEFAULT_SLAM_TIME = 0.791;
const DEFAULT_OFFSET_FORWARD = 0.55;
const DEFAULT_RADIUS = 3.5;
const DEFAULT_KNOCKBACK_DISTANCE = 2.8;
const DEFAULT_KNOCKBACK_DURATION = 0.18;
const DEFAULT_IMPACT_VFX = 'vfx/SchoolGirl/VFX_Qi_JumpSlam_Impact.dvfx.json';
const DEFAULT_CAMERA_SHAKE = 'JumpSlamImpact';
const DEFAULT_BASE_DAMAGE = 30;
const DEFAULT_DAMAGE_TYPE = 'lightning';
const IMPACT_VFX_REFERENCE_RADIUS = 3.5;

/**
 * Default 5-segment retiming for `SchoolGirl_Skill_JumpSlam.danim` (2.500s source -> 1.836s montage):
 * - F25 takeoff (0.4167s src)   -> 0.278s montage (`leapStartTime`)
 * - F67 landing (1.1167s src)   -> 0.781s montage (`leapStartTime + leapDuration = 0.781s`)
 * - F68 fist slam (1.1333s src) -> 0.791s montage (`slamTime`)
 * `SkillComponent.scheduleMontageNotifies` evaluates `actionStatus.time`, which ticks in montage
 * seconds (`player_anim.rs: ov.time += dt * ov.play_rate`), while `.danim` notifyStates map back
 * to source-clip seconds automatically.
 */
const DEFAULT_JUMPSLAM_SEGMENTS: readonly ScriptActionSegment[] = [
  { startTime: 0.0, endTime: 0.4167, playRate: 1.5 },
  { startTime: 0.4167, endTime: 0.85, playRate: 1.25 },
  { startTime: 0.85, endTime: 1.1333, playRate: 1.7 },
  { startTime: 1.1333, endTime: 1.4833, playRate: 1.2 },
  { startTime: 1.4833, endTime: 2.5, playRate: 1.35 },
];

type ExtraAbilityParams = Record<string, unknown>;

function readNumberParam(
  params: ExtraAbilityParams | undefined,
  key: string,
  fallback: number,
  allowZero = false,
): number {
  const raw = params?.[key];
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (allowZero ? raw >= 0 : raw > 0) return raw;
  }
  return fallback;
}

function readStringParam(
  params: ExtraAbilityParams | undefined,
  key: string,
  fallback: string,
): string {
  const raw = params?.[key];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return fallback;
}

function readBooleanParam(
  params: ExtraAbilityParams | undefined,
  key: string,
  fallback: boolean,
): boolean {
  const raw = params?.[key];
  return typeof raw === 'boolean' ? raw : fallback;
}

function readSegmentsParam(
  params: ExtraAbilityParams | undefined,
  fallback?: readonly ScriptActionSegment[],
): readonly ScriptActionSegment[] | undefined {
  const raw = params?.segments;
  if (!Array.isArray(raw) || raw.length === 0) return fallback;
  const parsed: ScriptActionSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.startTime === 'number' &&
      Number.isFinite(rec.startTime) &&
      typeof rec.endTime === 'number' &&
      Number.isFinite(rec.endTime) &&
      rec.endTime > rec.startTime
    ) {
      const playRate =
        typeof rec.playRate === 'number' && Number.isFinite(rec.playRate) && rec.playRate > 0
          ? rec.playRate
          : 1.0;
      parsed.push({
        startTime: rec.startTime,
        endTime: rec.endTime,
        playRate,
      });
    }
  }
  return parsed.length > 0 ? parsed : fallback;
}

interface ResolvedJumpSlamTuning {
  speedScale: number;
  leapDistance: number;
  leapStartTime: number;
  leapDuration: number;
  leapUseEaseOutCurve: boolean;
  slamTime: number;
  offsetForward: number;
  radius: number;
  knockbackDistance: number;
  knockbackDuration: number;
  impactVfx: string;
  cameraShakeRow: string;
  useRootMotion: boolean;
  playRate: number;
  blendIn: number;
  blendOut: number;
  segments?: readonly ScriptActionSegment[];
}

function resolveSpeedScale(
  rawParams: ExtraAbilityParams | undefined,
  options?: JumpSlamAbilityOptions,
): number {
  const dynamic = options?.getSpeedScale?.();
  const candidate =
    typeof dynamic === 'number' && Number.isFinite(dynamic) && dynamic > 0
      ? dynamic
      : readNumberParam(
          rawParams,
          'speedScale',
          options?.speedScale ?? DEFAULT_JUMP_SLAM_SPEED_SCALE,
        );
  return Math.min(5.0, Math.max(0.1, candidate));
}

function resolveTuning(
  row: AbilityConfigRow,
  options?: JumpSlamAbilityOptions,
): ResolvedJumpSlamTuning {
  const rawParams = row.params as unknown as ExtraAbilityParams | undefined;
  const speedScale = resolveSpeedScale(rawParams, options);
  const impactVfx =
    row.vfx.primaryFx ||
    readStringParam(rawParams, 'impactVfx', options?.impactVfx ?? DEFAULT_IMPACT_VFX);
  const cameraShakeRow =
    row.hitCameraShake ||
    readStringParam(rawParams, 'cameraShakeRow', options?.cameraShakeRow ?? DEFAULT_CAMERA_SHAKE);

  const baseLeapDuration = readNumberParam(
    rawParams,
    'leapDuration',
    options?.leapDuration ?? DEFAULT_LEAP_DURATION,
  );
  const basePlayRate = readNumberParam(rawParams, 'playRate', options?.playRate ?? 1.0);
  const baseBlendIn = readNumberParam(rawParams, 'blendIn', options?.blendIn ?? 0.15, true);
  const baseBlendOut = readNumberParam(rawParams, 'blendOut', options?.blendOut ?? 0.25, true);

  return {
    speedScale,
    leapDistance: readNumberParam(
      rawParams,
      'leapDistance',
      options?.leapDistance ?? DEFAULT_LEAP_DISTANCE,
      true,
    ),
    leapStartTime: readNumberParam(
      rawParams,
      'leapStartTime',
      options?.leapStartTime ?? DEFAULT_LEAP_START_TIME,
      true,
    ),
    leapDuration: baseLeapDuration / speedScale,
    leapUseEaseOutCurve: readBooleanParam(
      rawParams,
      'leapUseEaseOutCurve',
      options?.leapUseEaseOutCurve ?? DEFAULT_LEAP_USE_EASE_OUT_CURVE,
    ),
    slamTime: readNumberParam(
      rawParams,
      'slamTime',
      options?.slamTime ?? DEFAULT_SLAM_TIME,
      true,
    ),
    offsetForward: readNumberParam(
      rawParams,
      'offsetForward',
      options?.offsetForward ?? DEFAULT_OFFSET_FORWARD,
      true,
    ),
    radius: readNumberParam(rawParams, 'radius', options?.radius ?? DEFAULT_RADIUS),
    knockbackDistance: readNumberParam(
      rawParams,
      'knockbackDistance',
      options?.knockbackDistance ?? DEFAULT_KNOCKBACK_DISTANCE,
      true,
    ),
    knockbackDuration: readNumberParam(
      rawParams,
      'knockbackDuration',
      options?.knockbackDuration ?? DEFAULT_KNOCKBACK_DURATION,
      true,
    ),
    impactVfx,
    cameraShakeRow,
    useRootMotion: readBooleanParam(
      rawParams,
      'useRootMotion',
      options?.useRootMotion ?? false,
    ),
    playRate: basePlayRate * speedScale,
    blendIn: baseBlendIn / speedScale,
    blendOut: baseBlendOut / speedScale,
    segments: readSegmentsParam(rawParams, options?.segments ?? DEFAULT_JUMPSLAM_SEGMENTS),
  };
}

/**
 * SchoolGirl EmptyHand JumpSlam Ability (F - Slot3).
 * Leaps forward toward the aim direction and slams the ground with a radial Qi shockwave,
 * dealing AoE damage, outward physics knockback, heavy vertical camera shake, and hitstop.
 */
export function createSchoolGirlJumpSlamAbility(
  options?: JumpSlamAbilityOptions,
): AbilityInstance {
  let activeRow: AbilityConfigRow | null = null;
  let activeTuning: ResolvedJumpSlamTuning | null = null;
  let activeYawRad = 0;
  let impactFired = false;

  const executeSlamImpact = (comp: SkillComponent, row: AbilityConfigRow, tuning: ResolvedJumpSlamTuning) => {
    if (impactFired) return;
    impactFired = true;

    const caster = comp.context.entity;
    const pos = caster.transform.getWorldPosition();
    const fwd = getForwardFromQuat(caster.transform.getWorldQuaternion());
    const fwdLen = Math.hypot(fwd.x, fwd.z);
    const dirX = fwdLen > 1e-4 ? fwd.x / fwdLen : Math.sin(activeYawRad);
    const dirZ = fwdLen > 1e-4 ? fwd.z / fwdLen : Math.cos(activeYawRad);

    const slamCenter: ScriptVec3 = {
      x: pos.x + dirX * tuning.offsetForward,
      y: pos.y,
      z: pos.z + dirZ * tuning.offsetForward,
    };

    if (tuning.impactVfx) {
      const seed =
        (Math.imul(Math.floor(comp.elapsed * 1000) + 1337, 2654435761) ^
          Math.imul(Math.round(slamCenter.x * 100), 1597334677) ^
          Math.imul(Math.round(slamCenter.z * 100), 3812015801)) >>>
          0 &
        0xffff;
      comp.context.world.vfx.spawn(tuning.impactVfx, {
        position: slamCenter,
        rotationDeg: [0, (activeYawRad * 180) / Math.PI, 0],
        loop: false,
        autoDestroy: true,
        scale: Math.max(0.6, tuning.radius / IMPACT_VFX_REFERENCE_RADIUS),
        intensity: 1.0,
        seed,
      });
    }

    // Play the ground-slam shake unconditionally on impact (even on whiff).
    // If QiBurstStrikeAffix is active and enemies are hit, SkillComponent.step() flushes
    // pendingAttackEvents right after this callback so the affix's 1.35x shake cleanly overrides it.
    if (tuning.cameraShakeRow) {
      comp.context.world.playCameraShake(tuning.cameraShakeRow);
    }

    const phys = comp.context.world.physics;
    if (!phys || tuning.radius <= 0) return;

    const queryCenter: ScriptVec3 = {
      x: slamCenter.x,
      y: slamCenter.y + 0.5,
      z: slamCenter.z,
    };
    const hits = phys.overlapSphere(queryCenter, tuning.radius, {
      excludeEntityIds: [caster.id],
      excludeTags: ['ground', 'projectile'],
      includeTriggers: false,
      includeSolid: true,
    });

    const rate = row.damageRates[0] ?? 1;
    const damage = (row.baseDamage > 0 ? row.baseDamage : DEFAULT_BASE_DAMAGE) * rate;
    const damageType = row.damageType || DEFAULT_DAMAGE_TYPE;
    const seen = new Set<string>();
    let anyHit = false;

    for (const hit of hits) {
      if (!hit.entityId || seen.has(hit.entityId)) continue;
      seen.add(hit.entityId);
      const target = comp.context.world.getEntity(hit.entityId);
      if (!target || !target.enabled) continue;

      const targetPos = target.transform.getWorldPosition();
      const dx = targetPos.x - slamCenter.x;
      const dz = targetPos.z - slamCenter.z;
      const horizDist = Math.hypot(dx, dz);
      const outX = horizDist > 1e-4 ? dx / horizDist : dirX;
      const outZ = horizDist > 1e-4 ? dz / horizDist : dirZ;

      const knockbackDisp: ScriptVec3 | undefined =
        tuning.knockbackDistance > 0
          ? {
              x: outX * tuning.knockbackDistance,
              y: 0,
              z: outZ * tuning.knockbackDistance,
            }
          : undefined;

      const impactPoint: ScriptVec3 = hit.point ?? {
        x: targetPos.x,
        y: targetPos.y + 0.8,
        z: targetPos.z,
      };
      const impactNormal: ScriptVec3 = hit.normal ?? {
        x: outX,
        y: 0.35,
        z: outZ,
      };

      const applied = comp.performAttackDamage(
        target,
        impactPoint,
        impactNormal,
        damage,
        damageType,
        'EmptyHand_JumpSlam',
        knockbackDisp,
      );
      if (!applied) continue;
      anyHit = true;

      if (knockbackDisp && target.mobility === 'movable') {
        comp.context.world.actions.applyEntityImpulse(
          target.id,
          knockbackDisp,
          tuning.knockbackDuration,
        );
      }
    }

    if (anyHit && row.hitstopDuration > 0) {
      comp.triggerHitstop(row.hitstopDuration, 0.02);
    }
  };

  return {
    rowName: 'EmptyHand_JumpSlam',
    stateKind: 'Skill',

    onActivate(comp: SkillComponent, row: AbilityConfigRow) {
      const rowAny = row as unknown as Record<string, unknown>;
      const clipPath =
        row.animations[0] ||
        (typeof rowAny.animAsset === 'string' ? rowAny.animAsset : '');
      if (!clipPath) {
        comp.finishActiveAbility(this.rowName);
        return;
      }

      const tuning = resolveTuning(row, options);
      activeRow = row;
      activeTuning = tuning;
      activeYawRad = comp.getAimYawRad();
      impactFired = false;

      comp.playAction({
        clipPath,
        playRate: tuning.playRate,
        blendIn: tuning.blendIn,
        blendOut: tuning.blendOut,
        useRootMotion: tuning.useRootMotion,
        lockMovement: true,
        targetYawRad: activeYawRad,
        turnSpeedDeg: 3000,
        segments: tuning.segments,
        maxDuration: row.params.duration > 0 ? row.params.duration : undefined,
      });

      const notifies: SkillNotifySpec[] = [];
      if (tuning.leapDistance > 0 && tuning.leapDuration > 0) {
        notifies.push({
          kind: 'CustomMove',
          time: tuning.leapStartTime,
          distance: tuning.leapDistance,
          duration: tuning.leapDuration,
          useEaseOutCurve: tuning.leapUseEaseOutCurve,
        });
      }
      notifies.push({
        kind: 'Script',
        time: tuning.slamTime,
        tag: 'JumpSlamImpact',
      });

      comp.scheduleMontageNotifies(notifies, {
        yawRad: activeYawRad,
        onScript: (tag) => {
          if (tag !== 'JumpSlamImpact') return;
          const cfg = activeRow ?? comp.getAbilityConfig(this.rowName);
          if (!cfg) return;
          executeSlamImpact(comp, cfg, activeTuning ?? resolveTuning(cfg, options));
        },
      });
    },

    onHitDetection(comp: SkillComponent) {
      const cfg = activeRow ?? comp.getAbilityConfig(this.rowName);
      if (!cfg) return;
      executeSlamImpact(comp, cfg, activeTuning ?? resolveTuning(cfg, options));
    },

    onCancel() {
      activeRow = null;
      activeTuning = null;
      impactFired = false;
    },

    onActionFinished(comp: SkillComponent) {
      activeRow = null;
      activeTuning = null;
      comp.finishActiveAbility(this.rowName);
    },
  };
}

export default defineScript({
  displayName: 'SchoolGirl EmptyHand JumpSlam Ability',
  description: 'F skill (Jump Slam) leaping Qi ground-slam AoE ability module for SchoolGirl EmptyHand.',
});
