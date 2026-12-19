import {
  COLLISION_CHANNEL_OPTIONS,
  COLLISION_PRESET_OPTIONS,
  type CollisionChannel,
  type CollisionPreset,
} from './SceneTypes';
import {
  PropSchemaMap,
  SerializedPropMeta,
  buildDefaultProps,
  prop,
  serializePropSchema,
} from './PropSchema';

export type ComponentCategory =
  | 'Rendering'
  | 'Physics'
  | 'Character'
  | 'Animation'
  | 'Camera'
  | 'Lighting'
  | 'VFX'
  | 'Scripting';

export interface ComponentDefinition<
  S extends PropSchemaMap = PropSchemaMap,
> {
  type: string;
  label: string;
  category: ComponentCategory;
  description: string;
  allowMultiple?: boolean;
  props: S;
}

export interface SerializedComponentSchema {
  type: string;
  label: string;
  category: ComponentCategory;
  description: string;
  allowMultiple: boolean;
  props: Record<string, SerializedPropMeta>;
}

const registry = new Map<string, ComponentDefinition>();

export function defineComponent<S extends PropSchemaMap>(
  def: ComponentDefinition<S>,
): ComponentDefinition<S> {
  registry.set(def.type, def as unknown as ComponentDefinition);
  return def;
}

export function getComponentDef(type: string): ComponentDefinition | undefined {
  ensureBuiltInComponentsRegistered();
  return registry.get(type);
}

export function listComponentDefs(): ComponentDefinition[] {
  ensureBuiltInComponentsRegistered();
  return Array.from(registry.values());
}

export function getDefaultComponentProps(
  type: string,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  const def = getComponentDef(type);
  if (!def) return overrides ? { ...overrides } : {};
  return buildDefaultProps(def.props, overrides);
}

export function serializeComponentRegistry(): SerializedComponentSchema[] {
  ensureBuiltInComponentsRegistered();
  return Array.from(registry.values()).map((def) => ({
    type: def.type,
    label: def.label,
    category: def.category,
    description: def.description,
    allowMultiple: Boolean(def.allowMultiple),
    props: serializePropSchema(def.props),
  }));
}

export const SPRING_ARM_DEFAULTS = {
  distance: 20,
  minDistance: 16,
  maxDistance: 24,
} as const;

export interface SpringArmDistanceRangeInfo {
  distance: number;
  minDistance: number;
  maxDistance: number;
  effectiveMin: number;
  effectiveMax: number;
  effectiveDistance: number;
  isInverted: boolean;
  isClamped: boolean;
}

export function inspectSpringArmDistanceRange(
  props: Record<string, unknown> | undefined,
): SpringArmDistanceRangeInfo {
  const readPositive = (key: keyof typeof SPRING_ARM_DEFAULTS): number => {
    const raw = props?.[key];
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? raw
      : SPRING_ARM_DEFAULTS[key];
  };
  const distance = readPositive('distance');
  const minDistance = readPositive('minDistance');
  const maxDistance = readPositive('maxDistance');
  const isInverted = minDistance > maxDistance;
  const effectiveMin = isInverted ? maxDistance : minDistance;
  const effectiveMax = isInverted ? minDistance : maxDistance;
  const effectiveDistance = Math.min(Math.max(distance, effectiveMin), effectiveMax);
  const isClamped = Math.abs(effectiveDistance - distance) > 1e-4;
  return {
    distance,
    minDistance,
    maxDistance,
    effectiveMin,
    effectiveMax,
    effectiveDistance,
    isInverted,
    isClamped,
  };
}

/**
 * Keeps `minDistance <= distance <= maxDistance` when editing any of the three
 * `springArmCamera` distance props so edits are never silently clamped away at runtime.
 */
export function computeSpringArmDistanceUpdates(
  currentProps: Record<string, unknown> | undefined,
  propKey: string,
  nextValue: unknown,
): Partial<Record<'distance' | 'minDistance' | 'maxDistance', number>> {
  if (
    (propKey !== 'distance' && propKey !== 'minDistance' && propKey !== 'maxDistance') ||
    typeof nextValue !== 'number' ||
    !Number.isFinite(nextValue) ||
    nextValue <= 0
  ) {
    return {};
  }
  const { distance, minDistance, maxDistance, effectiveMin, effectiveMax } =
    inspectSpringArmDistanceRange(currentProps);
  const updates: Partial<Record<'distance' | 'minDistance' | 'maxDistance', number>> = {};

  if (propKey === 'distance') {
    const nextMin = Math.min(effectiveMin, nextValue);
    const nextMax = Math.max(effectiveMax, nextValue);
    if (nextMin !== minDistance) updates.minDistance = nextMin;
    if (nextMax !== maxDistance) updates.maxDistance = nextMax;
  } else if (propKey === 'minDistance') {
    if (nextValue > maxDistance) updates.maxDistance = nextValue;
    if (nextValue > distance) updates.distance = nextValue;
  } else {
    if (nextValue < minDistance) updates.minDistance = nextValue;
    if (nextValue < distance) updates.distance = nextValue;
  }

  return updates;
}

let builtInsRegistered = false;

export function ensureBuiltInComponentsRegistered(): void {
  if (builtInsRegistered) return;
  builtInsRegistered = true;

  defineComponent({
    type: 'primitiveMesh',
    label: 'Primitive Mesh',
    category: 'Rendering',
    description:
      'Procedural geometric mesh (box, plane, cylinder, sphere, metric grid floor).',
    props: {
      shape: prop.enum(
        'box',
        [
          { value: 'box', label: 'Box' },
          { value: 'plane', label: 'Plane' },
          { value: 'cylinder', label: 'Cylinder' },
          { value: 'sphere', label: 'Sphere' },
          { value: 'capsule', label: 'Capsule' },
          { value: 'metricGrid', label: 'Metric Grid Floor' },
        ],
        { label: 'Shape' },
      ),
      size: prop.vec3([1, 1, 1], { label: 'Size', step: 0.1, unit: 'm' }),
      radius: prop.number(0.5, {
        label: 'Radius',
        min: 0.02,
        max: 50,
        step: 0.05,
        unit: 'm',
      }),
      height: prop.number(1.0, {
        label: 'Height',
        min: 0.02,
        max: 100,
        step: 0.05,
        unit: 'm',
      }),
      color: prop.color('#9aa3b0', { label: 'Color' }),
      roughness: prop.number(0.6, {
        label: 'Roughness',
        min: 0,
        max: 1,
        step: 0.02,
      }),
      metalness: prop.number(0.06, {
        label: 'Metalness',
        min: 0,
        max: 1,
        step: 0.02,
      }),
      castShadow: prop.boolean(true, { label: 'Cast Shadow' }),
      receiveShadow: prop.boolean(true, { label: 'Receive Shadow' }),
      edgeLines: prop.boolean(true, { label: 'Metric Edge Lines' }),
      gridDivisions: prop.number(60, {
        label: 'Grid Divisions',
        min: 2,
        max: 200,
        step: 1,
      }),
      majorDivisions: prop.number(12, {
        label: 'Major Divisions',
        min: 1,
        max: 100,
        step: 1,
      }),
    },
  });

  defineComponent({
    type: 'modelMesh',
    label: 'Model Mesh',
    category: 'Rendering',
    description: 'Loads a .glb/.gltf model asset (static or skinned mesh).',
    props: {
      asset: prop.asset('model', { label: 'Model Asset' }),
      materialOverrides: prop.array(prop.struct({ slot: prop.string(''), material: prop.asset('material') }), { label: 'Materials' }),
      overlayMaterial: prop.asset('material', { label: 'Overlay Material', description: 'Draw an additional material on this component only. None disables the second draw.' }),
      overlayExcludedSlots: prop.array(prop.string(''), { label: 'Excluded Overlay Slots' }),
      castShadow: prop.boolean(true, { label: 'Cast Shadow' }),
      receiveShadow: prop.boolean(true, { label: 'Receive Shadow' }),
      visible: prop.boolean(true, { label: 'Visible' }),
    },
  });

  defineComponent({
    type: 'rigidBody',
    label: 'Rigid Body',
    category: 'Physics',
    description: 'Rapier physics body controlling entity motion in Play Mode.',
    props: {
      bodyType: prop.enum(
        'fixed',
        [
          { value: 'fixed', label: 'Fixed (Static)' },
          { value: 'dynamic', label: 'Dynamic' },
          { value: 'kinematic', label: 'Kinematic Position' },
        ],
        { label: 'Body Type' },
      ),
      mass: prop.number(1.0, {
        label: 'Mass',
        min: 0.01,
        max: 10000,
        step: 0.1,
        unit: 'kg',
      }),
      linearDamping: prop.number(0.05, {
        label: 'Linear Damping',
        min: 0,
        max: 20,
        step: 0.05,
      }),
      angularDamping: prop.number(0.1, {
        label: 'Angular Damping',
        min: 0,
        max: 20,
        step: 0.05,
      }),
      gravityScale: prop.number(1.0, {
        label: 'Gravity Scale',
        min: -5,
        max: 10,
        step: 0.1,
      }),
      kinematicGravity: prop.boolean(false, {
        label: 'Kinematic Gravity',
        description:
          'Lightweight vertical gravity and ground landing for kinematic bodies without full CharacterController physics.',
      }),
      lockRotations: prop.boolean(false, { label: 'Lock Rotations' }),
    },
  });

  defineComponent({
    type: 'collider',
    label: 'Collider',
    category: 'Physics',
    description: 'Rapier collision volume or sensor trigger zone.',
    props: {
      shape: prop.enum(
        'box',
        [
          { value: 'box', label: 'Box' },
          { value: 'sphere', label: 'Sphere' },
          { value: 'capsule', label: 'Capsule' },
          { value: 'cylinder', label: 'Cylinder' },
        ],
        { label: 'Shape' },
      ),
      size: prop.vec3([1, 1, 1], { label: 'Size', step: 0.1, unit: 'm' }),
      radius: prop.number(0.5, {
        label: 'Radius',
        min: 0.02,
        max: 50,
        step: 0.05,
        unit: 'm',
      }),
      height: prop.number(1.0, {
        label: 'Height',
        min: 0.02,
        max: 100,
        step: 0.05,
        unit: 'm',
      }),
      offset: prop.vec3([0, 0, 0], { label: 'Offset', step: 0.05, unit: 'm' }),
      friction: prop.number(0.8, {
        label: 'Friction',
        min: 0,
        max: 2,
        step: 0.05,
      }),
      restitution: prop.number(0.0, {
        label: 'Restitution',
        min: 0,
        max: 1,
        step: 0.05,
      }),
      isTrigger: prop.boolean(false, { label: 'Is Trigger (Sensor)' }),
      collisionPreset: prop.enum<CollisionPreset>('auto', COLLISION_PRESET_OPTIONS, {
        label: 'Collision Preset',
        description:
          'Semantic collision channel & interaction mask preset. "auto" derives from mobility/bodyType/isTrigger.',
      }),
      collisionChannel: prop.enum<CollisionChannel>('worldDynamic', COLLISION_CHANNEL_OPTIONS, {
        label: 'Collision Channel',
        description: 'Own collision channel (used only when Collision Preset is "custom").',
      }),
      collisionMask: prop.array(
        prop.enum<CollisionChannel>('worldStatic', COLLISION_CHANNEL_OPTIONS),
        {
          label: 'Collides With',
          description:
            'Interacted collision channels (used only when Collision Preset is "custom").',
          default: ['worldStatic', 'worldDynamic', 'pawn', 'physicsBody', 'projectile', 'trigger'],
        },
      ),
    },
  });

  defineComponent({
    type: 'windZone',
    label: 'Wind Zone',
    category: 'Physics',
    description:
      'Directional wind field along local +Z with gusts and turbulence acting on character cloth.',
    props: {
      strength: prop.number(6.0, {
        label: 'Strength',
        min: 0,
        max: 40,
        step: 0.5,
        unit: 'm/s²',
      }),
      turbulence: prop.number(3.0, {
        label: 'Turbulence',
        min: 0,
        max: 30,
        step: 0.5,
        unit: 'm/s²',
      }),
      turbulenceFrequency: prop.number(1.6, {
        label: 'Gust Frequency',
        min: 0.1,
        max: 10,
        step: 0.1,
        unit: 'Hz',
      }),
    },
  });

  defineComponent({
    type: 'characterController',
    label: 'Character Controller',
    category: 'Character',
    description:
      'Kinematic capsule controller with stair step-up, slope grounding, and root motion support.',
    props: {
      playerControlled: prop.boolean(true, { label: 'Player Controlled' }),
      capsuleRadius: prop.number(0.32, {
        label: 'Capsule Radius',
        min: 0.1,
        max: 2,
        step: 0.02,
        unit: 'm',
      }),
      capsuleHalfHeight: prop.number(0.58, {
        label: 'Capsule Half Height',
        min: 0.1,
        max: 2,
        step: 0.02,
        unit: 'm',
      }),
      walkSpeed: prop.number(2.0, {
        label: 'Walk Speed',
        min: 0.2,
        max: 20,
        step: 0.1,
        unit: 'm/s',
      }),
      runSpeed: prop.number(5.0, {
        label: 'Run Speed',
        min: 0.5,
        max: 25,
        step: 0.1,
        unit: 'm/s',
      }),
      sprintSpeed: prop.number(7.0, {
        label: 'Sprint Speed',
        min: 1.0,
        max: 30,
        step: 0.1,
        unit: 'm/s',
      }),
      jumpSpeed: prop.number(6.8, {
        label: 'Jump Velocity',
        min: 0,
        max: 25,
        step: 0.2,
        unit: 'm/s',
      }),
      acceleration: prop.number(20.0, {
        label: 'Acceleration',
        min: 0,
        max: 100,
        step: 0.5,
        unit: 'm/s²',
      }),
      deceleration: prop.number(20.0, {
        label: 'Deceleration',
        min: 0,
        max: 100,
        step: 0.5,
        unit: 'm/s²',
      }),
      groundFriction: prop.number(8.0, {
        label: 'Ground Friction',
        min: 0,
        max: 30,
        step: 0.5,
      }),
      brakingFriction: prop.number(2.0, {
        label: 'Braking Friction',
        min: 0,
        max: 30,
        step: 0.2,
      }),
      turnRateDeg: prop.number(640, {
        label: 'Turn Rate',
        min: 0,
        max: 1800,
        step: 10,
        unit: 'deg/s',
      }),
    },
  });

  defineComponent({
    type: 'animPipeline',
    label: 'Animation Pipeline',
    category: 'Animation',
    description:
      'Programmable two-phase animation pipeline with Motion Matching, Foot Locking, and Ground Foot IK.',
    props: {
      blueprintAsset: prop.asset('anim_blueprint', {
        label: 'Anim Blueprint',
        default: 'motion/ABP_GASP_Locomotion.dabp.json',
      }),
      motionAsset: prop.asset(['motion_chooser', 'motion_db'], {
        label: 'Motion Source',
        default: 'motion/gasp_dense/CHT_GASP_Dense.dchooser.json',
      }),
      animMode: prop.enum(
        'motion_matching',
        [
          { value: 'motion_matching', label: 'Motion Matching' },
          { value: 'state_machine', label: 'State Machine (ABP)' },
          { value: 'locomotion', label: 'BlendSpace' },
          { value: 'manual_clip', label: 'Manual Clip' },
        ],
        { label: 'Graph Mode' },
      ),
      extractRootMotion: prop.boolean(true, { label: 'Extract Root Motion' }),
      enableFootIK: prop.boolean(true, { label: 'Enable Foot IK' }),
      enableFootLock: prop.boolean(true, { label: 'Enable Foot Lock' }),
      rotationMode: prop.enum(
        'orient_to_movement',
        [
          { value: 'orient_to_movement', label: 'Orient to Movement' },
          { value: 'strafe', label: 'Strafe (Target Lock)' },
        ],
        { label: 'Rotation Mode' },
      ),
    },
  });

  defineComponent({
    type: 'springArmCamera',
    label: 'Spring Arm Camera',
    category: 'Camera',
    description:
      'Play-mode camera that follows the character at a fixed pitch. The mouse wheel dollies between Min Distance and Max Distance.',
    props: {
      targetEntity: prop.entity({ label: 'Follow Target' }),
      distance: prop.number(20, {
        label: 'Arm Distance',
        description:
          'Initial play-mode camera distance. Kept within [Min Distance, Max Distance]; editing outside expands the range.',
        min: 0.5,
        max: 80,
        step: 0.1,
        unit: 'm',
      }),
      minDistance: prop.number(16, {
        label: 'Min Distance',
        min: 0.5,
        max: 80,
        step: 0.1,
        unit: 'm',
      }),
      maxDistance: prop.number(24, {
        label: 'Max Distance',
        min: 0.5,
        max: 80,
        step: 0.1,
        unit: 'm',
      }),
      pitchDeg: prop.number(45, {
        label: 'Pitch',
        description: 'Fixed look-down angle. Dragging the mouse does not change it.',
        min: 5,
        max: 80,
        step: 1,
        unit: 'deg',
      }),
      heightOffset: prop.number(1.35, {
        label: 'Height Offset',
        description: 'Vertical offset above the followed character root for the camera pivot.',
        min: -2,
        max: 5,
        step: 0.05,
        unit: 'm',
      }),
      fov: prop.number(40, {
        label: 'FOV',
        min: 20,
        max: 110,
        step: 1,
        unit: 'deg',
      }),
      isMainCamera: prop.boolean(true, { label: 'Main Camera' }),
    },
  });

  defineComponent({
    type: 'camera',
    label: 'Camera',
    category: 'Camera',
    description: 'Fixed or script-driven perspective camera.',
    props: {
      fov: prop.number(50, {
        label: 'FOV',
        min: 15,
        max: 120,
        step: 1,
        unit: 'deg',
      }),
      near: prop.number(0.1, { label: 'Near Clip', min: 0.01, max: 10, step: 0.05 }),
      far: prop.number(250, { label: 'Far Clip', min: 10, max: 5000, step: 10 }),
      isMainCamera: prop.boolean(false, { label: 'Main Camera' }),
    },
  });

  defineComponent({
    type: 'light',
    label: 'Light',
    category: 'Lighting',
    description: 'Directional, point, spot, or hemisphere light source.',
    props: {
      lightType: prop.enum(
        'directional',
        [
          { value: 'directional', label: 'Directional' },
          { value: 'point', label: 'Point' },
          { value: 'spot', label: 'Spot' },
          { value: 'hemisphere', label: 'Hemisphere' },
        ],
        { label: 'Type' },
      ),
      color: prop.color('#fff6e8', { label: 'Color' }),
      groundColor: prop.color('#5a6475', { label: 'Ground Color' }),
      intensity: prop.number(2.0, {
        label: 'Intensity',
        min: 0,
        max: 30,
        step: 0.1,
      }),
      distance: prop.number(20, {
        label: 'Range',
        min: 0,
        max: 200,
        step: 0.5,
        unit: 'm',
      }),
      angleDeg: prop.number(40, {
        label: 'Spot Angle',
        min: 5,
        max: 89,
        step: 1,
        unit: 'deg',
      }),
      penumbra: prop.number(0.35, {
        label: 'Penumbra',
        min: 0,
        max: 1,
        step: 0.05,
      }),
      castShadow: prop.boolean(true, { label: 'Cast Shadow' }),
      shadowRange: prop.number(26, {
        label: 'Shadow Range',
        min: 4,
        max: 100,
        step: 1,
        unit: 'm',
      }),
    },
  });

  defineComponent({
    type: 'lightningVfx',
    label: 'Lightning VFX',
    category: 'VFX',
    description: 'Procedural electric arc showcase and combat VFX emitter.',
    props: {
      enabled: prop.boolean(true, { label: 'Enabled' }),
      intensity: prop.number(1.0, {
        label: 'Intensity',
        min: 0,
        max: 4,
        step: 0.05,
      }),
      fogDensity: prop.number(0.017, {
        label: 'Glow Fog Density',
        min: 0,
        max: 0.1,
        step: 0.002,
      }),
      preset: prop.enum(
        'dojo_showcase',
        [
          { value: 'dojo_showcase', label: 'Dojo Pylon Showcase' },
          { value: 'emitter_only', label: 'Emitter Only' },
          { value: 'sharp_bolt', label: 'Sharp Bolt' },
        ],
        { label: 'Preset' },
      ),
      sharpSpeed: prop.number(1.5, { label: 'Sharp Bolt · Speed', min: 0.1, max: 3, step: 0.1 }),
      start: prop.vec3([-1.8, 2.1, 0], { label: 'Sharp Bolt · Start', step: 0.05, unit: 'm' }),
      end: prop.vec3([1.8, 0.45, 0], { label: 'Sharp Bolt · End', step: 0.05, unit: 'm' }),
    },
  });

  defineComponent({
    type: 'vfxPlayer',
    label: 'VFX Player',
    category: 'VFX',
    description:
      'Plays a declarative anime-stylized VFX system asset (*.dvfx.json) attached to this entity.',
    allowMultiple: true,
    props: {
      vfx: prop.asset('vfx', { label: 'VFX Asset' }),
      autoPlay: prop.boolean(true, { label: 'Auto Play' }),
      previewInEdit: prop.boolean(true, { label: 'Preview in Edit Mode' }),
      loop: prop.boolean(true, { label: 'Loop Override' }),
      playbackSpeed: prop.number(1.0, {
        label: 'Playback Speed',
        min: 0,
        max: 5,
        step: 0.05,
      }),
      scale: prop.number(1.0, {
        label: 'Scale',
        min: 0.05,
        max: 20,
        step: 0.05,
      }),
      intensity: prop.number(1.0, {
        label: 'HDR Intensity',
        min: 0,
        max: 5,
        step: 0.05,
      }),
      seed: prop.number(1337, {
        label: 'Random Seed',
        min: 0,
        max: 999999,
        step: 1,
      }),
      accentColor: prop.string('', {
        label: 'Accent Color Override',
        placeholder: '#ff5a1f (leave empty for asset default)',
      }),
    },
  });

  defineComponent({
    type: 'script',
    label: 'Script',
    category: 'Scripting',
    description:
      'Attaches a TypeScript gameplay script (.ts) defined via defineScript().',
    allowMultiple: true,
    props: {
      script: prop.asset('script', { label: 'Script Asset' }),
    },
  });

  defineComponent({
    type: 'boneAttach',
    label: 'Bone Attach',
    category: 'Animation',
    description:
      'Attaches this child entity to a named skeleton bone on its parent entity in Edit and Play modes.',
    props: {
      boneName: prop.string('weapon_r', { label: 'Bone Name' }),
      offset: prop.vec3([0, 0, 0], { label: 'Local Offset (m)', step: 0.01, unit: 'm' }),
      rotationDeg: prop.vec3([0, 0, 0], { label: 'Local Rotation', step: 1, unit: '°' }),
    },
  });
}

ensureBuiltInComponentsRegistered();
