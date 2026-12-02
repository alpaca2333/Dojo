import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import {
  LFPStyleSettings,
  DEFAULT_LFP_STYLE_SETTINGS,
} from './LFPStyleSettings';
import {
  LAYER_GBUFFER_CHARACTER,
  LAYER_GBUFFER_ENV,
} from './LFPStyleMaterial';

const MAX_LOCAL_LIGHTS = 8;
const BLOOM_MIP_COUNT = 4;

const COMPOSITE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

// Karis-weighted soft-knee HDR prefilter (eliminates thin-filament firefly shimmer)
const BLOOM_PREFILTER_FRAG = /* glsl */ `
uniform sampler2D tInput;
uniform vec2 uTexelSize;
uniform float uThreshold;
uniform float uKnee;

varying vec2 vUv;

vec3 softThreshold( vec3 c ) {
	float br = max( c.r, max( c.g, c.b ) );
	float soft = clamp( br - uThreshold + uKnee, 0.0, 2.0 * uKnee );
	soft = ( soft * soft ) / max( 4.0 * uKnee, 1e-4 );
	float contrib = max( soft, br - uThreshold ) / max( br, 1e-4 );
	return c * contrib;
}

float karisWeight( vec3 c ) {
	float luma = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
	return 1.0 / ( 1.0 + luma );
}

void main() {
	vec2 o = uTexelSize * 0.5;
	vec3 a = softThreshold( max( texture2D( tInput, vUv + vec2( -o.x, -o.y ) ).rgb, vec3( 0.0 ) ) );
	vec3 b = softThreshold( max( texture2D( tInput, vUv + vec2(  o.x, -o.y ) ).rgb, vec3( 0.0 ) ) );
	vec3 c = softThreshold( max( texture2D( tInput, vUv + vec2( -o.x,  o.y ) ).rgb, vec3( 0.0 ) ) );
	vec3 d = softThreshold( max( texture2D( tInput, vUv + vec2(  o.x,  o.y ) ).rgb, vec3( 0.0 ) ) );

	float wa = karisWeight( a );
	float wb = karisWeight( b );
	float wc = karisWeight( c );
	float wd = karisWeight( d );
	vec3 sum = ( a * wa + b * wb + c * wc + d * wd ) / max( wa + wb + wc + wd, 1e-4 );
	gl_FragColor = vec4( sum, 1.0 );
}
`;

// 13-tap Jimenez / UE progressive downsample filter
const BLOOM_DOWNSAMPLE_FRAG = /* glsl */ `
uniform sampler2D tInput;
uniform vec2 uTexelSize;

varying vec2 vUv;

void main() {
	vec2 d = uTexelSize;
	vec3 A = texture2D( tInput, vUv + vec2( -2.0 * d.x,  2.0 * d.y ) ).rgb;
	vec3 B = texture2D( tInput, vUv + vec2(  0.0,       2.0 * d.y ) ).rgb;
	vec3 C = texture2D( tInput, vUv + vec2(  2.0 * d.x,  2.0 * d.y ) ).rgb;
	vec3 D = texture2D( tInput, vUv + vec2( -2.0 * d.x,  0.0      ) ).rgb;
	vec3 E = texture2D( tInput, vUv ).rgb;
	vec3 F = texture2D( tInput, vUv + vec2(  2.0 * d.x,  0.0      ) ).rgb;
	vec3 G = texture2D( tInput, vUv + vec2( -2.0 * d.x, -2.0 * d.y ) ).rgb;
	vec3 H = texture2D( tInput, vUv + vec2(  0.0,      -2.0 * d.y ) ).rgb;
	vec3 I = texture2D( tInput, vUv + vec2(  2.0 * d.x, -2.0 * d.y ) ).rgb;

	vec3 J = texture2D( tInput, vUv + vec2( -d.x,  d.y ) ).rgb;
	vec3 K = texture2D( tInput, vUv + vec2(  d.x,  d.y ) ).rgb;
	vec3 L = texture2D( tInput, vUv + vec2( -d.x, -d.y ) ).rgb;
	vec3 M = texture2D( tInput, vUv + vec2(  d.x, -d.y ) ).rgb;

	vec3 res = E * 0.125;
	res += ( A + C + G + I ) * 0.03125;
	res += ( B + D + F + H ) * 0.0625;
	res += ( J + K + L + M ) * 0.125;
	gl_FragColor = vec4( max( res, vec3( 0.0 ) ), 1.0 );
}
`;

// 9-tap tent filter additive upsample
const BLOOM_UPSAMPLE_FRAG = /* glsl */ `
uniform sampler2D tInput;
uniform vec2 uTexelSize;
uniform float uRadius;

varying vec2 vUv;

void main() {
	vec2 d = uTexelSize * uRadius;
	vec3 a = texture2D( tInput, vUv + vec2( -d.x,  d.y ) ).rgb;
	vec3 b = texture2D( tInput, vUv + vec2(  0.0,  d.y ) ).rgb;
	vec3 c = texture2D( tInput, vUv + vec2(  d.x,  d.y ) ).rgb;
	vec3 e = texture2D( tInput, vUv + vec2( -d.x,  0.0 ) ).rgb;
	vec3 f = texture2D( tInput, vUv ).rgb;
	vec3 g = texture2D( tInput, vUv + vec2(  d.x,  0.0 ) ).rgb;
	vec3 h = texture2D( tInput, vUv + vec2( -d.x, -d.y ) ).rgb;
	vec3 i = texture2D( tInput, vUv + vec2(  0.0, -d.y ) ).rgb;
	vec3 j = texture2D( tInput, vUv + vec2(  d.x, -d.y ) ).rgb;

	vec3 res = f * 4.0 + ( b + e + g + i ) * 2.0 + ( a + c + h + j );
	gl_FragColor = vec4( res * ( 0.65 / 16.0 ), 1.0 );
}
`;

/**
 * Fullscreen screen-space pass implementing LFP_Proj's ReflectionEnvironmentPixelShader.usf:
 * - LFPStyle_ProjectWorldDirToScreen
 * - LFPStyle_RimMaskAlongDir (CustomStencil character silhouette mode + Depth discontinuity fallback)
 * - LFPStyle_AccumulateLocalLightTint (Scheme 3: main directional light defines rim shape, local lights tint color)
 * - Hue-preserving LFPStyleRimMaxLuminance clamp
 * - Exponential fog attenuation + ACES Filmic tonemapping + sRGB output
 */
const COMPOSITE_FRAG = /* glsl */ `
#include <packing>

uniform sampler2D tSceneColor;
uniform sampler2D tGBuffer;
uniform sampler2D tSceneDepth;
uniform sampler2D tBloom;
uniform float uBloomIntensity;

uniform vec2 uResolution;
uniform float uPixelRatio;
uniform float uCameraNear;
uniform float uCameraFar;
uniform mat4 uViewProjMatrix;
uniform mat4 uInvViewProjMatrix;
uniform mat4 uCameraWorldMatrix;
uniform vec3 uCameraPos;
uniform float uFogDensity;

// Directional Light (surface -> light direction + linear HDR color)
uniform float uHasDirLight;
uniform vec3 uDirLightDir;
uniform vec3 uDirLightColor;

// Local Point Lights for Scheme 3 Rim Tinting
uniform int uLocalLightCount;
uniform vec3 uLocalLightPos[ ${MAX_LOCAL_LIGHTS} ];
uniform vec3 uLocalLightColor[ ${MAX_LOCAL_LIGHTS} ];
uniform float uLocalLightRadius[ ${MAX_LOCAL_LIGHTS} ];

// LFPStyle Rim CVar equivalents
uniform float uLfpEnabled;
uniform float uRimUseStencil;
uniform vec3 uRimLitColor;
uniform vec3 uRimBackColor;
uniform float uRimLitIntensity;
uniform float uRimBackIntensity;
uniform float uRimLitWidthPixels;
uniform float uRimBackWidthPixels;
uniform float uRimDepthThreshold;
uniform float uRimDepthScale;
uniform float uRimFeather;
uniform float uRimFollowLightColor;
uniform float uRimLocalLightScale;
uniform float uRimUseNoLTint;
uniform float uRimMaxLuminance;

varying vec2 vUv;

float getLinearEyeDepth( const in vec2 uv ) {
	float fragCoordZ = texture2D( tSceneDepth, uv ).x;
	if ( fragCoordZ >= 0.999999 ) {
		return uCameraFar;
	}
	float viewZ = perspectiveDepthToViewZ( fragCoordZ, uCameraNear, uCameraFar );
	return -viewZ;
}

vec3 reconstructWorldPos( const in vec2 uv, const in float fragCoordZ ) {
	vec4 clipPos = vec4( uv * 2.0 - 1.0, fragCoordZ * 2.0 - 1.0, 1.0 );
	vec4 worldPos4 = uInvViewProjMatrix * clipPos;
	return worldPos4.xyz / max( worldPos4.w, 1e-6 );
}

// Port of LFPStyle_ProjectWorldDirToScreen (in physical pixel space)
vec2 projectWorldDirToScreenPixels( const in vec3 worldDir, const in vec3 worldPos ) {
	vec4 clipA = uViewProjMatrix * vec4( worldPos, 1.0 );
	vec4 clipB = uViewProjMatrix * vec4( worldPos + worldDir, 1.0 );
	vec2 ndcA = clipA.xy / max( clipA.w, 1e-4 );
	vec2 ndcB = clipB.xy / max( clipB.w, 1e-4 );
	// In WebGL both NDC +Y and texture UV +Y point upward; scale by 0.5 * uResolution for exact pixel units
	return ( ndcB - ndcA ) * 0.5 * uResolution;
}

float evalStencilSample( const in vec2 sampleUv, const in float centerDepth ) {
	vec2 clampedUv = clamp( sampleUv, vec2( 0.0005 ), vec2( 0.9995 ) );
	float neighborCharAlpha = texture2D( tGBuffer, clampedUv ).a;
	if ( neighborCharAlpha > 0.5 ) {
		// Neighbor is also character (e.g. arm overlapping chest) -> interior, no rim
		return 0.0;
	}
	// Exclude contact edges caused by closer foreground obstacles occluding the character
	float neighborDepth = getLinearEyeDepth( clampedUv );
	if ( neighborDepth < centerDepth - 0.12 ) {
		return 0.0;
	}
	// True outer character silhouette (including grounded feet where floor depth ~= foot depth!)
	return 1.0;
}

// Port of LFPStyle_RimMaskAlongDir
float computeRimMaskAlongDir(
	const in vec2 centerUv,
	const in vec2 dirPixels,
	const in float widthLogicalPixels,
	const in float centerDepth
) {
	float dirLen = length( dirPixels );
	float widthPx = widthLogicalPixels * uPixelRatio;
	if ( dirLen < 1e-4 || widthPx <= 0.0 ) {
		return 0.0;
	}
	vec2 dirN = dirPixels / dirLen;

	if ( uRimUseStencil > 0.5 ) {
		// 2-tap sub-pixel feather along dirN for smooth anti-aliased anime silhouette edge
		vec2 offsetOuter = ( dirN * widthPx ) / uResolution;
		vec2 offsetInner = ( dirN * max( widthPx * 0.55, 0.5 ) ) / uResolution;
		float mOuter = evalStencilSample( centerUv + offsetOuter, centerDepth );
		float mInner = evalStencilSample( centerUv + offsetInner, centerDepth );
		return 0.65 * mOuter + 0.35 * mInner;
	}

	// Depth-discontinuity fallback mode (UseStencil = 0)
	vec2 offsetUv = clamp( centerUv + ( dirN * widthPx ) / uResolution, vec2( 0.0005 ), vec2( 0.9995 ) );
	float neighborDepth = getLinearEyeDepth( offsetUv );
	float depthDiff = neighborDepth - centerDepth;
	float threshold = uRimDepthThreshold + uRimDepthScale * centerDepth;
	float feather = max( uRimFeather, 1e-4 );
	return clamp( smoothstep( threshold, threshold + feather, depthDiff ), 0.0, 1.0 );
}

// Port of LFPStyle_AccumulateLocalLightTint (Scheme 3: local lights only tint rim color/luminance)
vec3 accumulateLocalLightTint( const in vec3 worldPos, const in vec3 worldNormal ) {
	if ( uRimLocalLightScale <= 0.0 || uLocalLightCount <= 0 ) {
		return vec3( 0.0 );
	}
	vec3 accum = vec3( 0.0 );
	for ( int i = 0; i < ${MAX_LOCAL_LIGHTS}; i ++ ) {
		if ( i >= uLocalLightCount ) break;
		vec3 toLight = uLocalLightPos[ i ] - worldPos;
		float distSq = dot( toLight, toLight );
		float radius = max( uLocalLightRadius[ i ], 0.01 );
		float invRadius = 1.0 / radius;
		float ratioSq = distSq * invRadius * invRadius;
		if ( ratioSq >= 1.0 ) continue;

		// UE inverse-squared window falloff: Square(saturate(1 - Square(distSq * Square(invRadius))))
		float window = max( 0.0, 1.0 - ratioSq * ratioSq );
		float lightMask = window * window;

		vec3 Ln = toLight * inversesqrt( max( distSq, 1e-8 ) );
		float facing = uRimUseNoLTint > 0.5 ? clamp( dot( worldNormal, Ln ), 0.0, 1.0 ) : 1.0;
		accum += uLocalLightColor[ i ] * ( lightMask * facing );
	}
	return accum * uRimLocalLightScale;
}

vec3 computeLFPStyleRim( const in vec2 uv ) {
	if ( uLfpEnabled < 0.5 || uHasDirLight < 0.5 ) {
		return vec3( 0.0 );
	}
	if ( uRimLitWidthPixels <= 0.0 && uRimBackWidthPixels <= 0.0 ) {
		return vec3( 0.0 );
	}

	float rawDepth = texture2D( tSceneDepth, uv ).x;
	if ( rawDepth >= 0.999999 ) {
		return vec3( 0.0 );
	}

	vec4 gb = texture2D( tGBuffer, uv );
	if ( uRimUseStencil > 0.5 && gb.a < 0.5 ) {
		return vec3( 0.0 );
	}

	float centerDepth = -perspectiveDepthToViewZ( rawDepth, uCameraNear, uCameraFar );
	vec3 worldPos = reconstructWorldPos( uv, rawDepth );

	vec2 lightDirPixels = projectWorldDirToScreenPixels( uDirLightDir, worldPos );
	float litMask = computeRimMaskAlongDir( uv, lightDirPixels, uRimLitWidthPixels, centerDepth );
	float backMask = computeRimMaskAlongDir( uv, -lightDirPixels, uRimBackWidthPixels, centerDepth );

	if ( litMask <= 0.0 && backMask <= 0.0 ) {
		return vec3( 0.0 );
	}

	vec3 viewNormal = unpackRGBToNormal( gb.rgb );
	vec3 worldNormal = normalize( mat3( uCameraWorldMatrix ) * viewNormal );

	vec3 mainTint = mix( vec3( 1.0 ), uDirLightColor, uRimFollowLightColor );
	vec3 localTint = accumulateLocalLightTint( worldPos, worldNormal );
	vec3 lightTint = mainTint + localTint;

	vec3 litRim = uRimLitColor * ( uRimLitIntensity * litMask ) * lightTint;
	vec3 backRim = uRimBackColor * ( uRimBackIntensity * backMask ) * lightTint;
	vec3 rim = litRim + backRim;

	// Hue-preserving luminance cap (ReflectionEnvironmentPixelShader.usf:630-637)
	if ( uRimMaxLuminance > 0.0 ) {
		float maxComp = max( rim.r, max( rim.g, rim.b ) );
		if ( maxComp > uRimMaxLuminance ) {
			rim *= uRimMaxLuminance / maxComp;
		}
	}

	// Attenuate rim by exponential distance fog identically to scene surfaces
	if ( uFogDensity > 0.0 ) {
		float dist = length( worldPos - uCameraPos );
		float fogTransmittance = exp( -uFogDensity * uFogDensity * dist * dist );
		rim *= fogTransmittance;
	}

	return rim;
}

void main() {
	vec3 sceneHdr = texture2D( tSceneColor, vUv ).rgb;
	vec3 rimHdr = computeLFPStyleRim( vUv );
	vec3 bloomHdr = uBloomIntensity > 0.0 ? texture2D( tBloom, vUv ).rgb * uBloomIntensity : vec3( 0.0 );
	gl_FragColor = vec4( max( sceneHdr + rimHdr + bloomHdr, vec3( 0.0 ) ), 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}
`;

function createGBufferNormalMaterial(alphaValue: 0 | 1): THREE.MeshNormalMaterial {
  const mat = new THREE.MeshNormalMaterial({
    blending: THREE.NoBlending,
  });
  mat.customProgramCacheKey = () => `dojo_gbuffer_normal_a${alphaValue}`;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      'gl_FragColor.a = 1.0;',
      `gl_FragColor.a = ${alphaValue.toFixed(1)};`,
    );
  };
  return mat;
}

const _bufSize = new THREE.Vector2();
const _viewProj = new THREE.Matrix4();
const _invViewProj = new THREE.Matrix4();
const _lightWorldPos = new THREE.Vector3();
const _targetWorldPos = new THREE.Vector3();
const _dirLightVec = new THREE.Vector3(0.4, 0.85, -0.35).normalize();
const _savedClearColor = new THREE.Color();

export class LFPStylePipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private sceneColorTarget: THREE.WebGLRenderTarget;
  private gbufferTarget: THREE.WebGLRenderTarget;
  private readonly bloomMips: THREE.WebGLRenderTarget[] = [];

  private readonly envGBufferMaterial = createGBufferNormalMaterial(0);
  private readonly charGBufferMaterial = createGBufferNormalMaterial(1);
  private readonly bloomPrefilterMat: THREE.ShaderMaterial;
  private readonly bloomDownsampleMat: THREE.ShaderMaterial;
  private readonly bloomUpsampleMat: THREE.ShaderMaterial;
  private readonly bloomPrefilterQuad: FullScreenQuad;
  private readonly bloomDownsampleQuad: FullScreenQuad;
  private readonly bloomUpsampleQuad: FullScreenQuad;
  private readonly compositeMaterial: THREE.ShaderMaterial;
  private readonly compositeQuad: FullScreenQuad;
  private readonly debugOverlayScene = new THREE.Scene();
  private activeDebugOverlay: THREE.Object3D | null = null;

  private readonly localLightPosArray: THREE.Vector3[] = Array.from(
    { length: MAX_LOCAL_LIGHTS },
    () => new THREE.Vector3(),
  );
  private readonly localLightColorArray: THREE.Color[] = Array.from(
    { length: MAX_LOCAL_LIGHTS },
    () => new THREE.Color(),
  );
  private readonly localLightRadiusArray = new Float32Array(MAX_LOCAL_LIGHTS);

  constructor(
    renderer: THREE.WebGLRenderer,
    debugOverlayObject: THREE.Object3D,
    initialSettings: LFPStyleSettings = DEFAULT_LFP_STYLE_SETTINGS,
  ) {
    this.renderer = renderer;
    this.activeDebugOverlay = debugOverlayObject;
    this.debugOverlayScene.add(debugOverlayObject);

    renderer.getDrawingBufferSize(_bufSize);
    const w = Math.max(1, _bufSize.x);
    const h = Math.max(1, _bufSize.y);

    // 4x MSAA Linear HDR color target
    this.sceneColorTarget = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: 4,
      depthBuffer: true,
    });

    // Single-sample GBuffer: RGB = viewNormal, A = CustomStencil character flag, DepthTexture = SceneDepth
    const depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;

    this.gbufferTarget = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      depthTexture: depthTex,
      samples: 0,
    });

    // Progressive 4-mip HDR Bloom pyramid (1/2, 1/4, 1/8, 1/16 resolution)
    for (let i = 0; i < BLOOM_MIP_COUNT; i++) {
      const mw = Math.max(1, Math.floor(w / (1 << (i + 1))));
      const mh = Math.max(1, Math.floor(h / (1 << (i + 1))));
      this.bloomMips.push(
        new THREE.WebGLRenderTarget(mw, mh, {
          type: THREE.HalfFloatType,
          minFilter: THREE.LinearFilter,
          magFilter: THREE.LinearFilter,
          depthBuffer: false,
          stencilBuffer: false,
          samples: 0,
        }),
      );
    }

    this.bloomPrefilterMat = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: this.sceneColorTarget.texture },
        uTexelSize: { value: new THREE.Vector2(1 / w, 1 / h) },
        uThreshold: { value: 1.65 },
        uKnee: { value: 0.45 },
      },
      vertexShader: COMPOSITE_VERT,
      fragmentShader: BLOOM_PREFILTER_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.bloomDownsampleMat = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: COMPOSITE_VERT,
      fragmentShader: BLOOM_DOWNSAMPLE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.bloomUpsampleMat = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
        uRadius: { value: 1.15 },
      },
      vertexShader: COMPOSITE_VERT,
      fragmentShader: BLOOM_UPSAMPLE_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.bloomPrefilterQuad = new FullScreenQuad(this.bloomPrefilterMat);
    this.bloomDownsampleQuad = new FullScreenQuad(this.bloomDownsampleMat);
    this.bloomUpsampleQuad = new FullScreenQuad(this.bloomUpsampleMat);

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tSceneColor: { value: this.sceneColorTarget.texture },
        tGBuffer: { value: this.gbufferTarget.texture },
        tSceneDepth: { value: this.gbufferTarget.depthTexture },
        tBloom: { value: this.bloomMips[0].texture },
        uBloomIntensity: { value: 0.16 },

        uResolution: { value: new THREE.Vector2(w, h) },
        uPixelRatio: { value: renderer.getPixelRatio() },
        uCameraNear: { value: 0.08 },
        uCameraFar: { value: 200 },
        uViewProjMatrix: { value: new THREE.Matrix4() },
        uInvViewProjMatrix: { value: new THREE.Matrix4() },
        uCameraWorldMatrix: { value: new THREE.Matrix4() },
        uCameraPos: { value: new THREE.Vector3() },
        uFogDensity: { value: 0.017 },

        uHasDirLight: { value: 1.0 },
        uDirLightDir: { value: new THREE.Vector3(0, 1, 0) },
        uDirLightColor: { value: new THREE.Color(1, 1, 1) },

        uLocalLightCount: { value: 0 },
        uLocalLightPos: { value: this.localLightPosArray },
        uLocalLightColor: { value: this.localLightColorArray },
        uLocalLightRadius: { value: this.localLightRadiusArray },

        uLfpEnabled: { value: 1.0 },
        uRimUseStencil: { value: 1.0 },
        uRimLitColor: { value: new THREE.Color('#ffffff') },
        uRimBackColor: { value: new THREE.Color('#e6f1ff') },
        uRimLitIntensity: { value: 0.36 },
        uRimBackIntensity: { value: 0.62 },
        uRimLitWidthPixels: { value: 2.0 },
        uRimBackWidthPixels: { value: 2.8 },
        uRimDepthThreshold: { value: 0.04 },
        uRimDepthScale: { value: 0.02 },
        uRimFeather: { value: 0.02 },
        uRimFollowLightColor: { value: 1.0 },
        uRimLocalLightScale: { value: 1.0 },
        uRimUseNoLTint: { value: 1.0 },
        uRimMaxLuminance: { value: 3.0 },
      },
      vertexShader: COMPOSITE_VERT,
      fragmentShader: COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: true,
    });

    this.applySettings(initialSettings);
    this.compositeQuad = new FullScreenQuad(this.compositeMaterial);
  }

  public applySettings(s: LFPStyleSettings): void {
    const u = this.compositeMaterial.uniforms;
    u.uLfpEnabled.value = s.enabled ? 1.0 : 0.0;
    u.uRimUseStencil.value = s.rimUseStencil ? 1.0 : 0.0;
    (u.uRimLitColor.value as THREE.Color).set(s.rimLitColorHex);
    (u.uRimBackColor.value as THREE.Color).set(s.rimBackColorHex);
    u.uRimLitIntensity.value = s.rimLitIntensity;
    u.uRimBackIntensity.value = s.rimBackIntensity;
    u.uRimLitWidthPixels.value =
      s.enabled && s.rimEnable ? s.rimLitWidthPixels : 0.0;
    u.uRimBackWidthPixels.value =
      s.enabled && s.rimEnable ? s.rimBackWidthPixels : 0.0;
    u.uRimDepthThreshold.value = s.rimDepthThreshold;
    u.uRimDepthScale.value = s.rimDepthScale;
    u.uRimFeather.value = s.rimFeather;
    u.uRimFollowLightColor.value = s.rimFollowLightColor ? 1.0 : 0.0;
    u.uRimLocalLightScale.value =
      s.enabled && s.rimEnable ? s.rimLocalLightScale : 0.0;
    u.uRimUseNoLTint.value = s.rimUseNoLTint ? 1.0 : 0.0;
    u.uRimMaxLuminance.value = s.rimMaxLuminance;
  }

  public setBloomIntensity(intensity: number): void {
    this.compositeMaterial.uniforms.uBloomIntensity.value = Math.max(
      0,
      intensity,
    );
  }

  public resize(): void {
    this.renderer.getDrawingBufferSize(_bufSize);
    const w = Math.max(1, _bufSize.x);
    const h = Math.max(1, _bufSize.y);
    this.sceneColorTarget.setSize(w, h);
    this.gbufferTarget.setSize(w, h);
    for (let i = 0; i < this.bloomMips.length; i++) {
      const mw = Math.max(1, Math.floor(w / (1 << (i + 1))));
      const mh = Math.max(1, Math.floor(h / (1 << (i + 1))));
      this.bloomMips[i].setSize(mw, mh);
    }
    (this.bloomPrefilterMat.uniforms.uTexelSize.value as THREE.Vector2).set(
      1 / w,
      1 / h,
    );
    const u = this.compositeMaterial.uniforms;
    (u.uResolution.value as THREE.Vector2).set(w, h);
    u.uPixelRatio.value = this.renderer.getPixelRatio();
  }

  private renderBloom(): void {
    const renderer = this.renderer;
    const prevAutoClear = renderer.autoClear;

    // 1) Karis-weighted HDR prefilter -> mip 0 (1/2 res)
    renderer.autoClear = true;
    this.bloomPrefilterMat.uniforms.tInput.value =
      this.sceneColorTarget.texture;
    renderer.setRenderTarget(this.bloomMips[0]);
    this.bloomPrefilterQuad.render(renderer);

    // 2) Progressive 13-tap downsample chain (mip 0 -> 1 -> 2 -> 3)
    for (let i = 1; i < this.bloomMips.length; i++) {
      const src = this.bloomMips[i - 1];
      const dst = this.bloomMips[i];
      this.bloomDownsampleMat.uniforms.tInput.value = src.texture;
      (this.bloomDownsampleMat.uniforms.uTexelSize.value as THREE.Vector2).set(
        1 / Math.max(1, src.width),
        1 / Math.max(1, src.height),
      );
      renderer.setRenderTarget(dst);
      this.bloomDownsampleQuad.render(renderer);
    }

    // 3) Additive 9-tap tent upsample chain (mip 3 -> 2 -> 1 -> 0)
    renderer.autoClear = false;
    for (let i = this.bloomMips.length - 1; i >= 1; i--) {
      const src = this.bloomMips[i];
      const dst = this.bloomMips[i - 1];
      this.bloomUpsampleMat.uniforms.tInput.value = src.texture;
      (this.bloomUpsampleMat.uniforms.uTexelSize.value as THREE.Vector2).set(
        1 / Math.max(1, src.width),
        1 / Math.max(1, src.height),
      );
      renderer.setRenderTarget(dst);
      this.bloomUpsampleQuad.render(renderer);
    }

    renderer.autoClear = prevAutoClear;
  }

  public render(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    mainDirLight: THREE.DirectionalLight | null,
    localPointLights: THREE.PointLight[],
    debugOverlayObject?: THREE.Object3D,
  ): void {
    const renderer = this.renderer;
    const u = this.compositeMaterial.uniforms;

    if (debugOverlayObject && debugOverlayObject !== this.activeDebugOverlay) {
      if (this.activeDebugOverlay) {
        this.debugOverlayScene.remove(this.activeDebugOverlay);
      }
      this.debugOverlayScene.add(debugOverlayObject);
      this.activeDebugOverlay = debugOverlayObject;
    }

    // 1) Pass 1: Render 4x MSAA Linear HDR Lit Scene (Layer 0)
    camera.layers.set(0);
    renderer.setRenderTarget(this.sceneColorTarget);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);

    // 2) Pass 2: Render GBuffer (Normal.rgb + CharacterStencil.a + DepthTexture) when Rim is active
    const needRimPass =
      u.uLfpEnabled.value > 0.5 &&
      (u.uRimLitWidthPixels.value > 0 || u.uRimBackWidthPixels.value > 0);

    if (needRimPass) {
      const prevBg = scene.background;
      const prevFog = scene.fog;
      const prevAutoClear = renderer.autoClear;
      const prevShadowAutoUpdate = renderer.shadowMap.autoUpdate;
      renderer.getClearColor(_savedClearColor);
      const savedClearAlpha = renderer.getClearAlpha();

      scene.background = null;
      scene.fog = null;
      renderer.shadowMap.autoUpdate = false;

      renderer.setRenderTarget(this.gbufferTarget);
      renderer.setClearColor(0x000000, 0.0);
      renderer.clear(true, true, false);

      renderer.autoClear = false;

      // Environment opaque geometry -> alpha = 0.0 + depth
      camera.layers.set(LAYER_GBUFFER_ENV);
      scene.overrideMaterial = this.envGBufferMaterial;
      renderer.render(scene, camera);

      // Character & attached weapon geometry -> alpha = 1.0 + depth (depth-tested against environment!)
      camera.layers.set(LAYER_GBUFFER_CHARACTER);
      scene.overrideMaterial = this.charGBufferMaterial;
      renderer.render(scene, camera);

      scene.overrideMaterial = null;
      scene.background = prevBg;
      scene.fog = prevFog;
      renderer.autoClear = prevAutoClear;
      renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      renderer.setClearColor(_savedClearColor, savedClearAlpha);
      camera.layers.set(0);
    }

    // 3) Update camera & light uniforms for Screen-Space Rim + Tonemap Composite
    camera.updateMatrixWorld();
    _viewProj.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    _invViewProj.multiplyMatrices(
      camera.matrixWorld,
      camera.projectionMatrixInverse,
    );

    u.uCameraNear.value = camera.near;
    u.uCameraFar.value = camera.far;
    (u.uViewProjMatrix.value as THREE.Matrix4).copy(_viewProj);
    (u.uInvViewProjMatrix.value as THREE.Matrix4).copy(_invViewProj);
    (u.uCameraWorldMatrix.value as THREE.Matrix4).copy(camera.matrixWorld);
    (u.uCameraPos.value as THREE.Vector3).setFromMatrixPosition(
      camera.matrixWorld,
    );
    u.uFogDensity.value =
      scene.fog && (scene.fog as THREE.FogExp2).isFogExp2
        ? (scene.fog as THREE.FogExp2).density
        : 0.0;

    if (mainDirLight && mainDirLight.visible && mainDirLight.intensity > 0) {
      mainDirLight.getWorldPosition(_lightWorldPos);
      mainDirLight.target.getWorldPosition(_targetWorldPos);
      _dirLightVec.subVectors(_lightWorldPos, _targetWorldPos).normalize();
      u.uHasDirLight.value = 1.0;
      (u.uDirLightDir.value as THREE.Vector3).copy(_dirLightVec);
      (u.uDirLightColor.value as THREE.Color)
        .copy(mainDirLight.color)
        .multiplyScalar(mainDirLight.intensity);
    } else {
      u.uHasDirLight.value = 0.0;
    }

    let count = 0;
    for (
      let i = 0;
      i < localPointLights.length && count < MAX_LOCAL_LIGHTS;
      i++
    ) {
      const pl = localPointLights[i];
      if (!pl.visible || pl.intensity <= 0) continue;
      pl.getWorldPosition(this.localLightPosArray[count]);
      this.localLightColorArray[count]
        .copy(pl.color)
        .multiplyScalar(pl.intensity);
      this.localLightRadiusArray[count] = pl.distance > 0 ? pl.distance : 12.0;
      count++;
    }
    u.uLocalLightCount.value = count;

    // 2.5) Selective HDR Progressive Bloom (only HDR emissives like lightning glow)
    if (u.uBloomIntensity.value > 0.001) {
      this.renderBloom();
    }

    // 4) Pass 3: Composite Scene HDR + LFPStyle Rim + HDR Bloom + ACES Filmic Tonemapping -> Screen
    renderer.setRenderTarget(null);
    renderer.clear(true, true, false);
    this.compositeQuad.render(renderer);

    // 5) Pass 4: Render crisp sRGB 3D Debug Draw overlay on top without tonemap desaturation
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.clearDepth();
    renderer.render(this.debugOverlayScene, camera);
    renderer.autoClear = prevAutoClear;
  }

  public dispose(): void {
    this.sceneColorTarget.dispose();
    this.gbufferTarget.depthTexture?.dispose();
    this.gbufferTarget.dispose();
    for (const mip of this.bloomMips) {
      mip.dispose();
    }
    this.envGBufferMaterial.dispose();
    this.charGBufferMaterial.dispose();
    this.bloomPrefilterMat.dispose();
    this.bloomDownsampleMat.dispose();
    this.bloomUpsampleMat.dispose();
    this.bloomPrefilterQuad.dispose();
    this.bloomDownsampleQuad.dispose();
    this.bloomUpsampleQuad.dispose();
    this.compositeMaterial.dispose();
    this.compositeQuad.dispose();
  }
}
