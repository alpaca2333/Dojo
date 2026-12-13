import type * as THREE from 'three';
import type { Actor } from '../combat';
import { Forge, animate, type Figure } from './forge';
import {
  beast,
  black,
  eyes,
  flame,
  gold,
  iron,
  ivory,
  red,
  sides,
  spiderLegs,
  steel,
  wings,
} from './spirits';
import { arms } from './regalia';

const { sin, cos, PI, max } = Math;
const fires = [
  0xff4a21, 0xff2813, 0x75e6ff, 0xff9a1a, 0xd2ff31, 0xbd59ff, 0x0affdd, 0xff5c29, 0x4affe9, 0xff58ea,
  0xff4413, 0xff266e, 0x65cfff, 0xff3813,
];
const scales = [0.89, 1.077, 0.96, 1.07, 1, 0.949, 0.98, 0.98, 0.965, 0.924, 1.536, 1.57, 1.33, 1.79];
const cache = new Map<number, Figure>();

function legs(f: Forge, b: number, heavy: boolean) {
  for (const s of sides) {
    const r = heavy ? 0.159 : 0.121;
    const thigh = f.joint(b, s * 0.143, 0, 0, (j, a, w, h, g) => {
      j.rotation.set(
        -0.22 + s * 0.54 * sin(g) * a.move - 0.38 * w - 0.21 * h,
        s * 0.11,
        s * (0.148 + 0.19 * w),
      );
    });
    f.loft(thigh, black, [
      [0, -0.395, 0, r * 0.79],
      [0, -0.21, 0, r * 1.22],
      [0, 0, 0, r],
    ]);
    const knee = f.joint(thigh, 0, -0.371, 0, (j, a, w, h, g) => {
      j.rotation.x = 0.39 + 0.67 * max(0, s * cos(g)) * a.move + 0.64 * w + 0.24 * h;
    });
    f.oval(knee, steel, 0, 0, 0.039, r * 1.05, r, r * 0.91);
    f.loft(knee, iron, [
      [0, -0.349, 0, 0.081],
      [0, -0.152, 0, r * 0.92],
      [0, -0.06, 0, r],
    ]);
    for (const y of [-0.29, -0.135])
      f.rod(knee, gold, [0, y, 0], [0, y + 0.025, 0], y < -0.2 ? 0.103 : r);
    const ankle = f.joint(knee, 0, -0.342, 0, (j, a, w, h, g) => {
      j.rotation.x = -0.17 - 0.28 * w - 0.1 * h - 0.34 * s * sin(g) * a.move;
    });
    f.loft(ankle, black, [
      [0, -0.091, 0.055, r * 0.83, 0.175],
      [0, -0.046, 0.055, r * 0.91, 0.19],
      [0, 0.045, 0, 0.08, 0.102],
    ]);
    f.oval(ankle, steel, 0, -0.038, 0.135, r * 0.85, 0.062, 0.133);
    f.rod(ankle, gold, [-r * 0.68, -0.059, 0.221], [r * 0.68, -0.059, 0.221], 0.018);
  }
}

function mask(f: Forge, b: number, k: number, fire: number) {
  const bull = k === 10,
    boss = k === 13,
    pale = k === 6 || k === 9 || k === 11 || k === 12;
  const enamel = pale ? ivory : k === 0 || boss ? red : steel;
  const head = f.joint(b, 0, 0.719, 0.093, (j, a, w, h) => {
    j.rotation.set(
      -0.156 + 0.052 * sin(a.time * 3.3) + 0.186 * w - 0.18 * h,
      0.12 * sin(a.time * 1.6) + 0.24 * h,
      0,
    );
  });
  f.oval(head, black, 0, 0.017, -0.04, 0.223, 0.245, 0.218);
  f.loft(
    head,
    enamel,
    [
      [0, -0.216, 0.125, 0.066, 0.061],
      [0, -0.098, 0.127, 0.156, 0.097],
      [0, 0.02, 0.093, 0.193, 0.139],
      [0, 0.174, 0.038, 0.161, 0.134],
    ],
    10,
  );
  eyes(f, head, 0.023, 0.214, fire);
  if (bull) {
    f.oval(head, iron, 0, -0.112, 0.264, 0.19, 0.124, 0.173);
    f.hoop(head, gold, 0, -0.21, 0.436, 0.081, 0.018);
    for (const s of sides) f.oval(head, black, s * 0.081, -0.096, 0.412, 0.046, 0.031, 0.021);
  } else if (!pale) {
    f.oval(head, black, 0, -0.118, 0.214, 0.116, 0.048, 0.021);
    for (let i = -2; i <= 2; i++)
      f.rod(head, ivory, [i * 0.036, -0.084, 0.235], [i * 0.035, -0.127, 0.239], 0.016, 0);
  }
  for (const s of sides) {
    if (!pale)
      f.curve(head, ivory, [
        [s * 0.1, -0.156, 0.219, 0.041],
        [s * 0.148, -0.102, 0.276, 0.025],
        [s * 0.181, -0.027, 0.28, 0],
      ]);
    if (bull) {
      f.curve(
        head,
        ivory,
        [
          [s * 0.145, 0.108, 0, 0.106],
          [s * 0.408, 0.144, 0.01, 0.108],
          [s * 0.559, 0.29, 0.088, 0.06],
          [s * 0.612, 0.39, 0.278, 0],
        ],
        10,
      );
      f.rod(head, gold, [s * 0.254, 0.123, 0], [s * 0.324, 0.143, 0], 0.122);
      flame(f, head, 0.265 * s, 0.227, 0.01, 0.07, fire, -s * 0.67);
    } else if (k === 9 || k === 11) {
      f.curve(head, gold, [
        [s * 0.08, 0.125, 0.044, 0.029],
        [s * 0.172, 0.359, 0.06, 0.019],
        [s * 0.361, 0.43, -0.021, 0.011],
      ]);
      f.oval(head, fire, s * 0.361, 0.43, -0.021, 0.044, 0.071, 0.042);
      for (let i = 0; i < 2; i++)
        f.oval(head, fire, s * (0.04 + i * 0.064), 0.128, 0.178 - i * 0.02, 0.022);
    } else if (k !== 2 && k !== 5 && k !== 8) {
      const d = k === 12 || boss ? 0.52 : k === 6 ? 0.22 : 0.341;
      f.curve(head, boss || k === 12 ? gold : ivory, [
        [s * 0.113, 0.107, 0.108, 0.067],
        [s * 0.205, 0.194, 0.123, 0.056],
        [s * d, 0.31, 0.112, 0.038],
        [s * (d + 0.058), 0.452, 0.159, 0],
      ]);
    }
    if (k === 6 || k === 11 || k === 12 || boss) {
      for (let i = 0; i < 3; i++)
        f.curve(head, i === 1 ? steel : black, [
          [0.134 * s, 0.137, -0.052, 0.093],
          [s * (0.215 + i * 0.025), 0.033, -0.163, 0.079],
          [s * (0.27 + i * 0.044), -0.298, -0.32 - i * 0.098, 0.063],
          [s * (0.31 + i * 0.06), -0.52, -0.405 - i * 0.16, 0],
        ]);
    }
  }
  if (k === 2 || k === 5) {
    const wide = k === 5 ? 0.51 : 0.416;
    f.loft(
      head,
      black,
      [
        [0, 0.084, -0.02, wide],
        [0, 0.129, -0.02, wide * 0.87],
        [0, 0.367, -0.058, 0.065],
      ],
      14,
    );
    f.loft(
      head,
      gold,
      [
        [0, 0.079, -0.02, wide],
        [0, 0.103, -0.02, wide * 0.983],
      ],
      14,
    );
    f.oval(head, fire, 0, 0.356, -0.054, 0.045);
    if (k === 2)
      for (let i = 0; i < 4; i++) {
        f.rod(b, iron, [0.13, 0.24, -0.184], [0.321 + i * 0.048, 0.79, -0.24], 0.019);
        f.rod(
          b,
          ivory,
          [0.321 + i * 0.048, 0.79, -0.24],
          [0.35 + i * 0.054, 0.91, -0.25],
          0.029,
          0.015,
        );
      }
  } else if (k === 8 || boss || k === 11) {
    const crown = boss ? 0.414 : k === 8 ? 0.488 : 0.247;
    f.loft(head, iron, [
      [0, 0.113, 0, 0.205],
      [0, 0.157, 0, 0.248],
      [0, crown, -0.055, 0.16],
    ]);
    for (let i = -2; i <= 2; i++) {
      const y = crown + 0.097 - 0.048 * Math.abs(i);
      f.rod(head, gold, [i * 0.082, 0.132, 0.163], [i * 0.113, y, 0.091], 0.037, 0.013, 4);
      f.oval(head, fire, i * 0.113, y, 0.091, 0.026, 0.056, 0.026);
    }
  } else if (k !== 9) {
    f.loft(head, iron, [
      [0, 0.102, -0.021, 0.255, 0.246],
      [0, 0.184, -0.048, 0.207],
      [0, 0.25, -0.074, 0.126],
    ]);
    f.oval(head, gold, 0, 0.144, 0.206, 0.047, 0.081, 0.023);
    f.oval(head, fire, 0, 0.144, 0.228, 0.024, 0.055, 0.018);
    if (k === 12 || k === 0) flame(f, head, 0, 0.224, -0.09, 0.088, fire);
  }
}

function halo(f: Forge, b: number, k: number, fire: number) {
  const r = k === 13 ? 0.792 : k === 11 ? 0.63 : 0.476,
    n = k === 13 ? 12 : 8;
  const wheel = f.joint(b, 0, 0.57, -0.328, (j, a, w, h) => {
    j.rotation.z = 0.22 * a.time + w * 0.48 - h * 0.32;
    j.scale.setScalar(1 + 0.08 * w + 0.057 * a.phase);
  });
  f.hoop(wheel, gold, 0, 0, 0, r, 0.021);
  f.hoop(wheel, fire, 0, 0, 0, r - 0.063, 0.011);
  for (let i = 0; i < n; i++) {
    const x = sin((i * 2 * PI) / n),
      y = cos((i * 2 * PI) / n);
    f.rod(wheel, gold, [x * (r - 0.111), y * (r - 0.111), 0], [x * r, y * r, 0], 0, 0.068, 4);
    f.rod(wheel, gold, [x * r, y * r, 0], [x * (r + 0.19), y * (r + 0.19), 0], 0.068, 0, 4);
    f.oval(wheel, fire, x * r, y * r, 0.049, 0.034);
    if (k === 13) f.hoop(wheel, gold, x * (r + 0.047), y * (r + 0.047), 0, 0.097, 0.01);
  }
}

function sculpt(k: number) {
  const f = new Forge(),
    fire = -fires[k];
  if (k === 1 || k === 4) {
    beast(f, k === 1, fire);
    return f.finish();
  }
  const heavy = k === 3 || k === 7 || k === 10 || k === 13,
    floating = k === 5 || k === 8 || k === 9 || k === 13;
  const silk = floating || k === 11,
    span = heavy ? 0.409 : silk ? 0.246 : 0.302;
  const base = k === 11 ? 0.553 : floating ? 0.94 : 0.788;
  const hip = f.joint(-1, 0, base, 0, (j, a, w, h, g) => {
    const hover = floating
      ? 0.072 * sin(a.time * 3.6) + 0.14 * w
      : 0.043 * Math.abs(cos(g)) * a.move - 0.118 * w;
    j.position.y = base + hover + 0.014 * sin(a.time * 4) - 0.053 * h;
    j.position.z = -0.122 * w + 0.238 * h;
    j.rotation.y = 0.092 * sin(g) * a.move;
  });
  if (k === 11) {
    spiderLegs(f, hip, true, fire);
    f.oval(hip, black, 0, 0.12, -0.46, 0.59, 0.523, 0.746, 12);
    for (const s of sides)
      for (let i = 0; i < 4; i++) {
        const z = -0.268 - i * 0.198;
        f.curve(hip, i % 2 ? red : gold, [
          [0, 0.64, z, 0.031],
          [s * 0.345, 0.54, z, 0.052],
          [s * 0.58, 0.161, z, 0.025],
        ]);
        f.oval(hip, fire, s * 0.49, 0.312, z, 0.076);
      }
  } else if (!floating) legs(f, hip, heavy);
  const robe = k === 6 ? 0x244964 : k === 5 || k === 9 ? 0x642f85 : k === 8 ? 0x126466 : 0x741429;
  const r = span * 0.87,
    hem = floating ? -0.738 : k === 11 ? -0.259 : -0.322;
  f.loft(
    hip,
    robe,
    [
      [0, hem, -0.061, r * 1.25, 0.25],
      [0, hem + 0.12, -0.04, r * 1.26, 0.247],
      [0, 0.103, 0, r * 0.77, 0.174],
    ],
    12,
  );
  for (let i = 0; i < 8; i++) {
    const x = sin((i * PI) / 4),
      z = cos((i * PI) / 4);
    const panel = f.joint(hip, x * r * 0.74, 0, z * 0.163, (j, a, w, h, g) => {
      j.rotation.x = 0.095 + 0.136 * a.move * sin(g + i) + 0.22 * h - 0.11 * w;
      j.rotation.z = x * (0.081 + 0.18 * w + 0.037 * sin(a.time * 5 + i));
    });
    const len = -hem + (i % 2 ? 0.077 : 0),
      d = r * 0.384;
    f.curve(
      panel,
      i % 2 ? black : iron,
      [
        [0, 0.083, 0, d, 0.043],
        [x * r * 0.33, -len * 0.69, z * 0.099, d * 1.19, 0.051],
        [x * r * 0.46, -len, z * 0.123, d, 0.024],
        [x * r * 0.54, -len - 0.075, z * 0.143, 0.003, 0.003],
      ],
      6,
    );
    f.rod(
      panel,
      gold,
      [x * r * 0.29 - d, -len * 0.76, z * 0.103],
      [x * r * 0.39 + d, -len * 0.76, z * 0.103],
      0.018,
    );
  }
  const chest = f.joint(hip, 0, 0.041, 0, (j, a, w, h, g) => {
    j.rotation.x =
      (k === 6 ? 0.271 : k === 10 ? 0.13 : 0.018) +
      a.move * 0.145 +
      (a.pattern === 1 ? 0.34 : -0.205) * w +
      0.317 * h -
      0.225 * a.flash;
    j.rotation.y = -0.185 * sin(g) * a.move + (silk ? 0.135 : 0.565) * w - (silk ? 0.12 : 0.851) * h;
    j.rotation.z = 0.037 * sin(a.time * 3) + 0.05 * a.move * cos(g);
  });
  f.loft(
    chest,
    black,
    [
      [0, -0.033, 0, r * 0.86, 0.158],
      [0, 0.222, 0, r * 0.796, 0.163],
      [0, 0.47, 0, span, 0.214],
      [0, 0.601, 0, 0.122, 0.138],
    ],
    10,
  );
  for (let i = 0; i < 4; i++) {
    const y = 0.091 + i * 0.105,
      d = r * (0.83 + i * 0.103),
      z = 0.173 + i * 0.018;
    f.loft(
      chest,
      i % 2 ? iron : 0x272337,
      [
        [0, y, 0, d, z],
        [0, y + 0.109, 0, d * 1.05, z + 0.016],
        [0, y + 0.17, 0, d * 0.74, z * 0.72],
      ],
      10,
    );
    for (const s of sides)
      f.curve(chest, gold, [
        [0, y - 0.026, z + 0.004, 0.013],
        [s * d * 0.68, y + 0.026, z * 0.818, 0.013],
        [s * d, y + 0.078, 0, 0.014],
      ]);
  }
  f.loft(chest, robe, [
    [0, 0.483, 0, span * 0.913, 0.212],
    [0, 0.551, 0, span * 0.975, 0.233],
    [0, 0.652, -0.036, 0.218, 0.169],
  ]);
  f.oval(chest, gold, 0, 0.414, 0.241, 0.083, 0.115, 0.032);
  f.oval(chest, fire, 0, 0.414, 0.269, 0.041, 0.078, 0.021);
  f.rod(chest, gold, [0, 0.021, 0], [0, 0.065, 0], r * 0.965, r * 0.966, 12);
  f.oval(chest, red, 0, 0.046, 0.234, 0.074, 0.065, 0.046);
  if (k === 6 || k === 12 || k === 13)
    for (const s of sides) {
      const scarf = f.joint(chest, 0, 0.55, -0.118, (j, a, w, h) => {
        j.rotation.y = 0.19 * sin(a.time * 5 + s) + s * (0.17 + w * 0.34);
        j.rotation.x = 0.15 * sin(a.time * 7 + s) + 0.28 * a.move + 0.36 * h;
      });
      f.curve(scarf, k === 6 ? 0x159491 : red, [
        [0, 0, 0, 0.107, 0.06],
        [s * 0.177, 0.1, -0.321, 0.116, 0.055],
        [s * 0.253, -0.07, -0.707, 0.12, 0.032],
        [s * 0.431, -0.18, -1.03, 0.093, 0.031],
        [s * 0.412, -0.393, -1.376, 0, 0],
      ]);
    }
  if (k === 9) wings(f, chest, fire);
  if (k === 8 || k === 11 || k === 13) halo(f, chest, k, fire);
  mask(f, chest, k, fire);
  arms(f, chest, k, span, fire, heavy);
  return f.finish();
}

export function createFoe(kind: number): { root: THREE.Group; update(a: Actor): void } {
  let figure = cache.get(kind);
  if (!figure) {
    figure = sculpt(kind);
    cache.set(kind, figure);
  }
  return animate(figure, scales[kind]);
}
