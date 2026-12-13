import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';

const [output] = await build({
  configFile: false,
  resolve: {
    alias: { 'dojo/script': fileURLToPath(new URL('../src/engine/scripting/sdk.ts', import.meta.url)) },
  },
  build: {
    write: false,
    target: 'es2022',
    minify: 'esbuild',
    lib: { entry: 'src/game/ink/main.ts', name: 'EmberCrossing', formats: ['iife'] },
  },
});
const js = output.output.find((chunk) => chunk.type === 'chunk').code;
const html = await readFile('ember.html', 'utf8');
const license = await readFile('node_modules/three/LICENSE', 'utf8');
await writeFile(
  'EmberCrossing.html',
  html.replace(
    /<script type="module"[^>]*><\/script>/,
    () =>
      `<!-- Three.js\n${license} -->\n<script>${js.replaceAll(/<\/script/gi, '<\\/script')}</script>`,
  ),
);
