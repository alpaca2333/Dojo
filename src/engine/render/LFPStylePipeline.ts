import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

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
 * Fullscreen HDR composite pass:
 * - Scene HDR color + selective HDR bloom
 * - ACES Filmic tonemapping + sRGB output
 */
const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tSceneColor;
uniform sampler2D tBloom;
uniform float uBloomIntensity;

varying vec2 vUv;

void main() {
	vec3 sceneHdr = texture2D( tSceneColor, vUv ).rgb;
	vec3 bloomHdr = uBloomIntensity > 0.0 ? texture2D( tBloom, vUv ).rgb * uBloomIntensity : vec3( 0.0 );
	gl_FragColor = vec4( max( sceneHdr + bloomHdr, vec3( 0.0 ) ), 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}
`;

const _bufSize = new THREE.Vector2();

export class LFPStylePipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private sceneColorTarget: THREE.WebGLRenderTarget;
  private readonly bloomMips: THREE.WebGLRenderTarget[] = [];

  private readonly bloomPrefilterMat: THREE.ShaderMaterial;
  private readonly bloomDownsampleMat: THREE.ShaderMaterial;
  private readonly bloomUpsampleMat: THREE.ShaderMaterial;
  private readonly bloomPrefilterQuad: FullScreenQuad;
  private readonly bloomDownsampleQuad: FullScreenQuad;
  private readonly bloomUpsampleQuad: FullScreenQuad;
  private readonly compositeMaterial: THREE.ShaderMaterial;
  private readonly compositeQuad: FullScreenQuad;
  private readonly debugOverlayScene = new THREE.Scene();
  private activeDebugOverlay: THREE.LineSegments;

  constructor(renderer: THREE.WebGLRenderer, debugOverlayObject: THREE.LineSegments) {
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
      // Depth is needed for rasterization, but no subsequent pass samples it.
      resolveDepthBuffer: false,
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
        tBloom: { value: this.bloomMips[0].texture },
        uBloomIntensity: { value: 0.16 },
      },
      vertexShader: COMPOSITE_VERT,
      fragmentShader: COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: true,
    });

    this.compositeQuad = new FullScreenQuad(this.compositeMaterial);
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
    for (let i = 0; i < this.bloomMips.length; i++) {
      const mw = Math.max(1, Math.floor(w / (1 << (i + 1))));
      const mh = Math.max(1, Math.floor(h / (1 << (i + 1))));
      this.bloomMips[i].setSize(mw, mh);
    }
    (this.bloomPrefilterMat.uniforms.uTexelSize.value as THREE.Vector2).set(
      1 / w,
      1 / h,
    );
  }

  private renderBloom(): void {
    const renderer = this.renderer;
    // The opaque, fullscreen downsample passes overwrite each mip before the upsample blends into it.
    // 1) Karis-weighted HDR prefilter -> mip 0 (1/2 res)
    this.bloomPrefilterMat.uniforms.tInput.value = this.sceneColorTarget.texture;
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
  }

  public render(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    debugOverlayObject = this.activeDebugOverlay,
  ): void {
    const renderer = this.renderer;
    const prevAutoClear = renderer.autoClear;

    if (debugOverlayObject !== this.activeDebugOverlay) {
      this.debugOverlayScene.remove(this.activeDebugOverlay);
      this.debugOverlayScene.add(debugOverlayObject);
      this.activeDebugOverlay = debugOverlayObject;
    }

    try {
      // 1) 4x MSAA Linear HDR Lit Scene (Layer 0). Let Three clear it once with the scene background.
      camera.layers.set(0);
      renderer.autoClear = true;
      renderer.setRenderTarget(this.sceneColorTarget);
      renderer.render(scene, camera);

      // 2) Selective HDR Progressive Bloom; all subsequent passes manage their own coverage.
      renderer.autoClear = false;
      if (this.compositeMaterial.uniforms.uBloomIntensity.value > 0.001) {
        this.renderBloom();
      }

      // 3) Present by overwriting the whole canvas, never clearing the visible framebuffer first.
      renderer.setRenderTarget(null);
      this.compositeQuad.render(renderer);

      // 4) DebugDraw lines do not test depth. Skip the entire pass when there are none.
      if (debugOverlayObject.visible && debugOverlayObject.geometry.drawRange.count > 0) {
        renderer.render(this.debugOverlayScene, camera);
      }
    } finally {
      renderer.autoClear = prevAutoClear;
    }
  }

  public dispose(): void {
    this.sceneColorTarget.dispose();
    for (const mip of this.bloomMips) {
      mip.dispose();
    }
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
