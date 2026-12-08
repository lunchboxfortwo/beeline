import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['../test-helpers/helpers/strip-session-env.ts'],
    include: ['src/**/*.test.ts'],
  },
});
