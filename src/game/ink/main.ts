import { mount } from './host';
import { painter } from './render';
import { Sound } from './sound';
import { viewport } from './world';
const canvas = document.querySelector<HTMLCanvasElement>('#world')!;
const view = viewport(canvas);
const paint = painter(view.ui, view);
const audio = new Sound();
let dirty = true;
const ground = { x: 0, y: 0, z: 0 };
const held = new Set<string>(),
  pressed = new Set<string>(),
  point = { x: 0, y: 0, z: 0 },
  axis = { x: 0, y: 0 };
let mouse = false;
const input = {
  isKeyDown: (code: string) => held.has(code),
  wasKeyPressed: (code: string) => pressed.has(code),
  getCameraYaw: () => 0,
  getAimWorldPosition: () => (mouse ? ground : null),
  getMoveAxis() {
    axis.x = Number(held.has('KeyD')) - Number(held.has('KeyA'));
    axis.y = Number(held.has('KeyS')) - Number(held.has('KeyW'));
    return axis;
  },
};
let world = mount(input, audio.play),
  game = world.run;
function release() {
  held.clear();
  pressed.clear();
  mouse = false;
}
function reset() {
  world.dispose();
  world = mount(input, audio.play);
  game = world.run;
  release();
}
function hover() {
  const { x, y } = point;
  if (game.mode === 'forge') {
    if (y >= 707 && y <= 769 && x >= 1018 && x <= 1331) return 16;
    for (let i = 0; i < 4; i++)
      if (y >= 615 && y <= 669 && x >= 106 + i * 179 && x <= 270 + i * 179) return 12 + i;
    for (let i = 0; i < 12; i++) {
      const dx = x - 106 - Math.floor(i / 4) * 239,
        dy = y - 219 - (i % 4) * 81;
      if (dx >= 0 && dx <= 222 && dy >= 0 && dy <= 72) return i;
    }
  }
  if (game.mode === 'title') {
    if (y > 581 && y < 650 && x > 139 && x < 603) return 3;
    if (y > 448 && y < 498 && x > 139 && x < 605) return Math.floor((x - 139) / 159);
  }
  if (game.mode === 'draft') {
    if (y > 665 && y < 735 && x > 560 && x < 880) return 3;
    for (let i = 0; i < 3; i++) if (y > 248 && y < 624 && Math.abs(x - 326 - i * 394) < 181) return i;
  }
  return -1;
}
function act(code: string) {
  dirty = true;
  audio.enable();
  if (code === 'KeyM') {
    audio.muted = !audio.muted;
    if (audio.out) audio.out.gain.value = audio.muted ? 0 : 0.55;
    return;
  }
  const click = code === 'Mouse0',
    i = click ? hover() : ['Digit1', 'Digit2', 'Digit3'].indexOf(code);
  if (game.mode === 'title') {
    if (i === 3 || code === 'Enter') {
      game.start();
      game.mode = 'forge';
      game.kit.selected = game.p.weapon * 4;
      release();
    } else if (i >= 0) {
      game.p.weapon = i;
      audio.play('swap');
    }
    return;
  }
  if (game.mode === 'forge') {
    const kit = game.kit;
    if (code === 'Enter' || code === 'Tab' || code === 'Escape' || i === 16) {
      game.mode = 'play';
      release();
      return;
    }
    if (click && i >= 0 && i < 12) kit.selected = i;
    else if (code.startsWith('Arrow'))
      kit.selected =
        (kit.selected + ({ ArrowUp: -1, ArrowDown: 1, ArrowLeft: -4, ArrowRight: 4 }[code] ?? 0) + 12) %
        12;
    else {
      const el = click ? i - 12 : code === 'Digit4' ? 3 : i;
      if (el >= 0 && el < 4) kit.toggle(el, game.budget);
    }
    audio.play('swap');
    return;
  }
  if (game.mode === 'play' && code === 'Tab') {
    game.mode = 'forge';
    game.kit.selected = game.p.weapon * 4;
    release();
    return;
  }
  if (game.mode === 'win' || game.mode === 'dead') {
    if (click || code === 'Enter') reset();
    return;
  }
  if (game.mode === 'draft') {
    if (code === 'KeyR' || i === 3) {
      if (game.rerolls) {
        game.rerolls--;
        game.roll();
        audio.play('swap');
      }
    } else if (i >= 0) {
      game.pick(i);
      release();
    }
    return;
  }
  if (code === 'Escape') {
    game.mode = game.mode === 'pause' ? 'play' : 'pause';
    release();
    return;
  }
  if (game.mode === 'pause') {
    if (code === 'KeyR') reset();
    return;
  }
  if (code === 'KeyJ' || code === 'KeyK') mouse = false;
  held.add(code);
  pressed.add(code);
}
window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === 'Space' || e.code === 'Tab') e.preventDefault();
  if (!e.repeat) act(e.code);
});
window.addEventListener('keyup', (e) => held.delete(e.code));
canvas.addEventListener('webglcontextrestored', () => { dirty = true; });
window.addEventListener('blur', () => {
  dirty = true;
  release();
  if (game.mode === 'play') game.mode = 'pause';
});
function locate(e: PointerEvent) {
  const previous = hover();
  const r = canvas.getBoundingClientRect();
  point.x = ((e.clientX - r.left) * 1440) / r.width;
  point.z = point.y = ((e.clientY - r.top) * 810) / r.height;
  mouse = game.mode === 'play' && !held.has('KeyJ');
  if (previous !== hover()) dirty = true;
}
canvas.onpointermove = locate;
canvas.onpointerdown = (e) => {
  locate(e);
  act('Mouse' + e.button);
};
window.onpointerup = (e) => held.delete('Mouse' + e.button);
canvas.oncontextmenu = (e) => e.preventDefault();
let last = performance.now(),
  debt = 0,
  visual = 0;
const dt = 1 / 120;
function frame(now: number) {
  const elapsed = Math.min(0.083, (now - last) / 1000);
  last = now;
  if (game.mode === 'play' || game.mode === 'title' || game.mode === 'draft') {
    visual += elapsed;
    if (game.mode !== 'title') dirty = true;
  }
  if (game.mode === 'play') {
    if (mouse) {
      const uv = view.aim(point.x, point.y);
      ground.x = uv.x;
      ground.z = uv.y;
    }
    audio.music(game.room === 8);
    debt += elapsed;
    while (debt >= dt) {
      world.step(dt);
      pressed.clear();
      debt -= dt;
    }
  } else debt = 0;
  const hot = hover();
  canvas.style.cursor = game.mode === 'play' ? 'none' : hot >= 0 ? 'pointer' : 'default';
  if (dirty || game.mode === 'title') {
    if (canvas.dataset.screen !== game.mode) canvas.dataset.screen = game.mode;
    view.prepare(game, visual);
    if (dirty) paint(game, visual, mouse ? point : null, hot, audio.muted);
    view.present(dirty);
    dirty = false;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
