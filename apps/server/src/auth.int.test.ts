import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RateLimits } from '@mirro/api';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger, type Logger } from '@mirro/runtime';
import { createSyncServer, type SyncServer } from '@mirro/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, buildApp } from './app';

/**
 * Accounts (P3, section 2 M1): sign-up, log-in, sessions in an HttpOnly cookie, sign-out, the cross-site guard and
 * rate limits, against the real app and database (PGlite, or Postgres with TEST_DATABASE_URL).
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let logger: Logger;
const apps: App[] = [];
const syncServers: SyncServer[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-auth-'));
  logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
});

afterAll(async () => {
  for (const app of apps) await app.close();
  for (const sync of syncServers) await sync.close();
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

function makeApp(rateLimits?: Partial<RateLimits>, { withBoards = false } = {}) {
  const config = {
    trustProxy: true,
    allowedOrigins: [],
    webDistDir: path.join(tempDir, 'none'),
    internalSecret: undefined,
    evalMode: true,
    rateLimits: { authPerIp: 1000, loginPerEmail: 1000, apiPerMinute: 10_000, ...rateLimits },
  };
  const sync = withBoards ? createSyncServer({ database, logger }) : undefined;
  if (sync) syncServers.push(sync);
  const app = buildApp({ config, logger, database, state: { shuttingDown: false }, sync });
  apps.push(app);
  return app;
}

let counter = 0;
const uniqueEmail = () => `person${++counter}.${Date.now()}@example.com`;

/** The session token from a response's Set-Cookie, and the cookie's attributes. */
function sessionFrom(response: { headers: Record<string, unknown> }) {
  const header = String(response.headers['set-cookie'] ?? '');
  const token = header.match(/^mirro_session=([^;]*)/)?.[1] ?? '';
  return { header, token, cookie: `mirro_session=${token}` };
}

describe('sign-up and log-in', () => {
  it('signs up, sets an HttpOnly session cookie (Secure only over HTTPS), and never returns secrets', async () => {
    const app = makeApp();
    const email = uniqueEmail();
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email, password: 'long enough', name: '  Ana  ' },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.user).toMatchObject({ email, name: 'Ana' });
    expect(body.user.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(JSON.stringify(body)).not.toMatch(/password|scrypt|mss_/);
    const { header, token } = sessionFrom(response);
    expect(token).toMatch(/^mss_/);
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/SameSite=Lax/);
    expect(header).toMatch(/Max-Age=2592000/); // 30 days
    expect(header).not.toMatch(/Secure/);

    const overHttps = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { 'x-forwarded-proto': 'https' },
      payload: { email: uniqueEmail(), password: 'long enough', name: 'Bo' },
    });
    expect(sessionFrom(overHttps).header).toMatch(/; Secure/);
  });

  it('refuses a second account for the same email, whatever its case', async () => {
    const app = makeApp();
    const email = uniqueEmail();
    await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email, password: 'long enough', name: 'A' },
    });
    const again = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: `  ${email.toUpperCase()} `, password: 'another one', name: 'B' },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('conflict');
  });

  it('rejects invalid sign-ups with the field that is wrong', async () => {
    const app = makeApp();
    for (const payload of [
      { email: 'not-an-email', password: 'long enough', name: 'A' },
      { email: uniqueEmail(), password: 'short', name: 'A' },
      { email: uniqueEmail(), password: 'long enough', name: '   ' },
      { email: uniqueEmail(), password: 'long enough', name: 'A', role: 'owner' }, // unknown field
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/auth/signup', payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().issues.length).toBeGreaterThan(0);
    }
  });

  it('logs in, knows who you are by cookie or Bearer, and logs out for good', async () => {
    const app = makeApp();
    const email = uniqueEmail();
    await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email, password: 'long enough', name: 'Cy' },
    });

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'nope nope' },
    });
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: uniqueEmail(), password: 'long enough' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().message).toBe(wrong.json().message); // does not reveal which emails exist

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: email.toUpperCase(), password: 'long enough' },
    });
    expect(login.statusCode).toBe(200);
    const { token, cookie } = sessionFrom(login);
    const byCookie = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(byCookie.json().user).toMatchObject({ email, name: 'Cy' });
    const byBearer = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(byBearer.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);

    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(logout.statusCode).toBe(204);
    expect(sessionFrom(logout).header).toMatch(/Max-Age=0/);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('an eval token is not a sign-in', async () => {
    const app = makeApp();
    const session = (await app.inject({ method: 'POST', url: '/api/eval/session' })).json();
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${session.owner_token}` },
    });
    expect(me.statusCode).toBe(401);
  });
});

describe('cross-site guard', () => {
  it('refuses API writes from another site, and allows the current host (any tunnel name)', async () => {
    const app = makeApp();
    const payload = { email: uniqueEmail(), password: 'long enough', name: 'D' };
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { origin: 'https://evil.example', host: 'mirro.test' },
      payload,
    });
    expect(foreign.statusCode).toBe(403);
    const sandboxed = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'null', host: 'mirro.test' },
      payload: { email: payload.email, password: payload.password },
    });
    expect(sandboxed.statusCode).toBe(403);
    const tunnel = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { origin: 'https://some-words.trycloudflare.com', 'x-forwarded-host': 'some-words.trycloudflare.com' },
      payload,
    });
    expect(tunnel.statusCode).toBe(201);
    const crossSiteNoOrigin = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSiteNoOrigin.statusCode).toBe(403);
  });
});

describe('rate limits', () => {
  it('limits log-in attempts per email, with Retry-After', async () => {
    const app = makeApp({ loginPerEmail: 3 });
    const email = uniqueEmail();
    for (let i = 0; i < 3; i++) {
      const attempt = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email, password: 'guess guess' },
      });
      expect(attempt.statusCode).toBe(401);
    }
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.9', // another address: the limit is per email
      payload: { email, password: 'guess guess' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('limits sign-up and log-in attempts per IP address', async () => {
    const app = makeApp({ authPerIp: 2 });
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/signup',
        remoteAddress: '198.51.100.7',
        payload: { email: uniqueEmail(), password: 'long enough', name: 'E' },
      });
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([201, 201, 429]);
  });

  it('limits API requests per IP, but never valid eval tokens; made-up eval tokens are cut off', async () => {
    const app = makeApp({ apiPerMinute: 5 }, { withBoards: true });
    const session = (await app.inject({ method: 'POST', url: '/api/eval/session', remoteAddress: '192.0.2.1' })).json();
    const plain = [];
    for (let i = 0; i < 6; i++) {
      plain.push((await app.inject({ method: 'GET', url: '/api/config', remoteAddress: '192.0.2.1' })).statusCode);
    }
    expect(plain).toEqual([200, 200, 200, 200, 200, 429]);

    // The same address keeps working with its eval token, far past the limit, and can still create eval sessions.
    for (let i = 0; i < 30; i++) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/boards/${session.board_id}/objects`,
        remoteAddress: '192.0.2.1',
        headers: { authorization: `Bearer ${session.viewer_token}` },
      });
      expect(response.statusCode).toBe(200);
    }
    expect(
      (await app.inject({ method: 'POST', url: '/api/eval/session', remoteAddress: '192.0.2.1' })).statusCode,
    ).toBe(200);

    const forged = [];
    for (let i = 0; i < 102; i++) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/boards/${session.board_id}/objects`,
        remoteAddress: '192.0.2.2',
        headers: { authorization: `Bearer mev_madeup${i}aaaaaaaa` },
      });
      forged.push(response.statusCode);
    }
    expect(forged.slice(0, 100).every((status) => status === 401)).toBe(true);
    expect(forged.slice(-1)).toEqual([429]);
  });
});
