import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects, metaMap } from './document';
import { createObject } from './operations';
import {
  endSession,
  getSession,
  getVotes,
  revealNotes,
  sessionActionSchema,
  setSessionStep,
  setSessionTimer,
  startSession,
  toggleVote,
} from './session';

const server = { origin: 'server' };
const near = { x: 0, y: 0, w: 1200, h: 800 };

function started(kind: 'retro' | 'brainstorm' | 'design-review' = 'retro') {
  const doc = new Y.Doc();
  startSession(
    doc,
    { id: 's1', kind, voteLimit: 2, startedBy: 'ana', startedByName: 'Ana', now: 1_000 },
    { origin: server },
  );
  return doc;
}

describe('guided session', () => {
  it('starts in the writing step, runs a timer by the server clock, and ends', () => {
    const doc = started();
    expect(getSession(doc)).toMatchObject({ id: 's1', kind: 'retro', step: 'write', voteLimit: 2, timer: null });

    expect(setSessionTimer(doc, { id: 's1', seconds: 300, now: 5_000 }, { origin: server })).toBe(true);
    expect(getSession(doc)?.timer).toEqual({ endsAt: 305_000, durationMs: 300_000 });
    expect(setSessionTimer(doc, { id: 'other', seconds: 60, now: 5_000 }, { origin: server })).toBe(false);
    setSessionTimer(doc, { id: 's1', seconds: 0, now: 6_000 }, { origin: server });
    expect(getSession(doc)?.timer).toBeNull();

    // Leaving the writing step is the reveal, nothing else.
    expect(setSessionStep(doc, { id: 's1', step: 'vote' }, { origin: server })).toBe(false);
    expect(endSession(doc, { id: 's1' }, { origin: server })).toBe(true);
    expect(getSession(doc)).toBeNull();
  });

  it('reveals the private notes as stickies in one frame per column, by their authors, once', () => {
    const doc = started();
    createObject(doc, { type: 'sticky', x: 500, y: 300, w: 200, h: 150, text: 'already here' }, { origin: server });
    const revealed = revealNotes(
      doc,
      {
        id: 's1',
        notes: [
          { text: 'Pairing helped', column: 0, createdBy: 'ana' },
          { text: 'CI was slow', column: 1, createdBy: 'ben' },
          { text: 'Fewer meetings', column: 1, createdBy: 'ana' },
        ],
        near,
      },
      { origin: server },
    );
    if (!revealed) throw new Error('not revealed');
    expect(revealed.frameIds.map((id) => getObject(doc, id)?.text)).toEqual([
      'What went well',
      'What could be better',
      'Actions',
    ]);
    const stickies = revealed.stickyIds.map((id) => getObject(doc, id));
    expect(stickies.map((s) => [s?.text, s?.createdBy, s?.parentId])).toEqual([
      ['Pairing helped', 'ana', revealed.frameIds[0]],
      ['CI was slow', 'ben', revealed.frameIds[1]],
      ['Fewer meetings', 'ana', revealed.frameIds[1]],
    ]);
    // Inside their frames, and clear of what was already on the board.
    for (const sticky of stickies) {
      const frame = getObject(doc, sticky?.parentId as string);
      if (!sticky || !frame) throw new Error('missing');
      expect(sticky.x >= frame.x && sticky.x + sticky.w <= frame.x + frame.w).toBe(true);
      expect(sticky.y >= frame.y && sticky.y + sticky.h <= frame.y + frame.h).toBe(true);
    }
    expect(getSession(doc)).toMatchObject({ step: 'group', stickyIds: revealed.stickyIds });

    const before = getObjects(doc).length;
    expect(revealNotes(doc, { id: 's1', notes: [], near }, { origin: server })).toBeNull();
    expect(getObjects(doc)).toHaveLength(before);
  });

  it('counts votes per person and object, within each person’s limit, and keeps concurrent votes', () => {
    const doc = started();
    const revealed = revealNotes(
      doc,
      {
        id: 's1',
        notes: ['a', 'b', 'c'].map((text) => ({ text, column: 0, createdBy: 'ana' })),
        near,
      },
      { origin: server },
    );
    const [a, b, c] = revealed?.stickyIds ?? [];
    if (!a || !b || !c) throw new Error('missing');
    const vote = (userId: string, objectId: string) =>
      toggleVote(doc, { userId, objectId, limit: 2 }, { origin: 'local' });
    expect(vote('ana', a)).toBe('added');
    expect(vote('ana', b)).toBe('added');
    expect(vote('ana', c)).toBe('limit');
    expect(vote('ana', b)).toBe('removed');
    expect(vote('ana', c)).toBe('added');
    expect(vote('ana', revealed?.frameIds[0] as string)).toBe('missing');

    // Two people vote for the same note at the same moment on two replicas: both votes count.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    toggleVote(other, { userId: 'ben', objectId: a, limit: 2 }, { origin: 'local' });
    toggleVote(doc, { userId: 'cleo', objectId: a, limit: 2 }, { origin: 'local' });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    for (const replica of [doc, other]) {
      const votes = getVotes(replica);
      expect(votes.counts.get(a)).toBe(3);
      expect(votes.counts.get(c)).toBe(1);
      expect([...(votes.byUser.get('ana') ?? [])].sort()).toEqual([a, c].sort());
    }

    // Ending the session clears its votes.
    setSessionStep(doc, { id: 's1', step: 'vote' }, { origin: server });
    endSession(doc, { id: 's1' }, { origin: server });
    expect(getVotes(doc).counts.size).toBe(0);
  });

  it('reads a malformed session as none, and validates the API actions', () => {
    const doc = started('brainstorm');
    expect(getSession(doc)?.kind).toBe('brainstorm');
    expect(sessionActionSchema.safeParse({ action: 'start', kind: 'retro' }).data).toEqual({
      action: 'start',
      kind: 'retro',
      voteLimit: 3,
    });
    expect(sessionActionSchema.safeParse({ action: 'step', sessionId: 's1', step: 'write' }).success).toBe(false);
    expect(sessionActionSchema.safeParse({ action: 'timer', sessionId: 's1', seconds: 99_999 }).success).toBe(false);

    (metaMap(doc).get('session') as Y.Map<unknown>).set('step', 'dance');
    expect(getSession(doc)).toBeNull();
  });
});
