import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { ACCESS_CLOSE_REASONS, createUndoManager, type PresenceUser, WS_PATHS } from '@mirro/shared';
import * as Y from 'yjs';
import { webSocketUrl } from '../lib/server-url';

/**
 * What the board header shows (section 5's states; "Offline (n changes saved on this device)" arrives with the
 * IndexedDB cache in P4).
 */
export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'refused';

export interface SessionSnapshot {
  state: ConnectionState;
  /** Set by the server when it authenticates the socket: viewers and commenters are read-only. */
  readOnly: boolean | undefined;
  refusedReason?: string;
  /** Local changes the server has not confirmed yet (0 when everything typed here has reached the server). */
  unsynced: number;
}

export interface Participant {
  clientId: number;
  user: PresenceUser;
}

/**
 * One open board: the Yjs document, the live connection to the server, and presence. Deliberately outside React:
 * board objects and cursors must never live in React state (section 7). React subscribes to small snapshots.
 *
 * Every tab has its own connection through the real server (section 3: no BroadcastChannel between tabs).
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
  private snapshot: SessionSnapshot = { state: 'connecting', readOnly: undefined, unsynced: 0 };
  private participants: Participant[] = [];
  private hasBeenLive = false;
  private readonly listeners = new Set<() => void>();
  private readonly participantListeners = new Set<() => void>();
  private readonly accessListeners = new Set<(change: 'closed' | 'updated') => void>();

  constructor(
    readonly boardId: string,
    token: string,
  ) {
    this.provider = new HocuspocusProvider({
      url: webSocketUrl(WS_PATHS.sync),
      name: boardId,
      token,
      document: this.doc,
      onAuthenticated: ({ scope }) => this.update({ readOnly: scope === 'readonly' }),
      onAuthenticationFailed: ({ reason }) => {
        this.update({ state: 'refused', refusedReason: reason });
        this.provider.disconnect(); // a refused token will not start working by retrying
      },
      onSynced: () => {
        this.hasBeenLive = true;
        this.update({ state: 'live' });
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
      },
      onUnsyncedChanges: ({ number }) => {
        if (number !== this.snapshot.unsynced) this.update({ unsynced: number });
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

  subscribeParticipants = (listener: () => void): (() => void) => {
    this.participantListeners.add(listener);
    return () => this.participantListeners.delete(listener);
  };

  destroy(): void {
    window.removeEventListener('online', this.onNetworkChange);
    window.removeEventListener('offline', this.onNetworkChange);
    this.provider.awareness?.off('change', this.onAwarenessChange);
    this.undo.destroy();
    this.provider.destroy();
    this.doc.destroy();
  }

  private offlineOr(state: ConnectionState): ConnectionState {
    return navigator.onLine === false ? 'offline' : state;
  }

  private onNetworkChange = () => {
    if (this.snapshot.state === 'refused') return;
    if (!navigator.onLine) this.update({ state: 'offline' });
    else if (this.snapshot.state === 'offline') this.update({ state: 'reconnecting' });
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
