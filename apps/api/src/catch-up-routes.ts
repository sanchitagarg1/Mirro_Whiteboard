import { catchUpBaseline, type Database, lastVisit, userNames } from '@mirro/db';
import { type BoardObject, type CatchUpInfo, type CatchUpItem, diffBoards, getObjects } from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance } from 'fastify';
import * as Y from 'yjs';
import { authenticateBoard } from './board-access';

export interface CatchUpRoutesOptions {
  database: Database;
  sync: SyncServer;
}

interface BoardParams {
  boardId: string;
}

/** Each list of a report stops here (the counts are complete). */
const LIST_LIMIT = 100;
const EXCERPT = 120;

/**
 * "Catch me up" (section 6, extra): what changed on the board since this person last left it, using the version
 * history. The board as they left it is the newest version saved by then (the sync server saves one when someone
 * leaves a board that changed); it is compared with the live board, object by object. Anyone who can open the board
 * can ask: it only reads.
 */
export async function catchUpRoutes(app: FastifyInstance, { database, sync }: CatchUpRoutesOptions) {
  const db = database.db;

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/catch-up', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    const { boardId, userId } = access;
    const nothing = (since: Date | null): CatchUpInfo => ({
      since: since?.toISOString() ?? null,
      baselineAt: null,
      exact: false,
      added: [],
      changed: [],
      removed: [],
      counts: { added: 0, changed: 0, removed: 0 },
    });
    const since = await lastVisit(db, userId, boardId);
    if (!since) return nothing(null); // a first visit
    const baseline = await catchUpBaseline(db, userId, boardId);
    if (!baseline) return nothing(since);

    const then = new Y.Doc();
    Y.applyUpdate(then, baseline.state);
    const before = getObjects(then);
    then.destroy();
    const now = await sync.withBoard(boardId, {}, (doc) => getObjects(doc));
    const diff = diffBoards(before, now);

    const names = await userNames(
      db,
      diff.added.flatMap((object) => (object.createdBy ? [object.createdBy] : [])),
    );
    const item = (object: BoardObject): CatchUpItem => ({
      id: object.id,
      type: object.type,
      text: object.text.slice(0, EXCERPT),
      x: object.x,
      y: object.y,
      w: object.w,
      h: object.h,
      by: object.createdBy ? (names.get(object.createdBy) ?? null) : null,
    });
    return {
      since: since.toISOString(),
      baselineAt: baseline.createdAt.toISOString(),
      exact: baseline.exact,
      added: diff.added.slice(0, LIST_LIMIT).map(item),
      changed: diff.changed.slice(0, LIST_LIMIT).map(({ before: previous, after, changes }) => ({
        ...item(after),
        by: null, // who changed an object is not recorded per field
        changes,
        textBefore: changes.includes('text') ? previous.text.slice(0, EXCERPT) : null,
      })),
      removed: diff.removed.slice(0, LIST_LIMIT).map((object) => ({ ...item(object), by: null })),
      counts: { added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length },
    } satisfies CatchUpInfo;
  });
}
