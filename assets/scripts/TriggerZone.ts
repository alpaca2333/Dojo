import { defineScript, prop, signal } from 'dojo/script';

export default defineScript({
  displayName: 'Trigger Zone',
  description:
    'Logs trigger overlaps and optionally filters by entity tag before re-emitting activated/deactivated.',

  props: {
    requiredTag: prop.string('', {
      label: 'Required Tag',
      placeholder: 'Leave empty for any entity',
    }),
    logEvents: prop.boolean(true, { label: 'Log Overlap Events' }),
  },

  signals: {
    onActivated: signal<{ otherEntityId: string }>('Filtered trigger enter'),
    onDeactivated: signal<{ otherEntityId: string }>('Filtered trigger exit'),
  },

  onStart({ entity, props, emit, log }) {
    entity.on<{ otherEntityId: string; otherEntity?: { hasTag(t: string): boolean } }>(
      'onTriggerEnter',
      (payload) => {
        if (
          props.requiredTag &&
          payload.otherEntity &&
          !payload.otherEntity.hasTag(props.requiredTag)
        ) {
          return;
        }
        if (props.logEvents) {
          log.info(`Trigger "${entity.name}" entered by "${payload.otherEntityId}"`);
        }
        emit('onActivated', { otherEntityId: payload.otherEntityId });
      },
    );

    entity.on<{ otherEntityId: string; otherEntity?: { hasTag(t: string): boolean } }>(
      'onTriggerExit',
      (payload) => {
        if (
          props.requiredTag &&
          payload.otherEntity &&
          !payload.otherEntity.hasTag(props.requiredTag)
        ) {
          return;
        }
        if (props.logEvents) {
          log.info(`Trigger "${entity.name}" exited by "${payload.otherEntityId}"`);
        }
        emit('onDeactivated', { otherEntityId: payload.otherEntityId });
      },
    );
  },
});
