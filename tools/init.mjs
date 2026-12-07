#!/usr/bin/env node
/**
 * Dojo workspace bootstrapper (zero external dependencies).
 *
 * Responsibilities:
 *  1. Verify Node.js (>= 18) and npm environment.
 *  2. Install npm dependencies when `node_modules/` is missing (or `--install`).
 *  3. Create local runtime `assets/` subdirectories.
 *  4. Seed default procedural Motion Matching locomotion suite & schemas
 *     (`tools/seed_motion_matching_assets.mjs`).
 *  5. Optionally bake UE test `.glb` resources from `resource/ue_test/`
 *     (`tools/seed_test_assets.mjs`) when present locally.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));

if (args.has('--help') || args.has('-h')) {
  console.log(`Dojo Project Initializer

Usage:
  node tools/init.mjs [options]
  ./scripts/init.sh [options]
  npm run init -- [options]

Options:
  --force, -f      Re-generate seeded assets even if they already exist
  --install        Force re-installing npm dependencies
  --skip-install   Skip npm dependency installation
  --help, -h       Show this help message
`);
  process.exit(0);
}

const forceSeed = args.has('--force') || args.has('-f');
const forceInstall = args.has('--install');
const skipInstall = args.has('--skip-install');

function run(cmd, cmdArgs, label) {
  console.log(`\n==> ${label}`);
  const result = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) {
    console.error(`[Dojo Init] Failed to run "${cmd}":`, result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[Dojo Init] Command exited with code ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 18) {
    console.error(
      `[Dojo Init] Node.js >= 18 is required (current: v${process.versions.node}).`,
    );
    process.exit(1);
  }
  const npmCheck = spawnSync('npm', ['--version'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (npmCheck.status !== 0) {
    console.error('[Dojo Init] npm was not found in PATH.');
    process.exit(1);
  }
  console.log(
    `[Dojo Init] Environment OK: Node v${process.versions.node}, npm v${npmCheck.stdout.trim()}`,
  );
}

function installDependencies() {
  if (skipInstall) {
    console.log('\n==> Skipping npm install (--skip-install)');
    return;
  }

  const nodeModulesDir = path.join(ROOT, 'node_modules');
  const hasNodeModules = fs.existsSync(nodeModulesDir);
  if (hasNodeModules && !forceInstall) {
    console.log(
      '\n==> Dependencies already installed (pass --install to reinstall)',
    );
    return;
  }

  const hasLockFile = fs.existsSync(path.join(ROOT, 'package-lock.json'));
  const npmCmd = hasLockFile ? ['ci'] : ['install'];
  run('npm', npmCmd, `Installing dependencies (npm ${npmCmd[0]})`);
}

function ensureAssetDirs() {
  console.log('\n==> Ensuring local assets/ directory layout');
  for (const rel of ['assets/models', 'assets/animations', 'assets/motion']) {
    fs.mkdirSync(path.join(ROOT, rel), { recursive: true });
  }
}

function seedMotionMatchingAssets() {
  const schemaPath = path.join(ROOT, 'assets', 'motion', 'PSS_Locomotion.dschema.json');
  const dbPath = path.join(ROOT, 'assets', 'motion', 'PSD_Locomotion.dmm.json');
  const locoDir = path.join(ROOT, 'assets', 'animations', 'locomotion');
  const alreadySeeded =
    fs.existsSync(schemaPath) &&
    fs.existsSync(dbPath) &&
    fs.existsSync(locoDir) &&
    fs.readdirSync(locoDir).some((f) => f.endsWith('.danim'));

  if (alreadySeeded && !forceSeed) {
    console.log(
      '\n==> Motion Matching default assets already exist (pass --force to regenerate)',
    );
    return;
  }

  run(
    process.execPath,
    [path.join(ROOT, 'tools', 'seed_motion_matching_assets.mjs')],
    'Seeding default Motion Matching locomotion assets',
  );
}

function seedOptionalUeTestAssets() {
  const ueTestDir = path.join(ROOT, 'resource', 'ue_test');
  const hasUeSources =
    fs.existsSync(ueTestDir) &&
    fs.readdirSync(ueTestDir).some((f) => f.toLowerCase().endsWith('.glb'));

  if (!hasUeSources) {
    console.log(
      '\n==> No local resource/ue_test/*.glb found — skipping UE test asset bake.',
    );
    console.log(
      '    (Tip: drop .glb files into resource/ue_test/ and re-run with --force, or drag-and-drop them into the Asset Browser.)',
    );
    return;
  }

  const targetModel = path.join(ROOT, 'assets', 'models', 'SKM_SchoolGirl.glb');
  const targetAnim = path.join(
    ROOT,
    'assets',
    'animations',
    'SchoolGirl_Run_F_Root.danim',
  );
  if (fs.existsSync(targetModel) && fs.existsSync(targetAnim) && !forceSeed) {
    console.log(
      '\n==> UE test assets already baked in assets/ (pass --force to rebake)',
    );
    return;
  }

  run(
    process.execPath,
    [path.join(ROOT, 'tools', 'seed_test_assets.mjs')],
    'Baking optional UE test assets from resource/ue_test/',
  );
}

function main() {
  checkNodeVersion();
  installDependencies();
  ensureAssetDirs();
  seedMotionMatchingAssets();
  seedOptionalUeTestAssets();

  console.log('\n[Dojo Init] Workspace ready!');
  console.log('Next steps:');
  console.log('  npm run build:wasm # Generate the browser runtime (requires Rust and wasm-pack)');
  console.log('  npm run dev        # Start Vite dev server (http://localhost:5173)');
  console.log('  npm run verify:mm  # Verify Motion Matching engine suite');
  console.log('  npm run typecheck  # Run TypeScript type check');
}

main();
