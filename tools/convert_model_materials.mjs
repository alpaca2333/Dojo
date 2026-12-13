// Extract new slots, or detach existing v1 materials without replacing authored edits.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { detachMaterial } from '../src/engine/assets/MaterialExtraction.ts';
const model = process.argv[2];
if (!model?.endsWith('.glb')) throw Error('Usage: node tools/convert_model_materials.mjs models/name.glb [--verify]');
const verify = process.argv.includes('--verify');
const file = rel => path.join('assets', rel);
const buf = fs.readFileSync(file(model));
assert.equal(buf.toString('ascii', 0, 4), 'glTF');
const end = 20 + buf.readUInt32LE(12);
const gltf = JSON.parse(buf.toString('utf8', 20, end));
const metaPath = file(model.replace(/\.glb$/, '.dmesh.json'));
const meta = JSON.parse(fs.readFileSync(metaPath));
const slots = { ...meta.materialSlots };
const names = new Set();
const outputs = new Map();
for (const material of gltf.materials) {
  const { name } = material;
  assert.ok(name && !names.has(name) && /^[\w.-]+$/.test(name), `Ambiguous or unsupported slot: ${name}`);
  names.add(name);
  const dst = slots[name] ?? `materials/${name}.dmat.json`;
  assert.ok(dst.endsWith('.dmat.json') && !dst.includes('..') && !path.isAbsolute(dst));
  const existing = fs.existsSync(file(dst)) ? JSON.parse(fs.readFileSync(file(dst))) : null;
  if (existing && !slots[name]) throw Error(`Unbound material already exists: ${dst}`);
  slots[name] = dst;
  if (existing?.version === 2) {
    assert.ok(!('textureModel' in existing));
    for (const image of existing.textures) assert.ok(fs.existsSync(file(image.path)), image.path);
    continue;
  }
  assert.ok(!verify, `Missing or v1 material: ${dst}`);
  if (existing) assert.ok(existing.version === 1 && existing.textureModel === model, `Unexpected v1 texture table: ${dst}`);
  const { doc, images } = await detachMaterial(gltf, buf.subarray(end + 8), existing?.material ?? material, existing?.shader);
  for (const [rel, bytes] of images) {
    if (fs.existsSync(file(rel))) assert.ok(fs.readFileSync(file(rel)).equals(bytes), rel);
    else outputs.set(rel, bytes);
  }
  outputs.set(dst, JSON.stringify(doc, null, 2) + '\n');
}
for (const [rel, data] of outputs) {
  fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
  fs.writeFileSync(file(rel), data);
}
if (verify) assert.deepEqual(meta.materialSlots, slots);
else if (JSON.stringify(meta.materialSlots) !== JSON.stringify(slots)) fs.writeFileSync(metaPath, JSON.stringify({ ...meta, materialSlots: slots }, null, 2) + '\n');
console.log(`${names.size} materials; ${outputs.size} files written; ${verify ? 'verified' : 'converted'}.`);
