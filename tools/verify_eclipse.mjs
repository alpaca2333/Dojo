import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { readFileSync, existsSync } from 'node:fs';
const server = await createServer({
  logLevel: 'error',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { BrowserPieScripts } = await server.ssrLoadModule('/src/engine/runtime/BrowserPieScripts.ts');
const { skillFraming, view } = await server.ssrLoadModule('/src/game/view.ts');
const { scriptRegistry } = await server.ssrLoadModule('/src/engine/scripting/ScriptRegistry.ts');
const doc = JSON.parse(readFileSync('assets/scenes/Eclipse.dscene.json', 'utf8'));
const paths = doc.entities.flatMap((e) =>
  e.components.filter((c) => c.type === 'script').map((c) => c.script),
);
await scriptRegistry.preloadAll(paths);
await server.close();
const assets = new Set();
async function session(input) {
  let frames = 0,
    elapsedTime = 0,
    spawns = 0,
    transforms = 0;
  const skillLayers = [];
  const previews = new Map();
  const glints = new Set();
  const sigils = new Map();
  const orbitSpeeds = new Set();
  const landings = [];
  const trails = [];
  const brakes = [];
  let pulseCount = 0;
  const recoveries = [];
  const turns = [];
  const crosswind = [];
  const retreat = [];
  const arrivals = [];
  const chargeCues = [];
  const results = new Map();
  let resultCount = 0;
  const host = new BrowserPieScripts(
    doc.entities,
    (changes) => {
      transforms += changes.length;
      for (const { transform } of changes)
        assert.ok(transform.position.every(Number.isFinite) && transform.rotation.every(Number.isFinite)
          && transform.scale.every(Number.isFinite));
    },
    {
      sendCommand(cmd) {
        if (cmd.type === 'StopPieVfx') {
          previews.delete(cmd.vfxId);
          glints.delete(cmd.vfxId);
          sigils.delete(cmd.vfxId);
          results.delete(cmd.vfxId);
        }
        if (cmd.type === 'SpawnPieVfx') {
          if (cmd.assetPath === 'vfx/Eclipse/footfall.dvfx.json') landings.push(cmd);
          if (cmd.assetPath === 'vfx/Eclipse/silk.dvfx.json') trails.push(cmd);
          if (cmd.assetPath === 'vfx/Eclipse/brake.dvfx.json') brakes.push(cmd);
          if (cmd.assetPath === 'vfx/Eclipse/heartbeat.dvfx.json') pulseCount++;
          if (cmd.assetPath === 'vfx/Eclipse/bank.dvfx.json') turns.push(cmd);
          if (cmd.assetPath === 'vfx/Eclipse/crosswind.dvfx.json') crosswind.push(cmd);
          if (cmd.assetPath === 'vfx/Eclipse/retreat.dvfx.json') retreat.push(cmd);
          if (cmd.assetPath === 'vfx/Eclipse/arrival.dvfx.json') arrivals.push(cmd);
          if (cmd.assetPath === 'vfx/Eclipse/ascend.dvfx.json') chargeCues.push(cmd);
          if (/\/(sunrise|dusk)\.dvfx\.json$/.test(cmd.assetPath)) {
            results.set(cmd.vfxId, cmd.assetPath);
            resultCount++;
          }
          if (cmd.assetPath === 'vfx/Eclipse/glance.dvfx.json') glints.add(cmd.vfxId);
          if (cmd.assetPath === 'vfx/Eclipse/sigil.dvfx.json') {
            assert.equal(cmd.looping, true);
            assert.equal(sigils.size, 0);
            sigils.set(cmd.vfxId, cmd.params.accentColor);
            orbitSpeeds.add(cmd.playbackSpeed);
          }
          if (cmd.assetPath === 'vfx/Eclipse/selection.dvfx.json') {
            previews.set(cmd.vfxId, cmd.params.accentColor);
            assert.equal(previews.size, 1, 'selection trails must never overlap');
          }
          spawns++;
          assets.add(cmd.assetPath);
          if (cmd.assetPath === 'vfx/Eclipse/orbit.dvfx.json' || cmd.assetPath === 'vfx/Eclipse/spin.dvfx.json') {
            skillLayers.push(cmd.assetPath);
          }
          assert.ok(cmd.position.every(Number.isFinite));
        }
      },
    },
  );
  await host.start();
  const hero = host.byId.get('moonbound');
  const scripts = host.runner.getEntityScripts(hero.id);
  assert.equal(scripts.length, 3);
  hero.signals.on('frame', ({ battle }) => {
    frames++;
    for (const e of battle.events) if (e.type === 'renewal') recoveries.push(e);
    assert.ok(battle.events.every((e) => Number.isFinite(e.x + e.z + e.radius + e.duration)));
  });
  return {
    hero,
    part: (id) => host.byId.get(id),
    skillLayers,
    previews,
    glints,
    sigils,
    orbitSpeeds,
    landings,
    trails,
    brakes,
    get pulseCount() { return pulseCount; },
    recoveries,
    turns,
    crosswind,
    retreat,
    arrivals,
    chargeCues,
    results,
    get resultCount() { return resultCount; },
    get battle() {
      return scripts[0].state.battle;
    },
    get spawns() {
      return spawns;
    },
    begin(weapon, seed) {
      hero.signals.emit('begin', { weapon, seed });
    },
    equip(slot, el) {
      hero.signals.emit('socket', { slot, el });
    },
    tick(dt) {
      const target = input.getAimWorldPosition(),
        axis = input.getMoveAxis();
      elapsedTime += dt;
      host.setKey('MouseLeft', input.isKeyDown('MouseLeft'));
      for (const key of ['KeyE', 'KeyQ', 'MouseRight', 'Space']) {
        host.setKey(key, false);
        if (input.wasKeyPressed(key)) host.setKey(key, true);
      }
      host.step({
        dt,
        elapsedTime,
        triggers: [],
        moveAxisX: axis.x,
        moveAxisY: -axis.y,
        keysDownMask: 0,
        keysPressedMask: 0,
        aimWorldPos: target ? [target.x, 0, target.z] : null,
        cameraYaw: 0,
      });
      for (const s of scripts) assert.ok(!s.faulted, s.faultMessage);
    },
    dispose() {
      assert.ok(frames > 0 && transforms > 0);
      host.dispose();
    },
  };
}
const dt = 1 / 120;
const idle = {
  isKeyDown: () => false,
  wasKeyPressed: () => false,
  getMoveAxis: () => ({ x: 0, y: 0 }),
  getAimWorldPosition: () => null,
  getCameraYaw: () => 0,
};
// Exercise the actual PIE hierarchy twice, including the pause/stop boundary.
async function secondaryMotion() {
  const g = await session(idle);
  const eyes = g.part('eyes'), hair = g.part('ponytail'), ribbons = g.part('ribbons');
  let minOpen = 1, separation = 0;
  for (let i = 0; i < 240; i++) {
    g.tick(dt);
    minOpen = Math.min(minOpen, eyes.scale[1]);
    separation = Math.max(separation, Math.abs(hair.rotationDeg[2] - ribbons.rotationDeg[2]));
  }
  assert.ok(minOpen > 0 && minOpen < 0.1 && eyes.scale[1] === 1, 'blink must close and reopen');
  assert.ok(separation > 1, 'ribbons must not be rigidly attached to the ponytail');
  const pose = () => [...eyes.scale, ...hair.rotationDeg, ...ribbons.rotationDeg,
    ...g.part('wisp_l').rotationDeg, ...g.part('wisp_r').rotationDeg];
  const before = pose();
  g.battle.mode = 'pause';
  for (let i = 0; i < 12; i++) g.tick(dt);
  assert.deepEqual(pose(), before);
  g.dispose();
  return before;
}
assert.deepEqual(await secondaryMotion(), await secondaryMotion());
console.log('PASS: blink, ponytail and ribbon motion, pause and deterministic restart.');
{
  const g = await session(idle);
  const left = g.part('wisp_l'), right = g.part('wisp_r');
  const first = g.part('glint_l'), second = g.part('glint_r');
  g.tick(dt);
  g.hero.signals.emit('look', { x: 0, y: 0.4 });
  for (let i = 0; i < 7; i++) g.tick(dt);
  assert.ok(first.enabled && !second.enabled);
  const start = first.position[1];
  for (let i = 0; i < 18; i++) g.tick(dt);
  assert.ok(first.enabled && second.enabled && first.position[1] < start);
  assert.notDeepEqual(left.rotationDeg, right.rotationDeg);
  for (const wisp of [left, right]) {
    assert.deepEqual(wisp.position, [0, 0, 0]);
    assert.ok(wisp.rotationDeg.every((a) => Math.abs(a) <= 14));
  }
  g.begin(0, 42);
  g.tick(dt);
  assert.ok(!first.enabled && !second.enabled);
  g.dispose();
}
console.log('PASS: anchored edge locks, staggered strand glints and menu cleanup.');
{
  const g = await session(idle);
  let minWrist = Infinity, maxWrist = -Infinity;
  for (let i = 0; i < 180; i++) {
    g.tick(dt);
    const roll = g.part('hand').rotationDeg[2];
    minWrist = Math.min(minWrist, roll);
    maxWrist = Math.max(maxWrist, roll);
  }
  assert.ok(maxWrist - minWrist > 24 && g.part('sleeve').rotationDeg[0] < -110);
  g.begin(1, 42);
  g.equip(0, g.battle.offers[0]);
  g.tick(dt);
  assert.ok(Math.abs(g.part('sleeve').rotationDeg[0]) < 15, 'a greeting must never override play');
  assert.equal(g.battle.energy, 35, 'a test recording must not change starting energy');
  g.dispose();
}
console.log('PASS: title greeting and immediate handoff to play.');
for (let w = 0; w < 3; w++) {
  const g = await session(idle);
  g.begin(w, 42);
  const b = g.battle;
  const choose = (el) => g.hero.signals.emit('previewElement', el);
  g.tick(dt);
  const preview = g.part('astrolabe');
  assert.ok(preview.enabled && g.sigils.size === 1);
  assert.equal(b.previewElement, b.offers[0]);
  const count = g.spawns;
  choose(99);
  choose(b.offers[0]);
  g.tick(dt);
  assert.equal(g.spawns, count);
  choose(b.offers[1]);
  choose(b.offers[2]);
  for (let i = 0; i < 30; i++) g.tick(dt);
  assert.equal(g.spawns, count + 1);
  assert.equal(b.time, 0);
  assert.ok(b.sockets.every((slots) => slots.length === 0));
  assert.ok(preview.scale[0] > 1.08);
  assert.ok(g.part('forearm').rotationDeg[0] < -20);
  const color = [...g.sigils.values()][0];
  g.equip(0, b.previewElement);
  g.tick(dt);
  assert.equal(g.sigils.size, 0);
  assert.equal(preview.enabled, false);
  assert.equal(g.arrivals[0].params.accentColor, color);
  assert.deepEqual(b.sockets[0], [b.offers[2]]);
  choose(b.offers[1]);
  assert.equal(b.previewElement, b.offers[2]);
  g.dispose();
}
console.log('PASS: elemental preview, rapid changes, unchanged sockets, matching arrival and cleanup.');
{
  const g = await session(idle);
  g.begin(0, 42);
  const b = g.battle;
  const glyphs = ['rune_frost', 'rune_ember', 'rune_volt', 'rune_bloom'].map(g.part);
  const twists = new Set();
  // Exercise all four valid elements without relying on any single three-choice draw.
  b.offers = [0, 1, 2, 3];
  for (const el of [3, 2, 1, 0]) {
    g.hero.signals.emit('previewElement', el);
    g.tick(dt);
    assert.deepEqual(glyphs.map((glyph) => glyph.enabled), glyphs.map((_, i) => i === el));
    const startSize = glyphs[el].scale[0];
    for (let i = 0; i < 30; i++) g.tick(dt);
    assert.ok(glyphs[el].scale[0] > startSize);
    twists.add(Math.round(g.part('hand').rotationDeg[2]));
    assert.equal(g.sigils.size, 1);
  }
  assert.equal(twists.size, 4);
  assert.equal(g.orbitSpeeds.size, 4);
  g.equip(0, b.previewElement);
  g.tick(dt);
  assert.ok(glyphs.every((glyph) => !glyph.enabled));
  assert.equal(g.sigils.size, 0);
  g.dispose();
}
console.log('PASS: four distinct glyphs, wrist gestures and orbit speeds, exclusive visibility and cleanup.');
{
  const g = await session(idle);
  const look = (x, y) => g.hero.signals.emit('look', { x, y });
  const left = g.part('iris_l'), right = g.part('iris_r');
  g.tick(dt);
  look(0, 0);
  g.tick(dt);
  const lead = left.position[0] + 0.082;
  assert.ok(lead < -0.001 && lead > -0.011);
  for (let i = 0; i < 36; i++) g.tick(dt);
  assert.ok(left.position[0] < -0.092 && right.position[0] < 0.072);
  assert.ok(left.position[1] > 0.003 && right.position[2] > left.position[2]);
  look(2, 2);
  for (let i = 0; i < 36; i++) g.tick(dt);
  assert.ok(left.position[0] > -0.072 && right.position[0] <= 0.0931);
  assert.ok(right.position[1] < -0.003 && right.position[2] < left.position[2]);
  look(NaN, Infinity);
  assert.equal(g.battle.lookX, 0);
  look(0.74, 0.405);
  for (let i = 0; i < 12; i++) g.tick(dt);
  look(1, 0);
  g.tick(dt);
  assert.equal(g.spawns, 0, 'crossing the portrait must not trigger acknowledgement');
  look(0.74, 0.405);
  for (let i = 0; i < 26; i++) { g.tick(dt); look(0.75, 0.41); }
  assert.equal(g.glints.size, 1);
  assert.equal(g.spawns, 1);
  look(0, 1);
  g.tick(dt);
  look(0.74, 0.405);
  for (let i = 0; i < 26; i++) g.tick(dt);
  assert.equal(g.spawns, 1, 're-entry during cooldown cannot replay the sparkle');
  for (let i = 0; i < 155; i++) g.tick(dt);
  assert.equal(g.spawns, 1, 'a stationary pointer must not loop the sparkle');
  assert.equal(g.glints.size, 0);
  look(1, 0);
  look(0.74, 0.405);
  for (let i = 0; i < 25; i++) g.tick(dt);
  assert.equal(g.glints.size, 1);
  g.begin(0, 42);
  g.tick(dt);
  assert.equal(g.glints.size, 0);
  assert.deepEqual(left.position, [-0.082, 0, 0.2]);
  look(0, 1);
  assert.equal(g.battle.lookX, 0);
  g.dispose();
}
console.log('PASS: iris travel limits, mirrored depth, gaze trigger hysteresis and title cleanup.');
for (let weapon = 0; weapon < 3; weapon++) {
  let cast = false;
  const g = await session({ ...idle, wasKeyPressed: (key) => cast && key === 'KeyQ' });
  g.begin(weapon, 42);
  const b = g.battle;
  g.equip(3, b.offers[0]);
  const l = g.part('charge_l'), r = g.part('charge_r');
  for (let i = 0; i < 80; i++) g.tick(dt);
  assert.ok(!l.enabled && !r.enabled);
  b.energy = 99;
  b.hit(b.foes[0], 20, 0);
  g.tick(dt);
  assert.ok(l.enabled && r.enabled && l.scale[0] < 0.2);
  assert.equal(g.chargeCues.length, 1);
  assert.equal(g.chargeCues[0].params.accentColor, `#${b.color(3).toString(16).padStart(6, '0')}`);
  for (let i = 0; i < 27; i++) g.tick(dt);
  assert.ok(l.scale[0] > 1 && g.part('sleeve').rotationDeg[0] < -40);
  assert.equal(l.rotationDeg[2], -r.rotationDeg[2]);
  const paused = [...l.rotationDeg];
  g.hero.signals.emit('pause');
  for (let i = 0; i < 10; i++) g.tick(dt);
  assert.deepEqual(l.rotationDeg, paused);
  g.hero.signals.emit('pause');
  b.foes.length = 0;
  b.second = true;
  g.tick(dt);
  assert.equal(b.mode, 'choose');
  assert.ok(!l.enabled && !r.enabled);
  g.equip(0, b.offers[0]);
  g.tick(dt);
  assert.equal(g.chargeCues.length, 1);
  assert.ok(l.enabled && r.enabled);
  cast = true;
  g.tick(dt);
  cast = false;
  assert.equal(b.hero.action, 3);
  assert.ok(!l.enabled && !r.enabled && g.part('seal').enabled);
  assert.equal(b.readyAt, null);
  b.energy = 100;
  g.tick(dt);
  assert.equal(g.chargeCues.length, 1, 'a full meter during cooldown is not Q-ready');
  assert.ok(!l.enabled && !r.enabled);
  for (let i = 0; i < 123; i++) g.tick(dt);
  assert.equal(g.chargeCues.length, 2);
  assert.ok(l.enabled && r.enabled);
  g.dispose();
}
console.log('PASS: charge threshold, mirrored wings, pause, wave carry, Q release and recharge.');
// The entrance is a presentation pose, not a gameplay action or an input lock.
{
  const g = await session(idle);
  g.begin(0, 42);
  const b = g.battle;
  const first = b.offers[0];
  g.equip(0, 99);
  assert.equal(b.arrivalAt, -1);
  g.equip(0, first);
  g.equip(0, first);
  g.tick(dt);
  assert.ok(g.part('rig').position[1] > 0.22);
  assert.ok(g.part('shoe_l').rotationDeg[0] > g.part('shoe_r').rotationDeg[0]);
  assert.equal(b.hero.action, -1);
  assert.equal(g.arrivals.length, 1);
  assert.equal(g.arrivals[0].params.accentColor, `#${b.color(0).toString(16).padStart(6, '0')}`);
  for (let i = 0; i < 26; i++) g.tick(dt);
  assert.ok(g.part('rig').position[1] < -0.11);
  assert.ok(g.part('skirt').scale[2] > 1.13 && Math.abs(g.part('skirt').rotationDeg[0]) < 15);
  const pose = [...g.part('rig').position];
  g.hero.signals.emit('pause');
  for (let i = 0; i < 12; i++) g.tick(dt);
  assert.deepEqual(g.part('rig').position, pose);
  g.hero.signals.emit('pause');
  for (let i = 0; i < 58; i++) g.tick(dt);
  assert.equal(g.part('rig').position[1], 0);
  assert.ok(b.invincible <= 0);
  assert.deepEqual([b.hero.x, b.hero.z, b.life], [0, 0, 120]);
  b.foes.length = 0;
  b.second = true;
  g.tick(dt);
  assert.equal(b.mode, 'choose');
  g.equip(1, b.offers[0]);
  g.tick(dt);
  assert.equal(g.arrivals.length, 2);
  assert.ok(g.part('rig').position[1] > 0.22 && b.arrivalAt > 0);
  g.dispose();
}
for (const command of ['run', 'attack', 'dodge']) {
  const g = await session({ ...idle,
    getMoveAxis: () => ({ x: command === 'run' ? 1 : 0, y: 0 }),
    isKeyDown: (key) => command === 'attack' && key === 'MouseLeft',
    wasKeyPressed: (key) => command === 'dodge' && key === 'Space',
  });
  g.begin(0, 42);
  g.equip(0, g.battle.offers[0]);
  g.tick(dt);
  assert.equal(g.battle.arrivalAt, -1);
  if (command === 'run') assert.ok(g.hero.position[0] > 0);
  else assert.equal(g.battle.hero.action, command === 'attack' ? 0 : 4);
  g.dispose();
}
// A tap and release during compression cannot restart the abandoned entry clip.
{
  let moving = false;
  const g = await session({ ...idle, getMoveAxis: () => ({ x: moving ? 1 : 0, y: 0 }) });
  g.begin(2, 46);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  for (let i = 0; i < 25; i++) g.tick(dt);
  assert.ok(g.part('rig').position[1] < -0.1);
  moving = true;
  g.tick(dt);
  moving = false;
  for (let i = 0; i < 15; i++) {
    g.tick(dt);
    assert.equal(b.arrivalAt, -1);
    assert.ok(g.part('rig').position[1] > -0.05);
  }
  assert.equal(g.arrivals.length, 1);
  assert.ok(b.hero.x > 0);
  g.dispose();
}
console.log('PASS: elemental wave entrance, landing, pause, next wave and first-tick movement/attack/dodge.');
{
  const g = await session(idle);
  const pick = (id) => g.hero.signals.emit('weapon', id);
  g.tick(dt);
  pick(0);
  pick(99);
  g.tick(dt);
  assert.equal(g.spawns, 0);
  pick(1);
  pick(2);
  g.tick(dt);
  assert.deepEqual([...g.previews.values()], ['#dd98ff']);
  pick(2);
  for (let i = 0; i < 34; i++) g.tick(dt);
  assert.equal(g.spawns, 1);
  assert.ok(g.part('torso').rotationDeg[1] > 12);
  assert.ok(g.part('bowknot').rotationDeg[0] < -1);
  pick(1);
  for (let i = 0; i < 35; i++) g.tick(dt);
  assert.deepEqual([...g.previews.values()], ['#6deaff']);
  assert.ok(g.part('torso').rotationDeg[1] < -15);
  pick(0);
  g.tick(dt);
  assert.deepEqual([...g.previews.values()], ['#ffcf78']);
  for (let i = 0; i < 120; i++) g.tick(dt);
  assert.equal(g.previews.size, 0);
  pick(2);
  g.tick(dt);
  g.begin(2, 42);
  g.tick(dt);
  assert.equal(g.previews.size, 0);
  assert.equal(g.battle.selectionAge, 1);
  assert.equal(g.part('arm2').enabled, true);
  g.dispose();
}
console.log('PASS: distinct selection poses, ribbon response, fast switching and preview cleanup.');

// Presentation offsets are local to the rig, never additional gameplay movement.
{
  const g = await session(idle);
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  const rad = Math.PI / 180;
  for (let stage = 0; stage < 3; stage++) {
    b.cast(0, 0, { x: b.hero.x, z: b.hero.z + 4 });
    assert.equal(b.combo, stage);
    assert.equal(b.events.filter((e) => e.type === 'echo').length, stage === 2 ? 1 : 0);
    const origin = [b.hero.x, b.hero.z];
    let compression = 0, flare = 0;
    for (let frame = 0; frame < 36; frame++) {
      g.tick(dt);
      const [x, y, z] = g.part('rig').position;
      assert.deepEqual([b.hero.x, b.hero.z], origin);
      assert.equal(x, 0);
      compression = Math.max(compression, -y);
      flare = Math.max(flare, g.part('skirt').scale[0] - g.part('lining').scale[0]);
      for (const side of ['l', 'r']) {
        const hip = g.part(`leg_${side}`).rotationDeg[0] * rad;
        const shin = hip + g.part(`shin_${side}`).rotationDeg[0] * rad;
        const foot = shin + g.part(`shoe_${side}`).rotationDeg[0] * rad;
        assert.ok(Math.abs(foot) < 0.001, 'ankle must compensate for the knee');
        assert.ok(Math.abs(0.79 + y - 0.4 * Math.cos(hip) - 0.39 * Math.cos(shin)) < 0.002);
        assert.ok(Math.abs(z - 0.4 * Math.sin(hip) - 0.39 * Math.sin(shin)) < 0.002);
      }
    }
    assert.ok(compression > 0.05, 'strike must lower the centre of mass');
    if (stage === 2) assert.ok(flare > 0.1, 'finisher must separate the outer hem');
  }
  g.dispose();
}
console.log('PASS: three-hit weight shift, planted ankles, layered hem and finisher-only echo.');

for (const side of [-1, 1]) {
  const g = await session(idle);
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  b.invincible = 0;
  const source = b.hero.yaw + side * Math.PI / 2;
  b.hurt(11, source);
  b.hurt(11, source + Math.PI);
  assert.equal(b.life, 109);
  assert.equal(b.impactYaw, source, 'invincible hits must not replace recoil');
  const bursts = b.events.filter((e) => e.type === 'fracture');
  assert.equal(bursts.length, 1);
  assert.equal(bursts[0].yaw, source);
  const origin = [b.hero.x, b.hero.z];
  for (let i = 0; i < 9; i++) g.tick(dt);
  assert.ok(g.part('torso').rotationDeg[2] * side > 8, 'lean away from the source');
  assert.ok(g.part('mouth').scale[1] > 2 && g.part('eyes').scale[1] < 0.4);
  assert.ok(g.part('hand').rotationDeg[0] < 0);
  assert.equal(g.part('mouth').rotationDeg[2], 180);
  const paused = [...g.part('torso').rotationDeg];
  g.hero.signals.emit('pause');
  for (let i = 0; i < 12; i++) g.tick(dt);
  assert.deepEqual(g.part('torso').rotationDeg, paused);
  g.hero.signals.emit('pause');
  for (let i = 0; i < 40; i++) g.tick(dt);
  assert.deepEqual([b.hero.x, b.hero.z], origin);
  assert.ok(Math.abs(g.part('torso').rotationDeg[2]) < 0.001);
  assert.equal(g.part('mouth').rotationDeg[2], 0);
  assert.deepEqual(g.part('mouth').scale, [1, 1, 1]);
  assert.ok(b.invincible > 0, 'presentation must recover independently of invincibility');
  g.dispose();
}
// Healing keeps gameplay totals but emits only net HP actually restored per frame.
{
  let moving = false;
  const g = await session({ ...idle, getMoveAxis: () => ({ x: moving ? 1 : 0, y: 0 }) });
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  const drain = () => b.react(b.foes[0], 2, 3);
  const energy = b.energy;
  drain();
  g.tick(dt);
  assert.equal(g.recoveries.length, 0);
  assert.equal(b.energy, energy + 5);
  b.life = 119;
  drain();
  drain();
  g.tick(dt);
  assert.equal(b.life, 120);
  assert.equal(g.recoveries[0].label, '+1');
  assert.ok(!g.part('renewal').enabled);
  b.life = 26;
  b.invincible = 5;
  for (let i = 0; i < 128; i++) g.tick(dt);
  drain();
  drain();
  g.tick(dt);
  assert.equal(b.life, 30);
  assert.equal(g.recoveries.length, 2);
  assert.equal(g.recoveries[1].label, '+4');
  assert.ok(g.part('pulse').enabled && !g.part('renewal').enabled);
  drain();
  for (let i = 0; i < 30; i++) g.tick(dt);
  assert.equal(b.life, 32);
  const flower = g.part('renewal');
  assert.ok(flower.enabled && !g.part('pulse').enabled && !g.part('clasp').enabled);
  assert.ok(flower.scale[0] > 1.2 && g.part('head').rotationDeg[0] < 0);
  const held = [...flower.rotationDeg];
  g.hero.signals.emit('pause');
  for (let i = 0; i < 12; i++) g.tick(dt);
  assert.deepEqual(flower.rotationDeg, held);
  g.hero.signals.emit('pause');
  moving = true;
  g.tick(dt);
  assert.equal(b.hero.speed, 1);
  moving = false;
  for (let i = 0; i < 95; i++) g.tick(dt);
  assert.ok(!flower.enabled && g.part('clasp').enabled);
  assert.equal(g.recoveries.length, 3);
  b.sockets[2] = [3];
  b.foes[0].x = b.hero.x;
  b.foes[0].z = b.hero.z + 1;
  b.foes[0].poison = 5;
  b.life = 118;
  b.imbue(2, b.hero, b.hero, 0);
  g.tick(dt);
  assert.equal(g.recoveries.at(-1).label, '+2');
  assert.equal(b.life, 120);
  assert.equal(b.foes[0].poison, 0);
  g.dispose();
}
console.log('PASS: capped healing, combined gains, low-health exit, pause and movement handoff.');
// Low-health feedback must not change simulation or steal the next action.
for (const command of ['move', 'cast', 'dodge']) {
  let active = false;
  const g = await session({ ...idle,
    getMoveAxis: () => ({ x: active && command === 'move' ? 1 : 0, y: 0 }),
    wasKeyPressed: (key) => active && key === (command === 'dodge' ? 'Space' : command === 'cast' ? 'KeyE' : ''),
  });
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  for (let i = 0; i < 81; i++) g.tick(dt);
  b.hurt(89);
  g.tick(dt);
  assert.equal(b.life, 31);
  assert.equal(g.pulseCount, 0);
  b.invincible = 0;
  b.hurt(1);
  g.tick(dt);
  assert.ok(g.part('pulse').enabled && !g.part('clasp').enabled);
  assert.equal(g.pulseCount, 1);
  const phase = b.lowSince;
  g.hero.signals.emit('pause');
  const size = [...g.part('pulse').scale];
  for (let i = 0; i < 12; i++) g.tick(dt);
  assert.deepEqual(g.part('pulse').scale, size);
  g.hero.signals.emit('pause');
  for (let i = 0; i < 73; i++) g.tick(dt);
  assert.equal(b.lowSince, phase);
  assert.ok(g.part('forearm').rotationDeg[0] < -60);
  assert.equal(g.pulseCount, 1);
  active = true;
  g.tick(dt);
  if (command === 'move') assert.ok(Math.abs(b.hero.x - 7.6 * dt) < 0.00001);
  else assert.equal(b.hero.action, command === 'cast' ? 2 : 4);
  active = false;
  b.life = 32;
  g.tick(dt);
  assert.ok(!g.part('pulse').enabled && g.part('clasp').enabled);
  b.life = 30;
  g.tick(dt);
  assert.equal(g.pulseCount, 1, 'small heals at the boundary should not spam the cue');
  b.life = 0;
  g.tick(dt);
  assert.equal(b.mode, 'lost');
  assert.ok(!g.part('pulse').enabled && g.part('clasp').enabled);
  g.dispose();
}
console.log('PASS: low-health threshold, pause, pulse suppression, recovery and action priority.');
// Interrupt recovery with a real moving dodge, then release back into locomotion.
{
  let dodge = false;
  const g = await session({ ...idle, getMoveAxis: () => ({ x: 1, y: 0 }),
    wasKeyPressed: (key) => dodge && key === 'Space' });
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  b.invincible = 0;
  b.hurt(11, Math.PI);
  for (let i = 0; i < 6; i++) g.tick(dt);
  dodge = true;
  g.tick(dt);
  dodge = false;
  assert.equal(b.hero.action, 4);
  for (let i = 0; i < 13; i++) g.tick(dt);
  assert.ok(Math.abs(g.part('torso').rotationDeg[2]) < 1);
  for (let i = 0; i < 34; i++) g.tick(dt);
  assert.equal(b.hero.speed, 1);
  assert.equal(b.hero.action, -1);
  assert.equal(b.life, 109);
  g.dispose();
}
console.log('PASS: directional hit reaction, immune hit suppression, pause, face, wrist and dodge recovery.');

function soleHeight(g, side) {
  const angle = (part) => g.part(`${part}_${side}`).rotationDeg[0] * Math.PI / 180;
  const hip = angle('leg'), shin = hip + angle('shin'), shoe = shin + angle('shoe');
  return 0.9 + g.part('rig').position[1] - 0.4 * Math.cos(hip) - 0.39 * Math.cos(shin)
    - 0.108 * Math.cos(shoe) - Math.max(0.203 * Math.sin(shoe), -0.099 * Math.sin(shoe));
}
// Follow a planted shoe through multiple simulation steps and compare it to
// the world-space mark. A marker parented to the moving hero would fail this.
for (const frameTime of [dt, 1 / 30, 0.1]) {
  let running = true;
  const g = await session({ ...idle, getMoveAxis: () => ({ x: running ? 1 : 0, y: 0 }) });
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  const sides = ['l', 'r'];
  const contacts = [];
  let repeats = 0;
  for (let i = 0; i < Math.round(1.15 / frameTime); i++) {
    g.tick(frameTime);
    for (const side of sides) {
      const mark = g.part(`step_${side}`);
      if (!mark.enabled) continue;
      const x = mark.position[0];
      if (!contacts.some((entry) => entry.x === x)) contacts.push({ x, side });
      if (frameTime !== dt || b.time < 0.35 || soleHeight(g, side) > 0.003) continue;
      const hip = g.part(`leg_${side}`).rotationDeg[0] * Math.PI / 180;
      const shin = hip + g.part(`shin_${side}`).rotationDeg[0] * Math.PI / 180;
      const soleX = b.hero.x + 0.05 - 0.4 * Math.sin(hip) - 0.39 * Math.sin(shin);
      if (Math.abs(soleX - x) < 0.003) repeats++;
    }
  }
  assert.ok(contacts.length >= 3 && contacts.length <= 5, `step count at ${frameTime}: ${contacts.length}`);
  for (let i = 1; i < contacts.length; i++) {
    assert.notEqual(contacts[i].side, contacts[i - 1].side);
    assert.ok(Math.abs(contacts[i].x - contacts[i - 1].x - 7.6 / 4.24) < 0.045);
  }
  if (frameTime === dt) assert.ok(repeats >= 16, `stable sole samples: ${repeats}`);
  running = false;
  for (let i = 0; i < 32; i++) g.tick(dt);
  assert.ok(sides.every((s) => !g.part(`step_${s}`).enabled));
  g.dispose();
}
console.log('PASS: alternate foot contacts, world anchoring and expiry at 120, 30 and 10 Hz.');

// The braking layer follows actual travel and never delays a new input.
for (const stop of ['tap', 'release', 'wall', 'attack']) {
  let moving = true, attacking = false;
  const g = await session({ ...idle,
    getMoveAxis: () => ({ x: moving ? 1 : 0, y: 0 }),
    isKeyDown: (key) => attacking && key === 'MouseLeft' });
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  if (stop === 'wall') b.hero.x = 12;
  for (let i = 0; i < (stop === 'tap' ? 6 : 27); i++) g.tick(dt);
  moving = stop === 'wall';
  attacking = stop === 'attack';
  const origin = b.hero.x;
  for (let i = 0; i < 14; i++) g.tick(dt);
  if (stop === 'tap' || stop === 'attack') {
    assert.equal(g.brakes.length, 0);
    assert.equal(b.brakeAt, -1);
  } else {
    assert.equal(b.hero.speed, 0);
    assert.equal(g.brakes.length, 1);
    assert.equal(b.hero.x, origin);
    assert.ok(Math.abs(g.brakes[0].position[0] - origin) < 0.001);
    assert.ok(g.part('rig').position[1] < -0.035);
    const low = Math.min(soleHeight(g, 'l'), soleHeight(g, 'r'));
    assert.ok(Math.abs(low - 0.002) < 0.001, 'braking must cancel the flight phase');
    assert.ok(g.part('sash_l').rotationDeg[0] > 3);
    const pose = [...g.part('rig').position];
    g.hero.signals.emit('pause');
    for (let i = 0; i < 12; i++) g.tick(dt);
    assert.deepEqual(g.part('rig').position, pose);
    g.hero.signals.emit('pause');
    if (stop === 'release') {
      moving = true;
      g.tick(dt);
      assert.ok(b.hero.x > origin);
      assert.equal(b.brakeAt, -1);
    } else {
      for (let i = 0; i < 42; i++) g.tick(dt);
      assert.equal(g.brakes.length, 1);
      assert.ok(!g.part('step_l').enabled && !g.part('step_r').enabled);
      assert.ok(Math.abs(g.part('rig').position[1]) < 0.002);
    }
  }
  g.dispose();
}
console.log('PASS: release, tap suppression, blocked movement, pause and immediate restart.');

for (const sign of [-1, 1]) {
  let yaw = 0, running = true;
  const g = await session({ ...idle,
    getMoveAxis: () => running ? { x: Math.sin(yaw), y: Math.cos(yaw) } : { x: 0, y: 0 } });
  g.begin(0, 42);
  g.equip(0, g.battle.offers[0]);
  const segments = ['pleat_f', 'pleat_r', 'pleat_b', 'pleat_l'].map(g.part);
  const pose = () => segments.flatMap((s) => s.rotationDeg);
  for (let i = 0; i < 37; i++) g.tick(dt);
  assert.equal(g.turns.length, 0);
  if (sign < 0) {
    yaw = -Math.PI / 4;
    for (let i = 0; i < 5; i++) g.tick(dt);
    assert.equal(g.turns.length, 0, 'a diagonal alone should not trigger the arc');
  }
  yaw = sign * Math.PI / 2;
  for (let i = 0; i < 10; i++) g.tick(dt);
  assert.equal(g.turns.length, 1);
  assert.equal(g.turns[0].rotationDeg[2], sign < 0 ? 180 : 0);
  assert.ok(Math.abs(g.turns[0].rotationDeg[1] - sign * 45) < 0.01);
  assert.ok(segments[2].rotationDeg[0] > 2);
  assert.ok(g.part(sign < 0 ? 'glint_l' : 'glint_r').enabled);
  assert.ok(Math.max(...pose().map(Math.abs)) <= 7);
  const held = pose();
  g.hero.signals.emit('pause');
  for (let i = 0; i < 12; i++) g.tick(dt);
  assert.deepEqual(pose(), held);
  g.hero.signals.emit('pause');
  yaw = 0;
  g.tick(dt);
  assert.equal(g.turns.length, 1, 'do not stack a second arc on a rapid reversal');
  running = false;
  for (let i = 0; i < 108; i++) g.tick(dt);
  assert.ok(pose().every((angle) => Math.abs(angle) < 0.15));
  assert.ok(!g.part('glint_l').enabled && !g.part('glint_r').enabled);
  g.dispose();
}
console.log('PASS: mirrored turn arcs, cooldown, independent hem panels, pause and settling.');

// Buffer an action while rolling: no input delay or unfinished root rotation.
{
  let frame = 0;
  const g = await session({ ...idle, getMoveAxis: () => ({ x: 1, y: 0 }),
    wasKeyPressed: (key) => (frame === 0 && key === 'Space') || (frame === 15 && key === 'KeyE') });
  g.begin(0, 42);
  g.equip(0, g.battle.offers[0]);
  // Isolate the dodge window from the longer spawn protection.
  g.battle.invincible = 0;
  for (; frame < 20; frame++) g.tick(dt);
  assert.equal(g.battle.hero.action, 4);
  assert.equal(g.part('rig').rotationDeg[0], 0);
  assert.ok(Math.abs(g.part('rig').position[2]) < 0.001);
  assert.ok(Math.abs(g.battle.invincible - (0.29 - 19 * dt)) < 0.001);
  g.tick(dt);
  assert.equal(g.battle.hero.action, 2);
  assert.equal(g.landings.length, 1);
  g.dispose();
}
console.log('PASS: roll finishes on the last displacement step and hands off to a buffered skill.');

// Lateral movement drives the lower body while the upper body follows the
// release direction. Use a distant aim point to exclude nearest-target assist.
for (const sign of [-1, 1]) {
  let attacking = false;
  const g = await session({ ...idle, getMoveAxis: () => ({ x: sign, y: 0 }),
    getAimWorldPosition: () => ({ x: g.battle.hero.x, z: 30 }),
    isKeyDown: (key) => attacking && key === 'MouseLeft' });
  g.begin(2, 42);
  g.equip(0, g.battle.offers[0]);
  for (let i = 0; i < 32; i++) g.tick(dt);
  const origin = g.battle.hero.x;
  attacking = true;
  for (let i = 0; i < 34; i++) {
    g.tick(dt);
    const chest = g.hero.rotationDeg[1], hips = g.part('stride_root').rotationDeg[1];
    assert.ok(Math.abs(chest) < 0.001);
    assert.ok(Math.abs(chest + hips - sign * 90) < 0.01);
  }
  assert.ok(Math.abs(g.battle.hero.x - origin - sign * 7.6 * dt * 34) < 0.001);
  assert.equal(g.crosswind.length, 1);
  assert.ok(Math.abs(g.crosswind[0].rotationDeg[1] - sign * 90) < 0.01);
  attacking = false;
  for (let i = 0; i < 28; i++) {
    g.tick(dt);
    assert.ok(Math.abs(g.hero.rotationDeg[1] + g.part('stride_root').rotationDeg[1] - sign * 90) < 0.6);
  }
  assert.equal(g.part('stride_root').rotationDeg[1] + 0, 0);
  g.dispose();
}
console.log('PASS: mirrored lateral gait, direction-aligned streak, gameplay speed and recovery.');

// A reversed step must also reverse the lateral axis, otherwise the planted
// ankle slides sideways at almost twice the player's lateral speed.
for (const sign of [-1, 1]) {
  const axis = { x: sign * Math.SQRT1_2, y: -Math.SQRT1_2 };
  const g = await session({ ...idle, getMoveAxis: () => axis,
    getAimWorldPosition: () => ({ x: g.battle.hero.x, z: 30 }),
    isKeyDown: (key) => key === 'MouseLeft' });
  g.begin(2, 42);
  g.equip(0, g.battle.offers[0]);
  const rad = Math.PI / 180;
  let samples = 0;
  for (let i = 0; i < 101; i++) {
    g.tick(dt);
    const yaw = g.part('stride_root').rotationDeg[1];
    assert.ok(Math.abs(yaw + sign * 45) < 0.001);
    if (i < 30) continue;
    for (const side of ['l', 'r']) {
      const foot = g.part(`step_${side}`);
      if (!foot.enabled || soleHeight(g, side) > 0.003) continue;
      const hip = g.part(`leg_${side}`).rotationDeg[0] * rad;
      const shin = hip + g.part(`shin_${side}`).rotationDeg[0] * rad;
      const z = 0.05 - 0.4 * Math.sin(hip) - 0.39 * Math.sin(shin);
      const x = (side === 'l' ? -1 : 1) * (0.105 + 0.79 * Math.sin(3 * rad));
      const px = g.hero.position[0] + Math.cos(yaw * rad) * x + Math.sin(yaw * rad) * z;
      const pz = g.hero.position[2] - Math.sin(yaw * rad) * x + Math.cos(yaw * rad) * z;
      if (Math.hypot(px - foot.position[0], pz - foot.position[2]) < 0.004) samples++;
    }
  }
  assert.ok(samples >= 12, `insufficient grounded samples for ${sign}: ${samples}`);
  assert.equal(g.crosswind.length, 0);
  assert.ok(g.retreat.length >= 2);
  assert.ok(g.retreat.every((cmd) => Math.abs(cmd.rotationDeg[1] - sign * 135) < 0.001));
  g.dispose();
}
console.log('PASS: diagonal retreat, left/right mirrored support and world-space trail alignment.');

// Sample an uninterrupted run, turn across the yaw seam, then dodge. Measure
// soles in the sagittal plane, including the non-centred toe and heel offsets.
{
  let yaw = Math.PI - 0.03, dodge = false, moving = true;
  const g = await session({ ...idle,
    getMoveAxis: () => moving ? { x: Math.sin(yaw), y: Math.cos(yaw) } : { x: 0, y: 0 },
    wasKeyPressed: (key) => dodge && key === 'Space' });
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  const rad = Math.PI / 180;
  const sole = (id) => soleHeight(g, id);
  let contacts = 0, airborne = 0;
  for (let i = 0; i < 96; i++) {
    g.tick(dt);
    if (i < 20) continue;
    const low = Math.min(sole('l'), sole('r'));
    assert.ok(low > -0.003 && low < 0.069);
    if (low < 0.005) contacts++;
    if (low > 0.04) airborne++;
  }
  assert.ok(contacts > 15 && airborne > 8);
  assert.ok(g.part('forearm').rotationDeg[0] < -35 && g.part('arm0').rotationDeg[0] < -10);
  assert.deepEqual(g.part('forearm').position, [-0.069, -0.28, -0.012]);
  yaw = -Math.PI + 0.03;
  g.tick(dt);
  assert.ok(Math.cos(g.hero.rotationDeg[1] * rad - yaw) > 0.99);
  assert.equal(g.turns.length, 0, 'yaw wrap is not a sharp turn');
  yaw = Math.PI / 2;
  g.tick(dt);
  assert.ok(Math.abs(g.part('torso').rotationDeg[2]) > 6);
  assert.ok(Math.abs(b.hero.yaw - yaw) < 0.01, 'presentation lag must not affect simulation');
  const start = b.hero.x;
  dodge = true;
  g.tick(dt);
  dodge = false;
  const from = g.part('wake_start'), mid = g.part('wake_mid');
  assert.ok(from.enabled && !mid.enabled);
  for (let i = 0; i < 12; i++) g.tick(dt);
  assert.ok(mid.enabled && mid.position[0] > start + 1.5);
  assert.equal(g.landings.length, 0, 'no impact before the dash actually ends');
  assert.equal(g.trails.length, 1);
  assert.ok(Math.abs(g.trails[0].position[0] + 1.04 * g.trails[0].scale - mid.position[0]) < 0.001);
  assert.ok(Math.abs(from.position[0] - start) < 0.001);
  assert.ok(Math.abs(g.hero.rotationDeg[1] * rad - yaw) < 0.001);
  for (let i = 0; i < 35; i++) g.tick(dt);
  assert.ok(!from.enabled && !mid.enabled);
  assert.equal(g.landings.length, 1);
  assert.equal(g.trails.length, 2);
  assert.ok(Math.abs(g.trails[1].position[0] + 1.04 * g.trails[1].scale - g.landings[0].position[0]) < 0.001);
  assert.ok(Math.abs(g.landings[0].position[0] - start - 25 * 20 / 120) < 0.001);
  moving = false;
  for (let i = 0; i < 59; i++) {
    g.tick(dt);
    assert.ok(Math.min(sole('l'), sole('r')) >= -0.001, 'stopping must not sink the toe');
  }
  b.hero.x = 13.6;
  b.hero.z = 0;
  moving = dodge = true;
  g.tick(dt);
  dodge = false;
  for (let i = 0; i < 16; i++) g.tick(dt);
  assert.ok(from.enabled && !mid.enabled, 'a blocked dodge must not stack two silhouettes');
  assert.ok(b.hero.x <= 13.651);
  for (let i = 0; i < 6; i++) g.tick(dt);
  assert.equal(g.landings.length, 2);
  assert.equal(g.trails.length, 2, 'do not project a streak through the arena edge');
  assert.ok(Math.abs(g.landings[1].position[0] - 13.65) < 0.001);
  assert.ok(g.landings[1].scale < g.landings[0].scale, 'blocked dodge should give a smaller pulse');
  g.dispose();
}
console.log('PASS: sprint contact and flight, elbow flexion, shortest turn, dodge snapshots, expiry and clamped footfall.');
for (let a = 0; a < 4; a++)
  for (let b = a + 1; b < 4; b++) {
    const g = await session(idle);
    g.begin(0, 42);
    const run = g.battle;
    g.equip(0, 99);
    assert.equal(run.mode, 'choose');
    g.equip(0, run.offers[0]);
    run.sockets[0] = [a];
    run.sockets[1] = [b];
    const f = run.foes[0];
    run.hit(f, 1, 0);
    run.hit(f, 1, 1);
    assert.equal(run.events.filter((e) => e.type === 'reaction').length, 1);
    run.hurt(120);
    g.tick(dt);
    assert.equal(run.mode, 'play');
    run.invincible = 0;
    run.hurt(120);
    g.tick(dt);
    g.tick(dt);
    for (let i = 0; i < 8; i++) g.tick(dt);
    assert.equal(run.mode, 'lost');
    g.dispose();
  }
console.log('PASS: six cross-slot reactions, spawn immunity, defeat and session isolation.');
for (const won of [false, true]) {
  const g = await session(idle);
  g.begin(0, 42);
  const b = g.battle;
  g.equip(0, b.offers[0]);
  g.tick(dt);
  b.hero.x = 5;
  b.hero.animate(4, 0.22);
  b.hero.remaining = 0.11;
  if (won) {
    b.wave = 7;
    b.second = true;
    b.foes.length = 0;
  } else {
    b.invincible = 0;
    b.hurt(120);
  }
  g.tick(dt);
  assert.equal(b.mode, won ? 'won' : 'lost');
  const frozen = [b.time, b.life, b.kills, b.wave, b.hero.x, b.hero.z];
  for (let i = 0; i < 74; i++) g.tick(dt);
  assert.deepEqual([b.time, b.life, b.kills, b.wave, b.hero.x, b.hero.z], frozen);
  assert.ok(b.resultTime > 0.6);
  assert.deepEqual(g.hero.position, [0, 0, 0]);
  assert.equal(g.part('rig').rotationDeg[0], 0);
  assert.equal(g.part('seal').enabled, won);
  if (won) assert.ok(g.part('sleeve').rotationDeg[0] < -85);
  else assert.ok(g.part('rig').position[1] < -0.08 && g.part('head').rotationDeg[0] > 10);
  assert.equal(g.resultCount, 1);
  assert.deepEqual([...g.results.values()], [`vfx/Eclipse/${won ? 'sunrise' : 'dusk'}.dvfx.json`]);
  if (won) {
    for (let i = 0; i < 190; i++) g.tick(dt);
    assert.equal(g.results.size, 0);
    assert.equal(g.resultCount, 1);
  }
  g.begin(0, 81);
  g.tick(dt);
  assert.equal(g.results.size, 0);
  assert.equal(g.battle.resultTime, 0);
  g.equip(0, g.battle.offers[0]);
  g.tick(dt);
  assert.equal(g.battle.mode, 'play');
  assert.equal(g.battle.life, 120);
  g.dispose();
}
console.log('PASS: victory/defeat poses, frozen simulation, one-shot VFX, early retry and expiry.');
// E and Q widen the existing frame. No skill may zoom past neutral or change the aim plane.
for (const action of [-1, 0, 1, 2, 3, 4]) {
  const peak = action === 3 ? 1.105 : action === 2 ? 1.065 : 1;
  for (let i = 0; i <= 100; i++) {
    const framing = skillFraming(action, (100 - i) / 100, 1);
    assert.ok(framing >= 1 && framing <= peak + 1e-8);
    if (i === 34) assert.ok(Math.abs(framing - peak) < 1e-8);
    if (!i || i === 100) assert.equal(framing, 1);
  }
}
assert.equal(skillFraming(3, 0, 0), 1);
// Check actual camera commands, not just the envelope: pause, accessibility,
// narrow screens, recovery and the projected enemy health bar.
{
  const originalWindow = globalThis.window, originalDpr = globalThis.devicePixelRatio;
  const preference = { matches: false };
  const commands = [], bars = [];
  const ctx = { setTransform() {}, clearRect() {}, fillText() {}, fillRect(x, y, width, height) {
    if (width === 42 && height === 4) bars.push(x + width / 2);
  } };
  const camera = { pitchDeg: 53, fov: 35, distance: 27 };
  const overlay = { getContext: () => ctx, clientWidth: 1000, clientHeight: 700 };
  const g = await session(idle);
  try {
    globalThis.window = { matchMedia: () => preference };
    globalThis.devicePixelRatio = 1;
    const render = view({ sendCommand: (cmd) => commands.push(cmd) }, 7, overlay, camera);
    g.begin(0, 42);
    const b = g.battle;
    render(b, dt);
    const preview = commands.at(-1);
    assert.ok(preview.target[0] < 0 && preview.distance < 9);
    assert.ok(Math.abs(preview.pitch - 0.18) < 1e-6);
    g.equip(2, b.offers[0]);
    g.tick(dt);
    b.foes.length = 1;
    Object.assign(b.foes[0], { kind: 0, x: 3, z: 0, hp: 100, maxHp: 100 });
    b.hero.animate(3, 0.46);
    b.hero.remaining = 0.46 * 0.66;
    preference.matches = true;
    render(b, 0.1);
    assert.equal(commands.length, 2);
    assert.equal(commands.at(-1).distance, 27, 'restore the combat camera on the first frame');
    assert.ok(Math.abs(commands.at(-1).pitch - 53 * Math.PI / 180) < 1e-6);
    preference.matches = false;
    render(b, 0.1);
    const peak = commands.at(-1);
    assert.ok(peak.distance > 27 && peak.distance <= 27 * 1.105);
    assert.equal(peak.pitch, 53 * Math.PI / 180);
    assert.ok(bars[1] > 500 && bars[1] < bars[0], 'projected bar follows camera pullback');
    b.mode = 'pause';
    render(b, 0.1);
    assert.equal(commands.at(-1), peak);
    b.mode = 'play';
    b.hero.action = 4;
    render(b, 1);
    assert.ok(Math.abs(commands.at(-1).distance - 27) < 0.001);
    overlay.clientWidth = 400;
    render(b, 1);
    assert.ok(commands.at(-1).distance <= 40);
    for (const mode of ['won', 'lost']) {
      b.mode = mode;
      b.resultTime = 0;
      overlay.clientWidth = 1050;
      render(b, dt);
      const initial = commands.at(-1);
      assert.ok(Math.abs(initial.pitch - 0.18) < 1e-6);
      assert.ok(initial.target[0] < 0 && initial.target[2] === 0);
      b.resultTime = 2;
      render(b, dt);
      assert.ok(commands.at(-1).distance < initial.distance);
      preference.matches = true;
      b.resultTime = 0;
      render(b, dt);
      assert.ok(Math.abs(commands.at(-1).distance - 7.5) < 0.001);
      overlay.clientWidth = 400;
      render(b, dt);
      assert.ok(Math.abs(commands.at(-1).distance - 12) < 0.001);
      preference.matches = false;
    }
  } finally {
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    if (originalDpr === undefined) delete globalThis.devicePixelRatio; else globalThis.devicePixelRatio = originalDpr;
    g.dispose();
  }
}
console.log('PASS: release framing, health-bar projection, pause, reduced motion and return to neutral.');
for (let weapon = 0; weapon < 3; weapon++) {
  for (let slot = 0; slot < 4; slot++) {
    for (let element = 0; element < 4; element++) {
      const g = await session(idle);
      g.begin(weapon, 42);
      const b = g.battle;
      g.equip(slot, b.offers[0]);
      b.sockets[slot] = [element];
      b.energy = 100;
      const target = b.foes[0];
      target.x = 0;
      target.z = 1.5;
      target.maxHp = target.hp = 5000;
      b.cast(slot, 0, target);
      const finals = b.events.filter((event) => event.type === 'dawn');
      assert.equal(finals.length, slot === 3 ? 1 : 0);
      if (slot === 3) {
        assert.equal(b.energy, 0);
        assert.equal(finals[0].color, b.color(slot));
        assert.equal(finals[0].radius, weapon === 0 ? 6 : 5);
        assert.equal(finals[0].z, 1.5);
        assert.ok(!b.events.some((e) => e.type === 'spin'), 'no duplicate full ring at Q release');
      }
      const crowns = b.events.filter((event) => event.type === 'aurora');
      assert.equal(crowns.length, slot >= 2 ? 1 : 0);
      if (slot >= 2) {
        assert.equal(crowns[0].color, b.color(slot));
        assert.equal(crowns[0].x, 0);
        assert.equal(crowns[0].z, 0);
      }
      for (let i = 0; i < 240; i++) {
        g.tick(dt);
        if (slot >= 2 && i === 17) assert.ok(g.part('sleeve').rotationDeg[0] < -80);
      }
      if (weapon === 0 && slot === 2) assert.deepEqual(g.skillLayers, [
        'vfx/Eclipse/orbit.dvfx.json', 'vfx/Eclipse/orbit.dvfx.json', 'vfx/Eclipse/spin.dvfx.json',
      ]);
      assert.ok(target.hp < target.maxHp, `missing hit: ${weapon}/${slot}/${element}`);
      assert.ok(g.spawns > 0);
      g.dispose();
    }
  }
}
console.log('PASS: all 48 skill/element variants hit with finite event coordinates.');
async function play(w) {
  const keys = new Set();
  let target = null,
    axis = { x: 0, y: 0 };
  const g = await session({
    isKeyDown: (k) => k === 'MouseLeft',
    wasKeyPressed: (k) => keys.has(k),
    getMoveAxis: () => axis,
    getAimWorldPosition: () => target,
    getCameraYaw: () => 0,
  });
  g.begin(w, 597);
  const b = g.battle;
  const seen = new Set();
  for (let i = 0; i < 120 * 240; i++) {
    if (b.mode === 'choose') {
      const s = [0, 1, 0, 2, 1, 3, 0, 3].find(
        (s) => b.sockets[s].length < [3, 2, 1, 2][s] && b.offers.some((e) => !b.sockets[s].includes(e)),
      );
      g.equip(
        s,
        b.offers.find((e) => !b.sockets[s].includes(e)),
      );
      assert.equal(b.mode, 'play');
    }
    for (const f of b.foes) seen.add(f.kind);
    const t = b.nearest(b.hero, 50);
    target = t;
    const dx = t.x - b.hero.x,
      dz = t.z - b.hero.z,
      d = Math.hypot(dx, dz);
    const a = Math.atan2(dx, dz) + (w === 0 ? (d < 2.2 ? 1.4 : 0) : d < 4 ? 2.6 : d < 7 ? 1.55 : 0);
    axis = { x: Math.sin(a), y: Math.cos(a) };
    keys.clear();
    if (i % 13 === 0) {
      if (b.energy >= 100 && d < 9) keys.add('KeyQ');
      else if (!b.cooldown[2] && d < 3.4) keys.add('KeyE');
      else if (!b.cooldown[1] && d < (w === 1 ? 3 : 6)) keys.add('MouseRight');
    }
    if (
      (t.wind > 0 && t.wind < 0.14 && d < 3) ||
      b.shots.some((s) => s.slot < 0 && Math.hypot(s.x - b.hero.x, s.z - b.hero.z) < 1.22)
    )
      keys.add('Space');
    g.tick(dt);
    b.events.length = 0;
    assert.ok(Number.isFinite(b.life) && Math.hypot(...g.hero.position) < 14);
    if (['lost', 'won'].includes(b.mode)) break;
  }
  const result = [b.mode, b.wave, b.kills, b.life, seen.size, Math.round(b.time * 120)];
  g.dispose();
  return result;
}
for (let w = 0; w < 3; w++) {
  const result = await play(w);
  console.log('weapon', w, result);
  assert.equal(result[0], 'won');
  assert.equal(result[1], 8);
  assert.equal(result[4], 14);
  assert.deepEqual(await play(w), result);
}
for (const asset of assets) assert.ok(existsSync(`assets/${asset}`), asset);
console.log('PASS: native PIE scripts, deterministic replay and', assets.size, 'VFX assets.');
