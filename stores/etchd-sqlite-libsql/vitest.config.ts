import { defineConfig } from 'vitest/config';
// The libSQL tests drop and recreate tables, so files must not share a server at the same time.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], fileParallelism: false, testTimeout: 30000, hookTimeout: 30000 },
});
