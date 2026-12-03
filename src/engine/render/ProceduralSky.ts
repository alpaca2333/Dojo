import * as THREE from 'three';

export interface ProceduralSkyOptions {
  zenithColor: number;
  horizonColor: number;
  groundColor: number;
  sunDirection?: THREE.Vector3;
  sunColor?: number;
  sunIntensity?: number;
  radius?: number;
}

export interface ProceduralSkyRig {
  dome: THREE.Mesh;
  envRenderTarget: THREE.WebGLRenderTarget;
  envMap: THREE.Texture;
  dispose: () => void;
}

const SKY_VERT = /* glsl */ `
varying vec3 vWorldDir;
void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vWorldDir = normalize(position);
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const SKY_FRAG = /* glsl */ `
uniform vec3 uZenithColor;
uniform vec3 uHorizonColor;
uniform vec3 uGroundColor;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;

varying vec3 vWorldDir;

void main() {
  vec3 dir = normalize(vWorldDir);
  float h = dir.y;

  // Smooth atmospheric sky gradient above horizon and soft ground bounce below
  vec3 skyCol;
  if (h >= 0.0) {
    float t = pow(clamp(h, 0.0, 1.0), 0.58);
    skyCol = mix(uHorizonColor, uZenithColor, t);
  } else {
    float t = pow(clamp(-h, 0.0, 1.0), 0.48);
    skyCol = mix(uHorizonColor * 0.85, uGroundColor, t);
  }

  // Subtle soft atmospheric sun halo + crisp sun disc (kept under bloom threshold 1.65)
  if (uSunIntensity > 0.001) {
    float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
    float halo = pow(sunDot, 10.0) * 0.22 * uSunIntensity;
    float tightGlow = pow(sunDot, 128.0) * 0.38 * uSunIntensity;
    float disc = smoothstep(0.9988, 0.9995, sunDot) * 0.75 * uSunIntensity;
    skyCol += uSunColor * (halo + tightGlow + disc);
  }

  gl_FragColor = vec4(skyCol, 1.0);
}
`;

function createSkyMaterial(opts: ProceduralSkyOptions): THREE.ShaderMaterial {
  const sunDir = (opts.sunDirection ?? new THREE.Vector3(0.42, 0.68, 0.55))
    .clone()
    .normalize();
  return new THREE.ShaderMaterial({
    uniforms: {
      uZenithColor: { value: new THREE.Color(opts.zenithColor) },
      uHorizonColor: { value: new THREE.Color(opts.horizonColor) },
      uGroundColor: { value: new THREE.Color(opts.groundColor) },
      uSunDir: { value: sunDir },
      uSunColor: { value: new THREE.Color(opts.sunColor ?? 0xfff5e0) },
      uSunIntensity: { value: opts.sunIntensity ?? 1.0 },
    },
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: true,
  });
}

/**
 * Creates a procedural atmospheric Skybox dome plus a prefiltered PMREM Skylight
 * environment cubemap (`scene.environment`) for rich IBL ambient lighting without
 * requiring external HDRI files.
 */
export function createProceduralSkyRig(
  renderer: THREE.WebGLRenderer,
  opts: ProceduralSkyOptions,
): ProceduralSkyRig {
  const radius = opts.radius ?? 140;
  const domeGeom = new THREE.SphereGeometry(radius, 32, 20);
  const domeMat = createSkyMaterial(opts);
  const dome = new THREE.Mesh(domeGeom, domeMat);
  dome.name = 'DojoSkyDome';
  dome.frustumCulled = false;
  dome.renderOrder = -1000;

  // Build PMREM IBL Skylight directly from an isolated copy of the procedural sky
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const envGeom = new THREE.SphereGeometry(10, 24, 16);
  const envMat = createSkyMaterial({
    ...opts,
    // Slightly boost sun/sky energy in IBL map for crisp specular & ambient bounce
    sunIntensity: (opts.sunIntensity ?? 1.0) * 1.15,
  });
  const envSphere = new THREE.Mesh(envGeom, envMat);
  envScene.add(envSphere);

  const envRenderTarget = pmrem.fromScene(envScene, 0.035);
  envGeom.dispose();
  envMat.dispose();
  pmrem.dispose();

  return {
    dome,
    envRenderTarget,
    envMap: envRenderTarget.texture,
    dispose: () => {
      domeGeom.dispose();
      domeMat.dispose();
      envRenderTarget.dispose();
    },
  };
}
