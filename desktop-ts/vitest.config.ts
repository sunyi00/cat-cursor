import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // CI Windows runners are slower than local dev machines; heavy matrix tests run 10-30s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
