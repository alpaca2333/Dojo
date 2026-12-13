import * as THREE from 'three';
import type { Actor } from '../combat';

export type Point = [number, number, number];
// The last two components are the transverse radii of a section.
export type Section = [...Point, number, number?];
export type Pose = (
  joint: THREE.Bone,
  actor: Actor,
  wind: number,
  strike: number,
  gait: number,
) => void;
interface Joint {
  parent: number;
  offset: THREE.Vector3;
  origin: THREE.Vector3;
  pose?: Pose;
}
export interface Figure {
  geometry: THREE.BufferGeometry;
  joints: Joint[];
}
const { sin, cos, PI } = Math;

// Build directly in bind space. Each solid is rigidly weighted to one bone,
// so even a procession of articulated lacquer plates costs one draw per foe.
export class Forge {
  private joints: Joint[] = [];
  private positions: number[] = [];
  private colors: number[] = [];
  private fire: number[] = [];
  private bones: number[] = [];
  private weights: number[] = [];
  private indices: number[] = [];
  private dye = new THREE.Color();

  joint(parent: number, x: number, y: number, z: number, pose?: Pose) {
    const offset = new THREE.Vector3(x, y, z),
      origin = offset.clone();
    if (parent >= 0) origin.add(this.joints[parent].origin);
    return this.joints.push({ parent, origin, offset, pose }) - 1;
  }

  // Negative dyes mark self-lit inlays. Fixed horizontal rings are useful for
  // sculpting skirts and breastplates; swept rings follow a horn or limb.
  loft(b: number, dye: number, path: Section[], n = 8, swept = false) {
    const { origin } = this.joints[b];
    const c = this.dye.setHex(Math.abs(dye));
    const tangent = new THREE.Vector3(0, 1, 0),
      u = new THREE.Vector3(1, 0, 0),
      v = new THREE.Vector3(0, 0, -1);
    const start = this.positions.length / 3;
    for (let i = 0; i < path.length; i++) {
      const [x, y, z, r, d = r] = path[i];
      if (swept) {
        const a = path[i - 1] ?? path[i],
          h = path[i + 1] ?? path[i];
        tangent.set(h[0] - a[0], h[1] - a[1], h[2] - a[2]).normalize();
        if (Math.abs(tangent.dot(u)) > 0.98) u.set(0, 1, 0);
        v.crossVectors(tangent, u).normalize();
        u.crossVectors(v, tangent).normalize();
      }
      const base = start + i * n;
      for (let j = 0; j < n; j++) {
        const angle = (j * 2 * PI) / n,
          p = cos(angle) * r,
          q = sin(angle) * d;
        this.positions.push(
          origin.x + x + p * u.x + q * v.x,
          origin.y + y + p * u.y + q * v.y,
          origin.z + z + p * u.z + q * v.z,
        );
        this.colors.push(c.r, c.g, c.b);
        this.fire.push(dye < 0 ? 1 : 0);
        this.bones.push(b, 0, 0, 0);
        this.weights.push(1, 0, 0, 0);
        const k = base + j,
          next = base + ((j + 1) % n);
        if (i) this.indices.push(k - n, next - n, k, next - n, next, k);
        if (j > 0 && j < n - 1) {
          if (!i) this.indices.push(base, k + 1, k);
          if (i === path.length - 1) this.indices.push(base, k, k + 1);
        }
      }
    }
  }

  curve(b: number, dye: number, path: Section[], n = 7) {
    this.loft(b, dye, path, n, true);
  }
  rod(b: number, dye: number, from: Point, to: Point, r: number, tip = r, n = 7) {
    this.curve(
      b,
      dye,
      [
        [...from, r],
        [...to, tip],
      ],
      n,
    );
  }
  oval(b: number, dye: number, x: number, y: number, z: number, w: number, h = w, d = w, n = 8) {
    this.loft(
      b,
      dye,
      [
        [x, y - h, z, 0.04 * w, 0.04 * d],
        [x, y - 0.59 * h, z, 0.84 * w, 0.84 * d],
        [x, y, z, w, d],
        [x, y + 0.59 * h, z, 0.84 * w, 0.84 * d],
        [x, y + h, z, 0.04 * w, 0.04 * d],
      ],
      n,
    );
  }
  hoop(b: number, dye: number, x: number, y: number, z: number, r: number, thickness: number) {
    const path: Section[] = [];
    for (let j = 0; j <= 32; j++)
      path.push([x + r * sin((j * PI) / 16), y + r * cos((j * PI) / 16), z, thickness]);
    this.curve(b, dye, path, 5);
  }
  finish(): Figure {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geometry.setAttribute('fire', new THREE.Float32BufferAttribute(this.fire, 1));
    geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(this.bones, 4));
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(this.weights, 4));
    geometry.setIndex(this.indices);
    geometry.computeVertexNormals();
    return { geometry, joints: this.joints };
  }
}

export function animate({ geometry, joints }: Figure, height: number) {
  const root = new THREE.Group();
  const power = new THREE.Uniform(1);
  const material = new THREE.MeshPhongMaterial({
    vertexColors: true,
    shininess: 26,
    specular: 0x343140,
  });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.soulPower = power;
    shader.vertexShader =
      'attribute float fire; varying float soul;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nsoul = fire;');
    shader.fragmentShader =
      'uniform float soulPower; varying float soul;\n' +
      shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        'totalEmissiveRadiance += diffuseColor.rgb * soul * soulPower;',
      );
  };
  const mesh = new THREE.SkinnedMesh(geometry, material);
  const bones = joints.map((j) => {
    const b = new THREE.Bone();
    b.position.copy(j.offset);
    return b;
  });
  joints.forEach(({ parent }, i) => (parent < 0 ? mesh : bones[parent]).add(bones[i]));
  mesh.bind(new THREE.Skeleton(bones));
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  root.add(mesh);
  function update(a: Actor) {
    const t = a.attack;
    // Fast release, slower follow-through. Preserve the last wind pose on the release frame.
    const wind = t ? Math.max(0, 1 - 5 * t) ** 2 : a.wind * (2 - a.wind);
    const strike = t < 0.2 ? sin(t * PI * 2.5) : 0.5 + 0.5 * cos(((t - 0.2) * PI) / 0.8);
    const gait = a.time * (a.kind === 1 || a.kind === 4 ? 16 : a.kind >= 10 ? 7 : 10);
    power.value = 1.1 + 0.27 * sin(a.time * 7) + 2.6 * wind + 1.8 * strike + 0.45 * a.phase;
    const flash = a.flash ** 3;
    material.emissive.setRGB(flash * 0.66, flash * 0.36, flash * 0.2);
    for (let i = 0; i < joints.length; i++) joints[i].pose?.(bones[i], a, wind, strike, gait);
  }
  mesh.scale.setScalar(height);
  return { root, update };
}
