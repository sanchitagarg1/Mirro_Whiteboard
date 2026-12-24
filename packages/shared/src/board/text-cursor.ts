import * as Y from 'yjs';
import { objectMap } from './document';

/**
 * Keeps a text editor's cursor in place while other people type in the same text (section 7: "keeping the cursor
 * position when remote edits arrive"). The selection is remembered as Yjs relative positions, which are anchored to
 * characters rather than offsets: when someone inserts text before the cursor, the cursor's offset moves with it.
 */
export interface TextCursor {
  /** Remember the editor's selection (call after every local change or caret move). */
  capture(start: number, end: number): void;
  /** Where that selection is now, after remote edits; null if nothing was captured or the text is gone. */
  resolve(): { start: number; end: number } | null;
}

export function bindTextCursor(doc: Y.Doc, objectId: string): TextCursor {
  let anchors: [Y.RelativePosition, Y.RelativePosition] | null = null;
  const text = () => {
    const value = objectMap(doc, objectId)?.get('text');
    return value instanceof Y.Text ? value : null;
  };
  return {
    capture(start, end) {
      const ytext = text();
      anchors = ytext
        ? [Y.createRelativePositionFromTypeIndex(ytext, start), Y.createRelativePositionFromTypeIndex(ytext, end)]
        : null;
    },
    resolve() {
      if (!anchors) return null;
      const start = Y.createAbsolutePositionFromRelativePosition(anchors[0], doc);
      const end = Y.createAbsolutePositionFromRelativePosition(anchors[1], doc);
      return start && end ? { start: start.index, end: end.index } : null;
    },
  };
}
