/**
 * Lightweight, zero-dependency pure-TypeScript glTF 2.0 / GLB parser for
 * asset importing (skin detection, skeleton metadata extraction, and
 * animation track extraction for `.danim` baking).
 * Zero Three.js dependencies.
 */

import {
  AnimQuat,
  AnimVec3,
  createIdentityMat4,
  decomposeMat4Rotation,
} from '../anim/AnimMath';
import {
  BoneDef,
  BoneRetargetingMode,
  DojoSkeleton,
} from '../anim/Skeleton';
import type {
  ThreeAnimationClipLike,
  ThreeKeyframeTrackLike,
} from '../anim/AnimClip';

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

// glTF componentType constants
const COMP_BYTE = 5120;
const COMP_UNSIGNED_BYTE = 5121;
const COMP_SHORT = 5122;
const COMP_UNSIGNED_SHORT = 5123;
const COMP_UNSIGNED_INT = 5125;
const COMP_FLOAT = 5126;

const TYPE_NUM_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

interface GltfBuffer {
  uri?: string;
  byteLength: number;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
}

interface GltfNode {
  name?: string;
  children?: number[];
  skin?: number;
  mesh?: number;
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
  matrix?: number[];
}

interface GltfSkin {
  name?: string;
  joints: number[];
  skeleton?: number;
  inverseBindMatrices?: number;
}

interface GltfAnimationSampler {
  input: number;
  output: number;
  interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
}

interface GltfAnimationChannel {
  sampler: number;
  target: {
    node?: number;
    path: string;
  };
}

interface GltfAnimation {
  name?: string;
  samplers: GltfAnimationSampler[];
  channels: GltfAnimationChannel[];
}

interface GltfMeshPrimitive {
  attributes?: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
}

interface GltfMesh {
  name?: string;
  primitives?: GltfMeshPrimitive[];
}

interface GltfMaterial {
  [field: string]: unknown;
  name?: string;
}

interface GltfRoot {
  buffers?: GltfBuffer[];
  bufferViews?: GltfBufferView[];
  accessors?: GltfAccessor[];
  nodes?: GltfNode[];
  skins?: GltfSkin[];
  meshes?: GltfMesh[];
  materials?: GltfMaterial[];
  textures?: { name?: string; source?: number }[];
  images?: { name?: string; uri?: string }[];
  animations?: GltfAnimation[];
}

export interface ParsedGlbMeshSummary {
  name: string;
  vertices: number;
  triangles: number;
}

export interface ParsedGlbImportData {
  hasSkinnedMesh: boolean;
  skeleton: DojoSkeleton | null;
  animations: ThreeAnimationClipLike[];
  meshSummaries: ParsedGlbMeshSummary[];
  materialNames: string[];
  textureNames: string[];
}

function decodeBase64DataUri(uri: string): Uint8Array | null {
  const commaIdx = uri.indexOf(',');
  if (commaIdx < 0) return null;
  const header = uri.slice(0, commaIdx);
  if (!header.includes(';base64')) return null;
  const b64 = uri.slice(commaIdx + 1);
  if (typeof atob === 'function') {
    const binStr = atob(b64);
    const out = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      out[i] = binStr.charCodeAt(i);
    }
    return out;
  }
  return null;
}

function getComponentByteSize(componentType: number): number {
  switch (componentType) {
    case COMP_BYTE:
    case COMP_UNSIGNED_BYTE:
      return 1;
    case COMP_SHORT:
    case COMP_UNSIGNED_SHORT:
      return 2;
    case COMP_UNSIGNED_INT:
    case COMP_FLOAT:
      return 4;
    default:
      return 4;
  }
}

function readScalarComponent(
  view: DataView,
  byteOffset: number,
  componentType: number,
  normalized: boolean,
): number {
  switch (componentType) {
    case COMP_FLOAT:
      return view.getFloat32(byteOffset, true);
    case COMP_BYTE: {
      const v = view.getInt8(byteOffset);
      return normalized ? Math.max(v / 127, -1) : v;
    }
    case COMP_UNSIGNED_BYTE: {
      const v = view.getUint8(byteOffset);
      return normalized ? v / 255 : v;
    }
    case COMP_SHORT: {
      const v = view.getInt16(byteOffset, true);
      return normalized ? Math.max(v / 32767, -1) : v;
    }
    case COMP_UNSIGNED_SHORT: {
      const v = view.getUint16(byteOffset, true);
      return normalized ? v / 65535 : v;
    }
    case COMP_UNSIGNED_INT:
      return view.getUint32(byteOffset, true);
    default:
      return 0;
  }
}

function readAccessorAsFloat32(
  gltf: GltfRoot,
  buffers: Array<Uint8Array | null>,
  accessorIndex: number,
): Float32Array {
  const accessor = gltf.accessors?.[accessorIndex];
  if (!accessor) return new Float32Array(0);
  const numComp = TYPE_NUM_COMPONENTS[accessor.type] ?? 1;
  const totalFloats = accessor.count * numComp;
  const out = new Float32Array(totalFloats);

  if (accessor.bufferView === undefined) {
    return out;
  }

  const bv = gltf.bufferViews?.[accessor.bufferView];
  if (!bv) return out;
  const buf = buffers[bv.buffer];
  if (!buf) return out;

  const compSize = getComponentByteSize(accessor.componentType);
  const elemSize = compSize * numComp;
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : elemSize;
  const baseOffset = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const normalized = Boolean(accessor.normalized);

  if (
    accessor.componentType === COMP_FLOAT &&
    stride === elemSize &&
    (buf.byteOffset + baseOffset) % 4 === 0 &&
    baseOffset + totalFloats * 4 <= buf.byteLength
  ) {
    out.set(
      new Float32Array(buf.buffer, buf.byteOffset + baseOffset, totalFloats),
    );
    return out;
  }

  for (let i = 0; i < accessor.count; i++) {
    const elemOffset = baseOffset + i * stride;
    if (elemOffset + elemSize > buf.byteLength) break;
    const dstBase = i * numComp;
    for (let c = 0; c < numComp; c++) {
      out[dstBase + c] = readScalarComponent(
        view,
        elemOffset + c * compSize,
        accessor.componentType,
        normalized,
      );
    }
  }
  return out;
}

function extractNodeTRS(node: GltfNode): {
  pos: AnimVec3;
  rot: AnimQuat;
  scale: AnimVec3;
} {
  if (node.matrix && node.matrix.length === 16) {
    const m = node.matrix;
    const sx = Math.hypot(m[0], m[1], m[2]);
    const sy = Math.hypot(m[4], m[5], m[6]);
    const sz = Math.hypot(m[8], m[9], m[10]);
    const det =
      m[0] * (m[5] * m[10] - m[6] * m[9]) -
      m[4] * (m[1] * m[10] - m[2] * m[9]) +
      m[8] * (m[1] * m[6] - m[2] * m[5]);
    const rot = new AnimQuat();
    decomposeMat4Rotation(m, 0, rot);
    rot.normalize();
    return {
      pos: new AnimVec3(m[12], m[13], m[14]),
      rot,
      scale: new AnimVec3(det < 0 ? -sx : sx, sy, sz),
    };
  }

  const t = node.translation;
  const r = node.rotation;
  const s = node.scale;
  return {
    pos: new AnimVec3(t ? t[0] : 0, t ? t[1] : 0, t ? t[2] : 0),
    rot: new AnimQuat(r ? r[0] : 0, r ? r[1] : 0, r ? r[2] : 0, r ? r[3] : 1),
    scale: new AnimVec3(s ? s[0] : 1, s ? s[1] : 1, s ? s[2] : 1),
  };
}

function buildSkeletonFromGltfSkin(
  gltf: GltfRoot,
  buffers: Array<Uint8Array | null>,
  skin: GltfSkin,
): DojoSkeleton {
  const nodes = gltf.nodes ?? [];
  const jointNodes = skin.joints;
  const jointNodeSet = new Set<number>(jointNodes);

  // Build child -> parent node index map
  const parentNodeByChild = new Map<number, number>();
  for (let i = 0; i < nodes.length; i++) {
    const children = nodes[i]?.children;
    if (!children) continue;
    for (let c = 0; c < children.length; c++) {
      parentNodeByChild.set(children[c], i);
    }
  }

  const jointSlotByNode = new Map<number, number>();
  for (let i = 0; i < jointNodes.length; i++) {
    jointSlotByNode.set(jointNodes[i], i);
  }

  // Topological sort so parentIndex < index
  const orderedJointSlots: number[] = [];
  const visited = new Set<number>();
  const visit = (slot: number) => {
    if (visited.has(slot)) return;
    const nodeIdx = jointNodes[slot];
    const pNodeIdx = parentNodeByChild.get(nodeIdx);
    if (pNodeIdx !== undefined && jointNodeSet.has(pNodeIdx)) {
      const pSlot = jointSlotByNode.get(pNodeIdx)!;
      visit(pSlot);
    }
    visited.add(slot);
    orderedJointSlots.push(slot);
  };
  for (let i = 0; i < jointNodes.length; i++) {
    visit(i);
  }

  const slotToDojoIdx = new Map<number, number>();
  orderedJointSlots.forEach((slot, dojoIdx) => {
    slotToDojoIdx.set(slot, dojoIdx);
  });

  const invBindData =
    skin.inverseBindMatrices !== undefined
      ? readAccessorAsFloat32(gltf, buffers, skin.inverseBindMatrices)
      : null;

  const bones: BoneDef[] = [];
  const threeBoneIndices = new Int32Array(orderedJointSlots.length);
  let rootBoneIndex = 0;
  let pelvisBoneIndex = -1;

  for (let dojoIdx = 0; dojoIdx < orderedJointSlots.length; dojoIdx++) {
    const slot = orderedJointSlots[dojoIdx];
    threeBoneIndices[dojoIdx] = slot;
    const nodeIdx = jointNodes[slot];
    const node = nodes[nodeIdx] ?? {};
    const name = node.name || `joint_${nodeIdx}`;

    let parentIndex = -1;
    const pNodeIdx = parentNodeByChild.get(nodeIdx);
    if (pNodeIdx !== undefined && jointNodeSet.has(pNodeIdx)) {
      const pSlot = jointSlotByNode.get(pNodeIdx)!;
      parentIndex = slotToDojoIdx.get(pSlot) ?? -1;
    }

    const lower = name.toLowerCase();
    if (lower === 'root') {
      rootBoneIndex = dojoIdx;
    }
    if (lower === 'pelvis' || lower === 'hips') {
      pelvisBoneIndex = dojoIdx;
    }

    let defaultMode: BoneRetargetingMode = 'Animation';
    if (dojoIdx === rootBoneIndex || lower.startsWith('ik_')) {
      defaultMode = 'Animation';
    } else if (dojoIdx === pelvisBoneIndex) {
      defaultMode = 'AnimationScaled';
    }

    const { pos, rot, scale } = extractNodeTRS(node);
    const invBind =
      invBindData && (slot + 1) * 16 <= invBindData.length
        ? invBindData.slice(slot * 16, (slot + 1) * 16)
        : createIdentityMat4();

    bones.push({
      index: dojoIdx,
      name,
      parentIndex,
      bindPos: pos,
      bindRot: rot,
      bindScale: scale,
      inverseBindMatrix: invBind,
      retargetingMode: defaultMode,
    });
  }

  if (pelvisBoneIndex === -1 && bones.length > 1) {
    const firstChild = bones.find((b) => b.parentIndex === rootBoneIndex);
    if (firstChild) pelvisBoneIndex = firstChild.index;
  }

  return new DojoSkeleton(
    bones,
    threeBoneIndices,
    rootBoneIndex,
    pelvisBoneIndex,
  );
}

/**
 * Parses a `.glb` (binary glTF 2.0) or `.gltf` (JSON) ArrayBuffer in pure TypeScript
 * to detect skinned meshes, extract the primary skeleton for `.dmesh.json` meta,
 * and decode animation clips for `.danim` baking.
 */
export function readGltfContainer(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let gltf: GltfRoot;
  let binChunk: Uint8Array | null = null;

  if (
    bytes.byteLength >= 12 &&
    new DataView(buffer, 0, 4).getUint32(0, true) === GLB_MAGIC
  ) {
    const view = new DataView(buffer);
    const totalLen = Math.min(view.getUint32(8, true), bytes.byteLength);
    let offset = 12;
    let jsonText = '';

    while (offset + 8 <= totalLen) {
      const chunkLen = view.getUint32(offset, true);
      const chunkType = view.getUint32(offset + 4, true);
      const dataStart = offset + 8;
      const dataEnd = Math.min(dataStart + chunkLen, totalLen);

      if (chunkType === CHUNK_JSON) {
        jsonText = new TextDecoder('utf-8').decode(
          bytes.subarray(dataStart, dataEnd),
        );
      } else if (chunkType === CHUNK_BIN) {
        binChunk = bytes.subarray(dataStart, dataEnd);
      }

      offset = dataStart + chunkLen;
      // Align to 4-byte boundary if non-standard padding exists
      if (offset % 4 !== 0) {
        offset += 4 - (offset % 4);
      }
    }

    if (!jsonText) {
      throw new Error('Invalid GLB file: missing JSON chunk');
    }
    gltf = JSON.parse(jsonText) as GltfRoot;
  } else {
    const jsonText = new TextDecoder('utf-8').decode(bytes);
    gltf = JSON.parse(jsonText) as GltfRoot;
  }

  return { gltf, binChunk };
}

export function parseGlbForImport(buffer: ArrayBuffer): ParsedGlbImportData {
  const { gltf, binChunk } = readGltfContainer(buffer);
  const buffers: Array<Uint8Array | null> = (gltf.buffers ?? []).map(
    (b, idx) => {
      if (!b.uri && idx === 0 && binChunk) {
        return binChunk;
      }
      if (b.uri && b.uri.startsWith('data:')) {
        return decodeBase64DataUri(b.uri);
      }
      return null;
    },
  );

  const nodes = gltf.nodes ?? [];
  const skins = gltf.skins ?? [];
  // Animation-only exports can carry skins/joints without any renderable mesh.
  const skinnedNode = nodes.find((node) =>
    node.mesh !== undefined && Boolean(gltf.meshes?.[node.mesh]) &&
    node.skin !== undefined && (skins[node.skin]?.joints.length ?? 0) > 0,
  );
  const hasSkinnedMesh = Boolean(skinnedNode);
  const skin = skinnedNode ? skins[skinnedNode.skin!] : skins[0];
  const skeleton = skin?.joints.length
    ? buildSkeletonFromGltfSkin(gltf, buffers, skin)
    : null;

  const animations: ThreeAnimationClipLike[] = [];
  for (let aIdx = 0; aIdx < (gltf.animations?.length ?? 0); aIdx++) {
    const anim = gltf.animations![aIdx];
    const tracks: ThreeKeyframeTrackLike[] = [];
    let maxDuration = 0;

    for (const ch of anim.channels) {
      if (ch.target.node === undefined) continue;
      const node = nodes[ch.target.node];
      const boneName = node?.name || `node_${ch.target.node}`;
      const sampler = anim.samplers[ch.sampler];
      if (!sampler) continue;

      let prop: 'position' | 'quaternion' | 'scale' | null = null;
      let itemSize = 3;
      if (ch.target.path === 'translation') {
        prop = 'position';
        itemSize = 3;
      } else if (ch.target.path === 'rotation') {
        prop = 'quaternion';
        itemSize = 4;
      } else if (ch.target.path === 'scale') {
        prop = 'scale';
        itemSize = 3;
      }
      if (!prop) continue;

      const times = readAccessorAsFloat32(gltf, buffers, sampler.input);
      let values = readAccessorAsFloat32(gltf, buffers, sampler.output);
      if (times.length === 0 || values.length === 0) continue;

      // For CUBICSPLINE, glTF stores [inTangent, value, outTangent] per keyframe
      if (
        sampler.interpolation === 'CUBICSPLINE' &&
        values.length >= times.length * itemSize * 3
      ) {
        const extracted = new Float32Array(times.length * itemSize);
        for (let k = 0; k < times.length; k++) {
          const srcBase = (k * 3 + 1) * itemSize;
          const dstBase = k * itemSize;
          for (let c = 0; c < itemSize; c++) {
            extracted[dstBase + c] = values[srcBase + c];
          }
        }
        values = extracted;
      }

      const lastTime = times[times.length - 1];
      if (lastTime > maxDuration) maxDuration = lastTime;

      tracks.push({
        name: `${boneName}.${prop}`,
        times,
        values,
      });
    }

    if (tracks.length > 0) {
      animations.push({
        name: anim.name || `Animation_${aIdx}`,
        duration: maxDuration,
        tracks,
      });
    }
  }

  const accessors = gltf.accessors ?? [];
  const meshSummaries: ParsedGlbMeshSummary[] = [];
  for (let mIdx = 0; mIdx < (gltf.meshes?.length ?? 0); mIdx++) {
    const mesh = gltf.meshes![mIdx];
    let vertices = 0;
    let triangles = 0;
    for (const prim of mesh.primitives ?? []) {
      const posIdx = prim.attributes?.POSITION;
      const posCount =
        posIdx !== undefined ? (accessors[posIdx]?.count ?? 0) : 0;
      vertices += posCount;
      if (prim.indices !== undefined) {
        const idxCount = accessors[prim.indices]?.count ?? 0;
        triangles += Math.floor(idxCount / 3);
      } else {
        triangles += Math.floor(posCount / 3);
      }
    }
    meshSummaries.push({
      name: mesh.name || `Mesh_${mIdx}`,
      vertices,
      triangles,
    });
  }

  const materialNames: string[] = [];
  const seenMats = new Set<string>();
  for (let i = 0; i < (gltf.materials?.length ?? 0); i++) {
    const name = gltf.materials![i]?.name || `Material_${i}`;
    if (!seenMats.has(name)) {
      seenMats.add(name);
      materialNames.push(name);
    }
  }

  const textureNames = (gltf.textures ?? []).map((texture, i) =>
    texture.name || (texture.source != null && gltf.images?.[texture.source]?.name) || `Texture ${i}`);
  return { hasSkinnedMesh, skeleton, animations, meshSummaries, materialNames, textureNames };
}
