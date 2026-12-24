import type { Logger } from 'pino';

export interface ShutdownStep {
  name: string;
  run: () => Promise<void> | void;
}

export interface ShutdownOptions {
  logger: Logger;
  /** Run in order. Later steps still run if an earlier one fails, so the database is always closed. */
  steps: ShutdownStep[];
  /** Hard limit: if the steps take longer, exit anyway rather than hang forever. */
  timeoutMs?: number;
  exit?: (code: number) => void;
}

/**
 * Clean shutdown (section 3): stop accepting work, finish what is in flight, save pending edits, close the
 * database, then exit. Returns the function to call with the reason (usually the signal name).
 * A second call while shutting down exits immediately, so a second Ctrl+C always works.
 */
export function createShutdown({ logger, steps, timeoutMs = 10_000, exit = process.exit }: ShutdownOptions) {
  let started = false;

  return async function shutdown(reason: string): Promise<void> {
    if (started) {
      logger.warn({ reason }, 'second shutdown request: exiting immediately');
      exit(1);
      return;
    }
    started = true;
    logger.info({ reason }, 'shutting down');

    const timer = setTimeout(() => {
      logger.error({ timeoutMs }, 'shutdown did not finish in time; exiting');
      exit(1);
    }, timeoutMs);
    timer.unref();

    let failed = false;
    for (const step of steps) {
      try {
        await step.run();
        logger.debug({ step: step.name }, 'shutdown step finished');
      } catch (error) {
        failed = true;
        logger.error({ err: error, step: step.name }, 'shutdown step failed');
      }
    }
    clearTimeout(timer);
    logger.info({ failed }, 'shutdown complete');
    exit(failed ? 1 : 0);
  };
}
