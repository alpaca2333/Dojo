import { defineScript, prop, signal } from 'dojo/script';
import { Run } from '../../src/game/ink/combat';

export default defineScript({
  displayName: '烬渡 · 冥境挑战',
  description: 'Ember Crossing encounter director for the dedicated web player.',
  props: {
    vitality: prop.number(140, { min: 50, max: 500, label: '初始生命' }),
    ink: prop.number(4, { min: 1, max: 12, label: '初始灵墨' }),
    spirit: prop.number(40, { min: 0, max: 100, label: '初始灵压' }),
  },
  signals: { sound: signal<string>('Combat sound cue') },
  state: () => ({ run: new Run() }),
  onStart({ state, props, emit }) {
    const game = state.run;
    game.p.maxHp = game.p.hp = props.vitality;
    game.startInk = Math.floor(props.ink);
    game.rage = props.spirit;
    game.sound = (cue) => emit('sound', cue);
  },
  onFixedUpdate({ state, input, entity }, dt) {
    const game = state.run;
    game.step(dt, input);
    entity.transform.setPosition((game.p.x - 720) / 34, 0, (game.p.y - 441) / 34);
  },
});
