import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  countBoardUpdates,
  createEvalSession,
  type Database,
  type EvalSession,
  loadBoardHistory,
  openDatabase,
} from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { createObject, getObject, getObjects, setText } from '@mirro/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { createSyncServer, type SyncServer } from './sync-server';

// End-to-end: real WebSockets, the real Hocuspocus bridge, a real database (PGlite, or Postgres with
// TEST_DATABASE_URL). The HTTP server here only does the upgrade; the shared server adds Origin checks on top.

const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
const logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');

let tempDir: string;
let database: Database;
let sync: SyncServer;
let httpServer: Server;
let url: string;
let session: EvalSession;
const cleanups: Array<() => void> = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-sync-'));
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
  sync = createSyncServer({ database, logger, flushDelayMs: 30 });
  const wss = new WebSocketServer({ noServer: true, maxPayload: sync.route.maxPayload });
  httpServer = createServer();
  httpServer.on('upgrade', (request, socket, head) =>
    wss.handleUpgrade(request, socket, head, (ws) => sync.route.onConnection(ws, request)),
  );
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}${sync.route.path}`;
  session = await createEvalSession(database.db);
});

afterAll(async () => {
  for (const cleanup of cleanups) cleanup();
  await sync.close();
  await new Promise((resolve) => httpServer.close(resolve));
  await database.close();
  rmSync(tempDir, { recursive: true, force: true });
});

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A browser-like client: the real Hocuspocus provider over a real WebSocket. */
async function connectProvider(token: string, boardId = session.boardId) {
  const document = new Y.Doc();
  let failure: string | undefined;
  const provider = new HocuspocusProvider({
    url,
    name: boardId,
    token,
    document,
    WebSocketPolyfill: WebSocket,
    onAuthenticationFailed: ({ reason }) => {
      failure = reason;
    },
  });
  cleanups.push(() => provider.destroy());
  await waitFor(() => provider.isSynced || failure !== undefined, 'provider to sync or fail');
  return { provider, document, failure };
}

/** A hand-built protocol client, for sending updates no honest client would (section 5's raw viewer update). */
async function connectRaw(token: string, boardId = session.boardId) {
  const socket = new WebSocket(url);
  cleanups.push(() => socket.terminate());
  const inbox: Array<{ type: number; decoder: decoding.Decoder }> = [];
  socket.on('message', (data: Buffer) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    decoding.readVarString(decoder); // address (board name)
    inbox.push({ type: decoding.readVarUint(decoder), decoder });
  });
  await new Promise((resolve) => socket.once('open', resolve));
  const send = (type: number, write: (encoder: encoding.Encoder) => void) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarString(encoder, boardId);
    encoding.writeVarUint(encoder, type);
    write(encoder);
    socket.send(encoding.toUint8Array(encoder));
  };
  const next = async (type: number) => {
    await waitFor(() => inbox.some((message) => message.type === type), `message type ${type}`);
    const index = inbox.findIndex((message) => message.type === type);
    return (inbox.splice(index, 1)[0] as { decoder: decoding.Decoder }).decoder;
  };

  send(MESSAGE.auth, (encoder) => {
    encoding.writeVarUint(encoder, 0); // AuthMessageType.Token
    encoding.writeVarString(encoder, token);
  });
  const auth = await next(MESSAGE.auth);
  const authType = decoding.readVarUint(auth); // 1 = permission denied, 2 = authenticated
  const detail = decoding.readVarString(auth); // "readonly" | "read-write" | reason

  return {
    authenticated: authType === 2,
    scope: detail,
    /** Sends a Yjs update as a sync message and returns the server's SyncStatus (true = applied). */
    async sendUpdate(update: Uint8Array): Promise<boolean> {
      send(MESSAGE.sync, (encoder) => {
        encoding.writeVarUint(encoder, 2); // y-protocols sync: update
        encoding.writeVarUint8Array(encoder, update);
      });
      return decoding.readVarUint(await next(MESSAGE.syncStatus)) === 1;
    },
    sendAwareness(update: Uint8Array) {
      send(MESSAGE.awareness, (encoder) => encoding.writeVarUint8Array(encoder, update));
    },
  };
}

const MESSAGE = { sync: 0, awareness: 1, auth: 2, syncStatus: 8 } as const;

/** A real Yjs update that creates one sticky, as an editor's browser would produce it. */
function stickyUpdate(text: string): { update: Uint8Array; id: string } {
  const doc = new Y.Doc();
  let update = new Uint8Array() as Uint8Array;
  doc.on('update', (bytes: Uint8Array) => {
    update = bytes;
  });
  const id = createObject(doc, { type: 'sticky', x: 0, y: 0, w: 10, h: 10, text }, { origin: 'test' });
  return { update, id };
}

/** The board as stored in the database (snapshot + updates), not the live copy in memory. */
async function storedObjects(boardId = session.boardId) {
  const history = await loadBoardHistory(database.db, boardId);
  const doc = new Y.Doc();
  if (history.snapshot) Y.applyUpdate(doc, history.snapshot);
  for (const update of history.updates) Y.applyUpdate(doc, update);
  return getObjects(doc);
}

describe('live sync between browsers', () => {
  it('two editors see each other’s changes, field by field and character by character', async () => {
    const alice = await connectProvider(session.tokens.owner);
    const bob = await connectProvider(session.tokens.editor);
    const id = createObject(
      alice.document,
      { type: 'sticky', x: 5, y: 5, w: 100, h: 100, text: 'hello' },
      { origin: 'alice' },
    );
    await waitFor(() => getObject(bob.document, id) !== undefined, 'bob to receive the sticky');
    setText(bob.document, id, 'hello world', { origin: 'bob' });
    await waitFor(() => getObject(alice.document, id)?.text === 'hello world', 'alice to receive the text edit');
  });

  it('the server sets who you are in presence, whatever the client claims', async () => {
    const mallory = await connectProvider(session.tokens.viewer);
    const observer = await connectProvider(session.tokens.owner);
    mallory.provider.setAwarenessField('user', { id: 'someone-else', name: 'The Owner', color: '#000000' });
    mallory.provider.setAwarenessField('cursor', { x: 1, y: 2 });
    const malloryClient = mallory.document.clientID;
    await waitFor(
      () => observer.provider.awareness?.getStates().get(malloryClient)?.cursor !== undefined,
      'observer to see mallory’s cursor',
    );
    const seen = observer.provider.awareness?.getStates().get(malloryClient);
    expect(seen?.user).toEqual({ id: expect.any(String), name: 'Eval viewer', color: expect.stringMatching(/^#/) });
    expect(seen?.user.id).not.toBe('someone-else');
  });

  it('a socket cannot overwrite another client’s presence', async () => {
    const victim = await connectProvider(session.tokens.editor);
    const observer = await connectProvider(session.tokens.owner);
    victim.provider.setAwarenessField('cursor', { x: 10, y: 10 });
    await waitFor(
      () => observer.provider.awareness?.getStates().get(victim.document.clientID)?.cursor?.x === 10,
      'observer to see the victim’s cursor',
    );
    // An attacker crafts an awareness update claiming the victim's Yjs client id.
    const attacker = await connectRaw(session.tokens.commenter);
    const forged = new Awareness(new Y.Doc());
    forged.clientID = victim.document.clientID;
    forged.setLocalState({ cursor: { x: 999, y: 999 } });
    forged.setLocalState({ cursor: { x: 999, y: 999 }, bump: 1 }); // a higher clock than the victim's state
    attacker.sendAwareness(encodeAwarenessUpdate(forged, [victim.document.clientID]));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(observer.provider.awareness?.getStates().get(victim.document.clientID)?.cursor?.x).toBe(10);
    forged.destroy();
  });
});

describe('roles on the socket (section 5)', () => {
  it('owners and editors get a writable socket; commenters and viewers a read-only one', async () => {
    expect((await connectRaw(session.tokens.owner)).scope).toBe('read-write');
    expect((await connectRaw(session.tokens.editor)).scope).toBe('read-write');
    expect((await connectRaw(session.tokens.commenter)).scope).toBe('readonly');
    expect((await connectRaw(session.tokens.viewer)).scope).toBe('readonly');
  });

  it('drops a raw Yjs update sent by a viewer: not applied, not broadcast, not stored', async () => {
    const watcher = await connectProvider(session.tokens.owner);
    const viewer = await connectRaw(session.tokens.viewer);
    const { update, id } = stickyUpdate('written by a viewer');

    expect(await viewer.sendUpdate(update)).toBe(false); // the server says "not saved"
    await sync.stored(session.boardId);
    await new Promise((resolve) => setTimeout(resolve, 200)); // give a wrongly applied update time to arrive
    expect(getObject(watcher.document, id)).toBeUndefined();
    const live = await sync.openBoard(session.boardId);
    expect(getObject(live.document as Y.Doc, id)).toBeUndefined();
    await live.disconnect();
    expect((await storedObjects()).some((object) => object.id === id)).toBe(false);
  });

  it('drops a raw update from a commenter too', async () => {
    const commenter = await connectRaw(session.tokens.commenter);
    const { update, id } = stickyUpdate('written by a commenter');
    expect(await commenter.sendUpdate(update)).toBe(false);
    await sync.stored(session.boardId);
    expect((await storedObjects()).some((object) => object.id === id)).toBe(false);
  });

  it('control: the same raw update from an editor is applied and stored', async () => {
    const editor = await connectRaw(session.tokens.editor);
    const { update, id } = stickyUpdate('written by an editor');
    expect(await editor.sendUpdate(update)).toBe(true);
    await sync.stored(session.boardId);
    expect((await storedObjects()).some((object) => object.id === id)).toBe(true);
  });

  it('refuses a bad token, a token for another board, and an unknown board', async () => {
    expect((await connectRaw('mev_not-a-real-token-0000000000')).authenticated).toBe(false);
    const other = await createEvalSession(database.db);
    expect((await connectRaw(other.tokens.owner, session.boardId)).authenticated).toBe(false);
    expect((await connectRaw(session.tokens.owner, 'no-such-board')).authenticated).toBe(false);
    const viaProvider = await connectProvider('mev_not-a-real-token-0000000000');
    expect(viaProvider.failure).toBe('invalid-token');
  });
});

describe('durable storage (section 1 and 5)', () => {
  it('acknowledges only after storing, and groups a burst of writes into a few rows', async () => {
    const board = await createEvalSession(database.db);
    const live = await sync.openBoard(board.boardId);
    await sync.stored(board.boardId); // the schema-version write of a new board
    const rowsBefore = await countBoardUpdates(database.db, board.boardId);

    const ids: string[] = [];
    for (let index = 0; index < 50; index++) {
      ids.push(
        createObject(
          live.document as Y.Doc,
          { type: 'sticky', x: index, y: 0, w: 10, h: 10, text: `n${index}` },
          { origin: 'burst' },
        ),
      );
    }
    await sync.stored(board.boardId); // what the REST API awaits before answering
    // Already in the database the moment `stored` resolves: no waiting, no polling.
    const stored = await storedObjects(board.boardId);
    expect(ids.every((id) => stored.some((object) => object.id === id))).toBe(true);
    const rowsAdded = (await countBoardUpdates(database.db, board.boardId)) - rowsBefore;
    expect(rowsAdded).toBeGreaterThanOrEqual(1);
    expect(rowsAdded).toBeLessThanOrEqual(3); // 50 writes, a handful of inserts
    await live.disconnect();
  });

  it('a second server process loads the same board from snapshot + updates', async () => {
    const board = await createEvalSession(database.db);
    const live = await sync.openBoard(board.boardId);
    const id = createObject(
      live.document as Y.Doc,
      { type: 'frame', x: 1, y: 2, w: 300, h: 200, text: 'Ideas' },
      { origin: 'test' },
    );
    await sync.stored(board.boardId);
    await live.disconnect();

    const restarted = createSyncServer({ database, logger }); // fresh memory, same database
    const reopened = await restarted.openBoard(board.boardId);
    expect(getObject(reopened.document as Y.Doc, id)).toMatchObject({ type: 'frame', x: 1, y: 2, text: 'Ideas' });
    await reopened.disconnect();
    await restarted.close();
  });

  it('shutdown stores updates still waiting for the batch timer, even with a board still held open', async () => {
    const board = await createEvalSession(database.db);
    const extra = createSyncServer({ database, logger, flushDelayMs: 10_000 }); // a timer that would never fire in time
    const live = await extra.openBoard(board.boardId);
    const id = createObject(
      live.document as Y.Doc,
      { type: 'rect', x: 0, y: 0, w: 1, h: 1, text: '' },
      { origin: 'test' },
    );
    expect(extra.updateLog.pendingCount).toBeGreaterThan(0);
    await extra.close({ timeoutMs: 300 }); // the open connection keeps the board loaded: bounded wait
    expect((await storedObjects(board.boardId)).some((object) => object.id === id)).toBe(true);
    expect(extra.updateLog.pendingCount).toBe(0);
  });
});
