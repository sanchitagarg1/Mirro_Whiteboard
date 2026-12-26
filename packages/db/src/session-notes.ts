import { newId, type PrivateNoteInfo, SESSION_LIMITS } from '@mirro/shared';
import { and, asc, count, eq, inArray, ne } from 'drizzle-orm';
import type { Db } from './client';
import { sessionNotes } from './schema';

/**
 * Private notes of a guided session (section 6, extra). Every read is scoped to its author, except `takeNotes`, which
 * only the reveal uses: the server turns them into stickies, then deletes exactly the rows it read.
 */
type NoteRow = typeof sessionNotes.$inferSelect;

const toNote = (row: NoteRow): PrivateNoteInfo => ({
  id: row.id,
  sessionId: row.sessionId,
  column: row.column,
  text: row.text,
  createdAt: row.createdAt.toISOString(),
});

/** This person's notes in the session, oldest first. */
export async function listMyNotes(db: Db, boardId: string, sessionId: string, userId: string) {
  const rows = await db
    .select()
    .from(sessionNotes)
    .where(
      and(eq(sessionNotes.boardId, boardId), eq(sessionNotes.sessionId, sessionId), eq(sessionNotes.userId, userId)),
    )
    .orderBy(asc(sessionNotes.createdAt), asc(sessionNotes.id));
  return rows.map(toNote);
}

/** How many notes everyone has written in the session (the number is shared; the text is not). */
export async function countNotes(db: Db, boardId: string, sessionId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(sessionNotes)
    .where(and(eq(sessionNotes.boardId, boardId), eq(sessionNotes.sessionId, sessionId)));
  return Number(row?.n ?? 0);
}

/** Adds a note, or returns null when this person already has the most notes allowed. */
export async function addNote(
  db: Db,
  input: { boardId: string; sessionId: string; userId: string; column: number; text: string },
): Promise<PrivateNoteInfo | null> {
  const mine = await listMyNotes(db, input.boardId, input.sessionId, input.userId);
  if (mine.length >= SESSION_LIMITS.notesPerPerson) return null;
  const [row] = await db
    .insert(sessionNotes)
    .values({ id: newId(), ...input })
    .returning();
  return row ? toNote(row) : null;
}

/** Changes one of this person's notes; null when it is not theirs (or gone). */
export async function editNote(
  db: Db,
  input: { boardId: string; userId: string; noteId: string; text?: string; column?: number },
): Promise<PrivateNoteInfo | null> {
  const change: Partial<Pick<NoteRow, 'text' | 'column'>> = {};
  if (input.text !== undefined) change.text = input.text;
  if (input.column !== undefined) change.column = input.column;
  const mine = and(
    eq(sessionNotes.id, input.noteId),
    eq(sessionNotes.boardId, input.boardId),
    eq(sessionNotes.userId, input.userId),
  );
  if (Object.keys(change).length === 0) {
    const [row] = await db.select().from(sessionNotes).where(mine);
    return row ? toNote(row) : null;
  }
  const [row] = await db.update(sessionNotes).set(change).where(mine).returning();
  return row ? toNote(row) : null;
}

/** Deletes one of this person's notes; the session it was in, or null when it is not theirs (or gone). */
export async function deleteNote(
  db: Db,
  input: { boardId: string; userId: string; noteId: string },
): Promise<string | null> {
  const [row] = await db
    .delete(sessionNotes)
    .where(
      and(
        eq(sessionNotes.id, input.noteId),
        eq(sessionNotes.boardId, input.boardId),
        eq(sessionNotes.userId, input.userId),
      ),
    )
    .returning({ sessionId: sessionNotes.sessionId });
  return row?.sessionId ?? null;
}

/** Every note of the session, by everyone, oldest first. Only for the reveal. */
export async function takeNotes(db: Db, boardId: string, sessionId: string) {
  return db
    .select()
    .from(sessionNotes)
    .where(and(eq(sessionNotes.boardId, boardId), eq(sessionNotes.sessionId, sessionId)))
    .orderBy(asc(sessionNotes.createdAt), asc(sessionNotes.id));
}

/** Deletes exactly these notes (the ones a reveal read; a note added meanwhile is not lost silently). */
export async function deleteNotes(db: Db, boardId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.delete(sessionNotes).where(and(eq(sessionNotes.boardId, boardId), inArray(sessionNotes.id, [...ids])));
}

/** Deletes the board's notes from every session but `keepSessionId` (all of them with null). */
export async function deleteOtherSessionNotes(db: Db, boardId: string, keepSessionId: string | null): Promise<void> {
  await db
    .delete(sessionNotes)
    .where(
      keepSessionId
        ? and(eq(sessionNotes.boardId, boardId), ne(sessionNotes.sessionId, keepSessionId))
        : eq(sessionNotes.boardId, boardId),
    );
}
