import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type Database, listVersions, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { type CatchUpInfo, deleteObject, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * "Catch me up" (section 6, extra): "summarises what changed since my last visit, using the version history, with
 * links to objects." Through the real app and real sockets: leaving a board records the visit (and saves a version
 * when the board changed), and the next visit lists what was added, changed and removed since.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-catch-up-'));
  const logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
  sync = createSyncServer({ database, logger });
  const config = {
    trustProxy: true,
    allowedOrigins: [],
    webDistDir: path.join(tempDir, 'none'),
    internalSecret: undefined,
    evalMode: true,
    rateLimits: { authPerIp: 1000, loginPerEmail: 1000, apiPerMinute: 100_000 },
  };
  app = buildApp({ config, logger, database, state: { shuttingDown: false }, sync });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
  await sync?.close();
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}

async function call(token: string | null, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`http://${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Opens the board live as this person, like a browser tab; `leave` closes it. */
async function visit(session: Session, token: string) {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://${base}${WS_PATHS.sync}`,
    name: session.board_id,
    token,
    document: doc,
    WebSocketPolyfill: WebSocket,
  });
  await until(() => provider.isSynced, 'the socket to sync');
  return { doc, leave: () => provider.destroy() };
}

describe('catch me up', () => {
  it('lists what was added, changed and removed since this person last left, and who added what', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    const board = `/api/boards/${session.board_id}`;
    const add = async (text: string, x: number, y = 0) =>
      (await call(session.editor_token, 'POST', `${board}/objects`, { type: 'sticky', x, y, w: 200, h: 150, text }))
        .body.id as string;
    const keep = await add('Keep me', 0);
    const change = await add('Change me', 300);
    const remove = await add('Remove me', 600);
    const catchUp = async (token: string) => (await call(token, 'GET', `${board}/catch-up`)).body as CatchUpInfo;

    expect((await call(null, 'GET', `${board}/catch-up`)).status).toBe(401);
    // A first visit: nothing to catch up on.
    expect(await catchUp(session.viewer_token)).toMatchObject({
      since: null,
      counts: { added: 0, changed: 0, removed: 0 },
    });

    // The viewer looks at the board and leaves: the visit is recorded, with a version of the board as they left it.
    const versionsBefore = (await listVersions(database.db, session.board_id)).length;
    const first = await visit(session, session.viewer_token);
    first.leave();
    await until(async () => (await catchUp(session.viewer_token)).since !== null, 'the visit to be recorded');
    expect((await listVersions(database.db, session.board_id)).length).toBe(versionsBefore + 1);
    expect(await catchUp(session.viewer_token)).toMatchObject({
      exact: true,
      counts: { added: 0, changed: 0, removed: 0 },
    });

    // While they are away: a new note, a changed one, a deleted one, and one moved.
    const added = await add('New idea', 0, 400);
    await call(session.editor_token, 'PATCH', `${board}/objects/${change}`, { text: 'Changed wording' });
    await call(session.owner_token, 'PATCH', `${board}/objects/${keep}`, { x: 40 });
    const editor = await visit(session, session.editor_token);
    deleteObject(editor.doc, remove, { origin: 'test' });
    await until(
      async () =>
        !(await call(session.editor_token, 'GET', `${board}/objects`)).body.objects.some(
          (o: { id: string }) => o.id === remove,
        ),
      'the delete to reach the server',
    );
    editor.leave();

    const report = await catchUp(session.viewer_token);
    expect(report).toMatchObject({ exact: true, counts: { added: 1, changed: 2, removed: 1 } });
    expect(report.added).toEqual([
      expect.objectContaining({ id: added, type: 'sticky', text: 'New idea', by: 'Eval editor', x: 0, y: 400 }),
    ]);
    expect(report.changed).toEqual([
      expect.objectContaining({ id: keep, changes: ['moved'], textBefore: null }),
      expect.objectContaining({ id: change, text: 'Changed wording', changes: ['text'], textBefore: 'Change me' }),
    ]);
    expect(report.removed).toEqual([expect.objectContaining({ id: remove, text: 'Remove me', x: 600 })]);
    // Someone else's catch-up is their own: the editor never left before these changes were made... by the viewer.
    expect((await catchUp(session.commenter_token)).since).toBeNull();

    // After this visit ends, the next one starts from here.
    const second = await visit(session, session.viewer_token);
    second.leave();
    await until(
      async () => (await catchUp(session.viewer_token)).counts.added === 0,
      'the second visit to be recorded',
    );
    expect(await catchUp(session.viewer_token)).toMatchObject({ counts: { added: 0, changed: 0, removed: 0 } });
  });
});
