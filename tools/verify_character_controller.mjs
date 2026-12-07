/**
 * CharacterController step-up / grounding regression suite.
 *
 * Delegates to the native Rust `dojo-physics` test suite (60/90/120/144/240Hz
 * staircase climb, anti-speed-amplification, MAX_STEP_HEIGHT blocking, flat
 * floor grounding, ledge drop, and sensor trigger overlap).
 *
 * Usage: npm run verify:cc
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const cargoBin = process.env.HOME ? path.join(process.env.HOME, '.cargo', 'bin') : '';
const nextPath = cargoBin
  ? `${cargoBin}${path.delimiter}${process.env.PATH ?? ''}`
  : (process.env.PATH ?? '');

const res = spawnSync(
  'cargo',
  ['test', '-p', 'dojo-physics', '--', '--nocapture'],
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
