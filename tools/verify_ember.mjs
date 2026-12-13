import assert from 'node:assert/strict';
import { createServer } from 'vite';
import path from 'node:path';

const server = await createServer({
  configFile: false,
  resolve: { alias: { 'dojo/script': path.resolve('src/engine/scripting/sdk.ts') } },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const random = Math.random;
try {
  let seed = 83;
  Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const load = (name) => server.ssrLoadModule(`/src/game/ink/${name}.ts`);
  const { mount } = await load('host');
  const { Actor } = await load('combat');
  const { skills, keys } = await load('skills');
  const { reactions } = await load('runes/index');
  const { rooms } = await load('content');
  seed = 83;
  const taps = new Set(),
    axis = { x: 0, y: 0 };
  let attacking = false;
  const input = {
    isKeyDown: (c) => attacking && c === 'KeyJ',
    wasKeyPressed: (c) => taps.has(c),
    getAimWorldPosition: () => null,
    getMoveAxis: () => axis,
    getCameraYaw: () => 0,
  };
  const step = (h) => {
    h.step(1 / 120);
    taps.clear();
  };
  assert.equal(skills.length, 12);
  assert.equal(new Set(rooms.flat(2)).size, 14);
  for (const [id, [name, capacity]] of skills.entries()) {
    let cues = 0;
    const h = mount(input, () => cues++),
      g = h.run;
    assert.equal(g.kit.used, 0);
    g.start();
    g.kit.selected = id;
    for (let i = 0; i < 4; i++) g.kit.toggle(i, g.budget);
    assert.equal(g.kit.used, capacity);
    assert.ok(capacity >= 1 && capacity <= 3);
    const e = new Actor(0, 805, 460);
    e.hp = e.maxHp = 20000;
    g.enemies = [e];
    g.rage = 100;
    taps.add(`Digit${1 + Math.floor(id / 4)}`);
    taps.add(`Key${keys[id % 4]}`);
    step(h);
    if (id % 4 === 3) assert.equal(g.rage, 0);
    else assert.ok(g.kit.cd[id] > 0);
    for (let i = 0; i < 172; i++) step(h);
    assert.ok(e.hp < e.maxHp && cues > 1, name);
    assert.ok(g.runes.status(e).length > 0, `${name} must carry inscriptions`);
    h.dispose();
  }
  assert.equal(reactions.length, 6);
  for (const [a, b, label] of reactions) {
    const h = mount(input),
      g = h.run;
    g.start();
    const e = new Actor(10, 630, 440);
    g.enemies = [e, new Actor(0, 710, 440)];
    g.runes.inflict(g, e, [a]);
    g.runes.tick(g, 0.5);
    g.runes.inflict(g, e, [b]);
    assert.ok(
      g.fx.some((f) => f.text === label),
      label,
    );
    if (label === '霜狱') assert.ok(g.runes.frozen(e));
    if (label === '疫弧') assert.ok(g.runes.status(g.enemies[1]).includes(3));
    g.runes.tick(g, 6);
    assert.equal(g.runes.status(e).length, 0);
    h.dispose();
  }
  attacking = true;
  for (let w = 0; w < 3; w++) {
    const h = mount(input),
      g = h.run;
    g.p.weapon = w;
    g.start();
    for (const [slot, el] of [
      [0, 1],
      [0, 2],
      [1, 0],
      [2, 3],
    ]) {
      g.kit.selected = w * 4 + slot;
      g.kit.toggle(el, g.budget);
    }
    let phases = 0;
    for (let f = 1; f < 120 * 300 && g.mode !== 'win' && g.mode !== 'dead'; f++) {
      if (g.mode === 'draft') {
        g.pick(0);
        assert.equal(g.mode, 'forge');
        g.mode = 'play';
      }
      const e = g.nearest(g.p);
      axis.x = axis.y = 0;
      if (e) {
        const a = Math.atan2(e.y - g.p.y, e.x - g.p.x);
        const approach = Math.hypot(g.p.x - e.x, g.p.y - e.y) > (w ? 460 : 68);
        if (approach || w) {
          axis.x = approach ? Math.cos(a) : -Math.sin(a);
          axis.y = approach ? Math.sin(a) : Math.cos(a);
        }
      }
      for (const boss of g.enemies) if (boss.kind === 13) phases |= 1 << boss.phase;
      if (f % 29 === 0) taps.add('KeyK');
      if (f % 43 === 0) taps.add('KeyF');
      if (f % 61 === 0) taps.add('KeyQ');
      if (f % 47 === 0) taps.add('KeyE');
      if (f % 180 === 0) taps.add('Space');
      step(h);
      assert.ok(Number.isFinite(g.p.hp) && Number.isFinite(g.p.x) && Number.isFinite(g.p.y));
    }
    assert.equal(g.mode, 'win', `weapon ${w} stopped in room ${g.room + 1}`);
    assert.equal(phases, 7);
    assert.equal(g.perks.size, 8);
    console.log(
      `PASS weapon ${w}: ${g.kills} kills, all nine rooms, three boss phases in ${g.time.toFixed(1)} simulated seconds`,
    );
    h.dispose();
  }
  console.log('PASS: 12 skills, slot limits, six reactions, three fresh Dojo runs.');
} finally {
  Math.random = random;
  await server.close();
}
