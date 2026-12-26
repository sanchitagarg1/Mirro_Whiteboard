import {
  getSession,
  getVotes,
  observeSession,
  type PrivateNoteInfo,
  SESSION_NOTES_MESSAGE,
  type SessionKind,
  type SessionNotesMessage,
  type SessionState,
  type SessionStep,
  toggleVote,
  type ViewportBox,
  type VoteResult,
} from '@mirro/shared';
import { addNote, deleteNote, listNotes, serverClockOffset, sessionAction } from '../lib/session';
import type { BoardSession } from './board-session';

export interface GuidedSnapshot {
  session: SessionState | null;
  /** The server's clock minus this tab's (ms), so the timer reads the same in every tab. */
  offset: number;
  /** This person's private notes (only they can read them). */
  notes: PrivateNoteInfo[];
  /** How many notes everyone has written (the number is shared, the text is not). */
  count: number;
  /** Votes per object, and this person's. */
  counts: ReadonlyMap<string, number>;
  myVotes: ReadonlySet<string>;
}

/**
 * The board's guided session (section 6, extra), outside React like the session. The agenda is read live from the
 * board document; this person's private notes come from the API (never from the document); the number of notes
 * written arrives over the board socket; votes are written to the document with typed operations.
 */
export class GuidedSession {
  private snapshot: GuidedSnapshot = {
    session: null,
    offset: 0,
    notes: [],
    count: 0,
    counts: new Map(),
    myVotes: new Set(),
  };
  private readonly listeners = new Set<() => void>();
  private readonly stepListeners = new Set<(session: SessionState) => void>();
  private readonly cleanups: Array<() => void> = [];
  private wasLive = false;
  private destroyed = false;

  constructor(
    private readonly session: BoardSession,
    private readonly token: string | null,
    private readonly userId: string,
  ) {
    this.cleanups.push(observeSession(session.doc, () => this.read()));
    this.cleanups.push(session.onMessage((message) => this.onMessage(message)));
    this.cleanups.push(
      session.subscribe(() => {
        const live = session.getSnapshot().state === 'live';
        if (live && !this.wasLive) void this.refresh(); // first connection and every reconnect
        this.wasLive = live;
      }),
    );
    this.read();
    void serverClockOffset()
      .then((offset) => !this.destroyed && this.update({ offset }))
      .catch(() => undefined); // the timer then reads this tab's clock
  }

  getSnapshot = (): GuidedSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Called in every tab when it sees the session move to a new step (not for what happened before it opened). */
  onStep(listener: (session: SessionState) => void): () => void {
    this.stepListeners.add(listener);
    return () => this.stepListeners.delete(listener);
  }

  /** Reads this person's notes and the count again (after connecting, or when a new session starts). */
  async refresh(): Promise<void> {
    const listed = await listNotes(this.session.boardId, this.token).catch(() => null);
    if (!listed || this.destroyed) return;
    if (listed.sessionId !== (this.snapshot.session?.id ?? null)) return; // a newer change is on its way
    this.update({ notes: listed.notes, count: listed.count });
  }

  start(kind: SessionKind, voteLimit: number) {
    return this.act({ action: 'start', kind, voteLimit });
  }

  step(step: Exclude<SessionStep, 'write'>) {
    return this.act({ action: 'step', sessionId: this.id(), step });
  }

  timer(seconds: number) {
    return this.act({ action: 'timer', sessionId: this.id(), seconds });
  }

  async reveal(viewport: ViewportBox): Promise<number> {
    const result = await sessionAction(this.session.boardId, this.token, {
      action: 'reveal',
      sessionId: this.id(),
      viewport,
    });
    return result.revealed ?? 0;
  }

  end() {
    return this.act({ action: 'end', sessionId: this.id() });
  }

  async addNote(text: string, column: number): Promise<void> {
    const { note } = await addNote(this.session.boardId, this.token, { sessionId: this.id(), text, column });
    if (this.destroyed || note.sessionId !== this.snapshot.session?.id) return;
    this.update({ notes: [...this.snapshot.notes, note] });
  }

  async deleteNote(noteId: string): Promise<void> {
    await deleteNote(this.session.boardId, this.token, noteId);
    this.update({ notes: this.snapshot.notes.filter((note) => note.id !== noteId) });
  }

  /** Votes for a sticky, or takes the vote back. */
  vote(objectId: string): VoteResult {
    const limit = this.snapshot.session?.voteLimit ?? 0;
    return toggleVote(this.session.doc, { userId: this.userId, objectId, limit }, { origin: this.session.localOrigin });
  }

  destroy(): void {
    this.destroyed = true;
    for (const cleanup of this.cleanups) cleanup();
    this.listeners.clear();
    this.stepListeners.clear();
  }

  private id(): string {
    const id = this.snapshot.session?.id;
    if (!id) throw new Error('no session is running');
    return id;
  }

  private async act(action: Parameters<typeof sessionAction>[2]): Promise<void> {
    await sessionAction(this.session.boardId, this.token, action);
  }

  private read(): void {
    const previous = this.snapshot.session;
    const session = getSession(this.session.doc);
    const votes = getVotes(this.session.doc);
    const newSession = session?.id !== previous?.id;
    this.update({
      session,
      counts: votes.counts,
      myVotes: votes.byUser.get(this.userId) ?? new Set(),
      ...(newSession ? { notes: [], count: 0 } : {}),
    });
    if (newSession && session) void this.refresh();
    if (session && previous?.id === session.id && previous.step !== session.step)
      for (const listener of this.stepListeners) listener(session);
  }

  private onMessage(message: unknown): void {
    const notes = message as Partial<SessionNotesMessage> | null;
    if (notes?.type !== SESSION_NOTES_MESSAGE || typeof notes.count !== 'number') return;
    if (notes.sessionId !== this.snapshot.session?.id) return;
    this.update({ count: notes.count });
  }

  private update(change: Partial<GuidedSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}
