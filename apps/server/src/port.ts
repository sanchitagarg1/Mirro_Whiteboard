import net from 'node:net';

export class PortInUseError extends Error {
  constructor(readonly port: number) {
    super(
      `Port ${port} is already in use. Is Mirro already running (npm run dev or npm start in another terminal)? ` +
        `Stop that process, or choose another port by setting PORT in .env (for example PORT=${port + 1}).`,
    );
    this.name = 'PortInUseError';
  }
}

/**
 * Checks the port before anything else starts (database, migrations), so "port busy" is the first and only
 * error the user sees instead of a database lock error or a half-started server.
 */
export function assertPortFree(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (error: NodeJS.ErrnoException) =>
      reject(error.code === 'EADDRINUSE' ? new PortInUseError(port) : error),
    );
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve()));
  });
}
