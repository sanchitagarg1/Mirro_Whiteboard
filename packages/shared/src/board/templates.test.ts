import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects } from './document';
import { createObject } from './operations';
import { applyTemplate } from './templates';

const view = { x: 0, y: 0, w: 1600, h: 900 };

describe('templates (section 2, good to have)', () => {
  it('a retrospective: three labelled columns, each with a starter note inside, in one transaction', () => {
    const doc = new Y.Doc();
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    const ids = applyTemplate(doc, 'retro', view, { origin: 'me', createdBy: 'u1' });
    expect(transactions).toBe(1);
    const objects = getObjects(doc);
    expect(objects).toHaveLength(ids.length);
    expect(objects.filter((o) => o.type === 'frame').map((o) => o.text)).toEqual([
      'What went well',
      'What could be better',
      'Actions',
    ]);
    for (const sticky of objects.filter((o) => o.type === 'sticky')) {
      const frame = getObject(doc, sticky.parentId ?? '');
      expect(frame?.type).toBe('frame');
      expect(sticky.x).toBeGreaterThanOrEqual(frame?.x ?? 0);
      expect(sticky.createdBy).toBe('u1');
    }
    expect(objects.find((o) => o.type === 'text')?.text).toBe('Retrospective');
  });

  it('a user journey: five stages across and five lanes, placed clear of what is already on the board', () => {
    const doc = new Y.Doc();
    createObject(doc, { type: 'rect', x: 0, y: 0, w: 1600, h: 900, text: 'busy' }, { origin: 'setup' });
    applyTemplate(doc, 'user-journey', view, { origin: 'me' });
    const added = getObjects(doc).filter((o) => o.text !== 'busy');
    expect(added.filter((o) => o.type === 'rect').map((o) => o.text)).toEqual([
      'Discover',
      'Sign up',
      'First use',
      'Pay',
      'Come back',
    ]);
    expect(added.filter((o) => o.type === 'frame').map((o) => o.text)).toEqual([
      'Doing',
      'Thinking',
      'Feeling',
      'Pain points',
      'Opportunities',
    ]);
    for (const object of added) {
      const clear = object.x >= 1600 || object.y >= 900 || object.x + object.w <= 0 || object.y + object.h <= 0;
      expect(clear).toBe(true);
    }
  });
});
