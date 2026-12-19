import { defineScript, prop, type ScriptVec3 } from 'dojo/script';
import type { ElementName } from './ElementalSurfaceTypes';
import {
  clearElementalSurface,
  paintElementalCapsule,
  paintElementalCircle,
  paintElementalCone,
} from './ElementalSurfaceManager';

type BrushShape = 'circle' | 'capsule' | 'cone' | 'clear';

const BRUSH_SHAPES: readonly BrushShape[] = ['circle', 'capsule', 'cone', 'clear'];

const ELEMENT_BINDINGS: ReadonlyArray<readonly [string, ElementName]> = [
  ['Digit1', 'fire'],
  ['Digit2', 'ice'],
  ['Digit3', 'electric'],
  ['Digit4', 'poison'],
];

const ELEMENT_LABELS: Record<ElementName, string> = {
  fire: 'Fire',
  ice: 'Ice',
  electric: 'Electric',
  poison: 'Poison',
};

const SHAPE_LABELS: Record<BrushShape, string> = {
  circle: 'Circle',
  capsule: 'Capsule Stroke (Hold G)',
  cone: 'Cone (Player -> Aim)',
  clear: 'Clear Eraser',
};

export default defineScript({
  displayName: 'Elemental Surface Test Brush',
  description:
    'PIE interactive test brush for painting/clearing elemental surfaces: [1-4] element, [5] shape cycle, [G] paint at cursor aim.',

  props: {
    enabled: prop.boolean(true, {
      label: 'Enabled',
    }),
    circleRadius: prop.number(1.6, {
      min: 0.3,
      max: 12,
      step: 0.1,
      unit: 'm',
      label: 'Circle / Clear Radius',
    }),
    capsuleRadius: prop.number(0.7, {
      min: 0.2,
      max: 6,
      step: 0.05,
      unit: 'm',
      label: 'Capsule Stroke Radius',
    }),
    coneLength: prop.number(4.2, {
      min: 0.5,
      max: 20,
      step: 0.1,
      unit: 'm',
      label: 'Cone Length',
    }),
    coneAngleDeg: prop.number(55, {
      min: 10,
      max: 170,
      step: 5,
      unit: '°',
      label: 'Cone Angle',
    }),
  },

  state: () => ({
    element: 'fire' as ElementName,
    shapeIndex: 0,
    isStroking: false,
    lastStrokePos: null as ScriptVec3 | null,
  }),

  onStart({ props, state, log }) {
    state.element = 'fire';
    state.shapeIndex = 0;
    state.isStroking = false;
    state.lastStrokePos = null;

    if (props.enabled) {
      log.info(
        '[ElementalBrush] Active: [1]Fire [2]Ice [3]Electric [4]Poison | [5]Shape (circle/capsule/cone/clear) | [G]Paint at aim',
      );
    }
  },

  onFixedUpdate({ entity, world, input, props, state, log }) {
    if (!props.enabled) {
      state.isStroking = false;
      state.lastStrokePos = null;
      return;
    }

    for (let i = 0; i < ELEMENT_BINDINGS.length; i++) {
      const [key, elem] = ELEMENT_BINDINGS[i];
      if (input.wasKeyPressed(key) && state.element !== elem) {
        state.element = elem;
        const shape = BRUSH_SHAPES[state.shapeIndex];
        log.info(
          `[ElementalBrush] Element -> ${ELEMENT_LABELS[elem]} (Shape: ${SHAPE_LABELS[shape]})`,
        );
      }
    }

    if (input.wasKeyPressed('Digit5')) {
      state.shapeIndex = (state.shapeIndex + 1) % BRUSH_SHAPES.length;
      state.isStroking = false;
      state.lastStrokePos = null;
      const shape = BRUSH_SHAPES[state.shapeIndex];
      log.info(
        `[ElementalBrush] Shape -> ${SHAPE_LABELS[shape]} (Element: ${ELEMENT_LABELS[state.element]})`,
      );
    }

    const shape = BRUSH_SHAPES[state.shapeIndex];
    const aim = input.getAimWorldPosition();

    if (shape === 'capsule') {
      if (input.isKeyDown('KeyG') && aim) {
        if (!state.isStroking || !state.lastStrokePos) {
          paintElementalCircle(world, state.element, aim, props.capsuleRadius);
          state.isStroking = true;
          state.lastStrokePos = { x: aim.x, y: aim.y, z: aim.z };
        } else {
          const dx = aim.x - state.lastStrokePos.x;
          const dy = aim.y - state.lastStrokePos.y;
          const dz = aim.z - state.lastStrokePos.z;
          const minStep = Math.max(0.15, props.capsuleRadius * 0.25);
          if (dx * dx + dy * dy + dz * dz >= minStep * minStep) {
            paintElementalCapsule(
              world,
              state.element,
              state.lastStrokePos,
              aim,
              props.capsuleRadius,
            );
            state.lastStrokePos = { x: aim.x, y: aim.y, z: aim.z };
          }
        }
      } else {
        state.isStroking = false;
        state.lastStrokePos = null;
      }
      return;
    }

    state.isStroking = false;
    state.lastStrokePos = null;

    if (!input.wasKeyPressed('KeyG') || !aim) {
      return;
    }

    if (shape === 'circle') {
      paintElementalCircle(world, state.element, aim, props.circleRadius);
      return;
    }

    if (shape === 'clear') {
      clearElementalSurface(world, aim, props.circleRadius);
      return;
    }

    // shape === 'cone': emit from player position toward aim
    const players = world.findEntitiesByTag('player');
    const originEntity = players.length > 0 ? players[0] : entity;
    const origin =
      originEntity.parentId === null
        ? originEntity.transform.position
        : originEntity.transform.getWorldPosition();

    let dirX = aim.x - origin.x;
    let dirZ = aim.z - origin.z;
    const horizLen = Math.hypot(dirX, dirZ);
    if (horizLen < 0.05) {
      const yaw = input.getCameraYaw();
      dirX = Math.sin(yaw);
      dirZ = Math.cos(yaw);
    } else {
      dirX /= horizLen;
      dirZ /= horizLen;
    }

    paintElementalCone(
      world,
      state.element,
      origin,
      { x: dirX, y: 0, z: dirZ },
      props.coneLength,
      props.coneAngleDeg,
    );
  },

  onDestroy({ state }) {
    state.isStroking = false;
    state.lastStrokePos = null;
  },
});
