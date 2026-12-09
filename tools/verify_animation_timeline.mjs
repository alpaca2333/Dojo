import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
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
} finally {
  await vite.close();
}
