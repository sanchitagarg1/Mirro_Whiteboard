import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { ACCESS_CLOSE_REASONS, createUndoManager, type PresenceUser, WS_PATHS } from '@mirro/shared';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';
import { BoardHistory } from '../editor/history';
import { webSocketUrl } from '../lib/server-url';

/**
 * What the board header shows (section 5): Live, Reconnecting, Offline (n changes saved on this device), and Synced
 * for a moment once changes made offline have reached the server.
 */
export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'synced' | 'refused';

export interface SessionSnapshot {
  state: ConnectionState;
  /** Set by the server when it authenticates the socket: viewers and commenters are read-only. */
  readOnly: boolean | undefined;
  refusedReason?: string;
  /** Local changes the server has not confirmed yet (0 when everything typed here has reached the server). */
  unsynced: number;
  /** Changes made here (on this device) since everything was last confirmed by the server; survives a reload. */
  pending: number;
  /** The server would not take changes made offline (edit access was lost meanwhile). See `rejectedObjects`. */
  rejected: 'read-only' | 'no-access' | null;
}

export interface Participant {
  clientId: number;
  user: PresenceUser;
}

/** How long "Synced" shows after offline changes reached the server, before it turns back to "Live". */
const SYNCED_NOTICE_MS = 3_000;
const PENDING_KEY = 'mirro:pending';

/**
 * One open board: the Yjs document, the live connection to the server, a copy on this device, and presence.
 * Deliberately outside React: board objects and cursors must never live in React state (section 7).
 *
 * Every tab has its own connection through the real server (section 3: no BroadcastChannel between tabs). The copy
 * on this device (IndexedDB, section 5) is keyed by user and board, so a viewer's tab never picks up an editor's
 * unsent edits, and a board reloaded while offline opens with everything that was on it plus the changes made here.
 */
export class BoardSession {
  readonly doc = new Y.Doc();
  readonly provider: HocuspocusProvider;
  /**
   * The origin of every change this person makes in this tab (section 4: explicit origins). Undo tracks only this
   * origin, so it never undoes anyone else's work (section 7).
   */
  readonly localOrigin = Object.freeze({ source: 'local-user' as const });
  readonly undo = createUndoManager(this.doc, this.localOrigin);
  /** Ctrl+Z and Ctrl+Shift+Z: this person's own steps and the AI batches they asked for, in one order (section 6). */
  readonly history = new BoardHistory(this.doc, this.undo);
  /** The copy on this device; null where IndexedDB is unavailable (then the board simply works online only). */
  private readonly local: IndexeddbPersistence | null;
  private snapshot: SessionSnapshot = {
    state: 'connecting',
    readOnly: undefined,
    unsynced: 0,
    pending: 0,
    rejected: null,
  };
  private participants: Participant[] = [];
  private hasBeenLive = false;
  /** Whether this session could write before it lost the connection (to notice a lost edit access on return). */
  private couldWrite = false;
  private syncedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Changes were made while not live (or came from the device copy): show "Synced" once they are confirmed. */
  private madeWhileAway = false;
  private readonly listeners = new Set<() => void>();
  private readonly participantListeners = new Set<() => void>();
  private readonly accessListeners = new Set<(change: 'closed' | 'updated') => void>();
  private readonly messageListeners = new Set<(message: unknown) => void>();

  constructor(
    readonly boardId: string,
    token: string,
    /** Who is signed in (the user id): part of the device copy's name. Without it, no device copy is kept. */
    cacheOwner: string | null = null,
  ) {
    this.local = cacheOwner ? openDeviceCopy(`mirro:${cacheOwner}:${boardId}`, this.doc) : null;
    void this.local?.get(PENDING_KEY).then((stored: unknown) => {
      const pending = typeof stored === 'number' && stored > 0 ? stored : 0;
      if (pending > this.snapshot.pending) {
        this.madeWhileAway = true;
        this.update({ pending });
      }
    });
    // A "change" is one undo step: creating a sticky is one, typing a word into it another (not every keystroke).
    this.undo.on('stack-item-added', this.countLocalChange);

    this.provider = new HocuspocusProvider({
      url: webSocketUrl(WS_PATHS.sync),
      name: boardId,
      token,
      document: this.doc,
      onAuthenticated: ({ scope }) => {
        const readOnly = scope === 'readonly';
        // Back after being away, with changes made here, and now read-only: the server will not take them.
        if (readOnly && this.couldWrite && this.snapshot.pending > 0) this.update({ rejected: 'read-only' });
        if (!readOnly) this.couldWrite = true;
        this.update({ readOnly });
      },
      onAuthenticationFailed: ({ reason }) => {
        const rejected = this.snapshot.pending > 0 ? 'no-access' : null;
        this.update({ state: 'refused', refusedReason: reason, rejected });
        this.provider.disconnect(); // a refused token will not start working by retrying
        for (const listener of this.accessListeners) listener('closed');
      },
      onSynced: () => {
        this.hasBeenLive = true;
        this.update({ state: 'live' });
        this.confirmIfDone();
      },
      // Section 5: the server closes this board's connection when our access changes, or tells us about a new role
      // that keeps the same kind of access. The page then re-checks its role.
      onClose: ({ event }) => {
        if (event.reason === ACCESS_CLOSE_REASONS.changed || event.reason === ACCESS_CLOSE_REASONS.revoked) {
          for (const listener of this.accessListeners) listener('closed');
        }
      },
      onStateless: ({ payload }) => {
        let message: unknown;
        try {
          message = JSON.parse(payload);
        } catch {
          return;
        }
        if ((message as { type?: unknown })?.type === ACCESS_CLOSE_REASONS.changed) {
          for (const listener of this.accessListeners) listener('updated');
        }
        for (const listener of this.messageListeners) listener(message);
      },
      onUnsyncedChanges: ({ number }) => {
        if (number !== this.snapshot.unsynced) this.update({ unsynced: number });
        this.confirmIfDone();
      },
      onStatus: ({ status }) => {
        if (this.snapshot.state === 'refused') return;
        if (status === WebSocketStatus.Disconnected) this.update({ state: this.offlineOr('reconnecting') });
        else if (status === WebSocketStatus.Connecting && this.hasBeenLive)
          this.update({ state: this.offlineOr('reconnecting') });
      },
    });
    // Others only see us once we publish an awareness state; the server fills in who we are.
    this.provider.setAwarenessField('cursor', null);
    this.provider.awareness?.on('change', this.onAwarenessChange);
    window.addEventListener('online', this.onNetworkChange);
    window.addEventListener('offline', this.onNetworkChange);
    if (navigator.onLine === false) this.update({ state: 'offline' });
  }

  getSnapshot = (): SessionSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getParticipants = (): Participant[] => this.participants;

  /** Called when the server changed this person's access to the board ('closed': the connection was ended). */
  onAccessChange(listener: (change: 'closed' | 'updated') => void): () => void {
    this.accessListeners.add(listener);
    return () => this.accessListeners.delete(listener);
  }

  /** Messages the server sends everyone on the board over this socket (AI job progress, section 6). */
  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  subscribeParticipants = (listener: () => void): (() => void) => {
    this.participantListeners.add(listener);
    return () => this.participantListeners.delete(listener);
  };

  /** Forgets the copy on this device (after its unsent changes were refused, saved elsewhere, or let go). */
  async discardDeviceCopy(): Promise<void> {
    await this.local?.clearData();
  }

  destroy(): void {
    clearTimeout(this.syncedTimer);
    window.removeEventListener('online', this.onNetworkChange);
    window.removeEventListener('offline', this.onNetworkChange);
    this.undo.off('stack-item-added', this.countLocalChange);
    this.provider.awareness?.off('change', this.onAwarenessChange);
    this.history.destroy();
    this.undo.destroy();
    this.provider.destroy();
    void this.local?.destroy(); // closes the database; the copy stays for next time
    this.doc.destroy();
  }

  /** A change made here (an undo step: drawing, a word typed, an undo): one more to confirm, kept on this device. */
  private countLocalChange = () => {
    if (this.snapshot.state !== 'live' && this.snapshot.state !== 'synced') this.madeWhileAway = true;
    this.setPending(this.snapshot.pending + 1);
  };

  /** Everything made here has reached the server: the count goes back to 0 (and "Synced" shows if it was offline). */
  private confirmIfDone(): void {
    if (this.snapshot.state === 'refused' || this.snapshot.rejected) return;
    if (!this.provider.isSynced || this.snapshot.unsynced > 0 || this.snapshot.pending === 0) return;
    const notice = this.madeWhileAway;
    this.madeWhileAway = false;
    this.setPending(0);
    if (!notice) return;
    this.update({ state: 'synced' });
    clearTimeout(this.syncedTimer);
    this.syncedTimer = setTimeout(() => {
      if (this.snapshot.state === 'synced') this.update({ state: 'live' });
    }, SYNCED_NOTICE_MS);
  }

  private setPending(pending: number): void {
    if (pending === this.snapshot.pending) return;
    this.update({ pending });
    void this.local?.set(PENDING_KEY, pending).catch(() => undefined);
  }

  private offlineOr(state: ConnectionState): ConnectionState {
    return navigator.onLine === false ? 'offline' : state;
  }

  /**
   * The browser reports the network going away or coming back. The socket is closed and reopened explicitly, so
   * changes made meanwhile stay on this device (and in the count) until the server confirms them.
   */
  private onNetworkChange = () => {
    if (this.snapshot.state === 'refused') return;
    if (!navigator.onLine) {
      this.update({ state: 'offline' });
      this.provider.disconnect();
    } else if (this.snapshot.state === 'offline') {
      this.update({ state: 'reconnecting' });
      void this.provider.connect();
    }
  };

  /** Other people on the board, as the server identified them. Only rebuilt when someone joins or leaves. */
  private onAwarenessChange = () => {
    const awareness = this.provider.awareness;
    if (!awareness) return;
    const next: Participant[] = [];
    awareness.getStates().forEach((state, clientId) => {
      if (clientId === awareness.clientID) return;
      const user = state.user as PresenceUser | undefined;
      if (user?.id && user.name && user.color) next.push({ clientId, user });
    });
    next.sort((a, b) => a.user.name.localeCompare(b.user.name) || a.clientId - b.clientId);
    const key = (list: Participant[]) => list.map((p) => `${p.clientId}:${p.user.id}`).join(',');
    if (key(next) === key(this.participants)) return;
    this.participants = next;
    for (const listener of this.participantListeners) listener();
  };

  private update(change: Partial<SessionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}

/** Opens the device copy, or null where IndexedDB is unavailable (some private windows); the board still works. */
function openDeviceCopy(name: string, doc: Y.Doc): IndexeddbPersistence | null {
  try {
    if (typeof indexedDB === 'undefined') return null;
    return new IndexeddbPersistence(name, doc);
  } catch {
    return null;
  }
}
