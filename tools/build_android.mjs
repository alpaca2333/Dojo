#!/usr/bin/env node
/**
 * End-to-end Android ARM64 APK packager for Dojo Engine (Bevy + wgpu + V8 JIT).
 *
 * Usage:
 *   npm run pack:android
 *   node tools/build_android.mjs --entry scenes/Playground.dscene.json --out dist-android --name DojoGame [--release] [--skip-rust]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const androidDir = path.join(repoRoot, 'android');

function parseArgs(argv) {
  const opts = {
    entry: 'scenes/AsterPort.dscene.json',
    out: path.join(repoRoot, 'dist-android'),
    name: 'DojoGame',
    releaseApk: false,
    rustDebug: false,
    skipRust: false,
    skipPak: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--entry' && argv[i + 1]) opts.entry = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(repoRoot, argv[++i]);
    else if (a === '--name' && argv[i + 1]) opts.name = argv[++i];
    else if (a === '--release') opts.releaseApk = true;
    else if (a === '--rust-debug') opts.rustDebug = true;
    else if (a === '--skip-rust') opts.skipRust = true;
    else if (a === '--skip-pak') opts.skipPak = true;
  }
  return opts;
}

function firstExisting(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    cwd: opts.cwd || repoRoot,
    env: opts.env || process.env,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed with exit code ${res.status}: ${cmd} ${args.join(' ')}`);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const defaultToolDir = '/data/super-agent-dev/dojo-cache/android-toolchain';
  const toolDir = process.env.DOJO_ANDROID_TOOLCHAIN || defaultToolDir;

  const javaHome = firstExisting([
    process.env.JAVA_HOME,
    path.join(toolDir, 'jdk-17'),
  ]);
  const androidHome = firstExisting([
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(toolDir, 'android-sdk'),
  ]);
  const ndkHome = firstExisting([
    process.env.ANDROID_NDK_HOME,
    androidHome ? path.join(androidHome, 'ndk', '27.2.12479018') : null,
  ]);
  const v8Dir = firstExisting([
    process.env.V8_ANDROID_DIR,
    path.join(toolDir, 'v8-android'),
  ]);
  const gradleBin = firstExisting([
    process.env.GRADLE_BIN,
    path.join(toolDir, 'gradle', 'bin', 'gradle'),
  ]) || 'gradle';

  if (!javaHome) throw new Error('JAVA_HOME (JDK 17) not found.');
  if (!androidHome) throw new Error('ANDROID_HOME not found.');
  if (!ndkHome) throw new Error('ANDROID_NDK_HOME (NDK 27) not found.');
  if (!v8Dir) throw new Error('V8_ANDROID_DIR not found.');

  const cacheRoot =
    process.env.DOJO_CACHE_ROOT || '/data/super-agent-dev/dojo-cache/dojo-dev';
  const gradleUserHome =
    process.env.GRADLE_USER_HOME || path.join(cacheRoot, 'gradle-home');
  const androidBuildDir =
    process.env.DOJO_ANDROID_BUILD_DIR || path.join(cacheRoot, 'android-build');
  fs.mkdirSync(gradleUserHome, { recursive: true });
  fs.mkdirSync(androidBuildDir, { recursive: true });

  const env = {
    ...process.env,
    JAVA_HOME: javaHome,
    ANDROID_HOME: androidHome,
    ANDROID_SDK_ROOT: androidHome,
    ANDROID_NDK_HOME: ndkHome,
    V8_ANDROID_DIR: v8Dir,
    GRADLE_USER_HOME: gradleUserHome,
    DOJO_ANDROID_BUILD_DIR: androidBuildDir,
    PATH: [
      path.join(javaHome, 'bin'),
      path.join(toolDir, 'gradle', 'bin'),
      path.join(androidHome, 'platform-tools'),
      '/root/.local/share/dojo-toolchain/cargo/bin',
      process.env.PATH || '',
    ].join(path.delimiter),
  };

  const assetsOutDir = path.join(androidDir, 'app', 'src', 'main', 'assets');
  const jniLibsRoot = path.join(androidDir, 'app', 'src', 'main', 'jniLibs');
  const arm64LibsDir = path.join(jniLibsRoot, 'arm64-v8a');
  fs.mkdirSync(assetsOutDir, { recursive: true });
  fs.mkdirSync(arm64LibsDir, { recursive: true });

  console.log('=== Dojo Android ARM64 Packager ===');
  console.log(`  Entry scene : ${opts.entry}`);
  console.log(`  Output dir  : ${opts.out}`);
  console.log(`  JDK         : ${javaHome}`);
  console.log(`  Android SDK : ${androidHome}`);
  console.log(`  Android NDK : ${ndkHome}`);
  console.log(`  V8 JIT      : ${v8Dir}`);

  // 1. Package assets + bundled TS scripts into android/app/src/main/assets/game.dpak
  if (!opts.skipPak) {
    run(
      'cargo',
      [
        'run',
        '-p',
        'dojo-cli',
        '--',
        'pack',
        '--target',
        'android',
        '--entry',
        opts.entry,
        '--out',
        assetsOutDir,
        '--name',
        opts.name,
      ],
      { env },
    );
  }

  // 2. Cross-compile libdojo_player.so for arm64-v8a with 16KB page-size alignment
  if (!opts.skipRust) {
    const rustEnv = {
      ...env,
      RUSTFLAGS: [env.RUSTFLAGS || '', '-C link-arg=-Wl,-z,max-page-size=16384']
        .filter(Boolean)
        .join(' '),
    };
    const ndkArgs = [
      'ndk',
      '-t',
      'arm64-v8a',
      '-P',
      '26',
      '-o',
      jniLibsRoot,
      'build',
      '-p',
      'dojo-player',
      '--lib',
    ];
    if (!opts.rustDebug) ndkArgs.push('--release');
    run('cargo', ndkArgs, { env: rustEnv });
  }

  // 3. Stage libv8android.so and libc++_shared.so beside libdojo_player.so
  const v8SoSrc = path.join(v8Dir, 'jni', 'arm64-v8a', 'libv8android.so');
  const cxxSoSrc = firstExisting([
    path.join(ndkHome, 'toolchains', 'llvm', 'prebuilt', 'linux-x86_64', 'sysroot', 'usr', 'lib', 'aarch64-linux-android', 'libc++_shared.so'),
    path.join(ndkHome, 'toolchains', 'llvm', 'prebuilt', 'darwin-x86_64', 'sysroot', 'usr', 'lib', 'aarch64-linux-android', 'libc++_shared.so'),
    path.join(ndkHome, 'toolchains', 'llvm', 'prebuilt', 'windows-x86_64', 'sysroot', 'usr', 'lib', 'aarch64-linux-android', 'libc++_shared.so'),
  ]);
  if (!fs.existsSync(v8SoSrc)) throw new Error(`Missing libv8android.so at ${v8SoSrc}`);
  if (!cxxSoSrc) throw new Error(`Missing libc++_shared.so in NDK ${ndkHome}`);

  fs.copyFileSync(v8SoSrc, path.join(arm64LibsDir, 'libv8android.so'));
  fs.copyFileSync(cxxSoSrc, path.join(arm64LibsDir, 'libc++_shared.so'));
  console.log('\nStaged arm64-v8a JNI libs:', fs.readdirSync(arm64LibsDir).join(', '));

  // 4. Write local.properties and build APK via Gradle
  const escapedSdk = androidHome.replace(/\\/g, '\\\\');
  fs.writeFileSync(path.join(androidDir, 'local.properties'), `sdk.dir=${escapedSdk}\n`);

  const variant = opts.releaseApk ? 'release' : 'debug';
  const task = opts.releaseApk ? 'assembleRelease' : 'assembleDebug';
  run(gradleBin, ['--no-daemon', task], { cwd: androidDir, env });

  // 5. Copy final APK into dist-android/ and verify critical entries are non-empty
  const builtApk = path.join(
    androidBuildDir,
    'app',
    'outputs',
    'apk',
    variant,
    `app-${variant}.apk`,
  );
  if (!fs.existsSync(builtApk)) {
    throw new Error(`Expected APK not found at ${builtApk}`);
  }
  fs.mkdirSync(opts.out, { recursive: true });
  const finalApk = path.join(opts.out, `${opts.name}-${variant}.apk`);
  fs.copyFileSync(builtApk, finalApk);

  const checkZip = spawnSync('unzip', ['-l', finalApk], { encoding: 'utf8' });
  if (checkZip.status === 0) {
    const required = [
      'lib/arm64-v8a/libdojo_player.so',
      'lib/arm64-v8a/libv8android.so',
      'lib/arm64-v8a/libc++_shared.so',
      'assets/game.dpak',
      'classes.dex',
    ];
    for (const entry of required) {
      const line = checkZip.stdout
        .split('\n')
        .find((l) => l.trim().endsWith(` ${entry}`));
      const size = line ? Number(line.trim().split(/\s+/)[0]) : 0;
      if (!Number.isFinite(size) || size <= 0) {
        throw new Error(
          `APK integrity check failed: entry "${entry}" is missing or 0 bytes in ${finalApk}`,
        );
      }
    }
  }

  const sizeMb = (fs.statSync(finalApk).size / (1024 * 1024)).toFixed(2);
  console.log(`\nAndroid APK built & verified successfully: ${finalApk} (${sizeMb} MB)`);
}

main();
