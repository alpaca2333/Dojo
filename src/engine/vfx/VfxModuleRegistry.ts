/**
 * Single-source-of-truth registry for Dojo VFX particle Init & Update modules.
 * Drives runtime compilation, `.dojo/vfx.schema.json` generation, and VfxEditorView Details UI.
 */

export type VfxModuleStage = 'init' | 'update';

export type VfxModuleParamType =
  | 'scalar'
  | 'vec3'
  | 'color'
  | 'number'
  | 'boolean'
  | 'curve'
  | 'gradient'
  | 'enum';

export interface VfxModuleParamSchema {
  type: VfxModuleParamType;
  label: string;
  default: unknown;
  description?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
}

export interface VfxModuleDefinition {
  type: string;
  stage: VfxModuleStage;
  label: string;
  description: string;
  /** Closest UE Niagara equivalent module name for AI & migration reference */
  niagaraEquivalent?: string;
  params: Record<string, VfxModuleParamSchema>;
}

const initRegistry = new Map<string, VfxModuleDefinition>();
const updateRegistry = new Map<string, VfxModuleDefinition>();

export function registerVfxModule(def: VfxModuleDefinition): void {
  if (def.stage === 'init') {
    initRegistry.set(def.type, def);
  } else {
    updateRegistry.set(def.type, def);
  }
}

let builtinsRegistered = false;

export function ensureBuiltInVfxModulesRegistered(): void {
  if (builtinsRegistered) return;
  builtinsRegistered = true;

  // ==================== INIT MODULES ====================
  registerVfxModule({
    type: 'shapePoint',
    stage: 'init',
    label: 'Shape: Point',
    description: 'Spawns particles at a single point with optional offset.',
    niagaraEquivalent: 'ShapeLocation (Point)',
    params: {
      offset: { type: 'vec3', label: 'Offset', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'shapeSphere',
    stage: 'init',
    label: 'Shape: Sphere',
    description: 'Spawns particles inside or on the surface of a sphere.',
    niagaraEquivalent: 'ShapeLocation (Sphere)',
    params: {
      radius: { type: 'number', label: 'Radius', default: 0.5, min: 0, max: 50, step: 0.05 },
      surfaceOnly: { type: 'boolean', label: 'Surface Only', default: false },
      hemisphere: {
        type: 'enum',
        label: 'Hemisphere',
        default: 'none',
        options: ['none', 'x', '-x', 'y', '-y', 'z', '-z'],
      },
      nonUniformScale: { type: 'vec3', label: 'Non-Uniform Scale', default: [1, 1, 1] },
      offset: { type: 'vec3', label: 'Offset', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'shapeBox',
    stage: 'init',
    label: 'Shape: Box',
    description: 'Spawns particles uniformly inside a 3D box.',
    niagaraEquivalent: 'ShapeLocation (Box)',
    params: {
      size: { type: 'vec3', label: 'Size', default: [1, 1, 1] },
      offset: { type: 'vec3', label: 'Offset', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'shapeCone',
    stage: 'init',
    label: 'Shape: Cone',
    description: 'Spawns particles from a cone volume along +Y (or custom axis).',
    niagaraEquivalent: 'ShapeLocation (Cone)',
    params: {
      angleDeg: { type: 'number', label: 'Angle (deg)', default: 30, min: 0, max: 89, step: 1 },
      radius: { type: 'number', label: 'Base Radius', default: 0.15, min: 0, max: 50, step: 0.05 },
      height: { type: 'number', label: 'Height', default: 0.0, min: 0, max: 50, step: 0.05 },
      offset: { type: 'vec3', label: 'Offset', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'shapeRing',
    stage: 'init',
    label: 'Shape: Ring',
    description: 'Spawns particles along a horizontal XZ ring or disc.',
    niagaraEquivalent: 'ShapeLocation (Ring / Disc)',
    params: {
      radius: { type: 'number', label: 'Radius', default: 0.6, min: 0, max: 50, step: 0.05 },
      thickness: { type: 'number', label: 'Thickness', default: 0.05, min: 0, max: 20, step: 0.02 },
      offset: { type: 'vec3', label: 'Offset', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'shapeArc',
    stage: 'init',
    label: 'Shape: Slash Arc',
    description: 'Spawns particles along an XZ slash arc sector (ideal for anime sword slashes).',
    niagaraEquivalent: 'ShapeLocation (Ring Arc)',
    params: {
      radius: { type: 'number', label: 'Radius', default: 1.2, min: 0.05, max: 50, step: 0.05 },
      angleDeg: { type: 'number', label: 'Arc Span (deg)', default: 130, min: 5, max: 360, step: 5 },
      startAngleDeg: { type: 'number', label: 'Start Angle (deg)', default: -65, min: -360, max: 360, step: 5 },
      thickness: { type: 'number', label: 'Thickness', default: 0.12, min: 0, max: 10, step: 0.02 },
      offset: { type: 'vec3', label: 'Offset', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'velocityDirectional',
    stage: 'init',
    label: 'Velocity: Directional',
    description: 'Adds initial directional velocity with optional random cone spread.',
    niagaraEquivalent: 'AddVelocity (Linear / InCone)',
    params: {
      direction: { type: 'vec3', label: 'Direction', default: [0, 1, 0] },
      speed: { type: 'scalar', label: 'Speed', default: { range: [2, 5] } },
      spreadDeg: { type: 'number', label: 'Spread (deg)', default: 18, min: 0, max: 180, step: 1 },
    },
  });

  registerVfxModule({
    type: 'velocityBox',
    stage: 'init',
    label: 'Velocity: Random Box',
    description: 'Independent random velocity per axis between min and max (Niagara RandomRangeVector). Endpoints may be unordered.',
    niagaraEquivalent: 'AddVelocity + RandomRangeVector',
    params: {
      min: { type: 'vec3', label: 'Minimum', default: [-1, -1, -1] },
      max: { type: 'vec3', label: 'Maximum', default: [1, 1, 1] },
    },
  });

  registerVfxModule({
    type: 'velocityRadial',
    stage: 'init',
    label: 'Velocity: Radial',
    description: 'Propels particles outward from emitter center (or custom origin).',
    niagaraEquivalent: 'AddVelocity (FromPoint)',
    params: {
      speed: { type: 'scalar', label: 'Speed', default: { range: [2.5, 6.0] } },
      upwardBias: { type: 'number', label: 'Upward Bias', default: 0.25, min: -5, max: 5, step: 0.05 },
      origin: { type: 'vec3', label: 'Origin', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'lifetime',
    stage: 'init',
    label: 'Initialize Lifetime',
    description: 'Sets initial particle lifetime in seconds.',
    niagaraEquivalent: 'InitializeParticle (Lifetime)',
    params: {
      value: { type: 'scalar', label: 'Lifetime (s)', default: { range: [0.35, 0.75] } },
    },
  });

  registerVfxModule({
    type: 'size',
    stage: 'init',
    label: 'Initialize Size',
    description: 'Sets initial uniform particle size in meters.',
    niagaraEquivalent: 'InitializeParticle (SpriteSize / MeshScale)',
    params: {
      value: { type: 'scalar', label: 'Size (m)', default: { range: [0.08, 0.18] } },
    },
  });

  registerVfxModule({
    type: 'rotation',
    stage: 'init',
    label: 'Initialize Rotation',
    description: 'Sets initial roll angle and angular velocity (degrees).',
    niagaraEquivalent: 'InitializeParticle (SpriteRotation)',
    params: {
      angleDeg: { type: 'scalar', label: 'Angle (deg)', default: { range: [0, 360] } },
      angularVelDeg: { type: 'scalar', label: 'Angular Vel (deg/s)', default: 0 },
    },
  });

  registerVfxModule({
    type: 'uvFlip',
    stage: 'init',
    label: 'Random UV Flip',
    description: 'Randomly mirrors sprite U and/or V per particle (stored in CustomData2.zw).',
    niagaraEquivalent: 'InitializeParticle (Sprite UV Mode: Random X / Y)',
    params: {
      randomU: { type: 'boolean', label: 'Random Flip U', default: true },
      randomV: { type: 'boolean', label: 'Random Flip V', default: true },
    },
  });

  registerVfxModule({
    type: 'orientation3D',
    stage: 'init',
    label: 'Initialize 3D Orientation',
    description: 'Sets initial 3D mesh particle orientation (uniform random sphere or fixed Euler degrees).',
    niagaraEquivalent: 'OrientMeshToVector / InitializeMeshOrientation',
    params: {
      mode: { type: 'enum', label: 'Mode', default: 'randomSphere', options: ['randomSphere', 'euler'] },
      eulerDeg: { type: 'vec3', label: 'Euler (deg)', default: [0, 0, 0] },
    },
  });

  registerVfxModule({
    type: 'color',
    stage: 'init',
    label: 'Initialize Color',
    description: 'Sets initial particle color tint and HDR intensity.',
    niagaraEquivalent: 'InitializeParticle (Color)',
    params: {
      value: { type: 'color', label: 'Color', default: '#ffffff' },
      hdr: { type: 'scalar', label: 'HDR Multiplier', default: 1.0 },
    },
  });

  registerVfxModule({
    type: 'customData1',
    stage: 'init',
    label: 'Initialize CustomData 1',
    description: 'Sets initial per-particle vec4 CustomData1 (maps to UE Dynamic Material Parameters 0..3).',
    niagaraEquivalent: 'DynamicMaterialParameters (Index 0)',
    params: {
      x: { type: 'scalar', label: 'X (Dissolve)', default: 0 },
      y: { type: 'scalar', label: 'Y (UV Shift U)', default: 0 },
      z: { type: 'scalar', label: 'Z (UV Shift V)', default: 0 },
      w: { type: 'scalar', label: 'W (HDR / Extra)', default: 1 },
    },
  });

  registerVfxModule({
    type: 'customData2',
    stage: 'init',
    label: 'Initialize CustomData 2',
    description: 'Sets initial per-particle vec4 CustomData2.',
    niagaraEquivalent: 'DynamicMaterialParameters (Index 1)',
    params: {
      x: { type: 'scalar', label: 'X', default: 0 },
      y: { type: 'scalar', label: 'Y', default: 0 },
      z: { type: 'scalar', label: 'Z', default: 0 },
      w: { type: 'scalar', label: 'W', default: 0 },
    },
  });

  // ==================== UPDATE MODULES ====================
  registerVfxModule({
    type: 'gravity',
    stage: 'update',
    label: 'Gravity Force',
    description: 'Applies constant linear acceleration (m/s^2).',
    niagaraEquivalent: 'GravityForce',
    params: {
      value: { type: 'vec3', label: 'Acceleration', default: [0, -9.8, 0] },
    },
  });

  registerVfxModule({
    type: 'drag',
    stage: 'update',
    label: 'Aerodynamic Drag',
    description: 'Applies exponential velocity damping.',
    niagaraEquivalent: 'Drag',
    params: {
      coefficient: { type: 'number', label: 'Drag Coeff', default: 2.0, min: 0, max: 30, step: 0.1 },
    },
  });

  registerVfxModule({
    type: 'curlNoise',
    stage: 'update',
    label: 'Curl Noise Force',
    description: 'Applies smooth divergence-free turbulent acceleration.',
    niagaraEquivalent: 'CurlNoiseForce',
    params: {
      strength: { type: 'number', label: 'Strength', default: 1.5, min: 0, max: 40, step: 0.1 },
      frequency: { type: 'number', label: 'Frequency', default: 2.0, min: 0.05, max: 20, step: 0.1 },
      scrollSpeed: { type: 'number', label: 'Scroll Speed', default: 0.8, min: 0, max: 10, step: 0.1 },
    },
  });

  registerVfxModule({
    type: 'vortex',
    stage: 'update',
    label: 'Vortex Force',
    description: 'Swirls particles around an axis with optional 3D pull, Keplerian falloff, and core sink radius.',
    niagaraEquivalent: 'VortexForce',
    params: {
      strength: { type: 'number', label: 'Swirl Strength', default: 4.0, min: -40, max: 40, step: 0.2 },
      pull: { type: 'number', label: 'Radial Pull', default: 0.5, min: -20, max: 20, step: 0.1 },
      axis: { type: 'vec3', label: 'Axis', default: [0, 1, 0] },
      pull3d: { type: 'boolean', label: '3D Pull', default: false },
      radiusFalloff: { type: 'number', label: 'Radius Falloff', default: 0, min: 0, max: 10, step: 0.1 },
      killRadius: { type: 'number', label: 'Kill Radius', default: 0, min: 0, max: 5, step: 0.02 },
    },
  });

  registerVfxModule({
    type: 'scaleVelocity',
    stage: 'update',
    label: 'Scale Initial Velocity',
    description: 'Sets velocity to the spawn-time velocity times a normalized-age curve. Does not compound frame to frame (Niagara ScaleVelocity).',
    niagaraEquivalent: 'ScaleVelocity',
    params: {
      curve: { type: 'curve', label: 'Scale Curve', default: [[0, 1], [1, 0.2]] },
    },
  });

  registerVfxModule({
    type: 'sizeOverLife',
    stage: 'update',
    label: 'Scale Size Over Life',
    description: 'Multiplies particle initial size by a normalized lifetime curve [0..1].',
    niagaraEquivalent: 'ScaleSpriteSize / ScaleMeshSize',
    params: {
      curve: { type: 'curve', label: 'Scale Curve', default: [[0, 1], [1, 0]] },
    },
  });

  registerVfxModule({
    type: 'colorOverLife',
    stage: 'update',
    label: 'Color Over Life',
    description: 'Modulates particle RGB, Alpha, and HDR over normalized lifetime [0..1].',
    niagaraEquivalent: 'ScaleColor',
    params: {
      gradient: {
        type: 'gradient',
        label: 'Gradient',
        default: [
          [0, '#ffffff', 1, 1.5],
          [0.7, '#ff8a3d', 0.9, 1.2],
          [1, '#4a0800', 0, 0.5],
        ],
      },
    },
  });

  registerVfxModule({
    type: 'rotationOverLife',
    stage: 'update',
    label: 'Rotation Rate Over Life',
    description: 'Adds continuous or curve-driven spin speed (deg/s) over particle life around a local axis.',
    niagaraEquivalent: 'UpdateSpriteRotation / UpdateMeshOrientation',
    params: {
      angularVelDeg: { type: 'scalar', label: 'Spin (deg/s)', default: 120, min: -1440, max: 1440, step: 5 },
      axis: { type: 'vec3', label: 'Local Axis (Mesh)', default: [0, 1, 0] },
    },
  });

  registerVfxModule({
    type: 'subUvOverLife',
    stage: 'update',
    label: 'Sub-UV Animation',
    description: 'Drives flipbook frame index over normalized particle age [0..1].',
    niagaraEquivalent: 'SubUVAnimation',
    params: {
      startFrame: { type: 'number', label: 'Start Frame', default: 0, min: 0, max: 256, step: 1 },
      endFrame: { type: 'number', label: 'End Frame', default: 15, min: 0, max: 256, step: 1 },
    },
  });

  registerVfxModule({
    type: 'customDataOverLife',
    stage: 'update',
    label: 'CustomData Over Life',
    description: 'Animates a CustomData1/2 channel over normalized particle age (e.g. per-particle dissolve).',
    niagaraEquivalent: 'DynamicMaterialParameters (Curve)',
    params: {
      slot: { type: 'enum', label: 'Slot', default: 'custom1.x', options: ['custom1.x', 'custom1.y', 'custom1.z', 'custom1.w', 'custom2.x', 'custom2.y', 'custom2.z', 'custom2.w'] },
      curve: { type: 'curve', label: 'Curve', default: [[0, 0], [0.5, 0.2], [1, 1]] },
    },
  });
}

export function listVfxModules(stage?: VfxModuleStage): VfxModuleDefinition[] {
  ensureBuiltInVfxModulesRegistered();
  if (stage === 'init') return Array.from(initRegistry.values());
  if (stage === 'update') return Array.from(updateRegistry.values());
  return [...initRegistry.values(), ...updateRegistry.values()];
}

export function getVfxModuleDef(
  stage: VfxModuleStage,
  type: string,
): VfxModuleDefinition | undefined {
  ensureBuiltInVfxModulesRegistered();
  return stage === 'init' ? initRegistry.get(type) : updateRegistry.get(type);
}

export function getKnownVfxModuleSets(): {
  initTypes: ReadonlySet<string>;
  updateTypes: ReadonlySet<string>;
} {
  ensureBuiltInVfxModulesRegistered();
  return {
    initTypes: new Set(initRegistry.keys()),
    updateTypes: new Set(updateRegistry.keys()),
  };
}

export function serializeVfxModuleRegistry(): {
  init: VfxModuleDefinition[];
  update: VfxModuleDefinition[];
} {
  ensureBuiltInVfxModulesRegistered();
  return {
    init: Array.from(initRegistry.values()),
    update: Array.from(updateRegistry.values()),
  };
}
