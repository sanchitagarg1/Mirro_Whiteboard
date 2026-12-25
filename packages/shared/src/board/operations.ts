import * as Y from 'yjs';
import { newId } from '../ids';
import { getObjects, metaMap, objectMap, objectsMap, readObject, SCHEMA_VERSION } from './document';
import type { BoardObject, Point } from './types';
import type { CreateObjectInput, ObjectPatch } from './validation';
import { clientSuffix, keysAbove, keysBelow, makeZ } from './z-order';

/**
 * Typed operations: the only code that changes a board document (section 4). Each one is a single Yjs transaction
 * with an explicit origin, writes individual fields (never a whole object or the whole `objects` map), and checks
 * the rules that depend on the document. The API maps OperationError codes to HTTP statuses.
 */
export type OperationErrorCode = 'not_found' | 'invalid_reference' | 'invalid_value';

export class OperationError extends Error {
  constructor(
    readonly code: OperationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OperationError';
  }
}

/**
 * Who made a change: a Hocuspocus connection, the REST API, the AI worker, a local user. Required on every
 * operation, because undo (local origin only), persistence and AI batches all depend on it.
 */
export type Origin = object | string;

export interface OperationContext {
  origin: Origin;
}

/** Fields a PATCH may set directly (text is handled separately, as a character-level diff). */
const SCALAR_FIELDS = ['type', 'x', 'y', 'w', 'h', 'color', 'z', 'parentId', 'from', 'to', 'locked'] as const;

/** Marks a new document with the schema version. Safe to run more than once, on any replica. */
export function initBoard(doc: Y.Doc, { origin }: OperationContext): void {
  doc.transact(() => {
    if (metaMap(doc).get('schemaVersion') === undefined) metaMap(doc).set('schemaVersion', SCHEMA_VERSION);
  }, origin);
}

/** Creates an object on top of the stack and returns its id. */
export function createObject(
  doc: Y.Doc,
  input: CreateObjectInput,
  { origin, createdBy = null, id = newId() }: OperationContext & { createdBy?: string | null; id?: string },
): string {
  return doc.transact(() => {
    if (objectMap(doc, id)) throw new OperationError('invalid_value', `object ${id} already exists`);
    const parentId = input.parentId ?? null;
    const from = input.from ?? null;
    const to = input.to ?? null;
    checkParent(doc, id, parentId);
    checkEndpoints(doc, id, input.type, from, to);

    const map = new Y.Map<unknown>();
    map.set('type', input.type);
    map.set('x', input.x);
    map.set('y', input.y);
    map.set('w', input.w);
    map.set('h', input.h);
    map.set('text', new Y.Text(input.text));
    map.set('color', input.color ?? null);
    map.set('z', input.z ?? makeZ(keysAbove(rawZs(doc), 1)[0] as string, clientSuffix(doc.clientID)));
    map.set('parentId', parentId);
    map.set('from', from);
    map.set('to', to);
    map.set('createdBy', createdBy);
    map.set('locked', input.locked ?? false);
    objectsMap(doc).set(id, map);
    return id;
  }, origin);
}

/**
 * Changes only the fields present in `patch` and returns the updated object.
 * Moving a frame (changing its x or y) moves everything inside it by the same amount, in the same transaction.
 * Throws OperationError('not_found') if the object does not exist, including one deleted by someone else.
 */
export function updateObject(doc: Y.Doc, id: string, patch: ObjectPatch, { origin }: OperationContext): BoardObject {
  return doc.transact(() => {
    const map = objectMap(doc, id);
    const current = map && readObject(id, map);
    if (!map || !current) throw new OperationError('not_found', `object ${id} not found`);

    const has = (key: keyof ObjectPatch) => Object.hasOwn(patch, key) && patch[key] !== undefined;
    const next = { ...current, ...definedFields(patch) };
    if (next.type !== 'connector' && (next.w < 0 || next.h < 0)) {
      throw new OperationError('invalid_value', `w and h must be 0 or more for a ${next.type}`);
    }
    if (has('parentId')) checkParent(doc, id, next.parentId);
    if (has('from') || has('to') || has('type')) checkEndpoints(doc, id, next.type, next.from, next.to);

    for (const key of SCALAR_FIELDS) {
      if (has(key) && next[key] !== current[key]) map.set(key, next[key]);
    }
    if (has('text')) setTextField(map, next.text);

    const dx = next.x - current.x;
    const dy = next.y - current.y;
    if (dx !== 0 || dy !== 0) {
      const all = getObjects(doc);
      const inside = new Set<string>();
      addDescendants(id, childrenIndex(all), inside);
      inside.delete(id);
      shift(doc, all, inside, dx, dy);
    }
    return readObject(id, map) as BoardObject;
  }, origin);
}

/**
 * Replaces an object's text with a minimal character-level change, so concurrent edits elsewhere in it survive.
 * `cursor` (the caret position in `text` right after the edit, from a text editor) places an ambiguous edit where
 * the person actually typed: typing "a" between the two letters of "aa" inserts at 1, not at the end.
 */
export function setText(
  doc: Y.Doc,
  id: string,
  text: string,
  { origin }: OperationContext,
  cursor?: number,
): BoardObject {
  return doc.transact(() => {
    const map = objectMap(doc, id);
    const current = map && readObject(id, map);
    if (!map || !current) throw new OperationError('not_found', `object ${id} not found`);
    setTextField(map, text, cursor);
    return readObject(id, map) as BoardObject;
  }, origin);
}

/**
 * Applies one edit (delete `deleteCount` characters at `start`, then insert) to an object's text, with positions
 * clamped to the current text. The text editor uses it when a keyboard composition (phone keyboards, Chinese or
 * Japanese input) finishes after someone else changed the same text, so their change is kept.
 */
export function editText(
  doc: Y.Doc,
  id: string,
  edit: { start: number; deleteCount: number; insert: string },
  { origin }: OperationContext,
): BoardObject {
  return doc.transact(() => {
    const map = objectMap(doc, id);
    const current = map && readObject(id, map);
    if (!map || !current) throw new OperationError('not_found', `object ${id} not found`);
    let ytext = map.get('text');
    if (!(ytext instanceof Y.Text)) {
      ytext = new Y.Text(current.text);
      map.set('text', ytext);
    }
    const text = ytext as Y.Text;
    const start = Math.min(Math.max(0, Math.trunc(edit.start) || 0), text.length);
    const deleteCount = Math.min(Math.max(0, Math.trunc(edit.deleteCount) || 0), text.length - start);
    if (deleteCount > 0) text.delete(start, deleteCount);
    if (edit.insert) text.insert(start, edit.insert);
    return readObject(id, map) as BoardObject;
  }, origin);
}

/** Moves objects by (dx, dy). Frames carry everything inside them; each object moves once. */
export function moveObjects(doc: Y.Doc, ids: readonly string[], dx: number, dy: number, { origin }: OperationContext) {
  doc.transact(() => {
    const all = getObjects(doc);
    const children = childrenIndex(all);
    const known = new Set(all.map((object) => object.id));
    const moving = new Set<string>();
    for (const id of ids) if (known.has(id)) addDescendants(id, children, moving);
    shift(doc, all, moving, dx, dy);
  }, origin);
}

/**
 * Deletes objects and returns how many existed. In the same transaction:
 * - objects inside a deleted frame stay, moved up to the nearest surviving frame (or to the board);
 * - connectors attached to a deleted object keep its last known centre as their end point and drop the id
 *   (section 4: "If an endpoint is deleted, draw from its last known point").
 * A concurrent edit of a deleted object by someone else is lost, by design: delete wins (section 4).
 */
export function deleteObjects(doc: Y.Doc, ids: readonly string[], { origin }: OperationContext): number {
  return doc.transact(() => {
    const all = getObjects(doc);
    const byId = new Map(all.map((object) => [object.id, object]));
    const doomed = new Set(ids.filter((id) => byId.has(id)));

    for (const object of all) {
      if (doomed.has(object.id)) continue;
      const map = objectMap(doc, object.id) as Y.Map<unknown>;
      if (object.parentId && doomed.has(object.parentId)) {
        map.set('parentId', nearestSurvivingAncestor(object.parentId, byId, doomed));
      }
      const loosesFrom = object.from !== null && doomed.has(object.from);
      const loosesTo = object.to !== null && doomed.has(object.to);
      if (object.type === 'connector' && (loosesFrom || loosesTo)) {
        const start = endPoint(object, 'from', byId);
        const end = endPoint(object, 'to', byId);
        map.set('x', start.x);
        map.set('y', start.y);
        map.set('w', end.x - start.x);
        map.set('h', end.y - start.y);
        if (loosesFrom) map.set('from', null);
        if (loosesTo) map.set('to', null);
      }
    }
    for (const id of doomed) objectsMap(doc).delete(id);
    return doomed.size;
  }, origin);
}

/**
 * Sets an object's box without moving anything else. Resizing a frame from its left or top edge changes its x or y,
 * but that is not "moving the frame", so its contents stay where they are (unlike `updateObject`).
 */
export function resizeObject(
  doc: Y.Doc,
  id: string,
  box: { x: number; y: number; w: number; h: number },
  { origin }: OperationContext,
): BoardObject {
  return doc.transact(() => {
    const map = objectMap(doc, id);
    const current = map && readObject(id, map);
    if (!map || !current) throw new OperationError('not_found', `object ${id} not found`);
    for (const value of [box.x, box.y, box.w, box.h]) {
      if (!Number.isFinite(value)) throw new OperationError('invalid_value', 'box values must be finite numbers');
    }
    if (current.type !== 'connector' && (box.w < 0 || box.h < 0)) {
      throw new OperationError('invalid_value', `w and h must be 0 or more for a ${current.type}`);
    }
    for (const key of ['x', 'y', 'w', 'h'] as const) if (box[key] !== current[key]) map.set(key, box[key]);
    return readObject(id, map) as BoardObject;
  }, origin);
}

export function deleteObject(doc: Y.Doc, id: string, context: OperationContext): boolean {
  return deleteObjects(doc, [id], context) > 0;
}

/** Puts the objects above everything else, keeping their order among themselves. */
export function bringToFront(doc: Y.Doc, ids: readonly string[], context: OperationContext): void {
  restack(doc, ids, 'front', context);
}

/** Puts the objects below everything else, keeping their order among themselves. */
export function sendToBack(doc: Y.Doc, ids: readonly string[], context: OperationContext): void {
  restack(doc, ids, 'back', context);
}

/** Where a connector end is drawn: the attached object's centre if it exists, else the stored point. */
export function endPoint(connector: BoardObject, side: 'from' | 'to', byId: ReadonlyMap<string, BoardObject>): Point {
  const targetId = side === 'from' ? connector.from : connector.to;
  const target = targetId === null ? undefined : byId.get(targetId);
  if (target) return { x: target.x + target.w / 2, y: target.y + target.h / 2 };
  return side === 'from'
    ? { x: connector.x, y: connector.y }
    : { x: connector.x + connector.w, y: connector.y + connector.h };
}

// --- helpers ------------------------------------------------------------------------------------------------

function definedFields(patch: ObjectPatch): Partial<BoardObject> {
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<BoardObject>;
}

function rawZs(doc: Y.Doc): string[] {
  const zs: string[] = [];
  objectsMap(doc).forEach((value) => {
    const z = value instanceof Y.Map ? value.get('z') : undefined;
    if (typeof z === 'string') zs.push(z);
  });
  return zs;
}

/** Parent must be an existing frame, not the object itself, and not inside the object (that would be a cycle). */
function checkParent(doc: Y.Doc, id: string, parentId: string | null): void {
  if (parentId === null) return;
  if (parentId === id) throw new OperationError('invalid_reference', 'an object cannot contain itself');
  const parent = objectMap(doc, parentId) && readObject(parentId, objectMap(doc, parentId) as Y.Map<unknown>);
  if (!parent) throw new OperationError('invalid_reference', `parent ${parentId} does not exist`);
  if (parent.type !== 'frame') throw new OperationError('invalid_reference', `parent ${parentId} is not a frame`);
  if (isInside(doc, parentId, id)) {
    throw new OperationError('invalid_reference', `parent ${parentId} is inside ${id}: that would create a cycle`);
  }
}

/** True if `candidate` is `ancestorId` or nested anywhere inside it. Safe on cyclic data from concurrent edits. */
function isInside(doc: Y.Doc, candidate: string, ancestorId: string): boolean {
  const seen = new Set<string>();
  let current: string | null = candidate;
  while (current !== null && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    const map = objectMap(doc, current);
    const parent = map?.get('parentId');
    current = typeof parent === 'string' ? parent : null;
  }
  return false;
}

/** from/to: only on connectors, must exist, must not be the connector itself or another connector. */
function checkEndpoints(doc: Y.Doc, id: string, type: string, from: string | null, to: string | null): void {
  for (const [side, target] of [
    ['from', from],
    ['to', to],
  ] as const) {
    if (target === null) continue;
    if (type !== 'connector') throw new OperationError('invalid_value', `${side} is only allowed on connectors`);
    if (target === id) throw new OperationError('invalid_reference', `a connector cannot attach to itself`);
    const map = objectMap(doc, target);
    const object = map && readObject(target, map);
    if (!object) throw new OperationError('invalid_reference', `${side} object ${target} does not exist`);
    if (object.type === 'connector') {
      throw new OperationError('invalid_reference', `${side} object ${target} is a connector`);
    }
  }
}

export type AlignMode =
  | 'left'
  | 'center'
  | 'right'
  | 'top'
  | 'middle'
  | 'bottom'
  | 'distribute-horizontal'
  | 'distribute-vertical';

/**
 * Aligns objects to a common edge or centre, or spaces them evenly (section 7: align). Distributing keeps the first
 * and last object where they are and makes the gaps between neighbours equal. Connectors are skipped (attached ends
 * follow their objects), and so is an object inside another selected frame, because the frame carries it. Frames
 * carry their contents. Needs two objects to align and three to distribute; returns how many moved.
 */
export function alignObjects(
  doc: Y.Doc,
  ids: readonly string[],
  mode: AlignMode,
  { origin }: OperationContext,
): number {
  return doc.transact(() => {
    const all = getObjects(doc);
    const byId = new Map(all.map((object) => [object.id, object]));
    const selected = new Set(ids.filter((id) => byId.has(id)));
    const insideSelected = (object: BoardObject) => {
      const seen = new Set<string>();
      let parent = object.parentId;
      while (parent !== null && !seen.has(parent)) {
        if (selected.has(parent)) return true;
        seen.add(parent);
        parent = byId.get(parent)?.parentId ?? null;
      }
      return false;
    };
    const targets = [...selected]
      .map((id) => byId.get(id) as BoardObject)
      .filter((object) => object.type !== 'connector' && !insideSelected(object));
    const distribute = mode === 'distribute-horizontal' || mode === 'distribute-vertical';
    if (targets.length < (distribute ? 3 : 2)) return 0;

    const deltas = new Map<string, { dx: number; dy: number }>();
    if (distribute) {
      const horizontal = mode === 'distribute-horizontal';
      const start = (o: BoardObject) => (horizontal ? o.x : o.y);
      const size = (o: BoardObject) => (horizontal ? o.w : o.h);
      const sorted = [...targets].sort(
        (a, b) => start(a) + size(a) / 2 - (start(b) + size(b) / 2) || (a.id < b.id ? -1 : 1),
      );
      const first = sorted[0] as BoardObject;
      const last = sorted[sorted.length - 1] as BoardObject;
      const span = start(last) + size(last) - start(first);
      const gap = (span - sorted.reduce((sum, o) => sum + size(o), 0)) / (sorted.length - 1);
      let cursor = start(first);
      for (const object of sorted) {
        const delta = object === last ? 0 : cursor - start(object); // the last one stays exactly put
        deltas.set(object.id, horizontal ? { dx: delta, dy: 0 } : { dx: 0, dy: delta });
        cursor += size(object) + gap;
      }
    } else {
      const minX = Math.min(...targets.map((o) => o.x));
      const maxX = Math.max(...targets.map((o) => o.x + o.w));
      const minY = Math.min(...targets.map((o) => o.y));
      const maxY = Math.max(...targets.map((o) => o.y + o.h));
      for (const o of targets) {
        const dx =
          mode === 'left'
            ? minX - o.x
            : mode === 'center'
              ? (minX + maxX) / 2 - (o.x + o.w / 2)
              : mode === 'right'
                ? maxX - (o.x + o.w)
                : 0;
        const dy =
          mode === 'top'
            ? minY - o.y
            : mode === 'middle'
              ? (minY + maxY) / 2 - (o.y + o.h / 2)
              : mode === 'bottom'
                ? maxY - (o.y + o.h)
                : 0;
        deltas.set(o.id, { dx, dy });
      }
    }

    // Each target's subtree is disjoint from the others' (nested targets were dropped), so each object moves once.
    const children = childrenIndex(all);
    let moved = 0;
    for (const [id, { dx, dy }] of deltas) {
      if (dx === 0 && dy === 0) continue;
      const subtree = new Set<string>();
      addDescendants(id, children, subtree);
      shift(doc, all, subtree, dx, dy);
      moved++;
    }
    return moved;
  }, origin);
}

function childrenIndex(all: readonly BoardObject[]): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const object of all) {
    if (object.parentId === null) continue;
    const list = children.get(object.parentId);
    if (list) list.push(object.id);
    else children.set(object.parentId, [object.id]);
  }
  return children;
}

/** Adds `id` and everything nested inside it to `into`. Terminates on cycles: each id is visited once. */
function addDescendants(id: string, children: ReadonlyMap<string, string[]>, into: Set<string>): void {
  const stack = [id];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (into.has(current)) continue;
    into.add(current);
    for (const child of children.get(current) ?? []) stack.push(child);
  }
}

function shift(doc: Y.Doc, all: readonly BoardObject[], ids: ReadonlySet<string>, dx: number, dy: number): void {
  if (dx === 0 && dy === 0) return;
  for (const object of all) {
    if (!ids.has(object.id)) continue;
    const map = objectMap(doc, object.id) as Y.Map<unknown>;
    if (dx !== 0) map.set('x', object.x + dx);
    if (dy !== 0) map.set('y', object.y + dy);
  }
}

function nearestSurvivingAncestor(
  parentId: string,
  byId: ReadonlyMap<string, BoardObject>,
  doomed: ReadonlySet<string>,
): string | null {
  const seen = new Set<string>();
  let current: string | null = parentId;
  while (current !== null && doomed.has(current) && !seen.has(current)) {
    seen.add(current);
    current = byId.get(current)?.parentId ?? null;
  }
  return current !== null && !doomed.has(current) && byId.has(current) ? current : null;
}

function restack(doc: Y.Doc, ids: readonly string[], where: 'front' | 'back', { origin }: OperationContext): void {
  doc.transact(() => {
    const wanted = new Set(ids);
    const all = getObjects(doc);
    const selected = all.filter((object) => wanted.has(object.id));
    if (selected.length === 0) return;
    const others = all.filter((object) => !wanted.has(object.id)).map((object) => object.z);
    const keys = where === 'front' ? keysAbove(others, selected.length) : keysBelow(others, selected.length);
    const suffix = clientSuffix(doc.clientID);
    selected.forEach((object, index) => {
      (objectMap(doc, object.id) as Y.Map<unknown>).set('z', makeZ(keys[index] as string, suffix));
    });
  }, origin);
}

/**
 * Restore (section 5): makes the board's objects equal `target` (an older version's objects) as ONE new forward
 * edit. Objects the version did not have are removed, missing ones are recreated with their original ids, and only
 * the fields that differ are written (text by a minimal diff). Never a swap of the binary document: clients that
 * reconnect later merge their own changes into the restored board instead of merging the old content back.
 */
export function restoreObjects(
  doc: Y.Doc,
  target: readonly BoardObject[],
  { origin }: OperationContext,
): { created: number; deleted: number; changed: number } {
  return doc.transact(() => {
    const objects = objectsMap(doc);
    const wanted = new Map(target.map((object) => [object.id, object]));
    let created = 0;
    let deleted = 0;
    let changed = 0;
    for (const id of [...objects.keys()]) {
      if (!wanted.has(id)) {
        objects.delete(id);
        deleted++;
      }
    }
    for (const object of target) {
      const map = objectMap(doc, object.id);
      if (!map) {
        const fresh = new Y.Map<unknown>();
        for (const key of SCALAR_FIELDS) fresh.set(key, object[key]);
        fresh.set('text', new Y.Text(object.text));
        fresh.set('createdBy', object.createdBy);
        objects.set(object.id, fresh);
        created++;
        continue;
      }
      const current = readObject(object.id, map);
      let touched = false;
      for (const key of SCALAR_FIELDS) {
        if (current?.[key] !== object[key]) {
          map.set(key, object[key]);
          touched = true;
        }
      }
      if (current?.text !== object.text) {
        setTextField(map, object.text);
        touched = true;
      }
      if (touched) changed++;
    }
    return { created, deleted, changed };
  }, origin);
}

/** Applies `textEdit` to the object's Y.Text. */
function setTextField(map: Y.Map<unknown>, next: string, cursor?: number): void {
  const ytext = map.get('text');
  if (!(ytext instanceof Y.Text)) {
    map.set('text', new Y.Text(next)); // repair a malformed field
    return;
  }
  const edit = textEdit(ytext.toString(), next, cursor);
  if (!edit) return;
  if (edit.deleteCount > 0) ytext.delete(edit.start, edit.deleteCount);
  if (edit.insert) ytext.insert(edit.start, edit.insert);
}

/**
 * The smallest single edit (delete, then insert at `start`) that turns `previous` into `next`, found from the common
 * prefix and suffix; null when they are equal. With `cursor` (the caret in `next` after the edit), the edit is
 * placed so it ends at the caret, which settles ambiguous cases like repeated letters. The resulting text is the
 * same either way; only where the change sits differs, and that matters when someone else edits concurrently.
 */
export function textEdit(
  previous: string,
  next: string,
  cursor?: number,
): { start: number; deleteCount: number; insert: string } | null {
  if (previous === next) return null;
  const shorter = Math.min(previous.length, next.length);
  let prefix = 0;
  let suffix = 0;
  if (cursor !== undefined && Number.isInteger(cursor) && cursor >= 0 && cursor <= next.length) {
    // The edited region in `next` ends at the caret: the common suffix may not reach before it.
    const maxSuffix = Math.min(shorter, next.length - cursor);
    while (
      suffix < maxSuffix &&
      previous.charCodeAt(previous.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
    )
      suffix++;
    while (prefix < shorter - suffix && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  } else {
    while (prefix < shorter && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
    while (
      suffix < shorter - prefix &&
      previous.charCodeAt(previous.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
    )
      suffix++;
  }
  let start = prefix;
  let endPrevious = previous.length - suffix;
  let endNext = next.length - suffix;
  // Never split a surrogate pair (emoji and other characters outside the Basic Multilingual Plane).
  if (start > 0 && isHighSurrogate(previous.charCodeAt(start - 1))) start--;
  if (endPrevious < previous.length && isLowSurrogate(previous.charCodeAt(endPrevious))) {
    endPrevious++;
    endNext++;
  }
  return { start, deleteCount: endPrevious - start, insert: next.slice(start, endNext) };
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
