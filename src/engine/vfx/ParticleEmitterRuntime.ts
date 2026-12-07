import * as THREE from 'three';
import { getBuiltinVfxGeometry } from './VfxBuiltinAssets';
import { VFX_DEPTH_LAYER } from './MeshLayerRuntime';
import {
  VfxModuleCall,
  VfxParticleLayerDoc,
  VfxParticleRenderMode,
  VfxScalarExpr,
} from './VfxTypes';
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
  VfxPrng,
  compileColorExpr,
  compileScalarExpr,
  compileVec3Expr,
  evalColorExpr,
  evalScalarExpr,
  evalVec3Expr,
} from './VfxValueEval';

const DEG2RAD = Math.PI / 180;
const _mat4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _localCamQuat = new THREE.Quaternion();
const _rollQuat = new THREE.Quaternion();
const _baseQuat = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _spinAxisVec = new THREE.Vector3(0, 1, 0);
const _scale = new THREE.Vector3();
const _zAxis = new THREE.Vector3(0, 0, 1);
const _yAxis = new THREE.Vector3(0, 1, 0);
const _xAxis = new THREE.Vector3(1, 0, 0);
const _flatQuat = new THREE.Quaternion().setFromAxisAngle(_xAxis, -Math.PI / 2);
const _velDir = new THREE.Vector3();
const _toCam = new THREE.Vector3();
const _right = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _rotMat = new THREE.Matrix4();
const _invWorldQuat = new THREE.Quaternion();
const _invWorldMat = new THREE.Matrix4();
const _worldPos = new THREE.Vector3();
const _worldScale = new THREE.Vector3();
const _worldQuat = new THREE.Quaternion();
const _tmpVec = new THREE.Vector3();
const _tmpColor: ColorEvalOut = { r: 1, g: 1, b: 1, a: 1 };

interface CompiledBurst {
  time: number;
  count: CompiledScalarExpr;
  cycles: number;
  interval: number;
  triggeredCycles: number;
}

interface CompiledCustomOverLife {
  /** 0..3 = custom1.xyzw, 4..7 = custom2.xyzw */
  channel: number;
  curve: CompiledScalarExpr;
}

// Fast smooth 3D pseudo-curl noise (zero allocation)
function sinNoise3(x: number, y: number, z: number): number {
  return (
    Math.sin(x * 1.13 + Math.cos(y * 1.47 + z * 0.91)) * 0.55 +
    Math.sin(y * 1.71 + Math.cos(z * 1.29 - x * 1.07)) * 0.45
  );
}

function evalCurlNoise(
  x: number,
  y: number,
  z: number,
  freq: number,
  time: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const px = x * freq + time;
  const py = y * freq - time * 0.7;
  const pz = z * freq + time * 0.43;
  const e = 0.08;

  const dFzDy = (sinNoise3(px, py + e, pz + 13.7) - sinNoise3(px, py - e, pz + 13.7)) / (2 * e);
  const dFyDz = (sinNoise3(px + 7.1, py, pz + e) - sinNoise3(px + 7.1, py, pz - e)) / (2 * e);
  const dFxDz = (sinNoise3(px, py + 3.3, pz + e) - sinNoise3(px, py + 3.3, pz - e)) / (2 * e);
  const dFzDx = (sinNoise3(px + e, py, pz + 13.7) - sinNoise3(px - e, py, pz + 13.7)) / (2 * e);
  const dFyDx = (sinNoise3(px + e + 7.1, py, pz) - sinNoise3(px - e + 7.1, py, pz)) / (2 * e);
  const dFxDy = (sinNoise3(px, py + e + 3.3, pz) - sinNoise3(px, py - e + 3.3, pz)) / (2 * e);

  return out.set(dFzDy - dFyDz, dFxDz - dFzDx, dFyDx - dFxDy);
}

/**
 * High-performance SoA TypedArray particle emitter with single-draw-call `THREE.InstancedMesh`
 * rendering, zero per-frame GC allocations, deterministic Seeded PRNG, and Headless support.
 */
export class ParticleEmitterRuntime {
  public readonly id: string;
  public readonly object3d: THREE.Object3D | null = null;
  public readonly usesDepth: boolean = false;
  public readonly space: 'local' | 'world';
  public readonly maxParticles: number;

  private readonly headless: boolean;
  private readonly renderMode: VfxParticleRenderMode;
  private readonly velocityScale: number;
  private readonly lengthScale: number;

  // SoA particle pools (fixed allocation up front)
  private activeCount = 0;
  private readonly px: Float32Array;
  private readonly py: Float32Array;
  private readonly pz: Float32Array;
  private readonly vx: Float32Array;
  private readonly vy: Float32Array;
  private readonly vz: Float32Array;
  /** Spawn-time velocity, so ScaleVelocity can reset from the initial vector each step. */
  private readonly ivx: Float32Array;
  private readonly ivy: Float32Array;
  private readonly ivz: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly baseSize: Float32Array;
  private readonly rot: Float32Array;
  private readonly rotVel: Float32Array;
  private readonly qx: Float32Array;
  private readonly qy: Float32Array;
  private readonly qz: Float32Array;
  private readonly qw: Float32Array;
  private readonly baseR: Float32Array;
  private readonly baseG: Float32Array;
  private readonly baseB: Float32Array;
  private readonly baseA: Float32Array;
  private readonly c1: Float32Array; // 4 floats/particle
  private readonly c2: Float32Array; // 4 floats/particle
  private readonly flip: Float32Array;

  // GPU Instanced resources (null in headless mode)
  private readonly instancedMesh: THREE.InstancedMesh | null = null;
  private readonly geometry: THREE.BufferGeometry | null = null;
  private readonly matHandle: CompiledVfxMaterialHandle | null = null;
  private readonly colorAttr: THREE.InstancedBufferAttribute | null = null;
  private readonly c1Attr: THREE.InstancedBufferAttribute | null = null;
  private readonly c2Attr: THREE.InstancedBufferAttribute | null = null;
  private readonly flipAttr: THREE.InstancedBufferAttribute | null = null;

  // Compiled spawn & module configs
  private readonly rateExpr: CompiledScalarExpr;
  private readonly bursts: CompiledBurst[];
  private readonly initModules: VfxModuleCall[];
  private readonly updateModules: VfxModuleCall[];

  // Pre-compiled fast-path expressions for common init/update modules
  private readonly lifetimeExpr: CompiledScalarExpr;
  private readonly sizeExpr: CompiledScalarExpr;
  private readonly rotAngleExpr: CompiledScalarExpr;
  private readonly rotVelExpr: CompiledScalarExpr;
  private readonly initColorExpr: CompiledColorExpr | null;
  private readonly initColorHdrExpr: CompiledScalarExpr;
  private readonly initCustom1Exprs: [CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr] | null;
  private readonly initCustom2Exprs: [CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr, CompiledScalarExpr] | null;
  private readonly uvFlipConfig: { randomU: boolean; randomV: boolean } | null;

  private readonly gravityVec: [number, number, number] | null;
  private readonly dragCoeff: number;
  private readonly curlConfig: { strength: number; frequency: number; scrollSpeed: number } | null;
  private readonly vortexConfig: { strength: number; pull: number; axis: [number, number, number] } | null;
  private readonly sizeOverLifeExpr: CompiledScalarExpr | null;
  private readonly velScaleExpr: CompiledScalarExpr | null;
  private readonly colorOverLifeExpr: CompiledColorExpr | null;
  private readonly spinOverLifeExpr: CompiledScalarExpr | null;
  private readonly spinAxis: [number, number, number];
  private readonly orientation3DConfig: { mode: 'randomSphere' | 'euler'; eulerDeg: [number, number, number] } | null;
  private readonly subUvRange: [number, number] | null;
  private readonly customOverLife: CompiledCustomOverLife[];
  private readonly emitterPosExpr: CompiledVec3Expr;

  private readonly prng: VfxPrng;
  private readonly baseSeed: number;
  private spawnAccumulator = 0;
  private readonly spawnSpacing: number;
  private spacingCarry = 0;
  private hasOwnerSample = false;
  private lastOwnerX = 0;
  private lastOwnerY = 0;
  private lastOwnerZ = 0;
  /** World-space shift back along this frame's travel, so per-unit spawns fill the segment. */
  private slideX = 0;
  private slideY = 0;
  private slideZ = 0;

  constructor(
    doc: VfxParticleLayerDoc,
    seed: number,
    headless: boolean,
    textureResolver?: VfxTextureResolver,
  ) {
    this.id = doc.id;
    this.headless = headless;
    this.space = doc.space === 'world' ? 'world' : 'local';
    this.maxParticles = Math.max(1, Math.min(2048, Math.round(doc.maxParticles ?? 128)));
    this.renderMode = doc.render?.mode ?? 'billboard';
    this.velocityScale = Number(doc.render?.velocityScale ?? 0.06);
    this.lengthScale = Number(doc.render?.lengthScale ?? 1.0);
    this.baseSeed = seed;
    this.prng = new VfxPrng(seed);

    this.emitterPosExpr = compileVec3Expr(doc.transform?.position, [0, 0, 0]);

    // Allocate SoA pools once
    const n = this.maxParticles;
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.vz = new Float32Array(n);
    this.ivx = new Float32Array(n);
    this.ivy = new Float32Array(n);
    this.ivz = new Float32Array(n);
    this.age = new Float32Array(n);
    this.life = new Float32Array(n);
    this.baseSize = new Float32Array(n);
    this.rot = new Float32Array(n);
    this.rotVel = new Float32Array(n);
    this.qx = new Float32Array(n);
    this.qy = new Float32Array(n);
    this.qz = new Float32Array(n);
    this.qw = new Float32Array(n);
    this.baseR = new Float32Array(n);
    this.baseG = new Float32Array(n);
    this.baseB = new Float32Array(n);
    this.baseA = new Float32Array(n);
    this.c1 = new Float32Array(n * 4);
    this.c2 = new Float32Array(n * 4);
    this.flip = new Float32Array(n);

    // Compile spawn rules
    this.rateExpr = compileScalarExpr(doc.spawn?.rate, 0);
    this.spawnSpacing = Math.max(0, Number(doc.spawn?.spacing ?? 0));
    this.bursts = (doc.spawn?.bursts ?? []).map((b) => ({
      time: Math.max(0, Number(b.time ?? 0)),
      count: compileScalarExpr(b.count, 12),
      cycles: Math.max(1, Math.round(b.cycles ?? 1)),
      interval: Math.max(0.01, Number(b.interval ?? 0.1)),
      triggeredCycles: 0,
    }));

    this.initModules = (doc.init ?? []).filter((m) => m && m.enabled !== false);
    this.updateModules = (doc.update ?? []).filter((m) => m && m.enabled !== false);

    // Pre-compile scalar/color init modules
    const lifeMod = this.initModules.find((m) => m.type === 'lifetime');
    this.lifetimeExpr = compileScalarExpr(lifeMod?.value as VfxScalarExpr | undefined, 0.55);

    const sizeMod = this.initModules.find((m) => m.type === 'size');
    this.sizeExpr = compileScalarExpr(sizeMod?.value as VfxScalarExpr | undefined, 0.12);

    const rotMod = this.initModules.find((m) => m.type === 'rotation');
    this.rotAngleExpr = compileScalarExpr(rotMod?.angleDeg as VfxScalarExpr | undefined, 0);
    this.rotVelExpr = compileScalarExpr(rotMod?.angularVelDeg as VfxScalarExpr | undefined, 0);

    const orientMod = this.initModules.find((m) => m.type === 'orientation3D');
    if (orientMod) {
      const e = Array.isArray(orientMod.eulerDeg) ? orientMod.eulerDeg : [0, 0, 0];
      this.orientation3DConfig = {
        mode: orientMod.mode === 'euler' ? 'euler' : 'randomSphere',
        eulerDeg: [Number(e[0] ?? 0), Number(e[1] ?? 0), Number(e[2] ?? 0)],
      };
    } else {
      this.orientation3DConfig = null;
    }

    const colMod = this.initModules.find((m) => m.type === 'color');
    this.initColorExpr = colMod ? compileColorExpr(colMod.value as string | undefined, 0xffffff) : null;
    this.initColorHdrExpr = compileScalarExpr(colMod?.hdr as VfxScalarExpr | undefined, 1.0);

    const c1Mod = this.initModules.find((m) => m.type === 'customData1');
    this.initCustom1Exprs = c1Mod
      ? [
          compileScalarExpr(c1Mod.x as VfxScalarExpr | undefined, 0),
          compileScalarExpr(c1Mod.y as VfxScalarExpr | undefined, 0),
          compileScalarExpr(c1Mod.z as VfxScalarExpr | undefined, 0),
          compileScalarExpr(c1Mod.w as VfxScalarExpr | undefined, 1),
        ]
      : null;

    const c2Mod = this.initModules.find((m) => m.type === 'customData2');
    this.initCustom2Exprs = c2Mod
      ? [
          compileScalarExpr(c2Mod.x as VfxScalarExpr | undefined, 0),
          compileScalarExpr(c2Mod.y as VfxScalarExpr | undefined, 0),
          compileScalarExpr(c2Mod.z as VfxScalarExpr | undefined, 0),
          compileScalarExpr(c2Mod.w as VfxScalarExpr | undefined, 0),
        ]
      : null;

    const uvFlipMod = this.initModules.find((m) => m.type === 'uvFlip');
    this.uvFlipConfig = uvFlipMod
      ? {
          randomU: uvFlipMod.randomU !== false,
          randomV: uvFlipMod.randomV !== false,
        }
      : null;

    // Pre-compile update modules
    let gravityVec: [number, number, number] | null = null;
    let dragCoeff = 0;
    let curlConfig: { strength: number; frequency: number; scrollSpeed: number } | null = null;
    let vortexConfig: { strength: number; pull: number; axis: [number, number, number] } | null = null;
    let sizeOverLifeExpr: CompiledScalarExpr | null = null;
    let velScaleExpr: CompiledScalarExpr | null = null;
    let colorOverLifeExpr: CompiledColorExpr | null = null;
    let spinOverLifeExpr: CompiledScalarExpr | null = null;
    let spinAxis: [number, number, number] = [0, 1, 0];
    let subUvRange: [number, number] | null = null;
    const customOverLife: CompiledCustomOverLife[] = [];

    for (const m of this.updateModules) {
      if (m.type === 'gravity') {
        const arr = Array.isArray(m.value) ? m.value : [0, -9.8, 0];
        gravityVec = [Number(arr[0] ?? 0), Number(arr[1] ?? -9.8), Number(arr[2] ?? 0)];
      } else if (m.type === 'drag') {
        dragCoeff = Math.max(0, Number(m.coefficient ?? 2.0));
      } else if (m.type === 'curlNoise') {
        curlConfig = {
          strength: Number(m.strength ?? 1.5),
          frequency: Number(m.frequency ?? 2.0),
          scrollSpeed: Number(m.scrollSpeed ?? 0.8),
        };
      } else if (m.type === 'vortex') {
        const ax = Array.isArray(m.axis) ? m.axis : [0, 1, 0];
        vortexConfig = {
          strength: Number(m.strength ?? 4.0),
          pull: Number(m.pull ?? 0.5),
          axis: [Number(ax[0] ?? 0), Number(ax[1] ?? 1), Number(ax[2] ?? 0)],
        };
      } else if (m.type === 'scaleVelocity') {
        velScaleExpr = compileScalarExpr(
          Array.isArray(m.curve) ? { curve: m.curve as [number, number][] } : (m.value as VfxScalarExpr | undefined),
          1.0,
        );
      } else if (m.type === 'sizeOverLife') {
        sizeOverLifeExpr = compileScalarExpr(
          Array.isArray(m.curve) ? { curve: m.curve as [number, number][] } : (m.value as VfxScalarExpr | undefined),
          1.0,
        );
      } else if (m.type === 'colorOverLife') {
        if (Array.isArray(m.gradient)) {
          colorOverLifeExpr = compileColorExpr({ gradient: m.gradient as [number, string][] }, 0xffffff);
        } else if (m.value) {
          colorOverLifeExpr = compileColorExpr(m.value as string, 0xffffff);
        }
      } else if (m.type === 'rotationOverLife') {
        if (m.angularVelDeg !== undefined) {
          spinOverLifeExpr = compileScalarExpr(m.angularVelDeg as VfxScalarExpr, 0);
        } else if (Array.isArray(m.curve)) {
          spinOverLifeExpr = compileScalarExpr({ curve: m.curve as [number, number][] }, 0);
        }
        if (Array.isArray(m.axis)) {
          const ax = Number(m.axis[0] ?? 0);
          const ay = Number(m.axis[1] ?? 1);
          const az = Number(m.axis[2] ?? 0);
          const len = Math.hypot(ax, ay, az);
          if (len > 1e-5) {
            spinAxis = [ax / len, ay / len, az / len];
          }
        }
      } else if (m.type === 'subUvOverLife') {
        subUvRange = [Number(m.startFrame ?? 0), Number(m.endFrame ?? 15)];
      } else if (m.type === 'customDataOverLife') {
        const slot = String(m.slot ?? 'custom1.x');
        const map: Record<string, number> = {
          'custom1.x': 0,
          'custom1.y': 1,
          'custom1.z': 2,
          'custom1.w': 3,
          'custom2.x': 4,
          'custom2.y': 5,
          'custom2.z': 6,
          'custom2.w': 7,
        };
        const ch = map[slot] ?? 0;
        const curveExpr = compileScalarExpr(
          Array.isArray(m.curve) ? { curve: m.curve as [number, number][] } : (m.value as VfxScalarExpr | undefined),
          0,
        );
        customOverLife.push({ channel: ch, curve: curveExpr });
      }
    }

    this.gravityVec = gravityVec;
    this.dragCoeff = dragCoeff;
    this.curlConfig = curlConfig;
    this.vortexConfig = vortexConfig;
    this.sizeOverLifeExpr = sizeOverLifeExpr;
    this.velScaleExpr = velScaleExpr;
    this.colorOverLifeExpr = colorOverLifeExpr;
    this.spinOverLifeExpr = spinOverLifeExpr;
    this.spinAxis = spinAxis;
    this.subUvRange = subUvRange;
    this.customOverLife = customOverLife;

    // Build GPU InstancedMesh in non-headless mode
    if (!headless) {
      let baseGeom: THREE.BufferGeometry;
      if (this.renderMode === 'mesh' && doc.render?.mesh) {
        const src =
          getBuiltinVfxGeometry(doc.render.mesh) ??
          getBuiltinVfxGeometry('builtin://mesh/icosphere')!;
        baseGeom = src.clone();
      } else {
        baseGeom = new THREE.PlaneGeometry(1, 1, 1, 1);
      }

      this.geometry = baseGeom;
      this.colorAttr = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      this.c1Attr = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      this.c2Attr = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      this.flipAttr = new THREE.InstancedBufferAttribute(new Float32Array(n), 1);

      this.colorAttr.setUsage(THREE.DynamicDrawUsage);
      this.c1Attr.setUsage(THREE.DynamicDrawUsage);
      this.c2Attr.setUsage(THREE.DynamicDrawUsage);
      this.flipAttr.setUsage(THREE.DynamicDrawUsage);

      this.geometry.setAttribute('aInstanceColor', this.colorAttr);
      this.geometry.setAttribute('aCustom1', this.c1Attr);
      this.geometry.setAttribute('aCustom2', this.c2Attr);
      this.geometry.setAttribute('aFlipbook', this.flipAttr);

      this.matHandle = createVfxUberMaterial(doc.render.material, {
        instanced: true,
        textureResolver,
      });
      this.usesDepth = this.matHandle.usesDepth;

      this.instancedMesh = new THREE.InstancedMesh(
        this.geometry,
        this.matHandle.material,
        n,
      );
      this.instancedMesh.name = `VfxParticles:${doc.id}`;
      this.instancedMesh.count = 0;
      this.instancedMesh.frustumCulled = false;
      this.instancedMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.instancedMesh.renderOrder = this.usesDepth ? 27 : 23;
      if (this.usesDepth) {
        this.instancedMesh.layers.set(VFX_DEPTH_LAYER);
      }
      this.object3d = this.instancedMesh;
    }
  }

  public getActiveParticleCount(): number {
    return this.activeCount;
  }

  /** Returns a deterministic numeric digest for headless simulation verification. */
  public getDeterministicDigest(): number {
    let sum = this.activeCount * 1000;
    for (let i = 0; i < this.activeCount; i++) {
      sum += (this.px[i] * 7.1 + this.py[i] * 13.3 + this.pz[i] * 19.7 + this.age[i] * 3.1);
    }
    return Number(sum.toFixed(4));
  }

  public reset(seedOverride?: number): void {
    this.activeCount = 0;
    this.spawnAccumulator = 0;
    this.spacingCarry = 0;
    this.hasOwnerSample = false;
    this.slideX = 0;
    this.slideY = 0;
    this.slideZ = 0;
    this.prng.reset(seedOverride ?? this.baseSeed);
    for (let i = 0; i < this.bursts.length; i++) {
      this.bursts[i].triggeredCycles = 0;
    }
    if (this.instancedMesh) {
      this.instancedMesh.count = 0;
    }
  }

  public resetLoopCycle(): void {
    this.hasOwnerSample = false;
    this.spacingCarry = 0;
    for (let i = 0; i < this.bursts.length; i++) {
      this.bursts[i].triggeredCycles = 0;
    }
  }

  public step(
    dt: number,
    layerTime: number,
    normalizedLayerAge: number,
    canEmit: boolean,
    ownerGroup: THREE.Object3D,
    camera: THREE.Camera | null,
    params: VfxParamValues,
    intensityMultiplier: number,
    scaleMultiplier: number,
  ): void {
    // 1) Spawn new particles if emitting
    if (canEmit) {
      // Rate spawning
      const rate = Math.max(0, evalScalarExpr(this.rateExpr, normalizedLayerAge, params, this.prng));
      if (rate > 0 && dt > 0) {
        this.spawnAccumulator += rate * dt;
        const count = Math.floor(this.spawnAccumulator);
        this.spawnAccumulator -= count;
        for (let i = 0; i < count; i++) {
          this.spawnOne(normalizedLayerAge, ownerGroup, params, scaleMultiplier);
        }
      }

      if (this.spawnSpacing > 0) {
        ownerGroup.updateWorldMatrix(true, false);
        const e = ownerGroup.matrixWorld.elements;
        const ox = e[12];
        const oy = e[13];
        const oz = e[14];
        if (!this.hasOwnerSample) {
          this.hasOwnerSample = true;
        } else {
          const dx = ox - this.lastOwnerX;
          const dy = oy - this.lastOwnerY;
          const dz = oz - this.lastOwnerZ;
          const dist = Math.hypot(dx, dy, dz);
          if (dist > 1e-6) {
            this.spacingCarry += dist / this.spawnSpacing;
            const along = Math.min(24, Math.floor(this.spacingCarry));
            this.spacingCarry -= along;
            // UE Flames uses Interpolated Spawn: spread this frame's births
            // along the segment instead of stacking them on the new position.
            const covered = Math.min(dist, along * this.spawnSpacing);
            const invDist = 1 / dist;
            for (let s = 0; s < along; s++) {
              const back = covered * (1 - (s + 0.5) / along);
              this.slideX = dx * invDist * back;
              this.slideY = dy * invDist * back;
              this.slideZ = dz * invDist * back;
              this.spawnOne(normalizedLayerAge, ownerGroup, params, scaleMultiplier);
            }
            this.slideX = 0;
            this.slideY = 0;
            this.slideZ = 0;
          }
        }
        this.lastOwnerX = ox;
        this.lastOwnerY = oy;
        this.lastOwnerZ = oz;
      }

      // Burst spawning
      for (let b = 0; b < this.bursts.length; b++) {
        const burst = this.bursts[b];
        while (
          burst.triggeredCycles < burst.cycles &&
          layerTime >= burst.time + burst.triggeredCycles * burst.interval - 1e-5
        ) {
          burst.triggeredCycles++;
          const cnt = Math.max(
            0,
            Math.round(evalScalarExpr(burst.count, normalizedLayerAge, params, this.prng)),
          );
          for (let i = 0; i < cnt; i++) {
            this.spawnOne(normalizedLayerAge, ownerGroup, params, scaleMultiplier);
          }
        }
      }
    }

    // 2) Integrate & update existing particles (swap-remove dead particles in O(1))
    const dragFactor = this.dragCoeff > 0 && dt > 0 ? Math.exp(-this.dragCoeff * dt) : 1.0;
    const gx = this.gravityVec ? this.gravityVec[0] : 0;
    const gy = this.gravityVec ? this.gravityVec[1] : 0;
    const gz = this.gravityVec ? this.gravityVec[2] : 0;

    let i = 0;
    while (i < this.activeCount) {
      const nextAge = this.age[i] + dt;
      const maxLife = this.life[i];
      if (nextAge >= maxLife) {
        // Swap-remove with last active particle
        const last = this.activeCount - 1;
        if (i !== last) {
          this.px[i] = this.px[last];
          this.py[i] = this.py[last];
          this.pz[i] = this.pz[last];
          this.vx[i] = this.vx[last];
          this.vy[i] = this.vy[last];
          this.vz[i] = this.vz[last];
          this.ivx[i] = this.ivx[last];
          this.ivy[i] = this.ivy[last];
          this.ivz[i] = this.ivz[last];
          this.age[i] = this.age[last];
          this.life[i] = this.life[last];
          this.baseSize[i] = this.baseSize[last];
          this.rot[i] = this.rot[last];
          this.rotVel[i] = this.rotVel[last];
          this.qx[i] = this.qx[last];
          this.qy[i] = this.qy[last];
          this.qz[i] = this.qz[last];
          this.qw[i] = this.qw[last];
          this.baseR[i] = this.baseR[last];
          this.baseG[i] = this.baseG[last];
          this.baseB[i] = this.baseB[last];
          this.baseA[i] = this.baseA[last];
          const i4 = i * 4;
          const l4 = last * 4;
          this.c1[i4] = this.c1[l4];
          this.c1[i4 + 1] = this.c1[l4 + 1];
          this.c1[i4 + 2] = this.c1[l4 + 2];
          this.c1[i4 + 3] = this.c1[l4 + 3];
          this.c2[i4] = this.c2[l4];
          this.c2[i4 + 1] = this.c2[l4 + 1];
          this.c2[i4 + 2] = this.c2[l4 + 2];
          this.c2[i4 + 3] = this.c2[l4 + 3];
          this.flip[i] = this.flip[last];
        }
        this.activeCount--;
        continue;
      }

      this.age[i] = nextAge;
      let vx = this.vx[i];
      let vy = this.vy[i];
      let vz = this.vz[i];

      if (dt > 0) {
        if (this.velScaleExpr) {
          const norm = Math.min(1, Math.max(0, nextAge / Math.max(1e-4, maxLife)));
          const velScale = evalScalarExpr(this.velScaleExpr, norm, params);
          vx = this.ivx[i] * velScale;
          vy = this.ivy[i] * velScale;
          vz = this.ivz[i] * velScale;
        }
        if (this.gravityVec) {
          vx += gx * dt;
          vy += gy * dt;
          vz += gz * dt;
        }
        if (this.curlConfig) {
          evalCurlNoise(
            this.px[i],
            this.py[i],
            this.pz[i],
            this.curlConfig.frequency,
            layerTime * this.curlConfig.scrollSpeed,
            _tmpVec,
          );
          const cs = this.curlConfig.strength * dt;
          vx += _tmpVec.x * cs;
          vy += _tmpVec.y * cs;
          vz += _tmpVec.z * cs;
        }
        if (this.vortexConfig) {
          const rx = this.px[i];
          const rz = this.pz[i];
          const rLen = Math.sqrt(rx * rx + rz * rz) + 1e-4;
          const tx = -rz / rLen;
          const tz = rx / rLen;
          const vs = this.vortexConfig.strength * dt;
          const vp = this.vortexConfig.pull * dt;
          vx += (tx * vs - (rx / rLen) * vp);
          vz += (tz * vs - (rz / rLen) * vp);
        }
        if (dragFactor !== 1.0) {
          vx *= dragFactor;
          vy *= dragFactor;
          vz *= dragFactor;
        }
        this.vx[i] = vx;
        this.vy[i] = vy;
        this.vz[i] = vz;
        this.px[i] += vx * dt;
        this.py[i] += vy * dt;
        this.pz[i] += vz * dt;
        const normAgeStep = Math.min(1, Math.max(0, nextAge / Math.max(1e-4, maxLife)));
        const spinRateRad = this.spinOverLifeExpr
          ? evalScalarExpr(this.spinOverLifeExpr, normAgeStep, params) * DEG2RAD
          : 0;
        const dAngle = (this.rotVel[i] + spinRateRad) * dt;
        this.rot[i] += dAngle;
        if (this.renderMode === 'mesh' && Math.abs(dAngle) > 1e-6) {
          _spinAxisVec.set(this.spinAxis[0], this.spinAxis[1], this.spinAxis[2]);
          _baseQuat.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
          _rollQuat.setFromAxisAngle(_spinAxisVec, dAngle);
          _baseQuat.multiply(_rollQuat).normalize();
          this.qx[i] = _baseQuat.x;
          this.qy[i] = _baseQuat.y;
          this.qz[i] = _baseQuat.z;
          this.qw[i] = _baseQuat.w;
        }
      }

      i++;
    }

    // 3) Upload GPU instanced buffers (skipped in headless mode)
    if (this.headless || !this.instancedMesh || !this.matHandle) {
      return;
    }

    this.instancedMesh.count = this.activeCount;
    this.instancedMesh.visible = this.activeCount > 0;
    if (this.activeCount === 0) return;

    this.matHandle.update(layerTime, normalizedLayerAge, params, intensityMultiplier);

    ownerGroup.updateWorldMatrix(true, false);
    ownerGroup.matrixWorld.decompose(_worldPos, _worldQuat, _worldScale);
    _invWorldQuat.copy(_worldQuat).invert();
    _invWorldMat.copy(ownerGroup.matrixWorld).invert();

    if (this.renderMode === 'billboard') {
      if (camera) camera.getWorldQuaternion(_localCamQuat);
      else _localCamQuat.identity();
      // Keep the facing base separate from the per-particle roll result. If
      // they alias, rolls accumulate across slots and jump when one is recycled.
      _localCamQuat.premultiply(_invWorldQuat);
    }

    // Camera position in emitter local space (for stretched billboard facing)
    let camLocalX = 0;
    let camLocalY = 0;
    let camLocalZ = 5;
    if (camera && this.renderMode === 'stretchedBillboard') {
      camera.getWorldPosition(_tmpVec);
      if (this.space === 'local') {
        _tmpVec.applyMatrix4(_invWorldMat);
      }
      camLocalX = _tmpVec.x;
      camLocalY = _tmpVec.y;
      camLocalZ = _tmpVec.z;
    }

    const colArr = this.colorAttr!.array as Float32Array;
    const c1Arr = this.c1Attr!.array as Float32Array;
    const c2Arr = this.c2Attr!.array as Float32Array;
    const flipArr = this.flipAttr!.array as Float32Array;

    for (let idx = 0; idx < this.activeCount; idx++) {
      const normAge = Math.min(1, Math.max(0, this.age[idx] / Math.max(1e-4, this.life[idx])));
      const sizeScale = this.sizeOverLifeExpr
        ? Math.max(0, evalScalarExpr(this.sizeOverLifeExpr, normAge, params))
        : 1.0;
      const sz = Math.max(1e-4, this.baseSize[idx] * sizeScale * scaleMultiplier);

      _pos.set(this.px[idx], this.py[idx], this.pz[idx]);
      if (this.space === 'world') {
        // Transform world-space particle into ownerGroup local space so InstancedMesh stays attached
        _pos.applyMatrix4(_invWorldMat);
      }

      if (this.renderMode === 'billboard') {
        _rollQuat.setFromAxisAngle(_zAxis, this.rot[idx]);
        _quat.copy(_localCamQuat).multiply(_rollQuat);
        _scale.set(sz, sz, sz);
        _mat4.compose(_pos, _quat, _scale);
      } else if (this.renderMode === 'horizontalBillboard') {
        _rollQuat.setFromAxisAngle(_yAxis, this.rot[idx]);
        _quat.copy(_rollQuat).multiply(_flatQuat);
        _scale.set(sz, sz, sz);
        _mat4.compose(_pos, _quat, _scale);
      } else if (this.renderMode === 'stretchedBillboard') {
        _velDir.set(this.vx[idx], this.vy[idx], this.vz[idx]);
        if (this.space === 'world') {
          _velDir.applyQuaternion(_invWorldQuat);
        }
        const speed = _velDir.length();
        if (speed > 1e-4) {
          _velDir.divideScalar(speed);
        } else {
          _velDir.set(0, 1, 0);
        }
        _toCam.set(
          camLocalX - _pos.x,
          camLocalY - _pos.y,
          camLocalZ - _pos.z,
        );
        if (_toCam.lengthSq() > 1e-6) _toCam.normalize();
        else _toCam.set(0, 0, 1);

        _right.crossVectors(_velDir, _toCam);
        if (_right.lengthSq() < 1e-5) {
          _right.set(1, 0, 0);
        } else {
          _right.normalize();
        }
        _fwd.crossVectors(_right, _velDir).normalize();
        _rotMat.makeBasis(_right, _velDir, _fwd);
        _quat.setFromRotationMatrix(_rotMat);
        const stretchedLen = sz * Math.max(1.0, this.lengthScale + speed * this.velocityScale * 10.0);
        _scale.set(sz, stretchedLen, sz);
        _mat4.compose(_pos, _quat, _scale);
      } else {
        // Mesh particle (uses full 3D orientation quaternion + local-axis spin)
        _quat.set(this.qx[idx], this.qy[idx], this.qz[idx], this.qw[idx]);
        _scale.set(sz, sz, sz);
        _mat4.compose(_pos, _quat, _scale);
      }

      this.instancedMesh.setMatrixAt(idx, _mat4);

      // Color over life
      let cr = this.baseR[idx];
      let cg = this.baseG[idx];
      let cb = this.baseB[idx];
      let ca = this.baseA[idx];
      if (this.colorOverLifeExpr) {
        evalColorExpr(this.colorOverLifeExpr, normAge, _tmpColor, params);
        cr *= _tmpColor.r;
        cg *= _tmpColor.g;
        cb *= _tmpColor.b;
        ca *= _tmpColor.a;
      }
      const o4 = idx * 4;
      colArr[o4] = cr;
      colArr[o4 + 1] = cg;
      colArr[o4 + 2] = cb;
      colArr[o4 + 3] = ca;

      // Custom data 1 & 2
      c1Arr[o4] = this.c1[o4];
      c1Arr[o4 + 1] = this.c1[o4 + 1];
      c1Arr[o4 + 2] = this.c1[o4 + 2];
      c1Arr[o4 + 3] = this.c1[o4 + 3];

      c2Arr[o4] = this.c2[o4];
      c2Arr[o4 + 1] = this.c2[o4 + 1];
      c2Arr[o4 + 2] = this.c2[o4 + 2];
      c2Arr[o4 + 3] = this.c2[o4 + 3];

      for (let cm = 0; cm < this.customOverLife.length; cm++) {
        const entry = this.customOverLife[cm];
        const val = evalScalarExpr(entry.curve, normAge, params);
        if (entry.channel < 4) {
          c1Arr[o4 + entry.channel] = val;
        } else {
          c2Arr[o4 + (entry.channel - 4)] = val;
        }
      }

      // SubUV frame
      if (this.subUvRange) {
        flipArr[idx] =
          this.subUvRange[0] +
          (this.subUvRange[1] - this.subUvRange[0]) * normAge;
      } else {
        flipArr[idx] = this.flip[idx];
      }
    }

    this.instancedMesh.instanceMatrix.needsUpdate = true;
    this.colorAttr!.needsUpdate = true;
    this.c1Attr!.needsUpdate = true;
    this.c2Attr!.needsUpdate = true;
    this.flipAttr!.needsUpdate = true;
  }

  private spawnOne(
    normalizedLayerAge: number,
    ownerGroup: THREE.Object3D,
    params: VfxParamValues,
    scaleMultiplier: number,
  ): void {
    if (this.activeCount >= this.maxParticles) return;
    const idx = this.activeCount++;

    evalVec3Expr(this.emitterPosExpr, normalizedLayerAge, _tmpVec, params, this.prng);
    const emitOriginX = _tmpVec.x;
    const emitOriginY = _tmpVec.y;
    const emitOriginZ = _tmpVec.z;
    let x = emitOriginX;
    let y = emitOriginY;
    let z = emitOriginZ;
    let vx = 0;
    let vy = 0;
    let vz = 0;

    // Shape & velocity init modules
    for (let m = 0; m < this.initModules.length; m++) {
      const mod = this.initModules[m];
      switch (mod.type) {
        case 'shapePoint': {
          const off = Array.isArray(mod.offset) ? mod.offset : [0, 0, 0];
          x += Number(off[0] ?? 0);
          y += Number(off[1] ?? 0);
          z += Number(off[2] ?? 0);
          break;
        }
        case 'shapeSphere': {
          const r = Number(mod.radius ?? 0.5) * scaleMultiplier;
          const surfaceOnly = Boolean(mod.surfaceOnly);
          const u = this.prng.next();
          const v = this.prng.next();
          const theta = u * Math.PI * 2;
          const phi = Math.acos(2 * v - 1);
          const dist = surfaceOnly ? r : r * Math.cbrt(this.prng.next());
          let sx = Math.sin(phi) * Math.cos(theta) * dist;
          let sy = Math.cos(phi) * dist;
          let sz = Math.sin(phi) * Math.sin(theta) * dist;
          const hemi = typeof mod.hemisphere === 'string' ? mod.hemisphere : 'none';
          if (hemi === 'x' || hemi === '+x') sx = Math.abs(sx);
          else if (hemi === '-x') sx = -Math.abs(sx);
          else if (hemi === 'y' || hemi === '+y') sy = Math.abs(sy);
          else if (hemi === '-y') sy = -Math.abs(sy);
          else if (hemi === 'z' || hemi === '+z') sz = Math.abs(sz);
          else if (hemi === '-z') sz = -Math.abs(sz);
          const ns = Array.isArray(mod.nonUniformScale) ? mod.nonUniformScale : [1, 1, 1];
          sx *= Number(ns[0] ?? 1);
          sy *= Number(ns[1] ?? 1);
          sz *= Number(ns[2] ?? 1);
          const off = Array.isArray(mod.offset) ? mod.offset : [0, 0, 0];
          x += sx + Number(off[0] ?? 0) * scaleMultiplier;
          y += sy + Number(off[1] ?? 0) * scaleMultiplier;
          z += sz + Number(off[2] ?? 0) * scaleMultiplier;
          break;
        }
        case 'shapeBox': {
          const sz = Array.isArray(mod.size) ? mod.size : [1, 1, 1];
          const off = Array.isArray(mod.offset) ? mod.offset : [0, 0, 0];
          x += this.prng.signed() * 0.5 * Number(sz[0] ?? 1) * scaleMultiplier + Number(off[0] ?? 0);
          y += this.prng.signed() * 0.5 * Number(sz[1] ?? 1) * scaleMultiplier + Number(off[1] ?? 0);
          z += this.prng.signed() * 0.5 * Number(sz[2] ?? 1) * scaleMultiplier + Number(off[2] ?? 0);
          break;
        }
        case 'shapeCone': {
          const ang = (Number(mod.angleDeg ?? 30) * DEG2RAD) * this.prng.next();
          const az = this.prng.next() * Math.PI * 2;
          const rad = Number(mod.radius ?? 0.15) * Math.sqrt(this.prng.next()) * scaleMultiplier;
          const h = Number(mod.height ?? 0) * this.prng.next() * scaleMultiplier;
          const off = Array.isArray(mod.offset) ? mod.offset : [0, 0, 0];
          x += Math.cos(az) * (rad + Math.tan(ang) * h) + Number(off[0] ?? 0);
          y += h + Number(off[1] ?? 0);
          z += Math.sin(az) * (rad + Math.tan(ang) * h) + Number(off[2] ?? 0);
          break;
        }
        case 'shapeRing': {
          const r = Number(mod.radius ?? 0.6) * scaleMultiplier;
          const thick = Number(mod.thickness ?? 0.05) * scaleMultiplier;
          const az = this.prng.next() * Math.PI * 2;
          const rr = r + this.prng.signed() * thick;
          const off = Array.isArray(mod.offset) ? mod.offset : [0, 0, 0];
          x += Math.cos(az) * rr + Number(off[0] ?? 0);
          y += Number(off[1] ?? 0);
          z += Math.sin(az) * rr + Number(off[2] ?? 0);
          break;
        }
        case 'shapeArc': {
          const r = Number(mod.radius ?? 1.2) * scaleMultiplier;
          const span = Number(mod.angleDeg ?? 130) * DEG2RAD;
          const startA = Number(mod.startAngleDeg ?? -65) * DEG2RAD;
          const thick = Number(mod.thickness ?? 0.12) * scaleMultiplier;
          const az = startA + this.prng.next() * span;
          const rr = r + this.prng.signed() * thick;
          const off = Array.isArray(mod.offset) ? mod.offset : [0, 0, 0];
          x += Math.cos(az) * rr + Number(off[0] ?? 0);
          y += this.prng.signed() * thick * 0.5 + Number(off[1] ?? 0);
          z += Math.sin(az) * rr + Number(off[2] ?? 0);
          break;
        }
        case 'velocityDirectional': {
          const dirArr = Array.isArray(mod.direction) ? mod.direction : [0, 1, 0];
          _tmpVec.set(Number(dirArr[0] ?? 0), Number(dirArr[1] ?? 1), Number(dirArr[2] ?? 0));
          if (_tmpVec.lengthSq() > 1e-6) _tmpVec.normalize();
          else _tmpVec.set(0, 1, 0);
          const spread = Number(mod.spreadDeg ?? 18) * DEG2RAD;
          if (spread > 1e-4) {
            const az = this.prng.next() * Math.PI * 2;
            const coneAngle = this.prng.next() * spread;
            const sinC = Math.sin(coneAngle);
            const cosC = Math.cos(coneAngle);
            // Orthonormal basis around _tmpVec
            if (Math.abs(_tmpVec.y) < 0.92) _right.crossVectors(_yAxis, _tmpVec).normalize();
            else _right.crossVectors(_xAxis, _tmpVec).normalize();
            _fwd.crossVectors(_tmpVec, _right).normalize();
            _tmpVec
              .multiplyScalar(cosC)
              .addScaledVector(_right, Math.cos(az) * sinC)
              .addScaledVector(_fwd, Math.sin(az) * sinC)
              .normalize();
          }
          const spd = evalScalarExpr(
            compileScalarExpr(mod.speed as VfxScalarExpr | undefined, 3.0),
            normalizedLayerAge,
            params,
            this.prng,
          ) * scaleMultiplier;
          vx += _tmpVec.x * spd;
          vy += _tmpVec.y * spd;
          vz += _tmpVec.z * spd;
          break;
        }
        case 'velocityBox': {
          const mn = Array.isArray(mod.min) ? mod.min : [-1, -1, -1];
          const mx = Array.isArray(mod.max) ? mod.max : [1, 1, 1];
          const rx = Number(mn[0] ?? 0) + this.prng.next() * (Number(mx[0] ?? 0) - Number(mn[0] ?? 0));
          const ry = Number(mn[1] ?? 0) + this.prng.next() * (Number(mx[1] ?? 0) - Number(mn[1] ?? 0));
          const rz = Number(mn[2] ?? 0) + this.prng.next() * (Number(mx[2] ?? 0) - Number(mn[2] ?? 0));
          vx += rx * scaleMultiplier;
          vy += ry * scaleMultiplier;
          vz += rz * scaleMultiplier;
          break;
        }
        case 'velocityRadial': {
          const org = Array.isArray(mod.origin) ? mod.origin : [0, 0, 0];
          _tmpVec.set(
            x - (emitOriginX + Number(org[0] ?? 0)),
            y - (emitOriginY + Number(org[1] ?? 0)),
            z - (emitOriginZ + Number(org[2] ?? 0)),
          );
          if (_tmpVec.lengthSq() < 1e-6) {
            // Isotropic uniform 3D sphere direction
            const cosPhi = this.prng.signed();
            const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
            const az = this.prng.next() * Math.PI * 2;
            _tmpVec.set(Math.cos(az) * sinPhi, cosPhi, Math.sin(az) * sinPhi);
          } else {
            _tmpVec.normalize();
          }
          const upBias = Number(mod.upwardBias ?? 0.25);
          if (Math.abs(upBias) > 1e-5) {
            _tmpVec.y += upBias;
            if (_tmpVec.lengthSq() > 1e-6) _tmpVec.normalize();
          }
          const spd = evalScalarExpr(
            compileScalarExpr(mod.speed as VfxScalarExpr | undefined, 3.5),
            normalizedLayerAge,
            params,
            this.prng,
          ) * scaleMultiplier;
          vx += _tmpVec.x * spd;
          vy += _tmpVec.y * spd;
          vz += _tmpVec.z * spd;
          break;
        }
      }
    }

    if (this.space === 'world') {
      ownerGroup.updateWorldMatrix(true, false);
      _tmpVec.set(x, y, z).applyMatrix4(ownerGroup.matrixWorld);
      x = _tmpVec.x;
      y = _tmpVec.y;
      z = _tmpVec.z;
      ownerGroup.matrixWorld.decompose(_worldPos, _worldQuat, _worldScale);
      _tmpVec.set(vx, vy, vz).applyQuaternion(_worldQuat);
      vx = _tmpVec.x;
      vy = _tmpVec.y;
      vz = _tmpVec.z;
      x -= this.slideX;
      y -= this.slideY;
      z -= this.slideZ;
    }

    this.px[idx] = x;
    this.py[idx] = y;
    this.pz[idx] = z;
    this.vx[idx] = vx;
    this.vy[idx] = vy;
    this.vz[idx] = vz;
    this.ivx[idx] = vx;
    this.ivy[idx] = vy;
    this.ivz[idx] = vz;
    this.age[idx] = 0;
    this.life[idx] = Math.max(0.02, evalScalarExpr(this.lifetimeExpr, normalizedLayerAge, params, this.prng));
    this.baseSize[idx] = Math.max(0.004, evalScalarExpr(this.sizeExpr, normalizedLayerAge, params, this.prng));
    const initRotRad = evalScalarExpr(this.rotAngleExpr, normalizedLayerAge, params, this.prng) * DEG2RAD;
    this.rot[idx] = initRotRad;
    this.rotVel[idx] = evalScalarExpr(this.rotVelExpr, normalizedLayerAge, params, this.prng) * DEG2RAD;

    if (this.orientation3DConfig) {
      if (this.orientation3DConfig.mode === 'randomSphere') {
        // Uniform random SO(3) orientation via Shoemake's quaternion method (deterministic via PRNG)
        const u1 = this.prng.next();
        const u2 = this.prng.next() * Math.PI * 2;
        const u3 = this.prng.next() * Math.PI * 2;
        const r1 = Math.sqrt(Math.max(0, 1 - u1));
        const r2 = Math.sqrt(Math.max(0, u1));
        this.qx[idx] = r1 * Math.sin(u2);
        this.qy[idx] = r1 * Math.cos(u2);
        this.qz[idx] = r2 * Math.sin(u3);
        this.qw[idx] = r2 * Math.cos(u3);
      } else {
        const [ex, ey, ez] = this.orientation3DConfig.eulerDeg;
        _euler.set(ex * DEG2RAD, ey * DEG2RAD, ez * DEG2RAD, 'YXZ');
        _baseQuat.setFromEuler(_euler);
        this.qx[idx] = _baseQuat.x;
        this.qy[idx] = _baseQuat.y;
        this.qz[idx] = _baseQuat.z;
        this.qw[idx] = _baseQuat.w;
      }
    } else {
      _baseQuat.setFromAxisAngle(_yAxis, initRotRad);
      this.qx[idx] = _baseQuat.x;
      this.qy[idx] = _baseQuat.y;
      this.qz[idx] = _baseQuat.z;
      this.qw[idx] = _baseQuat.w;
    }

    if (this.initColorExpr) {
      evalColorExpr(this.initColorExpr, normalizedLayerAge, _tmpColor, params);
      const hdr = Math.max(0, evalScalarExpr(this.initColorHdrExpr, normalizedLayerAge, params, this.prng));
      this.baseR[idx] = _tmpColor.r * hdr;
      this.baseG[idx] = _tmpColor.g * hdr;
      this.baseB[idx] = _tmpColor.b * hdr;
      this.baseA[idx] = _tmpColor.a;
    } else {
      this.baseR[idx] = 1;
      this.baseG[idx] = 1;
      this.baseB[idx] = 1;
      this.baseA[idx] = 1;
    }

    const o4 = idx * 4;
    if (this.initCustom1Exprs) {
      this.c1[o4] = evalScalarExpr(this.initCustom1Exprs[0], normalizedLayerAge, params, this.prng);
      this.c1[o4 + 1] = evalScalarExpr(this.initCustom1Exprs[1], normalizedLayerAge, params, this.prng);
      this.c1[o4 + 2] = evalScalarExpr(this.initCustom1Exprs[2], normalizedLayerAge, params, this.prng);
      this.c1[o4 + 3] = evalScalarExpr(this.initCustom1Exprs[3], normalizedLayerAge, params, this.prng);
    } else {
      this.c1[o4] = 0;
      this.c1[o4 + 1] = 0;
      this.c1[o4 + 2] = 0;
      this.c1[o4 + 3] = 1;
    }

    if (this.initCustom2Exprs) {
      this.c2[o4] = evalScalarExpr(this.initCustom2Exprs[0], normalizedLayerAge, params, this.prng);
      this.c2[o4 + 1] = evalScalarExpr(this.initCustom2Exprs[1], normalizedLayerAge, params, this.prng);
      this.c2[o4 + 2] = evalScalarExpr(this.initCustom2Exprs[2], normalizedLayerAge, params, this.prng);
      this.c2[o4 + 3] = evalScalarExpr(this.initCustom2Exprs[3], normalizedLayerAge, params, this.prng);
    } else {
      this.c2[o4] = 0;
      this.c2[o4 + 1] = 0;
      this.c2[o4 + 2] = 0;
      this.c2[o4 + 3] = 0;
    }
    if (this.uvFlipConfig) {
      if (this.uvFlipConfig.randomU) {
        this.c2[o4 + 2] = this.prng.next() < 0.5 ? -1 : 1;
      }
      if (this.uvFlipConfig.randomV) {
        this.c2[o4 + 3] = this.prng.next() < 0.5 ? -1 : 1;
      }
    }

    this.flip[idx] = 0;
  }

  public dispose(): void {
    this.geometry?.dispose();
    this.matHandle?.dispose();
  }
}
