import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, buildApp } from './app';

/**
 * Section 1's `POST /api/eval/session` takes no body, and clients send "no body" in different ways. Each must work;
 * bodies that really are wrong must still be refused.
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
let tempDir: string;
let database: Database;
let app: App;
let url: string;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-body-'));
  const logger = await createLogger({ logLevel: 'silent', logFormat: 'json' }, 'test');
  database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
  await database.migrate();
  const config = {
    trustProxy: true,
    allowedOrigins: [],
    webDistDir: path.join(tempDir, 'none'),
    internalSecret: undefined,
    evalMode: true,
  };
  app = buildApp({ config, logger, database, state: { shuttingDown: false } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/eval/session`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const post = (headers: Record<string, string>, body?: string) => fetch(url, { method: 'POST', headers, body });

describe('POST bodies', () => {
  it.each([
    ['no body and no content type (curl -X POST)', {}, undefined],
    [
      'an empty form body (PowerShell Invoke-RestMethod, curl -d "")',
      { 'content-type': 'application/x-www-form-urlencoded' },
      '',
    ],
    ['JSON content type with nothing after it', { 'content-type': 'application/json' }, ''],
    ['JSON content type with only whitespace', { 'content-type': 'application/json; charset=utf-8' }, '  \n'],
    ['an empty JSON object', { 'content-type': 'application/json' }, '{}'],
    ['an empty body of some other type', { 'content-type': 'application/octet-stream' }, ''],
  ])('creates an eval session with %s', async (_, headers, body) => {
    const response = await post(headers, body);
    expect(response.status).toBe(200);
    expect(Object.keys((await response.json()) as object).sort()).toEqual([
      'board_id',
      'commenter_token',
      'editor_token',
      'owner_token',
      'viewer_token',
    ]);
  });

  it('still refuses a body that is not JSON (415), broken JSON (400) and prototype poisoning (400)', async () => {
    expect((await post({ 'content-type': 'application/x-www-form-urlencoded' }, 'a=1')).status).toBe(415);
    expect((await post({ 'content-type': 'application/xml' }, '<a/>')).status).toBe(415);
    expect((await post({ 'content-type': 'application/json' }, '{"a":')).status).toBe(400);
    expect((await post({ 'content-type': 'application/json' }, '{"__proto__":{"admin":true}}')).status).toBe(400);
    expect((await post({ 'content-type': 'application/json' }, '{"constructor":{"prototype":{}}}')).status).toBe(400);
  });
});
