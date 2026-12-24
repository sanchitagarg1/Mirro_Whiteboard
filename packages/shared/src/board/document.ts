import * as Y from 'yjs';
import { type BoardObject, isObjectType } from './types';
import { compareByZ } from './z-order';

/**
 * The board's Yjs document layout (section 4). Only this package touches these maps: everything else reads plain
 * snapshots (`getObjects`) and writes through the typed operations in operations.ts.
 *
 * - `objects`: Y.Map<id, Y.Map<field, value>>. One nested map per object, so different fields merge independently.
 *   `text` is a Y.Text, so text merges character by character.
 * - `meta`: schema version (and later session state).
 * - `aiBatches` (P5) and `votes` (extras) are added when those features land.
 */
export const SCHEMA_VERSION = 1;

/** @internal Raw access for this package only. */
export function objectsMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>('objects');
}

/** @internal */
export function metaMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>('meta');
}

/** @internal The object's nested map, or undefined if missing or malformed. */
export function objectMap(doc: Y.Doc, id: string): Y.Map<unknown> | undefined {
  const value = objectsMap(doc).get(id);
  return value instanceof Y.Map ? (value as Y.Map<unknown>) : undefined;
}

/**
 * Reads one object defensively. An editor with a modified client can write anything into the document, so values
 * of the wrong shape are replaced by safe defaults instead of breaking every reader; an unknown `type` hides the
 * object (there is nothing sensible to draw).
 */
export function readObject(id: string, map: Y.Map<unknown>): BoardObject | undefined {
  const type = map.get('type');
  if (!isObjectType(type)) return undefined;
  const num = (key: string) => {
    const value = map.get(key);
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  const str = (key: string) => {
    const value = map.get(key);
    return typeof value === 'string' ? value : null;
  };
  const text = map.get('text');
  return {
    id,
    type,
    x: num('x'),
    y: num('y'),
    w: num('w'),
    h: num('h'),
    text: text instanceof Y.Text ? text.toString() : typeof text === 'string' ? text : '',
    color: str('color'),
    z: str('z') ?? '',
    parentId: str('parentId'),
    from: str('from'),
    to: str('to'),
    createdBy: str('createdBy'),
    locked: map.get('locked') === true,
  };
}

/** One object as a plain snapshot, or undefined if it does not exist (or was deleted). */
export function getObject(doc: Y.Doc, id: string): BoardObject | undefined {
  const map = objectMap(doc, id);
  return map ? readObject(id, map) : undefined;
}

/** Every object, in stacking order (bottom first). */
export function getObjects(doc: Y.Doc): BoardObject[] {
  const result: BoardObject[] = [];
  objectsMap(doc).forEach((value, id) => {
    if (!(value instanceof Y.Map)) return;
    const object = readObject(id, value as Y.Map<unknown>);
    if (object) result.push(object);
  });
  return result.sort(compareByZ);
}

export function getSchemaVersion(doc: Y.Doc): number | undefined {
  const version = metaMap(doc).get('schemaVersion');
  return typeof version === 'number' ? version : undefined;
}
