import * as Y from 'yjs';
import type { AiJobKind, AiProviderName } from './jobs';

/**
 * `aiBatches` (section 4 and section 6, "Undo for everyone"): one record per applied AI result, written in the same
 * transaction as the result itself. It says who asked, what kind, which objects the AI created and, for every field
 * it changed, the value before and after. Undo (P5, later step) applies the inverse from this record, so it works for
 * anyone and after a reload. Each record is its own Y.Map, so its status changes without rewriting the rest.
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
  changes: AiBatchChange[];
  summary: string;
}

/** @internal For this package's operations. */
export function aiBatchesMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>('aiBatches');
}

/** @internal Writes a new batch record (inside the caller's transaction). */
export function writeAiBatch(doc: Y.Doc, batch: Omit<AiBatch, 'status' | 'createdAt'>): void {
  const record = new Y.Map<unknown>();
  record.set('kind', batch.kind);
  record.set('status', 'applied');
  record.set('requestedBy', batch.requestedBy);
  record.set('requestedByName', batch.requestedByName);
  record.set('provider', batch.provider);
  record.set('createdAt', Date.now());
  record.set('created', batch.created);
  record.set('changes', batch.changes);
  record.set('summary', batch.summary);
  aiBatchesMap(doc).set(batch.id, record);
}

/** One batch, read defensively, or undefined. */
export function getAiBatch(doc: Y.Doc, id: string): AiBatch | undefined {
  const record = aiBatchesMap(doc).get(id);
  if (!(record instanceof Y.Map)) return undefined;
  const status = record.get('status');
  return {
    id,
    kind: record.get('kind') as AiJobKind,
    status: status === 'undone' ? 'undone' : 'applied',
    requestedBy: (record.get('requestedBy') as string | null) ?? null,
    requestedByName: (record.get('requestedByName') as string | null) ?? null,
    provider: record.get('provider') as AiProviderName,
    createdAt: Number(record.get('createdAt') ?? 0),
    created: Array.isArray(record.get('created')) ? (record.get('created') as string[]) : [],
    changes: Array.isArray(record.get('changes')) ? (record.get('changes') as AiBatchChange[]) : [],
    summary: String(record.get('summary') ?? ''),
  };
}

/** Every batch, newest first. */
export function listAiBatches(doc: Y.Doc): AiBatch[] {
  return [...aiBatchesMap(doc).keys()]
    .map((id) => getAiBatch(doc, id))
    .filter((batch): batch is AiBatch => batch !== undefined)
    .sort((a, b) => b.createdAt - a.createdAt);
}
