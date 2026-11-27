import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      'node:crypto': fileURLToPath(
        new URL('./src/platform/empty-module.js', import.meta.url),
      ),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    lib: {
      entry: fileURLToPath(new URL('./src/mobile.main.ts', import.meta.url)),
      name: 'LaikaIos',
      formats: ['iife'],
      fileName: () => 'laika.ios.bundle.js',
    },
  },
});
