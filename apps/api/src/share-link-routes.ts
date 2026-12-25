import {
  type BoardAccess,
  createShareLink,
  type Database,
  findShareLink,
  getBoardInfo,
  joinShareLinkAsAccount,
  joinShareLinkAsGuest,
  listShareLinks,
  resolveSession,
  revokeShareLink,
  updateShareLinkRole,
} from '@mirro/db';
import { can, SHARE_LINK_ROLES } from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateBoard } from './board-access';
import { readCookie, SESSION_COOKIE } from './cookies';
import { sendError, sendInvalid } from './errors';
import { DEFAULT_RATE_LIMITS, RateLimiter, type RateLimits } from './rate-limit';

export interface ShareLinkRoutesOptions {
  database: Database;
  sync: SyncServer;
  limits?: Partial<RateLimits>;
}

interface BoardParams {
  boardId: string;
}
interface LinkParams extends BoardParams {
  linkId: string;
}

const TOKEN = z.string().regex(/^msh_[A-Za-z0-9_-]{8,200}$/, 'not a share link');
const createSchema = z.strictObject({
  role: z.enum(SHARE_LINK_ROLES),
  /** Days until the link stops working; omitted or null: it works until revoked. */
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});
const roleSchema = z.strictObject({ role: z.enum(SHARE_LINK_ROLES) });
const inspectSchema = z.strictObject({ token: TOKEN });
const joinSchema = z.strictObject({
  token: TOKEN,
  /** A guest's display name. Without it, the signed-in account joins. */
  name: z.string().trim().min(1, 'enter your name').max(60, 'use at most 60 characters').optional(),
});

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Share links (section 5, M1): an owner creates a link with a role (editor, commenter or viewer) and an optional
 * expiry; only the token's hash is stored, so the link is shown once. Anyone holding it can look at what it grants
 * and join: signed in, as themselves; otherwise as a guest by typing a name (section 3), without signing up.
 * Changing a link's role or revoking it applies at once to everyone who joined through it, live sockets included.
 */
export async function shareLinkRoutes(app: FastifyInstance, { database, sync, limits }: ShareLinkRoutesOptions) {
  const joins = new RateLimiter({ ...DEFAULT_RATE_LIMITS, ...limits }.authPerIp, 10 * 60 * 1000);

  /** The caller's access, if they may manage share links (owners: `board.share`); otherwise the error is sent. */
  async function owner(
    request: FastifyRequest<{ Params: BoardParams }>,
    reply: FastifyReply,
  ): Promise<BoardAccess | undefined> {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return undefined;
    if (!can(access.role, 'board.share')) {
      sendError(reply, 'forbidden', `a ${access.role} cannot manage share links`);
      return undefined;
    }
    return access;
  }

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/share-links', async (request, reply) => {
    const access = await owner(request, reply);
    if (!access) return reply;
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const info = await getBoardInfo(database.db, access.boardId);
    if (info?.isEval) return sendError(reply, 'invalid_input', 'test boards are shared through their eval links');
    const { expiresInDays } = parsed.data;
    const { link, token } = await createShareLink(database.db, {
      boardId: access.boardId,
      role: parsed.data.role,
      expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * DAY_MS) : null,
      createdBy: access.userId,
    });
    // Relative, like every URL here (section 3): the page adds its own origin, so it works on any host.
    return reply.code(201).send({ link, url: `/board/${access.boardId}#token=${token}` });
  });

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/share-links', async (request, reply) => {
    const access = await owner(request, reply);
    if (!access) return reply;
    return { links: await listShareLinks(database.db, access.boardId) };
  });

  app.patch<{ Params: LinkParams }>('/api/boards/:boardId/share-links/:linkId', async (request, reply) => {
    const access = await owner(request, reply);
    if (!access) return reply;
    const parsed = roleSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    if (!(await updateShareLinkRole(database.db, access.boardId, request.params.linkId, parsed.data.role))) {
      return sendError(reply, 'not_found', 'no such live link');
    }
    await sync.revalidate([access.boardId]);
    return { link: { id: request.params.linkId, role: parsed.data.role } };
  });

  app.delete<{ Params: LinkParams }>('/api/boards/:boardId/share-links/:linkId', async (request, reply) => {
    const access = await owner(request, reply);
    if (!access) return reply;
    if (!(await revokeShareLink(database.db, access.boardId, request.params.linkId))) {
      return sendError(reply, 'not_found', 'no such live link');
    }
    await sync.revalidate([access.boardId]);
    request.log.info({ boardId: access.boardId, linkId: request.params.linkId }, 'share link revoked');
    return reply.code(204).send();
  });

  // The token is sent in the body, never in a URL, so it does not end up in logs or history.
  app.post('/api/share-links/inspect', async (request, reply) => {
    const parsed = inspectSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const link = await findShareLink(database.db, parsed.data.token);
    if (!link) return sendError(reply, 'not_found', 'this link no longer works');
    return { boardId: link.boardId, boardName: link.boardName, role: link.role, expiresAt: link.expiresAt };
  });

  app.post('/api/share-links/join', async (request, reply) => {
    const hit = joins.hit(request.ip);
    if (!hit.allowed) {
      reply.header('retry-after', String(hit.retryAfterSeconds));
      return sendError(reply, 'rate_limited', `too many attempts; try again in ${hit.retryAfterSeconds} seconds`);
    }
    const parsed = joinSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const link = await findShareLink(database.db, parsed.data.token);
    if (!link) return sendError(reply, 'not_found', 'this link no longer works');

    if (parsed.data.name === undefined) {
      const session = readCookie(request, SESSION_COOKIE);
      const account = session ? await resolveSession(database.db, session) : null;
      if (!account) return sendError(reply, 'invalid_input', 'enter a name to join as a guest, or sign in first');
      await joinShareLinkAsAccount(database.db, link, account.id);
      return { boardId: link.boardId, as: 'account' };
    }
    const guest = await joinShareLinkAsGuest(database.db, link, parsed.data.name);
    request.log.info({ boardId: link.boardId, userId: guest.user.id }, 'guest joined through a share link');
    return { boardId: link.boardId, as: 'guest', token: guest.token, user: guest.user };
  });
}
