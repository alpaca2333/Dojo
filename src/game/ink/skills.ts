import type { Run, Actor, XY } from './combat';
import { hues } from './content';
import { colors, Runes } from './runes';
export const keys = ['K', 'Q', 'F', 'E'];
// name, inscription capacity, cooldown (0 = full spirit), behavior
export const skills: [string, number, number, string][] = [
  ['逆潮', 2, 3.3, '穿身突斩，终点震荡'],
  ['归鞘', 1, 4.7, '招架半秒，成功反斩四周'],
  ['卷尘', 2, 5.8, '三段旋斩，随身移动'],
  ['千刃', 3, 0, '闪斩追猎，终结震地'],
  ['散华', 2, 3.8, '后撤并扇射贯穿弹'],
  ['穿云', 2, 4.4, '直线贯穿，远端增伤'],
  ['机巧', 1, 6.5, '架设自动索敌灵炮'],
  ['天诛', 3, 0, '锁定敌群连续轰击'],
  ['沉星', 2, 5, '持续聚拢，周期重创'],
  ['星渡', 1, 4.3, '瞬移，两端星爆'],
  ['环月', 2, 5.6, '卫星环绕，阻截飞弹'],
  ['日蚀', 3, 0, '坍缩全场，引爆星核'],
];
const { cos, sin, PI, hypot, min, max, atan2 } = Math;
export class Kit {
  sockets: number[][] = Array.from({ length: 12 }, () => []);
  cd = new Float32Array(12);
  pending = 0;
  selected = 0;
  guard = 0;
  runes = new Runes();
  jobs: { time: number; fn: () => void }[] = [];
  get used() {
    let n = 0;
    for (const list of this.sockets) n += list.length;
    return n;
  }
  toggle(el: number, budget: number) {
    const list = this.sockets[this.selected],
      i = list.indexOf(el);
    if (i >= 0) list.splice(i, 1);
    else if (list.length < skills[this.selected][1] && this.used < budget) list.push(el);
  }
  reset() {
    this.cd.fill(0);
    this.guard = 0;
    this.jobs.length = 0;
    this.runes = new Runes();
  }
  tick(g: Run, dt: number) {
    for (let i = 0; i < 12; i++) this.cd[i] = max(0, this.cd[i] - dt);
    this.guard -= dt;
    this.runes.tick(g, dt);
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      const job = this.jobs[i];
      job.time -= dt;
      if (job.time <= 0) {
        this.jobs.splice(i, 1);
        job.fn();
      }
    }
  }
  color(id: number) {
    return colors[this.sockets[id][0]] ?? hues[Math.floor(id / 4)];
  }
  strike(g: Run, id: number, e: Actor, n: number, force = 0) {
    if (e.hp <= 0) return;
    g.hit(e, n, true, true, force);
    this.runes.inflict(g, e, this.sockets[id]);
  }
  aoe(g: Run, id: number, p: XY, r: number, n: number) {
    g.effect(p, 'ring', this.color(id), r, 0.32);
    for (const e of g.enemies)
      if (hypot(p.x - e.x, p.y - e.y) <= r + e.radius) this.strike(g, id, e, n);
  }
  counter(g: Run) {
    this.guard = 0;
    g.inv = 0.45;
    g.shake = 10;
    g.stop = 0.075;
    g.rage = min(100, g.rage + 18);
    g.sound('perfect');
    g.effect(g.p, 'arc', this.color(1), 266, 0.32, 0, 2);
    this.aoe(g, 1, g.p, 266, 165);
  }
  cast(g: Run, id: number, a: number, aim: XY) {
    const p = g.p,
      c = this.color(id),
      ult = id % 4 === 3;
    const target = { x: max(130, min(1310, aim.x)), y: max(150, min(732, aim.y)) };
    const origin = { x: p.x, y: p.y };
    const after = (time: number, fn: () => void) => this.jobs.push({ time, fn });
    const jump = (x: number, y: number) => {
      p.x = min(1310, max(130, x));
      p.y = min(732, max(150, y));
    };
    const pillar = (at: XY, r: number, n: number) => {
      g.effect(at, 'pillar', c, r, 0.45);
      this.aoe(g, id, at, r, n);
    };
    if (ult) {
      g.rage = 0;
      g.awake = g.has(19) ? 8 : 6;
      g.inv = 1.15;
      g.sound('gate');
      g.effect(p, 'text', c, 29, 0.82, 0, 0, skills[id][0]);
    }
    this.cd[id] = skills[id][2];
    g.skillBuffer = 0;
    g.shake = ult ? 12 : 5;
    p.angle = a;
    p.attack = 0.001;
    p.cd = max(0.13, p.cd);
    g.sound('skill');
    if (g.levels[4] >= 2) p.hp = min(p.maxHp, p.hp + 4);
    if (g.has(9)) g.field(target, 2);
    switch (id) {
      case 0:
        jump(p.x + 238 * cos(a), p.y + 238 * sin(a));
        g.inv = max(g.inv, 0.32);
        g.effect(origin, 'slash', c, 260, 0.26, a);
        for (const e of g.enemies) {
          const x = e.x - origin.x,
            y = e.y - origin.y,
            d = x * cos(a) + y * sin(a);
          if (d > -55 && d < 290 && Math.abs(x * sin(a) - y * cos(a)) < 86 + e.radius)
            this.strike(g, id, e, 85, 260);
        }
        this.aoe(g, id, p, 106, 35);
        g.stop = 0.04;
        break;
      case 1:
        this.guard = 0.55;
        g.effect(p, 'ring', c, 110, 0.55);
        this.aoe(g, id, p, 112, 36);
        break;
      case 2:
        for (let i = 0; i < 3; i++)
          after(0.23 * i, () => {
            p.attack = 0.001;
            p.combo = 2;
            g.sound('cut');
            g.effect(p, 'arc', c, 183, 0.26, p.angle, 2);
            this.aoe(g, id, p, 183, 43);
          });
        break;
      case 3:
        for (let i = 0; i < 6; i++)
          after(i * 0.135, () => {
            const e = g.nearest(p);
            if (!e) return;
            const b = atan2(e.y - p.y, e.x - p.x);
            g.effect(p, 'slash', c, hypot(p.x - e.x, p.y - e.y) + 42, 0.2, b);
            jump(e.x + 42 * cos(b), e.y + 42 * sin(b));
            p.angle = b + PI;
            p.attack = 0.001;
            g.effect(p, 'arc', c, 124, 0.17, b, i % 2);
            this.aoe(g, id, p, 128, 54);
            g.sound('cut');
          });
        after(0.87, () => pillar(p, 235, 126));
        break;
      case 4:
        for (let i = -5; i <= 5; i++) g.shoot(p, a + i * 0.115, 970, 28, 3, id);
        jump(p.x - 68 * cos(a), p.y - 68 * sin(a));
        g.inv = max(g.inv, 0.22);
        break;
      case 5:
        g.effect(p, 'slash', c, 1350, 0.24, a);
        for (const e of g.enemies) {
          const dx = e.x - p.x,
            dy = e.y - p.y,
            d = dx * cos(a) + dy * sin(a);
          if (d > 0 && Math.abs(dx * sin(a) - dy * cos(a)) < e.radius + 43)
            this.strike(g, id, e, 94 + min(90, d * 0.14), 340);
        }
        break;
      case 6:
        for (let i = 0; i < 10; i++)
          after(0.31 * i, () => {
            const e = g.nearest(origin);
            if (!e) return;
            g.effect(origin, 'pillar', c, 45, 0.33);
            g.shoot(origin, atan2(e.y - origin.y, e.x - origin.x), 775, 17, 4, id);
            g.sound('gun');
          });
        break;
      case 7:
        for (let i = 0; i < 12; i++)
          after(0.117 * i, () => {
            const e = g.enemies[i % g.enemies.length];
            if (e) {
              pillar(e, 115, 34);
              g.sound('gun');
              g.shake = 4;
            }
          });
        break;
      case 8:
        g.field(target, 1, id);
        break;
      case 9: {
        const d = min(333, hypot(target.x - p.x, target.y - p.y));
        jump(p.x + d * cos(a), p.y + d * sin(a));
        g.inv = max(0.38, g.inv);
        pillar(origin, 125 * g.area, 72);
        pillar(p, 125 * g.area, 72);
        break;
      }
      case 10:
        for (let i = 0; i < 36; i++)
          after(0.08 * i, () => {
            for (let j = 0; j < 3; j++) {
              const b = i * 0.34 + (j * PI * 2) / 3,
                x = p.x + 105 * cos(b),
                y = p.y + 105 * sin(b);
              g.effect({ x, y }, 'spark', c, 24, 0.18, b, 10);
              for (const s of g.shots) if (s.kind < 0 && hypot(s.x - x, s.y - y) < 54) s.t = 0;
              if (i % 3 === 0) this.aoe(g, id, { x, y }, 62, 17);
            }
          });
        break;
      case 11:
        for (let i = 0; i < 14; i++)
          after(0.055 * i, () => {
            g.effect(target, 'ring', c, 440 - i * 27, 0.13);
            for (const e of g.enemies) {
              if (e.kind < 10) {
                e.x += (target.x - e.x) * 0.19;
                e.y += (target.y - e.y) * 0.19;
              }
              if (i === 0) this.strike(g, id, e, 82);
            }
          });
        after(0.81, () => {
          pillar(target, 340 * g.area, 255);
          g.shake = 15;
          g.stop = 0.07;
        });
        break;
    }
  }
}
