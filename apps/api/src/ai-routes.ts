import {
  type AiJobRow,
  beginApplyingAiJob,
  boardRoleOf,
  cancelAiJob,
  claimAiJob,
  createAiJob,
  type Database,
  getAiJob,
  heartbeatAiJob,
  listAiJobs,
  releaseAiJob,
  retryAiJob,
  toAiJobInfo,
  updateAiJob,
} from '@mirro/db';
import {
  AI_JOB_MESSAGE,
  AI_PROVIDERS,
  type AiJobMessage,
  type AiProviderName,
  type AiWorkerInfo,
  aliasFor,
  applyClusterResult,
  type ClusterInput,
  can,
  clusterOutputSchema,
  createAiJobSchema,
  getObjects,
  normalizeThemes,
} from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateBoard } from './board-access';
import { sendError, sendInvalid } from './errors';
import { RateLimiter } from './rate-limit';

/**
 * What the server last heard from the worker. Shared by the public routes (the panel shows "Demo AI, no key set")
 * and the internal ones (the worker says which provider it runs each time it asks for work).
 */
export class AiWorkerStatus {
  provider: AiProviderName | null = null;
  private seenAt = 0;

  constructor(private readonly offlineAfterMs = 30_000) {}

  seen(provider: AiProviderName, now = Date.now()): void {
    this.provider = provider;
    this.seenAt = now;
  }

  info(now = Date.now()): AiWorkerInfo {
    return { provider: this.provider, online: now - this.seenAt < this.offlineAfterMs };
  }
}

export interface AiRoutesOptions {
  database: Database;
  sync: SyncServer;
  status: AiWorkerStatus;
}

interface BoardParams {
  boardId: string;
}
interface JobParams extends BoardParams {
  jobId: string;
}

/** Jobs one person may start per 10 minutes (section 6: a per-user limit; the free model quotas are small). */
const JOBS_PER_USER = 20;

/** Tells everyone on the board where a job is (section 6: progress is broadcast to everyone on the board). */
function announce(sync: SyncServer, row: AiJobRow | null): void {
  if (!row) return;
  const message: AiJobMessage = { type: AI_JOB_MESSAGE, job: toAiJobInfo(row) };
  sync.broadcast(row.boardId, message);
}

/**
 * The AI jobs API (section 6). Starting, cancelling and retrying need `ai.run` (editors and owners); everyone on the
 * board can see the jobs. Creating answers at once with the job; the work happens in the worker.
 */
export async function aiRoutes(app: FastifyInstance, { database, sync, status }: AiRoutesOptions) {
  const perUser = new RateLimiter(JOBS_PER_USER, 10 * 60 * 1000);

  app.post<{ Params: BoardParams }>('/api/boards/:boardId/ai/jobs', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'ai.run')) return sendError(reply, 'forbidden', `a ${access.role} cannot use the AI`);
    const parsed = createAiJobSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    // Eval tokens are exempt from rate limits (section 1).
    const hit = access.tokenKind === 'eval' ? ({ allowed: true } as const) : perUser.hit(access.userId);
    if (!hit.allowed) {
      reply.header('retry-after', String(hit.retryAfterSeconds));
      return sendError(reply, 'rate_limited', `too many AI requests; try again in ${hit.retryAfterSeconds} seconds`);
    }
    // Only stickies that exist on this board count (the request may name anything).
    const stickyIds = await sync.withBoard(access.boardId, {}, (doc) => {
      const live = new Set(
        getObjects(doc)
          .filter((o) => o.type === 'sticky')
          .map((o) => o.id),
      );
      return [...new Set(parsed.data.input.stickyIds)].filter((id) => live.has(id));
    });
    if (stickyIds.length < 2) return sendError(reply, 'invalid_input', 'select at least two stickies on this board');
    const row = await createAiJob(database.db, {
      boardId: access.boardId,
      kind: parsed.data.kind,
      input: { stickyIds } satisfies ClusterInput,
      requestedBy: access.userId,
      requestedByName: access.name,
    });
    announce(sync, row);
    request.log.info({ boardId: access.boardId, jobId: row.id, kind: row.kind }, 'AI job queued');
    return reply.code(202).send({ job: toAiJobInfo(row) });
  });

  app.get<{ Params: BoardParams }>('/api/boards/:boardId/ai/jobs', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    return { jobs: (await listAiJobs(database.db, access.boardId)).map(toAiJobInfo), worker: status.info() };
  });

  app.get<{ Params: JobParams }>('/api/boards/:boardId/ai/jobs/:jobId', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    const row = await getAiJob(database.db, request.params.jobId);
    if (!row || row.boardId !== access.boardId) return sendError(reply, 'not_found', 'no such AI job');
    return { job: toAiJobInfo(row) };
  });

  for (const action of ['cancel', 'retry'] as const) {
    app.post<{ Params: JobParams }>(`/api/boards/:boardId/ai/jobs/:jobId/${action}`, async (request, reply) => {
      const access = await authenticateBoard(database, request, reply, request.params.boardId);
      if (!access) return reply;
      if (!can(access.role, 'ai.run')) return sendError(reply, 'forbidden', `a ${access.role} cannot use the AI`);
      const existing = await getAiJob(database.db, request.params.jobId);
      if (!existing || existing.boardId !== access.boardId) return sendError(reply, 'not_found', 'no such AI job');
      const row =
        action === 'cancel'
          ? await cancelAiJob(database.db, access.boardId, existing.id)
          : await retryAiJob(database.db, access.boardId, existing.id);
      if (!row) {
        const why =
          action === 'cancel'
            ? 'too late to cancel: this job has finished or is being applied'
            : 'only failed or cancelled jobs can be retried';
        return sendError(reply, 'conflict', why);
      }
      announce(sync, row);
      request.log.info(
        { boardId: access.boardId, jobId: row.id },
        `AI job ${action === 'cancel' ? 'cancelled' : 'retried'}`,
      );
      return reply.code(action === 'retry' ? 202 : 200).send({ job: toAiJobInfo(row) });
    });
  }
}

// --- The worker's side: the internal API, behind INTERNAL_SECRET ---------------------------------------------------

const workerSchema = z.object({ workerId: z.string().min(1).max(100), provider: z.enum(AI_PROVIDERS) });
const heartbeatSchema = workerSchema.extend({ state: z.literal('thinking').optional() });
const resultSchema = workerSchema.extend({ output: z.unknown() });
const failSchema = workerSchema.extend({ error: z.string().min(1).max(500) });

/** How long a claimed job stays the worker's without a heartbeat. The worker heartbeats well within it. */
export const AI_LEASE_MS = 30_000;
/** Sticky text sent to the model is cut to this length (it is data, and long text adds nothing to a theme). */
const MAX_STICKY_TEXT = 500;

/**
 * The worker never opens the database (PGlite is single-process): it claims jobs, heartbeats and submits results
 * here. The server reads the board for the worker and applies results itself: it validates the model's output again,
 * re-checks that the requester may still use the AI (section 6: "checked at request and again when applying"), saves
 * a version first (section 5: versions "before AI edits"), and applies everything as one edit with its aiBatches
 * record (section 6, undo for everyone).
 */
export async function aiInternalRoutes(internal: FastifyInstance, { database, sync, status }: AiRoutesOptions) {
  const held = (row: AiJobRow | null, workerId: string): row is AiJobRow =>
    !!row && row.leaseOwner === workerId && ['reading', 'thinking', 'arranging'].includes(row.state);

  internal.post('/internal/ai/claim', { logLevel: 'warn' }, async (request, reply) => {
    const parsed = workerSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    status.seen(parsed.data.provider);
    const row = await claimAiJob(database.db, parsed.data.workerId, AI_LEASE_MS);
    if (!row) return { job: null };
    announce(sync, row);
    // The instance logger: this route logs at warn so idle polling stays quiet, but a claimed job is worth a line.
    internal.log.info({ jobId: row.id, boardId: row.boardId, attempt: row.attempts }, 'AI job claimed');
    // Reading the board: the stickies' text under the aliases the model sees (s1, s2... by position in the request).
    const input = row.input as ClusterInput;
    const stickies = await sync.withBoard(row.boardId, {}, (doc) => {
      const byId = new Map(getObjects(doc).map((o) => [o.id, o]));
      return input.stickyIds.flatMap((id, index) => {
        const object = byId.get(id);
        return object?.type === 'sticky'
          ? [{ alias: aliasFor(index), text: object.text.slice(0, MAX_STICKY_TEXT) }]
          : [];
      });
    });
    if (stickies.length === 0) {
      announce(
        sync,
        await updateAiJob(database.db, row.id, { state: 'failed', error: 'the selected stickies are gone' }),
      );
      return { job: null };
    }
    return { job: { id: row.id, kind: row.kind, attempts: row.attempts }, context: { stickies } };
  });

  internal.post<{ Params: { jobId: string } }>(
    '/internal/ai/jobs/:jobId/heartbeat',
    { logLevel: 'warn' },
    async (request, reply) => {
      const parsed = heartbeatSchema.safeParse(request.body);
      if (!parsed.success) return sendInvalid(reply, parsed.error);
      status.seen(parsed.data.provider);
      const { workerId, state } = parsed.data;
      const before = await getAiJob(database.db, request.params.jobId);
      const row = await heartbeatAiJob(database.db, request.params.jobId, workerId, AI_LEASE_MS, state);
      if (!row) return reply.code(409).send({ continue: false }); // cancelled, finished or taken over: stop
      if (before?.state !== row.state) announce(sync, row);
      return { continue: true };
    },
  );

  internal.post<{ Params: { jobId: string } }>('/internal/ai/jobs/:jobId/fail', async (request, reply) => {
    const parsed = failSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const row = await getAiJob(database.db, request.params.jobId);
    if (!held(row, parsed.data.workerId)) return reply.code(409).send({ ok: false });
    announce(sync, await updateAiJob(database.db, row.id, { state: 'failed', error: parsed.data.error }));
    request.log.warn({ jobId: row.id, error: parsed.data.error }, 'AI job failed');
    return { ok: true };
  });

  internal.post<{ Params: { jobId: string } }>('/internal/ai/jobs/:jobId/release', async (request, reply) => {
    const parsed = workerSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const row = await releaseAiJob(database.db, request.params.jobId, parsed.data.workerId);
    if (!row) return reply.code(409).send({ ok: false });
    announce(sync, row);
    request.log.info({ jobId: row.id }, 'AI job handed back by a stopping worker');
    return { ok: true };
  });

  internal.post<{ Params: { jobId: string } }>('/internal/ai/jobs/:jobId/result', async (request, reply) => {
    const parsed = resultSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const { workerId, provider } = parsed.data;
    const row = await getAiJob(database.db, request.params.jobId);
    if (!held(row, workerId)) return reply.code(409).send({ ok: false }); // cancelled meanwhile: drop the result
    const fail = async (error: string) => {
      announce(sync, await updateAiJob(database.db, row.id, { state: 'failed', error, provider }));
      request.log.warn({ jobId: row.id, error }, 'AI job failed');
      return { ok: false, error };
    };
    // The worker validated this already; the server trusts nothing that crosses a process boundary.
    const output = clusterOutputSchema.safeParse(parsed.data.output);
    if (!output.success) return fail('the AI returned something unusable');
    announce(sync, await heartbeatAiJob(database.db, row.id, workerId, AI_LEASE_MS, 'arranging'));

    // Checked again when applying: the requester may have lost edit access since asking.
    const role = row.requestedBy ? await boardRoleOf(database.db, row.requestedBy, row.boardId) : null;
    if (!role || !can(role, 'ai.run')) return fail('the person who asked can no longer edit this board');

    const applying = await beginApplyingAiJob(database.db, row.id, workerId, AI_LEASE_MS, provider);
    if (!applying) return reply.code(409).send({ ok: false }); // cancelled at the last moment
    announce(sync, applying);
    try {
      await sync.saveVersion(row.boardId, { kind: 'pre-ai', name: 'Before AI cluster', createdBy: row.requestedBy });
      const themes = normalizeThemes(output.data, (row.input as ClusterInput).stickyIds);
      const result = await sync.withBoard(row.boardId, {}, (doc) =>
        applyClusterResult(
          doc,
          { batchId: row.id, themes, requestedBy: row.requestedBy, requestedByName: row.requestedByName, provider },
          { origin: { source: 'ai', batchId: row.id } },
        ),
      );
      await sync.stored(row.boardId);
      const outcome = result ? describeCluster(result) : 'already applied';
      announce(sync, await updateAiJob(database.db, row.id, { state: 'done', outcome, provider }));
      request.log.info({ boardId: row.boardId, jobId: row.id, provider, outcome }, 'AI job applied');
      return { ok: true };
    } catch (error) {
      request.log.error({ err: error, jobId: row.id }, 'applying an AI result failed');
      return fail('applying the result failed');
    }
  });
}

function describeCluster({ frames, moved, skipped }: { frames: string[]; moved: number; skipped: number }): string {
  const themes = `${frames.length} theme${frames.length === 1 ? '' : 's'}`;
  const stickies = `${moved} ${moved === 1 ? 'sticky' : 'stickies'} arranged`;
  return `${themes}, ${stickies}${skipped ? `, ${skipped} skipped (deleted meanwhile)` : ''}`;
}
