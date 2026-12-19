/**
 * Atomic staged builder for `crates/dojo-web` WASM artifacts.
 *
 * `wasm-pack` deletes and rewrites `dojo_web.js` / `dojo_web_bg.wasm` across multiple stages
 * (especially during `wasm-opt -Oz`, which can take 15-60s). Writing directly into
 * `src/engine/wasm/pkg/` causes a running Vite dev server to serve truncated/mismatched files
 * or fire premature mid-build reloads.
 *
 * This script builds in an isolated staging directory, validates all required outputs, and then
 * publishes each file into `src/engine/wasm/pkg/` via same-filesystem temp-file + `renameSync`
 * (`dojo_web_bg.wasm` first, `dojo_web.js` last).
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const CRATE_DIR = path.join(REPO_ROOT, 'crates', 'dojo-web');
const PKG_DIR = path.join(REPO_ROOT, 'src', 'engine', 'wasm', 'pkg');
const diskCache = process.env.DOJO_CACHE_ROOT;
const STAGING_ROOT = path.join(diskCache || path.join(REPO_ROOT, '.tmp'), 'wasm-staging');
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function withCargoPath(env = process.env) {
  const cargoHome = env.CARGO_HOME
    || (env.HOME ? path.join(env.HOME, '.cargo') : '')
    || (env.USERPROFILE ? path.join(env.USERPROFILE, '.cargo') : '');
  const cargoBin = cargoHome ? path.join(cargoHome, 'bin') : '';
  const currentPath = env.PATH ?? env.Path ?? '';
  if (!cargoBin || !fs.existsSync(cargoBin)) return env;
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === cargoBin.toLowerCase())) return env;
  return { ...env, PATH: `${cargoBin}${path.delimiter}${currentPath}` };
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function renameWithRetry(src, dest, maxAttempts = 12) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (!RETRYABLE_FS_CODES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      sleepSync(50 * attempt);
    }
  }
}

/**
 * Drop the `name` custom section (debug symbol names) from a wasm module.
 * wasm-pack's dev profile keeps it unstripped (~60MB of the ~130MB bundle); the
 * browser never reads it, so dev startup would download it for nothing.
 */
export function stripWasmNameSection(wasm) {
  if (wasm.length < WASM_MAGIC.length || !wasm.subarray(0, WASM_MAGIC.length).equals(WASM_MAGIC)) {
    throw new Error('Refusing to strip a module without valid WebAssembly magic bytes.');
  }
  const kept = [wasm.subarray(0, WASM_MAGIC.length)];
  let offset = WASM_MAGIC.length;
  while (offset < wasm.length) {
    const sectionStart = offset;
    const id = wasm[offset++];
    let size = 0;
    let shift = 0;
    let byte;
    do {
      byte = wasm[offset++];
      size |= (byte & 0x7f) << shift;
      shift += 7;
    } while (byte & 0x80);
    const payloadStart = offset;
    offset += size;
    if (id === 0) {
      let cursor = payloadStart;
      let nameLength = 0;
      let nameShift = 0;
      do {
        byte = wasm[cursor++];
        nameLength |= (byte & 0x7f) << nameShift;
        nameShift += 7;
      } while (byte & 0x80);
      const sectionName = wasm.toString('utf8', cursor, cursor + nameLength);
      if (sectionName === 'name') continue;
    }
    kept.push(wasm.subarray(sectionStart, offset));
  }
  return Buffer.concat(kept);
}

function prepareStagedArtifacts(
  stagingDir,
  { keepNameSection = false, buildMeta = null } = {},
) {
  const artifacts = new Map(fs.readdirSync(stagingDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ name }) => [name, fs.readFileSync(path.join(stagingDir, name))]));
  for (const name of ['dojo_web.js', 'dojo_web.d.ts', 'dojo_web_bg.wasm']) {
    if (!artifacts.get(name)?.length) {
      throw new Error(`Staged WASM build is missing or empty: ${name}`);
    }
  }

  const rawWasm = artifacts.get('dojo_web_bg.wasm');
  if (!rawWasm.subarray(0, WASM_MAGIC.length).equals(WASM_MAGIC)) {
    throw new Error('Staged dojo_web_bg.wasm does not start with valid WebAssembly magic bytes.');
  }
  const wasm = keepNameSection ? rawWasm : stripWasmNameSection(rawWasm);
  if (keepNameSection) {
    console.log(`Preserved WASM name section for profiling: ${(wasm.length / 1048576).toFixed(1)}MB`);
  } else if (wasm.length !== rawWasm.length) {
    console.log(`Stripped WASM name section: ${(rawWasm.length / 1048576).toFixed(1)}MB -> ${(wasm.length / 1048576).toFixed(1)}MB`);
    artifacts.set('dojo_web_bg.wasm', wasm);
  }
  // On a shared mount, wasm-opt can read only the header and successfully emit
  // an empty module. Validate the actual module and its startup export before publishing.
  const exports = WebAssembly.Module.exports(new WebAssembly.Module(wasm));
  if (!exports.some(({ name, kind }) => name === 'dojo_wasm_start' && kind === 'function')) {
    throw new Error('Staged dojo_web_bg.wasm is missing the dojo_wasm_start export.');
  }

  const jsText = artifacts.get('dojo_web.js').toString('utf8');
  if (!jsText.includes('dojo_wasm_start')) {
    throw new Error('Staged dojo_web.js is missing expected dojo_wasm_start export.');
  }

  // wgpu 30.0.2 binds these GPUAdapterInfo fields as u32, but Safari can omit them.
  // Use wgpu-types' AdapterInfo::new metadata defaults without enabling any GPU feature.
  let compatibleJs = jsText;
  for (const [field, fallback] of [['subgroupMinSize', 4], ['subgroupMaxSize', 128]]) {
    const getter = `const ret = arg0.${field};`;
    const offset = compatibleJs.indexOf(getter);
    if (offset === -1 || compatibleJs.indexOf(getter, offset + getter.length) !== -1) {
      throw new Error(`Unexpected wasm-bindgen ${field} getter; review the WebGPU adapter info compatibility fix.`);
    }
    compatibleJs = compatibleJs.replace(getter, `const ret = arg0.${field} ?? ${fallback};`);
  }
  if (buildMeta) {
    const payload = JSON.stringify({ ...buildMeta, sizeBytes: wasm.length });
    compatibleJs = `${compatibleJs.trimEnd()}\nexport const __dojo_wasm_build_meta = ${payload};\n`;
  }
  artifacts.set('dojo_web.js', Buffer.from(compatibleJs));
  return artifacts;
}

// Serialize the short publish phase, not compilation. Otherwise one concurrent
// build could prune another's snapshot between its directory and marker renames.
export function withWasmPublishLock(pkgDir, publish) {
  fs.mkdirSync(pkgDir, { recursive: true });
  const lock = path.join(pkgDir, '.publish-lock');
  try {
    fs.mkdirSync(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`WASM publication in progress. Retry later, or remove ${lock} if the publisher was interrupted.`);
  }
  try {
    return publish();
  } finally {
    fs.rmdirSync(lock);
  }
}

// The dev server resolves both URLs from this single commit record. Never serve
// mutable pkg files under an immutable URL, even during a mid-request rebuild.
export function publishDevBundle(artifacts, pkgDir) {
  const names = ['dojo_web.js', 'dojo_web_bg.wasm'];
  const hash = createHash('sha256');
  for (const name of names) hash.update(createHash('sha256').update(artifacts.get(name)).digest());
  const version = hash.digest('hex');
  const root = path.join(pkgDir, 'versions');
  const dest = path.join(root, version);
  const marker = path.join(pkgDir, 'dojo_web.version');
  const previous = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null;
  fs.mkdirSync(root, { recursive: true });
  if (!fs.existsSync(dest)) {
    const stage = fs.mkdtempSync(path.join(root, '.stage-'));
    try {
      for (const name of names) {
        const file = path.join(stage, name);
        const bytes = artifacts.get(name);
        fs.writeFileSync(file, bytes);
        if (!fs.readFileSync(file).equals(bytes)) throw new Error(`Incomplete WASM snapshot: ${name}`);
      }
      renameWithRetry(stage, dest);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  if (previous === version) return version;
  const temp = path.join(pkgDir, `.version-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, version);
    if (fs.readFileSync(temp, 'utf8') !== version) throw new Error('Incomplete WASM version marker.');
    renameWithRetry(temp, marker);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  // Keep the previous pair for pages which fetched the marker just before commit.
  try {
    for (const id of fs.readdirSync(root)) {
      if (/^[a-f0-9]{64}$/.test(id) && id !== previous && id !== version) {
        fs.rmSync(path.join(root, id), { recursive: true, force: true });
      }
    }
  } catch (error) {
    console.warn('Could not prune old WASM snapshots:', error.message);
  }
  return version;
}

function publishStagedArtifacts(artifacts, pkgDir) {
  fs.mkdirSync(pkgDir, { recursive: true });
  const stagedEntries = [...artifacts.keys()];

  // Publish the .wasm binary first and dojo_web.js last so any observer reading dojo_web.js
  // sees the matching dojo_web_bg.wasm already in place.
  const priority = (name) => {
    if (name === 'dojo_web_bg.wasm') return 0;
    if (name === 'dojo_web.js') return 2;
    return 1;
  };
  stagedEntries.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));

  const tmpSuffix = `.${process.pid}.${Date.now()}.tmp`;
  const stagedWrites = [];
  try {
    // Prepare every temporary file before replacing any published file. Do not
    // truncate generated JS or use file-to-file copy on the mounted workspace.
    for (const name of stagedEntries) {
      const file = { dest: path.join(pkgDir, name), temp: path.join(pkgDir, `.${name}${tmpSuffix}`) };
      const bytes = artifacts.get(name);
      stagedWrites.push(file);
      fs.writeFileSync(file.temp, bytes);
      if (!fs.readFileSync(file.temp).equals(bytes)) {
        throw new Error(`Could not write the complete staged ${name}.`);
      }
    }
    for (const { temp, dest } of stagedWrites) renameWithRetry(temp, dest);
  } finally {
    for (const { temp } of stagedWrites) fs.rmSync(temp, { force: true });
  }

  // Clean up any obsolete files or stale temp files from prior runs.
  for (const existing of fs.readdirSync(pkgDir, { withFileTypes: true })) {
    if (!existing.isFile() || existing.name === 'dojo_web.version') continue;
    const isStaleTmp = existing.name.startsWith('.') && existing.name.endsWith('.tmp');
    if (isStaleTmp || (!existing.name.startsWith('.') && !artifacts.has(existing.name))) {
      fs.rmSync(path.join(pkgDir, existing.name), { force: true });
    }
  }
}

function main() {
  const extraArgs = process.argv.slice(2);
  const isProfiling = extraArgs.includes('--profiling');
  const hasProfileFlag = extraArgs.some((arg) =>
    arg === '--dev' || arg === '--release' || arg === '--profiling',
  );
  const profileArgs = hasProfileFlag ? [] : ['--dev'];

  fs.mkdirSync(STAGING_ROOT, { recursive: true });
  const stagingDir = path.join(STAGING_ROOT, `run-${process.pid}-${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    const outDirRel = path.relative(CRATE_DIR, stagingDir);
    const wasmPackArgs = [
      'build',
      'crates/dojo-web',
      '--target',
      'web',
      '--out-dir',
      outDirRel,
      ...profileArgs,
      ...extraArgs,
    ];

    const buildEnv = withCargoPath(diskCache ? {
      ...process.env,
      CARGO_TARGET_DIR: path.join(diskCache, 'wasm'),
      CARGO_BUILD_BUILD_DIR: path.join(diskCache, 'wasm'),
    } : { ...process.env });
    const wasmProfile = isProfiling
      ? 'profiling'
      : extraArgs.includes('--release')
        ? 'release'
        : 'dev';
    const hasPerfTrace = extraArgs.some((arg) =>
      arg.split(/[=,\s]+/).includes('perf-trace'),
    );
    const wasmMode = wasmProfile === 'dev'
      ? (hasPerfTrace ? 'dev-trace' : 'dev')
      : wasmProfile === 'profiling'
        ? 'profile'
        : (hasPerfTrace ? 'trace' : 'release');
    buildEnv.DOJO_WASM_PROFILE = wasmProfile;
    if (isProfiling) {
      // `[profile.release]` enables `strip = true`; preserve the WASM `name` section so
      // Chrome DevTools / Safari Timelines resolve Rust symbols in sampling flamegraphs.
      buildEnv.CARGO_PROFILE_RELEASE_STRIP = 'none';
    }

    const res = spawnSync('wasm-pack', wasmPackArgs, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: buildEnv,
    });

    if (res.error) {
      console.error(`Failed to run wasm-pack: ${res.error.message}`);
      process.exitCode = 1;
      return;
    }
    if (res.status !== 0) {
      process.exitCode = res.status ?? 1;
      return;
    }

    const artifacts = prepareStagedArtifacts(stagingDir, {
      keepNameSection: isProfiling,
      buildMeta: {
        mode: wasmMode,
        profile: wasmProfile,
        perfTrace: hasPerfTrace,
      },
    });
    withWasmPublishLock(PKG_DIR, () => {
      publishStagedArtifacts(artifacts, PKG_DIR);
      publishDevBundle(artifacts, PKG_DIR);
    });
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
