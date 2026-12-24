import { createHash, timingSafeEqual } from 'node:crypto';
import type { MirroFastify } from './fastify-types';

/**
 * The internal API between the server and the worker (section 3). The worker never opens the database (only one
 * process may open a PGlite folder), so in P5 it claims AI jobs, reports progress and submits results through these
 * routes. Every request must carry `Authorization: Bearer <INTERNAL_SECRET>`.
 *
 * P0 has one route, `/internal/ping`, which the worker calls to prove the channel and the secret work.
 */
export function registerInternalRoutes(app: MirroFastify, internalSecret: string | undefined): void {
  app.register(async (internal) => {
    internal.addHook('onRequest', async (request, reply) => {
      if (internalSecret === undefined) {
        return reply.code(503).send({ error: 'internal_api_disabled', reason: 'INTERNAL_SECRET is not set' });
      }
      if (!bearerMatches(request.headers.authorization, internalSecret)) {
        request.log.warn('internal API request with a missing or wrong secret');
        return reply.code(401).send({ error: 'unauthorized' });
      }
    });

    internal.get('/internal/ping', { logLevel: 'warn' }, async () => ({ status: 'ok' }));
  });
}

/** Constant-time comparison, so response timing reveals nothing about the secret. Hashing first equalises length. */
export function bearerMatches(header: string | undefined, secret: string): boolean {
  const presented = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(presented), digest(secret)) && presented.length > 0;
}
