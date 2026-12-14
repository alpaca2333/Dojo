import { defineScript, type ScriptInputAPI } from 'dojo/script';

export const weapons = ['弦月刃', '逐星弓', '溯夜杖'];
export const skills = [
  [
    ['折光', '三段连斩，终段横扫弹反'],
    ['掠影', '无敌穿行，斩开路径'],
    ['回轮', '吸附并旋斩三次'],
    ['月落', '瞬移至目标，震碎月环'],
  ],
  [
    ['流星', '连射，每三箭贯穿'],
    ['雁阵', '散射七箭，近身多重命中'],
    ['退潮', '后跃并留下延迟爆箭'],
    ['万星', '目标区域连续落下箭雨'],
  ],
  [
    ['星蚀', '命中时引爆星核'],
    ['引力井', '持续牵引并碾碎敌群'],
    ['镜界', '击退敌群，摧毁弹幕并护身'],
    ['天倾', '追踪敌人的六次星陨'],
  ],
];
export const caps = [3, 2, 1, 2];
export const elements = ['冰', '火', '雷', '毒'];
export const hues = [0x66efff, 0xff7944, 0xffde69, 0x97ff82];
export const boons = [
  '减速，叠满三层冻结',
  '点燃，击杀引爆周围',
  '向附近另一目标跳电',
  '叠毒持续腐蚀，最多五层',
];
export const facets = [
  ['第三击立刻冻结', '第三击喷发火环', '第三击跳电两次', '第三击叠满毒层'],
  ['起手冰封周身', '沿瞄准线留下三道火柱', '重置闪避', '施放处留下毒池'],
  ['获得一秒冰甲', '近身火浪击退', '战技冷却减两秒', '收割周围毒层回血'],
  ['全场冻结', '延迟二次爆炸', '召唤追击雷暴', '全场播撒五层毒'],
];
export const reactions = [
  '冰火 · 碎熔：爆裂并击退',
  '冰雷 · 永冻：瞬冻邻敌',
  '冰毒 · 孢晶：结晶毒池',
  '火雷 · 天罚：延迟落雷',
  '火毒 · 燃疫：引爆毒层并传染',
  '雷毒 · 汲电：吸血回能',
];
export const names = [
  '夜爪',
  '驰犬',
  '弦侍',
  '镜盾',
  '烬虫',
  '咏咒者',
  '幽翼',
  '丧钟',
  '祈灯',
  '母蛛',
  '双刃执刑者',
  '天火机枢',
  '招魂司',
  '蚀月女皇',
];
export const waves = [
  [0, 0, 0, 2, 1],
  [3, 2, 4, 4, 0, 1],
  [10, 6, 6, 0, 2],
  [5, 9, 8, 3, 4, 7],
  [11, 3, 2, 6, 6, 1],
  [7, 8, 5, 9, 9, 4, 1],
  [12, 10, 0, 2, 4],
  [13],
];
export const keys = ['MouseLeft', 'MouseRight', 'KeyE', 'KeyQ'];
const hp = [86, 70, 70, 150, 42, 88, 43, 198, 85, 96, 680, 810, 760, 4200];
const reinforcements = [
  [1, 0, 0, 2],
  [3, 4, 2, 5],
  [1, 0, 6, 7],
  [7, 3, 2, 5, 6],
  [2, 3, 5, 1, 8],
  [8, 7, 4, 5, 6, 6],
  [11, 2, 1, 9],
  [],
];
const pace = [3, 4, 2, 2.3, 4, 2, 5.4, 1.8, 2, 3, 4.8, 1.2, 2.5, 3.1];
const cds = [
  [0.29, 2.4, 4.5, 1],
  [0.22, 2.3, 3.6, 1],
  [0.4, 3.6, 4.9, 1],
];
const { sin, cos, atan2, min, max, hypot, PI } = Math;
export type Point = { x: number; z: number };
export const runSpeed = 7.6;
export const dashTravelTime = 0.165;
const dist = (a: Point, b: Point) => hypot(a.x - b.x, a.z - b.z);
const angle = (a: Point, b: Point) => atan2(b.x - a.x, b.z - a.z);
function move(p: Point, yaw: number, d: number, limit = 13.65) {
  p.x += sin(yaw) * d;
  p.z += cos(yaw) * d;
  const s = max(1, hypot(p.x, p.z) / limit);
  p.x /= s;
  p.z /= s;
}
export class Body {
  yaw = 0;
  speed = 0;
  flash = 0;
  action = -1;
  remaining = 0;
  duration = 1;
  constructor(
    public x = 0,
    public z = 0,
    public kind = -1,
  ) {}
  animate(action: number, duration: number) {
    this.action = action;
    this.duration = this.remaining = duration;
  }
  tick(dt: number) {
    this.flash = max(0, this.flash - dt * 6);
    this.remaining -= dt;
    if (this.remaining <= 0) this.action = -1;
    this.speed = 0;
  }
}
export class Foe extends Body {
  hp = hp[this.kind];
  maxHp = this.hp;
  phase = 0;
  veil = 0;
  cool = 0.7;
  wind = 0;
  rush = 0;
  turn = 0;
  target = { x: 0, z: 0 };
  chill = 0;
  freeze = 0;
  poison = 0;
  burn = 0;
  dot = 0.45;
  react = 0;
  knock = 0;
  direction = 0;
  mark = [0, 0, 0, 0];
  get size() {
    return this.kind === 13 ? 1.35 : this.kind >= 10 ? 0.9 : 0.58;
  }
}
export type Shot = Point & {
  yaw: number;
  speed: number;
  power: number;
  slot: number;
  life: number;
  through: boolean;
  finisher: boolean;
  hit: Set<Foe>;
};
export type Event = Point & {
  type: string;
  yaw: number;
  radius: number;
  color: number;
  duration: number;
  label?: string;
  reverse?: boolean;
};
const red = 0xff355e;
export const pulsePeriod = 1.24;
export class Battle {
  hero = new Body();
  foes: Foe[] = [];
  shots: Shot[] = [];
  events: Event[] = [];
  tasks: { time: number; run: () => void }[] = [];
  mode: 'title' | 'choose' | 'play' | 'won' | 'lost' | 'pause' = 'title';
  weapon = 0;
  selectionAge = 1;
  lookX = 0;
  lookY = 0;
  lookingAtCamera = false;
  gazeDwell = 0;
  glanceAge = 1;
  resultTime = 0;
  wave = 0;
  life = 120;
  lowSince: number | null = null;
  recoveredAt = -1;
  private restoredThisFrame = 0;
  lastLowCue = -2;
  energy = 35;
  readyAt: number | null = null;
  time = 0;
  kills = 0;
  combo = 0;
  last = -2;
  grace = 0;
  invincible = 0;
  impactAt = -1;
  impactYaw = 0;
  dash = 0;
  dashCD = 0;
  landedAt = -1;
  brakeAt = -1;
  private runDistance = 0;
  travelYaw = 0;
  releaseYaw = 0;
  primaryHeld = false;
  private strideYaw = 0;
  private strideAt = 0;
  private lastCurve = -1;
  arrivalAt = -1;
  // Capture fixed-step positions, including arena clamping. Rendering can skip a whole dash.
  readonly wake = [{ x: 0, z: 0, yaw: 0, at: -1 }, { x: 0, z: 0, yaw: 0, at: -1 }];
  private dashSegment = 0;
  private traceDash() {
    const origin = this.wake[this.dashSegment];
    const travel = dist(origin, this.hero);
    if (travel < 0.18) return;
    this.fx('silk', origin, travel / 1.04, 0x9ccaff, 0.21, angle(origin, this.hero));
  }
  private stamp(index: number) {
    const pose = this.wake[index];
    pose.x = this.hero.x;
    pose.z = this.hero.z;
    pose.yaw = this.hero.yaw;
    pose.at = this.time;
  }
  lock = 0;
  stop = 0;
  buffer = -1;
  window = 0;
  cooldown = [0, 0, 0, 0];
  sockets: number[][] = [[], [], [], []];
  offers: number[] = [];
  previewElement = -1;
  previewAge = 0;
  seed = 1;
  second = false;
  finisher = false;
  random() {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }
  start(weapon: number, seed: number) {
    this.weapon = weapon;
    this.seed = seed;
    this.draft();
  }
  draft() {
    this.mode = 'choose';
    this.offers = [];
    const pool = elements
      .map((_, i) => i)
      .filter((i) => this.sockets.some((list, s) => list.length < caps[s] && !list.includes(i)));
    while (pool.length && this.offers.length < 3)
      this.offers.push(pool.splice(Math.floor(this.random() * pool.length), 1)[0]);
    this.previewElement = this.offers[0] ?? -1;
    this.previewAge = 0;
  }
  equip(slot: number, el: number) {
    if (
      this.mode !== 'choose' ||
      !this.offers.includes(el) ||
      !this.sockets[slot] ||
      this.sockets[slot].length >= caps[slot] ||
      this.sockets[slot].includes(el)
    )
      return;
    this.sockets[slot].push(el);
    this.mode = 'play';
    // Wave recovery already has its own entrance cue.
    this.life = min(120, this.life + 18);
    this.recoveredAt = -1;
    this.restoredThisFrame = 0;
    this.cooldown.fill(0);
    this.dashCD = this.lock = this.dash = this.stop = this.window = 0;
    this.combo = 0;
    this.last = -2;
    this.hero.x = this.hero.z = 0;
    this.hero.yaw = this.travelYaw = this.releaseYaw = PI;
    this.primaryHeld = false;
    this.impactAt = -1;
    this.wake[0].at = this.wake[1].at = -1;
    this.landedAt = this.brakeAt = this.lastCurve = -1;
    this.runDistance = 0;
    this.hero.flash = 0;
    this.hero.animate(-1, 0.1);
    this.hero.speed = 0;
    this.arrivalAt = this.time;
    // A full charge can carry over, but its one-shot cue must not replay.
    this.readyAt = this.energy >= 100 ? this.time - 1 : null;
    this.fx('arrival', this.hero, 1.65, hues[el], 0.78, this.hero.yaw);
    this.invincible = 0.65;
    this.second = false;
    this.pack(waves[this.wave]);
  }
  pack(group: number[]) {
    const offset = this.random() * PI * 2;
    group.forEach((k, i) => {
      const yaw = group.length === 1 ? PI : offset + (i * 2 * PI) / group.length;
      const pos = { x: sin(yaw) * 8, z: cos(yaw) * 8 };
      if (dist(this.hero, pos) < 4) {
        pos.x *= -0.65;
        pos.z *= -0.65;
      }
      this.spawn(k, pos, yaw, this.random() * 1.4);
    });
  }
  fx(type: string, p: Point, radius: number, color: number, duration = 0.35, yaw = 0, label?: string, reverse = false) {
    this.events.push({ type, x: p.x, z: p.z, yaw, radius, color, duration, label, reverse });
  }
  after(delay: number, run: () => void) {
    this.tasks.push({ time: this.time + delay, run });
  }
  readonly limits = new Map<number, number>();
  spawn(k: number, p: Point, yaw: number, d: number) {
    if (this.foes.length >= 18) return;
    let capacity = this.limits.get(k) ?? 18;
    for (const foe of this.foes) if (foe.kind === k && foe.hp > 0) capacity--;
    if (capacity <= 0) return;
    const f = new Foe(p.x, p.z, k);
    move(f, yaw, d, 12.8);
    f.yaw = angle(f, this.hero);
    this.foes.push(f);
    this.fx('spawn', f, 1.2, red, 0.65);
  }
  nearest(p: Point, range: number, skip?: Foe) {
    let target: Foe | undefined;
    for (const f of this.foes)
      if (f !== skip && f.hp > 0 && dist(p, f) < range) {
        target = f;
        range = dist(p, f);
      }
    return target;
  }
  color(s: number) {
    return hues[this.sockets[s]?.[0]] ?? [0xffedaa, 0x88eaff, 0xde9aff][this.weapon];
  }
  private sourceYaw(source: Point) {
    return dist(this.hero, source) < 0.001 ? this.hero.yaw : angle(this.hero, source);
  }
  hurt(d: number, sourceYaw = this.hero.yaw) {
    if (this.invincible > 0 || this.life <= 0) return;
    this.arrivalAt = -1;
    this.brakeAt = -1;
    this.runDistance = 0;
    this.recoveredAt = -1;
    this.life = max(0, this.life - d);
    this.invincible = 0.65;
    this.hero.flash = 1;
    this.impactAt = this.time;
    this.impactYaw = sourceYaw;
    this.fx('hit', this.hero, 1.3, red, 0.28, sourceYaw, `−${d}`);
    this.fx('fracture', this.hero, 1.15, red, 0.36, sourceYaw);
  }
  damage(f: Foe, d: number, c: number) {
    if (f.hp <= 0 || f.veil > 0) return;
    f.hp -= d;
    if (f.kind === 13 && f.phase < 2 && f.hp <= (f.maxHp * (2 - f.phase)) / 3) {
      f.hp = (f.maxHp * (2 - f.phase)) / 3;
      f.phase++;
      f.veil = 2.55;
      f.rush = f.wind = f.freeze = 0;
      f.cool = 0.1;
      f.turn = 0;
      this.fx('nova', f, 3, red, 0.75, 0, f.phase === 1 ? '半蚀 · 星雨' : '全蚀 · 暗潮');
      for (let n = 0; n < 4; n++)
        this.after(n * 0.46, () => {
          const p = { x: this.hero.x, z: this.hero.z };
          this.fx('warning', p, 2.5, red, 0.8);
          this.after(0.8, () => {
            this.fx('bolt', p, 2.5, red);
            if (dist(p, this.hero) < 2.65) this.hurt(18, this.sourceYaw(p));
          });
          if (f.phase === 2) for (let j = 0; j < 12; j++) this.shoot(f, n * 0.29 + (j * PI) / 6, 6, 13, -1);
        });
    }
    f.flash = 1;
    this.fx('number', f, 1, c, 0.5, 0, String(Math.round(d)));
    if (f.hp <= 0) {
      this.kills++;
      this.fx('burst', f, f.size * 1.45, c, 0.26);
      this.energy = min(100, this.energy + 4);
      if (f.burn > 0) {
        this.fx('flame', f, 2.8, hues[1]);
        this.area(f, 2.8, 21, -1);
      }
      if (f.kind === 9) for (let i = 0; i < 3; i++) this.spawn(6, f, i * 2.1, 1);
    }
  }
  knock(f: Foe, from: Point, strength: number) {
    f.direction = angle(from, f);
    f.knock = strength * (f.kind >= 10 ? 0.2 : 1);
  }
  private restoreLife(amount: number) {
    const gain = min(120 - this.life, amount);
    if (gain <= 0) return;
    const wasLow = this.life <= 30;
    this.life += gain;
    this.restoredThisFrame += gain;
    if (wasLow && this.life > 30) this.recoveredAt = this.time;
  }
  flushRecovery() {
    const gain = this.restoredThisFrame;
    this.restoredThisFrame = 0;
    if (gain && this.mode === 'play' && this.life > 0) {
      this.fx('renewal', this.hero, 1.08 + min(gain, 12) * 0.038, 0x69ffc4, 0.74, this.hero.yaw, `+${gain}`);
    }
  }
  react(f: Foe, a: number, b: number) {
    const id = 10 * min(a, b) + max(a, b),
      p = { x: f.x, z: f.z };
    const i = [1, 2, 3, 12, 13, 23].indexOf(id);
    this.fx('reaction', f, 1, hues[b], 0.7, 0, reactions[i].split(' · ')[1].slice(0, 2));
    if (id === 1) {
      this.fx('burst', p, 3, hues[1]);
      this.area(p, 3, 28, -1, 9);
    }
    if (id === 2) {
      this.fx('frost', p, 3, hues[0]);
      for (const t of this.foes) if (dist(p, t) < 3) t.freeze = t.kind >= 10 ? 0.3 : 1.2;
    }
    if (id === 3) {
      for (let j = 0; j < 5; j++)
        this.after(j * 0.45, () => {
          this.fx('venom', p, 2.8, hues[3], 0.52);
          for (const t of this.foes)
            if (dist(p, t) < 2.8) {
              t.mark[0] = 1;
              this.damage(t, 9, hues[3]);
            }
        });
    }
    if (id === 12)
      this.after(0.28, () => {
        this.fx('bolt', p, 2.1, hues[2]);
        this.area(p, 2.1, 52, -1);
      });
    if (id === 13) {
      this.fx('flame', p, 3.5, hues[3]);
      this.area(p, 3.5, 14 + 9 * f.poison, -1);
      f.poison = 0;
      for (const t of this.foes)
        if (t !== f && dist(p, t) < 3.5) {
          t.poison = min(5, t.poison + 2);
          t.mark[3] = 4;
        }
    }
    if (id === 23) {
      this.restoreLife(2);
      this.energy = min(100, this.energy + 5);
    }
  }
  hit(f: Foe, d: number, s: number) {
    if (f.hp <= 0 || f.veil > 0) return;
    const c = this.color(s);
    if (s < 0) {
      this.damage(f, d, c);
      return;
    }
    const shield = f.kind === 3 && cos(f.yaw - angle(f, this.hero)) > 0.55 && s === 0 && f.freeze <= 0;
    this.damage(f, d * (shield ? 0.36 : 1), c);
    this.fx('hit', f, 0.7, c, 0.18, this.hero.yaw);
    if (s !== 3) this.energy = min(100, this.energy + min(5, d * 0.13));
    if (this.weapon === 0 && s === 0) this.stop = max(this.stop, 0.033);
    for (const e of this.sockets[s]) {
      if (s === 0 && this.finisher) {
        if (e === 0) f.freeze = f.kind >= 10 ? 0.32 : 1.25;
        if (e === 1) {
          this.fx('flame', f, 2, hues[1]);
          this.area(f, 2, 13, -1);
        }
        if (e === 2) {
          const a = this.nearest(f, 6, f);
          const t = a && this.nearest(a, 6, a);
          if (a && t) {
            this.fx('beam', a, dist(a, t), hues[2], 0.24, angle(a, t));
            this.damage(t, 20, hues[2]);
          }
        }
        if (e === 3) f.poison = 5;
      }
      f.mark[e] = e === 3 ? 4 : 2.6;
      if (e === 0 && ++f.chill >= 3) {
        f.chill = 0;
        f.freeze = f.kind >= 10 ? 0.25 : 1.15;
        this.fx('frost', f, 1.5, hues[0]);
      }
      if (e === 1) f.burn = 2.6;
      if (e === 2) {
        const t = this.nearest(f, 5, f);
        if (t) {
          this.fx('beam', f, dist(f, t), hues[2], 0.18, angle(f, t));
          this.damage(t, 15, hues[2]);
        }
      }
      if (e === 3) f.poison = min(5, f.poison + 1);
      if (f.react <= 0) {
        let other = -1;
        for (let n = 0; n < 4; n++)
          if (n !== e && f.mark[n] > 0 && (other < 0 || f.mark[n] < f.mark[other])) other = n;
        if (other >= 0) {
          f.mark[other] = 0;
          f.react = 0.65;
          this.react(f, e, other);
        }
      }
    }
  }
  area(p: Point, r: number, d: number, s: number, force = 0) {
    for (const f of this.foes)
      if (f.hp > 0 && dist(p, f) < r + f.size) {
        this.hit(f, d, s);
        if (force) this.knock(f, p, force);
      }
  }
  shoot(p: Point, yaw: number, speed: number, power: number, slot: number, through = false) {
    this.shots.push({
      x: p.x,
      z: p.z,
      yaw,
      speed,
      power,
      slot,
      life: 2.6,
      through,
      finisher: slot === 0 && this.finisher,
      hit: new Set(),
    });
  }
  imbue(s: number, o: Point, p: Point, yaw: number) {
    for (const e of this.sockets[s]) {
      const c = hues[e];
      if (e === 0) {
        if (s === 2) this.invincible = max(this.invincible, 1);
        else
          for (const f of this.foes)
            if (s === 3 || dist(f, o) < 3) {
              f.freeze = f.kind >= 10 ? 0.38 : s === 3 ? 2.4 : 1.15;
              this.fx('frost', f, 1, c);
            }
      }
      if (e === 1) {
        if (s === 1)
          for (let i = 1; i <= 3; i++)
            this.after(i * 0.15, () => {
              const q = { ...o };
              move(q, yaw, 2 * i);
              this.fx('flame', q, 1.6, c);
              this.area(q, 1.6, 22, -1);
            });
        if (s === 2) {
          this.fx('flame', o, 3.5, c);
          this.area(o, 3.5, 33, -1, 12);
        }
        if (s === 3)
          this.after(1.2, () => {
            this.fx('burst', p, 5, c, 0.55);
            this.area(p, 5, 106, -1, 12);
          });
      }
      if (e === 2) {
        if (s === 1) this.dashCD = 0;
        if (s === 2) this.cooldown[1] = max(0, this.cooldown[1] - 2);
        if (s === 3)
          for (let j = 0; j < 5; j++)
            this.after(0.32 * j, () => {
              const t = this.nearest(p, 35);
              if (t) {
                this.fx('bolt', t, 2, c);
                this.area(t, 2, 25, -1);
              }
            });
      }
      if (e === 3) {
        if (s === 1)
          for (let i = 0; i < 6; i++)
            this.after(0.4 * i, () => {
              this.fx('venom', o, 2.8, c, 0.46);
              for (const t of this.foes)
                if (dist(t, o) < 2.8) {
                  t.poison = min(5, t.poison + 1);
                  t.mark[3] = 4;
                }
            });
        if (s === 2) {
          let count = 0;
          for (const f of this.foes)
            if (dist(f, o) < 5) {
              count += f.poison;
              f.poison = 0;
            }
          this.restoreLife(min(12, count));
        }
        if (s === 3)
          for (const f of this.foes) {
            f.poison = 5;
            f.mark[3] = 4;
            this.fx('venom', f, 1, c);
          }
      }
    }
  }
  cast(s: number, yaw: number, aim: Point) {
    const h = this.hero,
      w = this.weapon,
      c = this.color(s),
      origin = { x: h.x, z: h.z },
      p = { ...origin };
    move(p, yaw, min(dist(h, aim), 10));
    this.arrivalAt = -1;
    this.brakeAt = -1;
    this.runDistance = 0;
    this.cooldown[s] = cds[w][s];
    this.lock = s === 0 ? 0.115 : 0.23;
    h.yaw = this.releaseYaw = yaw;
    h.animate(s, s === 0 ? cds[w][0] : 0.46);
    if (s === 2 || s === 3) this.fx('aurora', origin, s === 3 ? 2.8 : 2.1, c, s === 3 ? 0.64 : 0.48, yaw);
    if (s === 3) {
      this.energy = 0;
      this.readyAt = null;
      this.invincible = 1;
      this.fx('dawn', p, w === 0 ? 6 : 5, c, 1.1, yaw);
    }
    if (s === 0) {
      this.combo = this.time - this.last < 0.8 ? (this.combo + 1) % 3 : 0;
      this.last = this.time;
      this.finisher = this.combo === 2;
      if (h.speed > 0.5 && !(w === 0 && this.finisher)) {
        const bearing = this.travelYaw - yaw;
        if (cos(bearing) < -0.5) this.fx('retreat', origin, 1.05, c, 0.31, this.travelYaw);
        else if (Math.abs(sin(bearing)) > 0.7) this.fx('crosswind', origin, 1.13, c, 0.27, this.travelYaw);
      }
    } else this.imbue(s, origin, p, yaw);
    if (w === 0) {
      if (s === 0) {
        const fin = this.combo === 2;
        if (fin) {
          this.invincible = max(this.invincible, 0.16);
          for (const shot of this.shots)
            if (shot.slot < 0 && dist(shot, h) < 3.6) {
              const victim = this.nearest(h, 30);
              shot.yaw = victim ? angle(shot, victim) : shot.yaw + PI;
              shot.slot = 0;
              shot.power = 32;
              shot.speed = 23;
              shot.life = 1.5;
            }
        }
        move(h, yaw, 0.42);
        this.fx(fin ? 'spin' : 'slash', h, fin ? 3.6 : 3.15, c, fin ? 0.29 : 0.24, yaw);
        if (fin) this.fx('echo', h, 3.6, c, 0.38, yaw);
        for (const f of this.foes)
          if (dist(f, h) < (fin ? 3.6 : 3.15) + f.size && (fin || cos(yaw - angle(h, f)) > -0.12)) {
            this.hit(f, fin ? 41 : 26, s);
            this.knock(f, h, fin ? 8 : 2);
          }
      } else if (s === 1) {
        this.invincible = max(this.invincible, 0.32);
        this.fx('dash', origin, 6, c, 0.3, yaw);
        const touched = new Set<Foe>();
        for (let i = 0; i < 6; i++)
          this.after(i * 0.022, () => {
            move(h, yaw, 1);
            for (const f of this.foes)
              if (dist(f, h) < 1.5 + f.size && !touched.has(f)) {
                this.hit(f, 56, s);
                touched.add(f);
              }
          });
      } else if (s === 2) {
        for (let i = 0; i < 3; i++)
          this.after(i * 0.16, () => {
            // Keep the full ring for the knockback beat; offset the two pulls.
            if (i < 2) this.fx('orbit', h, 4, c, 0.21, yaw + i * PI);
            else this.fx('spin', h, 4, c, 0.26, yaw);
            this.area(h, 4, 24, s, i === 2 ? 8 : -9);
          });
      } else {
        h.x = p.x;
        h.z = p.z;
        this.area(p, 6, 195, s, 14);
      }
    } else if (w === 1) {
      this.fx('arrow', h, 1.4, c, 0.22, yaw);
      if (s === 0) this.shoot(h, yaw, 29, 24, s, this.combo === 2);
      if (s === 1) for (let i = -3; i <= 3; i++) this.shoot(h, yaw + i * 0.16, 22, 19, s);
      if (s === 2) {
        move(h, yaw, -3.6);
        this.invincible = max(this.invincible, 0.36);
        this.fx('dash', h, 3.6, c, 0.3, yaw + PI);
        this.fx('cast', origin, 4, c, 0.6);
        this.after(0.5, () => {
          this.fx('burst', origin, 4, c);
          this.area(origin, 4, 94, s, 12);
        });
      }
      if (s === 3)
        for (let i = 0; i < 9; i++)
          this.after(i * 0.17, () => {
            this.fx('bolt', { x: p.x + sin(i * 4) * 2, z: p.z + cos(i * 4) * 2 }, 2, c);
            this.area(p, 5, 29, s);
          });
    } else {
      this.fx('cast', h, 1.6, c, 0.28, yaw);
      if (s === 0) this.shoot(h, yaw, 18, 35, s);
      if (s === 1)
        for (let i = 0; i < 9; i++)
          this.after(i * 0.2, () => {
            this.fx('spin', p, 3.8, c, 0.32);
            this.area(p, 4, 10, s, -13);
          });
      if (s === 2) {
        this.invincible = 1.6;
        this.shots = this.shots.filter((b) => b.slot >= 0);
        this.fx('nova', h, 4, c, 0.65);
        this.area(h, 4, 68, s, 19);
      }
      if (s === 3)
        for (let i = 0; i < 6; i++)
          this.after(i * 0.26, () => {
            const t = this.nearest(p, 30) ?? p;
            this.fx('bolt', t, 3, c);
            this.area(t, 3, 48, s);
          });
    }
  }
  player(input: ScriptInputAPI, dt: number) {
    const h = this.hero;
    h.tick(dt);
    this.invincible -= dt;
    this.dashCD -= dt;
    this.lock -= dt;
    this.window -= dt;
    for (let s = 0; s < 4; s++) {
      this.cooldown[s] = max(0, this.cooldown[s] - dt);
      if (input.wasKeyPressed(keys[s])) {
        this.buffer = s;
        this.window = 0.18;
      }
    }
    const axis = input.getMoveAxis(),
      moving = axis.x || axis.y,
      dir = atan2(axis.x, -axis.y);
    const aim = input.getAimWorldPosition() ??
      this.nearest(h, 35) ?? { x: h.x + sin(h.yaw) * 5, z: h.z + cos(h.yaw) * 5 };
    let yaw = angle(h, aim);
    const near = this.nearest(aim, 1.6);
    if (near) yaw = angle(h, near);
    if (input.wasKeyPressed('Space') && this.dashCD <= 0) {
      this.arrivalAt = -1;
      this.brakeAt = -1;
      this.runDistance = 0;
      this.dash = dashTravelTime;
      this.dashSegment = 0;
      this.wake[1].at = -1;
      this.dashCD = 0.69;
      this.invincible = max(this.invincible, 0.29);
      h.yaw = moving ? dir : yaw;
      h.animate(4, 0.22);
      this.stamp(0);
      // The wake is emitted at measured waypoints, not projected through the wall.
    }
    if (this.dash > 0) {
      move(h, h.yaw, dt * 25);
      const mid = dashTravelTime / 2;
      if (this.dash > mid && this.dash - dt <= mid && dist(h, this.wake[0]) > 0.7) {
        this.traceDash();
        this.stamp(1);
        this.dashSegment = 1;
      }
      this.dash -= dt;
      if (this.dash <= 0) {
        this.traceDash();
        this.landedAt = this.time;
        const travel = dist(h, this.wake[0]);
        this.fx('footfall', h, min(1.25, 0.55 + travel * 0.18), 0x82edff, 0.34, h.yaw);
      }
      return;
    }
    if (moving) {
      this.arrivalAt = -1;
      const x = h.x, z = h.z;
      const travel = dt * runSpeed;
      move(h, dir, travel);
      // A held direction against the arena boundary is not a running stride.
      const actual = hypot(h.x - x, h.z - z);
      h.speed = actual < travel * 0.08 ? 0 : actual >= travel * 0.999 ? 1 : actual / travel;
      if (h.speed > 0) this.travelYaw = atan2(h.x - x, h.z - z);
      if (this.lock <= 0) h.yaw = dir;
    }
    this.primaryHeld = input.isKeyDown(keys[0]);
    const s = this.window > 0 ? this.buffer : this.primaryHeld ? 0 : -1;
    if (s >= 0 && this.lock <= 0 && !this.cooldown[s] && (s !== 3 || this.energy >= 100)) {
      this.cast(s, yaw, aim);
      this.window = 0;
    }
    // Resolve commands first: an attack on the key-up tick takes precedence.
    if (h.action >= 0 || h.flash > 0) {
      this.runDistance = 0;
      this.brakeAt = -1;
    } else if (h.speed > 0) {
      // Only sustained, unassisted changes of direction leave a turning arc.
      // Use the shortest signed delta so crossing +/-pi doesn't cause a flash.
      // Keyboard turns often pass through a diagonal for a few fixed steps.
      // Keep the last stable heading for up to 90 ms after the first change.
      const delta = atan2(sin(dir - this.strideYaw), cos(dir - this.strideYaw));
      const sharp = Math.abs(delta) >= PI / 3;
      if (this.runDistance > 0.9 && sharp && this.time - this.lastCurve >= 0.32) {
        this.fx('bank', h, 1.17, this.color(0), 0.39, this.strideYaw + delta * 0.5, undefined, delta < 0);
        this.lastCurve = this.time;
      }
      if (!this.runDistance || sharp || this.time - this.strideAt >= 0.09) this.strideYaw = dir;
      if (this.strideYaw === dir) this.strideAt = this.time;
      this.runDistance += h.speed * dt * runSpeed;
      this.brakeAt = -1;
    } else if (this.runDistance > 0) {
      if (this.runDistance >= 1.1) {
        this.brakeAt = this.time;
        this.fx('brake', h, min(1.1, 0.58 + this.runDistance * 0.1), this.color(0), 0.37, h.yaw);
      }
      this.runDistance = 0;
    }
  }
  enemy(f: Foe, dt: number) {
    const k = f.kind,
      h = this.hero;
    f.tick(dt);
    if (f.veil > 0) {
      f.veil -= dt;
      return;
    }
    f.react -= dt;
    f.burn -= dt;
    f.dot -= dt;
    for (let i = 0; i < 4; i++) f.mark[i] -= dt;
    if (f.mark[0] <= 0) f.chill = 0;
    if (f.mark[3] <= 0) f.poison = 0;
    if (f.dot <= 0) {
      f.dot = 0.48;
      if (f.burn > 0) this.damage(f, 6, hues[1]);
      if (f.poison) this.damage(f, f.poison * 3, hues[3]);
    }
    if (f.hp <= 0) return;
    if (Math.abs(f.knock) > 0.1 && !f.wind) {
      move(f, f.direction, dt * f.knock);
      f.knock *= Math.exp(-8 * dt);
    }
    if (f.freeze > 0) {
      f.freeze -= dt;
      if (f.wind > 0) {
        f.wind = 0;
        f.cool = 0.18;
      }
      return;
    }
    const d = dist(h, f),
      boss = k === 13,
      ang = angle(f, h),
      ranged = [2, 5, 8, 11, 12].includes(k);
    const pattern = boss ? f.turn % (f.phase ? 4 : 3) : k === 10 ? f.turn % 2 : -1;
    const rush = k === 1 || pattern === 0,
      volley = k === 2 || k === 11 || pattern === 1 || pattern === 3,
      ground = k === 5 || pattern === 2;
    const radius = boss ? 3.4 : k === 7 ? 3 : k === 4 ? 2.5 : k === 8 ? 5 : 1.85;
    if (f.rush > 0) {
      move(f, f.yaw, dt * 19);
      f.rush -= dt;
      if (d < f.size + 0.85) this.hurt(boss ? 18 : 11, this.sourceYaw(f));
      return;
    }
    if (f.wind > 0) {
      f.wind -= dt;
      if (f.wind > 0) return;
      f.turn++;
      f.animate(1, 0.36);
      f.cool =
        (boss ? 0.84 - f.phase * 0.21 : k === 12 ? 4 : k === 8 ? 3 : k === 10 ? 0.64 : 1.35) +
        this.random() * 0.36;
      if (rush) {
        f.rush = 0.39;
        this.fx('dash', f, 7, red, 0.32, f.yaw);
      } else if (volley) {
        const count = boss ? 18 : k === 11 ? 7 : k === 10 ? 3 : 1;
        for (let j = 0; j < count; j++)
          this.shoot(
            f,
            f.yaw + (boss ? (j * 2 * PI) / count : (j - (count - 1) / 2) * 0.19),
            boss ? 8 : 10,
            boss ? 13 : 9,
            -1,
          );
        if (pattern === 3) for (let i = 0; i < 2; i++) this.spawn(6, f, i * PI, 2.5);
      } else if (k === 8) {
        this.fx('heal', f, 5, 0x8bffaa);
        for (const t of this.foes) if (t.hp > 0 && dist(t, f) < 5) t.hp = min(t.maxHp, t.hp + 22);
      } else if (k === 12) {
        for (let i = 0; i < 2; i++) this.spawn(i === 0 ? 0 : 4, f, i * PI, 2);
      } else {
        const p = ground ? f.target : f;
        this.fx(ground ? 'bolt' : 'burst', p, radius, red);
        if (dist(p, h) < radius + 0.23) this.hurt(boss ? 22 : k === 7 || k === 4 ? 17 : 10, this.sourceYaw(p));
        if (k === 4) f.hp = 0;
      }
      return;
    }
    f.cool -= dt;
    if (f.remaining > 0) return;
    f.yaw = ang;
    const range = rush ? 7 : ground || volley || ranged ? 10 : radius - 0.35;
    if (d < range && f.cool <= 0) {
      f.wind = k === 7 ? 0.93 : k === 4 ? 0.65 : boss ? 0.72 : k === 6 ? 0.32 : 0.55;
      f.animate(0, f.wind);
      f.target = { x: h.x, z: h.z };
      if (rush || volley) this.fx('line', f, rush ? 7.5 : 10, red, f.wind, ang);
      if (!rush && !volley)
        this.fx('warning', ground ? f.target : f, radius, k === 8 ? 0x77ffcc : red, f.wind);
      if (volley && boss) this.fx('warning', f, 2.5, red, f.wind);
    } else {
      const speed = pace[k] * (f.mark[0] > 0 ? 0.55 : 1),
        side = k === 6 ? 0.53 : 0;
      const sign = ranged && d < 4 ? -1 : d > (ranged ? 6 : 1.15) ? 1 : 0;
      move(f, ang + side, dt * speed * sign);
      f.speed = Math.abs(sign);
    }
  }
  step(input: ScriptInputAPI, dt: number) {
    if (this.mode !== 'play') return;
    if (this.stop > 0) {
      this.stop -= dt;
      return;
    }
    this.time += dt;
    this.player(input, dt);
    for (let i = this.tasks.length - 1; i >= 0; i--)
      if (this.tasks[i].time <= this.time) this.tasks.splice(i, 1)[0].run();
    for (let i = 0; i < this.foes.length; i++) {
      const f = this.foes[i];
      if (f.hp <= 0) continue;
      this.enemy(f, dt);
      for (let j = 0; j < i; j++) {
        const t = this.foes[j],
          gap = f.size + t.size - dist(f, t);
        if (gap > 0) {
          const yaw = angle(t, f);
          if (!f.wind) move(f, yaw, gap * 0.38);
          if (!t.wind) move(t, yaw, -gap * 0.38);
        }
      }
    }
    for (const b of this.shots) {
      move(b, b.yaw, dt * b.speed, 100);
      b.life -= dt;
      if (b.slot < 0) {
        if (dist(b, this.hero) < 0.61) {
          this.hurt(b.power, b.yaw + PI);
          b.life = 0;
        }
      } else
        for (const f of this.foes)
          if (f.hp > 0 && !b.hit.has(f) && dist(f, b) < f.size + 0.26) {
            b.hit.add(f);
            this.finisher = b.finisher;
            if (this.weapon === 2) {
              this.fx('burst', b, 2, this.color(0));
              this.area(b, 2, b.power, 0);
            } else this.hit(f, b.power, b.slot);
            if (!b.through) {
              b.life = 0;
              break;
            }
          }
    }
    for (let i = this.shots.length - 1; i >= 0; i--) if (this.shots[i].life <= 0) this.shots.splice(i, 1);
    for (let i = this.foes.length - 1; i >= 0; i--) if (this.foes[i].hp <= 0) this.foes.splice(i, 1);
    if (this.life <= 0) this.mode = 'lost';
    else if (!this.second && reinforcements[this.wave].length && this.foes.length <= 1) {
      this.second = true;
      this.pack(reinforcements[this.wave]);
      this.fx('reaction', this.hero, 1, 0xffda8e, 1, 0, '援军抵达');
    } else if (!this.foes.length) {
      this.shots.length = this.tasks.length = 0;
      if (++this.wave === waves.length) this.mode = 'won';
      else this.draft();
    }
  }
}

export default defineScript({
  displayName: '蚀夜 · 月殿试炼',
  state: () => ({
    battle: new Battle(),
    stepInput: null as ScriptInputAPI | null,
    pressed: new Set<string>(),
    elapsed: 0,
  }),
  onStart({ entity, state, world, input }) {
    state.stepInput = { ...input, wasKeyPressed: (code) => state.pressed.has(code) };
    function reset() {
      state.battle = new Battle();
      state.pressed.clear();
      state.elapsed = 0;
      for (const model of world.findEntitiesByTag('eclipse-foe')) {
        const kind = Number(model.id.split('_')[1]);
        state.battle.limits.set(kind, (state.battle.limits.get(kind) ?? 0) + 1);
      }
    }
    reset();
    entity.on('reset', reset);
    entity.on<{ x: number; y: number } | null>('look', (point) => {
      const b = state.battle;
      if (b.mode !== 'title') return;
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        b.lookX = b.lookY = 0;
        b.lookingAtCamera = false;
        b.gazeDwell = 0;
        b.glanceAge = 1;
        return;
      }
      const x = (point.x - 0.74) / 0.26, y = (point.y - 0.405) / 0.4;
      b.lookX = min(1, max(-1, x));
      b.lookY = min(1, max(-1, y));
      // Hysteresis keeps small pointer jitter from repeating the acknowledgement.
      const distance = x * x + y * y;
      if (distance < 0.045) b.lookingAtCamera = true;
      else if (distance > 0.11) {
        b.lookingAtCamera = false;
        b.gazeDwell = 0;
      }
    });
    entity.on<number>('weapon', (w) => {
      const b = state.battle;
      if (b.mode !== 'title' || !weapons[w] || b.weapon === w) return;
      b.weapon = w;
      b.selectionAge = 0;
    });
    entity.on('pause', () => {
      const b = state.battle;
      if (b.mode === 'play' || b.mode === 'pause') b.mode = b.mode === 'play' ? 'pause' : 'play';
    });
    entity.on<{ weapon: number; seed: number }>('begin', ({ weapon, seed }) => {
      reset();
      state.battle.start(weapon, seed);
    });
    entity.on<number>('previewElement', (el) => {
      const b = state.battle;
      if (b.mode !== 'choose' || el === b.previewElement || !b.offers.includes(el)) return;
      b.previewElement = el;
      b.previewAge = 0;
    });
    entity.on<{ slot: number; el: number }>('socket', ({ slot, el }) => state.battle.equip(slot, el));
  },
  onFixedUpdate({ state, input }, dt) {
    const b = state.battle;
    if (b.mode !== 'play') return;
    for (const key of keys) if (input.wasKeyPressed(key)) state.pressed.add(key);
    if (input.wasKeyPressed('Space')) state.pressed.add('Space');
    state.elapsed += min(0.1, dt);
    while (state.elapsed >= 1 / 120) {
      const frozen = b.stop > 0;
      b.step(state.stepInput!, 1 / 120);
      if (!frozen) state.pressed.clear();
      state.elapsed -= 1 / 120;
    }
  },
  onUpdate({ state, entity }, dt) {
    const battle = state.battle;
    if (battle.mode !== 'pause') {
      if (battle.mode !== 'play' || battle.life <= 0 || battle.life > 30) {
        battle.lowSince = null;
      } else if (battle.lowSince === null) {
        battle.lowSince = battle.time;
        // Small heals near the threshold must not continually replay the cue.
        if (battle.time - battle.lastLowCue >= 1.5) {
          battle.lastLowCue = battle.time;
          battle.fx('heartbeat', battle.hero, 1.16, 0xffbd64, 0.82, battle.hero.yaw);
        }
      }
    }
    if (battle.mode === 'play' && battle.energy >= 100 && battle.cooldown[3] <= 0 && battle.readyAt === null) {
      battle.readyAt = battle.time;
      battle.fx('ascend', battle.hero, 1.34, battle.color(3), 0.79, battle.hero.yaw);
    }
    // Ignore a pointer simply sweeping across the portrait. Consume one
    // acknowledgement per visit, even when the pointer stays for a long time.
    if (battle.mode === 'title' && battle.lookingAtCamera && battle.gazeDwell < 0.18) {
      battle.gazeDwell += min(dt, 0.1);
      if (battle.gazeDwell >= 0.18 && battle.glanceAge >= 1 && battle.selectionAge >= 1) {
        battle.glanceAge = 0;
      }
    }
    battle.flushRecovery();
    entity.emit('frame', { battle, dt });
    if (battle.mode === 'won' || battle.mode === 'lost') battle.resultTime += dt;
    if (battle.mode === 'choose') battle.previewAge += dt;
    if (battle.mode === 'title' && battle.glanceAge < 1) {
      battle.glanceAge = min(1, battle.glanceAge + dt / 1.2);
    }
    if (battle.mode === 'title' && battle.selectionAge < 1) {
      battle.selectionAge = min(1, battle.selectionAge + dt / 0.94);
    }
    battle.events.length = 0;
  },
});
