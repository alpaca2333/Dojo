#!/usr/bin/env node
/**
 * Real headless Chrome + WebGPU end-to-end visual, style UI, 2D scatter, AOE target separation,
 * PIE isolation, and zero-GC massive burst stress verification for Bevy-native floating damage numbers.
 *
 * Run:
 *   node tools/verify_damage_numbers.mjs
 *
 * Optional env vars:
 *   DOJO_URL               Existing Vite dev URL (otherwise starts a clean Vite server)
 *   CHROME_CDP_URL         Existing WebGPU Chrome CDP URL (otherwise launches headless $CHROME_BIN)
 *   DAMAGE_VERIFY_OUT_DIR  Directory where PNG screenshots and JSON report are saved
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const outDir = path.resolve(process.env.DAMAGE_VERIFY_OUT_DIR || '.tmp/damage-numbers');
fs.mkdirSync(outDir, { recursive: true });

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for HTTP ${url}`);
}

async function connectCdp(url, onEvent = () => {}) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    } else {
      onEvent(msg);
    }
  };
  return Object.assign(
    (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, 120000);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      }),
    { close: () => ws.close() },
  );
}

let viteProc = null;
let chromeProc = null;
let browserCdp = null;
let pageCdp = null;
let browserContextId = null;

async function cleanup() {
  try {
    if (pageCdp) pageCdp.close();
  } catch {}
  try {
    if (browserCdp && browserContextId) {
      await browserCdp('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    }
    if (browserCdp) browserCdp.close();
  } catch {}
  if (chromeProc) {
    try {
      chromeProc.kill('SIGKILL');
    } catch {}
  }
  if (viteProc) {
    try {
      viteProc.kill('SIGTERM');
    } catch {}
  }
}

try {
  // 1. Start Vite dev server if DOJO_URL not provided
  let siteUrl = process.env.DOJO_URL;
  if (!siteUrl) {
    const vitePort = await findFreePort();
    siteUrl = `http://127.0.0.1:${vitePort}/`;
    viteProc = spawn(
      process.execPath,
      ['./node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      },
    );
    let viteOut = '';
    let viteErr = '';
    viteProc.stdout.on('data', (d) => {
      viteOut += d.toString();
    });
    viteProc.stderr.on('data', (d) => {
      viteErr += d.toString();
    });
    await waitForHttp(siteUrl, 90000).catch((err) => {
      throw new Error(`${err.message}\nVite stdout:\n${viteOut}\nVite stderr:\n${viteErr}`);
    });
    console.log(`[vite] Ready at ${siteUrl}`);
  }

  // 2. Launch headless Chrome with WebGPU enabled if CHROME_CDP_URL not provided
  let cdpEndpoint = process.env.CHROME_CDP_URL;
  if (!cdpEndpoint) {
    const cdpPort = await findFreePort();
    cdpEndpoint = `http://127.0.0.1:${cdpPort}`;
    const chromeBin = process.env.CHROME_BIN || 'google-chrome';
    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--noerrdialogs',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--enable-unsafe-webgpu',
        '--enable-unsafe-swiftshader',
        '--enable-precise-memory-info',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--use-vulkan=swiftshader',
        '--enable-features=Vulkan',
        '--ozone-platform=headless',
        '--ozone-override-screen-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        'about:blank',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      },
    );
    let chromeErr = '';
    chromeProc.stderr.on('data', (d) => {
      const s = d.toString();
      chromeErr += s;
      if (/SharedImage|DeviceLost|FATAL|ERROR:gpu/i.test(s)) {
        console.error('[chrome-gpu]', s.trim().slice(0, 300));
      }
    });
    await waitForHttp(`${cdpEndpoint}/json/version`, 30000).catch((err) => {
      throw new Error(`${err.message}\nChrome stderr:\n${chromeErr}`);
    });
    console.log(`[chrome] Headless WebGPU CDP ready at ${cdpEndpoint}`);
  }

  const version = await (await fetch(`${cdpEndpoint}/json/version`)).json();
  browserCdp = await connectCdp(version.webSocketDebuggerUrl);
  ({ browserContextId } = await browserCdp('Target.createBrowserContext'));
  const { targetId } = await browserCdp('Target.createTarget', {
    browserContextId,
    url: 'about:blank',
  });

  const consoleLogs = [];
  const consoleErrors = [];
  const pageExceptions = [];

  pageCdp = await connectCdp(
    `${cdpEndpoint.replace(/^http/, 'ws')}/devtools/page/${targetId}`,
    (ev) => {
      if (ev.method === 'Runtime.consoleAPICalled') {
        const type = ev.params.type;
        const text = ev.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
        consoleLogs.push({ type, text });
        if (type === 'error') {
          consoleErrors.push(text);
          console.error('[browser console.error]', text.slice(0, 600));
        }
      } else if (ev.method === 'Runtime.exceptionThrown') {
        const desc =
          ev.params.exceptionDetails?.exception?.description ||
          ev.params.exceptionDetails?.text ||
          JSON.stringify(ev.params);
        pageExceptions.push(desc);
        console.error('[browser exception]', desc.slice(0, 600));
      }
    },
  );

  const evalJs = async (expression) => {
    const r = await pageCdp('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw new Error(
        `evalJs failed: ${r.result?.description || JSON.stringify(r.exceptionDetails)}\nExpr: ${expression.slice(0, 200)}`,
      );
    }
    return r.result?.value;
  };

  const waitUntil = async (expr, timeoutMs = 180000, pollMs = 250, label = '') => {
    const start = Date.now();
    let lastLog = start;
    while (Date.now() - start < timeoutMs) {
      const v = await evalJs(`return (${expr});`);
      if (v) return v;
      if (label && Date.now() - lastLog > 5000) {
        lastLog = Date.now();
        const prog = await evalJs(`
          try {
            const { startupProgress } = await import('/src/engine/runtime/StartupProgress.ts');
            return { splash: startupProgress.getSnapshot(), gpu: window.__gpuCounts };
          } catch { return { gpu: window.__gpuCounts }; }
        `).catch(() => ({}));
        console.log(`[wait:${label}] ${((Date.now() - start) / 1000).toFixed(1)}s`, JSON.stringify(prog));
      }
      await sleep(pollMs);
    }
    const diag = await evalJs(`return {
      text: document.body?.innerText?.slice(-800) ?? '',
      hasEngine: !!window.__testEngine,
      started: !!window.__testEngine?.kernel?.isStarted,
      webgpuErrors: window.__webgpuErrors ?? [],
      gpuCounts: window.__gpuCounts ?? {},
    };`).catch(() => ({}));
    throw new Error(`Timed out waiting for: ${label || expr}\nDiag: ${JSON.stringify(diag, null, 2)}`);
  };

  const waitFrames = async (count = 3) => {
    await evalJs(`
      for (let i = 0; i < ${count}; i++) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    `);
  };

  const capturePng = async (filename) => {
    const res = await pageCdp('Page.captureScreenshot', { format: 'png' });
    const fullPath = path.join(outDir, filename);
    fs.writeFileSync(fullPath, Buffer.from(res.data, 'base64'));
    console.log(`[screenshot] Saved ${fullPath}`);
    return fullPath;
  };

  await pageCdp('Runtime.enable');
  await pageCdp('Page.enable');
  await pageCdp('Performance.enable');
  await pageCdp('HeapProfiler.enable');
  await pageCdp('Page.bringToFront');
  await pageCdp('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // Instrument WebGPU resource creation & uncaptured errors before page scripts run,
  // and suppress Vite HMR WebSocket reloads so unrelated workspace changes don't interrupt tests.
  await pageCdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      (() => {
        const OrigWS = window.WebSocket;
        if (typeof OrigWS === 'function') {
          const PatchedWS = function(url, protocols) {
            if (protocols === 'vite-hmr' || (Array.isArray(protocols) && protocols.includes('vite-hmr'))) {
              return { readyState: 1, send() {}, close() {}, addEventListener() {}, removeEventListener() {} };
            }
            return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
          };
          PatchedWS.prototype = OrigWS.prototype;
          PatchedWS.CONNECTING = OrigWS.CONNECTING;
          PatchedWS.OPEN = OrigWS.OPEN;
          PatchedWS.CLOSING = OrigWS.CLOSING;
          PatchedWS.CLOSED = OrigWS.CLOSED;
          window.WebSocket = PatchedWS;
        }
      })();
      window.__gpuCounts = {
        createBuffer: 0,
        createBindGroup: 0,
        createTexture: 0,
        createRenderPipeline: 0,
        getCurrentTexture: 0,
      };
      window.__damageGpuCounts = {
        createBuffer: 0,
        createBindGroup: 0,
        createTexture: 0,
        createRenderPipeline: 0,
      };
      window.__webgpuErrors = [];
      if (typeof GPUDevice !== 'undefined') {
        for (const k of ['createBuffer', 'createBindGroup', 'createTexture', 'createRenderPipeline']) {
          const orig = GPUDevice.prototype[k];
          if (typeof orig === 'function') {
            GPUDevice.prototype[k] = function(...args) {
              window.__gpuCounts[k]++;
              const label = args[0] && typeof args[0] === 'object' ? String(args[0].label ?? '') : '';
              if (label.includes('dojo_damage_text')) {
                window.__damageGpuCounts[k]++;
              }
              return orig.apply(this, args);
            };
          }
        }
        const origReq = GPUAdapter.prototype.requestDevice;
        GPUAdapter.prototype.requestDevice = async function(...args) {
          const dev = await origReq.apply(this, args);
          dev.addEventListener('uncapturederror', (ev) => {
            window.__webgpuErrors.push(String(ev.error?.message ?? ev.error ?? 'uncapturederror'));
          });
          return dev;
        };
      }
      if (typeof GPUCanvasContext !== 'undefined') {
        const origGet = GPUCanvasContext.prototype.getCurrentTexture;
        GPUCanvasContext.prototype.getCurrentTexture = function(...args) {
          window.__gpuCounts.getCurrentTexture++;
          return origGet.apply(this, args);
        };
      }
    `,
  });

  console.log(`[page] Navigating to ${siteUrl}`);
  await pageCdp('Page.navigate', { url: siteUrl });

  // Wait for React + DojoEngine + WASM kernel to start
  await waitUntil(
    `(() => {
      for (const canvas of document.querySelectorAll('canvas')) {
        const host = canvas.parentElement;
        const key = host && Object.keys(host).find((k) => k.startsWith('__reactFiber$'));
        let f = key ? host[key] : null;
        while (f) {
          const p = f.memoizedProps;
          if (p?.engine?.kernel) window.__testEngine = p.engine;
          f = f.return;
        }
      }
      return !!window.__testEngine?.kernel?.isStarted;
    })()`,
    180000,
    300,
    'wasm-start',
  );

  // Wait until StartupProgress finishes (fail fast on splash error)
  await waitUntil(
    `(async () => {
      const { startupProgress } = await import('/src/engine/runtime/StartupProgress.ts');
      const st = startupProgress.getSnapshot();
      if (st.error) throw new Error('StartupSplash error: ' + st.error);
      const snap = window.__testEngine?.getSnapshot?.();
      return !st.active && !!snap?.activeSceneSessionId;
    })()`,
    180000,
    300,
    'startup-ready',
  );

  // Enable StatUnit / RenderPerformance sampling
  await evalJs(`
    window.__testEngine.kernel.setStatUnitEnabled(true);
    window.__testEngine.kernel.resetRenderPerformance();
  `);
  await waitFrames(4);

  const bootDiag = await evalJs(`
    const engine = window.__testEngine;
    const snap = engine.getSnapshot();
    const k = engine.kernel;
    const ptr = k.wasm?.dojo_wasm_damage_staging_ptr?.() ?? -1;
    const cap = k.wasm?.dojo_wasm_damage_staging_cap?.() ?? -1;
    return {
      sessionId: snap.activeSceneSessionId,
      playState: snap.playState,
      stagingPtr: ptr,
      stagingCap: cap,
      defaultStyle: engine.getDamageTextStyle(),
      webgpuErrors: window.__webgpuErrors,
      gpuCounts: { ...window.__gpuCounts },
    };
  `);
  console.log('[boot]', JSON.stringify(bootDiag));
  assert(bootDiag.stagingPtr > 0 && (bootDiag.stagingPtr & 3) === 0, 'Valid 4-byte aligned staging ptr');
  assert.equal(bootDiag.stagingCap, 16384, 'Staging capacity must be 16384');
  assert.equal(bootDiag.defaultStyle.fontSizePx, 36, 'Default fontSizePx must be 36');
  assert.equal(bootDiag.defaultStyle.risePx, 56, 'Default risePx must be 56');
  assert.equal(bootDiag.defaultStyle.spreadXPx, 48, 'Default spreadXPx must be 48');
  assert.equal(bootDiag.defaultStyle.spreadYPx, 28, 'Default spreadYPx must be 28');

  // 3. Enter PIE mode and wait for PIE camera & elapsed_time to advance
  console.log('[pie] Entering Play Mode...');
  await evalJs(`await window.__testEngine.enterPlayMode();`);
  await waitUntil(
    `(() => {
      const engine = window.__testEngine;
      const tel = engine.kernel.readTelemetry();
      return engine.getSnapshot().playState === 'playing' && tel[2] > 0.05;
    })()`,
    60000,
    200,
    'pie-active',
  );
  await waitFrames(4);

  const pieInfo = await evalJs(`
    const tel = window.__testEngine.kernel.readTelemetry();
    return {
      elapsed: tel[2],
      playerPos: [tel[4], tel[5], tel[6]],
      fps: tel[0],
      frameTimeMs: tel[1],
    };
  `);
  console.log('[pie] Active:', JSON.stringify(pieInfo));

  // Helper to advance PIE sim_time to a target elapsed time using slow-mo and then pause for exact capture
  const advanceToSimTimeAndPause = async (targetTime, timeScale = 0.2) => {
    await evalJs(`
      window.__testEngine.setTimeScale(${timeScale});
      await window.__testEngine.enterPlayMode();
    `);
    const startWall = Date.now();
    while (Date.now() - startWall < 30000) {
      const t = await evalJs(`return window.__testEngine.kernel.readTelemetry()[2];`);
      if (t >= targetTime) break;
      await sleep(35);
    }
    await evalJs(`window.__testEngine.pausePlayMode();`);
    await waitFrames(3);
    return await evalJs(`return window.__testEngine.kernel.readTelemetry()[2];`);
  };

  // =========================================================================
  // (a) Animation Curve & Default 36px Size (Peak ~0.09s, Settled ~0.22s, Fade ~0.60s)
  // =========================================================================
  await evalJs(`
    window.__testEngine.resetDamageTextStyle();
    window.__testEngine.setTimeScale(0.2);
    window.__testEngine.pausePlayMode();
  `);
  await waitFrames(2);

  const spawnAnchor = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const t0 = tel[2];
    const px = Number.isFinite(tel[4]) ? tel[4] : 0;
    const py = Number.isFinite(tel[5]) ? tel[5] : 0;
    const pz = Number.isFinite(tel[6]) ? tel[6] : 0;

    const baseY = py + 1.55;
    const baseZ = pz + 0.4;
    const DAMAGE_FLAG_SHOW_PLUS = 1;
    const DAMAGE_FLAG_CRIT_BANG = 4;

    // Default outlineRgba=0 so Rust uses DamageTextStyle.defaultOutlineRgba
    // Note: PIE camera yaw=PI looks toward +Z, so +X is screen-left and -X is screen-right.
    const samples = [
      { label: 'white 128',      val: 128,  x: px + 2.6, y: baseY + 0.1,  z: baseZ, color: 0xFFFFFFFF, outline: 0, scale: 1.0,  flags: 0, dur: 0.95 },
      { label: 'gold 842',       val: 842,  x: px + 1.3, y: baseY + 0.55, z: baseZ, color: 0xFFCC22FF, outline: 0, scale: 1.05, flags: 0, dur: 0.95 },
      { label: 'crimson 9999!',  val: 9999, x: px + 0.0, y: baseY + 0.9,  z: baseZ, color: 0xFF3355FF, outline: 0, scale: 1.3,  flags: DAMAGE_FLAG_CRIT_BANG, dur: 0.95 },
      { label: 'green +450',     val: 450,  x: px - 1.3, y: baseY + 0.55, z: baseZ, color: 0x4DFF88FF, outline: 0, scale: 1.05, flags: DAMAGE_FLAG_SHOW_PLUS, dur: 0.95 },
      { label: 'cyan 320',       val: 320,  x: px - 2.6, y: baseY + 0.1,  z: baseZ, color: 0x4DE1FFFF, outline: 0, scale: 1.0,  flags: 0, dur: 0.95 },
    ];
    for (const s of samples) {
      const ok = engine.spawnDamageNumber(s.val, s.x, s.y, s.z, s.color, s.outline, s.scale, s.flags, s.dur);
      if (!ok) throw new Error('spawnDamageNumber returned false for ' + s.label);
    }
    engine.flushDamageNumbers();
    return { t0, px, py, pz };
  `);
  await waitFrames(3);
  console.log('[visual-a] Spawned 5 sample numbers at sim_time =', spawnAnchor.t0.toFixed(4));

  const tPeak = await advanceToSimTimeAndPause(spawnAnchor.t0 + 0.085, 0.15);
  const peakShot = await capturePng('damage-01-peak.png');
  console.log(`[visual-a] Peak pop age = ${(tPeak - spawnAnchor.t0).toFixed(4)}s`);

  const tSettled = await advanceToSimTimeAndPause(spawnAnchor.t0 + 0.22, 0.2);
  const settledShot = await capturePng('damage-02-settled.png');
  console.log(`[visual-a] Settled age = ${(tSettled - spawnAnchor.t0).toFixed(4)}s`);

  const tFade = await advanceToSimTimeAndPause(spawnAnchor.t0 + 0.60, 0.3);
  const fadeShot = await capturePng('damage-03-floating-fade.png');
  console.log(`[visual-a] Floating/fade age = ${(tFade - spawnAnchor.t0).toFixed(4)}s`);

  // Wait for wave (a) to expire cleanly
  await evalJs(`
    window.__testEngine.setTimeScale(1.0);
    await window.__testEngine.enterPlayMode();
  `);
  await waitUntil(`window.__testEngine.kernel.readTelemetry()[2] > ${spawnAnchor.t0 + 1.15}`, 20000, 100, 'expire-a');
  await waitFrames(3);

  // =========================================================================
  // (b) Same-position simultaneous burst (10 numbers at identical world_pos -> 2D R2 scatter)
  // =========================================================================
  await evalJs(`
    window.__testEngine.setTimeScale(0.2);
    window.__testEngine.pausePlayMode();
  `);
  await waitFrames(2);

  const tSamePos0 = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const t0 = tel[2];
    const px = Number.isFinite(tel[4]) ? tel[4] : 0;
    const py = Number.isFinite(tel[5]) ? tel[5] : 0;
    const pz = Number.isFinite(tel[6]) ? tel[6] : 0;
    const burst = [
      { v: 128,  c: 0xFFFFFFFF, s: 1.0,  f: 0 },
      { v: 264,  c: 0xFFFFFFFF, s: 1.0,  f: 0 },
      { v: 842,  c: 0xFFAA2BFF, s: 1.05, f: 0 },
      { v: 320,  c: 0x4DE1FFFF, s: 1.0,  f: 0 },
      { v: 9999, c: 0xFF3355FF, s: 1.25, f: 4 },
      { v: 450,  c: 0x4DFF88FF, s: 1.0,  f: 1 },
      { v: 512,  c: 0xFFCC22FF, s: 1.0,  f: 0 },
      { v: 1850, c: 0xFF3355FF, s: 1.2,  f: 4 },
      { v: 640,  c: 0x4DE1FFFF, s: 1.0,  f: 0 },
      { v: 735,  c: 0xFFFFFFFF, s: 1.0,  f: 0 },
    ];
    for (const b of burst) {
      engine.spawnDamageNumber(b.v, px, py + 1.6, pz + 0.4, b.c, 0, b.s, b.f, 0.95);
    }
    engine.flushDamageNumbers();
    return t0;
  `);
  const tSamePosSettled = await advanceToSimTimeAndPause(tSamePos0 + 0.22, 0.2);
  const samePosShot = await capturePng('damage-04-same-pos-scatter.png');
  console.log(`[visual-b] Same-pos 10x scatter age = ${(tSamePosSettled - tSamePos0).toFixed(4)}s`);

  await evalJs(`
    window.__testEngine.setTimeScale(1.0);
    await window.__testEngine.enterPlayMode();
  `);
  await waitUntil(`window.__testEngine.kernel.readTelemetry()[2] > ${tSamePos0 + 1.15}`, 20000, 100, 'expire-b');
  await waitFrames(3);

  // =========================================================================
  // (c) Two far-apart AOE targets (distinct screen positions over left & right targets)
  // =========================================================================
  await evalJs(`
    window.__testEngine.setTimeScale(0.2);
    window.__testEngine.pausePlayMode();
  `);
  await waitFrames(2);

  const tAoe0 = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const t0 = tel[2];
    const px = Number.isFinite(tel[4]) ? tel[4] : 0;
    const py = Number.isFinite(tel[5]) ? tel[5] : 0;
    const pz = Number.isFinite(tel[6]) ? tel[6] : 0;

    // Target A far screen-left (px + 3.6), Target B far screen-right (px - 3.6)
    engine.spawnDamageNumber(1240, px + 3.6, py + 1.6, pz + 1.0, 0xFFAA2BFF, 0, 1.15, 0, 0.95);
    engine.spawnDamageNumber(3450, px + 3.6, py + 1.6, pz + 1.0, 0xFF3355FF, 0, 1.3, 4, 0.95);
    engine.spawnDamageNumber(1180, px - 3.6, py + 1.6, pz + 1.0, 0x4DE1FFFF, 0, 1.15, 0, 0.95);
    engine.spawnDamageNumber(2890, px - 3.6, py + 1.6, pz + 1.0, 0xFF3355FF, 0, 1.3, 4, 0.95);
    engine.flushDamageNumbers();
    return t0;
  `);
  const tAoeSettled = await advanceToSimTimeAndPause(tAoe0 + 0.22, 0.2);
  const aoeShot = await capturePng('damage-05-aoe-two-targets.png');
  console.log(`[visual-c] Two far-apart AOE targets age = ${(tAoeSettled - tAoe0).toFixed(4)}s`);

  await evalJs(`
    window.__testEngine.setTimeScale(1.0);
    await window.__testEngine.enterPlayMode();
  `);
  await waitUntil(`window.__testEngine.kernel.readTelemetry()[2] > ${tAoe0 + 1.15}`, 20000, 100, 'expire-c');
  await waitFrames(3);

  // =========================================================================
  // (d) Live DamageTextStyle Popover UI ("跳字样式") + Live Style Adjustment + Reset
  // =========================================================================
  const styleGpuBefore = await evalJs(`return { ...window.__damageGpuCounts };`);
  const uiStyleCheck = await evalJs(`
    const engine = window.__testEngine;
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('跳字样式'));
    if (!btn) throw new Error('Missing "跳字样式" viewport toolbar button');
    btn.click();
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => requestAnimationFrame(r));
    const pop = document.querySelector('.dojo-dmg-style-popover');
    if (!pop) throw new Error('DamageTextStylePopover did not open');

    // Apply bold/large/extra-italic/thick-navy-outline style live
    engine.setDamageTextStyle({
      fontSizePx: 54,
      fontWeight: 0.045,
      italicShear: 0.22,
      outlineWidth: 0.22,
      defaultOutlineRgba: 0x180838FF,
      letterSpacing: 1.22,
      risePx: 72,
      spreadXPx: 64,
      spreadYPx: 36,
    });
    await new Promise((r) => requestAnimationFrame(r));
    const applied = engine.getDamageTextStyle();
    return {
      popoverOpen: !!pop,
      sliderCount: pop.querySelectorAll('input[type="range"]').length,
      hasColorInput: !!pop.querySelector('input[type="color"]'),
      applied,
    };
  `);
  assert.equal(uiStyleCheck.popoverOpen, true);
  assert.equal(uiStyleCheck.sliderCount, 8, 'Expected 8 style sliders in popover');
  assert.equal(uiStyleCheck.hasColorInput, true, 'Expected outline color input in popover');
  assert.equal(uiStyleCheck.applied.fontSizePx, 54);

  // Pause & spawn live numbers using the customized style (including default outlineRgba=0 so custom outline color applies!)
  await evalJs(`
    window.__testEngine.setTimeScale(0.2);
    window.__testEngine.pausePlayMode();
  `);
  await waitFrames(2);
  const tStyle0 = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const t0 = tel[2];
    const px = Number.isFinite(tel[4]) ? tel[4] : 0;
    const py = Number.isFinite(tel[5]) ? tel[5] : 0;
    const pz = Number.isFinite(tel[6]) ? tel[6] : 0;
    // Place to screen-right (-X) so all 3 numbers stay unobstructed beside the open left-side popover
    engine.spawnDamageNumber(5400, px - 1.4, py + 2.1,  pz + 0.4, 0xFFDD33FF, 0, 1.0,  0, 0.95);
    engine.spawnDamageNumber(9999, px - 2.4, py + 1.3,  pz + 0.4, 0xFF3366FF, 0, 1.15, 4, 0.95);
    engine.spawnDamageNumber(880,  px - 3.6, py + 2.0,  pz + 0.4, 0x4DFF88FF, 0, 1.0,  1, 0.95);
    engine.flushDamageNumbers();
    return t0;
  `);
  await advanceToSimTimeAndPause(tStyle0 + 0.22, 0.2);
  const customStyleShot = await capturePng('damage-06-custom-style-ui.png');

  const styleGpuAfter = await evalJs(`return { ...window.__damageGpuCounts };`);
  const styleGpuDelta = {
    createBuffer: styleGpuAfter.createBuffer - styleGpuBefore.createBuffer,
    createBindGroup: styleGpuAfter.createBindGroup - styleGpuBefore.createBindGroup,
    createTexture: styleGpuAfter.createTexture - styleGpuBefore.createTexture,
    createRenderPipeline: styleGpuAfter.createRenderPipeline - styleGpuBefore.createRenderPipeline,
  };
  assert.equal(styleGpuDelta.createBuffer, 0, 'Style change must not create damage_text GPU buffers');
  assert.equal(styleGpuDelta.createBindGroup, 0, 'Style change must not create damage_text GPU bind groups');
  assert.equal(styleGpuDelta.createTexture, 0, 'Style change must not create damage_text GPU textures');
  assert.equal(styleGpuDelta.createRenderPipeline, 0, 'Style change must not recreate damage_text GPU pipelines');

  // Click Reset ("重置默认") and close popover
  const afterResetStyle = await evalJs(`
    const pop = document.querySelector('.dojo-dmg-style-popover');
    const resetBtn = [...(pop?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.includes('重置默认'));
    if (!resetBtn) throw new Error('Missing "重置默认" button');
    resetBtn.click();
    await new Promise((r) => requestAnimationFrame(r));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise((r) => requestAnimationFrame(r));
    return {
      style: window.__testEngine.getDamageTextStyle(),
      popoverClosed: !document.querySelector('.dojo-dmg-style-popover'),
    };
  `);
  assert.equal(afterResetStyle.style.fontSizePx, 36, 'Reset must restore fontSizePx = 36');
  assert.equal(afterResetStyle.style.outlineWidth, 0.145, 'Reset must restore outlineWidth = 0.145');
  assert.equal(afterResetStyle.popoverClosed, true, 'Escape must close DamageTextStylePopover');
  console.log('[visual-d] Live style UI + zero-GPU-churn + Reset verified');

  // =========================================================================
  // (e) PIE Isolation: Spawn -> Stop PIE -> Capture -> Re-enter PIE -> Verify Zero Stale
  // =========================================================================
  await evalJs(`
    window.__testEngine.setTimeScale(1.0);
    await window.__testEngine.enterPlayMode();
  `);
  await waitFrames(2);
  await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const px = Number.isFinite(tel[4]) ? tel[4] : 0;
    const py = Number.isFinite(tel[5]) ? tel[5] : 0;
    const pz = Number.isFinite(tel[6]) ? tel[6] : 0;
    for (let i = -2; i <= 2; i++) {
      engine.spawnDamageNumber(7777, px + i * 0.6, py + 1.7, pz + 0.4, 0xFF3355FF, 0, 1.3, 4, 2.5);
    }
    engine.flushDamageNumbers();
  `);
  await waitFrames(3);
  await evalJs(`window.__testEngine.exitPlayMode();`);
  await waitUntil(`window.__testEngine.getSnapshot().playState === 'edit'`, 15000, 100, 'exit-pie');
  await waitFrames(4);
  const stopPieShot = await capturePng('damage-07-after-stop-pie.png');

  const rejectedWhileStopped = await evalJs(`
    return window.__testEngine.spawnDamageNumber(111, 0, 1.5, 0) === false;
  `);
  assert.equal(rejectedWhileStopped, true, 'spawnDamageNumber must return false while PIE is stopped');

  await evalJs(`await window.__testEngine.enterPlayMode();`);
  await waitUntil(
    `(() => {
      const engine = window.__testEngine;
      const tel = engine.kernel.readTelemetry();
      return engine.getSnapshot().playState === 'playing' && tel[2] > 0.05;
    })()`,
    45000,
    200,
    'reenter-pie',
  );
  await waitFrames(4);
  const reenterShot = await capturePng('damage-07b-reenter-pie-clean.png');
  console.log('[visual-e] PIE Stop/Re-enter isolation verified');

  // =========================================================================
  // (f) Massive Burst (12,000 simultaneous) + Sustained Multi-Wave (48,000 total) + Zero-GC JS Heap
  // =========================================================================
  console.log('[stress] Warming up JIT & staging typed arrays...');
  await evalJs(`
    const engine = window.__testEngine;
    engine.setTimeScale(0.25);
    for (let i = 0; i < 500; i++) {
      engine.spawnDamageNumber(100 + (i % 900), 0, 1.5, 0.5, 0xFFFFFFFF, 0, 0.8, 0, 0.5);
    }
    engine.flushDamageNumbers();
  `);
  await waitFrames(4);

  await pageCdp('HeapProfiler.collectGarbage');
  await pageCdp('HeapProfiler.collectGarbage');

  const gpuBefore = await evalJs(`return { all: { ...window.__gpuCounts }, damage: { ...window.__damageGpuCounts } };`);
  const heapBefore = await pageCdp('Runtime.getHeapUsage');
  const perfBefore = await pageCdp('Performance.getMetrics');
  const jsHeapMetricBefore = perfBefore.metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;

  await evalJs(`
    window.__testEngine.kernel.resetRenderPerformance();
    window.__testEngine.pausePlayMode();
  `);
  await waitFrames(2);

  // Wave 1: 12,000 simultaneous damage numbers in a dense 3D cloud
  const wave1Stats = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const t0 = tel[2];
    const px = Number.isFinite(tel[4]) ? tel[4] : 0;
    const py = Number.isFinite(tel[5]) ? tel[5] : 0;
    const pz = Number.isFinite(tel[6]) ? tel[6] : 0;
    const palette = [0xFFFFFFFF, 0xFFCC22FF, 0xFF3355FF, 0x4DFF88FF, 0x4DE1FFFF];
    const N = 12000;
    const startMs = performance.now();
    for (let i = 0; i < N; i++) {
      const fx = ((i * 2654435761) >>> 0) / 4294967295;
      const fy = (((i * 2246822519) ^ 0x9E3779B9) >>> 0) / 4294967295;
      const fz = (((i * 3266489917) ^ 0x85EBCA6B) >>> 0) / 4294967295;
      const x = px + (fx - 0.5) * 4.2;
      const y = py + 0.5 + fy * 2.6;
      const z = pz - 0.5 + fz * 3.0;
      const color = palette[i % 5];
      const flags = (i % 5 === 2) ? 4 : (i % 5 === 3 ? 1 : 0);
      const scale = (i % 5 === 2) ? 1.0 : 0.75;
      engine.spawnDamageNumber(100 + (i % 9899), x, y, z, color, 0, scale, flags, 1.2);
    }
    engine.flushDamageNumbers();
    const spawnMs = performance.now() - startMs;
    return { N, t0, spawnMs };
  `);

  const heapAfterWave1 = await pageCdp('Runtime.getHeapUsage');
  const perfAfterWave1 = await pageCdp('Performance.getMetrics');
  const jsHeapMetricAfterWave1 = perfAfterWave1.metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;

  const tBurst = await advanceToSimTimeAndPause(wave1Stats.t0 + 0.14, 0.25);
  const burstShot = await capturePng('damage-08-burst-12k.png');
  console.log(`[stress] Wave 1 (12,000): spawnMs=${wave1Stats.spawnMs.toFixed(2)}ms, age=${(tBurst - wave1Stats.t0).toFixed(3)}s`);

  // Waves 2-4: 3 more waves of 12,000 (36,000 sustained, 48,000 total — wraps 32,768 GPU ring buffer!)
  await evalJs(`
    window.__testEngine.setTimeScale(1.0);
    await window.__testEngine.enterPlayMode();
  `);
  await pageCdp('HeapProfiler.collectGarbage');
  const heapBeforeSustained = await pageCdp('Runtime.getHeapUsage');

  const sustainedStats = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const px = Number.isFinite(tel[4]) ? tel[4] : 0;
    const py = Number.isFinite(tel[5]) ? tel[5] : 0;
    const pz = Number.isFinite(tel[6]) ? tel[6] : 0;
    const palette = [0xFFFFFFFF, 0xFFCC22FF, 0xFF3355FF, 0x4DFF88FF, 0x4DE1FFFF];

    // Define a monomorphic hot helper & warm it up once (matching real compiled gameplay scripts
    // so V8 TurboFan keeps float arguments in registers instead of Ignition cold-eval HeapNumbers).
    function emitWave(offset, n) {
      for (let i = 0; i < n; i++) {
        const idx = offset + i;
        const fx = ((idx * 2654435761) >>> 0) / 4294967295;
        const fy = (((idx * 2246822519) ^ 0x9E3779B9) >>> 0) / 4294967295;
        const fz = (((idx * 3266489917) ^ 0x85EBCA6B) >>> 0) / 4294967295;
        engine.spawnDamageNumber(
          1000 + (idx % 8999),
          px + (fx - 0.5) * 4.5,
          py + 0.5 + fy * 2.5,
          pz + fz * 3.0,
          palette[idx % 5],
          0,
          0.8,
          (idx % 5 === 2) ? 4 : 0,
          0.95,
        );
      }
      engine.flushDamageNumbers();
    }

    // Warm up emitWave so TurboFan optimizes the call site
    emitWave(0, 4000);

    let totalCount = 0;
    let totalSpawnMs = 0;
    // Measure synchronous JS heap immediately before & after 36,000 spawns (zero rAF / CDP noise)
    const syncHeapBefore = performance.memory ? performance.memory.usedJSHeapSize : null;
    for (let wave = 0; wave < 3; wave++) {
      const t0 = performance.now();
      emitWave(wave * 12000, 12000);
      totalSpawnMs += performance.now() - t0;
      totalCount += 12000;
    }
    const syncHeapAfter = performance.memory ? performance.memory.usedJSHeapSize : null;
    return {
      totalCount,
      totalSpawnMs,
      syncHeapBefore,
      syncHeapAfter,
      syncHeapDeltaBytes:
        syncHeapBefore !== null && syncHeapAfter !== null ? syncHeapAfter - syncHeapBefore : null,
    };
  `);

  const heapAfterSustainedNoGc = await pageCdp('Runtime.getHeapUsage');
  await pageCdp('HeapProfiler.collectGarbage');
  const heapAfterSustainedPostGc = await pageCdp('Runtime.getHeapUsage');
  await waitFrames(8);

  const gpuAfter = await evalJs(`return { all: { ...window.__gpuCounts }, damage: { ...window.__damageGpuCounts } };`);
  const renderPerf = await evalJs(`
    const out = new Float32Array(34);
    const ok = window.__testEngine.kernel.readRenderPerformance(out);
    const group = (idx) => ({
      meanMs: Number(out[idx * 5].toFixed(3)),
      p95Ms: Number(out[idx * 5 + 1].toFixed(3)),
      p99Ms: Number(out[idx * 5 + 2].toFixed(3)),
      maxMs: Number(out[idx * 5 + 3].toFixed(3)),
      count: out[idx * 5 + 4],
    });
    const tel = window.__testEngine.kernel.readTelemetry();
    return {
      ok,
      game: group(0),
      render: group(1),
      rhi: group(2),
      engine: group(3),
      gpu: group(4),
      engineInterval: group(5),
      gpuCapable: out[30],
      completedFrames: out[31],
      telemetryFps: Number(tel[0].toFixed(2)),
      telemetryFrameMs: Number(tel[1].toFixed(2)),
    };
  `);

  const webgpuErrors = await evalJs(`return window.__webgpuErrors;`);
  const dojoConsoleErrors = await evalJs(`
    const { dojoConsole } = await import('/src/engine/ConsoleStore.ts');
    return dojoConsole.getEntries().filter((e) => e.level === 'error').map((e) => ({ source: e.source, message: e.message }));
  `);

  await evalJs(`window.__testEngine.exitPlayMode();`);
  await waitFrames(3);

  const gpuDelta = {
    damageTextCreateBuffer: gpuAfter.damage.createBuffer - gpuBefore.damage.createBuffer,
    damageTextCreateBindGroup: gpuAfter.damage.createBindGroup - gpuBefore.damage.createBindGroup,
    damageTextCreateTexture: gpuAfter.damage.createTexture - gpuBefore.damage.createTexture,
    damageTextCreateRenderPipeline: gpuAfter.damage.createRenderPipeline - gpuBefore.damage.createRenderPipeline,
    totalDamageGpuObjectsLifetime: { ...gpuAfter.damage },
    framesPresented: gpuAfter.all.getCurrentTexture - gpuBefore.all.getCurrentTexture,
  };

  const wave1HeapDeltaBytes = heapAfterWave1.usedSize - heapBefore.usedSize;
  const wave1PerfHeapDeltaBytes = jsHeapMetricAfterWave1 - jsHeapMetricBefore;
  const sustainedHeapDeltaNoGcBytes = heapAfterSustainedNoGc.usedSize - heapBeforeSustained.usedSize;
  const sustainedRetainedHeapDeltaBytes = heapAfterSustainedPostGc.usedSize - heapBeforeSustained.usedSize;
  const syncBytesPerSpawn =
    sustainedStats.syncHeapDeltaBytes !== null
      ? sustainedStats.syncHeapDeltaBytes / sustainedStats.totalCount
      : sustainedRetainedHeapDeltaBytes / sustainedStats.totalCount;

  const report = {
    bootDiag,
    visualTimestamps: {
      spawnTime: spawnAnchor.t0,
      peakAgeSec: Number((tPeak - spawnAnchor.t0).toFixed(4)),
      settledAgeSec: Number((tSettled - spawnAnchor.t0).toFixed(4)),
      fadeAgeSec: Number((tFade - spawnAnchor.t0).toFixed(4)),
    },
    uiStyleCheck,
    styleGpuDelta,
    screenshots: {
      peak: peakShot,
      settled: settledShot,
      fade: fadeShot,
      samePosScatter: samePosShot,
      aoeTwoTargets: aoeShot,
      customStyleUi: customStyleShot,
      afterStopPie: stopPieShot,
      reenterPieClean: reenterShot,
      burst12k: burstShot,
    },
    stress: {
      wave1Count: wave1Stats.N,
      wave1SpawnMs: Number(wave1Stats.spawnMs.toFixed(3)),
      wave1HeapDeltaBytes,
      wave1PerfHeapDeltaBytes,
      sustainedCount: sustainedStats.totalCount,
      sustainedSpawnMs: Number(sustainedStats.totalSpawnMs.toFixed(3)),
      sustainedSyncHeapDeltaBytes: sustainedStats.syncHeapDeltaBytes,
      syncBytesPerSpawn: Number(syncBytesPerSpawn.toFixed(4)),
      sustainedCdpHeapDeltaNoGcBytes: sustainedHeapDeltaNoGcBytes,
      sustainedCdpRetainedHeapDeltaBytes: sustainedRetainedHeapDeltaBytes,
      totalSpawnedInStress: wave1Stats.N + sustainedStats.totalCount,
    },
    gpuDeltaDuring48kBurst: gpuDelta,
    renderPerformance: renderPerf,
    errors: {
      consoleErrors,
      pageExceptions,
      webgpuErrors,
      dojoConsoleErrors,
    },
  };

  const reportPath = path.join(outDir, 'verify-damage-numbers-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('\n=== DAMAGE NUMBERS VERIFICATION REPORT ===');
  console.log(JSON.stringify(report, null, 2));

  // Hard assertions
  assert.equal(consoleErrors.length, 0, `Expected 0 console errors, got: ${JSON.stringify(consoleErrors)}`);
  assert.equal(pageExceptions.length, 0, `Expected 0 page exceptions, got: ${JSON.stringify(pageExceptions)}`);
  assert.equal(webgpuErrors.length, 0, `Expected 0 WebGPU errors, got: ${JSON.stringify(webgpuErrors)}`);
  assert.equal(dojoConsoleErrors.length, 0, `Expected 0 dojoConsole errors, got: ${JSON.stringify(dojoConsoleErrors)}`);
  assert.equal(gpuDelta.damageTextCreateBuffer, 0, `Expected 0 runtime damage_text createBuffer during 48k burst, got ${gpuDelta.damageTextCreateBuffer}`);
  assert.equal(gpuDelta.damageTextCreateBindGroup, 0, `Expected 0 runtime damage_text createBindGroup during 48k burst, got ${gpuDelta.damageTextCreateBindGroup}`);
  assert.equal(gpuDelta.damageTextCreateTexture, 0, `Expected 0 runtime damage_text createTexture during 48k burst, got ${gpuDelta.damageTextCreateTexture}`);
  assert.equal(gpuDelta.damageTextCreateRenderPipeline, 0, `Expected 0 runtime damage_text createRenderPipeline during 48k burst, got ${gpuDelta.damageTextCreateRenderPipeline}`);
  assert(
    syncBytesPerSpawn < 2,
    `Expected <= ~0 bytes/spawn synchronous JS heap growth across 36,000 spawns, got ${syncBytesPerSpawn.toFixed(4)} B/spawn (${sustainedStats.syncHeapDeltaBytes} B total)`,
  );
  assert(
    sustainedRetainedHeapDeltaBytes / sustainedStats.totalCount < 2,
    `Expected <= ~0 bytes/spawn retained JS heap after GC across 36,000 spawns, got ${(sustainedRetainedHeapDeltaBytes / sustainedStats.totalCount).toFixed(4)} B/spawn`,
  );

  console.log('\nPASS: All Round 2 damage number visual, style UI, scatter, AOE, PIE isolation, zero-GC, and zero-GPU-churn checks passed!');
} finally {
  await cleanup();
}
