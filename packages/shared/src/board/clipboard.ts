import type * as Y from 'yjs';
import { getObject, getObjects } from './document';
import { createObject, type OperationContext } from './operations';
import type { BoardObject } from './types';

/**
 * Copy, paste and duplicate (section 7). A copy is a self-contained JSON payload; pasting creates new objects with
 * new ids in one transaction (one undo step), so it works across boards and tabs.
 *
 * References are remapped: a parent or connector end inside the copied set points to its new copy; one outside the
 * set keeps pointing at the original if it exists on this board, and is dropped otherwise (a connector then keeps
 * its stored geometry, a child lands on the board).
 */
export const CLIPBOARD_MIME = 'application/x-mirro+json';

export interface ClipboardPayload {
  mirro: 1;
  objects: Array<Omit<BoardObject, 'createdBy'>>;
}

export function copyObjects(doc: Y.Doc, ids: Iterable<string>): ClipboardPayload {
  const wanted = new Set(ids);
  // Copying a frame copies what is inside it too, so a pasted frame is not empty.
  const all = getObjects(doc);
  let grew = true;
  while (grew) {
    grew = false;
    for (const object of all) {
      if (!wanted.has(object.id) && object.parentId !== null && wanted.has(object.parentId)) {
        wanted.add(object.id);
        grew = true;
      }
    }
  }
  return {
    mirro: 1,
    objects: all.filter((object) => wanted.has(object.id)).map(({ createdBy: _createdBy, ...rest }) => rest),
  };
}

export function isClipboardPayload(value: unknown): value is ClipboardPayload {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as ClipboardPayload).mirro === 1 &&
    Array.isArray((value as ClipboardPayload).objects)
  );
}

/**
 * Creates copies of the payload's objects, shifted by `offset`, keeping their stacking order (on top of everything).
 * Returns the new ids, in payload order. Invalid entries (a modified clipboard) are skipped.
 */
export function pasteObjects(
  doc: Y.Doc,
  payload: ClipboardPayload,
  {
    offset,
    origin,
    createdBy = null,
  }: OperationContext & { offset: { x: number; y: number }; createdBy?: string | null },
): string[] {
  return doc.transact(() => {
    const ordered = [...payload.objects].sort((a, b) => (a.z < b.z ? -1 : a.z > b.z ? 1 : 0));
    // Frames first so children can reference them; connectors last so their ends exist.
    const rank = (object: { type: string }) => (object.type === 'frame' ? 0 : object.type === 'connector' ? 2 : 1);
    ordered.sort((a, b) => rank(a) - rank(b));
    const newIds = new Map<string, string>();
    const remap = (id: string | null): string | null => {
      if (id === null) return null;
      return newIds.get(id) ?? (getObject(doc, id) ? id : null);
    };
    for (const source of ordered) {
      try {
        const id = createObject(
          doc,
          {
            type: source.type,
            x: source.x + offset.x,
            y: source.y + offset.y,
            w: source.w,
            h: source.h,
            text: source.text,
            color: source.color,
            parentId: remap(source.parentId),
            from: source.type === 'connector' ? remap(source.from) : null,
            to: source.type === 'connector' ? remap(source.to) : null,
            locked: false,
          },
          { origin, createdBy },
        );
        newIds.set(source.id, id);
      } catch {
        // skip an entry the operations reject
      }
    }
    return payload.objects.map((object) => newIds.get(object.id)).filter((id): id is string => id !== undefined);
  }, origin);
}
