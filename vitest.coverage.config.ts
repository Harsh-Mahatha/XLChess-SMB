import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Combined unit + integration coverage suite (Vitest v8 provider).
export default defineConfig({
  resolve: {
    alias: { '@smb/shared': resolve(import.meta.dirname, 'packages/shared/src/index.ts') },
  },
  test: {
    include: [
      'apps/**/*.test.ts',
      'packages/**/*.test.ts',
      'tests/unit/**/*.test.ts',
      'tests/integration/**/*.test.ts',
    ],
    environment: 'node',
    setupFiles: ['tests/support/no-network.ts'],
    globalSetup: ['tests/integration/db/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 180_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['packages/shared/src/**/*.ts', 'apps/api/src/**/*.ts', 'apps/worker/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/*.d.ts', '**/cli.ts', '**/index.ts'],
    },
  },
});
