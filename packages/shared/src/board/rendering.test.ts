import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { paintFor } from './colors';
import { buildDisplayList, comparePaintOrder, type DisplayItem, itemBounds } from './display-list';
import { getObjects } from './document';
import { borderPoint, boxBounds, unionBounds } from './geometry';
import { observeObjects } from './observe';
import { createObject, deleteObject, setText, updateObject } from './operations';
import { LOCAL, sticky } from './test-helpers';
import { wrapText } from './text-layout';

const ctx = { origin: LOCAL };

describe('observeObjects', () => {
  it('reports exactly the ids touched: create, field change, text edit, delete', () => {
    const doc = new Y.Doc();
    const reports: string[][] = [];
    const stop = observeObjects(doc, (ids) => reports.push([...ids].sort()));
    const a = createObject(doc, sticky(), ctx);
    const b = createObject(doc, sticky(), ctx);
    updateObject(doc, a, { x: 5 }, ctx);
    setText(doc, b, 'typed', ctx);
    deleteObject(doc, a, ctx);
    stop();
    createObject(doc, sticky(), ctx); // after stop: not reported
    expect(reports).toEqual([[a], [b], [a], [b], [a]]);
  });
});

describe('geometry', () => {
  it('finds where a ray from the centre leaves a box and an ellipse', () => {
    const box = { x: 0, y: 0, w: 100, h: 50, round: false };
    expect(borderPoint(box, { x: 500, y: 25 })).toEqual({ x: 100, y: 25 });
    expect(borderPoint(box, { x: 50, y: -500 })).toEqual({ x: 50, y: 0 });
    const ellipse = { ...box, round: true };
    const point = borderPoint(ellipse, { x: 500, y: 25 });
    expect(point.x).toBeCloseTo(100);
    expect(point.y).toBeCloseTo(25);
  });

  it('normalises negative sizes and unions bounds', () => {
    expect(boxBounds({ x: 10, y: 10, w: -5, h: -5 })).toEqual({ minX: 5, minY: 5, maxX: 10, maxY: 10 });
    expect(unionBounds([])).toBeNull();
    expect(unionBounds([boxBounds({ x: 0, y: 0, w: 1, h: 1 }), boxBounds({ x: 5, y: 5, w: 1, h: 1 })])).toEqual({
      minX: 0,
      minY: 0,
      maxX: 6,
      maxY: 6,
    });
  });
});

describe('display list', () => {
  it('paints frames first (outer before inner), then everything else in stacking order', () => {
    const doc = new Y.Doc();
    const note = createObject(doc, sticky(), ctx);
    const outer = createObject(doc, { type: 'frame', x: 0, y: 0, w: 500, h: 500, text: 'Outer' }, ctx);
    const inner = createObject(doc, { type: 'frame', x: 0, y: 0, w: 100, h: 100, text: 'Inner', parentId: outer }, ctx);
    const rect = createObject(doc, { type: 'rect', x: 0, y: 0, w: 10, h: 10, text: '' }, ctx);
    expect(buildDisplayList(getObjects(doc)).map((item) => item.id)).toEqual([outer, inner, note, rect]);
  });

  it('stops attached connector ends at the border, and uses the last known point after a delete', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, sticky({ x: 0, y: 0, w: 100, h: 100 }), ctx);
    const b = createObject(doc, { type: 'ellipse', x: 300, y: 0, w: 100, h: 100, text: '' }, ctx);
    const line = createObject(doc, { type: 'connector', x: 0, y: 0, w: 0, h: 0, text: 'flow', from: a, to: b }, ctx);
    const item = buildDisplayList(getObjects(doc)).find((entry) => entry.id === line) as Extract<
      DisplayItem,
      { kind: 'connector' }
    >;
    expect(item.from).toEqual({ x: 100, y: 50 }); // right edge of a
    expect(item.to.x).toBeCloseTo(300); // left edge of the ellipse
    expect(item.text).toBe('flow');

    deleteObject(doc, b, ctx);
    const after = buildDisplayList(getObjects(doc)).find((entry) => entry.id === line) as Extract<
      DisplayItem,
      { kind: 'connector' }
    >;
    expect(after.to).toEqual({ x: 350, y: 50 }); // b's last centre
  });

  it('gives frames room for their title and connectors room for the arrowhead', () => {
    const frame: DisplayItem = {
      kind: 'frame',
      id: 'f',
      z: 'a0.x',
      depth: 0,
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      color: null,
      title: '',
    };
    expect(itemBounds(frame).minY).toBeLessThan(0);
    const line: DisplayItem = {
      kind: 'connector',
      id: 'c',
      z: 'a0.x',
      from: { x: 0, y: 0 },
      to: { x: 10, y: 0 },
      color: null,
      text: '',
      fontSize: 14,
    };
    expect(itemBounds(line)).toEqual({ minX: -12, minY: -12, maxX: 22, maxY: 12 });
    expect(comparePaintOrder(frame, line)).toBeLessThan(0);
  });
});

describe('wrapText', () => {
  const measure = (value: string) => value.length * 10; // 10 px per character

  it('wraps on spaces and keeps explicit line breaks', () => {
    expect(wrapText('one two three', 70, measure)).toEqual(['one two', 'three']);
    expect(wrapText('a\nb', 100, measure)).toEqual(['a', 'b']);
  });

  it('splits a word longer than the line', () => {
    expect(wrapText('abcdefghij', 40, measure)).toEqual(['abcd', 'efgh', 'ij']);
  });

  it('keeps empty text as one empty line', () => {
    expect(wrapText('', 100, measure)).toEqual(['']);
  });
});

describe('paintFor', () => {
  it('resolves names per theme, defaults by role, and keeps text readable on custom colours', () => {
    expect(paintFor(null, 'sticky', 'light').fill).toBe('#fff1a8'); // stickies default to yellow
    expect(paintFor('blue', 'sticky', 'dark').fill).not.toBe(paintFor('blue', 'sticky', 'light').fill);
    expect(paintFor(null, 'shape', 'light').fill).toBe('transparent');
    expect(paintFor('#000000', 'sticky', 'light').text).toBe('#f5f7f6');
    expect(paintFor('#ffffff', 'sticky', 'light').text).toBe('#1d2321');
    expect(paintFor('not-a-colour', 'sticky', 'light').fill).toBe('#fff1a8');
  });
});
