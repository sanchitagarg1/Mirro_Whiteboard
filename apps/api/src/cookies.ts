import { bearerToken } from '@mirro/db';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * The session cookie. HttpOnly (page scripts cannot read it, so an injected script cannot steal it), SameSite=Lax
 * (other sites cannot make the browser send it with their POSTs), and Secure only when the request arrived over
 * HTTPS (section 3): over plain http on localhost or a LAN address a Secure cookie would never be sent back.
 * `request.protocol` honours X-Forwarded-Proto when trustProxy is on, so it is `https` behind the tunnel.
 */
export const SESSION_COOKIE = 'mirro_session';

export function readCookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== name) continue;
    const value = part.slice(at + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function sessionCookie(request: FastifyRequest, value: string, maxAgeSeconds: number): string {
  const attributes = [`${SESSION_COOKIE}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  attributes.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  if (request.protocol === 'https') attributes.push('Secure');
  return attributes.join('; ');
}

export function setSessionCookie(reply: FastifyReply, request: FastifyRequest, token: string, expiresAt: Date): void {
  reply.header('set-cookie', sessionCookie(request, token, Math.round((expiresAt.getTime() - Date.now()) / 1000)));
}

export function clearSessionCookie(reply: FastifyReply, request: FastifyRequest): void {
  reply.header('set-cookie', sessionCookie(request, '', 0));
}

/**
 * The token a request speaks with. A Bearer header wins over the cookie (section 3: a tab opened from a link keeps
 * its own token, which beats the browser-wide sign-in), so two tabs can be two different people.
 */
export function requestToken(request: FastifyRequest): { token: string; via: 'bearer' | 'cookie' } | undefined {
  const bearer = bearerToken(request.headers.authorization);
  if (bearer) return { token: bearer, via: 'bearer' };
  const cookie = readCookie(request, SESSION_COOKIE);
  return cookie && /^[A-Za-z0-9_-]{8,200}$/.test(cookie) ? { token: cookie, via: 'cookie' } : undefined;
}
