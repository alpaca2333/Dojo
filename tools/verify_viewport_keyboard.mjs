// Run: node tools/verify_viewport_keyboard.mjs (no GPU or running editor required).
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  cacheDir: '.tmp/viewport-keyboard/vite',
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false },
});
try {
  const { ViewportInputController } = await vite.ssrLoadModule('/src/ui/viewport/ViewportInputController.ts');
  const { InputKeyMask } = await vite.ssrLoadModule('/src/engine/runtime/RuntimeProtocol.ts');
  const { Jump, None } = InputKeyMask;

  class TestElement extends EventTarget {
    style = {};
    constructor(tagName) {
      super();
      this.tagName = tagName;
    }
    closest(selectors) {
      return selectors.split(',').includes(this.tagName.toLowerCase()) ? this : null;
    }
  }
  globalThis.Element = TestElement;
  globalThis.window = new EventTarget();
  globalThis.document = { activeElement: null };
  const frames = [];
  const scriptKeys = [];
  let play = 'playing';
  let mode = 'scene_editor';
  let toggles = 0;
  const controller = new ViewportInputController(new TestElement('DIV'), {
    setPieScriptKey: (...args) => scriptKeys.push(args),
    clearPieScriptKeys() {},
    togglePause() { toggles++; },
  }, { setInput: (frame) => frames.push(frame) }, {
    getMode: () => mode,
    getPlayState: () => play,
  });
  controller.attach();

  function space(type, props = {}, target = null) {
    const event = Object.assign(new Event(type, { cancelable: true }), { code: 'Space', key: ' ', ...props });
    if (target) Object.defineProperty(event, 'target', { value: target });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  assert.equal(space('keydown'), true, 'Jump must cancel the browser keydown default');
  assert.equal(frames.at(-1).keysPressedMask, Jump);
  assert.equal(space('keydown', { repeat: true }), true, 'Holding Space must not scroll');
  assert.equal(frames.at(-1).keysPressedMask, None);
  assert.equal(frames.at(-1).keysDownMask, Jump);
  space('keyup', { code: '' });
  assert.equal(frames.at(-1).keysDownMask, None);
  assert.deepEqual(scriptKeys.at(-1), ['Space', false]);

  assert.equal(space('keydown', { code: 'Unidentified', shiftKey: true }), true);
  assert.equal(frames.at(-1).keysPressedMask, Jump);
  assert.deepEqual(scriptKeys.at(-1), ['Space', true]);
  space('keyup');

  frames.length = 0;
  assert.equal(space('keydown', { ctrlKey: true }), false);
  assert.equal(space('keydown', { metaKey: true }), false);
  assert.equal(space('keydown', {}, new TestElement('BUTTON')), false);
  document.activeElement = new TestElement('INPUT');
  assert.equal(space('keydown'), false);
  document.activeElement = null;
  assert.equal(frames.length, 0);

  play = 'edit';
  assert.equal(space('keydown'), false, 'Unclaimed keys must remain native in scene edit mode');
  mode = 'anim_editor';
  assert.equal(space('keydown', { code: '' }), true);
  assert.equal(toggles, 1);
  assert.equal(space('keydown', {}, new TestElement('BUTTON')), false);
  assert.equal(toggles, 1);
  controller.detach();
  console.log('PASS: viewport Space suppression, jump edge/release, iPad key fallback, and focused controls.');
} finally {
  await vite.close();
}
