import type { Run, XY } from './combat';
import { arms, art, hues, boons, bonds, schools, monsters, gates } from './content';
import { keys, skills } from './skills';
import { colors, elements, descriptions, reactions } from './runes';
import type { viewport } from './world';
const { PI, sin, cos, min, max } = Math,
  tau = PI * 2,
  ivory = '#fff1cd',
  gold = '#efbf75',
  mist = '#b3c5c4',
  black = '#090e16',
  red = '#ff5440';
const serif = '"Noto Serif CJK SC", "Songti SC", SimSun, serif',
  sans = '"Noto Sans CJK SC", "Microsoft YaHei", sans-serif';
const labels = ['壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
export function painter(c: CanvasRenderingContext2D, view: ReturnType<typeof viewport>) {
  function box(x: number, y: number, w: number, h: number, color: string) {
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
  }
  function line(x: number, y: number, X: number, Y: number, color: string, w = 1) {
    c.strokeStyle = color;
    c.lineWidth = w;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(X, Y);
    c.stroke();
  }
  function ring(x: number, y: number, r: number, color: string, w = 1) {
    c.beginPath();
    c.arc(x, y, r, 0, tau);
    c.lineWidth = w;
    c.strokeStyle = color;
    c.stroke();
  }
  function text(
    str: string,
    x: number,
    y: number,
    size: number,
    color = ivory,
    align: CanvasTextAlign = 'center',
    style = serif,
  ) {
    c.fillStyle = color;
    c.textAlign = align;
    c.textBaseline = 'middle';
    c.font = `${style === serif ? 900 : 600} ${size}px ${style}`;
    c.fillText(str, x, y);
  }
  function diamond(x: number, y: number, r: number, col: string) {
    c.save();
    c.translate(x, y);
    c.rotate(PI / 4);
    box(-r / 2, -r / 2, r, r, col);
    c.restore();
  }
  function bar(x: number, y: number, w: number, h: number, k: number, col: string) {
    box(x - 2, y - 2, w + 4, h + 4, '#080910df');
    box(x, y, w, h, '#422632');
    box(x, y, w * max(0, min(1, k)), h, col);
    box(x, y, w * max(0, min(1, k)), 2, '#fff4d785');
  }
  function sigil(x: number, y: number, r: number, col: string, t: number, sides = 6) {
    c.save();
    c.translate(x, y);
    c.rotate(t);
    ring(0, 0, r, col, 1.6);
    ring(0, 0, r * 0.89, col);
    for (let i = 0; i < sides; i++) {
      c.rotate(tau / sides);
      line(r, 0, r * cos((2 * tau) / sides), r * sin((2 * tau) / sides), col);
      diamond(r, 0, r * 0.09, col);
    }
    c.restore();
  }
  const shade = c.createLinearGradient(0, 0, 0, 810);
  shade.addColorStop(0, '#03050bef');
  shade.addColorStop(0.16, '#03050b00');
  shade.addColorStop(0.81, '#03050b00');
  shade.addColorStop(1, '#03050bfa');
  const fade = c.createLinearGradient(0, 0, 1440, 0);
  fade.addColorStop(0, '#030814ff');
  fade.addColorStop(0.34, '#030914ec');
  fade.addColorStop(0.68, '#06071000');
  fade.addColorStop(1, '#06071053');
  function battle(g: Run, t: number, mouse: XY | null) {
    const p = g.p;
    c.fillStyle = shade;
    c.fillRect(0, 0, 1440, 810);
    if (g.red > 0) box(0, 0, 1440, 810, `rgba(236,24,18,${g.red * 0.46})`);
    for (const e of g.enemies) {
      const v = view.project(e.x, e.y, e.kind < 10 ? 2.44 : 3.85);
      if (v.x < 10 || v.x > 1430 || v.y < 15 || v.y > 784) {
        diamond(min(1415, max(25, v.x)), min(719, max(94, v.y)), 14, red);
        continue;
      }
      if (e.kind < 10) {
        bar(v.x - 22, v.y, 44, 4, e.hp / e.maxHp, e.slow > 0 ? hues[2] : red);
        if (e.wind > 0.1) text('!', v.x, v.y - 16, 20, gold);
      }
      let dx = -10;
      for (const id of g.runes.status(e)) {
        diamond(v.x + dx, v.y + 9, 7, colors[id]);
        dx += 10;
      }
    }
    const hero = view.project(p.x, p.y, 2.7);
    diamond(hero.x, hero.y, 9, ivory);
    if (g.kit.guard > 0) text('架', hero.x, hero.y - 22, 19, gold);
    c.save();
    c.shadowBlur = 4;
    c.shadowColor = black;
    for (const f of g.fx)
      if (f.type === 'text') {
        const v = view.project(f.x, f.y, 2.3),
          u = 1 - f.t / f.life;
        c.globalAlpha = min(1, (1 - u) * 2);
        text(
          f.text,
          v.x + f.a,
          v.y - u * 56,
          f.r * (1 + 0.3 * max(0, 1 - u * 5)),
          f.color,
          'center',
          sans,
        );
      }
    c.restore();
    text('渡', 62, 53, 30, gold);
    sigil(62, 53, 31, gold, t * 0.15, 4);
    bar(110, 30, 257, 15, p.hp / p.maxHp, '#dd3e30');
    text(`${p.hp} / ${p.maxHp}`, 380, 38, 16, ivory, 'left', sans);
    bar(110, 54, 257, 7, g.rage / 100, hues[1]);
    text(
      g.awake > 0 ? `觉醒 ${g.awake.toFixed(1)}` : g.rage >= 100 ? 'E  大招' : '灵压',
      380,
      60,
      14,
      g.rage >= 100 ? gold : mist,
      'left',
    );
    for (let i = 0; i < g.cap; i++) bar(110 + i * 49, 70, 44, 5, g.charges - i, ivory);
    text(`${labels[g.room]}   /   ${gates[g.room]}`, 1384, 40, 25, gold, 'right');
    text(`斩魂   ${g.kills}     ·     ${clock(g.time)}`, 1384, 71, 16, mist, 'right', sans);
    const boss = g.enemies.find((e) => e.kind >= 10);
    if (boss) {
      text(monsters[boss.kind], 720, 31, 23);
      bar(485, 55, 470, 10, boss.hp / boss.maxHp, red);
    } else if (g.intro > 0) {
      c.globalAlpha = min(1, g.intro * 2);
      text(`第 ${labels[g.room]} 境   ·   ${gates[g.room]}`, 720, 65, 32, gold);
      c.globalAlpha = 1;
    }
    if (g.streak > 2) {
      text(String(g.streak), 1355, 166, 48, ivory);
      text('连  斩', 1355, 207, 16, gold);
      bar(1313, 228, 84, 3, g.streakTime / 2, gold);
    }
    for (let i = 0; i < 3; i++) {
      const x = 46 + 121 * i,
        active = i === p.weapon;
      box(x - 14, 751, 111, 42, active ? '#142329ed' : '#060b11c9');
      box(x - 14, 751, 111, 2, active ? hues[i] : '#51606a');
      text(`${i + 1}   ${arms[i].slice(-2)}`, x, 773, 18, active ? hues[i] : mist, 'left');
    }
    for (let i = 0; i < 4; i++) {
      const id = p.weapon * 4 + i,
        x = 456 + i * 151,
        cd = g.kit.cd[id],
        locked = i === 3 && g.rage < 100;
      box(x, 740, 143, 54, '#0a101ce3');
      const col = cd || locked ? mist : i === 3 ? gold : ivory;
      text(keys[i], x + 21, 763, 18, col);
      text(skills[id][0], x + 68, 763, 20, col);
      text(locked ? `${Math.floor(g.rage)}%` : cd ? cd.toFixed(1) : '◆', x + 119, 764, 14, col);
      bar(x, 790, 143, 3, locked ? g.rage / 100 : cd ? 1 - cd / skills[id][2] : 1, g.kit.color(id));
      g.kit.sockets[id].forEach((el, j) => diamond(x + 53 + 16 * j, 782, 7, colors[el]));
    }
    text('TAB  铭刻     /     ESC  暂停', 1392, 774, 17, mist, 'right');
    if (mouse && g.mode === 'play') {
      ring(mouse.x, mouse.y, 10, ivory, 1.5);
      diamond(mouse.x, mouse.y, 4, red);
    }
  }
  function title(g: Run, hover: number) {
    c.fillStyle = fade;
    c.fillRect(0, 0, 1440, 810);
    c.fillStyle = shade;
    c.fillRect(0, 0, 1440, 810);
    text('D O J O      /      E M B E R   C R O S S I N G', 131, 126, 16, gold, 'left', sans);
    text('烬 渡', 111, 251, 148, ivory, 'left');
    box(504, 182, 42, 105, '#b42e23');
    text('冥', 525, 211, 25);
    text('行', 525, 255, 25);
    text('九重冥境，一命渡之。', 135, 368, 25, mist, 'left');
    line(137, 412, 545, 412, '#e7bb7969');
    diamond(137, 412, 7, gold);
    for (let i = 0; i < 3; i++) {
      const X = 139 + i * 159;
      const hot = g.p.weapon === i;
      box(X, 448, 148, 50, hot ? '#f4ce8e' : '#14252e');
      text(`${i + 1}  ${arms[i].slice(-2)}`, X + 74, 473, 23, hot ? black : mist);
    }
    text(art[g.p.weapon], 139, 529, 17, ivory, 'left', sans);
    box(139, 581, 464, 69, hover === 3 ? '#ed5436' : '#b92e22');
    text('启 程', 194, 614, 29, ivory, 'left');
    text('ENTER    ›', 560, 615, 17, ivory, 'right', sans);
    text(
      'WASD 移动   /   空格 闪避   /   左键普攻   /   右键 · Q · F 技能   /   E 大招',
      139,
      736,
      18,
      ivory,
      'left',
      sans,
    );
    text('J / K  自动瞄准      ·      M  声音', 1312, 736, 17, mist, 'right', sans);
  }
  function forge(g: Run, hover: number) {
    const k = g.kit,
      sel = k.selected;
    box(0, 0, 1440, 810, '#030914ee');
    text('灵 纹 铭 刻', 106, 76, 39, gold, 'left');
    text(
      `灵墨   ${g.budget - k.used} / ${g.budget}      ·     每过一境 +1`,
      1334,
      78,
      20,
      gold,
      'right',
    );
    text(
      '点技能，再点元素。重复点击可取回灵墨。不同技能也可触发反应。',
      106,
      130,
      18,
      mist,
      'left',
      sans,
    );
    for (let id = 0; id < 12; id++) {
      const w = Math.floor(id / 4),
        x = 106 + w * 239,
        y = 219 + (id % 4) * 81;
      if (id % 4 === 0) text(`${w + 1}   ${arms[w]}`, x + 109, 186, 22, hues[w]);
      const [name, cap, cd] = skills[id];
      box(x, y, 222, 72, sel === id ? '#304253' : hover === id ? '#23303e' : '#101c28');
      if (sel === id) box(x, y, 4, 72, gold);
      text(keys[id % 4] + '   ' + name, x + 18, y + 23, 19, id % 4 === 3 ? gold : ivory, 'left');
      text(cd ? `${cd}s` : '大招', x + 201, y + 23, 15, mist, 'right');
      for (let j = 0; j < cap; j++) {
        const el = k.sockets[id][j];
        text(
          el === undefined ? '◇' : elements[el],
          x + 28 + j * 34,
          y + 52,
          17,
          colors[el] ?? '#64787f',
        );
      }
    }
    text(`${skills[sel][0]}   /   ${skills[sel][3]}`, 106, 574, 21, ivory, 'left');
    const socketed = k.sockets[sel];
    const blocked = socketed.length >= skills[sel][1] ? '槽已满' : k.used >= g.budget ? '缺灵墨' : '';
    for (let i = 0; i < 4; i++) {
      const x = 106 + i * 179,
        y = 615,
        active = k.sockets[sel].includes(i);
      box(x, y, 164, 54, active ? colors[i] : hover === 12 + i ? '#274354' : '#142531');
      text(
        `${elements[i]}   ${active ? '取回' : blocked || '镶嵌'}`,
        x + 82,
        y + 27,
        19,
        active ? black : blocked ? '#879299' : colors[i],
      );
    }
    for (let i = 0; i < 4; i++) {
      text(elements[i], 888, 199 + i * 42, 23, colors[i]);
      text(descriptions[i], 927, 199 + i * 42, 17, ivory, 'left', sans);
    }
    line(877, 365, 1330, 365, '#b98e5166');
    reactions.forEach(([a, b, name, desc], i) => {
      const y = 406 + i * 47;
      if (socketed.includes(a) && socketed.includes(b)) {
        box(871, y - 20, 469, 40, '#3b3223');
        diamond(852, y, 10, gold);
      }
      text(elements[a], 888, y, 18, colors[a]);
      text(elements[b], 919, y, 18, colors[b]);
      text(name, 948, y, 17, gold, 'left');
      text(desc, 1042, y, 16, mist, 'left', sans);
    });
    text('方向键选技能    /    1—4 镶嵌或取回    /    Tab 随时调整', 106, 739, 17, mist, 'left');
    box(1018, 707, 313, 62, hover === 16 ? '#ed5436' : '#ae3323');
    text('投入战斗    ENTER', 1174, 738, 21);
  }
  function overlay(g: Run, t: number, hover: number) {
    box(0, 0, 1440, 810, '#050813e5');
    if (g.mode === 'draft') {
      text('渡 境    /    ' + labels[g.room], 720, 86, 18, gold);
      text('择 一 命 格', 720, 153, 50);
      text('同脉两枚解锁共鸣   ·   入境恢复 15 生命与 1 点灵墨', 720, 213, 18, mist);
      for (let i = 0; i < 3; i++) {
        const id = g.choice[i],
          [s, name, desc] = boons[id],
          col = hues[s],
          x = 326 + i * 394,
          y = hover === i ? 248 : 260;
        box(x - 181, y, 362, 364, hover === i ? '#21323b' : '#131c28');
        box(x - 181, y, 362, 3, col);
        sigil(x, y + 75, 43, col, t * 0.22, 5 + s);
        text(name, x, y + 155, 34, col);
        text(desc, x, y + 203, 16, ivory, 'center', sans);
        text(
          `${schools[s]}   ${g.levels[s]}/2  ${g.levels[s] === 1 ? '· 即将共鸣' : ''}`,
          x,
          y + 259,
          18,
          col,
        );
        text(bonds[s], x, y + 294, 15, mist);
        text(`〔 ${i + 1} 〕`, x, y + 337, 17, gold);
      }
      text(`R    重掷   /   余 ${g.rerolls} 次`, 720, 701, 21, gold);
      return;
    }
    if (g.mode === 'pause') {
      text('暂   歇', 720, 103, 48);
      text(
        '1 / 2 / 3  随时换武     ·     按住 J 自动索敌，K / Q / F 技能     ·     空格穿过攻击，完美闪避积攒灵压',
        720,
        185,
        19,
        ivory,
      );
      text('灵压满按 E 发动大招并觉醒     ·     盾卫正面减伤，绕背或用技能击破', 720, 224, 18, mist);
      for (let i = 0; i < 5; i++) {
        const y = 306 + i * 62;
        text(`${schools[i]}   ${g.levels[i]}/2`, 245, y, 21, hues[i], 'left');
        text(bonds[i], 412, y, 18, g.levels[i] >= 2 ? gold : mist, 'left');
        let x = 825;
        for (const id of g.perks) {
          const [s, name] = boons[id];
          if (s === i) {
            text(name, x, y, 19, hues[i], 'left');
            x += 85;
          }
        }
      }
      text('ESC   继续         /         M   声音         /         R   重开', 720, 689, 21, gold);
      return;
    }
    const win = g.mode === 'win';
    sigil(720, 248, 128, win ? gold : red, t * 0.12, 9);
    box(420, 196, 600, 104, '#090e16f0');
    text(win ? '渡 尽 幽 冥' : '魂 归 忘 川', 720, 248, 54, win ? gold : ivory);
    text(
      `第 ${labels[g.room]} 境     ·     ${g.kills} 斩魂     ·     最高 ${g.best} 连斩     ·     ${clock(g.time)}`,
      720,
      453,
      24,
    );
    text('ENTER   再赴轮回', 720, 608, 26, gold);
  }
  return (g: Run, t: number, mouse: XY | null, hover: number, muted: boolean) => {
    c.clearRect(0, 0, 1440, 810);
    if (g.mode === 'title') title(g, hover);
    else if (g.mode === 'forge') forge(g, hover);
    else {
      battle(g, t, mouse);
      if (g.mode !== 'play') overlay(g, t, hover);
    }
    if (muted) text('静音', 1410, 795, 13, mist, 'right');
  };
}
function clock(t: number) {
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
}
