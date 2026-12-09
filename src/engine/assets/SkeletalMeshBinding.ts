/** A real skinned model asset, not a static mesh or the procedural mannequin. */
export interface SkeletalMeshAsset {
  path: string;
  name: string;
  dir: string;
  boneNames: readonly string[];
}

/** Exact bone-name coverage, matching the runtime's name-based binding (no retargeting). */
export function findBestSkeletalMesh(
  boneNames: readonly string[],
  meshes: readonly SkeletalMeshAsset[],
): SkeletalMeshAsset | null {
  const names = new Set(boneNames);
  if (!names.size) return null;
  let best: SkeletalMeshAsset | null = null;
  let bestMatches = 0;
  let bestExtra = Infinity;
  for (const mesh of meshes) {
    const meshNames = new Set(mesh.boneNames);
    let matched = 0;
    for (const name of names) if (meshNames.has(name)) matched++;
    const extra = meshNames.size - matched;
    if (matched > bestMatches || (matched > 0 && matched === bestMatches &&
      (extra < bestExtra || (extra === bestExtra && (!best || mesh.path < best.path))))) {
      best = mesh;
      bestMatches = matched;
      bestExtra = extra;
    }
  }
  return best;
}

export interface AnimationImportMeshRequest {
  sourceFileName: string;
  animationNames: string[];
  meshes: readonly SkeletalMeshAsset[];
}

export type SelectAnimationImportMesh = (request: AnimationImportMeshRequest) => Promise<string | null>;
