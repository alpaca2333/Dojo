#!/usr/bin/env node
/**
 * Host-side CLI to inspect connected Dojo browser clients (Windows / iPad / macOS)
 * and trigger on-demand Bevy internal flamegraph + WebGPU call captures via Vite's
 * `/__dojo_perf/*` endpoints.
 *
 * Usage:
 *   npm run perf:capture -- --status
 *   npm run perf:capture -- --duration 3000 --device windows
 *   npm run perf:capture -- --duration 3000 --device ipad --port 5173
 */

const args = process.argv.slice(2);
function getFlag(name, fallback = undefined) {
  const idx = args.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  return args[idx + 1] ?? fallback;
}
const hasFlag = (name) => args.includes(`--${name}`);

const host = getFlag('host', '127.0.0.1');
const explicitPort = getFlag('port', process.env.DOJO_VITE_PORT);
const basePath = (getFlag('base', '') || '').replace(/\/$/, '');

async function resolveBaseUrl() {
  if (explicitPort) return `http://${host}:${Number(explicitPort)}${basePath}/__dojo_perf`;
  for (const port of [5174, 5173]) {
    const candidate = `http://${host}:${port}${basePath}/__dojo_perf`;
    try {
      const res = await fetch(`${candidate}/status`);
      if (res.ok) return candidate;
    } catch {
      // try next default dev port
    }
  }
  return `http://${host}:5173${basePath}/__dojo_perf`;
}

const baseUrl = await resolveBaseUrl();

async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${data.error || text.slice(0, 300)}`);
  }
  return data;
}

if (hasFlag('status')) {
  const status = await requestJson(`${baseUrl}/status`);
  console.log(JSON.stringify(status, null, 2));
  process.exit(0);
}

const payload = {
  durationMs: Number(getFlag('duration', '3000')),
  minSpanUs: Number(getFlag('min-span-us', '5')),
  maxEvents: Number(getFlag('max-events', '200000')),
  includeGpu: !hasFlag('no-gpu'),
};
const device = getFlag('device');
const clientId = getFlag('client');
if (device) payload.device = device;
if (clientId) payload.clientId = clientId;

console.log(`Triggering ${payload.durationMs}ms capture on ${baseUrl}/capture ...`);
const res = await requestJson(`${baseUrl}/capture`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});

const cap = res.capture || {};
const t = cap.timings || {};
console.log(`\n=== CAPTURE OK [${res.target?.device || cap.device}] (${res.target?.id || ''}) ===`);
console.log(`Summary file: ${cap.files?.summary}`);
console.log(`Trace file:   ${cap.files?.trace} (${cap.traceEventCount ?? 0} events)`);
if (cap.meta?.canvas) {
  const wb = cap.meta.wasmBuild;
  const wasmTag = wb ? ` | WASM: ${wb.mode}${wb.sizeBytes ? ` (${(wb.sizeBytes / 1048576).toFixed(1)} MB)` : ''}` : '';
  console.log(
    `Viewport:     ${cap.meta.canvas.width}x${cap.meta.canvas.height} px (CSS ${cap.meta.canvas.cssWidth}x${cap.meta.canvas.cssHeight}, DPR ${cap.meta.dpr})${wasmTag}`,
  );
}
if (t.engine) {
  const fmt = (s) => (s && Number.isFinite(s.mean) ? `mean=${s.mean.toFixed(2)} p95=${s.p95.toFixed(2)} p99=${s.p99.toFixed(2)} max=${s.max.toFixed(2)}` : 'n/a');
  console.log('\n--- Stat Unit (ms) ---');
  for (const k of ['frame', 'engine', 'game', 'render', 'rhi', 'gpu']) {
    console.log(`  ${k.padEnd(8)} ${fmt(t[k])}`);
  }
}
if (cap.bevyTraceMeta) {
  const m = cap.bevyTraceMeta;
  console.log(
    `\n--- Bevy Trace (${m.frames} frames, ${m.durationMs.toFixed(0)}ms, timer res ${m.timerResolutionUs.toFixed(1)}us, truncated=${m.truncated}) ---`,
  );
  const rows = Array.isArray(cap.summary) ? cap.summary.slice(0, 25) : [];
  console.log('  self/f(ms)  total/f(ms)  max(ms)   calls  span');
  for (const r of rows) {
    console.log(
      `  ${r.selfPerFrameMs.toFixed(3).padStart(10)}  ${r.meanPerFrameMs.toFixed(3).padStart(11)}  ${r.maxMs.toFixed(2).padStart(7)}  ${String(r.calls).padStart(6)}  ${r.name}`,
    );
  }
}
if (cap.jsTrace?.spans?.length) {
  console.log(`\n--- JS & React Trace (${cap.jsTrace.frames}f, ${cap.jsTrace.elapsedMs}ms) ---`);
  console.log('  mean/f(ms)   total(ms)  max(ms)   calls  span');
  for (const r of cap.jsTrace.spans.slice(0, 15)) {
    console.log(
      `  ${r.meanPerFrameMs.toFixed(3).padStart(10)}  ${r.totalMs.toFixed(2).padStart(10)}  ${r.maxMs.toFixed(2).padStart(7)}  ${String(r.calls).padStart(6)}  ${r.name}`,
    );
  }
}
if (cap.gpuCalls?.supported) {
  const g = cap.gpuCalls;
  console.log(
    `\n--- WebGPU / frame (${g.frames}f, writeBuffer=${g.writeBufferKbPerFrame} KB/f, createBuffer=${g.createBufferKbPerFrame} KB/f) ---`,
  );
  const topCounts = Object.entries(g.countsPerFrame || {}).slice(0, 15);
  for (const [k, v] of topCounts) {
    console.log(`  ${k.padEnd(26)} ${v}/f`);
  }
}
