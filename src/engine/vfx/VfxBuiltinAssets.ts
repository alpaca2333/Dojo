import * as THREE from 'three';
import {
  FIRE_MAGIC_FLAME_MASK_B64,
  FIRE_MAGIC_FLAME_MASK_SIZE,
} from './fireMagicFlameMask';

/**
 * Built-in procedural VFX asset library (`builtin://mask/*`, `builtin://noise/*`, `builtin://mesh/*`).
 *
 * Uses pure math + `THREE.DataTexture` / `THREE.BufferGeometry` with zero DOM dependencies so
 * it works identically in WebGL browsers and Node headless verification (`npm run verify:scene`).
 */

export const BUILTIN_TEXTURE_URIS = [
  'builtin://mask/radialHard',
  'builtin://mask/radialSoft',
  'builtin://mask/radialGlowStepped',
  'builtin://mask/ring',
  'builtin://mask/slashStreak',
  'builtin://mask/windRibbon',
  'builtin://mask/impactBurst',
  'builtin://mask/sparkDiamond',
  'builtin://mask/star4',
  'builtin://mask/smokeBlob',
  'builtin://mask/fireBlob',
  'builtin://mask/axialRamp',
  'builtin://noise/perlin',
  'builtin://noise/fbm',
  'builtin://noise/voronoi',
  'builtin://noise/cellular',
] as const;

export const BUILTIN_MESH_URIS = [
  'builtin://mesh/slashArc',
  'builtin://mesh/windCrescent',
  'builtin://mesh/coneOpen',
  'builtin://mesh/cylinderOpen',
  'builtin://mesh/ringFlat',
  'builtin://mesh/hemisphere',
  'builtin://mesh/icosphere',
  'builtin://mesh/crossedPlanes',
  'builtin://mesh/projectileBullet',
] as const;

export type BuiltinVfxTextureUri = (typeof BUILTIN_TEXTURE_URIS)[number];
export type BuiltinVfxMeshUri = (typeof BUILTIN_MESH_URIS)[number];

const ALL_BUILTIN_URIS = new Set<string>([
  ...BUILTIN_TEXTURE_URIS,
  ...BUILTIN_MESH_URIS,
]);

export function listBuiltinVfxUris(): {
  textures: readonly string[];
  meshes: readonly string[];
  all: ReadonlySet<string>;
} {
  return {
    textures: BUILTIN_TEXTURE_URIS,
    meshes: BUILTIN_MESH_URIS,
    all: ALL_BUILTIN_URIS,
  };
}

// ==================== Deterministic Periodic Math Helpers ====================

function hash2Periodic(ix: number, iy: number, period: number, seed: number): number {
  const px = ((ix % period) + period) % period;
  const py = ((iy % period) + period) % period;
  const n = Math.sin(px * 127.1 + py * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
}

function periodicValueNoise(u: number, v: number, freq: number, seed: number): number {
  const x = u * freq;
  const y = v * freq;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const a = hash2Periodic(ix, iy, freq, seed);
  const b = hash2Periodic(ix + 1, iy, freq, seed);
  const c = hash2Periodic(ix, iy + 1, freq, seed);
  const d = hash2Periodic(ix + 1, iy + 1, freq, seed);

  return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
}

function periodicFbm(u: number, v: number, baseFreq: number, seed: number): number {
  let sum = 0;
  let amp = 0.52;
  let norm = 0;
  let freq = baseFreq;
  for (let oct = 0; oct < 4; oct++) {
    sum += periodicValueNoise(u, v, freq, seed + oct * 19.3) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

function periodicVoronoi(u: number, v: number, cells: number, seed: number): [number, number] {
  const x = u * cells;
  const y = v * cells;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  let f1 = 1e9;
  let f2 = 1e9;

  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx;
      const cy = iy + dy;
      const rx = hash2Periodic(cx, cy, cells, seed);
      const ry = hash2Periodic(cx, cy, cells, seed + 57.1);
      const px = cx + rx - x;
      const py = cy + ry - y;
      const dist = Math.sqrt(px * px + py * py);
      if (dist < f1) {
        f2 = f1;
        f1 = dist;
      } else if (dist < f2) {
        f2 = dist;
      }
    }
  }
  return [f1, f2];
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// ==================== Procedural Texture Generators ====================

function buildSampledMask(size: number, b64: string): THREE.DataTexture {
  const bin = atob(b64);
  const data = new Uint8Array(size * size * 4);
  const count = size * size;
  for (let i = 0; i < count; i++) {
    const v = bin.charCodeAt(i);
    const o = i * 4;
    data[o] = v;
    data[o + 1] = v;
    data[o + 2] = v;
    data[o + 3] = v;
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function buildDataTexture(
  size: number,
  wrapRepeat: boolean,
  evalPixel: (u: number, v: number) => [number, number, number, number],
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const [r, g, b, a] = evalPixel(u, v);
      const idx = (y * size + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round(r * 255)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
      data[idx + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      data[idx + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = wrapRepeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = wrapRepeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const textureCache = new Map<string, THREE.DataTexture>();
const geometryCache = new Map<string, THREE.BufferGeometry>();

export function getBuiltinVfxTexture(uri: string): THREE.DataTexture | null {
  const cached = textureCache.get(uri);
  if (cached) return cached;

  let tex: THREE.DataTexture | null = null;
  const SIZE = 128;

  switch (uri) {
    case 'builtin://mask/radialHard':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const dx = u * 2 - 1;
        const dy = v * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const a = 1 - smoothstep(0.76, 0.94, r);
        const core = 1 - smoothstep(0.0, 0.72, r);
        const lum = a * (0.45 + 0.55 * core);
        return [lum, lum, lum, a];
      });
      break;

    case 'builtin://mask/radialSoft':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const dx = u * 2 - 1;
        const dy = v * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const fall = Math.max(0, 1 - r);
        const a = fall * fall;
        const core = Math.exp(-r * r * 5.0);
        const lum = Math.min(1, a * 0.6 + core * 0.65);
        return [lum, lum, lum, a];
      });
      break;

    case 'builtin://mask/radialGlowStepped':
      // Calibrated to UE T_VFX_RadialGradient_03 + M_VFX_RadialGradient:
      // Pure white RGB (emissive = ParticleColor * 1.0) with a tight bright core (r <= 0.11)
      // and a flat stylized outer skirt (r ~ 0.22..0.50) that MF_StylizedOpacity (20 steps, contrast 2.5)
      // quantizes into a crisp translucent anime halo ring around a bright HDR core.
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const dx = u * 2 - 1;
        const dy = v * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const ang = Math.atan2(dy, dx);
        const ripple =
          0.015 * Math.sin(ang * 7.0 + 0.5) +
          0.01 * Math.cos(ang * 13.0 - 0.9) +
          0.007 * Math.sin(ang * 19.0 + 1.7);
        const rEff = Math.max(0, r + ripple);
        const core = Math.exp(-Math.pow(rEff / 0.11, 2.2));
        const haloOuter = 1 - smoothstep(0.45, 0.51, rEff);
        const a = Math.min(1, Math.max(core, haloOuter * 0.036));
        return [1, 1, 1, a];
      });
      break;

    case 'builtin://mask/fireBlob':
      // Sampled linear 0.5 * (R + G) from UE T_VFX_FireMagic_FlameP. The flame material is
      // ParticleColor * max(0, (tex.R + tex.G) - dissolve), paired with subtractMask gain=2.
      tex = buildSampledMask(FIRE_MAGIC_FLAME_MASK_SIZE, FIRE_MAGIC_FLAME_MASK_B64);
      break;

    case 'builtin://mask/axialRamp':
      // Matches UE T_VFX_ProjectileMesh (sRGB=false linear axial fade): brightest right at
      // the leading nose (U=0) with rapid power falloff + subtle longitudinal wisps toward tail (U=1).
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const base = Math.pow(Math.max(0, 1 - u), 2.35);
        const wisp = 0.82 + 0.18 * periodicValueNoise(u * 0.5, v * 3.0, 6, 4.7);
        const g = Math.min(1, base * wisp);
        return [g, g, g, g];
      });
      break;

    case 'builtin://mask/ring':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const dx = u * 2 - 1;
        const dy = v * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const outerCut = 1 - smoothstep(0.86, 0.96, r);
        const innerFade = smoothstep(0.46, 0.82, r);
        const crest = Math.exp(-Math.pow((r - 0.82) * 11.0, 2));
        const a = outerCut * innerFade;
        const lum = Math.min(1, a * 0.55 + crest * 0.75 * outerCut);
        return [lum, lum, lum, a];
      });
      break;

    case 'builtin://mask/slashStreak':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        // U: along arc 0..1 (head at 0.85, tapering tail toward 0), V: blade cross-section 0..1
        const alongHead = 1 - smoothstep(0.82, 0.99, u);
        const alongTail = smoothstep(0.02, 0.58, u);
        const alongEnv = alongHead * Math.pow(alongTail, 0.7);

        // Crescent blade profile: sharp bright outer edge (v ~ 0.72), streaky trailing wake toward v=0
        const outerEdge = 1 - smoothstep(0.82, 0.96, v);
        const innerCut = smoothstep(0.12, 0.66, v);
        const coreBand = Math.exp(-Math.pow((v - 0.76) * 8.5, 2));

        // High-frequency directional brush streaks along U
        const streak =
          0.72 +
          0.28 * periodicValueNoise(u * 0.5, v * 2.5, 8, 11.3) *
            (0.6 + 0.4 * periodicValueNoise(u * 0.25, v * 5.0, 8, 31.7));

        const a = alongEnv * outerEdge * innerCut * streak;
        const lum = Math.min(1, alongEnv * outerEdge * (innerCut * 0.45 + coreBand * 0.85) * streak);
        return [lum, lum, lum, Math.min(1, a)];
      });
      break;

    case 'builtin://mask/windRibbon':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        // Thin anime crescent band matching UE M_Wind_Panner1 on SM_Wind_Crescent2.
        // UE drives opacity from a soft radial mask panned along the band, so the band has a
        // crisp tapering silhouette and a bright inner core rather than a fat filled stripe.
        const along = Math.min(1, Math.pow(u * u * (1 - u) * (1 - u) * 18.0, 0.85));
        const crossT = Math.max(0, Math.min(1, v));
        const cross = Math.pow(Math.sin(Math.PI * crossT), 5.5);
        // Directional wind flow modulation (UE T_Wind_Noise2 panned along U)
        const flow = 0.62 + 0.38 * periodicValueNoise(u * 0.45, v * 1.2, 6, 9.2);
        const val = Math.min(1, along * cross * flow * 1.45);
        const core = Math.min(1, val * (0.55 + 0.9 * cross));
        return [core, core, core, val];
      });
      break;

    case 'builtin://mask/impactBurst':
      tex = buildDataTexture(256, false, (u, v) => {
        // Stylized anime radial starburst matching UE T_Wind_Impact.
        // Measured on the real 256px asset, the mask holds ~1.0 out to r=0.20 and falls to 0
        // by r=0.65, while the 48-bin angular profile swings between 0.30 and 0.85, i.e. a
        // FILLED disc with pronounced radiating lobes rather than thin needles.
        const dx = u * 2 - 1;
        const dy = v * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const ang = Math.atan2(dy, dx);
        const ang01 = (ang / (Math.PI * 2) + 1) % 1;
        const tri = (x: number) => 1 - Math.abs((((x % 1) + 1) % 1) * 2 - 1);
        const s1 = Math.pow(tri(ang01 * 9.0 + 0.11), 1.8);
        const s2 = Math.pow(tri(ang01 * 15.0 + 0.57), 2.4);
        const s3 = Math.pow(tri(ang01 * 5.0 + 0.33), 1.5);
        // Outer reach varies 0.42 .. 0.99 around the star, matching UE's 0.30..0.85 swing.
        const reach = 0.42 + 0.32 * s1 + 0.13 * s2 + 0.12 * s3;
        const falloff = 1 - smoothstep(0.20, reach, r);
        // Broad filled core keeps the burst reading as a solid energy flash, not a web.
        const core = 1 - smoothstep(0.10, 0.30, r);
        const a = Math.min(1, Math.max(core, falloff));
        const lum = Math.min(1, core * 0.92 + falloff * 0.7);
        return [lum, lum, lum, a];
      });
      break;

    case 'builtin://mask/sparkDiamond':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const x = Math.abs(u * 2 - 1);
        const y = Math.abs(v * 2 - 1);
        const d = x + y;
        const r = Math.sqrt(x * x + y * y);
        const shape = 1 - smoothstep(0.55, 0.95, d);
        const core = Math.exp(-r * r * 12.0);
        const a = Math.max(shape * 0.85, core);
        const lum = Math.min(1, shape * 0.5 + core * 0.9);
        return [lum, lum, lum, Math.min(1, a)];
      });
      break;

    case 'builtin://mask/star4':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const x = Math.abs(u * 2 - 1);
        const y = Math.abs(v * 2 - 1);
        const r = Math.sqrt(x * x + y * y);
        const spikeH = Math.exp(-y * 14.0) * (1 - smoothstep(0.15, 0.98, x));
        const spikeV = Math.exp(-x * 14.0) * (1 - smoothstep(0.15, 0.98, y));
        const core = Math.exp(-r * r * 16.0);
        const vSum = Math.min(1, core + (spikeH + spikeV) * 0.85);
        return [vSum, vSum, vSum, vSum];
      });
      break;

    case 'builtin://mask/smokeBlob':
      tex = buildDataTexture(SIZE, false, (u, v) => {
        const dx = u * 2 - 1;
        const dy = v * 2 - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const ang = Math.atan2(dy, dx);
        // Multi-lobed anime cloud silhouette
        const lobe =
          0.11 * Math.sin(ang * 5.0 + 0.4) +
          0.06 * Math.cos(ang * 3.0 - 0.8) +
          0.04 * Math.sin(ang * 7.0);
        const edge = 0.74 + lobe;
        const a = 1 - smoothstep(edge - 0.08, edge + 0.06, r);
        // Subtle stylized top-left highlight gradient inside blob
        const shade = 0.45 + 0.55 * smoothstep(-0.8, 0.8, -dx * 0.4 + dy * 0.6);
        return [shade * a, shade * a, shade * a, a];
      });
      break;

    case 'builtin://noise/perlin':
      tex = buildDataTexture(SIZE, true, (u, v) => {
        const n = periodicValueNoise(u, v, 8, 3.14);
        return [n, n, n, 1];
      });
      break;

    case 'builtin://noise/fbm':
      tex = buildDataTexture(SIZE, true, (u, v) => {
        const n = periodicFbm(u, v, 4, 7.77);
        return [n, n, n, 1];
      });
      break;

    case 'builtin://noise/voronoi':
      tex = buildDataTexture(SIZE, true, (u, v) => {
        const [f1] = periodicVoronoi(u, v, 6, 13.5);
        const val = Math.min(1, f1 * 1.15);
        return [val, val, val, 1];
      });
      break;

    case 'builtin://noise/cellular':
      tex = buildDataTexture(SIZE, true, (u, v) => {
        const [f1, f2] = periodicVoronoi(u, v, 6, 21.9);
        const edge = 1 - smoothstep(0.0, 0.22, f2 - f1);
        return [edge, edge, edge, 1];
      });
      break;

    default:
      return null;
  }

  if (tex) {
    textureCache.set(uri, tex);
  }
  return tex;
}

// ==================== Procedural Hero Mesh Generators ====================

function buildSlashArcGeometry(): THREE.BufferGeometry {
  // 200-degree curved crescent arc in XZ plane, U along sweep [0..1], V inner->outer [0..1]
  const arcSegs = 40;
  const radialSegs = 4;
  const innerR = 0.55;
  const outerR = 1.45;
  const startAngle = -Math.PI * 0.62;
  const endAngle = Math.PI * 0.62;

  const vertCount = (arcSegs + 1) * (radialSegs + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices: number[] = [];

  let vi = 0;
  for (let i = 0; i <= arcSegs; i++) {
    const u = i / arcSegs;
    const ang = startAngle + (endAngle - startAngle) * u;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    // Subtle anime sword-arc taper at ends
    const widthScale = 0.35 + 0.65 * Math.sin(Math.PI * u);

    for (let j = 0; j <= radialSegs; j++) {
      const v = j / radialSegs;
      const r = outerR - (outerR - innerR) * widthScale * (1 - v);
      // Slight dome camber for 3D silhouette readability from multiple camera angles
      const y = Math.sin(Math.PI * v) * 0.08 * widthScale;

      positions[vi * 3] = ca * r;
      positions[vi * 3 + 1] = y;
      positions[vi * 3 + 2] = sa * r;

      normals[vi * 3] = 0;
      normals[vi * 3 + 1] = 1;
      normals[vi * 3 + 2] = 0;

      uvs[vi * 2] = u;
      uvs[vi * 2 + 1] = v;
      vi++;
    }
  }

  const stride = radialSegs + 1;
  for (let i = 0; i < arcSegs; i++) {
    for (let j = 0; j < radialSegs; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + (j + 1);
      const d = i * stride + (j + 1);
      indices.push(a, b, d, b, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

function buildWindCrescentGeometry(): THREE.BufferGeometry {
  // ~250-degree curved cylindrical wind crescent band (matches UE SM_Wind_Crescent2 proportions:
  // radius 1.0, height ~0.42, centered vertically on Y=0, U along arc sweep 0..1, V across height 0..1)
  const arcSegs = 36;
  const heightSegs = 4;
  const radius = 1.0;
  const halfHeight = 0.145;
  // UE SM_Wind_Crescent2 bounds measured at X[-99.7, 58.6], Y[+-99.7], Z[+-20.6] cm:
  // a ~250deg band whose opening faces +X, i.e. the arc is centred on -X.
  const startAngle = Math.PI * 0.30;
  const endAngle = Math.PI * 1.70;

  const vertCount = (arcSegs + 1) * (heightSegs + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices: number[] = [];

  let vi = 0;
  for (let i = 0; i <= arcSegs; i++) {
    const u = i / arcSegs;
    const ang = startAngle + (endAngle - startAngle) * u;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    // Subtle anime crescent taper toward tips
    const heightEnv = 0.55 + 0.45 * Math.sin(Math.PI * u);

    for (let j = 0; j <= heightSegs; j++) {
      const v = j / heightSegs;
      const y = (v * 2 - 1) * halfHeight * heightEnv;
      // Gentle outward spherical barrel curvature so the ribbon wraps a sphere cleanly
      const r = radius * (1.0 - 0.08 * Math.pow(v * 2 - 1, 2));

      positions[vi * 3] = ca * r;
      positions[vi * 3 + 1] = y;
      positions[vi * 3 + 2] = sa * r;

      normals[vi * 3] = ca;
      normals[vi * 3 + 1] = 0;
      normals[vi * 3 + 2] = sa;

      uvs[vi * 2] = u;
      uvs[vi * 2 + 1] = v;
      vi++;
    }
  }

  const stride = heightSegs + 1;
  for (let i = 0; i < arcSegs; i++) {
    for (let j = 0; j < heightSegs; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + (j + 1);
      const d = i * stride + (j + 1);
      indices.push(a, b, d, b, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

/**
 * Rounded projectile hanging along -X, matching UE SM_VFX_Projectile_01 bounds
 * after the renderer scale (0.8, 0.35, 0.35): length 1.6 m, radius 0.35 m.
 * U runs from the nose (x=0) to the tail.
 */
function buildProjectileBulletGeometry(): THREE.BufferGeometry {
  const radius = 0.35;
  const length = 1.6;
  const around = 24;
  const along = 20;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Smooth streamlined paraboloid/ogive shell matching UE SM_VFX_Projectile_01
  // (pointed nose at x=0, widening smoothly along -X to radius 0.35 m at the open tail).
  const radiusAt = (d: number): number => {
    const t = Math.max(0, Math.min(1, d / length));
    return radius * Math.pow(Math.sin(t * Math.PI * 0.56), 0.62);
  };

  for (let i = 0; i <= along; i++) {
    const d = (i / along) * length;
    const r = radiusAt(d);
    const d0 = Math.max(0, d - 0.02);
    const d1 = Math.min(length, d + 0.02);
    const dr = radiusAt(d1) - radiusAt(d0);
    const nx = -dr;
    const nr = 0.04;
    const nLen = Math.hypot(nx, nr) || 1;
    for (let j = 0; j <= around; j++) {
      const a = (j / around) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      positions.push(-d, r * ca, r * sa);
      normals.push(nx / nLen, (nr * ca) / nLen, (nr * sa) / nLen);
      uvs.push(d / length, j / around);
    }
  }

  const stride = around + 1;
  for (let i = 0; i < along; i++) {
    for (let j = 0; j < around; j++) {
      const a = i * stride + j;
      indices.push(a, a + stride, a + 1, a + 1, a + stride, a + stride + 1);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  return geom;
}

function buildRingFlatGeometry(): THREE.BufferGeometry {
  const geom = new THREE.PlaneGeometry(2, 2, 1, 1);
  geom.rotateX(-Math.PI / 2);
  return geom;
}

function buildCrossedPlanesGeometry(): THREE.BufferGeometry {
  const positions = new Float32Array([
    // Plane 1 (XY)
    -0.5, -0.5, 0,  0.5, -0.5, 0,  0.5, 0.5, 0,  -0.5, 0.5, 0,
    // Plane 2 (ZY)
    0, -0.5, -0.5,  0, -0.5, 0.5,  0, 0.5, 0.5,  0, 0.5, -0.5,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
    1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,
  ]);
  const uvs = new Float32Array([
    0, 0, 1, 0, 1, 1, 0, 1,
    0, 0, 1, 0, 1, 1, 0, 1,
  ]);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  return geom;
}

export function getBuiltinVfxGeometry(uri: string): THREE.BufferGeometry | null {
  const cached = geometryCache.get(uri);
  if (cached) return cached;

  let geom: THREE.BufferGeometry | null = null;
  switch (uri) {
    case 'builtin://mesh/slashArc':
      geom = buildSlashArcGeometry();
      break;
    case 'builtin://mesh/windCrescent':
      geom = buildWindCrescentGeometry();
      break;
    case 'builtin://mesh/coneOpen':
      geom = new THREE.CylinderGeometry(0.15, 0.85, 1.5, 32, 4, true);
      geom.translate(0, 0.75, 0);
      break;
    case 'builtin://mesh/cylinderOpen':
      geom = new THREE.CylinderGeometry(0.75, 0.75, 1.8, 32, 4, true);
      geom.translate(0, 0.9, 0);
      break;
    case 'builtin://mesh/ringFlat':
      geom = buildRingFlatGeometry();
      break;
    case 'builtin://mesh/hemisphere':
      geom = new THREE.SphereGeometry(1.0, 32, 20, 0, Math.PI * 2, 0, Math.PI * 0.5);
      break;
    case 'builtin://mesh/icosphere':
      geom = new THREE.IcosahedronGeometry(0.65, 3);
      break;
    case 'builtin://mesh/crossedPlanes':
      geom = buildCrossedPlanesGeometry();
      break;
    case 'builtin://mesh/projectileBullet':
      geom = buildProjectileBulletGeometry();
      break;
    default:
      return null;
  }

  if (geom) {
    geometryCache.set(uri, geom);
  }
  return geom;
}

export function getBuiltinFallbackWhiteTexture(): THREE.DataTexture {
  const key = '__white__';
  let tex = textureCache.get(key);
  if (!tex) {
    tex = buildDataTexture(2, true, () => [1, 1, 1, 1]);
    textureCache.set(key, tex);
  }
  return tex;
}

export function getBuiltinFallbackDepthTexture(): THREE.DataTexture {
  const key = '__depth_far__';
  let tex = textureCache.get(key);
  if (!tex) {
    tex = buildDataTexture(2, false, () => [1, 1, 1, 1]);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    textureCache.set(key, tex);
  }
  return tex;
}

export function disposeBuiltinVfxAssets(): void {
  for (const t of textureCache.values()) t.dispose();
  textureCache.clear();
  for (const g of geometryCache.values()) g.dispose();
  geometryCache.clear();
}
