import { defineScript, prop, signal, type ScriptEntityApi } from 'dojo/script';
import { applyDamage } from './Health';

export default defineScript({
  displayName: 'Damage Zone',
  description:
    'Applies instant and optional periodic damage to entities overlapping this trigger collider (or optional sphere overlap query).',

  props: {
    damage: prop.number(20, {
      min: 0,
      max: 10000,
      step: 1,
      label: 'Damage',
    }),
    damageType: prop.string('hazard', {
      label: 'Damage Type',
    }),
    team: prop.string('hazard', {
      label: 'Team',
    }),
    tickInterval: prop.number(0.5, {
      min: 0,
      max: 60,
      step: 0.05,
      unit: 's',
      label: 'Tick Interval (0 = Enter Only)',
    }),
    requiredTag: prop.string('', {
      label: 'Required Tag',
      placeholder: 'Leave empty for any entity with Health',
    }),
    ignoreInvulnerability: prop.boolean(false, {
      label: 'Ignore Invulnerability',
    }),
    overlapRadius: prop.number(0, {
      min: 0,
      max: 100,
      step: 0.1,
      unit: 'm',
      label: 'Physics Overlap Radius (0 = Use Trigger Collider)',
    }),
    logHits: prop.boolean(false, {
      label: 'Log Applied Hits',
    }),
  },

  signals: {
    onHitTarget: signal<{ targetEntityId: string; damageDealt: number; killed: boolean }>(
      'Emitted when this zone deals damage to a target',
    ),
  },

  state: () => ({
    occupantTimers: new Map<string, number>(),
  }),

  onStart({ entity, props, state, world, emit, log }) {
    const tryDealDamage = (target: ScriptEntityApi) => {
      if (!target.enabled || target.id === entity.id) return;
      if (props.requiredTag && !target.hasTag(props.requiredTag)) return;

      const res = applyDamage(target, {
        amount: props.damage,
        damageType: props.damageType,
        team: props.team,
        sourceEntityId: entity.id,
        ignoreInvulnerability: props.ignoreInvulnerability,
        hitPoint: target.transform.position,
      });

      if (res.applied) {
        if (props.logHits) {
          log.info(
            `DamageZone "${entity.name}" hit "${target.name}" for ${res.damageDealt} (${res.currentHealth}/${res.maxHealth})`,
          );
        }
        emit('onHitTarget', {
          targetEntityId: target.id,
          damageDealt: res.damageDealt,
          killed: res.killed,
        });
      }
    };

    entity.on<{ otherEntityId: string; otherEntity?: ScriptEntityApi }>(
      'onTriggerEnter',
      (payload) => {
        if (props.overlapRadius > 0) return;
        const target = payload.otherEntity ?? world.getEntity(payload.otherEntityId);
        if (!target) return;
        if (props.requiredTag && !target.hasTag(props.requiredTag)) return;

        tryDealDamage(target);
        if (props.tickInterval > 0) {
          state.occupantTimers.set(target.id, props.tickInterval);
        }
      },
    );

    entity.on<{ otherEntityId: string }>('onTriggerExit', (payload) => {
      state.occupantTimers.delete(payload.otherEntityId);
    });
  },

  onFixedUpdate({ entity, props, state, world, emit, log }, dt) {
    if (props.overlapRadius > 0 && world.physics) {
      const hits = world.physics.overlapSphere(entity.transform.position, props.overlapRadius, {
        excludeEntityIds: [entity.id],
        requiredTags: props.requiredTag ? [props.requiredTag] : undefined,
      });
      const currentIds = new Set<string>();
      for (const hit of hits) {
        if (!hit.entityId) continue;
        currentIds.add(hit.entityId);
        let timer = state.occupantTimers.get(hit.entityId);
        if (timer === undefined) {
          timer = 0;
        } else {
          timer -= dt;
        }
        if (timer <= 0) {
          const target = world.getEntity(hit.entityId);
          if (target && target.enabled) {
            const res = applyDamage(target, {
              amount: props.damage,
              damageType: props.damageType,
              team: props.team,
              sourceEntityId: entity.id,
              ignoreInvulnerability: props.ignoreInvulnerability,
              hitPoint: hit.point,
              hitNormal: hit.normal,
            });
            if (res.applied) {
              if (props.logHits) {
                log.info(
                  `DamageZone "${entity.name}" overlap-hit "${target.name}" for ${res.damageDealt}`,
                );
              }
              emit('onHitTarget', {
                targetEntityId: target.id,
                damageDealt: res.damageDealt,
                killed: res.killed,
              });
            }
          }
          state.occupantTimers.set(
            hit.entityId,
            props.tickInterval > 0 ? props.tickInterval : Number.POSITIVE_INFINITY,
          );
        } else {
          state.occupantTimers.set(hit.entityId, timer);
        }
      }
      for (const id of state.occupantTimers.keys()) {
        if (!currentIds.has(id)) {
          state.occupantTimers.delete(id);
        }
      }
      return;
    }

    if (props.tickInterval <= 0 || state.occupantTimers.size === 0) return;
    for (const [targetId, remaining] of state.occupantTimers.entries()) {
      const next = remaining - dt;
      if (next <= 0) {
        const target = world.getEntity(targetId);
        if (!target || !target.enabled) {
          state.occupantTimers.delete(targetId);
          continue;
        }
        const res = applyDamage(target, {
          amount: props.damage,
          damageType: props.damageType,
          team: props.team,
          sourceEntityId: entity.id,
          ignoreInvulnerability: props.ignoreInvulnerability,
          hitPoint: target.transform.position,
        });
        if (res.applied) {
          if (props.logHits) {
            log.info(
              `DamageZone "${entity.name}" tick-hit "${target.name}" for ${res.damageDealt}`,
            );
          }
          emit('onHitTarget', {
            targetEntityId: target.id,
            damageDealt: res.damageDealt,
            killed: res.killed,
          });
        }
        state.occupantTimers.set(targetId, props.tickInterval);
      } else {
        state.occupantTimers.set(targetId, next);
      }
    }
  },
});
