import { readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';
import { reactClientEntries } from '../../scripts/react-client-entries.mjs';
import manifest from './package.json';

export default defineConfig([
  // Main library build (React components)
  {
    entry: {
      index: 'src/index.ts',
      'theme/index': 'src/theme/index.ts',
      'identity/index': 'src/identity/index.ts',
      'core/index': 'src/core/index.ts',
      'core/ltr': 'src/core/ltr.tsx',
      'ui/index': 'src/ui/index.ts',
      'icons/index': 'src/icons/index.ts',
      'registry/index': 'src/registry/index.ts',
      'layouts/index': 'src/layouts/index.ts',
      'blocks/index': 'src/blocks/index.ts',
      'auth/index': 'src/auth/index.ts',
      'types/index': 'src/types/index.ts',
      'state/index': 'src/state/index.ts',
      'hooks/index': 'src/hooks/index.ts',
      'netron/index': 'src/netron/index.ts',
      'forms/index': 'src/forms/index.ts',
      'accessibility/index': 'src/accessibility/index.ts',
      'http/index': 'src/http/index.ts',
      'update-monitor/index': 'src/update-monitor/index.ts',
      'utils/format-crypto': 'src/utils/format-crypto.ts',
      // Every public component subpath has a matching JS build entry and declaration.
      'components/admin-filters/index': 'src/components/admin-filters/index.ts',
      'components/admin-filters/status-chip': 'src/components/admin-filters/status-chip.tsx',
      'components/admin-filters/admin-data-table': 'src/components/admin-filters/admin-data-table.tsx',
      'components/alert/index': 'src/components/alert/index.ts',
      'components/animate/index': 'src/components/animate/index.ts',
      'components/breadcrumbs/index': 'src/components/breadcrumbs/index.ts',
      'components/card/index': 'src/components/card/index.ts',
      'components/chart/index': 'src/components/chart/index.ts',
      'components/command-palette/index': 'src/components/command-palette/index.ts',
      'components/confirm-dialog/index': 'src/components/confirm-dialog/index.ts',
      'components/content-renderer/index': 'src/components/content-renderer/index.ts',
      'components/markdown-view/index': 'src/components/markdown-view/index.tsx',
      'components/tiptap-renderer/index': 'src/components/tiptap-renderer/index.ts',
      'components/empty-content/index': 'src/components/empty-content/index.ts',
      'components/error-boundary/index': 'src/components/error-boundary/index.ts',
      'components/field/field-upload': 'src/components/field/field-upload.tsx',
      // Isolate the named field export from the aggregate Field namespace,
      // which also imports the calendar, editor and file upload dependencies.
      'internal/field-autocomplete': 'src/components/field/field-autocomplete.tsx',
      'components/image/index': 'src/components/image/index.ts',
      'components/label/index': 'src/components/label/index.ts',
      'components/loading-screen/index': 'src/components/loading-screen/index.ts',
      'components/navigation-progress/index': 'src/components/navigation-progress/index.ts',
      'components/page-content/index': 'src/components/page-content/index.ts',
      'components/popover/index': 'src/components/popover/index.ts',
      'components/search-input/index': 'src/components/search-input/index.ts',
      'components/scroll-to-top/index': 'src/components/scroll-to-top/index.ts',
      'components/skeleton/index': 'src/components/skeleton/index.ts',
      'components/snackbar/index': 'src/components/snackbar/index.ts',
      'components/stepper/index': 'src/components/stepper/index.ts',
      'components/table/index': 'src/components/table/index.ts',
      'components/tabs/index': 'src/components/tabs/index.ts',
      'components/index': 'src/components/index.ts',
      'components/map/index': 'src/components/map/index.ts',
      'components/doc-layout/index': 'src/components/doc-layout/index.ts',
      'components/research/index': 'src/components/research/index.ts',
      // Keep the existing parser export in a chunk independent of the React
      // reader and its renderer. This build entry is not a public subpath.
      'internal/research-parser': 'src/components/research/parse.ts',
      'components/research-editor/index': 'src/components/research-editor/index.ts',
      'components/knowledge-graph/index': 'src/components/knowledge-graph/index.ts',
      'components/editor/index': 'src/components/editor/index.ts',
      'components/editor/plain': 'src/components/editor/plain.tsx',
      // Keep reaction displays independent of picker data, search and virtualization.
      'components/emoji/index': 'src/components/emoji/index.ts',
      'components/emoji-picker/index': 'src/components/emoji-picker/index.ts',
    },
    loader: {
      // Bundle the bundled emoji-data JSON as a code-split asset so it
      // ships with the emoji-picker chunk rather than every dep tree.
      '.json': 'json',
      '.woff2': 'file',
      '.woff': 'file',
      '.ttf': 'file',
    },
    format: ['esm'],
    // Declarations come from `tsc -p tsconfig.build.json` — see that file.
    dts: false,
    splitting: true,
    sourcemap: true,
    clean: true,
    treeshake: true,
    minify: false,
    // Ship just the Markdown math tokenizer. Its unused HTML renderer pins
    // an older KaTeX; Prism renders equations with its own declared KaTeX.
    noExternal: [...manifest.tsup.noExternal, '@mui/material/Tabs'],
    // Publish the scroll fix with both Prism Tabs exports. Reuse the consumer's
    // MUI theme, defaults and scroll buttons through their normal public entries.
    esbuildPlugins: [{
      name: 'mui-tabs-shared-imports',
      setup(build) {
        // Node can preserve a workspace link while esbuild follows the link.
        // Compare physical directories before sharing this copy's MUI providers.
        const tabsDirectory = realpathSync(dirname(fileURLToPath(import.meta.resolve('@mui/material/Tabs'))));
        const shared = /^\.\.\/(zero-styled|DefaultPropsProvider|TabScrollButton)\/index\.mjs$/;
        build.onResolve({ filter: shared }, ({ path, importer }) => {
          if (realpathSync(dirname(importer)) === tabsDirectory) {
            return { path: `@mui/material/${path.split('/')[1]}`, external: true };
          }
          return undefined;
        });
      },
    }],
    external: [
      'react',
      'react-dom',
      'react-router-dom',
      '@mui/material',
      '@mui/icons-material',
      '@mui/system',
      '@mui/x-data-grid',
      '@mui/x-date-pickers',
      '@emotion/react',
      '@emotion/styled',
      '@emotion/cache',
      'zustand',
      'zustand/middleware',
      'zustand/middleware/immer',
      'immer',
      'zod',
      'react-hook-form',
    ],
    esbuildOptions(options) {
      options.jsx = 'automatic';
    },
    plugins: [
      reactClientEntries((entry: string) =>
        !['http/index', 'update-monitor/index', 'utils/format-crypto', 'registry/index', 'types/index', 'internal/research-parser'].includes(entry)),
      {
        name: 'maplibre-module-worker',
        // The browser chunks use a relative URL, including builds with a custom output directory.
        async buildEnd() {
          const worker = 'maplibre-gl-worker.mjs';
          const source = await readFile(new URL(import.meta.resolve('maplibre-gl/dist/maplibre-gl-worker.mjs')), 'utf8');
          // Only the worker ships with Prism. Drop its final reference to the upstream debug archive.
          const script = source.replace(/\n\/\/# sourceMappingURL=maplibre-gl-worker\.mjs\.map(?:\r?\n)?$/, '\n');
          await writeFile(join(this.options.outDir, worker), script);
        },
      },
    ],
  },
  // CLI build (Node.js)
  {
    entry: {
      'cli/index': 'src/cli/index.ts',
    },
    format: ['esm'],
    // Declarations come from `tsc -p tsconfig.build.json` — see that file.
    dts: false,
    splitting: false,
    sourcemap: true,
    clean: false, // Don't clean on second build
    treeshake: true,
    minify: false,
    platform: 'node',
    target: 'node22',
    // CLI needs these bundled or available at runtime
    external: ['commander'],
    noExternal: [
      // Bundle internal modules
    ],
  },
]);
