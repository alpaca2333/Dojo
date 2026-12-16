import { defineScript, prop, signal } from 'dojo/script';

export default defineScript({
  displayName: 'Sliding Door',
  description:
    'Smoothly slides vertically when its linked trigger entity emits onTriggerEnter.',

  props: {
    openHeight: prop.number(3.2, {
      min: 0.5,
      max: 12,
      step: 0.1,
      unit: 'm',
      label: 'Open Height',
    }),
    speed: prop.number(4.0, {
      min: 0.1,
      max: 20,
      step: 0.1,
      label: 'Move Speed',
    }),
    triggerEntity: prop.entity({
      label: 'Trigger Zone',
      description: 'Entity with a trigger collider that opens this door.',
    }),
    autoClose: prop.boolean(true, { label: 'Auto Close on Exit' }),
    startOpen: prop.boolean(false, { label: 'Start Open' }),
  },

  signals: {
    onOpened: signal<{ entityId: string }>('Emitted once the door reaches openHeight'),
    onClosed: signal<{ entityId: string }>('Emitted once the door returns to base position'),
  },

  state: () => ({
    baseY: 0,
    targetOpen: false,
    wasOpen: false,
    occupants: new Set<string>(),
  }),

  onStart({ entity, props, state, world, log }) {
    state.baseY = entity.transform.position.y;
    state.targetOpen = props.startOpen;
    state.wasOpen = props.startOpen;
    state.occupants.clear();

    if (props.startOpen) {
      entity.transform.setPositionY(state.baseY + props.openHeight);
    }

    const trigger = world.getEntity(props.triggerEntity);
    if (trigger) {
      trigger.on<{ otherEntityId?: string }>('onTriggerEnter', (payload) => {
        const otherId = payload?.otherEntityId;
        if (otherId === entity.id) {
          return;
        }
        if (otherId) {
          state.occupants.add(otherId);
        }
        if (!state.targetOpen) {
          log.info(`Opening "${entity.name}"`);
        }
        state.targetOpen = true;
      });
      trigger.on<{ otherEntityId?: string }>('onTriggerExit', (payload) => {
        const otherId = payload?.otherEntityId;
        if (otherId === entity.id) {
          return;
        }
        if (otherId) {
          state.occupants.delete(otherId);
        }
        if (props.autoClose && state.occupants.size === 0) {
          state.targetOpen = false;
        }
      });
    }
  },

  onFixedUpdate({ entity, props, state, emit }, dt) {
    const targetY = state.baseY + (state.targetOpen ? props.openHeight : 0);
    const curY = entity.transform.position.y;
    const alpha = 1 - Math.exp(-props.speed * dt);
    const nextY = curY + (targetY - curY) * alpha;
    entity.transform.setPositionY(nextY);

    if (state.targetOpen && !state.wasOpen && Math.abs(targetY - nextY) < 0.05) {
      state.wasOpen = true;
      emit('onOpened', { entityId: entity.id });
    } else if (!state.targetOpen && state.wasOpen && Math.abs(targetY - nextY) < 0.05) {
      state.wasOpen = false;
      emit('onClosed', { entityId: entity.id });
    }
  },
});
