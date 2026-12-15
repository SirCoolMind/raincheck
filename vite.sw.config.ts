import { defineConfig } from 'vite';

// Second build: the service worker's reminder code (src/sw/reminder.ts) as one classic script,
// dist/sw-reminder.js, which public/sw.js loads with importScripts. Runs after the app build.
export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    target: 'es2022',
    sourcemap: false,
    minify: process.env.RC_NOMINIFY ? false : 'esbuild',
    lib: { entry: 'src/sw/reminder.ts', formats: ['iife'], name: 'rcReminder', fileName: () => 'sw-reminder.js' },
  },
});
