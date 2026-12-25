import {
  addComment,
  boardPeople,
  createNotifications,
  createThread,
  type Database,
  deleteComment,
  editComment,
  getComment,
  getThread,
  listNotifications,
  listThreads,
  markNotificationsRead,
  type NewNotification,
  resolveOpenThreads,
  setFindingFix,
  setThreadResolved,
} from '@mirro/db';
import {
  applyCritiqueFix,
  COMMENT_THREAD_DELETED_MESSAGE,
  COMMENT_THREAD_MESSAGE,
  type CommentMessage,
  can,
  createThreadSchema,
  editCommentSchema,
  excerptOf,
  getObject,
  markNotificationsReadSchema,
  NOTIFICATION_MESSAGE,
  type NotificationMessage,
  replySchema,
  resolveAllSchema,
  resolveThreadSchema,
  type ThreadInfo,
} from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance } from 'fastify';
import { authenticateBoard } from './board-access';
import { sendError, sendInvalid } from './errors';

export interface CommentRoutesOptions {
  database: Database;
  sync: SyncServer;
}

interface BoardParams {
  boardId: string;
}
interface ThreadParams extends BoardParams {
  threadId: string;
}
interface CommentParams extends ThreadParams {
  commentId: string;
}

/**
 * Comments, threads, mentions and notifications (section 2, M5). Everyone who can open the board reads them;
 * commenters, editors and owners write (`comment.write`). They live in Postgres, not the board document (section 4),
 * and every change is broadcast over the board's socket; a mention or a reply also notifies the people concerned,
 * live on every board they have open.
 */
export async function commentRoutes(app: FastifyInstance, { database, sync }: CommentRoutesOptions) {
  const db = database.db;

  const broadcastThread = (thread: ThreadInfo) =>
    sync.broadcast(thread.boardId, { type: COMMENT_THREAD_MESSAGE, thread } satisfies CommentMessage);

  /** Keeps only mentions of people who can open the board (anything else is dropped, never notified). */
  async function allowedMentions(boardId: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const people = new Set((await boardPeople(db, boardId)).map((person) => person.id));
    return [...new Set(ids)].filter((id) => people.has(id));
  }

  /** Mentioned people get a "mention"; everyone else who wrote in the thread gets a "reply". Never the author. */
  async function notify(thread: ThreadInfo, commentId: string, authorId: string, authorName: string) {
    const comment = thread.comments.find((c) => c.id === commentId);
    if (!comment) return;
    const mentioned = new Set(comment.mentions.filter((id) => id !== authorId));
    const replied = new Set(
      thread.comments
        .filter((c) => c.id !== commentId && c.authorId && c.authorId !== authorId && !mentioned.has(c.authorId))
        .map((c) => c.authorId as string),
    );
    const people = new Set((await boardPeople(db, thread.boardId)).map((person) => person.id));
    const rows: NewNotification[] = [];
    const base = { boardId: thread.boardId, threadId: thread.id, commentId, actorName: authorName };
    const excerpt = excerptOf(comment.body);
    for (const userId of mentioned) rows.push({ ...base, userId, kind: 'mention', excerpt });
    for (const userId of replied) if (people.has(userId)) rows.push({ ...base, userId, kind: 'reply', excerpt });
    for (const { userId, notification } of await createNotifications(db, rows)) {
      sync.notifyUser(userId, { type: NOTIFICATION_MESSAGE, notification } satisfies NotificationMessage);
    }
  }

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/comments', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    return { threads: await listThreads(db, access.boardId) };
  });

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/people', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    return { people: await boardPeople(db, access.boardId) };
  });

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/comments', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'comment.write')) return sendError(reply, 'forbidden', `a ${access.role} cannot comment`);
    const parsed = createThreadSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const { objectId } = parsed.data;
    if (objectId) {
      const exists = await sync.withBoard(access.boardId, {}, (doc) => getObject(doc, objectId) !== undefined);
      if (!exists) return sendError(reply, 'invalid_input', 'no such object on this board');
    }
    const author = { id: access.userId, name: access.name };
    const { thread, commentId } = await createThread(db, {
      ...parsed.data,
      boardId: access.boardId,
      author,
      mentions: await allowedMentions(access.boardId, parsed.data.mentions),
    });
    broadcastThread(thread);
    await notify(thread, commentId, access.userId, access.name);
    return reply.code(201).send({ thread });
  });

  app.post<{ Params: ThreadParams }>('/api/boards/:boardId/comments/:threadId/replies', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'comment.write')) return sendError(reply, 'forbidden', `a ${access.role} cannot comment`);
    const parsed = replySchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const added = await addComment(db, {
      boardId: access.boardId,
      threadId: request.params.threadId,
      author: { id: access.userId, name: access.name },
      body: parsed.data.body,
      mentions: await allowedMentions(access.boardId, parsed.data.mentions),
    });
    if (!added) return sendError(reply, 'not_found', 'no such thread');
    broadcastThread(added.thread);
    await notify(added.thread, added.commentId, access.userId, access.name);
    return reply.code(201).send({ thread: added.thread });
  });

  /** "Resolve all" (Bonus 1): every open thread, or only the findings of one AI critique. */
  app.post<{ Params: BoardParams }>('/api/boards/:boardId/comments/resolve-all', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'comment.write')) return sendError(reply, 'forbidden', `a ${access.role} cannot comment`);
    const parsed = resolveAllSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const threads = await resolveOpenThreads(
      db,
      access.boardId,
      { id: access.userId, name: access.name },
      parsed.data.jobId,
    );
    for (const thread of threads) broadcastThread(thread);
    return { resolved: threads.length };
  });

  /**
   * "Apply fix" (Bonus 1): adds the component an AI finding suggests, connected to what it concerns, as an AI batch
   * that anyone can undo. An edit of the board, so editors and owners only; a version is kept first (section 5).
   * The thread records the batch and is resolved with a note of what was added.
   */
  app.post<{ Params: ThreadParams }>('/api/boards/:boardId/comments/:threadId/apply-fix', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'board.edit')) return sendError(reply, 'forbidden', `a ${access.role} cannot edit the board`);
    const thread = await getThread(db, access.boardId, request.params.threadId);
    if (!thread) return sendError(reply, 'not_found', 'no such thread');
    const finding = thread.ai;
    if (!finding?.addComponent) return sendError(reply, 'invalid_input', 'this thread has no fix to apply');
    if (finding.fixBatchId) return sendError(reply, 'conflict', 'this fix was already applied');
    const batchId = `${thread.id}-fix`;
    await sync.saveVersion(access.boardId, { kind: 'pre-ai', name: 'Before AI fix', createdBy: access.userId });
    const applied = await sync.withBoard(access.boardId, {}, (doc) =>
      applyCritiqueFix(
        doc,
        { batchId, finding, requestedBy: access.userId, requestedByName: access.name },
        { origin: { source: 'ai-fix', batchId } },
      ),
    );
    if (!applied) return sendError(reply, 'conflict', 'the shapes this fix connects to are gone, or it was applied');
    await sync.stored(access.boardId);
    await setFindingFix(db, access.boardId, thread.id, batchId);
    const label = finding.addComponent.label;
    await addComment(db, {
      boardId: access.boardId,
      threadId: thread.id,
      author: { id: access.userId, name: access.name },
      body: `Applied the suggested fix: added “${label}”.`,
      mentions: [],
    });
    const resolved = (await setThreadResolved(db, access.boardId, thread.id, true, {
      id: access.userId,
      name: access.name,
    })) as ThreadInfo;
    broadcastThread(resolved);
    request.log.info({ boardId: access.boardId, threadId: thread.id, batchId }, 'AI fix applied');
    return { batchId, thread: resolved };
  });

  app.patch<{ Params: ThreadParams }>('/api/boards/:boardId/comments/:threadId', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'comment.write')) return sendError(reply, 'forbidden', `a ${access.role} cannot comment`);
    const parsed = resolveThreadSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const thread = await setThreadResolved(db, access.boardId, request.params.threadId, parsed.data.resolved, {
      id: access.userId,
      name: access.name,
    });
    if (!thread) return sendError(reply, 'not_found', 'no such thread');
    broadcastThread(thread);
    return { thread };
  });

  app.patch<{ Params: CommentParams }>('/api/boards/:boardId/comments/:threadId/:commentId', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'comment.write')) return sendError(reply, 'forbidden', `a ${access.role} cannot comment`);
    const parsed = editCommentSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const comment = await getComment(db, access.boardId, request.params.commentId);
    if (!comment || comment.threadId !== request.params.threadId)
      return sendError(reply, 'not_found', 'no such comment');
    if (comment.authorId !== access.userId) return sendError(reply, 'forbidden', 'only its author can edit a comment');
    await editComment(db, comment.id, {
      body: parsed.data.body,
      mentions: await allowedMentions(access.boardId, parsed.data.mentions),
    });
    const thread = (await getThread(db, access.boardId, comment.threadId)) as ThreadInfo;
    broadcastThread(thread);
    return { thread };
  });

  app.delete<{ Params: CommentParams }>(
    '/api/boards/:boardId/comments/:threadId/:commentId',
    async (request, reply) => {
      const access = await authenticateBoard(database, request, reply, request.params.boardId);
      if (!access) return reply;
      if (!can(access.role, 'comment.write')) return sendError(reply, 'forbidden', `a ${access.role} cannot comment`);
      const comment = await getComment(db, access.boardId, request.params.commentId);
      if (!comment || comment.threadId !== request.params.threadId)
        return sendError(reply, 'not_found', 'no such comment');
      // Authors delete their own comments; owners moderate any.
      if (comment.authorId !== access.userId && !can(access.role, 'board.members')) {
        return sendError(reply, 'forbidden', 'only its author or a board owner can delete a comment');
      }
      const { threadDeleted } = await deleteComment(db, comment.threadId, comment.id);
      if (threadDeleted) {
        sync.broadcast(access.boardId, {
          type: COMMENT_THREAD_DELETED_MESSAGE,
          boardId: access.boardId,
          threadId: comment.threadId,
        } satisfies CommentMessage);
      } else {
        broadcastThread((await getThread(db, access.boardId, comment.threadId)) as ThreadInfo);
      }
      return reply.code(204).send();
    },
  );

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/notifications', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    return { notifications: await listNotifications(db, access.userId) };
  });

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/notifications/read', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    const parsed = markNotificationsReadSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    return { marked: await markNotificationsRead(db, access.userId, parsed.data.ids) };
  });
}
