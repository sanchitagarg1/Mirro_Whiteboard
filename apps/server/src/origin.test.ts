import { describe, expect, it } from 'vitest';
import { firstHeaderValue, isAllowedOrigin, type OriginCheck } from './origin';

const base: OriginCheck = {
  origin: undefined,
  host: 'localhost:4000',
  forwardedHost: undefined,
  trustProxy: true,
  allowedOrigins: [],
};
const check = (overrides: Partial<OriginCheck>) => isAllowedOrigin({ ...base, ...overrides });

describe('isAllowedOrigin', () => {
  it('allows clients that send no Origin (tests, scripts; not browsers)', () => {
    expect(check({ origin: undefined })).toBe(true);
  });

  it.each([
    ['localhost', 'http://localhost:4000', 'localhost:4000'],
    ['Vite dev server through its proxy', 'http://localhost:5173', 'localhost:5173'],
    ['a phone on the LAN', 'http://192.168.31.191:4000', '192.168.31.191:4000'],
    ['a tunnel (Host passed through)', 'https://quiet-river.trycloudflare.com', 'quiet-river.trycloudflare.com'],
    ['default port spelled out in Host', 'https://quiet-river.trycloudflare.com', 'quiet-river.trycloudflare.com:443'],
    ['different letter case', 'http://LocalHost:4000', 'localhost:4000'],
  ])('allows the current host: %s', (_label, origin, host) => {
    expect(check({ origin, host })).toBe(true);
  });

  it('uses X-Forwarded-Host only when the proxy is trusted', () => {
    const viaProxy = { origin: 'https://quiet-river.trycloudflare.com', host: '127.0.0.1:4000' };
    expect(check({ ...viaProxy, forwardedHost: 'quiet-river.trycloudflare.com', trustProxy: true })).toBe(true);
    expect(check({ ...viaProxy, forwardedHost: 'quiet-river.trycloudflare.com', trustProxy: false })).toBe(false);
  });

  it.each([
    ['another site', 'https://evil.example', 'localhost:4000'],
    ['same host, different port', 'http://localhost:5000', 'localhost:4000'],
    ['a look-alike suffix', 'https://quiet-river.trycloudflare.com.evil.example', 'quiet-river.trycloudflare.com'],
    ['sandboxed iframe or file:// page', 'null', 'localhost:4000'],
    ['a non-web scheme', 'chrome-extension://abcdef', 'abcdef'],
    ['garbage', 'not a url', 'localhost:4000'],
  ])('rejects %s', (_label, origin, host) => {
    expect(check({ origin, host })).toBe(false);
  });

  it('allows extra origins from ALLOWED_ORIGINS (web app hosted elsewhere)', () => {
    const remote = { origin: 'https://app.example.com', host: 'api.example.com' };
    expect(check(remote)).toBe(false);
    expect(check({ ...remote, allowedOrigins: ['https://app.example.com'] })).toBe(true);
  });
});

describe('firstHeaderValue', () => {
  it.each([
    [undefined, undefined],
    ['a.example', 'a.example'],
    ['a.example, b.example', 'a.example'],
    [['a.example', 'b.example'], 'a.example'],
    ['', undefined],
  ])('%j -> %j', (input, expected) => {
    expect(firstHeaderValue(input)).toBe(expected);
  });
});
