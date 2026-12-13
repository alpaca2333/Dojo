import { Forge, type Section } from './forge';

export const black = 0x141120,
  iron = 0x383646,
  steel = 0x62637a,
  gold = 0xe3a353,
  ivory = 0xffe5b2,
  red = 0xa11a32;
const { sin, cos, PI, max } = Math;
export const sides = [-1, 1];

export function flame(
  f: Forge,
  b: number,
  x: number,
  y: number,
  z: number,
  r: number,
  fire: number,
  lean = 0,
) {
  const tip = f.joint(b, x, y, z, (j, a, w, h) => {
    j.rotation.z = lean + 0.15 * sin(a.time * 9 + z * 7 + x * 10);
    j.scale.y = 1 + 0.22 * sin(a.time * 13 + x * 7) + 0.45 * w + 0.2 * h;
  });
  f.loft(
    tip,
    fire,
    [
      [0, -0.6 * r, 0, 0.4 * r],
      [0, 0.35 * r, 0, r],
      [0.4 * r, 1.4 * r, 0, 0.56 * r],
      [-0.18 * r, 2.4 * r, 0, 0.3 * r],
      [0.55 * r, 3.7 * r, 0, 0],
    ],
    7,
  );
  f.curve(tip, fire, [
    [-0.42 * r, 0, 0, 0.47 * r],
    [-1.05 * r, 1.2 * r, 0, 0.28 * r],
    [-0.86 * r, 2.1 * r, 0, 0],
  ]);
  f.oval(tip, -0xffecae, 0, 0.28 * r, 0.68 * r, 0.5 * r, 0.92 * r, 0.36 * r);
}

export function eyes(f: Forge, b: number, y: number, z: number, fire: number, w = 1) {
  for (const s of sides) {
    f.curve(b, black, [
      [0.008 * s, y - 0.015, z + 0.017, 0.012],
      [0.078 * s * w, y, z, 0.052],
      [0.17 * s * w, y + 0.055, z - 0.06, 0.01],
    ]);
    f.curve(b, fire, [
      [0.013 * s, y - 0.021, z + 0.046, 0.006],
      [0.073 * s * w, y, z + 0.043, 0.027],
      [0.158 * s * w, y + 0.045, z - 0.012, 0],
    ]);
    f.rod(b, gold, [0.01 * s, y + 0.024, z + 0.029], [0.18 * s * w, y + 0.082, z - 0.06], 0.025, 0.003);
  }
}

export function spiderLegs(f: Forge, b: number, queen: boolean, fire: number) {
  const count = queen ? 4 : 3;
  for (const s of sides)
    for (let i = 0; i < count; i++) {
      const phase = PI * (i + (s > 0 ? 1 : 0)),
        z = i - (count - 1) * 0.5,
        x = s * (queen ? 1.03 : 0.68) * (1 - 0.09 * z * z);
      const leg = f.joint(b, s * 0.2, 0, z * 0.18, (j, a, w, h, g) => {
        const step = sin(g + phase) * a.move;
        j.rotation.y = s * 0.22 * step;
        j.rotation.z =
          s *
          (0.15 * max(0, cos(g + phase)) * a.move + 0.05 * sin(a.time * 3 + i) + 0.16 * w - 0.04 * h);
      });
      const knee: Section = [x * 0.83, 0.42 - 0.08 * Math.abs(z), z * 0.38, 0.067];
      f.curve(leg, iron, [
        [0, 0, 0, 0.105],
        [x * 0.54, 0.2, z * 0.27, 0.059],
        knee,
        [x, 0.04, z * 0.49, 0.083],
        [x * 1.14, -0.54, z * 0.58, 0.003],
      ]);
      f.oval(leg, gold, knee[0], knee[1], knee[2], 0.087, 0.079, 0.082);
      f.rod(leg, black, [knee[0], knee[1], knee[2]], [x, 0.59, z * 0.47], 0.082, 0);
      f.rod(leg, fire, [x * 0.92, 0.21, z * 0.45], [x * 1.14, -0.54, z * 0.58], 0.027, 0);
    }
}

export function beast(f: Forge, hound: boolean, fire: number) {
  const base = hound ? 0.65 : 0.54;
  const body = f.joint(-1, 0, base, 0, (j, a, w, h, g) => {
    j.position.y =
      base +
      0.022 +
      0.055 * Math.abs(sin(g)) * a.move +
      0.018 * sin(a.time * 6) +
      (hound ? -0.041 : 0.13) * w +
      0.13 * h;
    j.position.z = 0.21 * h - 0.17 * w;
    j.rotation.x = (hound ? 0.115 : 0.041) * w - 0.17 * h + 0.06 * sin(g) * a.move;
    j.scale.setScalar(hound ? 1 : 1 + w * (0.25 + 0.08 * sin(a.time * 39)));
  });
  if (!hound) {
    spiderLegs(f, body, false, fire);
    f.oval(body, fire, 0, 0.21, -0.14, 0.48, 0.54, 0.51, 12);
    for (let i = 0; i < 8; i++) {
      const x = sin((i * PI) / 4),
        z = cos((i * PI) / 4);
      f.curve(body, iron, [
        [x * 0.12, -0.3, z * 0.12 - 0.14, 0.083],
        [x * 0.42, -0.05, z * 0.46 - 0.14, 0.136],
        [x * 0.49, 0.29, z * 0.5 - 0.14, 0.14],
        [x * 0.36, 0.6, z * 0.37 - 0.14, 0.077],
        [x * 0.09, 0.75, z * 0.09 - 0.14, 0],
      ]);
      f.rod(body, gold, [x * 0.5, 0.31, z * 0.54 - 0.14], [x * 0.69, 0.61, z * 0.74 - 0.14], 0.086, 0);
    }
    f.oval(body, black, 0, 0.02, 0.39, 0.31, 0.26, 0.24);
    eyes(f, body, 0.068, 0.59, fire, 1.5);
    for (const s of sides)
      f.curve(body, ivory, [
        [s * 0.21, 0, 0.51, 0.056],
        [s * 0.26, -0.11, 0.65, 0.036],
        [s * 0.1, -0.14, 0.78, 0],
      ]);
    flame(f, body, 0, 0.74, -0.16, 0.121, fire);
    return;
  }
  f.curve(
    body,
    black,
    [
      [0, -0.04, -0.75, 0.19],
      [0, 0.03, -0.51, 0.32],
      [0, 0.01, -0.2, 0.238],
      [0, 0.08, 0.27, 0.39],
      [0, 0.17, 0.47, 0.28],
    ],
    10,
  );
  const tail = f.joint(body, 0, 0.06, -0.61, (j, a, w) => {
    j.rotation.y = 0.39 * sin(a.time * 6);
    j.rotation.x = 0.16 + w * 0.6;
  });
  f.curve(tail, red, [
    [0, 0, 0, 0.09],
    [0, 0.14, -0.38, 0.12],
    [0, 0.45, -0.59, 0.082],
    [0, 0.48, -0.89, 0],
  ]);
  f.curve(tail, fire, [
    [0, 0.2, -0.34, 0.072],
    [0, 0.54, -0.53, 0.089],
    [0, 0.67, -0.75, 0],
  ]);
  for (const s of sides) {
    for (let i = 0; i < 4; i++) {
      const z = 0.46 - i * 0.17;
      f.curve(body, i % 2 ? iron : steel, [
        [s * 0.23, 0.04, z, 0.157],
        [s * 0.33, 0.29, z - 0.08, 0.121],
        [s * 0.39, 0.55 - i * 0.069, z - 0.38, 0],
      ]);
      f.rod(
        body,
        i % 2 ? gold : fire,
        [s * 0.335, 0.27, z],
        [s * 0.395, 0.55 - i * 0.069, z - 0.38],
        0.048,
        0,
      );
    }
    for (const front of sides) {
      const leg = f.joint(body, s * 0.22, 0, front * 0.42, (j, a, w, h, g) => {
        j.rotation.x = front * (0.66 * sin(g + s * 0.78) * a.move - 0.38 * w + 0.75 * h);
      });
      f.curve(leg, iron, [
        [0, 0.09, 0, 0.14],
        [s * 0.058, -0.24, -front * 0.107, 0.122],
        [s * 0.053, -0.4, -0.05, 0.063],
      ]);
      const paw = f.joint(leg, s * 0.053, -0.37, -0.05, (j, a, _w, _h, g) => {
        j.rotation.x = max(0, cos(g + s * 0.78) * front) * a.move * 0.83;
      });
      f.rod(paw, black, [0, 0, 0], [0, -0.2, 0.07], 0.088, 0.069);
      f.rod(paw, gold, [0, -0.11, 0.04], [0, -0.16, 0.052], 0.09);
      f.oval(paw, iron, 0, -0.202, 0.12, 0.104, 0.081, 0.157);
      for (let i = -1; i <= 1; i++)
        f.rod(paw, ivory, [i * 0.053, -0.2, 0.195], [i * 0.057, -0.257, 0.32], 0.034, 0);
    }
  }
  const head = f.joint(body, 0, 0.19, 0.44, (j, a, w, h) => {
    j.rotation.x = -0.2 + 0.09 * sin(a.time * 6) - 0.39 * w + 0.34 * h;
  });
  f.oval(head, iron, 0, 0.075, 0.19, 0.315, 0.295, 0.32);
  f.oval(head, red, 0, -0.028, 0.44, 0.211, 0.123, 0.261);
  f.oval(head, black, 0, -0.006, 0.652, 0.151, 0.082, 0.079);
  eyes(f, head, 0.112, 0.446, fire, 1.52);
  const jaw = f.joint(head, 0, -0.12, 0.213, (j, a, w, h) => {
    j.rotation.x = 0.14 + 0.06 * sin(a.time * 12) + 0.78 * w - 0.19 * h;
  });
  f.oval(jaw, black, 0, -0.047, 0.189, 0.169, 0.071, 0.233);
  for (const s of sides) {
    f.curve(head, black, [
      [s * 0.17, 0.16, 0.11, 0.147],
      [s * 0.248, 0.379, 0.026, 0.114],
      [s * 0.34, 0.59, -0.08, 0],
    ]);
    f.rod(head, fire, [s * 0.215, 0.256, 0.174], [s * 0.325, 0.537, -0.027], 0.075, 0);
    f.rod(head, ivory, [s * 0.14, -0.058, 0.567], [s * 0.15, -0.286, 0.604], 0.051, 0);
    f.rod(jaw, gold, [s * 0.135, -0.04, 0.225], [s * 0.19, 0.099, 0.31], 0.042, 0);
    flame(f, body, s * 0.196, 0.398, 0.26, 0.086, fire, -s * 0.43);
  }
}

export function wings(f: Forge, b: number, fire: number) {
  for (const s of sides) {
    const wing = f.joint(b, 0.13 * s, 0.43, -0.115, (j, a, w, h) => {
      j.rotation.y = s * (0.37 + 0.55 * sin(a.time * 12) + 0.73 * w - 0.52 * h);
      j.rotation.z = s * (0.11 * sin(a.time * 6) + 0.21 * w);
    });
    for (let i = 0; i < 2; i++) {
      const y = i ? -0.49 : 0.36,
        x = i ? 0.76 : 1.05;
      // Four domed, pointed wing lobes with raised veins and concentric eyespots.
      f.curve(
        wing,
        0x562773,
        [
          [0, 0, 0, 0.085, 0.06],
          [s * x * 0.54, y * 0.59, 0, 0.36, 0.103],
          [s * x, y, -0.06, 0.319, 0.074],
          [s * (x + 0.29), y * 1.69, -0.195, 0.01, 0.012],
        ],
        10,
      );
      for (const face of sides) {
        const z = -0.04 + 0.087 * face;
        f.oval(wing, gold, s * x * 0.86, y, z, 0.192, 0.204, 0.03);
        f.oval(wing, black, s * x * 0.86, y, z + 0.025 * face, 0.172, 0.173, 0.029);
        f.oval(wing, fire, s * x * 0.86, y, z + 0.046 * face, 0.101, 0.14, 0.031);
        f.oval(wing, black, s * x * 0.86, y, z + 0.068 * face, 0.04, 0.109, 0.02);
      }
      for (const e of sides)
        f.curve(wing, e === 1 ? fire : gold, [
          [0, 0, 0.06, 0.023],
          [s * (x * 0.55 - e * y * 0.35), y * 0.58 + e * 0.228, 0.064, 0.022],
          [s * (x - e * y * 0.27), y + e * 0.206, -0.014, 0.038],
          [s * (x + 0.29), y * 1.69, -0.195, 0],
        ]);
    }
    f.curve(wing, fire, [
      [0.63 * s, -0.51, 0, 0.058],
      [0.77 * s, -0.87, -0.08, 0.043],
      [0.56 * s, -1.28, -0.33, 0],
    ]);
  }
}
