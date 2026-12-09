export type ConsoleLevel = 'verbose' | 'info' | 'warn' | 'error';

export const CONSOLE_CATEGORY_LABELS = {
  engine: 'Engine',
  wasm: 'WASM',
  assets: 'Assets',
  scene: 'Scene',
  pie: 'PIE',
  'script-load': 'Script Load',
  'script-runtime': 'Script Runtime',
} as const;

export type ConsoleCategory = keyof typeof CONSOLE_CATEGORY_LABELS;

type ConsoleContext = {
  code?: string;
  assetPath?: string;
  requestUrl?: string;
  scriptPath?: string;
  line?: number;
  column?: number;
  entityId?: string;
  stack?: string;
};

export interface ConsoleEntry extends ConsoleContext {
  id: number;
  ts: number;
  level: ConsoleLevel;
  category: ConsoleCategory;
  source: string;
  message: string;
}

export function describeConsoleError(reason: unknown): { message: string; stack?: string } {
  return reason instanceof Error
    ? { message: reason.message, stack: reason.stack }
    : { message: String(reason) };
}

const MAX_CONSOLE_ENTRIES = 2000;

class DojoConsoleStore {
  private entries: ConsoleEntry[] = [];
  private nextId = 1;
  private errorCount = 0;
  private verboseEnabled = false;
  private listeners = new Set<() => void>();
  private snapshot: readonly ConsoleEntry[] = [];

  public log(
    level: Exclude<ConsoleLevel, 'verbose'>,
    category: ConsoleCategory,
    source: string,
    message: string,
    meta?: ConsoleContext,
  ): ConsoleEntry;
  public log(
    level: ConsoleLevel,
    category: ConsoleCategory,
    source: string,
    message: string,
    meta?: ConsoleContext,
  ): ConsoleEntry | undefined;
  public log(
    level: ConsoleLevel,
    category: ConsoleCategory,
    source: string,
    message: string,
    meta?: ConsoleContext,
  ): ConsoleEntry | undefined {
    // Drop disabled verbose output before allocating entries or notifying the UI.
    if (level === 'verbose' && !this.verboseEnabled) return;
    const entry: ConsoleEntry = {
      ...meta, id: this.nextId++, ts: Date.now(), level, category, source, message,
    };
    this.entries.push(entry);
    if (level === 'error') this.errorCount++;
    if (this.entries.length > MAX_CONSOLE_ENTRIES) {
      const [evicted] = this.entries.splice(0, 1);
      if (evicted.level === 'error') this.errorCount--;
    }
    this.snapshot = this.entries.slice();
    this.notify();
    // Also visible in DevTools when the editor Console is closed or not mounted.
    if (typeof window !== 'undefined' && (level === 'warn' || level === 'error')) {
      console[level](`[Dojo][${category}][${source}] ${message}`, meta ?? {});
    }
    return entry;
  }

  public verbose(category: ConsoleCategory, source: string, message: string, meta?: ConsoleContext): ConsoleEntry | undefined {
    return this.log('verbose', category, source, message, meta);
  }

  public isVerboseEnabled = (): boolean => this.verboseEnabled;

  public setVerboseEnabled(enabled: boolean): void {
    if (enabled === this.verboseEnabled) return;
    this.verboseEnabled = enabled;
    this.notify();
  }

  public info(category: ConsoleCategory, source: string, message: string, meta?: ConsoleContext): ConsoleEntry {
    return this.log('info', category, source, message, meta);
  }

  public warn(category: ConsoleCategory, source: string, message: string, meta?: ConsoleContext): ConsoleEntry {
    return this.log('warn', category, source, message, meta);
  }

  public error(category: ConsoleCategory, source: string, message: string, meta?: ConsoleContext): ConsoleEntry {
    return this.log('error', category, source, message, meta);
  }

  public clear(): void {
    if (this.entries.length === 0) return;
    this.entries = [];
    this.errorCount = 0;
    this.snapshot = [];
    this.notify();
  }

  public getEntries(): readonly ConsoleEntry[] {
    return this.snapshot;
  }

  public getRecent(limit = 100): ConsoleEntry[] {
    if (this.entries.length <= limit) return this.entries.slice();
    return this.entries.slice(this.entries.length - limit);
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): readonly ConsoleEntry[] => {
    return this.snapshot;
  };

  public getErrorCount = (): number => this.errorCount;

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore listener errors
      }
    }
  }
}

export const dojoConsole = new DojoConsoleStore();
