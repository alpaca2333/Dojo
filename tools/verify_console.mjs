/** Console level / capture regression checks. Run: node tools/verify_console.mjs */
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  cacheDir: '.tmp/console/vite',
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true },
});
const originalWindow = globalThis.window;
const originalWarn = console.warn;
const originalError = console.error;
try {
  const { dojoConsole } = await vite.ssrLoadModule('/src/engine/ConsoleStore.ts');
  let notifications = 0;
  const unsubscribe = dojoConsole.subscribe(() => notifications++);
  const initialSnapshot = dojoConsole.getSnapshot();
  assert.equal(dojoConsole.isVerboseEnabled(), false);
  assert.equal(dojoConsole.verbose('wasm', 'test', 'disabled'), undefined);
  assert.equal(dojoConsole.log('verbose', 'engine', 'test', 'also disabled'), undefined);
  assert.strictEqual(dojoConsole.getSnapshot(), initialSnapshot);
  assert.equal(notifications, 0);

  const info = dojoConsole.info('engine', 'test', 'info');
  assert.equal(info.id, 1, 'Dropped output must not allocate entry IDs');
  assert.equal(notifications, 1);
  dojoConsole.setVerboseEnabled(true);
  assert.equal(dojoConsole.isVerboseEnabled(), true);
  assert.equal(notifications, 2);
  assert.strictEqual(dojoConsole.getSnapshot()[0], info);
  dojoConsole.setVerboseEnabled(true);
  assert.equal(notifications, 2, 'Unchanged toggle must not notify');

  // Browser console has no verbose method: only warning/error are mirrored.
  const mirrored = [];
  globalThis.window = {};
  console.warn = (...args) => mirrored.push(['warn', ...args]);
  console.error = (...args) => mirrored.push(['error', ...args]);
  const verbose = dojoConsole.verbose('wasm', 'test', 'details', { code: 'DETAIL' });
  assert.equal(verbose.level, 'verbose');
  assert.equal(verbose.category, 'wasm');
  assert.equal(verbose.code, 'DETAIL');
  dojoConsole.info('engine', 'test', 'normal');
  dojoConsole.warn('engine', 'test', 'warning');
  dojoConsole.error('engine', 'test', 'error');
  assert.deepEqual(mirrored.map(([level]) => level), ['warn', 'error']);
  assert.equal(dojoConsole.getErrorCount(), 1);
  assert.deepEqual(
    dojoConsole.getEntries().filter((entry) => entry.level === 'verbose'), [verbose],
  );

  const beforeDisable = dojoConsole.getSnapshot();
  dojoConsole.setVerboseEnabled(false);
  assert.strictEqual(dojoConsole.getSnapshot(), beforeDisable, 'Disabling retains history');
  const beforeDrop = notifications;
  dojoConsole.verbose('wasm', 'test', 'disabled again');
  assert.equal(notifications, beforeDrop);
  assert.strictEqual(dojoConsole.getSnapshot(), beforeDisable);

  dojoConsole.setVerboseEnabled(true);
  dojoConsole.clear();
  assert.equal(dojoConsole.isVerboseEnabled(), true, 'Clear only clears entries');
  assert.equal(dojoConsole.getErrorCount(), 0);
  assert.equal(dojoConsole.getEntries().length, 0);
  dojoConsole.error('engine', 'test', 'evicted error');
  for (let i = 0; i < 2000; i++) dojoConsole.verbose('engine', 'test', `details ${i}`);
  assert.equal(dojoConsole.getEntries().length, 2000, 'Verbose shares the bounded log buffer');
  assert.equal(dojoConsole.getErrorCount(), 0, 'Evicted errors must not leave a stale badge');
  assert.equal(dojoConsole.getRecent(2).length, 2);
  dojoConsole.setVerboseEnabled(false);
  dojoConsole.clear();
  unsubscribe();
  console.log('PASS: Verbose defaults off, capture toggle, history, notifications, bounds and DevTools mirroring.');
} finally {
  console.warn = originalWarn;
  console.error = originalError;
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
  await vite.close();
}
