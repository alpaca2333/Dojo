import { AnimQuat } from './AnimMath';
import type {
  ThreeAnimationClipLike,
  ThreeKeyframeTrackLike,
} from './AnimClip';
import {
  BakeDanimOptions,
  DANIM_VERSION,
  DanimAsset,
  DanimBufferSlice,
  DanimChannelDef,
  DanimDocument,
  DanimTrackDef,
  createDefaultEditorTracks,
} from './DanimFormat';

function findKeyIndex(times: ArrayLike<number>, t: number): number {
  const n = times.length;
  if (n <= 1 || t <= times[0]) return 0;
  if (t >= times[n - 1]) return n - 2;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= t) {
      if (times[mid + 1] > t) return mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, Math.min(n - 2, lo));
}

function sampleSparseVec3(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  t: number,
  out: Float32Array,
  outIdx: number,
): void {
  const n = times.length;
  if (n === 1 || t <= times[0]) {
    out[outIdx] = values[0];
    out[outIdx + 1] = values[1];
    out[outIdx + 2] = values[2];
    return;
  }
  if (t >= times[n - 1]) {
    const last = (n - 1) * 3;
    out[outIdx] = values[last];
    out[outIdx + 1] = values[last + 1];
    out[outIdx + 2] = values[last + 2];
    return;
  }
  const idx = findKeyIndex(times, t);
  const t0 = times[idx];
  const t1 = times[idx + 1];
  const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  const i0 = idx * 3;
  const i1 = (idx + 1) * 3;
  out[outIdx] = values[i0] + (values[i1] - values[i0]) * alpha;
  out[outIdx + 1] = values[i0 + 1] + (values[i1 + 1] - values[i0 + 1]) * alpha;
  out[outIdx + 2] = values[i0 + 2] + (values[i1 + 2] - values[i0 + 2]) * alpha;
}

const _q0 = new AnimQuat();
const _q1 = new AnimQuat();
const _qOut = new AnimQuat();

function sampleSparseQuat(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  t: number,
  out: Float32Array,
  outIdx: number,
): void {
  const n = times.length;
  if (n === 1 || t <= times[0]) {
    _qOut.set(values[0], values[1], values[2], values[3]).normalize();
  } else if (t >= times[n - 1]) {
    const last = (n - 1) * 4;
    _qOut
      .set(values[last], values[last + 1], values[last + 2], values[last + 3])
      .normalize();
  } else {
    const idx = findKeyIndex(times, t);
    const t0 = times[idx];
    const t1 = times[idx + 1];
    const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    const i0 = idx * 4;
    const i1 = (idx + 1) * 4;
    _q0.set(values[i0], values[i0 + 1], values[i0 + 2], values[i0 + 3]);
    _q1.set(values[i1], values[i1 + 1], values[i1 + 2], values[i1 + 3]);
    if (_q0.dot(_q1) < 0) {
      _q1.set(-_q1.x, -_q1.y, -_q1.z, -_q1.w);
    }
    _qOut.slerpQuaternions(_q0, _q1, alpha).normalize();
  }
  out[outIdx] = _qOut.x;
  out[outIdx + 1] = _qOut.y;
  out[outIdx + 2] = _qOut.z;
  out[outIdx + 3] = _qOut.w;
}

function isVec3Constant(data: Float32Array, eps = 1e-4): boolean {
  if (data.length < 6) return true;
  const x0 = data[0];
  const y0 = data[1];
  const z0 = data[2];
  for (let i = 3; i < data.length; i += 3) {
    if (
      Math.abs(data[i] - x0) > eps ||
      Math.abs(data[i + 1] - y0) > eps ||
      Math.abs(data[i + 2] - z0) > eps
    ) {
      return false;
    }
  }
  return true;
}

function isQuatConstant(data: Float32Array, dotEps = 0.999999): boolean {
  if (data.length < 8) return true;
  const x0 = data[0];
  const y0 = data[1];
  const z0 = data[2];
  const w0 = data[3];
  for (let i = 4; i < data.length; i += 4) {
    const dot = Math.abs(
      data[i] * x0 + data[i + 1] * y0 + data[i + 2] * z0 + data[i + 3] * w0,
    );
    if (dot < dotEps) return false;
  }
  return true;
}

function isVec3Approximately(
  a: number[],
  x: number,
  y: number,
  z: number,
  eps = 1e-4,
): boolean {
  return (
    Math.abs(a[0] - x) <= eps &&
    Math.abs(a[1] - y) <= eps &&
    Math.abs(a[2] - z) <= eps
  );
}

/**
 * Bakes a keyframe animation clip (from pure GLB parser or THREE.AnimationClip)
 * into a uniform-sampled `.danim` asset, stripping redundant constant channels
 * and identity scales. Optionally merges authored notifies / curves / sections
 * from an existing DanimDocument.
 */
export function bakeDanimFromThreeClip(
  threeClip: ThreeAnimationClipLike,
  options?: BakeDanimOptions,
  existingMetaToMerge?: DanimDocument,
): DanimAsset {
  const duration = Math.max(threeClip.duration, 1e-4);
  const sampleRate = options?.sampleRate ?? 60;
  const frameCount = Math.max(2, Math.round(duration * sampleRate) + 1);
  const rootBoneName =
    options?.rootBoneName ?? existingMetaToMerge?.rootBone ?? 'root';

  interface RawBoneTracks {
    pos?: ThreeKeyframeTrackLike;
    rot?: ThreeKeyframeTrackLike;
    scale?: ThreeKeyframeTrackLike;
  }

  const byBone = new Map<string, RawBoneTracks>();
  for (const track of threeClip.tracks) {
    const dotIdx = track.name.lastIndexOf('.');
    if (dotIdx === -1) continue;
    const targetPath = track.name.slice(0, dotIdx);
    const prop = track.name.slice(dotIdx + 1);
    const slashIdx = targetPath.lastIndexOf('/');
    const boneName =
      slashIdx >= 0 ? targetPath.slice(slashIdx + 1) : targetPath;

    let entry = byBone.get(boneName);
    if (!entry) {
      entry = {};
      byBone.set(boneName, entry);
    }
    if (prop === 'position') entry.pos = track;
    else if (prop === 'quaternion') entry.rot = track;
    else if (prop === 'scale') entry.scale = track;
  }

  const boneNames = Array.from(byBone.keys());
  const binChunks: Float32Array[] = [];
  let byteCursor = 0;

  const appendFloat32 = (arr: Float32Array): number => {
    const offset = byteCursor;
    binChunks.push(arr);
    byteCursor += arr.byteLength;
    return offset;
  };

  const tracks: DanimTrackDef[] = [];
  let rootPosFull: Float32Array | null = null;
  let rootRotFull: Float32Array | null = null;

  for (let bIdx = 0; bIdx < boneNames.length; bIdx++) {
    const boneName = boneNames[bIdx];
    const raw = byBone.get(boneName)!;
    const isRoot =
      boneName === rootBoneName || boneName.toLowerCase() === 'root';

    let posDef: DanimChannelDef = { mode: 'omit' };
    if (raw.pos) {
      const buf = new Float32Array(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const t = (f / (frameCount - 1)) * duration;
        sampleSparseVec3(raw.pos.times, raw.pos.values, t, buf, f * 3);
      }
      if (isRoot) rootPosFull = buf;
      if (isVec3Constant(buf)) {
        posDef = { mode: 'constant', value: [buf[0], buf[1], buf[2]] };
      } else {
        const offset = appendFloat32(buf);
        posDef = { mode: 'sampled', offset, encoding: 'f32x3' };
      }
    }

    let rotDef: DanimChannelDef = { mode: 'omit' };
    if (raw.rot) {
      const buf = new Float32Array(frameCount * 4);
      for (let f = 0; f < frameCount; f++) {
        const t = (f / (frameCount - 1)) * duration;
        sampleSparseQuat(raw.rot.times, raw.rot.values, t, buf, f * 4);
      }
      if (isRoot) rootRotFull = buf;
      if (isQuatConstant(buf)) {
        rotDef = {
          mode: 'constant',
          value: [buf[0], buf[1], buf[2], buf[3]],
        };
      } else {
        const offset = appendFloat32(buf);
        rotDef = { mode: 'sampled', offset, encoding: 'f32x4' };
      }
    }

    let scaleDef: DanimChannelDef = { mode: 'omit' };
    if (raw.scale) {
      const buf = new Float32Array(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const t = (f / (frameCount - 1)) * duration;
        sampleSparseVec3(raw.scale.times, raw.scale.values, t, buf, f * 3);
      }
      if (isVec3Constant(buf)) {
        const v = [buf[0], buf[1], buf[2]];
        if (!isVec3Approximately(v, 1, 1, 1)) {
          scaleDef = { mode: 'constant', value: v };
        }
      } else {
        const offset = appendFloat32(buf);
        scaleDef = { mode: 'sampled', offset, encoding: 'f32x3' };
      }
    }

    if (
      posDef.mode !== 'omit' ||
      rotDef.mode !== 'omit' ||
      scaleDef.mode !== 'omit'
    ) {
      tracks.push({
        boneIndex: bIdx,
        pos: posDef,
        rot: rotDef,
        scale: scaleDef,
      });
    }
  }

  // Pre-extract root motion diagnostics & buffers if root moves
  let hasRootDisplacement = false;
  let totalDisp: [number, number, number] = [0, 0, 0];
  let averageSpeed = 0;
  let rmPosBuf: DanimBufferSlice | undefined;
  let rmRotBuf: DanimBufferSlice | undefined;

  if (rootPosFull && rootPosFull.length >= 6) {
    const x0 = rootPosFull[0];
    const y0 = rootPosFull[1];
    const z0 = rootPosFull[2];
    const last = (frameCount - 1) * 3;
    totalDisp = [
      Number((rootPosFull[last] - x0).toFixed(4)),
      Number((rootPosFull[last + 1] - y0).toFixed(4)),
      Number((rootPosFull[last + 2] - z0).toFixed(4)),
    ];

    let maxDistSq = 0;
    for (let i = 3; i < rootPosFull.length; i += 3) {
      const dx = rootPosFull[i] - x0;
      const dy = rootPosFull[i + 1] - y0;
      const dz = rootPosFull[i + 2] - z0;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq > maxDistSq) maxDistSq = dSq;
    }

    if (maxDistSq > 0.0025) {
      hasRootDisplacement = true;
      averageSpeed = Number(
        (
          Math.hypot(totalDisp[0], totalDisp[1], totalDisp[2]) / duration
        ).toFixed(3),
      );
      const offset = appendFloat32(rootPosFull);
      rmPosBuf = { offset, count: frameCount, encoding: 'f32x3' };
    }
  }

  if (rootRotFull && !isQuatConstant(rootRotFull)) {
    hasRootDisplacement = true;
    const offset = appendFloat32(rootRotFull);
    rmRotBuf = { offset, count: frameCount, encoding: 'f32x4' };
  }

  // Merge all binary chunks into a single contiguous 4-byte-aligned Uint8Array
  const binary = new Uint8Array(byteCursor);
  let writeCursor = 0;
  for (const chunk of binChunks) {
    binary.set(
      new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      writeCursor,
    );
    writeCursor += chunk.byteLength;
  }

  const clipName =
    options?.name ??
    existingMetaToMerge?.name ??
    (threeClip.name || 'UnnamedClip');

  const defaultLoop =
    options?.loop ??
    existingMetaToMerge?.loop ??
    !/attack|slash|montage|jump|hit|death/i.test(clipName);

  const clampT = (t: number) => Math.max(0, Math.min(duration, t));

  const doc: DanimDocument = {
    version: DANIM_VERSION,
    name: clipName,
    duration,
    sampleRate,
    frameCount,
    loop: defaultLoop,
    blend: existingMetaToMerge?.blend ?? {
      defaultIn: 0.12,
      defaultOut: 0.18,
      curve: 'smoothstep',
    },
    boneNames,
    rootBone: rootBoneName,
    rootMotion: {
      enabled: existingMetaToMerge?.rootMotion.enabled ?? hasRootDisplacement,
      axes: existingMetaToMerge?.rootMotion.axes ?? {
        xz: true,
        y: false,
        yaw: true,
      },
      totalDisplacement: totalDisp,
      averageSpeed,
      posBuffer: rmPosBuf,
      rotBuffer: rmRotBuf,
    },
    additive: existingMetaToMerge?.additive ?? {
      mode: 'none',
      refPose: 'bindPose',
    },
    tracks,
    curves: existingMetaToMerge
      ? existingMetaToMerge.curves.map((c) => ({
          ...c,
          keys: c.keys.map((k) => ({ ...k, time: clampT(k.time) })),
        }))
      : [],
    notifies: existingMetaToMerge
      ? existingMetaToMerge.notifies.map((n) => ({
          ...n,
          time: clampT(n.time),
        }))
      : [],
    notifyStates: existingMetaToMerge
      ? existingMetaToMerge.notifyStates.map((ns) => {
          const st = clampT(ns.startTime);
          return {
            ...ns,
            startTime: st,
            duration: Math.max(0.01, Math.min(ns.duration, duration - st)),
          };
        })
      : [],
    syncMarkers: existingMetaToMerge
      ? existingMetaToMerge.syncMarkers.map((m) => ({
          ...m,
          time: clampT(m.time),
        }))
      : [],
    sections: existingMetaToMerge
      ? existingMetaToMerge.sections.map((s) => ({
          ...s,
          time: clampT(s.time),
        }))
      : [],
    editor: {
      tracks: existingMetaToMerge?.editor?.tracks?.length
        ? existingMetaToMerge.editor.tracks
        : createDefaultEditorTracks(),
      ...(typeof existingMetaToMerge?.editor?.previewModelPath === 'string'
        ? { previewModelPath: existingMetaToMerge.editor.previewModelPath }
        : {}),
    },
    source: {
      fileName: options?.sourceFileName,
      tool: options?.sourceTool ?? 'Dojo GLB Baker',
      bakedAt: new Date().toISOString(),
    },
  };

  return { doc, binary };
}
