import * as THREE from 'three';
import { VFX_DEPTH_LAYER } from './MeshLayerRuntime';
import {
  VfxRibbonRuntimeLike,
  registerRibbonLayerFactory,
} from './VfxInstance';
import { VfxRibbonLayerDoc } from './VfxTypes';
import {
  CompiledVfxMaterialHandle,
  VfxTextureResolver,
  createVfxUberMaterial,
} from './VfxUberMaterial';
import {
  ColorEvalOut,
  CompiledColorExpr,
  CompiledScalarExpr,
  CompiledVec3Expr,
  VfxParamValues,
  compileColorExpr,
  compileScalarExpr,
  compileVec3Expr,
  evalColorExpr,
  evalScalarExpr,
  evalVec3Expr,
} from './VfxValueEval';

const DEG2RAD = Math.PI / 180;
const _pos = new THREE.Vector3();
const _rot = new THREE.Vector3();
const _bladeOffset = new THREE.Vector3();
const _bladeEnd = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _mat = new THREE.Matrix4();
const _invWorldMat = new THREE.Matrix4();
const _camLocal = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _p3 = new THREE.Vector3();
const _q0 = new THREE.Vector3();
const _q1 = new THREE.Vector3();
const _q2 = new THREE.Vector3();
const _q3 = new THREE.Vector3();
const _interpA = new THREE.Vector3();
const _interpB = new THREE.Vector3();
const _tangent = new THREE.Vector3();
const _toCam = new THREE.Vector3();
const _side = new THREE.Vector3();
const _norm = new THREE.Vector3();
const _tmpColor: ColorEvalOut = { r: 1, g: 1, b: 1, a: 1 };

function catmullRomInto(
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  p2: THREE.Vector3,
  p3: THREE.Vector3,
  t: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const t2 = t * t;
  const t3 = t2 * t;
  out.x =
    0.5 *
    (2 * p1.x +
      (-p0.x + p2.x) * t +
      (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
      (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
  out.y =
    0.5 *
    (2 * p1.y +
      (-p0.y + p2.y) * t +
      (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
      (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
  out.z =
    0.5 *
    (2 * p1.z +
      (-p0.z + p2.z) * t +
      (2 * p0.z - 5 * p1.z + 4 * p2.z - p3.z) * t2 +
      (-p0.z + 3 * p1.z - 3 * p2.z + p3.z) * t3);
  return out;
}

/**
 * Zero-GC dynamic ribbon / anime weapon-slash trail runtime.
 * Supports single-anchor velocity/camera trails (`trail`) and dual-anchor blade ribbons
 * (`weaponArc`) with Catmull-Rom smoothing and graceful fade-out on stop/interrupt.
 */
export class RibbonLayerRuntime implements VfxRibbonRuntimeLike {
  public readonly id: string;
  public readonly object3d: THREE.Object3D | null = null;
  public readonly usesDepth: boolean = false;

  private readonly headless: boolean;
  private readonly mode: 'trail' | 'weaponArc';
  private readonly maxSamples: number;
  private readonly subdivisions: number;
  private readonly lifetime: number;
  private readonly minVertexDistanceSq: number;
  private readonly uvMode: 'stretch' | 'tile';
  private readonly uvTileLength: number;
  private readonly facing: 'camera' | 'customUp';
  private readonly customUp = new THREE.Vector3(0, 1, 0);
  private readonly bladeAxis = new THREE.Vector3(0, 1, 0);
  private readonly bladeStartOffset: number;
  private readonly bladeLength: number;

  private readonly posExpr: CompiledVec3Expr;
  private readonly rotExpr: CompiledVec3Expr;
  private readonly widthExpr: CompiledScalarExpr;
  private readonly colorExpr: CompiledColorExpr;

  // Ring buffer of world-space sample pairs (start = base/center, end = blade tip)
  private count = 0;
  private readonly ax: Float32Array;
  private readonly ay: Float32Array;
  private readonly az: Float32Array;
  private readonly bx: Float32Array;
  private readonly by: Float32Array;
  private readonly bz: Float32Array;
  private readonly ages: Float32Array;
  private readonly dists: Float32Array;
  private totalDist = 0;

  // Optional external dual-socket world anchors (set by AnimNotifyVfxBridge / VfxWorldRuntime)
  private externalStart: THREE.Vector3 | null = null;
  private externalEnd: THREE.Vector3 | null = null;
  private readonly extStartCopy = new THREE.Vector3();
  private readonly extEndCopy = new THREE.Vector3();

  // Dynamic GPU mesh buffers
  private readonly mesh: THREE.Mesh | null = null;
  private readonly geometry: THREE.BufferGeometry | null = null;
  private readonly matHandle: CompiledVfxMaterialHandle | null = null;
  private readonly posAttr: THREE.BufferAttribute | null = null;
  private readonly normAttr: THREE.BufferAttribute | null = null;
  private readonly uvAttr: THREE.BufferAttribute | null = null;
  private readonly colAttr: THREE.BufferAttribute | null = null;
  private readonly maxSubPoints: number;

  constructor(
    doc: VfxRibbonLayerDoc,
    headless: boolean,
    textureResolver?: VfxTextureResolver,
  ) {
    this.id = doc.id;
    this.headless = headless;
    this.mode = doc.mode === 'weaponArc' ? 'weaponArc' : 'trail';
    this.maxSamples = Math.max(4, Math.min(256, Math.round(doc.maxSegments ?? 48)));
    this.subdivisions = Math.max(1, Math.min(4, Math.round(doc.subdivisions ?? 2)));
    this.lifetime = Math.max(0.03, Number(doc.lifetime ?? 0.32));
    const minDist = Math.max(0.002, Number(doc.minVertexDistance ?? 0.025));
    this.minVertexDistanceSq = minDist * minDist;
    this.uvMode = doc.uvMode === 'tile' ? 'tile' : 'stretch';
    this.uvTileLength = Math.max(0.05, Number(doc.uvTileLength ?? 1.0));
    this.facing = doc.facing === 'customUp' ? 'customUp' : 'camera';
    if (Array.isArray(doc.customUp)) {
      this.customUp
        .set(doc.customUp[0] ?? 0, doc.customUp[1] ?? 1, doc.customUp[2] ?? 0)
        .normalize();
    }
    this.bladeStartOffset = Math.max(0, Number(doc.bladeStartOffset ?? 0));
    this.bladeLength = Math.max(0.05, Number(doc.bladeLength ?? 1.15));
    if (Array.isArray(doc.bladeAxis)) {
      this.bladeAxis
        .set(doc.bladeAxis[0] ?? 0, doc.bladeAxis[1] ?? 1, doc.bladeAxis[2] ?? 0)
        .normalize();
    }

    this.posExpr = compileVec3Expr(doc.transform?.position, [0, 0, 0]);
    this.rotExpr = compileVec3Expr(doc.transform?.rotationDeg, [0, 0, 0]);
    this.widthExpr = compileScalarExpr(doc.width, 0.22);
    this.colorExpr = compileColorExpr(doc.colorOverTrail, 0xffffff);

    this.ax = new Float32Array(this.maxSamples);
    this.ay = new Float32Array(this.maxSamples);
    this.az = new Float32Array(this.maxSamples);
    this.bx = new Float32Array(this.maxSamples);
    this.by = new Float32Array(this.maxSamples);
    this.bz = new Float32Array(this.maxSamples);
    this.ages = new Float32Array(this.maxSamples);
    this.dists = new Float32Array(this.maxSamples);

    this.maxSubPoints = (this.maxSamples - 1) * this.subdivisions + 1;

    if (!headless) {
      const vertCount = this.maxSubPoints * 2;
      const indexCount = (this.maxSubPoints - 1) * 6;
      const positions = new Float32Array(vertCount * 3);
      const normals = new Float32Array(vertCount * 3);
      const uvs = new Float32Array(vertCount * 2);
      const colors = new Float32Array(vertCount * 4);
      const indices =
        vertCount > 65535
          ? new Uint32Array(indexCount)
          : new Uint16Array(indexCount);

      let ic = 0;
      for (let i = 0; i < this.maxSubPoints - 1; i++) {
        const v0 = i * 2;
        indices[ic++] = v0;
        indices[ic++] = v0 + 1;
        indices[ic++] = v0 + 2;
        indices[ic++] = v0 + 1;
        indices[ic++] = v0 + 3;
        indices[ic++] = v0 + 2;
      }

      this.geometry = new THREE.BufferGeometry();
      this.posAttr = new THREE.BufferAttribute(positions, 3);
      this.normAttr = new THREE.BufferAttribute(normals, 3);
      this.uvAttr = new THREE.BufferAttribute(uvs, 2);
      this.colAttr = new THREE.BufferAttribute(colors, 4);
      this.posAttr.setUsage(THREE.DynamicDrawUsage);
      this.normAttr.setUsage(THREE.DynamicDrawUsage);
      this.uvAttr.setUsage(THREE.DynamicDrawUsage);
      this.colAttr.setUsage(THREE.DynamicDrawUsage);

      this.geometry.setAttribute('position', this.posAttr);
      this.geometry.setAttribute('normal', this.normAttr);
      this.geometry.setAttribute('uv', this.uvAttr);
      this.geometry.setAttribute('aRibbonColor', this.colAttr);
      this.geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      this.geometry.setDrawRange(0, 0);

      this.matHandle = createVfxUberMaterial(doc.material, {
        instanced: false,
        ribbonColor: true,
        textureResolver,
      });
      this.usesDepth = this.matHandle.usesDepth;

      this.mesh = new THREE.Mesh(this.geometry, this.matHandle.material);
      this.mesh.name = `VfxRibbon:${doc.id}`;
      this.mesh.frustumCulled = false;
      this.mesh.renderOrder = this.usesDepth ? 26 : 24;
      if (this.usesDepth) {
        this.mesh.layers.set(VFX_DEPTH_LAYER);
      }
      this.object3d = this.mesh;
    }
  }

  public setAnchorPair(
    startWorld: THREE.Vector3 | null,
    endWorld: THREE.Vector3 | null,
  ): void {
    if (startWorld && endWorld) {
      this.extStartCopy.copy(startWorld);
      this.extEndCopy.copy(endWorld);
      this.externalStart = this.extStartCopy;
      this.externalEnd = this.extEndCopy;
    } else {
      this.externalStart = null;
      this.externalEnd = null;
    }
  }

  public getActiveSegmentCount(): number {
    return this.count;
  }

  public reset(): void {
    this.count = 0;
    this.totalDist = 0;
    if (this.geometry) {
      this.geometry.setDrawRange(0, 0);
    }
    if (this.mesh) {
      this.mesh.visible = false;
    }
  }

  public update(
    dt: number,
    layerTime: number,
    normalizedAge: number,
    canEmit: boolean,
    ownerGroup: THREE.Object3D,
    camera: THREE.Camera | null,
    params: VfxParamValues,
    intensityMultiplier: number,
  ): void {
    // 1) Age existing samples and expire old tail vertices
    if (dt > 0 && this.count > 0) {
      for (let i = 0; i < this.count; i++) {
        this.ages[i] += dt;
      }
      let keep = 0;
      for (let i = 0; i < this.count; i++) {
        if (this.ages[i] <= this.lifetime) {
          if (keep !== i) {
            this.ax[keep] = this.ax[i];
            this.ay[keep] = this.ay[i];
            this.az[keep] = this.az[i];
            this.bx[keep] = this.bx[i];
            this.by[keep] = this.by[i];
            this.bz[keep] = this.bz[i];
            this.ages[keep] = this.ages[i];
            this.dists[keep] = this.dists[i];
          }
          keep++;
        }
      }
      this.count = keep;
    }

    // 2) Record new world-space sample at the head if actively emitting
    ownerGroup.updateWorldMatrix(true, false);
    if (canEmit) {
      if (this.externalStart && this.externalEnd) {
        _pos.copy(this.externalStart);
        _bladeEnd.copy(this.externalEnd);
      } else {
        evalVec3Expr(this.posExpr, normalizedAge, _pos, params);
        evalVec3Expr(this.rotExpr, normalizedAge, _rot, params);
        _euler.set(_rot.x * DEG2RAD, _rot.y * DEG2RAD, _rot.z * DEG2RAD);
        _quat.setFromEuler(_euler);
        _mat.compose(_pos, _quat, _side.set(1, 1, 1));
        _mat.premultiply(ownerGroup.matrixWorld);

        if (this.mode === 'weaponArc' && this.bladeStartOffset > 0) {
          _pos.copy(this.bladeAxis).multiplyScalar(this.bladeStartOffset).applyMatrix4(_mat);
        } else {
          _pos.set(0, 0, 0).applyMatrix4(_mat);
        }
        _bladeOffset
          .copy(this.bladeAxis)
          .multiplyScalar(this.bladeStartOffset + this.bladeLength);
        _bladeEnd.copy(_bladeOffset).applyMatrix4(_mat);
      }

      if (this.count === 0) {
        this.pushSample(_pos, _bladeEnd, 0);
      } else {
        const head = this.count - 1;
        const dx = _pos.x - this.ax[head];
        const dy = _pos.y - this.ay[head];
        const dz = _pos.z - this.az[head];
        const dxB = _bladeEnd.x - this.bx[head];
        const dyB = _bladeEnd.y - this.by[head];
        const dzB = _bladeEnd.z - this.bz[head];
        const dSq = Math.max(dx * dx + dy * dy + dz * dz, dxB * dxB + dyB * dyB + dzB * dzB);
        if (dSq >= this.minVertexDistanceSq) {
          this.totalDist += Math.sqrt(dSq);
          this.pushSample(_pos, _bladeEnd, this.totalDist);
        } else {
          // Keep head locked smoothly to live anchor
          this.ax[head] = _pos.x;
          this.ay[head] = _pos.y;
          this.az[head] = _pos.z;
          this.bx[head] = _bladeEnd.x;
          this.by[head] = _bladeEnd.y;
          this.bz[head] = _bladeEnd.z;
          this.ages[head] = 0;
        }
      }
    }

    // 3) Build ribbon triangle strip in ownerGroup local space (so mesh stays attached to ownerGroup)
    if (this.headless || !this.mesh || !this.geometry || !this.matHandle) {
      return;
    }
    if (this.count < 2) {
      this.mesh.visible = false;
      this.geometry.setDrawRange(0, 0);
      return;
    }

    this.mesh.visible = true;
    this.matHandle.update(layerTime, normalizedAge, params, intensityMultiplier);

    _invWorldMat.copy(ownerGroup.matrixWorld).invert();
    if (camera) {
      camera.getWorldPosition(_camLocal).applyMatrix4(_invWorldMat);
    } else {
      _camLocal.set(0, 1.5, 4);
    }

    const posArr = this.posAttr!.array as Float32Array;
    const normArr = this.normAttr!.array as Float32Array;
    const uvArr = this.uvAttr!.array as Float32Array;
    const colArr = this.colAttr!.array as Float32Array;

    const segs = this.count - 1;
    const sub = this.subdivisions;
    const totalPts = Math.min(this.maxSubPoints, segs * sub + 1);
    const invTotal = 1 / Math.max(1, totalPts - 1);
    const startDist = this.dists[0];

    let ptIdx = 0;
    for (let s = 0; s < segs && ptIdx < totalPts; s++) {
      const i0 = Math.max(0, s - 1);
      const i1 = s;
      const i2 = s + 1;
      const i3 = Math.min(this.count - 1, s + 2);

      _p0.set(this.ax[i0], this.ay[i0], this.az[i0]);
      _p1.set(this.ax[i1], this.ay[i1], this.az[i1]);
      _p2.set(this.ax[i2], this.ay[i2], this.az[i2]);
      _p3.set(this.ax[i3], this.ay[i3], this.az[i3]);

      _q0.set(this.bx[i0], this.by[i0], this.bz[i0]);
      _q1.set(this.bx[i1], this.by[i1], this.bz[i1]);
      _q2.set(this.bx[i2], this.by[i2], this.bz[i2]);
      _q3.set(this.bx[i3], this.by[i3], this.bz[i3]);

      const stepsThisSeg = s === segs - 1 ? sub : sub - 1;
      for (let k = 0; k <= stepsThisSeg && ptIdx < totalPts; k++) {
        const f = k / sub;
        catmullRomInto(_p0, _p1, _p2, _p3, f, _interpA);
        catmullRomInto(_q0, _q1, _q2, _q3, f, _interpB);
        _interpA.applyMatrix4(_invWorldMat);
        _interpB.applyMatrix4(_invWorldMat);

        const sampleAge = this.ages[i1] + (this.ages[i2] - this.ages[i1]) * f;
        const lifeT = Math.min(1, Math.max(0, sampleAge / this.lifetime)); // 0 = head, 1 = tail
        const uAlong =
          this.uvMode === 'tile'
            ? (this.dists[i1] + (this.dists[i2] - this.dists[i1]) * f - startDist) /
              this.uvTileLength
            : ptIdx * invTotal; // 0 = tail, 1 = head

        let v0x: number;
        let v0y: number;
        let v0z: number;
        let v1x: number;
        let v1y: number;
        let v1z: number;

        if (this.mode === 'weaponArc') {
          v0x = _interpA.x;
          v0y = _interpA.y;
          v0z = _interpA.z;
          v1x = _interpB.x;
          v1y = _interpB.y;
          v1z = _interpB.z;
          _norm.subVectors(_interpB, _interpA);
          _tangent.subVectors(_p2, _p1).applyMatrix4(_invWorldMat);
          _norm.cross(_tangent);
          if (_norm.lengthSq() > 1e-6) _norm.normalize();
          else _norm.set(0, 1, 0);
        } else {
          // Single-point trail expanded perpendicular to tangent & view/up
          _tangent.subVectors(_p2, _p1);
          if (_tangent.lengthSq() < 1e-8) _tangent.set(0, 0, 1);
          else _tangent.normalize();

          if (this.facing === 'customUp') {
            _side.crossVectors(_tangent, this.customUp);
          } else {
            _toCam.subVectors(_camLocal, _interpA);
            if (_toCam.lengthSq() < 1e-6) _toCam.set(0, 0, 1);
            else _toCam.normalize();
            _side.crossVectors(_tangent, _toCam);
          }
          if (_side.lengthSq() < 1e-6) _side.set(1, 0, 0);
          else _side.normalize();

          const halfW = 0.5 * Math.max(0.002, evalScalarExpr(this.widthExpr, lifeT, params));
          v0x = _interpA.x - _side.x * halfW;
          v0y = _interpA.y - _side.y * halfW;
          v0z = _interpA.z - _side.z * halfW;
          v1x = _interpA.x + _side.x * halfW;
          v1y = _interpA.y + _side.y * halfW;
          v1z = _interpA.z + _side.z * halfW;
          _norm.copy(_toCam);
        }

        const vBase = ptIdx * 2;
        const p3a = vBase * 3;
        const p3b = (vBase + 1) * 3;
        posArr[p3a] = v0x;
        posArr[p3a + 1] = v0y;
        posArr[p3a + 2] = v0z;
        posArr[p3b] = v1x;
        posArr[p3b + 1] = v1y;
        posArr[p3b + 2] = v1z;

        normArr[p3a] = _norm.x;
        normArr[p3a + 1] = _norm.y;
        normArr[p3a + 2] = _norm.z;
        normArr[p3b] = _norm.x;
        normArr[p3b + 1] = _norm.y;
        normArr[p3b + 2] = _norm.z;

        const u2a = vBase * 2;
        const u2b = (vBase + 1) * 2;
        uvArr[u2a] = uAlong;
        uvArr[u2a + 1] = 0;
        uvArr[u2b] = uAlong;
        uvArr[u2b + 1] = 1;

        // Color & smooth tail fade over trail age (0 = head, 1 = tail)
        evalColorExpr(this.colorExpr, lifeT, _tmpColor, params);
        const tailAlpha = (1 - lifeT) * (1 - lifeT * 0.35);
        const c4a = vBase * 4;
        const c4b = (vBase + 1) * 4;
        colArr[c4a] = _tmpColor.r;
        colArr[c4a + 1] = _tmpColor.g;
        colArr[c4a + 2] = _tmpColor.b;
        colArr[c4a + 3] = _tmpColor.a * tailAlpha;

        colArr[c4b] = _tmpColor.r;
        colArr[c4b + 1] = _tmpColor.g;
        colArr[c4b + 2] = _tmpColor.b;
        colArr[c4b + 3] = _tmpColor.a * tailAlpha;

        ptIdx++;
      }
    }

    this.posAttr!.needsUpdate = true;
    this.normAttr!.needsUpdate = true;
    this.uvAttr!.needsUpdate = true;
    this.colAttr!.needsUpdate = true;
    this.geometry.setDrawRange(0, Math.max(0, (ptIdx - 1) * 6));
  }

  private pushSample(a: THREE.Vector3, b: THREE.Vector3, dist: number): void {
    if (this.count >= this.maxSamples) {
      // Shift left by 1 (small ring buffer <= 256)
      this.ax.copyWithin(0, 1, this.maxSamples);
      this.ay.copyWithin(0, 1, this.maxSamples);
      this.az.copyWithin(0, 1, this.maxSamples);
      this.bx.copyWithin(0, 1, this.maxSamples);
      this.by.copyWithin(0, 1, this.maxSamples);
      this.bz.copyWithin(0, 1, this.maxSamples);
      this.ages.copyWithin(0, 1, this.maxSamples);
      this.dists.copyWithin(0, 1, this.maxSamples);
      this.count = this.maxSamples - 1;
    }
    const idx = this.count++;
    this.ax[idx] = a.x;
    this.ay[idx] = a.y;
    this.az[idx] = a.z;
    this.bx[idx] = b.x;
    this.by[idx] = b.y;
    this.bz[idx] = b.z;
    this.ages[idx] = 0;
    this.dists[idx] = dist;
  }

  public dispose(): void {
    this.geometry?.dispose();
    this.matHandle?.dispose();
  }
}

registerRibbonLayerFactory(
  (doc, headless, textureResolver) =>
    new RibbonLayerRuntime(doc, headless, textureResolver),
);
