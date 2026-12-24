import { useEffect, useSyncExternalStore } from 'react';
import { ApiError, api } from './api';

/**
 * Who is signed in on this browser (the session lives in an HttpOnly cookie the page cannot read, so it asks the
 * server). A tab opened from a board link still uses that link's own token on the board: the link beats the cookie
 * (section 3).
 */
export interface AccountUser {
  id: string;
  name: string;
  email: string;
  color: string;
}

export type AccountState =
  | { status: 'loading' }
  | { status: 'signed-out' }
  | { status: 'signed-in'; user: AccountUser };

let state: AccountState = { status: 'loading' };
let started = false;
const listeners = new Set<() => void>();

function set(next: AccountState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function refreshAccount(): Promise<void> {
  started = true;
  try {
    const { user } = await api<{ user: AccountUser }>('/api/auth/me');
    set({ status: 'signed-in', user });
  } catch (error) {
    if (!(error instanceof ApiError)) console.warn('could not check the sign-in', error);
    set({ status: 'signed-out' });
  }
}

export function useAccount(): AccountState {
  const snapshot = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (!started) void refreshAccount();
  }, []);
  return snapshot;
}

export async function logIn(email: string, password: string): Promise<void> {
  const { user } = await api<{ user: AccountUser }>('/api/auth/login', { method: 'POST', body: { email, password } });
  set({ status: 'signed-in', user });
}

export async function signUp(name: string, email: string, password: string): Promise<void> {
  const { user } = await api<{ user: AccountUser }>('/api/auth/signup', {
    method: 'POST',
    body: { name, email, password },
  });
  set({ status: 'signed-in', user });
}

export async function logOut(): Promise<void> {
  await api('/api/auth/logout', { method: 'POST' });
  set({ status: 'signed-out' });
}

/** Where to go after signing in: only a path on this site (never `//other.site`, which would be an open redirect). */
export function safeNext(value: string | null): string {
  return value?.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : '/';
}
