import { readGltfContainer } from './GlbPureParser';
import { detachMaterial } from './MaterialExtraction';

type TextureRef = { index: number; texCoord?: number; scale?: number; strength?: number; [key: string]: unknown };

/** Preserve the complete glTF material record, including unknown importer extensions. */
export interface SurfaceMaterial {
  version: 2;
  textures: { path: string; sampler?: Record<string, unknown> }[];
  shader: string;
  vertexShader?: string;
  parameters?: { intensity: number; rimPower: number; amplitude: number; frequency: number; speed: number };
  material: {
    name?: string;
    pbrMetallicRoughness?: { roughnessFactor?: number; metallicFactor?: number; baseColorFactor?: number[]; baseColorTexture?: TextureRef; metallicRoughnessTexture?: TextureRef };
    emissiveFactor?: number[];
    emissiveTexture?: TextureRef;
    normalTexture?: TextureRef;
    occlusionTexture?: TextureRef;
    alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
    doubleSided?: boolean;
    alphaCutoff?: number;
    [key: string]: unknown;
  };
}
export function parseSurfaceMaterial(text: string): SurfaceMaterial {
  const d = JSON.parse(text);
  const path = (p: unknown, ext: string) => typeof p === 'string' && p.endsWith(ext) && !/[\\:#?]/.test(p) && p.split('/').every(s => s && s !== '.' && s !== '..');
  if (d?.version !== 2 || 'textureModel' in d || (d.shader !== 'builtin:lfp' && !path(d.shader, '.wesl')) ||
      (d.vertexShader !== undefined && !path(d.vertexShader, '.wesl')) || !d.material || typeof d.material !== 'object' || Array.isArray(d.material)) {
    throw Error('Expected an independent v2 material and WESL path or builtin:lfp. Convert older files with tools/convert_model_materials.mjs.');
  }
  d.textures ??= [];
  if (!Array.isArray(d.textures) || !d.textures.every((t: {path: string}) => ['.png','.jpg','.jpeg'].some(ext => path(t?.path, ext)))) throw Error('Invalid project texture path');
  if (d.parameters !== undefined) {
    for (const [key, [min, max]] of Object.entries(MATERIAL_RANGES)) {
      const value = d.parameters?.[key];
      if (!(typeof value === 'number' && value >= min && value <= max)) throw Error(`Invalid material parameter: ${key}`);
    }
  }
  const material = d.material, pbr = material.pbrMetallicRoughness;
  if (pbr !== undefined && (!pbr || typeof pbr !== 'object' || Array.isArray(pbr))) throw Error('Invalid PBR record');
  if (material.alphaMode !== undefined && !['OPAQUE','MASK','BLEND'].includes(material.alphaMode)) throw Error('Invalid alpha mode');
  if (material.doubleSided !== undefined && typeof material.doubleSided !== 'boolean') throw Error('Invalid doubleSided flag');
  if (material.alphaCutoff !== undefined && !(typeof material.alphaCutoff === 'number' && material.alphaCutoff >= 0)) throw Error('Invalid alpha cutoff');
  for (const [color, size] of [[pbr?.baseColorFactor,4], [material.emissiveFactor,3]] as const) {
    if (color !== undefined && (!Array.isArray(color) || color.length !== size || !color.every(n => typeof n === 'number' && n >= 0 && n <= 1))) throw Error(`Expected ${size} linear color channels in [0,1]`);
  }
  for (const ref of [pbr?.baseColorTexture,pbr?.metallicRoughnessTexture,material.normalTexture,material.occlusionTexture,material.emissiveTexture]) {
    if (ref !== undefined && (!Number.isInteger(ref?.index) || ref.index < 0 || ref.index >= d.textures.length)) throw Error('Invalid material texture index');
  }
  for (const field of ['roughnessFactor','metallicFactor']) {
    const v = d.material.pbrMetallicRoughness?.[field];
    if (v !== undefined && !(typeof v === 'number' && v >= 0 && v <= 1)) throw Error(`${field} must be between 0 and 1`);
  }
  return d;
}
export const MATERIAL_RANGES = {
  intensity: [0, 32], rimPower: [0.25, 16], amplitude: [0, 0.2], frequency: [0.1, 80], speed: [0, 20],
} as const;
export function newMaterial(): SurfaceMaterial {
  return { version: 2, shader: 'builtin:lfp', textures: [], material: { pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.5 } } };
}
export function extractSurfaceMaterial(bytes: ArrayBuffer, slot: string) {
  const { gltf, binChunk } = readGltfContainer(bytes);
  const records = gltf.materials?.filter(m => m.name === slot);
  if (records?.length !== 1) throw Error(`Cannot uniquely identify material slot: ${slot}`);
  return detachMaterial(gltf, binChunk, records[0]);
}
