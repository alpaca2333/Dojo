#!/usr/bin/env node
/**
 * One-command headless CLI for baking `.glb` / self-contained `.gltf` animations
 * into Dojo's `.danim` v1 binary format.
 *
 * Reuses the exact engine parser/baker/encoder modules (`GlbPureParser`,
 * `DanimThreeBaker`, `DanimFormat`, `SkeletalMeshBinding`) via Vite SSR so CLI
 * output is byte-compatible with the in-editor importer and Rust runtime.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'vite';

const USAGE = `Usage:
  npm run bake:danim -- <input.glb|dir> [more inputs...] [options]
  node tools/bake_danim.mjs <input.glb|dir> [options]

Options:
  --out <dir|file.danim>   Output directory (default: <assets>/animations) or single .danim file
  --mesh <modelPath>       Preview Skeletal Mesh path (relative to assets/ or path inside assets/)
  --assets <dir>           Assets root directory for mesh lookup & relative paths (default: assets)
  --fps <number>           Uniform bake sample rate in Hz (default: 60)
  --root-bone <name>       Root bone name for Root Motion extraction (default: existing or "root")
  --loop                   Force loop=true on baked clip(s)
  --no-loop                Force loop=false on baked clip(s)
  --clip <name>            Only bake animation clip(s) matching exact name (repeatable)
  --name <name>            Override output clip name (only valid when baking a single clip)
  --prefix                 Prefix multi-clip output names with <sourceFile>_<clip>
  --use-clip-name          Use glTF animation clip name even for single-clip files
  --no-merge               Do not preserve notifies/curves/sections from an existing target .danim
  --allow-unmatched-mesh   Allow baking when no matching Skeletal Mesh exists in assets/
  --dry-run                Bake & verify in memory without writing files
  --json                   Print machine-readable JSON summary
  -h, --help               Show this help

Examples:
  npm run bake:danim -- resource/Run.glb --mesh models/SKM_UEFN_Mannequin.glb
  npm run bake:danim -- .tmp/blender/hero/anims --out assets/animations/Hero --fps 60
  npm run bake:danim -- hero_pack.glb --clip Idle --clip Run --prefix --dry-run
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

function relativeInside(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return toPosix(rel);
}

function parseCliArgs(argv) {
  const opts = {
    inputs: [],
    out: null,
    mesh: null,
    assets: 'assets',
    fps: 60,
    rootBone: undefined,
    loop: undefined,
    clips: [],
    name: undefined,
    prefix: false,
    useClipName: false,
    merge: true,
    allowUnmatchedMesh: false,
    dryRun: false,
    json: false,
    help: false,
  };

  let sawLoop = false;
  let sawNoLoop = false;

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
    } else if (arg === '--fps') {
      const raw = takeValue(arg, i++);
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 240) {
        throw new Error(`Invalid --fps value "${raw}" (expected 1..240)`);
      }
      opts.fps = parsed;
    } else if (arg === '--root-bone') {
      opts.rootBone = takeValue(arg, i++);
    } else if (arg === '--loop') {
      sawLoop = true;
      opts.loop = true;
    } else if (arg === '--no-loop') {
      sawNoLoop = true;
      opts.loop = false;
    } else if (arg === '--clip') {
      opts.clips.push(takeValue(arg, i++));
    } else if (arg === '--name') {
      opts.name = takeValue(arg, i++);
    } else if (arg === '--prefix') {
      opts.prefix = true;
    } else if (arg === '--use-clip-name') {
      opts.useClipName = true;
    } else if (arg === '--no-merge') {
      opts.merge = false;
    } else if (arg === '--allow-unmatched-mesh') {
      opts.allowUnmatchedMesh = true;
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

  if (sawLoop && sawNoLoop) {
    throw new Error('Cannot combine --loop and --no-loop');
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

async function walkGltfFiles(dir) {
  const results = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkGltfFiles(full)));
    } else if (entry.isFile() && /\.(glb|gltf)$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

async function resolveInputFiles(inputs, assetsRoot) {
  const files = [];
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
      const nested = await walkGltfFiles(candidate);
      if (nested.length === 0) {
        throw new Error(`No .glb/.gltf files found in directory: ${raw}`);
      }
      for (const f of nested) {
        if (!seen.has(f)) {
          seen.add(f);
          files.push(f);
        }
      }
    } else if (stat.isFile()) {
      if (!/\.(glb|gltf)$/i.test(candidate)) {
        throw new Error(`Unsupported input extension (expected .glb or .gltf): ${raw}`);
      }
      if (!seen.has(candidate)) {
        seen.add(candidate);
        files.push(candidate);
      }
    }
  }
  return files;
}

function computeSkeletonCoverage(animBoneNames, meshBoneNames) {
  const meshSet = new Set(meshBoneNames);
  const unmatched = [];
  let matched = 0;
  for (const bone of animBoneNames) {
    if (meshSet.has(bone)) matched++;
    else unmatched.push(bone);
  }
  return {
    matchedBones: matched,
    totalAnimBones: animBoneNames.length,
    skeletonBones: meshBoneNames.length,
    coverage: animBoneNames.length > 0 ? Number((matched / animBoneNames.length).toFixed(4)) : 0,
    unmatchedAnimBones: unmatched,
  };
}

async function loadSkeletalMesh(filePath, assetsRoot, parseGlbForImport) {
  const rel = relativeInside(assetsRoot, filePath);
  if (!rel) {
    throw new Error(
      `Preview Skeletal Mesh must reside inside assets root (${assetsRoot}): ${filePath}`,
    );
  }
  const bytes = await fs.readFile(filePath);
  const parsed = parseGlbForImport(toArrayBuffer(bytes));
  if (!parsed.hasSkinnedMesh || !parsed.skeleton?.boneCount) {
    return null;
  }
  return {
    path: rel,
    name: path.basename(filePath),
    dir: toPosix(path.dirname(rel) === '.' ? '' : path.dirname(rel)),
    boneNames: parsed.skeleton.bones.map((b) => b.name),
  };
}

async function scanAssetSkeletalMeshes(assetsRoot, parseGlbForImport) {
  if (!(await exists(assetsRoot))) return [];
  const gltfFiles = await walkGltfFiles(assetsRoot);
  const meshes = [];
  for (const file of gltfFiles) {
    try {
      const mesh = await loadSkeletalMesh(file, assetsRoot, parseGlbForImport);
      if (mesh) meshes.push(mesh);
    } catch {
      // Ignore malformed/external-buffer non-skinned glTF files during discovery.
    }
  }
  return meshes;
}

async function writeFileAtomic(destPath, bytes) {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, bytes);
    await fs.rename(tmpPath, destPath);
  } catch (err) {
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
  const inputFiles = await resolveInputFiles(opts.inputs, assetsRoot);
  const outIsFile = Boolean(opts.out && opts.out.toLowerCase().endsWith('.danim'));
  const outRoot = opts.out ? path.resolve(opts.out) : path.join(assetsRoot, 'animations');

  const vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
  });

  try {
    const { parseGlbForImport, readGltfContainer } = await vite.ssrLoadModule(
      '/src/engine/assets/GlbPureParser.ts',
    );
    const { bakeDanimFromThreeClip } = await vite.ssrLoadModule(
      '/src/engine/anim/DanimThreeBaker.ts',
    );
    const { encodeDanim, decodeDanim } = await vite.ssrLoadModule(
      '/src/engine/anim/DanimFormat.ts',
    );
    const { findBestSkeletalMesh } = await vite.ssrLoadModule(
      '/src/engine/assets/SkeletalMeshBinding.ts',
    );

    // Resolve explicit --mesh if provided; otherwise lazy-scan assetsRoot on demand.
    let explicitMesh = null;
    let scannedMeshes = null;
    let scannedMeshMap = null;

    if (opts.mesh) {
      let meshPath = path.resolve(assetsRoot, opts.mesh);
      if (!(await exists(meshPath))) {
        meshPath = path.resolve(opts.mesh);
      }
      if (!(await exists(meshPath))) {
        throw new Error(`--mesh file not found: ${opts.mesh}`);
      }
      explicitMesh = await loadSkeletalMesh(meshPath, assetsRoot, parseGlbForImport);
      if (!explicitMesh) {
        throw new Error(
          `--mesh "${opts.mesh}" does not contain a valid SkinnedMesh with bones.`,
        );
      }
    }

    const ensureScannedMeshes = async () => {
      if (!scannedMeshes) {
        scannedMeshes = await scanAssetSkeletalMeshes(assetsRoot, parseGlbForImport);
        scannedMeshMap = new Map(scannedMeshes.map((m) => [m.path, m]));
      }
      return { meshes: scannedMeshes, byPath: scannedMeshMap };
    };

    // Phase 1: Parse all inputs and plan outputs before writing anything.
    const clipFilter = opts.clips.length > 0 ? new Set(opts.clips) : null;
    const planned = [];
    const skippedFiles = [];

    for (const file of inputFiles) {
      const bytes = await fs.readFile(file);
      const arrayBuf = toArrayBuffer(bytes);
      const { gltf, binChunk } = readGltfContainer(arrayBuf);
      const externalBuffers = (gltf.buffers ?? []).filter(
        (b, idx) => Boolean(b.uri) && !b.uri.startsWith('data:') && !(idx === 0 && binChunk),
      );
      if (externalBuffers.length > 0) {
        throw new Error(
          `${path.relative(process.cwd(), file)} references external buffer URI(s) (${externalBuffers
            .map((b) => b.uri)
            .join(', ')}). Export as self-contained .glb or embedded .gltf.`,
        );
      }

      const parsed = parseGlbForImport(arrayBuf);
      if (parsed.animations.length === 0) {
        skippedFiles.push({
          source: toPosix(path.relative(process.cwd(), file)),
          reason: 'no_animations',
        });
        continue;
      }

      const sourceBase = sanitizeBaseName(path.basename(file).replace(/\.(glb|gltf)$/i, ''));
      const matchingClips = parsed.animations.filter(
        (clip) => !clipFilter || clipFilter.has(clip.name),
      );
      if (matchingClips.length === 0) {
        skippedFiles.push({
          source: toPosix(path.relative(process.cwd(), file)),
          reason: 'filtered_out',
          availableClips: parsed.animations.map((c) => c.name),
        });
        continue;
      }

      const singleClipInFile = parsed.animations.length === 1 && matchingClips.length === 1;
      const usedNamesInFile = new Map();

      for (let i = 0; i < matchingClips.length; i++) {
        const clip = matchingClips[i];
        let baseName;
        if (opts.name) {
          baseName = sanitizeBaseName(opts.name);
        } else if (singleClipInFile && !opts.useClipName) {
          baseName = sourceBase;
        } else {
          const rawClip = sanitizeBaseName(clip.name || `${sourceBase}_${i}`);
          baseName = opts.prefix ? `${sourceBase}_${rawClip}` : rawClip;
        }

        const dupCount = usedNamesInFile.get(baseName) ?? 0;
        usedNamesInFile.set(baseName, dupCount + 1);
        const uniqueBaseName = dupCount === 0 ? baseName : `${baseName}_${dupCount}`;

        planned.push({
          sourceFile: file,
          sourceSize: bytes.byteLength,
          clip,
          clipBaseName: uniqueBaseName,
        });
      }
    }

    if (planned.length === 0) {
      throw new Error(
        clipFilter
          ? `No animation clips matched --clip (${opts.clips.join(', ')}) across ${inputFiles.length} input file(s).`
          : `No animations found in ${inputFiles.length} input file(s).`,
      );
    }

    if (opts.name && planned.length > 1) {
      throw new Error(`--name can only be used when baking a single clip (matched ${planned.length} clips).`);
    }

    if (outIsFile && planned.length > 1) {
      throw new Error(
        `--out points to a single .danim file (${opts.out}), but ${planned.length} clips were matched. Pass a directory for --out instead.`,
      );
    }

    // Check output path collisions across separate inputs before baking/writing.
    const seenOutputs = new Map();
    for (const item of planned) {
      const destPath = outIsFile
        ? outRoot
        : path.join(outRoot, `${item.clipBaseName}.danim`);
      const prev = seenOutputs.get(destPath);
      if (prev) {
        throw new Error(
          `Output path collision: "${destPath}" produced by both "${prev}" and "${item.sourceFile}". Use --prefix or separate --out directories.`,
        );
      }
      seenOutputs.set(destPath, item.sourceFile);
      item.destPath = destPath;
    }

    // Phase 2: Bake, resolve skeletal mesh, validate round-trip decode, then write.
    const results = [];
    const pendingWrites = [];

    for (const item of planned) {
      let existingDoc;
      let merged = false;
      if (opts.merge && (await exists(item.destPath))) {
        const oldBytes = await fs.readFile(item.destPath);
        existingDoc = decodeDanim(toArrayBuffer(oldBytes)).doc;
        merged = true;
      }

      const baked = bakeDanimFromThreeClip(
        item.clip,
        {
          name: item.clipBaseName,
          sampleRate: opts.fps,
          loop: opts.loop,
          rootBoneName: opts.rootBone,
          sourceFileName: path.basename(item.sourceFile),
          sourceTool: 'Dojo CLI GLB Baker (tools/bake_danim.mjs)',
        },
        existingDoc,
      );

      let targetMesh = explicitMesh;
      if (!targetMesh) {
        const { meshes, byPath } = await ensureScannedMeshes();
        const existingPreview = existingDoc?.editor?.previewModelPath;
        if (existingPreview && byPath.has(existingPreview)) {
          targetMesh = byPath.get(existingPreview);
        } else {
          targetMesh = findBestSkeletalMesh(baked.doc.boneNames, meshes);
        }
      }

      if (!targetMesh && !opts.allowUnmatchedMesh) {
        const { meshes } = await ensureScannedMeshes();
        const sampleBones = baked.doc.boneNames.slice(0, 8).join(', ');
        const availableMeshes = meshes.map((m) => m.path).join(', ') || '(none)';
        throw new Error(
          `No matching Skeletal Mesh found in "${opts.assets}" for clip "${baked.doc.name}" (bones: ${sampleBones}${
            baked.doc.boneNames.length > 8 ? ', ...' : ''
          }). Available skeletal meshes: ${availableMeshes}. Import a matching skinned .glb into assets/models/, pass --mesh <path>, or pass --allow-unmatched-mesh.`,
        );
      }

      if (targetMesh) {
        baked.doc.editor.previewModelPath = targetMesh.path;
      }

      const encoded = encodeDanim(baked.doc, baked.binary);
      // Round-trip validation: guarantee container header/JSON/binary integrity.
      const verified = decodeDanim(toArrayBuffer(encoded));

      const skeletonMatch = targetMesh
        ? computeSkeletonCoverage(verified.doc.boneNames, targetMesh.boneNames)
        : null;

      pendingWrites.push({ destPath: item.destPath, bytes: encoded });
      results.push({
        source: toPosix(path.relative(process.cwd(), item.sourceFile)),
        clipName: item.clip.name,
        output: toPosix(path.relative(process.cwd(), item.destPath)),
        assetPath: relativeInside(assetsRoot, item.destPath),
        duration: Number(verified.doc.duration.toFixed(4)),
        sampleRate: verified.doc.sampleRate,
        frameCount: verified.doc.frameCount,
        loop: verified.doc.loop,
        tracks: verified.doc.tracks.length,
        bones: verified.doc.boneNames.length,
        rootMotion: verified.doc.rootMotion.enabled,
        mergedExistingMetadata: merged,
        previewModelPath: verified.doc.editor.previewModelPath ?? null,
        skeletonMatch,
        sourceBytes: item.sourceSize,
        outputBytes: encoded.byteLength,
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
            bakedCount: results.length,
            skippedFiles,
            clips: results,
          },
          null,
          2,
        ),
      );
    } else {
      const modeTag = opts.dryRun ? '[dry-run] ' : '';
      for (const r of results) {
        const matchStr = r.skeletonMatch
          ? `mesh=${r.previewModelPath} (${r.skeletonMatch.matchedBones}/${r.skeletonMatch.totalAnimBones} bones, ${(
              r.skeletonMatch.coverage * 100
            ).toFixed(0)}%)`
          : 'mesh=(unmatched)';
        const flags = [
          `${r.duration}s`,
          `${r.frameCount}f@${r.sampleRate}Hz`,
          `${r.tracks} tracks`,
          r.loop ? 'loop' : 'once',
          r.rootMotion ? 'rootMotion' : null,
          r.mergedExistingMetadata ? 'merged' : null,
        ]
          .filter(Boolean)
          .join(', ');
        console.log(
          `${modeTag}${r.output} <- ${r.source} [${r.clipName}] (${flags}, ${formatBytes(r.outputBytes)}) | ${matchStr}`,
        );
        if (r.skeletonMatch && r.skeletonMatch.unmatchedAnimBones.length > 0) {
          const preview = r.skeletonMatch.unmatchedAnimBones.slice(0, 6).join(', ');
          const extra =
            r.skeletonMatch.unmatchedAnimBones.length > 6
              ? ` (+${r.skeletonMatch.unmatchedAnimBones.length - 6} more)`
              : '';
          console.log(`  warn: unmatched bones: ${preview}${extra}`);
        }
      }
      if (skippedFiles.length > 0) {
        for (const s of skippedFiles) {
          console.log(`skipped: ${s.source} (${s.reason})`);
        }
      }
      console.log(
        `${modeTag}Baked ${results.length} .danim clip(s) from ${inputFiles.length} input file(s).`,
      );
    }
  } finally {
    await vite.close();
  }
}

main().catch((err) => {
  console.error(`[bake:danim] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
