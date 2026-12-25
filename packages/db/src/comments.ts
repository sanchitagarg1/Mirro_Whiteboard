import {
  type CommentInfo,
  type CritiqueFinding,
  type NotificationInfo,
  newId,
  type PersonInfo,
  type ThreadInfo,
} from '@mirro/shared';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { boardRoleOf } from './access';
import type { Db } from './client';
import { boardMembers, boards, comments, commentThreads, notifications, users, workspaceMembers } from './schema';

type ThreadRow = typeof commentThreads.$inferSelect;
type CommentRow = typeof comments.$inferSelect;

const iso = (date: Date | null) => (date ? date.toISOString() : null);

function toComment(row: CommentRow): CommentInfo {
  return {
    id: row.id,
    threadId: row.threadId,
    authorId: row.authorId,
    authorName: row.authorName,
    body: row.body,
    mentions: Array.isArray(row.mentions) ? row.mentions : [],
    createdAt: row.createdAt.toISOString(),
    editedAt: iso(row.editedAt),
  };
}

function toThread(row: ThreadRow, list: CommentRow[]): ThreadInfo {
  return {
    id: row.id,
    boardId: row.boardId,
    objectId: row.objectId,
    x: row.x,
    y: row.y,
    createdBy: row.createdBy,
    resolvedAt: iso(row.resolvedAt),
    resolvedByName: row.resolvedByName,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    comments: list.map(toComment),
    ai: (row.ai as CritiqueFinding | null) ?? null,
  };
}

/** A board's threads with their comments, oldest first. */
export async function listThreads(db: Db, boardId: string): Promise<ThreadInfo[]> {
  const threads = await db
    .select()
    .from(commentThreads)
    .where(eq(commentThreads.boardId, boardId))
    .orderBy(asc(commentThreads.createdAt));
  if (threads.length === 0) return [];
  const rows = await db
    .select()
    .from(comments)
    .where(eq(comments.boardId, boardId))
    .orderBy(asc(comments.createdAt), asc(comments.id));
  return threads.map((thread) =>
    toThread(
      thread,
      rows.filter((row) => row.threadId === thread.id),
    ),
  );
}

export async function getThread(db: Db, boardId: string, threadId: string): Promise<ThreadInfo | null> {
  const [thread] = await db
    .select()
    .from(commentThreads)
    .where(and(eq(commentThreads.id, threadId), eq(commentThreads.boardId, boardId)))
    .limit(1);
  if (!thread) return null;
  const rows = await db
    .select()
    .from(comments)
    .where(eq(comments.threadId, threadId))
    .orderBy(asc(comments.createdAt), asc(comments.id));
  return toThread(thread, rows);
}

export interface Author {
  id: string | null;
  name: string;
}

/** A new thread with its first comment, in one transaction. */
export async function createThread(
  db: Db,
  input: {
    boardId: string;
    objectId: string | null;
    x: number;
    y: number;
    author: Author;
    body: string;
    mentions: string[];
    /** A design critique finding, for threads the AI posts. */
    ai?: CritiqueFinding;
  },
): Promise<{ thread: ThreadInfo; commentId: string }> {
  const threadId = newId();
  const commentId = newId();
  await db.transaction(async (tx) => {
    await tx.insert(commentThreads).values({
      id: threadId,
      boardId: input.boardId,
      objectId: input.objectId,
      x: input.x,
      y: input.y,
      createdBy: input.author.id,
      ai: input.ai ?? null,
    });
    await tx.insert(comments).values({
      id: commentId,
      threadId,
      boardId: input.boardId,
      authorId: input.author.id,
      authorName: input.author.name,
      body: input.body,
      mentions: input.mentions,
    });
  });
  return { thread: (await getThread(db, input.boardId, threadId)) as ThreadInfo, commentId };
}

/** A reply. Null if the thread is not on this board. */
export async function addComment(
  db: Db,
  input: { boardId: string; threadId: string; author: Author; body: string; mentions: string[] },
): Promise<{ thread: ThreadInfo; commentId: string } | null> {
  const commentId = newId();
  const added = await db.transaction(async (tx) => {
    const [thread] = await tx
      .update(commentThreads)
      .set({ updatedAt: new Date() })
      .where(and(eq(commentThreads.id, input.threadId), eq(commentThreads.boardId, input.boardId)))
      .returning({ id: commentThreads.id });
    if (!thread) return false;
    await tx.insert(comments).values({
      id: commentId,
      threadId: input.threadId,
      boardId: input.boardId,
      authorId: input.author.id,
      authorName: input.author.name,
      body: input.body,
      mentions: input.mentions,
    });
    return true;
  });
  if (!added) return null;
  return { thread: (await getThread(db, input.boardId, input.threadId)) as ThreadInfo, commentId };
}

export async function getComment(db: Db, boardId: string, commentId: string): Promise<CommentRow | null> {
  const [row] = await db
    .select()
    .from(comments)
    .where(and(eq(comments.id, commentId), eq(comments.boardId, boardId)))
    .limit(1);
  return row ?? null;
}

export async function editComment(
  db: Db,
  commentId: string,
  change: { body: string; mentions: string[] },
): Promise<void> {
  await db
    .update(comments)
    .set({ ...change, editedAt: new Date() })
    .where(eq(comments.id, commentId));
}

/** Deletes a comment; a thread left without comments goes too. Returns whether the thread was deleted. */
export async function deleteComment(db: Db, threadId: string, commentId: string): Promise<{ threadDeleted: boolean }> {
  return db.transaction(async (tx) => {
    await tx.delete(comments).where(eq(comments.id, commentId));
    const [left] = await tx.select({ id: comments.id }).from(comments).where(eq(comments.threadId, threadId)).limit(1);
    if (left) {
      await tx.update(commentThreads).set({ updatedAt: new Date() }).where(eq(commentThreads.id, threadId));
      return { threadDeleted: false };
    }
    await tx.delete(commentThreads).where(eq(commentThreads.id, threadId));
    return { threadDeleted: true };
  });
}

export async function setThreadResolved(
  db: Db,
  boardId: string,
  threadId: string,
  resolved: boolean,
  by: Author,
): Promise<ThreadInfo | null> {
  const now = new Date();
  const [row] = await db
    .update(commentThreads)
    .set(
      resolved
        ? { resolvedAt: now, resolvedBy: by.id, resolvedByName: by.name, updatedAt: now }
        : { resolvedAt: null, resolvedBy: null, resolvedByName: null, updatedAt: now },
    )
    .where(and(eq(commentThreads.id, threadId), eq(commentThreads.boardId, boardId)))
    .returning({ id: commentThreads.id });
  return row ? getThread(db, boardId, threadId) : null;
}

/**
 * Everyone who can open the board, so can be mentioned: its direct and share-link members and its workspace's
 * members, each checked with the same role resolver as every request (a revoked link or "no workspace access" means
 * not mentionable). Sorted by name.
 */
export async function boardPeople(db: Db, boardId: string, now = new Date()): Promise<PersonInfo[]> {
  const [board] = await db.select({ workspaceId: boards.workspaceId }).from(boards).where(eq(boards.id, boardId));
  if (!board) return [];
  const direct = await db
    .select({ id: users.id })
    .from(boardMembers)
    .innerJoin(users, eq(users.id, boardMembers.userId))
    .where(eq(boardMembers.boardId, boardId));
  const workspace = board.workspaceId
    ? await db
        .select({ id: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, board.workspaceId))
    : [];
  const candidates = [...new Set([...direct, ...workspace].map((row) => row.id))].slice(0, 500);
  const allowed: string[] = [];
  for (const id of candidates) if (await boardRoleOf(db, id, boardId, now)) allowed.push(id);
  if (allowed.length === 0) return [];
  const people = await db
    .select({ id: users.id, name: users.name, color: users.color })
    .from(users)
    .where(inArray(users.id, allowed));
  return people.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export interface NewNotification {
  userId: string;
  boardId: string;
  kind: 'mention' | 'reply';
  threadId: string;
  commentId: string;
  actorName: string;
  excerpt: string;
}

/** Stores notifications and returns each with the person it is for (to push it to them live). */
export async function createNotifications(
  db: Db,
  rows: NewNotification[],
): Promise<Array<{ userId: string; notification: NotificationInfo }>> {
  if (rows.length === 0) return [];
  const inserted = await db
    .insert(notifications)
    .values(rows.map((row) => ({ id: newId(), ...row })))
    .returning();
  const [board] = await db
    .select({ name: boards.name })
    .from(boards)
    .where(eq(boards.id, rows[0]?.boardId ?? ''));
  return inserted.map((row) => ({ userId: row.userId, notification: toNotification(row, board?.name ?? 'a board') }));
}

function toNotification(row: typeof notifications.$inferSelect, boardName: string): NotificationInfo {
  return {
    id: row.id,
    boardId: row.boardId,
    boardName,
    kind: row.kind,
    threadId: row.threadId,
    commentId: row.commentId,
    actorName: row.actorName,
    excerpt: row.excerpt,
    createdAt: row.createdAt.toISOString(),
    readAt: iso(row.readAt),
  };
}

/** A person's recent notifications on every board they can still open, newest first. */
export async function listNotifications(db: Db, userId: string, limit = 50): Promise<NotificationInfo[]> {
  const rows = await db
    .select({ notification: notifications, boardName: boards.name })
    .from(notifications)
    .innerJoin(boards, eq(boards.id, notifications.boardId))
    .where(eq(notifications.userId, userId))
    .orderBy(desc(notifications.createdAt))
    .limit(limit);
  const access = new Map<string, boolean>();
  const visible: NotificationInfo[] = [];
  for (const { notification, boardName } of rows) {
    if (!access.has(notification.boardId)) {
      access.set(notification.boardId, (await boardRoleOf(db, userId, notification.boardId)) !== null);
    }
    if (access.get(notification.boardId)) visible.push(toNotification(notification, boardName));
  }
  return visible;
}

/** Marks some (or all unread) of a person's notifications read. Returns how many changed. */
export async function markNotificationsRead(db: Db, userId: string, ids?: string[]): Promise<number> {
  const changed = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(notifications.userId, userId),
        isNull(notifications.readAt),
        ...(ids ? [inArray(notifications.id, ids.length ? ids : [''])] : []),
      ),
    )
    .returning({ id: notifications.id });
  return changed.length;
}

/** The threads one AI critique posted (batch id = job id: a second apply finds them and posts nothing). */
export async function threadsOfJob(db: Db, boardId: string, jobId: string): Promise<string[]> {
  const rows = await db
    .select({ id: commentThreads.id })
    .from(commentThreads)
    .where(and(eq(commentThreads.boardId, boardId), sql`${commentThreads.ai}->>'jobId' = ${jobId}`));
  return rows.map((row) => row.id);
}

/** "Resolve all": every open thread on the board, or only one critique's. Returns the threads changed. */
export async function resolveOpenThreads(db: Db, boardId: string, by: Author, jobId?: string): Promise<ThreadInfo[]> {
  const now = new Date();
  const changed = await db
    .update(commentThreads)
    .set({ resolvedAt: now, resolvedBy: by.id, resolvedByName: by.name, updatedAt: now })
    .where(
      and(
        eq(commentThreads.boardId, boardId),
        isNull(commentThreads.resolvedAt),
        ...(jobId ? [sql`${commentThreads.ai}->>'jobId' = ${jobId}`] : []),
      ),
    )
    .returning({ id: commentThreads.id });
  const threads: ThreadInfo[] = [];
  for (const { id } of changed) {
    const thread = await getThread(db, boardId, id);
    if (thread) threads.push(thread);
  }
  return threads;
}

/** Records that a finding's fix was applied (its AI batch id), so the thread offers Undo instead of Apply. */
export async function setFindingFix(
  db: Db,
  boardId: string,
  threadId: string,
  fixBatchId: string | null,
): Promise<void> {
  const thread = await getThread(db, boardId, threadId);
  if (!thread?.ai) return;
  await db
    .update(commentThreads)
    .set({ ai: { ...thread.ai, fixBatchId }, updatedAt: new Date() })
    .where(eq(commentThreads.id, threadId));
}
