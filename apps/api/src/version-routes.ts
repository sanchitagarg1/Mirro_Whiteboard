import { type BoardAccess, type Database, getVersionInfo, getVersionState, listVersions } from '@mirro/db';
import { type Action, can } from '@mirro/shared';
import { objectsOfState, type SyncServer } from '@mirro/sync';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { authenticateBoard } from './board-access';
import { sendError, sendInvalid } from './errors';

export interface VersionRoutesOptions {
  database: Database;
  sync: SyncServer;
}

interface BoardParams {
  boardId: string;
}
interface VersionParams extends BoardParams {
  versionId: string;
}

const saveSchema = z.strictObject({
  name: z.string().trim().min(1, 'enter a name').max(80, 'use at most 80 characters'),
});

/**
 * Version history (section 5): everyone who can open the board sees the versions and a read-only preview; editors
 * and owners save named versions and restore. Automatic versions are made by the sync server. A restore first saves
 * the current board, then is one forward edit everyone connected receives (never a swap of the document).
 */
export async function versionRoutes(app: FastifyInstance, { database, sync }: VersionRoutesOptions) {
  function allowed(reply: FastifyReply, access: BoardAccess, action: Action, what: string): boolean {
    if (can(access.role, action)) return true;
    sendError(reply, 'forbidden', `a ${access.role} cannot ${what}`);
    return false;
  }

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/versions', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    return { versions: await listVersions(database.db, access.boardId) };
  });

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/versions', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access || !allowed(reply, access, 'version.save', 'save versions')) return reply;
    const parsed = saveSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const version = await sync.saveVersion(access.boardId, {
      kind: 'manual',
      name: parsed.data.name,
      createdBy: access.userId,
    });
    return reply.code(201).send({ version: { ...version, createdByName: access.name } });
  });

  // A read-only preview: the version's objects, as JSON (for lists, screen readers and tests).
  app.get<{ Params: VersionParams }>('/api/boards/:boardId/versions/:versionId', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    const [version, state] = await Promise.all([
      getVersionInfo(database.db, access.boardId, request.params.versionId),
      getVersionState(database.db, access.boardId, request.params.versionId),
    ]);
    if (!version || !state) return sendError(reply, 'not_found', 'no such version');
    return { version, objects: objectsOfState(state) };
  });

  // The same preview as a Yjs state, for drawing it on a canvas exactly like the board.
  app.get<{ Params: VersionParams }>('/api/boards/:boardId/versions/:versionId/state', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    const state = await getVersionState(database.db, access.boardId, request.params.versionId);
    if (!state) return sendError(reply, 'not_found', 'no such version');
    return reply
      .type('application/octet-stream')
      .header('cache-control', 'private, max-age=3600')
      .send(Buffer.from(state));
  });

  app.post<{ Params: VersionParams }>('/api/boards/:boardId/versions/:versionId/restore', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access || !allowed(reply, access, 'version.restore', 'restore versions')) return reply;
    const result = await sync.restoreVersion(access.boardId, request.params.versionId, { userId: access.userId });
    if (!result) return sendError(reply, 'not_found', 'no such version');
    request.log.info(
      { boardId: access.boardId, versionId: request.params.versionId, ...result.restored },
      'version restored',
    );
    return result;
  });
}
