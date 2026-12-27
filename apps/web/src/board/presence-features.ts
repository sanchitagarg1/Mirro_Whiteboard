import { newId, type PresenceUser } from '@mirro/shared';
import type { CanvasSource, CanvasView } from '../canvas/canvas-view';

/** The reactions offered (section 6, extra: "emoji reactions"). */
export const REACTIONS = ['👍', '❤️', '🎉', '😂', '🤔', '👏'] as const;

export interface FloatingReaction {
  key: string;
  emoji: string;
  /** Where it appears, on the board (it follows pans and zooms while it floats). */
  x: number;
  y: number;
  name: string;
  color: string;
}

export interface PresenceSnapshot {
  /** The person being followed, if any. */
  following: { clientId: number; name: string; color: string } | null;
  /** Set when following because someone brought everyone to their view. */
  summonedBy: string | null;
  reactions: FloatingReaction[];
}

const VIEW_SEND_MS = 150;
const REACTION_SHOW_MS = 2_500;
const REACTION_CLEAR_MS = 3_000;
const SUMMON_CLEAR_MS = 10_000;

interface ViewState {
  cx: number;
  cy: number;
  zoom: number;
}
interface Signal {
  id: string;
  at: number;
}

const isView = (value: unknown): value is ViewState =>
  !!value &&
  typeof value === 'object' &&
  ['cx', 'cy', 'zoom'].every((key) => Number.isFinite((value as Record<string, unknown>)[key]));
const isSignal = (value: unknown): value is Signal =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as Signal).id === 'string' &&
  Number.isFinite((value as Signal).at);

/**
 * Follow a person, bring everyone to me, emoji reactions (section 6, extra), all through presence (Yjs awareness,
 * whose `user` the server stamps on every state): each tab publishes where it is looking (`view`); following copies
 * one person's view until you pan or zoom yourself; "bring everyone" publishes a one-off `summon` that makes the
 * others follow; a reaction is a one-off `reaction` everyone sees float up where it was sent. Nothing is stored and
 * nothing touches the board document. Outside React, like the session.
 */
export class PresenceFeatures {
  private snapshot: PresenceSnapshot = { following: null, summonedBy: null, reactions: [] };
  private readonly listeners = new Set<() => void>();
  private readonly cleanups: Array<() => void> = [];
  private readonly seen = new Set<string>();
  /** The other tabs whose presence we already have: a signal already there when a tab first shows up is history. */
  private readonly known = new Set<number>();
  private viewTimer: ReturnType<typeof setTimeout> | undefined;
  private lastReactionAt = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly session: Pick<CanvasSource, 'provider'>,
    private readonly view: Pick<CanvasView, 'subscribeCamera' | 'lastCameraSource' | 'getViewState' | 'followView'>,
  ) {
    const awareness = session.provider.awareness;
    this.cleanups.push(
      view.subscribeCamera(() => {
        if (view.lastCameraSource === 'person' && this.snapshot.following) this.follow(null); // they took over
        this.publishView();
      }),
    );
    const onAwareness = () => this.onAwareness();
    awareness?.on('change', onAwareness);
    this.cleanups.push(() => awareness?.off('change', onAwareness));
    this.onAwareness(); // whoever is here already: their signals are noted, never replayed
    this.publishView();
  }

  getSnapshot = (): PresenceSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Follows another tab (by its awareness client id), or stops with null. */
  follow(clientId: number | null, summonedBy: string | null = null): void {
    if (clientId === null) {
      this.update({ following: null, summonedBy: null });
      return;
    }
    const state = this.session.provider.awareness?.getStates().get(clientId);
    const user = state?.user as PresenceUser | undefined;
    if (!user) return;
    this.update({ following: { clientId, name: user.name, color: user.color }, summonedBy });
    if (isView(state?.view)) this.view.followView(state.view);
  }

  /** Everyone else follows this tab until they move themselves. */
  bringEveryone(): void {
    this.session.provider.setAwarenessField('summon', { id: newId(), at: Date.now() });
    this.later(() => this.session.provider.setAwarenessField('summon', null), SUMMON_CLEAR_MS);
  }

  /** Sends a reaction where this person's pointer is (or the middle of their view). At most a few a second. */
  react(emoji: string): void {
    const now = Date.now();
    if (now - this.lastReactionAt < 400) return;
    this.lastReactionAt = now;
    const local = this.session.provider.awareness?.getLocalState();
    const cursor = local?.cursor as { x: number; y: number } | null | undefined;
    const middle = this.view.getViewState();
    const at = cursor && Number.isFinite(cursor.x) ? cursor : { x: middle.cx, y: middle.cy };
    const reaction = { id: newId(), at: now, emoji, x: at.x, y: at.y };
    this.seen.add(reaction.id);
    const me = local?.user as PresenceUser | undefined;
    this.show({
      key: reaction.id,
      emoji,
      x: at.x,
      y: at.y,
      name: me?.name ?? 'You',
      color: me?.color ?? 'var(--accent-primary)',
    });
    this.session.provider.setAwarenessField('reaction', reaction);
    this.later(() => {
      const current = this.session.provider.awareness?.getLocalState()?.reaction as Signal | undefined;
      if (current?.id === reaction.id) this.session.provider.setAwarenessField('reaction', null);
    }, REACTION_CLEAR_MS);
  }

  destroy(): void {
    for (const cleanup of this.cleanups) cleanup();
    for (const timer of this.timers) clearTimeout(timer);
    clearTimeout(this.viewTimer);
    this.listeners.clear();
  }

  private publishView(): void {
    if (this.viewTimer) return;
    this.viewTimer = setTimeout(() => {
      this.viewTimer = undefined;
      this.session.provider.setAwarenessField('view', this.view.getViewState());
    }, VIEW_SEND_MS);
  }

  private onAwareness(): void {
    const awareness = this.session.provider.awareness;
    if (!awareness) return;
    const states = awareness.getStates();
    for (const clientId of this.known) if (!states.has(clientId)) this.known.delete(clientId);
    states.forEach((state, clientId) => {
      if (clientId === awareness.clientID) return;
      const user = state.user as PresenceUser | undefined;
      if (!user) return;
      // Signals already in a tab's presence when it first appears (we just arrived, or it came back) are old news.
      const firstSight = !this.known.has(clientId);
      this.known.add(clientId);
      for (const field of ['summon', 'reaction'] as const) {
        const signal = state[field];
        if (!isSignal(signal) || this.seen.has(signal.id)) continue;
        this.seen.add(signal.id);
        if (firstSight) continue;
        if (field === 'summon') this.follow(clientId, user.name);
        else {
          const reaction = signal as Signal & { emoji?: unknown; x?: unknown; y?: unknown };
          if (typeof reaction.emoji !== 'string' || !Number.isFinite(reaction.x) || !Number.isFinite(reaction.y))
            continue;
          this.show({
            key: reaction.id,
            emoji: reaction.emoji.slice(0, 8),
            x: reaction.x as number,
            y: reaction.y as number,
            name: user.name,
            color: user.color,
          });
        }
      }
    });
    const following = this.snapshot.following;
    if (following) {
      const target = states.get(following.clientId);
      if (!target)
        this.follow(null); // they left
      else if (isView(target.view)) this.view.followView(target.view);
    }
  }

  private show(reaction: FloatingReaction): void {
    this.update({ reactions: [...this.snapshot.reactions, reaction].slice(-30) });
    this.later(
      () => this.update({ reactions: this.snapshot.reactions.filter((r) => r.key !== reaction.key) }),
      REACTION_SHOW_MS,
    );
  }

  private later(work: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      work();
    }, ms);
    this.timers.add(timer);
  }

  private update(change: Partial<PresenceSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}
