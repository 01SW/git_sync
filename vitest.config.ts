import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Run test files sequentially: several suites spawn git repositories and
    // local smtp/http servers, so serial execution keeps them deterministic.
    fileParallelism: false,
    maxWorkers: 1,
    reporters: ['default'],
  },
});
