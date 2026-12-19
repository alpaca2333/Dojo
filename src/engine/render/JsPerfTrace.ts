export interface JsPerfSpanSummary {
  name: string;
  cat: string;
  calls: number;
  totalMs: number;
  meanPerFrameMs: number;
  maxMs: number;
}

export interface JsPerfTraceSummary {
  frames: number;
  elapsedMs: number;
  spans: JsPerfSpanSummary[];
}

export interface JsTraceEvent {
  name: string;
  cat: string;
  ph: 'X';
  ts: number;
  dur: number;
  pid: number;
  tid: number;
}

interface SpanAccum {
  cat: string;
  calls: number;
  totalMs: number;
  maxMs: number;
}

const MAX_JS_TRACE_EVENTS = 120_000;

let active = false;
let startEpochMs = 0;
let accums = new Map<string, SpanAccum>();
let events: JsTraceEvent[] = [];

export function isJsPerfTraceRecording(): boolean {
  return active;
}

export function startJsPerfTrace(): void {
  active = true;
  startEpochMs = typeof performance !== 'undefined' ? performance.now() : 0;
  accums = new Map();
  events = [];
}

/**
 * Drains accumulated raw JS trace events during a long multi-chunk recording while
 * keeping `startEpochMs` and running summary aggregates intact across segments.
 */
export function drainJsPerfTraceEvents(): JsTraceEvent[] {
  if (!active || events.length === 0) return [];
  const drained = events;
  events = [];
  return drained;
}

export function recordJsPerfSpan(
  name: string,
  cat: 'js' | 'react',
  startMs: number,
  durMs: number,
  tid: number = cat === 'react' ? 4 : 3,
): void {
  if (!active) return;
  const safeDur = durMs > 0 ? durMs : 0;
  let acc = accums.get(name);
  if (!acc) {
    acc = { cat, calls: 0, totalMs: 0, maxMs: 0 };
    accums.set(name, acc);
  }
  acc.calls += 1;
  acc.totalMs += safeDur;
  if (safeDur > acc.maxMs) acc.maxMs = safeDur;

  if (events.length < MAX_JS_TRACE_EVENTS) {
    const relStartUs = Math.max(0, Math.round((startMs - startEpochMs) * 1000));
    const durUs = Math.max(1, Math.round(safeDur * 1000));
    events.push({
      name,
      cat,
      ph: 'X',
      ts: relStartUs,
      dur: durUs,
      pid: 1,
      tid,
    });
  }
}

export function onReactProfilerRender(
  id: string,
  phase: 'mount' | 'update' | 'nested-update',
  actualDuration: number,
  _baseDuration: number,
  startTime: number,
): void {
  if (!active) return;
  recordJsPerfSpan(`react:${id} (${phase})`, 'react', startTime, actualDuration, 4);
}

export function stopJsPerfTrace(
  frames: number,
): { summary: JsPerfTraceSummary; traceEvents: JsTraceEvent[] } {
  const elapsedMs =
    active && typeof performance !== 'undefined'
      ? Math.max(0.001, performance.now() - startEpochMs)
      : 0;
  active = false;
  const safeFrames = Math.max(1, frames);
  const spans: JsPerfSpanSummary[] = [];
  for (const [name, acc] of accums.entries()) {
    spans.push({
      name,
      cat: acc.cat,
      calls: acc.calls,
      totalMs: Number(acc.totalMs.toFixed(3)),
      meanPerFrameMs: Number((acc.totalMs / safeFrames).toFixed(4)),
      maxMs: Number(acc.maxMs.toFixed(3)),
    });
  }
  spans.sort((a, b) => b.totalMs - a.totalMs);
  const outEvents = events;
  accums = new Map();
  events = [];
  return {
    summary: {
      frames,
      elapsedMs: Number(elapsedMs.toFixed(1)),
      spans,
    },
    traceEvents: outEvents,
  };
}
