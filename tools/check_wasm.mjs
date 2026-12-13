import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { publishDevBundle, withWasmPublishLock } from './build_wasm.mjs';

const pkg = new URL('../src/engine/wasm/pkg/', import.meta.url);
const requiredFiles = ['dojo_web.js', 'dojo_web.d.ts', 'dojo_web_bg.wasm'];
const missingFiles = requiredFiles.filter((name) => {
  const stat = statSync(new URL(name, pkg), { throwIfNoEntry: false });
  return !stat?.isFile() || stat.size === 0;
});

if (missingFiles.length > 0) {
  console.error(`Missing Dojo WASM build output in src/engine/wasm/pkg/: ${missingFiles.join(', ')}.`);
  console.error('Install Rust and wasm-pack, then run `npm run build:wasm` before `npm run dev`.');
  process.exitCode = 1;
} else if (!existsSync(new URL('dojo_web.version', pkg))) {
  // One-time migration for installations built before versioned publication.
  const dir = fileURLToPath(pkg);
  withWasmPublishLock(dir, () => {
    if (existsSync(new URL('dojo_web.version', pkg))) return;
    const pair = ['dojo_web.js', 'dojo_web_bg.wasm'];
    publishDevBundle(new Map(pair.map(name => [name, readFileSync(new URL(name, pkg))])), dir);
  });
}
