export type ClothVec3 = [number, number, number];
export interface ClothSettings {
  maxDistance: number;
  animationDrive: number;
  damping: number;
  stretchCompliance: number;
  bendCompliance: number;
  thickness: number;
  friction: number;
  gravity: ClothVec3;
  iterations: number;
}
export interface ProxyVertex {
  position: ClothVec3;
  sourceVertex: number;
  weight: number;
}
export interface ClothSurface {
  id: string;
  name: string;
  mesh: string;
  referenceBone?: string;
  blendReferenceByWeight?: boolean;
  vertices: ProxyVertex[];
  triangles: [number, number, number][];
  settings: ClothSettings;
}
export interface ClothDocument {
  version: 1;
  name: string;
  modelPath: string;
  physicsAsset: string;
  surfaces: ClothSurface[];
}
export interface BodyCollider {
  id: string;
  bone: string;
  shape: "sphere" | "capsule";
  start: ClothVec3;
  end: ClothVec3;
  radius: number;
  enabled: boolean;
}
export interface PhysicsAsset {
  version: 1;
  name: string;
  modelPath: string;
  colliders: BodyCollider[];
}
export const defaultClothSettings: ClothSettings = {
  maxDistance: 0.3,
  animationDrive: 30,
  damping: 3,
  stretchCompliance: 1e-7,
  bendCompliance: 0.002,
  thickness: 0.008,
  friction: 0.2,
  gravity: [0, -9.81, 0],
  iterations: 6,
};

const pathValid = (p: string) =>
  typeof p === "string" &&
  !!p &&
  !/[\\:\x00-\x1f]/.test(p) &&
  p.split("/").every((s) => !!s && s !== "." && s !== "..");
const finite3 = (p: number[]) =>
  Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
export function validatePhysicsAsset(doc: PhysicsAsset): void {
  if (
    doc.version !== 1 ||
    !pathValid(doc.modelPath) ||
    !Array.isArray(doc.colliders) ||
    doc.colliders.length > 128
  )
    throw Error("Invalid physics asset version/modelPath/colliders");
  const ids = new Set<string>();
  for (const c of doc.colliders) {
    if (
      !c.id ||
      ids.has(c.id) ||
      !c.bone ||
      !["sphere", "capsule"].includes(c.shape) ||
      !finite3(c.start) ||
      !finite3(c.end) ||
      !Number.isFinite(c.radius) ||
      c.radius <= 0 ||
      c.radius > 10 ||
      typeof c.enabled !== "boolean"
    )
      throw Error(`Invalid collider: ${c.id}`);
    ids.add(c.id);
  }
}
export function validateClothSurface(s: ClothSurface): void {
  if (
    !s.id ||
    !/^Mesh\d+\/Primitive\d+$/.test(s.mesh) ||
    !Array.isArray(s.vertices) ||
    s.vertices.length < 3 ||
    s.vertices.length > 4096 ||
    !Array.isArray(s.triangles) ||
    !s.triangles.length ||
    s.triangles.length > 16384
  )
    throw Error("Invalid proxy topology/primitive");
  if (
    s.referenceBone !== undefined &&
    (typeof s.referenceBone !== "string" || !s.referenceBone.trim())
  )
    throw Error("Reference bone must be non-empty when supplied");
  if (s.blendReferenceByWeight !== undefined && typeof s.blendReferenceByWeight !== "boolean")
    throw Error("Weight-blended reference must be boolean when supplied");
  if (!s.vertices.some((v) => v.weight === 0))
    throw Error("Keep at least one fixed (0%) proxy point");
  for (const v of s.vertices)
    if (
      !finite3(v.position) ||
      !Number.isInteger(v.sourceVertex) ||
      v.sourceVertex < 0 ||
      !Number.isFinite(v.weight) ||
      v.weight < 0 ||
      v.weight > 1
    )
      throw Error("Invalid proxy position/sourceVertex/weight");
  for (const tri of s.triangles) {
    if (
      !Array.isArray(tri) ||
      tri.length !== 3 ||
      new Set(tri).size !== 3 ||
      tri.some((i) => !Number.isInteger(i) || i < 0 || i >= s.vertices.length)
    )
      throw Error("Invalid proxy triangle");
    const [a, b, c] = tri.map((i) => s.vertices[i].position);
    const u = b.map((v, i) => v - a[i]),
      v = c.map((v, i) => v - a[i]);
    const area =
      (u[1] * v[2] - u[2] * v[1]) ** 2 +
      (u[2] * v[0] - u[0] * v[2]) ** 2 +
      (u[0] * v[1] - u[1] * v[0]) ** 2;
    if (area < 1e-14) throw Error("Degenerate proxy triangle");
  }
  const p = s.settings;
  if (
    !p ||
    !finite3(p.gravity) ||
    !Number.isInteger(p.iterations) ||
    p.iterations < 1 ||
    p.iterations > 32 ||
    [
      p.maxDistance,
      p.animationDrive,
      p.damping,
      p.stretchCompliance,
      p.bendCompliance,
      p.thickness,
      p.friction,
    ].some((v) => !Number.isFinite(v) || v < 0) ||
    p.friction > 1
  )
    throw Error("Invalid cloth solver settings");
}
export function validateClothDocument(doc: ClothDocument): void {
  if (
    doc.version !== 1 ||
    !pathValid(doc.modelPath) ||
    !pathValid(doc.physicsAsset) ||
    !Array.isArray(doc.surfaces) ||
    doc.surfaces.length > 32
  )
    throw Error("Invalid cloth asset");
  const ids = new Set<string>(),
    meshes = new Set<string>();
  for (const s of doc.surfaces) {
    validateClothSurface(s);
    if (ids.has(s.id) || meshes.has(s.mesh))
      throw Error("Duplicate surface ID or primitive");
    ids.add(s.id);
    meshes.add(s.mesh);
  }
}
export function proxyAdjacency(surface: ClothSurface): number[][] {
  const sets = surface.vertices.map(() => new Set<number>());
  for (const [a, b, c] of surface.triangles)
    for (const [i, j] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      sets[i].add(j);
      sets[j].add(i);
    }
  return sets.map((s) => [...s]);
}
export function smoothProxyWeights(
  surface: ClothSurface,
  preserveFixed = true,
): ClothSurface {
  const adjacency = proxyAdjacency(surface);
  return {
    ...surface,
    vertices: surface.vertices.map((v, i) => {
      if ((preserveFixed && v.weight === 0) || !adjacency[i].length) return v;
      const avg =
        adjacency[i].reduce((sum, j) => sum + surface.vertices[j].weight, 0) /
        adjacency[i].length;
      return { ...v, weight: (v.weight + avg) * 0.5 };
    }),
  };
}
export function gradientProxyWeights(
  surface: ClothSurface,
  fixedHeight: number,
  freeHeight: number,
): ClothSurface {
  const span = fixedHeight - freeHeight;
  if (Math.abs(span) < 1e-6) throw Error("Fixed and free heights must differ");
  return {
    ...surface,
    vertices: surface.vertices.map((v) => {
      const t = Math.max(0, Math.min(1, (fixedHeight - v.position[1]) / span));
      return { ...v, weight: t * t * (3 - 2 * t) };
    }),
  };
}
