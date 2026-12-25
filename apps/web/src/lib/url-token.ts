import { tabStorage } from './storage';

/**
 * Tokens in board links (section 1): `/board/{id}#token=...` or `/board/{id}?token=...`.
 *
 * - Only eval and share-link tokens are accepted from a URL. A session token in a link would let someone sign a
 *   victim into the attacker's account (or leak a session through a shared link), so anything else is ignored.
 * - The token is removed from the address bar immediately, before the app renders, so it does not end up in
 *   history, screenshots or links copied from the address bar.
 * - It is kept in this tab's sessionStorage: it belongs to this tab only and survives a reload of it.
 */
export const URL_TOKEN_PREFIXES = ['mev_', 'msh_'] as const;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{8,200}$/;

export interface UrlTokenResult {
  /** The accepted token, if the URL carried one. */
  token?: string;
  /** The URL carried a token that is not allowed in links. */
  rejected?: boolean;
  /** The same URL without the token (path + query + hash), when something was removed. */
  cleanUrl?: string;
}

/** Pure: finds a token in `href` and returns it with the cleaned URL. */
export function takeTokenFromUrl(href: string): UrlTokenResult {
  const url = new URL(href);
  const hash = new URLSearchParams(url.hash.slice(1));
  const token = hash.get('token') ?? url.searchParams.get('token');
  if (token === null) return {};

  hash.delete('token');
  url.searchParams.delete('token');
  const rest = hash.toString();
  url.hash = rest ? `#${rest}` : '';
  const cleanUrl = `${url.pathname}${url.search}${url.hash}`;

  const accepted = TOKEN_SHAPE.test(token) && URL_TOKEN_PREFIXES.some((prefix) => token.startsWith(prefix));
  return accepted ? { token, cleanUrl } : { rejected: true, cleanUrl };
}

const storageKey = (boardId: string) => `mirro.board-token.${boardId}`;

/** Outcome of reading the page URL once at startup. */
export const urlToken: { rejected: boolean } = { rejected: false };

/**
 * Runs once, before React renders: moves a board link's token into this tab's storage and cleans the address bar.
 * `history.replaceState` changes the URL without reloading or adding a history entry.
 */
export function captureUrlToken(): void {
  const result = takeTokenFromUrl(window.location.href);
  if (result.cleanUrl !== undefined) window.history.replaceState(window.history.state, '', result.cleanUrl);
  urlToken.rejected = result.rejected === true;
  const boardId = window.location.pathname.match(/^\/board\/([A-Za-z0-9_-]{1,64})/)?.[1];
  if (result.token && boardId) tabStorage.set(storageKey(boardId), result.token);
}

/** The token this tab holds for a board (from a link opened in this tab), if any. */
export function boardToken(boardId: string): string | null {
  return tabStorage.get(storageKey(boardId));
}

/** Replaces this tab's token for a board (a guest's own token after joining through a share link). */
export function setBoardToken(boardId: string, token: string): void {
  tabStorage.set(storageKey(boardId), token);
}

export function forgetBoardToken(boardId: string): void {
  tabStorage.remove(storageKey(boardId));
}
