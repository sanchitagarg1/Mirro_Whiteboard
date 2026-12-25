import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects } from '../board/document';
import { createObject, deleteObject } from '../board/operations';
import { getAiBatch } from './batches';
import { applyClusterResult, normalizeThemes } from './cluster';

const ids = ['a', 'b', 'c', 'd', 'e'];

describe('normalizeThemes (section 6: every sticky exactly once, leftovers to Other)', () => {
  it('drops unknown and repeated aliases, removes empty themes, merges repeated labels, and adds Other', () => {
    const themes = normalizeThemes(
      {
        themes: [
          { label: 'Speed', reason: 'fast', aliases: ['s1', 'S2', 's1', 's99'] },
          { label: 'Empty', reason: 'none left', aliases: ['s2'] },
          { label: 'speed', reason: 'again', aliases: ['s3'] },
        ],
      },
      ids,
    );
    expect(themes).toEqual([
      { label: 'Speed', reason: 'fast', stickyIds: ['a', 'b', 'c'] },
      { label: 'Other', reason: 'Not matched to a theme.', stickyIds: ['d', 'e'] },
    ]);
    const all = themes.flatMap((theme) => theme.stickyIds);
    expect(all.sort()).toEqual([...ids].sort()); // a complete partition
  });

  it('puts everything in Other when the model returns nothing usable', () => {
    expect(normalizeThemes({ themes: [] }, ids)).toEqual([
      { label: 'Other', reason: 'Not matched to a theme.', stickyIds: ids },
    ]);
  });
});

describe('applyClusterResult', () => {
  const ctx = { origin: 'ai' };
  const board = () => {
    const doc = new Y.Doc();
    const stickies = ids.map((_, i) =>
      createObject(doc, { type: 'sticky', x: i * 200, y: 0, w: 160, h: 160, text: `n${i}` }, { origin: 'setup' }),
    );
    createObject(doc, { type: 'rect', x: 0, y: 500, w: 300, h: 100, text: 'already here' }, { origin: 'setup' });
    return { doc, stickies };
  };

  it('makes a labelled frame per theme in free space, moves the stickies inside, and records the batch, in one transaction', () => {
    const { doc, stickies } = board();
    const themes = [
      { label: 'Speed', reason: 'r', stickyIds: stickies.slice(0, 3) },
      { label: 'Other', reason: 'r', stickyIds: stickies.slice(3) },
    ];
    const before = getObjects(doc);
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    const result = applyClusterResult(
      doc,
      { batchId: 'job1', themes, requestedBy: 'u1', requestedByName: 'Ana', provider: 'demo' },
      ctx,
    );
    expect(transactions).toBe(1);
    expect(result).toEqual({ frames: ['job1-f1', 'job1-f2'], moved: 5, skipped: 0 });

    const rightmost = Math.max(...before.map((o) => o.x + o.w));
    for (const [frameId, members] of [
      ['job1-f1', stickies.slice(0, 3)],
      ['job1-f2', stickies.slice(3)],
    ] as const) {
      const frame = getObject(doc, frameId);
      expect(frame?.type).toBe('frame');
      expect(frame?.x).toBeGreaterThan(rightmost); // free space: nothing overlaps
      for (const id of members) {
        const sticky = getObject(doc, id);
        expect(sticky?.parentId).toBe(frameId);
        expect(sticky?.x).toBeGreaterThanOrEqual(frame?.x ?? 0);
        expect((sticky?.x ?? 0) + (sticky?.w ?? 0)).toBeLessThanOrEqual((frame?.x ?? 0) + (frame?.w ?? 0));
        expect((sticky?.y ?? 0) + (sticky?.h ?? 0)).toBeLessThanOrEqual((frame?.y ?? 0) + (frame?.h ?? 0));
      }
    }
    expect(getObject(doc, 'job1-f1')?.text).toBe('Speed');

    const batch = getAiBatch(doc, 'job1');
    expect(batch).toMatchObject({ kind: 'cluster', status: 'applied', requestedByName: 'Ana', provider: 'demo' });
    expect(batch?.created).toEqual(['job1-f1', 'job1-f2']);
    const first = before.find((o) => o.id === stickies[0]);
    expect(batch?.changes).toContainEqual({
      id: stickies[0],
      field: 'x',
      before: first?.x,
      after: getObject(doc, stickies[0] as string)?.x,
    });
    expect(batch?.changes).toContainEqual({ id: stickies[0], field: 'parentId', before: null, after: 'job1-f1' });
  });

  it('applies a batch id once only, and skips stickies deleted meanwhile', () => {
    const { doc, stickies } = board();
    deleteObject(doc, stickies[0] as string, { origin: 'someone' });
    const themes = [{ label: 'All', reason: 'r', stickyIds: stickies }];
    const first = applyClusterResult(
      doc,
      { batchId: 'job2', themes, requestedBy: null, requestedByName: null, provider: 'demo' },
      ctx,
    );
    expect(first).toMatchObject({ moved: 4, skipped: 1 });
    const state = Y.encodeStateAsUpdate(doc);
    expect(
      applyClusterResult(
        doc,
        { batchId: 'job2', themes, requestedBy: null, requestedByName: null, provider: 'demo' },
        ctx,
      ),
    ).toBeNull();
    expect(Y.encodeStateAsUpdate(doc)).toEqual(state); // nothing changed the second time
  });
});
