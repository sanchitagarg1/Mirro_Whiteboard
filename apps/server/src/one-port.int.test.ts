import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Database } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { WS_PATHS } from '@mirro/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type AppDeps, buildApp } from './app';

// One port serves the web app, the API and WebSockets (section 3). These tests run a real listening server.
// The database is not under test here, so a stand-in that always answers ping is enough.
const fakeDatabase = {
  kind: 'pglite',
  location: 'test',
  ping: async () => {},
  migrate: async () => {},
  close: async () => {},
} as unknown as Database;

// Generated per run: a literal secret-looking string would (rightly) trip the gitleaks pre-commit hook.
const TEST_SECRET = randomBytes(24).toString('hex');
let tempDir: string;
let distDir: string;
const running: ReturnType<typeof buildApp>[] = [];

beforeAll(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-port-'));
  distDir = path.join(tempDir, 'dist');
  mkdirSync(path.join(distDir, 'assets'), { recursive: true });
  writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>Mirro fixture</title>');
  writeFileSync(path.join(distDir, 'assets', 'index-abc123.js'), 'console.log("fixture")');
  writeFileSync(path.join(distDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(path.join(tempDir, 'secret.txt'), 'outside the web root');
});

afterAll(async () => {
  await Promise.all(running.map((app) => app.close()));
  rmSync(tempDir, { recursive: true, force: true });
});

async function startServer(config: Partial<AppDeps['config']> = {}) {
  const app = buildApp({
    config: {
      trustProxy: true,
      allowedOrigins: [],
      webDistDir: distDir,
      internalSecret: TEST_SECRET,
      evalMode: false,
      ...config,
    },
    logger: await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test'),
    database: fakeDatabase,
    state: { shuttingDown: false },
  });
  running.push(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return { app, host: `127.0.0.1:${port}`, wsUrl: (p: string) => `ws://127.0.0.1:${port}${p}` };
}

/** Opens a WebSocket and reports either the open socket or the HTTP status the server refused it with. */
function connect(url: string, options: WebSocket.ClientOptions = {}) {
  return new Promise<{ ws: WebSocket } | { refused: number }>((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => resolve({ ws }));
    ws.once('unexpected-response', (_request, response) => resolve({ refused: response.statusCode ?? 0 }));
    ws.once('error', reject);
  });
}

async function openSocket(url: string, options?: WebSocket.ClientOptions): Promise<WebSocket> {
  const result = await connect(url, options);
  if (!('ws' in result)) throw new Error(`refused with ${result.refused}`);
  return result.ws;
}

const nextMessage = (ws: WebSocket) =>
  new Promise<string>((resolve) => ws.once('message', (data) => resolve(data.toString())));
const closeCode = (ws: WebSocket) => new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));

describe('WebSocket echo on the shared port', () => {
  it('echoes messages back (same-host Origin, as a browser sends)', async () => {
    const { host, wsUrl } = await startServer();
    const ws = await openSocket(wsUrl(WS_PATHS.echo), { origin: `http://${host}` });
    const reply = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'ping', id: 1, sentAt: 123 }));
    expect(JSON.parse(await reply)).toEqual({ type: 'ping', id: 1, sentAt: 123 });
    ws.close();
  });

  it('accepts clients without an Origin header (scripts, the smoke test)', async () => {
    const { wsUrl } = await startServer();
    const ws = await openSocket(wsUrl(WS_PATHS.echo));
    ws.close();
  });

  it('refuses a foreign Origin with 403 before the handshake completes', async () => {
    const { wsUrl } = await startServer();
    expect(await connect(wsUrl(WS_PATHS.echo), { origin: 'https://evil.example' })).toEqual({ refused: 403 });
  });

  it('accepts a tunnel origin through X-Forwarded-Host only when the proxy is trusted', async () => {
    const tunnel = {
      origin: 'https://quiet-river.trycloudflare.com',
      headers: { 'x-forwarded-host': 'quiet-river.trycloudflare.com' },
    };
    const trusted = await startServer({ trustProxy: true });
    (await openSocket(trusted.wsUrl(WS_PATHS.echo), tunnel)).close();

    const untrusted = await startServer({ trustProxy: false });
    expect(await connect(untrusted.wsUrl(WS_PATHS.echo), tunnel)).toEqual({ refused: 403 });
  });

  it('accepts an origin listed in ALLOWED_ORIGINS', async () => {
    const { wsUrl } = await startServer({ allowedOrigins: ['https://app.example.com'] });
    (await openSocket(wsUrl(WS_PATHS.echo), { origin: 'https://app.example.com' })).close();
  });

  it('refuses unknown WebSocket paths with 404', async () => {
    const { wsUrl } = await startServer();
    expect(await connect(wsUrl('/ws/nope'))).toEqual({ refused: 404 });
  });

  it('closes the socket with 1009 when a message exceeds the size limit', async () => {
    const { wsUrl } = await startServer();
    const ws = await openSocket(wsUrl(WS_PATHS.echo));
    const closed = closeCode(ws);
    ws.send('x'.repeat(17 * 1024));
    expect(await closed).toBe(1009);
  });

  it('on shutdown, closes open sockets with 1001 "going away"', async () => {
    const { app, wsUrl } = await startServer();
    const ws = await openSocket(wsUrl(WS_PATHS.echo));
    const closed = closeCode(ws);
    await app.close();
    expect(await closed).toBe(1001);
  });
});

describe('web app on the shared port', () => {
  const html = { accept: 'text/html,application/xhtml+xml' };

  it('serves index.html at / and revalidates it on every load', async () => {
    const { app } = await startServer();
    const response = await app.inject({ url: '/', headers: html });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Mirro fixture');
    expect(response.headers['cache-control']).toBe('no-cache');
  });

  it('caches content-hashed assets for a year', async () => {
    const { app } = await startServer();
    const response = await app.inject({ url: '/assets/index-abc123.js' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('does not cache un-hashed files for long', async () => {
    const { app } = await startServer();
    expect((await app.inject({ url: '/favicon.svg' })).headers['cache-control']).toBe('no-cache');
  });

  it('answers browser navigations to app routes with index.html, without echoing the token', async () => {
    const { app } = await startServer();
    const response = await app.inject({ url: '/board/b1?token=TOPSECRET', headers: html });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Mirro fixture');
    expect(response.body).not.toContain('TOPSECRET');
  });

  it.each([
    ['a missing asset', 'GET', '/assets/missing.js'],
    ['an unknown API route', 'GET', '/api/nothing'],
    ['an unknown WebSocket path over plain HTTP', 'GET', '/ws/nope'],
    ['a non-GET request', 'POST', '/board/b1'],
  ] as const)('returns a JSON 404 for %s, never index.html', async (_label, method, url) => {
    const { app } = await startServer();
    const response = await app.inject({ method, url, headers: html });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });

  it('returns a JSON 404 for app routes when the client did not ask for HTML (API clients, curl)', async () => {
    const { app } = await startServer();
    expect((await app.inject({ url: '/board/b1', headers: { accept: 'application/json' } })).statusCode).toBe(404);
  });

  it('never serves files outside the web root', async () => {
    const { app } = await startServer();
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt']) {
      const response = await app.inject({ url, headers: html });
      expect(response.body).not.toContain('outside the web root');
    }
  });

  it('explains how to build the web app when it has not been built yet', async () => {
    const { app } = await startServer({ webDistDir: path.join(tempDir, 'not-built') });
    const page = await app.inject({ url: '/', headers: html });
    expect(page.statusCode).toBe(503);
    expect(page.body).toContain('npm run build');
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
  });
});

describe('internal API for the worker', () => {
  it('answers /internal/ping with the right secret', async () => {
    const { app } = await startServer();
    const response = await app.inject({ url: '/internal/ping', headers: { authorization: `Bearer ${TEST_SECRET}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it.each([
    ['no header', undefined],
    ['a wrong secret', 'Bearer not-the-secret'],
    ['the secret without the Bearer scheme', TEST_SECRET],
    ['an empty bearer', 'Bearer '],
  ])('refuses %s with 401', async (_label, authorization) => {
    const { app } = await startServer();
    const headers = authorization === undefined ? {} : { authorization };
    expect((await app.inject({ url: '/internal/ping', headers })).statusCode).toBe(401);
  });

  it('is disabled (503) when INTERNAL_SECRET is not configured', async () => {
    const { app } = await startServer({ internalSecret: undefined });
    const response = await app.inject({ url: '/internal/ping', headers: { authorization: 'Bearer anything' } });
    expect(response.statusCode).toBe(503);
  });

  it('never falls back to the web app for /internal paths', async () => {
    const { app } = await startServer();
    const response = await app.inject({ url: '/internal/nope', headers: { accept: 'text/html' } });
    expect(response.statusCode).not.toBe(200);
  });
});
