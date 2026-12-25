import {
  applyClusterResult,
  createObject,
  createUndoManager,
  getAiBatch,
  getObjects,
  undoAiBatch,
} from '@mirro/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BoardHistory } from './history';

const local = Object.freeze({ source: 'local-user' });

/** A board with two stickies, this person's undo manager and history, and an AI batch that can arrive. */
function setup() {
  const doc = new Y.Doc();
  const undo = createUndoManager(doc, local);
  const history = new BoardHistory(doc, undo);
  history.identity = { id: 'ana', name: 'Ana' };
  const seed = [0, 1].map((i) =>
    createObject(doc, { type: 'sticky', x: i * 200, y: 0, w: 100, h: 100, text: `seed ${i}` }, { origin: 'server' }),
  );
  const add = (text: string) => {
    undo.stopCapturing();
    return createObject(doc, { type: 'sticky', x: 0, y: 500, w: 100, h: 100, text }, { origin: local });
  };
  const aiArrives = () => {
    applyClusterResult(
      doc,
      {
        batchId: 'job',
        themes: [{ label: 'Seeds', reason: 'r', stickyIds: seed }],
        requestedBy: 'ana',
        requestedByName: 'Ana',
        provider: 'demo',
      },
      { origin: { source: 'ai', batchId: 'job' } },
    );
    history.addAiBatch('job');
  };
  const texts = () =>
    getObjects(doc)
      .filter((o) => o.text.startsWith('mine'))
      .map((o) => o.text)
      .sort();
  const status = () => getAiBatch(doc, 'job')?.status;
  return { doc, undo, history, add, aiArrives, texts, status };
}

describe('one ordered history of own steps and own AI batches (section 6, point 4)', () => {
  it('Ctrl+Z undoes the AI batch when it is the most recent action, in order with own steps; redo goes back up', () => {
    const { history, add, aiArrives, texts, status } = setup();
    add('mine 1');
    aiArrives();
    add('mine 2');

    history.undoStep();
    expect(texts()).toEqual(['mine 1']); // own step after the batch first
    expect(status()).toBe('applied');
    history.undoStep();
    expect(status()).toBe('undone'); // then the batch
    expect(texts()).toEqual(['mine 1']);
    history.undoStep();
    expect(texts()).toEqual([]); // then the step before it
    expect(history.canUndo()).toBe(false);

    history.redoStep();
    expect(texts()).toEqual(['mine 1']);
    expect(status()).toBe('undone');
    history.redoStep();
    expect(status()).toBe('applied');
    history.redoStep();
    expect(texts()).toEqual(['mine 1', 'mine 2']);
    expect(history.canRedo()).toBe(false);
  });

  it('typing right after the batch arrives is its own step, not merged into the step before the batch', () => {
    const { undo, history, aiArrives, texts, status, doc } = setup();
    createObject(doc, { type: 'sticky', x: 0, y: 0, w: 1, h: 1, text: 'mine early' }, { origin: local });
    aiArrives();
    // Within the 500 ms capture window: without care this would merge into "mine early".
    createObject(doc, { type: 'sticky', x: 0, y: 0, w: 1, h: 1, text: 'mine late' }, { origin: local });
    expect(undo.undoStack).toHaveLength(2);
    history.undoStep();
    expect(texts()).toEqual(['mine early']);
    expect(status()).toBe('applied');
  });

  it('a batch someone else undid drops out of the history: Ctrl+Z and Ctrl+Shift+Z skip it', () => {
    const { doc, history, add, aiArrives, texts, status } = setup();
    add('mine 1');
    aiArrives();
    undoAiBatch(doc, 'job', { origin: 'someone-else', by: null });
    expect(history.canUndo()).toBe(true); // "mine 1" is still there
    history.undoStep();
    expect(texts()).toEqual([]);
    expect(status()).toBe('undone');

    history.redoStep();
    expect(texts()).toEqual(['mine 1']);
    expect(status()).toBe('undone'); // nobody redid the batch by accident
    expect(history.canRedo()).toBe(false);
  });

  it('"Undo AI change" from the panel takes the batch out of the undo order and puts it in the redo order', () => {
    const { history, add, aiArrives, status } = setup();
    aiArrives();
    const steps: string[] = [];
    history.onAiStep((step) => steps.push(`${step.action}:${step.report.kept}`));
    expect(history.undoAi('job')).toMatchObject({ objects: 1 });
    expect(history.undoAi('job')).toBeNull(); // twice does nothing
    expect(steps).toEqual(['undo:0']);
    history.redoStep(); // Ctrl+Shift+Z brings it back
    expect(status()).toBe('applied');
    add('mine after');
    expect(history.canRedo()).toBe(false);
  });

  it('reading canUndo and canRedo from inside notifications (as React does) never loses the redo', () => {
    const { doc, history, aiArrives, status } = setup();
    aiArrives();
    // React re-reads the snapshot when the board changes, which happens in the middle of the undo itself.
    const unobserve = (() => {
      const read = () => [history.canUndo(), history.canRedo()];
      doc.on('afterTransaction', read);
      const unsubscribe = history.subscribe(read);
      return () => {
        doc.off('afterTransaction', read);
        unsubscribe();
      };
    })();
    history.undoStep();
    expect(status()).toBe('undone');
    expect(history.canRedo()).toBe(true);
    history.redoStep();
    expect(status()).toBe('applied');
    expect(history.canUndo()).toBe(true);
    unobserve();
  });
});
