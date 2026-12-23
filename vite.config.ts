/// <reference types="vitest" />
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    test: {
      globals: true,
      environment: 'node',
      include: ['src/**/*.test.{ts,tsx}'],
      // The document tests dynamically import pdf-lib/docx/exceljs inside the
      // test body and then do PDF/ZIP work. Cold imports are
      // 1-3.5s on an idle machine but exceed the 5s default once several
      // vitest workers transform those packages at the same time (observed
      // 5.1-10.2s while a second suite was running). 20s is ~2x the worst
      // observed legitimate run and still fails a genuine hang quickly.
      testTimeout: 20_000,
      hookTimeout: 20_000,
      // Default is one fork per CPU minus one (7 here). Each fork transforms
      // the heavy renderer graph itself; capping concurrency at 50% keeps CPU
      // for the tests that actually render. Warm full-suite time on an 8-core
      // Windows machine moved from ~22s to ~25s; cold time is transform-bound
      // either way, so the reduced contention is the better trade.
      maxWorkers: '50%',
    },
    base: '/',
    plugins: [
      react(),
      tailwindcss(),
    ],
    build: {
      target: 'es2022',
      reportCompressedSize: false,
      // Low-end mobile devices: smaller parallel chunks parse faster and let
      // the chat UI shell hydrate before heavy vendor code is ever needed.
      chunkSizeWarningLimit: 900,
      rollupOptions: {
        output: {
          // Function form (robust to transitive deps — never errors on a
          // module that isn't in the graph). Smaller parallel chunks parse
          // faster on low-end mobile CPUs, and stable vendor chunks keep
          // their cache across app releases.
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            // Keep React shared and out of feature vendor chunks.
            if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendorreact';
            // Diagrams are only needed when a ```mermaid fence renders. Only pin
            // mermaid's ENTRY module — its diagram chunks split themselves
            // dynamically (cytoscape, dagre, per-diagram chunks) and must stay
            // separate or first mermaid render would download one 3 MB file.
            if (/node_modules[\\/]mermaid[\\/]dist[\\/]mermaid\.esm/.test(id)) return 'vendordiagrams';
            // Markdown pipeline + its unified/remark/rehype ecosystem.
            if (
              id.includes('react-markdown') ||
              id.includes('remark-') ||
              id.includes('rehype-') ||
              id.includes('unified') ||
              id.includes('mdast') ||
              id.includes('micromark') ||
              id.includes('hast') ||
              id.includes('unist') ||
              id.includes('vfile') ||
              id.includes('property-information') ||
              id.includes('web-namespaces') ||
              id.includes('space-separated-tokens') ||
              id.includes('comma-separated-tokens') ||
              id.includes('trim-lines') ||
              id.includes('zwitch') ||
              id.includes('decode-named-character-reference') ||
              id.includes('character-entities') ||
              id.includes('decimal.js')
            ) return 'vendormarkdown';
            // Animation runtime
            if (id.includes('/motion') || id.includes('framer-motion')) return 'vendormotion';
            // Auth + database SDKs: big, stable, and cacheable — keep them
            // out of the app chunk so app-code releases don't invalidate them.
            if (id.includes('@supabase')) return 'vendorsupabase';
            return undefined;
          },
        },
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true,
      watch: {
        ignored: ['**/dist-electron/**', '**/.agents/**', '**/src-tauri/target/**', '**/resources/python-packages/**']
      },
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
