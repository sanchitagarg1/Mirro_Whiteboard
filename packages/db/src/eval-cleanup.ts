import { and, eq, lte, notExists, sql } from 'drizzle-orm';
import type { Db } from './client';
import { boardMembers, boards, users } from './schema';

/**
 * Section 1: "Delete eval boards after 7 days." Deleting a board cascades to its members, tokens, updates, snapshot
 * and versions (foreign keys). Eval users left without any board are deleted too. Returns the deleted board ids so
 * the sync server can drop them from memory.
 */
export async function deleteExpiredEvalBoards(db: Db, now = new Date()): Promise<string[]> {
  const deleted = await db
    .delete(boards)
    .where(and(eq(boards.isEval, true), lte(boards.expiresAt, now)))
    .returning({ id: boards.id });
  if (deleted.length > 0) {
    await db
      .delete(users)
      .where(
        and(
          eq(users.kind, 'eval'),
          notExists(db.select({ one: sql`1` }).from(boardMembers).where(eq(boardMembers.userId, users.id))),
        ),
      );
  }
  return deleted.map((row) => row.id);
}
