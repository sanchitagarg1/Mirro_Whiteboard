import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type Database, openDatabase, shareLinks } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { ACCESS_CLOSE_REASONS, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * Share links (P3, section 5): hashed tokens with a role and an optional expiry, guests joining by name, accounts
 * joining as themselves, and role changes, revocation and expiry applying at once, live sockets included.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;
const providers: HocuspocusProvider[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-share-links-'));
  const logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
  sync = createSyncServer({ database, logger, expirySweepMs: 200 });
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

type Caller = { cookie: string } | { token: string } | undefined;

async function call(method: string, url: string, { as, body }: { as?: Caller; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (as && 'cookie' in as) headers.cookie = as.cookie;
  if (as && 'token' in as) headers.authorization = `Bearer ${as.token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`http://${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

let counter = 0;
async function signUp(name: string) {
  const email = `${name.toLowerCase()}.${++counter}.${Date.now()}@example.com`;
  const response = await fetch(`http://${base}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'long enough', name }),
  });
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return { name, email, cookie };
}

async function ownerWithBoard() {
  const ana = await signUp('Ana');
  const { body } = await call('GET', '/api/workspaces', { as: ana });
  const workspaceId: string = body.workspaces[0].id;
  const created = await call('POST', `/api/workspaces/${workspaceId}/boards`, { as: ana, body: { name: 'Plan' } });
  return { ana, workspaceId, boardId: created.body.board.id as string };
}

async function newLink(owner: Caller, boardId: string, role: string, expiresInDays?: number) {
  const { status, body } = await call('POST', `/api/boards/${boardId}/share-links`, {
    as: owner,
    body: { role, ...(expiresInDays ? { expiresInDays } : {}) },
  });
  expect(status).toBe(201);
  const token = (body.url as string).split('#token=')[1] as string;
  return { id: body.link.id as string, token, url: body.url as string };
}

async function joinAsGuest(token: string, name: string) {
  const { status, body } = await call('POST', '/api/share-links/join', { body: { token, name } });
  expect(status).toBe(200);
  return { token: body.token as string, user: body.user as { id: string; name: string } };
}

const roleOf = async (as: Caller, boardId: string) => {
  const { status, body } = await call('GET', `/api/boards/${boardId}/me`, { as });
  return status === 200 ? body.role : status;
};

function connect(boardId: string, token: string) {
  const events = { closes: [] as string[], refused: [] as string[] };
  const provider = new HocuspocusProvider({
    url: `ws://${base}${WS_PATHS.sync}`,
    name: boardId,
    token,
    document: new Y.Doc(),
    WebSocketPolyfill: WebSocket,
    onClose: ({ event }) => events.closes.push(event.reason),
    onAuthenticationFailed: ({ reason }) => events.refused.push(reason),
  });
  providers.push(provider);
  return { provider, events };
}

async function until(check: () => boolean, what: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

describe('creating and listing links', () => {
  it('owners create links with a role and an optional expiry; the token is shown once; others cannot', async () => {
    const { ana, workspaceId, boardId } = await ownerWithBoard();
    const link = await newLink(ana, boardId, 'editor', 7);
    expect(link.url).toMatch(new RegExp(`^/board/${boardId}#token=msh_[A-Za-z0-9_-]{43}$`));

    const listed = await call('GET', `/api/boards/${boardId}/share-links`, { as: ana });
    expect(listed.body.links).toEqual([
      expect.objectContaining({ id: link.id, role: 'editor', revokedAt: null, createdBy: 'Ana', joined: 0 }),
    ]);
    const expiresAt = new Date(listed.body.links[0].expiresAt).getTime();
    expect(expiresAt).toBeGreaterThan(Date.now() + 6.9 * 24 * 3600 * 1000);
    expect(JSON.stringify(listed.body)).not.toContain('msh_'); // never shown again

    const bo = await signUp('Bo');
    await call('POST', `/api/workspaces/${workspaceId}/members`, { as: ana, body: { email: bo.email } });
    const asEditor = await call('POST', `/api/boards/${boardId}/share-links`, { as: bo, body: { role: 'viewer' } });
    expect(asEditor.status).toBe(403);
    const outsider = await signUp('Out');
    expect((await call('GET', `/api/boards/${boardId}/share-links`, { as: outsider })).status).toBe(404);
    const ownerLink = await call('POST', `/api/boards/${boardId}/share-links`, { as: ana, body: { role: 'owner' } });
    expect(ownerLink.status).toBe(400); // ownership is never handed out by link

    const evalSession = (await call('POST', '/api/eval/session')).body;
    const onEval = await call('POST', `/api/boards/${evalSession.board_id}/share-links`, {
      as: { token: evalSession.owner_token },
      body: { role: 'viewer' },
    });
    expect(onEval.status).toBe(400);
  });
});

describe('joining', () => {
  it('anyone with the link sees what it grants and joins as a guest by name, with a token for this board only', async () => {
    const { ana, boardId } = await ownerWithBoard();
    const editorLink = await newLink(ana, boardId, 'editor');
    const inspected = await call('POST', '/api/share-links/inspect', { body: { token: editorLink.token } });
    expect(inspected.body).toEqual({ boardId, boardName: 'Plan', role: 'editor', expiresAt: null });

    const gil = await joinAsGuest(editorLink.token, '  Gil  ');
    expect(gil.token).toMatch(/^mgu_/);
    expect(gil.user.name).toBe('Gil');
    const me = await call('GET', `/api/boards/${boardId}/me`, { as: { token: gil.token } });
    expect(me.body).toMatchObject({ role: 'editor', user: { name: 'Gil' }, canManage: false });
    const write = await call('POST', `/api/boards/${boardId}/objects`, {
      as: { token: gil.token },
      body: { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'from a guest' },
    });
    expect(write.status).toBe(200);
    expect((await call('GET', '/api/workspaces', { as: { token: gil.token } })).status).toBe(401); // not an account
    const other = await ownerWithBoard();
    expect(await roleOf({ token: gil.token }, other.boardId)).toBe(404); // scoped to the one board

    const viewerLink = await newLink(ana, boardId, 'viewer');
    const vic = await joinAsGuest(viewerLink.token, 'Vic');
    const denied = await call('POST', `/api/boards/${boardId}/objects`, {
      as: { token: vic.token },
      body: { type: 'sticky', x: 0, y: 0, w: 1, h: 1, text: '' },
    });
    expect(denied.status).toBe(403);
    const listed = await call('GET', `/api/boards/${boardId}/share-links`, { as: ana });
    expect(listed.body.links.map((link: { joined: number }) => link.joined)).toEqual([1, 1]);
  });

  it('a signed-in person joins as themselves; a direct member keeps their own role', async () => {
    const { ana, boardId } = await ownerWithBoard();
    const viewerLink = await newLink(ana, boardId, 'viewer');
    const cy = await signUp('Cy');
    const joined = await call('POST', '/api/share-links/join', { as: cy, body: { token: viewerLink.token } });
    expect(joined.body).toEqual({ boardId, as: 'account' });
    expect(await roleOf(cy, boardId)).toBe('viewer');
    const shared = (await call('GET', '/api/workspaces', { as: cy })).body.sharedBoards;
    expect(shared).toEqual([expect.objectContaining({ id: boardId, role: 'viewer' })]);

    // A better link moves them up; a worse one does not move them down.
    const editorLink = await newLink(ana, boardId, 'editor');
    await call('POST', '/api/share-links/join', { as: cy, body: { token: editorLink.token } });
    expect(await roleOf(cy, boardId)).toBe('editor');
    await call('POST', '/api/share-links/join', { as: cy, body: { token: viewerLink.token } });
    expect(await roleOf(cy, boardId)).toBe('editor');

    const dee = await signUp('Dee');
    await call('PUT', `/api/boards/${boardId}/members`, { as: ana, body: { email: dee.email, role: 'commenter' } });
    await call('POST', '/api/share-links/join', { as: dee, body: { token: editorLink.token } });
    expect(await roleOf(dee, boardId)).toBe('commenter');

    const anonymous = await call('POST', '/api/share-links/join', { body: { token: editorLink.token } });
    expect(anonymous.status).toBe(400);
    const bogus = await call('POST', '/api/share-links/join', { body: { token: 'msh_notarealtoken0000', name: 'X' } });
    expect(bogus.status).toBe(404);
  });
});

describe('changes apply at once, live sockets included', () => {
  it("changing a link's role updates its guests; revoking it ends their access", async () => {
    const { ana, boardId } = await ownerWithBoard();
    const link = await newLink(ana, boardId, 'editor');
    const gil = await joinAsGuest(link.token, 'Gil');
    const first = connect(boardId, gil.token);
    await until(() => first.provider.isSynced, 'guest socket');
    expect(first.provider.authorizedScope).toBe('read-write');

    await call('PATCH', `/api/boards/${boardId}/share-links/${link.id}`, { as: ana, body: { role: 'viewer' } });
    await until(() => first.events.closes.length > 0, 'close after role change');
    expect(first.events.closes[0]).toBe(ACCESS_CLOSE_REASONS.changed);
    const second = connect(boardId, gil.token);
    await until(() => second.provider.isSynced, 'guest socket after role change');
    expect(second.provider.authorizedScope).toBe('readonly');

    expect((await call('DELETE', `/api/boards/${boardId}/share-links/${link.id}`, { as: ana })).status).toBe(204);
    await until(() => second.events.closes.length > 0, 'close after revoke');
    expect(second.events.closes[0]).toBe(ACCESS_CLOSE_REASONS.revoked);
    expect(await roleOf({ token: gil.token }, boardId)).toBe(404);
    expect((await call('POST', '/api/share-links/inspect', { body: { token: link.token } })).status).toBe(404);
    expect((await call('POST', '/api/share-links/join', { body: { token: link.token, name: 'Late' } })).status).toBe(
      404,
    );
    const third = connect(boardId, gil.token);
    await until(() => third.events.refused.length > 0, 'refusal after revoke');
  });

  it('an expiring link ends access when it expires, and live sockets close then', async () => {
    const { ana, boardId } = await ownerWithBoard();
    const link = await newLink(ana, boardId, 'editor', 1);
    const gil = await joinAsGuest(link.token, 'Gil');
    // Bring the expiry close, then connect: the server learns when this access ends.
    await database.db
      .update(shareLinks)
      .set({ expiresAt: new Date(Date.now() + 1500) })
      .where(eq(shareLinks.id, link.id));
    const live = connect(boardId, gil.token);
    await until(() => live.provider.isSynced, 'guest socket');
    await until(() => live.events.closes.length > 0, 'close at expiry', 6_000);
    expect(live.events.closes[0]).toBe(ACCESS_CLOSE_REASONS.revoked);
    expect(await roleOf({ token: gil.token }, boardId)).toBe(404);
  });
});
