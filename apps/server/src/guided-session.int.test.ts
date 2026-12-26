import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { getObjects, getSession, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * Guided session (section 6, extra) through the real app: "Private notes must stay out of the shared document until
 * revealed; hiding them only in the UI is not private." Checked on a viewer's live socket (its copy of the document
 * and every message it receives), on the REST reads of the other people, and then the reveal, the server-clock timer,
 * the steps and who may run them.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;
const providers: HocuspocusProvider[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-session-'));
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

/** A viewer's live socket: its copy of the board document and every message the server sends it. */
async function watch(session: Session, token: string) {
  const messages: string[] = [];
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://${base}${WS_PATHS.sync}`,
    name: session.board_id,
    token,
    document: doc,
    WebSocketPolyfill: WebSocket,
    onStateless: ({ payload }) => messages.push(payload),
  });
  providers.push(provider);
  await until(() => provider.isSynced, 'the socket to sync');
  /** Everything this tab has received, as text: the whole document's bytes and the messages. */
  const received = () => Buffer.from(Y.encodeStateAsUpdate(doc)).toString('utf8') + messages.join('\n');
  return { doc, messages, received };
}

const viewport = { x: 0, y: 0, w: 1400, h: 900 };

describe('guided session', () => {
  it('keeps private notes out of the document and out of everyone else’s reads until the reveal', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    const board = `/api/boards/${session.board_id}`;
    const people = (await call(session.viewer_token, 'GET', `${board}/people`)).body.people as Array<{
      id: string;
      name: string;
    }>;
    const id = (name: string) => people.find((person) => person.name === name)?.id as string;
    const viewer = await watch(session, session.viewer_token);

    // Who may run a session: people who can edit.
    for (const token of [session.viewer_token, session.commenter_token])
      expect((await call(token, 'POST', `${board}/session`, { action: 'start', kind: 'retro' })).status).toBe(403);
    expect((await call(null, 'POST', `${board}/session`, { action: 'start', kind: 'retro' })).status).toBe(401);
    expect(
      (await call(session.owner_token, 'POST', `${board}/session`, { action: 'start', kind: 'nope' })).status,
    ).toBe(400);
    const started = await call(session.owner_token, 'POST', `${board}/session`, { action: 'start', kind: 'retro' });
    expect(started.status).toBe(201);
    const sessionId = started.body.session.id as string;
    expect(started.body.session).toMatchObject({
      kind: 'retro',
      step: 'write',
      voteLimit: 3,
      startedByName: 'Eval owner',
    });
    expect(
      (await call(session.editor_token, 'POST', `${board}/session`, { action: 'start', kind: 'brainstorm' })).status,
    ).toBe(409);
    // The agenda itself is shared: it reaches the viewer's document.
    await until(() => getSession(viewer.doc)?.id === sessionId, 'the session to reach the viewer');

    const secret = 'Billing rewrite is the real risk';
    const editorNote = await call(session.editor_token, 'POST', `${board}/session/notes`, {
      sessionId,
      text: secret,
      column: 1,
    });
    expect(editorNote.status).toBe(201);
    const ownerNote = await call(session.owner_token, 'POST', `${board}/session/notes`, {
      sessionId,
      text: 'Pairing helped',
      column: 0,
    });
    expect(ownerNote.status).toBe(201);
    for (const body of [
      { sessionId, text: 'x', column: 3 }, // a retro has three columns
      { sessionId, text: '   ', column: 0 },
      { sessionId, text: 'x', column: 0, extra: true },
    ])
      expect((await call(session.editor_token, 'POST', `${board}/session/notes`, body)).status).toBe(400);
    expect(
      (await call(session.commenter_token, 'POST', `${board}/session/notes`, { sessionId, text: 'x', column: 0 }))
        .status,
    ).toBe(403);
    expect(
      (await call(session.editor_token, 'POST', `${board}/session/notes`, { sessionId: 'old', text: 'x', column: 0 }))
        .status,
    ).toBe(409);

    // Everyone sees how many notes there are; each person reads only their own.
    await until(() => viewer.messages.some((m) => JSON.parse(m).count === 2), 'the note count to reach the viewer');
    const mine = (token: string) => call(token, 'GET', `${board}/session/notes`);
    expect((await mine(session.editor_token)).body).toMatchObject({
      sessionId,
      count: 2,
      notes: [{ text: secret, column: 1 }],
    });
    expect((await mine(session.editor_token)).body.notes).toHaveLength(1);
    expect((await mine(session.owner_token)).body.notes.map((n: { text: string }) => n.text)).toEqual([
      'Pairing helped',
    ]);
    expect((await mine(session.viewer_token)).body).toEqual({ sessionId, count: 2, notes: [] });
    // Nobody else can change or delete a note.
    const noteId = editorNote.body.note.id as string;
    expect(
      (await call(session.owner_token, 'PATCH', `${board}/session/notes/${noteId}`, { text: 'mine now' })).status,
    ).toBe(404);
    expect((await call(session.owner_token, 'DELETE', `${board}/session/notes/${noteId}`)).status).toBe(404);
    expect(
      (await call(session.editor_token, 'PATCH', `${board}/session/notes/${noteId}`, { column: 2 })).body.note.column,
    ).toBe(2);

    // Not in the document, not in any message, not in anyone's REST read of the board.
    const objects = (await call(session.viewer_token, 'GET', `${board}/objects`)).body.objects as Array<{
      text: string;
    }>;
    expect(objects.some((o) => o.text.includes('Billing'))).toBe(false);
    expect(viewer.received()).not.toContain('Billing');
    expect(viewer.received()).not.toContain('Pairing');

    // Steps: leaving "write" is the reveal.
    expect(
      (await call(session.editor_token, 'POST', `${board}/session`, { action: 'step', sessionId, step: 'vote' }))
        .status,
    ).toBe(409);
    const revealed = await call(session.editor_token, 'POST', `${board}/session`, {
      action: 'reveal',
      sessionId,
      viewport,
    });
    expect(revealed.status).toBe(200);
    expect(revealed.body).toMatchObject({ revealed: 2, session: { step: 'group' } });
    expect(
      (await call(session.editor_token, 'POST', `${board}/session`, { action: 'reveal', sessionId, viewport })).status,
    ).toBe(409);

    // Now they are stickies, by their authors, in the right columns, for everyone, and the private copies are gone.
    await until(() => getObjects(viewer.doc).some((o) => o.text === secret), 'the reveal to reach the viewer');
    const after = (await call(session.viewer_token, 'GET', `${board}/objects`)).body.objects as Array<{
      id: string;
      type: string;
      text: string;
      createdBy: string;
      parentId: string | null;
    }>;
    const frames = new Map(after.filter((o) => o.type === 'frame').map((o) => [o.id, o.text]));
    const sticky = (text: string) => after.find((o) => o.type === 'sticky' && o.text === text);
    expect(sticky(secret)).toMatchObject({ createdBy: id('Eval editor') });
    expect(frames.get(sticky(secret)?.parentId as string)).toBe('Actions');
    expect(sticky('Pairing helped')).toMatchObject({ createdBy: id('Eval owner') });
    expect(frames.get(sticky('Pairing helped')?.parentId as string)).toBe('What went well');
    expect((await mine(session.editor_token)).body).toMatchObject({ count: 0, notes: [] });
    expect(
      (await call(session.editor_token, 'POST', `${board}/session/notes`, { sessionId, text: 'late', column: 0 }))
        .status,
    ).toBe(409);

    // The timer runs on the server's clock.
    const timed = await call(session.owner_token, 'POST', `${board}/session`, {
      action: 'timer',
      sessionId,
      seconds: 120,
    });
    expect(timed.body.session.timer.durationMs).toBe(120_000);
    expect(Math.abs(timed.body.session.timer.endsAt - (timed.body.now + 120_000))).toBeLessThan(2_000);
    const clock = (await call(null, 'GET', '/api/time')).body.now as number;
    expect(Math.abs(clock - Date.now())).toBeLessThan(2_000);

    expect(
      (await call(session.owner_token, 'POST', `${board}/session`, { action: 'step', sessionId, step: 'vote' })).body
        .session,
    ).toMatchObject({
      step: 'vote',
      timer: null,
    });
    expect((await call(session.viewer_token, 'POST', `${board}/session`, { action: 'end', sessionId })).status).toBe(
      403,
    );
    expect(
      (await call(session.owner_token, 'POST', `${board}/session`, { action: 'end', sessionId })).body.session,
    ).toBeNull();
    await until(() => getSession(viewer.doc) === null, 'the end to reach the viewer');
    expect((await mine(session.editor_token)).body).toEqual({ sessionId: null, notes: [], count: 0 });
    // The stickies stay.
    expect(getObjects(viewer.doc).some((o) => o.text === 'Pairing helped')).toBe(true);
  });

  it('drops the notes of a session that ended without a reveal', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    const board = `/api/boards/${session.board_id}`;
    const first = (await call(session.owner_token, 'POST', `${board}/session`, { action: 'start', kind: 'brainstorm' }))
      .body.session.id as string;
    await call(session.editor_token, 'POST', `${board}/session/notes`, {
      sessionId: first,
      text: 'Never shown',
      column: 0,
    });
    await call(session.owner_token, 'POST', `${board}/session`, { action: 'end', sessionId: first });
    const second = (
      await call(session.owner_token, 'POST', `${board}/session`, { action: 'start', kind: 'brainstorm' })
    ).body.session.id as string;
    const notes = (await call(session.editor_token, 'GET', `${board}/session/notes`)).body;
    expect(notes).toEqual({ sessionId: second, notes: [], count: 0 });
    const revealed = await call(session.owner_token, 'POST', `${board}/session`, {
      action: 'reveal',
      sessionId: second,
      viewport,
    });
    expect(revealed.body.revealed).toBe(0);
    const objects = (await call(session.owner_token, 'GET', `${board}/objects`)).body.objects as Array<{
      text: string;
    }>;
    expect(objects.map((o) => o.text)).toEqual(['Ideas']); // the empty column's frame, and nothing from before
  });
});
