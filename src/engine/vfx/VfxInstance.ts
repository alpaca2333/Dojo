import * as THREE from 'three';
import { LightLayerRuntime } from './LightLayerRuntime';
import { MeshLayerRuntime } from './MeshLayerRuntime';
import { ParticleEmitterRuntime } from './ParticleEmitterRuntime';
import {
  VfxProceduralLayerInstance,
  getProceduralVfxLayerDef,
} from './VfxProceduralRegistry';
import {
  VfxDocument,
  VfxLayerDoc,
  VfxRibbonLayerDoc,
} from './VfxTypes';
import { VfxTextureResolver } from './VfxUberMaterial';
import {
  VfxParamValues,
  buildDefaultParamValues,
} from './VfxValueEval';

export interface VfxRibbonRuntimeLike {
  readonly id: string;
  readonly object3d: THREE.Object3D | null;
  readonly usesDepth: boolean;
  setAnchorPair(startWorld: THREE.Vector3 | null, endWorld: THREE.Vector3 | null): void;
  reset(): void;
  update(
    dt: number,
    layerTime: number,
    normalizedAge: number,
    canEmit: boolean,
    ownerGroup: THREE.Object3D,
    camera: THREE.Camera | null,
    params: VfxParamValues,
    intensityMultiplier: number,
  ): void;
  getActiveSegmentCount(): number;
  dispose(): void;
}

export type RibbonLayerFactory = (
  doc: VfxRibbonLayerDoc,
  headless: boolean,
  textureResolver?: VfxTextureResolver,
) => VfxRibbonRuntimeLike;

let registeredRibbonFactory: RibbonLayerFactory | null = null;

export function registerRibbonLayerFactory(factory: RibbonLayerFactory): void {
  registeredRibbonFactory = factory;
}

export interface VfxInstanceOptions {
  headless?: boolean;
  seed?: number;
  loop?: boolean;
  playbackSpeed?: number;
  intensity?: number;
  scale?: number;
  autoDestroy?: boolean;
  params?: VfxParamValues;
  textureResolver?: VfxTextureResolver;
}

interface LayerSlot {
  doc: VfxLayerDoc;
  delay: number;
  duration: number;
  /** Explicit per-layer sub-loop (when undefined, follows system cycle) */
  layerLoop: boolean;
  steppedFps: number;
  mesh?: MeshLayerRuntime;
  particles?: ParticleEmitterRuntime;
  ribbon?: VfxRibbonRuntimeLike;
  light?: LightLayerRuntime;
  procedural?: VfxProceduralLayerInstance;
  prevCycle: number;
}

export interface VfxDeterministicState {
  elapsed: number;
  alive: boolean;
  activeParticles: number;
  particleDigest: number;
}

/**
 * Live playback instance of a single `VfxDocument`.
 * Owns its GPU meshes/buffers/materials and disposes everything cleanly on `dispose()`.
 */
export class VfxInstance {
  public readonly group = new THREE.Group();
  public readonly doc: VfxDocument;
  public readonly headless: boolean;
  public readonly autoDestroy: boolean;

  private readonly params: VfxParamValues;
  private readonly layers: LayerSlot[] = [];
  private readonly baseSeed: number;
  private loop: boolean;
  private playbackSpeed: number;
  private intensityMultiplier: number;
  private scaleMultiplier: number;

  private elapsed = 0;
  private prevSystemCycle = 0;
  private stopping = false;
  private alive = true;
  private disposed = false;
  private _hasDepthLayers = false;

  // Optional parent / bone attachment managed by VfxWorldRuntime
  public attachTarget: THREE.Object3D | null = null;
  public secondaryAttachTarget: THREE.Object3D | null = null;
  public attachOffset = new THREE.Vector3();
  public attachEuler = new THREE.Euler();

  constructor(doc: VfxDocument, options: VfxInstanceOptions = {}) {
    this.doc = doc;
    this.headless = Boolean(options.headless);
    this.autoDestroy = options.autoDestroy ?? !doc.loop;
    this.baseSeed = Math.floor(options.seed ?? 1337);
    this.loop = options.loop ?? doc.loop;
    this.playbackSpeed = options.playbackSpeed ?? doc.playbackSpeed ?? 1.0;
    this.intensityMultiplier = options.intensity ?? 1.0;
    this.scaleMultiplier = options.scale ?? 1.0;
    this.params = buildDefaultParamValues(doc.params ?? {}, options.params);

    this.group.name = `VfxInstance:${doc.name}`;

    for (let i = 0; i < doc.layers.length; i++) {
      const layerDoc = doc.layers[i];
      if (layerDoc.enabled === false) continue;

      const delay = Math.max(0, layerDoc.timing?.delay ?? 0);
      const duration = Math.max(
        0.02,
        layerDoc.timing?.duration ?? Math.max(0.05, doc.duration - delay),
      );
      const layerLoop = layerDoc.timing?.loop === true;
      const steppedFps = layerDoc.steppedFps ?? doc.steppedFps ?? 0;

      const slot: LayerSlot = {
        doc: layerDoc,
        delay,
        duration,
        layerLoop,
        steppedFps,
        prevCycle: 0,
      };

      if (layerDoc.kind === 'mesh') {
        const runtime = new MeshLayerRuntime(
          layerDoc,
          this.headless,
          options.textureResolver,
        );
        slot.mesh = runtime;
        if (runtime.mesh) this.group.add(runtime.mesh);
        if (runtime.usesDepth) this._hasDepthLayers = true;
      } else if (layerDoc.kind === 'particles') {
        const runtime = new ParticleEmitterRuntime(
          layerDoc,
          this.baseSeed + (i + 1) * 7919,
          this.headless,
          options.textureResolver,
        );
        slot.particles = runtime;
        if (runtime.object3d) this.group.add(runtime.object3d);
        if (runtime.usesDepth) this._hasDepthLayers = true;
      } else if (layerDoc.kind === 'ribbon') {
        if (registeredRibbonFactory) {
          const runtime = registeredRibbonFactory(
            layerDoc,
            this.headless,
            options.textureResolver,
          );
          slot.ribbon = runtime;
          if (runtime.object3d) this.group.add(runtime.object3d);
          if (runtime.usesDepth) this._hasDepthLayers = true;
        }
      } else if (layerDoc.kind === 'light') {
        const runtime = new LightLayerRuntime(layerDoc, this.headless);
        slot.light = runtime;
        if (runtime.light) this.group.add(runtime.light);
      } else if (layerDoc.kind === 'procedural') {
        const def = getProceduralVfxLayerDef(layerDoc.proceduralType);
        if (def) {
          const inst = def.create({
            headless: this.headless,
            seed: this.baseSeed + (i + 1) * 3571,
            params: this.params,
            props: { ...def.defaultProps, ...(layerDoc.props ?? {}) },
          });
          slot.procedural = inst;
          if (inst.object3d) this.group.add(inst.object3d);
        }
      }

      this.layers.push(slot);
    }

    // Evaluate frame 0 immediately so initial pose & shader uniforms are valid
    this.update(0, null);
  }

  public get hasDepthLayers(): boolean {
    return this._hasDepthLayers;
  }

  public get isAlive(): boolean {
    return this.alive && !this.disposed;
  }

  public getElapsedTime(): number {
    return this.elapsed;
  }

  /**
   * Editor-only kick arc. World-space SpawnPerUnit trails stay empty until the
   * owner moves; the asset preview uses this so the streak is visible without
   * a gameplay parent. Scene instances leave it off.
   */
  private previewArc: { speed: number; radius: number; swing: number } | null = null;

  public enablePreviewKickArc(enable: boolean): void {
    this.previewArc = enable ? { speed: 8, radius: 1.9, swing: 0.52 } : null;
  }

  private applyPreviewKickArc(): void {
    const arc = this.previewArc;
    if (!arc) return;
    const sysDuration = Math.max(0.05, this.doc.duration);
    const cycleTime =
      this.loop && !this.stopping ? this.elapsed % sysDuration : this.elapsed;
    const travel = Math.min(cycleTime, arc.swing);
    const ang = (travel * arc.speed) / arc.radius;
    this.group.position.set(Math.sin(ang) * arc.radius, 0, (1 - Math.cos(ang)) * arc.radius);
    // In Three.js right-handed Y-up, Euler(0, -ang, 0) aligns local +X with arc tangent (cos(ang), 0, sin(ang)).
    this.group.rotation.set(0, -ang, 0);
  }

  public setParam(name: string, value: unknown): void {
    this.params[name] = value;
  }

  public setIntensity(intensity: number): void {
    this.intensityMultiplier = Math.max(0, intensity);
  }

  public setScale(scale: number): void {
    this.scaleMultiplier = Math.max(0.01, scale);
  }

  public setPlaybackSpeed(speed: number): void {
    this.playbackSpeed = Math.max(0, speed);
  }

  public setLoop(loop: boolean): void {
    this.loop = loop;
  }

  public setRibbonAnchors(
    startWorld: THREE.Vector3 | null,
    endWorld: THREE.Vector3 | null,
  ): void {
    for (const slot of this.layers) {
      slot.ribbon?.setAnchorPair(startWorld, endWorld);
    }
  }

  public stop(options?: { graceful?: boolean }): void {
    if (options?.graceful === false) {
      this.alive = false;
      this.group.visible = false;
      return;
    }
    this.stopping = true;
    this.loop = false;
  }

  public restart(seedOverride?: number): void {
    this.elapsed = 0;
    this.prevSystemCycle = 0;
    this.stopping = false;
    this.alive = true;
    this.group.visible = true;
    if (this.previewArc) {
      this.applyPreviewKickArc();
    }
    const s = seedOverride !== undefined ? Math.floor(seedOverride) : this.baseSeed;
    for (let i = 0; i < this.layers.length; i++) {
      const slot = this.layers[i];
      slot.prevCycle = 0;
      slot.particles?.reset(s + (i + 1) * 7919);
      slot.ribbon?.reset();
    }
  }

  /**
   * Deterministic timeline seek: resets simulation and advances in fixed 1/60s increments
   * so timeline scrubbing and MCP contact-sheet captures match live playback identically.
   */
  public seek(targetTime: number, camera: THREE.Camera | null = null): void {
    const clamped = Math.max(0, targetTime);
    this.restart();
    const fixedDt = 1 / 60;
    let rem = clamped;
    let safety = 0;
    while (rem > 1e-5 && safety < 2400) {
      const stepDt = Math.min(rem, fixedDt);
      this.update(stepDt, camera);
      rem -= stepDt;
      safety++;
    }
    if (clamped === 0) {
      this.update(0, camera);
    }
  }

  public update(rawDt: number, camera: THREE.Camera | null): void {
    if (this.disposed || !this.alive) return;

    const dt = Math.max(0, rawDt) * this.playbackSpeed;
    this.elapsed += dt;
    this.applyPreviewKickArc();

    const paramIntensity =
      typeof this.params.intensity === 'number' && Number.isFinite(this.params.intensity)
        ? this.params.intensity
        : 1.0;
    const paramScale =
      typeof this.params.scale === 'number' && Number.isFinite(this.params.scale)
        ? this.params.scale
        : 1.0;
    const effIntensity = this.intensityMultiplier * paramIntensity;
    const effScale = this.scaleMultiplier * paramScale;

    const sysDuration = Math.max(0.05, this.doc.duration);
    const sysCycle =
      this.loop && !this.stopping ? Math.floor(this.elapsed / sysDuration) : 0;
    const sysCycleWrapped = sysCycle !== this.prevSystemCycle;
    if (sysCycleWrapped) {
      this.prevSystemCycle = sysCycle;
    }
    const sysLocalTime =
      this.loop && !this.stopping ? this.elapsed % sysDuration : this.elapsed;

    let anyLayerStillActive = false;

    for (let i = 0; i < this.layers.length; i++) {
      const slot = this.layers[i];
      if (sysCycleWrapped) {
        slot.prevCycle = 0;
        slot.particles?.resetLoopCycle();
        slot.ribbon?.reset();
      }

      const rawLocalT = sysLocalTime - slot.delay;
      const inDelay = rawLocalT < 0;

      let localT = Math.max(0, rawLocalT);
      let activeWindow = !inDelay && !this.stopping;

      if (!inDelay) {
        if (slot.layerLoop && !this.stopping) {
          const cycle = Math.floor(localT / slot.duration);
          localT = localT % slot.duration;
          if (cycle !== slot.prevCycle) {
            slot.prevCycle = cycle;
            slot.particles?.resetLoopCycle();
            slot.ribbon?.reset();
          }
          activeWindow = true;
        } else if (localT > slot.duration) {
          activeWindow = false;
        }
      }

      // Optional anime stepped FPS quantization for snappy stylized timing
      const evalT =
        slot.steppedFps > 0
          ? Math.floor(localT * slot.steppedFps) / slot.steppedFps
          : localT;
      const normAge = Math.min(1, Math.max(0, evalT / slot.duration));

      if (slot.mesh) {
        slot.mesh.update(activeWindow, evalT, normAge, this.params, effIntensity);
        if (activeWindow) anyLayerStillActive = true;
      } else if (slot.particles) {
        slot.particles.step(
          dt,
          localT,
          normAge,
          activeWindow,
          this.group,
          camera,
          this.params,
          effIntensity,
          effScale,
        );
        if (activeWindow || slot.particles.getActiveParticleCount() > 0) {
          anyLayerStillActive = true;
        }
      } else if (slot.ribbon) {
        slot.ribbon.update(
          dt,
          localT,
          normAge,
          activeWindow,
          this.group,
          camera,
          this.params,
          effIntensity,
        );
        if (activeWindow || slot.ribbon.getActiveSegmentCount() > 0) {
          anyLayerStillActive = true;
        }
      } else if (slot.light) {
        slot.light.update(activeWindow, normAge, this.params, effIntensity);
        if (activeWindow) anyLayerStillActive = true;
      } else if (slot.procedural) {
        slot.procedural.setVisible?.(activeWindow);
        if (activeWindow) {
          slot.procedural.update(dt, evalT, normAge, this.params, effIntensity);
          anyLayerStillActive = true;
        }
      }
    }

    if (!this.loop && !anyLayerStillActive && (this.stopping || this.elapsed >= this.doc.duration)) {
      this.alive = false;
    }
  }

  public getDeterministicState(): VfxDeterministicState {
    let activeParticles = 0;
    let digest = 0;
    for (const slot of this.layers) {
      if (slot.particles) {
        activeParticles += slot.particles.getActiveParticleCount();
        digest += slot.particles.getDeterministicDigest();
      }
    }
    return {
      elapsed: Number(this.elapsed.toFixed(5)),
      alive: this.alive,
      activeParticles,
      particleDigest: Number(digest.toFixed(4)),
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.alive = false;
    for (const slot of this.layers) {
      slot.mesh?.dispose();
      slot.particles?.dispose();
      slot.ribbon?.dispose();
      slot.light?.dispose();
      slot.procedural?.dispose();
    }
    this.layers.length = 0;
    this.group.clear();
  }
}
