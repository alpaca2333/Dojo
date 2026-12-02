import { DojoSkeleton } from './Skeleton';
import { Pose } from './Pose';
import { DojoAnimClip } from './AnimClip';

export type AnimGraphMode = 'locomotion' | 'motion_matching' | 'manual_clip';

export interface EvaluatedClipSampleInfo {
  clip: DojoAnimClip;
  prevTime: number;
  currTime: number;
  weight: number;
}

interface ActionMontageState {
  clip: DojoAnimClip;
  prevTime: number;
  currTime: number;
  blendIn: number;
  blendOut: number;
}

/**
 * Explicit Pose-based Animation Evaluator:
 * Supports phase-synced 1D Locomotion BlendSpace (Idle -> Walk -> Run),
 * Action Montage one-shot overrides with smooth blend-in/out, and Manual Clip Preview.
 */
export class AnimPlayer {
  public readonly skeleton: DojoSkeleton;
  public readonly clips = new Map<string, DojoAnimClip>();

  public mode: AnimGraphMode = 'locomotion';
  public extractRootMotion = true;
  public lockInPlaceWhenNoExtract = false;

  // Locomotion BlendSpace parameter [0 = Idle, 0.5 = Walk, 1.0 = Run]
  public locomotionParam = 0;
  private locomotionPhase = 0;
  private idleTime = 0;

  // Manual preview state
  public manualClipName = '';
  public manualTime = 0;
  private manualPrevTime = 0;
  private manualOverrideClip: DojoAnimClip | null = null;
  public showBindPose = false;

  // Active one-shot montage (e.g., Root-Motion attack / dash)
  private montage: ActionMontageState | null = null;

  /** Primary clip evaluation info from the latest `update()` call (drives AnimNotifyRunner) */
  public lastEvaluatedSample: EvaluatedClipSampleInfo | null = null;

  // Scratch Pose buffers (zero per-frame heap allocation)
  private readonly poseA: Pose;
  private readonly poseB: Pose;
  private readonly poseLocomotion: Pose;
  private readonly poseMontage: Pose;

  // Conventional locomotion clip bindings
  public idleClipName = '';
  public walkClipName = '';
  public runClipName = '';
  public attackClipName = '';

  constructor(skeleton: DojoSkeleton, initialClips: DojoAnimClip[] = []) {
    this.skeleton = skeleton;
    const n = skeleton.boneCount;
    this.poseA = new Pose(n);
    this.poseB = new Pose(n);
    this.poseLocomotion = new Pose(n);
    this.poseMontage = new Pose(n);

    for (const clip of initialClips) {
      this.addClip(clip);
    }
    this.autoBindStandardClips();
  }

  public addClip(clip: DojoAnimClip): void {
    this.clips.set(clip.name, clip);
    if (!this.manualClipName) {
      this.manualClipName = clip.name;
    }
  }

  public autoBindStandardClips(): void {
    const names = Array.from(this.clips.keys());
    const findMatch = (keywords: string[]) =>
      names.find((n) =>
        keywords.some((kw) => n.toLowerCase().includes(kw)),
      ) ?? '';

    this.idleClipName = findMatch(['idle', 'stand']) || names[0] || '';
    this.walkClipName = findMatch(['walk', 'jog']) || this.idleClipName;
    this.runClipName = findMatch(['run', 'sprint']) || this.walkClipName;
    this.attackClipName = findMatch(['attack', 'slash', 'dash', 'combo']);
  }

  public triggerMontage(
    clipName: string,
    blendIn?: number,
    blendOut?: number,
  ): boolean {
    const clip = this.clips.get(clipName);
    if (!clip) return false;
    this.montage = {
      clip,
      prevTime: 0,
      currTime: 0,
      blendIn: blendIn ?? clip.defaultBlendIn,
      blendOut: blendOut ?? clip.defaultBlendOut,
    };
    return true;
  }

  public setManualOverrideClip(clip: DojoAnimClip | null): void {
    this.manualOverrideClip = clip;
    this.showBindPose = false;
    if (clip) {
      this.manualClipName = clip.name;
      this.manualTime = 0;
      this.manualPrevTime = 0;
    }
  }

  public getActiveManualClip(): DojoAnimClip | null {
    if (this.showBindPose) return null;
    if (this.manualOverrideClip) return this.manualOverrideClip;
    return (
      this.clips.get(this.manualClipName) ??
      this.clips.values().next().value ??
      null
    );
  }

  public isMontagePlaying(): boolean {
    return this.montage !== null;
  }

  public getActiveSummary(): {
    activeLabel: string;
    normalizedTime: number;
    duration: number;
    currentTime: number;
  } {
    if (this.showBindPose) {
      return {
        activeLabel: 'Bind Pose (T/A-Pose)',
        normalizedTime: 0,
        duration: 1,
        currentTime: 0,
      };
    }
    if (this.mode === 'manual_clip') {
      const clip = this.getActiveManualClip();
      const dur = clip?.duration ?? 1;
      return {
        activeLabel: `Preview: ${clip?.name ?? this.manualClipName}`,
        normalizedTime: dur > 0 ? this.manualTime / dur : 0,
        duration: dur,
        currentTime: this.manualTime,
      };
    }
    if (this.montage) {
      const dur = this.montage.clip.duration;
      return {
        activeLabel: `Montage: ${this.montage.clip.name}`,
        normalizedTime: dur > 0 ? this.montage.currTime / dur : 0,
        duration: dur,
        currentTime: this.montage.currTime,
      };
    }
    return {
      activeLabel: `BlendSpace1D (${this.locomotionParam.toFixed(2)})`,
      normalizedTime: this.locomotionPhase,
      duration: 1,
      currentTime: this.locomotionPhase,
    };
  }

  public seekManualClip(time: number): void {
    const clip = this.getActiveManualClip();
    if (!clip) return;
    const clamped = Math.max(0, Math.min(clip.duration, time));
    this.manualPrevTime = clamped;
    this.manualTime = clamped;
  }

  /**
   * Evaluates animation graph for dt seconds and writes LocalPose + RootMotionDelta into outPose.
   */
  public update(dt: number, outPose: Pose): void {
    this.lastEvaluatedSample = null;

    if (this.showBindPose) {
      outPose.resetToBindPose(this.skeleton);
      return;
    }

    if (this.mode === 'manual_clip') {
      const clip = this.getActiveManualClip();
      if (!clip) {
        outPose.resetToBindPose(this.skeleton);
        return;
      }
      this.manualPrevTime = this.manualTime;
      if (dt > 0) {
        this.manualTime += dt;
        if (clip.loop) {
          this.manualTime = this.manualTime % clip.duration;
        } else {
          this.manualTime = Math.min(this.manualTime, clip.duration);
        }
      }
      clip.sample(
        this.skeleton,
        this.manualPrevTime,
        this.manualTime,
        this.extractRootMotion,
        outPose,
      );
      this.lastEvaluatedSample = {
        clip,
        prevTime: this.manualPrevTime,
        currTime: this.manualTime,
        weight: 1.0,
      };
      if (!this.extractRootMotion && this.lockInPlaceWhenNoExtract) {
        const rootIdx = this.skeleton.rootBoneIndex;
        outPose.setLocalPos(rootIdx, this.skeleton.bones[rootIdx].bindPos);
      }
      return;
    }

    if (this.clips.size === 0) {
      outPose.resetToBindPose(this.skeleton);
      return;
    }

    // 1) Evaluate 1D Phase-Synced Locomotion BlendSpace (Idle <-> Walk <-> Run)
    this.evaluateLocomotionBlendSpace(dt, this.poseLocomotion);

    // 2) Evaluate optional Montage Slot and blend in Pose space
    if (this.montage) {
      const m = this.montage;
      m.prevTime = m.currTime;
      m.currTime = Math.min(m.clip.duration, m.currTime + dt);

      m.clip.sample(
        this.skeleton,
        m.prevTime,
        m.currTime,
        this.extractRootMotion,
        this.poseMontage,
      );

      let weight = 1.0;
      if (m.blendIn > 0 && m.currTime < m.blendIn) {
        weight = m.currTime / m.blendIn;
      } else if (m.blendOut > 0 && m.currTime > m.clip.duration - m.blendOut) {
        weight = Math.max(0, (m.clip.duration - m.currTime) / m.blendOut);
      }
      // Smoothstep easing for cleaner inertial feel
      weight = weight * weight * (3 - 2 * weight);

      Pose.blend(outPose, this.poseLocomotion, this.poseMontage, weight);
      this.lastEvaluatedSample = {
        clip: m.clip,
        prevTime: m.prevTime,
        currTime: m.currTime,
        weight,
      };

      if (m.currTime >= m.clip.duration - 1e-4) {
        this.montage = null;
      }
    } else {
      outPose.copyFrom(this.poseLocomotion);
    }

    if (!this.extractRootMotion && this.lockInPlaceWhenNoExtract) {
      const rootIdx = this.skeleton.rootBoneIndex;
      outPose.setLocalPos(rootIdx, this.skeleton.bones[rootIdx].bindPos);
    }
  }

  private evaluateLocomotionBlendSpace(dt: number, outPose: Pose): void {
    const idle = this.clips.get(this.idleClipName);
    const walk = this.clips.get(this.walkClipName) ?? idle;
    const run = this.clips.get(this.runClipName) ?? walk;

    if (!idle || !walk || !run) {
      outPose.resetToBindPose(this.skeleton);
      return;
    }

    const p = Math.max(0, Math.min(1, this.locomotionParam));

    // Advance Idle clock independently
    const prevIdle = this.idleTime;
    this.idleTime = (this.idleTime + dt) % idle.duration;

    if (p <= 0.001) {
      idle.sample(
        this.skeleton,
        prevIdle,
        this.idleTime,
        this.extractRootMotion,
        outPose,
      );
      return;
    }

    // Phase-synchronized normalized gait cycle [0, 1) (UE Sync Group equivalent)
    const prevPhase = this.locomotionPhase;
    if (p <= 0.5) {
      const alpha = p / 0.5;
      // Blend Idle -> Walk
      const effDuration = walk.duration;
      this.locomotionPhase = (prevPhase + dt / effDuration) % 1.0;

      idle.sample(
        this.skeleton,
        prevIdle,
        this.idleTime,
        this.extractRootMotion,
        this.poseA,
      );
      walk.sample(
        this.skeleton,
        prevPhase * walk.duration,
        this.locomotionPhase * walk.duration,
        this.extractRootMotion,
        this.poseB,
      );
      Pose.blend(outPose, this.poseA, this.poseB, alpha);
    } else {
      const alpha = (p - 0.5) / 0.5;
      // Blend Walk -> Run with synchronized footfall phase!
      const blendedFreq =
        (1 - alpha) * (1 / walk.duration) + alpha * (1 / run.duration);
      this.locomotionPhase = (prevPhase + dt * blendedFreq) % 1.0;

      walk.sample(
        this.skeleton,
        prevPhase * walk.duration,
        this.locomotionPhase * walk.duration,
        this.extractRootMotion,
        this.poseA,
      );
      run.sample(
        this.skeleton,
        prevPhase * run.duration,
        this.locomotionPhase * run.duration,
        this.extractRootMotion,
        this.poseB,
      );
      Pose.blend(outPose, this.poseA, this.poseB, alpha);
    }
  }
}
