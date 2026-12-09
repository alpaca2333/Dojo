/**
 * One-time seed helper: populates `assets/models` and `assets/animations` from
 * `resource/ue_test` using the exact `.danim` v1 binary specification.
 */
import fs from 'node:fs';
import path from 'node:path';

const DANIM_MAGIC = 0x4d4e4144; // "DANM"
const DANIM_VERSION = 1;

function parseGlb(filePath) {
  const buf = fs.readFileSync(filePath);
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen));
  const binStart = 20 + jsonLen + 8;
  return { buf, json, binStart };
}

function readAccessorFloat32(glb, accIdx) {
  const acc = glb.json.accessors[accIdx];
  const bv = glb.json.bufferViews[acc.bufferView];
  const byteOffset = glb.binStart + (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const compCount = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type];
  const count = acc.count * compCount;
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = glb.buf.readFloatLE(byteOffset + i * 4);
  }
  return out;
}

function findKeyIndex(times, t) {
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

function sampleVec3(times, values, t, out, offset) {
  const n = times.length;
  if (n === 1 || t <= times[0]) {
    out[offset] = values[0];
    out[offset + 1] = values[1];
    out[offset + 2] = values[2];
    return;
  }
  if (t >= times[n - 1]) {
    const l = (n - 1) * 3;
    out[offset] = values[l];
    out[offset + 1] = values[l + 1];
    out[offset + 2] = values[l + 2];
    return;
  }
  const idx = findKeyIndex(times, t);
  const t0 = times[idx];
  const t1 = times[idx + 1];
  const a = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  const i0 = idx * 3;
  const i1 = (idx + 1) * 3;
  out[offset] = values[i0] + (values[i1] - values[i0]) * a;
  out[offset + 1] = values[i0 + 1] + (values[i1 + 1] - values[i0 + 1]) * a;
  out[offset + 2] = values[i0 + 2] + (values[i1 + 2] - values[i0 + 2]) * a;
}

function slerpQuat(q0, q1, a, out, offset) {
  let x0 = q0[0], y0 = q0[1], z0 = q0[2], w0 = q0[3];
  let x1 = q1[0], y1 = q1[1], z1 = q1[2], w1 = q1[3];
  let dot = x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1;
  if (dot < 0) {
    dot = -dot;
    x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
  }
  let s0, s1;
  if (dot > 0.9995) {
    s0 = 1 - a;
    s1 = a;
  } else {
    const theta = Math.acos(Math.min(1, dot));
    const sinTheta = Math.sin(theta);
    s0 = Math.sin((1 - a) * theta) / sinTheta;
    s1 = Math.sin(a * theta) / sinTheta;
  }
  let rx = s0 * x0 + s1 * x1;
  let ry = s0 * y0 + s1 * y1;
  let rz = s0 * z0 + s1 * z1;
  let rw = s0 * w0 + s1 * w1;
  const len = Math.hypot(rx, ry, rz, rw) || 1;
  out[offset] = rx / len;
  out[offset + 1] = ry / len;
  out[offset + 2] = rz / len;
  out[offset + 3] = rw / len;
}

function sampleQuat(times, values, t, out, offset) {
  const n = times.length;
  if (n === 1 || t <= times[0]) {
    const len = Math.hypot(values[0], values[1], values[2], values[3]) || 1;
    out[offset] = values[0] / len;
    out[offset + 1] = values[1] / len;
    out[offset + 2] = values[2] / len;
    out[offset + 3] = values[3] / len;
    return;
  }
  if (t >= times[n - 1]) {
    const l = (n - 1) * 4;
    const len = Math.hypot(values[l], values[l + 1], values[l + 2], values[l + 3]) || 1;
    out[offset] = values[l] / len;
    out[offset + 1] = values[l + 1] / len;
    out[offset + 2] = values[l + 2] / len;
    out[offset + 3] = values[l + 3] / len;
    return;
  }
  const idx = findKeyIndex(times, t);
  const t0 = times[idx];
  const t1 = times[idx + 1];
  const a = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  const i0 = idx * 4;
  const i1 = (idx + 1) * 4;
  slerpQuat(
    [values[i0], values[i0 + 1], values[i0 + 2], values[i0 + 3]],
    [values[i1], values[i1 + 1], values[i1 + 2], values[i1 + 3]],
    a,
    out,
    offset,
  );
}

function isVec3Const(arr, eps = 1e-4) {
  for (let i = 3; i < arr.length; i += 3) {
    if (
      Math.abs(arr[i] - arr[0]) > eps ||
      Math.abs(arr[i + 1] - arr[1]) > eps ||
      Math.abs(arr[i + 2] - arr[2]) > eps
    ) return false;
  }
  return true;
}

function isQuatConst(arr, dotEps = 0.999999) {
  for (let i = 4; i < arr.length; i += 4) {
    const dot = Math.abs(
      arr[i] * arr[0] + arr[i + 1] * arr[1] + arr[i + 2] * arr[2] + arr[i + 3] * arr[3],
    );
    if (dot < dotEps) return false;
  }
  return true;
}

function encodeDanim(doc, binary) {
  const jsonRaw = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonPaddedLen = (jsonRaw.length + 3) & ~3;
  const binPaddedLen = (binary.length + 3) & ~3;
  const out = Buffer.alloc(16 + jsonPaddedLen + binPaddedLen);
  out.writeUInt32LE(DANIM_MAGIC, 0);
  out.writeUInt16LE(DANIM_VERSION, 4);
  out.writeUInt16LE(0, 6);
  out.writeUInt32LE(jsonPaddedLen, 8);
  out.writeUInt32LE(binary.length, 12);
  jsonRaw.copy(out, 16);
  out.fill(0x20, 16 + jsonRaw.length, 16 + jsonPaddedLen);
  binary.copy(out, 16 + jsonPaddedLen);
  return out;
}

function main() {
  const root = process.cwd();
  const modelsDir = path.join(root, 'assets', 'models');
  const animsDir = path.join(root, 'assets', 'animations');
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(animsDir, { recursive: true });

  // 1) Copy SKM_SchoolGirl.glb & generate SKM_SchoolGirl.dmesh.json
  const srcModel = path.join(root, 'resource', 'ue_test', 'SKM_SchoolGirl.glb');
  const dstModel = path.join(modelsDir, 'SKM_SchoolGirl.glb');
  if (fs.existsSync(srcModel)) {
    fs.copyFileSync(srcModel, dstModel);
    const modelMeta = {
      version: 1,
      name: 'SKM_SchoolGirl',
      rootBone: 'root',
      pelvisBone: 'pelvis',
      ik: {
        enabled: true,
        soleHeight: 0.075,
        leftLeg: { upper: 'thigh_l', mid: 'calf_l', end: 'foot_l' },
        rightLeg: { upper: 'thigh_r', mid: 'calf_r', end: 'foot_r' },
      },
      sockets: [
        {
          id: 'sock_weapon_r',
          name: 'weapon_r',
          boneName: 'hand_r',
          position: [0, 0, 0.08],
          rotationEulerDeg: [0, 0, 0],
          scale: [1, 1, 1],
        },
        {
          id: 'sock_fx_chest',
          name: 'fx_chest',
          boneName: 'spine_02',
          position: [0, 0.05, 0.12],
          rotationEulerDeg: [0, 0, 0],
          scale: [1, 1, 1],
        },
      ],
    };
    fs.writeFileSync(
      path.join(modelsDir, 'SKM_SchoolGirl.dmesh.json'),
      JSON.stringify(modelMeta, null, 2) + '\n',
      'utf8',
    );
    console.log('[Seed] Copied SKM_SchoolGirl.glb + generated SKM_SchoolGirl.dmesh.json');
  }

  // 2) Bake SchoolGirl_Run_F_Root.glb -> SchoolGirl_Run_F_Root.danim
  const srcAnim = path.join(root, 'resource', 'ue_test', 'SchoolGirl_Run_F_Root.glb');
  if (fs.existsSync(srcAnim)) {
    const glb = parseGlb(srcAnim);
    const anim = glb.json.animations[0];
    const byBone = new Map();
    let duration = 0;

    for (const ch of anim.channels) {
      const nodeName = glb.json.nodes[ch.target.node]?.name;
      if (!nodeName) continue;
      const sampler = anim.samplers[ch.sampler];
      const times = readAccessorFloat32(glb, sampler.input);
      const values = readAccessorFloat32(glb, sampler.output);
      if (times.length > 0 && times[times.length - 1] > duration) {
        duration = times[times.length - 1];
      }
      let entry = byBone.get(nodeName);
      if (!entry) {
        entry = {};
        byBone.set(nodeName, entry);
      }
      if (ch.target.path === 'translation') entry.pos = { times, values };
      else if (ch.target.path === 'rotation') entry.rot = { times, values };
      else if (ch.target.path === 'scale') entry.scale = { times, values };
    }

    const sampleRate = 60;
    const frameCount = Math.max(2, Math.round(duration * sampleRate) + 1);
    const boneNames = Array.from(byBone.keys());
    const binChunks = [];
    let byteCursor = 0;
    const appendF32 = (arr) => {
      const offset = byteCursor;
      binChunks.push(Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
      byteCursor += arr.byteLength;
      return offset;
    };

    const tracks = [];
    for (let bIdx = 0; bIdx < boneNames.length; bIdx++) {
      const raw = byBone.get(boneNames[bIdx]);
      let posDef = { mode: 'omit' };
      if (raw.pos) {
        const buf = new Float32Array(frameCount * 3);
        for (let f = 0; f < frameCount; f++) {
          sampleVec3(raw.pos.times, raw.pos.values, (f / (frameCount - 1)) * duration, buf, f * 3);
        }
        if (isVec3Const(buf)) {
          posDef = { mode: 'constant', value: [buf[0], buf[1], buf[2]] };
        } else {
          posDef = { mode: 'sampled', offset: appendF32(buf), encoding: 'f32x3' };
        }
      }

      let rotDef = { mode: 'omit' };
      if (raw.rot) {
        const buf = new Float32Array(frameCount * 4);
        for (let f = 0; f < frameCount; f++) {
          sampleQuat(raw.rot.times, raw.rot.values, (f / (frameCount - 1)) * duration, buf, f * 4);
        }
        if (isQuatConst(buf)) {
          rotDef = { mode: 'constant', value: [buf[0], buf[1], buf[2], buf[3]] };
        } else {
          rotDef = { mode: 'sampled', offset: appendF32(buf), encoding: 'f32x4' };
        }
      }

      let scaleDef = { mode: 'omit' };
      if (raw.scale) {
        const buf = new Float32Array(frameCount * 3);
        for (let f = 0; f < frameCount; f++) {
          sampleVec3(raw.scale.times, raw.scale.values, (f / (frameCount - 1)) * duration, buf, f * 3);
        }
        if (isVec3Const(buf)) {
          if (Math.abs(buf[0] - 1) > 1e-4 || Math.abs(buf[1] - 1) > 1e-4 || Math.abs(buf[2] - 1) > 1e-4) {
            scaleDef = { mode: 'constant', value: [buf[0], buf[1], buf[2]] };
          }
        } else {
          scaleDef = { mode: 'sampled', offset: appendF32(buf), encoding: 'f32x3' };
        }
      }

      if (posDef.mode !== 'omit' || rotDef.mode !== 'omit' || scaleDef.mode !== 'omit') {
        tracks.push({ boneIndex: bIdx, pos: posDef, rot: rotDef, scale: scaleDef });
      }
    }

    const binary = Buffer.concat(binChunks);
    const doc = {
      version: DANIM_VERSION,
      name: 'SchoolGirl_Run_F_Root',
      duration,
      sampleRate,
      frameCount,
      loop: true,
      blend: { defaultIn: 0.12, defaultOut: 0.16, curve: 'smoothstep' },
      boneNames,
      rootBone: 'root',
      rootMotion: {
        enabled: false,
        axes: { xz: true, y: false, yaw: true },
        totalDisplacement: [0, 0, 0],
        averageSpeed: 0,
      },
      additive: { mode: 'none', refPose: 'bindPose' },
      tracks,
      curves: [
        {
          id: 'curve_ik_l',
          name: 'FootIK_L',
          color: '#22c55e',
          keys: [
            { id: 'k_1', time: 0.0, value: 0.2, interp: 'linear' },
            { id: 'k_2', time: 0.2, value: 1.0, interp: 'linear' },
            { id: 'k_3', time: 0.42, value: 0.15, interp: 'linear' },
            { id: 'k_4', time: 0.8, value: 0.2, interp: 'linear' },
          ],
        },
      ],
      notifies: [
        {
          id: 'ntf_step_l',
          trackId: 'trk_vfx',
          time: 0.2,
          type: 'PlaySound',
          label: 'Footstep_L',
          triggerMode: 'queued',
          minWeight: 0.15,
          payload: { sound: 'sfx_footstep_concrete_l', volume: 0.85 },
        },
        {
          id: 'ntf_step_r',
          trackId: 'trk_vfx',
          time: 0.6,
          type: 'PlaySound',
          label: 'Footstep_R',
          triggerMode: 'queued',
          minWeight: 0.15,
          payload: { sound: 'sfx_footstep_concrete_r', volume: 0.85 },
        },
      ],
      notifyStates: [
        {
          id: 'ns_sprint_window',
          trackId: 'trk_combat',
          startTime: 0.12,
          duration: 0.26,
          type: 'ComboCancelWindow',
          label: 'DashCancel',
          minWeight: 0.1,
          payload: { cancelInto: ['Dodge', 'Jump', 'Attack_01'] },
        },
      ],
      syncMarkers: [
        { id: 'sm_l', name: 'FootPlant_L', time: 0.2 },
        { id: 'sm_r', name: 'FootPlant_R', time: 0.6 },
      ],
      sections: [
        { id: 'sec_stride_l', name: 'LeftStride', time: 0.0, color: '#2f81f7' },
        { id: 'sec_stride_r', name: 'RightStride', time: 0.4, color: '#ff7a1a' },
      ],
      editor: {
        previewModelPath: 'models/SKM_UEFN_Mannequin.glb',
        tracks: [
          { id: 'trk_combat', label: 'Combat / State', kind: 'notifyState', color: '#ff7a1a' },
          { id: 'trk_vfx', label: 'SFX & VFX', kind: 'notify', color: '#4da3ff' },
          { id: 'trk_events', label: 'Gameplay Events', kind: 'notify', color: '#22c55e' },
        ],
      },
      source: {
        fileName: 'SchoolGirl_Run_F_Root.glb',
        tool: 'Dojo Seed Baker (UE 5.8 GLB)',
        bakedAt: new Date().toISOString(),
      },
    };

    const encoded = encodeDanim(doc, binary);
    const dstAnim = path.join(animsDir, 'SchoolGirl_Run_F_Root.danim');
    fs.writeFileSync(dstAnim, encoded);
    console.log(
      `[Seed] Baked SchoolGirl_Run_F_Root.danim (${(encoded.length / 1024).toFixed(1)} KB vs ${(fs.statSync(srcAnim).size / 1024).toFixed(1)} KB source GLB, ${tracks.length} tracks)`,
    );
  }
}

main();
