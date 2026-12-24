import { colorForUser, newId, ROLES, type Role } from '@mirro/shared';
import type { Db } from './client';
import { accessTokens, boardMembers, boards, users } from './schema';
import { newToken } from './tokens';

/** Eval boards and their users are deleted this long after creation (section 1). */
export const EVAL_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

export interface EvalSession {
  boardId: string;
  tokens: Record<Role, string>;
}

/**
 * Creates a board with four users, one per role, each with a token scoped to that board (section 1), in one
 * transaction. Tokens are returned once and only their hashes are stored.
 */
export async function createEvalSession(db: Db, now = new Date()): Promise<EvalSession> {
  const boardId = newId();
  const expiresAt = new Date(now.getTime() + EVAL_LIFETIME_MS);
  const people = ROLES.map((role) => {
    const id = newId();
    return { role, id, name: `Eval ${role}`, color: colorForUser(id), token: newToken('eval') };
  });

  await db.transaction(async (tx) => {
    await tx.insert(boards).values({ id: boardId, name: 'Eval board', isEval: true, expiresAt });
    await tx.insert(users).values(people.map(({ id, name, color }) => ({ id, name, color, kind: 'eval' as const })));
    await tx.insert(boardMembers).values(people.map(({ id, role }) => ({ boardId, userId: id, role })));
    await tx.insert(accessTokens).values(
      people.map(({ id, token }) => ({
        tokenHash: token.hash,
        kind: 'eval' as const,
        userId: id,
        boardId,
        expiresAt,
      })),
    );
  });

  return {
    boardId,
    tokens: Object.fromEntries(people.map(({ role, token }) => [role, token.token])) as Record<Role, string>,
  };
}
