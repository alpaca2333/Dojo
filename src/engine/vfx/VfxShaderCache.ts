import * as THREE from 'three';
import { getBuiltinFallbackDepthTexture } from './VfxBuiltinAssets';

/**
 * Shared global uniforms for WebGL2 resolved scene depth so all depth-aware VFX
 * materials read the current frame's depth buffer in O(1) without per-material loops.
 */
export interface VfxSharedDepthUniforms {
  tSceneDepth: { value: THREE.Texture };
  uCameraNearFar: { value: THREE.Vector2 };
  uViewportSize: { value: THREE.Vector2 };
  uDepthAvailable: { value: number };
}

export const vfxSharedDepthUniforms: VfxSharedDepthUniforms = {
  tSceneDepth: { value: getBuiltinFallbackDepthTexture() },
  uCameraNearFar: { value: new THREE.Vector2(0.1, 250) },
  uViewportSize: { value: new THREE.Vector2(1, 1) },
  uDepthAvailable: { value: 0 },
};

export function syncVfxSharedDepthUniforms(
  depthTexture: THREE.Texture | null,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
): void {
  if (depthTexture) {
    vfxSharedDepthUniforms.tSceneDepth.value = depthTexture;
    vfxSharedDepthUniforms.uDepthAvailable.value = 1.0;
  } else {
    vfxSharedDepthUniforms.tSceneDepth.value = getBuiltinFallbackDepthTexture();
    vfxSharedDepthUniforms.uDepthAvailable.value = 0.0;
  }
  vfxSharedDepthUniforms.uCameraNearFar.value.set(camera.near, camera.far);
  vfxSharedDepthUniforms.uViewportSize.value.set(Math.max(1, width), Math.max(1, height));
}

export interface VfxShaderVariantSource {
  key: string;
  vertexShader: string;
  fragmentShader: string;
}

const variantCache = new Map<string, VfxShaderVariantSource>();

export function getOrBuildVfxShaderVariant(
  key: string,
  builder: () => { vertexShader: string; fragmentShader: string },
): VfxShaderVariantSource {
  let cached = variantCache.get(key);
  if (!cached) {
    const built = builder();
    cached = { key, ...built };
    variantCache.set(key, cached);
  }
  return cached;
}

export function clearVfxShaderVariantCache(): void {
  variantCache.clear();
}
