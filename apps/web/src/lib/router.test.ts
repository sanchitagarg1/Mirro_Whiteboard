import { describe, expect, it } from 'vitest';
import { matchRoute } from './router';

describe('matchRoute', () => {
  it.each([
    ['/', { name: 'home' }],
    ['/test', { name: 'test' }],
    ['/test/', { name: 'test' }],
    ['/board/abc_DEF-123', { name: 'board', boardId: 'abc_DEF-123' }],
    ['/board/abc/', { name: 'board', boardId: 'abc' }],
    ['/board/', { name: 'not-found' }],
    ['/board/a/b', { name: 'not-found' }],
    ['/board/<script>', { name: 'not-found' }],
    ['/elsewhere', { name: 'not-found' }],
  ])('%s', (pathname, route) => {
    expect(matchRoute(pathname)).toEqual(route);
  });
});
