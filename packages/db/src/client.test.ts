import { describe, expect, it } from 'vitest';
import { describePostgresUrl, openDatabase } from './client';

// No database is needed: a pg pool does not connect until the first query.
const unreachable = 'postgres://nobody:secret@127.0.0.1:1/none';
const silentLogger = { info() {}, warn() {} };

describe('openDatabase (Postgres) without connecting', () => {
  it('close() can be called more than once (CI regression: "Called end on pool more than once")', async () => {
    const database = await openDatabase({ databaseUrl: unreachable, pgliteDir: 'unused', logger: silentLogger });
    await database.close();
    await expect(database.close()).resolves.toBeUndefined();
  });

  it('never exposes credentials in its location', async () => {
    const database = await openDatabase({ databaseUrl: unreachable, pgliteDir: 'unused', logger: silentLogger });
    expect(database.location).toBe('127.0.0.1:1/none');
    await database.close();
  });
});

describe('describePostgresUrl', () => {
  it.each([
    ['postgres://user:pw@db.example.com:5432/mirro', 'db.example.com:5432/mirro'],
    ['postgresql://db.example.com/mirro', 'db.example.com/mirro'],
    ['not a url', '(unparseable DATABASE_URL)'],
  ])('%s -> %s', (input, expected) => {
    expect(describePostgresUrl(input)).toBe(expected);
  });
});
