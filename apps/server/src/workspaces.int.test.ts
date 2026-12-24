import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { ACCESS_CLOSE_REASONS, COOKIE_SESSION_TOKEN, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * Workspaces, boards and members (P3, section 2 M1; section 5 permissions), over real HTTP and WebSockets against
 * the real app: roles from workspaces and direct membership, owner-only actions, the last-owner rule, sign-in on
 * sockets through the session cookie, and live sockets updated or closed when access changes.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;
const providers: HocuspocusProvider[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-workspaces-'));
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

interface Person {
  id: string;
  name: string;
  email: string;
  cookie: string;
}

async function call(method: string, url: string, { as, body }: { as?: Person; body?: unknown } = {}) {
  const response = await fetch(`http://${base}${url}`, {
    method,
    headers: {
      ...(as ? { cookie: as.cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

let counter = 0;
async function signUp(name: string): Promise<Person> {
  const email = `${name.toLowerCase()}.${++counter}.${Date.now()}@example.com`;
  const response = await fetch(`http://${base}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'long enough', name }),
  });
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const { user } = (await response.json()) as { user: { id: string } };
  return { id: user.id, name, email, cookie };
}

async function personalWorkspace(person: Person): Promise<string> {
  const { body } = await call('GET', '/api/workspaces', { as: person });
  return body.workspaces[0].id;
}

async function newBoard(owner: Person, name = 'Plan'): Promise<{ boardId: string; workspaceId: string }> {
  const workspaceId = await personalWorkspace(owner);
  const { status, body } = await call('POST', `/api/workspaces/${workspaceId}/boards`, { as: owner, body: { name } });
  expect(status).toBe(201);
  return { boardId: body.board.id, workspaceId };
}

const roleOf = async (person: Person, boardId: string) => {
  const { status, body } = await call('GET', `/api/boards/${boardId}/me`, { as: person });
  return status === 200 ? body.role : status;
};

/** A provider that signs in with a session cookie on the handshake, recording what the server tells it. */
function connect(boardId: string, person: Person | null) {
  const cookie = person?.cookie;
  class CookieWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, cookie ? { headers: { cookie } } : {});
    }
  }
  const events = { closes: [] as string[], notices: [] as string[], refused: [] as string[] };
  const provider = new HocuspocusProvider({
    url: `ws://${base}${WS_PATHS.sync}`,
    name: boardId,
    token: COOKIE_SESSION_TOKEN,
    document: new Y.Doc(),
    WebSocketPolyfill: CookieWebSocket as unknown as typeof WebSocket,
    onClose: ({ event }) => events.closes.push(event.reason),
    onStateless: ({ payload }) => events.notices.push(payload),
    onAuthenticationFailed: ({ reason }) => events.refused.push(reason),
  });
  providers.push(provider);
  return { provider, events };
}

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

describe('workspaces and boards', () => {
  it('sign-up creates a personal workspace; a new board belongs to its creator and opens with the cookie', async () => {
    const ana = await signUp('Ana');
    const { body } = await call('GET', '/api/workspaces', { as: ana });
    expect(body.workspaces).toEqual([{ id: expect.any(String), name: "Ana's workspace", role: 'owner' }]);
    expect(body.sharedBoards).toEqual([]);

    const { boardId, workspaceId } = await newBoard(ana, 'Retro');
    const workspace = (await call('GET', `/api/workspaces/${workspaceId}`, { as: ana })).body;
    expect(workspace.boards).toEqual([expect.objectContaining({ id: boardId, name: 'Retro', role: 'owner' })]);
    expect(workspace.members).toEqual([expect.objectContaining({ userId: ana.id, email: ana.email, role: 'owner' })]);

    const me = (await call('GET', `/api/boards/${boardId}/me`, { as: ana })).body;
    expect(me).toMatchObject({
      role: 'owner',
      canManage: true,
      board: { name: 'Retro', workspace: { id: workspaceId } },
    });
    // The section 1 object routes accept the sign-in too.
    const created = await call('POST', `/api/boards/${boardId}/objects`, {
      as: ana,
      body: { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'from the cookie' },
    });
    expect(created.status).toBe(200);
  });

  it("workspace members get the board's workspace access; a direct role and workspace ownership can raise it", async () => {
    const ana = await signUp('Ana');
    const bo = await signUp('Bo');
    const cy = await signUp('Cy');
    const { boardId, workspaceId } = await newBoard(ana);
    const added = await call('POST', `/api/workspaces/${workspaceId}/members`, {
      as: ana,
      body: { email: bo.email.toUpperCase() },
    });
    expect(added.status).toBe(201);
    expect(await roleOf(bo, boardId)).toBe('editor'); // the default workspace access

    const write = () =>
      call('POST', `/api/boards/${boardId}/objects`, {
        as: bo,
        body: { type: 'rect', x: 0, y: 0, w: 1, h: 1, text: '' },
      });
    expect((await write()).status).toBe(200);
    await call('PATCH', `/api/boards/${boardId}`, { as: ana, body: { workspaceAccess: 'viewer' } });
    expect(await roleOf(bo, boardId)).toBe('viewer');
    expect((await write()).status).toBe(403);

    await call('PATCH', `/api/boards/${boardId}`, { as: ana, body: { workspaceAccess: 'none' } });
    expect(await roleOf(bo, boardId)).toBe(404);
    expect((await call('GET', `/api/workspaces/${workspaceId}`, { as: bo })).body.boards).toEqual([]);

    await call('PUT', `/api/boards/${boardId}/members`, { as: ana, body: { email: bo.email, role: 'commenter' } });
    expect(await roleOf(bo, boardId)).toBe('commenter'); // direct membership beats "none"

    await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: cy.email, role: 'owner' } });
    expect(await roleOf(cy, boardId)).toBe('owner'); // workspace owners own every board in it
  });

  it('outsiders get 404 everywhere; members get 403 for owner actions; nobody signed in gets 401', async () => {
    const ana = await signUp('Ana');
    const bo = await signUp('Bo');
    const dee = await signUp('Dee');
    const { boardId, workspaceId } = await newBoard(ana);
    await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: bo.email } });

    for (const [method, url, body] of [
      ['GET', `/api/workspaces/${workspaceId}`, undefined],
      ['POST', `/api/workspaces/${workspaceId}/boards`, { name: 'x' }],
      ['GET', `/api/boards/${boardId}/me`, undefined],
      ['PATCH', `/api/boards/${boardId}`, { name: 'x' }],
      ['GET', `/api/boards/${boardId}/objects`, undefined],
    ] as const) {
      expect((await call(method, url, { as: dee, body })).status).toBe(404);
    }
    for (const [method, url, body] of [
      ['PATCH', `/api/workspaces/${workspaceId}`, { name: 'Mine now' }],
      ['POST', `/api/workspaces/${workspaceId}/members`, { email: dee.email }],
      ['PATCH', `/api/workspaces/${workspaceId}/members/${ana.id}`, { role: 'member' }],
      ['PATCH', `/api/boards/${boardId}`, { workspaceAccess: 'editor' }],
      ['GET', `/api/boards/${boardId}/members`, undefined],
      ['DELETE', `/api/boards/${boardId}`, undefined],
    ] as const) {
      expect((await call(method, url, { as: bo, body })).status).toBe(403);
    }
    expect((await call('GET', '/api/workspaces')).status).toBe(401);
    expect((await call('POST', `/api/workspaces/${workspaceId}/boards`, { body: { name: 'x' } })).status).toBe(401);
  });

  it('a workspace keeps at least one owner; members can leave; adding needs an existing account', async () => {
    const ana = await signUp('Ana');
    const bo = await signUp('Bo');
    const workspaceId = await personalWorkspace(ana);
    await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: bo.email } });

    expect(
      (await call('PATCH', `/api/workspaces/${workspaceId}/members/${ana.id}`, { as: ana, body: { role: 'member' } }))
        .status,
    ).toBe(409);
    expect((await call('DELETE', `/api/workspaces/${workspaceId}/members/${ana.id}`, { as: ana })).status).toBe(409);
    expect(
      (await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: bo.email } })).status,
    ).toBe(409);
    expect(
      (await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: 'nobody@example.com' } }))
        .status,
    ).toBe(404);

    // With a second owner, the first may step down.
    await call('PATCH', `/api/workspaces/${workspaceId}/members/${bo.id}`, { as: ana, body: { role: 'owner' } });
    expect(
      (await call('PATCH', `/api/workspaces/${workspaceId}/members/${ana.id}`, { as: ana, body: { role: 'member' } }))
        .status,
    ).toBe(200);
    expect((await call('DELETE', `/api/workspaces/${workspaceId}/members/${ana.id}`, { as: ana })).status).toBe(204); // leave
    expect((await call('GET', `/api/workspaces/${workspaceId}`, { as: ana })).status).toBe(404);
  });

  it('someone added to a single board sees it under "shared with you"; test boards keep their people', async () => {
    const ana = await signUp('Ana');
    const eve = await signUp('Eve');
    const { boardId } = await newBoard(ana, 'Roadmap');
    await call('PUT', `/api/boards/${boardId}/members`, { as: ana, body: { email: eve.email, role: 'viewer' } });
    const { body } = await call('GET', '/api/workspaces', { as: eve });
    expect(body.sharedBoards).toEqual([expect.objectContaining({ id: boardId, name: 'Roadmap', role: 'viewer' })]);
    const members = (await call('GET', `/api/boards/${boardId}/members`, { as: ana })).body;
    expect(members.members.map((m: { role: string }) => m.role)).toEqual(['owner', 'viewer']);
    expect(members.workspace).toMatchObject({ access: 'editor' });

    expect((await call('DELETE', `/api/boards/${boardId}/members/${eve.id}`, { as: ana })).status).toBe(204);
    expect(await roleOf(eve, boardId)).toBe(404);

    const evalSession = (await call('POST', '/api/eval/session')).body;
    const fixed = await fetch(`http://${base}/api/boards/${evalSession.board_id}/members`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${evalSession.owner_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: eve.email, role: 'editor' }),
    });
    expect(fixed.status).toBe(400);
  });
});

describe('live sockets', () => {
  it('sign in with the session cookie; without it the socket is refused', async () => {
    const ana = await signUp('Ana');
    const { boardId } = await newBoard(ana);
    const signedIn = connect(boardId, ana);
    await until(() => signedIn.provider.isSynced, 'cookie socket to sync');
    expect(signedIn.provider.authorizedScope).toBe('read-write');
    const anonymous = connect(boardId, null);
    await until(() => anonymous.events.refused.length > 0, 'anonymous socket to be refused');
    expect(anonymous.events.refused).toEqual(['invalid-token']);
  });

  it('are updated or closed at once when access changes, and re-checked on reconnect', async () => {
    const ana = await signUp('Ana');
    const bo = await signUp('Bo');
    const { boardId, workspaceId } = await newBoard(ana);
    await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: bo.email } });

    // Editor (through the workspace) to owner (directly): still a writer, so the socket stays and is told.
    const first = connect(boardId, bo);
    await until(() => first.provider.isSynced, 'editor socket');
    expect(first.provider.authorizedScope).toBe('read-write');
    await call('PUT', `/api/boards/${boardId}/members`, { as: ana, body: { email: bo.email, role: 'owner' } });
    await until(() => first.events.notices.length > 0, 'role notice');
    expect(JSON.parse(first.events.notices[0] as string)).toEqual({
      type: ACCESS_CLOSE_REASONS.changed,
      role: 'owner',
    });
    expect(first.events.closes).toEqual([]);

    // Down to viewer: writing ends, so the connection is closed with "access-changed".
    await call('PUT', `/api/boards/${boardId}/members`, { as: ana, body: { email: bo.email, role: 'viewer' } });
    await call('PATCH', `/api/boards/${boardId}`, { as: ana, body: { workspaceAccess: 'viewer' } });
    await until(() => first.events.closes.length > 0, 'close after demotion');
    expect(first.events.closes[0]).toBe(ACCESS_CLOSE_REASONS.changed);

    // Reconnecting re-checks the role: now read-only.
    const second = connect(boardId, bo);
    await until(() => second.provider.isSynced, 'viewer socket');
    expect(second.provider.authorizedScope).toBe('readonly');

    // Removed from the workspace and the board: closed with "access-revoked"; a new socket is refused.
    await call('DELETE', `/api/boards/${boardId}/members/${bo.id}`, { as: ana });
    await call('DELETE', `/api/workspaces/${workspaceId}/members/${bo.id}`, { as: ana });
    await until(() => second.events.closes.length > 0, 'close after removal');
    expect(second.events.closes[0]).toBe(ACCESS_CLOSE_REASONS.revoked);
    const third = connect(boardId, bo);
    await until(() => third.events.refused.length > 0, 'refusal after removal');
  });

  it('deleting a board closes everyone on it and it is gone', async () => {
    const ana = await signUp('Ana');
    const bo = await signUp('Bo');
    const { boardId, workspaceId } = await newBoard(ana);
    await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: bo.email } });
    const watcher = connect(boardId, bo);
    await until(() => watcher.provider.isSynced, 'watcher socket');
    expect((await call('DELETE', `/api/boards/${boardId}`, { as: ana })).status).toBe(204);
    await until(() => watcher.events.closes.length > 0, 'close after delete');
    expect(watcher.events.closes[0]).toBe(ACCESS_CLOSE_REASONS.revoked);
    expect(await roleOf(ana, boardId)).toBe(404);
  });
});
