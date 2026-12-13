import { Forge } from './forge';
import { sides, black, iron, steel, red, gold, ivory, flame } from './spirits';
const { sin, cos, PI } = Math;

function blade(f: Forge, b: number, length: number, fire: number, wide: number) {
  f.rod(b, red, [0, -0.29, 0], [0, 0.17, 0], 0.035);
  for (let i = 0; i < 5; i++) f.rod(b, gold, [0, i * 0.085 - 0.28, 0], [0, i * 0.085 - 0.26, 0], 0.04);
  f.oval(b, gold, 0, 0.145, 0, 0.126, 0.025, 0.139);
  f.oval(b, black, 0, 0.168, 0, 0.108, 0.019, 0.118);
  const h = length,
    w = wide;
  f.loft(
    b,
    steel,
    [
      [0, 0.16, 0, 0.031, w],
      [0, h * 0.65, -0.026, 0.032, w],
      [0, h * 0.91, -0.069, 0.024, w * 1.12],
      [0, h, -0.14, 0.001, 0.001],
    ],
    4,
  );
  f.loft(
    b,
    fire,
    [
      [0, 0.185, w * 0.8, 0.012, w * 0.31],
      [0, h * 0.65, w * 0.8 - 0.026, 0.018, w * 0.31],
      [0, h * 0.91, w * 0.87 - 0.069, 0.011, w * 0.42],
      [0, h, -0.14, 0, 0],
    ],
    4,
  );
  f.rod(b, gold, [0, 0.171, 0], [0, 0.225, 0], 0.065, 0.055);
}

function bow(f: Forge, b: number, fire: number) {
  for (const s of sides) {
    f.curve(b, red, [
      [0, 0, 0, 0.036],
      [0, 0.31 * s, 0.026, 0.044],
      [0, 0.62 * s, -0.13, 0.042],
      [0, 0.81 * s, -0.34, 0.025],
      [0, 0.92 * s, -0.276, 0],
    ]);
    f.curve(b, gold, [
      [0, 0.13 * s, 0.026, 0.019],
      [0, 0.36 * s, 0.052, 0.027],
      [0, 0.56 * s, -0.044, 0.014],
      [0, 0.81 * s, -0.31, 0.008],
    ]);
    f.rod(b, fire, [0, 0.8 * s, -0.336], [0, 0, -0.387], 0.008);
    f.rod(b, ivory, [0, 0.45 * s, 0], [0, 0.73 * s, 0.071], 0.05, 0);
  }
  f.rod(b, fire, [0, 0, -0.39], [0, 0, 0.49], 0.018);
  f.rod(b, fire, [0, 0, 0.375], [0, 0, 0.61], 0.07, 0, 4);
}

function hammer(f: Forge, b: number, fire: number) {
  f.rod(b, black, [0, -0.44, 0], [0, 0.96, 0], 0.053);
  f.rod(b, gold, [0, -0.34, 0], [0, -0.46, 0], 0.055, 0.084);
  f.rod(b, iron, [0, 0.75, -0.416], [0, 0.75, 0.416], 0.238, 0.238, 8);
  for (const s of sides) {
    for (let i = 0; i < 3; i++) {
      const z = s * (0.16 + i * 0.124);
      f.rod(b, i === 1 ? fire : gold, [0, 0.75, z], [0, 0.75, z + s * 0.045], 0.256, 0.251, 8);
    }
    f.rod(b, steel, [0, 0.75, 0.45 * s], [0, 0.75, 0.5 * s], 0.229, 0.188, 8);
    f.rod(b, fire, [0, 0.75, 0.49 * s], [0, 0.75, 0.508 * s], 0.112, 0.098, 6);
    f.rod(b, black, [0, 0.75, 0.085 * s], [0, 1.115, 0.185 * s], 0.146, 0, 5);
  }
  for (const s of sides) f.rod(b, gold, [0.19 * s, 0.75, 0], [0.286 * s, 0.75, 0], 0.116, 0.076, 6);
}

function crescent(f: Forge, b: number, fire: number) {
  f.rod(b, black, [0, -0.526, 0], [0, 1.02, 0], 0.05);
  for (const y of [-0.51, 0.17, 0.43, 0.51, 0.89]) f.rod(b, gold, [0, y, 0], [0, y + 0.048, 0], 0.065);
  f.rod(b, ivory, [0, 0.973, 0], [0, 1.27, 0], 0.089, 0, 5);
  for (const s of sides) {
    f.rod(b, steel, [0, 0.704, 0], [0, 0.704, s * 0.296], 0.114, 0.179, 6);
    for (let i = 0; i < 2; i++) {
      const z = s * (0.286 + i * 0.093),
        d = i ? 0.039 : 0.108;
      f.loft(
        b,
        i ? fire : iron,
        [
          [0, 0.268, s * 0.174, 0.002, 0.002],
          [0, 0.416, z * 0.78, d * 0.42, d * 0.67],
          [0, 0.686, z, d * 0.58, d],
          [0, 0.942, z * 0.82, d * 0.49, d * 0.71],
          [0, 1.083, s * 0.154, 0, 0],
        ],
        6,
      );
    }
    f.rod(b, gold, [0, 0.704, 0], [s * 0.12, 0.704, 0], 0.114, 0.082);
    f.oval(b, fire, s * 0.122, 0.704, 0, 0.031, 0.061, 0.044);
  }
}

function bulwark(f: Forge, b: number, fire: number) {
  for (let i = 0; i < 3; i++) {
    const r = 0.49 - i * 0.045,
      z = 0.15 + i * 0.04;
    f.loft(
      b,
      [gold, black, iron][i],
      [
        [0, -r * 1.25, z, 0.05, 0.04],
        [0, -r * 0.73, z, r, 0.087],
        [0, r * 0.71, z, r, 0.087],
        [0, r * 1.25, z, r * 0.57, 0.05],
      ],
      8,
    );
  }
  f.hoop(b, gold, 0, 0, 0.319, 0.306, 0.022);
  f.hoop(b, fire, 0, 0, 0.32, 0.252, 0.011);
  f.oval(b, red, 0, 0, 0.32, 0.219, 0.23, 0.091);
  for (const s of sides) {
    f.rod(b, gold, [0.33 * s, 0.26, 0.211], [0.507 * s, 0.67, 0.28], 0.09, 0);
    f.rod(b, fire, [0.035 * s, 0, 0.411], [0.185 * s, 0.095, 0.373], 0.036, 0);
    f.rod(b, ivory, [0.121 * s, -0.106, 0.371], [0.18 * s, -0.29, 0.439], 0.057, 0);
  }
}

function crozier(f: Forge, b: number, fire: number, lantern: boolean) {
  f.rod(b, black, [0, -0.87, 0], [0, 0.81, 0], 0.037);
  for (const y of [-0.84, 0.17, 0.52, 0.68]) f.rod(b, gold, [0, y, 0], [0, y + 0.053, 0], 0.056, 0.049);
  f.hoop(b, gold, 0, 0.907, 0, 0.227, 0.028);
  if (lantern) {
    f.oval(b, fire, 0, 0.905, 0, 0.157, 0.185, 0.157);
    for (let i = 0; i < 6; i++) {
      const x = 0.16 * sin((i * PI) / 3),
        z = 0.16 * cos((i * PI) / 3);
      f.curve(b, iron, [
        [x * 0.55, 0.758, z * 0.55, 0.016],
        [x, 0.9, z, 0.015],
        [x * 0.55, 1.05, z * 0.55, 0.015],
      ]);
    }
    f.loft(b, black, [
      [0, 1.04, 0, 0.227],
      [0, 1.084, 0, 0.151],
      [0, 1.194, 0, 0.035],
    ]);
  } else {
    flame(f, b, 0, 0.84, 0, 0.067, fire);
    for (const s of sides) {
      f.hoop(b, ivory, 0.21 * s, 0.806, 0, 0.071, 0.014);
      f.rod(b, gold, [s * 0.155, 1.041, 0], [s * 0.216, 1.256, 0], 0.056, 0);
    }
  }
}

export function arms(f: Forge, chest: number, k: number, span: number, fire: number, heavy: boolean) {
  const boss = k === 13,
    mage = k === 5 || k === 8 || k === 9 || k === 11;
  for (const s of sides)
    for (let row = 0; row < (boss ? 3 : 1); row++) {
      const shield = k === 7 && s === 1,
        archer = k === 2,
        melee = !mage && !archer && !shield;
      const armed = melee && (s === -1 || k === 6 || k === 12 || boss);
      const r = heavy ? 0.147 : mage ? 0.074 : 0.098,
        high = row === 2;
      const shoulder = f.joint(
        chest,
        s * (span - 0.015),
        0.507 - row * 0.126,
        -row * 0.072,
        (j, a, w, h, g) => {
          const swing = sin(g) * a.move * s * 0.4;
          let lift = armed ? -0.23 : -0.08,
            spread = 0.181;
          if (archer) {
            lift = s === 1 ? -1.16 - 0.49 * w : -0.77 + 0.57 * w;
            spread = s === 1 ? -0.2 : 0.62;
          } else if (shield) {
            lift = -0.73 - 0.39 * h + 0.34 * w;
            spread = -0.17;
          } else if (boss) {
            lift = -0.32 - 0.46 * w - 0.84 * h + 0.19 * sin(a.time * 2 + row);
            const reach = a.pattern === 1 ? -0.64 : a.pattern === 5 ? 0.52 : 0;
            spread =
              (row === 0 ? 2.02 : row === 1 ? 1.23 : 0.52) +
              w * 0.36 +
              (reach - 0.33) * h +
              0.08 * a.phase;
            lift += row * 0.14 * sin(a.time * 2 + s) + h * (a.pattern === 4 ? 0.41 : -0.23) * row;
          } else if (mage) {
            lift = -0.25 - 1.37 * w - 1.1 * h;
            spread = 0.54 + 0.51 * w - 0.38 * h;
          } else if (armed) {
            lift += swing * 0.44 - 1.62 * w - 0.74 * h;
            spread = 0.34 + 0.63 * w - 0.39 * h;
            if (k === 12) {
              lift += s * (0.32 + 0.43 * w);
              spread += 0.23 + s * 0.21 * h;
            }
          } else lift += swing - 0.4 * w - 0.96 * h;
          j.rotation.set(
            lift + 0.059 * sin(a.time * 3 + s + row),
            s * (melee ? 0.41 * w - 0.35 * h : 0),
            s * spread,
            'YXZ',
          );
        },
      );
      f.rod(shoulder, black, [0, 0, 0], [0, -0.326, 0], r * 1.15, r * 0.83);
      for (let i = 0; i < (mage ? 2 : 3); i++) {
        const y = -0.17 + i * 0.084,
          d = r * (1.52 - i * 0.065);
        f.loft(shoulder, i === 2 ? steel : iron, [
          [0, y, 0, d],
          [0, y + 0.081, 0, d * 0.86],
          [0, y + 0.122, 0, d * 0.51],
        ]);
        f.rod(shoulder, gold, [0, y, 0], [0, y + 0.016, 0], d * 1.025, d);
      }
      if (heavy || k === 0 || k === 12) {
        f.curve(shoulder, gold, [
          [0, 0.014, 0, r * 0.65],
          [s * r, 0.138, 0, r * 0.42],
          [s * r * 1.94, 0.244, -0.06, 0],
        ]);
        f.oval(shoulder, fire, 0, -0.055, r * 1.41, 0.038);
      }
      const elbow = f.joint(shoulder, 0, -0.305, 0, (j, a, w, h) => {
        const bend = archer
          ? s === 1
            ? -0.19
            : -1.54
          : shield
            ? -1.08
            : boss
              ? -0.77 - row * 0.18
              : mage
                ? -0.88
                : -0.61;
        j.rotation.x = bend - 0.28 * w + 0.31 * h + 0.075 * sin(a.time * 3 + s);
      });
      f.oval(elbow, black, 0, 0, 0, r);
      f.loft(elbow, mage ? 0x492343 : steel, [
        [0, -0.29, 0, r * (mage ? 2.36 : 0.83)],
        [0, -0.12, 0, r * 1.22],
        [0, -0.032, 0, r * 0.94],
      ]);
      f.rod(elbow, gold, [0, -0.288, 0], [0, -0.26, 0], r * (mage ? 2.39 : 0.98));
      f.oval(elbow, black, 0, -0.332, 0, r * 0.83, r, r * 0.91);
      for (let i = -1; i <= 1; i++)
        f.rod(
          elbow,
          ivory,
          [i * r * 0.42, -0.344, r * 0.69],
          [i * r * 0.51, -0.446, r * 0.55],
          r * 0.199,
          0,
        );
      const hand = f.joint(elbow, 0, -0.33, 0, (j, _a, w, h) => {
        j.rotation.x = shield
          ? 1.81 - 0.06 * w + 0.08 * h
          : archer
            ? 1.43 + 0.63 * w - 0.5 * h
            : mage
              ? 1.15 + 1.17 * w + 1.47 * h
              : boss
                ? 1.23 + 0.45 * w + 1.41 * h
                : 1.29 + 0.7 * w + 1.96 * h;
        j.rotation.z =
          s *
          (boss
            ? high
              ? -0.35
              : 0.16
            : shield
              ? 0.16
              : archer
                ? 0.38
                : mage
                  ? -0.43
                  : k === 12
                    ? -0.79
                    : -0.59);
      });
      if (shield) bulwark(f, hand, fire);
      else if (archer && s === 1) bow(f, hand, fire);
      else if ((k === 5 || k === 8) && s === -1) crozier(f, hand, fire, k === 8);
      else if (mage || (boss && row === 0)) flame(f, hand, 0, 0.118, 0, mage ? 0.084 : 0.113, fire);
      else if (armed) {
        if (k === 3) hammer(f, hand, fire);
        else if (k === 10) crescent(f, hand, fire);
        else if (boss && row === 1) {
          f.hoop(hand, gold, 0, 0.23, 0, 0.239, 0.036);
          f.hoop(hand, fire, 0, 0.23, 0, 0.205, 0.023);
          flame(f, hand, 0, 0.2, 0, 0.063, fire);
        } else
          blade(
            f,
            hand,
            k === 6 ? 0.637 : k === 12 || boss ? 1.32 : 0.95,
            fire,
            k === 0 ? 0.105 : 0.051,
          );
      }
    }
}
