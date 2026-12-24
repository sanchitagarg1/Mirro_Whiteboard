import { defineConfig } from 'vitest/config';

// Integration tests: real database, real server process. `npm run test:int`.
// PGlite by default; set TEST_DATABASE_URL=postgres://... to run the same tests against real Postgres (CI does both).
export default defineConfig({
  test: {
    include: ['{apps,packages}/*/src/**/*.int.test.ts'],
    environment: 'node',
    // Creating a new PGlite database runs initdb inside WebAssembly, which takes several seconds.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
