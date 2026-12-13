import type { AssetKind } from '../../engine/assets/DojoAssetManager';
import {
  IconActivity, IconBlueprint, IconCode, IconCompass, IconCube, IconDatabase,
  IconFile, IconFilm, IconPrefab, IconScene, IconSchema, IconSparkles,
} from '../icons/DojoIcons';

function visual(Icon: typeof IconFile, accentClass: string, badgeLabel: string, fullTypeLabel: string, ...suffixes: string[]) {
  return { Icon, accentClass, badgeLabel, fullTypeLabel, suffixes };
}

export const assetTypeVisuals = {
  scene: visual(IconScene, 'ue-scene', 'SCENE', 'Scene / Level', '.dscene.json'),
  prefab: visual(IconPrefab, 'ue-prefab', 'PREFAB', 'Prefab', '.dprefab.json'),
  script: visual(IconCode, 'ue-script', 'TS', 'TypeScript Script', '.ts'),
  data_schema: visual(IconSchema, 'ue-data-schema', 'STRUCT', 'Data Schema', '.dschema.ts'),
  data_asset: visual(IconFile, 'ue-data-asset', 'DATA', 'Data Asset', '.ddata.json'),
  data_table: visual(IconDatabase, 'ue-data-table', 'TABLE', 'Data Table', '.dtable.json'),
  model: visual(IconCube, 'ue-model', 'SKM', 'Skeletal Mesh', '.glb', '.gltf'),
  animation: visual(IconFilm, 'ue-anim', 'ANIM', 'Anim Sequence', '.danim'),
  pose_schema: visual(IconSchema, 'ue-schema', 'SCHEMA', 'Pose Search Schema', '.dschema.json'),
  motion_db: visual(IconDatabase, 'ue-mmdb', 'MMDB', 'Pose Search DB', '.dmm.json'),
  normalization_set: visual(IconActivity, 'ue-norm', 'NORM', 'Normalization Set', '.dnorm.json'),
  motion_chooser: visual(IconCompass, 'ue-chooser', 'CHOOSER', 'Motion Chooser', '.dchooser.json'),
  anim_blueprint: visual(IconBlueprint, 'ue-abp', 'ABP', 'Anim Blueprint', '.dabp.json'),
  vfx: visual(IconSparkles, 'ue-vfx', 'VFX', 'VFX System', '.dvfx.json'),
  material: visual(IconSchema, 'ue-schema', 'MAT', 'Material', '.dmat.json'),
  texture: visual(IconFile, 'ue-schema', 'TEX', 'Texture', '.png'),
  shader: visual(IconSchema, 'ue-schema', 'WESL', 'Fragment Shader', '.wesl'),
  cloth: visual(IconSchema, 'ue-schema', 'CLOTH', 'Character Cloth', '.dcloth.json'),
  physics: visual(IconActivity, 'ue-norm', 'PHYS', 'Physics Asset', '.dphysics.json'),
} satisfies Record<AssetKind, ReturnType<typeof visual>>;

const unknown = visual(IconFile, 'ue-file', 'FILE', 'File');
const known = Object.values(assetTypeVisuals);

// Missing peers may no longer have a catalog entry. A type hint isn't proof the file exists.
export function referenceTypeVisual(kind: AssetKind | undefined, path: string) {
  if (kind) return assetTypeVisuals[kind];
  const lower = path.toLowerCase();
  if (lower.endsWith('.d.ts')) return unknown;
  return known.find(v => v.suffixes.some(suffix => lower.endsWith(suffix))) ?? unknown;
}
