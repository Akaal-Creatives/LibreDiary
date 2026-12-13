import { defineConfig } from 'vitest/config';

// SPIKE (LD-19.1), never merged. Run: pnpm exec vitest run --config spike/vitest.config.ts
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['spike/**/*.test.ts'],
    testTimeout: 20000,
    fileParallelism: false,
  },
});
