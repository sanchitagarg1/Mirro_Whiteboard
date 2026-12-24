import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export class DatabaseLockedError extends Error {
  constructor(
    readonly dataDir: string,
    readonly holderPid: number | undefined,
  ) {
    const holder =
      holderPid === process.pid
        ? 'by this process'
        : `by another Mirro process${holderPid === undefined ? '' : ` (PID ${holderPid})`}`;
    super(
      `The local database folder ${dataDir} is already in use ${holder}. Only one process can open a PGlite ` +
        'folder. Stop the other server (Ctrl+C in its terminal) and try again.',
    );
    this.name = 'DatabaseLockedError';
  }
}

/**
 * PGlite is Postgres running inside this Node process. Two processes opening the same data folder would corrupt it,
 * and PGlite does not prevent that itself.
 *
 * The lock is a local socket that this process listens on: a named pipe on Windows, a Unix domain socket elsewhere,
 * named after the data folder. The operating system releases it the moment the process exits, even after a crash
 * or a hard kill, so there is never a stale lock to clean up and no process ID is ever guessed at. Anyone who finds
 * the lock taken connects to it and is told the holder's PID, for the error message.
 *
 * (The first version used a PID file. After a hard kill, Windows gave the dead server's PID to smartscreen.exe, and
 * the next start refused to run because "PID 21788 is alive".)
 *
 * Returns a function that releases the lock.
 */
export async function acquireDirectoryLock(dataDir: string): Promise<() => Promise<void>> {
  const address = lockAddress(dataDir);
  // Opening the same folder twice inside one process is just as harmful as two processes.
  if (locksHeldByThisProcess.has(address)) throw new DatabaseLockedError(dataDir, process.pid);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const server = await listen(address);
      locksHeldByThisProcess.add(address);
      rmSync(`${dataDir}.lock`, { force: true }); // leftover from the PID-file version
      return releaser(server, address);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      const holder = await askHolder(address);
      if (holder.alive) throw new DatabaseLockedError(dataDir, holder.pid);
      // Only possible for Unix sockets: the socket file of a process that died. Nobody answers, so remove it.
      rmSync(address, { force: true });
    }
  }
  throw new Error(`Could not lock ${dataDir}`);
}

const locksHeldByThisProcess = new Set<string>();

/** Stable per folder, safe as a pipe or socket name, short enough for the Unix socket path limit (~104 bytes). */
export function lockAddress(dataDir: string): string {
  const normalised = process.platform === 'win32' ? path.resolve(dataDir).toLowerCase() : path.resolve(dataDir);
  const id = createHash('sha256').update(normalised).digest('hex').slice(0, 24);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\mirro-pglite-${id}`
    : path.join(os.tmpdir(), `mirro-pglite-${id}.sock`);
}

function listen(address: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end(`${process.pid}\n`));
    server.once('error', reject);
    server.listen(address, () => {
      server.off('error', reject);
      server.unref(); // the lock alone must not keep a process alive
      resolve(server);
    });
  });
}

/** Connects to a taken lock. A live holder answers with its PID; a dead Unix socket file refuses the connection. */
function askHolder(address: string): Promise<{ alive: boolean; pid?: number }> {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    let reply = '';
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ alive: true }); // something holds it but does not answer: treat as taken, never as free
    }, 2_000);
    socket.on('data', (chunk) => {
      reply += chunk;
    });
    socket.on('end', () => {
      clearTimeout(timer);
      const pid = Number.parseInt(reply, 10);
      resolve(pid > 0 ? { alive: true, pid } : { alive: true });
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ alive: !(error.code === 'ECONNREFUSED' || error.code === 'ENOENT') });
    });
  });
}

function releaser(server: net.Server, address: string): () => Promise<void> {
  let released: Promise<void> | undefined;
  const removeSocketFile = () => {
    if (process.platform !== 'win32') rmSync(address, { force: true });
  };
  process.once('exit', removeSocketFile); // a process.exit() that skips close() should not leave a socket file
  return () => {
    released ??= new Promise<void>((resolve) => {
      locksHeldByThisProcess.delete(address);
      process.off('exit', removeSocketFile);
      server.close(() => resolve());
    });
    return released;
  };
}
