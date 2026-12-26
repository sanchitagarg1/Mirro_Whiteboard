import type { IncomingMessage } from 'node:http';
import { Hocuspocus } from '@hocuspocus/server';
import {
  AUTO_VERSIONS_KEPT,
  appendBoardUpdate,
  compactBoard,
  type Database,
  getVersionState,
  loadBoardHistory,
  pruneAutoVersions,
  readCookieHeader,
  recordVisit,
  resolveBoardAccess,
  SESSION_COOKIE,
  saveVersion,
  type VersionInfo,
  type VersionKind,
} from '@mirro/db';
import type { Logger } from '@mirro/runtime';
import {
  ACCESS_CLOSE_REASONS,
  type BoardObject,
  COOKIE_SESSION_TOKEN,
  canWriteDocument,
  getObjects,
  getSchemaVersion,
  initBoard,
  type PresenceUser,
  type Role,
  restoreObjects,
  WS_PATHS,
} from '@mirro/shared';
import type { RawData, WebSocket } from 'ws';
import * as Y from 'yjs';
import { createUpdateLog } from './update-log';

/** What a connection carries after authentication. Set by the server only. */
export interface SyncContext {
  user: PresenceUser;
  role: Role;
  boardId: string;
  /** The token (or session cookie) the connection signed in with, kept in memory only, to re-check access later. */
  credential?: string;
  /** When this access ends by itself (an expiring share link), checked by a periodic sweep. */
  expiresAt?: Date | null;
  /** Set on the server's own connections (REST, worker results): not a person on the board. */
  serverSide?: true;
}

/** Same shape as the server's WebSocketRoute, declared here so this package does not depend on apps/server. */
export interface SyncRoute {
  path: string;
  maxPayload: number;
  onConnection(socket: WebSocket, request: IncomingMessage): void;
}

export interface SyncServerOptions {
  database: Database;
  logger: Logger;
  /** Group-commit window for document updates (section 1: about 25 to 50 ms). */
  flushDelayMs?: number;
  /** How often live connections whose access expires are re-checked (default 30 s). */
  expirySweepMs?: number;
  /** Compact a board after this many new update rows (section 5: about 200). */
  compactAfterRows?: number;
  /** Save an automatic version this often while a board keeps changing (section 5: every 10 minutes). */
  autoVersionMs?: number;
  /** How often boards are checked for a due automatic version (default 1 minute). */
  autoVersionCheckMs?: number;
  /** Automatic versions kept per board (section 5: the latest 50). */
  keepAutoVersions?: number;
}

/** Origin of updates replayed from the database while a board loads. They are already stored. */
const LOAD_ORIGIN = Object.freeze({ source: 'mirro-storage' });
/** Origin of changes the server makes on its own (marking a new board's schema version). */
const SERVER_ORIGIN = Object.freeze({ source: 'mirro-server' });
const BOARD_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Refuses a connection. Hocuspocus sends `reason` to the client, and prints any hook error that has a message to
 * the console; this one has none, so refusals are logged once, by us, as structured log lines.
 */
class SyncRefusal extends Error {
  constructor(readonly reason: 'invalid-token' | 'board-not-found') {
    super('');
    this.name = 'SyncRefusal';
  }
}
const KEEPALIVE_MS = 25_000;

export type SyncServer = ReturnType<typeof createSyncServer>;

/**
 * The live document server (section 5), built on Hocuspocus v4 and attached to the shared HTTP port.
 *
 * - Authentication: the provider sends the Bearer token; it must belong to a member of the board (the document
 *   name is the board id). The role decides the socket: owners and editors can write, viewers and commenters get a
 *   read-only socket, and Hocuspocus drops every document update arriving on one.
 * - Presence: the server overwrites `user` in every awareness state with the authenticated identity, and a socket
 *   can only change or remove the awareness of Yjs clients it introduced itself. No impersonation.
 * - Storage: a board loads as snapshot + updates. Every later update, from any source (sockets, the REST API, the
 *   AI worker), goes through the update log: batched, stored, then acknowledged.
 */
export function createSyncServer({
  database,
  logger,
  flushDelayMs,
  expirySweepMs = 30_000,
  compactAfterRows = 200,
  autoVersionMs = 10 * 60 * 1000,
  autoVersionCheckMs = 60 * 1000,
  keepAutoVersions = AUTO_VERSIONS_KEPT,
}: SyncServerOptions) {
  const log = logger.child({ module: 'sync' });
  /** Update rows written per board since its last compaction (an estimate; compaction itself is exact). */
  const rowsSinceCompaction = new Map<string, number>();
  const compactions = new Map<string, Promise<void>>();
  let closing = false;

  /**
   * Folds a board's update rows into its snapshot (section 5), in the background: at most one compaction per board
   * at a time, and never in the way of a write or its acknowledgement. A failure leaves the rows in place (loading
   * still works) and the next trigger tries again.
   */
  function compact(boardId: string): Promise<void> {
    const running = compactions.get(boardId);
    if (running) return running;
    const started = performance.now();
    const task = compactBoard(database.db, boardId, mergeIntoState)
      .then(({ rows, bytes }) => {
        rowsSinceCompaction.set(boardId, Math.max(0, (rowsSinceCompaction.get(boardId) ?? 0) - rows));
        if (rows > 0) {
          log.info({ boardId, rows, bytes, ms: Math.round(performance.now() - started) }, 'board compacted');
        }
      })
      .catch((error: unknown) =>
        log.warn({ err: error, boardId }, 'compaction failed; the rows stay and it is retried'),
      )
      .finally(() => compactions.delete(boardId));
    compactions.set(boardId, task);
    return task;
  }

  const updateLog = createUpdateLog({
    append: async (boardId, update) => {
      await appendBoardUpdate(database.db, boardId, update);
      const rows = (rowsSinceCompaction.get(boardId) ?? 0) + 1;
      rowsSinceCompaction.set(boardId, rows);
      if (rows >= compactAfterRows) void compact(boardId);
    },
    logger,
    ...(flushDelayMs === undefined ? {} : { flushDelayMs }),
  });
  /** Per board: which socket introduced each Yjs client id in awareness. */
  const awarenessOwners = new Map<string, Map<number, string>>();

  /** Boards with a live connection whose access has expired (an expiring share link) are re-checked. */
  function sweepExpired(now = new Date()): void {
    const due = new Set<string>();
    for (const [boardId, document] of hocuspocus.documents) {
      for (const connection of document.getConnections()) {
        const expiresAt = (connection.context as SyncContext | undefined)?.expiresAt;
        if (expiresAt && expiresAt <= now) due.add(boardId);
      }
    }
    if (due.size > 0) {
      api.revalidate(due).catch((error: unknown) => log.warn({ err: error }, 'expiry sweep failed'));
    }
  }
  const expirySweep = setInterval(() => sweepExpired(), expirySweepMs);

  /** Per loaded board: changed since its last automatic version, and when that was. */
  const versionActivity = new Map<string, { changed: boolean; lastVersionAt: number }>();

  /** Saves an automatic version of a live document and keeps only the latest ones (section 5). */
  async function autoVersion(boardId: string, document: Y.Doc): Promise<void> {
    const activity = versionActivity.get(boardId);
    if (activity) {
      activity.changed = false;
      activity.lastVersionAt = Date.now();
    }
    await saveVersion(database.db, {
      boardId,
      kind: 'auto',
      state: Y.encodeStateAsUpdate(document),
      objectCount: getObjects(document).length,
    });
    await pruneAutoVersions(database.db, boardId, keepAutoVersions);
  }

  /** Every board that kept changing for `autoVersionMs` gets an automatic version. */
  const versionTimer = setInterval(() => {
    const now = Date.now();
    for (const [boardId, document] of hocuspocus.documents) {
      const activity = versionActivity.get(boardId);
      if (!activity?.changed || now - activity.lastVersionAt < autoVersionMs) continue;
      autoVersion(boardId, document).catch((error: unknown) =>
        log.warn({ err: error, boardId }, 'automatic version failed'),
      );
    }
  }, autoVersionCheckMs);
  versionTimer.unref();
  expirySweep.unref();

  const hocuspocus = new Hocuspocus<SyncContext>({
    name: 'mirro',
    quiet: true,

    async onAuthenticate({ token, documentName, connectionConfig, requestHeaders }) {
      if (!BOARD_ID.test(documentName)) throw new SyncRefusal('board-not-found');
      // A signed-in browser cannot read its HttpOnly session cookie, so it sends a placeholder and the session comes
      // from the cookie on the handshake (whose Origin was already checked).
      const credential =
        token === COOKIE_SESSION_TOKEN ? readCookieHeader(requestHeaders.get('cookie'), SESSION_COOKIE) : token;
      if (!credential) throw new SyncRefusal('invalid-token');
      const result = await resolveBoardAccess(database.db, credential, documentName);
      if (result.status !== 'ok') {
        log.info({ boardId: documentName, reason: result.status }, 'sync connection refused');
        throw new SyncRefusal(result.status === 'bad_token' ? 'invalid-token' : 'board-not-found');
      }
      const { access } = result;
      connectionConfig.readOnly = !canWriteDocument(access.role);
      const context: SyncContext = {
        user: { id: access.userId, name: access.name, color: access.color },
        role: access.role,
        boardId: access.boardId,
        credential,
        expiresAt: access.expiresAt,
      };
      return context;
    },

    async connected({ context, documentName, socketId, connectionConfig }) {
      log.info(
        {
          boardId: documentName,
          userId: context.user.id,
          role: context.role,
          readOnly: connectionConfig.readOnly,
          socketId,
        },
        'sync client joined',
      );
    },

    async onLoadDocument({ document, documentName }) {
      const started = performance.now();
      const history = await loadBoardHistory(database.db, documentName);
      document.transact(() => {
        if (history.snapshot) Y.applyUpdate(document, history.snapshot);
        for (const update of history.updates) Y.applyUpdate(document, update);
      }, LOAD_ORIGIN);
      // From here on every change is stored. Registered synchronously, so no update can be missed.
      document.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin !== LOAD_ORIGIN) {
          updateLog.enqueue(documentName, update);
          const activity = versionActivity.get(documentName);
          if (activity) activity.changed = true;
        }
      });
      if (getSchemaVersion(document) === undefined) initBoard(document, { origin: SERVER_ORIGIN });
      // Tracked from here: the schema marker on a brand-new board is not a change worth a version.
      versionActivity.set(documentName, { changed: false, lastVersionAt: Date.now() });
      rowsSinceCompaction.set(documentName, history.updates.length);
      if (history.updates.length >= compactAfterRows) void compact(documentName);
      log.info(
        {
          boardId: documentName,
          snapshot: history.snapshot !== null,
          updates: history.updates.length,
          ms: Math.round(performance.now() - started),
        },
        'board loaded',
      );
    },

    async beforeHandleAwareness({ context, documentName, socketId, states, removedClients }) {
      if (context === undefined) return; // server-internal change
      let owners = awarenessOwners.get(documentName);
      if (!owners) {
        owners = new Map();
        awarenessOwners.set(documentName, owners);
      }
      for (const [clientId, state] of states) {
        const owner = owners.get(clientId);
        if (owner !== undefined && owner !== socketId) {
          states.delete(clientId); // someone else's presence: not yours to change
          continue;
        }
        owners.set(clientId, socketId);
        state.user = context.user; // the server says who this is
      }
      for (const clientId of removedClients) {
        if (owners.get(clientId) === socketId) owners.delete(clientId);
        else removedClients.delete(clientId);
      }
    },

    async onDisconnect({ documentName, socketId, context, clientsCount, document }) {
      const owners = awarenessOwners.get(documentName);
      if (owners) for (const [clientId, owner] of owners) if (owner === socketId) owners.delete(clientId);
      log.info(
        { boardId: documentName, userId: context?.user?.id, socketId, remaining: clientsCount },
        'sync client left',
      );
      // "Catch me up" (section 6, extra): a version of the board as this person leaves it, if it changed since the
      // last one, then the time they left, so their next visit can show what changed since. Not during shutdown, and
      // not for the server's own connections: Hocuspocus 4 runs this hook for those too when they close.
      const userId = context?.user?.id;
      if (!userId || context.serverSide || closing) return;
      if (versionActivity.get(documentName)?.changed && document) {
        await autoVersion(documentName, document).catch((error: unknown) =>
          log.warn({ err: error, boardId: documentName }, 'automatic version on leaving failed'),
        );
      }
      await recordVisit(database.db, userId, documentName).catch((error: unknown) =>
        log.warn({ err: error, boardId: documentName }, 'recording a visit failed'),
      );
    },

    async beforeUnloadDocument({ documentName, document }) {
      await updateLog.flush(documentName); // nothing may be lost when the last client leaves
      awarenessOwners.delete(documentName);
      // A session that changed the board ends with an automatic version (not during shutdown, which must be quick).
      if (!closing && versionActivity.get(documentName)?.changed) {
        await autoVersion(documentName, document).catch((error: unknown) =>
          log.warn({ err: error, boardId: documentName }, 'automatic version at unload failed'),
        );
      }
      versionActivity.delete(documentName);
    },

    async afterUnloadDocument({ documentName }) {
      log.debug({ boardId: documentName }, 'board unloaded');
      // The last person left and its updates are stored (beforeUnloadDocument): fold them into the snapshot, so the
      // next load is one snapshot (section 5). Not during shutdown, which should be quick; the next load catches up.
      if (!closing) void compact(documentName);
    },
  });

  /** Bridges a `ws` socket to Hocuspocus, the same way Hocuspocus's own server does. */
  const route: SyncRoute = {
    path: WS_PATHS.sync,
    maxPayload: 16 * 1024 * 1024, // a client returning from offline may send many edits at once
    onConnection(socket, request) {
      const client = hocuspocus.handleConnection(socket, toWebRequest(request));
      // A ping keeps idle sockets open through tunnels and proxies; the pong counts as activity for Hocuspocus.
      const keepAlive = setInterval(() => {
        if (socket.readyState === socket.OPEN) socket.ping();
      }, KEEPALIVE_MS);
      socket.on('pong', () => client.touch());
      socket.on('message', (data) => client.handleMessage(toBytes(data)));
      socket.on('close', (code, reason) => {
        clearInterval(keepAlive);
        client.handleClose({ code, reason: reason.toString() });
      });
    },
  };

  const api = {
    route,
    hocuspocus,
    updateLog,
    /**
     * Opens a board's live document for a server-side writer (the REST API, the AI worker in P5). Call the typed
     * operations on `connection.document`, then await `stored(boardId)` before acknowledging.
     */
    openBoard(boardId: string, context: Partial<SyncContext> = {}) {
      return hocuspocus.openDirectConnection(boardId, { ...context, serverSide: true } as SyncContext);
    },
    /**
     * Runs `work` on a board's live document (loading it if needed) for a server-side reader or writer: the REST
     * API, the AI worker. Writers then `await stored(boardId)` before acknowledging.
     *
     * The board is released in the background: with `unloadImmediately: false` Hocuspocus resolves `disconnect` only
     * after its 2 s store debounce, and the board should stay warm for the next request anyway. If nobody uses it
     * after that, it unloads, and unloading flushes it.
     */
    async withBoard<T>(boardId: string, context: Partial<SyncContext>, work: (document: Y.Doc) => T): Promise<T> {
      const connection = await hocuspocus.openDirectConnection(boardId, {
        ...context,
        serverSide: true,
      } as SyncContext);
      try {
        if (!connection.document) throw new Error(`board ${boardId} could not be opened`);
        return work(connection.document);
      } finally {
        connection
          .disconnect({ unloadImmediately: false })
          .catch((error: unknown) => log.warn({ err: error, boardId }, 'releasing a board failed'));
      }
    },
    stored(boardId: string): Promise<void> {
      return updateLog.flushed(boardId);
    },
    /**
     * Section 5: after a role change or a revoked link, every live connection on these boards is checked again (the
     * role is also re-checked on every reconnect). Lost access, or a switch between writing and read-only: that
     * connection is closed with a reason the client understands; it re-checks its role and reconnects with a fresh
     * document, or shows that access is gone. Same kind of access, new role (editor to owner): the connection stays
     * and the client is told, so no edit in flight is lost.
     */
    async revalidate(boardIds: Iterable<string>): Promise<void> {
      for (const boardId of boardIds) {
        const document = hocuspocus.documents.get(boardId);
        if (!document) continue;
        for (const connection of document.getConnections()) {
          const context = connection.context as SyncContext | undefined;
          if (!context?.credential) continue;
          const result = await resolveBoardAccess(database.db, context.credential, boardId);
          const role = result.status === 'ok' ? result.access.role : null;
          if (role === context.role) continue;
          if (!role || canWriteDocument(role) === connection.readOnly) {
            const reason = role ? ACCESS_CLOSE_REASONS.changed : ACCESS_CLOSE_REASONS.revoked;
            log.info(
              { boardId, userId: context.user.id, from: context.role, to: role },
              'access changed: connection closed',
            );
            connection.close({ code: 4403, reason });
            continue;
          }
          log.info(
            { boardId, userId: context.user.id, from: context.role, to: role },
            'access changed: connection updated',
          );
          context.role = role;
          context.expiresAt = result.status === 'ok' ? result.access.expiresAt : null;
          connection.sendStateless(JSON.stringify({ type: ACCESS_CLOSE_REASONS.changed, role }));
        }
      }
    },
    /** A board was deleted (expired eval board): disconnect its clients and stop trying to store its updates. */
    forgetBoard(boardId: string): void {
      hocuspocus.closeConnections(boardId);
      updateLog.discard(boardId);
      rowsSinceCompaction.delete(boardId);
    },
    /** Compacts a board now (normally triggered by row count and by the last person leaving). */
    compact,
    /** Sends a message to everyone with the board open (AI job progress, section 6). Nobody connected: nothing to do. */
    broadcast(boardId: string, message: unknown): void {
      hocuspocus.documents.get(boardId)?.broadcastStateless(JSON.stringify(message));
    },
    /**
     * Sends a message to one person on every board they have open (section 2, M5: a mention notifies them live,
     * wherever they are). Nobody connected: nothing to do; they see it in their list next time.
     */
    notifyUser(userId: string, message: unknown): void {
      const payload = JSON.stringify(message);
      for (const document of hocuspocus.documents.values()) {
        for (const connection of document.getConnections()) {
          const context = connection.context as SyncContext | undefined;
          if (context?.user.id === userId) connection.sendStateless(payload);
        }
      }
    },
    /** Saves a version of the board as it is now (named by a person, or before an AI edit or a restore). */
    async saveVersion(
      boardId: string,
      {
        kind,
        name,
        createdBy,
      }: { kind: Exclude<VersionKind, 'auto'>; name?: string | null; createdBy?: string | null },
    ): Promise<VersionInfo> {
      const snapshot = await api.withBoard(boardId, {}, (document) => ({
        state: Y.encodeStateAsUpdate(document),
        objectCount: getObjects(document).length,
      }));
      return saveVersion(database.db, { boardId, kind, name, createdBy, ...snapshot });
    },
    /**
     * Restores a version (section 5): saves the current board as a "pre-restore" version, then makes the live board
     * equal the version's objects in ONE forward edit that everyone connected receives, and waits until it is stored.
     * Null if the board has no such version.
     */
    async restoreVersion(
      boardId: string,
      versionId: string,
      { userId }: { userId: string | null },
    ): Promise<{ preRestore: VersionInfo; restored: ReturnType<typeof restoreObjects> } | null> {
      const state = await getVersionState(database.db, boardId, versionId);
      if (!state) return null;
      const target = objectsOfState(state);
      const preRestore = await api.saveVersion(boardId, { kind: 'pre-restore', createdBy: userId });
      const restored = await api.withBoard(boardId, {}, (document) =>
        restoreObjects(document, target, { origin: { source: 'restore', userId, versionId } }),
      );
      await updateLog.flushed(boardId);
      return { preRestore, restored };
    },
    /**
     * Shutdown (section 3: "clean shutdown that saves pending edits"). Pending updates are stored FIRST, so
     * durability never depends on unload hooks. Then everyone is disconnected and boards unload; Hocuspocus waits for
     * every document to unload, which a server-side writer still holding a board would block, so that wait is
     * bounded. Anything written meanwhile is stored at the end.
     */
    async close({ timeoutMs = 5_000 }: { timeoutMs?: number } = {}): Promise<void> {
      closing = true;
      clearInterval(expirySweep);
      clearInterval(versionTimer);
      await updateLog.flushAll();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      const result = await Promise.race([hocuspocus.destroy().then(() => 'done' as const), timedOut]);
      clearTimeout(timer);
      if (result === 'timeout') log.warn({ timeoutMs }, 'boards still open at shutdown; stored their changes anyway');
      await updateLog.flushAll();
      await Promise.allSettled([...compactions.values()]); // never close the database under a running compaction
    },
  };
  return api;
}

/** Snapshot plus updates, applied to a fresh document and encoded as one state (deleted content is dropped). */
/** The objects stored in a version's state. */
export function objectsOfState(state: Uint8Array): BoardObject[] {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return getObjects(doc);
  } finally {
    doc.destroy();
  }
}

function mergeIntoState(snapshot: Uint8Array | null, updates: Uint8Array[]): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.transact(() => {
      if (snapshot) Y.applyUpdate(doc, snapshot);
      for (const update of updates) Y.applyUpdate(doc, update);
    });
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Hocuspocus v4 takes a web-standard Request. */
function toWebRequest(request: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  let url: URL;
  try {
    url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  } catch {
    url = new URL('http://localhost/');
  }
  return new Request(url, { headers });
}
