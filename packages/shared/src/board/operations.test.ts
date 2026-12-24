import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects, getSchemaVersion, SCHEMA_VERSION } from './document';
import {
  bringToFront,
  createObject,
  deleteObject,
  deleteObjects,
  initBoard,
  moveObjects,
  OperationError,
  sendToBack,
  setText,
  updateObject,
} from './operations';
import { LOCAL, sticky, syncAll, twoReplicas } from './test-helpers';

const ctx = { origin: LOCAL };

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof OperationError) return error.code;
    throw error;
  }
  return undefined;
}

describe('creating and reading', () => {
  it('creates an object with every field and returns a fresh id', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, sticky({ x: 10, y: 20, text: 'hello', color: 'yellow' }), { ...ctx, createdBy: 'u1' });
    expect(id).toMatch(/^[0-9A-Za-z]{21}$/);
    expect(getObject(doc, id)).toMatchObject({
      id,
      type: 'sticky',
      x: 10,
      y: 20,
      w: 100,
      h: 100,
      text: 'hello',
      color: 'yellow',
      parentId: null,
      from: null,
      to: null,
      createdBy: 'u1',
      locked: false,
    });
  });

  it('stacks each new object on top', () => {
    const doc = new Y.Doc();
    const ids = [1, 2, 3].map(() => createObject(doc, sticky(), ctx));
    expect(getObjects(doc).map((object) => object.id)).toEqual(ids);
  });

  it('runs each operation as one transaction carrying the given origin', () => {
    const doc = new Y.Doc();
    const origins: unknown[] = [];
    doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
    const origin = { user: 'u1' };
    const id = createObject(doc, sticky(), { origin });
    updateObject(doc, id, { x: 5, text: 'x', color: 'blue' }, { origin });
    expect(origins).toEqual([origin, origin]);
  });

  it('marks a new board with the schema version, once', () => {
    const doc = new Y.Doc();
    initBoard(doc, ctx);
    initBoard(doc, ctx);
    expect(getSchemaVersion(doc)).toBe(SCHEMA_VERSION);
  });

  it('reads malformed values written by a modified client as safe defaults', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, sticky(), ctx);
    const raw = doc.getMap<Y.Map<unknown>>('objects').get(id) as Y.Map<unknown>;
    raw.set('x', 'not a number');
    raw.set('y', Number.POSITIVE_INFINITY);
    raw.set('text', 42);
    expect(getObject(doc, id)).toMatchObject({ x: 0, y: 0, text: '' });
    raw.set('type', 'hexagon');
    expect(getObject(doc, id)).toBeUndefined();
  });
});

describe('updating', () => {
  it('changes only the fields sent', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, sticky({ x: 1, y: 2, text: 'keep', color: 'yellow' }), ctx);
    expect(updateObject(doc, id, { x: 50 }, ctx)).toMatchObject({ x: 50, y: 2, text: 'keep', color: 'yellow' });
  });

  it('reports not_found for a missing object, including one deleted meanwhile', () => {
    const doc = new Y.Doc();
    expect(errorCode(() => updateObject(doc, 'nope', { x: 1 }, ctx))).toBe('not_found');
    const id = createObject(doc, sticky(), ctx);
    deleteObject(doc, id, ctx);
    expect(errorCode(() => updateObject(doc, id, { x: 1 }, ctx))).toBe('not_found');
  });

  it('rejects a negative size on shapes but allows it on connectors (a line pointing up or left)', () => {
    const doc = new Y.Doc();
    const shape = createObject(doc, sticky(), ctx);
    expect(errorCode(() => updateObject(doc, shape, { w: -5 }, ctx))).toBe('invalid_value');
    const line = createObject(doc, { type: 'connector', x: 0, y: 0, w: 10, h: 10, text: '' }, ctx);
    expect(updateObject(doc, line, { w: -40, h: -30 }, ctx)).toMatchObject({ w: -40, h: -30 });
    expect(errorCode(() => updateObject(doc, line, { type: 'rect' }, ctx))).toBe('invalid_value');
  });

  it('edits text with a minimal change, keeping emoji intact', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, sticky({ text: 'plan 😀 now' }), ctx);
    expect(setText(doc, id, 'plan 😃 now', ctx).text).toBe('plan 😃 now');
    expect(setText(doc, id, '', ctx).text).toBe('');
  });
});

describe('frames and parents', () => {
  it('moving a frame moves everything inside it, nested frames too, in one transaction', () => {
    const doc = new Y.Doc();
    const outer = createObject(doc, { type: 'frame', x: 0, y: 0, w: 500, h: 500, text: '' }, ctx);
    const inner = createObject(doc, { type: 'frame', x: 10, y: 10, w: 200, h: 200, text: '', parentId: outer }, ctx);
    const note = createObject(doc, sticky({ x: 20, y: 20, parentId: inner }), ctx);
    const outside = createObject(doc, sticky({ x: 900, y: 900 }), ctx);
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);

    updateObject(doc, outer, { x: 100, y: 50 }, ctx);
    expect(transactions).toBe(1);
    expect(getObject(doc, inner)).toMatchObject({ x: 110, y: 60 });
    expect(getObject(doc, note)).toMatchObject({ x: 120, y: 70 });
    expect(getObject(doc, outside)).toMatchObject({ x: 900, y: 900 });

    moveObjects(doc, [outer, note], 1, 1, ctx); // note is inside outer: it must move once, not twice
    expect(getObject(doc, note)).toMatchObject({ x: 121, y: 71 });
  });

  it('rejects parents that are missing, not frames, the object itself, or inside it', () => {
    const doc = new Y.Doc();
    const frame = createObject(doc, { type: 'frame', x: 0, y: 0, w: 100, h: 100, text: '' }, ctx);
    const child = createObject(doc, { type: 'frame', x: 0, y: 0, w: 50, h: 50, text: '', parentId: frame }, ctx);
    const note = createObject(doc, sticky(), ctx);
    expect(errorCode(() => updateObject(doc, note, { parentId: 'missing' }, ctx))).toBe('invalid_reference');
    expect(errorCode(() => updateObject(doc, frame, { parentId: note }, ctx))).toBe('invalid_reference');
    expect(errorCode(() => updateObject(doc, frame, { parentId: frame }, ctx))).toBe('invalid_reference');
    expect(errorCode(() => updateObject(doc, frame, { parentId: child }, ctx))).toBe('invalid_reference');
  });

  it('survives a cycle created by two people at once (each change was valid on its own replica)', () => {
    const [a, b] = twoReplicas((doc) => {
      createObject(doc, { type: 'frame', x: 0, y: 0, w: 100, h: 100, text: '' }, { ...ctx, id: 'f1' });
      createObject(doc, { type: 'frame', x: 0, y: 0, w: 100, h: 100, text: '' }, { ...ctx, id: 'f2' });
    });
    updateObject(a, 'f1', { parentId: 'f2' }, ctx);
    updateObject(b, 'f2', { parentId: 'f1' }, ctx);
    syncAll(a, b);
    moveObjects(a, ['f1'], 10, 0, ctx); // must terminate and move each frame once
    expect(getObject(a, 'f1')?.x).toBe(10);
    expect(getObject(a, 'f2')?.x).toBe(10);
  });

  it('deleting a frame keeps what was inside, moved up to the next frame', () => {
    const doc = new Y.Doc();
    const outer = createObject(doc, { type: 'frame', x: 0, y: 0, w: 500, h: 500, text: '' }, ctx);
    const inner = createObject(doc, { type: 'frame', x: 0, y: 0, w: 100, h: 100, text: '', parentId: outer }, ctx);
    const note = createObject(doc, sticky({ parentId: inner }), ctx);
    deleteObject(doc, inner, ctx);
    expect(getObject(doc, note)?.parentId).toBe(outer);
    deleteObject(doc, outer, ctx);
    expect(getObject(doc, note)?.parentId).toBeNull();
  });
});

describe('connectors', () => {
  it('attach to objects by id and keep the last known point when an end is deleted', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, sticky({ x: 0, y: 0, w: 100, h: 100 }), ctx);
    const b = createObject(doc, sticky({ x: 300, y: 0, w: 100, h: 100 }), ctx);
    const line = createObject(doc, { type: 'connector', x: 0, y: 0, w: 1, h: 1, text: '', from: a, to: b }, ctx);
    deleteObject(doc, b, ctx);
    // start still follows a (centre 50,50 is stored as the fallback); the end is b's last centre (350,50)
    expect(getObject(doc, line)).toMatchObject({ from: a, to: null, x: 50, y: 50, w: 300, h: 0 });
  });

  it('reject endpoints that are missing, the connector itself, or another connector, and from/to on shapes', () => {
    const doc = new Y.Doc();
    const line = createObject(doc, { type: 'connector', x: 0, y: 0, w: 10, h: 10, text: '' }, ctx);
    const note = createObject(doc, sticky(), ctx);
    expect(errorCode(() => updateObject(doc, line, { from: 'missing' }, ctx))).toBe('invalid_reference');
    expect(errorCode(() => updateObject(doc, line, { from: line }, ctx))).toBe('invalid_reference');
    const other = createObject(doc, { type: 'connector', x: 0, y: 0, w: 10, h: 10, text: '' }, ctx);
    expect(errorCode(() => updateObject(doc, line, { to: other }, ctx))).toBe('invalid_reference');
    expect(errorCode(() => updateObject(doc, note, { from: line }, ctx))).toBe('invalid_value');
  });
});

describe('stacking', () => {
  it('brings objects to the front and sends them to the back, keeping their relative order', () => {
    const doc = new Y.Doc();
    const [a, b, c, d] = [1, 2, 3, 4].map(() => createObject(doc, sticky(), ctx)) as [string, string, string, string];
    bringToFront(doc, [a, b], ctx);
    expect(getObjects(doc).map((o) => o.id)).toEqual([c, d, a, b]);
    sendToBack(doc, [b, d], ctx);
    expect(getObjects(doc).map((o) => o.id)).toEqual([d, b, c, a]);
  });
});

describe('concurrent edits (section 4 conflict rules)', () => {
  const setup = (doc: Y.Doc) => {
    createObject(doc, sticky({ x: 0, y: 0, text: 'abc', color: 'yellow' }), { ...ctx, id: 'n1' });
  };

  it('different fields merge independently', () => {
    const [a, b] = twoReplicas(setup);
    updateObject(a, 'n1', { x: 100 }, ctx);
    updateObject(b, 'n1', { color: 'blue' }, ctx);
    syncAll(a, b);
    expect(getObject(a, 'n1')).toMatchObject({ x: 100, color: 'blue' });
    expect(getObject(b, 'n1')).toEqual(getObject(a, 'n1'));
  });

  it('the same field resolves to one value, identical on every replica', () => {
    const [a, b] = twoReplicas(setup);
    updateObject(a, 'n1', { x: 100 }, ctx);
    updateObject(b, 'n1', { x: 200 }, ctx);
    syncAll(a, b);
    expect([100, 200]).toContain(getObject(a, 'n1')?.x);
    expect(getObject(b, 'n1')?.x).toBe(getObject(a, 'n1')?.x);
  });

  it('text merges by character', () => {
    const [a, b] = twoReplicas(setup);
    setText(a, 'n1', 'Xabc', ctx);
    setText(b, 'n1', 'abcY', ctx);
    syncAll(a, b);
    expect(getObject(a, 'n1')?.text).toBe('XabcY');
    expect(getObject(b, 'n1')?.text).toBe('XabcY');
  });

  it('delete beats a concurrent edit of the same object', () => {
    const [a, b] = twoReplicas(setup);
    deleteObject(a, 'n1', ctx);
    updateObject(b, 'n1', { x: 999, text: 'edited' }, ctx);
    syncAll(a, b);
    expect(getObject(a, 'n1')).toBeUndefined();
    expect(getObject(b, 'n1')).toBeUndefined();
  });

  it('two objects created at the same moment get distinct z values and the same order everywhere', () => {
    const [a, b] = twoReplicas(setup);
    const fromA = createObject(a, sticky(), ctx);
    const fromB = createObject(b, sticky(), ctx);
    syncAll(a, b);
    const zA = getObject(a, fromA)?.z;
    const zB = getObject(a, fromB)?.z;
    expect(zA).not.toBe(zB);
    expect(getObjects(a).map((o) => o.id)).toEqual(getObjects(b).map((o) => o.id));
  });

  it('deleteObjects counts only objects that existed', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, sticky(), ctx);
    expect(deleteObjects(doc, [id, 'missing', id], ctx)).toBe(1);
  });
});
