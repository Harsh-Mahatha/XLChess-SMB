import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// End-to-end lifecycle & failure tests (real API + real Postgres + local fakes).
export default defineConfig({
  resolve: {
    alias: { '@smb/shared': resolve(import.meta.dirname, 'packages/shared/src/index.ts') },
  },
  test: {
    include: ['tests/end-to-end/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/support/no-network.ts'],
    globalSetup: ['tests/integration/db/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
