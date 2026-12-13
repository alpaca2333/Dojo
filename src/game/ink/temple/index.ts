import * as THREE from 'three';
import { batches } from './batches';
import { abyss, lights } from './effects';
import { pavement } from './stone';

type Point = [number, number, number];
const { PI, sin, cos } = Math;

export function createTemple(zone: number): { root: THREE.Group; update(time: number): void } {
  const root = new THREE.Group(),
    clock = { value: 0 };
  let seed = 1929 + zone;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const accent = [0x5ef9f3, 0xd29aff, 0xff7a24][zone];
  const roof = [0x20404a, 0x393453, 0x472626][zone];
  const stone = [0x384c50, 0x484052, 0x583c38][zone];
  const lacquer = [0x9e3123, 0x632344, 0xb12619][zone];
  const border = [0x657270, 0x71627a, 0x885e4b][zone];
  const black = 0x14141c,
    wood = 0x351821,
    brass = 0xb67b39,
    gold = 0xf2c269,
    ember = 0xff6d29;
  const { box, rod, gem, panel, spark, finish } = batches(root, clock);
  const light = lights(root, clock, random, accent);
  root.add(pavement(zone, random), abyss(zone, clock));

  function lantern(x: number, y: number, z: number, s = 1) {
    gem(0xff461b, x, y, z, 0.31 * s, 0.41 * s, 0.31 * s, 0, true);
    gem(0xffbe53, x, y, z, 0.319 * s, 0.299 * s, 0.319 * s, 0, true);
    for (const i of [-1, 1]) {
      box(black, x, y + i * 0.38 * s, z, 0.42 * s, 0.095 * s, 0.42 * s, PI / 4);
      box(brass, x, y + i * 0.33 * s, z, 0.4 * s, 0.038 * s, 0.4 * s);
      box(wood, x + i * 0.185 * s, y, z + 0.21 * s, 0.025 * s, 0.68 * s, 0.033 * s);
    }
    box(lacquer, x, y - 0.59 * s, z, 0.063 * s, 0.41 * s, 0.06 * s);
    light.glow(x, y + 0.18 * s, z + 0.22 * s, 2.95 * s, 3.5 * s, ember, 1.35);
  }

  function brazier(x: number, z: number, s: number, color: number) {
    for (const [h, w, d, c] of [
      [0.11, 1.21, 0.22, stone],
      [0.28, 0.98, 0.13, border],
      [0.61, 0.69, 0.55, black],
      [0.93, 0.9, 0.13, brass],
      [1.04, 1.14, 0.16, black],
    ])
      box(c, x, h * s, z, w * s, d * s, w * s);
    for (let i = 0; i < 8; i++) {
      const a = (i * PI) / 4,
        dx = cos(a) * s,
        dz = sin(a) * s;
      rod(
        brass,
        [x + 0.39 * dx, 1.05 * s, z + 0.39 * dz],
        [x + 0.62 * dx, 1.38 * s, z + 0.62 * dz],
        0.088 * s,
        true,
      );
      spark(
        color,
        x + dx * 0.24,
        1.37 * s,
        z + dz * 0.24,
        0.17 * s,
        s * (0.43 + random() * 0.3),
        -cos(a) * 0.42,
      );
    }
    spark(color, x, 1.72 * s, z, 0.36 * s, 0.98 * s, 0.13);
    spark(0xfff4b4, x, 1.44 * s, z + 0.17 * s, 0.29 * s, 0.58 * s, 0);
    light.glow(x, s * 1.94, z + 0.48 * s, 4.6 * s, 5 * s, color, 1.7);
    light.glow(x, 0.034, z, s * 8.8, s * 9, color, 1.28, true);
  }

  // The ridge is shorter than the eave. Each tiled course follows the lifted corners.
  function canopy(x: number, y: number, z: number, w: number, d: number, h: number) {
    const ridge = w * 0.43;
    const count = Math.ceil(w * 3.4);
    for (const side of [-1, 1]) {
      function slope(u: number, t: number): Point {
        return [
          x + u * (ridge + t * (w - ridge)),
          y + h * ((1 - t) ** 1.85 + 0.46 * u ** 4 * t * t),
          z + side * d * t,
        ];
      }
      for (let i = 0; i < count; i++) {
        const u = (2 * i) / count - 1,
          v = (2 * (i + 1)) / count - 1;
        for (let j = 0; j < 5; j++) {
          const a = slope(u, j / 5),
            b = slope(u, (j + 1) / 5),
            c = slope(v, (j + 1) / 5),
            e = slope(v, j / 5);
          panel((i + j) % 3 ? roof : black, a, b, c, e);
          if (i % 2 === 0) rod(i === 0 ? gold : border, a, b, i === 0 ? 0.075 : 0.034);
          if (j === 4) {
            rod(brass, b, c, 0.077);
            rod(lacquer, [b[0], b[1] - 0.15, b[2]], [c[0], c[1] - 0.15, c[2]], 0.104);
          }
        }
      }
      function hip(u: number, t: number): Point {
        return [
          x + side * (ridge + t * (w - ridge)),
          y + h * ((1 - t) ** 1.85 + 0.46 * u ** 4 * t * t),
          z + u * d * t,
        ];
      }
      for (let j = 0; j < 5; j++) {
        const t = j / 5,
          next = (j + 1) / 5;
        for (let i = -4; i < 4; i++) {
          const a = hip(i / 4, t),
            b = hip(i / 4, next),
            c = hip((i + 1) / 4, next);
          panel(roof, a, b, c, hip((i + 1) / 4, t));
          rod(i === -4 ? brass : stone, a, b, i === -4 ? 0.075 : 0.036);
          if (j === 4) rod(brass, b, c, 0.074);
        }
      }
      for (const corner of [-1, 1]) {
        const a = hip(corner, 1);
        rod(gold, a, [a[0] + side * 0.24, a[1] + 0.39, a[2] + corner * 0.14], 0.113, true);
        gem(brass, a[0], a[1] - 0.16, a[2], 0.13, 0.22, 0.13);
      }
      rod(gold, [x + side * ridge, y + h, z], [x + side * (ridge + 0.3), y + h + 0.36, z], 0.14, true);
    }
    box(wood, x, y - 0.14, z, w * 1.62, 0.34, d * 1.72);
    box(black, x, y + h, z, 2 * ridge, 0.27, 0.33);
    box(brass, x, y + h + 0.15, z, 2 * ridge, 0.065, 0.35);
  }

  function shrine(x: number, z: number, w: number, levels: number) {
    const d = w * 0.64;
    box(black, x, -2.3, z, w * 1.42, 4.6, d * 1.54);
    for (let i = 0; i < levels; i++) {
      const y = i * 3.12;
      box(stone, x, y, z, w * 1.56, 0.45, d * 1.68);
      box(brass, x, y + 0.24, z, w * 1.44, 0.056, d * 1.48);
      box(wood, x, y + 1.28, z, w * 1.18, 2, d * 1.24);
      for (const side of [-1, 1]) {
        box(0xff6d2a, x + side * 0.33 * w, y + 1.34, z + d * 0.629, w * 0.43, 1.29, 0.043, 0, 0, true);
        box(ember, x + side * 0.592 * w, y + 1.34, z, 0.048, 1.31, d * 0.96, 0, 0, true);
        for (let j = -2; j <= 2; j++) {
          box(wood, x + side * 0.33 * w + j * 0.084 * w, y + 1.33, z + d * 0.66, 0.061, 1.44, 0.09);
          box(wood, x + side * 0.603 * w, y + 1.33, z + j * 0.18 * d, 0.09, 1.44, 0.064);
          box(wood, x + side * 0.33 * w, y + 1.33 + j * 0.3, z + d * 0.66, w * 0.44, 0.047, 0.078);
        }
        for (const end of [-1, 1]) {
          const u = x + side * w * 0.61,
            v = z + end * d * 0.68;
          rod(lacquer, [u, y, v], [u, y + 2.52, v], 0.155);
          for (const h of [0.47, 1.92, 2.26]) box(brass, u, y + h, v, 0.39, 0.085, 0.39);
          box(lacquer, u, y + 2.19, v, 0.84, 0.22, 0.72);
          box(gold, u, y + 2.35, v, 1.04, 0.12, 0.94);
        }
        lantern(x + side * w * 0.78, y + 1.65, z + d * 0.91, 0.95);
      }
      box(lacquer, x, y + 2.24, z, 1.69 * w, 0.24, 1.42 * d);
      canopy(x, y + 2.63, z, w, d, 1.38);
      w *= 0.87;
    }
    rod(brass, [x, levels * 3.12 + 0.6, z], [x, levels * 3.12 + 2.68, z], 0.124, true);
    gem(gold, x, levels * 3.12 + 1.55, z, 0.24, 0.38, 0.24);
  }

  function gate(z: number, width: number, height: number) {
    for (const sign of [-1, 1]) {
      const x = width * sign;
      box(black, x, -1.6, z, 1.34, 3.58, 1.42);
      rod(lacquer, [x, 0, z], [x, height, z], 0.32);
      for (const h of [0.19, 0.48, height - 1.45, height - 0.65, height - 0.24])
        rod(brass, [x, h, z], [x, h + 0.13, z], 0.39);
      box(black, x, 0.81, z, 0.81, 0.63, 0.81);
      lantern(x - sign * 0.98, height - 1.99, z, 1.42);
      rod(brass, [x - sign * 0.98, height - 1.52, z], [x - sign * 0.98, height - 0.92, z], 0.025);
      for (let i = 0; i < 3; i++) {
        const a = sign * (width + 0.7 + i * 0.56),
          b = sign * (width + 1.26 + i * 0.56);
        rod(
          lacquer,
          [a, height - 0.24 + i * i * 0.08, z],
          [b, height - 0.24 + (i + 1) ** 2 * 0.08, z],
          0.24,
        );
        rod(gold, [a, height + i * i * 0.08, z], [b, height + (i + 1) ** 2 * 0.08, z], 0.066);
      }
    }
    box(lacquer, 0, height - 1.17, z, width * 2 + 2.62, 0.28, 0.36);
    box(lacquer, 0, height - 0.32, z, width * 2 + 1.6, 0.52, 0.63);
    box(brass, 0, height, z, width * 2 + 1.54, 0.13, 0.78);
    box(brass, 0, height - 0.89, z + 0.4, 1.18, 1.52, 0.21);
    box(black, 0, height - 0.89, z + 0.53, 1, 1.35, 0.09);
    box(gold, 0, height - 0.89, z + 0.61, 0.49, 0.49, 0.09, 0, PI / 4);
  }

  // Only the low coping and recessed lights occupy the camera-facing edge.
  box(black, 0, -2.42, 0, 35.99, 4.68, 17.99);
  for (const sign of [-1, 1]) {
    for (let i = 0; i < 18; i++) {
      const x = i * 2 - 17;
      box(stone, x, -0.25, sign * 9.36, 1.97, 0.65, 0.74);
      box(border, x, 0.081, sign * 9.36, 1.96, 0.073, 0.68);
      box(brass, x, -0.34, sign * 9.74, 1.93, 0.066, 0.05);
      box(stone, x, -2.26, sign * 9.13, 1.93, 3.45, 0.54);
      if (i % 3 === 0) box(accent, x, -0.68, sign * 9.63, 1.33, 0.065, 0.12, 0, 0, true);
    }
    for (let j = -4; j <= 4; j++) box(stone, sign * 18.38, -0.28, 2 * j, 0.75, 0.78, 1.97);
    for (const z of [-6, 0, 6]) brazier(18.72 * sign, z, 0.92, z === 0 ? accent : ember);
    for (const h of [0.38, 0.93]) {
      box(wood, sign * 10.8, h, -9.6, 13, 0.13, 0.19);
      box(lacquer, sign * 18.91, h, 0, 0.19, 0.14, 17.4);
    }
    for (let i = 0; i < 9; i++) {
      const x = sign * (4.72 + i * 1.5);
      box(stone, x, 0.58, -9.6, 0.24, 1.27, 0.28);
      box(brass, x, 1.24, -9.6, 0.32, 0.12, 0.32);
    }
    for (let i = 0; i < 5; i++) {
      const z = i * 4 - 8;
      box(stone, sign * 18.91, 0.6, z, 0.42, 1.38, 0.42);
      box(brass, sign * 18.91, 1.32, z, 0.54, 0.13, 0.54);
    }
    shrine(sign * 11.65, -12.68, 3.74, 2);
    shrine(sign * 22.46, -4.52, 3.7, 2);
    shrine(sign * 23.76, 6.84, 3.02, 1);
  }
  for (let j = -3; j <= 3; j++) {
    const x = j * 5.75;
    box(black, x, 0.19, 9.38, 0.9, 0.29, 0.81);
    box(brass, x, 0.34, 9.38, 0.75, 0.05, 0.68);
    box(accent, x, 0.38, 9.38, 0.31, 0.035, 0.31, PI / 4, 0, true);
    light.glow(x, 0.44, 9.38, 1.64, 1.2, accent);
    box(black, x, -2.3, 9.52, 0.82, 4.62, 0.61);
    for (const y of [-0.24, -0.59, -2.15, -3.94]) box(brass, x, y, 9.52, 0.86, 0.12, 0.72);
    rod(brass, [x, -0.42, 9.82], [x, -1.2, 10.18], 0.065);
    lantern(x, -1.52, 10.18, 1.18);
    if (j !== 0) brazier(x, -9.53, j % 2 ? 0.89 : 0.64, j % 2 ? accent : ember);
  }
  for (let i = 0; i < 5; i++)
    box(stone, 0, -0.17 - i * 0.17, -9.44 - i * 0.63, 8 - i * 0.19, 0.34, 0.64);

  function tree(x: number, z: number, side: number) {
    const bark = 0x211b24;
    const p: Point = [x + side * 0.64, 1.7, z],
      q: Point = [x - side * 0.3, 3.74, z - 0.28];
    rod(bark, [x, -3, z], p, 0.69, true);
    rod(bark, p, q, 0.42, true);
    for (let j = 0; j < 6; j++) {
      const a = j * 2.4;
      const u: Point = [q[0] + cos(a) * 1.85, q[1] + j * 0.4, q[2] + sin(a)];
      const v: Point = [u[0] + cos(a) * 1.75, u[1] + 0.72, u[2] + sin(a) * 1.55];
      rod(bark, q, u, 0.28, true);
      rod(bark, u, v, 0.16, true);
      for (let k = 0; k < 9; k++) {
        const dx = v[0] + random() * 2.7 - 1.35,
          dz = v[2] + random() * 2.4 - 1.2,
          h = v[1] + random() * 0.65;
        gem(
          zone === 1 ? [0x744497, 0x925fb5, 0x473258][k % 3] : [0x123335, 0x215454, 0x152d33][k % 3],
          dx,
          h,
          dz,
          0.96,
          0.38,
          0.93,
        );
        if (zone === 1) {
          const size = 0.87 + random() * 1.93;
          for (let i = 0; i < 5; i++) {
            const r = 0.25 - i * 0.036;
            gem(
              [0x884fb2, 0xc678ee, 0xd39aed, 0xe2b4fc, 0xffc9fa][i],
              dx + 0.1 * sin(i),
              h - size * (i + 1) * 0.178,
              dz,
              r,
              size * 0.155,
              r,
              0.13,
            );
          }
        }
      }
    }
  }

  function halo(y: number, z: number, r: number) {
    for (const scale of [1, 1.14, 1.19]) {
      const radius = r * scale;
      for (let j = 0; j < 48; j++) {
        const a = (j * PI) / 24,
          b = ((j + 1) * PI) / 24;
        rod(
          scale === 1 ? gold : brass,
          [cos(a) * radius, y + sin(a) * radius, z],
          [cos(b) * radius, y + sin(b) * radius, z],
          scale === 1 ? 0.13 : 0.048,
        );
        if (scale === 1.14)
          box(
            accent,
            cos(a) * radius,
            y + sin(a) * radius,
            z + 0.07,
            0.08,
            j % 3 ? 0.18 : 0.55,
            0.083,
            0,
            a - PI / 2,
            true,
          );
      }
    }
    light.glow(0, y, z + 0.28, r * 3, r * 3, accent, 1.4);
  }

  if (zone === 0) {
    gate(-10.72, 3.41, 3.85);
    for (let i = 0; i < 19; i++) box(wood, 0, -0.91, -12.65 - i * 0.57, 6.81, 0.38, 0.53);
    for (const side of [-1, 1]) {
      tree(16.82 * side, -11.7, side);
      for (let j = 0; j < 4; j++) {
        const z = -13.32 - j * 2.67;
        box(black, 3.22 * side, -1.8, z, 0.36, 5.2, 0.39);
        lantern(3.22 * side, 0.95, z, 0.86);
      }
    }
    for (let i = 0; i < 110; i++) {
      const x = (random() > 0.5 ? 1 : -1) * (19.32 + random() * 11),
        z = random() * 34 - 17;
      const y = -4.42 + random() * 0.55;
      box(wood, x, y, z, 0.69, 0.13, 0.69, 0.45);
      box(0xffb55a, x, y + 0.19, z, 0.32, 0.33, 0.32, 0.45, 0, true);
      light.glow(x, y + 0.35, z, 1.86, 2, ember);
    }
  } else if (zone === 1) {
    halo(2.16, -11.56, 3.85);
    for (const side of [-1, 1]) {
      tree(side * 6.71, -11.76, side);
      tree(side * 23.72, 2.84, side);
      for (let i = 0; i < 36; i++) {
        const t = i / 35,
          x = side * (3.67 + 15 * t),
          y = 3.33 + 2.2 * t - 2.6 * sin(PI * t),
          z = -10.22;
        const slope = (side * (2.2 - 2.6 * PI * cos(PI * t))) / 15;
        if (i % 2) box(border, x, y, z, 0.62, 0.14, 0.14, 0, slope);
        else
          for (const sign of [-1, 1]) {
            box(black, x, y + sign * 0.125, z, 0.66, 0.115, 0.124, 0, slope);
            box(brass, x + sign * 0.28, y + sign * 0.28 * slope, z, 0.1, 0.32, 0.11, 0, slope);
          }
      }
    }
  } else {
    shrine(0, -14.8, 6.8, 2);
    for (const side of [-1, 1]) {
      box(gold, side * 1.15, 1.68, -10.67, 2.28, 4.92, 0.36);
      box(lacquer, side * 1.15, 1.64, -10.46, 2.08, 4.69, 0.15);
      for (let i = 0; i < 4; i++)
        for (let j = 0; j < 6; j++)
          gem(brass, side * (0.41 + i * 0.5), 0.32 + j * 0.63, -10.34, 0.071, 0.077, 0.095);
      gem(black, side * 0.5, 1.92, -10.29, 0.44, 0.56, 0.16);
      gem(gold, side * 0.5, 1.92, -10.15, 0.34, 0.42, 0.17);
    }
    canopy(0, 4.16, -10.92, 3.46, 1.17, 1.08);
    halo(6.5, -16.2, 6.2);
    gem(0xff5428, 0, 6.5, -16.5, 5.92, 5.92, 0.35, 0, true);
    for (const side of [-1, 1]) {
      for (let j = 0; j < 3; j++) {
        const x = side * (3.7 + j * 1.35),
          z = -10.28,
          h = 4.5 + j * 0.95;
        rod(brass, [x, 0, z], [x, h, z], 0.078);
        gem(gold, x, h, z, 0.18, 0.38, 0.18);
        box(lacquer, x, h - 1.94, z + 0.15, 1.15, 3.32, 0.063);
        box(gold, x, h - 1.98, z + 0.22, 0.62, 0.62, 0.074, 0, PI / 4);
        box(wood, x, h - 1.98, z + 0.28, 0.44, 0.44, 0.081, 0, PI / 4);
        for (const off of [-0.49, 0.49]) box(brass, x + off, h - 1.94, z + 0.21, 0.035, 3.32, 0.034);
      }
    }
  }
  for (let i = 0; i < 106; i++) {
    const x = (i % 2 ? 1 : -1) * (20 + random() * 16),
      z = random() * 34 - 23;
    gem(
      i % 3 ? black : stone,
      x,
      -4.28,
      z,
      1 + random() * 1.5,
      random() * (z > 6 ? 4 : 9),
      1.47,
      random() * 0.48 - 0.24,
    );
  }
  for (let i = 0; i < 410; i++) {
    const x = random() * 35.78 - 17.89,
      z = (i % 2 ? 1 : -1) * (8.91 - random() ** 2 * 7.96);
    const size = 0.035 + random() * 0.092;
    gem(
      i % 3 ? [0xb96728, 0xc08acc, 0xcc3822][zone] : brass,
      x,
      0.014,
      z,
      size,
      0.02,
      size * 0.51,
      random() * 0.44,
    );
  }
  finish();
  light.finish();
  return {
    root,
    update(time: number) {
      clock.value = time;
    },
  };
}
