export type ScreenMessageSeverity = 'info' | 'warning' | 'error' | 'success';

export interface ScreenMessageOptions {
  /**
   * Optional deduplication/update key (UE-style Key).
   * If a message with the same key already exists, it is updated in-place
   * and its remaining duration is reset.
   */
  key?: string;
  /**
   * Display duration in seconds.
   * `0` or `Infinity` means persistent until manually removed.
   * Default: `4`.
   */
  duration?: number;
  /** Visual severity accent. Default: `'info'`. */
  severity?: ScreenMessageSeverity;
  /** Optional custom CSS color override (e.g. `#fbbf24`). */
  color?: string;
}

export interface ScreenMessageItem {
  readonly id: number;
  readonly key?: string;
  readonly text: string;
  readonly severity: ScreenMessageSeverity;
  readonly color?: string;
  /** Remaining duration in seconds (`Infinity` for persistent messages). */
  readonly remainingTime: number;
}

export const EMPTY_SCREEN_MESSAGES: readonly ScreenMessageItem[] = Object.freeze(
  [],
);

interface MutableScreenMessage {
  id: number;
  key?: string;
  text: string;
  severity: ScreenMessageSeverity;
  color?: string;
  remainingTime: number;
}

/**
 * UE-style On-Screen Message manager (`AddOnScreenDebugMessage` equivalent).
 * Maintains an immutable, structurally-shared snapshot array so React UI only
 * re-renders when messages are added, updated, or expired.
 */
export class ScreenMessageManager {
  private nextId = 1;
  private items: MutableScreenMessage[] = [];
  private snapshot: readonly ScreenMessageItem[] = EMPTY_SCREEN_MESSAGES;

  public add(text: string, options?: ScreenMessageOptions): number {
    const rawDuration = options?.duration ?? 4;
    const remainingTime =
      rawDuration <= 0 || !Number.isFinite(rawDuration)
        ? Infinity
        : rawDuration;
    const severity: ScreenMessageSeverity = options?.severity ?? 'info';
    const key = options?.key;
    const color = options?.color;

    if (key !== undefined) {
      const existingIdx = this.items.findIndex((m) => m.key === key);
      if (existingIdx >= 0) {
        const existing = this.items[existingIdx];
        existing.text = text;
        existing.severity = severity;
        existing.color = color;
        existing.remainingTime = remainingTime;
        this.rebuildSnapshot();
        return existing.id;
      }
    }

    const id = this.nextId++;
    this.items.push({
      id,
      key,
      text,
      severity,
      color,
      remainingTime,
    });
    this.rebuildSnapshot();
    return id;
  }

  public remove(keyOrId: string | number): boolean {
    const idx =
      typeof keyOrId === 'string'
        ? this.items.findIndex((m) => m.key === keyOrId)
        : this.items.findIndex((m) => m.id === keyOrId);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    this.rebuildSnapshot();
    return true;
  }

  public clear(): void {
    if (this.items.length === 0) return;
    this.items = [];
    this.snapshot = EMPTY_SCREEN_MESSAGES;
  }

  /**
   * Advances timed messages by `dt` seconds.
   * Returns `true` if any expired message was removed (snapshot changed).
   */
  public tick(dt: number): boolean {
    if (this.items.length === 0 || dt <= 0) return false;
    let removed = false;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (!Number.isFinite(item.remainingTime)) continue;
      item.remainingTime -= dt;
      if (item.remainingTime <= 0) {
        this.items.splice(i, 1);
        removed = true;
      }
    }
    if (removed) {
      this.rebuildSnapshot();
    }
    return removed;
  }

  public getSnapshot(): readonly ScreenMessageItem[] {
    return this.snapshot;
  }

  private rebuildSnapshot(): void {
    if (this.items.length === 0) {
      this.snapshot = EMPTY_SCREEN_MESSAGES;
      return;
    }
    this.snapshot = Object.freeze(
      this.items.map((m) =>
        Object.freeze({
          id: m.id,
          key: m.key,
          text: m.text,
          severity: m.severity,
          color: m.color,
          remainingTime: m.remainingTime,
        }),
      ),
    );
  }
}
