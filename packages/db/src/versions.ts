import { newId } from '@mirro/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from './client';
import { boardVersions, users } from './schema';

export type VersionKind = 'auto' | 'manual' | 'pre-ai' | 'pre-restore';

export interface VersionInfo {
  id: string;
  name: string | null;
  kind: VersionKind;
  objectCount: number | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: Date;
}

/** Automatic versions kept per board (section 5); named, pre-AI and pre-restore versions are always kept. */
export const AUTO_VERSIONS_KEPT = 50;

/** Saves a version (a full Yjs state of the board at that moment). */
export async function saveVersion(
  db: Db,
  input: {
    boardId: string;
    kind: VersionKind;
    name?: string | null;
    state: Uint8Array;
    objectCount: number;
    createdBy?: string | null;
  },
): Promise<VersionInfo> {
  const id = newId();
  const [row] = await db
    .insert(boardVersions)
    .values({
      id,
      boardId: input.boardId,
      kind: input.kind,
      name: input.name ?? null,
      state: input.state,
      objectCount: input.objectCount,
      createdBy: input.createdBy ?? null,
    })
    .returning({ createdAt: boardVersions.createdAt });
  return {
    id,
    name: input.name ?? null,
    kind: input.kind,
    objectCount: input.objectCount,
    createdBy: input.createdBy ?? null,
    createdByName: null,
    createdAt: row?.createdAt ?? new Date(),
  };
}

/** A board's versions, newest first, without their states. */
export async function listVersions(db: Db, boardId: string): Promise<VersionInfo[]> {
  return db
    .select({
      id: boardVersions.id,
      name: boardVersions.name,
      kind: boardVersions.kind,
      objectCount: boardVersions.objectCount,
      createdBy: boardVersions.createdBy,
      createdByName: users.name,
      createdAt: boardVersions.createdAt,
    })
    .from(boardVersions)
    .leftJoin(users, eq(users.id, boardVersions.createdBy))
    .where(eq(boardVersions.boardId, boardId))
    .orderBy(desc(boardVersions.createdAt), desc(boardVersions.id));
}

/** One version's state, or null if the board has no such version. */
export async function getVersionState(db: Db, boardId: string, versionId: string): Promise<Uint8Array | null> {
  const [row] = await db
    .select({ state: boardVersions.state })
    .from(boardVersions)
    .where(and(eq(boardVersions.id, versionId), eq(boardVersions.boardId, boardId)))
    .limit(1);
  return row?.state ?? null;
}

/** Keeps the latest `keep` automatic versions of a board and deletes older automatic ones. Returns how many went. */
export async function pruneAutoVersions(db: Db, boardId: string, keep = AUTO_VERSIONS_KEPT): Promise<number> {
  const autos = await db
    .select({ id: boardVersions.id })
    .from(boardVersions)
    .where(and(eq(boardVersions.boardId, boardId), eq(boardVersions.kind, 'auto')))
    .orderBy(desc(boardVersions.createdAt), desc(boardVersions.id));
  const old = autos.slice(keep).map((row) => row.id);
  if (old.length > 0) await db.delete(boardVersions).where(inArray(boardVersions.id, old));
  return old.length;
}

/** One version's details, or null if the board has no such version. */
export async function getVersionInfo(db: Db, boardId: string, versionId: string): Promise<VersionInfo | null> {
  const [row] = await db
    .select({
      id: boardVersions.id,
      name: boardVersions.name,
      kind: boardVersions.kind,
      objectCount: boardVersions.objectCount,
      createdBy: boardVersions.createdBy,
      createdByName: users.name,
      createdAt: boardVersions.createdAt,
    })
    .from(boardVersions)
    .leftJoin(users, eq(users.id, boardVersions.createdBy))
    .where(and(eq(boardVersions.id, versionId), eq(boardVersions.boardId, boardId)))
    .limit(1);
  return row ?? null;
}
