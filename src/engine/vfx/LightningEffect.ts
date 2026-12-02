import * as THREE from 'three';

export type LightningColorPreset =
  | 'azure'
  | 'amethyst'
  | 'gold'
  | 'jade'
  | 'crimson';

export interface LightningPalette {
  /** Incandescent white-hot inner filament color */
  core: number;
  /** Vivid saturated ionized plasma sheath color */
  mid: number;
  /** Rich deeper-hue outer atmospheric corona color */
  outer: number;
  /** Accent tint for optional dynamic point light */
  light: number;
}

export const LIGHTNING_PRESETS: Record<LightningColorPreset, LightningPalette> =
  {
    /** 苍穹蓝电: Ice-white -> Electric Cyan -> Deep Cobalt Indigo */
    azure: {
      core: 0xecfbff,
      mid: 0x45dcff,
      outer: 0x1b52ff,
      light: 0x45c8ff,
    },
    /** 紫电清霜: Pale Lavender -> Vivid Orchid Violet -> Royal Indigo-Magenta */
    amethyst: {
      core: 0xf9eeff,
      mid: 0xc268ff,
      outer: 0x5c18ff,
      light: 0xb660ff,
    },
    /** 金乌圣雷: Warm Ivory -> Luminous Champagne Gold -> Molten Amber-Orange */
    gold: {
      core: 0xfffbe6,
      mid: 0xffc947,
      outer: 0xff5e14,
      light: 0xffb838,
    },
    /** 青冥灵雷: Mint-White -> Radiant Emerald-Jade -> Deep Viridian Cyan */
    jade: {
      core: 0xeafff7,
      mid: 0x2ef2b4,
      outer: 0x0ab5a6,
      light: 0x2be6aa,
    },
    /** 绯红狱雷: Rose-Ivory -> Neon Sakura-Crimson -> Deep Ruby-Violet */
    crimson: {
      core: 0xfff0f5,
      mid: 0xff3b78,
      outer: 0xc4145e,
      light: 0xff4076,
    },
  };

export type Vec3Like = THREE.Vector3 | readonly [number, number, number];

export interface LightningArcOptions {
  /** World-space start point of the lightning arc */
  start: Vec3Like;
  /** World-space end point of the lightning arc */
  end: Vec3Like;

  /** Curated 3-stop chromatic palette preset (default: 'azure') */
  preset?: LightningColorPreset;
  /** Optional custom color overrides */
  coreColor?: THREE.ColorRepresentation;
  midColor?: THREE.ColorRepresentation;
  outerColor?: THREE.ColorRepresentation;

  /** Overall visual thickness scale in meters (auto-scales with arc length if omitted) */
  radius?: number;
  /** Relative displacement amplitude (0.04 = taut, 0.12 = graceful, 0.22 = wild; default 0.115) */
  jaggedness?: number;
  /** Gentle upward plasma buoyancy arch in meters (auto-derived from horizontal span if omitted) */
  archHeight?: number;
  /** Subdivision segments along main trunk (default 48) */
  segments?: number;
  /** Number of delicate companion braided filaments (0..3, default 2) */
  tendrilCount?: number;
  /** Number of crisp tapering sub-branches (0..8, default 5) */
  branchCount?: number;
  /** Number of drifting ionized micro-sparks around the arc (default 18) */
  sparkCount?: number;

  /** Master HDR brightness multiplier (default 1.0) */
  intensity?: number;
  /** Flow & energy wave speed multiplier (default 1.0) */
  flowSpeed?: number;
  /** Dielectric path refresh cadence in Hz (default 14.5) */
  crackleRate?: number;
  /** Traveling surge brightness modulation (default 0.42) */
  pulseStrength?: number;
  /** Scale multiplier for start/end plasma flares (0 hides flares, default 1.0) */
  endpointScale?: number;

  /** Optional dynamic PointLight at the arc midpoint for floor bounce & LFPStyle rim tinting */
  enablePointLight?: boolean;
  pointLightIntensity?: number;
  pointLightDistance?: number;

  /** Unique seed offset so simultaneous bolts move independently */
  seed?: number;
}

// ==================== Shaders ====================

const RIBBON_VERT = /* glsl */ `
attribute vec3 aTangent;
attribute float aSide;
attribute float aWidth;
attribute vec4 aMeta; // x: alongT, y: intensityWeight, z: coreSharpness, w: strandSeed

uniform float uThicknessScale;

varying vec2 vUv;
varying vec4 vMeta;
varying float vCamDist;

void main() {
  vec4 worldCenter4 = modelMatrix * vec4(position, 1.0);
  vec3 worldCenter = worldCenter4.xyz;
  vec3 worldTangent = normalize(mat3(modelMatrix) * aTangent);

  vec3 toCam = cameraPosition - worldCenter;
  float camDist = length(toCam);
  vec3 viewDir = camDist > 1e-4 ? (toCam / camDist) : vec3(0.0, 0.0, 1.0);

  vec3 sideDir = cross(worldTangent, viewDir);
  float sideLen = length(sideDir);
  if (sideLen < 1e-4) {
    vec3 altUp = abs(worldTangent.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    sideDir = normalize(cross(worldTangent, altUp));
  } else {
    sideDir /= sideLen;
  }

  // Slight perspective compensation so delicate filaments stay readable from afar
  float distBoost = 1.0 + clamp(camDist * 0.016, 0.0, 0.38);
  float halfWidth = aWidth * uThicknessScale * distBoost;

  vec3 expandedWorld = worldCenter + sideDir * (aSide * halfWidth);

  vUv = vec2(aMeta.x, aSide);
  vMeta = aMeta;
  vCamDist = camDist;

  gl_Position = projectionMatrix * viewMatrix * vec4(expandedWorld, 1.0);
}
`;

const RIBBON_FRAG = /* glsl */ `
uniform float uTime;
uniform float uIntensity;
uniform float uFlowSpeed;
uniform float uPulseStrength;
uniform float uFogDensity;
uniform vec3 uCoreColor;
uniform vec3 uMidColor;
uniform vec3 uOuterColor;

varying vec2 vUv;
varying vec4 vMeta;
varying float vCamDist;

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float noise1D(float x) {
  float i = floor(x);
  float f = fract(x);
  float u = f * f * (3.0 - 2.0 * f);
  return mix(hash11(i), hash11(i + 1.0), u);
}

void main() {
  float t = vUv.x;
  float crossCoord = vUv.y; // -1..+1
  float intensityWeight = vMeta.y;
  float sharpness = vMeta.z;
  float seed = vMeta.w;

  // High-frequency lateral plasma shimmer flowing along the strand
  float flow = t * 15.0 - uTime * (6.2 * uFlowSpeed) + seed * 19.7;
  float microWave =
    (noise1D(flow) - 0.5) * 0.088 +
    (noise1D(flow * 2.6 + 7.3) - 0.5) * 0.042;
  float endPin = smoothstep(0.0, 0.07, t) * smoothstep(1.0, 0.93, t);
  float d = abs(crossCoord + microWave * endPin);

  // Graceful tip taper on branches; seamless join into flares on main strands
  float tipMask = 1.0;
  if (sharpness > 1.08) {
    tipMask = smoothstep(1.0, 0.52, t) * smoothstep(0.0, 0.05, t);
  } else {
    tipMask = smoothstep(0.0, 0.015, t) * smoothstep(1.0, 0.985, t);
  }

  // Traveling current surge gliding from start -> end
  float surgePhase = fract(t * 0.78 - uTime * (0.85 * uFlowSpeed) + seed * 0.31);
  float surgeWave = exp(-pow((surgePhase - 0.5) * 4.0, 2.0));

  // Smooth organic electrical breathing (lively without harsh strobing)
  float breath =
    0.88 +
    0.08 * sin(uTime * 6.8 + seed * 11.0) +
    0.04 * sin(uTime * 17.5 + seed * 4.7);
  float energyMod = breath * (1.0 + surgeWave * uPulseStrength);

  // Subtle plasma beading along the core for crisp crystalline luminance
  float bead = 0.84 + 0.34 * noise1D(t * 24.0 - uTime * (8.5 * uFlowSpeed) + seed * 31.0);

  // 3-lobe optical radial profile (razor-thin white core -> crisp plasma sheath -> subtle corona)
  float coreD = d * (1.0 + 0.30 * (sharpness - 1.0));
  float core = exp(-coreD * coreD * 220.0) * bead;

  float sheath = exp(-d * (9.5 * sharpness)) * (0.86 + 0.24 * surgeWave);

  float edgeFade = pow(max(0.0, 1.0 - d), 3.0);
  float corona = edgeFade * exp(-d * 3.2);

  vec3 color = vec3(0.0);
  color += uOuterColor * (corona * 0.26);
  color += uMidColor   * (sheath * 1.25);
  color += uCoreColor  * (core   * 3.60);

  float fogTransmittance = uFogDensity > 0.0
    ? exp(-uFogDensity * uFogDensity * vCamDist * vCamDist)
    : 1.0;

  color *= intensityWeight * uIntensity * energyMod * tipMask * fogTransmittance;

  float maxComp = max(color.r, max(color.g, color.b));
  if (maxComp < 0.002) discard;

  gl_FragColor = vec4(color, 1.0);
}
`;

const FLARE_VERT = /* glsl */ `
attribute vec2 aQuad; // -1..+1 billboard quad corners

uniform float uScale;

varying vec2 vQuad;
varying float vCamDist;

void main() {
  vec4 worldCenter4 = modelMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vec3 worldCenter = worldCenter4.xyz;

  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);

  vec3 worldPos = worldCenter + (camRight * aQuad.x + camUp * aQuad.y) * uScale;
  vQuad = aQuad;
  vCamDist = length(cameraPosition - worldCenter);

  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

const FLARE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uIntensity;
uniform float uSeed;
uniform float uFogDensity;
uniform vec3 uCoreColor;
uniform vec3 uMidColor;
uniform vec3 uOuterColor;

varying vec2 vQuad;
varying float vCamDist;

void main() {
  float r = length(vQuad);
  if (r >= 1.0) discard;

  float edge = pow(1.0 - r, 2.2);

  // Soft incandescent plasma pearl + gentle rotating 4-point optical diffraction glint
  float angle = uTime * 0.65 + uSeed * 6.2831;
  float ca = cos(angle);
  float sa = sin(angle);
  vec2 rot = vec2(vQuad.x * ca - vQuad.y * sa, vQuad.x * sa + vQuad.y * ca);

  float starH = exp(-abs(rot.y) * 26.0) * exp(-abs(rot.x) * 4.4);
  float starV = exp(-abs(rot.x) * 26.0) * exp(-abs(rot.y) * 4.4);
  float glint = (starH + starV) * 0.42 * edge;

  // Delicate ionized plasma halo ring
  float ring = exp(-pow((r - 0.34) * 14.0, 2.0)) * 0.24 * (0.75 + 0.25 * sin(uTime * 11.0 + uSeed * 5.0));

  float core = exp(-r * r * 54.0);
  float sheath = exp(-r * 6.8) * edge;
  float halo = exp(-r * 3.0) * edge;

  float pulse = 0.88 + 0.12 * sin(uTime * 9.3 + uSeed * 13.0);

  vec3 color = vec3(0.0);
  color += uOuterColor * (halo * 0.20 + ring * 0.30);
  color += uMidColor   * (sheath * 0.72 + glint * 0.55 + ring * 0.45);
  color += uCoreColor  * (core * 2.35 + glint * 0.85);

  float fogTransmittance = uFogDensity > 0.0
    ? exp(-uFogDensity * uFogDensity * vCamDist * vCamDist)
    : 1.0;

  color *= uIntensity * pulse * fogTransmittance;

  if (max(color.r, max(color.g, color.b)) < 0.002) discard;
  gl_FragColor = vec4(color, 1.0);
}
`;

const SPARK_VERT = /* glsl */ `
attribute float aSize;
attribute float aLife; // 0..1 normalized brightness envelope
attribute float aSeed;

uniform float uPixelRatio;

varying float vLife;
varying float vSeed;
varying float vCamDist;

void main() {
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  float dist = max(-mvPos.z, 0.25);
  vCamDist = dist;
  vLife = aLife;
  vSeed = aSeed;

  gl_PointSize = clamp((aSize * uPixelRatio * 290.0) / dist, 1.5, 42.0);
  gl_Position = projectionMatrix * mvPos;
}
`;

const SPARK_FRAG = /* glsl */ `
uniform float uTime;
uniform float uIntensity;
uniform float uFogDensity;
uniform vec3 uCoreColor;
uniform vec3 uMidColor;

varying float vLife;
varying float vSeed;
varying float vCamDist;

void main() {
  if (vLife <= 0.001) discard;

  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r = length(p);
  if (r >= 1.0) discard;

  // Delicate diamond-star micro-spark profile
  float diamond = abs(p.x) + abs(p.y);
  float core = exp(-r * r * 18.0);
  float star = exp(-diamond * 4.8) * pow(1.0 - r, 1.6);
  float twinkle = 0.72 + 0.28 * sin(uTime * 18.0 + vSeed * 43.0);

  vec3 color = uMidColor * (star * 1.15) + uCoreColor * (core * 2.6);

  float fogTransmittance = uFogDensity > 0.0
    ? exp(-uFogDensity * uFogDensity * vCamDist * vCamDist)
    : 1.0;

  color *= vLife * twinkle * uIntensity * fogTransmittance;

  if (max(color.r, max(color.g, color.b)) < 0.002) discard;
  gl_FragColor = vec4(color, 1.0);
}
`;

// ==================== Deterministic Noise & Helpers ====================

function toVec3(v: Vec3Like, out: THREE.Vector3): THREE.Vector3 {
  if (v instanceof THREE.Vector3) {
    return out.copy(v);
  }
  return out.set(v[0], v[1], v[2]);
}

/** Fast deterministic pseudo-random in [-1, 1] */
function hashSigned(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return (s - Math.floor(s)) * 2.0 - 1.0;
}

/** Fast deterministic pseudo-random in [0, 1] */
function hash01(n: number): number {
  const s = Math.sin(n * 269.5 + 183.3) * 43758.5453123;
  return s - Math.floor(s);
}

/** Smooth 1D gradient-like value noise in [-1, 1] */
function smoothNoise1D(x: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3.0 - 2.0 * f);
  return hashSigned(i) * (1.0 - u) + hashSigned(i + 1) * u;
}

/** Multi-octave coherent fBm in [-1, 1] */
function fbm1D(x: number): number {
  return (
    smoothNoise1D(x) * 0.62 +
    smoothNoise1D(x * 2.17 + 13.4) * 0.28 +
    smoothNoise1D(x * 4.53 + 29.1) * 0.1
  );
}

/**
 * Generates deterministic 1D midpoint-displaced fractal offsets into `out` (length = points).
 * Produces authentic sharp crystalline dielectric bends instead of blobby sine waves.
 */
function fillMidpointDisplacement(
  out: Float32Array,
  count: number,
  seed: number,
  roughness: number,
): void {
  out[0] = 0;
  out[count - 1] = 0;

  // Iterative power-of-two style subdivision over arbitrary array size using a small queue
  // Queue entries stored inline via two scratch arrays allocated at module level
  let head = 0;
  let tail = 0;
  _mpLeft[tail] = 0;
  _mpRight[tail] = count - 1;
  _mpAmp[tail] = 1.0;
  tail++;

  let salt = seed * 97.31;
  while (head < tail) {
    const l = _mpLeft[head];
    const r = _mpRight[head];
    const amp = _mpAmp[head];
    head++;

    const mid = (l + r) >> 1;
    if (mid <= l || mid >= r) continue;

    salt += 1.37;
    const jitter = hashSigned(salt + mid * 0.73) * amp;
    out[mid] = 0.5 * (out[l] + out[r]) + jitter;

    const nextAmp = amp * roughness;
    if (mid - l > 1 && tail < _mpLeft.length) {
      _mpLeft[tail] = l;
      _mpRight[tail] = mid;
      _mpAmp[tail] = nextAmp;
      tail++;
    }
    if (r - mid > 1 && tail < _mpLeft.length) {
      _mpLeft[tail] = mid;
      _mpRight[tail] = r;
      _mpAmp[tail] = nextAmp;
      tail++;
    }
  }
}

const _mpLeft = new Int32Array(256);
const _mpRight = new Int32Array(256);
const _mpAmp = new Float32Array(256);

const _delta = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _worldUp = new THREE.Vector3(0, 1, 0);
const _archDir = new THREE.Vector3();
const _tangent = new THREE.Vector3();
const _branchDir = new THREE.Vector3();
const _branchRight = new THREE.Vector3();
const _branchUp = new THREE.Vector3();
const _tmpPos = new THREE.Vector3();

interface SparkParticle {
  t: number;
  age: number;
  lifetime: number;
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  velX: number;
  velY: number;
  velZ: number;
  size: number;
  seed: number;
}

interface StrandRange {
  pointCount: number;
  vertexOffset: number;
}

/**
 * Elegant, multi-layered HDR 3D Lightning Arc VFX between any dynamic `start` and `end`.
 *
 * Composition (packed into minimal draw calls):
 * 1) View-aligned HDR Plasma Ribbon mesh containing:
 *    - Primary crackling dielectric trunk (white-hot core + vivid sheath + silky chromatic corona)
 *    - Twin companion braided plasma tendrils weaving smoothly around the trunk
 *    - Crisp tapering secondary fork branches splitting off high-curvature bends
 * 2) Soft rotating optical Plasma Anchor Flares at both start and end points
 * 3) Drifting ionized micro-spark diamond motes rising off the arc
 * 4) Optional dynamic flickering PointLight for floor bounce & LFPStyle character rim tinting
 */
export class LightningArc {
  public readonly group = new THREE.Group();
  public readonly start = new THREE.Vector3();
  public readonly end = new THREE.Vector3();
  public readonly pointLight: THREE.PointLight | null = null;

  private readonly segments: number;
  private readonly tendrilCount: number;
  private readonly tendrilSegments: number;
  private readonly branchCount: number;
  private readonly branchSegments: number;
  private readonly sparkCount: number;

  private readonly customRadius: number | null;
  private readonly customArchHeight: number | null;
  private jaggedness: number;
  private baseIntensity: number;
  private flowSpeed: number;
  private crackleRate: number;
  private endpointScale: number;
  private baseLightIntensity: number;
  private readonly seed: number;

  // Strike burst state (for optional dramatic one-shot surge via triggerStrike)
  private strikeTimer = 0;
  private strikeDuration = 0;

  // Ribbon dynamic geometry & buffers (zero GC per frame)
  private readonly ribbonMesh: THREE.Mesh;
  private readonly ribbonGeometry: THREE.BufferGeometry;
  private readonly ribbonMaterial: THREE.ShaderMaterial;
  private readonly posArray: Float32Array;
  private readonly tanArray: Float32Array;
  private readonly widthArray: Float32Array;
  private readonly metaArray: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly tanAttr: THREE.BufferAttribute;
  private readonly widthAttr: THREE.BufferAttribute;
  private readonly metaAttr: THREE.BufferAttribute;

  private readonly mainRange: StrandRange;
  private readonly tendrilRanges: StrandRange[] = [];
  private readonly branchRanges: StrandRange[] = [];

  // Reusable centerline scratch arrays
  private readonly mainPts: THREE.Vector3[];
  private readonly scratchPts: THREE.Vector3[];
  private readonly kinkUA: Float32Array;
  private readonly kinkVA: Float32Array;
  private readonly kinkUB: Float32Array;
  private readonly kinkVB: Float32Array;
  private readonly branchKinkU: Float32Array;
  private readonly branchKinkV: Float32Array;
  private cachedStepIndex = -999999;

  // Endpoint plasma flares
  private readonly startFlare: THREE.Mesh;
  private readonly endFlare: THREE.Mesh;
  private readonly flareGeometry: THREE.BufferGeometry;
  private readonly startFlareMat: THREE.ShaderMaterial;
  private readonly endFlareMat: THREE.ShaderMaterial;

  // Ionized drifting micro-sparks
  private readonly sparkPoints: THREE.Points | null = null;
  private readonly sparkGeometry: THREE.BufferGeometry | null = null;
  private readonly sparkMaterial: THREE.ShaderMaterial | null = null;
  private readonly sparkPosAttr: THREE.BufferAttribute | null = null;
  private readonly sparkLifeAttr: THREE.BufferAttribute | null = null;
  private readonly sparks: SparkParticle[] = [];

  private readonly coreColor = new THREE.Color();
  private readonly midColor = new THREE.Color();
  private readonly outerColor = new THREE.Color();

  constructor(options: LightningArcOptions) {
    this.group.name = 'LightningArc';

    toVec3(options.start, this.start);
    toVec3(options.end, this.end);

    this.segments = THREE.MathUtils.clamp(options.segments ?? 48, 12, 96);
    this.tendrilCount = THREE.MathUtils.clamp(options.tendrilCount ?? 2, 0, 3);
    this.tendrilSegments = Math.max(16, Math.round(this.segments * 0.68));
    this.branchCount = THREE.MathUtils.clamp(options.branchCount ?? 5, 0, 8);
    this.branchSegments = 12;
    this.sparkCount = THREE.MathUtils.clamp(options.sparkCount ?? 18, 0, 64);

    this.customRadius = options.radius ?? null;
    this.customArchHeight = options.archHeight ?? null;
    this.jaggedness = options.jaggedness ?? 0.115;
    this.baseIntensity = options.intensity ?? 1.0;
    this.flowSpeed = options.flowSpeed ?? 1.0;
    this.crackleRate = options.crackleRate ?? 14.5;
    this.endpointScale = options.endpointScale ?? 1.0;
    this.seed = options.seed ?? Math.random() * 100.0;

    // Resolve 3-stop chromatic plasma palette
    const preset = LIGHTNING_PRESETS[options.preset ?? 'azure'];
    this.coreColor.set(options.coreColor ?? preset.core);
    this.midColor.set(options.midColor ?? preset.mid);
    this.outerColor.set(options.outerColor ?? preset.outer);

    // Pre-allocate strand ranges inside one combined indexed BufferGeometry
    let totalVertices = 0;
    let totalIndices = 0;

    const allocStrand = (pointCount: number): StrandRange => {
      const range: StrandRange = {
        pointCount,
        vertexOffset: totalVertices,
      };
      totalVertices += pointCount * 2;
      totalIndices += (pointCount - 1) * 6;
      return range;
    };

    this.mainRange = allocStrand(this.segments + 1);
    for (let i = 0; i < this.tendrilCount; i++) {
      this.tendrilRanges.push(allocStrand(this.tendrilSegments + 1));
    }
    for (let i = 0; i < this.branchCount; i++) {
      this.branchRanges.push(allocStrand(this.branchSegments + 1));
    }

    this.posArray = new Float32Array(totalVertices * 3);
    this.tanArray = new Float32Array(totalVertices * 3);
    const sideArray = new Float32Array(totalVertices);
    this.widthArray = new Float32Array(totalVertices);
    this.metaArray = new Float32Array(totalVertices * 4);
    const indexArray =
      totalVertices > 65535
        ? new Uint32Array(totalIndices)
        : new Uint16Array(totalIndices);

    let idxCursor = 0;
    const initStrandTopology = (range: StrandRange) => {
      for (let i = 0; i < range.pointCount; i++) {
        const v0 = range.vertexOffset + i * 2;
        sideArray[v0] = -1.0;
        sideArray[v0 + 1] = 1.0;

        if (i < range.pointCount - 1) {
          indexArray[idxCursor++] = v0;
          indexArray[idxCursor++] = v0 + 1;
          indexArray[idxCursor++] = v0 + 2;

          indexArray[idxCursor++] = v0 + 1;
          indexArray[idxCursor++] = v0 + 3;
          indexArray[idxCursor++] = v0 + 2;
        }
      }
    };

    initStrandTopology(this.mainRange);
    for (const r of this.tendrilRanges) initStrandTopology(r);
    for (const r of this.branchRanges) initStrandTopology(r);

    this.ribbonGeometry = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.posArray, 3);
    this.tanAttr = new THREE.BufferAttribute(this.tanArray, 3);
    this.widthAttr = new THREE.BufferAttribute(this.widthArray, 1);
    this.metaAttr = new THREE.BufferAttribute(this.metaArray, 4);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.tanAttr.setUsage(THREE.DynamicDrawUsage);
    this.widthAttr.setUsage(THREE.DynamicDrawUsage);
    this.metaAttr.setUsage(THREE.DynamicDrawUsage);

    this.ribbonGeometry.setAttribute('position', this.posAttr);
    this.ribbonGeometry.setAttribute('aTangent', this.tanAttr);
    this.ribbonGeometry.setAttribute(
      'aSide',
      new THREE.BufferAttribute(sideArray, 1),
    );
    this.ribbonGeometry.setAttribute('aWidth', this.widthAttr);
    this.ribbonGeometry.setAttribute('aMeta', this.metaAttr);
    this.ribbonGeometry.setIndex(new THREE.BufferAttribute(indexArray, 1));

    this.ribbonMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uIntensity: { value: this.baseIntensity },
        uThicknessScale: { value: 1.0 },
        uFlowSpeed: { value: this.flowSpeed },
        uPulseStrength: { value: options.pulseStrength ?? 0.42 },
        uFogDensity: { value: 0.017 },
        uCoreColor: { value: this.coreColor },
        uMidColor: { value: this.midColor },
        uOuterColor: { value: this.outerColor },
      },
      vertexShader: RIBBON_VERT,
      fragmentShader: RIBBON_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      toneMapped: false, // Rendered into HalfFloat HDR buffer; tonemapped in LFPStylePipeline
    });

    this.ribbonMesh = new THREE.Mesh(this.ribbonGeometry, this.ribbonMaterial);
    this.ribbonMesh.frustumCulled = false;
    this.ribbonMesh.renderOrder = 20;
    this.group.add(this.ribbonMesh);

    // Scratch point buffers
    const mainCount = this.segments + 1;
    this.mainPts = Array.from({ length: mainCount }, () => new THREE.Vector3());
    const maxScratch = Math.max(
      this.tendrilSegments + 1,
      this.branchSegments + 1,
    );
    this.scratchPts = Array.from(
      { length: maxScratch },
      () => new THREE.Vector3(),
    );
    this.kinkUA = new Float32Array(mainCount);
    this.kinkVA = new Float32Array(mainCount);
    this.kinkUB = new Float32Array(mainCount);
    this.kinkVB = new Float32Array(mainCount);
    this.branchKinkU = new Float32Array(this.branchSegments + 1);
    this.branchKinkV = new Float32Array(this.branchSegments + 1);

    // Endpoint plasma anchor flares
    this.flareGeometry = new THREE.BufferGeometry();
    this.flareGeometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(12), 3),
    );
    this.flareGeometry.setAttribute(
      'aQuad',
      new THREE.BufferAttribute(
        new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]),
        2,
      ),
    );
    this.flareGeometry.setIndex([0, 1, 2, 0, 2, 3]);

    const makeFlareMaterial = (seedOffset: number) =>
      new THREE.ShaderMaterial({
        uniforms: {
          uTime: { value: 0 },
          uScale: { value: 0.34 * this.endpointScale },
          uIntensity: { value: this.baseIntensity },
          uSeed: { value: this.seed + seedOffset },
          uFogDensity: { value: 0.017 },
          uCoreColor: { value: this.coreColor },
          uMidColor: { value: this.midColor },
          uOuterColor: { value: this.outerColor },
        },
        vertexShader: FLARE_VERT,
        fragmentShader: FLARE_FRAG,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest: true,
        side: THREE.DoubleSide,
        toneMapped: false,
      });

    this.startFlareMat = makeFlareMaterial(0.13);
    this.endFlareMat = makeFlareMaterial(0.71);

    this.startFlare = new THREE.Mesh(this.flareGeometry, this.startFlareMat);
    this.endFlare = new THREE.Mesh(this.flareGeometry, this.endFlareMat);
    this.startFlare.frustumCulled = false;
    this.endFlare.frustumCulled = false;
    this.startFlare.renderOrder = 21;
    this.endFlare.renderOrder = 21;
    this.startFlare.visible = this.endpointScale > 0.001;
    this.endFlare.visible = this.endpointScale > 0.001;
    this.group.add(this.startFlare, this.endFlare);

    // Drifting ionized micro-sparks
    if (this.sparkCount > 0) {
      const sparkPos = new Float32Array(this.sparkCount * 3);
      const sparkSizes = new Float32Array(this.sparkCount);
      const sparkLife = new Float32Array(this.sparkCount);
      const sparkSeeds = new Float32Array(this.sparkCount);

      for (let i = 0; i < this.sparkCount; i++) {
        const s = this.seed * 17.0 + i * 3.19;
        const lifetime = 0.45 + hash01(s + 1.1) * 0.65;
        const spark: SparkParticle = {
          t: 0.08 + hash01(s + 2.3) * 0.84,
          age: hash01(s + 3.7) * lifetime,
          lifetime,
          offsetX: 0,
          offsetY: 0,
          offsetZ: 0,
          velX: hashSigned(s + 4.1) * 0.42,
          velY: 0.18 + hash01(s + 5.3) * 0.55,
          velZ: hashSigned(s + 6.7) * 0.42,
          size: 0.045 + hash01(s + 7.9) * 0.065,
          seed: hash01(s + 9.2),
        };
        this.sparks.push(spark);
        sparkSizes[i] = spark.size;
        sparkSeeds[i] = spark.seed;
      }

      this.sparkGeometry = new THREE.BufferGeometry();
      this.sparkPosAttr = new THREE.BufferAttribute(sparkPos, 3);
      this.sparkLifeAttr = new THREE.BufferAttribute(sparkLife, 1);
      this.sparkPosAttr.setUsage(THREE.DynamicDrawUsage);
      this.sparkLifeAttr.setUsage(THREE.DynamicDrawUsage);

      this.sparkGeometry.setAttribute('position', this.sparkPosAttr);
      this.sparkGeometry.setAttribute(
        'aSize',
        new THREE.BufferAttribute(sparkSizes, 1),
      );
      this.sparkGeometry.setAttribute('aLife', this.sparkLifeAttr);
      this.sparkGeometry.setAttribute(
        'aSeed',
        new THREE.BufferAttribute(sparkSeeds, 1),
      );

      this.sparkMaterial = new THREE.ShaderMaterial({
        uniforms: {
          uTime: { value: 0 },
          uPixelRatio: {
            value: Math.min(window.devicePixelRatio || 1, 2),
          },
          uIntensity: { value: this.baseIntensity },
          uFogDensity: { value: 0.017 },
          uCoreColor: { value: this.coreColor },
          uMidColor: { value: this.midColor },
        },
        vertexShader: SPARK_VERT,
        fragmentShader: SPARK_FRAG,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest: true,
        toneMapped: false,
      });

      this.sparkPoints = new THREE.Points(
        this.sparkGeometry,
        this.sparkMaterial,
      );
      this.sparkPoints.frustumCulled = false;
      this.sparkPoints.renderOrder = 22;
      this.group.add(this.sparkPoints);
    }

    // Optional dynamic point light
    this.baseLightIntensity = options.pointLightIntensity ?? 2.8;
    if (options.enablePointLight) {
      this.pointLight = new THREE.PointLight(
        options.midColor ?? preset.light,
        this.baseLightIntensity,
        options.pointLightDistance ?? 7.5,
        1.65,
      );
      this.group.add(this.pointLight);
    }

    // Populate initial geometry immediately so frame 0 is valid
    this.update(0, 0);
  }

  // ==================== Public Runtime API ====================

  public setEndpoints(start: Vec3Like, end: Vec3Like): void {
    toVec3(start, this.start);
    toVec3(end, this.end);
  }

  public setStart(start: Vec3Like): void {
    toVec3(start, this.start);
  }

  public setEnd(end: Vec3Like): void {
    toVec3(end, this.end);
  }

  public setPreset(presetName: LightningColorPreset): void {
    const p = LIGHTNING_PRESETS[presetName];
    this.coreColor.set(p.core);
    this.midColor.set(p.mid);
    this.outerColor.set(p.outer);
    if (this.pointLight) {
      this.pointLight.color.set(p.light);
    }
  }

  public setColors(
    midColor: THREE.ColorRepresentation,
    outerColor?: THREE.ColorRepresentation,
    coreColor?: THREE.ColorRepresentation,
  ): void {
    this.midColor.set(midColor);
    if (outerColor !== undefined) {
      this.outerColor.set(outerColor);
    } else {
      // Derive rich deeper outer hue automatically
      this.outerColor.copy(this.midColor).offsetHSL(0.035, 0.08, -0.2);
    }
    if (coreColor !== undefined) {
      this.coreColor.set(coreColor);
    } else {
      this.coreColor.copy(this.midColor).lerp(new THREE.Color(0xffffff), 0.85);
    }
    if (this.pointLight) {
      this.pointLight.color.copy(this.midColor);
    }
  }

  public setIntensity(intensity: number): void {
    this.baseIntensity = Math.max(0, intensity);
  }

  public setFogDensity(density: number): void {
    this.ribbonMaterial.uniforms.uFogDensity.value = density;
    this.startFlareMat.uniforms.uFogDensity.value = density;
    this.endFlareMat.uniforms.uFogDensity.value = density;
    if (this.sparkMaterial) {
      this.sparkMaterial.uniforms.uFogDensity.value = density;
    }
  }

  /**
   * Triggers a dramatic brief high-voltage surge flash that gracefully decays
   * back to steady state (great for skill casts or interactive showcase pulses).
   */
  public triggerStrike(duration = 0.55): void {
    this.strikeDuration = Math.max(0.12, duration);
    this.strikeTimer = this.strikeDuration;
  }

  public setVisible(visible: boolean): void {
    this.group.visible = visible;
    if (this.pointLight) {
      this.pointLight.visible = visible;
    }
  }

  // ==================== Per-Frame Simulation & Geometry Update ====================

  public update(dt: number, elapsedTime: number): void {
    if (!this.group.visible) return;

    _delta.subVectors(this.end, this.start);
    const length = _delta.length();
    if (length < 1e-4) {
      this.ribbonMesh.visible = false;
      this.startFlare.visible = false;
      this.endFlare.visible = false;
      if (this.sparkPoints) this.sparkPoints.visible = false;
      if (this.pointLight) this.pointLight.intensity = 0;
      return;
    }

    this.ribbonMesh.visible = true;
    const showFlares = this.endpointScale > 0.001;
    this.startFlare.visible = showFlares;
    this.endFlare.visible = showFlares;
    if (this.sparkPoints) this.sparkPoints.visible = true;

    // Advance optional strike surge boost
    let strikeBoost = 1.0;
    let strikeThicknessBoost = 1.0;
    if (this.strikeTimer > 0) {
      this.strikeTimer = Math.max(0, this.strikeTimer - dt);
      const u = this.strikeTimer / this.strikeDuration; // 1 -> 0
      // Crisp initial flash then silky exponential tail
      const envelope = Math.pow(u, 1.55);
      strikeBoost = 1.0 + envelope * 1.45;
      strikeThicknessBoost = 1.0 + envelope * 0.42;
    }

    // Construct stable orthonormal frame (forward, right, up)
    _forward.copy(_delta).divideScalar(length);
    if (Math.abs(_forward.y) > 0.94) {
      _right.set(1, 0, 0).cross(_forward).normalize();
    } else {
      _right.crossVectors(_worldUp, _forward).normalize();
    }
    _up.crossVectors(_forward, _right).normalize();

    // Gentle upward plasma buoyancy arch for horizontal/diagonal arcs
    const horizontalFactor = Math.sqrt(
      Math.max(0, 1.0 - _forward.y * _forward.y),
    );
    const archHeight =
      this.customArchHeight !== null
        ? this.customArchHeight
        : length * 0.075 * horizontalFactor;
    // Project worldUp perpendicular to forward for clean upward bow
    _archDir
      .copy(_worldUp)
      .addScaledVector(_forward, -_forward.y);
    if (_archDir.lengthSq() > 1e-5) {
      _archDir.normalize();
    } else {
      _archDir.copy(_up);
    }

    // Auto-scaled graceful ribbon width & displacement amplitude
    const baseHalfWidth =
      this.customRadius !== null
        ? this.customRadius
        : THREE.MathUtils.clamp(length * 0.025, 0.052, 0.115);
    const dispScale = length * this.jaggedness;

    // Hold-and-snap dielectric cadence: crisp crystalline shape that snaps cleanly
    const stepTime = elapsedTime * this.crackleRate + this.seed * 7.13;
    const stepIndex = Math.floor(stepTime);
    const stepFrac = stepTime - stepIndex;
    // Hold sharp for 76% of each beat, then glide rapidly over the final 24%
    const snapT = THREE.MathUtils.smoothstep(stepFrac, 0.76, 1.0);

    const mainCount = this.segments + 1;
    if (stepIndex !== this.cachedStepIndex) {
      this.cachedStepIndex = stepIndex;
      fillMidpointDisplacement(
        this.kinkUA,
        mainCount,
        this.seed + stepIndex * 1.91,
        0.54,
      );
      fillMidpointDisplacement(
        this.kinkVA,
        mainCount,
        this.seed + stepIndex * 1.91 + 41.7,
        0.54,
      );
      fillMidpointDisplacement(
        this.kinkUB,
        mainCount,
        this.seed + (stepIndex + 1) * 1.91,
        0.54,
      );
      fillMidpointDisplacement(
        this.kinkVB,
        mainCount,
        this.seed + (stepIndex + 1) * 1.91 + 41.7,
        0.54,
      );
    }

    // 1) Synthesize Primary Main Trunk
    const flowPhase = elapsedTime * 1.85 * this.flowSpeed;
    for (let i = 0; i < mainCount; i++) {
      const t = i / this.segments;
      const sinPiT = Math.sin(Math.PI * t);
      const env = Math.pow(sinPiT, 0.76);

      // Coherent flowing S-curve drift (60fps silky motion)
      const driftU = fbm1D(t * 2.4 - flowPhase + this.seed * 3.1) * 0.58;
      const driftV = fbm1D(t * 2.4 - flowPhase + this.seed * 3.1 + 17.9) * 0.58;

      // Crisp crystalline midpoint-displacement kinks (hold-and-snap)
      const kinkU = THREE.MathUtils.lerp(this.kinkUA[i], this.kinkUB[i], snapT);
      const kinkV = THREE.MathUtils.lerp(this.kinkVA[i], this.kinkVB[i], snapT);

      const uDisp = (driftU + kinkU * 0.58) * dispScale * env;
      const vDisp = (driftV + kinkV * 0.58) * dispScale * env;
      const arch = sinPiT * archHeight;

      this.mainPts[i]
        .copy(this.start)
        .addScaledVector(_delta, t)
        .addScaledVector(_archDir, arch)
        .addScaledVector(_right, uDisp)
        .addScaledVector(_up, vDisp);
    }

    this.writeStrandToBuffers(
      this.mainRange,
      this.mainPts,
      mainCount,
      baseHalfWidth,
      1.0,
      1.0,
      this.seed,
      false,
    );

    // 2) Synthesize Companion Braided Plasma Tendrils
    const tendrilCountPts = this.tendrilSegments + 1;
    for (let ti = 0; ti < this.tendrilCount; ti++) {
      const tSeed = this.seed + (ti + 1) * 19.37;
      const dirSign = ti % 2 === 0 ? 1 : -1;
      const orbitTurns = 1.65 + ti * 0.65;
      const orbitRadius = dispScale * (0.42 + ti * 0.14);

      for (let i = 0; i < tendrilCountPts; i++) {
        const t = i / this.tendrilSegments;
        const env = Math.pow(Math.sin(Math.PI * t), 0.92);

        // Sample smoothly along main trunk so tendrils dance around the live main bolt
        this.sampleMainPoint(t, _tmpPos);

        const angle =
          t * Math.PI * 2.0 * orbitTurns * dirSign -
          elapsedTime * (2.6 + ti * 0.7) * this.flowSpeed +
          tSeed;
        const wobble =
          0.7 + 0.55 * fbm1D(t * 4.5 - elapsedTime * 2.8 * this.flowSpeed + tSeed);
        const r = orbitRadius * env * wobble;

        // Delicate high-frequency electric crackle on tendrils
        const crackleU =
          smoothNoise1D(t * 14.0 + stepIndex * 3.7 + tSeed) *
          dispScale *
          0.2 *
          env;
        const crackleV =
          smoothNoise1D(t * 14.0 + stepIndex * 3.7 + tSeed + 23.1) *
          dispScale *
          0.2 *
          env;

        this.scratchPts[i]
          .copy(_tmpPos)
          .addScaledVector(_right, Math.cos(angle) * r + crackleU)
          .addScaledVector(_up, Math.sin(angle) * r + crackleV);
      }

      this.writeStrandToBuffers(
        this.tendrilRanges[ti],
        this.scratchPts,
        tendrilCountPts,
        baseHalfWidth * (0.48 - ti * 0.06),
        0.42 - ti * 0.07,
        1.28,
        tSeed,
        false,
      );
    }

    // 3) Synthesize Delicate Tapered Fork Branches
    const branchPtsCount = this.branchSegments + 1;
    // Branches refresh gently on a slightly slower rhythm than main kinks
    const branchStep = Math.floor(
      elapsedTime * (this.crackleRate * 0.65) + this.seed * 3.7,
    );
    const branchFrac =
      elapsedTime * (this.crackleRate * 0.65) + this.seed * 3.7 - branchStep;

    for (let bi = 0; bi < this.branchCount; bi++) {
      const bSeed = this.seed * 11.3 + branchStep * 7.19 + bi * 31.7;

      // Spread attachment points gracefully across the middle 72% of the trunk
      const slot = (bi + 0.5) / this.branchCount;
      const attachT = THREE.MathUtils.clamp(
        0.14 + slot * 0.72 + hashSigned(bSeed + 1.1) * 0.08,
        0.1,
        0.9,
      );
      this.sampleMainPoint(attachT, _tmpPos);

      // Compute local trunk tangent at attachT
      const idxA = Math.max(0, Math.floor(attachT * this.segments) - 1);
      const idxB = Math.min(this.segments, idxA + 2);
      _tangent.subVectors(this.mainPts[idxB], this.mainPts[idxA]).normalize();

      // Fork outward at an elegant acute angle (24°..48°) around the trunk
      const azimuth = hash01(bSeed + 2.7) * Math.PI * 2.0;
      const forkSpread = 0.48 + hash01(bSeed + 4.3) * 0.45;
      _branchDir
        .copy(_tangent)
        .addScaledVector(_right, Math.cos(azimuth) * forkSpread)
        .addScaledVector(_up, Math.sin(azimuth) * forkSpread)
        .normalize();

      // Orthonormal frame for branch micro-kinks
      if (Math.abs(_branchDir.y) > 0.92) {
        _branchRight.set(1, 0, 0).cross(_branchDir).normalize();
      } else {
        _branchRight.crossVectors(_worldUp, _branchDir).normalize();
      }
      _branchUp.crossVectors(_branchDir, _branchRight).normalize();

      const branchLen = length * (0.14 + hash01(bSeed + 6.1) * 0.18);
      fillMidpointDisplacement(
        this.branchKinkU,
        branchPtsCount,
        bSeed + 9.4,
        0.58,
      );
      fillMidpointDisplacement(
        this.branchKinkV,
        branchPtsCount,
        bSeed + 21.8,
        0.58,
      );

      for (let i = 0; i < branchPtsCount; i++) {
        const bt = i / this.branchSegments;
        const bEnv = Math.sin(Math.PI * bt * 0.85);
        const kinkScale = branchLen * 0.24 * bEnv;

        this.scratchPts[i]
          .copy(_tmpPos)
          .addScaledVector(_branchDir, bt * branchLen)
          .addScaledVector(_branchRight, this.branchKinkU[i] * kinkScale)
          .addScaledVector(_branchUp, this.branchKinkV[i] * kinkScale);
      }

      // Smooth fade-in and fade-out across each branch's lifetime so forks never pop harshly
      const branchFade =
        THREE.MathUtils.smoothstep(branchFrac, 0.0, 0.14) *
        (1.0 - THREE.MathUtils.smoothstep(branchFrac, 0.72, 1.0));
      const branchIntensity =
        (0.32 + hash01(bSeed + 8.3) * 0.24) * branchFade;

      this.writeStrandToBuffers(
        this.branchRanges[bi],
        this.scratchPts,
        branchPtsCount,
        baseHalfWidth * 0.42,
        branchIntensity,
        1.42,
        bSeed,
        true,
      );
    }

    this.posAttr.needsUpdate = true;
    this.tanAttr.needsUpdate = true;
    this.widthAttr.needsUpdate = true;
    this.metaAttr.needsUpdate = true;

    // 4) Update Shader Uniforms & Endpoint Plasma Flares
    const effectiveIntensity = this.baseIntensity * strikeBoost;
    this.ribbonMaterial.uniforms.uTime.value = elapsedTime;
    this.ribbonMaterial.uniforms.uIntensity.value = effectiveIntensity;
    this.ribbonMaterial.uniforms.uThicknessScale.value = strikeThicknessBoost;

    const flareWorldScale =
      THREE.MathUtils.clamp(length * 0.058, 0.11, 0.20) *
      this.endpointScale *
      strikeThicknessBoost;
    this.startFlare.position.copy(this.start);
    this.endFlare.position.copy(this.end);
    this.startFlareMat.uniforms.uTime.value = elapsedTime;
    this.startFlareMat.uniforms.uScale.value = flareWorldScale;
    this.startFlareMat.uniforms.uIntensity.value = effectiveIntensity;
    this.endFlareMat.uniforms.uTime.value = elapsedTime;
    this.endFlareMat.uniforms.uScale.value = flareWorldScale;
    this.endFlareMat.uniforms.uIntensity.value = effectiveIntensity;

    // 5) Update Drifting Ionized Micro-Sparks
    if (
      this.sparkPoints &&
      this.sparkPosAttr &&
      this.sparkLifeAttr &&
      this.sparkMaterial
    ) {
      const posArr = this.sparkPosAttr.array as Float32Array;
      const lifeArr = this.sparkLifeAttr.array as Float32Array;
      const simDt = Math.min(dt, 0.05);

      for (let i = 0; i < this.sparks.length; i++) {
        const sp = this.sparks[i];
        sp.age += simDt * this.flowSpeed;

        if (sp.age >= sp.lifetime) {
          sp.age = sp.age % sp.lifetime;
          const reseed =
            this.seed * 13.7 + elapsedTime * 19.3 + i * 7.11;
          sp.t = 0.06 + hash01(reseed) * 0.88;
          sp.offsetX = hashSigned(reseed + 1.3) * 0.06;
          sp.offsetY = hashSigned(reseed + 2.7) * 0.06;
          sp.offsetZ = hashSigned(reseed + 4.1) * 0.06;
          sp.velX = hashSigned(reseed + 5.9) * 0.45;
          sp.velY = 0.16 + hash01(reseed + 7.3) * 0.58;
          sp.velZ = hashSigned(reseed + 8.7) * 0.45;
        } else {
          // Gentle aerodynamic drag on drifting sparks
          const drag = Math.exp(-2.2 * simDt);
          sp.velX *= drag;
          sp.velZ *= drag;
          sp.offsetX += sp.velX * simDt;
          sp.offsetY += sp.velY * simDt;
          sp.offsetZ += sp.velZ * simDt;
        }

        this.sampleMainPoint(sp.t, _tmpPos);
        const i3 = i * 3;
        posArr[i3] = _tmpPos.x + sp.offsetX;
        posArr[i3 + 1] = _tmpPos.y + sp.offsetY;
        posArr[i3 + 2] = _tmpPos.z + sp.offsetZ;

        const u = sp.age / sp.lifetime;
        // Quick bright spark birth, long graceful sparkle fade
        const env =
          THREE.MathUtils.smoothstep(u, 0.0, 0.12) * Math.pow(1.0 - u, 1.85);
        lifeArr[i] = env;
      }

      this.sparkPosAttr.needsUpdate = true;
      this.sparkLifeAttr.needsUpdate = true;
      this.sparkMaterial.uniforms.uTime.value = elapsedTime;
      this.sparkMaterial.uniforms.uIntensity.value = effectiveIntensity;
    }

    // 6) Update Optional Dynamic PointLight (subtle harmonic electrical shimmer)
    if (this.pointLight) {
      this.sampleMainPoint(0.5, this.pointLight.position);
      const flicker =
        0.84 +
        0.11 * Math.sin(elapsedTime * 13.0 + this.seed * 5.0) +
        0.05 * Math.sin(elapsedTime * 29.0 + this.seed * 11.0);
      this.pointLight.intensity =
        this.baseLightIntensity * this.baseIntensity * strikeBoost * flicker;
    }
  }

  private sampleMainPoint(t: number, out: THREE.Vector3): THREE.Vector3 {
    const fIdx = THREE.MathUtils.clamp(t, 0, 1) * this.segments;
    const i0 = Math.min(this.segments - 1, Math.floor(fIdx));
    const frac = fIdx - i0;
    return out.lerpVectors(this.mainPts[i0], this.mainPts[i0 + 1], frac);
  }

  private writeStrandToBuffers(
    range: StrandRange,
    pts: THREE.Vector3[],
    count: number,
    halfWidth: number,
    intensityWeight: number,
    coreSharpness: number,
    strandSeed: number,
    taperToTip: boolean,
  ): void {
    const invMax = 1.0 / Math.max(1, count - 1);

    for (let i = 0; i < count; i++) {
      const t = i * invMax;
      const p = pts[i];

      // Central difference smoothed tangent for continuous watertight ribbon joins
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(count - 1, i + 1)];
      _tangent.subVectors(pNext, pPrev);
      if (_tangent.lengthSq() > 1e-8) {
        _tangent.normalize();
      } else {
        _tangent.set(0, 1, 0);
      }

      // Elegant width modulation: slightly slimmer near anchors, razor taper on branches
      let widthScale = 1.0;
      let pointIntensity = intensityWeight;
      if (taperToTip) {
        widthScale = Math.pow(1.0 - t, 0.85) * 0.92 + 0.08;
        pointIntensity = intensityWeight * Math.pow(1.0 - t, 0.65);
      } else {
        const midSwell = 0.86 + 0.18 * Math.sin(Math.PI * t);
        widthScale = midSwell;
      }

      const w = halfWidth * widthScale;
      const v0 = range.vertexOffset + i * 2;
      const v1 = v0 + 1;

      const p3a = v0 * 3;
      const p3b = v1 * 3;
      this.posArray[p3a] = p.x;
      this.posArray[p3a + 1] = p.y;
      this.posArray[p3a + 2] = p.z;
      this.posArray[p3b] = p.x;
      this.posArray[p3b + 1] = p.y;
      this.posArray[p3b + 2] = p.z;

      this.tanArray[p3a] = _tangent.x;
      this.tanArray[p3a + 1] = _tangent.y;
      this.tanArray[p3a + 2] = _tangent.z;
      this.tanArray[p3b] = _tangent.x;
      this.tanArray[p3b + 1] = _tangent.y;
      this.tanArray[p3b + 2] = _tangent.z;

      this.widthArray[v0] = w;
      this.widthArray[v1] = w;

      const m4a = v0 * 4;
      const m4b = v1 * 4;
      this.metaArray[m4a] = t;
      this.metaArray[m4a + 1] = pointIntensity;
      this.metaArray[m4a + 2] = coreSharpness;
      this.metaArray[m4a + 3] = strandSeed;

      this.metaArray[m4b] = t;
      this.metaArray[m4b + 1] = pointIntensity;
      this.metaArray[m4b + 2] = coreSharpness;
      this.metaArray[m4b + 3] = strandSeed;
    }
  }

  public dispose(): void {
    this.ribbonGeometry.dispose();
    this.ribbonMaterial.dispose();
    this.flareGeometry.dispose();
    this.startFlareMat.dispose();
    this.endFlareMat.dispose();
    this.sparkGeometry?.dispose();
    this.sparkMaterial?.dispose();
    this.group.clear();
  }
}

// ==================== Manager & Dojo Showcase Builder ====================

export class LightningSystem {
  public readonly group = new THREE.Group();
  public readonly arcs: LightningArc[] = [];
  private elapsed = 0;

  constructor() {
    this.group.name = 'LightningVFXSystem';
  }

  public addArc(options: LightningArcOptions): LightningArc {
    const arc = new LightningArc(options);
    this.arcs.push(arc);
    this.group.add(arc.group);
    return arc;
  }

  public removeArc(arc: LightningArc): void {
    const idx = this.arcs.indexOf(arc);
    if (idx >= 0) {
      this.arcs.splice(idx, 1);
      this.group.remove(arc.group);
      arc.dispose();
    }
  }

  public getPointLights(): THREE.PointLight[] {
    const lights: THREE.PointLight[] = [];
    for (const arc of this.arcs) {
      if (arc.pointLight) lights.push(arc.pointLight);
    }
    return lights;
  }

  public setFogDensity(density: number): void {
    for (const arc of this.arcs) {
      arc.setFogDensity(density);
    }
  }

  public setIntensity(intensity: number): void {
    for (const arc of this.arcs) {
      arc.setIntensity(intensity);
    }
  }

  public setVisible(visible: boolean): void {
    this.group.visible = visible;
    for (const arc of this.arcs) {
      arc.setVisible(visible);
    }
  }

  public triggerAllStrikes(duration = 0.65): void {
    for (const arc of this.arcs) {
      arc.triggerStrike(duration);
    }
  }

  public update(dt: number): void {
    if (!this.group.visible) return;
    this.elapsed += dt;
    for (const arc of this.arcs) {
      arc.update(dt, this.elapsed);
    }
  }

  public dispose(): void {
    for (const arc of this.arcs) {
      arc.dispose();
    }
    this.arcs.length = 0;
    this.group.clear();
  }
}

export interface LightningShowcaseBundle {
  /** Sleek architectural conductor pylons (can be styled with LFPStyle) */
  pylonGroup: THREE.Group;
  /** The 5 showcase lightning arcs */
  arcs: LightningArc[];
}

/**
 * Creates a minimalist industrial Tesla conductor pylon standing from `baseY` up to `tipPos`,
 * with a subtle emissive emitter ring matching its lightning preset.
 */
function buildConductorPylon(
  tipPos: readonly [number, number, number],
  baseY: number,
  accentHex: number,
  sharedDarkMat: THREE.MeshStandardMaterial,
  sharedMetalMat: THREE.MeshStandardMaterial,
): THREE.Group {
  const pylon = new THREE.Group();
  const [x, tipY, z] = tipPos;
  const totalH = Math.max(0.28, tipY - baseY);

  // Base plinth
  const baseH = 0.08;
  const plinth = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.22, baseH, 8),
    sharedDarkMat,
  );
  plinth.position.set(x, baseY + baseH * 0.5, z);
  plinth.castShadow = true;
  plinth.receiveShadow = true;
  pylon.add(plinth);

  // Tapered dark conductor shaft
  const shaftH = Math.max(0.12, totalH - baseH - 0.14);
  const shaft = new THREE.Mesh(
    new THREE.CylinderGeometry(0.036, 0.068, shaftH, 8),
    sharedDarkMat,
  );
  shaft.position.set(x, baseY + baseH + shaftH * 0.5, z);
  shaft.castShadow = true;
  shaft.receiveShadow = true;
  pylon.add(shaft);

  // Brushed metallic insulator collar + conductor tip orb
  const collar = new THREE.Mesh(
    new THREE.CylinderGeometry(0.085, 0.062, 0.08, 12),
    sharedMetalMat,
  );
  collar.position.set(x, tipY - 0.11, z);
  collar.castShadow = true;
  pylon.add(collar);

  // Emissive accent coil ring
  const ringMat = new THREE.MeshStandardMaterial({
    color: accentHex,
    emissive: accentHex,
    emissiveIntensity: 1.05,
    roughness: 0.25,
    metalness: 0.2,
  });
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(0.095, 0.014, 10, 24),
    ringMat,
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.set(x, tipY - 0.06, z);
  pylon.add(ring);

  // Emitter sphere
  const orb = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.055, 2),
    ringMat,
  );
  orb.position.set(x, tipY, z);
  pylon.add(orb);

  return pylon;
}

/**
 * Builds a sleek cantilevered overhead collector frame for a vertical lightning column
 * (a slim offset mast beside the vertical strike + upper/lower coaxial rings).
 */
function buildVerticalColumnRig(
  x: number,
  z: number,
  bottomY: number,
  topY: number,
  baseY: number,
  accentHex: number,
  sharedDarkMat: THREE.MeshStandardMaterial,
  sharedMetalMat: THREE.MeshStandardMaterial,
): THREE.Group {
  const rig = new THREE.Group();
  const mastOffsetX = -0.36; // Slim support mast offset cleanly outward

  // Bottom capacitor pedestal directly beneath bottomY
  rig.add(
    buildConductorPylon(
      [x, bottomY, z],
      baseY,
      accentHex,
      sharedDarkMat,
      sharedMetalMat,
    ),
  );

  // Slim side support spine rising beside the vertical bolt
  const spineH = topY + 0.16 - baseY;
  const spine = new THREE.Mesh(
    new THREE.CylinderGeometry(0.032, 0.052, spineH, 8),
    sharedDarkMat,
  );
  spine.position.set(x + mastOffsetX, baseY + spineH * 0.5, z);
  spine.castShadow = true;
  spine.receiveShadow = true;
  rig.add(spine);

  const spineBase = new THREE.Mesh(
    new THREE.CylinderGeometry(0.12, 0.15, 0.08, 8),
    sharedDarkMat,
  );
  spineBase.position.set(x + mastOffsetX, baseY + 0.04, z);
  spineBase.castShadow = true;
  spineBase.receiveShadow = true;
  rig.add(spineBase);

  // Top cantilever arm reaching over the strike point
  const armLen = Math.abs(mastOffsetX) + 0.04;
  const arm = new THREE.Mesh(
    new THREE.BoxGeometry(armLen, 0.055, 0.065),
    sharedMetalMat,
  );
  arm.position.set(x + mastOffsetX * 0.5, topY + 0.13, z);
  arm.castShadow = true;
  rig.add(arm);

  // Upper emitter ring & tip pointing downward
  const ringMat = new THREE.MeshStandardMaterial({
    color: accentHex,
    emissive: accentHex,
    emissiveIntensity: 1.05,
    roughness: 0.25,
    metalness: 0.2,
  });
  const topRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.11, 0.014, 10, 24),
    ringMat,
  );
  topRing.rotation.x = Math.PI / 2;
  topRing.position.set(x, topY + 0.05, z);
  rig.add(topRing);

  const topOrb = new THREE.Mesh(new THREE.OctahedronGeometry(0.05, 2), ringMat);
  topOrb.position.set(x, topY, z);
  rig.add(topOrb);

  return rig;
}

/**
 * Populates the Dojo test gym with 5 differently-colored, curated showcase lightning arcs
 * positioned cleanly in the initial camera view without obstructing character locomotion.
 */
export function createDojoLightningShowcase(
  system: LightningSystem,
): LightningShowcaseBundle {
  const pylonGroup = new THREE.Group();
  pylonGroup.name = 'LightningShowcasePylons';

  const sharedDarkMat = new THREE.MeshStandardMaterial({
    color: 0x222227,
    roughness: 0.6,
    metalness: 0.22,
  });
  const sharedMetalMat = new THREE.MeshStandardMaterial({
    color: 0x45454f,
    roughness: 0.45,
    metalness: 0.48,
  });

  const deckY = 1.44;
  const arcs: LightningArc[] = [];

  // 1) 苍穹蓝电 (Azure Cyan) — Elevated Deck Left Arch (Screen Left)
  const azureStart: [number, number, number] = [2.95, 2.72, 5.25];
  const azureEnd: [number, number, number] = [0.6, 2.96, 5.25];
  pylonGroup.add(
    buildConductorPylon(
      azureStart,
      deckY,
      LIGHTNING_PRESETS.azure.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
    buildConductorPylon(
      azureEnd,
      deckY,
      LIGHTNING_PRESETS.azure.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
  );
  arcs.push(
    system.addArc({
      start: azureStart,
      end: azureEnd,
      preset: 'azure',
      jaggedness: 0.115,
      archHeight: 0.22,
      tendrilCount: 2,
      branchCount: 5,
      sparkCount: 18,
      flowSpeed: 1.05,
      crackleRate: 15.0,
      enablePointLight: true,
      pointLightIntensity: 1.2,
      pointLightDistance: 6.5,
      seed: 1.17,
    }),
  );

  // 2) 紫电清霜 (Amethyst Violet) — Elevated Deck Right Arch (Screen Right)
  const amethystStart: [number, number, number] = [-0.6, 2.96, 5.25];
  const amethystEnd: [number, number, number] = [-2.95, 2.72, 5.25];
  pylonGroup.add(
    buildConductorPylon(
      amethystStart,
      deckY,
      LIGHTNING_PRESETS.amethyst.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
    buildConductorPylon(
      amethystEnd,
      deckY,
      LIGHTNING_PRESETS.amethyst.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
  );
  arcs.push(
    system.addArc({
      start: amethystStart,
      end: amethystEnd,
      preset: 'amethyst',
      jaggedness: 0.125,
      archHeight: 0.24,
      tendrilCount: 2,
      branchCount: 6,
      sparkCount: 20,
      flowSpeed: 0.96,
      crackleRate: 14.0,
      enablePointLight: true,
      pointLightIntensity: 1.3,
      pointLightDistance: 6.5,
      seed: 3.41,
    }),
  );

  // 3) 金乌圣雷 (Solar Gold) — High Panoramic Crown Arch above Rear Deck
  const goldStart: [number, number, number] = [2.15, 3.45, 7.15];
  const goldEnd: [number, number, number] = [-2.15, 3.45, 7.15];
  pylonGroup.add(
    buildConductorPylon(
      goldStart,
      deckY,
      LIGHTNING_PRESETS.gold.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
    buildConductorPylon(
      goldEnd,
      deckY,
      LIGHTNING_PRESETS.gold.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
  );
  arcs.push(
    system.addArc({
      start: goldStart,
      end: goldEnd,
      preset: 'gold',
      jaggedness: 0.105,
      archHeight: 0.42,
      segments: 56,
      tendrilCount: 2,
      branchCount: 6,
      sparkCount: 24,
      intensity: 1.0,
      flowSpeed: 0.88,
      crackleRate: 13.5,
      enablePointLight: true,
      pointLightIntensity: 1.4,
      pointLightDistance: 7.5,
      seed: 7.83,
    }),
  );

  // 4) 青冥灵雷 (Jade Emerald) — Foreground Left Rising Diagonal Conduit
  const jadeStart: [number, number, number] = [2.15, 0.52, 2.35];
  const jadeEnd: [number, number, number] = [2.55, 2.28, 3.95];
  pylonGroup.add(
    buildConductorPylon(
      jadeStart,
      0.0,
      LIGHTNING_PRESETS.jade.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
    buildConductorPylon(
      jadeEnd,
      0.0,
      LIGHTNING_PRESETS.jade.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
  );
  arcs.push(
    system.addArc({
      start: jadeStart,
      end: jadeEnd,
      preset: 'jade',
      jaggedness: 0.11,
      archHeight: 0.18,
      tendrilCount: 2,
      branchCount: 4,
      sparkCount: 16,
      flowSpeed: 1.15,
      crackleRate: 16.0,
      enablePointLight: true,
      pointLightIntensity: 1.05,
      pointLightDistance: 5.5,
      seed: 11.29,
    }),
  );

  // 5) 绯红狱雷 (Crimson Sakura) — Foreground Right Vertical Tesla Column
  const crimsonTop: [number, number, number] = [-3.55, 2.82, 3.65];
  const crimsonBottom: [number, number, number] = [-3.55, 0.48, 3.65];
  pylonGroup.add(
    buildVerticalColumnRig(
      -3.55,
      3.65,
      crimsonBottom[1],
      crimsonTop[1],
      0.0,
      LIGHTNING_PRESETS.crimson.mid,
      sharedDarkMat,
      sharedMetalMat,
    ),
  );
  arcs.push(
    system.addArc({
      start: crimsonTop,
      end: crimsonBottom,
      preset: 'crimson',
      jaggedness: 0.12,
      archHeight: 0.0,
      tendrilCount: 2,
      branchCount: 5,
      sparkCount: 18,
      flowSpeed: 1.22,
      crackleRate: 16.5,
      enablePointLight: true,
      pointLightIntensity: 1.2,
      pointLightDistance: 6.0,
      seed: 15.63,
    }),
  );

  return { pylonGroup, arcs };
}
