import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { diffBoards } from './diff';
import { getObjects } from './document';
import { bringToFront, createObject, deleteObject, moveObjects, setText, updateObject } from './operations';

const server = { origin: 'server' };

describe('what changed between two states of a board', () => {
  it('reports added, removed and changed objects with what changed, in reading order', () => {
    const doc = new Y.Doc();
    const frame = createObject(doc, { type: 'frame', x: 0, y: 0, w: 600, h: 400, text: 'Ideas' }, server);
    const inside = createObject(
      doc,
      { type: 'sticky', x: 40, y: 60, w: 200, h: 150, text: 'In the frame', parentId: frame },
      server,
    );
    const note = createObject(doc, { type: 'sticky', x: 800, y: 0, w: 200, h: 150, text: 'Draft' }, server);
    const gone = createObject(doc, { type: 'rect', x: 800, y: 400, w: 100, h: 100, text: 'Old box' }, server);
    const still = createObject(doc, { type: 'text', x: 0, y: 600, w: 300, h: 40, text: 'Unchanged' }, server);
    const before = getObjects(doc);

    moveObjects(doc, [frame], 100, 0, server); // the frame and its child move together
    setText(doc, note, 'Final wording', server);
    updateObject(doc, note, { color: 'blue', w: 260 }, server);
    deleteObject(doc, gone, server);
    bringToFront(doc, [still], server); // stacking order only: not reported
    const later = createObject(doc, { type: 'sticky', x: 0, y: 900, w: 200, h: 150, text: 'New idea' }, server);
    const first = createObject(doc, { type: 'sticky', x: 0, y: -300, w: 200, h: 150, text: 'Top' }, server);

    const diff = diffBoards(before, getObjects(doc));
    expect(diff.added.map((o) => o.id)).toEqual([first, later]);
    expect(diff.removed.map((o) => o.text)).toEqual(['Old box']);
    expect(diff.changed.map((c) => [c.after.id, c.changes])).toEqual([
      [frame, ['moved']],
      [note, ['text', 'resized', 'color']],
    ]);
    expect(diff.changed.some((c) => c.after.id === inside)).toBe(false);
  });

  it('a child moved on its own, or into another frame, is reported', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, { type: 'frame', x: 0, y: 0, w: 400, h: 400, text: 'A' }, server);
    const b = createObject(doc, { type: 'frame', x: 600, y: 0, w: 400, h: 400, text: 'B' }, server);
    const note = createObject(doc, { type: 'sticky', x: 20, y: 20, w: 100, h: 100, text: 'n', parentId: a }, server);
    const before = getObjects(doc);
    updateObject(doc, note, { x: 620, parentId: b }, server);
    expect(diffBoards(before, getObjects(doc)).changed.map((c) => c.changes)).toEqual([['moved', 'frame']]);
    expect(diffBoards(before, before)).toEqual({ added: [], removed: [], changed: [] });
  });
});
