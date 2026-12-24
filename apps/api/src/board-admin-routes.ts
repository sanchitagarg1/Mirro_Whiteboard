import {
  type BoardAccess,
  type Database,
  deleteBoard,
  findAccountByEmail,
  getBoardInfo,
  listBoardMembers,
  removeBoardMember,
  setBoardMember,
  updateBoard,
} from '@mirro/db';
import { type Action, can, ROLES, WORKSPACE_ACCESS } from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { authenticateBoard } from './board-access';
import { sendError, sendInvalid } from './errors';

export interface BoardAdminRoutesOptions {
  database: Database;
  sync: SyncServer;
}

interface BoardParams {
  boardId: string;
}
interface MemberParams extends BoardParams {
  userId: string;
}

const patchSchema = z
  .strictObject({
    name: z.string().trim().min(1, 'enter a name').max(80, 'use at most 80 characters').optional(),
    workspaceAccess: z.enum(WORKSPACE_ACCESS).optional(),
  })
  .refine((body) => body.name !== undefined || body.workspaceAccess !== undefined, 'nothing to change');
const memberSchema = z.strictObject({
  email: z.string().trim().max(254).pipe(z.email('enter a valid email address')),
  role: z.enum(ROLES),
});

/**
 * A board's settings and members (section 2, M1). Every route resolves the caller's role on the board (link token or
 * sign-in) and checks it with the one `can()`: renaming needs `board.edit`; workspace access and members need
 * `board.members` (owners); deleting needs `board.delete`. Any change that can alter someone's access updates live
 * sockets at once (section 5).
 */
export async function boardAdminRoutes(app: FastifyInstance, { database, sync }: BoardAdminRoutesOptions) {
  function allowed(reply: FastifyReply, access: BoardAccess, action: Action, what: string): boolean {
    if (can(access.role, action)) return true;
    sendError(reply, 'forbidden', `a ${access.role} cannot ${what}`);
    return false;
  }

  app.patch<{ Params: BoardParams }>('/api/boards/:boardId', async (request, reply) => {
    const { boardId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access) return reply;
    const parsed = patchSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const { name, workspaceAccess } = parsed.data;
    if (name !== undefined && !allowed(reply, access, 'board.edit', 'rename this board')) return reply;
    if (workspaceAccess !== undefined) {
      if (!allowed(reply, access, 'board.members', 'change who can open this board')) return reply;
      const info = await getBoardInfo(database.db, boardId);
      if (!info?.workspaceId) return sendError(reply, 'invalid_input', 'this board is not in a workspace');
    }
    await updateBoard(database.db, boardId, { name, workspaceAccess });
    if (workspaceAccess !== undefined) await sync.revalidate([boardId]);
    return { board: await getBoardInfo(database.db, boardId) };
  });

  app.delete<{ Params: BoardParams }>('/api/boards/:boardId', async (request, reply) => {
    const { boardId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access || !allowed(reply, access, 'board.delete', 'delete this board')) return reply;
    await deleteBoard(database.db, boardId);
    await sync.revalidate([boardId]); // everyone still on it learns at once that it is gone
    sync.forgetBoard(boardId);
    request.log.info({ boardId, userId: access.userId }, 'board deleted');
    return reply.code(204).send();
  });

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/members', async (request, reply) => {
    const { boardId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access || !allowed(reply, access, 'board.members', 'see who has access')) return reply;
    const [info, members] = await Promise.all([
      getBoardInfo(database.db, boardId),
      listBoardMembers(database.db, boardId),
    ]);
    return {
      members,
      workspace: info?.workspaceId
        ? { id: info.workspaceId, name: info.workspaceName, access: info.workspaceAccess }
        : null,
    };
  });

  app.put<{ Params: BoardParams }>('/api/boards/:boardId/members', async (request, reply) => {
    const { boardId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access || !allowed(reply, access, 'board.members', 'change who has access')) return reply;
    const parsed = memberSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const info = await getBoardInfo(database.db, boardId);
    if (info?.isEval) return sendError(reply, 'invalid_input', 'the people on a test board are fixed');
    const person = await findAccountByEmail(database.db, parsed.data.email);
    if (!person) return sendError(reply, 'not_found', 'no account uses this email; ask them to sign up first');
    await setBoardMember(database.db, boardId, person.userId, parsed.data.role);
    await sync.revalidate([boardId]);
    return { member: { ...person, role: parsed.data.role } };
  });

  app.delete<{ Params: MemberParams }>('/api/boards/:boardId/members/:userId', async (request, reply) => {
    const { boardId, userId } = request.params;
    const access = await authenticateBoard(database, request, reply, boardId);
    if (!access || !allowed(reply, access, 'board.members', 'change who has access')) return reply;
    const info = await getBoardInfo(database.db, boardId);
    if (info?.isEval) return sendError(reply, 'invalid_input', 'the people on a test board are fixed');
    if (!(await removeBoardMember(database.db, boardId, userId))) {
      return sendError(reply, 'not_found', 'not a member of this board');
    }
    await sync.revalidate([boardId]);
    return reply.code(204).send();
  });
}
