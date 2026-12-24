import type { Role } from '@mirro/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client';
import { accessTokens, boardMembers, boards, users } from './schema';
import { hashToken } from './tokens';

export interface BoardAccess {
  userId: string;
  name: string;
  color: string;
  role: Role;
  boardId: string;
  tokenKind: 'eval' | 'session';
}

/**
 * Who is this token, and what may they do on this board? One answer for the REST API and the WebSocket.
 *
 * - `bad_token`: unknown, revoked or expired token. The API answers 401.
 * - `no_board`: the board does not exist, has expired, is outside the token's scope, or the user is not a member.
 *   The API answers 404 for all of these, so a token never reveals which boards exist.
 */
export type AccessResult = { status: 'ok'; access: BoardAccess } | { status: 'bad_token' } | { status: 'no_board' };

export async function resolveBoardAccess(
  db: Db,
  token: string,
  boardId: string,
  now = new Date(),
): Promise<AccessResult> {
  const [row] = await db
    .select({
      kind: accessTokens.kind,
      scope: accessTokens.boardId,
      expiresAt: accessTokens.expiresAt,
      revokedAt: accessTokens.revokedAt,
      userId: users.id,
      name: users.name,
      color: users.color,
    })
    .from(accessTokens)
    .innerJoin(users, eq(users.id, accessTokens.userId))
    .where(eq(accessTokens.tokenHash, hashToken(token)))
    .limit(1);
  if (!row || row.revokedAt !== null || (row.expiresAt !== null && row.expiresAt <= now))
    return { status: 'bad_token' };
  if (row.scope !== null && row.scope !== boardId) return { status: 'no_board' };

  const [membership] = await db
    .select({ role: boardMembers.role, boardExpiresAt: boards.expiresAt })
    .from(boardMembers)
    .innerJoin(boards, eq(boards.id, boardMembers.boardId))
    .where(and(eq(boardMembers.boardId, boardId), eq(boardMembers.userId, row.userId)))
    .limit(1);
  if (!membership || (membership.boardExpiresAt !== null && membership.boardExpiresAt <= now)) {
    return { status: 'no_board' };
  }
  return {
    status: 'ok',
    access: {
      userId: row.userId,
      name: row.name,
      color: row.color,
      role: membership.role,
      boardId,
      tokenKind: row.kind,
    },
  };
}
