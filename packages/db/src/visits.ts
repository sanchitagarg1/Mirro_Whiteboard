import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './client';
import { boardVersions, boardVisits, users } from './schema';
import type { VersionKind } from './versions';

/**
 * "Catch me up" (section 6, extra): when each person last left each board, and the saved version that shows the
 * board as it was then. Times come from the database clock and are compared in SQL, so they match the versions'.
 */

/** Notes that this person just left the board (one of their connections closed). */
export async function recordVisit(db: Db, userId: string, boardId: string): Promise<void> {
  await db
    .insert(boardVisits)
    .values({ userId, boardId })
    .onConflictDoUpdate({
      target: [boardVisits.userId, boardVisits.boardId],
      set: { leftAt: sql`greatest(${boardVisits.leftAt}, now())` },
    });
}

/** When this person last left the board, or null if they never have. */
export async function lastVisit(db: Db, userId: string, boardId: string): Promise<Date | null> {
  const [row] = await db
    .select({ leftAt: boardVisits.leftAt })
    .from(boardVisits)
    .where(and(eq(boardVisits.userId, userId), eq(boardVisits.boardId, boardId)));
  return row?.leftAt ?? null;
}

export interface CatchUpBaseline {
  id: string;
  kind: VersionKind;
  createdAt: Date;
  state: Uint8Array;
  /** True when the version is from the end of the last visit (or before it, with nothing changed since). */
  exact: boolean;
}

/**
 * The board as this person last saw it: the newest version saved by the time they left. A version is saved when
 * someone leaves a board that changed (and every few minutes while it changes), so this is the board at that moment.
 * When the automatic versions from then have been pruned, the oldest one after it, marked as not exact.
 */
export async function catchUpBaseline(db: Db, userId: string, boardId: string): Promise<CatchUpBaseline | null> {
  const leftAt = sql`(select ${boardVisits.leftAt} from ${boardVisits} where ${boardVisits.userId} = ${userId} and ${boardVisits.boardId} = ${boardId})`;
  const columns = {
    id: boardVersions.id,
    kind: boardVersions.kind,
    createdAt: boardVersions.createdAt,
    state: boardVersions.state,
  };
  const [before] = await db
    .select(columns)
    .from(boardVersions)
    .where(and(eq(boardVersions.boardId, boardId), sql`${boardVersions.createdAt} <= ${leftAt}`))
    .orderBy(desc(boardVersions.createdAt), desc(boardVersions.id))
    .limit(1);
  if (before) return { ...before, exact: true };
  const [after] = await db
    .select(columns)
    .from(boardVersions)
    .where(and(eq(boardVersions.boardId, boardId), sql`${boardVersions.createdAt} > ${leftAt}`))
    .orderBy(asc(boardVersions.createdAt), asc(boardVersions.id))
    .limit(1);
  return after ? { ...after, exact: false } : null;
}

/** The names of these people (any account, not only those who can still open the board). */
export async function userNames(db: Db, ids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((row) => [row.id, row.name]));
}
