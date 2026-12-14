import type { WasmRuntimeKernel } from '../engine/runtime/WasmRuntimeKernel';
import {
  caps,
  hues,
  names,
  pulsePeriod,
  skills,
  waves,
  type Battle,
  type Event,
  type Point,
} from '../../assets/scripts/Eclipse';

export const cssColor = (c: number) => '#' + c.toString(16).padStart(6, '0');
export const labels = ['左键', '右键', 'E', 'Q'];

/** Pull back for E/Q without cropping telegraphs or changing the aim plane. */
export function skillFraming(action: number, remaining: number, duration: number) {
  if ((action !== 2 && action !== 3) || remaining <= 0 || duration <= 0) return 1;
  const t = Math.max(0, 1 - remaining / duration);
  const u = t < 0.34 ? t / 0.34 : (1 - t) / 0.66;
  return 1 + (action === 3 ? 0.105 : 0.065) * u * u * (3 - 2 * u);
}

/** Only text and meters live here. World geometry, missiles and lighting belong to Bevy. */
export function view(
  kernel: WasmRuntimeKernel,
  runId: number,
  overlay: HTMLCanvasElement,
  camera: Record<string, unknown>,
) {
  const ctx = overlay.getContext('2d')!;
  const pitch = (Number(camera.pitchDeg) * Math.PI) / 180,
    sin = Math.sin(pitch),
    cos = Math.cos(pitch);
  const focal = 0.5 / Math.tan((Number(camera.fov) * Math.PI) / 360);
  const arm = Number(camera.distance);
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let w = 0,
    h = 0,
    zoom = arm,
    tilt = pitch,
    x = 0,
    z = 0,
    time = 0,
    lane = 0;
  const numbers: (Event & { until: number; offset: number })[] = [];
  const screen = { x: 0, y: 0 };
  let wasChoosing = false;
  function follow(b: Battle, dt: number) {
    if (b.mode === 'pause') return;
    const title = b.mode === 'title';
    const result = b.mode === 'won' || b.mode === 'lost';
    const choosing = b.mode === 'choose';
    const portrait = title || result || choosing;
    // Snap back on the very first play frame so enemy telegraphs remain visible.
    const speed = portrait || wasChoosing ? 1 : 1 - Math.exp(-dt * 13);
    wasChoosing = choosing;
    const previewDistance = Math.max(7.3, Math.min(11, 10.85 * h / w));
    const goalX = portrait ? (-(choosing ? previewDistance * 0.156 : result ? 0.8 : 0.95) * w) / h : b.hero.x * 0.85,
      goalZ = portrait ? 0 : b.hero.z * 0.85;
    const dx = (goalX - x) * speed,
      dz = (goalZ - z) * speed;
    const framing = !reducedMotion.matches && b.mode === 'play'
      ? skillFraming(b.hero.action, b.hero.remaining, b.hero.duration) : 1;
    const settle = result && !reducedMotion.matches ? Math.exp(-b.resultTime * 4) : 0;
    const portraitDistance = result ? Math.max(7.1, Math.min(12, 11.25 * h / w)) + 0.65 * settle : 6.3;
    const target = choosing ? previewDistance : portrait ? portraitDistance : Math.min(40, arm * Math.max(1, (1.27 * h) / w) * framing);
    const nextZoom = zoom + (target - zoom) * speed;
    const turn = ((portrait ? 0.18 : pitch) - tilt) * speed;
    if (Math.abs(dx) + Math.abs(dz) + Math.abs(nextZoom - zoom) + Math.abs(turn) < 0.00001) return;
    zoom = nextZoom;
    tilt += turn;
    x += dx;
    z += dz;
    kernel.sendCommand({
      type: 'SetPieCameraPose',
      runId,
      target: [x, 1.25, z],
      yaw: 0,
      pitch: tilt,
      distance: zoom,
    });
  }
  function project(p: Point, height: number) {
    const dy = height - 1.25,
      dz = p.z - z,
      k = (h * focal) / Math.max(1, zoom - dy * sin - dz * cos);
    screen.x = w / 2 + (p.x - x) * k;
    screen.y = h / 2 + (dz * sin - dy * cos) * k;
    return screen;
  }
  function text(s: string, x: number, y: number, c: string, size = 14, align: CanvasTextAlign = 'center') {
    ctx.font = `600 ${size}px system-ui,sans-serif`;
    ctx.fillStyle = c;
    ctx.textAlign = align;
    ctx.shadowColor = '#060521';
    ctx.shadowBlur = 4;
    ctx.fillText(s, x, y);
    ctx.shadowBlur = 0;
  }
  function rect(x: number, y: number, width: number, height: number, c: string) {
    ctx.fillStyle = c;
    ctx.fillRect(x, y, width, height);
  }
  function bar(x: number, y: number, width: number, height: number, t: number, c: string) {
    rect(x - 2, y - 2, width + 4, height + 4, '#080a21e8');
    rect(x, y, width * Math.max(0, Math.min(t, 1)), height, c);
  }
  function render(b: Battle, dt: number) {
    if (w !== overlay.clientWidth || h !== overlay.clientHeight) {
      w = overlay.clientWidth;
      h = overlay.clientHeight;
      const dpr = Math.min(devicePixelRatio, 2);
      overlay.width = w * dpr;
      overlay.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    if (!w || !h) return;
    follow(b, dt);
    time += dt;
    ctx.clearRect(0, 0, w, h);
    if (b.mode !== 'play') {
      numbers.length = 0;
      return;
    }
    for (const f of b.foes) {
      if (f.kind === 13) {
        const width = Math.min(430, w * 0.43),
          left = (w - width) / 2,
          top = w < 940 ? 106 : 52;
        text(
          `蚀月女皇　·　${['新月', '半蚀', '全蚀'][f.phase]}${f.veil > 0 ? '  /  无敌' : ''}`,
          w / 2,
          top - 12,
          '#ffe3b4',
          17,
        );
        bar(left, top, width, 8, f.hp / f.maxHp, f.veil > 0 ? '#ffd683' : '#ea4379');
        for (let j = 1; j <= 2; j++) rect(left + (width * j) / 3 - 1, top - 2, 2, 12, '#ffeec1');
      }
      const p = project(f, f.kind === 13 ? 2.4 : f.kind >= 10 ? 3 : 2.22);
      const px = Math.max(16, Math.min(w - 16, p.x)),
        py = Math.max(20, Math.min(h - 20, p.y));
      if (px !== p.x || py !== p.y) {
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(Math.atan2(p.y - h / 2, p.x - w / 2));
        text('➤', 0, 4, '#ff7179', 18);
        ctx.restore();
        continue;
      }
      const size = f.kind >= 10 ? 98 : 42;
      if (f.kind !== 13) {
        bar(px - size / 2, py, size, 4, f.hp / f.maxHp, f.freeze > 0 ? '#87faff' : '#ff6376');
        if (f.kind >= 10) text(names[f.kind], px, py - 8, '#ffe1ac');
      }
      let n = 0;
      for (let i = 0; i < 4; i++)
        if (f.mark[i] > 0) rect(px - size / 2 + 10 * n++, py + 7, 7, 3, cssColor(hues[i]));
    }
    for (const e of b.events)
      if (e.label)
        numbers.push({
          ...e,
          until: time + e.duration,
          offset: e.type === 'number' ? 24 * ((lane++ % 3) - 1) : 0,
        });
    for (let i = numbers.length - 1; i >= 0; i--) {
      const e = numbers[i],
        life = e.until - time;
      if (life <= 0) {
        numbers.splice(i, 1);
        continue;
      }
      const p = project(e, 2.15);
      ctx.globalAlpha = Math.min(1, life * 6);
      text(
        e.label!,
        p.x + e.offset,
        p.y - (1 - life / e.duration) * 55 - (e.type === 'reaction' ? 30 : 0),
        cssColor(e.color),
        e.type === 'reaction' ? 20 : 16,
      );
    }
    ctx.globalAlpha = 1;
    const width = Math.min(230, w * 0.26),
      gold = '#ffe1a0';
    rect(14, 14, width + 28, 76, '#080924b8');
    text(`蚀 夜　${b.wave + 1} / ${waves.length}`, 28, 37, gold, 14, 'left');
    const low = b.lowSince != null;
    if (low) {
      const phase = ((b.time - b.lowSince!) / pulsePeriod) % 1;
      const pulse = reducedMotion.matches ? 0 : Math.max(0, 1 - Math.abs(phase - 1 / 6) * 10,
        0.7 - Math.abs(phase - 5 / 12) * 9);
      if (width >= 176) text('低血量', 28 + width - 67, 37, '#ffd298', 12, 'right');
      const size = 7 + 3 * pulse;
      text('◆', 17, 53, '#ffda96', size, 'center');
      rect(28, 61, width, 1 + pulse, '#ffc68b');
    }
    text(`${b.life} / 120`, 28 + width, 37, low ? '#ffd298' : '#fff', 13, 'right');
    bar(28, 48, width, 11, b.life / 120, low ? '#ff815d' : '#fa647c');
    bar(28, 68, width, 5, b.energy / 100, gold);
    text(`斩灭 ${b.kills}　 ·　ESC 暂停`, w - 23, 38, '#f8eedc', 14, 'right');
    const step = Math.min(118, (w - 16) / 5);
    for (let s = 0; s < 5; s++) {
      const px = w / 2 + (s - 2) * step,
        py = h - 78,
        cd = s === 4 ? b.dashCD : b.cooldown[s],
        ready = s !== 3 || b.energy >= 100;
      rect(px - step / 2 + 2, py, step - 4, 65, '#0c0b24df');
      rect(px - step / 2 + 2, py, step - 4, 2, ready && cd <= 0 ? gold : '#645d78');
      text(
        (labels[s] ?? '空格') + '  ' + (s === 4 ? '闪避' : skills[b.weapon][s][0]),
        px,
        py + 23,
        '#fff8ed',
        step < 90 ? 11 : 14,
      );
      text(
        cd > 0 ? Math.max(0.1, cd).toFixed(1) : !ready ? `${Math.floor(b.energy)}%` : '就绪',
        px,
        py + 44,
        cd > 0 ? '#aca5c4' : gold,
        12,
      );
      if (s < 4)
        for (let j = 0; j < caps[s]; j++)
          rect(
            px + (j - (caps[s] - 1) / 2) * 17 - 6,
            py + 54,
            12,
            4,
            cssColor(hues[b.sockets[s][j]] ?? 0x615e78),
          );
    }
  }
  return render;
}
