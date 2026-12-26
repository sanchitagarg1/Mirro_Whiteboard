import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { PresenceFeatures } from './presence-features';

type View = { cx: number; cy: number; zoom: number };

/** The view's camera, reduced to what presence uses: who moved it last, and where it looks. */
function fakeView() {
  const listeners = new Set<() => void>();
  const view = {
    lastCameraSource: 'person' as 'person' | 'follow',
    state: { cx: 0, cy: 0, zoom: 1 } as View,
    subscribeCamera: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getViewState: () => view.state,
    followView: (state: View) => view.move(state, 'follow'),
    move: (state: View, source: 'person' | 'follow' = 'person') => {
      view.state = { ...state };
      view.lastCameraSource = source;
      for (const listener of listeners) listener();
    },
  };
  return view;
}

const awarenesses: Awareness[] = [];
/** Another tab on the board, with the identity the server stamps on its presence. */
function tab(name: string): Awareness {
  const awareness = new Awareness(new Y.Doc());
  awareness.setLocalState({ user: { id: name.toLowerCase(), name, color: '#1f7a5c' } });
  awarenesses.push(awareness);
  return awareness;
}
const deliver = (from: Awareness, to: Awareness) =>
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [from.clientID]), 'remote');

function setup() {
  const mine = tab('Me');
  const view = fakeView();
  const session = {
    provider: {
      awareness: mine,
      setAwarenessField: (key: string, value: unknown) => mine.setLocalStateField(key, value),
    },
  };
  const start = () => new PresenceFeatures(session, view);
  return { mine, view, start };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const awareness of awarenesses.splice(0)) awareness.destroy();
  vi.useRealTimers();
});

describe('presence features', () => {
  it('replays nothing already there when we arrive or when a tab comes back, and acts on what is new', () => {
    const { mine, start } = setup();
    const ben = tab('Ben');
    ben.setLocalStateField('summon', { id: 'old-summon', at: Date.now() });
    ben.setLocalStateField('reaction', { id: 'old-reaction', at: Date.now(), emoji: '🎉', x: 0, y: 0 });
    deliver(ben, mine);
    const features = start();
    expect(features.getSnapshot()).toMatchObject({ following: null, reactions: [] });

    // Someone who arrives after us, already mid-summon: also history.
    const cleo = tab('Cleo');
    cleo.setLocalStateField('summon', { id: 'cleo-old', at: Date.now() });
    deliver(cleo, mine);
    expect(features.getSnapshot().following).toBeNull();

    // A new summon, a second after we arrived: followed at once (no waiting period).
    ben.setLocalStateField('summon', { id: 'new-summon', at: Date.now() });
    deliver(ben, mine);
    expect(features.getSnapshot()).toMatchObject({
      following: { clientId: ben.clientID, name: 'Ben' },
      summonedBy: 'Ben',
    });
    features.follow(null);

    // Ben drops out and comes back with a reaction still in his presence: not replayed.
    ben.setLocalState(null);
    deliver(ben, mine);
    ben.setLocalState({
      user: { id: 'ben', name: 'Ben', color: '#1f7a5c' },
      reaction: { id: 'stale', at: Date.now(), emoji: '👍', x: 0, y: 0 },
    });
    deliver(ben, mine);
    expect(features.getSnapshot().reactions).toEqual([]);
    features.destroy();
  });

  it('follows a view until the person moves, and stops when the leader leaves', () => {
    const { mine, view, start } = setup();
    const ben = tab('Ben');
    ben.setLocalStateField('view', { cx: 500, cy: 300, zoom: 2 });
    deliver(ben, mine);
    const features = start();

    features.follow(ben.clientID);
    expect(view.state).toEqual({ cx: 500, cy: 300, zoom: 2 });
    ben.setLocalStateField('view', { cx: 900, cy: 100, zoom: 0.5 });
    deliver(ben, mine);
    expect(view.state).toEqual({ cx: 900, cy: 100, zoom: 0.5 });
    expect(features.getSnapshot().following?.name).toBe('Ben');

    view.move({ cx: 0, cy: 0, zoom: 1 }); // the person pans: they took over
    expect(features.getSnapshot().following).toBeNull();
    ben.setLocalStateField('view', { cx: -400, cy: 0, zoom: 1 });
    deliver(ben, mine);
    expect(view.state).toEqual({ cx: 0, cy: 0, zoom: 1 });

    features.follow(ben.clientID);
    ben.setLocalState(null); // closes the tab
    deliver(ben, mine);
    expect(features.getSnapshot().following).toBeNull();
    features.destroy();
  });

  it('shows reactions with who sent them, briefly, and sends its own view, summons and reactions', () => {
    const { mine, view, start } = setup();
    const ben = tab('Ben');
    deliver(ben, mine);
    const features = start();

    ben.setLocalStateField('reaction', { id: 'r1', at: Date.now(), emoji: '🎉', x: 40, y: 60 });
    deliver(ben, mine);
    expect(features.getSnapshot().reactions).toEqual([
      { key: 'r1', emoji: '🎉', x: 40, y: 60, name: 'Ben', color: '#1f7a5c' },
    ]);
    deliver(ben, mine); // the same reaction again: shown once
    expect(features.getSnapshot().reactions).toHaveLength(1);
    vi.advanceTimersByTime(2_600);
    expect(features.getSnapshot().reactions).toEqual([]);

    view.move({ cx: 10, cy: 20, zoom: 1.5 });
    vi.advanceTimersByTime(200);
    expect(mine.getLocalState()?.view).toEqual({ cx: 10, cy: 20, zoom: 1.5 });

    features.bringEveryone();
    expect(mine.getLocalState()?.summon).toMatchObject({ id: expect.any(String) });
    vi.advanceTimersByTime(10_000);
    expect(mine.getLocalState()?.summon).toBeNull();

    features.react('👍');
    features.react('❤️'); // too soon after the last one
    expect(mine.getLocalState()?.reaction).toMatchObject({ emoji: '👍', x: 10, y: 20 });
    expect(features.getSnapshot().reactions.map((r) => r.emoji)).toEqual(['👍']);
    features.destroy();
  });
});
