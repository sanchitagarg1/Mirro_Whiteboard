import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEvalSession, type Database, listVersions, openDatabase } from '@mirro/db';
import { createLogger, type Logger } from '@mirro/runtime';
import { createObject } from '@mirro/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as Y from 'yjs';
import { createSyncServer } from './sync-server';

/**
 * Automatic versions (section 5): saved periodically while a board keeps changing, once more when a session that
 * changed it ends, never while it is idle, and only the latest ones are kept. The intervals are shortened here.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let logger: Logger;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-sync-versions-'));
  logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
});

afterAll(async () => {
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const autoCount = async (boardId: string) =>
  (await listVersions(database.db, boardId)).filter((version) => version.kind === 'auto').length;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('automatic versions', () => {
  it('are saved while the board keeps changing, not while it is idle, and only the latest are kept', async () => {
    const sync = createSyncServer({
      database,
      logger,
      autoVersionMs: 250,
      autoVersionCheckMs: 50,
      keepAutoVersions: 2,
    });
    const { boardId } = await createEvalSession(database.db);
    const connection = await sync.openBoard(boardId);
    try {
      const doc = connection.document as Y.Doc;
      for (let i = 0; i < 16; i++) {
        createObject(doc, { type: 'sticky', x: i, y: 0, w: 10, h: 10, text: `n${i}` }, { origin: 'test' });
        await sleep(60);
      }
      await sleep(300);
      const versions = await listVersions(database.db, boardId);
      expect(versions.filter((v) => v.kind === 'auto')).toHaveLength(2); // more were made; the latest 2 are kept
      expect(versions[0]?.objectCount).toBeGreaterThan(versions[1]?.objectCount ?? 0);

      const idle = await autoCount(boardId);
      await sleep(600); // nothing changes: nothing is saved
      expect(await autoCount(boardId)).toBe(idle);
    } finally {
      await connection.disconnect();
      await sync.close();
    }
  });

  it('a session that changed the board ends with a version; one that only looked does not', async () => {
    const sync = createSyncServer({ database, logger, autoVersionMs: 60 * 60 * 1000 });
    const { boardId } = await createEvalSession(database.db);
    try {
      const looking = await sync.openBoard(boardId);
      await looking.disconnect();
      await sleep(200);
      expect(await autoCount(boardId)).toBe(0);

      const editing = await sync.openBoard(boardId);
      createObject(
        editing.document as Y.Doc,
        { type: 'rect', x: 0, y: 0, w: 10, h: 10, text: 'changed' },
        { origin: 'test' },
      );
      await editing.disconnect();
      const deadline = Date.now() + 5_000;
      while ((await autoCount(boardId)) === 0 && Date.now() < deadline) await sleep(50);
      const [version] = await listVersions(database.db, boardId);
      expect(version).toMatchObject({ kind: 'auto', objectCount: 1 });
    } finally {
      await sync.close();
    }
  });
});
