import { defineScript } from 'dojo/script';

// Local bounds of the detachable visual sections, in metres. Plinths, signs and
// collision entities are deliberately separate, and are never hidden here.
type Profile = readonly [halfWidth: number, halfDepth: number, bottom: number, top: number, offsetZ: number];
const profiles: Record<string, Profile> = {
  WaterLens: [3.85, 3.85, -3.95, 3.95, 0],
  Catchment: [7.1, 6.9, 2.2, 11.4, 0],
  Shuttle: [9.65, 1.97, 1.2, 4.4, 0],
  Cantilever: [11.25, 3.9, 4.6, 7.3, 0],
  RelayCabin: [4.1, 2.6, 1.9, 4.5, 0],
  Seedbank: [3.2, 3.2, 1.1, 7.7, 0],
  Citrus: [5.22, 1.72, 1.65, 4.5, 0],
  Sunfoil: [4.5, 3.5, 2.2, 17.8, 3.15],
  Reef: [4.5, 3.7, 2.2, 4.5, 3.2],
  Lighthouse: [4.8, 4.8, 2.1, 22.8, 0],
  TuningFork: [1.7, 1.6, 1.2, 19.9, 0.6],
};

interface Screen {
  id: string;
  bounds: Profile;
  x: number;
  y: number;
  z: number;
  cos: number;
  sin: number;
  hidden: boolean;
  seen: number;
}

const covered = { visible: false, physicsEnabled: true };
const exposed = { visible: true, physicsEnabled: true };
const cell = (v: number) => Math.floor(v / 16);
const key = (x: number, z: number) => x * 65536 + z;

// Clip the character-to-camera segment in the prop's local frame. Use a
// slightly wider release threshold so grazing a corner does not flicker.
function blocks(s: Screen, x: number, y: number, z: number, dx: number, dy: number, dz: number) {
  const bounds = s.bounds;
  const pad = s.hidden ? 0.65 : 0.29;
  let near = Math.max(0, (s.y + bounds[2] - y - pad) / dy);
  let far = Math.min(1, (s.y + bounds[3] - y + pad) / dy);
  if (near > far) return false;
  const u = (x - s.x) * s.cos - (z - s.z) * s.sin;
  const v = (x - s.x) * s.sin + (z - s.z) * s.cos;
  const du = dx * s.cos - dz * s.sin;
  const dv = dx * s.sin + dz * s.cos;
  for (let axis = 0; axis < 2; axis++) {
    const radius = bounds[axis] + pad;
    const delta = axis === 0 ? du : dv;
    const origin = axis === 0 ? u : v;
    if (Math.abs(delta) < 1e-6) {
      if (Math.abs(origin) > radius) return false;
    } else {
      const a = (-radius - origin) / delta;
      const b = (radius - origin) / delta;
      near = Math.max(near, Math.min(a, b));
      far = Math.min(far, Math.max(a, b));
      if (near > far) return false;
    }
  }
  return true;
}

export default defineScript({
  displayName: 'Aster Port • Sightlines',
  description: 'Cut away tagged upper assemblies when they obscure the player. Does not drive the camera.',
  state: () => ({
    playerId: '', rise: 0, reach: 0, frame: 0,
    cells: new Map<number, Screen[]>(),
    hidden: [] as Screen[],
  }),
  onStart({ world, state }) {
    const player = world.findEntitiesByTag('player')[0];
    const camera = player?.getComponent('springArmCamera')?.props;
    if (!player || !camera || !world.setEntityPresentation) return;
    const pitch = Number(camera.pitchDeg) * Math.PI / 180;
    const distance = Number(camera.maxDistance ?? camera.distance);
    if (!(pitch > 0 && pitch < Math.PI / 2 && distance > 0)) return;
    state.playerId = player.id;
    state.reach = Math.cos(pitch) * distance;
    state.rise = Math.sin(pitch) * distance;
    for (const entity of world.findEntitiesByTag('aster-upper')) {
      const asset = String(entity.getComponent('modelMesh')?.props?.asset ?? '');
      const bounds = profiles[asset.slice(asset.lastIndexOf('/') + 1, -4)];
      if (!bounds || entity.getComponent('collider')) continue;
      const p = entity.transform.getWorldPosition();
      const q = entity.transform.getWorldQuaternion();
      const cos = 1 - 2 * q.y * q.y;
      const sin = 2 * q.w * q.y;
      const screen: Screen = {
        id: entity.id, bounds, cos, sin, hidden: false, seen: 0,
        x: p.x + sin * bounds[4], y: p.y, z: p.z + cos * bounds[4],
      };
      const r = state.reach + Math.hypot(bounds[0], bounds[1]) + 1;
      for (let i = cell(screen.x - r); i <= cell(screen.x + r); i++) {
        for (let j = cell(screen.z - r); j <= cell(screen.z + r); j++) {
          const k = key(i, j);
          const group = state.cells.get(k);
          if (group) group.push(screen);
          else state.cells.set(k, [screen]);
        }
      }
    }
  },
  onFixedUpdate({ world, input, state }) {
    if (!state.playerId || !world.setEntityPresentation) return;
    const p = world.getEntity(state.playerId)?.transform.position;
    if (!p) return;
    const frame = ++state.frame;
    const nearby = state.cells.get(key(cell(p.x), cell(p.z)));
    if (nearby) {
      const yaw = input.getCameraYaw();
      const dx = Math.sin(yaw) * state.reach;
      const dz = Math.cos(yaw) * state.reach;
      for (let i = 0; i < nearby.length; i++) {
        const s = nearby[i];
        if (!blocks(s, p.x, p.y + 1, p.z, dx, state.rise, dz)) continue;
        s.seen = frame;
        if (s.hidden) continue;
        s.hidden = true;
        state.hidden.push(s);
        world.setEntityPresentation(s.id, covered);
      }
    }
    // Also restore old cells after a dash or a camera turn.
    for (let i = state.hidden.length - 1; i >= 0; i--) {
      const s = state.hidden[i];
      if (s.seen === frame) continue;
      s.hidden = false;
      state.hidden[i] = state.hidden[state.hidden.length - 1];
      state.hidden.pop();
      world.setEntityPresentation(s.id, exposed);
    }
  },
});
