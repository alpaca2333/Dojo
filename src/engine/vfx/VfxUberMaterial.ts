import * as THREE from 'three';
import {
  getBuiltinFallbackWhiteTexture,
  getBuiltinVfxTexture,
} from './VfxBuiltinAssets';
import {
  getOrBuildVfxShaderVariant,
  vfxSharedDepthUniforms,
} from './VfxShaderCache';
import { VfxMaterialBlendMode, VfxMaterialDoc } from './VfxTypes';
import {
  CompiledScalarExpr,
  VfxParamValues,
  compileScalarExpr,
  evalScalarExpr,
  resolveColorParamString,
} from './VfxValueEval';

export type VfxTextureResolver = (uri: string) => THREE.Texture | null;

export interface VfxUberMaterialOptions {
  instanced?: boolean;
  ribbonColor?: boolean;
  textureResolver?: VfxTextureResolver;
}

export interface CompiledVfxMaterialHandle {
  material: THREE.ShaderMaterial;
  usesDepth: boolean;
  update: (
    time: number,
    normalizedAge: number,
    params: VfxParamValues | undefined,
    intensityMultiplier: number,
    custom1?: readonly [number, number, number, number],
    custom2?: readonly [number, number, number, number],
  ) => void;
  dispose: () => void;
}

const VFX_UBER_VERT_BODY = /* glsl */ `
#ifdef USE_VFX_INSTANCING
attribute vec4 aInstanceColor;
attribute vec4 aCustom1;
attribute vec4 aCustom2;
attribute float aFlipbook;
#endif

#ifdef USE_RIBBON_COLOR
attribute vec4 aRibbonColor;
#endif

uniform float uTime;
uniform float uCameraOffset;
uniform vec4 uCustom1Uniform;
uniform vec4 uCustom2Uniform;
uniform float uFlipbookUniform;

#ifdef USE_VERTEX_NOISE
uniform float uVertexNoiseAmp;
uniform float uVertexNoiseFreq;
uniform float uVertexNoiseSpeed;
#endif

varying vec2 vUv;
varying vec4 vVertColor;
varying vec4 vCustom1;
varying vec4 vCustom2;
varying float vFlipbook;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vCamDist;
varying float vViewDepth;

#ifdef USE_VERTEX_NOISE
float vfxHash31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float vfxNoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = vfxHash31(i + vec3(0.0, 0.0, 0.0));
  float n100 = vfxHash31(i + vec3(1.0, 0.0, 0.0));
  float n010 = vfxHash31(i + vec3(0.0, 1.0, 0.0));
  float n110 = vfxHash31(i + vec3(1.0, 1.0, 0.0));
  float n001 = vfxHash31(i + vec3(0.0, 0.0, 1.0));
  float n101 = vfxHash31(i + vec3(1.0, 0.0, 1.0));
  float n011 = vfxHash31(i + vec3(0.0, 1.0, 1.0));
  float n111 = vfxHash31(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z
  );
}
#endif

void main() {
  vec3 localPos = position;
  vec3 localNormal = normal;

#ifdef USE_VERTEX_NOISE
  float n = vfxNoise3(localPos * uVertexNoiseFreq + vec3(0.0, -uTime * uVertexNoiseSpeed, uTime * uVertexNoiseSpeed * 0.45));
  localPos += localNormal * ((n * 2.0 - 1.0) * uVertexNoiseAmp);
#endif

#ifdef USE_VFX_INSTANCING
  vec4 instPos = instanceMatrix * vec4(localPos, 1.0);
  vec4 worldPos4 = modelMatrix * instPos;
  mat3 instNormMat = mat3(modelMatrix) * mat3(instanceMatrix);
  vWorldNormal = normalize(instNormMat * localNormal);
  vVertColor = aInstanceColor;
  vCustom1 = aCustom1;
  vCustom2 = aCustom2;
  vFlipbook = aFlipbook;
#else
  vec4 worldPos4 = modelMatrix * vec4(localPos, 1.0);
  vWorldNormal = normalize(mat3(modelMatrix) * localNormal);
  #ifdef USE_RIBBON_COLOR
  vVertColor = aRibbonColor;
  #else
  vVertColor = vec4(1.0);
  #endif
  vCustom1 = uCustom1Uniform;
  vCustom2 = uCustom2Uniform;
  vFlipbook = uFlipbookUniform;
#endif

  vec3 worldPos = worldPos4.xyz;
  vec3 toCam = cameraPosition - worldPos;
  float camDist = length(toCam);
  if (abs(uCameraOffset) > 1e-4 && camDist > 1e-4) {
    worldPos += (toCam / camDist) * uCameraOffset;
    camDist = max(0.01, camDist - uCameraOffset);
  }

  vec4 mvPos = viewMatrix * vec4(worldPos, 1.0);
  vUv = uv;
  vWorldPos = worldPos;
  vCamDist = camDist;
  vViewDepth = -mvPos.z;

  gl_Position = projectionMatrix * mvPos;
}
`;

const VFX_UBER_FRAG_BODY = /* glsl */ `
uniform float uTime;
uniform float uOpacity;
uniform float uIntensity;
uniform float uFogDensity;
uniform vec3 uTintColor;

uniform vec2 uUvTiling;
uniform vec2 uUvOffset;
uniform vec2 uUvScroll;

#ifdef USE_MAIN_TEX
uniform sampler2D tMain;
#endif

#ifdef USE_MASK_TEX
uniform sampler2D tMask;
uniform vec2 uMaskTiling;
uniform vec2 uMaskScroll;
#endif

#ifdef USE_DISTORTION
uniform sampler2D tDistortion;
uniform vec2 uDistortionTiling;
uniform vec2 uDistortionScroll;
uniform float uDistortionStrength;
#endif

#ifdef USE_DISSOLVE
uniform sampler2D tDissolve;
uniform vec2 uDissolveTiling;
uniform vec2 uDissolveScroll;
uniform float uDissolveProgress;
uniform float uDissolveSharpness;
uniform float uDissolveEdgeWidth;
uniform vec3 uDissolveEdgeColor;
uniform float uDissolveEdgeHdr;
uniform float uDissolveUseCustom1X;
#endif

#ifdef USE_CENTER_ERODE
uniform float uCenterErodeScale;
uniform float uCenterErodeUseCustom1X;
#endif

#ifdef USE_SUBTRACT_MASK
uniform float uSubtractGain;
uniform float uSubtractUseCustom1X;
#endif

#ifdef USE_STYLIZED_OPACITY
uniform float uStylizedOpacitySteps;
uniform float uStylizedOpacityContrast;
uniform float uStylizedOpacitySoftness;
#endif

#ifdef USE_FLIPBOOK
uniform vec2 uFlipbookGrid; // cols, rows
uniform float uFlipbookBlend;
#endif

#ifdef USE_COLOR_RAMP
uniform vec3 uOuterColor;
uniform vec3 uMidColor;
uniform vec3 uCoreColor;
uniform float uHdrBoost;
uniform float uPosterizeSteps;
#endif

#ifdef USE_FRESNEL
uniform float uFresnelPower;
uniform float uFresnelIntensity;
uniform vec3 uFresnelColor;
uniform float uFresnelInvert;
#endif

#ifdef USE_TOON_LIT
uniform vec3 uToonShadowColor;
#endif

#ifdef USE_DEPTH_EFFECTS
uniform sampler2D tSceneDepth;
uniform vec2 uCameraNearFar;
uniform vec2 uViewportSize;
uniform float uDepthAvailable;
uniform float uDepthFade;
uniform float uIntersectionWidth;
uniform vec3 uIntersectionColor;
uniform float uIntersectionHdr;
uniform float uIntersectionSharpness;
#endif

varying vec2 vUv;
varying vec4 vVertColor;
varying vec4 vCustom1;
varying vec4 vCustom2;
varying float vFlipbook;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vCamDist;
varying float vViewDepth;

#ifdef USE_POLAR_UV
vec2 toPolarUv(vec2 uv) {
  vec2 d = uv * 2.0 - 1.0;
  float r = length(d);
  float angle = atan(d.y, d.x) / 6.2831853 + 0.5;
  return vec2(angle, r);
}
#endif

#ifdef USE_FLIPBOOK
vec4 sampleFlipbook(sampler2D tex, vec2 uv, float frameIdx) {
  float cols = max(1.0, uFlipbookGrid.x);
  float rows = max(1.0, uFlipbookGrid.y);
  float total = cols * rows;
  float f0 = mod(floor(frameIdx), total);
  float col0 = mod(f0, cols);
  float row0 = floor(f0 / cols);
  vec2 cellSize = vec2(1.0 / cols, 1.0 / rows);
  vec2 uv0 = (vec2(col0, rows - 1.0 - row0) + clamp(uv, 0.0, 1.0)) * cellSize;
  vec4 c0 = texture2D(tex, uv0);
  if (uFlipbookBlend < 0.5) {
    return c0;
  }
  float f1 = mod(f0 + 1.0, total);
  float col1 = mod(f1, cols);
  float row1 = floor(f1 / cols);
  vec2 uv1 = (vec2(col1, rows - 1.0 - row1) + clamp(uv, 0.0, 1.0)) * cellSize;
  return mix(c0, texture2D(tex, uv1), fract(frameIdx));
}
#endif

#ifdef USE_DEPTH_EFFECTS
float linearizeDepth(float depthSample) {
  float z = depthSample * 2.0 - 1.0;
  float n = uCameraNearFar.x;
  float f = uCameraNearFar.y;
  return (2.0 * n * f) / max(f + n - z * (f - n), 1e-4);
}
#endif

void main() {
  vec2 baseUv = vUv;
  if (vCustom2.z < -0.5) baseUv.x = 1.0 - baseUv.x;
  if (vCustom2.w < -0.5) baseUv.y = 1.0 - baseUv.y;
#ifdef USE_POLAR_UV
  baseUv = toPolarUv(baseUv);
#endif

  vec2 customUvShift = vCustom1.yz;
  vec2 distortOffset = vec2(0.0);

#ifdef USE_DISTORTION
  vec2 distUv = baseUv * uDistortionTiling + uDistortionScroll * uTime;
  vec2 distSample = texture2D(tDistortion, distUv).rg * 2.0 - 1.0;
  distortOffset = distSample * uDistortionStrength;
#endif

  vec2 mainUv = baseUv * uUvTiling + uUvOffset + uUvScroll * uTime + customUvShift + distortOffset;

#ifdef USE_MAIN_TEX
  #ifdef USE_FLIPBOOK
    vec4 mainSample = sampleFlipbook(tMain, mainUv, vFlipbook);
  #else
    vec4 mainSample = texture2D(tMain, mainUv);
  #endif
#else
  vec4 mainSample = vec4(1.0);
#endif

  float alpha = mainSample.a;
  float lum = dot(mainSample.rgb, vec3(0.299, 0.587, 0.114));

#ifdef USE_SUBTRACT_MASK
  // UE flame: ParticleColor * max(0, tex.R * gain - DynamicParameter.x)
  float subMask = max(0.0, mainSample.r * uSubtractGain - uSubtractUseCustom1X * vCustom1.x);
  mainSample = vec4(subMask);
  alpha = subMask;
  lum = subMask;
#endif

#ifdef USE_CENTER_ERODE
  // Radial centre hollow (UE MF Dissolve_by_center intent): punch a growing circular hole
  // out of the sprite centre. erodeRadius is the hole radius in half-UV units, so 0 keeps the
  // sprite solid and 1.0 removes it completely, which is what UE's per-particle dissolve drives.
  // (Historically this resampled mainTex at a scaled UV and subtracted it, which erased the
  // whole sprite for any erode value >= 1 on dense masks.)
  float erodeRadius = max(0.0, uCenterErodeScale + uCenterErodeUseCustom1X * vCustom1.x);
  float erodeR = length(baseUv - 0.5) * 2.0;
  float erodeAA = fwidth(erodeR) * 1.5;
  float erodeMask = smoothstep(erodeRadius - erodeAA, erodeRadius + erodeAA, erodeR);
  alpha *= erodeMask;
  lum *= mix(1.0, erodeMask, 0.55);
#endif

#ifdef USE_MASK_TEX
  vec2 maskUv = baseUv * uMaskTiling + uMaskScroll * uTime + distortOffset * 0.5;
  vec4 maskSample = texture2D(tMask, maskUv);
  float maskVal = maskSample.r * maskSample.a;
  alpha *= maskVal;
  lum *= maskVal;
#endif

  // Hard-cut anime dissolve with sub-texel fwidth anti-aliasing + HDR glowing erosion edge
  // Strictly masked by the underlying silhouette & vertex alpha so glowing edges never float in empty space
  float shapeMask = smoothstep(0.015, 0.14, alpha);
  vec3 edgeGlow = vec3(0.0);
#ifdef USE_DISSOLVE
  vec2 dissUv = baseUv * uDissolveTiling + uDissolveScroll * uTime + vCustom2.xy + distortOffset * 0.65;
  float dissNoise = texture2D(tDissolve, dissUv).r;
  float dissField = mix(dissNoise, dissNoise * alpha, 0.55) * shapeMask;
  float dissAA = fwidth(dissField) * 0.85;
  float progress = clamp(uDissolveProgress + uDissolveUseCustom1X * vCustom1.x, 0.0, 1.15);
  float feather = max((1.0 - uDissolveSharpness) * 0.22, dissAA + 0.002);
  float dissMask = smoothstep(progress - feather, progress + feather, dissField);
  float edgeOuter = smoothstep(progress - feather, progress + feather, dissField);
  float edgeInner = smoothstep(progress + uDissolveEdgeWidth - feather, progress + uDissolveEdgeWidth + feather, dissField);
  float edgeBand = clamp(edgeOuter - edgeInner, 0.0, 1.0) * step(0.005, progress) * shapeMask;
  alpha *= dissMask;
  edgeGlow = uDissolveEdgeColor * (edgeBand * uDissolveEdgeHdr * uOpacity * vVertColor.a);
#endif

  // Color ramp / stylized quantization
  vec3 rgb;
#ifdef USE_COLOR_RAMP
  float tRamp = clamp(lum, 0.0, 1.0);
  if (uPosterizeSteps > 1.5) {
    tRamp = floor(tRamp * uPosterizeSteps + 0.001) / max(1.0, uPosterizeSteps - 1.0);
  }
  vec3 lowMid = mix(uOuterColor, uMidColor, smoothstep(0.05, 0.58, tRamp));
  rgb = mix(lowMid, uCoreColor, smoothstep(0.55, 0.94, tRamp));
  float coreBoost = 1.0 + smoothstep(0.55, 0.98, tRamp) * max(0.0, uHdrBoost - 1.0);
  rgb *= coreBoost;
#else
  rgb = mainSample.rgb;
#endif

  rgb *= uTintColor * vVertColor.rgb;
  alpha *= uOpacity * vVertColor.a;

#ifdef USE_STYLIZED_OPACITY
  float styA = clamp(alpha * uStylizedOpacityContrast, 0.0, 1.0);
  float stySteps = max(uStylizedOpacitySteps - 1.0, 1.0);
  float styQ = floor(styA * stySteps + 1e-4) / stySteps;
  alpha = mix(styQ, styA, clamp(uStylizedOpacitySoftness, 0.0, 1.0));
#endif

#ifdef USE_TOON_LIT
  vec3 N = normalize(gl_FrontFacing ? vWorldNormal : -vWorldNormal);
  vec3 L = normalize(vec3(0.45, 0.82, 0.35));
  float ndl = dot(N, L) * 0.5 + 0.5;
  float toonStep = smoothstep(0.44, 0.52, ndl);
  rgb = mix(rgb * uToonShadowColor, rgb * 1.18, toonStep);
#endif

#ifdef USE_FRESNEL
  vec3 fn = normalize(gl_FrontFacing ? vWorldNormal : -vWorldNormal);
  vec3 fv = normalize(cameraPosition - vWorldPos);
  float ndv = clamp(dot(fn, fv), 0.0, 1.0);
  float fres = pow(1.0 - ndv, max(0.25, uFresnelPower));
  if (uFresnelInvert > 0.5) {
    fres = 1.0 - fres;
  }
  rgb += uFresnelColor * (fres * uFresnelIntensity);
  alpha = clamp(max(alpha, fres * 0.85 * uOpacity * vVertColor.a), 0.0, 1.0);
#endif

  // Depth fade (soft particles) & anime hard-edge ground/geometry intersection glow
#ifdef USE_DEPTH_EFFECTS
  if (uDepthAvailable > 0.5) {
    vec2 screenUv = gl_FragCoord.xy / uViewportSize;
    float sceneDepthSample = texture2D(tSceneDepth, screenUv).r;
    float sceneLinear = linearizeDepth(sceneDepthSample);
    float depthDiff = sceneLinear - vViewDepth;
    if (uDepthFade > 0.001) {
      float soft = clamp(depthDiff / uDepthFade, 0.0, 1.0);
      alpha *= soft;
    }
    if (uIntersectionWidth > 0.001) {
      float interRaw = 1.0 - clamp(abs(depthDiff) / uIntersectionWidth, 0.0, 1.0);
      float interBand = smoothstep(1.0 - (1.0 - uIntersectionSharpness) * 0.9, 1.0, interRaw);
      // Crisp hard-cut anime intersection rim
      float interRim = pow(interRaw, mix(1.2, 4.5, uIntersectionSharpness)) * 0.65 + interBand * 0.85;
      rgb += uIntersectionColor * (interRim * uIntersectionHdr);
      alpha = clamp(max(alpha, interRim * 0.92), 0.0, 1.0);
    }
  }
#endif

  float fogTransmittance = uFogDensity > 0.0
    ? exp(-uFogDensity * uFogDensity * vCamDist * vCamDist)
    : 1.0;

  vec3 finalEdge = edgeGlow * uIntensity * fogTransmittance;
  rgb *= uIntensity * fogTransmittance;

#if defined(BLEND_PREMULTIPLIED)
  vec3 premulRgb = rgb * alpha + finalEdge;
  float outAlpha = clamp(alpha, 0.0, 1.0);
  if (outAlpha < 0.003 && max(premulRgb.r, max(premulRgb.g, premulRgb.b)) < 0.003) discard;
  gl_FragColor = vec4(premulRgb, outAlpha);
#elif defined(BLEND_ADDITIVE)
  vec3 outCol = rgb * alpha + finalEdge;
  if (max(outCol.r, max(outCol.g, outCol.b)) < 0.002) discard;
  gl_FragColor = vec4(outCol, 1.0);
#elif defined(BLEND_MULTIPLY)
  if (alpha < 0.003) discard;
  gl_FragColor = vec4(mix(vec3(1.0), rgb, clamp(alpha, 0.0, 1.0)), 1.0);
#else
  vec3 outRgb = rgb + finalEdge;
  if (alpha < 0.003) discard;
  gl_FragColor = vec4(outRgb, clamp(alpha, 0.0, 1.0));
#endif
}
`;

function resolveTexture(
  uri: string | undefined,
  resolver?: VfxTextureResolver,
): THREE.Texture | null {
  if (!uri) return null;
  if (uri.startsWith('builtin://')) {
    return getBuiltinVfxTexture(uri);
  }
  return resolver ? resolver(uri) : null;
}

function applyBlendMode(
  mat: THREE.ShaderMaterial,
  blend: VfxMaterialBlendMode,
): void {
  mat.transparent = true;
  if (blend === 'premultiplied') {
    mat.blending = THREE.CustomBlending;
    mat.blendEquation = THREE.AddEquation;
    mat.blendSrc = THREE.OneFactor;
    mat.blendDst = THREE.OneMinusSrcAlphaFactor;
    mat.blendSrcAlpha = THREE.OneFactor;
    mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
  } else if (blend === 'additive') {
    mat.blending = THREE.AdditiveBlending;
  } else if (blend === 'multiply') {
    mat.blending = THREE.MultiplyBlending;
  } else {
    mat.blending = THREE.NormalBlending;
  }
}

export function createVfxUberMaterial(
  doc: VfxMaterialDoc,
  options: VfxUberMaterialOptions = {},
): CompiledVfxMaterialHandle {
  const blend: VfxMaterialBlendMode = doc.blend ?? 'additive';
  const mainTex = resolveTexture(doc.mainTex, options.textureResolver);
  const maskTex = resolveTexture(doc.maskTex, options.textureResolver);
  const dissolveTex =
    doc.dissolve
      ? resolveTexture(
          doc.dissolveTex ?? 'builtin://noise/fbm',
          options.textureResolver,
        )
      : null;
  const distortionTex =
    doc.distortionTex || doc.distortionStrength !== undefined
      ? resolveTexture(
          doc.distortionTex ?? 'builtin://noise/perlin',
          options.textureResolver,
        )
      : null;

  const useMain = Boolean(mainTex);
  const useMask = Boolean(maskTex);
  const useDissolve = Boolean(doc.dissolve && dissolveTex);
  const useCenterErode = Boolean(doc.centerErode);
  const useSubtractMask = Boolean(doc.subtractMask);
  const useStylizedOpacity = Boolean(doc.stylizedOpacity && (doc.stylizedOpacity.steps ?? 0) >= 2);
  const useDistortion = Boolean(distortionTex && doc.distortionStrength !== undefined);
  const usePolar = Boolean(doc.polarUv);
  const useFlipbook = Boolean(doc.flipbook && doc.flipbook.cols > 0 && doc.flipbook.rows > 0);
  const useColorRamp = Boolean(doc.colorRamp);
  const useFresnel = Boolean(doc.fresnel);
  const useVertexNoise = Boolean(doc.vertexNoise);
  const useToonLit = Boolean(doc.vertexNoise?.toonLit);
  const usesDepth = Boolean(
    (doc.depthFade && doc.depthFade > 0.001) ||
      (doc.intersection && (doc.intersection.width ?? 0) > 0.001),
  );

  const defines: string[] = [];
  if (options.instanced) defines.push('#define USE_VFX_INSTANCING');
  if (options.ribbonColor) defines.push('#define USE_RIBBON_COLOR');
  if (useMain) defines.push('#define USE_MAIN_TEX');
  if (useMask) defines.push('#define USE_MASK_TEX');
  if (useDissolve) defines.push('#define USE_DISSOLVE');
  if (useCenterErode) defines.push('#define USE_CENTER_ERODE');
  if (useSubtractMask) defines.push('#define USE_SUBTRACT_MASK');
  if (useStylizedOpacity) defines.push('#define USE_STYLIZED_OPACITY');
  if (useDistortion) defines.push('#define USE_DISTORTION');
  if (usePolar) defines.push('#define USE_POLAR_UV');
  if (useFlipbook) defines.push('#define USE_FLIPBOOK');
  if (useColorRamp) defines.push('#define USE_COLOR_RAMP');
  if (useFresnel) defines.push('#define USE_FRESNEL');
  if (useVertexNoise) defines.push('#define USE_VERTEX_NOISE');
  if (useToonLit) defines.push('#define USE_TOON_LIT');
  if (usesDepth) defines.push('#define USE_DEPTH_EFFECTS');

  if (blend === 'premultiplied') defines.push('#define BLEND_PREMULTIPLIED');
  else if (blend === 'additive') defines.push('#define BLEND_ADDITIVE');
  else if (blend === 'multiply') defines.push('#define BLEND_MULTIPLY');
  else defines.push('#define BLEND_ALPHA');

  const key = defines.join('|');
  const variant = getOrBuildVfxShaderVariant(key, () => {
    const header = `${defines.join('\n')}\n`;
    return {
      vertexShader: header + VFX_UBER_VERT_BODY,
      fragmentShader: header + VFX_UBER_FRAG_BODY,
    };
  });

  const fallbackWhite = getBuiltinFallbackWhiteTexture();
  const tintColor = new THREE.Color(0xffffff);
  const outerColor = new THREE.Color(0x1a0814);
  const midColor = new THREE.Color(0xff5a1f);
  const coreColor = new THREE.Color(0xfff8e6);
  const edgeColor = new THREE.Color(0xfff0c4);
  const fresnelColor = new THREE.Color(0x66d9ff);
  const toonShadowColor = new THREE.Color(0x4c4866);
  const interColor = new THREE.Color(0x7be0ff);

  const opacityExpr: CompiledScalarExpr = compileScalarExpr(doc.opacity, 1.0);
  const dissolveProgressExpr: CompiledScalarExpr = compileScalarExpr(
    doc.dissolve?.progress,
    0.0,
  );
  const centerErodeScaleExpr: CompiledScalarExpr = compileScalarExpr(
    doc.centerErode?.scale,
    0.0,
  );
  const distortionStrengthExpr: CompiledScalarExpr = compileScalarExpr(
    doc.distortionStrength,
    0.04,
  );
  const hdrBoostExpr: CompiledScalarExpr = compileScalarExpr(
    doc.colorRamp?.hdrBoost,
    1.8,
  );
  const vertexNoiseAmpExpr: CompiledScalarExpr = compileScalarExpr(
    doc.vertexNoise?.amplitude,
    0.12,
  );

  const uniforms: Record<string, THREE.IUniform> = {
    uTime: { value: 0 },
    uOpacity: { value: 1.0 },
    uIntensity: { value: 1.0 },
    uFogDensity: { value: doc.fogDensity ?? 0.012 },
    uCameraOffset: { value: doc.cameraOffset ?? 0.0 },
    uTintColor: { value: tintColor },
    uCustom1Uniform: { value: new THREE.Vector4(0, 0, 0, 1) },
    uCustom2Uniform: { value: new THREE.Vector4(0, 0, 0, 0) },
    uFlipbookUniform: { value: 0 },

    uUvTiling: {
      value: new THREE.Vector2(doc.uvTiling?.[0] ?? 1, doc.uvTiling?.[1] ?? 1),
    },
    uUvOffset: {
      value: new THREE.Vector2(doc.uvOffset?.[0] ?? 0, doc.uvOffset?.[1] ?? 0),
    },
    uUvScroll: {
      value: new THREE.Vector2(doc.uvScroll?.[0] ?? 0, doc.uvScroll?.[1] ?? 0),
    },

    tMain: { value: mainTex ?? fallbackWhite },
    tMask: { value: maskTex ?? fallbackWhite },
    uMaskTiling: {
      value: new THREE.Vector2(doc.maskTiling?.[0] ?? 1, doc.maskTiling?.[1] ?? 1),
    },
    uMaskScroll: {
      value: new THREE.Vector2(doc.maskScroll?.[0] ?? 0, doc.maskScroll?.[1] ?? 0),
    },

    tDistortion: { value: distortionTex ?? fallbackWhite },
    uDistortionTiling: {
      value: new THREE.Vector2(
        doc.distortionTiling?.[0] ?? 1,
        doc.distortionTiling?.[1] ?? 1,
      ),
    },
    uDistortionScroll: {
      value: new THREE.Vector2(
        doc.distortionScroll?.[0] ?? 0.35,
        doc.distortionScroll?.[1] ?? -0.25,
      ),
    },
    uDistortionStrength: { value: 0.04 },

    tDissolve: { value: dissolveTex ?? fallbackWhite },
    uDissolveTiling: {
      value: new THREE.Vector2(
        doc.dissolveTiling?.[0] ?? 1,
        doc.dissolveTiling?.[1] ?? 1,
      ),
    },
    uDissolveScroll: {
      value: new THREE.Vector2(
        doc.dissolveScroll?.[0] ?? 0,
        doc.dissolveScroll?.[1] ?? 0,
      ),
    },
    uDissolveProgress: { value: 0 },
    uDissolveSharpness: { value: doc.dissolve?.sharpness ?? 0.9 },
    uDissolveEdgeWidth: { value: doc.dissolve?.edgeWidth ?? 0.1 },
    uDissolveEdgeColor: { value: edgeColor },
    uDissolveEdgeHdr: { value: doc.dissolve?.edgeHdr ?? 3.0 },
    uDissolveUseCustom1X: { value: doc.dissolve?.useCustomData1X ? 1.0 : 0.0 },

    uCenterErodeScale: { value: 0.0 },
    uCenterErodeUseCustom1X: { value: doc.centerErode?.useCustomData1X ? 1.0 : 0.0 },

    uSubtractGain: { value: doc.subtractMask?.gain ?? 2.0 },
    uSubtractUseCustom1X: { value: doc.subtractMask?.useCustomData1X === false ? 0.0 : 1.0 },

    uStylizedOpacitySteps: { value: doc.stylizedOpacity?.steps ?? 4 },
    uStylizedOpacityContrast: { value: doc.stylizedOpacity?.contrast ?? 1.0 },
    uStylizedOpacitySoftness: { value: doc.stylizedOpacity?.softness ?? 0.0 },

    uFlipbookGrid: {
      value: new THREE.Vector2(doc.flipbook?.cols ?? 1, doc.flipbook?.rows ?? 1),
    },
    uFlipbookBlend: { value: doc.flipbook?.blendFrames ? 1.0 : 0.0 },

    uOuterColor: { value: outerColor },
    uMidColor: { value: midColor },
    uCoreColor: { value: coreColor },
    uHdrBoost: { value: 1.8 },
    uPosterizeSteps: { value: doc.colorRamp?.posterizeSteps ?? 0 },

    uFresnelPower: { value: doc.fresnel?.power ?? 2.6 },
    uFresnelIntensity: { value: doc.fresnel?.intensity ?? 1.8 },
    uFresnelColor: { value: fresnelColor },
    uFresnelInvert: { value: doc.fresnel?.invert ? 1.0 : 0.0 },

    uVertexNoiseAmp: { value: 0.12 },
    uVertexNoiseFreq: { value: doc.vertexNoise?.frequency ?? 2.6 },
    uVertexNoiseSpeed: { value: doc.vertexNoise?.speed ?? 1.4 },
    uToonShadowColor: { value: toonShadowColor },

    // Shared global depth uniforms (updated once per frame by LFPStylePipeline)
    tSceneDepth: vfxSharedDepthUniforms.tSceneDepth,
    uCameraNearFar: vfxSharedDepthUniforms.uCameraNearFar,
    uViewportSize: vfxSharedDepthUniforms.uViewportSize,
    uDepthAvailable: vfxSharedDepthUniforms.uDepthAvailable,

    uDepthFade: { value: doc.depthFade ?? 0.0 },
    uIntersectionWidth: { value: doc.intersection?.width ?? 0.0 },
    uIntersectionColor: { value: interColor },
    uIntersectionHdr: { value: doc.intersection?.hdr ?? 2.8 },
    uIntersectionSharpness: { value: doc.intersection?.sharpness ?? 0.85 },
  };

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: variant.vertexShader,
    fragmentShader: variant.fragmentShader,
    side: doc.doubleSided === false ? THREE.FrontSide : THREE.DoubleSide,
    depthWrite: doc.depthWrite ?? false,
    depthTest: doc.depthTest ?? true,
    toneMapped: false, // Outputs linear HDR straight into LFPStylePipeline
  });
  applyBlendMode(material, blend);

  const flipCols = doc.flipbook?.cols ?? 1;
  const flipRows = doc.flipbook?.rows ?? 1;
  const flipTotal = Math.max(1, flipCols * flipRows);
  const flipFps = doc.flipbook?.fps ?? 16;
  const flipLoop = doc.flipbook?.loop ?? true;

  const update = (
    time: number,
    normalizedAge: number,
    params: VfxParamValues | undefined,
    intensityMultiplier: number,
    custom1?: readonly [number, number, number, number],
    custom2?: readonly [number, number, number, number],
  ) => {
    uniforms.uTime.value = time;
    uniforms.uOpacity.value = Math.max(0, evalScalarExpr(opacityExpr, normalizedAge, params));
    uniforms.uIntensity.value = Math.max(0, intensityMultiplier);

    resolveColorParamString(doc.tintColor, 0xffffff, params, tintColor);
    if (useColorRamp && doc.colorRamp) {
      resolveColorParamString(doc.colorRamp.outer, 0x1a0814, params, outerColor);
      resolveColorParamString(doc.colorRamp.mid, 0xff5a1f, params, midColor);
      resolveColorParamString(doc.colorRamp.core, 0xfff8e6, params, coreColor);
      uniforms.uHdrBoost.value = Math.max(0, evalScalarExpr(hdrBoostExpr, normalizedAge, params));
    }
    if (useDissolve && doc.dissolve) {
      uniforms.uDissolveProgress.value = evalScalarExpr(
        dissolveProgressExpr,
        normalizedAge,
        params,
      );
      resolveColorParamString(doc.dissolve.edgeColor, 0xfff0c4, params, edgeColor);
    }
    if (useCenterErode) {
      uniforms.uCenterErodeScale.value = evalScalarExpr(
        centerErodeScaleExpr,
        normalizedAge,
        params,
      );
    }
    if (useDistortion) {
      uniforms.uDistortionStrength.value = evalScalarExpr(
        distortionStrengthExpr,
        normalizedAge,
        params,
      );
    }
    if (useFresnel && doc.fresnel) {
      resolveColorParamString(doc.fresnel.color, 0x66d9ff, params, fresnelColor);
    }
    if (useVertexNoise) {
      uniforms.uVertexNoiseAmp.value = evalScalarExpr(
        vertexNoiseAmpExpr,
        normalizedAge,
        params,
      );
      if (useToonLit) {
        resolveColorParamString(
          doc.vertexNoise?.toonShadowColor,
          0x4c4866,
          params,
          toonShadowColor,
        );
      }
    }
    if (usesDepth && doc.intersection) {
      resolveColorParamString(doc.intersection.color, 0x7be0ff, params, interColor);
    }
    if (useFlipbook && !options.instanced) {
      const rawFrame = time * flipFps;
      uniforms.uFlipbookUniform.value = flipLoop
        ? rawFrame % flipTotal
        : Math.min(flipTotal - 1, rawFrame);
    }
    if (custom1) {
      (uniforms.uCustom1Uniform.value as THREE.Vector4).set(
        custom1[0],
        custom1[1],
        custom1[2],
        custom1[3],
      );
    }
    if (custom2) {
      (uniforms.uCustom2Uniform.value as THREE.Vector4).set(
        custom2[0],
        custom2[1],
        custom2[2],
        custom2[3],
      );
    }
  };

  // Run initial sync so frame 0 uniforms are valid
  update(0, 0, undefined, 1.0);

  return {
    material,
    usesDepth,
    update,
    dispose: () => {
      material.dispose();
    },
  };
}
