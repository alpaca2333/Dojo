import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { dojoAssetsPlugin } from './tools/vite/dojoAssetsPlugin';

export default defineConfig({
  plugins: [react(), dojoAssetsPlugin('assets')],
  server: {
    port: 5173,
    open: false,
  },
});
