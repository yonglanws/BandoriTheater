import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * BandoriTheater renderer build config.
 *
 * - `base: './'` so the built bundle works when served from any `/bridge/bin`
 *   style loopback prefix under Direct Chromium.
 * - `outDir: 'dist/renderer'` matches `npm run build:web` + host static routes.
 * - The Live2D SDK (`live2d.min.js`) is NEVER bundled: it is injected at
 *   runtime by the host as a classic `<script>` after `bridgeClient.init()`
 *   resolves `cubism2SdkUrl`.
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  appType: 'spa',
  publicDir: false,
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    target: 'chrome120',
    sourcemap: true,
    minify: 'esbuild',
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      input: {
        index: 'index.html',
      },
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
  preview: {
    port: 4173,
  },
});
