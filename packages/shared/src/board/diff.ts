import type { BoardObject } from './types';

/** What changed about one object between two states of a board. */
export type ObjectChange = 'text' | 'moved' | 'resized' | 'color' | 'frame' | 'connection' | 'locked' | 'type';

export interface BoardDiff {
  added: BoardObject[];
  removed: BoardObject[];
  changed: Array<{ before: BoardObject; after: BoardObject; changes: ObjectChange[] }>;
}

const EPSILON = 0.5;
const differs = (a: number, b: number) => Math.abs(a - b) > EPSILON;
const readingOrder = (a: BoardObject, b: BoardObject) => a.y - b.y || a.x - b.x || (a.id < b.id ? -1 : 1);

/**
 * The difference between two states of a board, object by object ("Catch me up", section 6, extra): what was added,
 * removed, and what changed about the rest, in reading order. Stacking order alone is not a change worth reporting,
 * and an object that only moved because its frame moved (section 4: frames move their children) is not reported as
 * moved itself.
 */
export function diffBoards(before: readonly BoardObject[], after: readonly BoardObject[]): BoardDiff {
  const old = new Map(before.map((object) => [object.id, object]));
  const now = new Map(after.map((object) => [object.id, object]));
  const delta = (id: string | null) => {
    const a = id ? old.get(id) : undefined;
    const b = id ? now.get(id) : undefined;
    return a && b ? { x: b.x - a.x, y: b.y - a.y } : null;
  };
  const changed: BoardDiff['changed'] = [];
  for (const next of after) {
    const previous = old.get(next.id);
    if (!previous) continue;
    const changes: ObjectChange[] = [];
    if (previous.type !== next.type) changes.push('type');
    if (previous.text !== next.text) changes.push('text');
    if (differs(previous.x, next.x) || differs(previous.y, next.y)) {
      const parent = previous.parentId === next.parentId ? delta(next.parentId) : null;
      const withParent = parent && !differs(next.x - previous.x, parent.x) && !differs(next.y - previous.y, parent.y);
      if (!withParent) changes.push('moved');
    }
    if (differs(previous.w, next.w) || differs(previous.h, next.h)) changes.push('resized');
    if (previous.color !== next.color) changes.push('color');
    if (previous.parentId !== next.parentId) changes.push('frame');
    if (previous.from !== next.from || previous.to !== next.to) changes.push('connection');
    if (previous.locked !== next.locked) changes.push('locked');
    if (changes.length > 0) changed.push({ before: previous, after: next, changes });
  }
  return {
    added: after.filter((object) => !old.has(object.id)).sort(readingOrder),
    removed: before.filter((object) => !now.has(object.id)).sort(readingOrder),
    changed: changed.sort((a, b) => readingOrder(a.after, b.after)),
  };
}

/** One object in a catch-up report. */
export interface CatchUpItem {
  id: string;
  type: BoardObject['type'];
  /** The start of its text. */
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Who added it (added objects), when known. */
  by: string | null;
}

export interface CatchUpChange extends CatchUpItem {
  changes: ObjectChange[];
  /** The start of its text before, when the text changed. */
  textBefore: string | null;
}

/** "Catch me up": what changed on the board since this person last left it, from the version history. */
export interface CatchUpInfo {
  /** When they last left the board; null on a first visit (nothing to catch up on). */
  since: string | null;
  /** The version compared with the board now, and whether it shows the board exactly as they left it. */
  baselineAt: string | null;
  exact: boolean;
  added: CatchUpItem[];
  changed: CatchUpChange[];
  removed: CatchUpItem[];
  /** The full counts (the lists stop at a hundred each). */
  counts: { added: number; changed: number; removed: number };
}
