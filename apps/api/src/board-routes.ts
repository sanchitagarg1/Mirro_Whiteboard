import { type BoardAccess, type Database, getBoardInfo } from '@mirro/db';
import {
  can,
  createObject,
  createObjectInputSchema,
  getObjects,
  OperationError,
  objectPatchSchema,
  updateObject,
} from '@mirro/shared';
import type { SyncContext, SyncServer } from '@mirro/sync';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { authenticateBoard } from './board-access';
import { sendError, sendInvalid, sendOperationError } from './errors';

export interface BoardRoutesOptions {
  database: Database;
  sync: SyncServer;
}

interface BoardParams {
  boardId: string;
}
interface ObjectParams extends BoardParams {
  objectId: string;
}

/**
 * Section 1's object API. Every route works on the same live Yjs document the canvas syncs, through the sync
 * server, so open browsers see REST changes at once, and GET always reads its own writes. A write is acknowledged
 * only after its update is stored (`await sync.stored`), never before.
 */
export async function boardRoutes(app: FastifyInstance, { database, sync }: BoardRoutesOptions): Promise<void> {
  const context = (access: BoardAccess): Partial<SyncContext> => ({
    user: { id: access.userId, name: access.name, color: access.color },
    role: access.role,
    boardId: access.boardId,
  });
  /** The explicit origin of every REST change (section 4). */
  const origin = (access: BoardAccess) => ({ source: 'api', userId: access.userId });

  /** Waits for durable storage; if storing fails, the client is told the write was not acknowledged. */
  async function acknowledged(reply: FastifyReply, boardId: string): Promise<boolean> {
    try {
      await sync.stored(boardId);
      return true;
    } catch (error) {
      reply.log.error({ err: error, boardId }, 'write applied but not stored yet');
      sendError(reply, 'unavailable', 'the change could not be stored yet; it is retried in the background');
      return false;
    }
  }

  function canEdit(reply: FastifyReply, access: BoardAccess): boolean {
    if (can(access.role, 'board.edit')) return true;
    sendError(reply, 'forbidden', `a ${access.role} cannot change this board`);
    return false;
  }

  /** Who am I on this board? The web app shows the name, colour and role, and switches to read-only for viewers. */
  app.get<{ Params: BoardParams }>('/api/boards/:boardId/me', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    const info = await getBoardInfo(database.db, access.boardId);
    return {
      user: { id: access.userId, name: access.name, color: access.color },
      role: access.role,
      canEdit: can(access.role, 'board.edit'),
      canComment: can(access.role, 'comment.write'),
      canManage: can(access.role, 'board.members'),
      board: info && {
        id: info.id,
        name: info.name,
        isEval: info.isEval,
        workspace: info.workspaceId ? { id: info.workspaceId, name: info.workspaceName } : null,
        workspaceAccess: info.workspaceAccess,
      },
    };
  });

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/objects', async (request, reply) => {
    const { boardId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access) return reply;
    const objects = await sync.withBoard(boardId, context(access), (document) => getObjects(document));
    return { objects };
  });

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/objects', async (request, reply) => {
    const { boardId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access || !canEdit(reply, access)) return reply;
    const parsed = createObjectInputSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);

    let id: string;
    try {
      id = await sync.withBoard(boardId, context(access), (document) =>
        createObject(document, parsed.data, { origin: origin(access), createdBy: access.userId }),
      );
    } catch (error) {
      if (error instanceof OperationError) return sendOperationError(reply, error);
      throw error;
    }
    if (!(await acknowledged(reply, boardId))) return reply;
    return { id };
  });

  app.patch<{ Params: ObjectParams }>('/api/boards/:boardId/objects/:objectId', async (request, reply) => {
    const { boardId, objectId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access || !canEdit(reply, access)) return reply;
    const parsed = objectPatchSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);

    let updated: ReturnType<typeof updateObject>;
    try {
      updated = await sync.withBoard(boardId, context(access), (document) =>
        updateObject(document, objectId, parsed.data, { origin: origin(access) }),
      );
    } catch (error) {
      if (error instanceof OperationError) return sendOperationError(reply, error);
      throw error;
    }
    if (!(await acknowledged(reply, boardId))) return reply;
    return updated;
  });
}
