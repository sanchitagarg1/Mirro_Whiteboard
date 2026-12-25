import { higherRole, ROLES, type Role, roleFromWorkspace } from '@mirro/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client';
import { accessTokens, boardMembers, boards, shareLinks, users, workspaceMembers } from './schema';
import { hashToken } from './tokens';

export interface BoardAccess {
  userId: string;
  name: string;
  color: string;
  role: Role;
  boardId: string;
  tokenKind: 'eval' | 'session' | 'guest';
  /** When this access ends by itself (it rests on a share link that expires), or null. */
  expiresAt: Date | null;
}

/**
 * Who is this token, and what may they do on this board? One answer for the REST API and the WebSocket.
 *
 * - `bad_token`: unknown, revoked or expired token. The API answers 401.
 * - `no_board`: the board does not exist, has expired, is outside the token's scope, or the user has no role on it.
 *   The API answers 404 for all of these, so a token never reveals which boards exist.
 *
 * The role is the higher of a direct board membership (or one through a valid share link) and what the user's
 * workspace membership gives (P3).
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

  const found = await boardAccessOf(db, row.userId, boardId, now);
  if (!found) return { status: 'no_board' };
  return {
    status: 'ok',
    access: {
      userId: row.userId,
      name: row.name,
      color: row.color,
      role: found.role,
      boardId,
      tokenKind: row.kind,
      expiresAt: found.expiresAt,
    },
  };
}

/** The columns of a board membership needed to know the role it gives (direct, or through a share link). */
export interface MembershipRow {
  memberRole: Role | null;
  shareLinkId: string | null;
  linkRole: Role | null;
  linkExpiresAt: Date | null;
  linkRevokedAt: Date | null;
}

/** The role a membership gives now, and when it ends by itself: a link's role while the link is valid. */
export function membershipRole(row: MembershipRow, now = new Date()): { role: Role; expiresAt: Date | null } | null {
  if (!row.memberRole) return null;
  if (row.shareLinkId === null) return { role: row.memberRole, expiresAt: null };
  if (!row.linkRole || row.linkRevokedAt !== null || (row.linkExpiresAt !== null && row.linkExpiresAt <= now)) {
    return null;
  }
  return { role: row.linkRole, expiresAt: row.linkExpiresAt };
}

/** Selects the membership columns for `membershipRole` (join `shareLinks` on `boardMembers.shareLinkId`). */
export const membershipColumns = {
  memberRole: boardMembers.role,
  shareLinkId: boardMembers.shareLinkId,
  linkRole: shareLinks.role,
  linkExpiresAt: shareLinks.expiresAt,
  linkRevokedAt: shareLinks.revokedAt,
};

/**
 * A person's role on a board, or null: the higher of their membership (direct, or through a valid share link) and
 * what their workspace gives (workspace owners own every board in it; members get the board's `workspaceAccess`).
 * Also says when that access ends by itself: only when it rests on an expiring link. One query.
 */
export async function boardAccessOf(
  db: Db,
  userId: string,
  boardId: string,
  now = new Date(),
): Promise<{ role: Role; expiresAt: Date | null } | null> {
  const [row] = await db
    .select({
      expiresAt: boards.expiresAt,
      workspaceAccess: boards.workspaceAccess,
      workspaceRole: workspaceMembers.role,
      ...membershipColumns,
    })
    .from(boards)
    .leftJoin(boardMembers, and(eq(boardMembers.boardId, boards.id), eq(boardMembers.userId, userId)))
    .leftJoin(shareLinks, eq(shareLinks.id, boardMembers.shareLinkId))
    .leftJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, boards.workspaceId), eq(workspaceMembers.userId, userId)),
    )
    .where(eq(boards.id, boardId))
    .limit(1);
  if (!row || (row.expiresAt !== null && row.expiresAt <= now)) return null;
  const membership = membershipRole(row, now);
  const fromWorkspace = roleFromWorkspace(row.workspaceRole, row.workspaceAccess);
  const role = higherRole(membership?.role, fromWorkspace);
  if (!role) return null;
  // The link's expiry matters only if the workspace does not already give the same role.
  const workspaceCovers = fromWorkspace !== null && ROLES.indexOf(fromWorkspace) <= ROLES.indexOf(role);
  return { role, expiresAt: workspaceCovers ? null : (membership?.expiresAt ?? null) };
}

/** A person's role on a board, or null (see `boardAccessOf`). */
export async function boardRoleOf(db: Db, userId: string, boardId: string, now = new Date()): Promise<Role | null> {
  return (await boardAccessOf(db, userId, boardId, now))?.role ?? null;
}
