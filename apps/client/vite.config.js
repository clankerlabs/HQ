// apps/client/vite.config.js -- the app builds to dist/: index.html (the SPA shell
// every route is served) and hashed files under /assets/, which the Pages
// worker (pages/_worker.js) guards as the one asset namespace.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const here = path.dirname(fileURLToPath(import.meta.url));
// WHO this replica is lives in ../../replica.json (one file a fork edits).
const replica = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'replica.json'), 'utf8'));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __DOCS_URL__: JSON.stringify(replica.docsUrl) },
  resolve: {
    alias: { '@': path.join(here, 'src') },
    // The shared kit (@clankerlabs/common, linked from outside this folder) imports these as bare
    // names: resolve every one from THIS install, so the app holds one copy of each (one React).
    dedupe: ['react', 'react-dom', 'radix-ui', 'vaul', 'sonner', 'lucide-react', 'clsx', 'tailwind-merge', 'class-variance-authority'],
  },
  build: { outDir: 'dist', assetsDir: 'assets', sourcemap: false, chunkSizeWarningLimit: 900 },
  server: { port: 8081 },
});
