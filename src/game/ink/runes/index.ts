import type { Run, Actor } from '../combat';

export const elements = ['冰', '火', '雷', '毒'];
export const colors: string[] = ['#79edff', '#ff854d', '#c49aff', '#92ed72'];
export const descriptions: string[] = [
  '寒气减速，精英持续较短',
  '点燃两秒，持续灼伤',
  '落雷并弹射至一名近敌',
  '每半秒毒蚀，持续三秒',
];
export const reactions: [number, number, string, string][] = [
  [0, 1, '汽爆', '蒸汽炸裂，冲击周围敌人'],
  [0, 2, '霜狱', '雷击冻结目标，首领只受伤'],
  [0, 3, '寒瘴', '减速周围敌人，目标毒伤翻倍'],
  [1, 2, '劫雷', '短暂蓄势后追落一道烈雷'],
  [1, 3, '焚髓', '引爆毒火，残血时伤害更高'],
  [2, 3, '疫弧', '电弧连跳两次并传染剧毒'],
];

const ICE = 1,
  FIRE = 2,
  THUNDER = 4,
  POISON = 8;
// Residue outlasts the active effect, including the longest skill cooldown.
const residue = 5.5;
const visibleMarks = Array.from({ length: 16 }, (_, mask) =>
  [0, 1, 2, 3].filter((i) => mask & (1 << i)),
);

class Marks {
  mask = 0;
  expires = [0, 0, 0, 0];
  ready = [0, 0, 0, 0, 0, 0];
  thaw = 0;
  poisonEnd = 0;
  nextPulse = 0;
  miasmaEnd = 0;
  strike = 0;
  thunderReady = 0;
  arcReady = 0;
  blastReady = 0;
}

function chill(e: Actor) {
  e.slow = Math.max(e.slow, e.kind === 13 ? 0.35 : e.kind >= 10 ? 0.75 : 1.6);
}

export class Runes {
  private time = 0;
  private marks = new WeakMap<Actor, Marks>();

  status(e: Actor): readonly number[] {
    return visibleMarks[e.hp > 0 ? (this.marks.get(e)?.mask ?? 0) : 0];
  }

  frozen(e: Actor): boolean {
    return e.hp > 0 && (this.marks.get(e)?.thaw ?? 0) > this.time;
  }

  private state(e: Actor) {
    let s = this.marks.get(e);
    if (!s) {
      s = new Marks();
      this.marks.set(e, s);
    }
    return s;
  }

  private poison(s: Marks) {
    if (!s.nextPulse) s.nextPulse = this.time + 0.5;
    s.poisonEnd = this.time + 3;
    s.mask |= POISON;
    s.expires[3] = this.time + residue;
  }

  // Secondary hits never call inflict. A victim can receive only one arc per volley.
  private arc(g: Run, source: Actor, contagious: boolean) {
    let from = source;
    for (let hop = 0; hop < (contagious ? 2 : 1); hop++) {
      let target: Actor | undefined;
      let best = 265 * 265;
      for (const other of g.enemies) {
        if (other === source || other === from || other.hp <= 0) continue;
        const d = (other.x - from.x) ** 2 + (other.y - from.y) ** 2;
        if (d < best) {
          best = d;
          target = other;
        }
      }
      if (!target) break;
      const s = this.state(target);
      if (contagious) this.poison(s);
      if (this.time >= s.arcReady) {
        s.arcReady = this.time + 0.6;
        g.effect(from, 'bolt', colors[contagious ? 3 : 2], 0, 0.2, target.x, target.y);
        g.hit(target, 7);
      }
      from = target;
    }
  }

  inflict(g: Run, e: Actor, elements: readonly number[]): void {
    if (!elements.length) return;
    const s = this.state(e);
    let fresh = 0;
    for (const i of elements) {
      fresh |= 1 << i;
      s.expires[i] = this.time + residue;
    }
    s.mask |= fresh;
    if (fresh & ICE) chill(e);
    if (fresh & FIRE) e.burn = Math.max(e.burn, 2);
    if (fresh & POISON) this.poison(s);

    let label = '';
    let contagious = false;
    for (let i = 0; i < reactions.length; i++) {
      const [a, b, name] = reactions[i];
      const pair = (1 << a) | (1 << b);
      if (!(fresh & pair) || (s.mask & pair) !== pair || this.time < s.ready[i]) continue;
      s.ready[i] = this.time + 2.5;
      label += label ? '·' + name : name;
      switch (pair) {
        case ICE | FIRE:
          g.effect(e, 'ring', '#ffe3ae', 115, 0.32);
          for (const other of g.enemies) {
            if (
              other.hp <= 0 ||
              (other.x - e.x) ** 2 + (other.y - e.y) ** 2 > (115 + other.radius) ** 2
            )
              continue;
            const victim = this.state(other);
            if (this.time < victim.blastReady) continue;
            victim.blastReady = this.time + 0.5;
            g.hit(other, 14);
          }
          break;
        case ICE | THUNDER:
          if (e.kind !== 13) s.thaw = this.time + (e.kind >= 10 ? 0.4 : 1.1);
          g.spark(e, colors[0], 6);
          if (e.hp > 0) g.hit(e, 12);
          break;
        case ICE | POISON:
          g.effect(e, 'ring', colors[3], 155, 0.45);
          for (const other of g.enemies) {
            if (other.hp > 0 && (other.x - e.x) ** 2 + (other.y - e.y) ** 2 <= 155 ** 2) chill(other);
          }
          this.poison(s);
          s.miasmaEnd = s.poisonEnd;
          break;
        case FIRE | THUNDER:
          s.strike = this.time + 0.6;
          g.effect(e, 'ring', colors[1], 48, 0.6);
          break;
        case FIRE | POISON:
          g.spark(e, colors[1], 6);
          if (e.hp > 0) g.hit(e, 10 + 16 * (1 - e.hp / e.maxHp));
          break;
        case THUNDER | POISON:
          contagious = true;
          break;
      }
    }
    if (label) g.effect(e, 'text', colors[elements[0]], 18, 0.78, 0, 0, label);
    if (fresh & THUNDER && this.time >= s.thunderReady) {
      s.thunderReady = this.time + 0.85;
      g.effect(e, 'bolt', colors[2], 0, 0.18, e.x + 28, e.y - 175);
      if (e.hp > 0) g.hit(e, 9);
      this.arc(g, e, contagious);
    } else if (contagious) this.arc(g, e, true);
    if (e.hp <= 0) this.marks.delete(e);
  }

  tick(g: Run, dt: number): void {
    this.time += dt;
    for (const e of g.enemies) {
      const s = this.marks.get(e);
      if (!s) continue;
      if (s.strike && this.time >= s.strike && e.hp > 0) {
        s.strike = 0;
        g.effect(e, 'bolt', colors[1], 0, 0.24, e.x - 45, e.y - 210);
        g.spark(e, colors[1], 5);
        g.hit(e, 20);
      }
      // Rounding across several half-second steps must not drop the final pulse.
      while (s.nextPulse && s.nextPulse <= this.time + 1e-6 && e.hp > 0) {
        g.hit(e, s.nextPulse <= s.miasmaEnd + 1e-6 ? 8 : 4);
        s.nextPulse += 0.5;
        if (s.nextPulse > s.poisonEnd + 1e-6) s.nextPulse = 0;
      }
      for (let i = 0; i < 4; i++) {
        if (this.time >= s.expires[i]) s.mask &= ~(1 << i);
      }
      if (e.hp <= 0 || (!s.mask && this.time >= s.arcReady && this.time >= s.blastReady))
        this.marks.delete(e);
    }
  }
}
