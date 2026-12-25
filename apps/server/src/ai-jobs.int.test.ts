import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { aiJobs, claimAiJob, type Database, getAiJob, getJobAudio, openDatabase, setBoardMember } from '@mirro/db';
import { createLogger, type Logger } from '@mirro/runtime';
import {
  AI_JOB_MESSAGE,
  type AiJobInfo,
  type AiJobState,
  getAiBatch,
  getObjects,
  type ThreadInfo,
  WS_PATHS,
} from '@mirro/shared';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { type AiProvider, demoProvider, demoTranscriber, ProviderError, providerChain } from '@mirro/worker/ai';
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
    transcriber: demoTranscriber(),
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

describe('AI diagrams and summaries (section 6 (b) and (c))', () => {
  const view = { x: 0, y: 0, w: 1200, h: 800 };
  const start = (session: Session, body: unknown) =>
    call(session.editor_token, 'POST', `/api/boards/${session.board_id}/ai/jobs`, body);
  const board = (session: Session) => sync.withBoard(session.board_id, {}, (doc) => getObjects(doc));

  it('"draw the architecture of a URL shortener": laid out with ELK into shapes, frames and bound connectors, in free space', async () => {
    const { session } = await boardWithNotes();
    const before = await board(session);
    const created = await start(session, {
      kind: 'diagram',
      input: { prompt: 'Draw the architecture of a URL shortener', viewport: view },
    });
    expect(created.status).toBe(202);
    expect(await runner().runOnce()).toBe(true);
    const job = await jobOf(session, created.body.job.id);
    expect(job).toMatchObject({ state: 'done', provider: 'demo', outcome: '10 boxes, 10 connections, 3 groups' });

    const added = (await board(session)).filter((o) => o.id.startsWith(`${job.id}-`));
    const ids = new Set(added.map((o) => o.id));
    expect(added.filter((o) => o.type === 'frame').map((o) => o.text)).toEqual(['Serving', 'Storage', 'Analytics']);
    expect(added.filter((o) => o.type === 'rect' || o.type === 'ellipse')).toHaveLength(10);
    const connectors = added.filter((o) => o.type === 'connector');
    expect(connectors).toHaveLength(10);
    for (const connector of connectors) {
      expect(ids.has(connector.from ?? '')).toBe(true); // bound to the diagram's own boxes: nothing dangles
      expect(ids.has(connector.to ?? '')).toBe(true);
    }
    // Boxes inside their group's frame, and nothing on top of the notes that were already there.
    const frames = new Map(added.filter((o) => o.type === 'frame').map((o) => [o.id, o]));
    for (const box of added.filter((o) => o.parentId)) {
      const frame = frames.get(box.parentId ?? '');
      expect(frame).toBeDefined();
      expect(box.x).toBeGreaterThanOrEqual(frame?.x ?? 0);
      expect(box.x + box.w).toBeLessThanOrEqual((frame?.x ?? 0) + (frame?.w ?? 0));
    }
    for (const box of added.filter((o) => o.type !== 'connector')) {
      for (const note of before) {
        const apart =
          box.x >= note.x + note.w || note.x >= box.x + box.w || box.y >= note.y + note.h || note.y >= box.y + box.h;
        expect(apart).toBe(true);
      }
    }
  });

  it('a summary lands as a frame of text and action-item stickies; owners are never invented; sources are kept', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    const notes = [
      'Decided: launch on Monday',
      'Who owns the migration?',
      'Priya will update the docs by Friday',
      'Fix the login bug',
    ];
    const ids: string[] = [];
    for (const [i, text] of notes.entries()) {
      const object = await call(session.editor_token, 'POST', `/api/boards/${session.board_id}/objects`, {
        type: 'sticky',
        x: i * 200,
        y: 0,
        w: 160,
        h: 120,
        text,
      });
      ids.push(object.body.id);
    }
    const created = await start(session, { kind: 'summary', input: { viewport: view } });
    expect(created.status).toBe(202);
    expect(await runner().runOnce()).toBe(true);
    const job = await jobOf(session, created.body.job.id);
    expect(job).toMatchObject({ state: 'done', outcome: '2 points, 2 action items' });

    const objects = await board(session);
    expect(objects.find((o) => o.id === `${job.id}-frame`)).toMatchObject({ type: 'frame', text: 'Summary' });
    expect(objects.find((o) => o.id === `${job.id}-text`)?.text).toContain('Decisions\n• Decided: launch on Monday');
    const stickies = objects.filter((o) => o.parentId === `${job.id}-frame` && o.type === 'sticky').map((o) => o.text);
    expect(stickies).toEqual([
      'Priya will update the docs by Friday\nOwner: Priya\nDue: Friday',
      'Fix the login bug\nOwner: Unassigned',
    ]);
    const batch = await sync.withBoard(session.board_id, {}, (doc) => getAiBatch(doc, job.id));
    const result = batch?.result as {
      decisions: Array<{ sources: string[] }>;
      actionItems: Array<{ sources: string[] }>;
    };
    expect(result.decisions[0]?.sources).toEqual([ids[0]]); // the note's real id
    expect(result.actionItems.map((item) => item.sources)).toEqual([[ids[2]], [ids[3]]]);
  });

  it('a summary reads what people wrote: a selected frame stands for its notes; titles and arrow labels are not notes', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    const add = async (body: Record<string, unknown>) =>
      (await call(session.editor_token, 'POST', `/api/boards/${session.board_id}/objects`, body)).body.id as string;
    const frame = await add({ type: 'frame', x: 0, y: 0, w: 600, h: 400, text: 'Retro' });
    const inside = await add({
      type: 'sticky',
      x: 40,
      y: 60,
      w: 160,
      h: 120,
      text: 'Fix the login bug',
      parentId: frame,
    });
    const outside = await add({ type: 'sticky', x: 900, y: 0, w: 160, h: 120, text: 'Not selected' });
    await add({ type: 'connector', x: 200, y: 100, w: 700, h: 0, text: 'depends on', from: inside, to: outside });

    const selected = await start(session, { kind: 'summary', input: { objectIds: [frame], viewport: view } });
    expect(selected.status).toBe(202);
    expect((await getAiJob(database.db, selected.body.job.id))?.input).toEqual({ objectIds: [inside], viewport: view });

    const whole = await start(session, { kind: 'summary', input: { viewport: view } });
    expect((await getAiJob(database.db, whole.body.job.id))?.input).toEqual({
      objectIds: [outside, inside], // reading order: top to bottom, then left to right
      viewport: view,
    });
    // Not run here: cancelled, so a later test's worker never picks them up instead of its own job.
    for (const job of [selected, whole]) {
      await call(session.editor_token, 'POST', `/api/boards/${session.board_id}/ai/jobs/${job.body.job.id}/cancel`);
    }
  });

  it('refuses a diagram without a description, and a summary of an empty board', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    expect((await start(session, { kind: 'diagram', input: { prompt: 'x', viewport: view } })).status).toBe(400);
    expect((await start(session, { kind: 'diagram', input: { prompt: 'a web app' } })).status).toBe(400);
    const empty = await start(session, { kind: 'summary', input: { viewport: view } });
    expect(empty.status).toBe(400);
    expect(empty.body.message).toBe('there is nothing written to summarise');
  });
});

describe('Critique my system design (Bonus 1)', () => {
  const view = { x: 0, y: 0, w: 1200, h: 800 };

  async function designBoard() {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    const board = `/api/boards/${session.board_id}`;
    const add = async (body: Record<string, unknown>) =>
      (await call(session.editor_token, 'POST', `${board}/objects`, body)).body.id as string;
    const web = await add({ type: 'ellipse', x: 0, y: 0, w: 170, h: 80, text: 'Web app' });
    const api = await add({ type: 'rect', x: 300, y: 0, w: 180, h: 80, text: 'Orders API' });
    const db = await add({ type: 'ellipse', x: 600, y: 0, w: 180, h: 90, text: 'Orders database' });
    await add({ type: 'connector', x: 170, y: 40, w: 130, h: 0, text: 'HTTPS', from: web, to: api });
    await add({ type: 'connector', x: 480, y: 40, w: 120, h: 0, text: 'SQL', from: api, to: db });
    return { session, board, web, api, db };
  }

  it('findings are posted as comment threads by Mirro AI, pinned to real shapes, once per job', async () => {
    const { session, board, web, api, db } = await designBoard();
    const created = await call(session.editor_token, 'POST', `${board}/ai/jobs`, {
      kind: 'critique',
      input: { viewport: view },
    });
    expect(created.status).toBe(202);
    expect(await runner().runOnce()).toBe(true);
    const job = await jobOf(session, created.body.job.id);
    expect(job).toMatchObject({ state: 'done', provider: 'demo' });
    expect(job.outcome).toMatch(/^\d+ findings posted as comments$/);

    const threads = (await call(session.viewer_token, 'GET', `${board}/comments`)).body.threads as ThreadInfo[];
    expect(threads.length).toBeGreaterThanOrEqual(3);
    const shapes = new Set([web, api, db]);
    for (const thread of threads) {
      expect(thread.comments[0]).toMatchObject({ authorName: 'Mirro AI', authorId: null });
      expect(thread.ai).toMatchObject({ jobId: job.id, provider: 'demo', fixBatchId: null });
      expect(shapes.has(thread.objectId ?? '')).toBe(true); // pinned to a shape of the design
      for (const target of thread.ai?.targets ?? []) expect(shapes.has(target)).toBe(true);
    }
    const spof = threads.find((t) => t.ai?.category === 'single-point-of-failure');
    expect(spof?.comments[0]?.body).toContain('High · Single point of failure: One Orders database for everything');
    expect(spof?.objectId).toBe(db);
    // No board edit: no version was saved for a critique.
    expect((await call(session.viewer_token, 'GET', `${board}/versions`)).body.versions).toEqual([]);

    // A crash mid-apply: the job is taken again, and finds its threads already posted.
    await database.db
      .update(aiJobs)
      .set({ state: 'applying', leaseOwner: 'gone', leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(aiJobs.id, job.id));
    expect(await runner().runOnce()).toBe(true);
    expect(await jobOf(session, job.id)).toMatchObject({ state: 'done', outcome: 'already applied' });
    expect((await call(session.viewer_token, 'GET', `${board}/comments`)).body.threads).toHaveLength(threads.length);
  });

  it('"Apply fix" adds the missing component as an undoable AI batch; "Resolve all" closes the findings', async () => {
    const { session, board, db } = await designBoard();
    const created = await call(session.editor_token, 'POST', `${board}/ai/jobs`, {
      kind: 'critique',
      input: { viewport: view },
    });
    expect(await runner().runOnce()).toBe(true);
    const threads = (await call(session.viewer_token, 'GET', `${board}/comments`)).body.threads as ThreadInfo[];
    const spof = threads.find((t) => t.ai?.addComponent?.label === 'Read replica') as ThreadInfo;
    const url = `${board}/comments/${spof.id}/apply-fix`;

    expect((await call(session.commenter_token, 'POST', url)).status).toBe(403); // a board edit: editors and owners
    const applied = await call(session.editor_token, 'POST', url);
    expect(applied.status).toBe(200);
    expect(applied.body.batchId).toBe(`${spof.id}-fix`);
    expect(applied.body.thread).toMatchObject({ resolvedByName: 'Eval editor', ai: { fixBatchId: `${spof.id}-fix` } });
    expect(applied.body.thread.comments.at(-1).body).toBe('Applied the suggested fix: added “Read replica”.');
    const objects = await sync.withBoard(session.board_id, {}, (doc) => getObjects(doc));
    expect(objects.find((o) => o.id === `${spof.id}-fix-n1`)).toMatchObject({ type: 'ellipse', text: 'Read replica' });
    expect(objects.find((o) => o.id === `${spof.id}-fix-e1`)).toMatchObject({ type: 'connector', to: db });
    expect((await call(session.editor_token, 'POST', url)).status).toBe(409); // once
    const versions = (await call(session.viewer_token, 'GET', `${board}/versions`)).body.versions;
    expect(versions[0]).toMatchObject({ kind: 'pre-ai', name: 'Before AI fix' });

    // Like any AI change, anyone can undo it.
    const batch = await sync.withBoard(session.board_id, {}, (doc) => getAiBatch(doc, `${spof.id}-fix`));
    expect(batch).toMatchObject({ kind: 'critique', status: 'applied', requestedByName: 'Eval editor' });

    expect((await call(session.viewer_token, 'POST', `${board}/comments/resolve-all`, {})).status).toBe(403);
    const resolved = await call(session.commenter_token, 'POST', `${board}/comments/resolve-all`, {
      jobId: created.body.job.id,
    });
    expect(resolved.body.resolved).toBe(threads.length - 1); // the applied one was already resolved
    const after = (await call(session.viewer_token, 'GET', `${board}/comments`)).body.threads as ThreadInfo[];
    expect(after.every((t) => t.resolvedAt)).toBe(true);
  });
});

describe('Voice to stickies (Bonus 2)', () => {
  const upload = (token: string, boardId: string, body: Uint8Array | string, type = 'audio/webm;codecs=opus') =>
    fetch(`http://${base}/api/boards/${boardId}/ai/voice`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': type },
      body,
    });
  const recording = new Uint8Array([26, 69, 223, 163, ...new Array(2000).fill(7)]);

  it('a recording becomes ideas for the person who recorded it; nothing is added to the board by the server', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    const response = await upload(session.editor_token, session.board_id, recording);
    expect(response.status).toBe(202);
    const { job } = (await response.json()) as { job: AiJobInfo };
    expect(job).toMatchObject({ kind: 'voice', state: 'queued', result: null });
    expect((await getJobAudio(database.db, job.id))?.data).toHaveLength(recording.length);

    expect(await runner().runOnce()).toBe(true);
    const done = await jobOf(session, job.id);
    expect(done).toMatchObject({ state: 'done', provider: 'demo', outcome: '4 ideas to review' });
    expect(done.result).toMatchObject({
      transcribedBy: 'demo',
      ideas: [
        'Add a dark mode for late-night users',
        'The checkout is too slow on mobile',
        'Run a short survey with ten customers next week',
        'Offer a free trial for teams',
      ],
    });
    expect(await getJobAudio(database.db, job.id)).toBeNull(); // transcribed: the recording is gone
    expect((await call(session.viewer_token, 'GET', `/api/boards/${session.board_id}/objects`)).body.objects).toEqual(
      [],
    );
    expect((await call(session.viewer_token, 'GET', `/api/boards/${session.board_id}/versions`)).body.versions).toEqual(
      [],
    );
  });

  it('only editors and owners; only audio; not empty; not too large', async () => {
    const session: Session = (await call(null, 'POST', '/api/eval/session')).body;
    expect((await upload(session.commenter_token, session.board_id, recording)).status).toBe(403);
    expect((await upload(session.viewer_token, session.board_id, recording)).status).toBe(403);
    expect((await upload(session.editor_token, session.board_id, 'hello', 'text/plain')).status).toBe(400);
    expect((await upload(session.editor_token, session.board_id, new Uint8Array(0))).status).toBe(400);
    // In process: over a socket the server answers 413 and closes before the client has finished sending.
    const tooLarge = await app.inject({
      method: 'POST',
      url: `/api/boards/${session.board_id}/ai/voice`,
      headers: { authorization: `Bearer ${session.editor_token}`, 'content-type': 'audio/webm' },
      payload: Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    expect(tooLarge.statusCode).toBe(413);
  });
});
