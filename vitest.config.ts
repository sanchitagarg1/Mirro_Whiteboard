import { defineConfig } from 'vitest/config';

// Unit tests for every workspace, run from the repo root with `npm test`.
// Integration and browser tests get their own configs in later phases.
export default defineConfig({
  test: {
    include: ['{apps,packages}/*/src/**/*.test.{ts,tsx}'],
    environment: 'node',
  },
});
