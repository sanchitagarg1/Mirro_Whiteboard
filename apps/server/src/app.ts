import { randomBytes } from 'node:crypto';
import {
  AiWorkerStatus,
  aiInternalRoutes,
  aiRoutes,
  authRoutes,
  boardAdminRoutes,
  boardRoutes,
  catchUpRoutes,
  commentRoutes,
  evalRoutes,
  metaRoutes,
  sessionRoutes,
  shareLinkRoutes,
  versionRoutes,
  workspaceRoutes,
} from '@mirro/api';
import type { Database } from '@mirro/db';
import type { Logger } from '@mirro/runtime';
import type { SyncServer } from '@mirro/sync';
import Fastify from 'fastify';
import { registerBodyParsers } from './body-parsing';
import type { Config } from './config';
import { echoRoute } from './echo';
import { registerInternalRoutes } from './internal';
import { registerRequestGuards } from './request-guards';
import { registerWebApp } from './web-app';
import { attachWebSockets } from './websocket';

export interface ServerState {
  /** Set at the start of shutdown so /readyz tells load balancers to stop sending traffic. */
  shuttingDown: boolean;
}

export interface AppDeps {
  config: Pick<Config, 'trustProxy' | 'allowedOrigins' | 'webDistDir' | 'internalSecret' | 'evalMode'> &
    Partial<Pick<Config, 'rateLimits'>>;
  logger: Logger;
  database: Database;
  state: ServerState;
  /** The live document server. Optional so tests of other parts can run without it. */
  sync?: SyncServer;
}

const READY_CHECK_TIMEOUT_MS = 2_000;

/**
 * Builds the HTTP app without listening, so tests can call it with `app.inject()`.
 * One server, one port: health checks, WebSocket endpoints, and the built web app. The API (P1) is added here.
 */
export function buildApp({ config, logger, database, state, sync }: AppDeps) {
  const app = Fastify({
    loggerInstance: logger,
    // Behind a tunnel or load balancer, X-Forwarded-For/-Proto/-Host carry the real client IP, scheme and host.
    trustProxy: config.trustProxy,
    // Short random ids instead of Fastify's per-process counter, so ids stay unique across instances and restarts.
    genReqId: () => randomBytes(6).toString('base64url'),
  });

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

  // One JSON shape for every error, including Fastify's own (malformed JSON, body too large, wrong content type).
  app.setErrorHandler((error, request, reply) => {
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply
        .code(status)
        .send({ error: status === 400 ? 'invalid_input' : 'invalid_request', message: (error as Error).message });
    }
    request.log.error({ err: error }, 'request failed');
    return reply.code(500).send({ error: 'internal', message: 'internal error' });
  });

  registerBodyParsers(app);

  // What the server last heard from the AI worker (its provider, whether it is running), for the AI panel.
  const aiStatus = new AiWorkerStatus();
  registerInternalRoutes(
    app,
    config.internalSecret,
    sync ? [(internal) => aiInternalRoutes(internal, { database, sync, status: aiStatus })] : [],
  );
  registerRequestGuards(app, {
    trustProxy: config.trustProxy,
    allowedOrigins: config.allowedOrigins,
    limits: config.rateLimits,
  });
  app.register(metaRoutes, { evalMode: config.evalMode });
  app.register(authRoutes, { database, limits: config.rateLimits });
  app.register(workspaceRoutes, { database, sync });
  app.register(evalRoutes, { database, enabled: config.evalMode });
  if (sync) {
    app.register(boardRoutes, { database, sync });
    app.register(boardAdminRoutes, { database, sync });
    app.register(shareLinkRoutes, { database, sync, limits: config.rateLimits });
    app.register(versionRoutes, { database, sync });
    app.register(aiRoutes, { database, sync, status: aiStatus });
    app.register(commentRoutes, { database, sync });
    app.register(sessionRoutes, { database, sync });
    app.register(catchUpRoutes, { database, sync });
  }

  const sockets = attachWebSockets(app.server, {
    routes: sync ? [echoRoute, sync.route] : [echoRoute],
    logger,
    trustProxy: config.trustProxy,
    allowedOrigins: config.allowedOrigins,
  });
  // preClose runs before the HTTP server stops: open sockets would otherwise keep it from closing.
  app.addHook('preClose', () => sockets.closeAll());

  // Registered last: it also installs the 404 handler, which serves index.html for browser navigations.
  const web = registerWebApp(app, config.webDistDir);
  logger.info(
    { webDistDir: web.root, built: web.built },
    web.built ? 'serving the built web app' : 'web app not built; run npm run build to serve it from this port',
  );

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
