import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { dojoAssetsPlugin } from './tools/vite/dojoAssetsPlugin';
import { dojoMcpBridgePlugin } from './tools/vite/dojoMcpBridgePlugin';
import { dojoWasmHmrPlugin } from './tools/vite/dojoWasmHmrPlugin';

export default defineConfig({
  build: { rollupOptions: { input: { editor: 'index.html', ember: 'ember.html' } } },
  plugins: [react(), dojoAssetsPlugin('assets'), dojoMcpBridgePlugin(), dojoWasmHmrPlugin()],
  resolve: {
    alias: {
      'dojo/script': path.resolve(__dirname, 'src/engine/scripting/sdk.ts'),
    },
  },
  server: {
    port: 5173,
    open: false,
    // On the mounted workspace, a change can arrive after truncate but before the write.
    // Don't invalidate and re-transform a module while its contents are still changing.
    watch: {
      ignored: ['**/.tmp/**', '**/target/**'],
      awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 50 },
    },
  },
});
