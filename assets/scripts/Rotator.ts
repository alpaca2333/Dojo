import { defineScript, prop } from 'dojo/script';

export default defineScript({
  displayName: 'Rotator',
  description: 'Continuously rotates an entity around its Y axis in Play Mode.',

  props: {
    speedDegPerSec: prop.number(60, {
      min: -720,
      max: 720,
      step: 5,
      unit: 'deg/s',
      label: 'Angular Speed',
    }),
    bobAmplitude: prop.number(0.0, {
      min: 0,
      max: 2,
      step: 0.05,
      unit: 'm',
      label: 'Bob Amplitude',
    }),
    bobFrequency: prop.number(2.0, {
      min: 0.1,
      max: 10,
      step: 0.1,
      unit: 'Hz',
      label: 'Bob Frequency',
    }),
  },

  state: () => ({
    baseY: 0,
    elapsed: 0,
  }),

  onStart({ entity, state }) {
    state.baseY = entity.transform.position.y;
    state.elapsed = 0;
  },

  onFixedUpdate({ entity, props, state }, dt) {
    state.elapsed += dt;
    entity.transform.rotateY((props.speedDegPerSec * Math.PI * dt) / 180);
    if (props.bobAmplitude > 0) {
      const y =
        state.baseY +
        Math.sin(state.elapsed * props.bobFrequency * Math.PI * 2) *
          props.bobAmplitude;
      entity.transform.setPositionY(y);
    }
  },
});
