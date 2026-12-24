import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';

export class DatabaseLockedError extends Error {
  constructor(
    readonly dataDir: string,
    readonly holderPid: number,
    readonly lockPath: string,
  ) {
    super(
      `The local database folder ${dataDir} is already in use${holderPid === process.pid ? ' by this process' : ` by another Mirro process (PID ${holderPid})`}. ` +
        'Only one process can open a PGlite folder. Stop the other server (Ctrl+C in its terminal) and try again. ' +
        `If no other Mirro process is running, delete ${lockPath}.`,
    );
    this.name = 'DatabaseLockedError';
  }
}

/**
 * PGlite is Postgres running inside this Node process. Two processes opening the same data folder
 * would corrupt it, and PGlite does not prevent that itself. This lock file, holding our PID, turns
 * the mistake into a clear error. A lock left by a process that crashed is detected and taken over.
 *
 * The lock lives next to the data folder (`<dir>.lock`), not inside it, because Postgres expects an
 * empty folder when it creates a new database. Returns a function that releases the lock.
 */
export function acquireDirectoryLock(dataDir: string): () => void {
  const lockPath = `${dataDir}.lock`;
  // Opening the same folder twice inside one process is just as harmful as two processes.
  if (locksHeldByThisProcess.has(lockPath)) throw new DatabaseLockedError(dataDir, process.pid, lockPath);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx'); // fails with EEXIST if the file already exists
      writeSync(fd, String(process.pid));
      closeSync(fd);
      locksHeldByThisProcess.add(lockPath);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off('exit', release);
        locksHeldByThisProcess.delete(lockPath);
        rmSync(lockPath, { force: true });
      };
      process.once('exit', release); // also release on process.exit() paths that skip close()
      return release;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holderPid = Number.parseInt(readFileSync(lockPath, 'utf8'), 10);
      // A file naming our own PID that we do not hold is stale: a crashed process whose PID was reused by us.
      if (holderPid > 0 && holderPid !== process.pid && isProcessAlive(holderPid)) {
        throw new DatabaseLockedError(dataDir, holderPid, lockPath);
      }
      rmSync(lockPath, { force: true }); // stale lock from a process that no longer exists
    }
  }
  throw new Error(`Could not acquire ${lockPath}`);
}

const locksHeldByThisProcess = new Set<string>();

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only checks that the process exists
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'; // exists, but owned by another user
  }
}
