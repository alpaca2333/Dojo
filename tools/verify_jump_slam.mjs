#!/usr/bin/env node
/**
 * Real headless Chrome + WebGPU visual, timing, trajectory, VFX, and combat verification
 * for SchoolGirl's F-skill (`EmptyHand_JumpSlam`) in `Playground.dscene.json`.
 *
 * Run:
 *   node tools/verify_jump_slam.mjs
 *
 * Optional env vars:
 *   DOJO_URL                  Existing Vite dev URL (otherwise starts a clean Vite server)
 *   CHROME_CDP_URL            Existing WebGPU Chrome CDP URL (otherwise launches headless $CHROME_BIN)
 *   JUMPSLAM_VERIFY_OUT_DIR   Directory where PNG screenshots and JSON report are saved
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const outDir = path.resolve(
  process.env.JUMPSLAM_VERIFY_OUT_DIR ||
    '/root/.gemini/antigravity-cli/brain/e0b06ed3-d6e8-4215-9710-7e8db92268ce',
);
fs.mkdirSync(outDir, { recursive: true });

const cacheBase = process.env.DOJO_CACHE_ROOT || path.resolve('.tmp');
const chromeProfileDir = path.join(cacheBase, `chrome-jumpslam-${process.pid}`);
fs.mkdirSync(chromeProfileDir, { recursive: true });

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
  try {
    fs.rmSync(chromeProfileDir, { recursive: true, force: true });
  } catch {}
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

  // 2. Launch headless Chrome with WebGPU enabled (disk profile + --disable-dev-shm-usage)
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
        '--disable-dev-shm-usage',
        `--user-data-dir=${chromeProfileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--noerrdialogs',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--enable-unsafe-webgpu',
        '--enable-unsafe-swiftshader',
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

  const consoleErrors = [];
  const pageExceptions = [];
  const httpErrors = [];

  pageCdp = await connectCdp(
    `${cdpEndpoint.replace(/^http/, 'ws')}/devtools/page/${targetId}`,
    (ev) => {
      if (ev.method === 'Runtime.consoleAPICalled') {
        const type = ev.params.type;
        const text = ev.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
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
      } else if (ev.method === 'Network.responseReceived') {
        const resp = ev.params.response;
        if (resp && resp.status >= 400 && !resp.url.endsWith('/favicon.ico')) {
          httpErrors.push({ status: resp.status, url: resp.url });
          console.error(`[http ${resp.status}]`, resp.url);
        }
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
        `evalJs failed: ${r.result?.description || JSON.stringify(r.exceptionDetails)}\nExpr: ${expression.slice(0, 240)}`,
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
            return { splash: startupProgress.getSnapshot() };
          } catch { return {}; }
        `).catch(() => ({}));
        console.log(`[wait:${label}] ${((Date.now() - start) / 1000).toFixed(1)}s`, JSON.stringify(prog));
      }
      await sleep(pollMs);
    }
    const diag = await evalJs(`return {
      text: document.body?.innerText?.slice(-600) ?? '',
      hasEngine: !!window.__testEngine,
      started: !!window.__testEngine?.kernel?.isStarted,
      webgpuErrors: window.__webgpuErrors ?? [],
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
  await pageCdp('Network.enable');
  await pageCdp('Page.bringToFront');
  await pageCdp('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });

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
      window.__webgpuErrors = [];
      if (typeof GPUAdapter !== 'undefined') {
        const origReq = GPUAdapter.prototype.requestDevice;
        GPUAdapter.prototype.requestDevice = async function(...args) {
          const dev = await origReq.apply(this, args);
          dev.addEventListener('uncapturederror', (ev) => {
            window.__webgpuErrors.push(String(ev.error?.message ?? ev.error ?? 'uncapturederror'));
          });
          return dev;
        };
      }
    `,
  });

  console.log(`[page] Navigating to ${siteUrl}`);
  await pageCdp('Page.navigate', { url: siteUrl });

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

  // Maximize Scene Viewport panel for crisp full-window inspection!
  const maxResult = await evalJs(`
    // Find the Scene Viewport dock group header and click its maximize button
    const tab = [...document.querySelectorAll('.dv-tab')].find((el) => el.textContent?.includes('Scene Viewport'));
    const group = tab?.closest('.dv-groupview');
    const btns = [...(group?.querySelectorAll('.dv-right-actions-container button') ?? [])];
    // Maximize button is the middle/last icon button (usually index 1 of 3 or with lucide-maximize2)
    const maxBtn = btns.find((b) => b.querySelector('.lucide-maximize-2, .lucide-maximize2, svg')) || btns[btns.length - 2];
    // Better: find button whose React fiber has onClick calling maximize or tooltip "Maximize"
    let clicked = false;
    for (const b of btns) {
      const key = Object.keys(b).find((k) => k.startsWith('__reactFiber$'));
      let f = key ? b[key] : null;
      for (let d = 0; d < 6 && f; d++, f = f.return) {
        if (f.memoizedProps?.simpleText === 'Maximize') {
          b.click();
          clicked = true;
          break;
        }
      }
      if (clicked) break;
    }
    return { clicked, btnCount: btns.length };
  `);
  console.log('[viewport-maximize]', JSON.stringify(maxResult));
  await waitFrames(5);

  // Install runtime telemetry, command, and damage-number spy
  await evalJs(`
    const engine = window.__testEngine;
    const spy = {
      commands: [],
      damageNumbers: [],
      lastStep: null,
      dynamicPositions: {},
      playerSamples: [],
      recording: false,
    };
    window.__jumpSlamSpy = spy;

    const origSend = engine.kernel.sendCommand.bind(engine.kernel);
    engine.kernel.sendCommand = (cmd) => {
      if (cmd && typeof cmd === 'object') {
        const interesting = new Set([
          'PlayPiePlayerAction',
          'StartPiePlayerCustomMove',
          'SpawnPieVfx',
          'StopPieVfx',
          'ApplyPieEntityImpulse',
          'PlayPieCameraShake',
          'SetPieTimeScale',
        ]);
        if (interesting.has(cmd.type)) {
          const tel = engine.kernel.readTelemetry();
          spy.commands.push({
            simTime: Number(tel[2].toFixed(4)),
            playerPos: [Number(tel[4].toFixed(3)), Number(tel[5].toFixed(3)), Number(tel[6].toFixed(3))],
            actionTime: Number((spy.lastStep?.actionState?.time ?? -1).toFixed(4)),
            cmd: JSON.parse(JSON.stringify(cmd)),
          });
        }
      }
      return origSend(cmd);
    };

    const origStageDmg = engine.kernel.stageDamageNumber.bind(engine.kernel);
    engine.kernel.stageDamageNumber = (runId, value, x, y, z, colorRgba, outlineRgba, scale, flags, duration) => {
      const tel = engine.kernel.readTelemetry();
      spy.damageNumbers.push({
        runId,
        simTime: Number(tel[2].toFixed(4)),
        value,
        pos: [Number(x.toFixed(3)), Number(y.toFixed(3)), Number(z.toFixed(3))],
        colorHex: '0x' + ((colorRgba >>> 0).toString(16).padStart(8, '0')),
        scale,
        flags,
        duration,
      });
      return origStageDmg(runId, value, x, y, z, colorRgba, outlineRgba, scale, flags, duration);
    };

    engine.kernel.onEvent((ev) => {
      if (ev.type !== 'PieScriptStep') return;
      spy.lastStep = {
        elapsedTime: ev.elapsedTime,
        playerPos: ev.player?.transform?.position ?? null,
        aimWorldPos: ev.aimWorldPos ?? null,
        cameraYaw: ev.cameraYaw ?? null,
        actionState: ev.actionState ? { ...ev.actionState } : null,
      };
      if (Array.isArray(ev.dynamicEntities)) {
        for (const de of ev.dynamicEntities) {
          spy.dynamicPositions[de.entityId] = de.transform.position;
        }
      }
      const tel = engine.kernel.readTelemetry();
      if (spy.recording) {
        spy.playerSamples.push({
          simTime: Number(ev.elapsedTime.toFixed(4)),
          actionTime: ev.actionState?.active ? Number(ev.actionState.time.toFixed(4)) : null,
          pos: [Number(tel[4].toFixed(3)), Number(tel[5].toFixed(3)), Number(tel[6].toFixed(3))],
          speedH: Number(tel[7].toFixed(3)),
          grounded: tel[8],
          vfxParticles: Math.round(tel[14]),
          vfxInstances: Math.round(tel[15]),
        });
      }
    });
  `);

  const sceneInfo = await evalJs(`
    const engine = window.__testEngine;
    const session = engine.getActiveSceneSession();
    return {
      sessionId: session?.id,
      name: session?.doc?.name,
      entityCount: session?.doc?.entities?.length ?? 0,
      hasPlayer: !!session?.doc?.entities?.find((e) => e.id === 'player_schoolgirl'),
      hasDummy: !!session?.doc?.entities?.find((e) => e.id === 'combat_dummy'),
      hasNpcs: ['schoolgirl_npc_a', 'schoolgirl_npc_b', 'schoolgirl_npc_c'].every(
        (id) => !!session?.doc?.entities?.find((e) => e.id === id),
      ),
    };
  `);
  console.log('[scene]', JSON.stringify(sceneInfo));
  assert.equal(sceneInfo.hasPlayer, true, 'Playground must have player_schoolgirl');

  // 3. Enter PIE mode and wait for idle readiness
  console.log('[pie] Entering Play Mode...');
  await evalJs(`await window.__testEngine.enterPlayMode();`);
  await waitUntil(
    `(() => {
      const engine = window.__testEngine;
      const tel = engine.kernel.readTelemetry();
      return engine.getSnapshot().playState === 'playing' && tel[2] > 0.35 && !!window.__jumpSlamSpy?.lastStep?.playerPos;
    })()`,
    60000,
    150,
    'pie-idle-ready',
  );
  await waitFrames(5);

  // Frame camera at a lower, closer 3/4 action-camera angle looking across SchoolGirl toward the NPC group:
  // dx = -95 rotates slightly to the right side of SchoolGirl (so she leaps across screen toward upper-left/center),
  // dy = +45 lowers pitch closer to action eye-level so the vertical jump height arc & vertical Qi eruption plume read clearly!
  await evalJs(`
    const engine = window.__testEngine;
    engine.orbitEditorCamera(-95, 55);
  `);
  await waitFrames(8);

  // Aim pointer toward flat open floor right between schoolgirl_npc_a (-1.07, 0, -0.4) & schoolgirl_npc_b (0.73, 0, 0.25)
  // Search a small grid on the canvas for an aim point near (x ~ +0.3, z ~ +0.8) so she leaps 4.5m across flat ground
  // and hits multiple NPCs cleanly!
  const aimResult = await evalJs(`
    const engine = window.__testEngine;
    const canvas = engine.getCanvasElement();
    const rect = canvas.getBoundingClientRect();
    let best = null;
    const targetX = 0.25;
    const targetZ = 0.6;
    for (const fx of [0.35, 0.42, 0.48, 0.54, 0.60, 0.66]) {
      for (const fy of [0.36, 0.44, 0.52, 0.60]) {
        canvas.dispatchEvent(new PointerEvent('pointermove', {
          clientX: rect.left + rect.width * fx,
          clientY: rect.top + rect.height * fy,
          bubbles: true,
        }));
        await new Promise((r) => requestAnimationFrame(r));
        await new Promise((r) => requestAnimationFrame(r));
        const aim = window.__jumpSlamSpy.lastStep?.aimWorldPos;
        if (aim) {
          const err = Math.hypot(aim[0] - targetX, aim[2] - targetZ);
          if (!best || err < best.err) {
            best = { fx, fy, aim: [...aim], err };
          }
        }
      }
    }
    if (best) {
      canvas.dispatchEvent(new PointerEvent('pointermove', {
        clientX: rect.left + rect.width * best.fx,
        clientY: rect.top + rect.height * best.fy,
        bubbles: true,
      }));
      await new Promise((r) => requestAnimationFrame(r));
      await new Promise((r) => requestAnimationFrame(r));
    }
    return best;
  `);
  console.log('[aim-calibrated]', JSON.stringify(aimResult));

  const beforeState = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const spy = window.__jumpSlamSpy;
    return {
      simTime: Number(tel[2].toFixed(4)),
      playerPos: [Number(tel[4].toFixed(3)), Number(tel[5].toFixed(3)), Number(tel[6].toFixed(3))],
      grounded: tel[8],
      vfxParticles: Math.round(tel[14]),
      vfxInstances: Math.round(tel[15]),
      aimWorldPos: spy.lastStep?.aimWorldPos ?? null,
      cameraYaw: spy.lastStep?.cameraYaw ?? null,
      dynamicPositions: JSON.parse(JSON.stringify(spy.dynamicPositions)),
    };
  `);
  console.log('[before]', JSON.stringify(beforeState));

  const advanceToSimTimeAndPause = async (targetSimTime, timeScale = 0.25) => {
    await evalJs(`
      window.__testEngine.setTimeScale(${timeScale});
      await window.__testEngine.enterPlayMode();
    `);
    const startWall = Date.now();
    while (Date.now() - startWall < 35000) {
      const t = await evalJs(`return window.__testEngine.kernel.readTelemetry()[2];`);
      if (t >= targetSimTime) break;
      await sleep(30);
    }
    await evalJs(`window.__testEngine.pausePlayMode();`);
    await waitFrames(4);
    return await evalJs(`
      const tel = window.__testEngine.kernel.readTelemetry();
      const spy = window.__jumpSlamSpy;
      return {
        simTime: Number(tel[2].toFixed(4)),
        actionTime: spy.lastStep?.actionState?.active ? Number(spy.lastStep.actionState.time.toFixed(4)) : null,
        playerPos: [Number(tel[4].toFixed(3)), Number(tel[5].toFixed(3)), Number(tel[6].toFixed(3))],
        speedH: Number(tel[7].toFixed(3)),
        grounded: tel[8],
        vfxParticles: Math.round(tel[14]),
        vfxInstances: Math.round(tel[15]),
      };
    `);
  };

  // Capture Shot 1: Idle before pressing F
  const shot1 = await capturePng('jumpslam-01-before.png');

  // Trigger KeyF
  await evalJs(`
    window.__jumpSlamSpy.recording = true;
    window.__testEngine.setTimeScale(0.35);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', bubbles: true }));
    window.__testEngine.setPieScriptKey('KeyF', true);
  `);

  await waitUntil(
    `window.__jumpSlamSpy.commands.some((c) => c.cmd.type === 'PlayPiePlayerAction' && String(c.cmd.clipPath || '').includes('JumpSlam'))`,
    15000,
    30,
    'jumpslam-activate',
  );

  await evalJs(`
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyF', key: 'f', bubbles: true }));
    window.__testEngine.setPieScriptKey('KeyF', false);
  `);

  const activateInfo = await evalJs(`
    return window.__jumpSlamSpy.commands.find(
      (c) => c.cmd.type === 'PlayPiePlayerAction' && String(c.cmd.clipPath || '').includes('JumpSlam'),
    );
  `);
  console.log('[activate]', JSON.stringify(activateInfo));
  const t0 = activateInfo.simTime;
  const speedScale = Number(activateInfo.cmd?.playRate) > 0 ? Number(activateInfo.cmd.playRate) : 1.0;

  // Capture Shot 2: Midair leap apex (~0.53s / speedScale -> apex is 0.558s base montage)
  const midairState = await advanceToSimTimeAndPause(t0 + 0.53 / speedScale, 0.25);
  const shot2 = await capturePng('jumpslam-02-midair.png');
  console.log('[shot2 midair]', JSON.stringify(midairState));

  // Advance until SpawnPieVfx for JumpSlam_Impact fires, then pause right at ignition (+0.04s after slam)
  const ignitionState = await advanceToSimTimeAndPause(t0 + 0.791 / speedScale + 0.04, 0.2);
  const shot3 = await capturePng('jumpslam-03-impact-ignition.png');
  console.log('[shot3 ignition]', JSON.stringify(ignitionState));

  const impactVfxCmd = await evalJs(`
    return window.__jumpSlamSpy.commands.find(
      (c) => c.cmd.type === 'SpawnPieVfx' && String(c.cmd.assetPath || '').includes('JumpSlam_Impact'),
    ) || null;
  `);
  console.log('[impactVfxCmd]', JSON.stringify(impactVfxCmd));

  const tImpact = impactVfxCmd ? impactVfxCmd.simTime : t0 + 0.791 / speedScale;

  // Capture Shot 4: Peak shockwave & eruption (~0.18s after slam -> Beat 1-2 double rings, fissure, plume, bolts, cyan damage numbers)
  const shockwaveState = await advanceToSimTimeAndPause(tImpact + 0.18, 0.2);
  const shot4 = await capturePng('jumpslam-04-impact-shockwave.png');
  console.log('[shot4 shockwave]', JSON.stringify(shockwaveState));

  // Capture Shot 5: Aftermath (~0.52s after slam -> Beat 3 shards, swirling embers, recovery stand-up)
  const aftermathState = await advanceToSimTimeAndPause(tImpact + 0.52, 0.3);
  const shot5 = await capturePng('jumpslam-05-aftermath.png');
  console.log('[shot5 aftermath]', JSON.stringify(aftermathState));

  // Let montage complete cleanly to idle
  await advanceToSimTimeAndPause(t0 + 1.95, 0.8);

  const finalDiag = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const spy = window.__jumpSlamSpy;
    const { dojoConsole } = await import('/src/engine/ConsoleStore.ts');
    const dojoConsoleErrors = dojoConsole
      .getEntries()
      .filter((e) => e.level === 'error')
      .map((e) => ({ source: e.source, message: e.message }));
    return {
      finalPos: [Number(tel[4].toFixed(3)), Number(tel[5].toFixed(3)), Number(tel[6].toFixed(3))],
      dynamicPositionsAfter: JSON.parse(JSON.stringify(spy.dynamicPositions)),
      commands: spy.commands,
      damageNumbers: spy.damageNumbers,
      sampleCount: spy.playerSamples.length,
      peakVfxParticles: Math.max(0, ...spy.playerSamples.map((s) => s.vfxParticles)),
      peakVfxInstances: Math.max(0, ...spy.playerSamples.map((s) => s.vfxInstances)),
      webgpuErrors: window.__webgpuErrors,
      dojoConsoleErrors,
    };
  `);

  await evalJs(`window.__testEngine.exitPlayMode();`);
  await waitFrames(3);

  const dx = finalDiag.finalPos[0] - beforeState.playerPos[0];
  const dz = finalDiag.finalPos[2] - beforeState.playerPos[2];
  const combatDisplacement = Number(Math.hypot(dx, dz).toFixed(3));

  // Pass B: Re-enter PIE cleanly and verify unobstructed open-ground full leap displacement (~4.5m) & whiff VFX/shake
  console.log('[pass-b] Re-entering PIE for unobstructed open-ground 4.5m leap & whiff check...');
  await evalJs(`
    window.__jumpSlamSpy.commands.length = 0;
    window.__jumpSlamSpy.damageNumbers.length = 0;
    window.__jumpSlamSpy.playerSamples.length = 0;
    window.__jumpSlamSpy.recording = false;
    window.__testEngine.setTimeScale(1.0);
    await window.__testEngine.enterPlayMode();
  `);
  await waitUntil(
    `(() => {
      const engine = window.__testEngine;
      const tel = engine.kernel.readTelemetry();
      return engine.getSnapshot().playState === 'playing' && tel[2] > 0.25 && !!window.__jumpSlamSpy?.lastStep?.playerPos;
    })()`,
    60000,
    150,
    'pie-pass-b-ready',
  );
  await waitFrames(4);

  // Orbit toward open flat ground (-X / -Z away from NPCs and gym obstacles)
  await evalJs(`
    window.__testEngine.orbitEditorCamera(180, 0);
  `);
  await waitFrames(6);

  const openBefore = await evalJs(`
    const engine = window.__testEngine;
    const canvas = engine.getCanvasElement();
    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new PointerEvent('pointermove', {
        clientX: rect.left + rect.width * 0.5,
        clientY: rect.top + rect.height * 0.5,
        bubbles: true,
      }));
    }
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => requestAnimationFrame(r));
    const tel = engine.kernel.readTelemetry();
    return {
      simTime: Number(tel[2].toFixed(4)),
      playerPos: [Number(tel[4].toFixed(3)), Number(tel[5].toFixed(3)), Number(tel[6].toFixed(3))],
      aimWorldPos: window.__jumpSlamSpy.lastStep?.aimWorldPos ?? null,
    };
  `);

  await evalJs(`
    window.__testEngine.setTimeScale(1.0);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', bubbles: true }));
    window.__testEngine.setPieScriptKey('KeyF', true);
  `);
  await waitUntil(
    `window.__jumpSlamSpy.commands.some((c) => c.cmd.type === 'PlayPiePlayerAction' && String(c.cmd.clipPath || '').includes('JumpSlam'))`,
    15000,
    30,
    'pass-b-activate',
  );
  await evalJs(`
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyF', key: 'f', bubbles: true }));
    window.__testEngine.setPieScriptKey('KeyF', false);
  `);
  const passBActivate = await evalJs(`
    return window.__jumpSlamSpy.commands.find(
      (c) => c.cmd.type === 'PlayPiePlayerAction' && String(c.cmd.clipPath || '').includes('JumpSlam'),
    );
  `);
  await waitUntil(
    `window.__testEngine.kernel.readTelemetry()[2] >= ${passBActivate.simTime + 1.05}`,
    30000,
    50,
    'pass-b-landed',
  );
  await waitFrames(3);

  const openAfter = await evalJs(`
    const engine = window.__testEngine;
    const tel = engine.kernel.readTelemetry();
    const spy = window.__jumpSlamSpy;
    const { dojoConsole } = await import('/src/engine/ConsoleStore.ts');
    const dojoConsoleErrors = dojoConsole
      .getEntries()
      .filter((e) => e.level === 'error')
      .map((e) => ({ source: e.source, message: e.message }));
    return {
      playerPos: [Number(tel[4].toFixed(3)), Number(tel[5].toFixed(3)), Number(tel[6].toFixed(3))],
      impactVfx: spy.commands.find((c) => c.cmd.type === 'SpawnPieVfx' && String(c.cmd.assetPath || '').includes('JumpSlam_Impact')) || null,
      cameraShake: spy.commands.find((c) => c.cmd.type === 'PlayPieCameraShake') || null,
      webgpuErrors: window.__webgpuErrors,
      dojoConsoleErrors,
    };
  `);
  await evalJs(`window.__testEngine.exitPlayMode();`);
  await waitFrames(3);

  const openDx = openAfter.playerPos[0] - openBefore.playerPos[0];
  const openDz = openAfter.playerPos[2] - openBefore.playerPos[2];
  const openGroundDisplacement = Number(Math.hypot(openDx, openDz).toFixed(3));
  console.log(`[pass-b] Unobstructed displacement = ${openGroundDisplacement}m`, JSON.stringify({ openBefore, openAfter }));

  const impulseCmds = finalDiag.commands.filter((c) => c.cmd.type === 'ApplyPieEntityImpulse');
  const shakeCmds = finalDiag.commands.filter((c) => c.cmd.type === 'PlayPieCameraShake');

  const report = {
    sceneInfo,
    aimResult,
    beforeState,
    activateInfo,
    impactVfxCmd,
    shots: {
      before: { path: shot1, state: beforeState },
      midair: { path: shot2, state: midairState },
      ignition: { path: shot3, state: ignitionState },
      shockwave: { path: shot4, state: shockwaveState },
      aftermath: { path: shot5, state: aftermathState },
    },
    metrics: {
      combatDisplacement,
      combatDx: Number(dx.toFixed(3)),
      combatDz: Number(dz.toFixed(3)),
      combatFinalPos: finalDiag.finalPos,
      openGroundDisplacement,
      openGroundStartPos: openBefore.playerPos,
      openGroundFinalPos: openAfter.playerPos,
      damageNumberCount: finalDiag.damageNumbers.length,
      damageNumbers: finalDiag.damageNumbers,
      knockbackTargets: impulseCmds.map((c) => ({
        entityId: c.cmd.entityId,
        distance: Number(Math.hypot(c.cmd.displacement[0], c.cmd.displacement[2]).toFixed(3)),
        duration: c.cmd.duration,
      })),
      cameraShakeCount: shakeCmds.length,
      peakVfxParticles: finalDiag.peakVfxParticles,
      peakVfxInstances: finalDiag.peakVfxInstances,
      commandCount: finalDiag.commands.length,
      commands: finalDiag.commands,
    },
    errors: {
      consoleErrors,
      pageExceptions,
      httpErrors,
      webgpuErrors: openAfter.webgpuErrors,
      dojoConsoleErrors: openAfter.dojoConsoleErrors,
    },
  };

  const reportPath = path.join(outDir, 'verify-jump-slam-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('\n=== JUMP SLAM VERIFICATION REPORT ===');
  console.log(JSON.stringify(report, null, 2));

  assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(pageExceptions.length, 0, `Page exceptions: ${JSON.stringify(pageExceptions)}`);
  assert.equal(httpErrors.length, 0, `HTTP 4xx/5xx errors: ${JSON.stringify(httpErrors)}`);
  assert.equal(openAfter.webgpuErrors.length, 0, `WebGPU errors: ${JSON.stringify(openAfter.webgpuErrors)}`);
  assert.equal(openAfter.dojoConsoleErrors.length, 0, `DojoConsole errors: ${JSON.stringify(openAfter.dojoConsoleErrors)}`);
  assert(impactVfxCmd !== null, 'VFX_Qi_JumpSlam_Impact must be spawned on combat slam');
  assert(openAfter.impactVfx !== null, 'VFX_Qi_JumpSlam_Impact must be spawned on open-ground slam');
  assert(openAfter.cameraShake !== null, 'JumpSlamImpact camera shake must fire on slam');
  assert(
    combatDisplacement >= 2.2,
    `Expected combat leap into NPC cluster >= 2.2m, got ${combatDisplacement}m`,
  );
  assert(
    openGroundDisplacement >= 3.5 && openGroundDisplacement <= 4.8,
    `Expected unobstructed forward displacement ~3.5-4.5m, got ${openGroundDisplacement}m`,
  );
  assert(
    finalDiag.damageNumbers.length >= 2,
    `Expected multi-target AoE floating damage numbers (>= 2), got ${finalDiag.damageNumbers.length}`,
  );
  for (const d of finalDiag.damageNumbers) {
    assert.equal(d.value, 30, `Expected JumpSlam damage = 30, got ${d.value}`);
    assert.equal(d.colorHex, '0x4de1ffff', `Expected cyan lightning damage color 0x4de1ffff, got ${d.colorHex}`);
  }
  assert(
    impulseCmds.length >= 2,
    `Expected multi-target radial knockback impulses (>= 2), got ${impulseCmds.length}`,
  );

  console.log('\nPASS: All automated JumpSlam WebGPU combat, open-ground displacement, VFX, and zero-error gates passed!');
} finally {
  await cleanup();
}
