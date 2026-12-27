import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { typescriptLibrariesVitePlugin } from '../lumen-ast/build/typescript-libraries.js';

export default defineConfig({
  plugins: [typescriptLibrariesVitePlugin()],
  resolve: {
    alias: [{ find: /^@omnitron-dev\/lumen-ast$/, replacement: resolve(import.meta.dirname, '../lumen-ast/src/index.ts') }],
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.{test,spec}.ts', 'src/**/*.{test,spec}.ts'],
    exclude: ['node_modules', 'dist'],
    testTimeout: 30000,
    clearMocks: true,
  },
});
