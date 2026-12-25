import type { Logger } from '@mirro/runtime';
import type { AiJobKind } from '@mirro/shared';
import { type AiProvider, AiUnavailableError, sleep as realSleep, type SleepFn } from './ai/provider';
import { type JobContext, runAiTask } from './ai/tasks';
import type { Transcriber } from './ai/transcribe';
import type { InternalClient, InternalResponse } from './internal-client';

interface ClaimedJob {
  job: { id: string; kind: AiJobKind; attempts: number };
  context: JobContext;
}

/** Why a running job stopped early: someone pressed Cancel, or this worker is shutting down. */
class JobStopped extends Error {
  constructor(readonly why: 'cancelled' | 'shutdown') {
    super(why);
  }
}

export interface JobRunnerOptions {
  client: InternalClient;
  provider: AiProvider;
  /** Unique per worker process: the lease names it. */
  workerId: string;
  logger: Logger;
  /** Wait between claims while there is nothing to do. */
  pollMs?: number;
  /** Lease renewals while a job runs. The server's lease is 30 s, so a few may be lost without losing the job. */
  heartbeatMs?: number;
  batchSize?: number;
  sleep?: SleepFn;
  /** Speech to text for voice jobs; null when no provider can transcribe (an honest failure, never the demo). */
  transcriber?: Transcriber | null;
}

/**
 * The worker's job loop (section 6). Claim a job through the internal API, keep its lease alive with heartbeats
 * (which also say whether it was cancelled), ask the model, and hand the answer to the server, which applies it.
 * When every provider fails, the job fails with an honest message. A worker that stops cleanly hands its job back;
 * one that dies loses its lease, and the job is taken again.
 */
export function createJobRunner({
  client,
  provider,
  workerId,
  logger,
  pollMs = 1_000,
  heartbeatMs = 10_000,
  batchSize,
  sleep = realSleep,
  transcriber = null,
}: JobRunnerOptions) {
  let stopped = false;
  let running: Promise<void> | undefined;
  let current: AbortController | undefined;
  const idle = new AbortController();
  let reachable: boolean | undefined;

  /** Claims one job and runs it to the end. False when there was nothing to do. */
  async function runOnce(): Promise<boolean> {
    const claim = await client.post('/internal/ai/claim', { workerId, provider: provider.name });
    if (claim.status !== 200) throw new Error(`the server answered HTTP ${claim.status} when asked for work`);
    const claimed = claim.body as ClaimedJob | { job: null };
    if (!claimed.job) return false;
    await runJob(claimed as ClaimedJob);
    return true;
  }

  async function runJob({ job, context }: ClaimedJob): Promise<void> {
    const log = logger.child({ jobId: job.id, kind: job.kind });
    const path = `/internal/ai/jobs/${job.id}`;
    const controller = new AbortController();
    current = controller;
    let beating: Promise<void> = Promise.resolve();
    const beat = () => {
      beating = (async () => {
        try {
          const answer = await client.post(`${path}/heartbeat`, {
            workerId,
            provider: provider.name,
            state: 'thinking',
          });
          if (answer.status === 409) controller.abort(new JobStopped('cancelled'));
        } catch (error) {
          // The server may be restarting. Keep working: the lease covers a short outage.
          log.warn({ err: error }, 'AI job heartbeat failed; carrying on');
        }
      })();
      return beating;
    };

    log.info({ attempt: job.attempts }, 'AI job started');
    await beat();
    const timer = setInterval(() => void beat(), heartbeatMs);
    try {
      controller.signal.throwIfAborted();
      const { output, provider: used } = await runAiTask(job.kind, context, provider, {
        signal: controller.signal,
        batchSize,
        transcriber,
      });
      clearInterval(timer);
      await beating; // a late heartbeat must never overtake the result
      controller.signal.throwIfAborted();
      const answer = await deliver(`${path}/result`, { workerId, provider: used, output }, log);
      const body = answer?.body as { ok?: boolean; error?: string } | undefined;
      if (answer?.status === 409) log.info('AI job was cancelled before its result could be applied');
      else if (body?.ok) log.info({ provider: used }, 'AI job done');
      else if (answer)
        log.warn({ error: body?.error, status: answer.status }, 'the server did not apply the AI result');
    } catch (error) {
      clearInterval(timer);
      await beating;
      if (controller.signal.aborted) {
        const why = controller.signal.reason instanceof JobStopped ? controller.signal.reason.why : 'cancelled';
        if (why === 'shutdown') {
          await client.post(`${path}/release`, { workerId, provider: provider.name }).catch(() => undefined);
          log.info('worker stopping: AI job handed back');
        } else {
          log.info('AI job cancelled; stopped working on it');
        }
        return;
      }
      const message =
        error instanceof AiUnavailableError ? error.message : 'The AI job failed unexpectedly. Try again.';
      if (error instanceof AiUnavailableError) log.warn({ error: message }, 'AI job failed: no provider could answer');
      else log.error({ err: error }, 'AI job failed');
      await deliver(`${path}/fail`, { workerId, provider: provider.name, error: message }, log);
    } finally {
      clearInterval(timer);
      current = undefined;
    }
  }

  /**
   * Hands an answer to the server, retrying while it is unreachable (a restart). If it stays down, the lease runs out
   * and the job is taken again later; the batch id keeps a second apply from happening.
   */
  async function deliver(path: string, body: unknown, log: Logger): Promise<InternalResponse | undefined> {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        return await client.post(path, body);
      } catch (error) {
        log.warn({ err: error, attempt }, 'cannot reach the server to report the AI job; retrying');
        await sleep(attempt * 2_000);
      }
    }
    return undefined;
  }

  async function loop(): Promise<void> {
    while (!stopped) {
      let worked = false;
      try {
        worked = await runOnce();
        if (reachable === false) logger.info('AI jobs: the server is reachable again');
        reachable = true;
      } catch (error) {
        // Before the first contact this is normal under `npm run dev` (the heartbeat already says it is waiting).
        if (reachable === true) logger.warn({ err: error }, 'AI jobs: cannot reach the server; will keep trying');
        if (reachable !== undefined) reachable = false;
      }
      if (!worked && !stopped) await sleep(pollMs, idle.signal).catch(() => undefined);
    }
  }

  return {
    start(): void {
      running ??= loop();
    },
    /** Stops claiming, hands a running job back, and waits for the loop to finish. */
    async stop(): Promise<void> {
      stopped = true;
      idle.abort();
      current?.abort(new JobStopped('shutdown'));
      await running;
    },
    /** One claim-and-run, for tests. */
    runOnce,
  };
}
