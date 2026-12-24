import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObjects } from './document';
import {
  bringToFront,
  createObject,
  deleteObjects,
  moveObjects,
  OperationError,
  sendToBack,
  setText,
  updateObject,
} from './operations';
import { OBJECT_TYPES } from './types';

/**
 * Section 8: "several replicas make random edits, exchange them in random order and with duplicates, and must end
 * identical". Each run is seeded, so a failure prints a seed that reproduces it exactly.
 */

/** Small deterministic PRNG (mulberry32). */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: readonly T[]): T | undefined => items[int(items.length)];
  return { next, int, pick };
}

interface Replica {
  doc: Y.Doc;
  /** Updates this replica produced, to be delivered to the others. */
  outbox: Uint8Array[];
}

function randomEdit(replica: Replica, rng: ReturnType<typeof random>): void {
  const { doc } = replica;
  const ids = getObjects(doc).map((object) => object.id);
  const id = rng.pick(ids);
  const frames = getObjects(doc)
    .filter((object) => object.type === 'frame')
    .map((object) => object.id);
  const ctx = { origin: 'random' };
  const coordinate = () => rng.int(2000) - 1000;
  try {
    switch (rng.int(9)) {
      case 0:
      case 1: {
        const type = rng.pick(OBJECT_TYPES) ?? 'sticky';
        createObject(doc, { type, x: coordinate(), y: coordinate(), w: rng.int(300), h: rng.int(300), text: 'n' }, ctx);
        break;
      }
      case 2:
        if (id) updateObject(doc, id, { x: coordinate(), y: coordinate() }, ctx);
        break;
      case 3:
        if (id) updateObject(doc, id, { color: rng.pick(['yellow', 'blue', 'green']) ?? null, w: rng.int(400) }, ctx);
        break;
      case 4: {
        if (!id) break;
        const current = getObjects(doc).find((object) => object.id === id)?.text ?? '';
        const at = rng.int(current.length + 1);
        const edited =
          rng.next() < 0.5
            ? current.slice(0, at) + 'xyz'[rng.int(3)] + current.slice(at)
            : current.slice(0, at) + current.slice(at + 1);
        setText(doc, id, edited, ctx);
        break;
      }
      case 5:
        if (id) deleteObjects(doc, [id], ctx);
        break;
      case 6:
        if (id) moveObjects(doc, [id], rng.int(50) - 25, rng.int(50) - 25, ctx);
        break;
      case 7:
        if (id) updateObject(doc, id, { parentId: rng.next() < 0.3 ? null : (rng.pick(frames) ?? null) }, ctx);
        break;
      case 8:
        if (id) (rng.next() < 0.5 ? bringToFront : sendToBack)(doc, [id], ctx);
        break;
    }
  } catch (error) {
    // Some random edits are invalid on this replica (a parent inside the object, a connector-only field...).
    if (!(error instanceof OperationError)) throw error;
  }
}

function runScenario(seed: number, replicaCount: number, steps: number) {
  const rng = random(seed);
  const replicas: Replica[] = Array.from({ length: replicaCount }, () => {
    const replica: Replica = { doc: new Y.Doc(), outbox: [] };
    replica.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'delivery') replica.outbox.push(update);
    });
    return replica;
  });
  // Every update ever produced, so the final round can deliver everything, duplicates included.
  const everything: Uint8Array[] = [];

  for (let step = 0; step < steps; step++) {
    const replica = rng.pick(replicas) as Replica;
    if (rng.next() < 0.6) {
      randomEdit(replica, rng);
    } else {
      // Deliver some pending updates from one replica to another, in random order, sometimes twice.
      const source = rng.pick(replicas) as Replica;
      const pending = source.outbox.splice(0, rng.int(source.outbox.length + 1));
      everything.push(...pending);
      const target = rng.pick(replicas) as Replica;
      const shuffled = pending.sort(() => rng.next() - 0.5);
      for (const update of shuffled) {
        Y.applyUpdate(target.doc, update, 'delivery');
        if (rng.next() < 0.2) Y.applyUpdate(target.doc, update, 'delivery'); // duplicate
      }
    }
  }

  // Final round: everyone receives everything, shuffled, with duplicates.
  for (const replica of replicas) everything.push(...replica.outbox.splice(0));
  for (const replica of replicas) {
    const shuffled = [...everything, ...everything.filter(() => rng.next() < 0.3)].sort(() => rng.next() - 0.5);
    for (const update of shuffled) Y.applyUpdate(replica.doc, update, 'delivery');
  }
  return replicas.map((replica) => replica.doc);
}

describe('randomised convergence', () => {
  const seeds = Array.from({ length: 30 }, (_, index) => 1_000 + index);

  it.each(seeds)('seed %i: 4 replicas, 300 steps, random delivery order with duplicates, end identical', (seed) => {
    const docs = runScenario(seed, 4, 300);
    const [first, ...rest] = docs.map((doc) => JSON.stringify(getObjects(doc)));
    for (const other of rest) expect(other).toBe(first);
    const vectors = docs.map((doc) => Y.encodeStateVector(doc).join(','));
    expect(new Set(vectors).size).toBe(1);
  });

  it('the scenarios are not trivial: objects survive and edits happen', () => {
    const [doc] = runScenario(4242, 4, 300);
    expect(getObjects(doc as Y.Doc).length).toBeGreaterThan(3);
  });

  it('control: one undelivered edit is detected, so the comparison above is not vacuous', () => {
    const [a, b] = runScenario(4242, 2, 200) as [Y.Doc, Y.Doc];
    expect(JSON.stringify(getObjects(a))).toBe(JSON.stringify(getObjects(b)));
    createObject(a, { type: 'sticky', x: 0, y: 0, w: 1, h: 1, text: 'only on a' }, { origin: 'control' });
    expect(JSON.stringify(getObjects(a))).not.toBe(JSON.stringify(getObjects(b)));
  });
});
