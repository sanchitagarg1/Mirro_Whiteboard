import * as Y from 'yjs';
import type { CreateObjectInput } from './validation';

/** Test-only helpers. Not exported from the package. */

export const LOCAL = 'test';

export function sticky(overrides: Partial<CreateObjectInput> = {}): CreateObjectInput {
  return { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: '', ...overrides };
}

/** Brings every replica up to date with every other (what the sync server does). */
export function syncAll(...docs: Y.Doc[]): void {
  for (const from of docs) {
    for (const to of docs) {
      if (from !== to) Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'sync');
    }
  }
}

/** Two replicas that start from the same state. */
export function twoReplicas(setup?: (doc: Y.Doc) => void): [Y.Doc, Y.Doc] {
  const a = new Y.Doc();
  const b = new Y.Doc();
  setup?.(a);
  syncAll(a, b);
  return [a, b];
}
