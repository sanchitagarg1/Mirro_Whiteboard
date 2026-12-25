import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendBoardUpdate,
  compactBoard,
  countBoardUpdates,
  createEvalSession,
  type Database,
  loadBoardHistory,
  openDatabase,
} from '@mirro/db';
import { createLogger, type Logger } from '@mirro/runtime';
import { createObject, getObjects, moveObjects, setText } from '@mirro/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createSyncServer } from './sync-server';

/**
 * Compaction with real Yjs documents (section 5): the snapshot loads exactly like the rows it replaced, writes during
 * compaction are never lost, and the sync server compacts by itself after enough rows and when the last person leaves.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let logger: Logger;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-sync-compaction-'));
  logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
});

afterAll(async () => {
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const newBoard = async () => (await createEvalSession(database.db)).boardId;

/** The board as the server would load it: snapshot, then the remaining rows. */
async function loaded(boardId: string): Promise<Y.Doc> {
  const history = await loadBoardHistory(database.db, boardId);
  const doc = new Y.Doc();
  if (history.snapshot) Y.applyUpdate(doc, history.snapshot);
  for (const update of history.updates) Y.applyUpdate(doc, update);
  return doc;
}

const yjsMerge = (snapshot: Uint8Array | null, updates: Uint8Array[]) => {
  const doc = new Y.Doc();
  if (snapshot) Y.applyUpdate(doc, snapshot);
  for (const update of updates) Y.applyUpdate(doc, update);
  return Y.encodeStateAsUpdate(doc);
};

/** A replica whose every update is appended as its own row, as the update log would (without batching). */
function writer(boardId: string, pending: Promise<void>[]) {
  const doc = new Y.Doc();
  doc.on('update', (update: Uint8Array) => pending.push(appendBoardUpdate(database.db, boardId, update)));
  return doc;
}

describe('compaction with Yjs documents', () => {
  it('the snapshot loads exactly like the rows it replaced, and is smaller', async () => {
    const boardId = await newBoard();
    const pending: Promise<void>[] = [];
    const doc = writer(boardId, pending);
    const ids = Array.from({ length: 40 }, (_, i) =>
      createObject(doc, { type: 'sticky', x: i, y: 0, w: 100, h: 100, text: `note ${i}` }, { origin: 'test' }),
    );
    for (const id of ids.slice(0, 20)) setText(doc, id, 'edited', { origin: 'test' });
    moveObjects(doc, ids.slice(20), 10, 10, { origin: 'test' });
    await Promise.all(pending);

    const before = await loadBoardHistory(database.db, boardId);
    const rowBytes = before.updates.reduce((sum, update) => sum + update.byteLength, 0);
    const result = await compactBoard(database.db, boardId, yjsMerge);
    expect(result.rows).toBe(before.updates.length);
    expect(result.bytes).toBeLessThan(rowBytes);
    expect(await countBoardUpdates(database.db, boardId)).toBe(0);
    expect(getObjects(await loaded(boardId))).toEqual(getObjects(doc));
  });

  it('writes made while compactions run are never lost', async () => {
    const boardId = await newBoard();
    const pending: Promise<void>[] = [];
    const writers = Array.from({ length: 4 }, () => writer(boardId, pending));
    let writing = true;
    const compactor = (async () => {
      while (writing) {
        await compactBoard(database.db, boardId, yjsMerge);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    for (let round = 0; round < 25; round++) {
      writers.forEach((doc, w) => {
        createObject(doc, { type: 'sticky', x: round, y: w, w: 10, h: 10, text: `w${w}-${round}` }, { origin: 'test' });
      });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await Promise.all(pending);
    writing = false;
    await compactor;

    const texts = getObjects(await loaded(boardId)).map((object) => object.text);
    expect(texts).toHaveLength(100);
    for (let w = 0; w < 4; w++) for (let round = 0; round < 25; round++) expect(texts).toContain(`w${w}-${round}`);
  });
});

describe('the sync server compacts by itself', () => {
  it('after enough new rows, and when the last person leaves; the board then loads from one snapshot', async () => {
    const sync = createSyncServer({ database, logger, compactAfterRows: 5 });
    const boardId = await newBoard();
    try {
      for (let i = 0; i < 12; i++) {
        await sync.withBoard(boardId, {}, (doc) =>
          createObject(doc, { type: 'rect', x: i, y: 0, w: 10, h: 10, text: `r${i}` }, { origin: 'test' }),
        );
        await sync.stored(boardId);
      }
      const deadline = Date.now() + 10_000;
      while ((await countBoardUpdates(database.db, boardId)) >= 5 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await countBoardUpdates(database.db, boardId)).toBeLessThan(5);
      expect((await loadBoardHistory(database.db, boardId)).snapshot).not.toBeNull();

      // The last (direct) connection leaves and the board unloads: everything is folded in.
      const connection = await sync.openBoard(boardId);
      createObject(
        connection.document as Y.Doc,
        { type: 'rect', x: 99, y: 0, w: 10, h: 10, text: 'last' },
        { origin: 'test' },
      );
      await sync.stored(boardId);
      await connection.disconnect();
      while ((await countBoardUpdates(database.db, boardId)) > 0 && Date.now() < deadline + 10_000) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await countBoardUpdates(database.db, boardId)).toBe(0);
    } finally {
      await sync.close();
    }

    // A new server (a restart) loads the board from the snapshot alone, complete.
    const restarted = createSyncServer({ database, logger, compactAfterRows: 5 });
    try {
      const texts = await restarted.withBoard(boardId, {}, (doc) => getObjects(doc).map((object) => object.text));
      expect(texts).toHaveLength(13);
      expect(texts).toContain('last');
    } finally {
      await restarted.close();
    }
  });
});

describe('shutdown', () => {
  it('stores edits that were still waiting for the next insert before it closes (section 5: flush on SIGTERM)', async () => {
    const sync = createSyncServer({ database, logger, flushDelayMs: 5_000 }); // nothing would be written for 5 s
    const boardId = await newBoard();
    await sync.withBoard(boardId, {}, (doc) =>
      createObject(
        doc,
        { type: 'sticky', x: 0, y: 0, w: 10, h: 10, text: 'typed just before shutdown' },
        { origin: 'test' },
      ),
    );
    expect(await countBoardUpdates(database.db, boardId)).toBe(0); // still queued
    await sync.close();
    expect(getObjects(await loaded(boardId)).map((object) => object.text)).toContain('typed just before shutdown');
  });
});
