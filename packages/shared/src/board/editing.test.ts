import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { copyObjects, isClipboardPayload, pasteObjects } from './clipboard';
import type { DisplayItem } from './display-list';
import { getObject, getObjects } from './document';
import { distanceToSegment, hitsItem, topmostHit } from './hit-test';
import {
  alignObjects,
  createObject,
  editText,
  moveObjects,
  resizeObject,
  setText,
  textEdit,
  updateObject,
} from './operations';
import { sticky, syncAll, twoReplicas } from './test-helpers';
import { bindTextCursor } from './text-cursor';
import { asOneUndoStep, createUndoManager } from './undo';

describe('resizeObject', () => {
  it('changes only the box; resizing a frame from its left edge leaves its contents in place', () => {
    const doc = new Y.Doc();
    const ctx = { origin: 'me' };
    const frame = createObject(doc, { type: 'frame', x: 0, y: 0, w: 400, h: 300, text: '' }, ctx);
    const inside = createObject(doc, sticky({ x: 50, y: 50, parentId: frame }), ctx);
    resizeObject(doc, frame, { x: -100, y: 0, w: 500, h: 300 }, ctx);
    expect(getObject(doc, frame)).toMatchObject({ x: -100, w: 500 });
    expect(getObject(doc, inside)).toMatchObject({ x: 50, y: 50 });
  });
});

describe('undo (per user)', () => {
  it('undoes and redoes only my own changes, never another person’s', () => {
    const me = { user: 'me' };
    const [mine, theirs] = twoReplicas((doc) => {
      createObject(doc, sticky({ x: 0, text: 'shared' }), { origin: 'setup', id: 'n1' });
    });
    const undo = createUndoManager(mine, me);
    updateObject(mine, 'n1', { x: 100 }, { origin: me });
    updateObject(theirs, 'n1', { color: 'blue' }, { origin: 'them' });
    syncAll(mine, theirs);

    undo.undo();
    syncAll(mine, theirs);
    expect(getObject(theirs, 'n1')).toMatchObject({ x: 0, color: 'blue' }); // my move undone, their colour kept
    undo.redo();
    expect(getObject(mine, 'n1')).toMatchObject({ x: 100, color: 'blue' });
  });

  it('does not overwrite a field someone changed after me', () => {
    const me = { user: 'me' };
    const [mine, theirs] = twoReplicas((doc) => {
      createObject(doc, sticky({ x: 0 }), { origin: 'setup', id: 'n1' });
    });
    const undo = createUndoManager(mine, me);
    updateObject(mine, 'n1', { x: 100 }, { origin: me });
    syncAll(mine, theirs);
    updateObject(theirs, 'n1', { x: 999 }, { origin: 'them' });
    syncAll(mine, theirs);
    undo.undo();
    expect(getObject(mine, 'n1')?.x).toBe(999);
  });

  it('a drag of many small moves is one undo step, separate from what came before', () => {
    const doc = new Y.Doc();
    const me = { user: 'me' };
    const undo = createUndoManager(doc, me);
    const id = createObject(doc, sticky({ x: 0 }), { origin: me });
    asOneUndoStep(undo, () => {
      for (let step = 0; step < 20; step++) moveObjects(doc, [id], 5, 0, { origin: me });
    });
    expect(getObject(doc, id)?.x).toBe(100);
    undo.undo();
    expect(getObject(doc, id)?.x).toBe(0); // the whole drag, at once
    expect(getObject(doc, id)).toBeDefined(); // the creation is a separate step
    undo.undo();
    expect(getObject(doc, id)).toBeUndefined();
  });
});

describe('copy and paste', () => {
  const ctx = { origin: 'me' };

  it('copies a frame with its contents and remaps parent and connector ends to the new copies', () => {
    const doc = new Y.Doc();
    const frame = createObject(doc, { type: 'frame', x: 0, y: 0, w: 400, h: 300, text: 'F' }, ctx);
    const a = createObject(doc, sticky({ x: 10, y: 10, text: 'a', parentId: frame }), ctx);
    const b = createObject(doc, sticky({ x: 200, y: 10, text: 'b', parentId: frame }), ctx);
    createObject(doc, { type: 'connector', x: 0, y: 0, w: 1, h: 1, text: '', from: a, to: b }, ctx);

    const payload = JSON.parse(JSON.stringify(copyObjects(doc, [frame]))); // through text, like the clipboard
    expect(isClipboardPayload(payload)).toBe(true);
    expect(payload.objects).toHaveLength(3); // frame + a + b (the connector has no parent, so it was not selected)

    const pasted = pasteObjects(doc, payload, { ...ctx, offset: { x: 50, y: 50 } });
    expect(pasted).toHaveLength(3);
    const [newFrame, newA] = pasted.map((id) => getObject(doc, id));
    expect(newFrame).toMatchObject({ type: 'frame', x: 50, y: 50, text: 'F' });
    expect(newA).toMatchObject({ x: 60, y: 60, parentId: newFrame?.id });
  });

  it('keeps references to objects outside the copy that exist here, and drops ones that do not', () => {
    const doc = new Y.Doc();
    const outside = createObject(doc, sticky(), ctx);
    const line = createObject(
      doc,
      { type: 'connector', x: 0, y: 0, w: 1, h: 1, text: '', from: outside, to: null },
      ctx,
    );
    const payload = copyObjects(doc, [line]);
    const [sameBoard] = pasteObjects(doc, payload, { ...ctx, offset: { x: 0, y: 0 } });
    expect(getObject(doc, sameBoard as string)?.from).toBe(outside);

    const otherBoard = new Y.Doc();
    const [elsewhere] = pasteObjects(otherBoard, payload, { ...ctx, offset: { x: 0, y: 0 } });
    expect(getObject(otherBoard, elsewhere as string)?.from).toBeNull();
  });

  it('pastes on top, in one transaction, and skips malformed entries', () => {
    const doc = new Y.Doc();
    const existing = createObject(doc, sticky(), ctx);
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    const bad = {
      mirro: 1 as const,
      objects: [{ ...copyObjects(doc, [existing]).objects[0], type: 'hexagon' } as never],
    };
    const good = copyObjects(doc, [existing]);
    pasteObjects(doc, { mirro: 1, objects: [...good.objects, ...bad.objects] }, { ...ctx, offset: { x: 10, y: 10 } });
    expect(transactions).toBe(1);
    expect(getObjects(doc).at(-1)?.id).not.toBe(existing);
    expect(getObjects(doc)).toHaveLength(2);
  });
});

describe('hit testing', () => {
  const shape = (s: 'sticky' | 'ellipse'): DisplayItem => ({
    kind: 'shape',
    id: s,
    z: 'a0.x',
    shape: s,
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    color: null,
    text: '',
    fontSize: 16,
    align: 'start',
  });
  const frame: DisplayItem = {
    kind: 'frame',
    id: 'f',
    z: 'a0.x',
    depth: 0,
    x: 0,
    y: 0,
    w: 400,
    h: 300,
    color: null,
    title: 'F',
  };
  const line: DisplayItem = {
    kind: 'connector',
    id: 'c',
    z: 'a1.x',
    from: { x: 0, y: 0 },
    to: { x: 100, y: 0 },
    color: null,
    text: '',
    fontSize: 14,
  };

  it('boxes, ellipses (not their corners), frames by border or title only, connectors near the line', () => {
    expect(hitsItem(shape('sticky'), { x: 2, y: 2 }, 0)).toBe(true);
    expect(hitsItem(shape('ellipse'), { x: 2, y: 2 }, 0)).toBe(false);
    expect(hitsItem(shape('ellipse'), { x: 50, y: 50 }, 0)).toBe(true);
    expect(hitsItem(frame, { x: 200, y: 150 }, 2)).toBe(false); // empty inside: falls through to a selection box
    expect(hitsItem(frame, { x: 1, y: 150 }, 2)).toBe(true);
    expect(hitsItem(frame, { x: 50, y: -10 }, 2)).toBe(true); // the title
    expect(hitsItem(line, { x: 50, y: 3 }, 4)).toBe(true);
    expect(hitsItem(line, { x: 50, y: 30 }, 4)).toBe(false);
    expect(distanceToSegment({ x: -10, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(10);
  });

  it('finds the topmost item', () => {
    const below = shape('sticky');
    const above = { ...shape('sticky'), id: 'above' };
    expect(topmostHit([below, above], { x: 50, y: 50 }, 0)?.id).toBe('above');
    expect(topmostHit([below, above], { x: 500, y: 500 }, 0)).toBeUndefined();
  });
});

describe('text cursor across remote edits', () => {
  it('stays on the same character when someone inserts text before it', () => {
    const [mine, theirs] = twoReplicas((doc) => {
      createObject(doc, sticky({ text: 'hello world' }), { origin: 'setup', id: 'n1' });
    });
    const cursor = bindTextCursor(mine, 'n1');
    cursor.capture(6, 11); // "world" selected
    setText(theirs, 'n1', 'oh, hello world', { origin: 'them' });
    syncAll(mine, theirs);
    expect(cursor.resolve()).toEqual({ start: 10, end: 15 }); // still "world"
    expect(getObject(mine, 'n1')?.text.slice(10, 15)).toBe('world');
  });

  it('two people typing at the same spot keep their own words together', () => {
    const [a, b] = twoReplicas((doc) => {
      createObject(doc, sticky({ text: 'x' }), { origin: 'setup', id: 'n1' });
    });
    const typist = (doc: Y.Doc, origin: string) => {
      const cursor = bindTextCursor(doc, 'n1');
      cursor.capture(1, 1); // both start right after "x"
      return (char: string) => {
        const at = cursor.resolve()?.start ?? 0;
        const text = getObject(doc, 'n1')?.text ?? '';
        setText(doc, 'n1', text.slice(0, at) + char + text.slice(at), { origin }, at + 1);
        cursor.capture(at + 1, at + 1);
      };
    };
    const typeA = typist(a, 'a');
    const typeB = typist(b, 'b');
    // Keystrokes alternate, each one synced before the next.
    for (const [type, char] of [
      [typeA, 'a'],
      [typeB, 'b'],
      [typeA, '1'],
      [typeB, '2'],
    ] as const) {
      type(char);
      syncAll(a, b);
    }
    const text = getObject(a, 'n1')?.text;
    expect(['xa1b2', 'xb2a1']).toContain(text);
    expect(getObject(b, 'n1')?.text).toBe(text);
  });
});

describe('textEdit (typing in a text editor)', () => {
  it('places an ambiguous insert or delete at the caret', () => {
    // "aa" -> "aaa" with the caret at 2: the new "a" went in at 1, not at the end.
    expect(textEdit('aa', 'aaa', 2)).toEqual({ start: 1, deleteCount: 0, insert: 'a' });
    expect(textEdit('aa', 'aaa')).toEqual({ start: 2, deleteCount: 0, insert: 'a' }); // without a caret: the end
    // Backspace in the middle of "aaa" (caret now at 1).
    expect(textEdit('aaa', 'aa', 1)).toEqual({ start: 1, deleteCount: 1, insert: '' });
    // Replacing a selection.
    expect(textEdit('hello world', 'hello there', 11)).toEqual({ start: 6, deleteCount: 5, insert: 'there' });
    expect(textEdit('same', 'same', 2)).toBeNull();
  });

  it('never splits an emoji, and a stale caret still gives the right text', () => {
    const edit = textEdit('a😃b', 'a😄b', 3);
    expect(edit).toEqual({ start: 1, deleteCount: 2, insert: '😄' });
    for (const cursor of [0, 2, 5, 99, -1]) {
      const e = textEdit('abcabc', 'abXcabc', cursor);
      if (!e) throw new Error('no edit');
      const result = 'abcabc'.slice(0, e.start) + e.insert + 'abcabc'.slice(e.start + e.deleteCount);
      expect(result).toBe('abXcabc');
    }
  });

  it('with the caret, a concurrent edit keeps its place relative to what I typed', () => {
    const [mine, theirs] = twoReplicas((doc) => {
      createObject(doc, sticky({ text: 'aa' }), { origin: 'setup', id: 'n1' });
    });
    setText(mine, 'n1', 'aXa', { origin: 'me' }, 2); // I type X between the two letters
    setText(theirs, 'n1', 'aaZ', { origin: 'them' }, 3); // they add Z at the end
    syncAll(mine, theirs);
    expect(getObject(mine, 'n1')?.text).toBe('aXaZ');
    expect(getObject(theirs, 'n1')?.text).toBe('aXaZ');
  });
});

describe('editText', () => {
  it('applies one edit with positions clamped to the current text', () => {
    const doc = new Y.Doc();
    const ctx = { origin: 'me' };
    const id = createObject(doc, sticky({ text: 'hello' }), ctx);
    expect(editText(doc, id, { start: 5, deleteCount: 0, insert: ' world' }, ctx).text).toBe('hello world');
    expect(editText(doc, id, { start: 0, deleteCount: 6, insert: '' }, ctx).text).toBe('world');
    expect(editText(doc, id, { start: 99, deleteCount: 99, insert: '!' }, ctx).text).toBe('world!');
    expect(editText(doc, id, { start: -3, deleteCount: 1, insert: 'W' }, ctx).text).toBe('World!');
    expect(() => editText(doc, 'missing', { start: 0, deleteCount: 0, insert: 'x' }, ctx)).toThrow(/not found/);
  });
});

describe('alignObjects', () => {
  const ctx = { origin: 'me' };
  const board = () => {
    const doc = new Y.Doc();
    const a = createObject(doc, sticky({ x: 0, y: 0, w: 100, h: 100 }), ctx);
    const b = createObject(doc, sticky({ x: 300, y: 50, w: 50, h: 80 }), ctx);
    const c = createObject(doc, sticky({ x: 120, y: 200, w: 60, h: 40 }), ctx);
    return { doc, a, b, c, at: (id: string) => getObject(doc, id) as NonNullable<ReturnType<typeof getObject>> };
  };

  it('aligns edges and centres to the selection bounds', () => {
    const { doc, a, b, c, at } = board();
    alignObjects(doc, [a, b, c], 'right', ctx); // right edge 350
    expect([at(a).x + at(a).w, at(b).x + at(b).w, at(c).x + at(c).w]).toEqual([350, 350, 350]);
    alignObjects(doc, [a, b, c], 'top', ctx);
    expect([at(a).y, at(b).y, at(c).y]).toEqual([0, 0, 0]);
    alignObjects(doc, [a, b, c], 'middle', ctx); // bounds 0..100, so centres at 50
    expect([at(a).y + at(a).h / 2, at(b).y + at(b).h / 2, at(c).y + at(c).h / 2]).toEqual([50, 50, 50]);
    alignObjects(doc, [a, b, c], 'left', ctx);
    expect([at(a).x, at(b).x, at(c).x]).toEqual([250, 250, 250]);
  });

  it('distributes with equal gaps, keeping the outermost objects in place', () => {
    const { doc, a, b, c, at } = board();
    alignObjects(doc, [a, b, c], 'distribute-horizontal', ctx); // span 0..350, sizes 210, so gaps of 70
    expect([at(a).x, at(c).x, at(b).x]).toEqual([0, 170, 300]);
    expect(alignObjects(doc, [a, b], 'distribute-vertical', ctx)).toBe(0); // needs three
  });

  it('frames carry their contents; objects inside a selected frame and connectors are left to it', () => {
    const doc = new Y.Doc();
    const frame = createObject(doc, { type: 'frame', x: 100, y: 0, w: 200, h: 200, text: '' }, ctx);
    const inside = createObject(doc, sticky({ x: 150, y: 50, w: 50, h: 50, parentId: frame }), ctx);
    const other = createObject(doc, sticky({ x: 0, y: 300, w: 50, h: 50 }), ctx);
    const line = createObject(doc, { type: 'connector', x: 500, y: 500, w: 10, h: 10, text: '' }, ctx);
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    expect(alignObjects(doc, [frame, inside, other, line], 'left', ctx)).toBe(1); // only the frame moves
    expect(transactions).toBe(1);
    expect(getObject(doc, frame)?.x).toBe(0);
    expect(getObject(doc, inside)?.x).toBe(50); // moved with its frame, once
    expect(getObject(doc, line)?.x).toBe(500);
  });
});
