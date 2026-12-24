import * as Y from 'yjs';
import { objectsMap } from './document';
import type { Origin } from './operations';

/**
 * Per-user undo (sections 2 and 7): a Yjs UndoManager that tracks only changes made with this user's own origin, so
 * it never undoes another person's work. Yjs's default also never overwrites a field that someone else changed after
 * us. (`ignoreRemoteMapChanges: true` would turn that overwriting ON; a unit test guards against it.)
 *
 * Edits within `captureTimeout` merge into one step (typing a word). A drag sets a very long timeout while it runs,
 * so the whole drag is one step however long it takes (section 4).
 */
export function createUndoManager(doc: Y.Doc, origin: Origin): Y.UndoManager {
  return new Y.UndoManager(objectsMap(doc), {
    trackedOrigins: new Set([origin]),
    captureTimeout: 500,
  });
}

/** Runs `work` so that everything it changes becomes one undo step (start and end are separate from neighbours). */
export function asOneUndoStep<T>(undo: Y.UndoManager, work: () => T): T {
  undo.stopCapturing();
  const timeout = undo.captureTimeout;
  undo.captureTimeout = Number.POSITIVE_INFINITY;
  try {
    return work();
  } finally {
    undo.captureTimeout = timeout;
    undo.stopCapturing();
  }
}

/**
 * Starts an undo group that spans many events (a drag): everything until the returned `end()` is one step. Call
 * `end()` exactly once, also when the gesture is cancelled.
 */
export function startUndoGroup(undo: Y.UndoManager): () => void {
  undo.stopCapturing();
  const timeout = undo.captureTimeout;
  undo.captureTimeout = Number.POSITIVE_INFINITY;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    undo.captureTimeout = timeout;
    undo.stopCapturing();
  };
}
