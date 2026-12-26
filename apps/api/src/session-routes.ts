import {
  addNote,
  type BoardAccess,
  countNotes,
  type Database,
  deleteNote,
  deleteNotes,
  deleteOtherSessionNotes,
  editNote,
  listMyNotes,
  takeNotes,
} from '@mirro/db';
import {
  can,
  createNoteSchema,
  editNoteSchema,
  endSession,
  getSession,
  newId,
  revealNotes,
  SESSION_KIND_INFO,
  SESSION_NOTES_MESSAGE,
  type SessionNotesMessage,
  type SessionState,
  sessionActionSchema,
  setSessionStep,
  setSessionTimer,
  startSession,
} from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { authenticateBoard } from './board-access';
import { sendError, sendInvalid } from './errors';

export interface SessionRoutesOptions {
  database: Database;
  sync: SyncServer;
}

interface BoardParams {
  boardId: string;
}
interface NoteParams extends BoardParams {
  noteId: string;
}

/**
 * Guided session (section 6, extra). The agenda (kind, step, timer, what was revealed) is in the board document's
 * `meta`, written here by the server with its own clock, so every tab shows the same timer. Private notes are rows
 * only their author can read; the reveal turns them into stickies in one change of the document and deletes exactly
 * the rows it read. People who can edit run the session and write notes; everyone sees the agenda and the number of
 * notes written (never their text).
 */
export async function sessionRoutes(app: FastifyInstance, { database, sync }: SessionRoutesOptions) {
  const db = database.db;
  const origin = (access: BoardAccess) => ({ source: 'session', userId: access.userId });
  const current = (boardId: string) => sync.withBoard(boardId, {}, (doc) => getSession(doc));

  const broadcastCount = async (boardId: string, sessionId: string) =>
    sync.broadcast(boardId, {
      type: SESSION_NOTES_MESSAGE,
      sessionId,
      count: await countNotes(db, boardId, sessionId),
    } satisfies SessionNotesMessage);

  const editorOnly = (access: BoardAccess, reply: FastifyReply) => {
    if (can(access.role, 'board.edit')) return true;
    sendError(reply, 'forbidden', `a ${access.role} cannot run a session or write notes`);
    return false;
  };

  /** The server's clock, so tabs can show the session timer the same way (they measure their offset from it). */
  app.get('/api/time', async () => ({ now: Date.now() }));

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/session', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!editorOnly(access, reply)) return reply;
    const parsed = sessionActionSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const action = parsed.data;
    const { boardId } = access;
    const context = { origin: origin(access) };

    if (action.action === 'start') {
      const id = newId();
      const started = await sync.withBoard(boardId, {}, (doc) =>
        getSession(doc)
          ? null
          : startSession(
              doc,
              {
                id,
                kind: action.kind,
                voteLimit: action.voteLimit,
                startedBy: access.userId,
                startedByName: access.name,
                now: Date.now(),
              },
              context,
            ),
      );
      if (!started) return sendError(reply, 'conflict', 'a session is already running on this board; end it first');
      await sync.stored(boardId);
      await deleteOtherSessionNotes(db, boardId, id); // notes left from a session that ended without a reveal
      return reply.code(201).send({ session: started, now: Date.now() });
    }

    const session = await current(boardId);
    if (!session || session.id !== action.sessionId)
      return sendError(reply, 'conflict', 'that session is not running on this board any more');

    let changed: SessionState | null = null;
    switch (action.action) {
      case 'step': {
        if (session.step === 'write') return sendError(reply, 'conflict', 'reveal the notes first');
        const moved = await sync.withBoard(boardId, {}, (doc) =>
          setSessionStep(doc, { id: session.id, step: action.step }, context) ? getSession(doc) : null,
        );
        if (!moved) return sendError(reply, 'conflict', 'that session is not running on this board any more');
        changed = moved;
        break;
      }
      case 'timer': {
        const timed = await sync.withBoard(boardId, {}, (doc) =>
          setSessionTimer(doc, { id: session.id, seconds: action.seconds, now: Date.now() }, context)
            ? getSession(doc)
            : null,
        );
        if (!timed) return sendError(reply, 'conflict', 'that session is not running on this board any more');
        changed = timed;
        break;
      }
      case 'reveal': {
        if (session.step !== 'write') return sendError(reply, 'conflict', 'the notes were already revealed');
        const columns = SESSION_KIND_INFO[session.kind].columns.length;
        const rows = await takeNotes(db, boardId, session.id);
        const notes = rows.map((row) => ({
          text: row.text,
          column: Math.min(Math.max(row.column, 0), columns - 1),
          createdBy: row.userId,
        }));
        const revealed = await sync.withBoard(boardId, {}, (doc) =>
          revealNotes(doc, { id: session.id, notes, near: action.viewport }, context) ? getSession(doc) : null,
        );
        if (!revealed) return sendError(reply, 'conflict', 'the notes were already revealed');
        await sync.stored(boardId); // the stickies are durable before the private copies go
        await deleteNotes(
          db,
          boardId,
          rows.map((row) => row.id),
        );
        await broadcastCount(boardId, session.id);
        return { session: revealed, revealed: notes.length, now: Date.now() };
      }
      case 'end': {
        const ended = await sync.withBoard(boardId, {}, (doc) => endSession(doc, { id: session.id }, context));
        if (!ended) return sendError(reply, 'conflict', 'that session is not running on this board any more');
        await sync.stored(boardId);
        await deleteOtherSessionNotes(db, boardId, null);
        return { session: null, now: Date.now() };
      }
    }
    await sync.stored(boardId);
    return { session: changed, now: Date.now() };
  });

  /** This person's own notes in the running session, and how many everyone has written. */
  app.get<{ Params: BoardParams }>('/api/boards/:boardId/session/notes', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    const session = await current(access.boardId);
    if (!session) return { sessionId: null, notes: [], count: 0 };
    return {
      sessionId: session.id,
      notes: can(access.role, 'board.edit') ? await listMyNotes(db, access.boardId, session.id, access.userId) : [],
      count: await countNotes(db, access.boardId, session.id),
    };
  });

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/session/notes', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!editorOnly(access, reply)) return reply;
    const parsed = createNoteSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const session = await current(access.boardId);
    if (!session || session.id !== parsed.data.sessionId)
      return sendError(reply, 'conflict', 'that session is not running on this board any more');
    if (session.step !== 'write') return sendError(reply, 'conflict', 'the notes were already revealed');
    if (parsed.data.column >= SESSION_KIND_INFO[session.kind].columns.length)
      return sendError(reply, 'invalid_input', 'this session has no such column');
    const note = await addNote(db, {
      boardId: access.boardId,
      sessionId: session.id,
      userId: access.userId,
      column: parsed.data.column,
      text: parsed.data.text,
    });
    if (!note) return sendError(reply, 'conflict', 'you have written the most notes allowed for this session');
    await broadcastCount(access.boardId, session.id);
    return reply.code(201).send({ note });
  });

  app.patch<{ Params: NoteParams }>('/api/boards/:boardId/session/notes/:noteId', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!editorOnly(access, reply)) return reply;
    const parsed = editNoteSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const session = await current(access.boardId);
    if (
      parsed.data.column !== undefined &&
      session &&
      parsed.data.column >= SESSION_KIND_INFO[session.kind].columns.length
    )
      return sendError(reply, 'invalid_input', 'this session has no such column');
    const note = await editNote(db, {
      boardId: access.boardId,
      userId: access.userId,
      noteId: request.params.noteId,
      ...parsed.data,
    });
    if (!note) return sendError(reply, 'not_found', 'no such note of yours');
    return { note };
  });

  app.delete<{ Params: NoteParams }>('/api/boards/:boardId/session/notes/:noteId', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!editorOnly(access, reply)) return reply;
    const sessionId = await deleteNote(db, {
      boardId: access.boardId,
      userId: access.userId,
      noteId: request.params.noteId,
    });
    if (!sessionId) return sendError(reply, 'not_found', 'no such note of yours');
    await broadcastCount(access.boardId, sessionId);
    return {};
  });
}
