import type { ScriptInputAPI } from '../../engine/scripting/sdk';
import { stats, rooms, boons, hues } from './content';
import { Kit } from './skills';
export type XY = { x: number; y: number };
const { sin, cos, hypot, atan2, random, min, max, PI } = Math;
const dist = (a: XY, b: XY) => hypot(a.x - b.x, a.y - b.y);
const bearing = (a: XY, b: XY) => atan2(b.y - a.y, b.x - a.x);
function move(p: XY, a: number, r: number) {
  p.x += cos(a) * r;
  p.y += sin(a) * r;
}
function clip(p: XY) {
  p.x = max(130, min(1310, p.x));
  p.y = max(150, min(732, p.y));
}
export class Actor {
  angle = 0;
  time = random() * 4;
  move = 0;
  strideAngle = 0;
  attack = 0;
  wind = 0;
  flash = 0;
  weapon = 0;
  combo = 0;
  hp = 140;
  maxHp = 140;
  cd = 0.55;
  burn = 0;
  vx = 0;
  vy = 0;
  charge = 0;
  pattern = 0;
  tx = 0;
  ty = 0;
  stun = 0;
  slow = 0;
  phase = 0;
  seal = 0;
  spawn = 0.45;
  constructor(
    public kind: number,
    public x: number,
    public y: number,
  ) {
    if (kind >= 0) this.hp = this.maxHp = stats[kind][0];
    else this.spawn = 0;
  }
  get radius() {
    return this.kind === 13 ? 51 : this.kind >= 10 ? 35 : 21;
  }
}
export type Fx = XY & {
  type: string;
  color: string;
  r: number;
  t: number;
  life: number;
  a: number;
  b: number;
  text: string;
};
type Shot = XY & {
  skill: number;
  a: number;
  v: number;
  t: number;
  damage: number;
  kind: number;
  hits: Set<Actor>;
};
type Field = XY & { skill: number; r: number; t: number; tick: number; kind: number };
export type Mode = 'title' | 'play' | 'pause' | 'draft' | 'forge' | 'dead' | 'win';
export class Run {
  startInk = 4;
  kit = new Kit();
  get runes() {
    return this.kit.runes;
  }
  get budget() {
    return this.startInk + this.room;
  }
  get special() {
    return this.kit.cd[this.p.weapon * 4];
  }
  set special(n: number) {
    this.kit.cd[this.p.weapon * 4] = n;
  }
  p = new Actor(-1, 720, 460);
  enemies: Actor[] = [];
  shots: Shot[] = [];
  fx: Fx[] = [];
  fields: Field[] = [];
  mode: Mode = 'title';
  room = 0;
  wave = 0;
  time = 0;
  intro = 0;
  next = 0;
  kills = 0;
  shake = 0;
  stop = 0;
  red = 0;
  inv = 0;
  dash = 0;
  dashAngle = 0;
  charges = 2;
  rage = 40;
  awake = 0;
  comboTime = 0;
  attacks = 0;
  hits = 0;
  buffer = 0;
  skillBuffer = 0;
  dashBuffer = 0;
  perfect = false;
  streak = 0;
  streakTime = 0;
  best = 0;
  rerolls = 3;
  choice: number[] = [];
  perks = new Set<number>();
  levels = [0, 0, 0, 0, 0];
  sound: (s: string) => void = () => {};
  has(i: number) {
    return this.perks.has(i);
  }
  get cap() {
    return this.has(17) ? 3 : 2;
  }
  get area() {
    return this.levels[2] >= 2 ? 1.5 : 1;
  }
  get power() {
    return (
      (this.awake > 0 ? 1.55 : 1) *
      (this.has(12) ? 1.45 : 1) *
      (this.levels[3] >= 2 ? 1 + 0.8 * (1 - this.p.hp / this.p.maxHp) : 1)
    );
  }
  start() {
    this.mode = 'play';
    this.p.cd = 0;
    this.p.x = 720;
    this.p.y = 460;
    this.wave = 0;
    this.intro = 1.65;
    this.charges = this.cap;
    this.kit.reset();
    this.next = 0;
    this.dash = this.buffer = this.dashBuffer = this.skillBuffer = this.comboTime = this.stop = 0;
    this.inv = 0.7;
    this.p.attack = this.p.move = 0;
    this.shots.length = this.fields.length = this.fx.length = 0;
    this.spawnWave();
    this.sound('gate');
  }
  spawnWave() {
    const list = rooms[this.room][this.wave];
    const off = random() * PI * 2;
    list.forEach((kind, i) => {
      const a = off + (2 * PI * i) / list.length;
      let x = 720 + cos(a) * 470,
        y = 440 + sin(a) * 228;
      if (list.length === 1) {
        x = 720;
        y = 220;
      }
      if (hypot(this.p.x - x, this.p.y - y) < 210) {
        x = 1440 - x;
        y = 882 - y;
      }
      this.spawn(kind, x, y);
    });
  }
  spawn(k: number, x: number, y: number) {
    const e = new Actor(k, x, y);
    e.hp = e.maxHp = Math.round(
      e.hp * (k === 13 ? 3.1 : k >= 10 ? 1.7 + this.room * 0.13 : 1.14 + this.room * 0.135),
    );
    clip(e);
    e.angle = bearing(e, this.p);
    e.cd = 0.2 + random() * 0.42;
    this.enemies.push(e);
    this.effect(e, 'ring', '#ff664f', 60, 0.48);
  }
  roll() {
    this.choice = [];
    const pool = boons.map((_, i) => i).filter((i) => !this.has(i));
    while (this.choice.length < 3) {
      let options = pool;
      if (!this.choice.length) {
        const match = pool.filter((i) => this.levels[boons[i][0]] === 1);
        if (match.length) options = match;
      }
      const id = options[Math.floor(random() * options.length)];
      this.choice.push(id);
      pool.splice(pool.indexOf(id), 1);
    }
  }
  pick(i: number) {
    const id = this.choice[i];
    if (this.mode !== 'draft' || id === undefined) return;
    this.perks.add(id);
    this.levels[boons[id][0]]++;
    if (id === 16) this.p.maxHp += 40;
    if (id === 12) this.p.maxHp -= 25;
    this.p.hp = min(this.p.maxHp, this.p.hp + (id === 16 ? 55 : 15));
    this.room++;
    this.start();
    this.mode = 'forge';
    this.kit.selected = this.p.weapon * 4;
  }
  effect(p: XY, type: string, color: string, r: number, life: number, a = 0, b = 0, text = '') {
    this.fx.push({ x: p.x, y: p.y, type, color, r, t: life, life, a, b, text });
  }
  spark(p: XY, color: string, n = 9) {
    for (let i = 0; i < n; i++)
      this.effect(
        p,
        'spark',
        i % 3 ? color : '#fff9dc',
        25 + random() * 64,
        0.15 + random() * 0.22,
        random() * PI * 2,
        random() * 18,
      );
  }
  nearest(p: XY, range = 2000, skip?: Set<Actor>) {
    let best: Actor | undefined;
    for (const e of this.enemies) {
      if (e.hp <= 0 || skip?.has(e)) continue;
      const d = dist(e, p);
      if (d < range) {
        range = d;
        best = e;
      }
    }
    return best;
  }
  hurt(amount: number) {
    if (this.p.hp <= 0) return;
    if (this.kit.guard > 0) {
      this.kit.counter(this);
      return;
    }
    if (this.inv > 0) {
      if (this.dash > 0 && !this.perfect) {
        this.perfect = true;
        this.rage = min(100, this.rage + 22);
        this.special = max(0, this.special - 1.5);
        this.effect(this.p, 'text', hues[1], 24, 0.8, 0, 0, '无 隙');
        this.sound('perfect');
      }
      return;
    }
    this.p.hp = max(0, this.p.hp - amount);
    this.inv = 0.62;
    this.red = 0.36;
    this.shake = 12;
    this.stop = 0.065;
    this.streak = 0;
    this.sound('hurt');
    this.spark(this.p, hues[3]);
    this.effect(this.p, 'text', '#ff776f', 26, 0.64, 0, 0, '−' + amount);
    if (!this.p.hp) this.mode = 'dead';
  }
  hit(e: Actor, base: number, direct = false, skill = false, force = 0) {
    if (e.hp <= 0 || e.seal > 0) return;
    const burning = e.burn > 0;
    const crit =
      direct && random() < 0.09 + (this.has(13) ? 0.2 : 0) + (this.has(3) && burning ? 0.4 : 0);
    const guard = e.kind === 7 && cos(e.angle - bearing(e, this.p)) > 0.35 && !skill && direct;
    const damage = Math.round(
      base *
        this.power *
        (crit ? (this.has(13) ? 2.5 : 1.8) : 1) *
        (guard ? 0.35 : 1) *
        (this.has(11) && e.slow > 0 ? 2 : 1),
    );
    e.hp -= damage;
    if (e.kind === 13 && e.phase < 2) {
      const cap = Math.floor((e.maxHp * (2 - e.phase)) / 3);
      if (e.hp <= cap) {
        e.hp = cap;
        e.seal = 1.25;
      }
    }
    e.flash = 1;
    this.effect(
      e,
      'text',
      guard ? '#a3c7ca' : crit ? hues[0] : direct ? '#fffae3' : hues[2],
      crit ? 28 : direct ? 19 : 15,
      0.48,
      random() * 32 - 16,
      0,
      guard ? '挡 ' + damage : '' + damage,
    );
    if (direct) {
      this.hits++;
      this.streak++;
      this.best = max(this.streak, this.best);
      this.streakTime = 2;
      if (this.awake <= 0) this.rage = min(100, this.rage + (this.has(19) ? 3.9 : 2.3));
      if (this.has(18)) for (let i = 0; i < 12; i++) this.kit.cd[i] = max(0, this.kit.cd[i] - 0.08);
      this.spark(e, hues[this.p.weapon], crit ? 13 : 6);
      this.sound(crit ? 'crit' : 'hit');
      this.shake = max(this.shake, crit ? 6 : 2);
      if (force && !guard && e.kind < 10) {
        const a = bearing(this.p, e);
        e.vx = cos(a) * force;
        e.vy = sin(a) * force;
        if (!e.wind) e.stun = 0.1;
      }
      if (this.has(0)) e.burn = 2;
      if (burning && this.levels[0] >= 2) this.blast(e, 85, 10, hues[0]);
      if ((this.has(4) && this.hits % 4 === 0) || (skill && this.has(6)) || (crit && this.has(7)))
        this.bolt(e);
    }
  }
  bolt(start: XY) {
    let p = start;
    const used = new Set<Actor>();
    if (start instanceof Actor) used.add(start);
    this.effect(start, 'bolt', hues[1], 0, 0.18, start.x + 25, start.y - 180);
    if (start instanceof Actor) this.hit(start, 19);
    for (let i = 0; i < (this.levels[1] >= 2 ? 4 : 2); i++) {
      const e = this.nearest(p, 360, used);
      if (!e) break;
      used.add(e);
      this.effect(p, 'bolt', hues[1], 0, 0.21, e.x, e.y);
      this.hit(e, 19);
      p = e;
    }
  }
  blast(p: XY, r: number, n: number, color: string, direct = false, skill = false, fire = false) {
    this.effect(p, 'ring', color, r, 0.28);
    for (const e of this.enemies)
      if (dist(e, p) < r + e.radius) {
        this.hit(e, n, direct, skill, 130);
        if (fire) e.burn = 2;
      }
  }
  shoot(p: XY, a: number, v: number, damage: number, kind: number, skill = -1) {
    this.shots.push({
      skill,
      x: p.x,
      y: p.y,
      a,
      v,
      t: kind < 0 ? 4 : 1.65,
      damage,
      kind,
      hits: new Set(),
    });
  }
  field(p: XY, kind: number, skill = -1) {
    this.fields.push({
      skill,
      x: p.x,
      y: p.y,
      r: (kind === 1 ? 156 : 100) * this.area,
      t: kind === 1 ? 2.4 : 1.8,
      tick: 0,
      kind,
    });
  }
  attack(a: number, target: XY) {
    const p = this.p,
      w = p.weapon;
    p.angle = a;
    p.attack = 0.001;
    this.sound(['cut', 'gun', 'spell'][w]);
    this.buffer = 0;
    this.attacks++;
    p.combo = this.comboTime > 0 ? (p.combo + 1) % (w === 1 ? 6 : 3) : 0;
    this.comboTime = 0.86;
    const fin = p.combo === (w === 1 ? 5 : 2);
    const extra = fin && this.has(15) ? 2 : 1;
    p.cd =
      (w === 0 ? (fin ? 0.38 : 0.225) : w === 1 ? 0.135 : 0.405) /
      (this.has(15) ? 1.3 : 1) /
      (this.awake > 0 ? 1.3 : 1);
    if (w === 0) {
      move(p, a, min(fin ? 39 : 24, max(0, dist(p, target) - 52)));
      clip(p);
      const r = fin ? 157 : 128;
      this.effect(p, 'arc', hues[0], r, 0.2, a, p.combo);
      for (const e of this.enemies)
        if (dist(e, p) < r + e.radius && (fin || dist(e, p) < 60 || cos(bearing(p, e) - a) > 0.03)) {
          this.hit(e, (fin ? 52 : 31) * extra, true, false, fin ? 420 : 140);
          this.stop = fin ? 0.055 : 0.024;
        }
    } else if (w === 1) {
      this.shoot(p, a, 1140, (fin ? 43 : 18) * extra, fin ? 2 : 0);
      this.effect(p, 'slash', hues[1], 66, 0.085, a, 0);
      this.shake = fin ? 4 : 1.6;
    } else this.shoot(p, a, 595, (fin ? 66 : 43) * extra, 1);
    if (this.has(8)) this.shoot(p, a + 0.34, 530, 17, 4);
    if (this.has(10) && this.attacks % 3 === 0) this.blast(target, 118 * this.area, 36, hues[2], true);
  }
  player(dt: number, input: ScriptInputAPI) {
    const p = this.p,
      axis = input.getMoveAxis(),
      m = hypot(axis.x, axis.y),
      dir = atan2(axis.y, axis.x);
    const aim = input.getAimWorldPosition();
    let target: XY = aim
      ? { x: aim.x, y: aim.z }
      : (this.nearest(p) ?? { x: p.x + cos(p.angle) * 140, y: p.y + sin(p.angle) * 140 });
    if (aim) {
      const near = this.nearest(target, 80);
      if (near) target = near;
    }
    const a = bearing(p, target);
    p.cd -= dt;
    this.comboTime -= dt;
    this.inv -= dt;
    this.awake -= dt;
    this.kit.tick(this, dt);
    this.charges = min(this.cap, this.charges + dt / (this.has(17) ? 0.72 : 0.96));
    p.move = min(1, m);
    p.strideAngle = dir;
    p.time += dt;
    if (p.attack && (p.attack += dt * 5.8) >= 1) p.attack = 0;
    if (this.dashBuffer > 0 && this.charges >= 1 && this.dash <= 0.03) {
      this.dashBuffer = 0;
      this.charges--;
      this.perfect = false;
      this.dash = 0.157;
      this.inv = max(this.inv, 0.25);
      this.dashAngle = m ? dir : a;
      p.angle = this.dashAngle;
      this.sound('dash');
      if (this.has(2)) this.field(p, 0);
      if (this.has(5)) this.bolt({ x: p.x, y: p.y });
    }
    if (this.dash > 0) {
      this.dash -= dt;
      move(p, this.dashAngle, dt * 1280);
      if (this.dash <= 0 || this.fx.length % 2 === 0)
        this.effect(p, 'ghost', hues[p.weapon], 32, 0.18, this.dashAngle);
      else this.effect(p, 'spark', hues[1], 60, 0.19, this.dashAngle + PI);
      clip(p);
      return;
    }
    if (m) move(p, dir, dt * (this.awake > 0 ? 397 : 320));
    clip(p);
    if (!p.attack) p.angle = aim || input.isKeyDown('KeyJ') ? a : m ? dir : p.angle;
    const id = this.kit.pending;
    if (this.skillBuffer > 0 && this.kit.cd[id] <= 0 && (id % 4 !== 3 || this.rage >= 100))
      this.kit.cast(this, id, a, target);
    else if (p.cd <= 0 && (this.buffer > 0 || input.isKeyDown('Mouse0') || input.isKeyDown('KeyJ')))
      this.attack(a, target);
    this.buffer -= dt;
    this.skillBuffer -= dt;
    this.dashBuffer -= dt;
  }
  enemy(e: Actor, dt: number) {
    const k = e.kind,
      p = this.p,
      [, speed, range, wind, recover, dmg] = stats[k];
    e.time += dt;
    e.move = 0;
    e.flash = max(0, e.flash - dt * 8);
    e.slow -= dt;
    if (e.spawn > 0) {
      e.spawn -= dt;
      return;
    }
    if (e.burn > 0) {
      const old = e.burn;
      e.burn -= dt;
      if (Math.floor(old * 3) > Math.floor(e.burn * 3)) this.hit(e, 5);
    }
    if (e.hp <= 0) return;
    e.x += e.vx * dt;
    e.y += e.vy * dt;
    e.vx *= 1 - 10 * dt;
    e.vy *= 1 - 10 * dt;
    clip(e);
    if ((e.stun -= dt) > 0 || this.runes.frozen(e)) return;
    if (e.attack && (e.attack += dt * 3.4) >= 1) e.attack = 0;
    const d = dist(p, e),
      a = bearing(e, p);
    const phase = k === 13 ? (e.hp <= e.maxHp / 3 ? 2 : e.hp <= (2 * e.maxHp) / 3 ? 1 : 0) : 0;
    if (phase !== e.phase) {
      e.phase = phase;
      e.charge = e.wind = 0;
      e.combo = 0;
      e.cd = 0.15;
      this.effect(e, 'ring', hues[3], 330, 1.2);
      this.burst(e, 10 + phase * 4, 180, 10);
      this.spawn(phase === 1 ? 7 : 6, 260, 285);
      this.spawn(phase === 1 ? 2 : 9, 1180, 610);
      this.effect(e, 'text', hues[3], 28, 1.2, 0, 0, phase === 1 ? '二相 · 招魂' : '终相 · 业火');
      this.sound('gate');
    }
    if (e.seal > 0) {
      e.seal -= dt;
      return;
    }
    if (e.charge > 0) {
      e.charge -= dt;
      e.move = 1;
      move(e, e.angle, dt * (k === 1 ? 870 : 1340));
      clip(e);
      if (dist(e, p) < e.radius + 25) this.hurt(dmg);
      if (e.charge <= 0 && k === 10) this.burst(e, 10, 224, 10);
      return;
    }
    if (e.wind) {
      e.wind += (dt * (1 + phase * 0.22)) / wind;
      if (e.wind < 1) return;
      e.wind = 0;
      e.attack = 0.001;
      e.cd = recover / (1 + phase * 0.32);
      const spot = { x: e.tx, y: e.ty };
      const pat = e.pattern;
      if (pat === 1) {
        e.charge = k === 1 ? 0.256 : k === 6 ? 0.29 : 0.39;
      } else if (pat === 2) {
        for (let i = k === 9 ? -2 : 0; i <= (k === 9 ? 2 : 0); i++)
          this.shoot(e, e.angle + i * 0.23, k === 2 ? 485 : 280, dmg, -1);
      } else if (pat === 3) {
        const r = k === 5 ? 95 : 132;
        this.effect(spot, 'ring', hues[3], r, 0.32);
        if (dist(spot, p) < r) this.hurt(dmg);
        if (k === 11 || k === 13) this.burst(spot, 8 + phase * 3, 205, 10);
      } else if (pat === 4) {
        if (this.enemies.length < 12) {
          this.spawn(k === 8 ? 0 : 4, e.x + 58, e.y);
          this.spawn(k === 8 ? 1 : 4, e.x - 58, e.y);
        }
        this.burst(e, 8, 190, 8);
      } else if (pat === 5) {
        this.burst(e, 14 + phase * 4, 255, 12);
        if (k === 13) for (let i = -2; i <= 2; i++) this.shoot(e, e.angle + i * 0.16, 420, 11, -1);
      } else {
        const r = this.reach(k);
        this.effect(e, 'ring', hues[3], r, 0.27);
        if (d < r) this.hurt(dmg);
        if (k === 4) e.hp = 0;
        if (k === 12) this.burst(e, 9, 215, 10);
      }
      e.combo++;
      return;
    }
    e.cd -= dt;
    e.angle = a;
    if (e.cd <= 0 && d <= range) {
      e.wind = 0.001;
      e.tx = p.x;
      e.ty = p.y;
      e.pattern =
        k === 13
          ? [3, 5, 1, 3, 4, 5][e.combo % 6]
          : k === 12
            ? d < 120
              ? 0
              : 1
            : k === 11
              ? [3, 5, 4][e.combo % 3]
              : k === 10
                ? d < 155
                  ? 0
                  : 1
                : [0, 1, 2, 0, 0, 3, 1, 0, 4, 2][k];
      return;
    }
    const ranged = [2, 5, 8, 9, 11, 13].includes(k);
    let walk = a;
    if (ranged && d < range * 0.72) walk += d < 190 ? PI : sin(e.time * 0.9) > 0 ? 1.57 : -1.57;
    else if (!ranged && d < 48) return;
    e.move = 1;
    move(e, walk, dt * speed * (e.slow > 0 ? 0.42 : 1));
    clip(e);
  }
  reach(k: number) {
    return k === 10 || k === 12 ? 166 : k === 3 ? 134 : k === 4 ? 112 : k === 7 ? 101 : 78;
  }
  burst(e: XY, n: number, speed: number, damage: number) {
    for (let i = 0; i < n; i++) this.shoot(e, (i * PI * 2) / n + this.time, speed, damage, -1);
  }
  projectiles(dt: number) {
    for (const s of this.shots) {
      if (s.t <= 0) continue;
      s.t -= dt;
      if (s.kind === 1 || s.kind === 4) {
        const e = this.nearest(s);
        if (e)
          s.a += max(-dt * 9, min(dt * 9, atan2(sin(bearing(s, e) - s.a), cos(bearing(s, e) - s.a))));
      }
      move(s, s.a, dt * s.v);
      if (s.x < 55 || s.x > 1385 || s.y < 65 || s.y > 790) s.t = 0;
      if (s.kind < 0) {
        if (dist(s, this.p) < 23) {
          this.hurt(s.damage);
          s.t = 0;
        }
      } else
        for (const e of this.enemies) {
          if (e.hp <= 0 || s.hits.has(e) || dist(s, e) > e.radius + 10) continue;
          s.hits.add(e);
          if (s.kind === 1) this.blast(s, 91 * this.area, s.damage, hues[2], true);
          else if (s.skill >= 0) this.kit.strike(this, s.skill, e, s.damage, 80);
          else this.hit(e, s.damage, true, false, 80);
          if (s.kind !== 2 && s.kind !== 3) {
            s.t = 0;
            break;
          }
        }
    }
    for (const f of this.fields) {
      f.t -= dt;
      f.tick -= dt;
      for (const e of this.enemies)
        if (dist(e, f) < f.r + e.radius) {
          e.slow = max(0.12, e.slow);
          if (f.kind === 1 && e.kind < 10) move(e, bearing(e, f), min(dist(e, f), dt * 188));
          if (f.tick <= 0) {
            if (!f.kind) e.burn = 2;
            if (f.skill >= 0) this.kit.strike(this, f.skill, e, 20);
            else this.hit(e, 9);
          }
        }
      if (f.tick <= 0) f.tick = 0.31;
    }
    compact(this.fields);
    compact(this.shots);
  }
  step(dt: number, input: ScriptInputAPI) {
    if (this.mode !== 'play') return;
    const key = input.wasKeyPressed;
    if (key('Space') || key('ShiftLeft')) this.dashBuffer = 0.16;
    if (key('Mouse0') || key('KeyJ')) this.buffer = 0.16;
    for (let i = 0; i < 3; i++)
      if (key('Digit' + (i + 1)) && this.p.weapon !== i) {
        this.p.weapon = i;
        this.comboTime = 0;
        this.skillBuffer = 0;
        this.effect(this.p, 'ring', hues[i], 67, 0.18);
        this.sound('swap');
      }
    const slot = key('KeyE')
      ? 3
      : key('KeyF')
        ? 2
        : key('KeyQ')
          ? 1
          : key('Mouse2') || key('KeyK')
            ? 0
            : -1;
    if (slot >= 0) {
      this.kit.pending = this.p.weapon * 4 + slot;
      this.skillBuffer = 0.22;
    }
    this.shake *= 1 - dt * 13;
    this.red -= dt;
    if ((this.stop -= dt) > 0) return;
    this.time += dt;
    this.intro -= dt;
    if ((this.streakTime -= dt) <= 0) this.streak = 0;
    this.player(dt, input);
    for (const e of this.enemies) if (e.hp > 0) this.enemy(e, dt);
    this.projectiles(dt);
    // Bounded live encounter, resolve contacts once per pair.
    for (let i = 0; i < this.enemies.length; i++) {
      const e = this.enemies[i];
      for (let j = 0; j < i; j++) {
        const other = this.enemies[j],
          d = dist(e, other),
          gap = e.radius + other.radius - d;
        if (gap > 0) {
          const a = bearing(e, other);
          if (!e.wind) move(e, a, -gap * 0.46);
          if (!other.wind) move(other, a, gap * 0.46);
          clip(e);
          clip(other);
        }
      }
    }
    for (let i = this.enemies.length - 1; i >= 0; i--) {
      const e = this.enemies[i];
      if (e.hp > 0) continue;
      this.enemies.splice(i, 1);
      this.kills++;
      this.spark(e, '#ff8457', 19);
      this.effect(e, 'ring', '#ff9e62', 75, 0.29);
      if (this.has(14) && this.p.hp > 0) this.p.hp = min(this.p.maxHp, this.p.hp + 3);
      if (this.has(1)) this.blast(e, 128, 45, hues[0], false, false, true);
      if (e.kind >= 10) {
        this.stop = 0.13;
        this.shake = 15;
        this.sound('gate');
      }
    }
    for (const f of this.fx) f.t -= dt;
    compact(this.fx);
    if (!this.enemies.length && this.p.hp > 0) {
      this.shots.length = 0;
      this.next += dt;
      if (this.next > 0.82) {
        this.next = 0;
        if (++this.wave < rooms[this.room].length) this.spawnWave();
        else {
          this.mode = this.room === rooms.length - 1 ? 'win' : 'draft';
          this.roll();
          this.sound('clear');
        }
      }
    }
  }
}
function compact(list: { t: number }[]) {
  let j = 0;
  for (const v of list) if (v.t > 0) list[j++] = v;
  list.length = j;
}
