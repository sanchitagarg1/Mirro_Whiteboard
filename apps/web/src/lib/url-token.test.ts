import { describe, expect, it } from 'vitest';
import { takeTokenFromUrl } from './url-token';

const token = 'mev_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

describe('takeTokenFromUrl', () => {
  it('takes a token from the hash and removes it', () => {
    expect(takeTokenFromUrl(`https://x.example/board/b1#token=${token}`)).toEqual({ token, cleanUrl: '/board/b1' });
  });

  it('takes a token from the query and removes it, keeping other parameters', () => {
    expect(takeTokenFromUrl(`https://x.example/board/b1?instance=a&token=${token}`)).toEqual({
      token,
      cleanUrl: '/board/b1?instance=a',
    });
  });

  it('keeps other hash parameters', () => {
    expect(takeTokenFromUrl(`https://x.example/board/b1#token=${token}&zoom=2`).cleanUrl).toBe('/board/b1#zoom=2');
  });

  it('accepts share-link tokens too', () => {
    const share = 'msh_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
    expect(takeTokenFromUrl(`https://x.example/board/b1#token=${share}`).token).toBe(share);
  });

  it.each([
    ['a session token', 'mss_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['a guest token (it belongs to the tab that joined, never to a link)', 'mgu_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['an unprefixed value', 'abcdefghijklmnop'],
    ['characters a token never has', 'mev_<script>alert(1)</script>'],
    ['an empty value', ''],
  ])('rejects %s, and still removes it from the address bar', (_label, value) => {
    expect(takeTokenFromUrl(`https://x.example/board/b1#token=${encodeURIComponent(value)}`)).toEqual({
      rejected: true,
      cleanUrl: '/board/b1',
    });
  });

  it('does nothing when there is no token', () => {
    expect(takeTokenFromUrl('https://x.example/board/b1?instance=a#zoom=2')).toEqual({});
  });
});
