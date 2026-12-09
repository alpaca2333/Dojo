import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'vite';

// Dry run by default. --assets supports isolated fixtures / other asset roots.
const args = process.argv.slice(2);
const assetsArg = args.indexOf('--assets');
const root = path.resolve(assetsArg < 0 ? 'assets' : args[assetsArg + 1]);
const write = args.includes('--write');
async function walk(dir) {
  const paths = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) paths.push(...await walk(file));
    else if (entry.isFile()) paths.push(file);
  }
  return paths.sort();
}
const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom' });
try {
  const { parseGlbForImport } = await vite.ssrLoadModule('/src/engine/assets/GlbPureParser.ts');
  const { findBestSkeletalMesh } = await vite.ssrLoadModule('/src/engine/assets/SkeletalMeshBinding.ts');
  const { decodeDanim, encodeDanim } = await vite.ssrLoadModule('/src/engine/anim/DanimFormat.ts');
  const files = await walk(root);
  const meshes = [];
  for (const file of files.filter((file) => /\.(glb|gltf)$/i.test(file))) {
    const bytes = await fs.readFile(file);
    const parsed = parseGlbForImport(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    if (!parsed.hasSkinnedMesh || !parsed.skeleton?.boneCount) continue;
    meshes.push({ path: path.relative(root, file).split(path.sep).join('/'), name: path.basename(file),
      dir: '', boneNames: parsed.skeleton.bones.map((bone) => bone.name) });
  }
  const assigned = new Map();
  const unmatched = [];
  let changed = 0;
  let preserved = 0;
  for (const file of files.filter((file) => file.endsWith('.danim'))) {
    const bytes = await fs.readFile(file);
    decodeDanim(bytes); // Validate before inspecting the raw document.
    const jsonLength = bytes.readUInt32LE(8);
    const binaryLength = bytes.readUInt32LE(12);
    // Preserve unknown JSON fields as well as the original binary payload.
    const doc = JSON.parse(bytes.subarray(16, 16 + jsonLength).toString('utf8'));
    if (doc.editor?.previewModelPath) { preserved++; continue; }
    const best = findBestSkeletalMesh(doc.boneNames ?? [], meshes);
    if (!best) { unmatched.push(path.relative(root, file)); continue; }
    doc.editor = { ...doc.editor, previewModelPath: best.path };
    if (write) {
      const binary = bytes.subarray(16 + jsonLength, 16 + jsonLength + binaryLength);
      await fs.writeFile(file, encodeDanim(doc, binary));
    }
    changed++;
    assigned.set(best.path, (assigned.get(best.path) ?? 0) + 1);
  }
  console.log(JSON.stringify({ mode: write ? 'write' : 'dry-run', skeletalMeshes: meshes.length,
    changed, preserved, assigned: Object.fromEntries(assigned), unmatched }, null, 2));
  if (unmatched.length) process.exitCode = 1;
} finally {
  await vite.close();
}
