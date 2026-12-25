import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { getObjects, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * Version history and restore (section 5) through the real app: named versions, read-only previews, who may save and
 * restore, and a restore that is one forward edit everyone connected receives, with the board saved before it.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;
const providers: HocuspocusProvider[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-versions-'));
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
  for (const provider of providers) provider.destroy();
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
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('octet-stream'))
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

const newSession = async (): Promise<Session> => (await call(null, 'POST', '/api/eval/session')).body;
const sticky = (text: string, x = 0) => ({ type: 'sticky', x, y: 0, w: 100, h: 100, text });
const objectsOf = async (session: Session) =>
  (
    (await call(session.viewer_token, 'GET', `/api/boards/${session.board_id}/objects`)).body.objects as Array<{
      id: string;
      text: string;
      x: number;
    }>
  )
    .map(({ id, text, x }) => ({ id, text, x }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

describe('versions', () => {
  it('a named version is listed and previewed read-only by everyone; only editors and owners save or restore', async () => {
    const session = await newSession();
    const board = `/api/boards/${session.board_id}`;
    await call(session.editor_token, 'POST', `${board}/objects`, sticky('one'));
    await call(session.editor_token, 'POST', `${board}/objects`, sticky('two', 200));

    const saved = await call(session.editor_token, 'POST', `${board}/versions`, { name: '  Before the retro ' });
    expect(saved.status).toBe(201);
    expect(saved.body.version).toMatchObject({
      name: 'Before the retro',
      kind: 'manual',
      objectCount: 2,
      createdByName: 'Eval editor',
    });

    const listed = await call(session.viewer_token, 'GET', `${board}/versions`);
    expect(listed.body.versions).toEqual([
      expect.objectContaining({ id: saved.body.version.id, createdByName: 'Eval editor' }),
    ]);
    const preview = await call(session.viewer_token, 'GET', `${board}/versions/${saved.body.version.id}`);
    expect(preview.body.objects.map((o: { text: string }) => o.text).sort()).toEqual(['one', 'two']);
    const state = await call(session.viewer_token, 'GET', `${board}/versions/${saved.body.version.id}/state`);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state.bytes as Uint8Array);
    expect(getObjects(doc)).toHaveLength(2);

    for (const token of [session.viewer_token, session.commenter_token]) {
      expect((await call(token, 'POST', `${board}/versions`, { name: 'x' })).status).toBe(403);
      expect((await call(token, 'POST', `${board}/versions/${saved.body.version.id}/restore`)).status).toBe(403);
    }
    const other = await newSession();
    expect((await call(other.owner_token, 'GET', `${board}/versions`)).status).toBe(404);
    expect((await call(session.owner_token, 'GET', `${board}/versions/nope`)).status).toBe(404);
    expect((await call(session.owner_token, 'POST', `${board}/versions`, { name: '' })).status).toBe(400);
  });

  it('restoring makes the board equal the version in one forward edit, saves what was there first, and reaches open sockets', async () => {
    const session = await newSession();
    const board = `/api/boards/${session.board_id}`;
    const keep = (await call(session.editor_token, 'POST', `${board}/objects`, sticky('keep me'))).body.id;
    const gone = (await call(session.editor_token, 'POST', `${board}/objects`, sticky('deleted later', 200))).body.id;
    const version = (await call(session.editor_token, 'POST', `${board}/versions`, { name: 'Good state' })).body
      .version;
    const expected = await objectsOf(session);

    // A viewer watches live.
    const watcherDoc = new Y.Doc();
    const watcher = new HocuspocusProvider({
      url: `ws://${base}${WS_PATHS.sync}`,
      name: session.board_id,
      token: session.viewer_token,
      document: watcherDoc,
      WebSocketPolyfill: WebSocket,
    });
    providers.push(watcher);

    // Changes after the version: one removed, one added, one rewritten and moved.
    await sync.withBoard(session.board_id, {}, (doc) => {
      doc.transact(() => {
        const objects = doc.getMap('objects');
        objects.delete(gone);
      });
    });
    await call(session.editor_token, 'POST', `${board}/objects`, sticky('added later'));
    await call(session.editor_token, 'PATCH', `${board}/objects/${keep}`, { text: 'rewritten', x: 999 });
    const before = await objectsOf(session);

    const restored = await call(session.owner_token, 'POST', `${board}/versions/${version.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.restored).toEqual({ created: 1, deleted: 1, changed: 1 });
    expect(await objectsOf(session)).toEqual(expected);

    // The watcher's copy converges to the restored board, without reconnecting.
    const deadline = Date.now() + 10_000;
    const watched = () =>
      getObjects(watcherDoc)
        .map(({ id, text, x }) => ({ id, text, x }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    while (JSON.stringify(watched()) !== JSON.stringify(expected) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(watched()).toEqual(expected);

    // What was there before the restore is a version too, so a restore can itself be undone.
    const versions = (await call(session.viewer_token, 'GET', `${board}/versions`)).body.versions;
    expect(versions[0]).toMatchObject({
      id: restored.body.preRestore.id,
      kind: 'pre-restore',
      createdByName: 'Eval owner',
    });
    const preview = await call(session.viewer_token, 'GET', `${board}/versions/${restored.body.preRestore.id}`);
    expect(preview.body.objects.map((o: { text: string }) => o.text).sort()).toEqual(before.map((o) => o.text).sort());
    expect((await call(session.owner_token, 'POST', `${board}/versions/nope/restore`)).status).toBe(404);
  });
});
