import * as THREE from 'three';
import { dojoConsole } from '../ConsoleStore';
import { dojoVfxAssetCache } from './VfxAssetCache';
import './RibbonLayerRuntime';
import { VfxInstance, VfxInstanceOptions } from './VfxInstance';
import { VfxDocument } from './VfxTypes';
import { VfxParamValues } from './VfxValueEval';

export interface VfxSpawnOptions {
  position?: THREE.Vector3 | readonly [number, number, number];
  rotationDeg?: readonly [number, number, number];
  scale?: number;
  intensity?: number;
  loop?: boolean;
  playbackSpeed?: number;
  seed?: number;
  autoDestroy?: boolean;
  params?: VfxParamValues;
  /** Optional parent Object3D (entity or bone) to track in world space */
  parent?: THREE.Object3D | null;
  /** Optional secondary Object3D for dual-socket weapon ribbon trails */
  secondaryAnchor?: THREE.Object3D | null;
  /** Local offset when attached to parent */
  offset?: readonly [number, number, number];
}

export interface VfxHandle {
  readonly id: number;
  readonly assetPath: string;
  readonly isAlive: boolean;
  setParam(name: string, value: unknown): void;
  setIntensity(intensity: number): void;
  setScale(scale: number): void;
  setPosition(x: number, y: number, z: number): void;
  stop(options?: { graceful?: boolean }): void;
  dispose(): void;
}

interface ManagedEntry {
  id: number;
  assetPath: string;
  instance: VfxInstance;
  autoDestroy: boolean;
}

const DEG2RAD = Math.PI / 180;
const _tmpPosA = new THREE.Vector3();
const _tmpPosB = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpOff = new THREE.Vector3();
const _tmpLocalQuat = new THREE.Quaternion();

/**
 * Short-lived VFX runtime container attached to a single `DojoWorld` or `AssetPreviewScene`.
 * Created with the world and completely disposed when the world/PIE ends (zero state leakage).
 */
export class VfxWorldRuntime {
  public readonly rootGroup = new THREE.Group();
  public readonly headless: boolean;

  private readonly entries = new Map<number, ManagedEntry>();
  private readonly pendingLoads = new Set<AbortController>();
  private nextId = 1;
  private disposed = false;

  constructor(scene: THREE.Scene | null, headless = false) {
    this.headless = headless;
    this.rootGroup.name = 'DojoVfxWorldRoot';
    if (scene && !headless) {
      scene.add(this.rootGroup);
    }
  }

  public get activeCount(): number {
    return this.entries.size;
  }

  public hasDepthVfx(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.instance.isAlive && entry.instance.hasDepthLayers) {
        return true;
      }
    }
    return false;
  }

  /**
   * Synchronously spawns a VFX instance from an already-loaded `VfxDocument`.
   */
  public spawnFromDoc(
    doc: VfxDocument,
    assetPath: string,
    options: VfxSpawnOptions = {},
  ): VfxHandle {
    const id = this.nextId++;
    const instOpts: VfxInstanceOptions = {
      headless: this.headless,
      seed: options.seed ?? 1337 + id * 31,
      loop: options.loop,
      playbackSpeed: options.playbackSpeed,
      intensity: options.intensity,
      scale: options.scale,
      autoDestroy: options.autoDestroy,
      params: options.params,
      textureResolver: (uri) => dojoVfxAssetCache.resolveExternalTexture(uri),
    };

    const instance = new VfxInstance(doc, instOpts);
    this.applyInitialTransform(instance, options);
    this.rootGroup.add(instance.group);

    const managed: ManagedEntry = {
      id,
      assetPath,
      instance,
      autoDestroy: options.autoDestroy ?? !doc.loop,
    };
    this.entries.set(id, managed);

    return this.makeHandle(managed);
  }

  /**
   * Spawns a VFX asset by path (e.g. `"vfx/VFX_FireSlash.dvfx.json"`).
   * If already cached, mounts immediately; otherwise loads asynchronously and cancels cleanly on dispose.
   */
  public spawn(assetPath: string, options: VfxSpawnOptions = {}): VfxHandle {
    const cleanPath = assetPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const cachedDoc = dojoVfxAssetCache.getDocCopySync(cleanPath);
    if (cachedDoc) {
      return this.spawnFromDoc(cachedDoc, cleanPath, options);
    }

    const id = this.nextId++;
    let resolvedEntry: ManagedEntry | null = null;
    let pendingStopped = false;
    let pendingGraceful = true;
    const queuedParams: Record<string, unknown> = {};
    let queuedPos: [number, number, number] | null = null;
    let queuedIntensity: number | null = null;
    let queuedScale: number | null = null;

    const ac = new AbortController();
    this.pendingLoads.add(ac);

    void dojoVfxAssetCache
      .get(cleanPath, ac.signal)
      .then((cached) => {
        this.pendingLoads.delete(ac);
        if (this.disposed || ac.signal.aborted) return;
        if (pendingStopped && !pendingGraceful) return;

        const instOpts: VfxInstanceOptions = {
          headless: this.headless,
          seed: options.seed ?? 1337 + id * 31,
          loop: options.loop,
          playbackSpeed: options.playbackSpeed,
          intensity: queuedIntensity ?? options.intensity,
          scale: queuedScale ?? options.scale,
          autoDestroy: options.autoDestroy,
          params: { ...(options.params ?? {}), ...queuedParams },
          textureResolver: (uri) => dojoVfxAssetCache.resolveExternalTexture(uri),
        };
        const instance = new VfxInstance(cached.doc, instOpts);
        this.applyInitialTransform(instance, options);
        if (queuedPos) {
          instance.group.position.set(queuedPos[0], queuedPos[1], queuedPos[2]);
        }
        if (pendingStopped) {
          instance.stop({ graceful: pendingGraceful });
        }
        this.rootGroup.add(instance.group);
        resolvedEntry = {
          id,
          assetPath: cleanPath,
          instance,
          autoDestroy: options.autoDestroy ?? !cached.doc.loop,
        };
        this.entries.set(id, resolvedEntry);
      })
      .catch((err) => {
        this.pendingLoads.delete(ac);
        if (ac.signal.aborted || this.disposed) return;
        dojoConsole.warn(
          'assets',
          'VfxWorldRuntime',
          `Failed to load "${cleanPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      });

    return {
      id,
      assetPath: cleanPath,
      get isAlive() {
        return resolvedEntry ? resolvedEntry.instance.isAlive : !pendingStopped;
      },
      setParam(name, value) {
        if (resolvedEntry) resolvedEntry.instance.setParam(name, value);
        else queuedParams[name] = value;
      },
      setIntensity(intensity) {
        if (resolvedEntry) resolvedEntry.instance.setIntensity(intensity);
        else queuedIntensity = intensity;
      },
      setScale(scale) {
        if (resolvedEntry) resolvedEntry.instance.setScale(scale);
        else queuedScale = scale;
      },
      setPosition(x, y, z) {
        if (resolvedEntry) resolvedEntry.instance.group.position.set(x, y, z);
        else queuedPos = [x, y, z];
      },
      stop(stopOpts) {
        if (resolvedEntry) {
          resolvedEntry.instance.stop(stopOpts);
        } else {
          pendingStopped = true;
          pendingGraceful = stopOpts?.graceful !== false;
        }
      },
      dispose: () => {
        ac.abort();
        this.pendingLoads.delete(ac);
        if (resolvedEntry) {
          this.removeEntry(resolvedEntry.id);
          resolvedEntry = null;
        } else {
          pendingStopped = true;
          pendingGraceful = false;
        }
      },
    };
  }

  public getInstance(id: number): VfxInstance | null {
    return this.entries.get(id)?.instance ?? null;
  }

  public update(dt: number, camera: THREE.Camera | null): void {
    if (this.disposed || this.entries.size === 0) return;

    for (const entry of this.entries.values()) {
      const inst = entry.instance;
      if (inst.attachTarget) {
        inst.attachTarget.updateWorldMatrix(true, false);
        inst.attachTarget.matrixWorld.decompose(_tmpPosA, _tmpQuat, _tmpScale);
        _tmpOff.copy(inst.attachOffset).applyQuaternion(_tmpQuat);
        inst.group.position.copy(_tmpPosA).add(_tmpOff);
        _tmpLocalQuat.setFromEuler(inst.attachEuler);
        inst.group.quaternion.copy(_tmpQuat).multiply(_tmpLocalQuat);

        if (inst.secondaryAttachTarget) {
          inst.secondaryAttachTarget.updateWorldMatrix(true, false);
          inst.secondaryAttachTarget.getWorldPosition(_tmpPosB);
          inst.setRibbonAnchors(inst.group.position, _tmpPosB);
        }
      }

      inst.update(dt, camera);

      if (entry.autoDestroy && !inst.isAlive) {
        this.removeEntry(entry.id);
      }
    }
  }

  public clear(): void {
    for (const ac of this.pendingLoads) {
      ac.abort();
    }
    this.pendingLoads.clear();

    for (const entry of this.entries.values()) {
      this.rootGroup.remove(entry.instance.group);
      entry.instance.dispose();
    }
    this.entries.clear();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    if (this.rootGroup.parent) {
      this.rootGroup.parent.remove(this.rootGroup);
    }
  }

  private applyInitialTransform(
    instance: VfxInstance,
    options: VfxSpawnOptions,
  ): void {
    if (options.parent) {
      instance.attachTarget = options.parent;
      instance.secondaryAttachTarget = options.secondaryAnchor ?? null;
      if (options.offset) {
        instance.attachOffset.set(
          options.offset[0],
          options.offset[1],
          options.offset[2],
        );
      }
      if (options.rotationDeg) {
        instance.attachEuler.set(
          options.rotationDeg[0] * DEG2RAD,
          options.rotationDeg[1] * DEG2RAD,
          options.rotationDeg[2] * DEG2RAD,
        );
      }
      options.parent.updateWorldMatrix(true, false);
      options.parent.matrixWorld.decompose(_tmpPosA, _tmpQuat, _tmpScale);
      _tmpOff.copy(instance.attachOffset).applyQuaternion(_tmpQuat);
      instance.group.position.copy(_tmpPosA).add(_tmpOff);
      _tmpLocalQuat.setFromEuler(instance.attachEuler);
      instance.group.quaternion.copy(_tmpQuat).multiply(_tmpLocalQuat);
    } else {
      if (options.position) {
        if (options.position instanceof THREE.Vector3) {
          instance.group.position.copy(options.position);
        } else {
          instance.group.position.set(
            options.position[0],
            options.position[1],
            options.position[2],
          );
        }
      }
      if (options.rotationDeg) {
        instance.group.rotation.set(
          options.rotationDeg[0] * DEG2RAD,
          options.rotationDeg[1] * DEG2RAD,
          options.rotationDeg[2] * DEG2RAD,
        );
      }
    }
    if (options.scale !== undefined) {
      instance.group.scale.setScalar(Math.max(0.01, options.scale));
    }
  }

  private removeEntry(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.rootGroup.remove(entry.instance.group);
    entry.instance.dispose();
  }

  private makeHandle(entry: ManagedEntry): VfxHandle {
    const self = this;
    return {
      id: entry.id,
      assetPath: entry.assetPath,
      get isAlive() {
        return entry.instance.isAlive;
      },
      setParam(name, value) {
        entry.instance.setParam(name, value);
      },
      setIntensity(intensity) {
        entry.instance.setIntensity(intensity);
      },
      setScale(scale) {
        entry.instance.setScale(scale);
      },
      setPosition(x, y, z) {
        entry.instance.group.position.set(x, y, z);
      },
      stop(stopOpts) {
        entry.instance.stop(stopOpts);
      },
      dispose() {
        self.removeEntry(entry.id);
      },
    };
  }
}
