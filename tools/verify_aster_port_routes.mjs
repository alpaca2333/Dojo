// Horizontal route regression, not a substitute for controller/physics tests in Play.
// Grid axes: right = -X, up = +Z. All measurements are in metres.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const scene = JSON.parse(readFileSync(process.argv[2] ?? 'assets/scenes/AsterPort.dscene.json', 'utf8'));
const resolution = 4;
const minX = -360, minZ = -150;
const width = 860 * resolution;
const height = 660 * resolution;
const col = x => Math.round((x - minX) * resolution);
const row = z => Math.round((z - minZ) * resolution);
const index = (x, z) => row(z) * width + col(x);
const walk = new Uint8Array(width * height);
const eastWalk = new Uint8Array(walk.length);
const targets = [];
let spawn;

// Static PIE batches cannot be hidden one mesh at a time. The cutaway manager
// must only ever control independent visual pieces, not supports or blockers.
const upper = scene.entities.filter(e => e.tags?.includes('aster-upper'));
assert(upper.length > 0, 'Missing upper assemblies');
for (const e of upper) {
  assert.equal(e.mobility, 'movable', `Cutaway would be statically batched: ${e.id}`);
  assert(e.components.some(c => c.type === 'modelMesh'), `Missing upper mesh: ${e.id}`);
  assert(!e.components.some(c => c.type === 'collider'), `Cutaway contains collision: ${e.id}`);
}

// Union the support boxes first, then subtract all obstructions. Sloping supports
// are centred half a thickness below their walking surface along the local normal.
for (const support of [true, false]) {
  for (const entity of scene.entities) {
    if (!entity.enabled) continue;
    const { position: [px, , pz], rotation } = entity.transform;
    if (support && (entity.prefab || entity.tags?.includes('loot'))) {
      targets.push([entity.id, index(-px, pz)]);
      if (entity.id === 'player_schoolgirl') {
        assert(!entity.overrides?.self?.components?.springArmCamera, 'Use the player prefab camera');
        spawn = index(-px, pz);
      }
    }
    if (Boolean(entity.tags?.includes('ground')) !== support) continue;
    const collider = entity.components.find(c => c.type === 'collider' && c.enabled);
    if (!collider || collider.props.isTrigger) continue;
    assert.equal(collider.props.shape, 'box', `Unsupported route collider: ${entity.id}`);
    const [w, thickness, d] = collider.props.size;
    // The new grade changes are diagonal. Project both local deck axes and the
    // top-face normal using the same XYZ Euler convention as dojo-physics.
    const [pitch, yaw, roll] = rotation.map(deg => deg * Math.PI / 180);
    const cx = Math.cos(pitch), sx = Math.sin(pitch);
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const cz = Math.cos(roll), sz = Math.sin(roll);
    const ux = -cy * cz, uz = sx * sz - cx * sy * cz;
    const vx = -sy, vz = cx * cy;
    const det = Math.abs(ux * vz - uz * vx);
    assert(det > 0.01, `Non-walkable box orientation: ${entity.id}`);
    const lift = support ? thickness / 2 : 0;
    const x = -px + cy * sz * lift;
    const z = pz + (sx * cz + cx * sy * sz) * lift;
    const clearance = support ? 0.001 : 0.39;
    const a = w / 2 + clearance;
    const b = d / 2 + clearance;
    const rx = Math.abs(ux) * a + Math.abs(vx) * b;
    const rz = Math.abs(uz) * a + Math.abs(vz) * b;
    const left = col(x - rx), right = col(x + rx), top = row(z + rz), bottom = row(z - rz);
    const east = !entity.id.startsWith('apw_');
    assert(left > 0 && right < width && bottom > 0 && top < height, `Enlarge test grid: ${entity.id}`);
    for (let j = bottom; j <= top; j++) {
      const dv = j / resolution + minZ - z;
      for (let i = left; i <= right; i++) {
        const du = i / resolution + minX - x;
        if (Math.abs(du * vz - dv * vx) <= a * det && Math.abs(dv * ux - du * uz) <= b * det) {
          const cell = j * width + i;
          walk[cell] = support ? 1 : 0;
          if (east) eastWalk[cell] = walk[cell];
        }
      }
    }
  }
}
assert(spawn && walk[spawn], 'Player spawn must be on unobstructed ground');
const queue = new Int32Array(walk.length);
const neighbours = [-width, -1, 1, width];
function reachable(cuts = [], ground = walk) {
  const available = ground.slice();
  // Temporary fences on the test grid only. [x, loZ, hiZ] or [loX, loZ, hiZ, hiX].
  for (const [x, lo, hi, endX = x] of cuts) {
    for (let j = row(lo); j <= row(hi); j++) available.fill(0, j * width + col(x), j * width + col(endX) + 1);
  }
  queue[0] = spawn;
  available[spawn] = 2;
  let tail = 1;
  for (let head = 0; head < tail; head++) {
    for (const step of neighbours) {
      const next = queue[head] + step;
      if (available[next] !== 1) continue;
      queue[tail++] = next;
      available[next] = 2;
    }
  }
  return available;
}

const open = reachable();
for (const [id, i] of targets) assert.equal(open[i], 2, `Unreachable: ${id}`);
console.log(`PASS: ${targets.length} player, patrol and pickup positions reachable`);

// Isolate the original east decks: the intended inter-district links are not
// shortcuts through the local terrain. Removing one crossing must leave the other usable;
// removing both must close the route, otherwise there is an unplanned bypass.
const routes = [
  ['Quay', [182, 12, 36], [182, -131, -89], index(250, 1)],
  ['Yard', [362, 129, 158], [362, 236, 267], index(432, 123)],
];
for (const [name, a, b, destination] of routes) {
  for (const cut of [a, b]) {
    assert.equal(reachable([cut], eastWalk)[destination], 2, `${name}: no alternative with ${cut} closed`);
  }
  assert.notEqual(reachable([a, b], eastWalk)[destination], 2, `${name}: unplanned third crossing`);
  console.log(`PASS: ${name} remains reachable with either crossing shut, disconnected with both shut`);
}

// Exercise each main route to the central receiver without the two service links
// or the postal shortcut. With both approaches cut, the receiver must be isolated.
const brine = [-86, 229, 262];
const heat = [130, 84, 84, 154];
const scrap = [189, 137, 170];
const post = [11, 150, 150, 35];
const service = [heat, scrap, post];
const frost = [123, 298, 298, 160];
const ice = [307, 314, 314, 344];
const receiver = index(218, 395);
for (const cut of [frost, ice]) {
  assert.equal(reachable([...service, cut])[receiver], 2, 'A main approach to the receiver is blocked');
}
assert.notEqual(reachable([frost, ice])[receiver], 2, 'Unexpected third entrance to the array');
console.log('PASS: independent west and east approaches to the listening array');

// A blocked connector can otherwise go unnoticed: the district is still accessible
// around the other side of the loop. Test each entrance as the only remaining one.
const mirrors = index(86, 221);
const approaches = { brine, heat, scrap, post, frost };
for (const [name, entrance] of Object.entries(approaches)) {
  const others = Object.values(approaches).filter(cut => cut !== entrance);
  assert.equal(reachable(others)[mirrors], 2, `Mirror field entrance blocked: ${name}`);
}
assert.notEqual(reachable(Object.values(approaches))[mirrors], 2, 'Unexpected shortcut to mirror field');
console.log('PASS: each of the five mirror-field approaches works in isolation');
