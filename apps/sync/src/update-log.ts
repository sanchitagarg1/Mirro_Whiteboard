import type { Logger } from '@mirro/runtime';
import * as Y from 'yjs';

/**
 * Group commit for Yjs updates (section 1: "Acknowledge a write only after its Yjs update is durably stored in
 * Postgres. Batch concurrent updates per board into one insert about every 25 to 50 ms").
 *
 * - `enqueue` is called synchronously from the document's update event, so by the time an operation's transaction
 *   returns, its update is already queued. Nothing can slip between "applied" and "queued".
 * - The first update for a board starts a timer (`flushDelayMs`, default 30 ms). Everything that arrives before it
 *   fires is merged with `Y.mergeUpdates` into ONE row and written with ONE insert.
 * - `flushed(board)` resolves when everything queued for that board so far is committed; the REST API awaits it
 *   before answering. If the insert fails it rejects, so the API never acknowledges a write that is not stored.
 * - Updates that arrive while an insert is running wait for it, then go in the next insert straight away (they
 *   have already waited). One insert per board at a time keeps rows in order.
 * - A failed insert keeps its updates queued and retries with backoff (1 s, 2 s, ... up to 15 s): the document still
 *   has the change, and losing it is not acceptable.
 */
export interface UpdateLogOptions {
  append(boardId: string, update: Uint8Array): Promise<void>;
  logger: Logger;
  flushDelayMs?: number;
}

interface Waiter {
  resolve(): void;
  reject(error: unknown): void;
}

interface BoardQueue {
  pending: Uint8Array[];
  /** Waiting for the updates currently in `pending`. */
  waiters: Waiter[];
  /** The insert in progress, if any. */
  inFlight: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  failures: number;
}

export type UpdateLog = ReturnType<typeof createUpdateLog>;

export function createUpdateLog({ append, logger, flushDelayMs = 30 }: UpdateLogOptions) {
  const queues = new Map<string, BoardQueue>();
  const log = logger.child({ module: 'update-log' });

  function queueFor(boardId: string): BoardQueue {
    let queue = queues.get(boardId);
    if (!queue) {
      queue = { pending: [], waiters: [], inFlight: null, timer: null, failures: 0 };
      queues.set(boardId, queue);
    }
    return queue;
  }

  function schedule(boardId: string, queue: BoardQueue, delayMs: number): void {
    if (queue.timer || queue.inFlight || queue.pending.length === 0) return;
    queue.timer = setTimeout(() => {
      queue.timer = null;
      void drain(boardId, queue);
    }, delayMs);
  }

  /** Writes everything pending, batch after batch, until the queue is empty or an insert fails. */
  function drain(boardId: string, queue: BoardQueue): Promise<void> {
    if (queue.inFlight) return queue.inFlight;
    if (queue.timer) {
      clearTimeout(queue.timer);
      queue.timer = null;
    }
    queue.inFlight = (async () => {
      while (queue.pending.length > 0) {
        const batch = queue.pending.splice(0);
        const waiters = queue.waiters.splice(0);
        const merged = batch.length === 1 ? (batch[0] as Uint8Array) : Y.mergeUpdates(batch);
        const started = performance.now();
        try {
          await append(boardId, merged);
        } catch (error) {
          queue.pending.unshift(...batch); // keep them: retry later
          queue.failures += 1;
          const retryMs = Math.min(1_000 * 2 ** (queue.failures - 1), 15_000);
          log.error(
            { err: error, boardId, updates: batch.length, retryMs },
            'could not store board updates; will retry',
          );
          for (const waiter of waiters) waiter.reject(error);
          queue.inFlight = null;
          schedule(boardId, queue, retryMs);
          return;
        }
        queue.failures = 0;
        log.debug(
          { boardId, updates: batch.length, bytes: merged.byteLength, ms: Math.round(performance.now() - started) },
          'stored board updates',
        );
        for (const waiter of waiters) waiter.resolve();
      }
      queue.inFlight = null;
      if (queue.waiters.length === 0 && !queue.timer) queues.delete(boardId);
    })();
    return queue.inFlight;
  }

  return {
    enqueue(boardId: string, update: Uint8Array): void {
      const queue = queueFor(boardId);
      queue.pending.push(update);
      schedule(boardId, queue, flushDelayMs);
    },

    /** Resolves when every update queued for `boardId` so far is stored; rejects if storing it failed. */
    flushed(boardId: string): Promise<void> {
      const queue = queues.get(boardId);
      if (!queue) return Promise.resolve();
      if (queue.pending.length > 0) {
        return new Promise<void>((resolve, reject) => queue.waiters.push({ resolve, reject }));
      }
      return queue.inFlight ?? Promise.resolve();
    },

    /** Stores everything pending for `boardId` now (before a document unloads). */
    async flush(boardId: string): Promise<void> {
      const queue = queues.get(boardId);
      if (!queue) return;
      if (queue.inFlight) await queue.inFlight.catch(() => {});
      if (queue.pending.length > 0) await drain(boardId, queue);
    },

    /** Stores everything pending for every board now (clean shutdown, section 3). */
    async flushAll(): Promise<void> {
      await Promise.all([...queues.keys()].map((boardId) => this.flush(boardId)));
    },

    /**
     * Forgets everything queued for a board that no longer exists (an expired eval board), so it is not retried
     * forever against a missing row. Waiters are rejected: nothing was stored for them.
     */
    discard(boardId: string): void {
      const queue = queues.get(boardId);
      if (!queue) return;
      if (queue.timer) clearTimeout(queue.timer);
      for (const waiter of queue.waiters.splice(0)) waiter.reject(new Error(`board ${boardId} was deleted`));
      queue.pending.length = 0;
      queues.delete(boardId);
    },

    /** Updates not yet stored, across all boards. */
    get pendingCount(): number {
      let count = 0;
      for (const queue of queues.values()) count += queue.pending.length;
      return count;
    },
  };
}
