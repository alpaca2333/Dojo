/**
 * Pure-data registry of built-in procedural VFX asset URIs (`builtin://mask/*`,
 * `builtin://noise/*`, `builtin://mesh/*`). Zero Three.js dependencies so UI
 * editors and pure schema tools can enumerate built-in URIs without pulling WebGL.
 */

export const BUILTIN_TEXTURE_URIS = [
  'builtin://mask/radialHard',
  'builtin://mask/radialSoft',
  'builtin://mask/radialGlowStepped',
  'builtin://mask/ring',
  'builtin://mask/slashStreak',
  'builtin://mask/windRibbon',
  'builtin://mask/impactBurst',
  'builtin://mask/blastBloom',
  'builtin://mask/flarePocket',
  'builtin://mask/sootBillow',
  'builtin://mask/inkFlare',
  'builtin://mask/pressureWake',
  'builtin://mask/hazardDial',
  'builtin://mask/sparkDiamond',
  'builtin://mask/star4',
  'builtin://mask/smokeBlob',
  'builtin://mask/fireBlob',
  'builtin://mask/swordSlash20',
  'builtin://mask/axialRamp',
  'builtin://mask/vortexSwirl',
  'builtin://mask/radialBurstRays',
  'builtin://noise/perlin',
  'builtin://noise/fbm',
  'builtin://noise/voronoi',
  'builtin://noise/cellular',
  'builtin://noise/swordSlashErosion59',
  'builtin://noise/swordSlashErosion50',
] as const;

export const BUILTIN_MESH_URIS = [
  'builtin://mesh/slashArc',
  'builtin://mesh/swordSlashStraight',
  'builtin://mesh/swordSlash180',
  'builtin://mesh/swordSlash270',
  'builtin://mesh/windCrescent',
  'builtin://mesh/vortexDisc',
  'builtin://mesh/coneOpen',
  'builtin://mesh/cylinderOpen',
  'builtin://mesh/ringFlat',
  'builtin://mesh/hemisphere',
  'builtin://mesh/icosphere',
  'builtin://mesh/crossedPlanes',
  'builtin://mesh/projectileBullet',
] as const;

export type BuiltinVfxTextureUri = (typeof BUILTIN_TEXTURE_URIS)[number];
export type BuiltinVfxMeshUri = (typeof BUILTIN_MESH_URIS)[number];

const ALL_BUILTIN_URIS = new Set<string>([
  ...BUILTIN_TEXTURE_URIS,
  ...BUILTIN_MESH_URIS,
]);

export function listBuiltinVfxUris(): {
  textures: readonly string[];
  meshes: readonly string[];
  all: ReadonlySet<string>;
} {
  return {
    textures: BUILTIN_TEXTURE_URIS,
    meshes: BUILTIN_MESH_URIS,
    all: ALL_BUILTIN_URIS,
  };
}
