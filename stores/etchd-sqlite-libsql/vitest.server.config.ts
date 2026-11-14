import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/libsql/**/*.test.ts'],
    globalSetup: ['test/libsql/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
