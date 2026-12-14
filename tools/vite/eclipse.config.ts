import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { scanAssetsDirectory } from './dojoAssetsPlugin';

// The player uses Dojo's standard WebGPU boot code. Only its static asset closure differs.
export default defineConfig({
  base: './',
  publicDir: false,
  resolve: { alias: { 'dojo/script': path.resolve('src/engine/scripting/sdk.ts') } },
  build: { outDir: 'dist/eclipse', reportCompressedSize: false },
  plugins: [
    react(),
    {
      name: 'eclipse-content',
      generateBundle() {
        const scene = 'scenes/Eclipse.dscene.json';
        const files = new Set([scene, 'data/CameraShakes.dtable.json']);
        const doc = JSON.parse(fs.readFileSync(`assets/${scene}`, 'utf8'));
        for (const entity of doc.entities)
          for (const component of entity.components) {
            if (component.type !== 'modelMesh') continue;
            files.add(component.props.asset);
            files.add(component.props.asset.replace(/\.glb$/, '.dmesh.json'));
          }
        for (const name of fs.readdirSync('assets/vfx/Eclipse')) {
          if (name.endsWith('.dvfx.json')) files.add(`vfx/Eclipse/${name}`);
        }
        const catalog = scanAssetsDirectory(path.resolve('assets'));
        catalog.entries = catalog.entries.filter((entry) => files.has(entry.path));
        catalog.folders = catalog.folders.filter(
          (folder) => !folder || catalog.entries.some((entry) => entry.path.startsWith(`${folder}/`)),
        );
        this.emitFile({
          type: 'asset',
          fileName: 'play.py',
          source: fs.readFileSync('tools/play_eclipse.py'),
        });
        for (const file of files) {
          const source = fs.readFileSync(path.join('assets', file));
          if (!source.length) throw Error(`Empty game asset: ${file}`);
          this.emitFile({ type: 'asset', fileName: `assets/${file}`, source });
        }
        this.emitFile({ type: 'asset', fileName: 'assets/catalog.json', source: JSON.stringify(catalog) });
      },
    },
  ],
});
