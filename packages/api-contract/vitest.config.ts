import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['../test-helpers/helpers/strip-session-env.ts'],
  },
});
