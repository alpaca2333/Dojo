export const DANIM_MAGIC = 0x4d4e4144; // "DANM" little-endian
export const DANIM_VERSION = 1;

export type DanimBlendCurve = 'linear' | 'smoothstep' | 'cubic';
export type DanimAdditiveMode = 'none' | 'local' | 'mesh';
export type DanimAdditiveRefPose = 'bindPose' | 'firstFrame';
export type DanimCurveInterp = 'linear' | 'step';
export type DanimNotifyTriggerMode = 'queued' | 'branchingPoint';

export type DanimChannelDef =
  | { mode: 'omit' }
  | { mode: 'constant'; value: number[] }
  | {
      mode: 'sampled';
      offset: number; // byte offset inside Binary Chunk (4-byte aligned)
      encoding: 'f32x3' | 'f32x4';
    };

export interface DanimTrackDef {
  boneIndex: number; // index into document.boneNames
  pos: DanimChannelDef;
  rot: DanimChannelDef;
  scale: DanimChannelDef;
}

export interface DanimBufferSlice {
  offset: number;
  count: number;
  encoding: 'f32x3' | 'f32x4';
}

export interface DanimRootMotionDef {
  enabled: boolean;
  axes: {
    xz: boolean;
    y: boolean;
    yaw: boolean;
  };
  totalDisplacement: [number, number, number];
  averageSpeed: number;
  posBuffer?: DanimBufferSlice;
  rotBuffer?: DanimBufferSlice;
}

export interface DanimCurveKey {
  id: string;
  time: number;
  value: number;
  interp: DanimCurveInterp;
}

export interface DanimFloatCurve {
  id: string;
  name: string;
  color: string;
  keys: DanimCurveKey[];
}

export interface DanimNotify {
  id: string;
  trackId: string;
  time: number;
  type: string;
  label?: string;
  triggerMode: DanimNotifyTriggerMode;
  minWeight: number;
  payload: Record<string, unknown>;
}

export interface DanimNotifyState {
  id: string;
  trackId: string;
  startTime: number;
  duration: number;
  type: string;
  label?: string;
  minWeight: number;
  payload: Record<string, unknown>;
}

export interface DanimSyncMarker {
  id: string;
  name: string;
  time: number;
}

export interface DanimSection {
  id: string;
  name: string;
  time: number;
  color?: string;
}

export interface DanimEditorTrack {
  id: string;
  label: string;
  kind: 'notify' | 'notifyState';
  color: string;
}

export interface DanimSourceMeta {
  fileName?: string;
  tool?: string;
  bakedAt?: string;
}

export interface DanimDocument {
  version: number;
  name: string;
  duration: number;
  sampleRate: number;
  frameCount: number;
  loop: boolean;
  blend: {
    defaultIn: number;
    defaultOut: number;
    curve: DanimBlendCurve;
  };
  boneNames: string[];
  rootBone: string;
  rootMotion: DanimRootMotionDef;
  additive: {
    mode: DanimAdditiveMode;
    refPose: DanimAdditiveRefPose;
  };
  tracks: DanimTrackDef[];
  curves: DanimFloatCurve[];
  notifies: DanimNotify[];
  notifyStates: DanimNotifyState[];
  syncMarkers: DanimSyncMarker[];
  sections: DanimSection[];
  editor: {
    tracks: DanimEditorTrack[];
    /** Skeletal Mesh path relative to assets/, used for preview. Required on import; optional only for legacy files. */
    previewModelPath?: string;
  };
  source?: DanimSourceMeta;
}

/**
 * In-memory container holding both the editable JSON metadata document and the
 * immutable 4-byte-aligned binary track payload. Editing notifies/curves only
 * re-serializes `doc` while reusing `binary` verbatim (zero resampling loss).
 */
export interface DanimAsset {
  doc: DanimDocument;
  binary: Uint8Array;
}

export interface BakeDanimOptions {
  name?: string;
  sampleRate?: number;
  loop?: boolean;
  rootBoneName?: string;
  sourceFileName?: string;
  sourceTool?: string;
}

export function createDefaultEditorTracks(): DanimEditorTrack[] {
  return [
    { id: 'trk_combat', label: 'Combat / Hitbox', kind: 'notifyState', color: '#ff7a1a' },
    { id: 'trk_vfx', label: 'VFX & SFX', kind: 'notify', color: '#4da3ff' },
    { id: 'trk_events', label: 'Gameplay Events', kind: 'notify', color: '#22c55e' },
  ];
}

export function generateDanimId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
}

export function cloneDanimDocument(doc: DanimDocument): DanimDocument {
  return JSON.parse(JSON.stringify(doc)) as DanimDocument;
}

/**
 * Encodes a DanimDocument + raw Binary Chunk into the `.danim` binary container:
 *   Header (16B): magic "DANM" (u32) | version (u16) | flags (u16) | jsonLen (u32) | binLen (u32)
 *   JSON Chunk:   UTF-8 bytes padded with spaces (0x20) to 4-byte boundary
 *   Binary Chunk: 4-byte aligned raw TypedArray payload
 */
export function encodeDanim(doc: DanimDocument, binary: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const jsonRaw = encoder.encode(JSON.stringify(doc));
  const jsonPaddedLen = (jsonRaw.byteLength + 3) & ~3;
  const binPaddedLen = (binary.byteLength + 3) & ~3;

  const totalLen = 16 + jsonPaddedLen + binPaddedLen;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  view.setUint32(0, DANIM_MAGIC, true);
  view.setUint16(4, DANIM_VERSION, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, jsonPaddedLen, true);
  view.setUint32(12, binary.byteLength, true);

  out.set(jsonRaw, 16);
  for (let i = jsonRaw.byteLength; i < jsonPaddedLen; i++) {
    out[16 + i] = 0x20; // space padding keeps JSON valid
  }

  out.set(binary, 16 + jsonPaddedLen);
  return out;
}

export function decodeDanim(input: ArrayBuffer | Uint8Array): DanimAsset {
  const bytes =
    input instanceof Uint8Array
      ? input
      : new Uint8Array(input);

  if (bytes.byteLength < 16) {
    throw new Error('Invalid .danim file: smaller than 16-byte header');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== DANIM_MAGIC) {
    throw new Error(`Invalid .danim magic: 0x${magic.toString(16)}`);
  }

  const version = view.getUint16(4, true);
  if (version > DANIM_VERSION) {
    throw new Error(`Unsupported .danim version: ${version}`);
  }

  const jsonLen = view.getUint32(8, true);
  const binLen = view.getUint32(12, true);
  const jsonStart = 16;
  const binStart = jsonStart + jsonLen;

  if (binStart + binLen > bytes.byteLength) {
    throw new Error('Corrupted .danim file: chunk lengths exceed file size');
  }

  const decoder = new TextDecoder('utf-8');
  const jsonText = decoder.decode(bytes.subarray(jsonStart, binStart));
  const parsed = JSON.parse(jsonText) as Partial<DanimDocument>;

  // Defensive normalization for forward compatibility
  const doc: DanimDocument = {
    version: parsed.version ?? version,
    name: parsed.name ?? 'UnnamedClip',
    duration: Math.max(parsed.duration ?? 0.1, 1e-4),
    sampleRate: parsed.sampleRate ?? 60,
    frameCount: Math.max(parsed.frameCount ?? 2, 1),
    loop: parsed.loop ?? true,
    blend: parsed.blend ?? { defaultIn: 0.12, defaultOut: 0.18, curve: 'smoothstep' },
    boneNames: parsed.boneNames ?? [],
    rootBone: parsed.rootBone ?? 'root',
    rootMotion: parsed.rootMotion ?? {
      enabled: false,
      axes: { xz: true, y: false, yaw: true },
      totalDisplacement: [0, 0, 0],
      averageSpeed: 0,
    },
    additive: parsed.additive ?? { mode: 'none', refPose: 'bindPose' },
    tracks: parsed.tracks ?? [],
    curves: parsed.curves ?? [],
    notifies: parsed.notifies ?? [],
    notifyStates: parsed.notifyStates ?? [],
    syncMarkers: parsed.syncMarkers ?? [],
    sections: parsed.sections ?? [],
    editor: {
      tracks: parsed.editor?.tracks?.length
        ? parsed.editor.tracks
        : createDefaultEditorTracks(),
      ...(typeof parsed.editor?.previewModelPath === 'string'
        ? { previewModelPath: parsed.editor.previewModelPath }
        : {}),
    },
    source: parsed.source,
  };

  // Copy into a dedicated 4-byte-aligned Uint8Array so Float32Array views never fail alignment
  const binary = new Uint8Array(binLen);
  binary.set(bytes.subarray(binStart, binStart + binLen));

  return { doc, binary };
}

/**
 * Helper to create a Float32Array view over a DanimAsset's binary chunk.
 */
export function getDanimFloat32Slice(
  binary: Uint8Array,
  byteOffset: number,
  floatCount: number,
): Float32Array {
  return new Float32Array(
    binary.buffer,
    binary.byteOffset + byteOffset,
    floatCount,
  );
}
