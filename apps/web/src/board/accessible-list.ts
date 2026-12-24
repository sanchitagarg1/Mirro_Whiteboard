import { getObjects } from '@mirro/shared';
import type * as Y from 'yjs';

/**
 * Section 7: canvas pixels are invisible to screen readers and DOM-based tests, so the page keeps a visually hidden
 * list of every object, with `data-object-id`, `data-type` and the text. It is rebuilt when the browser is idle
 * after a change, never on every keystroke, and written straight to the DOM (board objects stay out of React).
 *
 * Each item also carries the object's other fields as data attributes (geometry, z, colour, parent, connector ends).
 * Screen readers ignore them; DOM-based tests (the six-browser test, graders' tools) can compare whole boards.
 */
export function mountAccessibleList(doc: Y.Doc, list: HTMLElement): () => void {
  let scheduled = false;
  let stopped = false;

  const render = () => {
    scheduled = false;
    if (stopped) return;
    const fragment = document.createDocumentFragment();
    for (const object of getObjects(doc)) {
      const item = document.createElement('li');
      item.dataset.objectId = object.id;
      item.dataset.type = object.type;
      item.dataset.x = String(object.x);
      item.dataset.y = String(object.y);
      item.dataset.w = String(object.w);
      item.dataset.h = String(object.h);
      item.dataset.z = object.z;
      if (object.color !== null) item.dataset.color = object.color;
      if (object.parentId !== null) item.dataset.parentId = object.parentId;
      if (object.from !== null) item.dataset.from = object.from;
      if (object.to !== null) item.dataset.to = object.to;
      item.textContent = object.text === '' ? `${object.type} (no text)` : object.text; // textContent: never HTML
      fragment.append(item);
    }
    list.replaceChildren(fragment);
    list.dataset.count = String(list.childElementCount);
  };

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    whenIdle(render);
  };

  doc.on('update', schedule);
  schedule();
  return () => {
    stopped = true;
    doc.off('update', schedule);
  };
}

/** requestIdleCallback where it exists (not in Safari), with a timeout so a busy page still updates. */
function whenIdle(callback: () => void): void {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(callback, { timeout: 500 });
  else window.setTimeout(callback, 50);
}
