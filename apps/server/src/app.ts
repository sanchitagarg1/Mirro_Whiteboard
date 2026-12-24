import { randomBytes } from 'node:crypto';
import type { Database } from '@mirro/db';
import Fastify from 'fastify';
import type { Logger } from 'pino';
import type { Config } from './config';

export interface ServerState {
  /** Set at the start of shutdown so /readyz tells load balancers to stop sending traffic. */
  shuttingDown: boolean;
}

export interface AppDeps {
  config: Pick<Config, 'trustProxy'>;
  logger: Logger;
  database: Database;
  state: ServerState;
}

const READY_CHECK_TIMEOUT_MS = 2_000;

/**
 * Builds the HTTP app without listening, so tests can call it with `app.inject()`.
 * The API, the sync WebSocket and the static web app are registered here in later steps.
 */
export function buildApp({ config, logger, database, state }: AppDeps) {
  const app = Fastify({
    loggerInstance: logger,
    // Behind a tunnel or load balancer, X-Forwarded-For/-Proto/-Host carry the real client IP, scheme and host.
    trustProxy: config.trustProxy,
    // Short random ids instead of Fastify's per-process counter, so ids stay unique across instances and restarts.
    genReqId: () => randomBytes(6).toString('base64url'),
  });

  // Fastify's default 404 handler puts the raw URL (which may hold ?token=...) into a log message and the
  // response body, where path-based redaction cannot reach. The request log line already has the redacted URL.
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }));

  // Health checks run every few seconds in production; log them only when something is wrong.
  app.get('/healthz', { logLevel: 'warn' }, async () => ({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
  }));

  app.get('/readyz', { logLevel: 'warn' }, async (request, reply) => {
    if (state.shuttingDown) return reply.code(503).send({ status: 'shutting_down' });
    try {
      await withTimeout(database.ping(), READY_CHECK_TIMEOUT_MS);
      return { status: 'ready', database: database.kind };
    } catch (error) {
      request.log.warn({ err: error }, 'readiness check failed: database unreachable');
      return reply.code(503).send({ status: 'unavailable', reason: 'database unreachable' });
    }
  });

  return app;
}

/** The Fastify instance type, typed with our pino logger. */
export type App = ReturnType<typeof buildApp>;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
