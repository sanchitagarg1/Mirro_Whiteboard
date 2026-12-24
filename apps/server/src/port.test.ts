import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { assertPortFree, PortInUseError } from './port';

function listenOnRandomPort(): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolve(server));
  });
}

describe('assertPortFree', () => {
  it('resolves for a free port', async () => {
    const server = await listenOnRandomPort();
    const { port } = server.address() as net.AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    await expect(assertPortFree('127.0.0.1', port)).resolves.toBeUndefined();
  });

  it('rejects with PortInUseError and a helpful message when the port is taken', async () => {
    const server = await listenOnRandomPort();
    const { port } = server.address() as net.AddressInfo;
    try {
      const error = await assertPortFree('127.0.0.1', port).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PortInUseError);
      expect((error as Error).message).toContain(`Port ${port} is already in use`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
