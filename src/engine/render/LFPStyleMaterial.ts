import * as THREE from 'three';
import {
  LFPStyleSettings,
  DEFAULT_LFP_STYLE_SETTINGS,
} from './LFPStyleSettings';

/** Camera layer 1: opaque environment meshes rendered into GBuffer (alpha = 0) */
export const LAYER_GBUFFER_ENV = 1;
/** Camera layer 2: character & weapon meshes rendered into GBuffer (alpha = 1, CustomStencil & 1 == 1) */
export const LAYER_GBUFFER_CHARACTER = 2;

export interface LFPStyleSharedUniforms {
  uLfpEnabled: { value: number };
  uLfpCustomData0: { value: number };
  uLfpSpecular: { value: number };
  uLfpSubsurfaceColor: { value: THREE.Color };
  uLfpRoughnessOverride: { value: number };
  uLfpShadowFeather: { value: number };
}

export function createLFPStyleSharedUniforms(
  initial: LFPStyleSettings = DEFAULT_LFP_STYLE_SETTINGS,
): LFPStyleSharedUniforms {
  const tint = new THREE.Color(initial.subsurfaceTintHex).multiplyScalar(
    initial.subsurfaceTintStrength,
  );
  return {
    uLfpEnabled: { value: initial.enabled ? 1.0 : 0.0 },
    uLfpCustomData0: { value: initial.customData0 },
    uLfpSpecular: { value: initial.specular },
    uLfpSubsurfaceColor: { value: tint },
    uLfpRoughnessOverride: { value: initial.roughnessOverride },
    uLfpShadowFeather: { value: initial.shadowFeather },
  };
}

export function syncLFPStyleSharedUniforms(
  uniforms: LFPStyleSharedUniforms,
  settings: LFPStyleSettings,
): void {
  uniforms.uLfpEnabled.value = settings.enabled ? 1.0 : 0.0;
  uniforms.uLfpCustomData0.value = settings.customData0;
  uniforms.uLfpSpecular.value = settings.specular;
  uniforms.uLfpRoughnessOverride.value = settings.roughnessOverride;
  uniforms.uLfpShadowFeather.value = settings.shadowFeather;
  uniforms.uLfpSubsurfaceColor.value
    .set(settings.subsurfaceTintHex)
    .multiplyScalar(settings.subsurfaceTintStrength);
}

const LFP_STYLE_BXDF_GLSL = /* glsl */ `
float lfpSafeSmoothstep( const in float edge0, const in float edge1, const in float x ) {
	float span = max( edge1 - edge0, 1e-4 );
	float t = clamp( ( x - edge0 ) / span, 0.0, 1.0 );
	return t * t * ( 3.0 - 2.0 * t );
}

// Faithful port of UE BRDF.ush: D_GGX( float a2, float NoH )
float lfpD_GGX_UE( const in float a2, const in float noh ) {
	float d = ( noh * a2 - noh ) * noh + 1.0;
	return a2 / max( PI * d * d, 1e-6 );
}

// Faithful port of LFP_Proj ShadingModels.ush::LFPStyleBxDF
// + DeferredLightingCommon.ush::SHADINGMODELID_LFPSTYLE
void RE_Direct_LFPStyle(
	const in IncidentLight rawLight,
	const in float surfaceShadow,
	const in float rawRoughness,
	const in vec3 geometryPosition,
	const in vec3 geometryNormal,
	const in vec3 geometryViewDir,
	const in vec3 geometryClearcoatNormal,
	const in PhysicalMaterial material,
	inout ReflectedLight reflectedLight
) {
	// Screen-space derivative computed unconditionally for strict WebGL2 / GLSL ES 3.00 compliance
	float shadowAA = fwidth( surfaceShadow ) * 0.75;

	if ( uLfpEnabled < 0.5 ) {
		IncidentLight shadowedLight = rawLight;
		shadowedLight.color *= surfaceShadow;
		RE_Direct_Physical( shadowedLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
		return;
	}

	vec3 N = normalize( geometryNormal );
	vec3 V = normalize( geometryViewDir );
	vec3 L = normalize( rawLight.direction );

	float lfpRoughness = uLfpRoughnessOverride >= 0.0 ? uLfpRoughnessOverride : rawRoughness;
	float terminatorRange = clamp( lfpRoughness - 0.5, 0.0, 1.0 );
	float specularOffset = max( ( uLfpSpecular - 1.0 ) * -0.25, 1e-4 );
	float offset = clamp( uLfpCustomData0, 0.0, 1.0 );

	float noL = dot( N, L ) * 2.0 - 2.0;
	float noLOffset = noL + offset * 4.0;

	// Sub-texel contour reconstruction on bilinear PCF shadow (0.5 isoline + fwidth AA):
	// Crisp anime shadow silhouette with zero square shadow-texel staircasing.
	float shadowFeather = max( uLfpShadowFeather, shadowAA );
	float stylizedShadow = lfpSafeSmoothstep( 0.5 - shadowFeather, 0.5 + shadowFeather, surfaceShadow );

	float attenuationColor = 1.0;
	float effectiveShadow = 1.0;
	if ( offset < 0.9999 ) {
		attenuationColor = lfpSafeSmoothstep( 0.5 - terminatorRange, 0.5 + terminatorRange, noLOffset );
		effectiveShadow = stylizedShadow;
	}

	// DeferredLightingCommon.ush:446 split light weight (* 0.25f), using quantized stylizedShadow
	vec3 splitLightWeight = rawLight.color * ( effectiveShadow * attenuationColor * 0.25 );

	// ShadingModels.ush:1172 Toon Diffuse
	float bxdfDiffuseStep = lfpSafeSmoothstep( -terminatorRange, terminatorRange, noLOffset );
	vec3 lfpDiffuse = ( bxdfDiffuseStep * 2.0 * 2.2 ) * BRDF_Lambert( material.diffuseColor );

	// ShadingModels.ush:1176 ToonStep GGX Specular
	vec3 halfSum = V + L;
	vec3 H = dot( halfSum, halfSum ) > 1e-8 ? normalize( halfSum ) : N;
	float noH = clamp( dot( N, H ), 0.0, 1.0 );
	float ggxVal = clamp( lfpD_GGX_UE( specularOffset, noH ), 0.0, 1.0 );
	float toonSpecStep = lfpSafeSmoothstep( 0.5 - terminatorRange, 0.5 + terminatorRange, ggxVal );
	vec3 lfpSpecular = toonSpecStep * ( material.specularColor * 8.0 );

	reflectedLight.directDiffuse += lfpDiffuse * splitLightWeight;
	reflectedLight.directSpecular += lfpSpecular * splitLightWeight;
}
`;

function buildLFPStyleLightsFragmentBegin(): string {
  const base = THREE.ShaderChunk.lights_fragment_begin;
  return base
    .replace(
      'IncidentLight directLight;',
      'IncidentLight directLight;\nfloat lfpSurfaceShadow = 1.0;',
    )
    .replace(
      /directLight\.color \*= \( directLight\.visible && receiveShadow \) \?/g,
      'lfpSurfaceShadow = ( directLight.visible && receiveShadow ) ?',
    )
    .replace(
      /RE_Direct\( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight \);/g,
      'RE_Direct_LFPStyle( directLight, lfpSurfaceShadow, roughnessFactor, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );\n\t\tlfpSurfaceShadow = 1.0;',
    );
}

/**
 * Upgrades a THREE.MeshStandardMaterial in-place to evaluate MSM_LFPStyle
 * (while preserving vertex colors, textures, normal maps, skinning, and dynamic toggle back to PBR).
 */
export function applyLFPStyleToMaterial(
  material: THREE.Material,
  sharedUniforms: LFPStyleSharedUniforms,
): void {
  if (!(material as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
    return;
  }
  const stdMat = material as THREE.MeshStandardMaterial;
  if (stdMat.userData.__lfpStylePatched) return;
  stdMat.userData.__lfpStylePatched = true;

  stdMat.customProgramCacheKey = () => 'dojo_msm_lfpstyle_v2';

  stdMat.onBeforeCompile = (shader) => {
    shader.uniforms.uLfpEnabled = sharedUniforms.uLfpEnabled;
    shader.uniforms.uLfpCustomData0 = sharedUniforms.uLfpCustomData0;
    shader.uniforms.uLfpSpecular = sharedUniforms.uLfpSpecular;
    shader.uniforms.uLfpSubsurfaceColor = sharedUniforms.uLfpSubsurfaceColor;
    shader.uniforms.uLfpRoughnessOverride =
      sharedUniforms.uLfpRoughnessOverride;
    shader.uniforms.uLfpShadowFeather = sharedUniforms.uLfpShadowFeather;

    shader.fragmentShader = shader.fragmentShader
      .replace(
        'uniform float opacity;',
        /* glsl */ `uniform float opacity;
uniform float uLfpEnabled;
uniform float uLfpCustomData0;
uniform float uLfpSpecular;
uniform vec3 uLfpSubsurfaceColor;
uniform float uLfpRoughnessOverride;
uniform float uLfpShadowFeather;`,
      )
      .replace(
        '#include <lights_physical_pars_fragment>',
        `#include <lights_physical_pars_fragment>\n${LFP_STYLE_BXDF_GLSL}`,
      )
      .replace(
        '#include <lights_fragment_begin>',
        buildLFPStyleLightsFragmentBegin(),
      )
      .replace(
        '#include <lights_fragment_end>',
        /* glsl */ `#include <lights_fragment_end>
	if ( uLfpEnabled > 0.5 ) {
		// ReflectionEnvironmentPixelShader.usf:884 -> SkyLighting += SubSurfaceColor.rgb * DiffuseColor
		reflectedLight.indirectDiffuse += uLfpSubsurfaceColor * material.diffuseColor;
	}`,
      );
  };

  stdMat.needsUpdate = true;
}

/**
 * Traverses an Object3D hierarchy (character or environment), converts all MeshStandardMaterials
 * to LFPStyle, optionally aligns roughness to LFP's 0.6 convention, and assigns GBuffer layers
 * (excluding LineSegments / helpers so wireframes & grids never pollute depth/stencil).
 */
export function applyLFPStyleToHierarchy(
  root: THREE.Object3D,
  sharedUniforms: LFPStyleSharedUniforms,
  options: { isCharacter: boolean; normalizeRoughnessToLFP?: boolean },
): void {
  const gbufferLayer = options.isCharacter
    ? LAYER_GBUFFER_CHARACTER
    : LAYER_GBUFFER_ENV;

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;

    mesh.layers.enable(gbufferLayer);

    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!m) continue;
      if (
        options.normalizeRoughnessToLFP &&
        (m as THREE.MeshStandardMaterial).isMeshStandardMaterial
      ) {
        (m as THREE.MeshStandardMaterial).roughness = 0.6;
      }
      applyLFPStyleToMaterial(m, sharedUniforms);
    }
  });
}
