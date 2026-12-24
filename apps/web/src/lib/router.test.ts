import { describe, expect, it } from 'vitest';
import { safeNext } from './account';
import { matchRoute } from './router';

describe('matchRoute', () => {
  it.each([
    ['/', { name: 'home' }],
    ['/test', { name: 'test' }],
    ['/test/', { name: 'test' }],
    ['/login', { name: 'login' }],
    ['/signup/', { name: 'signup' }],
    ['/w/abc_123', { name: 'workspace', workspaceId: 'abc_123' }],
    ['/w/', { name: 'not-found' }],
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

describe('safeNext', () => {
  it.each([
    ['/board/abc', '/board/abc'],
    [null, '/'],
    ['https://evil.example', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'], // browsers treat "/\" like "//"
  ])('%s -> %s', (value, expected) => {
    expect(safeNext(value)).toBe(expected);
  });
});
