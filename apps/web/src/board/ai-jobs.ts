import {
  AI_JOB_MESSAGE,
  type AiBatch,
  type AiJobInfo,
  type AiJobMessage,
  type AiWorkerInfo,
  type CreateAiJob,
  FINAL_AI_JOB_STATES,
  getAiBatch,
  observeAiBatches,
} from '@mirro/shared';
import { cancelAiJob, listAiJobs, retryAiJob, startAiJob, uploadVoice } from '../lib/ai';
import { friendlyError } from '../lib/errors';
import type { BoardSession } from './board-session';

export interface AiJobsSnapshot {
  /** Newest first. */
  jobs: AiJobInfo[];
  /** Which provider the worker runs, and whether it is running; null until the first answer from the server. */
  worker: AiWorkerInfo | null;
  error: string | null;
  /** The applied results, from the board itself: undone or not, by whom (live for everyone, and after a reload). */
  batches: Record<string, AiBatch>;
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
  private snapshot: AiJobsSnapshot = { jobs: [], worker: null, error: null, batches: {} };
  private readonly listeners = new Set<() => void>();
  private readonly finishedListeners = new Set<(job: AiJobInfo) => void>();
  /** Jobs started from this tab: when one finishes, this tab shows its result. */
  private readonly startedHere = new Set<string>();
  /** Voice jobs whose ideas were added here, and how many (the preview then says so). */
  private readonly ideasAdded = new Map<string, number>();
  private readonly unsubscribe: Array<() => void> = [];
  private wasLive = false;
  private destroyed = false;

  constructor(
    private readonly session: BoardSession,
    private readonly token: string | null,
  ) {
    this.unsubscribe.push(session.onMessage((message) => this.onMessage(message)));
    this.unsubscribe.push(observeAiBatches(session.doc, () => this.readBatches()));
    this.readBatches();
    this.unsubscribe.push(
      session.subscribe(() => {
        const live = session.getSnapshot().state === 'live';
        // First connection, and every reconnect. Not before: the board itself loads first (the server reads the
        // list from the same database, and the first complete draw should not wait behind it).
        if (live && !this.wasLive) void this.refresh();
        this.wasLive = live;
      }),
    );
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

  /** Starts any AI job (cluster, diagram, summary); this tab then shows its result when it is done. */
  async start(request: CreateAiJob): Promise<AiJobInfo> {
    const { job } = await startAiJob(this.session.boardId, this.token, request);
    this.startedHere.add(job.id);
    this.upsert(job, true);
    return job;
  }

  /** Voice to stickies: uploads the recording; this tab then previews the ideas. */
  async startVoice(audio: Blob): Promise<AiJobInfo> {
    const { job } = await uploadVoice(this.session.boardId, this.token, audio);
    this.startedHere.add(job.id);
    this.upsert(job, true);
    return job;
  }

  addedIdeas(jobId: string): number | undefined {
    return this.ideasAdded.get(jobId);
  }

  markIdeasAdded(jobId: string, count: number): void {
    this.ideasAdded.set(jobId, count);
    this.update({});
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

  /** The batch record of each job we know, read again whenever any batch changes. */
  private readBatches(): void {
    const batches: Record<string, AiBatch> = {};
    for (const id of new Set([...this.byId.keys(), ...Object.keys(this.snapshot.batches)])) {
      const batch = getAiBatch(this.session.doc, id);
      if (batch) batches[id] = batch;
    }
    this.update({ batches });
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
    if (isFinal(job)) this.readBatches();
    if (live && isFinal(job) && (!known || !isFinal(known))) {
      for (const listener of this.finishedListeners) listener(job);
    }
  }

  private update(change: Partial<AiJobsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}
