import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { createLogger } from '@mirro/runtime';
import { describe, expect, it } from 'vitest';
import { createHeartbeat, type FetchLike } from './heartbeat';

const SECRET = randomBytes(24).toString('hex'); // generated per run, never a literal

async function setup(responses: Array<number | 'network-error'>) {
  const lines: Array<{ level: number; msg: string; problem?: string }> = [];
  const destination = new Writable({
    write(chunk, _encoding, done) {
      lines.push(JSON.parse(chunk.toString()));
      done();
    },
  });
  const logger = await createLogger({ logLevel: 'info', logFormat: 'json' }, 'worker', destination);
  const calls: Array<{ url: string; authorization: string | undefined }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization });
    const next = responses.shift() ?? 200;
    if (next === 'network-error') throw new Error('connect ECONNREFUSED 127.0.0.1:4000');
    return { ok: next >= 200 && next < 300, status: next };
  };
  const heartbeat = createHeartbeat({
    serverUrl: 'http://127.0.0.1:4000',
    internalSecret: SECRET,
    intervalMs: 1_000,
    logger,
    fetch,
  });
  return { heartbeat, calls, lines, messages: () => lines.map((line) => line.msg) };
}

describe('worker heartbeat', () => {
  it('calls /internal/ping with the secret and reports connected', async () => {
    const { heartbeat, calls, messages } = await setup([200]);
    await heartbeat.beat();
    expect(calls).toEqual([{ url: 'http://127.0.0.1:4000/internal/ping', authorization: `Bearer ${SECRET}` }]);
    expect(heartbeat.state).toBe('connected');
    expect(messages()).toEqual(['connected to the server']);
  });

  it('logs only on changes: lost once, then back once', async () => {
    const { heartbeat, messages } = await setup([200, 'network-error', 'network-error', 503, 200, 200]);
    for (let i = 0; i < 6; i++) await heartbeat.beat();
    expect(messages()).toEqual([
      'connected to the server',
      'lost the server; will keep retrying',
      'reconnected to the server',
    ]);
  });

  it('waits quietly while the server is still starting (info once, no warning)', async () => {
    const { heartbeat, lines, messages } = await setup(['network-error', 'network-error', 200]);
    for (let i = 0; i < 3; i++) await heartbeat.beat();
    expect(messages()).toEqual(['waiting for the server', 'connected to the server']);
    expect(lines.every((line) => line.level <= 30)).toBe(true); // 30 = info
  });

  it('explains a secret mismatch instead of a bare 401', async () => {
    const { heartbeat, lines } = await setup([200, 401]);
    await heartbeat.beat();
    await heartbeat.beat();
    expect(heartbeat.state).toBe('unreachable');
    expect(lines[1]?.problem).toContain('INTERNAL_SECRET');
  });
});
