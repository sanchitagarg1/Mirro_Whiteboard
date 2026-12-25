import type * as Y from 'yjs';
import { getObject, objectMap } from '../board/document';
import { createObject, deleteObjects, type OperationContext } from '../board/operations';
import type { BoardObject } from '../board/types';
import { aiBatchesMap, getAiBatch } from './batches';

/** What an undo or redo did, for the message people see ("2 items kept because people edited them"). */
export interface AiUndoReport {
  /** Fields set back (undo) or set again (redo). */
  restored: number;
  /** AI-created objects removed (undo) or put back (redo). */
  objects: number;
  /** Objects left as people made them: a field changed since, or an AI object whose text was edited. */
  kept: number;
}

export interface AiUndoContext extends OperationContext {
  /** Who pressed Undo or Redo (recorded on the batch, shown in the panel). */
  by: { id: string; name: string } | null;
}

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
const fieldOf = (object: BoardObject, field: string): unknown => (object as unknown as Record<string, unknown>)[field];

/**
 * "Undo AI change" (section 6), for any editor, in ONE transaction that syncs like any other edit and works after a
 * reload. Human work is protected: a field goes back only if it still holds the AI's value, and an AI-created object
 * is removed only if nobody has edited its text since (anything people put inside it stays, re-parented by
 * `deleteObjects`). Null if there is no such batch or it is already undone.
 *
 * Use an origin that the local undo manager does not track: undoing an AI batch is not one of this person's own
 * steps (the board editor orders AI batches into the requester's Ctrl+Z history itself).
 */
export function undoAiBatch(doc: Y.Doc, batchId: string, { origin, by }: AiUndoContext): AiUndoReport | null {
  return doc.transact(() => {
    const record = aiBatchesMap(doc).get(batchId);
    const batch = getAiBatch(doc, batchId);
    if (!record || !batch || batch.status !== 'applied') return null;
    const kept = new Set<string>();
    let restored = 0;

    for (const change of batch.changes) {
      const object = getObject(doc, change.id);
      const map = objectMap(doc, change.id);
      if (!object || !map) continue; // deleted since: nothing to put back
      if (!same(fieldOf(object, change.field), change.after)) {
        kept.add(change.id); // someone changed it after the AI: theirs wins
        continue;
      }
      map.set(change.field, change.before);
      restored++;
    }

    const removed: BoardObject[] = [];
    for (const id of batch.created) {
      const object = getObject(doc, id);
      if (!object) continue;
      const original = batch.createdText[id];
      if (original !== undefined && object.text !== original) {
        kept.add(id);
        continue;
      }
      removed.push(object);
    }
    deleteObjects(
      doc,
      removed.map((object) => object.id),
      { origin },
    );

    record.set('status', 'undone');
    record.set('undoneBy', by?.id ?? null);
    record.set('undoneByName', by?.name ?? null);
    record.set('undoneAt', Date.now());
    record.set('removed', removed);
    return { restored, objects: removed.length, kept: kept.size };
  }, origin);
}

/**
 * "Redo" (section 6): the reverse of `undoAiBatch`, with the same protection. The objects the undo removed come back
 * with their ids; a field takes the AI's value again only if it still holds the value the undo put back. Null if
 * there is no such batch or it is not undone.
 */
export function redoAiBatch(doc: Y.Doc, batchId: string, { origin }: AiUndoContext): AiUndoReport | null {
  return doc.transact(() => {
    const record = aiBatchesMap(doc).get(batchId);
    const batch = getAiBatch(doc, batchId);
    if (!record || !batch || batch.status !== 'undone') return null;
    const kept = new Set<string>();
    let objects = 0;
    let restored = 0;

    for (const snapshot of batch.removed) {
      if (objectMap(doc, snapshot.id)) continue;
      // Its parent or connector ends may be gone by now: then it comes back free-standing.
      const exists = (id: string | null) => (id !== null && objectMap(doc, id) ? id : null);
      createObject(
        doc,
        {
          type: snapshot.type,
          x: snapshot.x,
          y: snapshot.y,
          w: snapshot.w,
          h: snapshot.h,
          text: snapshot.text,
          color: snapshot.color,
          z: snapshot.z,
          parentId: exists(snapshot.parentId) ?? undefined,
          from: exists(snapshot.from) ?? undefined,
          to: exists(snapshot.to) ?? undefined,
          locked: snapshot.locked,
        },
        { origin, createdBy: null, id: snapshot.id },
      );
      objects++;
    }

    for (const change of batch.changes) {
      const object = getObject(doc, change.id);
      const map = objectMap(doc, change.id);
      if (!object || !map) continue;
      if (!same(fieldOf(object, change.field), change.before)) {
        kept.add(change.id);
        continue;
      }
      map.set(change.field, change.after);
      restored++;
    }

    record.set('status', 'applied');
    record.set('undoneBy', null);
    record.set('undoneByName', null);
    record.set('undoneAt', null);
    record.set('removed', []);
    return { restored, objects, kept: kept.size };
  }, origin);
}

/** "2 items kept because people edited them", or an empty string. */
export function describeKept(report: AiUndoReport): string {
  if (report.kept === 0) return '';
  return `${report.kept} ${report.kept === 1 ? 'item' : 'items'} kept because people edited ${report.kept === 1 ? 'it' : 'them'}.`;
}
