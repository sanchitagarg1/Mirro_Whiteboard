import { colorForUser, newId, ROLES, type ShareLinkRole } from '@mirro/shared';
import { and, asc, count, eq, isNull } from 'drizzle-orm';
import type { Db } from './client';
import { accessTokens, boardMembers, boards, shareLinks, users } from './schema';
import { hashToken, newToken } from './tokens';

/** A guest's access lasts as long as their link, or 30 days for a link without an expiry (then they join again). */
export const GUEST_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface ShareLinkInfo {
  id: string;
  role: ShareLinkRole;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  createdBy: string | null;
  /** People who joined through this link (accounts and guests). */
  joined: number;
}

/** A link that works right now (not revoked, not expired, board still there). */
export interface ValidShareLink {
  id: string;
  boardId: string;
  boardName: string;
  role: ShareLinkRole;
  expiresAt: Date | null;
}

/** Creates a link. The token is returned once; only its hash is stored, so it cannot be shown again. */
export async function createShareLink(
  db: Db,
  input: { boardId: string; role: ShareLinkRole; expiresAt: Date | null; createdBy: string },
): Promise<{ link: ShareLinkInfo; token: string }> {
  const { token, hash } = newToken('share');
  const id = newId();
  const [row] = await db
    .insert(shareLinks)
    .values({
      id,
      boardId: input.boardId,
      tokenHash: hash,
      role: input.role,
      expiresAt: input.expiresAt,
      createdBy: input.createdBy,
    })
    .returning({ createdAt: shareLinks.createdAt });
  return {
    token,
    link: {
      id,
      role: input.role,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt: row?.createdAt ?? new Date(),
      createdBy: input.createdBy,
      joined: 0,
    },
  };
}

/** A board's links, newest first, with how many people joined through each. */
export async function listShareLinks(db: Db, boardId: string): Promise<ShareLinkInfo[]> {
  const rows = await db
    .select({
      id: shareLinks.id,
      role: shareLinks.role,
      expiresAt: shareLinks.expiresAt,
      revokedAt: shareLinks.revokedAt,
      createdAt: shareLinks.createdAt,
      createdBy: users.name,
      joined: count(boardMembers.userId),
    })
    .from(shareLinks)
    .leftJoin(users, eq(users.id, shareLinks.createdBy))
    .leftJoin(boardMembers, eq(boardMembers.shareLinkId, shareLinks.id))
    .where(eq(shareLinks.boardId, boardId))
    .groupBy(shareLinks.id, users.name)
    .orderBy(asc(shareLinks.createdAt));
  return rows.reverse();
}

/** Changes a live link's role (everyone who joined through it gets the new role). False if no such live link. */
export async function updateShareLinkRole(
  db: Db,
  boardId: string,
  linkId: string,
  role: ShareLinkRole,
): Promise<boolean> {
  const updated = await db
    .update(shareLinks)
    .set({ role })
    .where(and(eq(shareLinks.id, linkId), eq(shareLinks.boardId, boardId), isNull(shareLinks.revokedAt)))
    .returning({ id: shareLinks.id });
  return updated.length > 0;
}

/** Revokes a link: it stops working, and so does access for everyone who joined through it. */
export async function revokeShareLink(db: Db, boardId: string, linkId: string, now = new Date()): Promise<boolean> {
  const updated = await db
    .update(shareLinks)
    .set({ revokedAt: now })
    .where(and(eq(shareLinks.id, linkId), eq(shareLinks.boardId, boardId), isNull(shareLinks.revokedAt)))
    .returning({ id: shareLinks.id });
  return updated.length > 0;
}

/** The link for a token, if it works right now. */
export async function findShareLink(db: Db, token: string, now = new Date()): Promise<ValidShareLink | null> {
  const [row] = await db
    .select({
      id: shareLinks.id,
      boardId: shareLinks.boardId,
      boardName: boards.name,
      role: shareLinks.role,
      expiresAt: shareLinks.expiresAt,
      revokedAt: shareLinks.revokedAt,
      boardExpiresAt: boards.expiresAt,
    })
    .from(shareLinks)
    .innerJoin(boards, eq(boards.id, shareLinks.boardId))
    .where(eq(shareLinks.tokenHash, hashToken(token)))
    .limit(1);
  if (!row || row.revokedAt !== null) return null;
  if ((row.expiresAt !== null && row.expiresAt <= now) || (row.boardExpiresAt !== null && row.boardExpiresAt <= now)) {
    return null;
  }
  return { id: row.id, boardId: row.boardId, boardName: row.boardName, role: row.role, expiresAt: row.expiresAt };
}

/**
 * A signed-in person joins through a link. Someone added directly keeps that membership (a link never lowers or
 * replaces it); someone who joined through another link moves to this one if it gives a higher role.
 */
export async function joinShareLinkAsAccount(db: Db, link: ValidShareLink, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select({ shareLinkId: boardMembers.shareLinkId, role: boardMembers.role, linkRole: shareLinks.role })
      .from(boardMembers)
      .leftJoin(shareLinks, eq(shareLinks.id, boardMembers.shareLinkId))
      .where(and(eq(boardMembers.boardId, link.boardId), eq(boardMembers.userId, userId)));
    if (!current) {
      await tx.insert(boardMembers).values({ boardId: link.boardId, userId, role: link.role, shareLinkId: link.id });
      return;
    }
    if (current.shareLinkId === null) return; // a direct member already
    const currentRole = current.linkRole ?? current.role;
    if (ROLES.indexOf(link.role) < ROLES.indexOf(currentRole)) {
      await tx
        .update(boardMembers)
        .set({ role: link.role, shareLinkId: link.id })
        .where(and(eq(boardMembers.boardId, link.boardId), eq(boardMembers.userId, userId)));
    }
  });
}

/**
 * Someone without an account joins through a link by typing a name (section 3). They become a guest user with a
 * token for this board only; their role is the link's, for as long as the link works.
 */
export async function joinShareLinkAsGuest(
  db: Db,
  link: ValidShareLink,
  name: string,
  now = new Date(),
): Promise<{ token: string; user: { id: string; name: string; color: string } }> {
  const id = newId();
  const user = { id, name: name.trim(), color: colorForUser(id) };
  const { token, hash } = newToken('guest');
  const expiresAt = link.expiresAt ?? new Date(now.getTime() + GUEST_LIFETIME_MS);
  await db.transaction(async (tx) => {
    await tx.insert(users).values({ ...user, kind: 'guest' });
    await tx.insert(boardMembers).values({ boardId: link.boardId, userId: id, role: link.role, shareLinkId: link.id });
    await tx
      .insert(accessTokens)
      .values({ tokenHash: hash, kind: 'guest', userId: id, boardId: link.boardId, expiresAt });
  });
  return { token, user };
}
