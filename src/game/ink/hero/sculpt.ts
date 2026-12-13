import * as T from 'three';

export const ink = 0x101122,
  night = 0x1a2033,
  iron = 0x303952,
  steel = 0x52637d,
  leather = 0x331b2b,
  brass = 0x9c5229,
  gold = 0xe8a34e,
  sun = 0xffe1a0,
  wine = 0x790e25,
  red = 0xd41b28,
  flame = 0xff4832,
  ivory = 0xfff2da,
  snow = 0xf1f6ff,
  silver = 0xb1c2dc,
  ash = 0x7283a1;
export const { PI, sin, cos } = Math;
export const tau = PI * 2;
export type V = [number, number, number];
// Cross section: centre, two radii and optional dip at the prow.
type Section = [number, number, number, number, number?, number?];
const v = (x: number, y: number, z: number) => new T.Vector3(x, y, z);
export function joint(parent: T.Object3D, x = 0, y = 0, z = 0) {
  const g = new T.Group();
  parent.add(g);
  g.position.set(x, y, z);
  return g;
}

// One opaque batch per rigid joint. The fourth colour channel stores self-lighting
// independently of the lights illuminating the lacquered facets.
export function finish() {
  const material = new T.MeshPhongMaterial({ vertexColors: true, specular: 0x292128, shininess: 28 });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      'attribute float glow; varying float vGlow;\n' +
      shader.vertexShader.replace('#include <color_vertex>', '#include <color_vertex>\nvGlow=glow;');
    shader.fragmentShader =
      'varying float vGlow;\n' +
      shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\ntotalEmissiveRadiance+=vGlow*diffuseColor.rgb;',
      );
  };
  return material;
}
export class Sculpt {
  private positions: number[] = [];
  private colors: number[] = [];
  private glow: number[] = [];
  private tint = new T.Color();
  private light = 0;
  private tri(a: T.Vector3, b: T.Vector3, c: T.Vector3, shade = 1) {
    const { r, g, b: blue } = this.tint;
    for (const p of [a, b, c]) {
      this.positions.push(p.x, p.y, p.z);
      this.colors.push(r * shade, g * shade, blue * shade);
      this.glow.push(this.light);
    }
  }
  private skin(col: number, rings: T.Vector3[][], glow: number) {
    this.tint.setHex(col);
    this.light = glow;
    const n = rings[0].length;
    for (let i = 0; i < n; i++) {
      const k = (i + 1) % n;
      for (let j = 1; j < rings.length; j++) {
        const a = rings[j - 1],
          b = rings[j],
          shade = 0.85 + (0.15 * j) / (rings.length - 1);
        this.tri(a[i], a[k], b[k], shade);
        this.tri(a[i], b[k], b[i], shade);
      }
      if (i > 0 && k) {
        const a = rings[0],
          b = rings[rings.length - 1];
        this.tri(a[0], a[k], a[i], 0.72);
        this.tri(b[0], b[i], b[k]);
      }
    }
  }
  // Horizontal sections, ordered from the sole to the crown.
  loft(col: number, rows: Section[], n = 12, glow = 0) {
    this.skin(
      col,
      rows.map(([x, y, z, w, d = w, dip = 0]) =>
        Array.from({ length: n }, (_, i) => {
          const a = (tau * i) / n;
          return v(x + w * sin(a), y - dip * Math.max(0, cos(a)) ** 4, z + d * cos(a));
        }),
      ),
      glow,
    );
  }
  // Parallel-transport a tapered section along a spine; the wide axis follows ref.
  sweep(col: number, rows: Section[], n = 7, glow = 0, ref: V = [1, 0, 0]) {
    let wide = v(...ref);
    const points = rows.map((p) => v(p[0], p[1], p[2]));
    const rings = rows.map(([, , , w, d = w], i) => {
      const dir = points[Math.min(i + 1, points.length - 1)]
        .clone()
        .sub(points[Math.max(i - 1, 0)])
        .normalize();
      if (Math.abs(dir.dot(wide)) > 0.98) wide = Math.abs(dir.y) < 0.9 ? v(0, 1, 0) : v(0, 0, 1);
      const deep = dir.clone().cross(wide).normalize();
      wide = deep.clone().cross(dir);
      return Array.from({ length: n }, (_, k) =>
        points[i]
          .clone()
          .addScaledVector(wide, cos((tau * k) / n) * w)
          .addScaledVector(deep, sin((tau * k) / n) * d),
      );
    });
    this.skin(col, rings, glow);
  }
  thread(col: number, r: number, path: V[], glow = 0, n = 6) {
    this.sweep(
      col,
      path.map(([x, y, z]) => [x, y, z, r]),
      n,
      glow,
    );
  }
  gem(col: number, x: number, y: number, z: number, w: number, h = w, d = w, glow = 0, n = 6) {
    this.loft(
      col,
      [
        [x, y - h, z, 0.0001],
        [x, y, z, w, d],
        [x, y + h, z, 0.0001],
      ],
      n,
      glow,
    );
  }
  bead(col: number, x: number, y: number, z: number, w: number, h = w, d = w, glow = 0, n = 10) {
    this.loft(
      col,
      Array.from({ length: 7 }, (_, i) => {
        const a = ((i + 0.01) * PI) / 6.02;
        return [x, y - h * cos(a), z, w * sin(a), d * sin(a)];
      }),
      n,
      glow,
    );
  }
  bake(parent: T.Object3D, material: T.Material) {
    const geometry = new T.BufferGeometry();
    geometry.setAttribute('position', new T.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new T.Float32BufferAttribute(this.colors, 3));
    geometry.setAttribute('glow', new T.Float32BufferAttribute(this.glow, 1));
    geometry.computeVertexNormals();
    const mesh = new T.Mesh(geometry, material);
    parent.add(mesh);
    return mesh;
  }
}
