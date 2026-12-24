import { createLogger } from '@mirro/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createUpdateLog } from './update-log';

const logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');

/** A fake database: records each insert and lets the test decide when (and whether) it commits. */
function fakeStore() {
  const inserts: Array<{ boardId: string; update: Uint8Array; commit(): void; fail(error: Error): void }> = [];
  const append = (boardId: string, update: Uint8Array) =>
    new Promise<void>((resolve, reject) => inserts.push({ boardId, update, commit: resolve, fail: reject }));
  return { inserts, append };
}

/** A real Yjs update that sets `key` in a map, as an editor would produce. */
function updateSetting(key: string): Uint8Array {
  const doc = new Y.Doc();
  let captured: Uint8Array = new Uint8Array();
  doc.on('update', (update: Uint8Array) => {
    captured = update;
  });
  doc.getMap('m').set(key, key);
  return captured;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('update log (group commit)', () => {
  it('merges updates that arrive within the window into one insert, and acknowledges only after it commits', async () => {
    const store = fakeStore();
    const log = createUpdateLog({ append: store.append, logger, flushDelayMs: 30 });
    let acknowledged = false;
    for (const key of ['a', 'b', 'c']) log.enqueue('board-1', updateSetting(key));
    void log.flushed('board-1').then(() => (acknowledged = true));

    await vi.advanceTimersByTimeAsync(29);
    expect(store.inserts).toHaveLength(0); // still collecting
    await vi.advanceTimersByTimeAsync(1);
    expect(store.inserts).toHaveLength(1); // one insert for all three
    expect(acknowledged).toBe(false); // not committed yet

    store.inserts[0]?.commit();
    await vi.advanceTimersByTimeAsync(0);
    expect(acknowledged).toBe(true);

    const merged = new Y.Doc();
    Y.applyUpdate(merged, store.inserts[0]?.update as Uint8Array);
    expect(merged.getMap('m').toJSON()).toEqual({ a: 'a', b: 'b', c: 'c' });
  });

  it('keeps boards separate', async () => {
    const store = fakeStore();
    const log = createUpdateLog({ append: store.append, logger, flushDelayMs: 30 });
    log.enqueue('board-1', updateSetting('a'));
    log.enqueue('board-2', updateSetting('b'));
    await vi.advanceTimersByTimeAsync(30);
    expect(store.inserts.map((insert) => insert.boardId).sort()).toEqual(['board-1', 'board-2']);
  });

  it('updates arriving during an insert go into the next insert right after it', async () => {
    const store = fakeStore();
    const log = createUpdateLog({ append: store.append, logger, flushDelayMs: 30 });
    log.enqueue('b', updateSetting('first'));
    await vi.advanceTimersByTimeAsync(30);
    log.enqueue('b', updateSetting('second'));
    const second = log.flushed('b');
    expect(store.inserts).toHaveLength(1); // one at a time per board
    store.inserts[0]?.commit();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.inserts).toHaveLength(2); // no extra 30 ms wait
    store.inserts[1]?.commit();
    await expect(second).resolves.toBeUndefined();
  });

  it('a failed insert rejects its waiters (no false acknowledgement) and retries the same updates', async () => {
    const store = fakeStore();
    const log = createUpdateLog({ append: store.append, logger, flushDelayMs: 30 });
    log.enqueue('b', updateSetting('x'));
    const waiting = log.flushed('b');
    await vi.advanceTimersByTimeAsync(30);
    store.inserts[0]?.fail(new Error('database down'));
    await expect(waiting).rejects.toThrow('database down');
    expect(log.pendingCount).toBe(1); // still queued

    await vi.advanceTimersByTimeAsync(1_000); // first retry after 1 s
    expect(store.inserts).toHaveLength(2);
    expect(store.inserts[1]?.update).toEqual(store.inserts[0]?.update);
    const after = log.flushed('b');
    store.inserts[1]?.commit();
    await vi.advanceTimersByTimeAsync(0);
    await expect(after).resolves.toBeUndefined();
    expect(log.pendingCount).toBe(0);
  });

  it('flushed() resolves at once when nothing is pending', async () => {
    const log = createUpdateLog({ append: fakeStore().append, logger });
    await expect(log.flushed('nothing')).resolves.toBeUndefined();
  });

  it('flushAll writes everything now, without waiting for the timer (clean shutdown)', async () => {
    const store = fakeStore();
    const log = createUpdateLog({ append: store.append, logger, flushDelayMs: 30 });
    log.enqueue('a', updateSetting('1'));
    log.enqueue('b', updateSetting('2'));
    const done = log.flushAll();
    expect(store.inserts).toHaveLength(2);
    for (const insert of store.inserts) insert.commit();
    await expect(done).resolves.toBeUndefined();
  });
});
