// Exercise the exact vendored scheduler helpers without compiling Bevy or requiring a GPU.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = path.join(root, '.tmp', 'verify-pipeline-budget');
fs.mkdirSync(temp, { recursive: true });
const source = path.join(root, 'vendor/bevy_render/src/render_resource/pipeline_creation_queue.rs');
const wrapper = path.join(temp, 'tests.rs');
const binary = path.join(temp, process.platform === 'win32' ? 'tests.exe' : 'tests');
fs.writeFileSync(wrapper, `#[path = ${JSON.stringify(source)}]\nmod pipeline_creation_queue;\n`);
const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp };
if (env.CARGO_HOME) env.PATH = `${path.join(env.CARGO_HOME, 'bin')}${path.delimiter}${env.PATH ?? ''}`;
for (const [command, args] of [
  [process.env.RUSTC || 'rustc', ['--edition=2024', '--test', wrapper, '-o', binary]],
  [binary, []],
]) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
