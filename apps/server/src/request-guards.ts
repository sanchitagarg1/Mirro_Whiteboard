import { DEFAULT_RATE_LIMITS, RateLimiter, type RateLimits, sendError } from '@mirro/api';
import { bearerToken } from '@mirro/db';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { MirroFastify } from './fastify-types';
import { firstHeaderValue, isAllowedOrigin } from './origin';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const pathOf = (request: FastifyRequest) => request.url.split('?')[0] ?? '';

/**
 * Two guards in front of every API route.
 *
 * 1. Cross-site requests. A signed-in browser sends its session cookie automatically, so a page on another site
 *    could try to make it change something (CSRF). SameSite=Lax already keeps the cookie off other sites' POSTs;
 *    as a second wall, an API write whose `Origin` is another site is refused, with the same rule the WebSocket
 *    handshake uses (the current host, whatever the tunnel name, or ALLOWED_ORIGINS). No Origin means no browser.
 *
 * 2. Rate limits per IP address. Eval traffic is never limited (section 1): creating eval sessions, and requests
 *    with an eval token, do not count. A flood of made-up eval tokens is still cut off: each one is answered 401,
 *    and an address that collects too many 401s for eval tokens is limited until the window ends.
 */
export function registerRequestGuards(
  app: MirroFastify,
  {
    trustProxy,
    allowedOrigins,
    limits,
  }: { trustProxy: boolean; allowedOrigins: readonly string[]; limits?: Partial<RateLimits> },
): void {
  const { apiPerMinute } = { ...DEFAULT_RATE_LIMITS, ...limits };
  const perIp = new RateLimiter(apiPerMinute, 60_000);
  const badEvalTokens = new RateLimiter(100, 60_000);

  const limited = (reply: FastifyReply, retryAfterSeconds: number) => {
    reply.header('retry-after', String(retryAfterSeconds));
    return sendError(reply, 'rate_limited', `too many requests; try again in ${retryAfterSeconds} seconds`);
  };

  app.addHook('onRequest', async (request, reply) => {
    const path = pathOf(request);
    if (!path.startsWith('/api/')) return;

    if (UNSAFE_METHODS.has(request.method)) {
      const origin = request.headers.origin;
      const forwardedHost = firstHeaderValue(request.headers['x-forwarded-host']);
      const foreignOrigin = !isAllowedOrigin({
        origin,
        host: request.headers.host,
        forwardedHost,
        trustProxy,
        allowedOrigins,
      });
      const crossSite = origin === undefined && request.headers['sec-fetch-site'] === 'cross-site';
      if (foreignOrigin || crossSite) {
        request.log.warn({ path, origin }, 'cross-site request refused');
        return sendError(reply, 'forbidden', 'cross-site request refused');
      }
    }

    if (path === '/api/eval/session') return;
    if (bearerToken(request.headers.authorization)?.startsWith('mev_')) {
      if (badEvalTokens.isLimited(request.ip)) return limited(reply, 60);
      return;
    }
    const hit = perIp.hit(request.ip);
    if (!hit.allowed) return limited(reply, hit.retryAfterSeconds);
  });

  app.addHook('onResponse', async (request, reply) => {
    if (reply.statusCode !== 401 || !pathOf(request).startsWith('/api/')) return;
    if (bearerToken(request.headers.authorization)?.startsWith('mev_')) badEvalTokens.hit(request.ip);
  });
}
