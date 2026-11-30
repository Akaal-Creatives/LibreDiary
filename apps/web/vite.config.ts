import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { visualizer } from 'rollup-plugin-visualizer';
import { compression } from 'vite-plugin-compression2';
import { VitePWA } from 'vite-plugin-pwa';
import { buildRuntimeCaching } from './src/pwa/runtime-caching';
import { webManifest } from './src/pwa/manifest';

const rootPkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf-8')
);

export default defineConfig(({ mode }) => ({
  define: {
    __APP_VERSION__: JSON.stringify(rootPkg.version),
  },
  plugins: [
    vue(),
    compression({ algorithm: 'gzip' }),
    compression({ algorithm: 'brotliCompress' }),
    visualizer({
      filename: 'dist/stats.html',
      gzipSize: true,
      brotliSize: true,
    }),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: webManifest,
      workbox: {
        navigateFallback: '/index.html',
        navigationPreload: true,
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        runtimeCaching: buildRuntimeCaching(
          loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), 'VITE_').VITE_API_URL
        ),
      },
    }),
  ],
  // Module workers: the PDF.js worker is an ES module and is emitted as a .js file
  worker: {
    format: 'es',
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-tiptap',
              test: /@tiptap\//,
              priority: 20,
            },
            {
              name: 'vendor-yjs',
              test: /yjs|@hocuspocus\//,
              priority: 20,
            },
            {
              name: 'vendor-vuestic',
              test: /vuestic-ui/,
              priority: 20,
            },
            {
              name: 'vendor-lowlight',
              test: /lowlight|highlight\.js/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://192.168.225.16:3000',
        changeOrigin: true,
      },
      '/uploads': {
        target: 'http://192.168.225.16:3000',
        changeOrigin: true,
      },
    },
  },
}));
