import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects } from './document';
import { createObject, deleteObject, restoreObjects, setText, updateObject } from './operations';
import { sticky, syncAll, twoReplicas } from './test-helpers';

/** Restore as a forward edit (section 5): one transaction that makes the objects equal an older version's. */
describe('restoreObjects', () => {
  const ctx = { origin: 'me' };

  it('brings back removed objects with their ids, removes newer ones, and reverts changed fields and text', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, sticky({ x: 0, text: 'alpha' }), ctx);
    const b = createObject(doc, sticky({ x: 100, text: 'beta', color: 'blue' }), ctx);
    const version = getObjects(doc);

    deleteObject(doc, a, ctx);
    updateObject(doc, b, { x: 500, color: 'red' }, ctx);
    setText(doc, b, 'beta, rewritten', ctx);
    const c = createObject(doc, sticky({ text: 'gamma' }), ctx);

    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    expect(restoreObjects(doc, version, ctx)).toEqual({ created: 1, deleted: 1, changed: 1 });
    expect(transactions).toBe(1);
    expect(getObjects(doc)).toEqual(version);
    expect(getObject(doc, c)).toBeUndefined();
  });

  it('writes nothing when the board already equals the version', () => {
    const doc = new Y.Doc();
    createObject(doc, sticky({ text: 'same' }), ctx);
    const version = getObjects(doc);
    let updates = 0;
    doc.on('update', () => updates++);
    expect(restoreObjects(doc, version, ctx)).toEqual({ created: 0, deleted: 0, changed: 0 });
    expect(updates).toBe(0);
  });

  it('is a forward edit: an object created offline meanwhile survives, and a concurrent text edit merges', () => {
    const [server, offline] = twoReplicas((doc) => {
      createObject(doc, sticky({ text: 'shared words' }), { origin: 'setup', id: 'n1' });
    });
    const version = getObjects(server);
    setText(server, 'n1', 'shared words, changed later', ctx);
    syncAll(server, offline);

    // The offline replica adds a note and appends to the text; meanwhile the server restores the version.
    createObject(offline, sticky({ text: 'made offline' }), { origin: 'them', id: 'n2' });
    setText(offline, 'n1', 'shared words, changed later!', { origin: 'them' });
    restoreObjects(server, version, ctx);
    syncAll(server, offline);

    expect(getObjects(server)).toEqual(getObjects(offline));
    expect(getObject(server, 'n2')?.text).toBe('made offline'); // not swept away by the restore
    expect(getObject(server, 'n1')?.text).toBe('shared words!'); // restored, plus the concurrent "!" merged
  });
});
