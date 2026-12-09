/**
 * Atomic staged builder for `crates/dojo-web` WASM artifacts.
 *
 * `wasm-pack` deletes and rewrites `dojo_web.js` / `dojo_web_bg.wasm` across multiple stages
 * (especially during `wasm-opt -Oz`, which can take 15-60s). Writing directly into
 * `src/engine/wasm/pkg/` causes a running Vite dev server to serve truncated/mismatched files
 * or fire premature mid-build reloads.
 *
 * This script builds into `.tmp/wasm-staging/<runId>`, validates all required outputs, and then
 * publishes each file into `src/engine/wasm/pkg/` via same-filesystem temp-file + `renameSync`
 * (`dojo_web_bg.wasm` first, `dojo_web.js` last).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const CRATE_DIR = path.join(REPO_ROOT, 'crates', 'dojo-web');
const PKG_DIR = path.join(REPO_ROOT, 'src', 'engine', 'wasm', 'pkg');
const STAGING_ROOT = path.join(REPO_ROOT, '.tmp', 'wasm-staging');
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

function validateStagedArtifacts(stagingDir) {
  const required = ['dojo_web.js', 'dojo_web.d.ts', 'dojo_web_bg.wasm'];
  for (const name of required) {
    const filePath = path.join(stagingDir, name);
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`Staged WASM build is missing or empty: ${name}`);
    }
  }

  const wasmPath = path.join(stagingDir, 'dojo_web_bg.wasm');
  const fd = fs.openSync(wasmPath, 'r');
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead < 4 || !header.equals(WASM_MAGIC)) {
      throw new Error('Staged dojo_web_bg.wasm does not start with valid WebAssembly magic bytes.');
    }
  } finally {
    fs.closeSync(fd);
  }

  const jsText = fs.readFileSync(path.join(stagingDir, 'dojo_web.js'), 'utf8');
  if (!jsText.includes('dojo_wasm_start')) {
    throw new Error('Staged dojo_web.js is missing expected dojo_wasm_start export.');
  }
}

function publishStagedArtifacts(stagingDir, pkgDir) {
  fs.mkdirSync(pkgDir, { recursive: true });

  const stagedEntries = fs
    .readdirSync(stagingDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);

  // Publish the .wasm binary first and dojo_web.js last so any observer reading dojo_web.js
  // sees the matching dojo_web_bg.wasm already in place.
  const priority = (name) => {
    if (name === 'dojo_web_bg.wasm') return 0;
    if (name === 'dojo_web.js') return 2;
    return 1;
  };
  stagedEntries.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));

  const stagedSet = new Set(stagedEntries);
  const tmpSuffix = `.${process.pid}.${Date.now()}.tmp`;

  for (const name of stagedEntries) {
    const src = path.join(stagingDir, name);
    const dest = path.join(pkgDir, name);
    const tmpDest = path.join(pkgDir, `.${name}${tmpSuffix}`);
    try {
      fs.copyFileSync(src, tmpDest);
      renameWithRetry(tmpDest, dest);
    } catch (err) {
      fs.rmSync(tmpDest, { force: true });
      throw err;
    }
  }

  // Clean up any obsolete files or stale temp files from prior runs.
  for (const existing of fs.readdirSync(pkgDir, { withFileTypes: true })) {
    if (!existing.isFile()) continue;
    const isStaleTmp = existing.name.startsWith('.') && existing.name.endsWith('.tmp');
    if (isStaleTmp || (!existing.name.startsWith('.') && !stagedSet.has(existing.name))) {
      fs.rmSync(path.join(pkgDir, existing.name), { force: true });
    }
  }
}

function main() {
  const extraArgs = process.argv.slice(2);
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

    const res = spawnSync('wasm-pack', wasmPackArgs, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: withCargoPath(),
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

    validateStagedArtifacts(stagingDir);
    publishStagedArtifacts(stagingDir, PKG_DIR);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

main();
