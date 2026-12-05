import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { dojoAssetsPlugin } from './tools/vite/dojoAssetsPlugin';
import { dojoMcpBridgePlugin } from './tools/vite/dojoMcpBridgePlugin';

export default defineConfig({
  plugins: [react(), dojoAssetsPlugin('assets'), dojoMcpBridgePlugin()],
  resolve: {
    alias: {
      'dojo/script': path.resolve(__dirname, 'src/engine/scripting/sdk.ts'),
    },
  },
  server: {
    port: 5173,
    open: false,
  },
});
