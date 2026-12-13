import type { Group, Material } from 'three';
import {
  Sculpt,
  brass,
  cos,
  flame,
  gold,
  ink,
  iron,
  ivory,
  joint,
  night,
  red,
  sin,
  steel,
  sun,
  tau,
  wine,
  type V,
} from './sculpt';

export function relics(hand: Group, material: Material) {
  const grip = joint(hand, 0, -0.017, 0.012),
    blade = joint(grip),
    thunder = joint(grip),
    orbit = joint(grip),
    wheel = joint(orbit);
  const a = new Sculpt(),
    b = new Sculpt(),
    c = new Sculpt();
  a.thread(
    ink,
    0.038,
    [
      [0, 0, -0.304],
      [0, 0, 0.162],
    ],
    0,
    10,
  );
  for (let i = 0; i < 13; i++) {
    const z = -0.29 + 0.034 * i;
    a.thread(i % 3 === 0 ? brass : wine, 0.041, [
      [0, 0, z],
      [0, 0, z + 0.014],
    ]);
  }
  a.gem(gold, 0, 0, -0.307, 0.052, 0.054, 0.069);
  a.thread(
    red,
    0.013,
    [
      [0, -0.027, -0.312],
      [0, -0.117, -0.318],
      [0, -0.18, -0.361],
    ],
    0.21,
  );
  a.sweep(
    flame,
    [
      [0, -0.146, -0.337, 0.018],
      [0, -0.226, -0.389, 0.032],
      [0, -0.327, -0.47, 0.001],
    ],
    6,
    0.12,
  );
  a.sweep(
    gold,
    [
      [0, 0, 0.098, 0.063, 0.072],
      [0, 0, 0.14, 0.12, 0.143],
      [0, 0, 0.173, 0.065, 0.061],
    ],
    8,
    0.15,
  );
  a.thread(
    ink,
    0.107,
    [
      [0, 0, 0.136],
      [0, 0, 0.151],
    ],
    0,
    8,
  );
  for (const s of [-1, 1])
    a.sweep(
      sun,
      [
        [0, s * 0.064, 0.133, 0.049],
        [0, s * 0.157, 0.137, 0.034],
        [0, s * 0.226, 0.14 + s * 0.103, 0.001],
      ],
      5,
      0.21,
    );
  a.thread(
    brass,
    0.066,
    [
      [0, 0, 0.158],
      [0, 0, 0.292],
    ],
    0.1,
    8,
  );
  // Four bevels follow the same bowed spine; only the cutting edge is luminous.
  for (let k = 0; k < 4; k++) {
    const rows: [number, number, number, number, number][] = [];
    for (let i = 0; i <= 16; i++) {
      const q = i / 16,
        w = 1 - q ** 12 * 0.999,
        y = 0.277 * q ** 2.65,
        z = 0.219 + 1.462 * q;
      rows.push([
        0,
        y + [0, -0.029, -0.061, 0.048][k] * w,
        z,
        [0.032, 0.026, 0.013, 0.017][k] * w,
        [0.074, 0.049, 0.026, 0.028][k] * w,
      ]);
    }
    a.sweep([iron, 0xff7e27, ivory, sun][k], rows, 6, [0, 0.74, 1.05, 0.29][k]);
  }
  for (const s of [-1, 1]) {
    a.thread(
      flame,
      0.007,
      [
        [s * 0.032, 0, 0.29],
        [s * 0.033, 0.015, 0.42],
        [s * 0.032, 0, 0.5],
        [s * 0.032, 0.031, 0.79],
        [s * 0.03, 0.063, 1.04],
      ],
      0.9,
    );
    for (let i = 0; i < 4; i++)
      a.gem(sun, s * 0.033, 0.023, 0.336 + i * 0.043, 0.004, 0.012, 0.012, 0.5);
  }
  a.bake(blade, material);
  const cyan = 0x49fff9,
    ice = 0xd8ffff;
  b.sweep(night, [
    [0, -0.186, -0.076, 0.058],
    [0, 0.053, 0, 0.066],
    [0, 0.104, 0.093, 0.082],
  ]);
  b.sweep(
    iron,
    [
      [0, 0.115, -0.179, 0.027],
      [0, 0.117, -0.072, 0.093, 0.116],
      [0, 0.121, 0.221, 0.09, 0.107],
      [0, 0.13, 0.394, 0.061, 0.083],
    ],
    8,
  );
  b.thread(
    ink,
    0.079,
    [
      [0, 0.141, 0.224],
      [0, 0.141, 0.843],
    ],
    0,
    10,
  );
  for (let i = 0; i < 6; i++) {
    const z = 0.263 + i * 0.105;
    b.thread(
      i % 2 ? gold : steel,
      0.093,
      [
        [0, 0.141, z],
        [0, 0.141, z + 0.033],
      ],
      0.12,
      8,
    );
  }
  for (const s of [-1, 1]) {
    b.thread(
      cyan,
      0.016,
      [
        [s * 0.082, 0.141, 0.015],
        [s * 0.1, 0.141, 0.419],
        [s * 0.089, 0.141, 0.822],
      ],
      1,
    );
    b.sweep(
      gold,
      [
        [s * 0.036, 0.166, -0.266, 0.001],
        [s * 0.073, 0.196, -0.022, 0.032],
        [s * 0.08, 0.199, 0.244, 0.019],
        [s * 0.045, 0.256, 0.45, 0.001],
      ],
      6,
      0.14,
    );
    b.gem(brass, s * 0.09, 0.124, 0.085, 0.053, 0.127, 0.137);
    b.gem(cyan, s * 0.123, 0.124, 0.085, 0.024, 0.084, 0.066, 1);
  }
  b.thread(
    gold,
    0.111,
    [
      [0, 0.141, 0.786],
      [0, 0.141, 0.901],
    ],
    0.1,
    8,
  );
  b.thread(
    ink,
    0.093,
    [
      [0, 0.141, 0.896],
      [0, 0.141, 0.909],
    ],
    0,
    8,
  );
  b.thread(
    cyan,
    0.061,
    [
      [0, 0.141, 0.908],
      [0, 0.141, 0.915],
    ],
    1.4,
    10,
  );
  b.gem(ice, 0, 0.141, 0.918, 0.037, 0.037, 0.082, 1);
  b.bake(thunder, material);
  const violet = 0xb174ff,
    lilac = 0xf8d6ff;
  function point(r: number, a: number, z = 0): V {
    return [r * cos(a), r * sin(a), z];
  }
  for (const [r, w, col] of [
    [0.355, 0.031, gold],
    [0.322, 0.014, violet],
    [0.183, 0.009, lilac],
    [0.122, 0.02, brass],
  ]) {
    c.thread(
      col,
      w,
      Array.from({ length: 49 }, (_, i) => point(r, (tau * i) / 48)),
      col === gold ? 0.13 : 0.64,
    );
  }
  for (let i = 0; i < 8; i++) {
    const q = (tau * i) / 8;
    c.sweep(
      i % 2 ? gold : sun,
      [
        [...point(0.25, q - 0.1), 0.002],
        [...point(0.365, q), 0.059],
        [...point(0.429, q + 0.125), 0.03],
        [...point(0.466, q + 0.26), 0.001],
      ],
      5,
      0.25,
    );
    c.gem(violet, ...point(0.365, q, 0.053), 0.026, 0.026, 0.034, 1);
    c.thread(lilac, 0.005, [point(0.303, q), point(0.303, q + (tau * 3) / 8)], 0.88);
    c.sweep(
      violet,
      [
        [...point(0.022, q), 0.042],
        [...point(i % 2 ? 0.156 : 0.232, q), 0.001],
      ],
      5,
      1,
    );
  }
  c.gem(lilac, 0, 0, 0, 0.081, 0.109, 0.081, 1.4);
  c.bake(wheel, material);
  return { grip, blade, thunder, orbit, wheel };
}
