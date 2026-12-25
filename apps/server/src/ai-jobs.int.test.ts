import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { aiJobs, claimAiJob, type Database, getAiJob, openDatabase, setBoardMember } from '@mirro/db';
import { createLogger, type Logger } from '@mirro/runtime';
import { AI_JOB_MESSAGE, type AiJobInfo, type AiJobState, getAiBatch, WS_PATHS } from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { type AiProvider, demoProvider, ProviderError, providerChain } from '@mirro/worker/ai';
import { createInternalClient } from '@mirro/worker/internal-client';
import { createJobRunner } from '@mirro/worker/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type App, buildApp } from './app';

/**
 * The AI jobs pipeline (section 6) end to end: the real server, the real worker job runner talking to it over the
 * internal API, and the built-in demo provider. Covers the states and their broadcast, the result applied as one
 * batch, permissions (at request and again when applying), cancel, retry, a worker that dies (lease) or stops
 * (hand back), a crash mid-apply (applied once), and both providers failing.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
// Made per run rather than written here: a literal would look like a leaked secret to the gitleaks scan.
const SECRET = randomBytes(24).toString('hex');
let tempDir: string;
let database: Database;
let sync: SyncServer;
let app: App;
let base: string;
let logger: Logger;
const providers: HocuspocusProvider[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-ai-'));
  logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
  sync = createSyncServer({ database, logger });
  const config = {
    trustProxy: true,
    allowedOrigins: [],
    webDistDir: path.join(tempDir, 'none'),
    internalSecret: SECRET,
    evalMode: true,
    rateLimits: { authPerIp: 1000, loginPerEmail: 1000, apiPerMinute: 100_000 },
  };
  app = buildApp({ config, logger, database, state: { shuttingDown: false }, sync });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const provider of providers) provider.destroy();
  await app?.close();
  await sync?.close();
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}

async function call(token: string | null, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`http://${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

const NOTES = [
  'Faster checkout page',
  'Checkout keeps failing',
  'Slow search results',
  'Search filters are confusing',
  'Dark mode please',
  'Onboarding emails',
];

/** A board with the six notes above, as stickies. */
async function boardWithNotes() {
  const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
  const board = `/api/boards/${session.board_id}`;
  const ids: string[] = [];
  for (const [i, text] of NOTES.entries()) {
    const created = await call(session.editor_token, 'POST', `${board}/objects`, {
      type: 'sticky',
      x: (i % 3) * 200,
      y: Math.floor(i / 3) * 200,
      w: 160,
      h: 120,
      text,
    });
    ids.push(created.body.id);
  }
  return { session, board, ids };
}

const runner = (provider: AiProvider = demoProvider(), workerId = 'test-worker') =>
  createJobRunner({
    client: createInternalClient({ serverUrl: `http://${base}`, internalSecret: SECRET }),
    provider,
    workerId,
    logger,
    heartbeatMs: 40,
  });

const startJob = async (session: Session, stickyIds: string[], token = session.editor_token) =>
  call(token, 'POST', `/api/boards/${session.board_id}/ai/jobs`, { kind: 'cluster', input: { stickyIds } });
const jobOf = async (session: Session, id: string): Promise<AiJobInfo> =>
  (await call(session.viewer_token, 'GET', `/api/boards/${session.board_id}/ai/jobs/${id}`)).body.job;
const objectsOf = async (session: Session) =>
  (await call(session.viewer_token, 'GET', `/api/boards/${session.board_id}/objects`)).body.objects as Array<{
    id: string;
    type: string;
    text: string;
    x: number;
    y: number;
    w: number;
    h: number;
    parentId?: string | null;
  }>;

async function until(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 5_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A provider that thinks until it is cancelled (or told to stop thinking). */
function slowProvider() {
  let started = false;
  const provider: AiProvider = {
    name: 'demo',
    model: 'slow',
    generate: (_schema, _prompt, options) => {
      started = true;
      return new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      });
    },
  };
  return { provider, started: () => started };
}

describe('AI jobs', () => {
  it('an editor clusters stickies: every state is broadcast to everyone, and the result lands as one batch', async () => {
    const { session, board, ids } = await boardWithNotes();

    // A viewer with the board open sees the job's progress live.
    const seen: AiJobState[] = [];
    const watcher = new HocuspocusProvider({
      url: `ws://${base}${WS_PATHS.sync}`,
      name: session.board_id,
      token: session.viewer_token,
      document: new Y.Doc(),
      WebSocketPolyfill: WebSocket,
      onStateless: ({ payload }) => {
        const message = JSON.parse(payload);
        if (message.type === AI_JOB_MESSAGE) seen.push(message.job.state);
      },
    });
    providers.push(watcher);
    await until(() => watcher.isSynced, 'the viewer to sync');

    const created = await startJob(session, ids);
    expect(created.status).toBe(202);
    expect(created.body.job).toMatchObject({ kind: 'cluster', state: 'queued', requestedByName: 'Eval editor' });
    const jobId = created.body.job.id;

    expect(await runner().runOnce()).toBe(true);
    const job = await jobOf(session, jobId);
    expect(job).toMatchObject({ state: 'done', provider: 'demo', error: null });
    expect(job.outcome).toBe('3 themes, 6 stickies arranged');
    await until(() => seen.includes('done'), 'the done broadcast');
    expect(seen).toEqual(['queued', 'reading', 'thinking', 'arranging', 'applying', 'done']);

    // Three labelled frames in free space, every sticky inside exactly one.
    const objects = await objectsOf(session);
    const frames = objects.filter((o) => o.type === 'frame');
    expect(frames.map((f) => f.text)).toEqual(['Checkout', 'Search', 'Other']);
    expect(frames.map((f) => f.id)).toEqual([`${jobId}-f1`, `${jobId}-f2`, `${jobId}-f3`]);
    const byText = new Map(objects.map((o) => [o.text, o]));
    const frameOf = (text: string) => frames.find((f) => f.id === byText.get(text)?.parentId)?.text;
    expect(NOTES.map(frameOf)).toEqual(['Checkout', 'Checkout', 'Search', 'Search', 'Other', 'Other']);
    for (const frame of frames) expect(frame.x).toBeGreaterThanOrEqual(560 + 200); // right of the old notes

    // The batch record (for undo), written in the same edit, and a version saved just before it.
    const batch = await sync.withBoard(session.board_id, {}, (doc) => getAiBatch(doc, jobId));
    expect(batch).toMatchObject({
      kind: 'cluster',
      status: 'applied',
      provider: 'demo',
      requestedByName: 'Eval editor',
    });
    expect(batch?.created).toEqual(frames.map((f) => f.id));
    const versions = (await call(session.viewer_token, 'GET', `${board}/versions`)).body.versions;
    expect(versions[0]).toMatchObject({ kind: 'pre-ai', objectCount: NOTES.length });

    // Everyone can list the jobs and see which AI answers ("Demo AI, no key set" in the panel).
    const listed = await call(session.viewer_token, 'GET', `${board}/ai/jobs`);
    expect(listed.body.jobs.map((j: AiJobInfo) => j.id)).toEqual([jobId]);
    expect(listed.body.worker).toEqual({ provider: 'demo', online: true });

    expect(await runner().runOnce()).toBe(false); // nothing left to do
  });

  it('who may start, cancel and retry jobs; bad input; unknown boards and jobs', async () => {
    const { session, board, ids } = await boardWithNotes();
    for (const token of [session.viewer_token, session.commenter_token]) {
      expect((await startJob(session, ids, token)).status).toBe(403);
    }
    expect((await startJob(session, ids, 'mev_not-a-real-token')).status).toBe(401);
    expect((await call(null, 'POST', `${board}/ai/jobs`, { kind: 'cluster', input: { stickyIds: ids } })).status).toBe(
      401,
    );
    expect(
      (
        await call(session.editor_token, 'POST', '/api/boards/no-such-board/ai/jobs', {
          kind: 'cluster',
          input: { stickyIds: ids },
        })
      ).status,
    ).toBe(404);
    for (const body of [
      { kind: 'cluster', input: { stickyIds: [ids[0]] } }, // fewer than two
      { kind: 'cluster', input: { stickyIds: ids }, extra: true },
      { kind: 'dance', input: {} },
      { kind: 'cluster', input: { stickyIds: ['nope-1', 'nope-2'] } }, // not stickies on this board
    ]) {
      expect((await call(session.editor_token, 'POST', `${board}/ai/jobs`, body)).status).toBe(400);
    }
    const job = (await startJob(session, ids, session.owner_token)).body.job;
    for (const token of [session.viewer_token, session.commenter_token]) {
      expect((await call(token, 'POST', `${board}/ai/jobs/${job.id}/cancel`)).status).toBe(403);
      expect((await call(token, 'GET', `${board}/ai/jobs/${job.id}`)).status).toBe(200);
    }
    expect((await call(session.editor_token, 'GET', `${board}/ai/jobs/nope`)).status).toBe(404);
    const other = await boardWithNotes();
    expect(
      (await call(other.session.owner_token, 'GET', `/api/boards/${other.session.board_id}/ai/jobs/${job.id}`)).status,
    ).toBe(404);
    expect((await call(session.editor_token, 'POST', `${board}/ai/jobs/${job.id}/cancel`)).status).toBe(200);
  });

  it('the internal API needs the secret', async () => {
    for (const authorization of [undefined, 'Bearer wrong-secret-wrong-secret-wrong-secret']) {
      const response = await fetch(`http://${base}/internal/ai/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ workerId: 'w', provider: 'demo' }),
      });
      expect(response.status).toBe(401);
    }
  });

  it('a cancelled job is never applied; Retry runs it again under the same id, and then it applies once', async () => {
    const { session, board, ids } = await boardWithNotes();
    const job = (await startJob(session, ids)).body.job;
    const cancelled = await call(session.editor_token, 'POST', `${board}/ai/jobs/${job.id}/cancel`);
    expect(cancelled.body.job.state).toBe('cancelled');
    expect(await runner().runOnce()).toBe(false);
    expect((await objectsOf(session)).some((o) => o.type === 'frame')).toBe(false);

    const retried = await call(session.editor_token, 'POST', `${board}/ai/jobs/${job.id}/retry`);
    expect(retried.status).toBe(202);
    expect(retried.body.job).toMatchObject({ id: job.id, state: 'queued' });
    expect(await runner().runOnce()).toBe(true);
    expect((await jobOf(session, job.id)).state).toBe('done');
    expect((await call(session.editor_token, 'POST', `${board}/ai/jobs/${job.id}/cancel`)).status).toBe(409);
    expect((await call(session.editor_token, 'POST', `${board}/ai/jobs/${job.id}/retry`)).status).toBe(409);
  });

  it('Cancel while the model is thinking stops the worker at its next heartbeat; nothing is applied', async () => {
    const { session, board, ids } = await boardWithNotes();
    const job = (await startJob(session, ids)).body.job;
    const slow = slowProvider();
    const running = runner(slow.provider).runOnce();
    await until(async () => slow.started() && (await jobOf(session, job.id)).state === 'thinking', 'thinking');
    await call(session.editor_token, 'POST', `${board}/ai/jobs/${job.id}/cancel`);
    expect(await running).toBe(true); // the worker stopped by itself
    expect((await jobOf(session, job.id)).state).toBe('cancelled');
    expect((await objectsOf(session)).some((o) => o.type === 'frame')).toBe(false);
  });

  it('access is checked again when applying: a requester demoted meanwhile gets nothing applied', async () => {
    const { session, ids } = await boardWithNotes();
    const job = (await startJob(session, ids)).body.job;
    await setBoardMember(database.db, session.board_id, job.requestedBy, 'viewer');
    expect(await runner().runOnce()).toBe(true);
    expect(await jobOf(session, job.id)).toMatchObject({
      state: 'failed',
      error: 'the person who asked can no longer edit this board',
    });
    expect((await objectsOf(session)).some((o) => o.type === 'frame')).toBe(false);
  });

  it('a job whose worker died is taken again once its lease runs out, and applied once', async () => {
    const { session, ids } = await boardWithNotes();
    const job = (await startJob(session, ids)).body.job;
    // A worker claimed it a minute ago and died: its 30 s lease ran out without a heartbeat.
    const dead = await claimAiJob(database.db, 'dead-worker', 30_000, new Date(Date.now() - 60_000));
    expect(dead?.id).toBe(job.id);
    expect(await runner().runOnce()).toBe(true);
    expect((await jobOf(session, job.id)).state).toBe('done');
    expect((await getAiJob(database.db, job.id))?.attempts).toBe(2);
  });

  it('a server that died mid-apply: the job is taken again, and the batch id keeps it from applying twice', async () => {
    const { session, ids } = await boardWithNotes();
    const job = (await startJob(session, ids)).body.job;
    expect(await runner().runOnce()).toBe(true);
    const framesBefore = (await objectsOf(session)).filter((o) => o.type === 'frame').length;
    // As if the server applied the result, then died before marking the job done.
    await database.db
      .update(aiJobs)
      .set({ state: 'applying', leaseOwner: 'gone', leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(aiJobs.id, job.id));
    expect(await runner().runOnce()).toBe(true);
    expect(await jobOf(session, job.id)).toMatchObject({ state: 'done', outcome: 'already applied' });
    expect((await objectsOf(session)).filter((o) => o.type === 'frame')).toHaveLength(framesBefore);
  });

  it('a worker that stops cleanly hands its job back at once, without using up an attempt', async () => {
    const { session, ids } = await boardWithNotes();
    const job = (await startJob(session, ids)).body.job;
    const slow = slowProvider();
    const worker = runner(slow.provider, 'stopping-worker');
    worker.start();
    await until(async () => slow.started() && (await jobOf(session, job.id)).state === 'thinking', 'thinking');
    await worker.stop();
    expect(await getAiJob(database.db, job.id)).toMatchObject({ state: 'queued', attempts: 0, leaseOwner: null });
    expect(await runner().runOnce()).toBe(true);
    expect((await jobOf(session, job.id)).state).toBe('done');
  });

  it('when every provider fails, the job fails with an honest message, and can be retried', async () => {
    const { session, board, ids } = await boardWithNotes();
    const job = (await startJob(session, ids)).body.job;
    const failing = (name: 'gemini' | 'groq', why: string): AiProvider => ({
      name,
      model: 'test',
      generate: async () => {
        throw new ProviderError(name, why);
      },
    });
    const chain = providerChain(
      [failing('gemini', 'is rate limited'), failing('groq', 'timed out after 45 s')],
      logger,
    );
    expect(await runner(chain).runOnce()).toBe(true);
    expect(await jobOf(session, job.id)).toMatchObject({
      state: 'failed',
      error: 'The AI is unavailable right now. Gemini is rate limited. Groq timed out after 45 s.',
    });
    expect((await objectsOf(session)).some((o) => o.type === 'frame')).toBe(false);
    expect((await call(session.editor_token, 'POST', `${board}/ai/jobs/${job.id}/retry`)).status).toBe(202);
    expect(await runner().runOnce()).toBe(true);
    expect((await jobOf(session, job.id)).state).toBe('done');
  });
});
