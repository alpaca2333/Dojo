import { registerPieView } from '../engine/runtime/PiePresentation';
import { view, cssColor, labels } from './view';
import style from './game.css?inline';
import {
  boons,
  caps,
  elements,
  hues,
  facets,
  reactions,
  skills,
  weapons,
  waves,
  names,
  type Battle,
} from '../../assets/scripts/Eclipse';

registerPieView('scripts/Eclipse.ts', (entity, kernel, runId) => {
  const canvas = kernel.getCanvas()!;
  const host = document.createElement('div');
  host.style.cssText =
    'position:absolute;inset:0;z-index:5;pointer-events:none;overflow:hidden;container-type:size';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${style}</style><canvas id="overlay"></canvas><main></main>`;
  canvas.parentElement!.appendChild(host);
  const panel = root.querySelector('main')!;
  const render = view(
    kernel,
    runId,
    root.querySelector('canvas')!,
    entity.getComponent('springArmCamera')!.props!,
  );
  const abort = new AbortController(),
    options = { signal: abort.signal };
  let audio: AudioContext | undefined,
    muted = false,
    b: Battle,
    previous = '',
    beat = 0,
    nextBeat = 0;
  function tone(from: number, to: number, duration: number, volume: number) {
    if (!audio || muted) return;
    const now = audio.currentTime,
      o = audio.createOscillator(),
      gain = audio.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(from, now);
    o.frequency.exponentialRampToValueAtTime(to, now + duration);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(volume, now + 0.007);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    o.connect(gain).connect(audio.destination);
    o.start();
    o.stop(now + duration);
  }
  function score() {
    if (!audio || muted || b.mode !== 'play' || audio.currentTime < nextBeat) return;
    nextBeat = audio.currentTime + (b.wave === 7 ? 0.19 : 0.238);
    if (beat % 4 === 0) {
      const bass = 110 * 2 ** ([0, -5, -2, -7][(beat >> 4) % 4] / 12);
      tone(132, 35, 0.23, 0.06);
      tone(bass, bass, 1.35, 0.043);
    }
    const n = 220 * 2 ** ([0, 7, 3, 10, 5, 12, 15, 7][beat % 8] / 12);
    tone(n, n, 0.45, 0.016);
    beat++;
  }
  function show() {
    previous = b.mode;
    panel.className = b.mode;
    if (b.mode === 'play') {
      panel.replaceChildren();
      return;
    }
    if (b.mode === 'title') {
      panel.innerHTML = `<section class="home"><small>DOJO　 /　 E C L I P S E</small><h1>蚀夜</h1><p>月殿试炼　·　八重夜幕，一场狩猎</p><div class="armory">${weapons.map((name, i) => `<button class="row ${i === b.weapon ? 'selected' : ''}" data-weapon="${i}"><i>0${i + 1}</i><b>${name}</b><span>${['近战　／　穿行连斩', '远射　／　机动齐射', '法术　／　引力控场'][i]}</span></button>`).join('')}</div><p class="sub">${skills[b.weapon].map((s) => s[0]).join('　·　')}</p><button class="cta" data-do="begin">进入月殿　 →</button><footer>WASD 移动　·　鼠标瞄准　·　空格闪避<br>左键连攻　右键战技　E 秘技　Q 满能大招</footer></section>`;
    } else if (b.mode === 'choose' || b.mode === 'pause') {
      const draft = b.mode === 'choose',
        el = b.previewElement;
      panel.innerHTML = `<section><small>${draft ? `NIGHT　0${b.wave + 1}　/　08` : 'E C L I P S E　 /　 PAUSED'}</small><h2>${draft ? '刻入月印' : '试炼暂停'}</h2><p>${draft ? `本轮敌人：${[...new Set(waves[b.wave])].map((k) => names[k]).join(' · ')}　${b.wave ? '｜ 回复 18 生命' : ''}` : 'WASD 移动　鼠标瞄准　空格闪避　长按左键连攻　M 静音'}</p>
   ${draft ? `<article>${b.offers.map((e, i) => `<button data-el="${i}" style="color:${cssColor(hues[e])}" class="${el === e ? 'selected' : ''}"><b>${elements[e]}印</b><span>${boons[e]}</span></button>`).join('')}</article><p class="sub">选择元素，再点按技能镶嵌并开战。同一技能不能重复镶嵌同种元素。</p>` : ''}
   ${skills[b.weapon]
     .map(([name, desc], i) => {
       const allowed = draft && b.sockets[i].length < caps[i] && !b.sockets[i].includes(el);
       const slots = Array.from({ length: caps[i] }, (_, j) => {
         const e = b.sockets[i][j];
         return e == null ? ' ◇ ' : `<em style="color:${cssColor(hues[e])}">${elements[e]}</em>`;
       });
       return `<button class="row" data-slot="${i}" ${allowed ? '' : 'disabled'}><i>${labels[i]}</i><b>${name}</b><span>${desc}${allowed ? `<br><strong style="color:${cssColor(hues[el])}">＋ ${facets[i][el]}</strong>` : ''}</span><span>${slots.join(' ')}</span></button>`;
     })
     .join('')}
   <footer>命中时与目标身上的元素反应，跨技能也能触发。</footer><div class="guide">${reactions.map((s) => `<div>${s}</div>`).join('')}</div>${draft ? '' : '<button class="cta" data-do="pause">继续试炼</button><button data-do="reset">返回选武器</button>'}</section>`;
    } else
      panel.innerHTML = `<section class="center"><small>DOJO　 /　 E C L I P S E</small><h2>${b.mode === 'won' ? '月蚀已尽' : '坠入长夜'}</h2><p>${weapons[b.weapon]}　·　通过 ${b.wave} 重　·　斩灭 ${b.kills}　·　${Math.floor(b.time)} 秒</p><button class="cta" data-do="again">再次挑战</button><button data-do="reset">更换武器</button></section>`;
  }
  // Normalize against this viewport, not the browser window (editor PIE can be docked).
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const gaze = { x: 0, y: 0 };
  function clearGaze() {
    if (b?.mode === 'title') entity.emit('look', null);
  }
  panel.addEventListener('pointermove', (e) => {
    if (b?.mode !== 'title' || reducedMotion.matches || e.pointerType === 'touch') return;
    const rect = panel.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    gaze.x = (e.clientX - rect.left) / rect.width;
    gaze.y = (e.clientY - rect.top) / rect.height;
    entity.emit('look', gaze);
  }, options);
  panel.addEventListener('pointerleave', clearGaze, options);
  panel.addEventListener('pointercancel', clearGaze, options);
  reducedMotion.addEventListener('change', clearGaze, options);
  panel.addEventListener('pointerdown', (e) => e.stopPropagation());
  panel.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('button');
    if (!btn) return;
    if (typeof AudioContext !== 'undefined') {
      audio ??= new AudioContext();
      void audio.resume();
    }
    tone(553, 830, 0.18, 0.04);
    const d = btn.dataset;
    if (d.weapon != null) entity.emit('weapon', +d.weapon);
    if (d.el != null) entity.emit('previewElement', b.offers[+d.el]);
    if (d.slot != null) entity.emit('socket', { slot: +d.slot, el: b.previewElement });
    if (d.do === 'begin' || d.do === 'again') {
      entity.emit('begin', { weapon: b.weapon, seed: Date.now() });
    }
    if (d.do === 'reset' || d.do === 'pause') entity.emit(d.do);
    if (d.el != null || d.weapon != null) show();
  });
  const block = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const parent = canvas.parentElement!;
  parent.addEventListener('wheel', block, { ...options, passive: false, capture: true });
  parent.addEventListener(
    'pointerdown',
    (e) => {
      if (e.altKey || e.button === 1) block(e);
    },
    { ...options, capture: true },
  );
  parent.addEventListener('contextmenu', block, options);
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.repeat || !host.isConnected || !host.clientWidth) return;
      if (e.code === 'Escape') {
        entity.emit('pause');
        e.preventDefault();
      }
      if (e.code === 'KeyM') muted = !muted;
    },
    options,
  );
  window.addEventListener(
    'blur',
    () => {
      clearGaze();
      if (b?.mode === 'play') entity.emit('pause');
    },
    options,
  );
  const off = entity.on<{ battle: Battle; dt: number }>('frame', (frame) => {
    b = frame.battle;
    if (b.mode !== previous) show();
    score();
    let voices = 0;
    for (const e of b.events) {
      if (voices >= 5) break;
      if (['slash', 'spin', 'dash'].includes(e.type)) tone(540, 46, 0.17, 0.048);
      else if (['bolt', 'cast', 'arrow', 'reaction'].includes(e.type)) tone(1050, 460, 0.2, 0.035);
      else if (e.type === 'nova' || e.type === 'dawn' || e.type === 'burst') tone(145, 30, 0.42, 0.11);
      else if (e.type === 'hit') tone(e.label ? 84 : 180, 36, 0.12, e.label ? 0.15 : 0.066);
      else continue;
      voices++;
    }
    render(b, frame.dt);
  });
  return () => {
    off();
    abort.abort();
    host.remove();
    void audio?.close();
  };
});
