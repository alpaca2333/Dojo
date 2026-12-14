import { defineScript, type ScriptVfxApi, type VfxHandle } from 'dojo/script';

import { hues, type Battle, type Event } from './Eclipse';

const orbitSpeed = [0.75, 1.15, 1.65, 0.62];
const selectionColors = ['#ffcf78', '#6deaff', '#dd98ff'];

export default defineScript({
  displayName: '蚀夜 · 战斗特效',
  onStart({ entity, world }) {
    let preview: VfxHandle | undefined;
    let previewChoice = -1;
    let finale: VfxHandle | undefined;
    let sigil: VfxHandle | undefined;
    let element = -1;
    let glint: VfxHandle | undefined;
    entity.on<{ battle: Battle }>('frame', ({ battle }) => {
      // Consume only the last choice in a frame. Never carry a title effect into play.
      const changed = battle.mode === 'title' && battle.selectionAge === 0 && previewChoice !== battle.weapon;
      if (preview && (changed || battle.mode !== 'title' || battle.selectionAge >= 1)) {
        preview.dispose();
        preview = undefined;
        previewChoice = -1;
      }
      if (changed) {
        previewChoice = battle.weapon;
        preview = world.vfx.spawn('vfx/Eclipse/selection.dvfx.json', {
          position: [0, 0.035, 0], rotationDeg: [0, 45 * battle.weapon, 0],
          params: { accentColor: selectionColors[battle.weapon] }, seed: 100 + battle.weapon,
          loop: false, autoDestroy: false,
        });
      }
      if (glint && (battle.mode !== 'title' || battle.glanceAge >= 0.75 || changed)) {
        glint.dispose();
        glint = undefined;
      }
      if (!glint && battle.mode === 'title' && battle.glanceAge === 0 && !preview) {
        glint = world.vfx.spawn('vfx/Eclipse/glance.dvfx.json', {
          position: [0.3, 1.72, 0.18], seed: 23, loop: false, autoDestroy: false,
        });
      }
      const choice = battle.mode === 'choose' ? battle.previewElement : -1;
      if (choice !== element) {
        sigil?.dispose();
        sigil = undefined;
        element = choice;
        if (element >= 0) {
          sigil = world.vfx.spawn('vfx/Eclipse/sigil.dvfx.json', {
            position: [-0.5, 1.541, 0.424], seed: element + 1, playbackSpeed: orbitSpeed[element],
            params: { accentColor: `#${hues[element].toString(16).padStart(6, '0')}` },
            loop: true, autoDestroy: false,
          });
        }
      }
      const result = battle.mode === 'won' || battle.mode === 'lost';
      if (finale && (!result || battle.resultTime >= 2)) {
        finale.dispose();
        finale = undefined;
      }
      if (result) {
        if (!finale && battle.resultTime < 2) {
          const won = battle.mode === 'won';
          finale = world.vfx.spawn(won ? 'vfx/Eclipse/sunrise.dvfx.json' : 'vfx/Eclipse/dusk.dvfx.json', {
            position: [0, 0.04, 0], seed: 17, loop: false, autoDestroy: false,
          });
        }
        return;
      }
      let shake = '';
      for (const event of battle.events) {
        emit(world.vfx, event, event.reverse || (event.type === 'slash' && battle.combo === 1));
        if (event.type === 'nova' || event.type === 'dawn' || (event.type === 'hit' && event.label)) shake = 'DragonKickHit';
        else if (!shake && event.type === 'hit' && battle.weapon === 0) shake = 'AttackHit';
      }
      if (shake) world.playCameraShake(shake);
    });
  },
});

// World-space heights keep short and long attacks aligned with the same character.
const heights = new Map<string, number>([
  ['slash', 0.86],
  ['spin', 0.74],
  ['echo', 0.78],
  ['dash', 0.64],
  ['silk', 0.8],
  ['footfall', 0.045],
  ['brake', 0.055],
  ['crosswind', 0.22],
  ['retreat', 0.085],
  ['bank', 0.19],
  ['arrival', 0.048],
  ['ascend', 0.09],
  ['arrow', 1.08],
  ['hit', 1],
  ['fracture', 1.04],
  ['heartbeat', 0.12],
  ['beam', 0.96],
  ['burst', 0.04],
  ['bolt', 0.04],
  ['cast', 0.04],
  ['aurora', 0.08],
  ['orbit', 0.59],
  ['nova', 0.04],
  ['dawn', 0.04],
  ['spawn', 0.04],
  ['heal', 0.04],
  ['renewal', 0.08],
  ['frost', 0.04],
  ['flame', 0.04],
  ['venom', 0.04],
  ['warning', 0.055],
  ['line', 0.055],
]);

export function emit(vfx: ScriptVfxApi, e: Event, reverse = false): void {
  const y = heights.get(e.type);
  if (y === undefined || !(e.duration > 0) || !(e.radius > 0)) return;
  const accentColor = `#${(e.color & 0xffffff).toString(16).padStart(6, '0')}`;
  vfx.spawn(`vfx/Eclipse/${e.type}.dvfx.json`, {
    position: [e.x, y, e.z],
    rotationDeg: [0, (e.yaw * 180) / Math.PI, reverse ? 180 : 0],
    scale: e.radius,
    playbackSpeed: 1 / e.duration,
    params: { accentColor },
    seed: ((e.x * 73856093) ^ (e.z * 19349663) ^ (e.yaw * 83492791) ^ e.color) >>> 0,
    autoDestroy: true,
    loop: false,
  });
}
