/**
 * Pure TypeScript, zero-external-dependency `.danim` -> glTF 2.0 `.glb` exporter.
 * Works identically in browser and Node (Vite SSR).
 *
 * Strategy:
 * - Parses the input base model `.glb` (12-byte GLB v2 header + JSON/BIN chunks),
 *   preserving every existing mesh, skin, material, image, bufferView, and accessor
 *   byte-intact.
 * - Matches `doc.boneNames` to glTF node indices, preferring nodes referenced in
 *   `skins[].joints` when duplicate node names exist.
 * - Appends new 4-byte-aligned Float32 animation payloads (shared timestamp inputs +
 *   translation/rotation/scale outputs) to the end of `buffers[0]` (creating a BIN
 *   chunk if the base GLB had none).
 * - Handles Root Motion reconstruction cleanly as the exact inverse of
 *   `DanimThreeBaker.ts` and `AnimClip.ts` (see Root Motion notes below).
 */

import { decomposeMat4Rotation } from './AnimMath';
import {
  DanimAsset,
  DanimBufferSlice,
  DanimChannelDef,
  decodeDanim,
  getDanimFloat32Slice,
} from './DanimFormat';

const GLB_MAGIC = 0x46546c67; // "glTF" little-endian
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // "JSON" little-endian
const CHUNK_BIN = 0x004e4942; // "BIN\0" little-endian

const COMP_UNSIGNED_SHORT = 5123;
const COMP_FLOAT = 5126;
const TARGET_ARRAY_BUFFER = 34962;

interface GltfScene {
  name?: string;
  nodes?: number[];
  [key: string]: unknown;
}

interface GltfMeshPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  [key: string]: unknown;
}

interface GltfMesh {
  name?: string;
  primitives: GltfMeshPrimitive[];
  [key: string]: unknown;
}

interface GltfBuffer {
  uri?: string;
  byteLength: number;
  [key: string]: unknown;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  [key: string]: unknown;
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
  [key: string]: unknown;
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
  [key: string]: unknown;
}

interface GltfSkin {
  name?: string;
  joints: number[];
  skeleton?: number;
  inverseBindMatrices?: number;
  [key: string]: unknown;
}

interface GltfAnimationSampler {
  input: number;
  output: number;
  interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
  [key: string]: unknown;
}

interface GltfAnimationChannel {
  sampler: number;
  target: {
    node?: number;
    path: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface GltfAnimation {
  name?: string;
  samplers: GltfAnimationSampler[];
  channels: GltfAnimationChannel[];
  [key: string]: unknown;
}

interface GltfRoot {
  asset?: {
    version?: string;
    generator?: string;
    [key: string]: unknown;
  };
  scene?: number;
  scenes?: GltfScene[];
  buffers?: GltfBuffer[];
  bufferViews?: GltfBufferView[];
  accessors?: GltfAccessor[];
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  skins?: GltfSkin[];
  animations?: GltfAnimation[];
  [key: string]: unknown;
}

export interface ExportDanimToGlbOptions {
  /** Animation clip name written to `gltf.animations[].name`. Default: `doc.name`. */
  clipName?: string;
  /**
   * Default: `true`.
   * - `true`: reconstructs the full root bone trajectory on `doc.rootBone` using
   *   `doc.rootMotion.posBuffer` / `rotBuffer` (when `doc.rootMotion.enabled` and
   *   buffers are present), falling back to the root bone's `tracks[]` channels.
   * - `false`: strips root motion from `doc.rootBone` by omitting its `translation`
   *   and `rotation` animation channels so the root stays locked at model bind pose
   *   (matching `AnimClip.ts` / `crates/dojo-anim/src/pose.rs` in-place extraction).
   */
  includeRootMotion?: boolean;
  /** Default: `true`. Replaces existing `gltf.animations` with the exported clip. */
  stripExistingAnimations?: boolean;
  /**
   * Default: `true`.
   * - `true`: embeds the animation onto the full base model GLB (keeping all
   *   meshes, materials, textures, and images byte-intact).
   * - `false`: exports a lightweight skeleton-only (animation-only) GLB by
   *   stripping original meshes, materials, textures, and images, preserving only
   *   the skeleton hierarchy, `skin` + `inverseBindMatrices`, and a tiny glTF 2.0
   *   placeholder skinned triangle so Blender 4.5+ imports a true `Armature` +
   *   `Action` (instead of plain `Empty` objects).
   */
  includeMesh?: boolean;
}

export interface ExportDanimToGlbReport {
  clipName: string;
  duration: number;
  frameCount: number;
  sampleRate: number;
  totalDanimBones: number;
  matchedBones: number;
  unmatchedBones: string[];
  channelCount: number;
  rootMotionStitched: boolean;
  includeMesh: boolean;
  byteLength: number;
}

export interface ExportDanimToGlbResult {
  glb: Uint8Array;
  report: ExportDanimToGlbReport;
}

interface ParsedGlbStrict {
  gltf: GltfRoot;
  binChunk: Uint8Array | null;
}

function toUint8Array(input: ArrayBuffer | Uint8Array, label: string): Uint8Array {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  throw new Error(`Invalid ${label}: expected ArrayBuffer or Uint8Array`);
}

function normalizeDanimInput(input: DanimAsset | ArrayBuffer | Uint8Array): DanimAsset {
  if (input instanceof ArrayBuffer || input instanceof Uint8Array) {
    return decodeDanim(input);
  }
  if (
    input &&
    typeof input === 'object' &&
    'doc' in input &&
    'binary' in input &&
    input.doc &&
    input.binary instanceof Uint8Array
  ) {
    // Ensure 4-byte alignment so Float32Array views over `binary` never throw RangeError
    if (input.binary.byteOffset % 4 !== 0) {
      const aligned = new Uint8Array(input.binary.byteLength);
      aligned.set(input.binary);
      return { doc: input.doc, binary: aligned };
    }
    return input;
  }
  throw new Error(
    'Invalid .danim input: expected DanimAsset, ArrayBuffer, or Uint8Array',
  );
}

/**
 * Strictly validates and parses a binary glTF 2.0 (`.glb`) container.
 * Rejects plain JSON `.gltf` or corrupted buffers with a clear error.
 */
function parseStrictGlb(input: ArrayBuffer | Uint8Array): ParsedGlbStrict {
  const bytes = toUint8Array(input, 'model GLB input');
  if (bytes.byteLength < 12) {
    throw new Error(
      `Invalid GLB file: input is too small (${bytes.byteLength} bytes, minimum 12-byte header)`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error(
      `Invalid GLB file: bad magic 0x${magic.toString(16).padStart(8, '0')} (expected 0x46546c67 "glTF")`,
    );
  }

  const version = view.getUint32(4, true);
  if (version !== GLB_VERSION) {
    throw new Error(
      `Unsupported GLB version: ${version} (expected glTF 2.0 binary container)`,
    );
  }

  const declaredLength = view.getUint32(8, true);
  if (declaredLength < 12 || declaredLength > bytes.byteLength) {
    throw new Error(
      `Corrupted GLB file: header length ${declaredLength} exceeds actual byte length ${bytes.byteLength}`,
    );
  }

  let offset = 12;
  let jsonChunkBytes: Uint8Array | null = null;
  let binChunk: Uint8Array | null = null;
  let chunkIndex = 0;

  while (offset < declaredLength) {
    if (offset + 8 > declaredLength) {
      throw new Error(
        `Corrupted GLB file: truncated chunk header at byte offset ${offset}`,
      );
    }
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd > declaredLength) {
      throw new Error(
        `Corrupted GLB file: chunk #${chunkIndex} length (${chunkLen}) exceeds declared file length (${declaredLength})`,
      );
    }

    if (chunkIndex === 0) {
      if (chunkType !== CHUNK_JSON) {
        throw new Error(
          `Invalid GLB file: first chunk must be JSON (0x4e4f534a), got 0x${chunkType.toString(16)}`,
        );
      }
      jsonChunkBytes = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === CHUNK_BIN && binChunk === null) {
      binChunk = bytes.subarray(dataStart, dataEnd);
    }

    offset = dataEnd;
    chunkIndex++;
  }

  if (!jsonChunkBytes || jsonChunkBytes.byteLength === 0) {
    throw new Error('Invalid GLB file: missing JSON chunk');
  }

  let parsed: unknown;
  try {
    const jsonText = new TextDecoder('utf-8').decode(jsonChunkBytes);
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(
      `Invalid GLB file: failed to parse JSON chunk (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid GLB file: JSON root must be an object');
  }

  return { gltf: parsed as GltfRoot, binChunk };
}

function readValidatedFloat32Slice(
  binary: Uint8Array,
  byteOffset: number,
  floatCount: number,
  context: string,
): Float32Array {
  if (
    !Number.isInteger(byteOffset) ||
    byteOffset < 0 ||
    byteOffset % 4 !== 0
  ) {
    throw new Error(
      `Invalid .danim binary offset for ${context}: ${byteOffset} (must be non-negative and 4-byte aligned)`,
    );
  }
  if (!Number.isInteger(floatCount) || floatCount < 0) {
    throw new Error(
      `Invalid .danim float count for ${context}: ${floatCount}`,
    );
  }
  const byteEnd = byteOffset + floatCount * 4;
  if (byteEnd > binary.byteLength) {
    throw new Error(
      `Corrupted .danim binary chunk for ${context}: requested bytes [${byteOffset}, ${byteEnd}) exceed binary length ${binary.byteLength}`,
    );
  }
  return getDanimFloat32Slice(binary, byteOffset, floatCount);
}

/**
 * glTF 2.0 forbids animation channels targeting a node that defines `matrix`.
 * If a targeted node uses `matrix`, decompose it into TRS and remove `matrix`.
 */
function ensureNodeUsesTrs(node: GltfNode): void {
  if (!node.matrix || node.matrix.length !== 16) return;
  const m = node.matrix;
  const sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[4] * (m[1] * m[10] - m[2] * m[9]) +
    m[8] * (m[1] * m[6] - m[2] * m[5]);
  const q = { x: 0, y: 0, z: 0, w: 1 };
  decomposeMat4Rotation(m, 0, q);
  const qLen = Math.hypot(q.x, q.y, q.z, q.w);
  if (qLen > 1e-6 && Number.isFinite(qLen)) {
    q.x /= qLen;
    q.y /= qLen;
    q.z /= qLen;
    q.w /= qLen;
  } else {
    q.x = 0;
    q.y = 0;
    q.z = 0;
    q.w = 1;
  }
  node.translation = [
    Number.isFinite(m[12]) ? m[12] : 0,
    Number.isFinite(m[13]) ? m[13] : 0,
    Number.isFinite(m[14]) ? m[14] : 0,
  ];
  node.rotation = [q.x, q.y, q.z, q.w];
  node.scale = [
    Number.isFinite(sx) ? (det < 0 ? -sx : sx) : 1,
    Number.isFinite(sy) ? sy : 1,
    Number.isFinite(sz) ? sz : 1,
  ];
  delete node.matrix;
}

function sanitizeVec3Sample(
  src: ArrayLike<number>,
  srcBase: number,
  out: Float32Array,
  dstBase: number,
  fallback: number,
): void {
  const x = src[srcBase];
  const y = src[srcBase + 1];
  const z = src[srcBase + 2];
  out[dstBase] = Number.isFinite(x) ? x : fallback;
  out[dstBase + 1] = Number.isFinite(y) ? y : fallback;
  out[dstBase + 2] = Number.isFinite(z) ? z : fallback;
}

/**
 * Normalizes a quaternion `(x, y, z, w)` into `out[dstBase..dstBase+3]`,
 * guarding against zero-length / non-finite quaternions (falling back to identity)
 * and enforcing shortest-path hemisphere continuity against the previous keyframe.
 */
function normalizeQuatSample(
  x: number,
  y: number,
  z: number,
  w: number,
  out: Float32Array,
  dstBase: number,
  alignWithPrev: boolean,
): void {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  let nw = 1;

  if (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    Number.isFinite(w)
  ) {
    const lenSq = x * x + y * y + z * z + w * w;
    if (lenSq > 1e-12 && Number.isFinite(lenSq)) {
      const inv = 1 / Math.sqrt(lenSq);
      nx = x * inv;
      ny = y * inv;
      nz = z * inv;
      nw = w * inv;
    }
  }

  if (alignWithPrev && dstBase >= 4) {
    const dot =
      out[dstBase - 4] * nx +
      out[dstBase - 3] * ny +
      out[dstBase - 2] * nz +
      out[dstBase - 1] * nw;
    if (dot < 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
      nw = -nw;
    }
  }

  out[dstBase] = nx;
  out[dstBase + 1] = ny;
  out[dstBase + 2] = nz;
  out[dstBase + 3] = nw;
}

function buildSanitizedVec3Buffer(
  src: Float32Array,
  keyCount: number,
  fallback: number,
): Float32Array {
  const out = new Float32Array(keyCount * 3);
  for (let i = 0; i < keyCount; i++) {
    sanitizeVec3Sample(src, i * 3, out, i * 3, fallback);
  }
  return out;
}

function buildNormalizedQuatBuffer(
  src: Float32Array,
  keyCount: number,
): Float32Array {
  const out = new Float32Array(keyCount * 4);
  for (let i = 0; i < keyCount; i++) {
    const base = i * 4;
    normalizeQuatSample(
      src[base],
      src[base + 1],
      src[base + 2],
      src[base + 3],
      out,
      base,
      i > 0,
    );
  }
  return out;
}

function buildConstantVec3Buffer(
  value: number[],
  keyCount: number,
  fallback: number,
): Float32Array {
  const out = new Float32Array(keyCount * 3);
  for (let i = 0; i < keyCount; i++) {
    sanitizeVec3Sample(value, 0, out, i * 3, fallback);
  }
  return out;
}

function buildConstantQuatBuffer(
  value: number[],
  keyCount: number,
): Float32Array {
  const out = new Float32Array(keyCount * 4);
  for (let i = 0; i < keyCount; i++) {
    normalizeQuatSample(
      value[0] ?? 0,
      value[1] ?? 0,
      value[2] ?? 0,
      value[3] ?? 1,
      out,
      i * 4,
      false,
    );
  }
  return out;
}

function copySkeletonNode(
  srcNode: GltfNode,
  keptOldNodes: Set<number>,
  oldToNew: Map<number, number>,
): GltfNode {
  const dst: GltfNode = {};
  if (srcNode.name !== undefined) dst.name = srcNode.name;
  if (srcNode.translation !== undefined) {
    dst.translation = [
      srcNode.translation[0],
      srcNode.translation[1],
      srcNode.translation[2],
    ];
  }
  if (srcNode.rotation !== undefined) {
    dst.rotation = [
      srcNode.rotation[0],
      srcNode.rotation[1],
      srcNode.rotation[2],
      srcNode.rotation[3],
    ];
  }
  if (srcNode.scale !== undefined) {
    dst.scale = [srcNode.scale[0], srcNode.scale[1], srcNode.scale[2]];
  }
  if (srcNode.matrix !== undefined) {
    dst.matrix = srcNode.matrix.slice();
  }
  if (srcNode.children && srcNode.children.length > 0) {
    const remappedChildren: number[] = [];
    for (const oldChild of srcNode.children) {
      if (keptOldNodes.has(oldChild)) {
        const mapped = oldToNew.get(oldChild);
        if (mapped !== undefined) {
          remappedChildren.push(mapped);
        }
      }
    }
    if (remappedChildren.length > 0) {
      dst.children = remappedChildren;
    }
  }
  return dst;
}

/**
 * Extracts tightly-packed `MAT4` float32 bytes (64 bytes per joint) for a skin's
 * `inverseBindMatrices` accessor from the source GLB's BIN chunk.
 */
function extractInverseBindMatricesBytes(
  srcGltf: GltfRoot,
  srcBin: Uint8Array | null,
  accessorIdx: number,
  expectedMinCount: number,
): { bytes: Uint8Array; count: number } | null {
  const acc = srcGltf.accessors?.[accessorIdx];
  if (
    !acc ||
    acc.type !== 'MAT4' ||
    acc.componentType !== COMP_FLOAT ||
    acc.count < expectedMinCount ||
    acc.bufferView === undefined
  ) {
    return null;
  }
  const bv = srcGltf.bufferViews?.[acc.bufferView];
  if (!bv || bv.buffer !== 0 || !srcBin) {
    return null;
  }
  const bufDef = srcGltf.buffers?.[bv.buffer];
  if (bufDef?.uri !== undefined) {
    return null;
  }

  const matByteSize = 64; // 16 * 4 bytes (MAT4 FLOAT)
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : matByteSize;
  if (stride < matByteSize) {
    return null;
  }
  const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const totalRequiredEnd =
    acc.count === 0 ? baseOffset : baseOffset + (acc.count - 1) * stride + matByteSize;
  if (baseOffset < 0 || totalRequiredEnd > srcBin.byteLength) {
    return null;
  }

  const out = new Uint8Array(acc.count * matByteSize);
  if (stride === matByteSize) {
    out.set(srcBin.subarray(baseOffset, baseOffset + out.byteLength), 0);
  } else {
    for (let i = 0; i < acc.count; i++) {
      const srcOff = baseOffset + i * stride;
      out.set(srcBin.subarray(srcOff, srcOff + matByteSize), i * matByteSize);
    }
  }
  return { bytes: out, count: acc.count };
}

/**
 * Rebuilds a minimal, self-contained skeleton-only glTF 2.0 base from a full model
 * GLB (`includeMesh: false`), stripping all original mesh geometry, materials,
 * textures, images, and unused buffers.
 *
 * Preserves:
 * - Primary `skin` (remapped `joints`, optional `skeleton`, copied `inverseBindMatrices`)
 * - Full skeleton node hierarchy (`joints` + `skin.skeleton` + any matched `.danim`
 *   bone nodes + their ancestor chain up to scene root, with original names and local TRS)
 * - A tiny glTF-2.0-compliant placeholder skinned triangle (3 vertices, `POSITION` +
 *   `JOINTS_0` + `WEIGHTS_0` = 108 bytes, no material/textures) referenced alongside
 *   `skin: 0` so glTF 2.0 validation and Blender 4.5+ import a real `Armature` +
 *   `PoseBones` + `Action` instead of plain `Empty` objects.
 */
function buildSkeletonOnlyBase(
  srcGltf: GltfRoot,
  srcBin: Uint8Array | null,
  danimBoneNames: ReadonlyArray<string>,
): ParsedGlbStrict {
  const srcNodes = srcGltf.nodes ?? [];
  const srcSkins = srcGltf.skins ?? [];

  // Select primary skin (matching GlbPureParser: prefer skin attached to a node with joints).
  let primarySkinIdx = -1;
  let origSkinnedNodeIdx = -1;
  for (let i = 0; i < srcNodes.length; i++) {
    const sIdx = srcNodes[i]?.skin;
    if (sIdx !== undefined && (srcSkins[sIdx]?.joints.length ?? 0) > 0) {
      primarySkinIdx = sIdx;
      origSkinnedNodeIdx = i;
      break;
    }
  }
  if (primarySkinIdx < 0) {
    primarySkinIdx = srcSkins.findIndex((s) => (s?.joints.length ?? 0) > 0);
  }
  const primarySkin = primarySkinIdx >= 0 ? srcSkins[primarySkinIdx] : undefined;

  const newGltf: GltfRoot = {
    asset: {
      version: '2.0',
      generator: 'Dojo DanimGlbExporter',
    },
  };

  // Fallback for skinless base GLBs: keep clean node hierarchy only (no mesh/materials/bin).
  if (!primarySkin) {
    const allIndices = new Set<number>();
    const oldToNew = new Map<number, number>();
    for (let i = 0; i < srcNodes.length; i++) {
      allIndices.add(i);
      oldToNew.set(i, i);
    }
    const newNodes = srcNodes.map((n) => copySkeletonNode(n, allIndices, oldToNew));
    if (newNodes.length > 0) {
      newGltf.nodes = newNodes;
      const defaultSceneIdx = srcGltf.scene ?? 0;
      const srcRoots = srcGltf.scenes?.[defaultSceneIdx]?.nodes ?? [];
      const validRoots = srcRoots.filter((r) => oldToNew.has(r));
      if (validRoots.length > 0) {
        newGltf.scene = 0;
        newGltf.scenes = [{ nodes: validRoots }];
      }
    }
    return { gltf: newGltf, binChunk: null };
  }

  // Build child -> parent map from source nodes.
  const parentByChild = new Map<number, number>();
  for (let i = 0; i < srcNodes.length; i++) {
    const children = srcNodes[i]?.children;
    if (!children) continue;
    for (const child of children) {
      if (child >= 0 && child < srcNodes.length && !parentByChild.has(child)) {
        parentByChild.set(child, i);
      }
    }
  }

  const keptOldNodes = new Set<number>();
  const addWithAncestors = (startIdx: number): void => {
    let cur: number | undefined = startIdx;
    while (cur !== undefined && cur >= 0 && cur < srcNodes.length && !keptOldNodes.has(cur)) {
      keptOldNodes.add(cur);
      cur = parentByChild.get(cur);
    }
  };

  const primaryJointSet = new Set<number>();
  for (const jointIdx of primarySkin.joints) {
    if (jointIdx >= 0 && jointIdx < srcNodes.length) {
      primaryJointSet.add(jointIdx);
      addWithAncestors(jointIdx);
    }
  }
  if (
    primarySkin.skeleton !== undefined &&
    primarySkin.skeleton >= 0 &&
    primarySkin.skeleton < srcNodes.length
  ) {
    addWithAncestors(primarySkin.skeleton);
  }

  // Also retain any non-joint nodes matching `.danim` boneNames (and their ancestors)
  // so bone matching parity with `includeMesh: true` is preserved.
  if (danimBoneNames.length > 0) {
    const boneNameSet = new Set(danimBoneNames);
    const coveredNames = new Set<string>();
    for (const idx of keptOldNodes) {
      const n = srcNodes[idx]?.name;
      if (n) coveredNames.add(n);
    }
    for (let i = 0; i < srcNodes.length; i++) {
      const n = srcNodes[i]?.name;
      if (n && boneNameSet.has(n) && !coveredNames.has(n)) {
        addWithAncestors(i);
        coveredNames.add(n);
      }
    }
  }

  const keptOrdered = Array.from(keptOldNodes).sort((a, b) => a - b);
  const oldToNew = new Map<number, number>();
  for (let i = 0; i < keptOrdered.length; i++) {
    oldToNew.set(keptOrdered[i], i);
  }

  const newNodes: GltfNode[] = keptOrdered.map((oldIdx) =>
    copySkeletonNode(srcNodes[oldIdx], keptOldNodes, oldToNew),
  );

  // Build new binary chunk containing only:
  // 1) tiny placeholder triangle (POSITION + JOINTS_0 + WEIGHTS_0 = 108 bytes)
  // 2) copied inverseBindMatrices for primarySkin (if present in source GLB)
  const binParts: Uint8Array[] = [];
  const bufferViews: GltfBufferView[] = [];
  const accessors: GltfAccessor[] = [];
  let binCursor = 0;

  const pushBinAccessor = (
    bytes: Uint8Array,
    componentType: number,
    count: number,
    type: 'VEC3' | 'VEC4' | 'MAT4',
    opts?: { target?: number; min?: number[]; max?: number[] },
  ): number => {
    const byteOffset = binCursor;
    const byteLength = bytes.byteLength;
    const paddedLen = (byteLength + 3) & ~3;
    if (paddedLen === byteLength) {
      binParts.push(bytes);
    } else {
      const padded = new Uint8Array(paddedLen);
      padded.set(bytes, 0);
      binParts.push(padded);
    }
    binCursor += paddedLen;

    const bv: GltfBufferView = {
      buffer: 0,
      byteOffset,
      byteLength,
    };
    if (opts?.target !== undefined) {
      bv.target = opts.target;
    }
    const bvIdx = bufferViews.length;
    bufferViews.push(bv);

    const acc: GltfAccessor = {
      bufferView: bvIdx,
      componentType,
      count,
      type,
    };
    if (opts?.min) acc.min = opts.min;
    if (opts?.max) acc.max = opts.max;
    const accIdx = accessors.length;
    accessors.push(acc);
    return accIdx;
  };

  // Minimal non-degenerate 0.1 mm triangle at origin bound 100% to joint 0.
  const posData = new Float32Array([0, 0, 0, 1e-4, 0, 0, 0, 1e-4, 0]);
  const posAccIdx = pushBinAccessor(
    new Uint8Array(posData.buffer, posData.byteOffset, posData.byteLength),
    COMP_FLOAT,
    3,
    'VEC3',
    {
      target: TARGET_ARRAY_BUFFER,
      min: [0, 0, 0],
      max: [posData[3], posData[7], 0],
    },
  );

  const jointsData = new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const jointsAccIdx = pushBinAccessor(
    new Uint8Array(jointsData.buffer, jointsData.byteOffset, jointsData.byteLength),
    COMP_UNSIGNED_SHORT,
    3,
    'VEC4',
    { target: TARGET_ARRAY_BUFFER },
  );

  const weightsData = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const weightsAccIdx = pushBinAccessor(
    new Uint8Array(weightsData.buffer, weightsData.byteOffset, weightsData.byteLength),
    COMP_FLOAT,
    3,
    'VEC4',
    { target: TARGET_ARRAY_BUFFER },
  );

  let ibmAccIdx: number | undefined;
  if (primarySkin.inverseBindMatrices !== undefined) {
    const ibm = extractInverseBindMatricesBytes(
      srcGltf,
      srcBin,
      primarySkin.inverseBindMatrices,
      primarySkin.joints.length,
    );
    if (ibm) {
      ibmAccIdx = pushBinAccessor(ibm.bytes, COMP_FLOAT, ibm.count, 'MAT4');
    }
  }

  const remappedJoints: number[] = [];
  for (const oldJ of primarySkin.joints) {
    const mapped = oldToNew.get(oldJ);
    if (mapped !== undefined) {
      remappedJoints.push(mapped);
    }
  }

  const newSkin: GltfSkin = {
    joints: remappedJoints,
  };
  if (primarySkin.name !== undefined) {
    newSkin.name = primarySkin.name;
  }
  if (primarySkin.skeleton !== undefined) {
    const mappedSkel = oldToNew.get(primarySkin.skeleton);
    if (mappedSkel !== undefined) {
      newSkin.skeleton = mappedSkel;
    }
  }
  if (ibmAccIdx !== undefined) {
    newSkin.inverseBindMatrices = ibmAccIdx;
  }

  const placeholderMeshName = `${primarySkin.name || 'Armature'}_PlaceholderMesh`;
  const placeholderMesh: GltfMesh = {
    name: placeholderMeshName,
    primitives: [
      {
        attributes: {
          POSITION: posAccIdx,
          JOINTS_0: jointsAccIdx,
          WEIGHTS_0: weightsAccIdx,
        },
        mode: 4, // TRIANGLES
      },
    ],
  };

  // Attach `{ mesh: 0, skin: 0 }` to the original non-joint skinned root node if it was
  // preserved (exact match for UE GLTFExporter models); otherwise add a dedicated scene node.
  let dedicatedMeshNodeIdx: number | undefined;
  if (
    origSkinnedNodeIdx >= 0 &&
    oldToNew.has(origSkinnedNodeIdx) &&
    !primaryJointSet.has(origSkinnedNodeIdx)
  ) {
    const targetNode = newNodes[oldToNew.get(origSkinnedNodeIdx)!];
    targetNode.mesh = 0;
    targetNode.skin = 0;
  } else {
    dedicatedMeshNodeIdx = newNodes.length;
    newNodes.push({
      name: placeholderMeshName,
      mesh: 0,
      skin: 0,
    });
  }

  // Assemble clean scene root list (preserving source scene root order).
  const sceneRootNodes: number[] = [];
  const addedSceneRoots = new Set<number>();
  const addSceneRoot = (newIdx: number): void => {
    if (!addedSceneRoots.has(newIdx)) {
      addedSceneRoots.add(newIdx);
      sceneRootNodes.push(newIdx);
    }
  };

  const defaultSceneIdx = srcGltf.scene ?? 0;
  for (const oldRoot of srcGltf.scenes?.[defaultSceneIdx]?.nodes ?? []) {
    if (!keptOldNodes.has(oldRoot)) continue;
    const parent = parentByChild.get(oldRoot);
    if (parent !== undefined && keptOldNodes.has(parent)) continue;
    const mapped = oldToNew.get(oldRoot);
    if (mapped !== undefined) addSceneRoot(mapped);
  }
  for (const oldIdx of keptOrdered) {
    const parent = parentByChild.get(oldIdx);
    if (parent !== undefined && keptOldNodes.has(parent)) continue;
    const mapped = oldToNew.get(oldIdx);
    if (mapped !== undefined) addSceneRoot(mapped);
  }
  if (dedicatedMeshNodeIdx !== undefined) {
    addSceneRoot(dedicatedMeshNodeIdx);
  }

  const newBin = new Uint8Array(binCursor);
  let writeOff = 0;
  for (const part of binParts) {
    newBin.set(part, writeOff);
    writeOff += part.byteLength;
  }

  newGltf.scene = 0;
  newGltf.scenes = [
    sceneRootNodes.length > 0 ? { nodes: sceneRootNodes } : {},
  ];
  newGltf.nodes = newNodes;
  newGltf.meshes = [placeholderMesh];
  newGltf.skins = [newSkin];
  newGltf.buffers = [{ byteLength: binCursor }];
  newGltf.bufferViews = bufferViews;
  newGltf.accessors = accessors;

  return { gltf: newGltf, binChunk: newBin };
}

/**
 * Exports a `.danim` animation asset onto a base skeletal model `.glb`, producing
 * a self-contained glTF 2.0 `.glb` binary ready for Blender 4.5+, UE, Three.js,
 * or round-trip re-baking via `GlbPureParser` + `DanimThreeBaker`.
 *
 * ### Root Motion Stitching Formula & Invariants
 *
 * In `.danim` (see `DanimThreeBaker.ts`, `AnimClip.ts`, and `crates/dojo-anim/src/danim.rs`):
 * - `doc.rootMotion.posBuffer` (`f32x3`) and `doc.rootMotion.rotBuffer` (`f32x4`) store
 *   the **absolute local-space transform** of `doc.rootBone` at each sampled frame `f`
 *   (identical to the source root bone trajectory prior to constant folding — they are
 *   NOT incremental deltas and are NOT subtracted from `doc.tracks`).
 * - `doc.rootMotion.axes` (`{ xz, y, yaw }`) is a runtime extraction mask applied only
 *   when computing per-frame `rootMotionDelta`; the stored buffers always preserve full
 *   3D local translation and full unit quaternion rotation.
 * - Runtime root resolution (`AnimClip.ts::sampleRootBoneTransform`,
 *   `crates/dojo-anim/src/danim.rs::sample_root_at_frame_alpha`) follows precedence:
 *     - `T_root(f) = posBuffer(f) ?? rootTrack.pos(f) ?? modelBindPos`
 *     - `R_root(f) = normalize(rotBuffer(f) ?? rootTrack.rot(f) ?? modelBindRot)`
 * - Therefore, the exact mathematical inverse of baking is **precedence replacement**,
 *   never additive composition (adding `posBuffer` to `rootTrack.pos` or multiplying
 *   `rotBuffer` with `rootTrack.rot` would double root motion):
 *   - When `includeRootMotion === true` (default):
 *     - If `doc.rootMotion.enabled` and `posBuffer` exists: emit `T_root(f) = posBuffer(f)`
 *       directly onto `doc.rootBone` (even if `rootTrack.pos` is `constant`, `omit`, or
 *       `rootBone` has no entry in `doc.tracks` / `doc.boneNames`).
 *     - If `doc.rootMotion.enabled` and `rotBuffer` exists: emit
 *       `R_root(f) = normalize(rotBuffer(f))` directly onto `doc.rootBone`.
 *     - Channels without an active root-motion buffer fall back to `rootTrack`.
 *   - When `includeRootMotion === false`:
 *     - Omit `translation` and `rotation` channels on `doc.rootBone` (keeping `scale`
 *       if present), locking the root bone to its model bind pose `(bindPos, bindRot)` —
 *       matching `AnimClip.ts` lines 729-731 and `crates/dojo-anim/src/pose.rs` lines 278-283.
 */
export function exportDanimToGlb(
  danimInput: DanimAsset | ArrayBuffer | Uint8Array,
  modelGlbInput: ArrayBuffer | Uint8Array,
  options?: ExportDanimToGlbOptions,
): ExportDanimToGlbResult {
  const { doc, binary } = normalizeDanimInput(danimInput);
  const parsedModel = parseStrictGlb(modelGlbInput);

  const includeMesh = options?.includeMesh ?? true;
  const includeRootMotion = options?.includeRootMotion ?? true;
  const stripExistingAnimations = options?.stripExistingAnimations ?? true;
  const clipName =
    options?.clipName !== undefined && options.clipName.length > 0
      ? options.clipName
      : doc.name || 'UnnamedClip';

  const { gltf, binChunk } = includeMesh
    ? parsedModel
    : buildSkeletonOnlyBase(parsedModel.gltf, parsedModel.binChunk, doc.boneNames);

  const frameCount = Math.max(1, Math.floor(doc.frameCount || 1));
  const duration =
    Number.isFinite(doc.duration) && doc.duration > 0 ? doc.duration : 0;
  const sampleRate =
    Number.isFinite(doc.sampleRate) && doc.sampleRate > 0 ? doc.sampleRate : 60;

  // Ensure glTF 2.0 root structures exist while keeping all existing entries intact.
  if (!gltf.asset) {
    gltf.asset = { version: '2.0', generator: 'Dojo DanimGlbExporter' };
  }
  if (!gltf.bufferViews) gltf.bufferViews = [];
  if (!gltf.accessors) gltf.accessors = [];

  if (gltf.buffers && gltf.buffers.length > 0 && gltf.buffers[0].uri !== undefined) {
    throw new Error(
      'Invalid GLB buffer[0]: GLB binary chunk requires buffers[0].uri to be undefined',
    );
  }

  const baseBin = binChunk ?? new Uint8Array(0);
  const baseDeclaredLen = Math.max(0, gltf.buffers?.[0]?.byteLength ?? 0);
  const baseRawLen = Math.max(baseBin.byteLength, baseDeclaredLen);
  const appendStart = (baseRawLen + 3) & ~3;

  let byteCursor = appendStart;
  const appendedChunks: Float32Array[] = [];

  const appendFloat32Accessor = (
    data: Float32Array,
    type: 'SCALAR' | 'VEC3' | 'VEC4',
    count: number,
    minMax?: { min: number[]; max: number[] },
  ): number => {
    const byteOffset = byteCursor;
    const byteLength = data.byteLength;
    appendedChunks.push(data);
    byteCursor += byteLength;

    const bufferViewIdx = gltf.bufferViews!.length;
    gltf.bufferViews!.push({
      buffer: 0,
      byteOffset,
      byteLength,
    });

    const accessor: GltfAccessor = {
      bufferView: bufferViewIdx,
      componentType: COMP_FLOAT,
      count,
      type,
    };
    if (minMax) {
      accessor.min = minMax.min;
      accessor.max = minMax.max;
    }

    const accessorIdx = gltf.accessors!.length;
    gltf.accessors!.push(accessor);
    return accessorIdx;
  };

  // Cache shared input timestamp accessors keyed by keyframe count.
  // For duration === 0 or count <= 1, always emit a single strictly valid timestamp [0].
  const timeAccessorCache = new Map<number, number>();
  const getTimeAccessor = (requestedKeyCount: number): { accessorIdx: number; keyCount: number } => {
    const keyCount = duration <= 0 || requestedKeyCount <= 1 ? 1 : requestedKeyCount;
    const cached = timeAccessorCache.get(keyCount);
    if (cached !== undefined) {
      return { accessorIdx: cached, keyCount };
    }

    const times = new Float32Array(keyCount);
    if (keyCount === 1) {
      times[0] = 0;
    } else {
      const denom = keyCount - 1;
      for (let f = 0; f < keyCount; f++) {
        times[f] = (f / denom) * duration;
      }
      times[0] = 0;
      times[keyCount - 1] = duration;
    }

    const accessorIdx = appendFloat32Accessor(times, 'SCALAR', keyCount, {
      min: [times[0]],
      max: [times[keyCount - 1]],
    });
    timeAccessorCache.set(keyCount, accessorIdx);
    return { accessorIdx, keyCount };
  };

  // Build glTF node name -> index map, preferring nodes listed in skins[].joints.
  const nodes = gltf.nodes ?? [];
  const skinJointSet = new Set<number>();
  for (const skin of gltf.skins ?? []) {
    for (const jointIdx of skin.joints ?? []) {
      skinJointSet.add(jointIdx);
    }
  }

  const nodeIndexByName = new Map<string, number>();
  const nodeIndexByLowerName = new Map<string, number>();

  // Pass 1: skin joints have top priority
  for (let i = 0; i < nodes.length; i++) {
    if (!skinJointSet.has(i)) continue;
    const name = nodes[i]?.name;
    if (!name) continue;
    if (!nodeIndexByName.has(name)) {
      nodeIndexByName.set(name, i);
    }
    const lower = name.toLowerCase();
    if (!nodeIndexByLowerName.has(lower)) {
      nodeIndexByLowerName.set(lower, i);
    }
  }
  // Pass 2: remaining non-skin nodes as fallback
  for (let i = 0; i < nodes.length; i++) {
    if (skinJointSet.has(i)) continue;
    const name = nodes[i]?.name;
    if (!name) continue;
    if (!nodeIndexByName.has(name)) {
      nodeIndexByName.set(name, i);
    }
    const lower = name.toLowerCase();
    if (!nodeIndexByLowerName.has(lower)) {
      nodeIndexByLowerName.set(lower, i);
    }
  }

  // Bone matching diagnostics across doc.boneNames
  let matchedBones = 0;
  const unmatchedBones: string[] = [];
  for (const boneName of doc.boneNames) {
    if (nodeIndexByName.has(boneName)) {
      matchedBones++;
    } else {
      unmatchedBones.push(boneName);
    }
  }

  // Resolve root bone node index: exact `doc.rootBone` match first, then case-insensitive fallback.
  const rootBoneName = doc.rootBone || 'root';
  const rootNodeIndex =
    nodeIndexByName.get(rootBoneName) ??
    nodeIndexByLowerName.get(rootBoneName.toLowerCase()) ??
    nodeIndexByLowerName.get('root');

  const rmPosSlice: DanimBufferSlice | undefined =
    doc.rootMotion.enabled &&
    doc.rootMotion.posBuffer &&
    doc.rootMotion.posBuffer.count > 0
      ? doc.rootMotion.posBuffer
      : undefined;
  const rmRotSlice: DanimBufferSlice | undefined =
    doc.rootMotion.enabled &&
    doc.rootMotion.rotBuffer &&
    doc.rootMotion.rotBuffer.count > 0
      ? doc.rootMotion.rotBuffer
      : undefined;

  const samplers: GltfAnimationSampler[] = [];
  const channels: GltfAnimationChannel[] = [];
  const emittedTargets = new Set<string>();

  const emitChannel = (
    nodeIdx: number,
    path: 'translation' | 'rotation' | 'scale',
    inputAccessorIdx: number,
    outputAccessorIdx: number,
  ): boolean => {
    const key = `${nodeIdx}:${path}`;
    if (emittedTargets.has(key)) return false;
    emittedTargets.add(key);

    ensureNodeUsesTrs(nodes[nodeIdx]);

    const samplerIdx = samplers.length;
    samplers.push({
      input: inputAccessorIdx,
      output: outputAccessorIdx,
      interpolation: 'LINEAR',
    });
    channels.push({
      sampler: samplerIdx,
      target: {
        node: nodeIdx,
        path,
      },
    });
    return true;
  };

  const emitVec3Slice = (
    nodeIdx: number,
    path: 'translation' | 'scale',
    byteOffset: number,
    sliceFrameCount: number,
    context: string,
  ): boolean => {
    if (emittedTargets.has(`${nodeIdx}:${path}`)) return false;
    const { accessorIdx: inputIdx, keyCount } = getTimeAccessor(sliceFrameCount);
    const raw = readValidatedFloat32Slice(
      binary,
      byteOffset,
      sliceFrameCount * 3,
      context,
    );
    const sanitized = buildSanitizedVec3Buffer(
      raw,
      keyCount,
      path === 'scale' ? 1 : 0,
    );
    const outputIdx = appendFloat32Accessor(sanitized, 'VEC3', keyCount);
    return emitChannel(nodeIdx, path, inputIdx, outputIdx);
  };

  const emitQuatSlice = (
    nodeIdx: number,
    byteOffset: number,
    sliceFrameCount: number,
    context: string,
  ): boolean => {
    if (emittedTargets.has(`${nodeIdx}:rotation`)) return false;
    const { accessorIdx: inputIdx, keyCount } = getTimeAccessor(sliceFrameCount);
    const raw = readValidatedFloat32Slice(
      binary,
      byteOffset,
      sliceFrameCount * 4,
      context,
    );
    const normalized = buildNormalizedQuatBuffer(raw, keyCount);
    const outputIdx = appendFloat32Accessor(normalized, 'VEC4', keyCount);
    return emitChannel(nodeIdx, 'rotation', inputIdx, outputIdx);
  };

  const emitTrackChannel = (
    nodeIdx: number,
    boneName: string,
    path: 'translation' | 'rotation' | 'scale',
    def: DanimChannelDef,
  ): void => {
    if (def.mode === 'omit') return;
    if (emittedTargets.has(`${nodeIdx}:${path}`)) return;

    if (def.mode === 'constant') {
      const requestedKeys = duration > 0 ? 2 : 1;
      const { accessorIdx: inputIdx, keyCount } = getTimeAccessor(requestedKeys);
      if (path === 'rotation') {
        const out = buildConstantQuatBuffer(def.value, keyCount);
        const outputIdx = appendFloat32Accessor(out, 'VEC4', keyCount);
        emitChannel(nodeIdx, 'rotation', inputIdx, outputIdx);
      } else {
        const out = buildConstantVec3Buffer(
          def.value,
          keyCount,
          path === 'scale' ? 1 : 0,
        );
        const outputIdx = appendFloat32Accessor(out, 'VEC3', keyCount);
        emitChannel(nodeIdx, path, inputIdx, outputIdx);
      }
      return;
    }

    // mode === 'sampled'
    if (path === 'rotation') {
      if (def.encoding !== 'f32x4') {
        throw new Error(
          `Unsupported rotation encoding "${def.encoding}" on bone "${boneName}" (expected "f32x4")`,
        );
      }
      emitQuatSlice(nodeIdx, def.offset, frameCount, `bone "${boneName}" rotation`);
    } else {
      if (def.encoding !== 'f32x3') {
        throw new Error(
          `Unsupported ${path} encoding "${def.encoding}" on bone "${boneName}" (expected "f32x3")`,
        );
      }
      emitVec3Slice(
        nodeIdx,
        path,
        def.offset,
        frameCount,
        `bone "${boneName}" ${path}`,
      );
    }
  };

  let rootMotionStitched = false;
  let rootPosHandled = false;
  let rootRotHandled = false;

  const emitRootMotionPos = (nodeIdx: number): void => {
    if (!rmPosSlice) return;
    if (rmPosSlice.encoding !== 'f32x3') {
      throw new Error(
        `Unsupported rootMotion.posBuffer encoding "${rmPosSlice.encoding}" (expected "f32x3")`,
      );
    }
    if (
      emitVec3Slice(
        nodeIdx,
        'translation',
        rmPosSlice.offset,
        rmPosSlice.count,
        'rootMotion.posBuffer',
      )
    ) {
      rootMotionStitched = true;
    }
    rootPosHandled = true;
  };

  const emitRootMotionRot = (nodeIdx: number): void => {
    if (!rmRotSlice) return;
    if (rmRotSlice.encoding !== 'f32x4') {
      throw new Error(
        `Unsupported rootMotion.rotBuffer encoding "${rmRotSlice.encoding}" (expected "f32x4")`,
      );
    }
    if (
      emitQuatSlice(
        nodeIdx,
        rmRotSlice.offset,
        rmRotSlice.count,
        'rootMotion.rotBuffer',
      )
    ) {
      rootMotionStitched = true;
    }
    rootRotHandled = true;
  };

  for (const track of doc.tracks) {
    const boneName = doc.boneNames[track.boneIndex];
    if (!boneName) continue;
    const nodeIdx = nodeIndexByName.get(boneName);
    if (nodeIdx === undefined) continue;

    const isRootNode = rootNodeIndex !== undefined && nodeIdx === rootNodeIndex;

    if (isRootNode) {
      if (includeRootMotion) {
        if (rmPosSlice) {
          emitRootMotionPos(nodeIdx);
        } else {
          emitTrackChannel(nodeIdx, boneName, 'translation', track.pos);
        }

        if (rmRotSlice) {
          emitRootMotionRot(nodeIdx);
        } else {
          emitTrackChannel(nodeIdx, boneName, 'rotation', track.rot);
        }
      }
      // When includeRootMotion === false, omit root translation & rotation channels
      // so the root node stays locked at its model bind pose.
      emitTrackChannel(nodeIdx, boneName, 'scale', track.scale);
    } else {
      emitTrackChannel(nodeIdx, boneName, 'translation', track.pos);
      emitTrackChannel(nodeIdx, boneName, 'rotation', track.rot);
      emitTrackChannel(nodeIdx, boneName, 'scale', track.scale);
    }
  }

  // Handle edge case where rootBone track was missing from doc.tracks / doc.boneNames
  // (or had omit/constant) while doc.rootMotion.posBuffer / rotBuffer exist.
  if (includeRootMotion && rootNodeIndex !== undefined) {
    if (rmPosSlice && !rootPosHandled) {
      emitRootMotionPos(rootNodeIndex);
    }
    if (rmRotSlice && !rootRotHandled) {
      emitRootMotionRot(rootNodeIndex);
    }
  }

  // glTF 2.0 JSON Schema requires minItems: 1 on `animations`, `animation.channels`,
  // `animation.samplers`, `bufferViews`, `accessors`, and `buffers` whenever present.
  if (channels.length > 0) {
    const exportedAnimation: GltfAnimation = {
      name: clipName,
      samplers,
      channels,
    };
    if (stripExistingAnimations) {
      gltf.animations = [exportedAnimation];
    } else {
      gltf.animations = [...(gltf.animations ?? []), exportedAnimation];
    }
  } else if (stripExistingAnimations || !gltf.animations?.length) {
    delete gltf.animations;
  }

  // Assemble final BIN buffer (4-byte aligned, preserving base BIN bytes verbatim).
  let finalBin: Uint8Array | null = null;
  if (appendedChunks.length > 0) {
    if (!gltf.buffers || gltf.buffers.length === 0) {
      gltf.buffers = [{ byteLength: byteCursor }];
    } else {
      gltf.buffers[0].byteLength = byteCursor;
    }
    const binPaddedLen = (byteCursor + 3) & ~3;
    finalBin = new Uint8Array(binPaddedLen);
    if (baseBin.byteLength > 0) {
      finalBin.set(baseBin, 0);
    }
    let writeCursor = appendStart;
    for (const chunk of appendedChunks) {
      finalBin.set(
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        writeCursor,
      );
      writeCursor += chunk.byteLength;
    }
  } else if (binChunk !== null && baseBin.byteLength > 0) {
    const binPaddedLen = (baseBin.byteLength + 3) & ~3;
    finalBin = new Uint8Array(binPaddedLen);
    finalBin.set(baseBin, 0);
  }

  if (gltf.bufferViews && gltf.bufferViews.length === 0) {
    delete gltf.bufferViews;
  }
  if (gltf.accessors && gltf.accessors.length === 0) {
    delete gltf.accessors;
  }
  if (gltf.buffers && gltf.buffers.length === 0) {
    delete gltf.buffers;
  }

  // Encode JSON chunk (UTF-8, right-padded with ASCII 0x20 to 4-byte boundary).
  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPaddedLen = (jsonRaw.byteLength + 3) & ~3;

  const totalLength =
    12 + 8 + jsonPaddedLen + (finalBin ? 8 + finalBin.byteLength : 0);

  const glb = new Uint8Array(totalLength);
  const outView = new DataView(glb.buffer);

  // 12-byte GLB v2 Header
  outView.setUint32(0, GLB_MAGIC, true);
  outView.setUint32(4, GLB_VERSION, true);
  outView.setUint32(8, totalLength, true);

  // JSON Chunk Header + Payload
  outView.setUint32(12, jsonPaddedLen, true);
  outView.setUint32(16, CHUNK_JSON, true);
  glb.set(jsonRaw, 20);
  for (let i = jsonRaw.byteLength; i < jsonPaddedLen; i++) {
    glb[20 + i] = 0x20;
  }

  // BIN Chunk Header + Payload
  if (finalBin) {
    const binHeaderOffset = 20 + jsonPaddedLen;
    outView.setUint32(binHeaderOffset, finalBin.byteLength, true);
    outView.setUint32(binHeaderOffset + 4, CHUNK_BIN, true);
    glb.set(finalBin, binHeaderOffset + 8);
  }

  return {
    glb,
    report: {
      clipName,
      duration,
      frameCount,
      sampleRate,
      totalDanimBones: doc.boneNames.length,
      matchedBones,
      unmatchedBones,
      channelCount: channels.length,
      rootMotionStitched,
      includeMesh,
      byteLength: glb.byteLength,
    },
  };
}
