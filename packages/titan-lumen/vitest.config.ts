import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Suites create independent databases, parsers and execution workers.
    // Keep their peak CPU demand bounded when Turbo also runs another suite.
    fileParallelism: false,
    include: ['tests/**/*.{test,spec}.ts', 'src/**/*.{test,spec}.ts'],
    exclude: ['node_modules', 'dist', 'tests/postgres/**'],
    testTimeout: 30000,
    clearMocks: true,
  },
});
