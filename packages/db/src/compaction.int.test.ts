import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boardSnapshots, boards, boardUpdates, compactBoard, type Database, openDatabase } from './index';

/**
 * Compaction's bookkeeping (section 5) at the storage level, with plain bytes instead of Yjs (the sync server's
 * tests cover the Yjs merge): one transaction writes the snapshot and deletes exactly the rows it read.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
const kind = testDatabaseUrl ? 'postgres' : 'pglite';
const silentLogger = { info() {}, warn() {} };
let tempDir: string;
let database: Database;

/** A merge that keeps every byte, so the snapshot shows exactly which rows went into it. */
const concat = (snapshot: Uint8Array | null, updates: Uint8Array[]) =>
  Uint8Array.from([...(snapshot ?? []), ...updates.flatMap((update) => [...update])]);

let boardCounter = 0;
async function newBoard(): Promise<string> {
  const id = `compaction-${++boardCounter}-${Date.now()}`;
  await database.db.insert(boards).values({ id, name: 'test' });
  return id;
}

const rowsOf = async (boardId: string) =>
  (
    await database.db
      .select({ id: boardUpdates.id, update: boardUpdates.update })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, boardId))
      .orderBy(asc(boardUpdates.id))
  ).map((row) => ({ id: row.id, bytes: [...row.update] }));

const snapshotOf = async (boardId: string) => {
  const [row] = await database.db.select().from(boardSnapshots).where(eq(boardSnapshots.boardId, boardId));
  return row ? [...row.state] : null;
};

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-compaction-'));
  database = await openDatabase({
    databaseUrl: testDatabaseUrl,
    pgliteDir: path.join(tempDir, 'pglite'),
    logger: silentLogger,
  });
  await database.migrate();
});

afterAll(async () => {
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

describe(`compaction (${kind})`, () => {
  it('writes the merged snapshot and deletes exactly the rows it read; a later compaction builds on the snapshot', async () => {
    const boardId = await newBoard();
    for (const byte of [1, 2, 3])
      await database.db.insert(boardUpdates).values({ boardId, update: Uint8Array.of(byte) });
    expect(await compactBoard(database.db, boardId, concat)).toEqual({ rows: 3, bytes: 3 });
    expect(await snapshotOf(boardId)).toEqual([1, 2, 3]);
    expect(await rowsOf(boardId)).toEqual([]);

    for (const byte of [4, 5]) await database.db.insert(boardUpdates).values({ boardId, update: Uint8Array.of(byte) });
    await compactBoard(database.db, boardId, concat);
    expect(await snapshotOf(boardId)).toEqual([1, 2, 3, 4, 5]);
    expect(await compactBoard(database.db, boardId, concat)).toEqual({ rows: 0, bytes: 5 }); // nothing to do
  });

  it('touches only its own board', async () => {
    const mine = await newBoard();
    const other = await newBoard();
    await database.db.insert(boardUpdates).values([
      { boardId: mine, update: Uint8Array.of(7) },
      { boardId: other, update: Uint8Array.of(8) },
    ]);
    await compactBoard(database.db, mine, concat);
    expect((await rowsOf(other)).map((row) => row.bytes)).toEqual([[8]]);
    expect(await snapshotOf(other)).toBeNull();
  });

  it('a failing merge changes nothing (one transaction)', async () => {
    const boardId = await newBoard();
    await database.db.insert(boardUpdates).values({ boardId, update: Uint8Array.of(9) });
    await expect(
      compactBoard(database.db, boardId, () => {
        throw new Error('merge failed');
      }),
    ).rejects.toThrow('merge failed');
    expect((await rowsOf(boardId)).map((row) => row.bytes)).toEqual([[9]]);
    expect(await snapshotOf(boardId)).toBeNull();
  });

  // Needs two real connections: one transaction holds an insert open while compaction runs on another.
  it.runIf(testDatabaseUrl)(
    'an insert that took a lower id but commits after the read survives (never "delete id <= max")',
    async () => {
      const boardId = await newBoard();
      const slow = new pg.Client({ connectionString: testDatabaseUrl });
      await slow.connect();
      try {
        await slow.query('begin');
        const pending = await slow.query('insert into board_updates (board_id, update) values ($1, $2) returning id', [
          boardId,
          Buffer.from([1]),
        ]);
        const lowId = Number(pending.rows[0].id);
        await database.db.insert(boardUpdates).values({ boardId, update: Uint8Array.of(2) }); // higher id, committed
        expect(await compactBoard(database.db, boardId, concat)).toMatchObject({ rows: 1 }); // sees only the committed row
        await slow.query('commit');
        const rows = await rowsOf(boardId);
        expect(rows).toEqual([{ id: lowId, bytes: [1] }]); // the late row is still there for the next load
        expect(await snapshotOf(boardId)).toEqual([2]);
      } finally {
        await slow.end();
      }
    },
  );
});
