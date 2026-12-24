import {
  type AccountUser,
  addWorkspaceMember,
  changeWorkspaceMember,
  createBoard,
  createWorkspace,
  type Database,
  findAccountByEmail,
  getWorkspace,
  listSharedBoards,
  listWorkspaceBoardIds,
  listWorkspaceBoards,
  listWorkspaceMembers,
  listWorkspaces,
  renameWorkspace,
  resolveSession,
  workspaceRoleOf,
} from '@mirro/db';
import { WORKSPACE_ROLES, type WorkspaceRole } from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requestToken } from './cookies';
import { sendError, sendInvalid } from './errors';

export interface WorkspaceRoutesOptions {
  database: Database;
  /** To update live sockets after a membership change (absent in tests that need no live boards). */
  sync?: SyncServer;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const name = z.string().trim().min(1, 'enter a name').max(80, 'use at most 80 characters');
const nameSchema = z.strictObject({ name });
const addMemberSchema = z.strictObject({
  email: z.string().trim().max(254).pipe(z.email('enter a valid email address')),
  role: z.enum(WORKSPACE_ROLES).default('member'),
});
const roleSchema = z.strictObject({ role: z.enum(WORKSPACE_ROLES) });

interface WorkspaceParams {
  workspaceId: string;
}
interface MemberParams extends WorkspaceParams {
  userId: string;
}

/** The signed-in account (session cookie, or a session Bearer token), or a 401. */
export async function requireAccount(
  database: Database,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AccountUser | undefined> {
  const found = requestToken(request);
  const user = found?.token.startsWith('mss_') ? await resolveSession(database.db, found.token) : null;
  if (!user) sendError(reply, 'unauthorized', 'sign in first');
  return user ?? undefined;
}

/**
 * Workspaces (section 2, M1): every account has a personal one; owners add members by email (the person must have
 * signed up; no emails are sent), change their role or remove them, and a workspace always keeps one owner. Anyone
 * in a workspace can create boards in it. A workspace someone is not in answers 404, never 403, so ids reveal nothing.
 */
export async function workspaceRoutes(app: FastifyInstance, { database, sync }: WorkspaceRoutesOptions) {
  /** The caller's role in the workspace, or a 404. */
  async function membership(
    request: FastifyRequest<{ Params: WorkspaceParams }>,
    reply: FastifyReply,
  ): Promise<{ user: AccountUser; role: WorkspaceRole } | undefined> {
    const user = await requireAccount(database, request, reply);
    if (!user) return undefined;
    const { workspaceId } = request.params;
    const role = ID.test(workspaceId) ? await workspaceRoleOf(database.db, workspaceId, user.id) : null;
    if (!role) {
      sendError(reply, 'not_found', 'workspace not found');
      return undefined;
    }
    return { user, role };
  }

  function ownerOnly(reply: FastifyReply, role: WorkspaceRole): boolean {
    if (role === 'owner') return true;
    sendError(reply, 'forbidden', 'only workspace owners can do this');
    return false;
  }

  /** Members' access to every board in the workspace may have changed: update their live sockets. */
  async function revalidateWorkspace(workspaceId: string): Promise<void> {
    if (sync) await sync.revalidate(await listWorkspaceBoardIds(database.db, workspaceId));
  }

  app.get('/api/workspaces', async (request, reply) => {
    const user = await requireAccount(database, request, reply);
    if (!user) return reply;
    const [workspaces, sharedBoards] = await Promise.all([
      listWorkspaces(database.db, user.id),
      listSharedBoards(database.db, user.id),
    ]);
    return { workspaces, sharedBoards };
  });

  app.post('/api/workspaces', async (request, reply) => {
    const user = await requireAccount(database, request, reply);
    if (!user) return reply;
    const parsed = nameSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const workspace = await createWorkspace(database.db, user.id, parsed.data.name);
    return reply.code(201).send({ workspace: { ...workspace, role: 'owner' } });
  });

  app.get<{ Params: WorkspaceParams }>('/api/workspaces/:workspaceId', async (request, reply) => {
    const found = await membership(request, reply);
    if (!found) return reply;
    const { workspaceId } = request.params;
    const [workspace, members, boards] = await Promise.all([
      getWorkspace(database.db, workspaceId),
      listWorkspaceMembers(database.db, workspaceId),
      listWorkspaceBoards(database.db, workspaceId, found.user.id),
    ]);
    return { workspace, role: found.role, members, boards };
  });

  app.patch<{ Params: WorkspaceParams }>('/api/workspaces/:workspaceId', async (request, reply) => {
    const found = await membership(request, reply);
    if (!found || !ownerOnly(reply, found.role)) return reply;
    const parsed = nameSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    await renameWorkspace(database.db, request.params.workspaceId, parsed.data.name);
    return { workspace: { id: request.params.workspaceId, name: parsed.data.name } };
  });

  app.post<{ Params: WorkspaceParams }>('/api/workspaces/:workspaceId/members', async (request, reply) => {
    const found = await membership(request, reply);
    if (!found || !ownerOnly(reply, found.role)) return reply;
    const parsed = addMemberSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const person = await findAccountByEmail(database.db, parsed.data.email);
    if (!person) return sendError(reply, 'not_found', 'no account uses this email; ask them to sign up first');
    const result = await addWorkspaceMember(database.db, request.params.workspaceId, person.userId, parsed.data.role);
    if (result === 'already_member') return sendError(reply, 'conflict', 'already a member of this workspace');
    return reply.code(201).send({ member: { ...person, role: parsed.data.role } });
  });

  app.patch<{ Params: MemberParams }>('/api/workspaces/:workspaceId/members/:userId', async (request, reply) => {
    const found = await membership(request, reply);
    if (!found || !ownerOnly(reply, found.role)) return reply;
    const parsed = roleSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const { workspaceId, userId } = request.params;
    const result = await changeWorkspaceMember(database.db, workspaceId, userId, { role: parsed.data.role });
    if (result === 'not_member') return sendError(reply, 'not_found', 'not a member of this workspace');
    if (result === 'last_owner') return sendError(reply, 'conflict', 'a workspace needs at least one owner');
    await revalidateWorkspace(workspaceId);
    return { member: { userId, role: parsed.data.role } };
  });

  // Owners remove anyone; everyone can leave.
  app.delete<{ Params: MemberParams }>('/api/workspaces/:workspaceId/members/:userId', async (request, reply) => {
    const found = await membership(request, reply);
    if (!found) return reply;
    const { workspaceId, userId } = request.params;
    if (userId !== found.user.id && !ownerOnly(reply, found.role)) return reply;
    const result = await changeWorkspaceMember(database.db, workspaceId, userId, { remove: true });
    if (result === 'not_member') return sendError(reply, 'not_found', 'not a member of this workspace');
    if (result === 'last_owner') return sendError(reply, 'conflict', 'a workspace needs at least one owner');
    await revalidateWorkspace(workspaceId);
    return reply.code(204).send();
  });

  app.post<{ Params: WorkspaceParams }>('/api/workspaces/:workspaceId/boards', async (request, reply) => {
    const found = await membership(request, reply);
    if (!found) return reply;
    const parsed = nameSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const board = await createBoard(database.db, {
      workspaceId: request.params.workspaceId,
      name: parsed.data.name,
      createdBy: found.user.id,
    });
    return reply.code(201).send({ board: { ...board, role: 'owner' } });
  });
}
