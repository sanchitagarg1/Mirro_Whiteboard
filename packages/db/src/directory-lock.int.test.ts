import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acquireDirectoryLock, DatabaseLockedError } from './directory-lock';

const lockModule = new URL('./directory-lock.ts', import.meta.url).href;
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

/** Starts another Node process that takes the lock and holds it until killed. Resolves once it holds it. */
function holdLockInAnotherProcess(dataDir: string): Promise<ChildProcess> {
  const script = [
    `const { acquireDirectoryLock } = await import(${JSON.stringify(lockModule)});`,
    'await acquireDirectoryLock(process.env.LOCK_DIR);',
    "process.stdout.write('locked\\n');",
    'setInterval(() => {}, 60_000);',
  ].join('\n');
  const child = spawn(process.execPath, ['--import', tsxLoader, '--input-type=module', '-e', script], {
    env: { ...process.env, LOCK_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk) => (stderr += chunk));
    child.stdout?.on('data', (chunk) => String(chunk).includes('locked') && resolve(child));
    child.once('exit', (code) => reject(new Error(`lock holder exited early (code ${code}): ${stderr}`)));
  });
}

const exited = (child: ChildProcess) => new Promise((resolve) => child.once('exit', resolve));

describe('PGlite folder lock (OS-held local socket)', () => {
  let tempDir: string;
  beforeAll(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'mirro-lock-'));
  });
  afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

  it('refuses while another process holds the lock, and names that process', async () => {
    const dataDir = path.join(tempDir, 'held');
    const holder = await holdLockInAnotherProcess(dataDir);
    try {
      const error = await acquireDirectoryLock(dataDir).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DatabaseLockedError);
      expect((error as DatabaseLockedError).holderPid).toBe(holder.pid);
      expect((error as Error).message).toContain(`PID ${holder.pid}`);
    } finally {
      holder.kill();
      await exited(holder);
    }
  });

  it('is free the moment the holder dies, even when it is killed with no chance to clean up', async () => {
    const dataDir = path.join(tempDir, 'crash');
    const holder = await holdLockInAnotherProcess(dataDir);
    holder.kill('SIGKILL');
    await exited(holder);
    const release = await acquireDirectoryLock(dataDir);
    await release();
  });

  it('refuses a second acquire in the same process, and allows it again after release', async () => {
    const dataDir = path.join(tempDir, 'same-process');
    const release = await acquireDirectoryLock(dataDir);
    const error = await acquireDirectoryLock(dataDir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseLockedError);
    expect((error as DatabaseLockedError).holderPid).toBe(process.pid);
    await release();
    await release(); // releasing twice is harmless
    const again = await acquireDirectoryLock(dataDir);
    await again();
  });

  it('different folders do not block each other', async () => {
    const releaseA = await acquireDirectoryLock(path.join(tempDir, 'a'));
    const releaseB = await acquireDirectoryLock(path.join(tempDir, 'b'));
    await Promise.all([releaseA(), releaseB()]);
  });
});
