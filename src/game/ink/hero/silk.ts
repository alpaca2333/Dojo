import * as T from 'three';
import { Sculpt, cos, flame, gold, red, sin, wine, type V } from './sculpt';

// Use the undeformed length coordinate for travelling folds, so pausing or
// jumping directly into a dash never requires a cloth simulation warm-up.
export function silk(spine: T.Group, material: T.Material) {
  const anchor = new T.Group();
  spine.add(anchor);
  anchor.position.set(0.139, 0.497, -0.18);
  const silk = new Sculpt();
  for (let j = 0; j < 3; j++) {
    const len = [1.48, 1.17, 1.58][j],
      width = [0.094, 0.056, 0.021][j],
      y = [0, -0.068, 0.053][j];
    const rows: [number, number, number, number, number][] = [],
      trim: V[] = [];
    for (let i = 0; i <= 24; i++) {
      const q = i / 24,
        x = q * len,
        w = width * (1 - q ** 8 * 0.993),
        z = -0.052 * j * q,
        dy = y + q * [0.095, -0.279, 0.207][j];
      rows.push([x, dy, z, w, 0.016 * (1 - q ** 6 * 0.98)]);
      trim.push([x, dy - 0.79 * w, z + 0.009]);
    }
    silk.sweep([red, wine, flame][j], rows, 6, 0.24, [0, 1, 0]);
    if (j < 2) silk.thread(j === 0 ? gold : flame, 0.005, trim, 0.32, 4);
  }
  const mesh = silk.bake(anchor, material),
    geometry = mesh.geometry;
  mesh.frustumCulled = false;
  const pos = geometry.getAttribute('position') as T.BufferAttribute,
    rest = pos.array.slice();
  return (t: number, wind: number, lean: number, yaw: number) => {
    anchor.rotation.set(
      -lean,
      0.51 + 0.46 * wind - 0.53 * yaw + 0.116 * sin(t * 2.45),
      0.025 + 0.115 * wind,
      'YXZ',
    );
    for (let i = 0; i < rest.length; i += 3) {
      const x = rest[i],
        y = rest[i + 1],
        z = rest[i + 2],
        u = t * 3.9 - 6.6 * x + z * 7;
      const angle = 0.52 * sin(u + 0.8),
        c = cos(angle),
        s = sin(angle);
      pos.array[i] = x * 0.85;
      pos.array[i + 1] =
        y * c -
        z * s +
        x * (0.117 * sin(u) + 0.042 * sin(1.83 * u) - 0.28 + 0.23 * wind) +
        0.062 * sin(x * 4);
      pos.array[i + 2] = z * c + y * s + x * 0.074 * cos(u) - 0.137 * sin(x * 2.7);
    }
    pos.needsUpdate = true;
    geometry.computeVertexNormals();
  };
}
