import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { createEvalSession, type Database, deleteExpiredEvalBoards, loadBoardHistory, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { getObject, getObjects, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * Section 1, the fixed test contract, rule by rule, over real HTTP against the real app (live sync server, real
 * database: PGlite, or Postgres with TEST_DATABASE_URL).
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-contract-'));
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

async function call(
  method: string,
  route: string,
  {
    token,
    body,
    rawBody,
    authorization,
  }: { token?: string; body?: unknown; rawBody?: string; authorization?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (authorization !== undefined) headers.authorization = authorization;
  if (body !== undefined || rawBody !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`http://${base}${route}`, {
    method,
    headers,
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

async function newSession(): Promise<Session> {
  const response = await call('POST', '/api/eval/session');
  expect(response.status).toBe(200);
  return response.json as Session;
}

const objectsPath = (boardId: string) => `/api/boards/${boardId}/objects`;
const sticky = { type: 'sticky', x: 10, y: 20, w: 120, h: 80, text: 'hello' };

async function post(session: Session, body: unknown, token = session.owner_token) {
  return call('POST', objectsPath(session.board_id), { token, body });
}

async function list(session: Session, token = session.viewer_token) {
  const response = await call('GET', objectsPath(session.board_id), { token });
  expect(response.status).toBe(200);
  return response.json.objects as Array<Record<string, unknown>>;
}

/** The board as stored in the database, not the live copy. */
async function stored(boardId: string) {
  const history = await loadBoardHistory(database.db, boardId);
  const doc = new Y.Doc();
  if (history.snapshot) Y.applyUpdate(doc, history.snapshot);
  for (const update of history.updates) Y.applyUpdate(doc, update);
  return getObjects(doc);
}

describe('POST /api/eval/session', () => {
  it('returns exactly board_id and the four tokens, all different', async () => {
    const response = await call('POST', '/api/eval/session');
    expect(response.status).toBe(200);
    expect(Object.keys(response.json).sort()).toEqual(
      ['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token'].sort(),
    );
    const values = Object.values(response.json) as string[];
    for (const value of values) expect(value).toEqual(expect.any(String));
    expect(new Set(values).size).toBe(5);
  });

  it('creates a board each token can read (empty to begin with)', async () => {
    const session = await newSession();
    for (const token of [session.owner_token, session.editor_token, session.commenter_token, session.viewer_token]) {
      expect(await list(session, token)).toEqual([]);
    }
  });

  it('answers 404, like any unknown route, when EVAL_MODE is off', async () => {
    const logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
    const config = {
      trustProxy: true,
      allowedOrigins: [],
      webDistDir: tempDir,
      internalSecret: undefined,
      evalMode: false,
    };
    const off = buildApp({ config, logger, database, state: { shuttingDown: false }, sync });
    try {
      const response = await off.inject({ method: 'POST', url: '/api/eval/session' });
      const unknown = await off.inject({ method: 'POST', url: '/api/no-such-route' });
      expect(response.statusCode).toBe(404);
      expect(response.body).toBe(unknown.body);
    } finally {
      await off.close();
    }
  });
});

describe('authentication (401) and unknown boards (404)', () => {
  it.each([
    ['no Authorization header', undefined],
    ['a different scheme', 'Token abc12345'],
    ['an empty bearer', 'Bearer '],
    ['an unknown token', 'Bearer mev_this-token-does-not-exist-anywhere'],
    ['characters that are never in a token', 'Bearer <script>alert(1)</script>'],
  ])('401 for %s, on GET, POST and PATCH', async (_label, authorization) => {
    const session = await newSession();
    const options = authorization === undefined ? {} : { authorization };
    expect((await call('GET', objectsPath(session.board_id), options)).status).toBe(401);
    expect((await call('POST', objectsPath(session.board_id), { ...options, body: sticky })).status).toBe(401);
    expect((await call('PATCH', `${objectsPath(session.board_id)}/x`, { ...options, body: { x: 1 } })).status).toBe(
      401,
    );
  });

  it('404 for an unknown board, and for another board than the token’s', async () => {
    const session = await newSession();
    const other = await newSession();
    for (const boardId of ['no-such-board', other.board_id]) {
      expect((await call('GET', objectsPath(boardId), { token: session.owner_token })).status).toBe(404);
      expect((await call('POST', objectsPath(boardId), { token: session.owner_token, body: sticky })).status).toBe(404);
    }
  });
});

describe('GET /api/boards/{board_id}/objects', () => {
  it('all four roles can read, and objects carry id, type, x, y, w, h and text', async () => {
    const session = await newSession();
    const { json } = await post(session, sticky);
    for (const token of [session.owner_token, session.editor_token, session.commenter_token, session.viewer_token]) {
      const [object] = await list(session, token);
      expect(object).toMatchObject({ id: json.id, type: 'sticky', x: 10, y: 20, w: 120, h: 80, text: 'hello' });
    }
  });
});

describe('POST /api/boards/{board_id}/objects', () => {
  it('owners and editors create objects and get exactly {"id"}', async () => {
    const session = await newSession();
    for (const token of [session.owner_token, session.editor_token]) {
      const response = await post(session, sticky, token);
      expect(response.status).toBe(200);
      expect(Object.keys(response.json)).toEqual(['id']);
      expect(response.json.id).toEqual(expect.any(String));
    }
    expect(await list(session)).toHaveLength(2);
  });

  it('403 for commenters and viewers, and nothing is created', async () => {
    const session = await newSession();
    for (const token of [session.commenter_token, session.viewer_token]) {
      expect((await post(session, sticky, token)).status).toBe(403);
      expect((await post(session, { type: 'nonsense' }, token)).status).toBe(403); // role is checked before input
    }
    expect(await list(session)).toEqual([]);
  });

  it('creates every object type', async () => {
    const session = await newSession();
    for (const type of ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']) {
      expect((await post(session, { ...sticky, type })).status).toBe(200);
    }
    expect((await list(session)).map((object) => object.type).sort()).toEqual([
      'connector',
      'ellipse',
      'frame',
      'rect',
      'sticky',
      'text',
    ]);
  });

  it('a connector with only x, y, w, h is a free line; from and to attach it to objects', async () => {
    const session = await newSession();
    const free = await post(session, { type: 'connector', x: 0, y: 0, w: 200, h: -50 });
    expect(free.status).toBe(200);
    const a = (await post(session, sticky)).json.id;
    const b = (await post(session, { ...sticky, x: 400 })).json.id;
    const bound = await post(session, { type: 'connector', x: 0, y: 0, w: 1, h: 1, from: a, to: b });
    expect(bound.status).toBe(200);
    const objects = await list(session);
    expect(objects.find((object) => object.id === free.json.id)).toMatchObject({
      from: null,
      to: null,
      w: 200,
      h: -50,
    });
    expect(objects.find((object) => object.id === bound.json.id)).toMatchObject({ from: a, to: b });
    expect((await post(session, { type: 'connector', x: 0, y: 0, w: 1, h: 1, from: 'missing' })).status).toBe(400);
  });

  it.each([
    ['a missing type', { x: 0, y: 0, w: 1, h: 1 }],
    ['an unknown type', { ...sticky, type: 'hexagon' }],
    ['a missing coordinate', { type: 'sticky', y: 0, w: 1, h: 1 }],
    ['a coordinate given as text', { ...sticky, x: '10' }],
    ['a negative size on a shape', { ...sticky, w: -5 }],
    ['an array instead of an object', [sticky]],
  ])('400 for %s', async (_label, body) => {
    const session = await newSession();
    const response = await post(session, body);
    expect(response.status).toBe(400);
    expect(response.json.error).toBe('invalid_input');
  });

  it('400 for a non-finite number (1e400 in JSON is Infinity) and for malformed JSON', async () => {
    const session = await newSession();
    const route = objectsPath(session.board_id);
    const infinite = '{"type":"sticky","x":1e400,"y":0,"w":1,"h":1,"text":""}';
    expect((await call('POST', route, { token: session.owner_token, rawBody: infinite })).status).toBe(400);
    expect((await call('POST', route, { token: session.owner_token, rawBody: '{"type":' })).status).toBe(400);
  });

  it('acknowledges only after the update is stored: the database has it when the response arrives', async () => {
    const session = await newSession();
    const { json } = await post(session, { ...sticky, text: 'durable' });
    expect((await stored(session.board_id)).find((object) => object.id === json.id)?.text).toBe('durable');
  });

  it('reads its own writes: a GET right after the POST sees the object', async () => {
    const session = await newSession();
    const { json } = await post(session, sticky, session.editor_token);
    expect((await list(session, session.viewer_token)).some((object) => object.id === json.id)).toBe(true);
  });
});

describe('PATCH /api/boards/{board_id}/objects/{id}', () => {
  async function setup() {
    const session = await newSession();
    const id = (await post(session, { ...sticky, color: 'yellow' })).json.id as string;
    const patch = (body: unknown, token = session.owner_token) =>
      call('PATCH', `${objectsPath(session.board_id)}/${id}`, { token, body });
    return { session, id, patch };
  }

  it('changes only the fields sent and returns the updated object', async () => {
    const { session, id, patch } = await setup();
    const response = await patch({ x: 500 }, session.editor_token);
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ id, x: 500, y: 20, w: 120, h: 80, text: 'hello', color: 'yellow' });
    expect((await list(session)).find((object) => object.id === id)).toMatchObject({ x: 500, text: 'hello' });
  });

  it('updates text, clears nullable fields, and moves a frame’s contents with it', async () => {
    const { session, patch } = await setup();
    expect((await patch({ text: 'new text', color: null })).json).toMatchObject({ text: 'new text', color: null });
    const frame = (await post(session, { type: 'frame', x: 0, y: 0, w: 500, h: 500 })).json.id;
    const inside = (await post(session, { ...sticky, parentId: frame })).json.id;
    await call('PATCH', `${objectsPath(session.board_id)}/${frame}`, { token: session.owner_token, body: { x: 100 } });
    expect((await list(session)).find((object) => object.id === inside)).toMatchObject({ x: 110 });
  });

  it.each([
    ['a change to id', { id: 'something-else' }],
    ['an unknown field', { colour: 'red' }],
    ['a value of the wrong type', { locked: 'yes' }],
    ['an empty body', {}],
  ])('400 for %s, and the object is unchanged', async (_label, body) => {
    const { session, id, patch } = await setup();
    expect((await patch(body)).status).toBe(400);
    expect((await list(session)).find((object) => object.id === id)).toMatchObject({ id, x: 10, text: 'hello' });
  });

  it('400 for a non-finite value', async () => {
    const { session, id } = await setup();
    const route = `${objectsPath(session.board_id)}/${id}`;
    expect((await call('PATCH', route, { token: session.owner_token, rawBody: '{"w":1e400}' })).status).toBe(400);
  });

  it('403 for commenters and viewers', async () => {
    const { session, patch } = await setup();
    expect((await patch({ x: 1 }, session.commenter_token)).status).toBe(403);
    expect((await patch({ x: 1 }, session.viewer_token)).status).toBe(403);
  });

  it('404 for an unknown object, and for an object on another board', async () => {
    const { session } = await setup();
    const other = await newSession();
    const elsewhere = (await post(other, sticky)).json.id;
    for (const objectId of ['no-such-object', elsewhere]) {
      const response = await call('PATCH', `${objectsPath(session.board_id)}/${objectId}`, {
        token: session.owner_token,
        body: { x: 1 },
      });
      expect(response.status).toBe(404);
    }
  });
});

describe('the same live document as the canvas', () => {
  it('an open browser sees REST changes without refreshing', async () => {
    const session = await newSession();
    const document = new Y.Doc();
    const browser = new HocuspocusProvider({
      url: `ws://${base}${WS_PATHS.sync}`,
      name: session.board_id,
      token: session.viewer_token, // the same tokens work on the WebSocket
      document,
      WebSocketPolyfill: WebSocket,
    });
    try {
      const until = async (check: () => boolean) => {
        const deadline = Date.now() + 10_000;
        while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(check()).toBe(true);
      };
      await until(() => browser.isSynced);
      const { json } = await post(session, sticky, session.editor_token);
      await until(() => getObject(document, json.id) !== undefined);
      await call('PATCH', `${objectsPath(session.board_id)}/${json.id}`, {
        token: session.owner_token,
        body: { text: 'live' },
      });
      await until(() => getObject(document, json.id)?.text === 'live');
    } finally {
      browser.destroy();
    }
  });
});

describe('concurrency: nothing lost', () => {
  it('50 parallel POSTs and 30 parallel PATCHes from four clients all land, live and stored', async () => {
    const session = await newSession();
    const writers = [session.owner_token, session.editor_token];
    const targets = await Promise.all(
      [0, 1, 2, 3, 4].map(() => post(session, sticky).then((r) => r.json.id as string)),
    );
    // Every (object, field) pair has exactly one writer, so each final value is known exactly.
    const fields = { x: 1000, y: 2000, w: 300, h: 400, text: 'patched', color: 'blue' } as const;
    const patches = targets.flatMap((id, index) =>
      Object.entries(fields).map(([field, value]) => ({
        id,
        body: { [field]: typeof value === 'number' ? value + index : `${value}-${index}` },
      })),
    );

    const results = await Promise.all([
      ...Array.from({ length: 50 }, (_, index) =>
        post(session, { ...sticky, x: index, text: `parallel ${index}` }, writers[index % 2]),
      ),
      ...patches.map(({ id, body }, index) =>
        call('PATCH', `${objectsPath(session.board_id)}/${id}`, { token: writers[index % 2], body }),
      ),
    ]);
    expect(results.every((result) => result.status === 200)).toBe(true);

    const created = results.slice(0, 50).map((result) => result.json.id as string);
    expect(new Set(created).size).toBe(50);
    const live = await list(session);
    expect(live).toHaveLength(55);
    for (const id of created) expect(live.some((object) => object.id === id)).toBe(true);
    targets.forEach((id, index) => {
      expect(live.find((object) => object.id === id)).toMatchObject({
        x: 1000 + index,
        y: 2000 + index,
        w: 300 + index,
        h: 400 + index,
        text: `patched-${index}`,
        color: `blue-${index}`,
      });
    });
    // And the database holds exactly what the live document shows.
    expect(JSON.stringify(await stored(session.board_id))).toBe(JSON.stringify(live));
  });
});

describe('eval boards expire after 7 days', () => {
  it('deletes expired eval boards with their tokens and users, and keeps fresh ones', async () => {
    const old = await createEvalSession(database.db, new Date(Date.now() - 8 * 24 * 60 * 60 * 1000));
    const fresh = await newSession();
    const deleted = await deleteExpiredEvalBoards(database.db);
    expect(deleted).toContain(old.boardId);
    expect(deleted).not.toContain(fresh.board_id);
    expect((await call('GET', objectsPath(old.boardId), { token: old.tokens.owner })).status).toBe(401);
    expect((await call('GET', objectsPath(fresh.board_id), { token: fresh.owner_token })).status).toBe(200);
  });
});

describe('endpoints for the web app', () => {
  it('GET /api/config says whether eval mode is on, without a token', async () => {
    expect(await call('GET', '/api/config')).toEqual({ status: 200, json: { evalMode: true } });
  });

  it('GET /api/boards/{id}/me returns who I am and what I may do', async () => {
    const session = await newSession();
    const me = (token: string) => call('GET', `/api/boards/${session.board_id}/me`, { token });
    expect((await me(session.editor_token)).json).toMatchObject({
      user: { name: 'Eval editor', color: expect.stringMatching(/^#/) },
      role: 'editor',
      canEdit: true,
      canComment: true,
    });
    expect((await me(session.commenter_token)).json).toMatchObject({
      role: 'commenter',
      canEdit: false,
      canComment: true,
    });
    expect((await me(session.viewer_token)).json).toMatchObject({ role: 'viewer', canEdit: false, canComment: false });
    expect((await call('GET', `/api/boards/${session.board_id}/me`)).status).toBe(401);
    expect((await call('GET', '/api/boards/nope/me', { token: session.owner_token })).status).toBe(404);
  });
});
