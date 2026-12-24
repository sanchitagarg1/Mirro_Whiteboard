import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests for every workspace, run from the repo root with `npm test`. Fast, no database, no network.
// Integration tests (*.int.test.ts) have their own config: vitest.int.config.ts (`npm run test:int`).
export default defineConfig({
  test: {
    include: ['{apps,packages}/*/src/**/*.test.{ts,tsx}', 'scripts/**/*.test.mjs'],
    exclude: [...configDefaults.exclude, '**/*.int.test.ts'],
    environment: 'node',
  },
});
