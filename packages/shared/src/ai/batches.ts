import * as Y from 'yjs';
import type { BoardObject } from '../board/types';
import type { AiJobKind, AiProviderName } from './jobs';

/**
 * `aiBatches` (section 4 and section 6, "Undo for everyone"): one record per applied AI result, written in the same
 * transaction as the result itself. It says who asked, what kind, which objects the AI created (with their text at
 * creation) and, for every field it changed, the value before and after. Undo applies the inverse from this record,
 * so it works for anyone and after a reload (see `undo.ts`). Each record is its own Y.Map, so its status changes
 * without rewriting the rest.
 */
export interface AiBatchChange {
  id: string;
  field: string;
  before: unknown;
  after: unknown;
}

export interface AiBatch {
  id: string;
  kind: AiJobKind;
  status: 'applied' | 'undone';
  requestedBy: string | null;
  requestedByName: string | null;
  provider: AiProviderName;
  createdAt: number;
  created: string[];
  /** Each created object's text when the AI made it: undo keeps an object whose text people have edited since. */
  createdText: Record<string, string>;
  changes: AiBatchChange[];
  summary: string;
  /** Who undid it last, and when (null while applied). */
  undoneBy: string | null;
  undoneByName: string | null;
  undoneAt: number | null;
  /** The created objects the last undo removed, as they were, so Redo can put them back. */
  removed: BoardObject[];
  /** What the AI produced, for the panel (a summary with its sources); null for kinds that need none. */
  result: unknown;
}

/** @internal For this package's operations. */
export function aiBatchesMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>('aiBatches');
}

/** @internal Writes a new batch record (inside the caller's transaction). */
export function writeAiBatch(
  doc: Y.Doc,
  batch: Pick<
    AiBatch,
    'id' | 'kind' | 'requestedBy' | 'requestedByName' | 'provider' | 'created' | 'createdText' | 'changes' | 'summary'
  > & { result?: unknown },
): void {
  const record = new Y.Map<unknown>();
  record.set('kind', batch.kind);
  record.set('status', 'applied');
  record.set('requestedBy', batch.requestedBy);
  record.set('requestedByName', batch.requestedByName);
  record.set('provider', batch.provider);
  record.set('createdAt', Date.now());
  record.set('created', batch.created);
  record.set('createdText', batch.createdText);
  record.set('changes', batch.changes);
  record.set('summary', batch.summary);
  record.set('result', batch.result ?? null);
  aiBatchesMap(doc).set(batch.id, record);
}

const asRecord = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** One batch, read defensively (an editor's modified client could write anything), or undefined. */
export function getAiBatch(doc: Y.Doc, id: string): AiBatch | undefined {
  const record = aiBatchesMap(doc).get(id);
  if (!(record instanceof Y.Map)) return undefined;
  const list = <T>(key: string): T[] => (Array.isArray(record.get(key)) ? (record.get(key) as T[]) : []);
  const undoneAt = record.get('undoneAt');
  return {
    id,
    kind: record.get('kind') as AiJobKind,
    status: record.get('status') === 'undone' ? 'undone' : 'applied',
    requestedBy: asString(record.get('requestedBy')),
    requestedByName: asString(record.get('requestedByName')),
    provider: record.get('provider') as AiProviderName,
    createdAt: Number(record.get('createdAt') ?? 0),
    created: list<string>('created').filter((value) => typeof value === 'string'),
    createdText: asRecord(record.get('createdText')),
    changes: list<AiBatchChange>('changes'),
    summary: String(record.get('summary') ?? ''),
    undoneBy: asString(record.get('undoneBy')),
    undoneByName: asString(record.get('undoneByName')),
    undoneAt: typeof undoneAt === 'number' ? undoneAt : null,
    removed: list<BoardObject>('removed'),
    result: record.get('result') ?? null,
  };
}

/** Every batch, newest first. */
export function listAiBatches(doc: Y.Doc): AiBatch[] {
  return [...aiBatchesMap(doc).keys()]
    .map((id) => getAiBatch(doc, id))
    .filter((batch): batch is AiBatch => batch !== undefined)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Calls `listener` after any batch is added, undone or redone (by anyone). Returns the unsubscribe function. */
export function observeAiBatches(doc: Y.Doc, listener: () => void): () => void {
  const map = aiBatchesMap(doc);
  const handler = () => listener();
  map.observeDeep(handler);
  return () => map.unobserveDeep(handler);
}
