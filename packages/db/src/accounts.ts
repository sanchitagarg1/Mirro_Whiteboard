import { colorForUser, newId } from '@mirro/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from './client';
import { dummyPasswordHash, hashPassword, verifyPassword } from './passwords';
import { accessTokens, users, workspaceMembers, workspaces } from './schema';
import { hashToken, newToken } from './tokens';

/** A signed-in person as the API shows them. Never includes the password hash. */
export interface AccountUser {
  id: string;
  name: string;
  email: string;
  color: string;
}

/** Sessions last 30 days from sign-in; signing out revokes the session at once. */
export const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export class EmailTakenError extends Error {
  override name = 'EmailTakenError';
  constructor() {
    super('an account with this email already exists');
  }
}

/** Emails are compared trimmed and lower-cased ("Ana@Example.com " and "ana@example.com" are one account). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Creates an account and its personal workspace ("Ana's workspace"), in one transaction. */
export async function createAccount(
  db: Db,
  input: { email: string; password: string; name: string },
): Promise<AccountUser> {
  const id = newId();
  const user = { id, name: input.name.trim(), email: normalizeEmail(input.email), color: colorForUser(id) };
  const passwordHash = await hashPassword(input.password);
  const firstName = user.name.split(/\s+/)[0] ?? user.name;
  const workspaceId = newId();
  try {
    await db.transaction(async (tx) => {
      await tx.insert(users).values({ ...user, kind: 'account', passwordHash });
      await tx.insert(workspaces).values({ id: workspaceId, name: `${firstName}'s workspace` });
      await tx.insert(workspaceMembers).values({ workspaceId, userId: id, role: 'owner' });
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new EmailTakenError();
    throw error;
  }
  return user;
}

/** The account for these credentials, or null. Takes as long for an unknown email as for a wrong password. */
export async function verifyCredentials(db: Db, email: string, password: string): Promise<AccountUser | null> {
  const [row] = await db
    .select({ id: users.id, name: users.name, email: users.email, color: users.color, hash: users.passwordHash })
    .from(users)
    .where(and(eq(users.email, normalizeEmail(email)), eq(users.kind, 'account')))
    .limit(1);
  if (!row?.hash || !row.email) {
    await verifyPassword(password, await dummyPasswordHash());
    return null;
  }
  if (!(await verifyPassword(password, row.hash))) return null;
  return { id: row.id, name: row.name, email: row.email, color: row.color };
}

/** Starts a session: a random token whose hash is stored. The token itself is returned once, for the cookie. */
export async function createSession(
  db: Db,
  userId: string,
  now = new Date(),
): Promise<{ token: string; expiresAt: Date }> {
  const { token, hash } = newToken('session');
  const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_MS);
  await db.insert(accessTokens).values({ tokenHash: hash, kind: 'session', userId, boardId: null, expiresAt });
  return { token, expiresAt };
}

/** The account behind a live (not revoked, not expired) account session token, or null. */
export async function resolveSession(db: Db, token: string, now = new Date()): Promise<AccountUser | null> {
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      color: users.color,
      expiresAt: accessTokens.expiresAt,
      revokedAt: accessTokens.revokedAt,
    })
    .from(accessTokens)
    .innerJoin(users, eq(users.id, accessTokens.userId))
    .where(
      and(
        eq(accessTokens.tokenHash, hashToken(token)),
        eq(accessTokens.kind, 'session'),
        isNull(accessTokens.boardId),
        eq(users.kind, 'account'),
      ),
    )
    .limit(1);
  if (!row?.email || row.revokedAt !== null || (row.expiresAt !== null && row.expiresAt <= now)) return null;
  return { id: row.id, name: row.name, email: row.email, color: row.color };
}

/** Ends a session (sign-out). Harmless for an unknown token. */
export async function revokeSession(db: Db, token: string, now = new Date()): Promise<void> {
  await db
    .update(accessTokens)
    .set({ revokedAt: now })
    .where(and(eq(accessTokens.tokenHash, hashToken(token)), eq(accessTokens.kind, 'session')));
}

/** True for a live eval token (used to keep eval traffic out of rate limits, section 1). */
export async function isEvalToken(db: Db, token: string, now = new Date()): Promise<boolean> {
  const [row] = await db
    .select({ expiresAt: accessTokens.expiresAt, revokedAt: accessTokens.revokedAt })
    .from(accessTokens)
    .where(and(eq(accessTokens.tokenHash, hashToken(token)), eq(accessTokens.kind, 'eval')))
    .limit(1);
  return !!row && row.revokedAt === null && (row.expiresAt === null || row.expiresAt > now);
}

/** Postgres unique violation (23505), from node-postgres or PGlite, possibly wrapped by Drizzle. */
function isUniqueViolation(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 4; depth++) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
