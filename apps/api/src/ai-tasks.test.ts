import { createObject, revealNotes, startSession, toggleVote } from '@mirro/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { aiContext } from './ai-tasks';

describe('what the AI reads', () => {
  it('a summary sees the votes a guided session gave each note, and nothing for notes without votes', () => {
    const doc = new Y.Doc();
    const server = { origin: 'server' };
    startSession(
      doc,
      { id: 's', kind: 'brainstorm', voteLimit: 3, startedBy: 'a', startedByName: 'A', now: 0 },
      server,
    );
    const revealed = revealNotes(
      doc,
      {
        id: 's',
        notes: ['Dark mode', 'Faster search'].map((text) => ({ text, column: 0, createdBy: 'a' })),
        near: { x: 0, y: 0, w: 1000, h: 800 },
      },
      server,
    );
    const [dark, search] = revealed?.stickyIds ?? [];
    if (!dark || !search) throw new Error('not revealed');
    const loose = createObject(doc, { type: 'text', x: 0, y: 900, w: 200, h: 40, text: 'Unrelated' }, server);
    for (const userId of ['a', 'b']) toggleVote(doc, { userId, objectId: dark, limit: 3 }, { origin: 'local' });

    const context = aiContext(
      'summary',
      { objectIds: [dark, search, loose], viewport: { x: 0, y: 0, w: 1, h: 1 } },
      doc,
    );
    expect(context).toEqual({
      objects: [
        { alias: 'o1', type: 'sticky', text: 'Dark mode', frame: 'Ideas', votes: 2 },
        { alias: 'o2', type: 'sticky', text: 'Faster search', frame: 'Ideas' },
        { alias: 'o3', type: 'text', text: 'Unrelated' },
      ],
    });
  });
});
