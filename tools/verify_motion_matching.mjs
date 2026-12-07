/**
 * Motion Matching & animation regression suite.
 *
 * Delegates to the native Rust `dojo-anim` test suite (`.danim` decoding,
 * schema compilation, MAD normalization, Jacobi PCA, KD-Tree kNN exactness,
 * TrajectoryPredictor, C2 PoseInertializer, FootIK/FootLock, and E2E locomotion).
 *
 * Usage: npm run verify:mm
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const cargoBin = process.env.HOME ? path.join(process.env.HOME, '.cargo', 'bin') : '';
const nextPath = cargoBin
  ? `${cargoBin}${path.delimiter}${process.env.PATH ?? ''}`
  : (process.env.PATH ?? '');

const res = spawnSync(
  'cargo',
  ['test', '-p', 'dojo-anim', '--', '--nocapture'],
  {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: { ...process.env, PATH: nextPath },
  },
);

if (res.error) {
  console.error('VERIFICATION FAILED:', res.error.message);
  process.exit(1);
}

process.exit(res.status ?? 1);
