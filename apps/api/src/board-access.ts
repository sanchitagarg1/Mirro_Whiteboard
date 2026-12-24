import { type BoardAccess, type Database, resolveBoardAccess } from '@mirro/db';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestToken } from './cookies';
import { sendError } from './errors';

const BOARD_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Resolves `Authorization: Bearer <token>` (or, without one, the sign-in cookie) for a board, or sends the error
 * response and returns undefined.
 * 401 when the header is missing or the token is unknown, revoked or expired; 404 when the board does not exist or
 * the token's user is not a member (so a token never reveals which other boards exist).
 */
export async function authenticateBoard(
  database: Database,
  request: FastifyRequest,
  reply: FastifyReply,
  boardId: string,
): Promise<BoardAccess | undefined> {
  const token = requestToken(request)?.token;
  if (!token) {
    sendError(reply, 'unauthorized', 'missing or malformed Authorization header; expected "Bearer <token>" or sign-in');
    return undefined;
  }
  if (!BOARD_ID.test(boardId)) {
    sendError(reply, 'not_found', 'board not found');
    return undefined;
  }
  const result = await resolveBoardAccess(database.db, token, boardId);
  if (result.status === 'bad_token') {
    sendError(reply, 'unauthorized', 'invalid or expired token');
    return undefined;
  }
  if (result.status === 'no_board') {
    sendError(reply, 'not_found', 'board not found');
    return undefined;
  }
  return result.access;
}
