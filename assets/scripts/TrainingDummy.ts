import { defineScript, prop, signal } from 'dojo/script';
import { applyDamage, queryHealth } from './Health';

/**
 * Combat training dummy script for testing Attack combos, DragonKick, QiBurst, BlackHole pull,
 * and Defend parry interception in PIE.
 */
export default defineScript({
  displayName: 'Training Dummy',
  description:
    'Optional periodic melee attacker and hit-reaction dummy for combat testing.',

  props: {
    autoAttack: prop.boolean(false, { label: 'Periodic Melee Attack' }),
    attackInterval: prop.number(3.5, { min: 0.5, max: 30, step: 0.25, unit: 's', label: 'Attack Interval' }),
    attackRange: prop.number(2.4, { min: 0.5, max: 10, step: 0.1, unit: 'm', label: 'Attack Range' }),
    attackDamage: prop.number(12, { min: 1, max: 500, step: 1, label: 'Attack Damage' }),
    targetTag: prop.string('player', { label: 'Target Tag' }),
    telegraphFx: prop.asset('vfx', { default: "vfx/SchoolGirl/VFX_Attack_Hit.dvfx.json", label: 'Attack Telegraph VFX' }),
  },

  signals: {
    onAttackPulse: signal<{ targetEntityId: string; applied: boolean }>(
      'Emitted when the dummy performs a periodic attack check',
    ),
  },

  state: () => ({
    timer: 0,
    flashTimer: 0,
    baseScaleY: 1,
  }),

  onStart({ entity, props, state }) {
    state.timer = props.attackInterval;
    state.flashTimer = 0;
    state.baseScaleY = entity.transform.scale.y || 1;

    entity.on('onDamaged', () => {
      state.flashTimer = 0.14;
    });
  },

  onFixedUpdate({ entity, props, state, world, emit }, dt) {
    if (state.flashTimer > 0) {
      state.flashTimer = Math.max(0, state.flashTimer - dt);
      const sx = entity.transform.scale.x;
      const sz = entity.transform.scale.z;
      const bounce = state.flashTimer > 0 ? state.baseScaleY * 0.88 : state.baseScaleY;
      entity.transform.setScale(sx, bounce, sz);
    }

    const hp = queryHealth(entity);
    if (hp?.isDead || !props.autoAttack) return;

    state.timer -= dt;
    if (state.timer > 0) return;
    state.timer = props.attackInterval;

    const myPos = entity.transform.position;
    const targets = world.findEntitiesByTag(props.targetTag);
    for (const target of targets) {
      if (!target.enabled || target.id === entity.id) continue;
      const tPos = target.transform.position;
      const dist = Math.hypot(tPos.x - myPos.x, tPos.y - myPos.y, tPos.z - myPos.z);
      if (dist <= props.attackRange) {
        if (props.telegraphFx) {
          world.vfx.spawn(props.telegraphFx, {
            position: { x: tPos.x, y: tPos.y + 1.0, z: tPos.z },
            loop: false,
            autoDestroy: true,
            scale: 0.7,
          });
        }
        const res = applyDamage(target, {
          amount: props.attackDamage,
          damageType: 'physical',
          team: 'enemy',
          sourceEntityId: entity.id,
          hitPoint: { x: tPos.x, y: tPos.y + 1.0, z: tPos.z },
        });
        emit('onAttackPulse', { targetEntityId: target.id, applied: res.applied });
      }
    }
  },
});
