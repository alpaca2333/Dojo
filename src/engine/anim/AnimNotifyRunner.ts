import { DojoAnimClip } from './AnimClip';
import { DanimNotify, DanimNotifyState } from './DanimFormat';

export interface FiredNotifyLog {
  seq: number;
  id: string;
  type: string;
  label: string;
  time: number;
  wallTimeMs: number;
  payload: Record<string, unknown>;
}

export interface ActiveNotifyStateSnapshot {
  id: string;
  type: string;
  label: string;
  progress: number;
  startTime: number;
  duration: number;
  payload: Record<string, unknown>;
}

export interface AnimNotifyCallbacks {
  onNotify?: (notify: DanimNotify, clip: DojoAnimClip) => void;
  onStateBegin?: (state: DanimNotifyState, clip: DojoAnimClip) => void;
  onStateTick?: (
    state: DanimNotifyState,
    progress: number,
    dt: number,
    clip: DojoAnimClip,
  ) => void;
  onStateEnd?: (
    state: DanimNotifyState,
    interrupted: boolean,
    clip: DojoAnimClip,
  ) => void;
}

interface ActiveStateEntry {
  state: DanimNotifyState;
  clip: DojoAnimClip;
  progress: number;
}

function isTimeInSegment(
  t: number,
  prevTime: number,
  currTime: number,
  includeStart: boolean,
): boolean {
  if (includeStart) {
    return t >= prevTime && t <= currTime;
  }
  return t > prevTime && t <= currTime;
}

/**
 * Runtime scheduler for `.danim` Notify (instant events) and NotifyState (interval windows).
 * Guarantees balanced onBegin -> onTick -> onEnd(interrupted) lifecycle even on seek/interrupt/loop wrap.
 */
export class AnimNotifyRunner {
  private readonly activeStates = new Map<string, ActiveStateEntry>();
  private readonly recentLogs: FiredNotifyLog[] = [];
  private readonly maxLogs = 16;
  private seqCounter = 0;
  private lastClip: DojoAnimClip | null = null;

  public reset(callbacks?: AnimNotifyCallbacks, interrupted = true): void {
    for (const entry of this.activeStates.values()) {
      callbacks?.onStateEnd?.(entry.state, interrupted, entry.clip);
    }
    this.activeStates.clear();
    this.lastClip = null;
  }

  public clearLogs(): void {
    this.recentLogs.length = 0;
  }

  public getRecentLogs(): FiredNotifyLog[] {
    return this.recentLogs.slice();
  }

  public getActiveStates(): ActiveNotifyStateSnapshot[] {
    const out: ActiveNotifyStateSnapshot[] = [];
    for (const entry of this.activeStates.values()) {
      out.push({
        id: entry.state.id,
        type: entry.state.type,
        label: entry.state.label || entry.state.type,
        progress: entry.progress,
        startTime: entry.state.startTime,
        duration: entry.state.duration,
        payload: entry.state.payload,
      });
    }
    return out;
  }

  /**
   * Synchronizes NotifyState intervals when scrubbing while paused (no instant Notify spam).
   */
  public syncForScrub(
    clip: DojoAnimClip | null,
    currTime: number,
    callbacks?: AnimNotifyCallbacks,
  ): void {
    if (!clip || !clip.danimDoc) {
      this.reset(callbacks, true);
      return;
    }
    if (this.lastClip !== clip) {
      this.reset(callbacks, true);
      this.lastClip = clip;
    }
    this.updateStatesAtTime(clip, currTime, 1.0, 0, callbacks);
  }

  /**
   * Advances notify evaluation over [prevTime -> currTime] using the playback clock's loop policy.
   */
  public step(
    clip: DojoAnimClip | null,
    prevTime: number,
    currTime: number,
    weight: number,
    dt: number,
    callbacks?: AnimNotifyCallbacks,
    looping = clip?.loop ?? false,
  ): void {
    if (!clip || !clip.danimDoc) {
      this.reset(callbacks, true);
      return;
    }

    if (this.lastClip && this.lastClip !== clip) {
      this.reset(callbacks, true);
    }
    this.lastClip = clip;

    const doc = clip.danimDoc;
    const wrapped = looping && currTime < prevTime;

    // 1) Fire instant Notifies crossed in [prevTime -> currTime]
    if (dt > 0) {
      const includeStart = prevTime === 0 && currTime > 0;
      for (const n of doc.notifies) {
        if (weight < n.minWeight) continue;
        let hit = false;
        if (wrapped) {
          hit =
            isTimeInSegment(n.time, prevTime, clip.duration, includeStart) ||
            isTimeInSegment(n.time, 0, currTime, true);
        } else if (currTime >= prevTime) {
          hit = isTimeInSegment(n.time, prevTime, currTime, includeStart);
        }

        if (hit) {
          this.seqCounter += 1;
          this.recentLogs.unshift({
            seq: this.seqCounter,
            id: n.id,
            type: n.type,
            label: n.label || n.type,
            time: n.time,
            wallTimeMs: performance.now(),
            payload: n.payload,
          });
          if (this.recentLogs.length > this.maxLogs) {
            this.recentLogs.pop();
          }
          callbacks?.onNotify?.(n, clip);
        }
      }
    }

    // 2) Maintain NotifyState interval lifecycles
    this.updateStatesAtTime(clip, currTime, weight, dt, callbacks);
  }

  private updateStatesAtTime(
    clip: DojoAnimClip,
    currTime: number,
    weight: number,
    dt: number,
    callbacks?: AnimNotifyCallbacks,
  ): void {
    const doc = clip.danimDoc;
    if (!doc) return;

    const nextActiveIds = new Set<string>();

    for (const ns of doc.notifyStates) {
      const endTime = ns.startTime + ns.duration;
      const inRange =
        weight >= ns.minWeight &&
        currTime >= ns.startTime &&
        currTime <= endTime;

      if (!inRange) continue;

      nextActiveIds.add(ns.id);
      const progress =
        ns.duration > 1e-5
          ? Math.max(0, Math.min(1, (currTime - ns.startTime) / ns.duration))
          : 1;

      const existing = this.activeStates.get(ns.id);
      if (!existing) {
        this.activeStates.set(ns.id, { state: ns, clip, progress });
        callbacks?.onStateBegin?.(ns, clip);
      } else {
        existing.state = ns;
        existing.progress = progress;
      }
      if (dt > 0) {
        callbacks?.onStateTick?.(ns, progress, dt, clip);
      }
    }

    // End states that exited their window or were deleted in editor
    for (const [id, entry] of Array.from(this.activeStates.entries())) {
      if (!nextActiveIds.has(id)) {
        this.activeStates.delete(id);
        const endTime = entry.state.startTime + entry.state.duration;
        const naturalEnd = currTime > endTime;
        callbacks?.onStateEnd?.(entry.state, !naturalEnd, entry.clip);
      }
    }
  }
}
