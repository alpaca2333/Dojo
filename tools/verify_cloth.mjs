import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createServer } from "vite";

const root = process.cwd(),
  assets = path.join(root, "assets");
fs.mkdirSync(path.join(root, ".tmp", "cloth"), { recursive: true });
const vite = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
});
try {
  const api = await vite.ssrLoadModule("/src/engine/assets/ClothAsset.ts");
  const { extractReferences } = await vite.ssrLoadModule(
    "/tools/vite/referenceExtractors.ts",
  );
  const all = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else all.push(p);
    }
  };
  walk(assets);
  let count = 0;
  const read = (p) => JSON.parse(fs.readFileSync(path.join(assets, p), "utf8"));
  for (const file of all.filter((p) => p.endsWith(".dphysics.json"))) {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    api.validatePhysicsAsset(doc);
    assert(fs.existsSync(path.join(assets, doc.modelPath)));
    count++;
  }
  for (const file of all.filter((p) => p.endsWith(".dcloth.json"))) {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    api.validateClothDocument(doc);
    const body = read(doc.physicsAsset);
    api.validatePhysicsAsset(body);
    assert.equal(body.modelPath, doc.modelPath);
    const glb = fs.readFileSync(path.join(assets, doc.modelPath));
    assert.equal(glb.readUInt32LE(0), 0x46546c67);
    const gltf = JSON.parse(
      glb.subarray(20, 20 + glb.readUInt32LE(12)).toString(),
    );
    const bones = new Set(gltf.nodes.map((n) => n.name));
    for (const c of body.colliders)
      assert(bones.has(c.bone), `Missing bone ${c.bone}`);
    for (const surface of doc.surfaces) {
      const [, m, p] = /^Mesh(\d+)\/Primitive(\d+)$/.exec(surface.mesh);
      const primitive = gltf.meshes[Number(m)]?.primitives[Number(p)];
      if (surface.referenceBone !== undefined) {
        const skinBones = new Set(
          gltf.nodes
            .filter(
              (node) => node.mesh === Number(m) && node.skin !== undefined,
            )
            .flatMap((node) =>
              gltf.skins[node.skin].joints.map(
                (joint) => gltf.nodes[joint].name,
              ),
            ),
        );
        assert(
          skinBones.has(surface.referenceBone),
          `Missing reference bone ${surface.referenceBone} in skin`,
        );
      }
      const legacy = structuredClone(surface);
      delete legacy.referenceBone;
      api.validateClothSurface(legacy);
      for (const bad of ["", "   ", null, 123])
        assert.throws(() =>
          api.validateClothSurface({ ...surface, referenceBone: bad }),
        );
      assert(primitive, `Missing ${surface.mesh}`);
      assert(
        primitive.attributes.JOINTS_0 !== undefined,
        "Cloth source must have skin influences",
      );
      const n = gltf.accessors[primitive.attributes.POSITION].count;
      assert(
        surface.vertices.every((v) => v.sourceVertex < n),
        "Invalid source vertex index",
      );
      const smooth = api.smoothProxyWeights(surface);
      assert.deepEqual(
        smooth.vertices
          .filter((v, i) => surface.vertices[i].weight === 0)
          .map((v) => v.weight),
        surface.vertices.filter((v) => v.weight === 0).map((v) => v.weight),
      );
      api.validateClothSurface(smooth);
      const heights = surface.vertices.map((v) => v.position[1]);
      if (Math.max(...heights) > Math.min(...heights)) {
        const gradient = api.gradientProxyWeights(
          surface,
          Math.max(...heights),
          Math.min(...heights),
        );
        assert(gradient.vertices.some((v) => v.weight === 0));
        assert(gradient.vertices.some((v) => v.weight === 1));
        api.validateClothSurface(gradient);
      }
      const invalid = structuredClone(surface);
      invalid.vertices[0].weight = 1.5;
      assert.throws(() => api.validateClothSurface(invalid));
      invalid.vertices[0].weight = 0;
      invalid.triangles[0][0] = 99999;
      assert.throws(() => api.validateClothSurface(invalid));
    }
    assert.equal(
      JSON.stringify(JSON.parse(JSON.stringify(doc))),
      JSON.stringify(doc),
    );
    const rel = path.relative(assets, file).split(path.sep).join("/");
    const refs = await extractReferences(rel, doc, async () => ({}));
    assert.deepEqual(
      refs.edges.map((e) => e.targetPath).sort(),
      [doc.modelPath, doc.physicsAsset].sort(),
    );
    count++;
  }
  for (const file of all.filter((p) => p.endsWith(".dmesh.json"))) {
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!meta.clothAsset) continue;
    const cloth = read(meta.clothAsset);
    const model = file.replace(/\.dmesh\.json$/, ".glb");
    assert.equal(path.join(assets, cloth.modelPath), model);
    const refs = await extractReferences(
      path.relative(assets, file),
      meta,
      async () => ({}),
    );
    assert(refs.edges.some((e) => e.targetPath === meta.clothAsset));
  }
  console.log(
    `PASS: ${count} cloth/physics assets, source vertices, bone bindings, weights, serialization and references`,
  );
} finally {
  await vite.close();
}
const result = spawnSync(
  "cargo",
  ["test", "-p", "dojo-cloth", "-p", "dojo-cli", "--", "--nocapture"],
  {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, TMPDIR: path.join(root, ".tmp", "cloth") },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
