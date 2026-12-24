import { higherRole, type Role, roleFromWorkspace } from '@mirro/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client';
import { accessTokens, boardMembers, boards, users, workspaceMembers } from './schema';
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
 * - `no_board`: the board does not exist, has expired, is outside the token's scope, or the user has no role on it.
 *   The API answers 404 for all of these, so a token never reveals which boards exist.
 *
 * The role is the higher of a direct board membership and what the user's workspace membership gives (P3).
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

  const role = await boardRoleOf(db, row.userId, boardId, now);
  if (!role) return { status: 'no_board' };
  return {
    status: 'ok',
    access: { userId: row.userId, name: row.name, color: row.color, role, boardId, tokenKind: row.kind },
  };
}

/**
 * A person's role on a board, or null: the higher of a direct membership and what their workspace gives (workspace
 * owners own every board in it; members get the board's `workspaceAccess`). One query.
 */
export async function boardRoleOf(db: Db, userId: string, boardId: string, now = new Date()): Promise<Role | null> {
  const [row] = await db
    .select({
      expiresAt: boards.expiresAt,
      workspaceAccess: boards.workspaceAccess,
      memberRole: boardMembers.role,
      workspaceRole: workspaceMembers.role,
    })
    .from(boards)
    .leftJoin(boardMembers, and(eq(boardMembers.boardId, boards.id), eq(boardMembers.userId, userId)))
    .leftJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, boards.workspaceId), eq(workspaceMembers.userId, userId)),
    )
    .where(eq(boards.id, boardId))
    .limit(1);
  if (!row || (row.expiresAt !== null && row.expiresAt <= now)) return null;
  return higherRole(row.memberRole, roleFromWorkspace(row.workspaceRole, row.workspaceAccess));
}
