import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects } from '../board/document';
import { createObject, setText } from '../board/operations';
import { getAiBatch } from './batches';
import { applyDiagramResult, type DiagramLayout, diagramOutputSchema, diagramProblems } from './diagram';
import { findFreeSpot } from './place';
import { undoAiBatch } from './undo';

const valid = {
  nodes: [
    { id: 'client', label: 'Browser', kind: 'client' },
    { id: 'api', label: 'API service', kind: 'service' },
    { id: 'db', label: 'URL database', kind: 'database' },
  ],
  edges: [
    { from: 'client', to: 'api', label: 'HTTPS' },
    { from: 'api', to: 'db', label: '' },
  ],
  groups: [{ label: 'Backend', nodes: ['api', 'db'] }],
};

describe('diagram validation (section 6 (b), section 8)', () => {
  it('accepts a consistent diagram', () => {
    expect(diagramOutputSchema.safeParse(valid).success).toBe(true);
    expect(diagramProblems(valid)).toEqual([]);
  });

  it('rejects dangling edges, duplicate ids, self-loops and bad groups, saying what is wrong', () => {
    const broken = {
      nodes: [...valid.nodes, { id: 'api', label: 'Again', kind: 'service' as const }],
      edges: [
        { from: 'client', to: 'cache', label: '' },
        { from: 'db', to: 'db', label: '' },
      ],
      groups: [
        { label: 'Backend', nodes: ['api', 'ghost'] },
        { label: 'Data', nodes: ['api'] },
      ],
    };
    expect(diagramProblems(broken)).toEqual([
      'node id "api" is used twice; every node needs its own id',
      'edge 1 points to "cache", which is not a node id (dangling edge)',
      'edge 2 connects "db" to itself',
      'group "Backend" lists "ghost", which is not a node id',
      'node "api" is in two groups ("Backend" and "Data"); put it in one',
    ]);
    const parsed = diagramOutputSchema.safeParse(broken);
    expect(parsed.success).toBe(false); // so the model's one retry is told exactly this
  });

  it('rejects coordinates or ids of its own choosing (the server makes those) and unknown kinds', () => {
    expect(diagramOutputSchema.safeParse({ ...valid, nodes: [{ ...valid.nodes[0], x: 10 }] }).success).toBe(false);
    expect(
      diagramOutputSchema.safeParse({ ...valid, nodes: [{ id: 'a', label: 'A', kind: 'spaceship' }], edges: [] })
        .success,
    ).toBe(false);
  });
});

describe('free space near the view (section 6 (b))', () => {
  const view = { x: 0, y: 0, w: 1000, h: 800 };

  it('centres the block in the view when that area is empty', () => {
    expect(findFreeSpot([], { w: 400, h: 200 }, view)).toEqual({ x: 300, y: 300 });
  });

  it('moves to the nearest free spot when the centre is taken, never overlapping anything', () => {
    const occupied = [{ x: 200, y: 200, w: 600, h: 400 }];
    const spot = findFreeSpot(occupied, { w: 400, h: 200 }, view, 40);
    const box = { ...spot, w: 400, h: 200 };
    const [taken] = occupied as [{ x: number; y: number; w: number; h: number }];
    const overlap =
      box.x < taken.x + taken.w + 40 &&
      taken.x - 40 < box.x + box.w &&
      box.y < taken.y + taken.h + 40 &&
      taken.y - 40 < box.y + box.h;
    expect(overlap).toBe(false);
    expect(Math.hypot(spot.x - 300, spot.y - 300)).toBeLessThan(700); // still near the view
    expect(findFreeSpot(occupied, { w: 400, h: 200 }, view, 40)).toEqual(spot); // deterministic
  });
});

const layout: DiagramLayout = {
  width: 900,
  height: 300,
  groups: [{ key: 'Backend', label: 'Backend', x: 300, y: 0, w: 600, h: 300 }],
  nodes: [
    { key: 'client', label: 'Browser', kind: 'client', group: null, x: 0, y: 100, w: 170, h: 80 },
    { key: 'api', label: 'API service', kind: 'service', group: 'Backend', x: 340, y: 100, w: 180, h: 80 },
    { key: 'db', label: 'URL database', kind: 'database', group: 'Backend', x: 640, y: 100, w: 180, h: 90 },
  ],
  edges: [
    { from: 'client', to: 'api', label: 'HTTPS' },
    { from: 'api', to: 'db', label: '' },
  ],
};

describe('applyDiagramResult', () => {
  const request = { batchId: 'job', layout, requestedBy: 'u', requestedByName: 'Ana', provider: 'demo' as const };

  it('creates frames, shapes and bound connectors in one transaction, in free space near the view', () => {
    const doc = new Y.Doc();
    createObject(doc, { type: 'rect', x: 0, y: 0, w: 2000, h: 1500, text: 'busy area' }, { origin: 'setup' });
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    const result = applyDiagramResult(doc, { ...request, near: { x: 0, y: 0, w: 1200, h: 800 } }, { origin: 'ai' });
    expect(transactions).toBe(1);
    expect(result).toMatchObject({ nodes: 3, edges: 2, groups: 1 });

    const frame = getObject(doc, 'job-g1');
    expect(frame).toMatchObject({ type: 'frame', text: 'Backend' });
    expect(getObject(doc, 'job-n1')).toMatchObject({
      type: 'ellipse',
      text: 'Browser',
      color: 'green',
      parentId: null,
    });
    expect(getObject(doc, 'job-n2')).toMatchObject({ type: 'rect', text: 'API service', parentId: 'job-g1' });
    expect(getObject(doc, 'job-n3')).toMatchObject({ type: 'ellipse', text: 'URL database', parentId: 'job-g1' });
    expect(getObject(doc, 'job-e1')).toMatchObject({ type: 'connector', from: 'job-n1', to: 'job-n2', text: 'HTTPS' });
    expect(getObject(doc, 'job-e2')).toMatchObject({ type: 'connector', from: 'job-n2', to: 'job-n3' });

    // Nothing overlaps what was already there.
    for (const object of getObjects(doc).filter((o) => o.id.startsWith('job-') && o.type !== 'connector')) {
      expect(object.x >= 2000 || object.y >= 1500 || object.x + object.w <= 0 || object.y + object.h <= 0).toBe(true);
    }
    expect(getAiBatch(doc, 'job')).toMatchObject({ kind: 'diagram', created: result?.created, changes: [] });
    expect(applyDiagramResult(doc, { ...request, near: { x: 0, y: 0, w: 1200, h: 800 } }, { origin: 'ai' })).toBeNull();
  });

  it('can be undone for everyone, keeping a box whose label someone edited', () => {
    const doc = new Y.Doc();
    applyDiagramResult(doc, { ...request, near: { x: 0, y: 0, w: 1200, h: 800 } }, { origin: 'ai' });
    setText(doc, 'job-n2', 'Main API service', { origin: 'someone' });
    expect(undoAiBatch(doc, 'job', { origin: 'u', by: null })).toEqual({ restored: 0, objects: 5, kept: 1 });
    expect(getObjects(doc).map((o) => o.text)).toEqual(['Main API service']);
  });
});
