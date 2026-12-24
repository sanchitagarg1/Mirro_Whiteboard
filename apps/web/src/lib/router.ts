import { useSyncExternalStore } from 'react';

/**
 * A tiny router for a handful of pages. A library would add weight for no gain at this size; the server already serves
 * index.html for every app route, so these paths work on reload and when shared.
 */
export type Route =
  | { name: 'home' }
  | { name: 'login' }
  | { name: 'signup' }
  | { name: 'board'; boardId: string }
  | { name: 'workspace'; workspaceId: string }
  | { name: 'test' }
  | { name: 'not-found' };

export function matchRoute(pathname: string): Route {
  if (pathname === '/' || pathname === '') return { name: 'home' };
  if (pathname === '/test' || pathname === '/test/') return { name: 'test' };
  if (pathname === '/login' || pathname === '/login/') return { name: 'login' };
  if (pathname === '/signup' || pathname === '/signup/') return { name: 'signup' };
  const workspace = pathname.match(/^\/w\/([A-Za-z0-9_-]{1,64})\/?$/);
  if (workspace?.[1]) return { name: 'workspace', workspaceId: workspace[1] };
  const board = pathname.match(/^\/board\/([A-Za-z0-9_-]{1,64})\/?$/);
  if (board?.[1]) return { name: 'board', boardId: board[1] };
  return { name: 'not-found' };
}

const NAVIGATE = 'mirro:navigate';

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATE, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATE, onChange);
  };
}

export function usePathname(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}

export function navigate(path: string): void {
  window.history.pushState(null, '', path);
  window.dispatchEvent(new Event(NAVIGATE));
}
