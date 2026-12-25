import {
  type AiJobRow,
  beginApplyingAiJob,
  boardRoleOf,
  cancelAiJob,
  claimAiJob,
  createAiJob,
  type Database,
  deleteJobAudio,
  getAiJob,
  getJobAudio,
  heartbeatAiJob,
  listAiJobs,
  releaseAiJob,
  retryAiJob,
  saveJobAudio,
  toAiJobInfo,
  updateAiJob,
} from '@mirro/db';
import {
  AI_JOB_MESSAGE,
  AI_PROVIDERS,
  type AiJobMessage,
  type AiProviderName,
  type AiWorkerInfo,
  can,
  createAiJobSchema,
  VOICE_LIMITS,
  type VoiceInput,
} from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AI_OUTPUT_SCHEMAS, aiContext, applyAiResult, prepareAiInput, VERSION_NAMES } from './ai-tasks';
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
    const prepared = await sync.withBoard(access.boardId, {}, (doc) => prepareAiInput(parsed.data, doc));
    if ('error' in prepared) return sendError(reply, 'invalid_input', prepared.error);
    const row = await createAiJob(database.db, {
      boardId: access.boardId,
      kind: parsed.data.kind,
      input: prepared.input,
      requestedBy: access.userId,
      requestedByName: access.name,
    });
    announce(sync, row);
    request.log.info({ boardId: access.boardId, jobId: row.id, kind: row.kind }, 'AI job queued');
    return reply.code(202).send({ job: toAiJobInfo(row) });
  });

  // Recordings arrive as raw audio (Bonus 2). Only in this plugin: everywhere else a non-JSON body is refused.
  app.addContentTypeParser(/^audio\//, { parseAs: 'buffer', bodyLimit: VOICE_LIMITS.bytes }, (_request, body, done) =>
    done(null, body),
  );

  /**
   * Voice to stickies (Bonus 2): the browser uploads its recording; a job transcribes it and splits it into ideas,
   * which come back to this person to preview and add. Adding stickies edits the board, so editors and owners only.
   */
  app.post<{ Params: BoardParams }>('/api/boards/:boardId/ai/voice', async (request, reply) => {
    const access = await authenticateBoard(database, request, reply, request.params.boardId);
    if (!access) return reply;
    if (!can(access.role, 'board.edit')) return sendError(reply, 'forbidden', `a ${access.role} cannot add stickies`);
    const contentType =
      String(request.headers['content-type'] ?? '')
        .split(';')[0]
        ?.trim()
        .toLowerCase() ?? '';
    const audio = request.body;
    if (!contentType.startsWith('audio/') || !(audio instanceof Uint8Array)) {
      return sendError(reply, 'invalid_input', 'send the recording as audio (for example audio/webm)');
    }
    if (audio.length === 0) return sendError(reply, 'invalid_input', 'the recording is empty');
    const hit = access.tokenKind === 'eval' ? ({ allowed: true } as const) : perUser.hit(access.userId);
    if (!hit.allowed) {
      reply.header('retry-after', String(hit.retryAfterSeconds));
      return sendError(reply, 'rate_limited', `too many AI requests; try again in ${hit.retryAfterSeconds} seconds`);
    }
    const row = await createAiJob(database.db, {
      boardId: access.boardId,
      kind: 'voice',
      input: { contentType, bytes: audio.length } satisfies VoiceInput,
      requestedBy: access.userId,
      requestedByName: access.name,
    });
    await saveJobAudio(database.db, row.id, contentType, audio);
    announce(sync, row);
    request.log.info({ boardId: access.boardId, jobId: row.id, bytes: audio.length }, 'voice recording queued');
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
    // Reading the board: its text under the aliases the model sees (s1, s2... or o1, o2...), never object ids.
    let context = await sync.withBoard(row.boardId, {}, (doc) => aiContext(row.kind, row.input, doc));
    if (row.kind === 'voice') {
      const audio = await getJobAudio(database.db, row.id);
      context = audio ? { contentType: audio.contentType, audio: Buffer.from(audio.data).toString('base64') } : null;
    }
    if (context === null) {
      announce(
        sync,
        await updateAiJob(database.db, row.id, { state: 'failed', error: 'what it was asked about is gone' }),
      );
      return { job: null };
    }
    return { job: { id: row.id, kind: row.kind, attempts: row.attempts }, context };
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
    if (!AI_OUTPUT_SCHEMAS[row.kind].safeParse(parsed.data.output).success) {
      return fail('the AI returned something unusable');
    }
    announce(sync, await heartbeatAiJob(database.db, row.id, workerId, AI_LEASE_MS, 'arranging'));

    // Checked again when applying: the requester may have lost edit access since asking.
    const role = row.requestedBy ? await boardRoleOf(database.db, row.requestedBy, row.boardId) : null;
    if (!role || !can(role, 'ai.run')) return fail('the person who asked can no longer edit this board');

    const applying = await beginApplyingAiJob(database.db, row.id, workerId, AI_LEASE_MS, provider);
    if (!applying) return reply.code(409).send({ ok: false }); // cancelled at the last moment
    announce(sync, applying);
    try {
      // A critique posts comments and voice returns ideas: neither edits the board, so no version to keep.
      if (row.kind !== 'critique' && row.kind !== 'voice') {
        await sync.saveVersion(row.boardId, {
          kind: 'pre-ai',
          name: VERSION_NAMES[row.kind],
          createdBy: row.requestedBy,
        });
      }
      const applied = await applyAiResult(sync, database, {
        jobId: row.id,
        boardId: row.boardId,
        kind: row.kind,
        input: row.input,
        output: parsed.data.output,
        provider,
        requestedBy: row.requestedBy,
        requestedByName: row.requestedByName,
      });
      if ('error' in applied) return fail(applied.error);
      await sync.stored(row.boardId);
      const { outcome, result } = applied;
      announce(sync, await updateAiJob(database.db, row.id, { state: 'done', outcome, provider, result }));
      if (row.kind === 'voice') await deleteJobAudio(database.db, row.id); // transcribed: the recording goes
      request.log.info({ boardId: row.boardId, jobId: row.id, provider, outcome }, 'AI job applied');
      return { ok: true };
    } catch (error) {
      request.log.error({ err: error, jobId: row.id }, 'applying an AI result failed');
      return fail('applying the result failed');
    }
  });
}
