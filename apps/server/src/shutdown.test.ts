import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createShutdown } from './shutdown';

const logger = pino({ level: 'silent' });

describe('createShutdown', () => {
  it('runs every step in order and exits 0', async () => {
    const calls: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown({
      logger,
      exit,
      steps: [
        { name: 'a', run: () => void calls.push('a') },
        { name: 'b', run: async () => void calls.push('b') },
      ],
    });
    await shutdown('SIGTERM');
    expect(calls).toEqual(['a', 'b']);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('keeps going after a failed step (the database still closes) and exits 1', async () => {
    const calls: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown({
      logger,
      exit,
      steps: [
        {
          name: 'flush',
          run: () => {
            throw new Error('disk full');
          },
        },
        { name: 'close database', run: () => void calls.push('closed') },
      ],
    });
    await shutdown('SIGTERM');
    expect(calls).toEqual(['closed']);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('exits immediately with 1 on a second request while still shutting down', async () => {
    const exit = vi.fn();
    let finishStep: () => void = () => {};
    const shutdown = createShutdown({
      logger,
      exit,
      steps: [{ name: 'slow', run: () => new Promise<void>((resolve) => (finishStep = resolve)) }],
    });
    const first = shutdown('SIGINT');
    await shutdown('SIGINT');
    expect(exit).toHaveBeenCalledWith(1);
    finishStep();
    await first;
  });

  it('exits 1 when steps exceed the timeout', async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const shutdown = createShutdown({
      logger,
      exit,
      timeoutMs: 1_000,
      steps: [{ name: 'hangs', run: () => new Promise<void>(() => {}) }],
    });
    void shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    vi.useRealTimers();
  });
});
