import {
  higherRole,
  newId,
  type Role,
  roleFromWorkspace,
  type WorkspaceAccess,
  type WorkspaceRole,
} from '@mirro/shared';
import { and, asc, count, eq, isNull } from 'drizzle-orm';
import { membershipColumns, membershipRole } from './access';
import { normalizeEmail } from './accounts';
import type { Db } from './client';
import { boardMembers, boards, shareLinks, users, workspaceMembers, workspaces } from './schema';

/** Someone as other members see them. */
export interface Person {
  userId: string;
  name: string;
  email: string | null;
  color: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: WorkspaceRole;
}

export interface BoardSummary {
  id: string;
  name: string;
  /** The viewer's effective role on the board. */
  role: Role;
  workspaceId: string | null;
  createdAt: Date;
}

export interface BoardInfo {
  id: string;
  name: string;
  isEval: boolean;
  workspaceId: string | null;
  workspaceName: string | null;
  workspaceAccess: WorkspaceAccess;
}

export type MemberChange = 'ok' | 'not_member' | 'last_owner';

const person = {
  userId: users.id,
  name: users.name,
  email: users.email,
  color: users.color,
};

// --- workspaces ----------------------------------------------------------------------------------------------------

export async function createWorkspace(db: Db, ownerId: string, name: string): Promise<{ id: string; name: string }> {
  const id = newId();
  await db.transaction(async (tx) => {
    await tx.insert(workspaces).values({ id, name });
    await tx.insert(workspaceMembers).values({ workspaceId: id, userId: ownerId, role: 'owner' });
  });
  return { id, name };
}

export async function listWorkspaces(db: Db, userId: string): Promise<WorkspaceSummary[]> {
  return db
    .select({ id: workspaces.id, name: workspaces.name, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(asc(workspaces.createdAt));
}

export async function getWorkspace(db: Db, workspaceId: string): Promise<{ id: string; name: string } | null> {
  const [row] = await db
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return row ?? null;
}

export async function workspaceRoleOf(db: Db, workspaceId: string, userId: string): Promise<WorkspaceRole | null> {
  const [row] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .limit(1);
  return row?.role ?? null;
}

export async function renameWorkspace(db: Db, workspaceId: string, name: string): Promise<void> {
  await db.update(workspaces).set({ name }).where(eq(workspaces.id, workspaceId));
}

export async function listWorkspaceMembers(
  db: Db,
  workspaceId: string,
): Promise<Array<Person & { role: WorkspaceRole }>> {
  return db
    .select({ ...person, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(workspaceMembers.createdAt));
}

/** The account with this email (members are added by email; the person must have signed up). */
export async function findAccountByEmail(db: Db, email: string): Promise<Person | null> {
  const [row] = await db
    .select(person)
    .from(users)
    .where(and(eq(users.email, normalizeEmail(email)), eq(users.kind, 'account')))
    .limit(1);
  return row ?? null;
}

export async function addWorkspaceMember(
  db: Db,
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
): Promise<'ok' | 'already_member'> {
  const inserted = await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId, role })
    .onConflictDoNothing()
    .returning({ userId: workspaceMembers.userId });
  return inserted.length > 0 ? 'ok' : 'already_member';
}

/**
 * Changes or removes a membership, keeping at least one owner. The workspace row is locked first (SELECT ... FOR
 * UPDATE), so two owners demoting each other at the same moment cannot leave the workspace without one.
 */
export async function changeWorkspaceMember(
  db: Db,
  workspaceId: string,
  userId: string,
  change: { role: WorkspaceRole } | { remove: true },
): Promise<MemberChange> {
  return db.transaction(async (tx) => {
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
    const [current] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
    if (!current) return 'not_member';
    const losesOwner = current.role === 'owner' && ('remove' in change || change.role !== 'owner');
    if (losesOwner) {
      const [owners] = await tx
        .select({ n: count() })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, 'owner')));
      if ((owners?.n ?? 0) <= 1) return 'last_owner';
    }
    const member = and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId));
    if ('remove' in change) await tx.delete(workspaceMembers).where(member);
    else await tx.update(workspaceMembers).set({ role: change.role }).where(member);
    return 'ok';
  });
}

// --- boards --------------------------------------------------------------------------------------------------------

/** Creates a board in a workspace; its creator is added as its owner. */
export async function createBoard(
  db: Db,
  { workspaceId, name, createdBy }: { workspaceId: string; name: string; createdBy: string },
): Promise<{ id: string; name: string }> {
  const id = newId();
  await db.transaction(async (tx) => {
    await tx.insert(boards).values({ id, name, workspaceId, createdBy });
    await tx.insert(boardMembers).values({ boardId: id, userId: createdBy, role: 'owner' });
  });
  return { id, name };
}

/** A workspace's boards that `userId` can open, with their role on each. */
export async function listWorkspaceBoards(db: Db, workspaceId: string, userId: string): Promise<BoardSummary[]> {
  const workspaceRole = await workspaceRoleOf(db, workspaceId, userId);
  const rows = await db
    .select({
      id: boards.id,
      name: boards.name,
      workspaceId: boards.workspaceId,
      workspaceAccess: boards.workspaceAccess,
      createdAt: boards.createdAt,
      ...membershipColumns,
    })
    .from(boards)
    .leftJoin(boardMembers, and(eq(boardMembers.boardId, boards.id), eq(boardMembers.userId, userId)))
    .leftJoin(shareLinks, eq(shareLinks.id, boardMembers.shareLinkId))
    .where(eq(boards.workspaceId, workspaceId))
    .orderBy(asc(boards.createdAt));
  const now = new Date();
  return rows.flatMap(({ id, name, workspaceId: inWorkspace, workspaceAccess, createdAt, ...membership }) => {
    const role = higherRole(membershipRole(membership, now)?.role, roleFromWorkspace(workspaceRole, workspaceAccess));
    return role ? [{ id, name, workspaceId: inWorkspace, createdAt, role }] : [];
  });
}

/** Boards someone was added to directly or joined through a link, outside their own workspaces ("Shared with you"). */
export async function listSharedBoards(db: Db, userId: string): Promise<BoardSummary[]> {
  const rows = await db
    .select({
      id: boards.id,
      name: boards.name,
      workspaceId: boards.workspaceId,
      createdAt: boards.createdAt,
      workspaceRole: workspaceMembers.role,
      ...membershipColumns,
    })
    .from(boardMembers)
    .innerJoin(boards, eq(boards.id, boardMembers.boardId))
    .leftJoin(shareLinks, eq(shareLinks.id, boardMembers.shareLinkId))
    .leftJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, boards.workspaceId), eq(workspaceMembers.userId, userId)),
    )
    .where(and(eq(boardMembers.userId, userId), eq(boards.isEval, false)))
    .orderBy(asc(boards.createdAt));
  const now = new Date();
  return rows.flatMap(({ id, name, workspaceId, createdAt, workspaceRole, ...membership }) => {
    const role = workspaceRole === null ? membershipRole(membership, now)?.role : undefined;
    return role ? [{ id, name, workspaceId, createdAt, role }] : [];
  });
}

export async function getBoardInfo(db: Db, boardId: string): Promise<BoardInfo | null> {
  const [row] = await db
    .select({
      id: boards.id,
      name: boards.name,
      isEval: boards.isEval,
      workspaceId: boards.workspaceId,
      workspaceName: workspaces.name,
      workspaceAccess: boards.workspaceAccess,
    })
    .from(boards)
    .leftJoin(workspaces, eq(workspaces.id, boards.workspaceId))
    .where(eq(boards.id, boardId))
    .limit(1);
  return row ?? null;
}

export async function updateBoard(
  db: Db,
  boardId: string,
  change: { name?: string; workspaceAccess?: WorkspaceAccess },
): Promise<void> {
  if (change.name === undefined && change.workspaceAccess === undefined) return;
  await db.update(boards).set(change).where(eq(boards.id, boardId));
}

/** Deletes a board with everything stored for it (updates, snapshot, versions, members cascade). */
export async function deleteBoard(db: Db, boardId: string): Promise<void> {
  await db.delete(boards).where(eq(boards.id, boardId));
}

/** People added to the board directly (workspace members get access through the workspace, others by link). */
export async function listBoardMembers(db: Db, boardId: string): Promise<Array<Person & { role: Role }>> {
  return db
    .select({ ...person, role: boardMembers.role })
    .from(boardMembers)
    .innerJoin(users, eq(users.id, boardMembers.userId))
    .where(and(eq(boardMembers.boardId, boardId), isNull(boardMembers.shareLinkId)))
    .orderBy(asc(boardMembers.createdAt));
}

/** Adds someone to a board, or changes their role there. Someone who had joined by link becomes a direct member. */
export async function setBoardMember(db: Db, boardId: string, userId: string, role: Role): Promise<void> {
  await db
    .insert(boardMembers)
    .values({ boardId, userId, role })
    .onConflictDoUpdate({ target: [boardMembers.boardId, boardMembers.userId], set: { role, shareLinkId: null } });
}

export async function removeBoardMember(db: Db, boardId: string, userId: string): Promise<boolean> {
  const removed = await db
    .delete(boardMembers)
    .where(and(eq(boardMembers.boardId, boardId), eq(boardMembers.userId, userId)))
    .returning({ userId: boardMembers.userId });
  return removed.length > 0;
}

/** Ids of a workspace's boards (to update live sockets after a membership change). */
export async function listWorkspaceBoardIds(db: Db, workspaceId: string): Promise<string[]> {
  const rows = await db.select({ id: boards.id }).from(boards).where(eq(boards.workspaceId, workspaceId));
  return rows.map((row) => row.id);
}
