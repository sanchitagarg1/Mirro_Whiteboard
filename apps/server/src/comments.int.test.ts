import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * Comments, threads, mentions and notifications (section 2, M5) through the real app: who may read and write, the
 * live broadcast to everyone on the board, mentions only of people with access, the live notification, replies,
 * editing, deleting and resolving. Comments are in Postgres, never in the board document (section 4).
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;
const providers: HocuspocusProvider[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-comments-'));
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
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A board socket for this person, collecting every stateless message the server sends it. */
async function listen(session: Session, token: string) {
  const messages: Array<{ type: string; [key: string]: unknown }> = [];
  const provider = new HocuspocusProvider({
    url: `ws://${base}${WS_PATHS.sync}`,
    name: session.board_id,
    token,
    document: new Y.Doc(),
    WebSocketPolyfill: WebSocket,
    onStateless: ({ payload }) => messages.push(JSON.parse(payload)),
  });
  providers.push(provider);
  await until(() => provider.isSynced, 'the socket to sync');
  return messages;
}

async function setup() {
  const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
  const board = `/api/boards/${session.board_id}`;
  const sticky = (
    await call(session.editor_token, 'POST', `${board}/objects`, {
      type: 'sticky',
      x: 0,
      y: 0,
      w: 160,
      h: 120,
      text: 'Idea',
    })
  ).body.id as string;
  const people = (await call(session.viewer_token, 'GET', `${board}/people`)).body.people as Array<{
    id: string;
    name: string;
  }>;
  const id = (name: string) => people.find((person) => person.name === name)?.id as string;
  return { session, board, sticky, people, id };
}

describe('comments', () => {
  it('everyone on the board can read; commenters and up write; the board document never holds a comment', async () => {
    const { session, board, sticky, people } = await setup();
    expect(people.map((p) => p.name)).toEqual(['Eval commenter', 'Eval editor', 'Eval owner', 'Eval viewer']);

    const viewer = await call(session.viewer_token, 'POST', `${board}/comments`, {
      objectId: sticky,
      x: 160,
      y: 0,
      body: 'Hi',
    });
    expect(viewer.status).toBe(403);
    expect((await call(null, 'GET', `${board}/comments`)).status).toBe(401);
    expect((await call(session.commenter_token, 'POST', `${board}/comments`, { x: 0, y: 0, body: '  ' })).status).toBe(
      400,
    );
    expect(
      (await call(session.commenter_token, 'POST', `${board}/comments`, { objectId: 'nope', x: 0, y: 0, body: 'x' }))
        .status,
    ).toBe(400);

    const created = await call(session.commenter_token, 'POST', `${board}/comments`, {
      objectId: sticky,
      x: 160,
      y: 0,
      body: 'Is this in scope?',
    });
    expect(created.status).toBe(201);
    expect(created.body.thread).toMatchObject({ objectId: sticky, resolvedAt: null });
    expect(created.body.thread.comments).toEqual([
      expect.objectContaining({ authorName: 'Eval commenter', body: 'Is this in scope?', mentions: [] }),
    ]);
    const listed = await call(session.viewer_token, 'GET', `${board}/comments`);
    expect(listed.body.threads.map((t: { id: string }) => t.id)).toEqual([created.body.thread.id]);

    // Comments are not in the board: its objects are unchanged.
    const objects = (await call(session.viewer_token, 'GET', `${board}/objects`)).body.objects;
    expect(objects).toHaveLength(1);
    expect(
      (await call(session.viewer_token, 'POST', `${board}/comments/${created.body.thread.id}/replies`, { body: 'x' }))
        .status,
    ).toBe(403);
    expect((await call(session.editor_token, 'POST', `${board}/comments/nope/replies`, { body: 'x' })).status).toBe(
      404,
    );
  });

  it('a mention notifies that person live and in their list; others on the board see the thread change live', async () => {
    const { session, board, sticky, id } = await setup();
    const editorMessages = await listen(session, session.editor_token);
    const viewerMessages = await listen(session, session.viewer_token);

    const created = await call(session.commenter_token, 'POST', `${board}/comments`, {
      objectId: sticky,
      x: 160,
      y: 0,
      body: '@Eval editor can you check this?',
      mentions: [id('Eval editor'), 'not-a-person'],
    });
    expect(created.body.thread.comments[0].mentions).toEqual([id('Eval editor')]); // unknown people dropped

    await until(() => editorMessages.some((m) => m.type === 'notification'), 'the notification');
    const notification = editorMessages.find((m) => m.type === 'notification')?.notification as Record<string, unknown>;
    expect(notification).toMatchObject({
      kind: 'mention',
      actorName: 'Eval commenter',
      excerpt: '@Eval editor can you check this?',
      threadId: created.body.thread.id,
      boardName: 'Eval board',
      readAt: null,
    });
    await until(() => viewerMessages.some((m) => m.type === 'comment-thread'), 'the thread broadcast');
    expect(viewerMessages.some((m) => m.type === 'notification')).toBe(false); // the viewer was not mentioned

    const list = await call(session.editor_token, 'GET', `${board}/notifications`);
    expect(list.body.notifications).toEqual([expect.objectContaining({ id: notification.id, kind: 'mention' })]);
    expect((await call(session.viewer_token, 'GET', `${board}/notifications`)).body.notifications).toEqual([]);
    expect((await call(session.editor_token, 'POST', `${board}/notifications/read`, {})).body.marked).toBe(1);
    expect(
      (await call(session.editor_token, 'GET', `${board}/notifications`)).body.notifications[0].readAt,
    ).not.toBeNull();
  });

  it('a reply notifies the others in the thread; edit is the author’s; delete is the author’s or an owner’s', async () => {
    const { session, board, sticky } = await setup();
    const commenterMessages = await listen(session, session.commenter_token);
    const thread = (
      await call(session.commenter_token, 'POST', `${board}/comments`, {
        objectId: sticky,
        x: 160,
        y: 0,
        body: 'First',
      })
    ).body.thread;
    const replied = await call(session.editor_token, 'POST', `${board}/comments/${thread.id}/replies`, {
      body: 'Agreed',
    });
    expect(replied.body.thread.comments.map((c: { body: string }) => c.body)).toEqual(['First', 'Agreed']);
    await until(() => commenterMessages.some((m) => m.type === 'notification'), 'the reply notification');
    expect(commenterMessages.find((m) => m.type === 'notification')?.notification).toMatchObject({
      kind: 'reply',
      actorName: 'Eval editor',
    });

    const reply = replied.body.thread.comments[1];
    const editUrl = `${board}/comments/${thread.id}/${reply.id}`;
    expect((await call(session.commenter_token, 'PATCH', editUrl, { body: 'Hacked' })).status).toBe(403);
    const edited = await call(session.editor_token, 'PATCH', editUrl, { body: 'Agreed, with changes' });
    expect(edited.body.thread.comments[1]).toMatchObject({
      body: 'Agreed, with changes',
      editedAt: expect.any(String),
    });

    expect((await call(session.commenter_token, 'DELETE', editUrl)).status).toBe(403);
    expect((await call(session.owner_token, 'DELETE', editUrl)).status).toBe(204); // owners moderate
    const first = `${board}/comments/${thread.id}/${thread.comments[0].id}`;
    expect((await call(session.commenter_token, 'DELETE', first)).status).toBe(204);
    expect((await call(session.viewer_token, 'GET', `${board}/comments`)).body.threads).toEqual([]); // last one: gone
    await until(() => commenterMessages.some((m) => m.type === 'comment-thread-deleted'), 'the deletion broadcast');
  });

  it('resolving and reopening a thread, by anyone who can comment', async () => {
    const { session, board } = await setup();
    const thread = (
      await call(session.editor_token, 'POST', `${board}/comments`, { x: 500, y: 500, body: 'On the board' })
    ).body.thread;
    expect(thread.objectId).toBeNull();
    const url = `${board}/comments/${thread.id}`;
    expect((await call(session.viewer_token, 'PATCH', url, { resolved: true })).status).toBe(403);
    const resolved = await call(session.commenter_token, 'PATCH', url, { resolved: true });
    expect(resolved.body.thread).toMatchObject({ resolvedByName: 'Eval commenter', resolvedAt: expect.any(String) });
    const reopened = await call(session.editor_token, 'PATCH', url, { resolved: false });
    expect(reopened.body.thread).toMatchObject({ resolvedByName: null, resolvedAt: null });
  });
});
