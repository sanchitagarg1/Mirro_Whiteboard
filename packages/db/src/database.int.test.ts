import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boards, boardUpdates, type Database, DatabaseLockedError, openDatabase } from './index';

// PGlite by default. With TEST_DATABASE_URL set (CI does this), the same tests run against real Postgres.
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
const kind = testDatabaseUrl ? 'postgres' : 'pglite';
const silentLogger = { info() {}, warn() {} };

describe(`database (${kind})`, () => {
  let tempDir: string;
  let pgliteDir: string;
  let database: Database;

  const open = () => openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir, logger: silentLogger });

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-db-'));
    pgliteDir = path.join(tempDir, 'pglite');
    database = await open();
  });

  afterAll(async () => {
    await database?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('applies migrations, and applying them again changes nothing', async () => {
    await database.migrate();
    await database.migrate();
    const result = (await database.db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    )) as unknown as { rows: { table_name: string }[] };
    expect(result.rows.map((row) => row.table_name)).toEqual(
      expect.arrayContaining(['boards', 'board_updates', 'board_snapshots', 'board_versions']),
    );
  });

  it('stores Yjs-style bytes unchanged (bytea round trip) and cascades deletes from boards', async () => {
    const boardId = `test-${randomUUID()}`;
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    await database.db.insert(boards).values({ id: boardId, name: 'bytea round trip' });
    await database.db.insert(boardUpdates).values({ boardId, update: bytes });

    const rows = await database.db.select().from(boardUpdates).where(eq(boardUpdates.boardId, boardId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.update).toBeInstanceOf(Uint8Array);
    expect([...(rows[0]?.update ?? [])]).toEqual([...bytes]);

    await database.db.delete(boards).where(eq(boards.id, boardId));
    expect(await database.db.select().from(boardUpdates).where(eq(boardUpdates.boardId, boardId))).toHaveLength(0);
  });

  it('answers ping', async () => {
    await expect(database.ping()).resolves.toBeUndefined();
  });

  it.skipIf(kind !== 'pglite')('refuses a second open of the same PGlite folder', async () => {
    // The lock check runs before PGlite starts, so this fails fast without touching the folder.
    // Cross-process cases (another holder, a holder killed with SIGKILL) are in directory-lock.int.test.ts.
    await expect(open()).rejects.toBeInstanceOf(DatabaseLockedError);
  });

  it.skipIf(kind !== 'pglite')(
    'reopens after close, ignoring a leftover PID lock file even if that PID is alive',
    async () => {
      await database.close();
      // The old PID-file lock could leave `pglite.lock` behind; Windows then reused the PID for another program and
      // the server refused to start. Our parent process is alive and is not Mirro: the file must not matter.
      writeFileSync(`${pgliteDir}.lock`, String(process.ppid));

      database = await open();
      await expect(database.ping()).resolves.toBeUndefined();
      expect(existsSync(`${pgliteDir}.lock`)).toBe(false); // cleaned up
    },
  );
});

describe.runIf(testDatabaseUrl)('Postgres: two instances starting together', () => {
  it('both migrate successfully (advisory lock serialises them)', async () => {
    const [first, second] = await Promise.all([
      openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: 'unused', logger: silentLogger }),
      openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: 'unused', logger: silentLogger }),
    ]);
    try {
      await Promise.all([first.migrate(), second.migrate()]);
      await Promise.all([first.ping(), second.ping()]);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });
});
