#!/usr/bin/env node
/**
 * One-command headless CLI for exporting Dojo `.danim` v1 animation assets
 * back into self-contained glTF 2.0 `.glb` files bound to a Skeletal Mesh.
 *
 * Reuses the exact engine exporter/decoder modules (`DanimGlbExporter`,
 * `DanimFormat`) via Vite SSR so CLI output is byte-identical to the
 * in-editor browser exporter.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'vite';

const USAGE = `Usage:
  npm run export:danim -- <input.danim|dir> [more inputs...] [options]
  node tools/export_danim_glb.mjs <input.danim|dir> [options]

Options:
  --out <file.glb|dir>        Output .glb file (single input) or directory (default: current directory)
  --mesh <modelPath>          Override Skeletal Mesh .glb path (relative to --assets or filesystem path)
  --assets <dir>              Assets root directory for previewModelPath & --mesh lookup (default: assets)
  --no-root-motion            Do not stitch extracted Root Motion back onto the root bone
  --anim-only                 Export skeleton + animation only, stripping meshes/materials/textures
                              (aliases: --skeleton-only, --no-mesh)
  --keep-existing-animations  Keep existing animations from the source mesh .glb instead of stripping them
  --clip-name <name>          Override glTF animation clip name (single input only)
  --dry-run                   Export & verify in memory without writing files
  --json                      Print machine-readable JSON summary
  -h, --help                  Show this help

Examples:
  npm run export:danim -- assets/animations/SchoolGirl_Run_F_Root.danim --out .tmp/run.glb
  npm run export:danim -- animations/SchoolGirl --anim-only --out .tmp/exported_anim --json
  npm run export:danim -- assets/animations/GASP/Crouch/M_Neutral_Crouch_Reface_Start_B_L_090.danim --mesh models/SKM_UEFN_Mannequin.glb --no-root-motion --dry-run
`;

function sanitizeBaseName(name) {
  return name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5.]+/g, '_');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function parseCliArgs(argv) {
  const opts = {
    inputs: [],
    out: null,
    mesh: null,
    assets: 'assets',
    includeRootMotion: true,
    includeMesh: true,
    stripExistingAnimations: true,
    clipName: undefined,
    dryRun: false,
    json: false,
    help: false,
  };

  const takeValue = (flag, i) => {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--out' || arg === '-o') {
      opts.out = takeValue(arg, i++);
    } else if (arg === '--mesh' || arg === '-m') {
      opts.mesh = takeValue(arg, i++);
    } else if (arg === '--assets') {
      opts.assets = takeValue(arg, i++);
    } else if (arg === '--no-root-motion') {
      opts.includeRootMotion = false;
    } else if (arg === '--anim-only' || arg === '--skeleton-only' || arg === '--no-mesh') {
      opts.includeMesh = false;
    } else if (arg === '--keep-existing-animations') {
      opts.stripExistingAnimations = false;
    } else if (arg === '--clip-name') {
      opts.clipName = takeValue(arg, i++);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.inputs.push(arg);
    }
  }

  return opts;
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function walkDanimFiles(dir) {
  const results = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkDanimFiles(full)));
    } else if (entry.isFile() && /\.danim$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

async function resolveInputFiles(inputs, assetsRoot) {
  const entries = [];
  const seen = new Set();
  for (const raw of inputs) {
    let candidate = path.resolve(raw);
    if (!(await exists(candidate))) {
      const inAssets = path.resolve(assetsRoot, raw);
      if (await exists(inAssets)) {
        candidate = inAssets;
      } else {
        throw new Error(`Input not found: ${raw}`);
      }
    }
    const stat = await fs.stat(candidate);
    if (stat.isDirectory()) {
      const nested = await walkDanimFiles(candidate);
      if (nested.length === 0) {
        throw new Error(`No .danim files found in directory: ${raw}`);
      }
      for (const f of nested) {
        if (!seen.has(f)) {
          seen.add(f);
          entries.push({ file: f, baseDir: candidate });
        }
      }
    } else if (stat.isFile()) {
      if (!/\.danim$/i.test(candidate)) {
        throw new Error(`Unsupported input extension (expected .danim): ${raw}`);
      }
      if (!seen.has(candidate)) {
        seen.add(candidate);
        entries.push({ file: candidate, baseDir: null });
      }
    }
  }
  return entries;
}

async function resolveMeshPath(meshOverride, previewModelPath, assetsRoot, sourceLabel) {
  if (meshOverride) {
    const inAssets = path.resolve(assetsRoot, meshOverride);
    if (await exists(inAssets)) return inAssets;
    const direct = path.resolve(meshOverride);
    if (await exists(direct)) return direct;
    throw new Error(`--mesh file not found: ${meshOverride}`);
  }

  if (!previewModelPath || !previewModelPath.trim()) {
    throw new Error(
      `No Skeletal Mesh specified for "${sourceLabel}": doc.editor.previewModelPath is missing. Pass --mesh <modelPath> or associate a preview Skeletal Mesh in the Animation Editor.`,
    );
  }

  const normalized = previewModelPath.replace(/^\/+/, '');
  const inAssets = path.resolve(assetsRoot, normalized);
  if (await exists(inAssets)) return inAssets;
  const direct = path.resolve(previewModelPath);
  if (await exists(direct)) return direct;

  throw new Error(
    `Preview Skeletal Mesh "${previewModelPath}" referenced by "${sourceLabel}" was not found under "${assetsRoot}". Pass --mesh <modelPath> or check --assets.`,
  );
}

async function writeFileAtomic(destPath, bytes) {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  let fh;
  try {
    fh = await fs.open(tmpPath, 'w');
    await fh.writeFile(bytes);
    await fh.sync();
    await fh.close();
    fh = undefined;
    await fs.rename(tmpPath, destPath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function formatBytes(bytes) {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || opts.inputs.length === 0) {
    console.log(USAGE.trimEnd());
    process.exitCode = opts.help ? 0 : 1;
    return;
  }

  const assetsRoot = path.resolve(opts.assets);
  const inputEntries = await resolveInputFiles(opts.inputs, assetsRoot);
  const outIsFile = Boolean(opts.out && opts.out.toLowerCase().endsWith('.glb'));
  const outRoot = opts.out ? path.resolve(opts.out) : process.cwd();

  if (opts.clipName && inputEntries.length > 1) {
    throw new Error(
      `--clip-name can only be used when exporting a single .danim file (matched ${inputEntries.length} files).`,
    );
  }

  if (outIsFile && inputEntries.length > 1) {
    throw new Error(
      `--out points to a single .glb file (${opts.out}), but ${inputEntries.length} .danim files were matched. Pass a directory for --out instead.`,
    );
  }

  // Plan destination paths and detect collisions before doing work.
  const planned = [];
  const seenOutputs = new Map();
  for (const entry of inputEntries) {
    let destPath;
    if (outIsFile) {
      destPath = outRoot;
    } else if (entry.baseDir) {
      const rel = path.relative(entry.baseDir, entry.file);
      const relDir = path.dirname(rel);
      const baseName = sanitizeBaseName(path.basename(rel).replace(/\.danim$/i, ''));
      destPath = path.join(outRoot, relDir, `${baseName}.glb`);
    } else {
      const baseName = sanitizeBaseName(path.basename(entry.file).replace(/\.danim$/i, ''));
      destPath = path.join(outRoot, `${baseName}.glb`);
    }

    const prev = seenOutputs.get(destPath);
    if (prev) {
      throw new Error(
        `Output path collision: "${destPath}" produced by both "${prev}" and "${entry.file}". Pass separate --out directories.`,
      );
    }
    seenOutputs.set(destPath, entry.file);
    planned.push({ sourceFile: entry.file, destPath });
  }

  const vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
  });

  try {
    const { decodeDanim } = await vite.ssrLoadModule('/src/engine/anim/DanimFormat.ts');
    const { exportDanimToGlb } = await vite.ssrLoadModule('/src/engine/anim/DanimGlbExporter.ts');
    const { readGltfContainer } = await vite.ssrLoadModule('/src/engine/assets/GlbPureParser.ts');

    const meshCache = new Map();
    const loadMeshBytes = async (meshFilePath) => {
      let cached = meshCache.get(meshFilePath);
      if (!cached) {
        const buf = await fs.readFile(meshFilePath);
        cached = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        meshCache.set(meshFilePath, cached);
      }
      return cached;
    };

    const results = [];
    const pendingWrites = [];

    for (const item of planned) {
      const sourceRel = toPosix(path.relative(process.cwd(), item.sourceFile));
      const danimRaw = await fs.readFile(item.sourceFile);
      const danimAsset = decodeDanim(toArrayBuffer(danimRaw));

      const meshFilePath = await resolveMeshPath(
        opts.mesh,
        danimAsset.doc.editor?.previewModelPath,
        assetsRoot,
        sourceRel,
      );
      const meshBytes = await loadMeshBytes(meshFilePath);

      const { glb, report } = exportDanimToGlb(danimAsset, meshBytes, {
        clipName: opts.clipName,
        includeRootMotion: opts.includeRootMotion,
        includeMesh: opts.includeMesh,
        stripExistingAnimations: opts.stripExistingAnimations,
      });

      // Sanity-check exported GLB container structure before writing.
      readGltfContainer(toArrayBuffer(glb));

      pendingWrites.push({ destPath: item.destPath, bytes: glb });
      results.push({
        source: sourceRel,
        output: toPosix(path.relative(process.cwd(), item.destPath)),
        mesh: toPosix(path.relative(process.cwd(), meshFilePath)),
        clipName: report?.clipName ?? opts.clipName ?? danimAsset.doc.name,
        duration: Number(danimAsset.doc.duration.toFixed(4)),
        sampleRate: danimAsset.doc.sampleRate,
        frameCount: danimAsset.doc.frameCount,
        includeRootMotion: opts.includeRootMotion,
        includeMesh: opts.includeMesh,
        stripExistingAnimations: opts.stripExistingAnimations,
        sourceBytes: danimRaw.byteLength,
        outputBytes: glb.byteLength,
        report,
      });
    }

    if (!opts.dryRun) {
      for (const w of pendingWrites) {
        await writeFileAtomic(w.destPath, w.bytes);
      }
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            mode: opts.dryRun ? 'dry-run' : 'write',
            exportedCount: results.length,
            clips: results,
          },
          null,
          2,
        ),
      );
    } else {
      const modeTag = opts.dryRun ? '[dry-run] ' : '';
      for (const r of results) {
        const rep = r.report ?? {};
        const matched =
          typeof rep.matchedBones === 'number' && typeof rep.totalDanimBones === 'number'
            ? `${rep.matchedBones}/${rep.totalDanimBones} bones`
            : typeof rep.matchedBones === 'number'
              ? `${rep.matchedBones} bones`
              : null;
        const channels =
          typeof rep.channelCount === 'number' ? `${rep.channelCount} channels` : null;
        const rmTag = rep.rootMotionStitched ? 'rootMotion' : null;
        const meshModeTag = r.includeMesh ? null : 'animOnly';
        const flags = [
          `${r.duration}s`,
          `${r.frameCount}f@${r.sampleRate}Hz`,
          matched,
          channels,
          rmTag,
          meshModeTag,
          formatBytes(r.outputBytes),
        ]
          .filter(Boolean)
          .join(', ');
        console.log(
          `${modeTag}${r.output} <- ${r.source} [${r.clipName}] (${flags}) | mesh=${r.mesh}`,
        );
        const unmatched = rep.unmatchedBones;
        if (Array.isArray(unmatched) && unmatched.length > 0) {
          const preview = unmatched.slice(0, 6).join(', ');
          const extra = unmatched.length > 6 ? ` (+${unmatched.length - 6} more)` : '';
          console.log(`  warn: unmatched bones: ${preview}${extra}`);
        }
      }
      console.log(
        `${modeTag}Exported ${results.length} .glb file(s) from ${inputEntries.length} .danim input(s).`,
      );
    }
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error(`[export:danim] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
