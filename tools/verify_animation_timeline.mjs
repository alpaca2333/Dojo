import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null },
  optimizeDeps: { noDiscovery: true },
  appType: 'custom',
});
try {
  const { findTimelineCurveKey: hit } = await vite.ssrLoadModule('/src/ui/editors/AnimTimelineCurve.tsx');
  const key = (id, time, value = 0.5) => ({ id, time, value, interp: 'linear' });
  const keys = [key('left', 0, 1), key('middle', 5), key('overlap', 5), key('right', 10, 0)];
  assert.equal(hit([], 10, 100, 54, 50, 27), undefined);
  assert.equal(hit(keys, 10, 0, 54, 50, 27), undefined);
  assert.equal(hit(keys, 10, 100, 54, 0, 0)?.id, 'left');
  assert.equal(hit(keys, 10, 100, 54, 100, 54)?.id, 'right');
  assert.equal(hit(keys, 10, 100, 54, 50, 27)?.id, 'overlap', 'Later keys retain DOM stacking priority');
  assert.equal(hit(keys, 10, 100, 54, 55, 27), undefined);
  assert.equal(hit(keys, 10, 100, 54, 55, 27, 'middle')?.id, 'middle', 'Selected keys keep their larger hit box');
  assert.equal(hit(keys, 10, 100, 54, 50, 33), undefined);

  // Compare indexed picking to the old rectangular boxes at several widths/zooms.
  let seed = 7;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const dense = Array.from({ length: 1504 }, (_, i) => key(String(i), random() * 10, random() * 2 - 0.5))
    .sort((a, b) => a.time - b.time);
  for (const width of [120, 480, 1920]) {
    for (let i = 0; i < 1500; i++) {
      const x = random() * width;
      const y = random() * 54;
      const selected = dense[i % dense.length].id;
      const expected = dense.findLast((k) => {
        const radius = k.id === selected ? 5.2 : 4;
        return Math.abs(x - k.time / 10 * width) <= radius &&
          Math.abs(y - (1 - Math.max(0, Math.min(1, k.value))) * 54) <= radius;
      });
      assert.equal(hit(dense, 10, width, 54, x, y, selected)?.id, expected?.id);
    }
  }
  // A local query must not scan the full collection.
  const large = Array.from({ length: 100000 }, (_, i) => key(String(i), i));
  let reads = 0;
  const indexed = new Proxy(large, { get(target, prop) {
    if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
    return Reflect.get(target, prop);
  } });
  assert.equal(hit(indexed, 100000, 100000, 54, 50000.25, 27)?.id, '50004');
  assert.ok(reads < 100, `Expected local indexed access, got ${reads} reads`);
  console.log('PASS: Timeline curve picking, overlap, selected radius, clamped values, zoom and dense-key indexing.');

  const { DojoEngine } = await vite.ssrLoadModule('/src/engine/DojoEngine.ts');
  const { TelemetrySlot } = await vite.ssrLoadModule('/src/engine/runtime/RuntimeProtocol.ts');
  const commands = [];
  const registeredVfx = new Map();
  const telemetry = new Float32Array(64);
  let tick;
  let now = performance.now();
  globalThis.requestAnimationFrame = callback => { tick = callback; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  const engine = new DojoEngine();
  try {
    engine.kernel.sendCommand = command => commands.push(command);
    engine.kernel.readTelemetry = () => telemetry;
    engine.assetBridge.registerVfx = (key, json) => registeredVfx.set(key, JSON.parse(json));
    const frame = time => {
      telemetry[TelemetrySlot.ActiveClipTime] = time;
      telemetry[TelemetrySlot.ActiveClipDuration] = 1;
      tick(now += 100);
    };

    const clip = {
      assetPath: 'animations/OneShot.danim', duration: 1, loop: false,
      rootMotionAxes: { xz: true, y: false, yaw: true },
      danimDoc: { loop: false, notifyStates: [], curves: [], notifies: [
        { id: 'start', time: 0, minWeight: 0, type: 'Test', payload: {} },
        { id: 'end', time: 1, minWeight: 0, type: 'Test', payload: {} },
      ] },
    };
    engine.activatePreviewSession(clip.assetPath, 'anim_editor');
    engine.setEditorClip(clip);
    assert.equal(commands.find(cmd => cmd.type === 'SetAnimationPreview').clip.looping, true);
    frame(1);
    assert.equal(engine.getSnapshot().paused, false, 'A one-shot asset must not stop the preview at the end');
    frame(0.125);
    assert.equal(engine.getSnapshot().currentTime, 0.125);
    assert.equal(engine.getSnapshot().recentNotifyLogs[0].id, 'start', 'The next cycle fires starting notifies');
    engine.seekEditorClip(1);
    frame(1);
    assert.equal(engine.getSnapshot().currentTime, 1, 'Paused scrubbing can still reach the last frame');
    assert.equal(clip.loop, false);

    const vfxPath = 'vfx/OneShot.dvfx.json';
    const vfx = Object.freeze({ duration: 1, loop: false, playbackSpeed: 2 });
    engine.activatePreviewSession(vfxPath, 'vfx_editor');
    engine.setPreviewVfxDoc(vfx);
    const previewKey = commands.find(cmd => cmd.type === 'SpawnPreview' && cmd.ownerId === vfxPath).assetPath;
    assert.notEqual(previewKey, vfxPath, 'The original VFX asset must not be overridden');
    assert.deepEqual(registeredVfx.get(previewKey), { duration: 1, loop: true, playbackSpeed: 1 });
    frame(0.9375);
    assert.equal(engine.getVfxPreviewState().elapsed, 0.9375);
    frame(0.0625);
    assert.equal(engine.getVfxPreviewState().elapsed, 0.0625, 'The VFX playhead follows the wrapped simulation time');
    engine.seekVfxPreview(1);
    frame(1);
    assert.equal(engine.getVfxPreviewState().elapsed, 1);
    console.log('PASS: One-shot animation and VFX assets loop only in preview; playheads follow WASM telemetry.');
  } finally {
    engine.dispose();
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  }
} finally {
  await vite.close();
}
