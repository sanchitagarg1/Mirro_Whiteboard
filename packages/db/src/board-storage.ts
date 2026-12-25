import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './client';
import { boardSnapshots, boardUpdates } from './schema';

/**
 * Durable storage of a board's Yjs document (section 5): the latest compacted snapshot plus the updates appended
 * after it. Loading = apply the snapshot, then every remaining update. Applying an update twice is harmless in
 * Yjs; losing one is not, which is why compaction deletes exactly the rows it read.
 */
export interface BoardHistory {
  snapshot: Uint8Array | null;
  updates: Uint8Array[];
}

export async function loadBoardHistory(db: Db, boardId: string): Promise<BoardHistory> {
  const [snapshot] = await db
    .select({ state: boardSnapshots.state })
    .from(boardSnapshots)
    .where(eq(boardSnapshots.boardId, boardId))
    .limit(1);
  const rows = await db
    .select({ update: boardUpdates.update })
    .from(boardUpdates)
    .where(eq(boardUpdates.boardId, boardId))
    .orderBy(asc(boardUpdates.id));
  return { snapshot: snapshot?.state ?? null, updates: rows.map((row) => row.update) };
}

/** Appends one (usually merged) update. Resolves once the row is committed: on PGlite, once it is on disk. */
export async function appendBoardUpdate(db: Db, boardId: string, update: Uint8Array): Promise<void> {
  await db.insert(boardUpdates).values({ boardId, update });
}

export async function countBoardUpdates(db: Db, boardId: string): Promise<number> {
  const rows = await db.select({ id: boardUpdates.id }).from(boardUpdates).where(eq(boardUpdates.boardId, boardId));
  return rows.length;
}

/** Deletes in batches, well under Postgres's 65,535 bind parameters per statement. */
const DELETE_BATCH = 1_000;

/**
 * Compaction (section 5): folds the snapshot and every update row into a new snapshot, in ONE transaction.
 *
 * 1. A transaction-scoped Postgres advisory lock for the board serializes compactions of the same board across
 *    processes and instances (released at commit or rollback).
 * 2. The snapshot and the rows are read; `merge` (Yjs, in the caller) turns them into one state.
 * 3. The snapshot is written, and EXACTLY the row ids that were read are deleted. Never `id <= max`: an insert that
 *    took a lower id may commit after the read, and must survive. Rows appended meanwhile stay too, and the next
 *    load applies them on top (applying an update twice is harmless in Yjs; losing one is not).
 */
export async function compactBoard(
  db: Db,
  boardId: string,
  merge: (snapshot: Uint8Array | null, updates: Uint8Array[]) => Uint8Array,
): Promise<{ rows: number; bytes: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`mirro:compact:${boardId}`}, 0))`);
    const [snapshot] = await tx
      .select({ state: boardSnapshots.state })
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, boardId))
      .limit(1);
    const rows = await tx
      .select({ id: boardUpdates.id, update: boardUpdates.update })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, boardId))
      .orderBy(asc(boardUpdates.id));
    if (rows.length === 0) return { rows: 0, bytes: snapshot?.state.byteLength ?? 0 };

    const state = merge(
      snapshot?.state ?? null,
      rows.map((row) => row.update),
    );
    const updatedAt = new Date();
    await tx
      .insert(boardSnapshots)
      .values({ boardId, state, updatedAt })
      .onConflictDoUpdate({ target: boardSnapshots.boardId, set: { state, updatedAt } });
    const ids = rows.map((row) => row.id);
    for (let start = 0; start < ids.length; start += DELETE_BATCH) {
      await tx.delete(boardUpdates).where(inArray(boardUpdates.id, ids.slice(start, start + DELETE_BATCH)));
    }
    return { rows: rows.length, bytes: state.byteLength };
  });
}
