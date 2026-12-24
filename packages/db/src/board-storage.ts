import { asc, eq } from 'drizzle-orm';
import type { Db } from './client';
import { boardSnapshots, boardUpdates } from './schema';

/**
 * Durable storage of a board's Yjs document (section 5): the latest compacted snapshot plus the updates appended
 * after it. Loading = apply the snapshot, then every remaining update. Applying an update twice is harmless in
 * Yjs; losing one is not, which is why compaction (P4) deletes exactly the rows it read.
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
