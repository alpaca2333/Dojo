// CPU-only contracts; browser/WebGPU smoke testing is also required for render switches.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
const vite = await createServer({ configFile: false, cacheDir: '.tmp/render-performance/vite',
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false } });
try {
  const { DEFAULT_RENDER_FEATURES: defaults, effectiveRenderFeatures, validateRenderFeatures } =
    await vite.ssrLoadModule('/src/engine/render/RenderFeatures.ts');
  const { TimingWindow } = await vite.ssrLoadModule('/src/engine/render/RenderPerformance.ts');
  assert.ok(Object.isFrozen(defaults));
  assert.equal(defaults.msaa, false, 'default must not allocate multisampled attachments');
  assert.equal(defaults.fxaa, true, 'FXAA is the default anti-aliasing');
  const msaa = { ...defaults, msaa: true };
  assert.equal(effectiveRenderFeatures(msaa).fxaa, false, 'MSAA and FXAA must not stack');
  assert.equal(msaa.fxaa, true, 'retain the requested choice');
  assert.equal(effectiveRenderFeatures({ ...msaa, msaa: false }).fxaa, true);
  assert.equal(effectiveRenderFeatures({ ...defaults, fxaa: false }).fxaa, false);
  const off = { ...defaults, hdr: false };
  assert.equal(effectiveRenderFeatures(off).bloom, false);
  assert.equal(effectiveRenderFeatures(off).tonemapping, false);
  assert.equal(off.bloom, true, 'dependency changes must not destroy requested values');
  assert.equal(effectiveRenderFeatures({ ...off, hdr: true }).bloom, true);
  assert.equal(validateRenderFeatures({ ...defaults, renderScale: NaN }).renderScale, 1);
  assert.equal(validateRenderFeatures({ ...defaults, renderScale: 0 }).renderScale, .25);
  assert.equal(validateRenderFeatures({ ...defaults, renderScale: 4 }).renderScale, 1);
  const window = new TimingWindow();
  for (let i = 0; i < 240; i++) window.push(8);
  window.push(100);
  assert.equal(window.summary().count, 240);
  assert.equal(window.summary().max, 100);
  assert.equal(window.summary().p99, 8);
  for (let i = 0; i < 240; i++) window.push(12);
  assert.equal(window.summary().mean, 12);
  assert.equal(window.summary().p99, 12);
  window.push(NaN); window.push(-1); window.push(0);
  assert.equal(window.summary().mean, 12);
  window.reset();
  assert.equal(window.summary().count, 0);
  assert.ok(Number.isNaN(window.summary().mean));
  console.log('PASS: rendering defaults, dependent features, resolution validation and bounded timing statistics.');
} finally { await vite.close(); }
