import type * as Y from 'yjs';
import { objectsMap } from './document';

/**
 * Calls `onChange` with the ids of objects that were added, changed (any field, including text) or deleted, once
 * per transaction. Renderers use it to update only what changed instead of rereading the whole board. This is the
 * read-side counterpart of the typed operations: code outside this package still never touches the raw maps.
 */
export function observeObjects(doc: Y.Doc, onChange: (changedIds: ReadonlySet<string>) => void): () => void {
  const objects = objectsMap(doc);
  const handler = (events: Array<Y.YEvent<Y.AbstractType<unknown>>>) => {
    const changed = new Set<string>();
    for (const event of events) {
      if (event.target === objects) {
        for (const key of event.changes.keys.keys()) changed.add(key); // an object added or deleted
      } else {
        const id = event.path[0]; // a field of an object (path [id]) or its text (path [id, 'text'])
        if (typeof id === 'string') changed.add(id);
      }
    }
    if (changed.size > 0) onChange(changed);
  };
  objects.observeDeep(handler);
  return () => objects.unobserveDeep(handler);
}
