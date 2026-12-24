import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Database, openDatabase } from '@mirro/db';
import { createLogger } from '@mirro/runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, buildApp, type ServerState } from './app';

const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;
const kind = testDatabaseUrl ? 'postgres' : 'pglite';

describe(`HTTP app with a real database (${kind})`, () => {
  let tempDir: string;
  let database: Database;
  let app: App;
  let logOutput = '';
  const state: ServerState = { shuttingDown: false };

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-app-'));
    const logs = new Writable({
      write(chunk, _encoding, done) {
        logOutput += chunk.toString();
        done();
      },
    });
    const logger = await createLogger({ logLevel: 'info', logFormat: 'json' }, 'test', logs);
    database = await openDatabase({ databaseUrl: testDatabaseUrl, pgliteDir: path.join(tempDir, 'pglite'), logger });
    await database.migrate();
    const config = {
      trustProxy: true,
      allowedOrigins: [],
      webDistDir: path.join(tempDir, 'no-web-build'),
      internalSecret: undefined,
    };
    app = buildApp({ config, logger, database, state });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await database?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('GET /healthz answers without touching the database', async () => {
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok' });
  });

  it('GET /readyz is 200 when the database answers', async () => {
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready', database: kind });
  });

  it('GET /readyz is 503 while shutting down', async () => {
    state.shuttingDown = true;
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    state.shuttingDown = false;
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'shutting_down' });
  });

  it('unknown routes return 404 without echoing or logging a token from the URL', async () => {
    const response = await app.inject({ method: 'GET', url: '/board/b1?token=TOPSECRET' });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain('TOPSECRET');
    expect(logOutput).toContain('/board/b1?token=[redacted]');
    expect(logOutput).not.toContain('TOPSECRET');
  });

  it('GET /readyz is 503 when the database is unreachable', async () => {
    await database.close();
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable', reason: 'database unreachable' });
  });
});

describe(`server process (${kind})`, () => {
  const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-proc-'));
  });
  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Runs the real entry point in a temp folder, so the repo's .env and ./data are never touched. */
  function startServer(env: Record<string, string>) {
    const child: ChildProcess = spawn(process.execPath, ['--import', tsxLoader, mainPath], {
      cwd: tempDir,
      env: { ...process.env, LOG_FORMAT: 'json', DATABASE_URL: testDatabaseUrl ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));
    const exitCode = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    return { child, exitCode, output: () => output };
  }

  it('starts, serves /readyz, and on SIGTERM shuts down cleanly and frees the database folder', async () => {
    const port = await freePort();
    const server = startServer({ PORT: String(port), PGLITE_DIR: 'pglite' });
    try {
      await waitForHttp(`http://127.0.0.1:${port}/readyz`, server.exitCode);
      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(ready.status).toBe(200);
      expect(server.output()).toContain('"msg":"Mirro server ready"');

      // Windows has no POSIX signals: child.kill() always terminates abruptly there, so the graceful
      // path is asserted on Linux and macOS (CI runs Linux). Ctrl+C on Windows does reach the handler.
      if (process.platform === 'win32') return;
      server.child.kill('SIGTERM');
      expect(await server.exitCode).toBe(0);
      expect(server.output()).toContain('"msg":"shutdown complete"');
      if (kind === 'pglite') {
        // The folder lock went away with the process: the database opens again at once.
        const silent = { info() {}, warn() {} };
        const reopened = await openDatabase({ pgliteDir: path.join(tempDir, 'pglite'), logger: silent });
        await reopened.close();
      }
    } finally {
      server.child.kill();
      await server.exitCode;
    }
  });

  it('exits 1 with a clear message when the port is already taken', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen({ host: '0.0.0.0', port: 0 }, resolve));
    const { port } = blocker.address() as net.AddressInfo;
    try {
      const server = startServer({ PORT: String(port), PGLITE_DIR: 'pglite-unused' });
      expect(await server.exitCode).toBe(1);
      expect(server.output()).toContain(`Port ${port} is already in use`);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('exits 1 with a clear message for invalid configuration', async () => {
    const server = startServer({ PORT: 'not-a-port' });
    expect(await server.exitCode).toBe(1);
    expect(server.output()).toContain('Invalid configuration');
    expect(server.output()).toContain('PORT');
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen({ host: '127.0.0.1', port: 0 }, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, exited: Promise<number | null>, timeoutMs = 45_000): Promise<void> {
  let hasExited = false;
  void exited.then(() => (hasExited = true));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasExited) throw new Error('server process exited before becoming ready');
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${url}`);
}
