import {
  AI_JOB_MESSAGE,
  type AiJobInfo,
  type AiJobMessage,
  type AiWorkerInfo,
  FINAL_AI_JOB_STATES,
} from '@mirro/shared';
import { cancelAiJob, listAiJobs, retryAiJob, startCluster } from '../lib/ai';
import { friendlyError } from '../lib/errors';
import type { BoardSession } from './board-session';

export interface AiJobsSnapshot {
  /** Newest first. */
  jobs: AiJobInfo[];
  /** Which provider the worker runs, and whether it is running; null until the first answer from the server. */
  worker: AiWorkerInfo | null;
  error: string | null;
}

const isFinal = (job: AiJobInfo) => FINAL_AI_JOB_STATES.includes(job.state);

/**
 * The board's AI jobs as everyone on it sees them (section 6: progress is broadcast to everyone on the board). The
 * list comes from the API; every change after that arrives over the board's WebSocket (quick tunnels have no
 * Server-Sent Events), and the list is fetched again after a reconnect so nothing missed meanwhile is lost.
 * Outside React, like the session.
 */
export class AiJobs {
  private readonly byId = new Map<string, AiJobInfo>();
  private snapshot: AiJobsSnapshot = { jobs: [], worker: null, error: null };
  private readonly listeners = new Set<() => void>();
  private readonly finishedListeners = new Set<(job: AiJobInfo) => void>();
  /** Jobs started from this tab: when one finishes, this tab shows its result. */
  private readonly startedHere = new Set<string>();
  private readonly unsubscribe: Array<() => void> = [];
  private wasLive = false;
  private destroyed = false;

  constructor(
    private readonly session: BoardSession,
    private readonly token: string | null,
  ) {
    this.unsubscribe.push(session.onMessage((message) => this.onMessage(message)));
    this.unsubscribe.push(
      session.subscribe(() => {
        const live = session.getSnapshot().state === 'live';
        if (live && !this.wasLive) void this.refresh(); // first connection, and every reconnect
        this.wasLive = live;
      }),
    );
    void this.refresh();
  }

  getSnapshot = (): AiJobsSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A job seen running here has finished (done, failed or cancelled), whoever started it. */
  onFinished(listener: (job: AiJobInfo) => void): () => void {
    this.finishedListeners.add(listener);
    return () => this.finishedListeners.delete(listener);
  }

  wasStartedHere(jobId: string): boolean {
    return this.startedHere.has(jobId);
  }

  async refresh(): Promise<void> {
    try {
      const { jobs, worker } = await listAiJobs(this.session.boardId, this.token);
      if (this.destroyed) return;
      for (const job of jobs) this.upsert(job, false);
      this.update({ worker, error: null });
    } catch (caught) {
      if (!this.destroyed) this.update({ error: friendlyError(caught) });
    }
  }

  async cluster(stickyIds: string[]): Promise<AiJobInfo> {
    const { job } = await startCluster(this.session.boardId, this.token, stickyIds);
    this.startedHere.add(job.id);
    this.upsert(job, true);
    return job;
  }

  async cancel(jobId: string): Promise<void> {
    this.upsert((await cancelAiJob(this.session.boardId, this.token, jobId)).job, true);
  }

  async retry(jobId: string): Promise<void> {
    this.startedHere.add(jobId);
    this.upsert((await retryAiJob(this.session.boardId, this.token, jobId)).job, true);
  }

  destroy(): void {
    this.destroyed = true;
    for (const stop of this.unsubscribe) stop();
  }

  private onMessage(message: unknown): void {
    if ((message as AiJobMessage | undefined)?.type !== AI_JOB_MESSAGE) return;
    const { job } = message as AiJobMessage;
    if (job.boardId === this.session.boardId) this.upsert(job, true);
  }

  /** Keeps the newest version of each job (an answer to an older request may arrive after a broadcast). */
  private upsert(job: AiJobInfo, live: boolean): void {
    const known = this.byId.get(job.id);
    if (known && Date.parse(known.updatedAt) > Date.parse(job.updatedAt)) return;
    this.byId.set(job.id, job);
    const jobs = [...this.byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    this.update({ jobs });
    if (live && isFinal(job) && (!known || !isFinal(known))) {
      for (const listener of this.finishedListeners) listener(job);
    }
  }

  private update(change: Partial<AiJobsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}
