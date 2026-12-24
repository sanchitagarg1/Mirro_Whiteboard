import { defineConfig } from 'drizzle-kit';

// `npm run db:generate` compares src/schema.ts with the last migration and writes the next SQL file to ./drizzle.
// No database connection is needed. The same SQL runs on PGlite and on real Postgres.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './drizzle',
});
