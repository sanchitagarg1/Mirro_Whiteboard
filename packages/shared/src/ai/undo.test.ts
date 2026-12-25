import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects } from '../board/document';
import { createObject, deleteObject, setText, updateObject } from '../board/operations';
import { getAiBatch } from './batches';
import { applyClusterResult } from './cluster';
import { describeKept, redoAiBatch, undoAiBatch } from './undo';

const ai = { origin: { source: 'ai', batchId: 'job' } };
const undoBy = (name: string) => ({ origin: { source: 'ai-undo', name }, by: { id: name, name } });

/** Six stickies, clustered by the AI into "Speed" (s0-s2) and "Other" (s3-s5). */
function clustered() {
  const doc = new Y.Doc();
  const ids = [0, 1, 2, 3, 4, 5].map((i) =>
    createObject(doc, { type: 'sticky', x: i * 200, y: 0, w: 160, h: 160, text: `note ${i}` }, { origin: 'setup' }),
  );
  const before = new Map(getObjects(doc).map((o) => [o.id, o]));
  applyClusterResult(
    doc,
    {
      batchId: 'job',
      themes: [
        { label: 'Speed', reason: 'r', stickyIds: ids.slice(0, 3) },
        { label: 'Other', reason: 'r', stickyIds: ids.slice(3) },
      ],
      requestedBy: 'ana',
      requestedByName: 'Ana',
      provider: 'demo',
    },
    ai,
  );
  return { doc, ids, before };
}

const positions = (doc: Y.Doc) =>
  getObjects(doc)
    .map((o) => ({ id: o.id, type: o.type, x: o.x, y: o.y, parentId: o.parentId, text: o.text }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

describe('undo AI change (section 6: for everyone, human work protected)', () => {
  it('puts every sticky back, removes the frames, and marks the batch undone, in one transaction', () => {
    const { doc, ids, before } = clustered();
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    const report = undoAiBatch(doc, 'job', undoBy('Cy'));
    expect(transactions).toBe(1);
    expect(report).toEqual({ restored: 18, objects: 2, kept: 0 }); // x, y and parentId of six stickies
    for (const id of ids) {
      const now = getObject(doc, id);
      expect({ x: now?.x, y: now?.y, parentId: now?.parentId }).toEqual({
        x: before.get(id)?.x,
        y: before.get(id)?.y,
        parentId: null,
      });
    }
    expect(getObjects(doc).filter((o) => o.type === 'frame')).toHaveLength(0);
    expect(getAiBatch(doc, 'job')).toMatchObject({ status: 'undone', undoneByName: 'Cy' });
    expect(undoAiBatch(doc, 'job', undoBy('Cy'))).toBeNull(); // already undone
  });

  it('keeps what people changed after the AI: a moved sticky stays, an edited frame stays, edited text survives', () => {
    const { doc, ids, before } = clustered();
    const [moved, typedIn] = ids as [string, string];
    // B moves one sticky inside its frame, and types into another; someone renames the "Other" frame.
    const movedTo = (getObject(doc, moved)?.x ?? 0) + 15;
    updateObject(doc, moved, { x: movedTo }, { origin: 'bea' });
    setText(doc, typedIn, 'note 1 (edited by Bea)', { origin: 'bea' });
    setText(doc, 'job-f2', 'Other ideas', { origin: 'bea' });

    const report = undoAiBatch(doc, 'job', undoBy('Cy'));
    expect(report).toEqual({ restored: 17, objects: 1, kept: 2 }); // the moved sticky's x, and the renamed frame
    expect(describeKept(report ?? { restored: 0, objects: 0, kept: 0 })).toBe(
      '2 items kept because people edited them.',
    );

    const now = (id: string) => getObject(doc, id);
    expect(now(moved)?.x).toBe(movedTo); // Bea's move wins
    expect(now(moved)?.parentId).toBeNull(); // its frame is gone, so it stands free where Bea put it
    expect(now(typedIn)?.text).toBe('note 1 (edited by Bea)'); // text was never the AI's: it survives
    expect(now(typedIn)?.x).toBe(before.get(typedIn)?.x); // and its position goes back
    expect(now('job-f1')).toBeUndefined();
    expect(now('job-f2')?.text).toBe('Other ideas'); // edited since, so kept
    for (const id of ids.slice(3)) expect(now(id)?.parentId).toBeNull(); // emptied: its notes went back
  });

  it('never removes what people added to an AI frame, and skips stickies deleted meanwhile', () => {
    const { doc, ids } = clustered();
    const frame = getObject(doc, 'job-f1');
    const added = createObject(
      doc,
      {
        type: 'sticky',
        x: (frame?.x ?? 0) + 50,
        y: (frame?.y ?? 0) + 50,
        w: 100,
        h: 100,
        text: 'mine',
        parentId: 'job-f1',
      },
      { origin: 'bea' },
    );
    deleteObject(doc, ids[4] as string, { origin: 'bea' });
    const report = undoAiBatch(doc, 'job', undoBy('Cy'));
    expect(report?.objects).toBe(2);
    expect(getObject(doc, added)).toMatchObject({ text: 'mine', parentId: null }); // stays, freed from the frame
    expect(getObject(doc, ids[4] as string)).toBeUndefined(); // still deleted
  });

  it('Redo puts the AI result back, with the same frame ids, without overwriting later human edits', () => {
    const { doc, ids } = clustered();
    const applied = positions(doc);
    undoAiBatch(doc, 'job', undoBy('Cy'));
    // After the undo, Bea moves one sticky again.
    updateObject(doc, ids[0] as string, { y: 999 }, { origin: 'bea' });

    const report = redoAiBatch(doc, 'job', undoBy('Cy'));
    expect(report).toEqual({ restored: 17, objects: 2, kept: 1 });
    expect(getAiBatch(doc, 'job')).toMatchObject({ status: 'applied', undoneBy: null, removed: [] });
    const now = positions(doc);
    expect(now.filter((o) => o.id !== ids[0])).toEqual(applied.filter((o) => o.id !== ids[0]));
    expect(getObject(doc, ids[0] as string)?.y).toBe(999); // Bea's later move kept
    expect(redoAiBatch(doc, 'job', undoBy('Cy'))).toBeNull(); // not undone
  });

  it('section 6 test: A clusters, B edits a sticky, C undoes; replicas converge and B keeps the edit', () => {
    const a = clustered().doc;
    const b = new Y.Doc();
    const c = new Y.Doc();
    const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
    sync(a, b);
    sync(a, c);
    const target = getObjects(b).find((o) => o.type === 'sticky' && o.text === 'note 2');
    if (!target) throw new Error('no sticky');

    // B edits while C undoes, concurrently (neither has seen the other's change yet).
    setText(b, target.id, 'note 2, rewritten by B', { origin: 'b' });
    updateObject(b, target.id, { color: 'pink' }, { origin: 'b' });
    undoAiBatch(c, 'job', undoBy('C'));

    for (const [from, to] of [
      [b, a],
      [c, a],
      [a, b],
      [a, c],
    ] as const)
      sync(from, to);
    expect(positions(b)).toEqual(positions(a));
    expect(positions(c)).toEqual(positions(a));
    expect(getObject(a, target.id)).toMatchObject({ text: 'note 2, rewritten by B', color: 'pink', parentId: null });
    expect(getObjects(a).some((o) => o.type === 'frame')).toBe(false);
  });
});
