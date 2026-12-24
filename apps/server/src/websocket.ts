import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Logger } from '@mirro/runtime';
import { type WebSocket, WebSocketServer } from 'ws';
import { firstHeaderValue, isAllowedOrigin } from './origin';

/**
 * One WebSocket endpoint. Handlers receive the `ws` socket and Node's request, which is what the Hocuspocus v4
 * bridge needs in P1 (it converts the request to a web `Request` and forwards messages to `handleMessage`).
 */
export interface WebSocketRoute {
  path: string;
  /** Largest message accepted, in bytes. Bigger messages close the socket (code 1009). */
  maxPayload: number;
  onConnection(socket: WebSocket, request: IncomingMessage): void;
}

export interface WebSocketOptions {
  routes: WebSocketRoute[];
  logger: Logger;
  trustProxy: boolean;
  allowedOrigins: readonly string[];
}

/**
 * Handles HTTP upgrades on the same server and port as the API and the web app (section 3). Each upgrade is
 * checked before the handshake completes: unknown path -> 404, foreign Origin -> 403. Returns `closeAll`, which
 * shutdown calls so open sockets get a proper "going away" close instead of being cut.
 */
export function attachWebSockets(server: Server, { routes, logger, trustProxy, allowedOrigins }: WebSocketOptions) {
  const endpoints = new Map(
    routes.map((route) => [
      route.path,
      { route, wss: new WebSocketServer({ noServer: true, maxPayload: route.maxPayload }) },
    ]),
  );
  const log = logger.child({ module: 'ws' });

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Without a listener, a client resetting the connection mid-handshake would crash the process.
    socket.on('error', (error) => log.debug({ err: error }, 'socket error during WebSocket handshake'));

    const path = new URL(request.url ?? '/', 'http://upgrade.invalid').pathname; // query (tokens) never logged
    const endpoint = endpoints.get(path);
    if (!endpoint) return rejectUpgrade(socket, 404, 'Not Found');

    const origin = request.headers.origin;
    const host = request.headers.host;
    const forwardedHost = firstHeaderValue(request.headers['x-forwarded-host']);
    if (!isAllowedOrigin({ origin, host, forwardedHost, trustProxy, allowedOrigins })) {
      log.warn({ path, origin, host, forwardedHost }, 'WebSocket rejected: origin does not match the host');
      return rejectUpgrade(socket, 403, 'Forbidden');
    }

    endpoint.wss.handleUpgrade(request, socket, head, (ws) => {
      const startedAt = Date.now();
      const client = { path, remoteAddress: clientAddress(request, trustProxy) };
      log.info(client, 'WebSocket connected');
      ws.on('close', (code) => log.info({ ...client, code, durationMs: Date.now() - startedAt }, 'WebSocket closed'));
      ws.on('error', (error) => log.warn({ ...client, err: error }, 'WebSocket error'));
      endpoint.route.onConnection(ws, request);
    });
  });

  return {
    get connectionCount() {
      let count = 0;
      for (const { wss } of endpoints.values()) count += wss.clients.size;
      return count;
    },

    /** Closes every socket with 1001 "going away", force-terminating any that do not finish within `graceMs`. */
    async closeAll(graceMs = 1_000): Promise<void> {
      const closing: Promise<void>[] = [];
      for (const { wss } of endpoints.values()) {
        for (const ws of wss.clients) {
          closing.push(
            new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                ws.terminate();
                resolve();
              }, graceMs);
              ws.once('close', () => {
                clearTimeout(timer);
                resolve();
              });
              ws.close(1001, 'server shutting down');
            }),
          );
        }
      }
      await Promise.all(closing);
      await Promise.all([...endpoints.values()].map(({ wss }) => new Promise((resolve) => wss.close(resolve))));
    },
  };
}

export type WebSockets = ReturnType<typeof attachWebSockets>;

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function clientAddress(request: IncomingMessage, trustProxy: boolean): string | undefined {
  return (trustProxy && firstHeaderValue(request.headers['x-forwarded-for'])) || request.socket.remoteAddress;
}
