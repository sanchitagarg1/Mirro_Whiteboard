import {
  type AiJobInfo,
  type AiJobKind,
  type AiJobState,
  type AiProviderName,
  FINAL_AI_JOB_STATES,
  newId,
} from '@mirro/shared';
import { and, asc, desc, eq, inArray, lt, notInArray, or, sql } from 'drizzle-orm';
import type { Db } from './client';
import { aiJobAudio, aiJobs } from './schema';

export type AiJobRow = typeof aiJobs.$inferSelect;

/** A job interrupted this many times (its worker died with it) fails instead of being taken again. */
export const MAX_AI_JOB_ATTEMPTS = 3;
/** States a worker holds under a lease (the worker reads, thinks; the server arranges). */
const RUNNING: AiJobState[] = ['reading', 'thinking', 'arranging'];
/**
 * States a lease covers. A job left in "applying" by a server that died mid-apply is taken again once its lease runs
 * out; applying twice is harmless because the batch id is the job id.
 */
const LEASED: AiJobState[] = [...RUNNING, 'applying'];

export function toAiJobInfo(row: AiJobRow): AiJobInfo {
  return {
    id: row.id,
    boardId: row.boardId,
    kind: row.kind,
    state: row.state,
    requestedBy: row.requestedBy,
    requestedByName: row.requestedByName,
    provider: (row.provider as AiProviderName | null) ?? null,
    error: row.error,
    outcome: row.outcome,
    result: row.result ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createAiJob(
  db: Db,
  input: {
    boardId: string;
    kind: AiJobKind;
    input: unknown;
    requestedBy: string | null;
    requestedByName: string | null;
  },
): Promise<AiJobRow> {
  const [row] = await db
    .insert(aiJobs)
    .values({ id: newId(), ...input, state: 'queued' })
    .returning();
  return row as AiJobRow;
}

export async function getAiJob(db: Db, id: string): Promise<AiJobRow | null> {
  const [row] = await db.select().from(aiJobs).where(eq(aiJobs.id, id)).limit(1);
  return row ?? null;
}

/** A board's recent jobs, newest first. */
export async function listAiJobs(db: Db, boardId: string, limit = 20): Promise<AiJobRow[]> {
  return db.select().from(aiJobs).where(eq(aiJobs.boardId, boardId)).orderBy(desc(aiJobs.createdAt)).limit(limit);
}

/**
 * The worker takes the oldest job that is waiting, or whose worker stopped heartbeating (lease expired). One row at a
 * time under `FOR UPDATE SKIP LOCKED`, so two workers never take the same job. A job already interrupted
 * MAX_AI_JOB_ATTEMPTS times is failed instead.
 */
export async function claimAiJob(
  db: Db,
  workerId: string,
  leaseMs: number,
  now = new Date(),
): Promise<AiJobRow | null> {
  for (let tries = 0; tries < 5; tries++) {
    const claimed = await db.transaction(async (tx) => {
      const [candidate] = await tx
        .select()
        .from(aiJobs)
        .where(or(eq(aiJobs.state, 'queued'), and(inArray(aiJobs.state, LEASED), lt(aiJobs.leaseExpiresAt, now))))
        .orderBy(asc(aiJobs.createdAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!candidate) return { row: null, done: true };
      if (candidate.attempts >= MAX_AI_JOB_ATTEMPTS) {
        await tx
          .update(aiJobs)
          .set({ state: 'failed', error: 'interrupted too many times', leaseOwner: null, updatedAt: now })
          .where(eq(aiJobs.id, candidate.id));
        return { row: null, done: false };
      }
      const [row] = await tx
        .update(aiJobs)
        .set({
          state: 'reading',
          leaseOwner: workerId,
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          attempts: candidate.attempts + 1,
          updatedAt: now,
        })
        .where(eq(aiJobs.id, candidate.id))
        .returning();
      return { row: row ?? null, done: true };
    });
    if (claimed.done) return claimed.row;
  }
  return null;
}

/**
 * The worker is still on it: extends the lease and optionally moves to a later running state. Null when the worker
 * no longer holds the job (cancelled, finished, or taken over after its lease ran out): it must stop.
 */
export async function heartbeatAiJob(
  db: Db,
  id: string,
  workerId: string,
  leaseMs: number,
  state?: 'thinking' | 'arranging',
  now = new Date(),
): Promise<AiJobRow | null> {
  const [row] = await db
    .update(aiJobs)
    .set({ leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: now, ...(state ? { state } : {}) })
    .where(and(eq(aiJobs.id, id), eq(aiJobs.leaseOwner, workerId), inArray(aiJobs.state, RUNNING)))
    .returning();
  return row ?? null;
}

/** Moves a job that is not finished yet; a cancelled, failed or done job is never moved by a late update. */
export async function updateAiJob(
  db: Db,
  id: string,
  change: {
    state: AiJobState;
    error?: string | null;
    outcome?: string | null;
    provider?: AiProviderName | null;
    result?: unknown;
  },
  now = new Date(),
): Promise<AiJobRow | null> {
  const final = FINAL_AI_JOB_STATES.includes(change.state);
  const [row] = await db
    .update(aiJobs)
    .set({ ...change, updatedAt: now, ...(final ? { leaseOwner: null, leaseExpiresAt: null } : {}) })
    .where(and(eq(aiJobs.id, id), notInArray(aiJobs.state, FINAL_AI_JOB_STATES as AiJobState[])))
    .returning();
  return row ?? null;
}

/**
 * The server starts writing the result: only while this worker still holds the job (not cancelled, not taken over).
 * From here on the job can no longer be cancelled; the lease is renewed to cover the write.
 */
export async function beginApplyingAiJob(
  db: Db,
  id: string,
  workerId: string,
  leaseMs: number,
  provider: AiProviderName,
  now = new Date(),
): Promise<AiJobRow | null> {
  const [row] = await db
    .update(aiJobs)
    .set({ state: 'applying', provider, leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: now })
    .where(and(eq(aiJobs.id, id), eq(aiJobs.leaseOwner, workerId), inArray(aiJobs.state, RUNNING)))
    .returning();
  return row ?? null;
}

/**
 * Cancel (section 6): a job that is waiting or running stops; its worker learns at the next heartbeat. Once the
 * server is applying the result it is too late (null).
 */
export async function cancelAiJob(db: Db, boardId: string, id: string, now = new Date()): Promise<AiJobRow | null> {
  const [row] = await db
    .update(aiJobs)
    .set({ state: 'cancelled', leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
    .where(and(eq(aiJobs.id, id), eq(aiJobs.boardId, boardId), inArray(aiJobs.state, ['queued', ...RUNNING])))
    .returning();
  return row ?? null;
}

/** Retry (section 6): a failed or cancelled job runs again under the same id (so it can never apply twice). */
export async function retryAiJob(db: Db, boardId: string, id: string, now = new Date()): Promise<AiJobRow | null> {
  const [row] = await db
    .update(aiJobs)
    .set({
      state: 'queued',
      error: null,
      outcome: null,
      result: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      attempts: 0,
      updatedAt: now,
    })
    .where(and(eq(aiJobs.id, id), eq(aiJobs.boardId, boardId), inArray(aiJobs.state, ['failed', 'cancelled'])))
    .returning();
  return row ?? null;
}

/**
 * A worker shutting down cleanly hands its job back: it waits again at once instead of after its lease runs out, and
 * the interrupted try does not count towards MAX_AI_JOB_ATTEMPTS.
 */
export async function releaseAiJob(db: Db, id: string, workerId: string, now = new Date()): Promise<AiJobRow | null> {
  const [row] = await db
    .update(aiJobs)
    .set({
      state: 'queued',
      leaseOwner: null,
      leaseExpiresAt: null,
      attempts: sql`greatest(${aiJobs.attempts} - 1, 0)`,
      updatedAt: now,
    })
    .where(and(eq(aiJobs.id, id), eq(aiJobs.leaseOwner, workerId), inArray(aiJobs.state, RUNNING)))
    .returning();
  return row ?? null;
}

/** Stores a voice job's recording (Bonus 2). */
export async function saveJobAudio(db: Db, jobId: string, contentType: string, data: Uint8Array): Promise<void> {
  await db.insert(aiJobAudio).values({ jobId, contentType, data });
}

export async function getJobAudio(db: Db, jobId: string): Promise<{ contentType: string; data: Uint8Array } | null> {
  const [row] = await db
    .select({ contentType: aiJobAudio.contentType, data: aiJobAudio.data })
    .from(aiJobAudio)
    .where(eq(aiJobAudio.jobId, jobId))
    .limit(1);
  return row ?? null;
}

/** Forgets a recording once its job no longer needs it (done or cancelled). */
export async function deleteJobAudio(db: Db, jobId: string): Promise<void> {
  await db.delete(aiJobAudio).where(eq(aiJobAudio.jobId, jobId));
}
