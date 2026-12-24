import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { readCookie, requestToken, SESSION_COOKIE, sessionCookie } from './cookies';
import { RateLimiter } from './rate-limit';

const request = (headers: Record<string, string>, protocol = 'http') =>
  ({ headers, protocol }) as unknown as FastifyRequest;

describe('RateLimiter', () => {
  it('allows max hits per window, then says when to retry, then resets', () => {
    const limiter = new RateLimiter(3, 60_000);
    for (let i = 0; i < 3; i++) expect(limiter.hit('ip', 1_000).allowed).toBe(true);
    expect(limiter.hit('ip', 21_000)).toEqual({ allowed: false, retryAfterSeconds: 40 });
    expect(limiter.isLimited('ip', 21_000)).toBe(true);
    expect(limiter.hit('other', 21_000).allowed).toBe(true); // per key
    expect(limiter.hit('ip', 61_000).allowed).toBe(true); // a new window
    expect(limiter.isLimited('ip', 61_000)).toBe(false);
  });
});

describe('session cookie', () => {
  it('is HttpOnly and SameSite=Lax, and Secure only over HTTPS', () => {
    const plain = sessionCookie(request({}), 'mss_abc', 3600);
    expect(plain).toBe(`${SESSION_COOKIE}=mss_abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`);
    expect(sessionCookie(request({}, 'https'), 'mss_abc', 3600)).toContain('; Secure');
    expect(sessionCookie(request({}), '', 0)).toContain('Max-Age=0');
  });

  it('is read from the Cookie header among others', () => {
    expect(readCookie(request({ cookie: `theme=dark; ${SESSION_COOKIE}=mss_xyz; x=1` }), SESSION_COOKIE)).toBe(
      'mss_xyz',
    );
    expect(readCookie(request({ cookie: 'theme=dark' }), SESSION_COOKIE)).toBeUndefined();
    expect(readCookie(request({ cookie: `${SESSION_COOKIE}=%E0%A4%A` }), SESSION_COOKIE)).toBeUndefined(); // bad escape
  });

  it('a Bearer token wins over the cookie (a tab opened from a link keeps its own identity)', () => {
    const both = request({ authorization: 'Bearer mev_tabtoken123', cookie: `${SESSION_COOKIE}=mss_cookie123` });
    expect(requestToken(both)).toEqual({ token: 'mev_tabtoken123', via: 'bearer' });
    expect(requestToken(request({ cookie: `${SESSION_COOKIE}=mss_cookie123` }))).toEqual({
      token: 'mss_cookie123',
      via: 'cookie',
    });
    expect(requestToken(request({ cookie: `${SESSION_COOKIE}=bad value!` }))).toBeUndefined();
  });
});
