import * as THREE from 'three';
import { AnimNotifyCallbacks } from '../anim/AnimNotifyRunner';
import { DanimNotify, DanimNotifyState } from '../anim/DanimFormat';
import { DojoCharacterAsset } from '../assets/DojoAssetLoader';
import { VfxHandle, VfxWorldRuntime } from './VfxWorldRuntime';

export interface AnimNotifyVfxContextProvider {
  getVfxRuntime(): VfxWorldRuntime | null;
  getCharacterAsset(): DojoCharacterAsset | null;
  getRootObject(): THREE.Object3D | null;
}

const _tmpPos = new THREE.Vector3();

function findLiveBoneObject(
  asset: DojoCharacterAsset | null,
  root: THREE.Object3D | null,
  boneName: string,
): THREE.Object3D | null {
  if (asset?.primaryMesh?.skeleton?.bones) {
    const lower = boneName.toLowerCase();
    for (const b of asset.primaryMesh.skeleton.bones) {
      if (b.name === boneName || b.name.toLowerCase() === lower) {
        return b;
      }
    }
  }
  const searchRoot = asset?.rootObject ?? root;
  if (searchRoot) {
    const exact = searchRoot.getObjectByName(boneName);
    if (exact) return exact;
  }
  return null;
}

function findBoneObject(
  asset: DojoCharacterAsset | null,
  root: THREE.Object3D | null,
  name: string | undefined,
): THREE.Object3D | null {
  if (!name || !name.trim()) return root;
  const targetName = name.trim();

  // 1) Check named ModelSockets on asset.meta first -> resolve its parent bone
  const sockets = asset?.meta?.sockets;
  if (sockets && sockets.length > 0) {
    const sock = sockets.find((s) => s.name === targetName);
    if (sock) {
      const liveBone = findLiveBoneObject(asset, root, sock.boneName);
      if (liveBone) return liveBone;
    }
  }

  // 2) Direct bone name lookup on DojoSkeleton -> live THREE.Bone
  if (asset) {
    const bIdx = asset.skeleton.findBoneIndex(targetName);
    if (bIdx >= 0 && asset.skeleton.bones[bIdx]) {
      const liveBone = findLiveBoneObject(
        asset,
        root,
        asset.skeleton.bones[bIdx].name,
      );
      if (liveBone) return liveBone;
    }
  }

  // 3) Scene graph fallback
  const direct = findLiveBoneObject(asset, root, targetName);
  return direct ?? root;
}

function readVec3(raw: unknown): [number, number, number] | undefined {
  if (Array.isArray(raw) && raw.length >= 3) {
    return [Number(raw[0] ?? 0), Number(raw[1] ?? 0), Number(raw[2] ?? 0)];
  }
  return undefined;
}

/**
 * Bridges `AnimNotifyRunner` events (`vfx_spawn` and `vfx_state`) to a `VfxWorldRuntime`.
 * Guarantees graceful ribbon/particle fade-out when an animation is interrupted.
 */
export class AnimNotifyVfxBridge {
  private readonly provider: AnimNotifyVfxContextProvider;
  private readonly activeStateHandles = new Map<string, VfxHandle>();

  constructor(provider: AnimNotifyVfxContextProvider) {
    this.provider = provider;
  }

  public wrapCallbacks(downstream?: AnimNotifyCallbacks): AnimNotifyCallbacks {
    return {
      onNotify: (notify, clip) => {
        this.handleNotify(notify);
        downstream?.onNotify?.(notify, clip);
      },
      onStateBegin: (state, clip) => {
        this.handleStateBegin(state);
        downstream?.onStateBegin?.(state, clip);
      },
      onStateTick: (state, progress, dt, clip) => {
        downstream?.onStateTick?.(state, progress, dt, clip);
      },
      onStateEnd: (state, interrupted, clip) => {
        this.handleStateEnd(state, interrupted);
        downstream?.onStateEnd?.(state, interrupted, clip);
      },
    };
  }

  public handleNotify(notify: DanimNotify): void {
    if (notify.type !== 'vfx_spawn') return;
    const vfx = this.provider.getVfxRuntime();
    if (!vfx) return;

    const p = notify.payload ?? {};
    const vfxPath = String(p.vfxPath ?? p.vfx ?? '').trim();
    if (!vfxPath) return;

    const asset = this.provider.getCharacterAsset();
    const root = this.provider.getRootObject();
    const boneName = String(p.boneOrSocket ?? p.socket ?? p.bone ?? '').trim();
    const anchor = findBoneObject(asset, root, boneName || undefined);
    const offset = readVec3(p.offset) ?? [0, 0, 0];
    const rotationDeg = readVec3(p.rotationDeg);
    const scale = typeof p.scale === 'number' ? p.scale : 1.0;
    const intensity = typeof p.intensity === 'number' ? p.intensity : 1.0;
    const attach = Boolean(p.attach);
    const params =
      p.params && typeof p.params === 'object'
        ? (p.params as Record<string, unknown>)
        : undefined;

    if (attach && anchor) {
      vfx.spawn(vfxPath, {
        parent: anchor,
        offset,
        rotationDeg,
        scale,
        intensity,
        loop: false,
        autoDestroy: true,
        params,
      });
    } else {
      if (anchor) {
        anchor.updateWorldMatrix(true, false);
        anchor.getWorldPosition(_tmpPos);
      } else {
        _tmpPos.set(0, 0, 0);
      }
      vfx.spawn(vfxPath, {
        position: [
          _tmpPos.x + offset[0],
          _tmpPos.y + offset[1],
          _tmpPos.z + offset[2],
        ],
        rotationDeg,
        scale,
        intensity,
        loop: false,
        autoDestroy: true,
        params,
      });
    }
  }

  public handleStateBegin(state: DanimNotifyState): void {
    if (state.type !== 'vfx_state') return;
    const vfx = this.provider.getVfxRuntime();
    if (!vfx) return;

    // Clean up any stale handle with same id
    const prev = this.activeStateHandles.get(state.id);
    if (prev) {
      prev.stop({ graceful: true });
      this.activeStateHandles.delete(state.id);
    }

    const p = state.payload ?? {};
    const vfxPath = String(p.vfxPath ?? p.vfx ?? '').trim();
    if (!vfxPath) return;

    const asset = this.provider.getCharacterAsset();
    const root = this.provider.getRootObject();
    const boneName = String(p.boneOrSocket ?? p.socket ?? p.bone ?? '').trim();
    const secondaryName = String(
      p.secondaryBoneOrSocket ?? p.secondarySocket ?? '',
    ).trim();

    const anchor = findBoneObject(asset, root, boneName || undefined);
    const secondaryAnchor = secondaryName
      ? findBoneObject(asset, root, secondaryName)
      : null;

    const offset = readVec3(p.offset) ?? [0, 0, 0];
    const rotationDeg = readVec3(p.rotationDeg);
    const scale = typeof p.scale === 'number' ? p.scale : 1.0;
    const intensity = typeof p.intensity === 'number' ? p.intensity : 1.0;
    const params =
      p.params && typeof p.params === 'object'
        ? (p.params as Record<string, unknown>)
        : undefined;

    const handle = vfx.spawn(vfxPath, {
      parent: anchor,
      secondaryAnchor,
      offset,
      rotationDeg,
      scale,
      intensity,
      loop: true,
      autoDestroy: true,
      params,
    });
    this.activeStateHandles.set(state.id, handle);
  }

  public handleStateEnd(state: DanimNotifyState, _interrupted: boolean): void {
    if (state.type !== 'vfx_state') return;
    const handle = this.activeStateHandles.get(state.id);
    if (handle) {
      handle.stop({ graceful: true });
      this.activeStateHandles.delete(state.id);
    }
  }

  public stopAll(graceful = false): void {
    for (const handle of this.activeStateHandles.values()) {
      handle.stop({ graceful });
    }
    this.activeStateHandles.clear();
  }

  public dispose(): void {
    this.stopAll(false);
  }
}
