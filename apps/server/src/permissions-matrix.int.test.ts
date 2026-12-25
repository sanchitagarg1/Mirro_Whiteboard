import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { COOKIE_SESSION_TOKEN, createObject, type Role, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * The P3 gate: the permissions matrix. One board with every kind of person on it (section 2 M1, section 5), and every
 * board and workspace action tried by each of them over real HTTP, plus a live socket each. The expected outcome of
 * every cell is written out below as policy, not derived from `can()`, so a mistake in `can()`, in how roles arise
 * (workspace, direct membership, share link, guest) or in a route's check fails this test.
 *
 * Outcomes: allowed (2xx); 403 has a role but not this permission; 404 no role on the board (never reveals that it
 * exists); 401 not signed in (or not an account, for workspace actions).
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;
const providers: HocuspocusProvider[] = [];

type Credential = { cookie: string } | { token: string } | null;

interface Person {
  key: string;
  label: string;
  credential: Credential;
  /** Their role on the board, as policy says it must arise; null: none; 'anonymous': no credentials. */
  board: Role | null | 'anonymous';
  /** Their relation to the board's workspace (for workspace actions). */
  workspace: 'owner' | 'member' | 'outsider' | 'not-an-account' | 'anonymous';
  userId?: string;
}

const people: Person[] = [];
const who = (key: string) => people.find((person) => person.key === key) as Person;
let boardId: string;
let workspaceId: string;
let objectId: string;
let spareLinkId: string;
const spareEmails = { member: '', removable: '' };

async function http(credential: Credential, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (credential && 'cookie' in credential) headers.cookie = credential.cookie;
  if (credential && 'token' in credential) headers.authorization = `Bearer ${credential.token}`;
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
  const email = `${name.toLowerCase().replace(/[^a-z]/g, '')}.${++counter}.${Date.now()}@example.com`;
  const response = await fetch(`http://${base}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'long enough', name }),
  });
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const { user } = (await response.json()) as { user: { id: string } };
  return { email, cookie, userId: user.id };
}

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-matrix-'));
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
    rateLimits: { authPerIp: 10_000, loginPerEmail: 10_000, apiPerMinute: 1_000_000 },
  };
  app = buildApp({ config, logger, database, state: { shuttingDown: false }, sync });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  // The board's owner, and the workspace it lives in.
  const owner = await signUp('Owner');
  workspaceId = (await http(owner, 'GET', '/api/workspaces')).body.workspaces[0].id;
  boardId = (await http(owner, 'POST', `/api/workspaces/${workspaceId}/boards`, { name: 'Matrix' })).body.board.id;
  objectId = (
    await http(owner, 'POST', `/api/boards/${boardId}/objects`, {
      type: 'sticky',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      text: 'x',
    })
  ).body.id;
  people.push({
    key: 'owner',
    label: 'Board owner',
    credential: owner,
    board: 'owner',
    workspace: 'owner',
    userId: owner.userId,
  });

  const add = async (
    key: string,
    label: string,
    board: Person['board'],
    workspace: Person['workspace'],
    setup: (email: string) => Promise<unknown>,
  ) => {
    const account = await signUp(label);
    await setup(account.email);
    people.push({ key, label, credential: { cookie: account.cookie }, board, workspace, userId: account.userId });
  };
  await add('wsOwner', 'Workspace owner', 'owner', 'owner', (email) =>
    http(owner, 'POST', `/api/workspaces/${workspaceId}/members`, { email, role: 'owner' }),
  );
  await add('wsMember', 'Workspace member', 'editor', 'member', (email) =>
    http(owner, 'POST', `/api/workspaces/${workspaceId}/members`, { email, role: 'member' }),
  );
  for (const role of ['editor', 'commenter', 'viewer'] as const) {
    await add(`direct-${role}`, `Direct ${role}`, role, 'outsider', (email) =>
      http(owner, 'PUT', `/api/boards/${boardId}/members`, { email, role }),
    );
  }
  for (const role of ['editor', 'commenter', 'viewer'] as const) {
    const url: string = (await http(owner, 'POST', `/api/boards/${boardId}/share-links`, { role })).body.url;
    const token = url.split('#token=')[1];
    const guest = await http(null, 'POST', '/api/share-links/join', { token, name: `Guest ${role}` });
    people.push({
      key: `guest-${role}`,
      label: `Link guest (${role})`,
      credential: { token: guest.body.token },
      board: role,
      workspace: 'not-an-account',
    });
    if (role === 'viewer') {
      await add('link-account', 'Link account (viewer)', 'viewer', 'outsider', async () => undefined);
      await http(who('link-account').credential, 'POST', '/api/share-links/join', { token });
    }
  }
  const outsider = await signUp('Outsider');
  people.push({
    key: 'outsider',
    label: 'Outsider',
    credential: { cookie: outsider.cookie },
    board: null,
    workspace: 'outsider',
  });
  const evalSession = (await http(null, 'POST', '/api/eval/session')).body;
  people.push({
    key: 'eval-owner',
    label: 'Eval owner (other board)',
    credential: { token: evalSession.owner_token },
    board: null,
    workspace: 'not-an-account',
  });
  people.push({
    key: 'anonymous',
    label: 'Not signed in',
    credential: null,
    board: 'anonymous',
    workspace: 'anonymous',
  });

  // Fixtures the mutating actions use, so each attempt starts from the same state.
  spareEmails.member = (await signUp('Spare')).email;
  spareEmails.removable = (await signUp('Removable')).email;
  spareLinkId = (await http(owner, 'POST', `/api/boards/${boardId}/share-links`, { role: 'viewer' })).body.link.id;
});

afterAll(async () => {
  for (const provider of providers) provider.destroy();
  await app?.close();
  await sync?.close();
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

// --- the policy ------------------------------------------------------------------------------------------------------

const READ: Role[] = ['owner', 'editor', 'commenter', 'viewer'];
const COMMENT: Role[] = ['owner', 'editor', 'commenter'];
const EDIT: Role[] = ['owner', 'editor'];
const OWN: Role[] = ['owner'];

interface BoardAction {
  label: string;
  allowed: Role[];
  run: (person: Person) => Promise<number>;
}

const ownerCredential = () => who('owner').credential;

const boardActions: BoardAction[] = [
  {
    label: 'Read objects (GET)',
    allowed: READ,
    run: async (p) => (await http(p.credential, 'GET', `/api/boards/${boardId}/objects`)).status,
  },
  {
    label: 'Who am I on the board',
    allowed: READ,
    run: async (p) => (await http(p.credential, 'GET', `/api/boards/${boardId}/me`)).status,
  },
  {
    label: 'Read comments',
    allowed: READ,
    run: async (p) => (await http(p.credential, 'GET', `/api/boards/${boardId}/comments`)).status,
  },
  {
    label: 'See who can be mentioned',
    allowed: READ,
    run: async (p) => (await http(p.credential, 'GET', `/api/boards/${boardId}/people`)).status,
  },
  {
    label: 'Read my notifications',
    allowed: READ,
    run: async (p) => (await http(p.credential, 'GET', `/api/boards/${boardId}/notifications`)).status,
  },
  {
    label: 'Start a comment thread',
    allowed: COMMENT,
    run: async (p) =>
      (await http(p.credential, 'POST', `/api/boards/${boardId}/comments`, { x: 0, y: 0, body: 'matrix' })).status,
  },
  {
    label: 'Reply to a thread',
    allowed: COMMENT,
    run: async (p) => {
      const thread = await http(ownerCredential(), 'POST', `/api/boards/${boardId}/comments`, {
        x: 0,
        y: 0,
        body: 'q',
      });
      return (
        await http(p.credential, 'POST', `/api/boards/${boardId}/comments/${thread.body.thread.id}/replies`, {
          body: 'a',
        })
      ).status;
    },
  },
  {
    label: 'Resolve a thread',
    allowed: COMMENT,
    run: async (p) => {
      const thread = await http(ownerCredential(), 'POST', `/api/boards/${boardId}/comments`, {
        x: 0,
        y: 0,
        body: 'q',
      });
      return (
        await http(p.credential, 'PATCH', `/api/boards/${boardId}/comments/${thread.body.thread.id}`, {
          resolved: true,
        })
      ).status;
    },
  },
  {
    label: 'Start an AI job',
    allowed: EDIT,
    run: async (p) =>
      (
        await http(p.credential, 'POST', `/api/boards/${boardId}/ai/jobs`, {
          kind: 'diagram',
          input: { prompt: 'a web app', viewport: { x: 0, y: 0, w: 100, h: 100 } },
        })
      ).status,
  },
  {
    label: 'Create an object (POST)',
    allowed: EDIT,
    run: async (p) =>
      (
        await http(p.credential, 'POST', `/api/boards/${boardId}/objects`, {
          type: 'rect',
          x: 0,
          y: 0,
          w: 1,
          h: 1,
          text: '',
        })
      ).status,
  },
  {
    label: 'Change an object (PATCH)',
    allowed: EDIT,
    run: async (p) =>
      (await http(p.credential, 'PATCH', `/api/boards/${boardId}/objects/${objectId}`, { x: 5 })).status,
  },
  {
    label: 'Rename the board',
    allowed: EDIT,
    run: async (p) => (await http(p.credential, 'PATCH', `/api/boards/${boardId}`, { name: 'Matrix' })).status,
  },
  {
    label: 'List members',
    allowed: OWN,
    run: async (p) => (await http(p.credential, 'GET', `/api/boards/${boardId}/members`)).status,
  },
  {
    label: 'Add a member',
    allowed: OWN,
    run: async (p) =>
      (await http(p.credential, 'PUT', `/api/boards/${boardId}/members`, { email: spareEmails.member, role: 'viewer' }))
        .status,
  },
  {
    label: 'Remove a member',
    allowed: OWN,
    run: async (p) => {
      const added = await http(ownerCredential(), 'PUT', `/api/boards/${boardId}/members`, {
        email: spareEmails.removable,
        role: 'viewer',
      });
      return (await http(p.credential, 'DELETE', `/api/boards/${boardId}/members/${added.body.member.userId}`)).status;
    },
  },
  {
    label: 'Change workspace access',
    allowed: OWN,
    run: async (p) =>
      (await http(p.credential, 'PATCH', `/api/boards/${boardId}`, { workspaceAccess: 'editor' })).status,
  },
  {
    label: 'List share links',
    allowed: OWN,
    run: async (p) => (await http(p.credential, 'GET', `/api/boards/${boardId}/share-links`)).status,
  },
  {
    label: 'Create a share link',
    allowed: OWN,
    run: async (p) =>
      (await http(p.credential, 'POST', `/api/boards/${boardId}/share-links`, { role: 'viewer' })).status,
  },
  {
    label: "Change a link's role",
    allowed: OWN,
    run: async (p) =>
      (await http(p.credential, 'PATCH', `/api/boards/${boardId}/share-links/${spareLinkId}`, { role: 'viewer' }))
        .status,
  },
  {
    label: 'Revoke a share link',
    allowed: OWN,
    run: async (p) => {
      const fresh = await http(ownerCredential(), 'POST', `/api/boards/${boardId}/share-links`, { role: 'viewer' });
      return (await http(p.credential, 'DELETE', `/api/boards/${boardId}/share-links/${fresh.body.link.id}`)).status;
    },
  },
];

/** The status policy expects for a board action. */
function expectedBoard(person: Person, allowed: Role[]): 'ok' | number {
  if (person.board === 'anonymous') return 401;
  if (person.board === null) return 404;
  return allowed.includes(person.board) ? 'ok' : 403;
}

interface WorkspaceAction {
  label: string;
  allowed: Array<'owner' | 'member'>;
  run: (person: Person) => Promise<number>;
}

const workspaceActions: WorkspaceAction[] = [
  {
    label: 'Open the workspace',
    allowed: ['owner', 'member'],
    run: async (p) => (await http(p.credential, 'GET', `/api/workspaces/${workspaceId}`)).status,
  },
  {
    label: 'Create a board in it',
    allowed: ['owner', 'member'],
    run: async (p) =>
      (await http(p.credential, 'POST', `/api/workspaces/${workspaceId}/boards`, { name: 'Extra' })).status,
  },
  {
    label: 'Rename the workspace',
    allowed: ['owner'],
    run: async (p) => (await http(p.credential, 'PATCH', `/api/workspaces/${workspaceId}`, { name: 'Team' })).status,
  },
  {
    label: 'Add a workspace member',
    allowed: ['owner'],
    run: async (p) => {
      const status = (
        await http(p.credential, 'POST', `/api/workspaces/${workspaceId}/members`, { email: spareEmails.member })
      ).status;
      if (status === 201) {
        const spare = (await http(ownerCredential(), 'GET', `/api/workspaces/${workspaceId}`)).body.members.find(
          (member: { email: string }) => member.email === spareEmails.member,
        );
        await http(ownerCredential(), 'DELETE', `/api/workspaces/${workspaceId}/members/${spare.userId}`); // undo
      }
      return status;
    },
  },
];

function expectedWorkspace(person: Person, allowed: Array<'owner' | 'member'>): 'ok' | number {
  if (person.workspace === 'anonymous' || person.workspace === 'not-an-account') return 401;
  if (person.workspace === 'outsider') return 404;
  return allowed.includes(person.workspace) ? 'ok' : 403;
}

const cell = (status: number, expected: 'ok' | number) => {
  const ok = status >= 200 && status < 300;
  const matches = expected === 'ok' ? ok : status === expected;
  return `${ok ? 'yes' : `no ${status}`}${matches ? '' : ' (!)'}`;
};

function printTable(title: string, rows: string[], results: Map<string, string>) {
  const header = ['', ...people.map((person) => person.label)];
  const lines = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`];
  for (const row of rows)
    lines.push(`| ${[row, ...people.map((person) => results.get(`${row}|${person.key}`) ?? '')].join(' | ')} |`);
  console.log(`\n${title}\n${lines.join('\n')}`);
}

// --- the matrix ------------------------------------------------------------------------------------------------------

describe('permissions matrix (P3 gate)', () => {
  it('every board action, for every kind of person, has exactly the outcome the policy says', async () => {
    const results = new Map<string, string>();
    const mismatches: string[] = [];
    for (const action of boardActions) {
      for (const person of people) {
        const status = await action.run(person);
        const expected = expectedBoard(person, action.allowed);
        results.set(`${action.label}|${person.key}`, cell(status, expected));
        const ok = expected === 'ok' ? status >= 200 && status < 300 : status === expected;
        if (!ok) mismatches.push(`${action.label} / ${person.label}: got ${status}, expected ${expected}`);
      }
    }
    printTable(
      'Board actions (yes = allowed; no 403/404/401)',
      boardActions.map((action) => action.label),
      results,
    );
    expect(mismatches).toEqual([]);
  });

  it('deleting a board: only its owners (direct or through the workspace)', async () => {
    const mismatches: string[] = [];
    for (const person of people) {
      const expected = expectedBoard(person, OWN);
      if (expected === 'ok') {
        // Allowed people delete a throwaway board of their own instead of the matrix board.
        const owner = person.workspace === 'owner' ? person.credential : ownerCredential();
        const spare = (await http(owner, 'POST', `/api/workspaces/${workspaceId}/boards`, { name: 'Throwaway' })).body
          .board.id;
        const status = (await http(person.credential, 'DELETE', `/api/boards/${spare}`)).status;
        if (status !== 204) mismatches.push(`${person.label}: got ${status}, expected 204`);
      } else {
        const status = (await http(person.credential, 'DELETE', `/api/boards/${boardId}`)).status;
        if (status !== expected) mismatches.push(`${person.label}: got ${status}, expected ${expected}`);
      }
    }
    expect(mismatches).toEqual([]);
    expect((await http(ownerCredential(), 'GET', `/api/boards/${boardId}/me`)).status).toBe(200); // still there
  });

  it('every workspace action, for every kind of person, has exactly the outcome the policy says', async () => {
    const results = new Map<string, string>();
    const mismatches: string[] = [];
    for (const action of workspaceActions) {
      for (const person of people) {
        const status = await action.run(person);
        const expected = expectedWorkspace(person, action.allowed);
        results.set(`${action.label}|${person.key}`, cell(status, expected));
        const ok = expected === 'ok' ? status >= 200 && status < 300 : status === expected;
        if (!ok) mismatches.push(`${action.label} / ${person.label}: got ${status}, expected ${expected}`);
      }
    }
    printTable(
      'Workspace actions',
      workspaceActions.map((action) => action.label),
      results,
    );
    expect(mismatches).toEqual([]);
  });

  it('live sockets: writers write, readers are read-only and their changes are dropped, the rest are refused', async () => {
    const results = new Map<string, string>();
    const sockets = people.map((person) => {
      const credential = person.credential;
      const cookie = credential && 'cookie' in credential ? credential.cookie : undefined;
      class Handshake extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols, cookie ? { headers: { cookie } } : {});
        }
      }
      const state = { refused: false };
      const document = new Y.Doc();
      const provider = new HocuspocusProvider({
        url: `ws://${base}${WS_PATHS.sync}`,
        name: boardId,
        token:
          credential && 'token' in credential ? credential.token : cookie ? COOKIE_SESSION_TOKEN : 'no-credentials',
        document,
        WebSocketPolyfill: Handshake as unknown as typeof WebSocket,
        onAuthenticationFailed: () => {
          state.refused = true;
        },
      });
      providers.push(provider);
      return { person, provider, document, state };
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !sockets.every((s) => s.state.refused || s.provider.isSynced)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // Everyone who got in tries to write; only writers' changes may reach the board.
    for (const { person, provider, document } of sockets) {
      if (!provider.isSynced) continue;
      createObject(
        document,
        { type: 'sticky', x: 0, y: 0, w: 10, h: 10, text: `socket-${person.key}` },
        { origin: 'test' },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const onBoard = new Set(
      (
        (await http(ownerCredential(), 'GET', `/api/boards/${boardId}/objects`)).body.objects as Array<{ text: string }>
      ).map((o) => o.text),
    );

    const mismatches: string[] = [];
    for (const { person, provider, state } of sockets) {
      const role = person.board;
      const expected = role === null || role === 'anonymous' ? 'refused' : EDIT.includes(role) ? 'write' : 'read-only';
      const wrote = onBoard.has(`socket-${person.key}`);
      const actual = state.refused
        ? 'refused'
        : provider.authorizedScope === 'read-write' && wrote
          ? 'write'
          : !wrote && provider.isSynced
            ? 'read-only'
            : 'unexpected';
      results.set(`Live socket|${person.key}`, `${actual}${actual === expected ? '' : ' (!)'}`);
      if (actual !== expected) mismatches.push(`${person.label}: ${actual}, expected ${expected}`);
    }
    printTable('Live socket (a write is attempted on every accepted socket)', ['Live socket'], results);
    expect(mismatches).toEqual([]);
  });
});
