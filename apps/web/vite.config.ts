import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createServiceProxy } from './dev-proxy';
import { pagesWebFonts } from './web-fonts';

const staticDemo = process.env.VITE_STATIC_DEMO === 'true';

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? '/',
  plugins: [pagesWebFonts(staticDemo), react()],
  build: {
    // Keep the hosted demo separate from the live bundle packaged by Electron.
    outDir: staticDemo ? 'dist-pages' : 'dist',
  },
  server: {
    port: 4174,
    strictPort: false,
    proxy: {
      '/api': createServiceProxy(process.env.WATCHDOG_PROXY_TARGET ?? 'http://127.0.0.1:48920'),
    },
  },
});
