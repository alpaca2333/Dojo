import * as THREE from 'three';
import { GLTFLoader, GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  DojoSkeleton,
  SkeletonSidecarMeta,
  BoneRetargetingMode,
} from '../anim/Skeleton';
import { DojoAnimClip } from '../anim/AnimClip';
import { decodeDanim } from '../anim/DanimFormat';
import {
  DojoModelMeta,
  createDefaultModelMeta,
  normalizeModelMeta,
} from './ModelMeta';

/**
 * Legacy sidecar .meta.json schema (still supported for ad-hoc drag-and-drop).
 */
export interface DojoAssetSidecar {
  assetName?: string;
  skeleton?: {
    rootBoneName?: string;
    pelvisBoneName?: string;
    retargetingModes?: Record<string, BoneRetargetingMode>;
  };
  clips?: Record<
    string,
    {
      bEnableRootMotion?: boolean;
      bLoop?: boolean;
    }
  >;
}

export interface MeshPartSummary {
  name: string;
  vertices: number;
  triangles: number;
}

export interface DojoCharacterAsset {
  name: string;
  assetPath?: string;
  rootObject: THREE.Group;
  skinnedMeshes: THREE.SkinnedMesh[];
  primaryMesh: THREE.SkinnedMesh;
  skeleton: DojoSkeleton;
  clips: DojoAnimClip[];
  meta?: DojoModelMeta;
  meshSummaries?: MeshPartSummary[];
  materialNames?: string[];
}

export function disposeCharacterAsset(asset: DojoCharacterAsset | null | undefined): void {
  if (!asset) return;
  const disposedMats = new Set<THREE.Material>();
  const disposedTex = new Set<THREE.Texture>();

  asset.rootObject.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) {
      mesh.geometry?.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m || disposedMats.has(m)) continue;
        disposedMats.add(m);
        for (const val of Object.values(m)) {
          if (val && typeof val === 'object' && (val as THREE.Texture).isTexture) {
            const tex = val as THREE.Texture;
            if (!disposedTex.has(tex)) {
              disposedTex.add(tex);
              tex.dispose();
            }
          }
        }
        m.dispose();
      }
    }
  });
}

export class DojoAssetLoader {
  private readonly gltfLoader = new GLTFLoader();

  public async parseGlbBuffer(buffer: ArrayBuffer): Promise<GLTF> {
    return this.gltfLoader.parseAsync(buffer, '');
  }

  public async loadCharacterFromGlbBuffer(
    buffer: ArrayBuffer,
    name: string,
    rawMeta?: Partial<DojoModelMeta>,
    assetPath?: string,
  ): Promise<DojoCharacterAsset> {
    const gltf = await this.parseGlbBuffer(buffer);
    return this.buildCharacterFromGltf(gltf, name, rawMeta, assetPath);
  }

  public buildCharacterFromGltf(
    gltf: GLTF,
    baseName: string,
    rawMeta?: Partial<DojoModelMeta>,
    assetPath?: string,
  ): DojoCharacterAsset {
    const skinnedMeshes: THREE.SkinnedMesh[] = [];
    const meshSummaries: MeshPartSummary[] = [];
    const materialNameSet = new Set<string>();

    gltf.scene.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
        const sm = obj as THREE.SkinnedMesh;
        sm.castShadow = true;
        sm.receiveShadow = true;
        sm.frustumCulled = false;
        skinnedMeshes.push(sm);

        const posAttr = sm.geometry.getAttribute('position');
        const verts = posAttr ? posAttr.count : 0;
        const tris = sm.geometry.index
          ? Math.floor(sm.geometry.index.count / 3)
          : Math.floor(verts / 3);
        meshSummaries.push({
          name: sm.name || 'SkinnedMesh',
          vertices: verts,
          triangles: tris,
        });

        const mats = Array.isArray(sm.material) ? sm.material : [sm.material];
        for (const m of mats) {
          if (m?.name) materialNameSet.add(m.name);
        }
      }
    });

    if (skinnedMeshes.length === 0) {
      throw new Error(`GLB "${baseName}" does not contain a SkinnedMesh`);
    }

    const primaryMesh = skinnedMeshes[0];
    const skelMeta: SkeletonSidecarMeta | undefined = rawMeta
      ? {
          rootBoneName: rawMeta.rootBone,
          pelvisBoneName: rawMeta.pelvisBone,
        }
      : undefined;
    const skeleton = DojoSkeleton.fromThreeSkinnedMesh(primaryMesh, skelMeta);
    const meta = rawMeta
      ? normalizeModelMeta(rawMeta, baseName, skeleton)
      : createDefaultModelMeta(baseName, skeleton);

    const parsedClips = gltf.animations.map((anim) =>
      DojoAnimClip.fromThreeClip(anim, {
        loop: !/attack|slash|montage|jump/i.test(anim.name),
        rootBoneName: meta.rootBone,
      }),
    );

    const rootGroup = new THREE.Group();
    rootGroup.name = meta.name || baseName;
    rootGroup.add(gltf.scene);

    return {
      name: rootGroup.name,
      assetPath,
      rootObject: rootGroup,
      skinnedMeshes,
      primaryMesh,
      skeleton,
      clips: parsedClips,
      meta,
      meshSummaries,
      materialNames: Array.from(materialNameSet),
    };
  }

  public async loadFromFiles(files: FileList | File[]): Promise<{
    characterAsset?: DojoCharacterAsset;
    extraClips: DojoAnimClip[];
  }> {
    const arr = Array.from(files);
    const glbFiles = arr.filter((f) => /\.(glb|gltf)$/i.test(f.name));
    const danimFiles = arr.filter((f) => /\.danim$/i.test(f.name));
    const jsonFiles = arr.filter((f) => /\.json$/i.test(f.name));

    let sidecar: DojoAssetSidecar | undefined;
    if (jsonFiles.length > 0) {
      const text = await jsonFiles[0].text();
      sidecar = JSON.parse(text) as DojoAssetSidecar;
    }

    let characterAsset: DojoCharacterAsset | undefined;
    const extraClips: DojoAnimClip[] = [];

    for (const file of danimFiles) {
      const buffer = await file.arrayBuffer();
      const danimAsset = decodeDanim(buffer);
      extraClips.push(DojoAnimClip.fromDanimAsset(danimAsset));
    }

    for (const file of glbFiles) {
      const buffer = await file.arrayBuffer();
      const gltf = await this.parseGlbBuffer(buffer);

      const skinnedMeshes: THREE.SkinnedMesh[] = [];
      gltf.scene.traverse((obj) => {
        if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
          skinnedMeshes.push(obj as THREE.SkinnedMesh);
        }
      });

      const baseName = file.name.replace(/\.(glb|gltf)$/i, '');

      if (!characterAsset && skinnedMeshes.length > 0) {
        characterAsset = this.buildCharacterFromGltf(gltf, baseName, {
          name: sidecar?.assetName ?? baseName,
          rootBone: sidecar?.skeleton?.rootBoneName,
          pelvisBone: sidecar?.skeleton?.pelvisBoneName,
        });
      } else {
        const parsedClips = gltf.animations.map((anim) => {
          const clipMeta =
            sidecar?.clips?.[anim.name] ?? sidecar?.clips?.[baseName];
          return DojoAnimClip.fromThreeClip(anim, {
            loop:
              clipMeta?.bLoop ?? !/attack|slash|montage|jump/i.test(anim.name),
            hasRootMotion: clipMeta?.bEnableRootMotion,
            rootBoneName: sidecar?.skeleton?.rootBoneName ?? 'root',
          });
        });
        extraClips.push(...parsedClips);
      }
    }

    return { characterAsset, extraClips };
  }
}
