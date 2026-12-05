export type ConsoleLevel = 'info' | 'warn' | 'error';

export interface ConsoleEntry {
  id: number;
  ts: number;
  level: ConsoleLevel;
  source: string;
  message: string;
  scriptPath?: string;
  line?: number;
  column?: number;
  entityId?: string;
  stack?: string;
}

const MAX_CONSOLE_ENTRIES = 2000;

class DojoConsoleStore {
  private entries: ConsoleEntry[] = [];
  private nextId = 1;
  private listeners = new Set<() => void>();
  private snapshot: readonly ConsoleEntry[] = [];

  public log(
    level: ConsoleLevel,
    source: string,
    message: string,
    meta?: {
      scriptPath?: string;
      line?: number;
      column?: number;
      entityId?: string;
      stack?: string;
    },
  ): ConsoleEntry {
    const entry: ConsoleEntry = {
      id: this.nextId++,
      ts: Date.now(),
      level,
      source,
      message,
      scriptPath: meta?.scriptPath,
      line: meta?.line,
      column: meta?.column,
      entityId: meta?.entityId,
      stack: meta?.stack,
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_CONSOLE_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_CONSOLE_ENTRIES);
    }
    this.snapshot = this.entries.slice();
    this.notify();
    return entry;
  }

  public info(
    source: string,
    message: string,
    meta?: Omit<ConsoleEntry, 'id' | 'ts' | 'level' | 'source' | 'message'>,
  ): ConsoleEntry {
    return this.log('info', source, message, meta);
  }

  public warn(
    source: string,
    message: string,
    meta?: Omit<ConsoleEntry, 'id' | 'ts' | 'level' | 'source' | 'message'>,
  ): ConsoleEntry {
    return this.log('warn', source, message, meta);
  }

  public error(
    source: string,
    message: string,
    meta?: Omit<ConsoleEntry, 'id' | 'ts' | 'level' | 'source' | 'message'>,
  ): ConsoleEntry {
    return this.log('error', source, message, meta);
  }

  public clear(): void {
    if (this.entries.length === 0) return;
    this.entries = [];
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
