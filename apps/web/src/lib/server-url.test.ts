import { describe, expect, it } from 'vitest';
import { webSocketUrl } from './server-url';

describe('webSocketUrl', () => {
  it.each([
    ['http:', 'localhost:4000', 'ws://localhost:4000/ws/echo'],
    ['http:', '192.168.31.191:4000', 'ws://192.168.31.191:4000/ws/echo'],
    ['https:', 'quiet-river.trycloudflare.com', 'wss://quiet-river.trycloudflare.com/ws/echo'],
  ])('%s//%s -> %s', (protocol, host, expected) => {
    expect(webSocketUrl('/ws/echo', { protocol, host })).toBe(expected);
  });
});
